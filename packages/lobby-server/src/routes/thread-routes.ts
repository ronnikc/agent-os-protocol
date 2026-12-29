// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 43 / Sprint 43.0.1 — Unified Thread Protocol, Per-Thread Boss Routing,
 * Bounded Cursor Pagination, Separately Authorized Bounded Export, Non-Destructive Archiving,
 * Canonical Team Preset Provenance, and Exact 6-Role x Visibility x Cross-Thread Authorization.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import {
  checkedThreadMarkup, DEFAULT_ROOM_ID,
  LOBBY_MESSAGE_TYPES,
  isAgentEligibleForThread,
  isLobbyMessageType,
  isThreadBossMode,
  isThreadLifecycleStatus,
  isThreadVisibility,
  normalizeLobbyThread,
  resolveEffectiveThreadBoss,
  resolveProjectEffectiveBoss,
  shouldThreadDispatchBroadcast,
  type LobbyEventType,
  type LobbyMessage,
  type LobbyRoom,
  type LobbySession,
  type LobbyThread,
  type LobbyToAgentMessage,
  type ProjectRecord,
  type ThreadBossMode,
  type ThreadLifecycleStatus,
  type ThreadTeamPresetProvenance,
  type ThreadVisibility,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import {
  canActorAccessRoomWithProjectScope,
  resolveAndAuthorizeProjectScope,
  resolveLiveLobbyActor,
  type ProjectScopeResolverContext,
} from './project-scope.js';

export const THREAD_LIST_DEFAULT_LIMIT = 50;
export const THREAD_LIST_MAX_LIMIT = 100;
export const MESSAGE_LIST_DEFAULT_LIMIT = 100;
export const MESSAGE_LIST_MAX_LIMIT = 250;
export const EXPORT_DEFAULT_LIMIT = 250;
export const EXPORT_MAX_LIMIT = 500;
const EXPORT_RATE_LIMIT_MAX_PAGES = 20;
const EXPORT_RATE_LIMIT_WINDOW_MS = 60_000;

export type ThreadActorRole = 'visitor' | 'guest' | 'invited' | 'revoked' | 'expired' | 'member' | 'owner' | 'admin';

export interface CanonicalTeamPreset {
  preset_id: string;
  name: string;
  description: string;
  agents: string[];
  agent_count: number;
  revision: string;
}

export interface ThreadRouteDeps {
  path: string;
  url: URL;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  recordEvent: (lobbyId: string, type: LobbyEventType, actorId: string, detail?: Record<string, unknown>) => Promise<void>;
  validateLobbyMessageContent: (content: string) => { ok: true; content: string; redacted?: boolean; categories?: string[] } | { ok: false; error: string };
  dispatchMessageToThread: (lobbyId: string, thread: LobbyThread, message: LobbyMessage, lobbyBossAgentId?: string | null) => Promise<string[]>;
  interruptThreadAgentDispatches?: (lobbyId: string, threadId: string, removedAgents: string[]) => void;
  onThreadMutated?: (lobbyId: string, threadId: string) => Promise<void>;
  relayMessage?: (lobbyId: string, message: LobbyMessage) => void;
  exportRateLimiter: Map<string, number[]>;
  presetsPath?: string;
}

let cachedPresets: { mtimeKey: string; presets: CanonicalTeamPreset[] } | null = null;

export function loadCanonicalTeamPresets(customPath?: string): CanonicalTeamPreset[] {
  const candidates = [
    customPath,
    join(process.cwd(), 'agent-os', 'sub-agents', 'presets.json'),
  ].filter((p): p is string => Boolean(p));

  const target = candidates.find((p) => existsSync(p));
  if (!target) return [];

  try {
    const rawText = readFileSync(target, 'utf8');
    const digest = createHash('sha256').update(rawText).digest('hex');
    if (cachedPresets && cachedPresets.mtimeKey === `${target}:${digest}`) {
      return cachedPresets.presets;
    }
    const parsed = JSON.parse(rawText) as Record<string, { name?: string; description?: string; agents?: string[] }>;
    const presets: CanonicalTeamPreset[] = [];
    for (const [presetId, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== 'object') continue;
      const agents = Array.isArray(entry.agents)
        ? [...new Set(entry.agents.map((a) => String(a).trim()).filter(Boolean))]
        : [];
      const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : presetId;
      const description = typeof entry.description === 'string' ? entry.description.trim() : '';
      const canonicalPayload = JSON.stringify({ preset_id: presetId, name, description, agents });
      const revision = createHash('sha256').update(canonicalPayload).digest('hex');
      presets.push({
        preset_id: presetId,
        name,
        description,
        agents,
        agent_count: agents.length,
        revision,
      });
    }
    cachedPresets = { mtimeKey: `${target}:${digest}`, presets };
    return presets;
  } catch {
    return [];
  }
}

export function parseBoundedLimit(
  raw: string | null,
  defaultLimit: number,
  maxLimit: number,
): { ok: true; limit: number } | { ok: false; status: number; code: string; error: string } {
  if (raw === null || raw === '') return { ok: true, limit: defaultLimit };
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'all' || trimmed === '*' || trimmed === 'infinity') {
    return {
      ok: false,
      status: 400,
      code: 'BOUNDED_PAGINATION_REQUIRED',
      error: `Unbounded reads (?limit=${raw}) are disabled. Use bounded pagination (1..${maxLimit}) or the Owner/Admin /export route.`,
    };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      status: 400,
      code: 'BOUNDED_PAGINATION_REQUIRED',
      error: `Invalid limit "${raw}". Expected an integer between 1 and ${maxLimit}.`,
    };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxLimit) {
    return {
      ok: false,
      status: 400,
      code: 'BOUNDED_PAGINATION_REQUIRED',
      error: `Limit ${parsed} exceeds bounded page range (1..${maxLimit}).`,
    };
  }
  return { ok: true, limit: parsed };
}

async function resolveThreadActor(deps: ThreadRouteDeps, lobby: LobbySession): Promise<{ role: ThreadActorRole; identity: string | null }> {
  if (deps.isVerifiedPlatformAdminReq) {
    return { role: 'admin', identity: deps.verifiedAdminIdentity ?? deps.sessionIdentity(lobby.lobby_id) ?? 'platform-admin' };
  }
  const identity = deps.sessionIdentity(lobby.lobby_id);
  if (!identity) return { role: 'visitor', identity: null };
  const member = await deps.store.getMember(lobby.lobby_id, identity);
  const memberStatus = String(member?.status ?? '');
  if (memberStatus === 'revoked') return { role: 'revoked', identity };
  if (memberStatus === 'invited' || memberStatus === 'pending') return { role: 'invited', identity };
  if (member?.expires_at && Date.parse(member.expires_at) <= Date.now()) return { role: 'expired', identity };
  const mgr = await deps.isLobbyManager(deps.store, lobby.lobby_id, identity);
  if (mgr || (memberStatus === 'active' && member?.role === 'owner')) return { role: 'owner', identity };
  const memberRole = String(member?.role ?? '');
  if (memberStatus === 'active' && !['viewer', 'guest', 'observer'].includes(memberRole)) {
    return { role: 'member', identity };
  }
  return { role: 'guest', identity };
}

