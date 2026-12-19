// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * App-level Human Take Over / Emergency Kill control plane for the Workbench.
 *
 * - Registers the global Take Over shortcuts (Ctrl/Cmd+Shift+T and the
 *   page-receivable Ctrl/Cmd+Shift+Y) once, for every Workbench section.
 * - Owns the controller-session list, polls it while any session is live or a
 *   remote acknowledgement is pending, and guards against stale responses
 *   (request sequence + abort + per-session `updatedAt`/restrictiveness merge).
 * - Keeps server-minted grant ids in memory only (never persisted, never rendered).
 * - Renders nothing itself except via {@link EmergencyControlBar}, which App mounts
 *   outside the region made `inert` while an approval modal is open.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Hand, OctagonX } from 'lucide-react';
import {
  describeApiError,
  isNetworkFailure,
  killControllerSession,
  listAllControllerSessions,
  takeOverControllerSession,
  type ApiError,
  type TakeoverInputSource,
  type TargetSessionView,
} from '../api';

export const TAKEOVER_SHORTCUT = 'Ctrl+Shift+T';
/** Chromium reserves Ctrl/Cmd+Shift+T in normal tabs, so a second, page-receivable binding is always active. */
export const TAKEOVER_ALT_SHORTCUT = 'Ctrl+Shift+Y';
export const TAKEOVER_SHORTCUTS_LABEL = `${TAKEOVER_SHORTCUT} or ${TAKEOVER_ALT_SHORTCUT}`;

const FAST_POLL_MS = 2_000;
const SLOW_POLL_MS = 10_000;
const LIST_TIMEOUT_MS = 5_000;
const EMERGENCY_TIMEOUT_MS = 8_000;

export type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'hosted-denied';
export type PendingEmergency = 'takeover' | 'kill';

const STATUS_RANK: Record<TargetSessionView['status'], number> = {
  active: 1,
  paused_disconnected: 2,
  human_takeover: 2,
  killed: 3,
};

function ts(value: string | undefined): number {
  const n = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(n) ? n : 0;
}

/**
 * Pick the authoritative view between what we hold and an incoming one. Older
 * server snapshots never win; on a timestamp tie the more restrictive status wins,
 * and a killed session never comes back to life.
 */
export function mergeSessionView(prev: TargetSessionView | undefined, next: TargetSessionView): TargetSessionView {
  if (!prev) return next;
  if (prev.status === 'killed' && next.status !== 'killed') return prev;
  const a = ts(prev.updatedAt);
  const b = ts(next.updatedAt);
  if (b > a) return next;
  if (b < a) return prev;
  return STATUS_RANK[next.status] >= STATUS_RANK[prev.status] ? next : prev;
}

export function isLiveSession(s: TargetSessionView): boolean {
  return s.status !== 'killed';
}

