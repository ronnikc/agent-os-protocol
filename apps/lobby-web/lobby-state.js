// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 39 Sprints 39.0.1 & 39.0.2 — Decoupled Lobby Reliability State Machine,
 * Zero-for-Unknown Guard, AbortController Room Switching, Human-Readable Activity
 * Formatter, Public-Safe Projection, and Featured Task Story Extractor.
 *
 * Works identically as a native browser module (`window.AgentOsLobbyState`) and
 * as an ES module imported directly by Node verification suites.
 */

export const DEFAULT_STALL_TIMEOUT_MS = 10_000;

const PRIVATE_KEYS = new Set([
  'allowlist',
  'created_by',
  'invite_token',
  'inviteToken',
  'session_token',
  'sessionToken',
  'wallet_address',
  'walletAddress',
  'private_workspace_id',
  'privateWorkspaceId',
  'api_key',
  'apiKey',
  'secret',
  'passphrase',
  'token',
]);

/**
 * Defensively unwraps R-23 paginated/wrapped collection responses without ever
 * confusing a failed read (`null`/`undefined`) with a confirmed empty array (`[]`).
 */
export function unwrapCollection(payload, preferredKey) {
  if (payload === null || payload === undefined || typeof payload !== 'object') {
    return null;
  }
  if (preferredKey && Array.isArray(payload[preferredKey])) {
    return payload[preferredKey];
  }
  if (Array.isArray(payload.items)) return payload.items;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload)) return payload;
  return null;
}

/**
 * Parses HTTP or network errors into a secret-free plain-English summary and code.
 */
export function parseSafeLobbyError(err, fallbackCode = 'LOBBY_FETCH_FAILED') {
  if (!err) {
    return { code: fallbackCode, message: 'Could not reach the workspace service.' };
  }
  const status = Number(err.status ?? err?.response?.status ?? 0);
  if (status === 401) {
    return { code: 'SESSION_EXPIRED', message: 'Your session ended. Team access is paused.' };
  }
  if (status === 403) {
    return { code: 'ACCESS_REQUIRED', message: 'Team access is required for this view. Sign in or continue as guest.' };
  }
  if (status === 404) {
    return { code: 'ROOM_NOT_FOUND', message: 'This room or item could not be found.' };
  }
  const raw =
    err?.response?.data?.error ||
    err?.data?.error ||
    (typeof err?.message === 'string' ? err.message : '') ||
    'Workspace update could not be completed.';
  // Strip any accidental bearer token, query token, or secret-looking hex run.
  const sanitized = String(raw)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:token|key|secret|auth)=)[^&\s]+/gi, '$1[redacted]')
    .slice(0, 220);
  const code =
    err?.code ||
    (err?.name === 'AbortError' ? 'REQUEST_ABORTED' : status >= 500 ? `HTTP_${status}` : fallbackCode);
  return { code: String(code), message: sanitized };
}

const TRUSTED_WEBSITE_ORIGIN = 'https://agent-os-protocol.com';

/**
 * Validates cross-surface return URLs strictly against same-origin `/` paths
 * or the trusted marketing website origin (`https://agent-os-protocol.com`).
 * Rejects protocol-relative URLs, untrusted hosts, CR/LF, and non-HTTPS schemes.
 */
export function validateSafeReturnUrl(rawReturn = '/') {
  const cleaned = String(rawReturn ?? '').replace(/[\r\n]/g, '').trim();
  if (!cleaned) return '/';
  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) {
    try {
      const parsed = new URL(cleaned, 'https://lobby.invalid');
      if (parsed.origin === 'https://lobby.invalid') {
        return parsed.pathname + parsed.search + parsed.hash;
      }
    } catch {
      return '/';
    }
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.origin === TRUSTED_WEBSITE_ORIGIN) {
      return parsed.origin + parsed.pathname + parsed.search + parsed.hash;
    }
  } catch {
    // Reject malformed or untrusted external targets fail-closed
  }
  return '/';
}

/**
 * Produces an explicit provenance label distinguishing Live public room,
 * Last verified snapshot (with timestamp), Explicit sample replay, and
 * Confirmed empty room (W64-03 / W64-04).
 */