function isManagerRole(role: ThreadActorRole): boolean {
  return role === 'owner' || role === 'admin';
}

function isActiveMemberOrHigher(role: ThreadActorRole): boolean {
  return role === 'member' || role === 'owner' || role === 'admin';
}

function isPublicReadOnlyRole(role: ThreadActorRole): boolean {
  return role === 'visitor' || role === 'guest' || role === 'invited' || role === 'revoked' || role === 'expired';
}

function canMemberAccessThread(thread: LobbyThread, identity: string, role: ThreadActorRole): boolean {
  if (isManagerRole(role)) return true;
  if (role !== 'member') return false;
  // If room explicitly restricts allowed_agents/allowed_roles and includes human DIDs, honor it;
  // default workspace threads are readable/writable by active workspace members.
  if (Array.isArray(thread.allowed_roles) && thread.allowed_roles.length > 0) {
    const allowed = new Set(thread.allowed_roles.map((r) => r.toLowerCase()));
    if (!allowed.has('member') && !allowed.has('operator') && !allowed.has('contributor') && !allowed.has('all') && !allowed.has(identity.toLowerCase())) {
      return false;
    }
  }
  return true;
}

function redactThreadForPublic(thread: LobbyThread, lobbyBossAgentId?: string | null, stats?: { messageCount: number; latestPreview?: string; latestAt?: string }): Record<string, unknown> {
  const { effectiveBossAgentId } = resolveEffectiveThreadBoss(thread, lobbyBossAgentId);
  return {
    thread_id: thread.thread_id,
    room_id: thread.room_id,
    lobby_id: thread.lobby_id,
    name: thread.name,
    title: thread.title,
    description: thread.description,
    goal: thread.goal,
    visibility: thread.visibility,
    boss_mode: thread.boss_mode,
    effective_boss_agent_id: effectiveBossAgentId,
    assigned_agent_count: thread.assigned_agents.length,
    status: thread.status,
    revision: thread.revision,
    created_at: thread.created_at,
    updated_at: thread.updated_at,
    redacted: true,
    ...(stats ? { message_count: stats.messageCount, latest_preview: stats.latestPreview ?? null, latest_message_at: stats.latestAt ?? null } : {}),
  };
}

function formatFullThread(
  thread: LobbyThread,
  lobbyBossAgentId?: string | null,
  stats?: { messageCount: number; latestPreview?: string; latestAt?: string },
  project?: ProjectRecord | null,
): Record<string, unknown> {
  const effectiveBossAgentId = project
    ? resolveProjectEffectiveBoss(thread, project).effectiveBossAgentId
    : resolveEffectiveThreadBoss(thread, lobbyBossAgentId).effectiveBossAgentId;
  return {
    ...thread,
    effective_boss_agent_id: effectiveBossAgentId,
    assigned_agent_count: thread.assigned_agents.length,
    ...(stats ? { message_count: stats.messageCount, latest_preview: stats.latestPreview ?? null, latest_message_at: stats.latestAt ?? null } : {}),
  };
}

function redactMessageForPublic(msg: LobbyMessage): Record<string, unknown> {
  return {
    message_id: msg.message_id,
    seq: msg.seq,
    from_agent_id: msg.from_agent_id,
    to_agent_id: msg.to_agent_id,
    message_type: msg.message_type,
    content: msg.content,
    created_at: msg.created_at,
    room_id: msg.room_id ?? DEFAULT_ROOM_ID,
    thread_id: msg.thread_id ?? msg.room_id ?? DEFAULT_ROOM_ID,
    redacted: true,
  };
}

function slugifyThreadId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/**
 * Handles all Phase 43 Thread & Preset routes under `/api/v1/agent-lobby/lobbies/:id/(threads|presets)`.
 * Returns `true` if the request matched and was handled.
 */