function timeoutSignal(ms: number, parent?: AbortSignal): { signal: AbortSignal; cancel: () => void } {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(new DOMException('Request timed out', 'TimeoutError')), ms);
  const onParentAbort = () => ctrl.abort(parent?.reason);
  parent?.addEventListener('abort', onParentAbort, { once: true });
  return {
    signal: ctrl.signal,
    cancel: () => {
      window.clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}

interface IsolationControlValue {
  sessions: TargetSessionView[];
  connection: ConnectionState;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  initialLoading: boolean;
  pendingEmergency: ReadonlyMap<string, PendingEmergency>;
  emergencyError: string | null;
  clearEmergencyError: () => void;
  refresh: () => Promise<void>;
  takeOverAll: (inputSource: TakeoverInputSource) => Promise<void>;
  takeOver: (sessionId: string, inputSource: TakeoverInputSource) => Promise<boolean>;
  kill: (sessionId: string) => Promise<boolean>;
  killAll: () => Promise<void>;
  /** Merge a session view returned by a mutation (start / handback / allowlist). */
  applySession: (view: TargetSessionView) => void;
  hasGrant: (sessionId: string) => boolean;
  getGrant: (sessionId: string) => string | undefined;
  setGrant: (sessionId: string, grantId: string) => void;
  dropGrant: (sessionId: string) => void;
  announcement: string;
  announce: (message: string) => void;
  modalOpen: boolean;
  registerModal: () => () => void;
}

const IsolationControlContext = createContext<IsolationControlValue | null>(null);

export function useIsolationControl(): IsolationControlValue {
  const ctx = useContext(IsolationControlContext);
  if (!ctx) throw new Error('useIsolationControl must be used inside <IsolationControlProvider>.');
  return ctx;
}

/** Marks a modal layer as open so App can make the background `inert`. */
export function useModalLayer(open: boolean): void {
  const { registerModal } = useIsolationControl();
  useLayoutEffect(() => {
    if (!open) return undefined;
    return registerModal();
  }, [open, registerModal]);
}

export function IsolationControlProvider({ children }: { children: ReactNode }) {
  const [sessions, setSessions] = useState<TargetSessionView[]>([]);
  const sessionsRef = useRef<TargetSessionView[]>([]);
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [lastSyncError, setLastSyncError] = useState<string | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [pendingEmergency, setPendingEmergency] = useState<ReadonlyMap<string, PendingEmergency>>(new Map());
  const pendingRef = useRef<Map<string, PendingEmergency>>(new Map());
  // `retrying` errors clear themselves once every pending emergency request is confirmed.
  const [emergencyErrorState, setEmergencyErrorState] = useState<{ message: string; retrying: boolean } | null>(null);
  const setEmergencyError = useCallback((message: string | null, retrying = false) => {
    setEmergencyErrorState(message ? { message, retrying } : null);
  }, []);
  const emergencyError = emergencyErrorState?.message ?? null;
  const [announcement, setAnnouncement] = useState('');
  const [modalCount, setModalCount] = useState(0);
  const [grantVersion, setGrantVersion] = useState(0);
  const grantsRef = useRef<Map<string, string>>(new Map());
  const inFlightEmergencyRef = useRef<Set<string>>(new Set());
  const pendingSourceRef = useRef<Map<string, TakeoverInputSource>>(new Map());

  // Stale-response guards.
  const listSeqRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const mutationEpochRef = useRef(0);
  const sessionMutationEpochRef = useRef<Map<string, number>>(new Map());

  const commitSessions = useCallback((next: TargetSessionView[]) => {
    sessionsRef.current = next;
    setSessions(next);
  }, []);

  const announce = useCallback((message: string) => {
    // Re-set even when the text repeats so screen readers announce it again.
    setAnnouncement('');
    window.setTimeout(() => setAnnouncement(message), 20);
  }, []);

  const dropGrant = useCallback((sessionId: string) => {
    if (grantsRef.current.delete(sessionId)) setGrantVersion((v) => v + 1);
  }, []);

  const setGrant = useCallback((sessionId: string, grantId: string) => {
    grantsRef.current.set(sessionId, grantId);
    setGrantVersion((v) => v + 1);
  }, []);

  const reconcileGrants = useCallback((list: TargetSessionView[]) => {
    let changed = false;
    for (const s of list) {
      if ((s.status !== 'active' || !s.grantActive) && grantsRef.current.delete(s.sessionId)) changed = true;
    }
    if (changed) setGrantVersion((v) => v + 1);
  }, []);

  const applySession = useCallback(
    (view: TargetSessionView) => {
      mutationEpochRef.current += 1;
      sessionMutationEpochRef.current.set(view.sessionId, mutationEpochRef.current);
      const prev = sessionsRef.current;
      const idx = prev.findIndex((s) => s.sessionId === view.sessionId);
      const merged = mergeSessionView(idx >= 0 ? prev[idx] : undefined, view);
      const next = idx >= 0 ? prev.map((s, i) => (i === idx ? merged : s)) : [...prev, merged];
      commitSessions(next);
      reconcileGrants([merged]);
    },
    [commitSessions, reconcileGrants],
  );

  const setPending = useCallback((sessionId: string, kind: PendingEmergency | null) => {
    const map = new Map(pendingRef.current);
    if (kind) {
      // A pending kill is never downgraded to a takeover.
      if (map.get(sessionId) === 'kill' && kind === 'takeover') return;
      map.set(sessionId, kind);
    } else {
      map.delete(sessionId);
    }
    pendingRef.current = map;
    setPendingEmergency(map);
    if (map.size === 0) setEmergencyErrorState((prev) => (prev?.retrying ? null : prev));
  }, []);

  const takeOverOne = useCallback(
    async (sessionId: string, inputSource: TakeoverInputSource, quiet: boolean): Promise<boolean> => {
      // Local suspension first: drop the grant so this tab cannot dispatch, mark pending.
      dropGrant(sessionId);
      setPending(sessionId, 'takeover');
      pendingSourceRef.current.set(sessionId, inputSource);
      if (inFlightEmergencyRef.current.has(sessionId)) return false;
      inFlightEmergencyRef.current.add(sessionId);
      const started = performance.now();
      const t = timeoutSignal(EMERGENCY_TIMEOUT_MS);
      try {
        const res = await takeOverControllerSession(sessionId, inputSource, t.signal);
        if (res?.session) applySession(res.session);
        if (pendingRef.current.get(sessionId) === 'takeover') setPending(sessionId, null);
        if (!quiet) {
          announce(
            `Human Take Over (${inputSource}) for ${sessionId} confirmed in ${Math.round(performance.now() - started)} ms. `
              + `Local suspension ${res?.localSuspendedAt ? `at ${res.localSuspendedAt}` : 'not reported'}; remote acknowledgement ${res?.remoteAcknowledged ?? 'unknown'}.`,
          );
        }
        return true;
      } catch (err) {
        if (isNetworkFailure(err)) {
          // Keep it pending; it is re-sent as soon as the Panel answers again.
          setConnection('disconnected');
          setEmergencyError(`Take Over for ${sessionId} not yet confirmed (${describeApiError(err)}). It will be retried automatically.`, true);
        } else {
          setPending(sessionId, null);
          setEmergencyError(`Take Over failed for ${sessionId}: ${describeApiError(err)}`);
        }
        return false;
      } finally {
        t.cancel();
        inFlightEmergencyRef.current.delete(sessionId);
      }
    },
    [announce, applySession, dropGrant, setPending],
  );

  const takeOver = useCallback(
    (sessionId: string, inputSource: TakeoverInputSource) => takeOverOne(sessionId, inputSource, false),
    [takeOverOne],
  );

  const kill = useCallback(
    async (sessionId: string): Promise<boolean> => {
      dropGrant(sessionId);
      setPending(sessionId, 'kill');
      if (inFlightEmergencyRef.current.has(`kill:${sessionId}`)) return false;
      inFlightEmergencyRef.current.add(`kill:${sessionId}`);
      const t = timeoutSignal(EMERGENCY_TIMEOUT_MS);
      try {
        const res = await killControllerSession(sessionId, t.signal);
        if (res?.session) applySession(res.session);
        setPending(sessionId, null);
        const outcomes = res?.inFlightOutcomes ?? [];
        announce(
          `Emergency Kill: session ${sessionId} killed. Local suspension ${res?.localSuspendedAt ? `at ${res.localSuspendedAt}` : 'not reported'}; remote acknowledgement ${res?.remoteAcknowledged ?? 'unknown'}`
            + (outcomes.length ? `; in-flight: ${outcomes.map((o) => o.outcome).join(', ')}.` : '.'),
        );
        return true;
      } catch (err) {
        if (isNetworkFailure(err)) {
          setConnection('disconnected');
          setEmergencyError(`Emergency Kill for ${sessionId} not yet confirmed (${describeApiError(err)}). It will be retried automatically.`, true);
        } else {
          setPending(sessionId, null);
          setEmergencyError(`Emergency Kill failed for ${sessionId}: ${describeApiError(err)}`);
        }
        return false;
      } finally {
        t.cancel();
        inFlightEmergencyRef.current.delete(`kill:${sessionId}`);
      }
    },
    [announce, applySession, dropGrant, setPending],
  );

  const retryPendingEmergencies = useCallback(() => {
    for (const [id, kind] of pendingRef.current) {
      if (kind === 'kill') {
        if (!inFlightEmergencyRef.current.has(`kill:${id}`)) void kill(id);
      } else if (!inFlightEmergencyRef.current.has(id)) {
        void takeOverOne(id, pendingSourceRef.current.get(id) ?? 'keyboard', false);
      }
    }
  }, [kill, takeOverOne]);

  const refresh = useCallback(async () => {
    listAbortRef.current?.abort();
    const ctrl = new AbortController();
    listAbortRef.current = ctrl;
    const seq = ++listSeqRef.current;
    const epochAtIssue = mutationEpochRef.current;
    const t = timeoutSignal(LIST_TIMEOUT_MS, ctrl.signal);
    try {
      const list = await listAllControllerSessions(t.signal);
      if (seq !== listSeqRef.current) return; // a newer request superseded this one
      const prevById = new Map(sessionsRef.current.map((s) => [s.sessionId, s]));
      const seen = new Set<string>();
      const merged: TargetSessionView[] = list.map((incoming) => {
        seen.add(incoming.sessionId);
        const prev = prevById.get(incoming.sessionId);
        const mutatedAfterIssue = (sessionMutationEpochRef.current.get(incoming.sessionId) ?? 0) > epochAtIssue;
        if (prev && mutatedAfterIssue && ts(incoming.updatedAt) <= ts(prev.updatedAt)) return prev;
        return mergeSessionView(prev, incoming);
      });
      // Keep sessions created/mutated locally after this list was requested.
      for (const prev of sessionsRef.current) {
        if (!seen.has(prev.sessionId) && (sessionMutationEpochRef.current.get(prev.sessionId) ?? 0) > epochAtIssue) {
          merged.push(prev);
        }
      }
      commitSessions(merged);
      reconcileGrants(merged);
      setConnection('connected');
      setLastSyncError(null);
      setLastSyncedAt(new Date().toLocaleTimeString());
      if (pendingRef.current.size > 0) retryPendingEmergencies();
    } catch (err) {
      if (seq !== listSeqRef.current) return;
      if (ctrl.signal.aborted) return; // superseded / unmounted, not a timeout
      const apiErr = err as ApiError;
      if (apiErr?.status === 403 && apiErr.code === 'ISOLATION_HOSTED_DENIED') {
        setConnection('hosted-denied');
        setLastSyncError(describeApiError(err));
        return;
      }
      setConnection('disconnected');
      setLastSyncError(describeApiError(err));
    } finally {
      t.cancel();
      if (seq === listSeqRef.current) {
        if (listAbortRef.current === ctrl) listAbortRef.current = null;
        setInitialLoading(false);
      }
    }
  }, [commitSessions, reconcileGrants, retryPendingEmergencies]);

  const takeOverAll = useCallback(
    async (inputSource: TakeoverInputSource) => {
      setEmergencyError(null);
      const targeted = new Set<string>();
      const tasks: Array<Promise<boolean>> = [];
      // 1. Instantly suspend every session we already know is active.
      for (const s of sessionsRef.current) {
        if (s.status === 'active') {
          targeted.add(s.sessionId);
          tasks.push(takeOverOne(s.sessionId, inputSource, true));
        }
      }
      // 2. In parallel, discover sessions started elsewhere since the last poll.
      const discovery = (async () => {
        const t = timeoutSignal(LIST_TIMEOUT_MS);
        try {
          const fresh = await listAllControllerSessions(t.signal);
          for (const s of fresh) {
            if (s.status === 'active' && !targeted.has(s.sessionId)) {
              targeted.add(s.sessionId);
              tasks.push(takeOverOne(s.sessionId, inputSource, true));
            }
          }
        } catch {
          // Known sessions were already targeted; polling reports the connection state.
        } finally {
          t.cancel();
        }
      })();
      await discovery;
      const results = await Promise.all(tasks);
      const ok = results.filter(Boolean).length;
      if (targeted.size === 0) {
        announce(`Human Take Over (${inputSource}): no active controller sessions to take over.`);
      } else {
        const ackSummary = sessionsRef.current
          .filter((s) => targeted.has(s.sessionId))
          .map((s) => `${s.sessionId}: local ${s.localSuspendedAt ? 'suspended' : 'pending'}, remote ${s.remoteAcknowledged}`)
          .join('; ');
        announce(
          `Human Take Over (${inputSource}): ${ok} of ${targeted.size} active session(s) suspended. ${ackSummary}`,
        );
      }
      void refresh();
    },
    [announce, refresh, takeOverOne],
  );

  const killAll = useCallback(async () => {
    setEmergencyError(null);
    const ids = sessionsRef.current.filter(isLiveSession).map((s) => s.sessionId);
    if (ids.length === 0) {
      announce('Emergency Kill: no live controller sessions.');
      return;
    }
    await Promise.all(ids.map((id) => kill(id)));
    void refresh();
  }, [announce, kill, refresh]);

  // Initial load + adaptive polling.
  const needsFastPoll =
    sessions.some((s) => isLiveSession(s) || s.remoteAcknowledged === 'pending')
    || pendingEmergency.size > 0
    || connection === 'disconnected';
  useEffect(() => {
    if (connection === 'hosted-denied') return undefined;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      await refresh();
      if (!cancelled) timer = window.setTimeout(() => void tick(), needsFastPoll ? FAST_POLL_MS : SLOW_POLL_MS);
    };
    timer = window.setTimeout(() => void tick(), initialLoading ? 0 : needsFastPoll ? FAST_POLL_MS : SLOW_POLL_MS);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
    // initialLoading is only read for the first delay.
  }, [connection === 'hosted-denied', needsFastPoll, refresh]);

  useEffect(() => () => listAbortRef.current?.abort(), []);

  // Global Take Over shortcuts — registered once for the whole Workbench.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey) return;
      const key = e.key.toLowerCase();
      const isT = e.code === 'KeyT' || key === 't';
      const isY = e.code === 'KeyY' || key === 'y';
      if (!isT && !isY) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      void takeOverAll('keyboard');
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [takeOverAll]);

  const registerModal = useCallback(() => {
    setModalCount((c) => c + 1);
    return () => setModalCount((c) => Math.max(0, c - 1));
  }, []);

  const value = useMemo<IsolationControlValue>(
    () => ({
      sessions,
      connection,
      lastSyncedAt,
      lastSyncError,
      initialLoading,
      pendingEmergency,
      emergencyError,
      clearEmergencyError: () => setEmergencyError(null),
      refresh,
      takeOverAll,
      takeOver,
      kill,
      killAll,
      applySession,
      hasGrant: (id: string) => grantsRef.current.has(id),
      getGrant: (id: string) => grantsRef.current.get(id),
      setGrant,
      dropGrant,
      announcement,
      announce,
      modalOpen: modalCount > 0,
      registerModal,
    }),
    // Grants live in grantsRef; grantVersion re-creates the value whenever they change.
    [
      sessions, connection, lastSyncedAt, lastSyncError, initialLoading, pendingEmergency, emergencyError,
      refresh, takeOverAll, takeOver, kill, killAll, applySession, setGrant, dropGrant, announcement, announce,
      modalCount, registerModal, grantVersion,
    ],
  );

  return <IsolationControlContext.Provider value={value}>{children}</IsolationControlContext.Provider>;
}

