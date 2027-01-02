// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 56 / Sprint 56.0.2 — Strict-CSP Native SVG/DOM Live Process Flow Canvas (`Flow ↔ Board`).
 *
 * Zero external graph/diagram libraries, zero inline scripts, zero inline `style=` attributes.
 * Pairs every state with color + stroke dash pattern + explicit icon + plain-text label, keeps
 * decorative SVG curves out of focus order (`aria-hidden="true"`), exposes full keyboard/SR parity
 * via synchronized `Board` view, and docks a truthful multi-window source-and-age quota/spend footer.
 */

import { compositorLabel, fetchWorkbenchPhase60Status, type WorkbenchPhase58StatusView, type WorkbenchPhase59StatusView } from '../api';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  FileDiff,
  GitBranch,
  Layers,
  LayoutGrid,
  MessageCircleQuestion,
  PauseCircle,
  Play,
  RefreshCw,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import {
  extractErrorMessage,
  fetchWorkbenchProcessFlow,
  fetchProcessFlowActions,
  fetchProcessFlowReview,
  type ProcessFlowReviewView,
  type ProcessFlowActionView,
  markWorkbenchProcessFlowNodeSeen,
  subscribeWorkbenchProcessFlowStream,
  type ApiError,
  type ProcessFlowCoordinatorView,
  type ProcessFlowMetricView,
  type ProcessFlowNodeView,
  type ProcessFlowSnapshotView,
  type ProcessFlowStateView,
} from '../api';

import { ElasticSlotDensityPanel } from './ElasticSlotDensityPanel';
import { SwarmProtocolComparisonPanel } from './SwarmProtocolComparisonPanel';

export type ProcessFlowFilterId = 'all' | 'waiting_for_user' | 'done_to_review' | 'working';
export type ProcessFlowViewMode = 'flow' | 'board';

export interface ProcessFlowCanvasProps {
  /** Optional preloaded or replay snapshot (when provided, skips live fetch unless `onRefresh` supplied). */
  snapshotOverride?: ProcessFlowSnapshotView | null;
  /** Optional explicit banner text for bundled offline replay fixtures. */
  replayBanner?: string | null;
  /** Operator display identity shown in preflight previews. */
  operatorLabel?: string;
  /** Whether background execution is currently paused (for footer Emergency Pause control). */
  backgroundPaused?: boolean;
  /** Callback to open an authorized diff/thread target. */
  onOpenDiff?: (node: ProcessFlowNodeView, target: ProcessFlowReviewView) => void;
  /** Callback to open Wallet / spend limits (`Browse only · $0`). */
  onOpenWallet?: () => void;
  /** Callback for Emergency Pause control in footer. */
  onEmergencyPause?: () => void;
  /** Optional Sprint 56.0.3 live action handler for clarification answers. */
  onSubmitAnswer?: (node: ProcessFlowNodeView, answer: string, clientRequestId: string) => Promise<void>;
  /** Optional Sprint 56.0.3 live action handler for signed human permission approvals. */
  onSubmitApproval?: (
    node: ProcessFlowNodeView,
    receiptJson: string,
  ) => Promise<{ resumedOperationId?: string | null; requestStatus?: string } | void>;
  /** Optional Sprint 56.0.3 custom `Mark seen` handler (used by offline replay in memory). */
  onMarkSeenOverride?: (node: ProcessFlowNodeView) => Promise<void>;
  /** Optional callback to refresh snapshot when overridden externally. */
  onRefreshOverride?: () => Promise<void>;
  /** Optional bounded periodic recheck interval in ms (default 30000ms). */
  recheckIntervalMs?: number;
  /** Disable live SSE stream subscription (true automatically when controlled/replay). */
  disableLiveStream?: boolean;
  /** Optional external status notification callback. */
  onStatus?: (msg: string) => void;
}

