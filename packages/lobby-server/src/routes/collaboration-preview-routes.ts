// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 57 / Sprint 57.0.2 (`V9-09`, `V9-10`, `V9-11`) — Hosted Async Collaboration,
 * Personal Decisions → Originating Thread Reply-Back, and Side-by-Side Rich Artifact Preview Routes.
 *
 * Security invariants:
 * - Every read, count, snippet, mention, saved pin, notification pref, decision reply, full attachment,
 *   thumbnail (`?variant=thumbnail`), sanitized preview (`?variant=preview`), and HTTP `Range` (`206`)
 *   request enforces LIVE `resolveLiveLobbyActor` + `canActorAccessRoomWithProjectScope` /
 *   `resolveAndAuthorizeProjectScope` BEFORE assembling snippets, counts, or streaming bytes.
 * - Saved/Pinned Threads (`thread_saved_pins`) are strictly independent of notification preferences
 *   (`thread_notification_prefs`: `follow` / `mentions_only` / `mute`).
 * - Personal Decisions clarification reply-back commits exactly ONE verified reply into the exact
 *   originating source thread with durable `reply_id <-> request_id <-> thread_id` linkage, fails
 *   closed (`403`) keeping the request pending if access changed between read and write, and never
 *   escalates permission or approval authority (`400 CLARIFICATION_REQUIRED`).
 * - Untrusted HTML previews are sanitized server-side (`sanitizeHtmlForSandboxedPreview`) AND served
 *   with strict `SANDBOXED_HTML_PREVIEW_CSP` (`script-src 'none'`, `img-src 'none'`, `connect-src 'none'`).
 */

import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  classifyArtifactPreview,
  isClarificationCategory,
  MAX_PREVIEW_MEDIA_BYTES,
  MAX_THUMBNAIL_BYTES,
  normalizeAttachmentMime,
  parseHttpByteRange,
  SANDBOXED_HTML_PREVIEW_CSP,
  sanitizeDownloadFilename,
  sanitizeHtmlForSandboxedPreview,
  type LobbyRoom,
  type LobbySession,
  type ThreadAttachmentRecord,
  type ThreadNotificationMode,
  type ThreadReactionRecord,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import {
  answerScopedClarificationRequest,
  ProjectOrchestrationError,
} from '../hosted/project-orchestrator.js';
import {
  resolveHostedRequestLiveRevisionDigest,
  type HostedProcessFlowStreamHub,
} from './process-flow-routes.js';
import {
  canActorAccessRoomWithProjectScope,
  projectPermissions,
  projectWorkForActor,
  resolveAndAuthorizeProjectScope,
  resolveLiveLobbyActor,
  type ProjectScopeActor,
  type ProjectScopeResolverContext,
} from './project-scope.js';

const VALID_NOTIFICATION_MODES = new Set<ThreadNotificationMode>(['follow', 'mentions_only', 'mute']);
const MAX_REACTIONS_PER_MESSAGE = 12;

export interface HostedCollaborationPreviewRouteDeps {
  path: string;
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  processFlowStreamHub?: HostedProcessFlowStreamHub;
  nowMs?: () => number;
  onMessageAppended?: (lobbyId: string, roomId: string) => void;
}

function buildMentionAliases(identity: string): Set<string> {
  const aliases = new Set<string>();
  const trimmed = identity.trim();
  if (!trimmed) return aliases;
  aliases.add(trimmed.toLowerCase());
  const parts = trimmed.split(/[:/]/).filter(Boolean);
  if (parts.length > 1) {
    const tail = parts[parts.length - 1]!.trim().toLowerCase();
    if (tail) aliases.add(tail);
  }
  return aliases;
}

function summarizeReactions(
  records: ThreadReactionRecord[],
  actorIdentity: string | null,
): Record<string, Array<{ emoji: string; count: number; reacted_by_me: boolean }>> {
  const byMessage = new Map<string, Map<string, { count: number; reacted: boolean }>>();
  for (const r of records) {
    let emojiMap = byMessage.get(r.message_id);
    if (!emojiMap) {
      emojiMap = new Map();
      byMessage.set(r.message_id, emojiMap);
    }
    const entry = emojiMap.get(r.emoji) ?? { count: 0, reacted: false };
    entry.count += 1;
    if (actorIdentity && r.actor_id === actorIdentity) entry.reacted = true;
    emojiMap.set(r.emoji, entry);
  }
  const out: Record<string, Array<{ emoji: string; count: number; reacted_by_me: boolean }>> = {};
  for (const [msgId, emojiMap] of byMessage.entries()) {
    out[msgId] = [...emojiMap.entries()]
      .map(([emoji, info]) => ({ emoji, count: info.count, reacted_by_me: info.reacted }))
      .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
  }
  return out;
}

