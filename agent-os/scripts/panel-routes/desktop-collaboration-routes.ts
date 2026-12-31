// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 57 / Sprint 57.0.2 (`V9-09`, `V9-10`, `V9-11`) — Desktop Workbench Async Collaboration,
 * Originating-Thread Clarification Reply Persistence, and Side-by-Side Rich Artifact Preview Routes.
 *
 * Security invariants:
 * - Enforces paired operator session + LIVE project/thread membership BEFORE assembling search
 *   snippets, counts, mentions, saved items, notifications, thumbnails, previews, or HTTP `Range`
 *   byte slices.
 * - Saved/Pinned threads are strictly independent of follow/mentions_only/mute notification prefs.
 * - Untrusted HTML previews are sanitized server-side (`sanitizeHtmlForSandboxedPreview`) and served
 *   with strict `SANDBOXED_HTML_PREVIEW_CSP`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  classifyArtifactPreview,
  extractMentionTokens,
  MAX_PREVIEW_MEDIA_BYTES,
  MAX_THUMBNAIL_BYTES,
  normalizeAttachmentMime,
  parseHttpByteRange,
  SANDBOXED_HTML_PREVIEW_CSP,
  sanitizeDownloadFilename,
  sanitizeHtmlForSandboxedPreview,
  type DesktopProjectStore,
  type ThreadNotificationMode,
  type ThreadWorkbenchManager,
} from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

const VALID_NOTIFICATION_MODES = new Set<ThreadNotificationMode>(['follow', 'mentions_only', 'mute']);
const MAX_REACTIONS_PER_TURN = 12;

export interface DesktopThreadTurn {
  id: string;
  threadId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  provider?: string;
  model?: string;
  createdAt: string;
  replyId?: string;
  replyToRequestId?: string;
  projectId?: string;
  authorId?: string;
}

interface DesktopReactionRecord {
  threadId: string;
  turnId: string;
  emoji: string;
  actorId: string;
  createdAt: string;
}

interface DesktopSavedPinRecord {
  threadId: string;
  actorId: string;
  savedAt: string;
}

interface DesktopNotificationPrefRecord {
  threadId: string;
  actorId: string;
  mode: ThreadNotificationMode;
  updatedAt: string;
}

interface DesktopAttachmentRecord {
  attachmentId: string;
  threadId: string;
  turnId: string | null;
  fileName: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  contentBase64: string;
  thumbnailBase64: string | null;
  thumbnailMimeType: string | null;
  createdBy: string;
  createdAt: string;
}

interface DesktopCollaborationState {
  version: 1;
  reactions: DesktopReactionRecord[];
  savedPins: DesktopSavedPinRecord[];
  notificationPrefs: DesktopNotificationPrefRecord[];
  attachments: DesktopAttachmentRecord[];
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, filePath);
}