/**
 * Persistent emergency controls. App renders this OUTSIDE the inert region and
 * above every modal layer, so Take Over / Emergency Kill are never blocked.
 */
export function EmergencyControlBar({ forceVisible = false }: { forceVisible?: boolean }) {
  const { sessions, connection, pendingEmergency, emergencyError, clearEmergencyError, modalOpen, takeOverAll, killAll } =
    useIsolationControl();
  const live = sessions.filter(isLiveSession);
  const active = live.filter((s) => s.status === 'active');
  const visible = forceVisible || modalOpen || live.length > 0 || pendingEmergency.size > 0;
  if (!visible) return null;
  return (
    <div className="wb-emergency-bar" role="region" aria-label="Emergency controls">
      <span className="wb-emergency-bar-status">
        {active.length} active · {live.length} live session{live.length === 1 ? '' : 's'}
        {pendingEmergency.size > 0 ? ` · ${pendingEmergency.size} emergency request(s) pending` : ''}
        {connection === 'disconnected' ? ' · Panel unreachable' : ''}
      </span>
      <button type="button" className="wb-btn" onClick={() => void takeOverAll('pointer')}>
        <Hand size={14} aria-hidden="true" />
        Take Over all active ({TAKEOVER_SHORTCUT} / {TAKEOVER_ALT_SHORTCUT})
      </button>
      <button type="button" className="wb-btn wb-btn-danger" onClick={() => void killAll()}>
        <OctagonX size={14} aria-hidden="true" />
        Emergency Kill all
      </button>
      {emergencyError && (
        <span role="alert" className="wb-emergency-bar-error">
          {emergencyError}{' '}
          <button type="button" className="wb-link-btn" onClick={clearEmergencyError}>
            Dismiss
          </button>
        </span>
      )}
    </div>
  );
}