export async function handleThreadRoutes(deps: ThreadRouteDeps): Promise<boolean> {
  const { path, url, req, store, scopedLobby, json, readBody, recordEvent } = deps;

  // ── GET /api/v1/agent-lobby/lobbies/:id/presets ──
  const presetsMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/presets$/);
  if (presetsMatch) {
    if (req.method !== 'GET') {
      json({ error: 'method not allowed' }, 405);
      return true;
    }
    const lobbyId = presetsMatch[1];
    const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
    if (!lobby) {
      json({ error: 'lobby not found' }, 404);
      return true;
    }
    const actor = await resolveThreadActor(deps, lobby);
    if (lobby.visibility === 'private' && !isActiveMemberOrHigher(actor.role)) {
      json({ error: actor.role === 'visitor' ? 'authentication required' : 'private lobby membership required' }, actor.role === 'visitor' ? 401 : 403);
      return true;
    }
    const all = loadCanonicalTeamPresets(deps.presetsPath);
    if (isPublicReadOnlyRole(actor.role)) {
      json({
        presets: all.map((p) => ({
          preset_id: p.preset_id,
          name: p.name,
          description: p.description,
          agent_count: p.agent_count,
          revision: p.revision,
          redacted: true,
        })),
      });
      return true;
    }
    json({ presets: all });
    return true;
  }

  // ── Match /api/v1/agent-lobby/lobbies/:id/threads[/:threadId[/(messages|export)]] ──
  const threadMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/threads(?:\/([^/]+)(?:\/(messages|export))?)?$/);
  if (!threadMatch) return false;

  const lobbyId = threadMatch[1];
  const rawThreadId = threadMatch[2] ? decodeURIComponent(threadMatch[2]) : undefined;
  const sub = threadMatch[3];
  const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
  if (!lobby) {
    json({ error: 'lobby not found' }, 404);
    return true;
  }

  const actor = await resolveThreadActor(deps, lobby);

  // Defensive Private Lobby gate across ALL thread routes
  if (lobby.visibility === 'private' && !isActiveMemberOrHigher(actor.role)) {
    json(
      {
        error: actor.role === 'visitor' ? 'authentication required' : 'private lobby membership required',
        code: actor.role === 'revoked' ? 'MEMBERSHIP_REVOKED' : actor.role === 'visitor' ? 'AUTH_REQUIRED' : 'ROLE_FORBIDDEN',
      },
      actor.role === 'visitor' ? 401 : 403,
    );
    return true;
  }

  // ── Collection routes: GET /threads & POST /threads ──
  if (!rawThreadId) {
    if (req.method === 'GET') {
      const limitCheck = parseBoundedLimit(url.searchParams.get('limit'), THREAD_LIST_DEFAULT_LIMIT, THREAD_LIST_MAX_LIMIT);
      if (!limitCheck.ok) {
        json({ error: limitCheck.error, code: limitCheck.code }, limitCheck.status);
        return true;
      }
      const statusFilter = url.searchParams.get('status')?.trim().toLowerCase() || '';
      const q = url.searchParams.get('q')?.trim().toLowerCase() || '';
      const projectFilter = url.searchParams.get('project_id')?.trim() || '';
      const rawOffset = url.searchParams.get('cursor') ?? url.searchParams.get('offset') ?? '0';
      const offset = /^\d+$/.test(rawOffset) ? Number.parseInt(rawOffset, 10) : 0;

      const scopeCtx: ProjectScopeResolverContext = {
        store,
        scopedLobby: lobby,
        isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
        verifiedAdminIdentity: deps.verifiedAdminIdentity,
        sessionIdentity: deps.sessionIdentity,
        isLobbyManager: deps.isLobbyManager,
      };
      const liveActor = await resolveLiveLobbyActor(scopeCtx, lobby);

      if (projectFilter) {
        const projCheck = await resolveAndAuthorizeProjectScope(scopeCtx, {
          lobbyId,
          projectId: projectFilter,
          action: 'read',
        });
        if (!projCheck.ok) {
          json({ error: projCheck.error, code: projCheck.code }, projCheck.status);
          return true;
        }
        if (projCheck.redacted) {
          json({ error: 'Project threads are private to authorized project members.', code: 'PROJECT_THREAD_PRIVATE' }, 403);
          return true;
        }
      }

      const rooms = await store.listRooms(lobbyId);
      const msgStats = await store.getThreadMessageStats(lobbyId);
      const projectCache = new Map<string, ProjectRecord | null>();
      const getProjectCached = async (pid: string): Promise<ProjectRecord | null> => {
        if (!projectCache.has(pid)) {
          projectCache.set(pid, (await store.getProject(lobbyId, pid)) ?? null);
        }
        return projectCache.get(pid) ?? null;
      };

      const normalizedAll = rooms.map((r) => normalizeLobbyThread(r, lobby.visibility));
      let threads: LobbyThread[] = [];

      // Visibility, role & Phase 47 Project Scope filtering (never leak private project threads)
      for (const t of normalizedAll) {
        if (projectFilter && t.project_id !== projectFilter) continue;
        if (t.project_id) {
          if (await canActorAccessRoomWithProjectScope(store, lobbyId, t, liveActor)) {
            threads.push(t);
          }
          continue;
        }
        if (isPublicReadOnlyRole(actor.role)) {
          if (t.visibility === 'public') threads.push(t);
        } else if (actor.role === 'member' && actor.identity) {
          if (canMemberAccessThread(t, actor.identity, actor.role)) threads.push(t);
        } else {
          threads.push(t);
        }
      }

      if (statusFilter && statusFilter !== 'all' && isThreadLifecycleStatus(statusFilter)) {
        threads = threads.filter((t) => t.status === statusFilter);
      }
      if (q) {
        threads = threads.filter(
          (t) =>
            t.thread_id.toLowerCase().includes(q) ||
            t.title.toLowerCase().includes(q) ||
            (t.goal ?? '').toLowerCase().includes(q) ||
            (t.description ?? '').toLowerCase().includes(q),
        );
      }

      // Pin #general first, then most recently updated
      threads.sort((a, b) => {
        if (a.thread_id === DEFAULT_ROOM_ID) return -1;
        if (b.thread_id === DEFAULT_ROOM_ID) return 1;
        return (b.updated_at || b.created_at).localeCompare(a.updated_at || a.created_at);
      });

      const total = threads.length;
      const page = threads.slice(offset, offset + limitCheck.limit);
      const nextCursor = offset + page.length < total ? String(offset + page.length) : null;
      const redactedMode = isPublicReadOnlyRole(actor.role);

      const formattedPage: Array<Record<string, unknown>> = [];
      for (const t of page) {
        const proj = t.project_id ? await getProjectCached(t.project_id) : null;
        formattedPage.push(
          redactedMode
            ? redactThreadForPublic(t, lobby.boss_agent_id, msgStats.get(t.thread_id) ?? { messageCount: 0 })
            : formatFullThread(t, lobby.boss_agent_id, msgStats.get(t.thread_id) ?? { messageCount: 0 }, proj),
        );
      }

      json({
        threads: formattedPage,
        total,
        truncated: nextCursor !== null,
        next_cursor: nextCursor,
      });
      return true;
    }

    if (req.method === 'POST') {
      if (actor.role === 'visitor') {
        json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
        return true;
      }
      if (actor.role === 'revoked') {
        json({ error: 'lobby membership is revoked', code: 'MEMBERSHIP_REVOKED' }, 403);
        return true;
      }
      if (!isManagerRole(actor.role)) {
        if (actor.role !== 'member' || !lobby.allow_member_threads) {
          json({ error: `role "${actor.role}" is not authorized to create threads`, code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
      }
      if (lobby.status !== 'active') {
        json({ error: 'lobby is not active', code: 'LOBBY_INACTIVE' }, 409);
        return true;
      }

      const body = await readBody(req);
      if (body.project_id !== undefined && body.project_id !== null && String(body.project_id).trim() !== '') {
        json(
          {
            error: 'Project threads must be created through /projects/:projectId/threads to enforce depth, concurrency, and CAS invariants.',
            code: 'USE_PROJECT_THREADS_ENDPOINT',
          },
          400,
        );
        return true;
      }
      const idempotencyKey = typeof body.idempotency_key === 'string' && body.idempotency_key.trim()
        ? body.idempotency_key.trim().slice(0, 128)
        : undefined;

      // Check idempotency key deduplication before validating duplicate IDs
      if (idempotencyKey) {
        const existingRooms = await store.listRooms(lobbyId);
        const dup = existingRooms.find((r) => r.idempotency_key === idempotencyKey);
        if (dup) {
          const normalizedDup = normalizeLobbyThread(dup, lobby.visibility);
          json({ thread: formatFullThread(normalizedDup, lobby.boss_agent_id), deduplicated: true }, 200);
          return true;
        }
      }

      // Check thread_id vs room_id disagreement (fail closed 409 THREAD_ROOM_MISMATCH)
      const bodyThreadId = typeof body.thread_id === 'string' && body.thread_id.trim() ? body.thread_id.trim().toLowerCase() : undefined;
      const bodyRoomId = typeof body.room_id === 'string' && body.room_id.trim() ? body.room_id.trim().toLowerCase() : undefined;
      if (bodyThreadId && bodyRoomId && bodyThreadId !== bodyRoomId) {
        json(
          { error: `thread_id ("${bodyThreadId}") and room_id ("${bodyRoomId}") disagree`, code: 'THREAD_ROOM_MISMATCH' },
          409,
        );
        return true;
      }

      const rawTitle = typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 100)
        : typeof body.name === 'string' && body.name.trim()
          ? body.name.trim().slice(0, 100)
          : '';

      const requestedId = bodyThreadId || bodyRoomId || (rawTitle ? `${slugifyThreadId(rawTitle)}-${randomUUID().slice(0, 6)}` : '');
      if (!requestedId || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(requestedId)) {
        json({ error: 'valid title, thread_id, or name is required (alphanumeric/dash/underscore)', code: 'INVALID_THREAD_ID' }, 400);
        return true;
      }

      const existing = await store.getRoom(lobbyId, requestedId);
      if (existing) {
        json({ error: `thread "${requestedId}" already exists`, code: 'THREAD_EXISTS' }, 409);
        return true;
      }

      // Boss mode validation
      const bossMode: ThreadBossMode = body.boss_mode === undefined ? 'inherit' : body.boss_mode;
      if (!isThreadBossMode(bossMode)) {
        json({ error: `invalid boss_mode "${String(body.boss_mode)}"; expected inherit, assigned, or none`, code: 'INVALID_BOSS_MODE' }, 400);
        return true;
      }
      let bossAgentId: string | null = null;
      if (bossMode === 'assigned') {
        const candidateBoss = typeof body.boss_agent_id === 'string' ? body.boss_agent_id.trim() : '';
        if (!candidateBoss) {
          json({ error: 'boss_agent_id is required when boss_mode is "assigned"', code: 'INVALID_BOSS_AGENT' }, 400);
          return true;
        }
        bossAgentId = candidateBoss;
      }

      // Visibility validation ('public' allowed only on public lobbies by manager)
      let visibility: ThreadVisibility = 'workspace';
      if (body.visibility !== undefined) {
        if (!isThreadVisibility(body.visibility)) {
          json({ error: 'visibility must be "workspace" or "public"', code: 'INVALID_VISIBILITY' }, 400);
          return true;
        }
        if (body.visibility === 'public') {
          if (lobby.visibility === 'private' || !isManagerRole(actor.role)) {
            json({ error: 'public thread visibility is permitted only on public lobbies by managers', code: 'VISIBILITY_FORBIDDEN' }, 403);
            return true;
          }
          visibility = 'public';
        }
      }

      // Team preset provenance expansion
      let teamPreset: ThreadTeamPresetProvenance | null = null;
      const assignedSet = new Set<string>();
      const presetId = typeof body.team_preset_id === 'string' && body.team_preset_id.trim() ? body.team_preset_id.trim() : undefined;
      const now = new Date().toISOString();
      if (presetId) {
        const preset = loadCanonicalTeamPresets(deps.presetsPath).find((p) => p.preset_id === presetId);
        if (!preset) {
          json({ error: `unknown team_preset_id "${presetId}"`, code: 'UNKNOWN_TEAM_PRESET' }, 400);
          return true;
        }
        for (const slug of preset.agents) assignedSet.add(slug);
        teamPreset = {
          preset_id: preset.preset_id,
          preset_name: preset.name,
          preset_revision: preset.revision,
          expanded_members: [...preset.agents],
          applied_at: now,
          applied_by: actor.identity ?? 'owner',
        };
      }
      if (Array.isArray(body.assigned_agents)) {
        for (const a of body.assigned_agents) {
          const s = String(a ?? '').trim();
          if (s) assignedSet.add(s);
        }
      }
      if (bossAgentId) assignedSet.add(bossAgentId);

      const thread: LobbyThread = normalizeLobbyThread(
        {
          room_id: requestedId,
          thread_id: requestedId,
          lobby_id: lobbyId,
          name: rawTitle || requestedId,
          title: rawTitle || requestedId,
          description: typeof body.description === 'string' ? body.description.trim().slice(0, 240) : undefined,
          goal: typeof body.goal === 'string' ? body.goal.trim().slice(0, 400) : undefined,
          visibility,
          assigned_agents: [...assignedSet],
          allowed_agents: assignedSet.size > 0 ? [...assignedSet] : undefined,
          team_preset: teamPreset,
          boss_mode: bossMode,
          boss_agent_id: bossAgentId,
          linked_phase_id: typeof body.linked_phase_id === 'string' && body.linked_phase_id.trim() ? body.linked_phase_id.trim() : null,
          linked_sprint_id: typeof body.linked_sprint_id === 'string' && body.linked_sprint_id.trim() ? body.linked_sprint_id.trim() : null,
          status: 'active',
          revision: 1,
          created_at: now,
          updated_at: now,
          created_by: actor.identity ?? 'owner',
          ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        },
        lobby.visibility,
      );

      await store.upsertRoom(thread);
      if (deps.onThreadMutated) await deps.onThreadMutated(lobbyId, thread.thread_id);
      await recordEvent(lobbyId, 'thread_created', actor.identity ?? 'owner', {
        thread_id: thread.thread_id,
        title: thread.title,
        visibility: thread.visibility,
        boss_mode: thread.boss_mode,
        boss_agent_id: thread.boss_agent_id,
        assigned_agents: thread.assigned_agents,
        ...(teamPreset ? { team_preset_id: teamPreset.preset_id, preset_revision: teamPreset.preset_revision } : {}),
      });

      json({ thread: formatFullThread(thread, lobby.boss_agent_id, { messageCount: 0 }) }, 201);
      return true;
    }

    json({ error: 'method not allowed' }, 405);
    return true;
  }

  // ── Item & sub-resource routes: /threads/:threadId[/(messages|export)] ──
  const existingRoom = await store.getRoom(lobbyId, rawThreadId);
  if (!existingRoom) {
    // Cross-workspace or nonexistent thread always fails closed 404 (never leaks another workspace's thread)
    json({ error: `thread "${rawThreadId}" not found in this workspace`, code: 'THREAD_NOT_FOUND' }, 404);
    return true;
  }
  const thread = normalizeLobbyThread(existingRoom, lobby.visibility);

  // Consult the current room and membership again after a potentially long upload.
  // Old public thread readers and stale sessions cannot obtain attachment pixels.
  const canAccessMarkup = async (write: boolean): Promise<boolean> => {
    const current = await store.getLobby(lobbyId);
    const room = await store.getRoom(lobbyId, thread.thread_id);
    if (!current || !room || room.lobby_id !== lobbyId || (room.project_id ?? null) !== (thread.project_id ?? null)) return false;
    const scope = { store, scopedLobby: current, isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
      verifiedAdminIdentity: deps.verifiedAdminIdentity, sessionIdentity: deps.sessionIdentity, isLobbyManager: deps.isLobbyManager };
    const liveActor = await resolveLiveLobbyActor(scope, current);
    if (liveActor.identity !== actor.identity || (!liveActor.isMember && !liveActor.isManager)
      || !(await canActorAccessRoomWithProjectScope(store, lobbyId, room, liveActor))) return false;
    const nowThread = normalizeLobbyThread(room, current.visibility);
    if (nowThread.thread_id !== thread.thread_id) return false;
    if (!write) return true;
    if (current.status !== 'active' || nowThread.status === 'archived') return false;
    if (room.project_id) {
      const access = await resolveAndAuthorizeProjectScope(scope, { lobbyId, projectId: room.project_id,
        threadId: thread.thread_id, action: 'write' });
      if (!access.ok || access.redacted || access.project.status !== 'active') return false;
    }
    return true;
  };

  // Phase 47 WP-A3: Unified Project Scope Resolver for project-bound threads
  let scopedProject: ProjectRecord | null = null;
  let isScopedProjectManager = false;
  if (thread.project_id) {
    const scopeCtx: ProjectScopeResolverContext = {
      store,
      scopedLobby: lobby,
      isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
      verifiedAdminIdentity: deps.verifiedAdminIdentity,
      sessionIdentity: deps.sessionIdentity,
      isLobbyManager: deps.isLobbyManager,
    };
    const desiredAction =
      sub === 'export'
        ? 'manage'
        : req.method === 'GET'
          ? 'read'
          : sub === 'messages'
            ? 'write'
            : 'manage';
    const projScope = await resolveAndAuthorizeProjectScope(scopeCtx, {
      lobbyId,
      projectId: thread.project_id,
      threadId: thread.thread_id,
      action: desiredAction,
    });
    if (!projScope.ok) {
      json({ error: projScope.error, code: projScope.code }, projScope.status);
      return true;
    }
    scopedProject = projScope.project;
    isScopedProjectManager = projScope.isProjectManager;
    if (req.method !== 'GET' && scopedProject.status === 'archived') {
      json({ error: `Project "${scopedProject.project_id}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
      return true;
    }
  }

  // Enforce per-thread visibility & membership scope for reads/writes
  const assertThreadReadAccess = (): boolean => {
    if (isManagerRole(actor.role)) return true;
    if (actor.role === 'member' && actor.identity) {
      if (canMemberAccessThread(thread, actor.identity, actor.role)) return true;
      json({ error: 'not authorized for this thread', code: 'THREAD_SCOPE_DENIED' }, 403);
      return false;
    }
    // Public lobby visitor / guest / invited / revoked: ONLY visibility === 'public' threads allowed
    if (lobby.visibility !== 'private' && thread.visibility === 'public') return true;
    json(
      {
        error: actor.role === 'visitor' ? 'authentication required to read this thread' : 'thread access forbidden',
        code: actor.role === 'revoked' ? 'MEMBERSHIP_REVOKED' : actor.role === 'visitor' ? 'AUTH_REQUIRED' : 'ROLE_FORBIDDEN',
      },
      actor.role === 'visitor' ? 401 : 403,
    );
    return false;
  };

  // ── GET /threads/:threadId/export (Separately Authorized Bounded Export) ──
  if (sub === 'export') {
    if (req.method !== 'GET') {
      json({ error: 'method not allowed' }, 405);
      return true;
    }
    if (actor.role === 'visitor') {
      json({ error: 'authentication required for thread export', code: 'AUTH_REQUIRED' }, 401);
      return true;
    }
    if (!isManagerRole(actor.role) && !isScopedProjectManager) {
      json({ error: 'only workspace owners, project managers, or platform admins may export thread history', code: 'EXPORT_FORBIDDEN' }, 403);
      return true;
    }
    const format = (url.searchParams.get('format') || 'json').trim().toLowerCase();
    if (format !== 'json') {
      json({ error: 'unsupported export format; expected format=json', code: 'UNSUPPORTED_EXPORT_FORMAT' }, 400);
      return true;
    }
    const limitCheck = parseBoundedLimit(url.searchParams.get('limit'), EXPORT_DEFAULT_LIMIT, EXPORT_MAX_LIMIT);
    if (!limitCheck.ok) {
      json({ error: limitCheck.error, code: limitCheck.code }, limitCheck.status);
      return true;
    }

    // Sliding-window rate limit per workspace
    const nowMs = Date.now();
    const rateKey = `${lobbyId}:${actor.identity ?? 'owner'}`;
    const stamps = (deps.exportRateLimiter.get(rateKey) ?? []).filter((ts) => nowMs - ts < EXPORT_RATE_LIMIT_WINDOW_MS);
    if (stamps.length >= EXPORT_RATE_LIMIT_MAX_PAGES) {
      json({ error: 'export rate limit exceeded; retry shortly', code: 'EXPORT_RATE_LIMITED' }, 429);
      return true;
    }
    stamps.push(nowMs);
    deps.exportRateLimiter.set(rateKey, stamps);

    const rawCursor = url.searchParams.get('cursor') ?? url.searchParams.get('after_seq');
    const afterSeq = rawCursor && /^\d+$/.test(rawCursor) ? Number.parseInt(rawCursor, 10) : 0;
    const pageResult = await store.listThreadMessagesPage(lobbyId, thread.thread_id, {
      limit: limitCheck.limit,
      afterSeq,
    });
    const page = pageResult.messages;
    const hasMore = pageResult.hasNewer;
    const nextCursor = hasMore && page.length > 0 ? String(page[page.length - 1]!.seq) : null;

    await recordEvent(lobbyId, 'thread_exported', actor.identity ?? 'owner', {
      thread_id: thread.thread_id,
      room_id: thread.thread_id,
      ...(scopedProject ? { project_id: scopedProject.project_id } : {}),
      format,
      cursor: afterSeq,
      returned: page.length,
      total: pageResult.total,
      has_more: hasMore,
    });

    json({
      export_version: '1.0',
      format: 'json',
      lobby_id: lobbyId,
      thread: formatFullThread(thread, lobby.boss_agent_id, undefined, scopedProject),
      messages: page,
      total: pageResult.total,
      returned: page.length,
      truncated: hasMore,
      next_cursor: nextCursor,
      exported_at: new Date(nowMs).toISOString(),
      exported_by: actor.identity ?? 'owner',
    });
    return true;
  }

  // ── GET / POST /threads/:threadId/messages ──
  if (sub === 'messages') {
    if (req.method === 'GET') {
      if (!assertThreadReadAccess()) return true;
      const limitCheck = parseBoundedLimit(url.searchParams.get('limit'), MESSAGE_LIST_DEFAULT_LIMIT, MESSAGE_LIST_MAX_LIMIT);
      if (!limitCheck.ok) {
        json({ error: limitCheck.error, code: limitCheck.code }, limitCheck.status);
        return true;
      }
      const rawBefore = url.searchParams.get('before_seq');
      const rawAfter = url.searchParams.get('after_seq');
      const beforeSeq = rawBefore && /^\d+$/.test(rawBefore) ? Number.parseInt(rawBefore, 10) : null;
      const afterSeq = rawAfter && /^\d+$/.test(rawAfter) ? Number.parseInt(rawAfter, 10) : null;

      const pageResult = await store.listThreadMessagesPage(lobbyId, thread.thread_id, {
        limit: limitCheck.limit,
        beforeSeq,
        afterSeq,
      });
      const page = pageResult.messages;
      const { hasOlder, hasNewer } = pageResult;

      const redactedMode = isPublicReadOnlyRole(actor.role)
        || (page.some(m => m.inline_markup) && !(await canAccessMarkup(false)));
      json({
        thread_id: thread.thread_id,
        messages: redactedMode ? page.map(redactMessageForPublic) : page,
        total: pageResult.total,
        truncated: hasOlder || hasNewer,
        next_before_seq: hasOlder && page.length > 0 ? page[0]!.seq : null,
        next_after_seq: hasNewer && page.length > 0 ? page[page.length - 1]!.seq : null,
      });
      return true;
    }

    if (req.method === 'POST') {
      if (actor.role === 'visitor') {
        json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
        return true;
      }
      if (actor.role === 'revoked') {
        json({ error: 'lobby membership is revoked', code: 'MEMBERSHIP_REVOKED' }, 403);
        return true;
      }
      if (!isActiveMemberOrHigher(actor.role)) {
        json(
          {
            error: actor.role === 'invited' ? 'invitation must be accepted before sending messages' : 'read-only role cannot send messages',
            code: actor.role === 'invited' ? 'INVITE_PENDING' : 'ROLE_FORBIDDEN',
          },
          403,
        );
        return true;
      }
      if (actor.role === 'member' && actor.identity && !canMemberAccessThread(thread, actor.identity, actor.role)) {
        json({ error: 'not authorized to post in this thread', code: 'THREAD_SCOPE_DENIED' }, 403);
        return true;
      }
      if (lobby.status !== 'active') {
        json({ error: 'lobby is not active', code: 'LOBBY_INACTIVE' }, 409);
        return true;
      }
      if (thread.status === 'archived') {
        json({ error: `thread "${thread.thread_id}" is archived and read-only`, code: 'THREAD_ARCHIVED' }, 409);
        return true;
      }

      const body = await readBody(req);
      // Fail closed if body.room_id or body.thread_id disagrees with URL :threadId
      const bodyRoomId = typeof body.room_id === 'string' && body.room_id.trim() ? body.room_id.trim() : undefined;
      const bodyThreadId = typeof body.thread_id === 'string' && body.thread_id.trim() ? body.thread_id.trim() : undefined;
      if ((bodyRoomId && bodyRoomId !== thread.thread_id) || (bodyThreadId && bodyThreadId !== thread.thread_id)) {
        json(
          {
            error: `mismatched thread_id/room_id for target thread "${thread.thread_id}"`,
            code: 'THREAD_ROOM_MISMATCH',
          },
          409,
        );
        return true;
      }

      const idempotencyKey = typeof body.idempotency_key === 'string' && body.idempotency_key.trim()
        ? body.idempotency_key.trim().slice(0, 128)
        : undefined;
      if (idempotencyKey) {
        const existingMsgs = await store.listMessages(lobbyId, thread.thread_id);
        const dup = existingMsgs.find((m) => m.idempotency_key === idempotencyKey);
        if (dup) {
          if (dup.inline_markup && !(await canAccessMarkup(false))) {
            json({ error: 'Screenshot access denied', code: 'THREAD_SCOPE_DENIED' }, 403);
            return true;
          }
          const dupBoss = scopedProject
            ? resolveProjectEffectiveBoss(thread, scopedProject)
            : resolveEffectiveThreadBoss(thread, lobby.boss_agent_id);
          json(
            {
              message: dup,
              deduplicated: true,
              dispatch_status: 'deduplicated',
              dispatched_agents: [],
              boss_mode: dupBoss.bossMode,
              effective_boss_agent_id: dupBoss.effectiveBossAgentId,
            },
            200,
          );
          return true;
        }
      }

      let markup: LobbyMessage['inline_markup'];
      if (body.inlineMarkup !== undefined) {
        try { markup = checkedThreadMarkup(thread.thread_id, body.inlineMarkup); }
        catch {
          json({ code: 'INVALID_MARKUP_INPUT', error: 'Invalid or changed thread markup.' }, 400);
          return true;
        }
      }
      const validated = deps.validateLobbyMessageContent(typeof body.content === 'string' ? body.content : '');
      if (!validated.ok) {
        json({ error: validated.error }, 400);
        return true;
      }
      if (body.message_type !== undefined && body.message_type !== null && body.message_type !== '' && !isLobbyMessageType(body.message_type)) {
        json({ error: `invalid message_type: expected one of ${LOBBY_MESSAGE_TYPES.join(', ')}`, code: 'LOBBY_INVALID_MESSAGE_TYPE' }, 400);
        return true;
      }

      const projectBossRes = scopedProject ? resolveProjectEffectiveBoss(thread, scopedProject) : null;
      const bossMode = projectBossRes ? projectBossRes.bossMode : resolveEffectiveThreadBoss(thread, lobby.boss_agent_id).bossMode;
      const effectiveBossAgentId = projectBossRes
        ? projectBossRes.effectiveBossAgentId
        : resolveEffectiveThreadBoss(thread, lobby.boss_agent_id).effectiveBossAgentId;
      const rawTarget = typeof body.to_agent_id === 'string' && body.to_agent_id.trim() ? body.to_agent_id.trim() : 'all';
      const isBroadcast = ['all', '*', 'broadcast'].includes(rawTarget.toLowerCase());

      // Validate explicit targeted agent belongs to this thread (and project roster when project-bound)
      if (!isBroadcast && thread.thread_id !== DEFAULT_ROOM_ID) {
        const roster = await store.roster(lobbyId);
        const matched = roster.find((a) => a.agent_id === rawTarget || a.agent_role === rawTarget);
        const resolvedAgentId = matched?.agent_id ?? rawTarget;
        if (scopedProject && !scopedProject.selected_roster_ids.includes(resolvedAgentId)) {
          json(
            {
              error: `agent "${rawTarget}" is not in project "${scopedProject.project_id}" selected_roster_ids`,
              code: 'AGENT_NOT_IN_PROJECT_ROSTER',
            },
            403,
          );
          return true;
        }
        const eligible = scopedProject
          ? (thread.assigned_agents.length === 0 || thread.assigned_agents.includes(resolvedAgentId) || effectiveBossAgentId === resolvedAgentId)
          : isAgentEligibleForThread(thread, resolvedAgentId, matched?.agent_role ?? rawTarget, lobby.boss_agent_id);
        if (!eligible) {
          json(
            {
              error: `agent "${rawTarget}" is not assigned to thread "${thread.thread_id}"`,
              code: 'AGENT_NOT_ASSIGNED_TO_THREAD',
            },
            403,
          );
          return true;
        }
      }

      const fromId = isManagerRole(actor.role) ? 'LobbyOwner' : (actor.identity ?? 'member');
      const seq = await store.nextSeq(lobbyId);
      const now = new Date().toISOString();
      const message: LobbyMessage = {
        message_id: randomUUID(),
        seq,
        from_agent_id: fromId,
        to_agent_id: rawTarget,
        message_type: body.message_type || 'chat',
        content: validated.content,
        ...(markup && { inline_markup: markup }),
        created_at: now,
        delivered: false,
        room_id: thread.thread_id,
        thread_id: thread.thread_id,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      };
      if (markup && !(await canAccessMarkup(true))) {
        json({ error: 'Screenshot access denied', code: 'THREAD_SCOPE_DENIED' }, 403);
        return true;
      }
      await store.appendMessage(lobbyId, message);
      await store.upsertRoom({ ...thread, updated_at: now });

      // Unassigned Thread Dispatch Guard
      let dispatchStatus: 'dispatched' | 'unassigned_held' | 'paused' = 'dispatched';
      let dispatchHint: string | undefined;
      let dispatchedAgents: string[] = [];

      if (scopedProject && scopedProject.status === 'paused') {
        dispatchStatus = 'paused';
        dispatchHint = `Project "${scopedProject.project_id}" is paused; resume the project before dispatching agent work.`;
      } else if (isBroadcast) {
        if (scopedProject && projectBossRes && !projectBossRes.ok) {
          dispatchStatus = 'unassigned_held';
          dispatchHint = projectBossRes.reason ?? 'Project Boss is unavailable; assign an eligible Project Boss or switch thread boss_mode to "none" before broadcasting.';
        } else {
          const gate = scopedProject
            ? (thread.status === 'paused'
                ? { allow: false as const, reason: 'paused' as const }
                : (effectiveBossAgentId || thread.assigned_agents.length > 0
                    ? { allow: true as const }
                    : { allow: false as const, reason: 'unassigned' as const }))
            : shouldThreadDispatchBroadcast(thread, lobby.boss_agent_id);
          if (!gate.allow) {
            dispatchStatus = gate.reason === 'paused' ? 'paused' : 'unassigned_held';
            dispatchHint = gate.reason === 'paused'
              ? 'Thread is paused; resume it before dispatching work to agents.'
              : 'Assign an agent, team preset, or Boss to dispatch work in this thread.';
          } else {
            dispatchedAgents = await deps.dispatchMessageToThread(lobbyId, thread, message, lobby.boss_agent_id);
          }
        }
      } else {
        dispatchedAgents = await deps.dispatchMessageToThread(lobbyId, thread, message, lobby.boss_agent_id);
      }

      await recordEvent(lobbyId, 'message_sent', actor.identity ?? fromId, {
        to: message.to_agent_id,
        room_id: thread.thread_id,
        thread_id: thread.thread_id,
        ...(scopedProject ? { project_id: scopedProject.project_id } : {}),
        boss_mode: bossMode,
        effective_boss_agent_id: effectiveBossAgentId,
        dispatch_status: dispatchStatus,
        content: message.content,
        ...(validated.redacted ? { redacted: true, redacted_categories: validated.categories } : {}),
      });

      if (deps.relayMessage && dispatchStatus === 'dispatched') {
        deps.relayMessage(lobbyId, message);
      }

      json(
        {
          message,
          dispatch_status: dispatchStatus,
          ...(dispatchHint ? { dispatch_hint: dispatchHint } : {}),
          dispatched_agents: dispatchedAgents,
          boss_mode: bossMode,
          effective_boss_agent_id: effectiveBossAgentId,
        },
        201,
      );
      return true;
    }

    json({ error: 'method not allowed' }, 405);
    return true;
  }

  // ── GET / PATCH / DELETE /threads/:threadId ──
  if (req.method === 'GET') {
    if (!assertThreadReadAccess()) return true;
    const msgs = await store.listMessages(lobbyId, thread.thread_id);
    const latest = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
    const stats = {
      messageCount: msgs.length,
      latestPreview: latest ? String(latest.content || '').slice(0, 140) : undefined,
      latestAt: latest?.created_at,
    };
    json({
      thread: isPublicReadOnlyRole(actor.role)
        ? redactThreadForPublic(thread, lobby.boss_agent_id, stats)
        : formatFullThread(thread, lobby.boss_agent_id, stats, scopedProject),
    });
    return true;
  }

  if (req.method === 'PATCH') {
    if (actor.role === 'visitor') {
      json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
      return true;
    }
    if (!isManagerRole(actor.role) && !isScopedProjectManager) {
      json({ error: 'only workspace owners, project managers, or platform admins may update thread configuration', code: 'ROLE_FORBIDDEN' }, 403);
      return true;
    }

    const body = await readBody(req);
    // Reject immutable thread_id or disagreeing room_id
    if (typeof body.thread_id === 'string' && body.thread_id.trim() && body.thread_id.trim() !== thread.thread_id) {
      json({ error: 'thread_id is immutable once created', code: 'THREAD_ROOM_MISMATCH' }, 409);
      return true;
    }
    if (typeof body.room_id === 'string' && body.room_id.trim() && body.room_id.trim() !== thread.thread_id) {
      json({ error: `room_id ("${body.room_id}") disagrees with thread_id ("${thread.thread_id}")`, code: 'THREAD_ROOM_MISMATCH' }, 409);
      return true;
    }
    if (scopedProject && body.project_id !== undefined && body.project_id !== scopedProject.project_id) {
      json({ error: 'project_id binding is immutable once attached', code: 'PROJECT_IMMUTABLE' }, 409);
      return true;
    }
    if (scopedProject && body.visibility === 'public') {
      json({ error: 'Project threads cannot be made public; they are always scoped to authorized project members.', code: 'PROJECT_THREAD_VISIBILITY_LOCKED' }, 403);
      return true;
    }
    if (scopedProject && thread.thread_id === scopedProject.root_thread_id && body.status === 'archived') {
      json({ error: 'Cannot archive a project root thread directly; archive the project instead.', code: 'CANNOT_ARCHIVE_PROJECT_ROOT_THREAD' }, 400);
      return true;
    }

    // Optimistic CAS concurrency guard
    if (body.expected_revision !== undefined) {
      const expected = Number(body.expected_revision);
      if (!Number.isInteger(expected) || expected !== thread.revision) {
        json(
          {
            error: `revision conflict: expected ${String(body.expected_revision)}, current is ${thread.revision}`,
            code: 'REVISION_CONFLICT',
            current_revision: thread.revision,
          },
          409,
        );
        return true;
      }
    }

    let nextTitle = thread.title;
    if (typeof body.title === 'string' && body.title.trim()) nextTitle = body.title.trim().slice(0, 100);
    else if (typeof body.name === 'string' && body.name.trim()) nextTitle = body.name.trim().slice(0, 100);

    const nextGoal = body.goal !== undefined
      ? (typeof body.goal === 'string' ? body.goal.trim().slice(0, 400) : undefined)
      : thread.goal;
    const nextDescription = body.description !== undefined
      ? (typeof body.description === 'string' ? body.description.trim().slice(0, 240) : undefined)
      : thread.description;

    let nextStatus: ThreadLifecycleStatus = thread.status;
    if (body.status !== undefined) {
      if (!isThreadLifecycleStatus(body.status)) {
        json({ error: 'invalid thread status', code: 'INVALID_STATUS' }, 400);
        return true;
      }
      if (thread.thread_id === DEFAULT_ROOM_ID && body.status === 'archived') {
        json({ error: 'cannot archive the default #general thread', code: 'CANNOT_ARCHIVE_GENERAL' }, 400);
        return true;
      }
      nextStatus = body.status;
    }

    let nextVisibility: ThreadVisibility = thread.visibility;
    if (body.visibility !== undefined) {
      if (!isThreadVisibility(body.visibility)) {
        json({ error: 'visibility must be "workspace" or "public"', code: 'INVALID_VISIBILITY' }, 400);
        return true;
      }
      if (body.visibility === 'public' && lobby.visibility === 'private') {
        json({ error: 'private lobbies cannot contain public threads', code: 'VISIBILITY_FORBIDDEN' }, 403);
        return true;
      }
      nextVisibility = body.visibility;
    }

    let nextBossMode: ThreadBossMode = thread.boss_mode;
    if (body.boss_mode !== undefined) {
      if (!isThreadBossMode(body.boss_mode)) {
        json({ error: 'boss_mode must be inherit, assigned, or none', code: 'INVALID_BOSS_MODE' }, 400);
        return true;
      }
      nextBossMode = body.boss_mode;
    }

    let nextBossAgentId: string | null = nextBossMode === 'assigned' ? (thread.boss_agent_id ?? null) : null;
    if (body.boss_agent_id !== undefined) {
      if (nextBossMode === 'assigned') {
        const candidate = typeof body.boss_agent_id === 'string' ? body.boss_agent_id.trim() : '';
        if (!candidate) {
          json({ error: 'boss_agent_id is required when boss_mode is "assigned"', code: 'INVALID_BOSS_AGENT' }, 400);
          return true;
        }
        nextBossAgentId = candidate;
      } else {
        nextBossAgentId = null;
      }
    }
    if (nextBossMode === 'assigned' && !nextBossAgentId) {
      json({ error: 'boss_agent_id is required when boss_mode is "assigned"', code: 'INVALID_BOSS_AGENT' }, 400);
      return true;
    }

    const now = new Date().toISOString();
    let nextTeamPreset: ThreadTeamPresetProvenance | null = thread.team_preset ?? null;
    let nextAssigned = [...thread.assigned_agents];

    if (typeof body.team_preset_id === 'string' && body.team_preset_id.trim()) {
      const preset = loadCanonicalTeamPresets(deps.presetsPath).find((p) => p.preset_id === body.team_preset_id.trim());
      if (!preset) {
        json({ error: `unknown team_preset_id "${body.team_preset_id}"`, code: 'UNKNOWN_TEAM_PRESET' }, 400);
        return true;
      }
      nextTeamPreset = {
        preset_id: preset.preset_id,
        preset_name: preset.name,
        preset_revision: preset.revision,
        expanded_members: [...preset.agents],
        applied_at: now,
        applied_by: actor.identity ?? 'owner',
      };
      nextAssigned = [...preset.agents];
    } else if (body.team_preset_id === null) {
      nextTeamPreset = null;
    }

    if (Array.isArray(body.assigned_agents)) {
      nextAssigned = [...new Set(body.assigned_agents.map((a: unknown) => String(a ?? '').trim()).filter(Boolean))];
    }
    if (nextBossAgentId && !nextAssigned.includes(nextBossAgentId)) {
      nextAssigned = [...nextAssigned, nextBossAgentId];
    }
    if (scopedProject) {
      if (nextBossAgentId && !scopedProject.selected_roster_ids.includes(nextBossAgentId)) {
        json({ error: `boss_agent_id "${nextBossAgentId}" is not in project selected_roster_ids`, code: 'PROJECT_BOSS_INELIGIBLE' }, 403);
        return true;
      }
      const outside = nextAssigned.filter((a) => !scopedProject.selected_roster_ids.includes(a));
      if (outside.length > 0) {
        json({ error: `Assigned agents outside project selected_roster_ids: ${outside.join(', ')}`, code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 403);
        return true;
      }
    }

    const removedAgents = thread.assigned_agents.filter((a) => !nextAssigned.includes(a));
    if (thread.boss_agent_id && thread.boss_agent_id !== nextBossAgentId && !nextAssigned.includes(thread.boss_agent_id)) {
      removedAgents.push(thread.boss_agent_id);
    }

    const updated: LobbyThread = normalizeLobbyThread(
      {
        ...thread,
        name: nextTitle,
        title: nextTitle,
        goal: nextGoal,
        description: nextDescription,
        visibility: nextVisibility,
        assigned_agents: nextAssigned,
        allowed_agents: scopedProject
          ? (Array.isArray(body.allowed_agents)
              ? [...new Set(body.allowed_agents.map((a: unknown) => String(a ?? '').trim()).filter(Boolean))]
              : thread.allowed_agents)
          : (nextAssigned.length > 0 ? nextAssigned : undefined),
        team_preset: nextTeamPreset,
        boss_mode: nextBossMode,
        boss_agent_id: nextBossAgentId,
        linked_phase_id: body.linked_phase_id !== undefined ? (body.linked_phase_id ? String(body.linked_phase_id) : null) : thread.linked_phase_id,
        linked_sprint_id: body.linked_sprint_id !== undefined ? (body.linked_sprint_id ? String(body.linked_sprint_id) : null) : thread.linked_sprint_id,
        status: nextStatus,
        archived_at: nextStatus === 'archived' ? (thread.archived_at ?? now) : null,
        archived_by: nextStatus === 'archived' ? (thread.archived_by ?? actor.identity ?? 'owner') : null,
        revision: thread.revision + 1,
        updated_at: now,
      },
      lobby.visibility,
    );

    await store.upsertRoom(updated);
    if (removedAgents.length > 0 && deps.interruptThreadAgentDispatches) {
      deps.interruptThreadAgentDispatches(lobbyId, thread.thread_id, removedAgents);
    }
    if (deps.onThreadMutated) await deps.onThreadMutated(lobbyId, thread.thread_id);
    await recordEvent(lobbyId, nextStatus === 'archived' && thread.status !== 'archived' ? 'thread_archived' : 'thread_updated', actor.identity ?? 'owner', {
      thread_id: updated.thread_id,
      room_id: updated.thread_id,
      ...(scopedProject ? { project_id: scopedProject.project_id } : {}),
      revision: updated.revision,
      boss_mode: updated.boss_mode,
      boss_agent_id: updated.boss_agent_id,
      status: updated.status,
      removed_agents: removedAgents,
    });

    json({ thread: formatFullThread(updated, lobby.boss_agent_id, undefined, scopedProject) });
    return true;
  }

  if (req.method === 'DELETE') {
    if (actor.role === 'visitor') {
      json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
      return true;
    }
    if (!isManagerRole(actor.role) && !isScopedProjectManager) {
      json({ error: 'only workspace owners, project managers, or platform admins may archive threads', code: 'ROLE_FORBIDDEN' }, 403);
      return true;
    }
    if (thread.thread_id === DEFAULT_ROOM_ID) {
      json({ error: 'cannot archive the default #general thread', code: 'CANNOT_ARCHIVE_GENERAL' }, 400);
      return true;
    }
    if (scopedProject && thread.thread_id === scopedProject.root_thread_id) {
      json({ error: 'Cannot archive a project root thread directly; archive the project instead.', code: 'CANNOT_ARCHIVE_PROJECT_ROOT_THREAD' }, 400);
      return true;
    }

    // Non-destructive archive: preserves 100% of historical messages, attachments, and audit receipts.
    const now = new Date().toISOString();
    const archived: LobbyThread = normalizeLobbyThread(
      {
        ...thread,
        status: 'archived',
        archived_at: thread.archived_at ?? now,
        archived_by: thread.archived_by ?? actor.identity ?? 'owner',
        revision: thread.revision + 1,
        updated_at: now,
      },
      lobby.visibility,
    );
    await store.upsertRoom(archived);
    if (deps.interruptThreadAgentDispatches && thread.assigned_agents.length > 0) {
      deps.interruptThreadAgentDispatches(lobbyId, thread.thread_id, thread.assigned_agents);
    }
    if (deps.onThreadMutated) await deps.onThreadMutated(lobbyId, thread.thread_id);
    await recordEvent(lobbyId, 'thread_archived', actor.identity ?? 'owner', {
      thread_id: archived.thread_id,
      room_id: archived.thread_id,
      ...(scopedProject ? { project_id: scopedProject.project_id } : {}),
      archived_at: archived.archived_at,
      audit_preserved: true,
    });

    json({ ok: true, archived: true, thread: formatFullThread(archived, lobby.boss_agent_id, undefined, scopedProject) });
    return true;
  }

  json({ error: 'method not allowed' }, 405);
  return true;
}