function readTurnsMap(stateDir: string | undefined): Record<string, DesktopThreadTurn[]> {
  if (!stateDir) return {};
  const turnsFile = join(stateDir, 'thread-turns.json');
  if (!existsSync(turnsFile)) return {};
  try {
    const parsed = JSON.parse(readFileSync(turnsFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, DesktopThreadTurn[]>;
    }
  } catch {
    // ignore corrupt turn file
  }
  return {};
}

/**
 * Deterministic fallback revision digest for standalone Desktop clarification requests not yet
 * attached to a Process Flow execution node (still enforces staleness / `409 REVISION_MISMATCH`).
 */
export function computeDesktopClarificationFallbackDigest(input: {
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
        'p57:desk-clarif-rev:v1',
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

/**
 * Phase 57 (`V9-10`): Atomically appends **EXACTLY ONE** verified clarification reply turn into the
 * originating Desktop thread's `thread-turns.json` with durable `replyId <-> replyToRequestId <-> threadId`.
 */
export function appendDesktopClarificationReplyTurn(
  stateDir: string | undefined,
  input: {
    threadId: string;
    replyId: string;
    requestId: string;
    projectId: string;
    actorId: string;
    answer: string;
    answeredAt: string;
  },
): DesktopThreadTurn | null {
  if (!stateDir) return null;
  const turnsFile = join(stateDir, 'thread-turns.json');
  const map = readTurnsMap(stateDir);
  const existing = map[input.threadId] ?? [];
  const dup = existing.find((t) => t.replyId === input.replyId);
  if (dup) return dup;
  const turn: DesktopThreadTurn = {
    id: `turn_${input.replyId}`,
    threadId: input.threadId,
    role: 'user',
    content: input.answer,
    createdAt: input.answeredAt,
    replyId: input.replyId,
    replyToRequestId: input.requestId,
    projectId: input.projectId,
    authorId: input.actorId,
  };
  map[input.threadId] = [...existing, turn];
  atomicWriteJson(turnsFile, map);
  return turn;
}

function collabFilePath(stateDir: string): string {
  return join(stateDir, 'desktop-collaboration-v1.json');
}

function loadCollabState(stateDir: string): DesktopCollaborationState {
  const file = collabFilePath(stateDir);
  if (!existsSync(file)) {
    return { version: 1, reactions: [], savedPins: [], notificationPrefs: [], attachments: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<DesktopCollaborationState>;
    return {
      version: 1,
      reactions: Array.isArray(parsed.reactions) ? parsed.reactions : [],
      savedPins: Array.isArray(parsed.savedPins) ? parsed.savedPins : [],
      notificationPrefs: Array.isArray(parsed.notificationPrefs) ? parsed.notificationPrefs : [],
      attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
    };
  } catch {
    return { version: 1, reactions: [], savedPins: [], notificationPrefs: [], attachments: [] };
  }
}

function saveCollabState(stateDir: string, state: DesktopCollaborationState): void {
  atomicWriteJson(collabFilePath(stateDir), state);
}

function buildActorAliases(actorId: string): Set<string> {
  const out = new Set<string>();
  const trimmed = actorId.trim();
  if (!trimmed) return out;
  out.add(trimmed.toLowerCase());
  const parts = trimmed.split(/[:/]/).filter(Boolean);
  if (parts.length > 1) out.add(parts[parts.length - 1]!.toLowerCase());
  return out;
}

function sanitizeDesktopAttachmentMeta(att: DesktopAttachmentRecord): Record<string, unknown> {
  const cls = classifyArtifactPreview(att.mimeType, att.fileName, att.byteLength);
  return {
    attachment_id: att.attachmentId,
    thread_id: att.threadId,
    turn_id: att.turnId,
    file_name: att.fileName,
    mime_type: cls.mimeType,
    byte_length: att.byteLength,
    sha256: att.sha256,
    preview_kind: cls.kind,
    supports_inline_preview: cls.supportsInlinePreview,
    supports_range: cls.supportsRange,
    safe_download_only: cls.safeDownloadOnly,
    has_thumbnail: Boolean(att.thumbnailBase64),
    created_by: att.createdBy,
    created_at: att.createdAt,
  };
}

function summarizeDesktopReactions(
  reactions: DesktopReactionRecord[],
  threadId: string,
  actorId: string,
): Record<string, Array<{ emoji: string; count: number; reacted_by_me: boolean }>> {
  const byTurn = new Map<string, Map<string, { count: number; reacted: boolean }>>();
  for (const r of reactions) {
    if (r.threadId !== threadId) continue;
    let map = byTurn.get(r.turnId);
    if (!map) {
      map = new Map();
      byTurn.set(r.turnId, map);
    }
    const entry = map.get(r.emoji) ?? { count: 0, reacted: false };
    entry.count += 1;
    if (r.actorId === actorId) entry.reacted = true;
    map.set(r.emoji, entry);
  }
  const out: Record<string, Array<{ emoji: string; count: number; reacted_by_me: boolean }>> = {};
  for (const [turnId, map] of byTurn.entries()) {
    out[turnId] = [...map.entries()]
      .map(([emoji, info]) => ({ emoji, count: info.count, reacted_by_me: info.reacted }))
      .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
  }
  return out;
}

export interface DesktopCollaborationRouteDeps {
  manager: ThreadWorkbenchManager;
  projectStore?: DesktopProjectStore;
  stateDir: string;
  getActiveWorkspaceDir: () => string;
  operator?: OperatorRequestCheck;
  getOperatorIdentity?: (req: PanelRouteContext['req']) => string | null;
  nowMs?: () => number;
}

/**
 * Checks whether `actorId` currently has live read/write access to a Desktop Workbench thread,
 * enforcing live project membership for any project-bound thread (`root_thread_id` or `child_thread_id`).
 */
export function canDesktopActorAccessThread(
  deps: Pick<DesktopCollaborationRouteDeps, 'manager' | 'projectStore' | 'getActiveWorkspaceDir'>,
  threadId: string,
  actorId: string,
  action: 'read' | 'write',
): { ok: true; title: string; archived: boolean } | { ok: false; status: number; code: string; error: string } {
  const isShared = threadId === 'active' || threadId === 'active-workspace';
  const thread = isShared ? null : deps.manager.getThread(threadId);
  const wsDir = deps.getActiveWorkspaceDir();

  // Check if this thread belongs to a Desktop Project (root or child thread).
  if (deps.projectStore) {
    const inputs = deps.projectStore.getWorkspaceProcessFlowInputs(wsDir);
    const owningProject = inputs.projects.find(
      (p) =>
        p.root_thread_id === threadId ||
        inputs.requests.some((r) => r.project_id === p.project_id && (r.child_thread_id === threadId || r.root_thread_id === threadId)) ||
        inputs.outbox.some((o) => o.project_id === p.project_id && o.child_thread_id === threadId) ||
        (thread && (thread as unknown as { projectId?: string }).projectId === p.project_id),
    );
    if (owningProject) {
      const isOwner = actorId === owningProject.owner_id;
      const member = owningProject.members.find((m) => m.principalId === actorId);
      if (!isOwner) {
        if (!member || member.status !== 'active') {
          return {
            ok: false,
            status: 403,
            code: 'PROJECT_ACCESS_DENIED',
            error: `Actor "${actorId}" does not have active access to project thread "${threadId}".`,
          };
        }
        if (action === 'write' && member.role === 'viewer') {
          return {
            ok: false,
            status: 403,
            code: 'PROJECT_WRITE_FORBIDDEN',
            error: 'Viewers cannot modify project threads.',
          };
        }
      }
      if (action === 'write' && owningProject.status === 'archived') {
        return { ok: false, status: 409, code: 'PROJECT_ARCHIVED', error: 'Project is archived.' };
      }
      return {
        ok: true,
        title: thread?.title || owningProject.name || threadId,
        archived: Boolean(thread?.archived),
      };
    }
  }

  if (!isShared && !thread) {
    return { ok: false, status: 404, code: 'WORKBENCH_THREAD_NOT_FOUND', error: `Unknown thread "${threadId}".` };
  }
  if (action === 'write' && thread?.archived) {
    return { ok: false, status: 409, code: 'THREAD_ARCHIVED', error: `Thread "${thread.title}" is archived.` };
  }
  return {
    ok: true,
    title: thread?.title || 'Shared workspace',
    archived: Boolean(thread?.archived),
  };
}

export async function handleDesktopCollaborationRoutes(
  ctx: PanelRouteContext,
  deps: DesktopCollaborationRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson } = ctx;
  const collabMatch = path.match(/^\/api\/workbench\/collaboration(\/.*)$/);
  const threadSubMatch = path.match(
    /^\/api\/workbench\/threads\/([^/]+)\/(reactions|turns\/[^/]+\/reactions(?:\/[^/]+)?|saved|notifications|attachments(?:\/[^/]+(?:\/content)?)?)$/,
  );
  if (!collabMatch && !threadSubMatch) return false;

  res.setHeader('Cache-Control', 'private, no-store');
  const nowIso = () => new Date(deps.nowMs?.() ?? Date.now()).toISOString();

  const resolveActorId = (): string => {
    const custom = deps.getOperatorIdentity?.(req);
    if (custom && custom.trim()) return custom.trim();
    const fromHeader = String(req.headers['x-agent-os-operator-id'] ?? '').trim();
    if (fromHeader && !deps.operator) return fromHeader;
    return 'local-operator';
  };

  // Enforce paired operator session when an OperatorAuthority is active.
  // Mutations always require full `isOperatorBrowserRequest` (Origin + X-Agent-OS-Operator-Session).
  // Sensitive browser GET reads omit the `Origin` header per Fetch spec, so accept either full
  // `isOperatorBrowserRequest` OR a valid `hasOperatorSession` header on a same-origin loopback Host.
  const isMutation = method !== 'GET' && method !== 'HEAD';
  const isSensitiveRead =
    Boolean(threadSubMatch && threadSubMatch[2]!.startsWith('attachments')) ||
    Boolean(collabMatch);
  if (deps.operator) {
    if (isMutation) {
      if (refuseWithoutOperator(ctx, deps.operator, 'Workbench collaboration & artifact preview')) {
        return true;
      }
    } else if (isSensitiveRead) {
      const hostRaw = req.headers.host;
      const host = Array.isArray(hostRaw) ? hostRaw[0] : hostRaw;
      const isLoopbackHost = Boolean(host && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host));
      const sfsRaw = req.headers['sec-fetch-site'];
      const sfs = String(Array.isArray(sfsRaw) ? sfsRaw[0] : sfsRaw ?? '').trim().toLowerCase();
      const allowedRead =
        deps.operator.isOperatorBrowserRequest(req) ||
        (isLoopbackHost &&
          Boolean(deps.operator.hasOperatorSession?.(req)) &&
          (!sfs || sfs === 'same-origin' || sfs === 'none'));
      if (!allowedRead && refuseWithoutOperator(ctx, deps.operator, 'Workbench collaboration & artifact preview')) {
        return true;
      }
    }
  }
  const actorId = resolveActorId();

  // ── A. Workspace-level Desktop Collaboration Endpoints ──
  if (collabMatch) {
    const sub = collabMatch[1]!;

    // A1. Live ACL-scoped Full-Text Search (`GET /api/workbench/collaboration/search?q=...`)
    if (sub === '/search' && method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim();
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit ? Number(rawLimit) : 30;
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        sendJson(res, { ok: false, code: 'INVALID_LIMIT', error: 'limit must be 1..50.' }, 400, req);
        return true;
      }
      if (!q) {
        sendJson(res, { ok: true, query: '', total: 0, hits: [] }, 200, req);
        return true;
      }
      const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
      const turnsMap = readTurnsMap(deps.stateDir);
      const hits: Array<Record<string, unknown>> = [];
      for (const [tid, turns] of Object.entries(turnsMap)) {
        const acl = canDesktopActorAccessThread(deps, tid, actorId, 'read');
        if (!acl.ok) continue;
        for (const t of turns) {
          const hay = `${t.content} ${t.authorId ?? t.role}`.toLowerCase();
          if (terms.every((term) => hay.includes(term))) {
            hits.push({
              turn_id: t.id,
              thread_id: tid,
              thread_title: acl.title,
              author_id: t.authorId ?? t.role,
              snippet: String(t.content ?? '').slice(0, 220),
              created_at: t.createdAt,
            });
          }
        }
      }
      hits.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      sendJson(res, { ok: true, query: q, total: hits.length, hits: hits.slice(0, limit) }, 200, req);
      return true;
    }

    // A2. Personal Scoped Mentions (`GET /api/workbench/collaboration/mentions`)
    if (sub === '/mentions' && method === 'GET') {
      const aliases = buildActorAliases(actorId);
      const turnsMap = readTurnsMap(deps.stateDir);
      const state = loadCollabState(deps.stateDir);
      const prefMap = new Map(
        state.notificationPrefs.filter((p) => p.actorId === actorId).map((p) => [p.threadId, p.mode]),
      );
      const mentions: Array<Record<string, unknown>> = [];
      for (const [tid, turns] of Object.entries(turnsMap)) {
        const acl = canDesktopActorAccessThread(deps, tid, actorId, 'read');
        if (!acl.ok) continue;
        const mode = prefMap.get(tid) ?? 'follow';
        for (const t of turns) {
          const toks = extractMentionTokens(t.content);
          for (const tok of toks) {
            if (!aliases.has(tok.toLowerCase())) continue;
            mentions.push({
              mention_id: `dmnt_${t.id}_${tok}`,
              thread_id: tid,
              thread_title: acl.title,
              turn_id: t.id,
              mentioned_principal: tok,
              author_id: t.authorId ?? t.role,
              snippet: String(t.content ?? '').slice(0, 200),
              created_at: t.createdAt,
              notification_mode: mode,
              muted: mode === 'mute',
            });
          }
        }
      }
      mentions.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      sendJson(
        res,
        {
          ok: true,
          total: mentions.length,
          unmuted_count: mentions.filter((m) => !m.muted).length,
          mentions: mentions.slice(0, 50),
        },
        200,
        req,
      );
      return true;
    }

    // A3. Saved / Pinned Threads (`GET /api/workbench/collaboration/saved-threads`)
    if (sub === '/saved-threads' && method === 'GET') {
      const state = loadCollabState(deps.stateDir);
      const prefMap = new Map(
        state.notificationPrefs.filter((p) => p.actorId === actorId).map((p) => [p.threadId, p.mode]),
      );
      const savedThreads: Array<Record<string, unknown>> = [];
      for (const pin of state.savedPins) {
        if (pin.actorId !== actorId) continue;
        const acl = canDesktopActorAccessThread(deps, pin.threadId, actorId, 'read');
        if (!acl.ok) continue;
        savedThreads.push({
          thread_id: pin.threadId,
          title: acl.title,
          archived: acl.archived,
          saved_at: pin.savedAt,
          notification_mode: prefMap.get(pin.threadId) ?? 'follow',
        });
      }
      savedThreads.sort((a, b) => String(b.saved_at).localeCompare(String(a.saved_at)));
      sendJson(res, { ok: true, total: savedThreads.length, saved_threads: savedThreads }, 200, req);
      return true;
    }

    // A4. Notification Prefs (`GET /api/workbench/collaboration/notifications`)
    if (sub === '/notifications' && method === 'GET') {
      const state = loadCollabState(deps.stateDir);
      const prefs: Array<Record<string, unknown>> = [];
      for (const p of state.notificationPrefs) {
        if (p.actorId !== actorId) continue;
        const acl = canDesktopActorAccessThread(deps, p.threadId, actorId, 'read');
        if (!acl.ok) continue;
        prefs.push({
          thread_id: p.threadId,
          title: acl.title,
          mode: p.mode,
          updated_at: p.updatedAt,
        });
      }
      sendJson(res, { ok: true, total: prefs.length, preferences: prefs }, 200, req);
      return true;
    }

    return false;
  }

  // ── B. Thread-Scoped Desktop Collaboration & Preview Routes ──
  const threadId = decodeURIComponent(threadSubMatch![1]!);
  const tail = threadSubMatch![2]!;

  // B1. Reactions
  if (tail === 'reactions' && method === 'GET') {
    const acl = canDesktopActorAccessThread(deps, threadId, actorId, 'read');
    if (!acl.ok) {
      sendJson(res, { ok: false, code: acl.code, error: acl.error }, acl.status, req);
      return true;
    }
    const state = loadCollabState(deps.stateDir);
    sendJson(res, { ok: true, thread_id: threadId, by_turn: summarizeDesktopReactions(state.reactions, threadId, actorId) }, 200, req);
    return true;
  }

  const reactMatch = tail.match(/^turns\/([^/]+)\/reactions(?:\/([^/]+))?$/);
  if (reactMatch && (method === 'POST' || method === 'DELETE')) {
    const acl = canDesktopActorAccessThread(deps, threadId, actorId, 'write');
    if (!acl.ok) {
      sendJson(res, { ok: false, code: acl.code, error: acl.error }, acl.status, req);
      return true;
    }
    const turnId = decodeURIComponent(reactMatch[1]!);
    const turns = readTurnsMap(deps.stateDir)[threadId] ?? [];
    if (!turns.some((t) => t.id === turnId)) {
      sendJson(res, { ok: false, code: 'TURN_NOT_FOUND', error: `Turn "${turnId}" not found in thread "${threadId}".` }, 404, req);
      return true;
    }
    let emoji = reactMatch[2] ? decodeURIComponent(reactMatch[2]) : '';
    let action: 'add' | 'remove' = method === 'DELETE' ? 'remove' : 'add';
    if (method === 'POST') {
      const body = await parseBody(req);
      emoji = typeof body.emoji === 'string' ? body.emoji.trim() : '';
      if (body.action === 'remove') action = 'remove';
    }
    if (!emoji || emoji.length > 16 || /[<>"'\r\n\0]/.test(emoji)) {
      sendJson(res, { ok: false, code: 'INVALID_EMOJI', error: 'emoji must be 1..16 valid characters.' }, 400, req);
      return true;
    }
    const state = loadCollabState(deps.stateDir);
    if (action === 'remove') {
      state.reactions = state.reactions.filter(
        (r) => !(r.threadId === threadId && r.turnId === turnId && r.emoji === emoji && r.actorId === actorId),
      );
    } else {
      const distinct = new Set(state.reactions.filter((r) => r.threadId === threadId && r.turnId === turnId).map((r) => r.emoji));
      if (!distinct.has(emoji) && distinct.size >= MAX_REACTIONS_PER_TURN) {
        sendJson(res, { ok: false, code: 'REACTION_LIMIT_REACHED', error: `At most ${MAX_REACTIONS_PER_TURN} distinct emojis per turn.` }, 400, req);
        return true;
      }
      if (!state.reactions.some((r) => r.threadId === threadId && r.turnId === turnId && r.emoji === emoji && r.actorId === actorId)) {
        state.reactions.push({ threadId, turnId, emoji, actorId, createdAt: nowIso() });
      }
    }
    saveCollabState(deps.stateDir, state);
    const summary = summarizeDesktopReactions(state.reactions, threadId, actorId);
    sendJson(res, { ok: true, thread_id: threadId, turn_id: turnId, reactions: summary[turnId] ?? [] }, 200, req);
    return true;
  }

  // B2. Saved / Pinned Thread (independent of notification prefs!)
  if (tail === 'saved' && (method === 'PUT' || method === 'DELETE')) {
    const acl = canDesktopActorAccessThread(deps, threadId, actorId, 'read');
    if (!acl.ok) {
      sendJson(res, { ok: false, code: acl.code, error: acl.error }, acl.status, req);
      return true;
    }
    let saved = method === 'PUT';
    if (method === 'PUT') {
      const body = await parseBody(req);
      if (typeof body.saved === 'boolean') saved = body.saved;
    }
    const state = loadCollabState(deps.stateDir);
    state.savedPins = state.savedPins.filter((p) => !(p.threadId === threadId && p.actorId === actorId));
    if (saved) state.savedPins.push({ threadId, actorId, savedAt: nowIso() });
    saveCollabState(deps.stateDir, state);
    const pref = state.notificationPrefs.find((p) => p.threadId === threadId && p.actorId === actorId);
    sendJson(res, { ok: true, thread_id: threadId, saved, notification_mode: pref?.mode ?? 'follow' }, 200, req);
    return true;
  }

  // B3. Notification Preference (independent of Saved/Pinned!)
  if (tail === 'notifications' && method === 'PUT') {
    const acl = canDesktopActorAccessThread(deps, threadId, actorId, 'read');
    if (!acl.ok) {
      sendJson(res, { ok: false, code: acl.code, error: acl.error }, acl.status, req);
      return true;
    }
    const body = await parseBody(req);
    const mode = String(body.mode ?? '').trim() as ThreadNotificationMode;
    if (!VALID_NOTIFICATION_MODES.has(mode)) {
      sendJson(res, { ok: false, code: 'INVALID_NOTIFICATION_MODE', error: 'mode must be follow, mentions_only, or mute.' }, 400, req);
      return true;
    }
    const state = loadCollabState(deps.stateDir);
    const updatedAt = nowIso();
    state.notificationPrefs = state.notificationPrefs.filter((p) => !(p.threadId === threadId && p.actorId === actorId));
    state.notificationPrefs.push({ threadId, actorId, mode, updatedAt });
    saveCollabState(deps.stateDir, state);
    const isSaved = state.savedPins.some((p) => p.threadId === threadId && p.actorId === actorId);
    sendJson(res, { ok: true, thread_id: threadId, mode, updated_at: updatedAt, saved: isSaved }, 200, req);
    return true;
  }

  // B4. Attachments List / Upload
  if (tail === 'attachments') {
    if (method === 'GET') {
      const acl = canDesktopActorAccessThread(deps, threadId, actorId, 'read');
      if (!acl.ok) {
        sendJson(res, { ok: false, code: acl.code, error: acl.error }, acl.status, req);
        return true;
      }
      const state = loadCollabState(deps.stateDir);
      const list = state.attachments.filter((a) => a.threadId === threadId).map(sanitizeDesktopAttachmentMeta);
      sendJson(res, { ok: true, thread_id: threadId, attachments: list }, 200, req);
      return true;
    }
    if (method === 'POST') {
      const acl = canDesktopActorAccessThread(deps, threadId, actorId, 'write');
      if (!acl.ok) {
        sendJson(res, { ok: false, code: acl.code, error: acl.error }, acl.status, req);
        return true;
      }
      const body = await parseBody(req);
      const fileName = sanitizeDownloadFilename(typeof body.file_name === 'string' ? body.file_name : '');
      const contentBase64 = typeof body.content_base64 === 'string' ? body.content_base64.trim() : '';
      if (!fileName || !contentBase64 || !/^[A-Za-z0-9+/=\s]+$/.test(contentBase64)) {
        sendJson(res, { ok: false, code: 'INVALID_ATTACHMENT', error: 'file_name and valid base64 content_base64 required.' }, 400, req);
        return true;
      }
      const normalizedB64 = contentBase64.replace(/\s+/g, '');
      const rawBuf = Buffer.from(normalizedB64, 'base64');
      if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_PREVIEW_MEDIA_BYTES) {
        sendJson(res, { ok: false, code: 'ATTACHMENT_TOO_LARGE', error: `Attachment exceeds ${MAX_PREVIEW_MEDIA_BYTES} bytes.` }, 413, req);
        return true;
      }
      let thumbB64: string | null = null;
      let thumbMime: string | null = null;
      if (typeof body.thumbnail_base64 === 'string' && body.thumbnail_base64.trim()) {
        const cleanThumb = body.thumbnail_base64.trim().replace(/\s+/g, '');
        const thumbBuf = Buffer.from(cleanThumb, 'base64');
        if (thumbBuf.byteLength > MAX_THUMBNAIL_BYTES) {
          sendJson(res, { ok: false, code: 'THUMBNAIL_TOO_LARGE', error: `Thumbnail exceeds ${MAX_THUMBNAIL_BYTES} bytes.` }, 413, req);
          return true;
        }
        thumbB64 = cleanThumb;
        thumbMime = normalizeAttachmentMime(typeof body.thumbnail_mime_type === 'string' ? body.thumbnail_mime_type : 'image/png', 'thumb.png');
      }
      const mimeType = normalizeAttachmentMime(typeof body.mime_type === 'string' ? body.mime_type : undefined, fileName);
      const record: DesktopAttachmentRecord = {
        attachmentId: `datt_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        threadId,
        turnId: typeof body.turn_id === 'string' && body.turn_id.trim() ? body.turn_id.trim() : null,
        fileName,
        mimeType,
        byteLength: rawBuf.byteLength,
        sha256: createHash('sha256').update(rawBuf).digest('hex'),
        contentBase64: normalizedB64,
        thumbnailBase64: thumbB64,
        thumbnailMimeType: thumbMime,
        createdBy: actorId,
        createdAt: nowIso(),
      };
      const state = loadCollabState(deps.stateDir);
      state.attachments.push(record);
      saveCollabState(deps.stateDir, state);
      sendJson(res, { ok: true, attachment: sanitizeDesktopAttachmentMeta(record) }, 201, req);
      return true;
    }
    sendJson(res, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'GET or POST required.' }, 405, req);
    return true;
  }

  // B5. Attachment Content, Thumbnail, Sanitized HTML Preview & HTTP `Range` (`206`)
  const contentMatch = tail.match(/^attachments\/([^/]+)\/content$/);
  if (contentMatch && (method === 'GET' || method === 'HEAD')) {
    const acl = canDesktopActorAccessThread(deps, threadId, actorId, 'read');
    if (!acl.ok) {
      sendJson(res, { ok: false, code: acl.code, error: acl.error }, acl.status, req);
      return true;
    }
    const attachmentId = decodeURIComponent(contentMatch[1]!);
    const state = loadCollabState(deps.stateDir);
    const att = state.attachments.find((a) => a.threadId === threadId && a.attachmentId === attachmentId);
    if (!att) {
      sendJson(res, { ok: false, code: 'ATTACHMENT_NOT_FOUND', error: `Attachment "${attachmentId}" not found.` }, 404, req);
      return true;
    }
    const variant = (url.searchParams.get('variant') ?? 'full').toLowerCase();
    const forceDownload = url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true';
    const cls = classifyArtifactPreview(att.mimeType, att.fileName, att.byteLength);
    const safeName = sanitizeDownloadFilename(att.fileName);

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
      if (!att.thumbnailBase64) {
        sendJson(res, { ok: false, code: 'THUMBNAIL_NOT_FOUND', error: 'No thumbnail stored.' }, 404, req);
        return true;
      }
      outBuf = Buffer.from(att.thumbnailBase64, 'base64');
      contentType = att.thumbnailMimeType || 'image/png';
    } else if (variant === 'preview' && cls.kind === 'html' && !forceDownload) {
      if (cls.safeDownloadOnly) {
        sendJson(res, { ok: false, code: 'PREVIEW_SIZE_EXCEEDED', error: 'HTML exceeds decoded preview size cap.' }, 413, req);
        return true;
      }
      const rawHtml = Buffer.from(att.contentBase64, 'base64').toString('utf8');
      outBuf = Buffer.from(sanitizeHtmlForSandboxedPreview(rawHtml), 'utf8');
      contentType = 'text/html; charset=utf-8';
      extraHeaders['Content-Security-Policy'] = SANDBOXED_HTML_PREVIEW_CSP;
    } else {
      outBuf = Buffer.from(att.contentBase64, 'base64');
      contentType = cls.mimeType;
      if (forceDownload || cls.safeDownloadOnly || cls.kind === 'html') {
        extraHeaders['Content-Disposition'] = `attachment; filename="${safeName}"`;
        if (cls.kind === 'html') extraHeaders['Content-Security-Policy'] = SANDBOXED_HTML_PREVIEW_CSP;
      }
    }

    const rangeRes = parseHttpByteRange(req.headers.range, outBuf.byteLength);
    if (rangeRes.kind === 'unsatisfiable') {
      res.writeHead(416, { ...extraHeaders, 'Content-Range': `bytes */${outBuf.byteLength}` });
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
      res.end(method === 'HEAD' ? undefined : slice);
      return true;
    }
    res.writeHead(200, { ...extraHeaders, 'Content-Type': contentType, 'Content-Length': String(outBuf.byteLength) });
    res.end(method === 'HEAD' ? undefined : outBuf);
    return true;
  }

  return false;
}