function computeClarificationFallbackDigest(input: {
  requestId: string;
  status: string;
  updatedAt: string;
  threadId: string;
  title: string;
  description: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'p57:clarif-rev:v1',
        input.requestId,
        input.status,
        input.updatedAt,
        input.threadId,
        input.title,
        input.description,
      ]),
      'utf8',
    )
    .digest('hex')
    .slice(0, 32);
}

function sanitizeAttachmentMeta(att: ThreadAttachmentRecord): Record<string, unknown> {
  const cls = classifyArtifactPreview(att.mime_type, att.file_name, att.byte_length);
  return {
    attachment_id: att.attachment_id,
    lobby_id: att.lobby_id,
    thread_id: att.thread_id,
    message_id: att.message_id,
    file_name: att.file_name,
    mime_type: cls.mimeType,
    byte_length: att.byte_length,
    sha256: att.sha256,
    preview_kind: cls.kind,
    supports_inline_preview: cls.supportsInlinePreview,
    supports_range: cls.supportsRange,
    safe_download_only: cls.safeDownloadOnly,
    has_thumbnail: Boolean(att.thumbnail_base64),
    created_by: att.created_by,
    created_at: att.created_at,
  };
}

async function authorizeThreadForActor(
  scopeCtx: ProjectScopeResolverContext,
  lobby: LobbySession,
  actor: ProjectScopeActor,
  threadId: string,
  action: 'read' | 'write',
): Promise<{ ok: true; room: LobbyRoom } | { ok: false; status: number; code: string; error: string }> {
  if (actor.role === 'revoked' || actor.role === 'invited' || actor.role === 'expired') {
    return { ok: false, status: 403, code: 'ACCESS_REVOKED', error: 'Lobby membership is not active.' };
  }
  const room = await scopeCtx.store.getRoom(lobby.lobby_id, threadId);
  if (!room) {
    return { ok: false, status: 404, code: 'THREAD_NOT_FOUND', error: `Thread "${threadId}" not found.` };
  }
  if (room.project_id) {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, {
      lobbyId: lobby.lobby_id,
      projectId: room.project_id,
      threadId: room.room_id,
      action,
    });
    if (!scope.ok) {
      return { ok: false, status: scope.status, code: scope.code, error: scope.error };
    }
    if (scope.redacted) {
      return { ok: false, status: 403, code: 'PROJECT_ACCESS_DENIED', error: 'Project membership required.' };
    }
    if (action === 'write') {
      const perms = projectPermissions(scope);
      if (!perms.can_write) {
        return { ok: false, status: 403, code: 'PROJECT_READ_ONLY', error: 'Read-only project members cannot write.' };
      }
      if (scope.project.status === 'archived') {
        return { ok: false, status: 409, code: 'PROJECT_ARCHIVED', error: 'Project is archived and read-only.' };
      }
    }
  } else {
    const allowed = await canActorAccessRoomWithProjectScope(scopeCtx.store, lobby.lobby_id, room, actor);
    if (!allowed) {
      return { ok: false, status: 403, code: 'THREAD_ACCESS_DENIED', error: 'Access to this thread is forbidden.' };
    }
    if (action === 'write' && !actor.isMember && !actor.isManager) {
      return { ok: false, status: 403, code: 'ROLE_FORBIDDEN', error: 'Active workspace membership is required to write.' };
    }
  }
  if (action === 'write' && room.status === 'archived') {
    return { ok: false, status: 409, code: 'THREAD_ARCHIVED', error: `Thread "${threadId}" is archived and read-only.` };
  }
  return { ok: true, room };
}