export function formatSnapshotProvenance({ mode = 'live', updatedAt = null } = {}) {
  if (mode === 'sample') return 'Explicit sample replay · Illustrative walkthrough';
  if (mode === 'empty') return 'Confirmed empty room · No activity yet';
  if (mode === 'snapshot') {
    const stamp = updatedAt ? ` (${String(updatedAt)})` : '';
    return `Last verified snapshot${stamp} · Updates paused`;
  }
  return 'Live public room';
}

/**
 * Strips private/internal fields from public room payloads at the projection boundary.
 */
export function sanitizePublicRoomPayload(input) {
  if (Array.isArray(input)) {
    return input.map((item) => sanitizePublicRoomPayload(item));
  }
  if (!input || typeof input !== 'object') {
    return input;
  }
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (PRIVATE_KEYS.has(k)) continue;
    out[k] = sanitizePublicRoomPayload(v);
  }
  return out;
}

/**
 * Formats a raw LobbyEvent into a calm, human-readable activity item while keeping
 * raw JSON strictly behind an explicit Technical details disclosure.
 */
export function formatHumanActivityEvent(ev) {
  const safe = sanitizePublicRoomPayload(ev || {});
  const type = String(safe.type || 'activity');
  const actor =
    safe.actor_display_name || safe.actor_name ||
    (safe.actor_id && safe.actor_id !== 'system' ? String(safe.actor_id) : 'Team');
  const at = safe.at || safe.created_at || safe.timestamp || null;
  const detail = safe.detail && typeof safe.detail === 'object' ? safe.detail : null;

  let summary = '';
  let category = 'info';
  if (type.includes('task.completed') || type.includes('completed')) {
    category = 'success';
    summary = `${actor} completed ${detail?.title || detail?.task_title || 'a task'}.`;
  } else if (type.includes('task.created') || type.includes('task.assigned') || type.includes('task')) {
    category = 'task';
    summary = `${actor} updated task ${detail?.title || detail?.task_title || detail?.task_id || ''}.`.trim();
  } else if (type.includes('register') || type.includes('joined') || (type.includes('connected') && !type.includes('disconnect'))) {
    category = 'agent';
    summary = `${actor} joined the workspace team.`;
  } else if (type.includes('disconnect') || type.includes('left')) {
    category = 'muted';
    summary = `${actor} stepped away from the workspace.`;
  } else if (type.includes('message')) {
    category = 'message';
    summary = `${actor} shared an update with the team.`;
  } else if (type.includes('handoff') || type.includes('review')) {
    category = 'review';
    summary = `${actor} handed work over for review.`;
  } else if (type.includes('boss')) {
    category = 'lead';
    summary = `${actor} took the coordinator role.`;
  } else {
    const plainDetails =
      typeof safe.details === 'string' && safe.details.trim()
        ? safe.details.trim()
        : detail?.summary || detail?.message || type.replace(/[._-]+/g, ' ');
    summary = `${actor}: ${plainDetails}`;
  }

  return {
    type,
    actor,
    at,
    category,
    summary,
    technicalJson: JSON.stringify(safe, null, 2),
  };
}

// GET /tasks contains two collections. Only marketplace entries have bid endpoints.
export function roomTasks(payload) {
  const assigned = Array.isArray(payload?.coordination_tasks) ? payload.coordination_tasks : [];
  const market = unwrapCollection(payload, 'tasks') ?? [];
  const ids = new Set(assigned.map(t => t.task_id || t.id).filter(Boolean));
  return [...assigned, ...market.filter(t => !ids.has(t.task_id || t.id))];
}

export function isPublicItem(item) {
  return item && (item.visibility == null || item.visibility === 'public') &&
    !item.is_private && !item.isPrivate && !item.private;
}