function formatAgeLabel(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs)) return 'age unknown';
  const secs = Math.max(0, Math.round(ageMs / 1000));
  if (secs < 60) return `read ${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `read ${mins} min ago`;
  const hrs = Math.round(mins / 60);
  return `read ${hrs}h ago`;
}

function formatElapsedLabel(elapsedMs: number | null): string | null {
  if (elapsedMs === null || !Number.isFinite(elapsedMs)) return null;
  const secs = Math.max(0, Math.round(elapsedMs / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
}

function formatResetTime(metric: ProcessFlowMetricView<string>): string {
  if (metric.freshness === 'unavailable' || !metric.value) {
    return 'reset time unavailable';
  }
  if (metric.freshness === 'stale') {
    return 'reset stale';
  }
  const dt = new Date(metric.value);
  if (!Number.isFinite(dt.getTime())) return 'reset time unavailable';
  const hh = String(dt.getUTCHours()).padStart(2, '0');
  const mm = String(dt.getUTCMinutes()).padStart(2, '0');
  const day = dt.toUTCString().slice(0, 11);
  return `resets ${day} ${hh}:${mm} UTC`;
}

function formatUsdMetric(metric: ProcessFlowMetricView<number>): string {
  if (metric.freshness === 'unavailable' || metric.value === null) {
    return 'unavailable';
  }
  const amt = `$${metric.value.toFixed(2)}`;
  const age = formatAgeLabel(metric.ageMs);
  return `${amt} (${metric.freshness} · ${metric.source} · ${age})`;
}

function stateSymbol(state: ProcessFlowStateView): string {
  switch (state) {
    case 'waiting_for_user':
      return '!';
    case 'done_to_review':
      return '✓';
    case 'working':
      return '●';
    case 'fenced_or_stale':
      return '⚠';
    default:
      return '○';
  }
}

function stateTextLabel(state: ProcessFlowStateView): string {
  switch (state) {
    case 'waiting_for_user':
      return 'Waiting for you';
    case 'done_to_review':
      return 'To review';
    case 'working':
      return 'Working';
    case 'fenced_or_stale':
      return 'Stale / fenced';
    default:
      return 'Idle';
  }
}

function formatSafeProcessFlowError(err: unknown): { message: string; accessLost: boolean } {
  const apiErr = err as ApiError | undefined;
  const status = apiErr?.status;
  const code = apiErr?.code ?? '';
  if (status === 401 || status === 403 || code === 'CONTROLLER_OPERATOR_TOKEN_REQUIRED' || code === 'MEMBERSHIP_REVOKED' || code === 'MEMBERSHIP_EXPIRED') {
    return {
      message: 'Access to Process Flow requires an active authorized operator session. Re-authenticate or pair your Desktop session to continue.',
      accessLost: true,
    };
  }
  if (status === 409 || code === 'REVISION_MISMATCH') {
    return {
      message: 'This node updated on the server while you were viewing it. Refreshing to load the latest state.',
      accessLost: false,
    };
  }
  if (code === 'MARK_SEEN_DONE_NODES_ONLY') {
    return {
      message: 'Only completed reviewable deliverables can be marked seen. Pending permissions and clarifications require their explicit decision action.',
      accessLost: false,
    };
  }
  const msg = extractErrorMessage(err);
  if (!msg || /unexpected token|json/i.test(msg)) {
    return {
      message: 'Received an invalid or incomplete response from the server. Retry to refresh.',
      accessLost: false,
    };
  }
  return { message: msg.slice(0, 220), accessLost: false };
}

interface PreflightModalState {
  kind: 'answer' | 'review_and_approve';
  node: ProcessFlowNodeView;
  choices: ProcessFlowActionView[];
}

export function ProcessFlowCanvas({
  snapshotOverride,
  replayBanner = null,
  operatorLabel = 'Desktop Operator',
  backgroundPaused = false,
  onOpenDiff,
  onOpenWallet,
  onEmergencyPause,
  onSubmitAnswer,
  onSubmitApproval,
  onMarkSeenOverride,
  onRefreshOverride,
  recheckIntervalMs = 30_000,
  disableLiveStream = false,
  onStatus,
}: ProcessFlowCanvasProps) {
  const isControlled = snapshotOverride !== undefined;
  const [slots, setSlots] = useState<WorkbenchPhase58StatusView | null>(null);
  const [swarm, setSwarm] = useState<WorkbenchPhase59StatusView | null>(null);
  const offline = disableLiveStream || isControlled;
  const hops = !offline ? slots?.recentMigrations : undefined;
  const lastHop = hops?.at(-1);
  const runs = !offline ? swarm?.runs : undefined;
  const liveRuns = runs?.filter(run => run.executionMode === 'live_model_run');
  const [compositor, setCompositor] = useState<string | null>(null);
  useEffect(() => {
    if (disableLiveStream || isControlled) {
      setCompositor(null);
      setSlots(null);
      setSwarm(null);
      return;
    }
    let active = true;
    const update = async () => {
      const label = await fetchWorkbenchPhase60Status().then(compositorLabel).catch(() => 'Gateway unavailable');
      if (active) setCompositor(label);
    };
    void update();
    const timer = window.setInterval(() => void update(), 15_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [disableLiveStream, isControlled]);
  const [liveSnapshot, setLiveSnapshot] = useState<ProcessFlowSnapshotView | null>(null);
  const [loading, setLoading] = useState<boolean>(!isControlled);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [accessLost, setAccessLost] = useState<boolean>(false);
  const [transportOffline, setTransportOffline] = useState<boolean>(false);
  const [lastObservedAt, setLastObservedAt] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<ProcessFlowViewMode>('flow');
  const [filter, setFilter] = useState<ProcessFlowFilterId>('all');
  const [expandedClusters, setExpandedClusters] = useState<Record<string, boolean>>({});
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [busyNodeIds, setBusyNodeIds] = useState<Record<string, boolean>>({});
  const [announcement, setAnnouncement] = useState<string>('');

  // Native <dialog> preflight modal state (for Answer & Review/Approve)
  const [preflight, setPreflight] = useState<PreflightModalState | null>(null);
  const [answerDraft, setAnswerDraft] = useState<string>('');
  const [answerClientRequestId, setAnswerClientRequestId] = useState<string>('');
  const [receiptDraft, setReceiptDraft] = useState<string>('');
  const [approvalConfirmed, setApprovalConfirmed] = useState<boolean>(false);
  const [dialogBusy, setDialogBusy] = useState<boolean>(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [dialogNeedsFreshTerms, setDialogNeedsFreshTerms] = useState<boolean>(false);

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const regionFocusFallbackRef = useRef<HTMLButtonElement | null>(null);
  const lastTriggerElRef = useRef<HTMLElement | null>(null);
  const dialogTitleId = useId();
  const requestSeqRef = useRef(0);
  const generationRef = useRef(0);
  const dialogSeq = useRef(0);
  const connected = useRef(disableLiveStream);
  const latest = useRef<ProcessFlowSnapshotView | null>(null);
  const retireDialog = useCallback(() => {
    ++dialogSeq.current;
    setPreflight(null);
    setAnswerDraft('');
    setAnswerClientRequestId('');
    setReceiptDraft('');
    setApprovalConfirmed(false);
    setDialogError(null);
    setDialogNeedsFreshTerms(false);
    setDialogBusy(false);
    if (dialogRef.current?.open) dialogRef.current.close();
  }, []);
  const lastStreamSeqRef = useRef(0);
  const activeScopeIdRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);
  const dirtyDuringFetchRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const coalesceTimerRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);

  const rawSnapshot = isControlled ? snapshotOverride : liveSnapshot;
  const snapshot: ProcessFlowSnapshotView | null = useMemo(() => {
    if (!rawSnapshot) return null;
    if (!isControlled && transportOffline) {
      return {
        ...rawSnapshot,
        streamFreshness: 'offline',
        observedAt: rawSnapshot.observedAt ?? lastObservedAt,
      };
    }
    return rawSnapshot;
  }, [rawSnapshot, isControlled, transportOffline, lastObservedAt]);

  const announceOnce = useCallback((text: string) => {
    setAnnouncement(text);
    onStatus?.(text);
  }, [onStatus]);

  const restoreFocusSafely = useCallback((el?: HTMLElement | null) => {
    const candidate = el ?? lastTriggerElRef.current;
    if (candidate && candidate.isConnected && !candidate.hasAttribute('disabled')) {
      candidate.focus();
      return;
    }
    regionFocusFallbackRef.current?.focus();
  }, []);

  const purgePrivateState = useCallback((reasonMessage?: string) => {
    generationRef.current += 1;
    connected.current = false;
    latest.current = null;
    setLastObservedAt(null);
    setBusyNodeIds({});
    setLoading(false);
    lastTriggerElRef.current = null;
    abortRef.current?.abort();
    streamAbortRef.current?.abort();
    if (coalesceTimerRef.current !== null) {
      window.clearTimeout(coalesceTimerRef.current);
      coalesceTimerRef.current = null;
    }
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    setAccessLost(true);
    setTransportOffline(false);
    setLiveSnapshot(null);
    setSelectedNodeId(null);
    setExpandedClusters({});
    setFilter('all');
    retireDialog();
    if (reasonMessage) {
      setErrorText(reasonMessage);
      announceOnce(reasonMessage);
    }
  }, [announceOnce, retireDialog]);

  const invalidateTransport = useCallback(() => {
    retireDialog();
    latest.current = null;
    setLiveSnapshot(null);
    setTransportOffline(true);
    setBusyNodeIds({});
    setSelectedNodeId(null);
    setExpandedClusters({});
    setFilter('all');
    setLoading(false);
  }, [retireDialog]);

  const loadSnapshot = useCallback(async (opts: { silent?: boolean } = {}): Promise<ProcessFlowSnapshotView | null> => {
    if (isControlled) {
      if (onRefreshOverride) {
        if (!opts.silent) setLoading(true);
        try {
          await onRefreshOverride();
        } finally {
          if (!opts.silent) setLoading(false);
        }
      }
      return snapshotOverride ?? null;
    }
    if (!connected.current) return null;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const gen = generationRef.current;
    const seq = ++requestSeqRef.current;
    inFlightRef.current = true;
    dirtyDuringFetchRef.current = false;
    if (!opts.silent) setLoading(true);
    setErrorText(null);
    try {
      const next = await fetchWorkbenchProcessFlow(AbortSignal.any([ctrl.signal, AbortSignal.timeout(12000)]));
      if (gen !== generationRef.current || seq !== requestSeqRef.current || ctrl.signal.aborted) {
        return null;
      }
      if (!connected.current || dirtyDuringFetchRef.current) return null;
      latest.current = next;
      setAccessLost(false);
      setTransportOffline(false);
      if (next.observedAt) setLastObservedAt(next.observedAt);
      setLiveSnapshot(next);
      const dlg = dialogRef.current;
      if (dlg?.open && (next.streamFreshness !== 'live' || !next.nodes.some((n) =>
          n.id === dlg.dataset.nodeId && n.revisionDigest === dlg.dataset.revision &&
          n.quickActions.some((action) => action === dlg.dataset.kind)))) {
        retireDialog();
        queueMicrotask(() => restoreFocusSafely(null));
      }
      return next;
    } catch (err) {
      if (gen !== generationRef.current || seq !== requestSeqRef.current || ctrl.signal.aborted) {
        return null;
      }
      const formatted = formatSafeProcessFlowError(err);
      if (formatted.accessLost) {
        purgePrivateState(formatted.message);
      } else {
        invalidateTransport();
        setErrorText(formatted.message);
        announceOnce(formatted.message);
      }
      return null;
    } finally {
      if (seq === requestSeqRef.current) {
        inFlightRef.current = false;
        setLoading(false);
        if (dirtyDuringFetchRef.current && gen === generationRef.current) {
          dirtyDuringFetchRef.current = false;
          void loadSnapshot({ silent: true });
        }
      }
    }
  }, [isControlled, onRefreshOverride, snapshotOverride, announceOnce, purgePrivateState, restoreFocusSafely, retireDialog, invalidateTransport]);

  const scheduleCoalescedRefresh = useCallback(() => {
    if (isControlled) return;
    if (inFlightRef.current) {
      dirtyDuringFetchRef.current = true;
      return;
    }
    if (coalesceTimerRef.current !== null) return;
    coalesceTimerRef.current = window.setTimeout(() => {
      coalesceTimerRef.current = null;
      void loadSnapshot({ silent: true });
    }, 120);
  }, [isControlled, loadSnapshot]);

  // Subscribe to authenticated scoped SSE stream BEFORE initial GET, with bounded reconnect & periodic recheck.
  useEffect(() => {
    if (isControlled) return;
    const gen = ++generationRef.current;
    let disposed = false;
    let backoffMs = 1500;

    const connectStream = () => {
      if (disposed || disableLiveStream || gen !== generationRef.current) return;
      streamAbortRef.current?.abort();
      const ctrl = new AbortController();
      streamAbortRef.current = ctrl;
      lastStreamSeqRef.current = 0;

      void subscribeWorkbenchProcessFlowStream(
        {
          onConnected: (frame) => {
            if (disposed || gen !== generationRef.current) return;
            backoffMs = 1500;
            lastStreamSeqRef.current = frame.seq;
            if (activeScopeIdRef.current && activeScopeIdRef.current !== frame.scopeId) invalidateTransport();
            activeScopeIdRef.current = frame.scopeId;
            connected.current = true;
            void loadSnapshot();
          },
          onInvalidate: (frame) => {
            if (disposed || gen !== generationRef.current) return;
            const prevSeq = lastStreamSeqRef.current;
            if (prevSeq > 0 && frame.seq <= prevSeq) return; // Ignore duplicate or out-of-order frames.
            const hasGap = prevSeq > 0 && frame.seq > prevSeq + 1;
            lastStreamSeqRef.current = frame.seq;
            if (hasGap) {
              // Sequence gap -> resync immediately from authoritative GET.
              void loadSnapshot({ silent: true });
            } else {
              scheduleCoalescedRefresh();
            }
          },
          onAccessChanged: () => {
            if (disposed || gen !== generationRef.current) return;
            purgePrivateState(
              'Access to Process Flow changed or was revoked. Private workspace details and drafts have been cleared.',
            );
          },
          onDisconnect: () => {
            if (disposed || gen !== generationRef.current) return;
            if (coalesceTimerRef.current !== null) {
              window.clearTimeout(coalesceTimerRef.current);
              coalesceTimerRef.current = null;
            }
            dirtyDuringFetchRef.current = false;
            connected.current = false;
            abortRef.current?.abort();
            invalidateTransport();
            announceOnce('Live Process Flow stream disconnected. Animations paused and inline mutations disabled.');
            if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
            const delay = backoffMs;
            backoffMs = Math.min(8000, Math.round(backoffMs * 1.6));
            reconnectTimerRef.current = window.setTimeout(() => {
              reconnectTimerRef.current = null;
              connectStream();
            }, delay);
          },
        },
        ctrl.signal,
      );
    };

    // Subscribe BEFORE initial GET so invalidations during initial read are never missed.
    connected.current = disableLiveStream;
    if (disableLiveStream) void loadSnapshot();
    else connectStream();

    const recheckTimer =
      recheckIntervalMs > 0
        ? window.setInterval(() => {
            if (!disposed && gen === generationRef.current) {
              void loadSnapshot({ silent: true });
            }
          }, Math.max(2000, recheckIntervalMs))
        : null;

    const handleVisibilityOrRestore = () => {
      if (disposed || gen !== generationRef.current) return;
      if (document.visibilityState === 'visible') {
        void loadSnapshot({ silent: true });
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityOrRestore);
    window.addEventListener('pageshow', handleVisibilityOrRestore);

    return () => {
      disposed = true;
      ++generationRef.current;
      ++dialogSeq.current;
      connected.current = false;
      latest.current = null;
      abortRef.current?.abort();
      streamAbortRef.current?.abort();
      if (coalesceTimerRef.current !== null) {
        window.clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (recheckTimer !== null) window.clearInterval(recheckTimer);
      document.removeEventListener('visibilitychange', handleVisibilityOrRestore);
      window.removeEventListener('pageshow', handleVisibilityOrRestore);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isControlled, disableLiveStream, recheckIntervalMs]);

  // Open/close native <dialog> via showModal() so browser handles top-layer, Esc, and focus restoration.
  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (preflight) {
      if (!dlg.open) {
        try {
          dlg.showModal();
        } catch {
          // Fallback if test environment lacks showModal
        }
      }
    } else if (dlg.open) {
      dlg.close();
    }
  }, [preflight]);

  // Compute filtered visible nodes while preserving authorized parent context and revealing matching collapsed children!
  const computed = useMemo(() => {
    if (!snapshot) {
      return {
        coordinators: [] as ProcessFlowCoordinatorView[],
        col1Nodes: [] as ProcessFlowNodeView[],
        col2Nodes: [] as ProcessFlowNodeView[],
        visibleNodes: [] as ProcessFlowNodeView[],
        autoExpandedIds: new Set<string>(),
        totalRecords: 0,
        visibleRecords: 0,
        svgHeight: 260,
        svgPaths: [] as Array<{ id: string; d: string; state: ProcessFlowStateView; semanticKind: string }>,
        coordById: new Map<string, ProcessFlowCoordinatorView>(),
        nodeById: new Map<string, ProcessFlowNodeView>(),
      };
    }

    const coordById = new Map(snapshot.coordinators.map((c) => [c.id, c]));
    const nodeById = new Map(snapshot.nodes.map((n) => [n.id, n]));
    const matchesFilter = (state: ProcessFlowStateView) => filter === 'all' || state === filter;

    // Identify direct matches & auto-reveal collapsed ancestors when a nested child matches the active filter.
    const autoExpandedIds = new Set<string>();
    const includedNodeIds = new Set<string>();
    const includedCoordIds = new Set<string>();

    if (filter === 'all') {
      for (const c of snapshot.coordinators) includedCoordIds.add(c.id);
      for (const n of snapshot.nodes) {
        if (n.column === 1) {
          includedNodeIds.add(n.id);
        } else {
          // Column 2 child visible only if its parent's cluster is expanded (or parent has no cluster of >= 2).
          const parent = nodeById.get(n.parentId);
          if (!parent?.childCluster || expandedClusters[parent.id]) {
            includedNodeIds.add(n.id);
          }
        }
      }
    } else {
      for (const c of snapshot.coordinators) {
        if (matchesFilter(c.state)) includedCoordIds.add(c.id);
      }
      for (const n of snapshot.nodes) {
        if (!matchesFilter(n.state)) continue;
        includedNodeIds.add(n.id);
        includedCoordIds.add(n.coordinatorId);
        // Walk up authorized ancestors so parent context & collapsed cluster reveal cleanly.
        let curParentId = n.parentId;
        const guard = new Set<string>([n.id]);
        while (nodeById.has(curParentId) && !guard.has(curParentId)) {
          guard.add(curParentId);
          const anc = nodeById.get(curParentId)!;
          includedNodeIds.add(anc.id);
          if (anc.childCluster) autoExpandedIds.add(anc.id);
          curParentId = anc.parentId;
        }
      }
    }

    const coordinators = snapshot.coordinators.filter((c) => includedCoordIds.has(c.id));
    const col1Nodes = snapshot.nodes.filter((n) => n.column === 1 && includedNodeIds.has(n.id));
    const col2Nodes = snapshot.nodes.filter((n) => n.column === 2 && includedNodeIds.has(n.id));
    const visibleNodes = [...col1Nodes, ...col2Nodes];

    // Deterministic SVG Bézier geometry linking Column 0 -> Column 1 -> Column 2 anchors.
    const rowHeight = 112;
    const maxRows = Math.max(1, coordinators.length, col1Nodes.length, col2Nodes.length);
    const svgHeight = Math.max(240, maxRows * rowHeight + 40);

    const yFor = (idx: number, count: number) => {
      if (count <= 0) return svgHeight / 2;
      const step = svgHeight / (count + 1);
      return Math.round(step * (idx + 1));
    };

    const anchorMap = new Map<string, { xLeft: number; xRight: number; y: number }>();
    coordinators.forEach((c, idx) => {
      anchorMap.set(c.id, { xLeft: 20, xRight: 260, y: yFor(idx, coordinators.length) });
    });
    col1Nodes.forEach((n, idx) => {
      anchorMap.set(n.id, { xLeft: 370, xRight: 640, y: yFor(idx, col1Nodes.length) });
    });
    col2Nodes.forEach((n, idx) => {
      anchorMap.set(n.id, { xLeft: 750, xRight: 980, y: yFor(idx, col2Nodes.length) });
    });

    const svgPaths: Array<{ id: string; d: string; state: ProcessFlowStateView; semanticKind: string }> = [];
    for (const edge of snapshot.edges) {
      const from = anchorMap.get(edge.fromId);
      const to = anchorMap.get(edge.toId);
      if (!from || !to) continue;
      const midX = Math.round((from.xRight + to.xLeft) / 2);
      const d = `M ${from.xRight} ${from.y} C ${midX} ${from.y}, ${midX} ${to.y}, ${to.xLeft} ${to.y}`;
      svgPaths.push({ id: edge.id, d, state: edge.state, semanticKind: edge.semanticKind });
    }

    return {
      coordinators,
      col1Nodes,
      col2Nodes,
      visibleNodes,
      autoExpandedIds,
      totalRecords: snapshot.coordinators.length + snapshot.nodes.length,
      visibleRecords: coordinators.length + visibleNodes.length,
      svgHeight,
      svgPaths,
      coordById,
      nodeById,
    };
  }, [snapshot, filter, expandedClusters]);

  const handleToggleCluster = (parentNode: ProcessFlowNodeView) => {
    const currentlyExpanded = Boolean(expandedClusters[parentNode.id] || computed.autoExpandedIds.has(parentNode.id));
    const next = !currentlyExpanded;
    setExpandedClusters((prev) => ({ ...prev, [parentNode.id]: next }));
    const count = parentNode.childCluster?.count ?? 0;
    announceOnce(
      next
        ? `Expanded ${count} nested tasks under ${parentNode.title}.`
        : `Collapsed ${count} nested tasks under ${parentNode.title}.`,
    );
  };

  const handleFilterChange = (nextFilter: ProcessFlowFilterId) => {
    const resolved = filter === nextFilter && nextFilter !== 'all' ? 'all' : nextFilter;
    setFilter(resolved);
    announceOnce(
      resolved === 'all'
        ? 'Filter reset. Showing all authorized process flow items.'
        : `Filtered process flow to ${stateTextLabel(resolved)}.`,
    );
  };

  const handleMarkSeen = async (node: ProcessFlowNodeView, triggerEl: HTMLButtonElement | null) => {
    const generation = generationRef.current;
    const valid = () => generation === generationRef.current && (isControlled || latest.current?.streamFreshness === 'live');
    if (busyNodeIds[node.id] || !valid()) return;
    setBusyNodeIds((prev) => ({ ...prev, [node.id]: true }));
    setErrorText(null);
    try {
      if (onMarkSeenOverride) {
        await onMarkSeenOverride(node);
      } else {
        await markWorkbenchProcessFlowNodeSeen(node.id, node.revisionDigest);
        if (!valid() || !await loadSnapshot() || !valid()) return;
      }
      announceOnce(`Marked "${node.title}" seen. Review gate and totals remain unchanged.`);
    } catch (err) {
      if (!valid()) return;
      const formatted = formatSafeProcessFlowError(err);
      setErrorText(formatted.message);
      announceOnce(formatted.message);
      if (formatted.accessLost) {
        purgePrivateState(formatted.message);
      } else if ((err as ApiError | undefined)?.status === 409) {
        void loadSnapshot();
      }
      triggerEl?.focus();
    } finally {
      if (valid()) setBusyNodeIds((prev) => ({ ...prev, [node.id]: false }));
    }
  };

  const handleOpenPreflight = async (
    kind: 'answer' | 'review_and_approve',
    node: ProcessFlowNodeView,
    triggerEl?: HTMLElement | null,
  ) => {
    const seq = ++dialogSeq.current;
    let choices: ProcessFlowActionView[] = [];
    if (!isControlled) {
      try {
        choices = await fetchProcessFlowActions(node, kind);
        if (seq !== dialogSeq.current || latest.current?.streamFreshness !== 'live' ||
            !latest.current.nodes.some((n) => n.id === node.id && n.revisionDigest === node.revisionDigest)) return;
        node = { ...node, requestId: choices.length === 1 ? choices[0]!.requestId : null };
      } catch (err) {
        if (seq !== dialogSeq.current) return;
        const formatted = formatSafeProcessFlowError(err);
        if (formatted.accessLost) purgePrivateState(formatted.message);
        else setErrorText(formatted.message);
        return;
      }
    }
    lastTriggerElRef.current = triggerEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setDialogError(null);
    setDialogNeedsFreshTerms(false);
    setAnswerDraft('');
    setAnswerClientRequestId(`pf_ans_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`);
    setReceiptDraft('');
    setApprovalConfirmed(false);
    setPreflight({ kind, node, choices });
  };

  const handleClosePreflight = () => {
    const trigger = lastTriggerElRef.current;
    retireDialog();
    queueMicrotask(() => restoreFocusSafely(trigger));
  };

  const handleReloadFreshTerms = async () => {
    if (!preflight || dialogBusy) return;
    const { kind, node } = preflight;
    handleClosePreflight();
    const seq = dialogSeq.current;
    const fresh = await loadSnapshot({ silent: true });
    const updated = fresh?.nodes.find((n) => n.id === node.id && n.quickActions.includes(kind));
    if (updated && seq === dialogSeq.current) await handleOpenPreflight(kind, updated, lastTriggerElRef.current);
  };

  const selectedAction = preflight?.choices.find((action) => action.requestId === preflight.node.requestId);
  const handleDialogSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!preflight || dialogBusy || dialogNeedsFreshTerms || !preflight.node.requestId ||
        (!isControlled && (latest.current?.streamFreshness !== 'live' || !selectedAction))) return;
    const seq = dialogSeq.current;
    const valid = () => seq === dialogSeq.current;
    if (preflight.kind === 'answer') {
      if (!onSubmitAnswer) return;
      const trimmed = answerDraft.trim();
      if (!trimmed) {
        setDialogError('Please enter a clarification answer before submitting.');
        return;
      }
      if (trimmed.length > 4000) {
        setDialogError('Clarification answer must be 4000 characters or fewer.');
        return;
      }
      setDialogBusy(true);
      setDialogError(null);
      setDialogNeedsFreshTerms(false);
      const clientReqId =
        answerClientRequestId || `pf_ans_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      try {
        await onSubmitAnswer(preflight.node, trimmed, clientReqId);
        const targetTitle = preflight.node.title;
        if (!valid()) return;
        handleClosePreflight();
        if (!await loadSnapshot({ silent: true })) return;
        announceOnce(`Clarification answer committed for "${targetTitle}". Refreshed authoritative state.`);
      } catch (err) {
        if (!valid()) return;
        const apiErr = err as ApiError | undefined;
        const formatted = formatSafeProcessFlowError(err);
        if (formatted.accessLost) {
          purgePrivateState(formatted.message);
          return;
        }
        if (apiErr?.status === 409 || apiErr?.code === 'REVISION_MISMATCH') {
          setDialogNeedsFreshTerms(true);
        }
        setDialogError(formatted.message);
      } finally {
        if (valid()) setDialogBusy(false);
      }
      return;
    }
    if (!onSubmitApproval) return;
    if (!approvalConfirmed) {
      setDialogError('Confirm that you reviewed the exact scope and signed terms before submitting.');
      return;
    }
    const trimmed = receiptDraft.trim();
    if (!trimmed) {
      setDialogError('Paste a signed Ed25519 DecisionReceipt JSON payload before submitting.');
      return;
    }
    try {
      JSON.parse(trimmed);
    } catch {
      setDialogError('DecisionReceipt must be valid JSON.');
      return;
    }
    setDialogBusy(true);
    setDialogError(null);
    setDialogNeedsFreshTerms(false);
    try {
      const result = await onSubmitApproval(preflight.node, trimmed);
      const targetId = preflight.node.id;
      const targetTitle = preflight.node.title;
      if (!valid()) return;
      handleClosePreflight();
      // Never assume `working` from HTTP 200 alone — always refresh authoritative server state!
      const fresh = await loadSnapshot({ silent: true });
      if (!fresh) return;
      const updatedNode = fresh.nodes.find((n) => n.id === targetId);
      const observedState = updatedNode ? updatedNode.statusLabel : result?.requestStatus ?? 'updated';
      announceOnce(`DecisionReceipt accepted for "${targetTitle}". Current authoritative state: ${observedState}.`);
    } catch (err) {
      if (!valid()) return;
      const apiErr = err as ApiError | undefined;
      const formatted = formatSafeProcessFlowError(err);
      if (formatted.accessLost) {
        purgePrivateState(formatted.message);
        return;
      }
      if (
        apiErr?.status === 409 ||
        apiErr?.code === 'REVISION_MISMATCH' ||
        apiErr?.code === 'RECEIPT_STALE_REVISION'
      ) {
        setDialogNeedsFreshTerms(true);
      }
      setDialogError(formatted.message);
    } finally {
      if (valid()) setDialogBusy(false);
    }
  };

  const renderNodeCard = (node: ProcessFlowNodeView, showParentContext: boolean) => {
    const isBusy = Boolean(busyNodeIds[node.id]);
    const isSelected = selectedNodeId === node.id;
    const isExpanded = Boolean(expandedClusters[node.id] || computed.autoExpandedIds.has(node.id));
    const parentCoord = computed.coordById.get(node.coordinatorId);
    const parentUnit = computed.nodeById.get(node.parentId);
    const elapsed = formatElapsedLabel(node.elapsedMs);
    const streamDegraded = snapshot?.streamFreshness === 'stale' || snapshot?.streamFreshness === 'offline';

    return (
      <article
        key={node.id}
        className={`pf-node pf-state-${node.state}${isSelected ? ' is-selected' : ''}`}
        data-testid={`pf-node-${node.id}`}
        data-state={node.state}
        data-column={String(node.column)}
        onClick={() => setSelectedNodeId(node.id)}
      >
        <div className="pf-node-head">
          <span className={`pf-state-badge pf-badge-${node.state}`}>
            <span aria-hidden="true">{stateSymbol(node.state)}</span>
            <span>{node.statusLabel}</span>
          </span>
          <span className="pf-workspace-pill">{node.workspaceTag}</span>
        </div>

        <h4 className="pf-node-title">{node.title}</h4>

        {showParentContext && (
          <p className="pf-node-ancestry">
            {parentCoord ? parentCoord.label : node.projectId}
            {parentUnit ? ` › ${parentUnit.title}` : ''}
          </p>
        )}

        <div className="pf-node-meta">
          {node.agentId && <span>{node.agentId}</span>}
          {node.modelLabel && <span>{node.modelLabel}</span>}
          {node.effortLabel && <span>{node.effortLabel}</span>}
          {elapsed && <span>working for {elapsed}</span>}
          {node.seenByOperator && (
            <span className="pf-seen-pill" data-testid={`pf-seen-badge-${node.id}`}>
              <Eye size={12} aria-hidden="true" />
              Seen by you (review gate unchanged)
            </span>
          )}
        </div>

        {node.blockerLabel && (
          <p className={`pf-blocker pf-blocker-${node.blockerKind ?? 'info'}`}>
            <span aria-hidden="true">{node.blockerKind === 'reconciliation' ? '⚠' : '!'}</span>
            <span>{node.blockerLabel}</span>
          </p>
        )}

        <div className="pf-node-actions">
          {node.childCluster && (
            <button
              type="button"
              className={`pf-cluster-btn pf-badge-${node.childCluster.state}`}
              aria-expanded={isExpanded}
              aria-controls={`pf-cluster-panel-${node.id}`}
              aria-label={`${isExpanded ? 'Collapse' : 'Expand'} +${node.childCluster.count} nested tasks under ${node.title}`}
              data-testid={`pf-cluster-toggle-${node.id}`}
              onClick={(ev) => {
                ev.stopPropagation();
                handleToggleCluster(node);
              }}
            >
              <Layers size={12} aria-hidden="true" />
              <span>+{node.childCluster.count}</span>
            </button>
          )}

          {node.quickActions.includes('mark_seen') && (
            <button
              type="button"
              className="wb-btn pf-action-btn"
              disabled={isBusy || streamDegraded}
              aria-busy={isBusy}
              aria-label={`Mark seen for ${node.title}`}
              data-testid={`pf-action-mark-seen-${node.id}`}
              onClick={(ev) => {
                ev.stopPropagation();
                void handleMarkSeen(node, ev.currentTarget);
              }}
            >
              <Check size={12} aria-hidden="true" />
              <span>{isBusy ? 'Saving…' : node.seenByOperator ? 'Marked seen' : 'Mark seen'}</span>
            </button>
          )}

          {node.quickActions.includes('open_diff') && (
            <button
              type="button"
              className="wb-btn pf-action-btn"
              aria-label={`Open diff for ${node.title}`}
              data-testid={`pf-action-open-diff-${node.id}`}
              disabled={!onOpenDiff || transportOffline || streamDegraded || isControlled}
              onClick={async (ev) => {
                ev.stopPropagation();
                const seq = ++dialogSeq.current;
                try {
                  const target = await fetchProcessFlowReview(node);
                  if (seq === dialogSeq.current && latest.current?.streamFreshness === 'live' &&
                      latest.current.nodes.some((n) => n.id === node.id && n.revisionDigest === node.revisionDigest &&
                        n.quickActions.includes('open_diff'))) onOpenDiff?.(node, target);
                } catch (err) {
                  if (seq !== dialogSeq.current) return;
                  const formatted = formatSafeProcessFlowError(err);
                  if (formatted.accessLost) purgePrivateState(formatted.message);
                  else setErrorText(formatted.message);
                }
              }}
            >
              <FileDiff size={12} aria-hidden="true" />
              <span>Open Diff</span>
            </button>
          )}

          {node.quickActions.includes('answer') && (
            <button
              type="button"
              className="wb-btn pf-action-btn pf-action-warn"
              disabled={streamDegraded}
              aria-label={`Answer clarification for ${node.title}`}
              data-testid={`pf-action-answer-${node.id}`}
              onClick={(ev) => {
                ev.stopPropagation();
                handleOpenPreflight('answer', node, ev.currentTarget);
              }}
            >
              <MessageCircleQuestion size={12} aria-hidden="true" />
              <span>Answer</span>
            </button>
          )}

          {node.quickActions.includes('review_and_approve') && (
            <button
              type="button"
              className="wb-btn pf-action-btn pf-action-primary"
              disabled={streamDegraded}
              aria-label={`Review and approve permission for ${node.title}`}
              data-testid={`pf-action-approve-${node.id}`}
              onClick={(ev) => {
                ev.stopPropagation();
                handleOpenPreflight('review_and_approve', node, ev.currentTarget);
              }}
            >
              <ShieldCheck size={12} aria-hidden="true" />
              <span>Review &amp; Approve</span>
            </button>
          )}
        </div>
      </article>
    );
  };

  const summary = snapshot?.summary ?? { waitingForYou: 0, toReview: 0, working: 0, idle: 0, fencedOrStale: 0 };
  const isStaleOrOffline = transportOffline || snapshot?.streamFreshness === 'stale' || snapshot?.streamFreshness === 'offline';
  const isReplay = snapshot?.streamFreshness === 'replay' || Boolean(replayBanner);

  return (
    <section
      className="pf-shell wb-panel border rounded-xl"
      data-testid="desktop-process-flow-canvas"
      data-stream-freshness={transportOffline ? 'offline' : snapshot?.streamFreshness ?? 'loading'}
      aria-label="Live Agent Process Flow"
    >
      {/* Polite SR live region — announces meaningful transitions once, never timer ticks */}
      <div className="pf-sr-only" role="status" aria-live="polite" data-testid="pf-live-status">
        {announcement}
      </div>

      {/* Explicit Replay Provenance Banner when in offline replay mode */}
      {isReplay && (
        <div className="pf-banner pf-banner-replay" data-testid="pf-replay-banner">
          <Play size={14} aria-hidden="true" />
          <span>{replayBanner || 'Replay Fixture · Zero Network · No Live Models — simulated in memory only.'}</span>
        </div>
      )}

      {/* Honest Stale / Offline Degradation Banner */}
      {isStaleOrOffline && (
        <div className="pf-banner pf-banner-stale" role="alert" data-testid="pf-stale-banner">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            {transportOffline || snapshot?.streamFreshness === 'offline' ? 'Stream disconnected.' : 'Stream stale.'}{' '}
            Last observed at {snapshot?.observedAt ?? lastObservedAt ?? 'unavailable'}. Animations paused and inline mutations disabled until an authorized refresh succeeds.
          </span>
        </div>
      )}

      {/* Exception-First Header Strip & Synchronized Flow <-> Board Toggle */}
      <header className="pf-header">
        <div className="pf-header-left">
          <div className="pf-title-row">
            <GitBranch size={16} aria-hidden="true" />
            <h3 className="pf-heading">Process Flow</h3>
            {snapshot && (
              <span className="pf-count-summary" data-testid="pf-visible-total-summary">
                Showing {computed.visibleRecords} of {computed.totalRecords} authorized records
              </span>
            )}
          </div>

          <div className="pf-filters" role="group" aria-label="Exception filters">
            <button
              ref={regionFocusFallbackRef}
              type="button"
              className={`pf-filter-pill pf-pill-waiting${filter === 'waiting_for_user' ? ' is-active' : ''}`}
              aria-pressed={filter === 'waiting_for_user'}
              data-testid="pf-filter-waiting"
              onClick={() => handleFilterChange('waiting_for_user')}
            >
              <span aria-hidden="true">!</span>
              <span>{summary.waitingForYou} waiting for you</span>
            </button>

            <button
              type="button"
              className={`pf-filter-pill pf-pill-review${filter === 'done_to_review' ? ' is-active' : ''}`}
              aria-pressed={filter === 'done_to_review'}
              data-testid="pf-filter-review"
              onClick={() => handleFilterChange('done_to_review')}
            >
              <span aria-hidden="true">✓</span>
              <span>{summary.toReview} to review</span>
            </button>

            <button
              type="button"
              className={`pf-filter-pill pf-pill-working${filter === 'working' ? ' is-active' : ''}`}
              aria-pressed={filter === 'working'}
              data-testid="pf-filter-working"
              onClick={() => handleFilterChange('working')}
            >
              <span aria-hidden="true">●</span>
              <span>{summary.working} working</span>
            </button>

            {filter !== 'all' && (
              <button
                type="button"
                className="wb-btn pf-reset-btn"
                data-testid="pf-filter-reset"
                onClick={() => handleFilterChange('all')}
              >
                Reset filter
              </button>
            )}
          </div>
        </div>

        <div className="pf-header-right">
          <div className="pf-mode-toggle" role="group" aria-label="Canvas display mode">
            <button
              type="button"
              className={`pf-mode-btn${viewMode === 'flow' ? ' is-active' : ''}`}
              aria-pressed={viewMode === 'flow'}
              data-testid="pf-mode-flow"
              onClick={() => {
                setViewMode('flow');
                announceOnce('Switched to Process Flow view.');
              }}
            >
              <GitBranch size={13} aria-hidden="true" />
              <span>Flow</span>
            </button>
            <button
              type="button"
              className={`pf-mode-btn${viewMode === 'board' ? ' is-active' : ''}`}
              aria-pressed={viewMode === 'board'}
              data-testid="pf-mode-board"
              onClick={() => {
                setViewMode('board');
                announceOnce('Switched to synchronized Board view.');
              }}
            >
              <LayoutGrid size={13} aria-hidden="true" />
              <span>Board</span>
            </button>
          </div>

          <button
            type="button"
            className="wb-btn pf-refresh-btn"
            disabled={loading}
            aria-label="Refresh process flow"
            data-testid="pf-refresh-btn"
            onClick={() => void loadSnapshot()}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>{loading ? 'Refreshing…' : 'Refresh'}</span>
          </button>
        </div>
      </header>

      {/* Error / Permission Loss Surface (never substitutes a sample fixture for a failed live load) */}
      {errorText && (
        <div className="pf-error-box" role="alert" data-testid="pf-error-banner">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{errorText}</span>
          {!accessLost && (
            <button type="button" className="wb-btn" onClick={() => void loadSnapshot()}>
              Retry
            </button>
          )}
        </div>
      )}

      {/* Body: Loading / Empty / Flow Canvas / Synchronized Board */}
      <div className="pf-body">
        {loading && !snapshot ? (
          <p className="pf-empty" data-testid="pf-loading-state">
            Loading authorized process flow snapshot…
          </p>
        ) : !snapshot || (snapshot.coordinators.length === 0 && snapshot.nodes.length === 0) ? (
          <div className="pf-empty" data-testid="pf-empty-state">
            <p>
              {accessLost
                ? 'Private process flow data has been cleared. Re-authenticate your operator session to view authorized projects.'
                : 'No authorized active projects or work units in this workspace yet. Create a Project to start coordinating agents.'}
            </p>
          </div>
        ) : viewMode === 'flow' ? (
          <div className="pf-canvas-stage" data-testid="pf-flow-view">
            {/* Decorative pure SVG Bézier edge layer — strictly non-focusable, zero inline styles */}
            <svg
              className="pf-edges-svg"
              viewBox={`0 0 1000 ${computed.svgHeight}`}
              preserveAspectRatio="none"
              aria-hidden="true"
              focusable="false"
            >
              {computed.svgPaths.map((edge) => (
                <path
                  key={edge.id}
                  d={edge.d}
                  className={`pf-edge pf-edge--${edge.state}${isStaleOrOffline ? ' pf-edge--static' : ''}`}
                  data-edge-state={edge.state}
                  data-semantic-kind={edge.semanticKind}
                />
              ))}
            </svg>

            <div className="pf-columns">
              {/* Column 0: Coordinators / Project Bosses */}
              <div className="pf-col" role="list" aria-label="Coordinators" data-testid="pf-col-coordinators">
                <div className="pf-col-heading">Coordinators ({computed.coordinators.length})</div>
                {computed.coordinators.map((coord) => {
                  const elapsed = formatElapsedLabel(coord.elapsedMs);
                  return (
                    <div key={coord.id} role="listitem">
                      <article
                        className={`pf-coord pf-state-${coord.state}`}
                        data-testid={`pf-coord-${coord.id}`}
                        data-state={coord.state}
                      >
                        <div className="pf-node-head">
                          <span className={`pf-state-badge pf-badge-${coord.state}`}>
                            <span aria-hidden="true">{stateSymbol(coord.state)}</span>
                            <span>{stateTextLabel(coord.state)}</span>
                          </span>
                          <span className="pf-workspace-pill">{coord.workspaceTag}</span>
                        </div>
                        <h4 className="pf-node-title">{coord.label}</h4>
                        <div className="pf-node-meta">
                          <span>{coord.agentId || 'Direct Roster'}</span>
                          {coord.modelLabel && <span>{coord.modelLabel}</span>}
                          {coord.effortLabel && <span>{coord.effortLabel}</span>}
                          {elapsed && <span>working for {elapsed}</span>}
                        </div>
                      </article>
                    </div>
                  );
                })}
              </div>

              {/* Column 1: Direct Child Work Units */}
              <div className="pf-col" role="list" aria-label="Work units" data-testid="pf-col-work-units">
                <div className="pf-col-heading">Work Units ({computed.col1Nodes.length})</div>
                {computed.col1Nodes.length > 0 ? (
                  computed.col1Nodes.map((node) => (
                    <div key={node.id} role="listitem">
                      {renderNodeCard(node, false)}
                    </div>
                  ))
                ) : (
                  <p className="pf-col-empty">No matching work units.</p>
                )}
              </div>

              {/* Column 2: Expanded Nested Fan-Out / Independent Review Sub-Tasks */}
              <div
                className="pf-col"
                role="list"
                aria-label="Nested fan-out tasks"
                data-testid="pf-col-nested"
              >
                <div className="pf-col-heading">Nested Tasks ({computed.col2Nodes.length})</div>
                {computed.col2Nodes.length > 0 ? (
                  computed.col2Nodes.map((node) => (
                    <div
                      key={node.id}
                      role="listitem"
                      id={`pf-cluster-panel-${node.parentId}`}
                    >
                      {renderNodeCard(node, true)}
                    </div>
                  ))
                ) : (
                  <p className="pf-col-empty">Select a +N cluster badge to expand nested sub-tasks.</p>
                )}
              </div>
            </div>
          </div>
        ) : (
          /* Synchronized Accessible Board View — exact same items, counts, order, and actions */
          <div className="pf-board-stage" data-testid="pf-board-view">
            <div className="pf-board-section">
              <h4 className="pf-col-heading">Coordinators ({computed.coordinators.length})</h4>
              <ul className="pf-board-list">
                {computed.coordinators.map((coord) => (
                  <li key={coord.id}>
                    <article className={`pf-coord pf-state-${coord.state}`} data-testid={`pf-board-coord-${coord.id}`}>
                      <div className="pf-node-head">
                        <span className={`pf-state-badge pf-badge-${coord.state}`}>
                          <span aria-hidden="true">{stateSymbol(coord.state)}</span>
                          <span>{stateTextLabel(coord.state)}</span>
                        </span>
                        <span className="pf-workspace-pill">{coord.workspaceTag}</span>
                      </div>
                      <h4 className="pf-node-title">{coord.label}</h4>
                      <div className="pf-node-meta">
                        <span>{coord.agentId || 'Direct Roster'}</span>
                        {coord.modelLabel && <span>{coord.modelLabel}</span>}
                      </div>
                    </article>
                  </li>
                ))}
              </ul>
            </div>

            <div className="pf-board-section">
              <h4 className="pf-col-heading">Work Items ({computed.visibleNodes.length})</h4>
              {computed.visibleNodes.length > 0 ? (
                <ul className="pf-board-list">
                  {computed.visibleNodes.map((node) => (
                    <li key={node.id}>{renderNodeCard(node, true)}</li>
                  ))}
                </ul>
              ) : (
                <p className="pf-col-empty">No work items match the current filter.</p>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Bottom-Docked Multi-Window Source-and-Age Quota & Spend Footer */}
      <footer className="pf-quota-footer" data-testid="pf-quota-footer" aria-label="Spend, quota, and safety controls">
        <div className="pf-spend-group">
          <div className="pf-metric-chip" data-testid="pf-spend-confirmed">
            <span className="pf-metric-label">Confirmed spend</span>
            <strong className="pf-metric-val">
              {snapshot ? formatUsdMetric(snapshot.spend.confirmedUsd) : 'unavailable'}
            </strong>
          </div>
          <div className="pf-metric-chip" data-testid="pf-spend-reserved">
            <span className="pf-metric-label">Reserved spend</span>
            <strong className="pf-metric-val">
              {snapshot ? formatUsdMetric(snapshot.spend.reservedUsd) : 'unavailable'}
            </strong>
          </div>
          <div className="pf-metric-chip" data-testid="pf-local-compositor-chip" data-loaded={Boolean(compositor)}>
            <span className="pf-metric-label">Local compositor</span>
            <strong className="pf-metric-val">
              <span title={compositor ?? undefined}>{compositor?.split(' · ').slice(0, 2).join(' · ') ?? 'Unavailable'}</span>
            </strong>
          </div>
        </div>

        <div className="pf-quotas-group" data-testid="pf-quotas-list">
          {snapshot && snapshot.quotaBar.length > 0 ? (
            snapshot.quotaBar.map((provider) => (
              <div key={provider.providerId} className="pf-quota-provider" data-testid={`pf-quota-${provider.providerId}`}>
                <span className="pf-quota-name">{provider.label}</span>
                <div className="pf-quota-windows">
                  {provider.windows.map((win) => {
                    const hasPct = win.usedPct.freshness !== 'unavailable' && win.usedPct.value !== null;
                    const usage = hasPct ? win.usedPct : win.remaining;
                    const ageLabel = usage.freshness === 'unavailable' ? 'unavailable'
                      : `${usage.freshness} · ${usage.source} · ${formatAgeLabel(usage.ageMs)}`;
                    return (
                      <div key={`${provider.providerId}:${win.windowLabel}`} className="pf-quota-window">
                        <span className="pf-window-label">{win.windowLabel}</span>
                        {hasPct ? (
                          <progress
                            className={`pf-progress pf-progress--${win.usedPct.freshness}`}
                            value={win.usedPct.value!}
                            max={100}
                            aria-label={`${provider.label} ${win.windowLabel} usage ${Math.round(win.usedPct.value!)} percent`}
                          />
                        ) : (
                          <span className="pf-unavail-pill">usage unavailable</span>
                        )}
                        <span className="pf-window-meta">
                          {hasPct ? `${Math.round(win.usedPct.value!)}% used · ` : ''}
                          {ageLabel} · {formatResetTime(win.resetsAt)}
                          {win.resetsAt.value && ` · ${win.resetsAt.source} · ${formatAgeLabel(win.resetsAt.ageMs)}`}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          ) : (
            <span className="pf-window-meta" data-testid="pf-quota-empty">
              Provider quotas: unavailable (no authorized provider observations reported)
            </span>
          )}
        </div>

        <div className="pf-safety-group">
          {onEmergencyPause && (
            <button
              type="button"
              className="wb-btn pf-safety-btn"
              data-testid="pf-footer-emergency-pause"
              onClick={onEmergencyPause}
            >
              <PauseCircle size={13} aria-hidden="true" />
              <span>{backgroundPaused ? 'Work Paused' : 'Emergency Pause'}</span>
            </button>
          )}
          <button
            type="button"
            className="wb-btn pf-safety-btn"
            data-testid="pf-footer-wallet"
            onClick={() => onOpenWallet?.()}
          >
            <Wallet size={13} aria-hidden="true" />
            <span>Browse only · $0</span>
          </button>
          {snapshot?.observedAt && (
            <span className="pf-obs-stamp" data-testid="pf-observed-at">
              <Clock size={12} aria-hidden="true" />
              <span>Observed {snapshot.observedAt}</span>
            </span>
          )}
        </div>
      </footer>

      {/* Native Modal <dialog> for Answer / Review & Approve Preflight (zero redundant ARIA roles) */}
      <dialog
        ref={dialogRef}
        data-node-id={preflight?.node.id}
        data-revision={preflight?.node.revisionDigest}
        data-kind={preflight?.kind}
        className="pf-dialog"
        aria-labelledby={dialogTitleId}
        onCancel={(ev) => {
          ev.preventDefault();
          handleClosePreflight();
        }}
        data-testid="pf-preflight-dialog"
      >
        {preflight && (
          <form onSubmit={handleDialogSubmit} className="pf-dialog-form">
            <h2 id={dialogTitleId} className="pf-dialog-title">
              {preflight.kind === 'answer' ? 'Clarification Answer Preflight' : 'Scoped Human Permission Preflight'}
            </h2>

            {preflight.choices.length > 1 && (
              <label>Choose a request
                <select className="wb-input" required value={preflight.node.requestId ?? ''}
                  disabled={dialogBusy} onChange={(e) => {
                    setPreflight({ ...preflight, node: { ...preflight.node, requestId: e.target.value || null } });
                    setAnswerDraft('');
                    setReceiptDraft('');
                    setApprovalConfirmed(false);
                    setAnswerClientRequestId(crypto.randomUUID());
                  }}>
                  <option value="">Select one</option>
                  {preflight.choices.map((a) => <option key={a.requestId} value={a.requestId}>{a.title} ({a.requestId})</option>)}
                </select>
              </label>
            )}
            <dl className="pf-preflight-dl">
              <dt>Acting Principal</dt>
              <dd>{operatorLabel}</dd>
              <dt>Project</dt>
              <dd>{computed.coordById.get(preflight.node.coordinatorId)?.label ?? preflight.node.projectId}</dd>
              <dt>Target Work Unit</dt>
              <dd>{preflight.node.title}</dd>
              <dt>Bound Scope (Read-Only)</dt>
              <dd className="font-mono">
                agent={preflight.node.agentId ?? 'unassigned'} · thread={preflight.node.threadId ?? 'project-root'}
              </dd>
              <dt>Pending Request</dt>
              <dd>{preflight.node.requestId ?? 'Choose a request'} ({selectedAction?.title ?? preflight.node.statusLabel})</dd>
              {selectedAction && <>
                <dt>Task</dt><dd>{selectedAction.taskId} · {selectedAction.category}</dd>
                {preflight.kind === 'review_and_approve' && <>
                  <dt>Signed terms digest</dt><dd className="font-mono break-all">{selectedAction.termsDigest ?? 'Unavailable'}</dd>
                  <dt>Estimated cost</dt><dd>{selectedAction.estimatedCostUsd == null ? 'Unavailable' : `USD ${selectedAction.estimatedCostUsd}`}</dd>
                </>}
              </>}
              <dt>Cost / Spend Boundary</dt>
              <dd>
                {preflight.kind === 'answer'
                  ? '$0 — Clarification replies NEVER create approvals, receipts, or spend authority and preserve any concurrent permission blocker.'
                  : 'Exact cost & consequences bound to signed DecisionReceipt terms_digest. Merge, publication, payment, and independent code review stay on their dedicated surfaces.'}
              </dd>
              <dt>Revision Pin</dt>
              <dd className="font-mono">{preflight.node.revisionDigest.slice(0, 16)}…</dd>
            </dl>

            {preflight.kind === 'answer' ? (
              onSubmitAnswer ? (
                <div className="pf-field">
                  <label htmlFor="pf-answer-input">Your clarification reply (max 4,000 characters)</label>
                  <textarea
                    id="pf-answer-input"
                    rows={3}
                    required
                    maxLength={4000}
                    value={answerDraft}
                    onChange={(e) => setAnswerDraft(e.target.value)}
                    placeholder="Provide the clarification needed to unblock this task…"
                    className="wb-input w-full"
                    data-testid="pf-answer-textarea"
                  />
                </div>
              ) : (
                <p className="pf-preview-notice" data-testid="pf-preview-only-notice">
                  Preview only — no state will be modified from this preview.
                </p>
              )
            ) : onSubmitApproval ? (
              <>
                <div className="pf-field">
                  <label htmlFor="pf-receipt-input">Signed Ed25519 DecisionReceipt JSON (never enter private keys)</label>
                  <textarea
                    id="pf-receipt-input"
                    rows={4}
                    required
                    value={receiptDraft}
                    onChange={(e) => setReceiptDraft(e.target.value)}
                    placeholder='{"payload": {...}, "payload_digest": "...", "signature_b64": "...", "signer": {...}}'
                    className="wb-input w-full font-mono"
                    data-testid="pf-receipt-textarea"
                  />
                </div>
                <label className="pf-checkbox-row">
                  <input
                    type="checkbox"
                    checked={approvalConfirmed}
                    onChange={(e) => setApprovalConfirmed(e.target.checked)}
                    data-testid="pf-approval-confirm-checkbox"
                  />
                  <span>
                    I reviewed the exact project, agent, thread, revision, and signed receipt terms above.
                  </span>
                </label>
              </>
            ) : (
              <p className="pf-preview-notice" data-testid="pf-preview-only-notice">
                Preview only — use Approvals or Projects Requests for live signing.
              </p>
            )}

            {dialogNeedsFreshTerms && (
              <div className="pf-drift-bar" data-testid="pf-dialog-drift-bar">
                <span>This item changed on the server. Reload fresh terms before submitting again.</span>
                <button
                  type="button"
                  className="wb-btn"
                  disabled={dialogBusy}
                  data-testid="pf-dialog-reload-terms"
                  onClick={() => void handleReloadFreshTerms()}
                >
                  Reload fresh terms
                </button>
              </div>
            )}

            {dialogError && (
              <p className="pf-dialog-error" role="alert" data-testid="pf-dialog-error">
                {dialogError}
              </p>
            )}

            <div className="pf-dialog-actions">
              <button
                type="button"
                className="wb-btn"
                data-testid="pf-dialog-cancel"
                onClick={() => handleClosePreflight()}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="wb-btn wb-btn-accent"
                disabled={
                  dialogBusy ||
                  dialogNeedsFreshTerms || isStaleOrOffline || !preflight.node.requestId ||
                  (preflight.kind === 'answer' ? !onSubmitAnswer : !onSubmitApproval || !approvalConfirmed)
                }
                aria-busy={dialogBusy}
                data-testid="pf-dialog-submit"
              >
                <CheckCircle2 size={13} aria-hidden="true" />
                <span>
                  {dialogBusy
                    ? 'Submitting…'
                    : preflight.kind === 'answer'
                      ? onSubmitAnswer
                        ? 'Send Clarification Answer'
                        : 'Answer (Preview only)'
                      : onSubmitApproval
                        ? 'Submit Signed DecisionReceipt'
                        : 'Approve (Preview only)'}
                </span>
              </button>
            </div>
          </form>
        )}
      </dialog>
      <section
        className="p61-convergence-strip"
        aria-label="Live Fleet Convergence: Swarm Protocols, Paired-Node Migrations, Local Compositor, and Delivery Record v1.1"
        data-testid="p61-fleet-convergence-strip"
      >
        <div className="p61-convergence-head">
          <h4 className="p61-convergence-title">Full-Stack Fleet Convergence</h4>
          <span className="p61-convergence-badge" data-testid="p61-transport-isolation-badge">
            Paired-node migration transport isolated from node-local serve-local · Browse only · $0
          </span>
        </div>
        <dl className="p61-convergence-grid">
          <div className="p61-convergence-card" data-testid="p61-cluster-protocol">
            <dt>Swarm Protocol Clusters</dt>
            <dd>{runs && liveRuns
              ? `Live model runs · Debate ${liveRuns.filter(r => r.protocol === 'adversarial_debate').length} · P2P ${liveRuns.filter(r => r.protocol === 'peer_to_peer').length} · Fixtures ${runs.filter(r => r.executionMode === 'scripted_offline_fixture').length}`
              : offline ? 'Offline view' : 'Load swarm status below'}</dd>
          </div>
          <div className="p61-convergence-card" data-testid="p61-migration-hops">
            <dt>Paired-Node Migration Hops</dt>
            <dd>{hops
              ? `${hops.length} recent${lastHop ? ` · ${lastHop.fromNodeId} → ${lastHop.toNodeId}` : ''}`
              : offline ? 'Offline view' : 'Load slot status below'}</dd>
          </div>
          <div className="p61-convergence-card" data-testid="p61-compositor-util">
            <dt>Local Compositor (Node-Local)</dt>
            <dd>{offline ? 'Offline view' : compositor ?? 'Checking gateway…'}</dd>
          </div>
          <div className="p61-convergence-card" data-testid="p61-delivery-v11-proof">
            <dt>Delivery Record Proof</dt>
            <dd>v1.1 offline parity · TS / Python / Go / Rust / /verify/</dd>
          </div>
        </dl>
      </section>
      <ElasticSlotDensityPanel disableLiveFetch={offline} onSnapshot={setSlots} />
      <SwarmProtocolComparisonPanel disableLiveFetch={offline} onSnapshot={setSwarm} />
    </section>
  );
}