export async function handleHostedCollaborationPreviewRoutes(
  deps: HostedCollaborationPreviewRouteDeps,
): Promise<boolean> {
  const { path, url, req, res, store, readBody, json } = deps;
  const nowMs = () => deps.nowMs?.() ?? Date.now();
  const nowIso = () => new Date(nowMs()).toISOString();

  // Match either `/lobbies/:id/collaboration/...` or `/lobbies/:id/threads/:threadId/(reactions|messages/:msgId/reactions|saved|notifications|attachments...)`
  const collabMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/collaboration(\/.*)$/);
  const threadSubMatch = path.match(
    /^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/threads\/([^/]+)\/(reactions|messages\/[^/]+\/reactions(?:\/[^/]+)?|saved|notifications|attachments(?:\/[^/]+(?:\/content)?)?)$/,
  );

  if (!collabMatch && !threadSubMatch) return false;

  const lobbyId = decodeURIComponent((collabMatch?.[1] ?? threadSubMatch?.[1])!);
  res.setHeader('Cache-Control', 'private, no-store');

  const lobby = deps.scopedLobby ?? (await store.getLobby(lobbyId));
  if (!lobby) {
    json({ ok: false, code: 'LOBBY_NOT_FOUND', error: 'Lobby not found.' }, 404);
    return true;
  }
  const scopeCtx: ProjectScopeResolverContext = {
    store,
    scopedLobby: lobby,
    isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
    verifiedAdminIdentity: deps.verifiedAdminIdentity,
    sessionIdentity: deps.sessionIdentity,
    isLobbyManager: deps.isLobbyManager,
  };
  const actor = await resolveLiveLobbyActor(scopeCtx, lobby);
  if (!actor.identity) {
    json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
    return true;
  }
  if (actor.role === 'revoked' || actor.role === 'invited' || actor.role === 'expired') {
    json({ ok: false, code: 'ACCESS_REVOKED', error: `Account status "${actor.role}" cannot access collaboration resources.` }, 403);
    return true;
  }

  // ── A. Lobby-level Collaboration Routes (`/collaboration/...`) ──
  if (collabMatch) {
    const sub = collabMatch[2]!;

    // A1. ACL-Scoped Full-Text Message Search (`GET /collaboration/search?q=...`)
    if (sub === '/search' && req.method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim();
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit ? Number(rawLimit) : 30;
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        json({ ok: false, code: 'INVALID_LIMIT', error: 'limit must be an integer between 1 and 50.' }, 400);
        return true;
      }
      if (!q) {
        json({ ok: true, query: '', total: 0, hits: [] }, 200);
        return true;
      }
      const candidates = await store.searchLobbyMessages(lobbyId, q, 250);
      const rooms = await store.listRooms(lobbyId);
      const roomMap = new Map(rooms.map((r) => [r.room_id, r]));
      const aclCache = new Map<string, boolean>();
      const authorizedHits: Array<Record<string, unknown>> = [];

      for (const msg of candidates) {
        const tid = msg.thread_id ?? msg.room_id ?? 'general';
        let allowed = aclCache.get(tid);
        if (allowed === undefined) {
          const room = roomMap.get(tid);
          allowed = room ? await canActorAccessRoomWithProjectScope(store, lobbyId, room, actor) : false;
          aclCache.set(tid, allowed);
        }
        if (!allowed) continue;
        const room = roomMap.get(tid)!;
        authorizedHits.push({
          message_id: msg.message_id,
          thread_id: tid,
          thread_title: room.title || room.name || tid,
          author_id: msg.from_agent_id,
          snippet: String(msg.content ?? '').slice(0, 220),
          created_at: msg.created_at,
          seq: msg.seq,
        });
      }
      json(
        {
          ok: true,
          query: q,
          total: authorizedHits.length,
          hits: authorizedHits.slice(0, limit),
        },
        200,
      );
      return true;
    }

    // A2. Personal Scoped Mentions Feed (`GET /collaboration/mentions`)
    if (sub === '/mentions' && req.method === 'GET') {
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit ? Number(rawLimit) : 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        json({ ok: false, code: 'INVALID_LIMIT', error: 'limit must be an integer between 1 and 100.' }, 400);
        return true;
      }
      const aliases = buildMentionAliases(actor.identity);
      const [allMentions, rooms, prefs] = await Promise.all([
        store.listMentionsForLobby(lobbyId, 300),
        store.listRooms(lobbyId),
        store.listThreadNotificationPrefsForActor(lobbyId, actor.identity),
      ]);
      const roomMap = new Map(rooms.map((r) => [r.room_id, r]));
      const prefMap = new Map(prefs.map((p) => [p.thread_id, p.mode]));
      const aclCache = new Map<string, boolean>();
      const visible: Array<Record<string, unknown>> = [];

      for (const m of allMentions) {
        if (!aliases.has(m.mentioned_principal.toLowerCase())) continue;
        let allowed = aclCache.get(m.thread_id);
        if (allowed === undefined) {
          const room = roomMap.get(m.thread_id);
          allowed = room ? await canActorAccessRoomWithProjectScope(store, lobbyId, room, actor) : false;
          aclCache.set(m.thread_id, allowed);
        }
        if (!allowed) continue;
        const mode = prefMap.get(m.thread_id) ?? 'follow';
        visible.push({
          ...m,
          thread_title: roomMap.get(m.thread_id)?.title || roomMap.get(m.thread_id)?.name || m.thread_id,
          notification_mode: mode,
          muted: mode === 'mute',
        });
      }
      const unmutedCount = visible.filter((item) => !item.muted).length;
      json(
        {
          ok: true,
          total: visible.length,
          unmuted_count: unmutedCount,
          mentions: visible.slice(0, limit),
        },
        200,
      );
      return true;
    }

    // A3. Personal Saved / Pinned Threads (`GET /collaboration/saved-threads`)
    if (sub === '/saved-threads' && req.method === 'GET') {
      const [pins, rooms, prefs] = await Promise.all([
        store.listSavedThreadsForActor(lobbyId, actor.identity),
        store.listRooms(lobbyId),
        store.listThreadNotificationPrefsForActor(lobbyId, actor.identity),
      ]);
      const roomMap = new Map(rooms.map((r) => [r.room_id, r]));
      const prefMap = new Map(prefs.map((p) => [p.thread_id, p.mode]));
      const visible: Array<Record<string, unknown>> = [];
      for (const pin of pins) {
        const room = roomMap.get(pin.thread_id);
        if (!room) continue;
        const allowed = await canActorAccessRoomWithProjectScope(store, lobbyId, room, actor);
        if (!allowed) continue;
        visible.push({
          thread_id: pin.thread_id,
          title: room.title || room.name || pin.thread_id,
          status: room.status ?? 'active',
          project_id: room.project_id ?? null,
          saved_at: pin.saved_at,
          notification_mode: prefMap.get(pin.thread_id) ?? 'follow',
        });
      }
      json({ ok: true, total: visible.length, saved_threads: visible }, 200);
      return true;
    }

    // A4. Personal Notification Preferences (`GET /collaboration/notifications`)
    if (sub === '/notifications' && req.method === 'GET') {
      const [prefs, rooms] = await Promise.all([
        store.listThreadNotificationPrefsForActor(lobbyId, actor.identity),
        store.listRooms(lobbyId),
      ]);
      const roomMap = new Map(rooms.map((r) => [r.room_id, r]));
      const visible: Array<Record<string, unknown>> = [];
      for (const pref of prefs) {
        const room = roomMap.get(pref.thread_id);
        if (!room) continue;
        const allowed = await canActorAccessRoomWithProjectScope(store, lobbyId, room, actor);
        if (!allowed) continue;
        visible.push({
          thread_id: pref.thread_id,
          title: room.title || room.name || pref.thread_id,
          mode: pref.mode,
          updated_at: pref.updated_at,
        });
      }
      json({ ok: true, total: visible.length, preferences: visible }, 200);
      return true;
    }

    // A5. Personal Decisions Clarification Feed (`GET /collaboration/decisions`)
    if (sub === '/decisions' && req.method === 'GET') {
      const projects = await store.listProjects(lobbyId);
      const items: Array<Record<string, unknown>> = [];
      const currentNow = nowMs();
      for (const proj of projects) {
        const scope = await resolveAndAuthorizeProjectScope(scopeCtx, {
          lobbyId,
          projectId: proj.project_id,
          action: 'read',
        });
        if (!scope.ok || scope.redacted) continue;
        const visibleWork = await projectWorkForActor(store, scope);
        for (const r of visibleWork.requests) {
          if (r.status !== 'pending') continue;
          if (!isClarificationCategory(r.category)) continue;
          const boundThreadId =
            r.child_thread_id ||
            (typeof r.context?.room_id === 'string' && r.context.room_id.trim()
              ? r.context.room_id.trim()
              : proj.root_thread_id);
          const pfDigest = await resolveHostedRequestLiveRevisionDigest(
            {
              store,
              isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
              verifiedAdminIdentity: deps.verifiedAdminIdentity,
              sessionIdentity: deps.sessionIdentity,
              isLobbyManager: deps.isLobbyManager,
              nowMs: () => currentNow,
            },
            lobby,
            proj.project_id,
            r.request_id,
          );
          const revisionDigest =
            pfDigest ??
            computeClarificationFallbackDigest({
              requestId: r.request_id,
              status: r.status,
              updatedAt: r.updated_at || r.created_at,
              threadId: boundThreadId,
              title: r.title,
              description: r.description,
            });
          items.push({
            request_id: r.request_id,
            project_id: proj.project_id,
            project_name: proj.name,
            thread_id: boundThreadId,
            title: r.title,
            description: r.description,
            category: r.category,
            status: r.status,
            agent_id: r.agent_id,
            revision_digest: revisionDigest,
            created_at: r.created_at,
            reply_id: r.reply_id ?? null,
          });
        }
      }
      json({ ok: true, total: items.length, decisions: items }, 200);
      return true;
    }

    // A6. Personal Decisions → Originating Thread Reply-Back (`POST /collaboration/decisions/:requestId/reply`)
    const replyMatch = sub.match(/^\/decisions\/([^/]+)\/reply$/);
    if (replyMatch && req.method === 'POST') {
      const requestId = decodeURIComponent(replyMatch[1]!);
      const reqItem = await store.getLobbyRequest(lobbyId, requestId);
      if (!reqItem || !reqItem.project_id) {
        json({ ok: false, code: 'DECISION_NOT_FOUND', error: `Decision request "${requestId}" not found.` }, 404);
        return true;
      }
      if (!isClarificationCategory(reqItem.category)) {
        json(
          {
            ok: false,
            code: 'CLARIFICATION_REQUIRED',
            error: `Category "${reqItem.category}" is not a clarification question; permission and approval requests require explicit human triage.`,
          },
          400,
        );
        return true;
      }
      const projectId = reqItem.project_id;
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, {
        lobbyId,
        projectId,
        requestId,
        action: 'write',
      });
      if (!scope.ok) {
        json({ ok: false, code: scope.code, error: scope.error }, scope.status);
        return true;
      }
      const boundThreadId =
        reqItem.child_thread_id ||
        (typeof reqItem.context?.room_id === 'string' && reqItem.context.room_id.trim()
          ? reqItem.context.room_id.trim()
          : scope.project.root_thread_id);

      const body = await readBody(req);
      const targetThreadId = typeof body.thread_id === 'string' && body.thread_id.trim()
        ? body.thread_id.trim()
        : typeof body.threadId === 'string' && body.threadId.trim()
          ? body.threadId.trim()
          : boundThreadId;

      // Live authorization check on the exact originating source thread BEFORE writing anything!
      const threadAuth = await authorizeThreadForActor(scopeCtx, lobby, actor, targetThreadId, 'write');
      if (!threadAuth.ok) {
        json({ ok: false, code: threadAuth.code, error: threadAuth.error }, threadAuth.status);
        return true;
      }

      const currentNow = nowMs();
      const suppliedDigest = typeof body.revision_digest === 'string' && body.revision_digest.trim()
        ? body.revision_digest.trim()
        : typeof body.revisionDigest === 'string' && body.revisionDigest.trim()
          ? body.revisionDigest.trim()
          : null;
      const pfDigest = await resolveHostedRequestLiveRevisionDigest(
        {
          store,
          isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
          verifiedAdminIdentity: deps.verifiedAdminIdentity,
          sessionIdentity: deps.sessionIdentity,
          isLobbyManager: deps.isLobbyManager,
          nowMs: () => currentNow,
        },
        lobby,
        projectId,
        requestId,
      );
      const liveDigest =
        pfDigest ??
        computeClarificationFallbackDigest({
          requestId: reqItem.request_id,
          status: reqItem.status,
          updatedAt: reqItem.updated_at || reqItem.created_at,
          threadId: boundThreadId,
          title: reqItem.title,
          description: reqItem.description,
        });
      const effectiveDigest = suppliedDigest ?? liveDigest;
      const clientRequestId =
        typeof body.client_request_id === 'string' && body.client_request_id.trim()
          ? body.client_request_id.trim()
          : typeof body.clientRequestId === 'string' && body.clientRequestId.trim()
            ? body.clientRequestId.trim()
            : `dec_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

      try {
        const result = await answerScopedClarificationRequest(store, scope.project, {
          recheckAccess: async () => {
            const freshActor = await resolveLiveLobbyActor(scopeCtx, lobby);
            const freshThread = await authorizeThreadForActor(scopeCtx, lobby, freshActor, targetThreadId, 'write');
            if (!freshThread.ok) {
              throw new ProjectOrchestrationError(freshThread.code, freshThread.error, freshThread.status);
            }
          },
          requestId,
          threadId: targetThreadId,
          revisionDigest: effectiveDigest,
          resolveLiveRevisionDigest: async () => liveDigest,
          answer: typeof body.answer === 'string' ? body.answer : '',
          clientRequestId,
          actorId: actor.identity,
          nowMs: currentNow,
        });
        if (!result.replayed) {
          await deps.processFlowStreamHub?.notify(lobbyId, 'request_answered', { projectId, requestId, nowMs: currentNow });
          deps.onMessageAppended?.(lobbyId, result.threadId);
        }
        json(
          {
            ok: true,
            request_id: result.requestId,
            reply_id: result.replyId,
            thread_id: result.threadId,
            project_id: projectId,
            answered_at: result.answeredAt,
            replayed: result.replayed,
            permission_escalated: false,
          },
          200,
        );
      } catch (err) {
        if (err instanceof ProjectOrchestrationError) {
          json({ ok: false, code: err.code, error: err.message }, err.status);
          return true;
        }
        throw err;
      }
      return true;
    }

    return false;
  }

  // ── B. Thread-Scoped Collaboration & Rich Artifact Preview Routes ──
  const threadId = decodeURIComponent(threadSubMatch![2]!);
  const tail = threadSubMatch![3]!;
  // Body reads can outlive membership, so authorize again immediately before committing.
  const stillAllowed = async (action: 'read' | 'write') => {
    const current = await store.getLobby(lobbyId);
    if (current) {
      const ctx = { ...scopeCtx, scopedLobby: current };
      const fresh = await resolveLiveLobbyActor(ctx, current);
      if (fresh.identity === actor.identity && (await authorizeThreadForActor(ctx, current, fresh, threadId, action)).ok) return true;
    }
    json({ ok: false, code: 'ACCESS_REVOKED', error: 'Thread access changed.' }, 403);
    return false;
  };

  // B1. Thread Reactions (`GET /threads/:tid/reactions`, `POST/DELETE /threads/:tid/messages/:mid/reactions`)
  if (tail === 'reactions' && req.method === 'GET') {
    const auth = await authorizeThreadForActor(scopeCtx, lobby, actor, threadId, 'read');
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const list = await store.listThreadReactions(lobbyId, threadId);
    json({ ok: true, thread_id: threadId, by_message: summarizeReactions(list, actor.identity) }, 200);
    return true;
  }

  const reactPostMatch = tail.match(/^messages\/([^/]+)\/reactions(?:\/([^/]+))?$/);
  if (reactPostMatch && (req.method === 'POST' || req.method === 'DELETE')) {
    const auth = await authorizeThreadForActor(scopeCtx, lobby, actor, threadId, 'write');
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const messageId = decodeURIComponent(reactPostMatch[1]!);
    const threadMsgs = await store.listMessages(lobbyId, threadId);
    if (!threadMsgs.some((m) => m.message_id === messageId)) {
      json({ ok: false, code: 'MESSAGE_NOT_FOUND', error: `Message "${messageId}" not found in thread "${threadId}".` }, 404);
      return true;
    }
    let emoji = reactPostMatch[2] ? decodeURIComponent(reactPostMatch[2]) : '';
    let action: 'add' | 'remove' = req.method === 'DELETE' ? 'remove' : 'add';
    if (req.method === 'POST') {
      const body = await readBody(req);
      emoji = typeof body.emoji === 'string' ? body.emoji.trim() : '';
      if (body.action === 'remove') action = 'remove';
    }
    if (!emoji || emoji.length > 16 || /[<>"'\r\n\0]/.test(emoji)) {
      json({ ok: false, code: 'INVALID_EMOJI', error: 'emoji must be 1..16 valid characters.' }, 400);
      return true;
    }
    const currentList = await store.listThreadReactions(lobbyId, threadId);
    if (action === 'add') {
      const distinct = new Set(currentList.filter((r) => r.message_id === messageId).map((r) => r.emoji));
      if (!distinct.has(emoji) && distinct.size >= MAX_REACTIONS_PER_MESSAGE) {
        json({ ok: false, code: 'REACTION_LIMIT_REACHED', error: `At most ${MAX_REACTIONS_PER_MESSAGE} distinct reactions per message.` }, 400);
        return true;
      }
    }
    if (!await stillAllowed('write')) return true;
    const updated = await store.toggleMessageReaction({
      lobbyId,
      threadId,
      messageId,
      emoji,
      actorId: actor.identity,
      action,
      createdAt: nowIso(),
    });
    const summary = summarizeReactions(updated, actor.identity);
    json({ ok: true, thread_id: threadId, message_id: messageId, reactions: summary[messageId] ?? [] }, 200);
    return true;
  }

  // B2. Saved / Pinned Thread (`PUT / DELETE /threads/:tid/saved` — strictly independent of notifications!)
  if (tail === 'saved' && (req.method === 'PUT' || req.method === 'DELETE')) {
    const auth = await authorizeThreadForActor(scopeCtx, lobby, actor, threadId, 'read');
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    let saved = req.method === 'PUT';
    if (req.method === 'PUT') {
      const body = await readBody(req);
      if (typeof body.saved === 'boolean') saved = body.saved;
    }
    if (!await stillAllowed('read')) return true;
    const nextSaved = await store.setThreadSaved(lobbyId, threadId, actor.identity, saved, nowIso());
    const pref = await store.getThreadNotificationPref(lobbyId, threadId, actor.identity);
    json(
      {
        ok: true,
        thread_id: threadId,
        saved: nextSaved,
        notification_mode: pref?.mode ?? 'follow',
      },
      200,
    );
    return true;
  }

  // B3. Personal Follow/Mute Notification Preference (`PUT /threads/:tid/notifications` — strictly independent of Saved!)
  if (tail === 'notifications' && req.method === 'PUT') {
    const auth = await authorizeThreadForActor(scopeCtx, lobby, actor, threadId, 'read');
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const body = await readBody(req);
    const mode = String(body.mode ?? '').trim() as ThreadNotificationMode;
    if (!VALID_NOTIFICATION_MODES.has(mode)) {
      json({ ok: false, code: 'INVALID_NOTIFICATION_MODE', error: 'mode must be follow, mentions_only, or mute.' }, 400);
      return true;
    }
    if (!await stillAllowed('read')) return true;
    const pref = await store.setThreadNotificationPref(lobbyId, threadId, actor.identity, mode, nowIso());
    const savedList = await store.listSavedThreadsForActor(lobbyId, actor.identity);
    json(
      {
        ok: true,
        thread_id: threadId,
        mode: pref.mode,
        updated_at: pref.updated_at,
        saved: savedList.some((p) => p.thread_id === threadId),
      },
      200,
    );
    return true;
  }

  // B4. Scoped Rich Artifact Attachments (`GET/POST /threads/:tid/attachments`)
  if (tail === 'attachments') {
    if (req.method === 'GET') {
      const auth = await authorizeThreadForActor(scopeCtx, lobby, actor, threadId, 'read');
      if (!auth.ok) {
        json({ ok: false, code: auth.code, error: auth.error }, auth.status);
        return true;
      }
      const list = await store.listThreadAttachments(lobbyId, threadId);
      json({ ok: true, thread_id: threadId, attachments: list.map(sanitizeAttachmentMeta) }, 200);
      return true;
    }
    if (req.method === 'POST') {
      const auth = await authorizeThreadForActor(scopeCtx, lobby, actor, threadId, 'write');
      if (!auth.ok) {
        json({ ok: false, code: auth.code, error: auth.error }, auth.status);
        return true;
      }
      const body = await readBody(req, MAX_PREVIEW_MEDIA_BYTES * 2);
      const fileName = sanitizeDownloadFilename(typeof body.file_name === 'string' ? body.file_name : '');
      const contentBase64 = typeof body.content_base64 === 'string' ? body.content_base64.trim() : '';
      if (!fileName || !contentBase64 || !/^[A-Za-z0-9+/=\s]+$/.test(contentBase64)) {
        json({ ok: false, code: 'INVALID_ATTACHMENT', error: 'file_name and valid base64 content_base64 are required.' }, 400);
        return true;
      }
      const normalizedB64 = contentBase64.replace(/\s+/g, '');
      const rawBuf = Buffer.from(normalizedB64, 'base64');
      if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_PREVIEW_MEDIA_BYTES) {
        json(
          {
            ok: false,
            code: 'ATTACHMENT_TOO_LARGE',
            error: `Attachment must be between 1 byte and ${MAX_PREVIEW_MEDIA_BYTES} bytes.`,
          },
          413,
        );
        return true;
      }
      let thumbB64: string | null = null;
      let thumbMime: string | null = null;
      if (typeof body.thumbnail_base64 === 'string' && body.thumbnail_base64.trim()) {
        const cleanThumb = body.thumbnail_base64.trim().replace(/\s+/g, '');
        const thumbBuf = Buffer.from(cleanThumb, 'base64');
        if (thumbBuf.byteLength > MAX_THUMBNAIL_BYTES) {
          json({ ok: false, code: 'THUMBNAIL_TOO_LARGE', error: `Thumbnail exceeds ${MAX_THUMBNAIL_BYTES} bytes.` }, 413);
          return true;
        }
        thumbB64 = cleanThumb;
        thumbMime = normalizeAttachmentMime(typeof body.thumbnail_mime_type === 'string' ? body.thumbnail_mime_type : 'image/png', 'thumb.png');
      }
      const mimeType = normalizeAttachmentMime(typeof body.mime_type === 'string' ? body.mime_type : undefined, fileName);
      const record: ThreadAttachmentRecord = {
        attachment_id: `att_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        lobby_id: lobbyId,
        thread_id: threadId,
        message_id: typeof body.message_id === 'string' && body.message_id.trim() ? body.message_id.trim() : null,
        file_name: fileName,
        mime_type: mimeType,
        byte_length: rawBuf.byteLength,
        sha256: createHash('sha256').update(rawBuf).digest('hex'),
        content_base64: normalizedB64,
        thumbnail_base64: thumbB64,
        thumbnail_mime_type: thumbMime,
        created_by: actor.identity,
        created_at: nowIso(),
      };
      if (!await stillAllowed('write')) return true;
      const saved = await store.upsertThreadAttachment(record);
      json({ ok: true, attachment: sanitizeAttachmentMeta(saved) }, 201);
      return true;
    }
    json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'GET or POST required.' }, 405);
    return true;
  }

  // B5. Scoped Attachment Content, Thumbnail, Sanitized HTML Preview & HTTP `Range` (`206`)
  const contentMatch = tail.match(/^attachments\/([^/]+)\/content$/);
  if (contentMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    // Enforce LIVE room/project ACL BEFORE reading or streaming a single byte (full, thumbnail, preview, or Range)!
    const auth = await authorizeThreadForActor(scopeCtx, lobby, actor, threadId, 'read');
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const attachmentId = decodeURIComponent(contentMatch[1]!);
    const att = await store.getThreadAttachment(lobbyId, threadId, attachmentId);
    if (!att) {
      json({ ok: false, code: 'ATTACHMENT_NOT_FOUND', error: `Attachment "${attachmentId}" not found.` }, 404);
      return true;
    }
    const variant = (url.searchParams.get('variant') ?? 'full').toLowerCase();
    const forceDownload = url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true';
    const cls = classifyArtifactPreview(att.mime_type, att.file_name, att.byte_length);
    const safeName = sanitizeDownloadFilename(att.file_name);

    let outBuf: Buffer;
    let contentType: string;
    const extraHeaders: Record<string, string> = {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Accept-Ranges': 'bytes',
      'X-Agent-OS-Attachment-SHA256': att.sha256,
    };

    if (variant === 'thumbnail') {
      if (!att.thumbnail_base64) {
        json({ ok: false, code: 'THUMBNAIL_NOT_FOUND', error: 'No thumbnail stored for this attachment.' }, 404);
        return true;
      }
      outBuf = Buffer.from(att.thumbnail_base64, 'base64');
      contentType = att.thumbnail_mime_type || 'image/png';
    } else if (variant === 'preview' && cls.kind === 'html' && !forceDownload) {
      if (cls.safeDownloadOnly) {
        json({ ok: false, code: 'PREVIEW_SIZE_EXCEEDED', error: 'HTML artifact exceeds decoded preview size cap; use safe download.' }, 413);
        return true;
      }
      const rawHtml = Buffer.from(att.content_base64, 'base64').toString('utf8');
      outBuf = Buffer.from(sanitizeHtmlForSandboxedPreview(rawHtml), 'utf8');
      contentType = 'text/html; charset=utf-8';
      extraHeaders['Content-Security-Policy'] = SANDBOXED_HTML_PREVIEW_CSP;
    } else {
      outBuf = Buffer.from(att.content_base64, 'base64');
      contentType = cls.mimeType;
      if (forceDownload || cls.safeDownloadOnly) {
        extraHeaders['Content-Disposition'] = `attachment; filename="${safeName}"`;
      } else if (cls.kind === 'html') {
        // Direct HTML reads without ?variant=preview ALSO stay hardened (forced download) so raw untrusted HTML is never executed on-origin!
        extraHeaders['Content-Disposition'] = `attachment; filename="${safeName}"`;
        extraHeaders['Content-Security-Policy'] = SANDBOXED_HTML_PREVIEW_CSP;
      }
    }

    const rangeRes = parseHttpByteRange(req.headers.range, outBuf.byteLength);
    if (rangeRes.kind === 'unsatisfiable') {
      res.writeHead(416, {
        ...extraHeaders,
        'Content-Range': `bytes */${outBuf.byteLength}`,
      });
      res.end();
      return true;
    }
    if (rangeRes.kind === 'range') {
      const slice = outBuf.subarray(rangeRes.start, rangeRes.end + 1);
      res.writeHead(206, {
        ...extraHeaders,
        'Content-Type': contentType,
        'Content-Range': `bytes ${rangeRes.start}-${rangeRes.end}/${outBuf.byteLength}`,
        'Content-Length': String(slice.byteLength),
      });
      res.end(req.method === 'HEAD' ? undefined : slice);
      return true;
    }

    res.writeHead(200, {
      ...extraHeaders,
      'Content-Type': contentType,
      'Content-Length': String(outBuf.byteLength),
    });
    res.end(req.method === 'HEAD' ? undefined : outBuf);
    return true;
  }

  return false;
}