export function selectFeaturedTask(tasks, agents = []) {
  if (!Array.isArray(tasks) || !tasks.length) return null;
  const done = t => ['completed', 'done', 'delivered'].includes(t.status);
  const output = t => [t.result_summary, t.result, t.deliverable].find(v => typeof v === 'string' && v.trim());
  const task = tasks.find(t => done(t) && output(t)) || tasks.find(done)
    || tasks.find(t => ['in_progress', 'working', 'review'].includes(t.status)) || tasks[0];
  const owner = task.assigned_to || task.owner_agent_id;
  const agent = owner && agents.find(a => a.agent_id === owner || a.slug === owner || a.display_name === owner);
  const ownerName = task.assignee_display_name || agent?.display_name || (owner ? 'Assigned specialist' : 'Unassigned');
  const status = String(task.status || 'open');
  const statusLabel = done(task) ? 'Completed' : status.charAt(0).toUpperCase() + status.slice(1).replaceAll('_', ' ');
  const resultText = done(task) ? output(task) || '' : '';
  const title = String(task.title || 'Team task');
  const summary = String(task.description || resultText || title).slice(0, 260);
  return {
    taskId: String(task.task_id || task.id || ''),
    title, status, statusLabel, ownerName, summary, resultText,
    updatedAt: task.updated_at || task.created_at || null,
    steps: [
      { index: 1, name: 'Brief', detail: summary },
      { index: 2, name: 'Assignment', detail: ownerName },
      { index: 3, name: 'Comparison', detail: 'No separate comparison recorded.' },
      { index: 4, name: 'Review', detail: task.status === 'review' ? 'In review' : 'No review outcome recorded.' },
      { index: 5, name: 'Delivery', detail: resultText.slice(0, 200) || 'No result available.' },
    ],
  };
}

/**
 * Derives the authoritative connection & recovery banner model covering all 7 mandatory
 * Phase 39 states while strictly forbidding 0-for-unknown substitution.
 */
export function deriveConnectionBanner(snapshot) {
  const conn = snapshot.serviceConnection || { status: 'loading' };
  const roster = snapshot.roomSlices?.roster || { status: 'idle', data: null };
  const lastTime = conn.lastConfirmedAt
    ? formatShortClock(conn.lastConfirmedAt)
    : 'earlier';

  if (conn.status === 'startup_failed') {
    return {
      state: 'startup_failed',
      badge: 'Startup failed',
      tone: 'danger',
      headline: "The Panel couldn't start. The workspace files did not load.",
      detail: 'No data or settings were changed.',
      hideCounts: true,
      preserveLastConfirmed: false,
      actions: [
        { id: 'reload', label: 'Reload Panel', primary: true },
        { id: 'back_lobby', label: 'Back to Lobby', primary: false },
      ],
    };
  }

  if (conn.status === 'access_expired') {
    return {
      state: 'access_expired',
      badge: 'Access expired',
      tone: 'warning',
      headline: 'Your session ended. Team access is paused.',
      detail: 'Sign in again to resume member or owner controls, or continue reading public rooms as a guest.',
      hideCounts: true,
      preserveLastConfirmed: false,
      actions: [
        { id: 'sign_in', label: 'Sign in', primary: true },
        { id: 'continue_guest', label: 'Continue as guest', primary: false },
      ],
    };
  }

  if (conn.status === 'offline') {
    return {
      state: 'offline',
      badge: 'Offline',
      tone: 'warning',
      headline: `Connection lost. Last confirmed update at ${lastTime}. Changes are paused. Drafts stay in this tab.`,
      detail: conn.errorMessage || 'Waiting to reconnect to the Lobby server.',
      hideCounts: !conn.lastConfirmedAt,
      preserveLastConfirmed: Boolean(conn.lastConfirmedAt),
      actions: [
        { id: 'reconnect', label: 'Reconnect', primary: true },
        { id: 'sample_replay', label: 'Sample replay', primary: false },
      ],
    };
  }

  if (conn.status === 'stale') {
    return {
      state: 'stale',
      badge: 'Update delayed',
      tone: 'warning',
      headline: `Updates are delayed. Last confirmed update at ${lastTime}. Changes are paused. Drafts stay in this tab.`,
      detail: conn.errorMessage || 'Showing last confirmed read-only workspace state.',
      hideCounts: !conn.lastConfirmedAt,
      preserveLastConfirmed: Boolean(conn.lastConfirmedAt),
      actions: [
        { id: 'reconnect', label: 'Reconnect', primary: true },
        { id: 'sample_replay', label: 'Sample replay', primary: false },
      ],
    };
  }

  if (conn.status === 'loading' || snapshot.stalled) {
    return {
      state: snapshot.stalled ? 'slow_first_load' : 'loading',
      badge: 'Loading',
      tone: 'info',
      headline: 'Loading the team… Waiting for the first response.',
      detail: snapshot.stalled
        ? 'The workspace is taking longer than expected. You can retry or inspect a labeled sample replay.'
        : 'Fetching public rooms and active specialists.',
      hideCounts: true,
      preserveLastConfirmed: false,
      actions: snapshot.stalled
        ? [
            { id: 'retry', label: 'Retry', primary: true },
            { id: 'sample_replay', label: 'Watch sample replay', primary: false },
          ]
        : [],
    };
  }

  // Confirmed empty room ONLY when HTTP 200 succeeded with empty roster array.
  if (
    conn.status === 'connected' &&
    roster.status === 'ready' &&
    Array.isArray(roster.data) &&
    roster.data.length === 0
  ) {
    return {
      state: 'empty_confirmed',
      badge: 'Connected',
      tone: 'neutral',
      headline: 'No activity yet. This room has no connected agents.',
      detail: 'Switch to another public room or open a clearly labeled sample replay.',
      hideCounts: true,
      preserveLastConfirmed: false,
      actions: [
        { id: 'switch_room', label: 'Switch room', primary: true },
        { id: 'sample_replay', label: 'Watch sample replay', primary: false },
      ],
    };
  }

  return {
    state: 'healthy',
    badge: 'Connected',
    tone: 'ok',
    headline: '',
    detail: '',
    hideCounts: false,
    preserveLastConfirmed: true,
    actions: [],
  };
}

function formatShortClock(isoOrMs) {
  try {
    const d = new Date(isoOrMs);
    if (Number.isNaN(d.getTime())) return 'earlier';
    return d.toISOString().slice(11, 19) + ' UTC';
  } catch {
    return 'earlier';
  }
}

function createSlice() {
  return {
    status: 'idle',
    data: null,
    lastConfirmedAt: null,
    errorCode: null,
    errorMessage: null,
  };
}

/**
 * Deterministic, AbortController-backed Lobby state engine for Sprint 39.0.1.
 * Guarantees:
 *  - Decoupled serviceConnection / walletConnection / membershipRole / globalStats / roomSlices
 *  - Monotonic roomRequestSeq + AbortController cancellation on rapid room switching
 *  - Zero 0-for-unknown metric substitution while loading, stale, or offline
 *  - <= 10s initial stall watchdog with actionable recovery
 *  - Safe local draft preservation across reconnects
 */
export function createLobbyStateController(options = {}) {
  const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  const nowMs = options.nowMs || (() => Date.now());
  const stallTimeoutMs = Number.isFinite(options.stallTimeoutMs)
    ? options.stallTimeoutMs
    : DEFAULT_STALL_TIMEOUT_MS;
  const getHeaders = options.getHeaders || (() => ({}));
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};

  let activeLobbyId = null;
  let roomRequestSeq = 0;
  let activeRoomAbort = null;
  let lobbiesAbort = null;
  let stallTimer = null;
  let stalled = false;
  let reconnecting = false;
  let isOffline = false;

  const drafts = new Map();

  const snapshot = {
    activeLobbyId: null,
    roomRequestSeq: 0,
    stalled: false,
    reconnecting: false,
    serviceConnection: {
      status: 'loading',
      lastConfirmedAt: null,
      errorCode: null,
      errorMessage: null,
    },
    walletConnection: {
      connected: false,
      browseOnly: true,
      autoSpendUsd: 0,
      address: null,
    },
    membershipRole: 'guest',
    lobbies: createSlice(),
    globalStats: createSlice(),
    roomSlices: {
      roster: createSlice(),
      tasks: createSlice(),
      events: createSlice(),
      messages: createSlice(),
    },
  };

  function emit() {
    snapshot.activeLobbyId = activeLobbyId;
    snapshot.roomRequestSeq = roomRequestSeq;
    snapshot.stalled = stalled;
    snapshot.reconnecting = reconnecting;
    onChange(getSnapshot());
  }

  function startStallWatchdog() {
    clearStallWatchdog();
    if (snapshot.serviceConnection.lastConfirmedAt !== null) return;
    stallTimer = setTimeout(() => {
      if (snapshot.serviceConnection.lastConfirmedAt === null && snapshot.serviceConnection.status === 'loading') {
        stalled = true;
        emit();
      }
    }, stallTimeoutMs);
  }

  function clearStallWatchdog() {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  }

  async function requestJson(url, signal) {
    if (!fetchImpl) throw new Error('FETCH_UNAVAILABLE');
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...getHeaders() },
      signal,
    });
    if (!res.ok) {
      let errData = null;
      try {
        errData = await res.json();
      } catch {
        errData = null;
      }
      const err = new Error(errData?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = errData;
      throw err;
    }
    return res.json();
  }

  function applyFailureToConnection(parsedErr) {
    if (parsedErr.code === 'REQUEST_ABORTED') return;
    clearStallWatchdog();
    stalled = false;
    if (parsedErr.code === 'SESSION_EXPIRED') {
      snapshot.serviceConnection = {
        status: 'access_expired',
        lastConfirmedAt: snapshot.serviceConnection.lastConfirmedAt,
        errorCode: parsedErr.code,
        errorMessage: parsedErr.message,
      };
      return;
    }
    const nextStatus = isOffline
      ? 'offline'
      : snapshot.serviceConnection.lastConfirmedAt !== null
        ? 'stale'
        : 'offline';
    snapshot.serviceConnection = {
      status: nextStatus,
      lastConfirmedAt: snapshot.serviceConnection.lastConfirmedAt,
      errorCode: parsedErr.code,
      errorMessage: parsedErr.message,
    };
  }

  function markConnected() {
    clearStallWatchdog();
    stalled = false;
    isOffline = false;
    snapshot.serviceConnection = {
      status: 'connected',
      lastConfirmedAt: new Date(nowMs()).toISOString(),
      errorCode: null,
      errorMessage: null,
    };
  }

  async function fetchLobbies() {
    if (lobbiesAbort) lobbiesAbort.abort();
    const controller = new AbortController();
    lobbiesAbort = controller;
    if (snapshot.lobbies.status === 'idle') {
      snapshot.lobbies.status = 'loading';
      startStallWatchdog();
      emit();
    }
    try {
      const payload = await requestJson('/api/v1/agent-lobby/lobbies', controller.signal);
      if (controller.signal.aborted) return { ok: false, aborted: true };
      const list = unwrapCollection(payload, 'lobbies');
      if (!list) throw new Error('MALFORMED_LOBBIES_RESPONSE');
      const nowIso = new Date(nowMs()).toISOString();
      snapshot.lobbies = {
        status: 'ready',
        data: list.map((item) => sanitizePublicRoomPayload(item)),
        lastConfirmedAt: nowIso,
        errorCode: null,
        errorMessage: null,
      };
      markConnected();
      emit();
      return { ok: true, lobbies: snapshot.lobbies.data, raw: payload };
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError') {
        return { ok: false, aborted: true };
      }
      const parsed = parseSafeLobbyError(err, 'LOBBIES_FETCH_FAILED');
      snapshot.lobbies = {
        ...snapshot.lobbies,
        status: snapshot.lobbies.data !== null ? 'stale' : 'error',
        errorCode: parsed.code,
        errorMessage: parsed.message,
      };
      applyFailureToConnection(parsed);
      emit();
      return { ok: false, error: parsed };
    }
  }

  async function fetchGlobalStats() {
    if (snapshot.globalStats.status === 'idle') {
      snapshot.globalStats.status = 'loading';
    }
    try {
      const payload = await requestJson('/api/v1/agent-lobby/stats');
      if (!payload || typeof payload !== 'object') throw new Error('MALFORMED_STATS_RESPONSE');
      const nowIso = new Date(nowMs()).toISOString();
      snapshot.globalStats = {
        status: 'ready',
        data: {
          total_lobbies: Number(payload.total_lobbies ?? 0),
          connected_users: Number(payload.connected_users ?? 0),
          connected_agents: Number(payload.connected_agents ?? 0),
          verified_agents: Number(payload.verified_agents ?? 0),
          public_lobbies: Number(payload.public_lobbies ?? 0),
          private_lobbies: Number(payload.private_lobbies ?? 0),
        },
        lastConfirmedAt: nowIso,
        errorCode: null,
        errorMessage: null,
      };
      emit();
      return { ok: true, stats: snapshot.globalStats.data };
    } catch (err) {
      const parsed = parseSafeLobbyError(err, 'STATS_FETCH_FAILED');
      snapshot.globalStats = {
        ...snapshot.globalStats,
        status: snapshot.globalStats.data !== null ? 'stale' : 'error',
        errorCode: parsed.code,
        errorMessage: parsed.message,
      };
      emit();
      return { ok: false, error: parsed };
    }
  }

  async function selectRoom(lobbyId) {
    if (activeRoomAbort) {
      activeRoomAbort.abort();
      activeRoomAbort = null;
    }
    activeLobbyId = lobbyId || null;
    roomRequestSeq += 1;
    const seq = roomRequestSeq;

    // Transition room slices to loading WITHOUT substituting 0 / empty confirmed arrays.
    for (const key of ['roster', 'tasks', 'events', 'messages']) {
      snapshot.roomSlices[key] = {
        status: activeLobbyId ? 'loading' : 'idle',
        data: null,
        lastConfirmedAt: null,
        errorCode: null,
        errorMessage: null,
      };
    }
    emit();
    if (!activeLobbyId) return { ok: true, seq };
    return refreshRoomDetails(activeLobbyId, seq);
  }

  async function refreshRoomDetails(targetLobbyId = activeLobbyId, forcedSeq = null) {
    if (!targetLobbyId) return { ok: false, reason: 'NO_ACTIVE_ROOM' };
    if (forcedSeq === null) {
      if (activeRoomAbort) activeRoomAbort.abort();
      roomRequestSeq += 1;
    }
    const seq = forcedSeq ?? roomRequestSeq;
    const controller = new AbortController();
    activeRoomAbort = controller;

    const specs = [
      { key: 'roster', prop: 'agents', path: `/api/v1/agent-lobby/lobbies/${encodeURIComponent(targetLobbyId)}/roster` },
      { key: 'tasks', prop: 'tasks', path: `/api/v1/agent-lobby/lobbies/${encodeURIComponent(targetLobbyId)}/tasks` },
      { key: 'events', prop: 'events', path: `/api/v1/agent-lobby/lobbies/${encodeURIComponent(targetLobbyId)}/events` },
      { key: 'messages', prop: 'messages', path: `/api/v1/agent-lobby/lobbies/${encodeURIComponent(targetLobbyId)}/messages` },
    ];

    const results = await Promise.allSettled(
      specs.map(async (spec) => {
        const raw = await requestJson(spec.path, controller.signal);
        const list = unwrapCollection(raw, spec.prop);
        if (!list) throw new Error(`MALFORMED_${spec.key.toUpperCase()}_RESPONSE`);
        return { key: spec.key, list: list.map((item) => sanitizePublicRoomPayload(item)) };
      }),
    );

    // Monotonic fence: discard superseded or aborted responses strictly.
    if (controller.signal.aborted || seq !== roomRequestSeq || targetLobbyId !== activeLobbyId) {
      return { ok: false, stale: true, seq };
    }

    let anySuccess = false;
    let firstError = null;
    const nowIso = new Date(nowMs()).toISOString();

    results.forEach((res, idx) => {
      const key = specs[idx].key;
      const prev = snapshot.roomSlices[key];
      if (res.status === 'fulfilled') {
        anySuccess = true;
        snapshot.roomSlices[key] = {
          status: 'ready',
          data: res.value.list,
          lastConfirmedAt: nowIso,
          errorCode: null,
          errorMessage: null,
        };
      } else {
        const parsed = parseSafeLobbyError(res.reason, `${key.toUpperCase()}_FETCH_FAILED`);
        if (parsed.code === 'REQUEST_ABORTED') return;
        if (!firstError) firstError = parsed;
        snapshot.roomSlices[key] = {
          ...prev,
          status: prev.data !== null ? 'stale' : 'error',
          errorCode: parsed.code,
          errorMessage: parsed.message,
        };
      }
    });

    if (anySuccess && !firstError) {
      markConnected();
    } else if (firstError) {
      applyFailureToConnection(firstError);
    }

    emit();
    return { ok: !firstError, seq, error: firstError };
  }

  async function reconnect() {
    if (reconnecting) return { ok: false, busy: true };
    reconnecting = true;
    isOffline = false;
    emit();
    try {
      const lobbiesRes = await fetchLobbies();
      await fetchGlobalStats();
      if (activeLobbyId) {
        await refreshRoomDetails(activeLobbyId);
      } else if (lobbiesRes.ok && lobbiesRes.lobbies.length > 0) {
        const preferred = lobbiesRes.lobbies.find((l) => l.status === 'active') || lobbiesRes.lobbies[0];
        await selectRoom(preferred.lobby_id);
      }
      return { ok: snapshot.serviceConnection.status === 'connected' };
    } finally {
      reconnecting = false;
      emit();
    }
  }

  function setNetworkOffline(offlineFlag) {
    isOffline = Boolean(offlineFlag);
    if (isOffline) {
      clearStallWatchdog();
      stalled = false;
      snapshot.serviceConnection = {
        status: 'offline',
        lastConfirmedAt: snapshot.serviceConnection.lastConfirmedAt,
        errorCode: 'BROWSER_OFFLINE',
        errorMessage: 'Browser network connection dropped.',
      };
      for (const key of ['roster', 'tasks', 'events', 'messages']) {
        const prev = snapshot.roomSlices[key];
        if (prev.data !== null) {
          snapshot.roomSlices[key] = { ...prev, status: 'stale' };
        }
      }
      emit();
    }
  }

  function setWalletConnection({ connected, address = null }) {
    // Strictly decoupled from serviceConnection and membershipRole.
    snapshot.walletConnection = {
      connected: Boolean(connected),
      browseOnly: !connected,
      autoSpendUsd: 0,
      address: connected ? address : null,
    };
    emit();
  }

  function setMembershipRole(role) {
    snapshot.membershipRole = role || 'guest';
    emit();
  }

  function saveLocalDraft(key, value) {
    drafts.set(String(key), String(value ?? ''));
  }

  function readLocalDraft(key) {
    return drafts.get(String(key)) ?? '';
  }

  function clearLocalDraft(key) {
    drafts.delete(String(key));
  }

  /**
   * Returns room display metrics obeying the strict Zero-for-Unknown prohibition:
   * returns `null` (skeleton / hidden) whenever slice data is loading/unconfirmed,
   * returns preserved count when stale with lastConfirmedAt, and returns `0` ONLY
   * on confirmed HTTP 200 empty response.
   */
  function getDisplayMetrics() {
    const roster = snapshot.roomSlices.roster;
    const tasks = snapshot.roomSlices.tasks;
    const events = snapshot.roomSlices.events;
    const confirmedOrStale = (slice) =>
      (slice.status === 'ready' || slice.status === 'stale') && Array.isArray(slice.data)
        ? slice.data.length
        : null;
    return {
      roomAgentCount: confirmedOrStale(roster),
      roomTaskCount: confirmedOrStale(tasks),
      roomEventCount: confirmedOrStale(events),
      globalTotalLobbies:
        snapshot.globalStats.data ? snapshot.globalStats.data.total_lobbies : null,
      globalConnectedAgents:
        snapshot.globalStats.data ? snapshot.globalStats.data.connected_agents : null,
    };
  }

  function getSnapshot() {
    return {
      ...snapshot,
      serviceConnection: { ...snapshot.serviceConnection },
      walletConnection: { ...snapshot.walletConnection },
      lobbies: { ...snapshot.lobbies },
      globalStats: { ...snapshot.globalStats },
      roomSlices: {
        roster: { ...snapshot.roomSlices.roster },
        tasks: { ...snapshot.roomSlices.tasks },
        events: { ...snapshot.roomSlices.events },
        messages: { ...snapshot.roomSlices.messages },
      },
      banner: deriveConnectionBanner(snapshot),
      metrics: getDisplayMetrics(),
    };
  }

  function dispose() {
    clearStallWatchdog();
    if (activeRoomAbort) activeRoomAbort.abort();
    if (lobbiesAbort) lobbiesAbort.abort();
  }

  return {
    fetchLobbies,
    fetchGlobalStats,
    selectRoom,
    refreshRoomDetails,
    reconnect,
    setNetworkOffline,
    setWalletConnection,
    setMembershipRole,
    saveLocalDraft,
    readLocalDraft,
    clearLocalDraft,
    getDisplayMetrics,
    getSnapshot,
    dispose,
  };
}

if (typeof window !== 'undefined') {
  window.AgentOsLobbyState = {
    DEFAULT_STALL_TIMEOUT_MS,
    unwrapCollection,
    parseSafeLobbyError,
    sanitizePublicRoomPayload,
    formatHumanActivityEvent,
    selectFeaturedTask,
    deriveConnectionBanner,
    createLobbyStateController,
  };
}
