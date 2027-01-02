// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 56 / Sprint 56.0.2 — Strict-CSP Hosted Panel Native SVG/DOM Process Flow Canvas (`Flow ↔ Board`).
 *
 * Zero external graph libraries, zero inline scripts, zero inline style attributes, zero inline handlers.
 * Consumes `GET /api/v1/agent-lobby/lobbies/:lobbyId/process-flow` (`agent-os/process-flow/v1`) and
 * wires personal `Mark seen` to `POST .../process-flow/nodes/:nodeId/seen`.
 */

function esc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function validateHostedProcessFlowSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (raw.schemaVersion !== 'agent-os/process-flow/v1') return false;
  if (typeof raw.generatedAt !== 'string') return false;
  if (!['live', 'stale', 'offline', 'replay'].includes(String(raw.streamFreshness))) return false;
  if (!raw.summary || typeof raw.summary !== 'object' || Array.isArray(raw.summary)) return false;
  for (const k of ['waitingForYou', 'toReview', 'working', 'idle', 'fencedOrStale']) {
    if (typeof raw.summary[k] !== 'number' || !Number.isInteger(raw.summary[k]) || raw.summary[k] < 0) {
      return false;
    }
  }
  if (!Array.isArray(raw.coordinators) || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges) || !Array.isArray(raw.quotaBar)) {
    return false;
  }
  if (!raw.spend || typeof raw.spend !== 'object' || Array.isArray(raw.spend)) return false;
  return true;
}

export function createHostedProcessFlowState() {
  return {
    mode: 'flow', // 'flow' | 'board'
    filter: 'all', // 'all' | 'waiting_for_user' | 'done_to_review' | 'working'
    expandedClusters: {},
    selectedNodeId: null,
    busyNodeIds: {},
    error: null,
    accessLost: false,
    transportOffline: false,
    lastObservedAt: null,
    announcement: '',
    p58Mode: 'replay', // 'live' | 'replay'
    p58Step: 0,
    p58LiveStatus: null,
    p58LiveError: null,
    p58LiveBusy: false,
    p59Mode: 'compare', // 'compare' | 'live'
    p59Protocol: 'adversarial_debate',
    p59LiveStatus: null,
    p59LiveError: null,
    p59LiveBusy: false,
  };
}

const HOSTED_FLEET_REPLAY_STEPS = [
  { idx: 0, title: 'Wave 1 Cold Start (20 / 20 Slots)', active: 20, peak: 20, hibernated: 0, queued: 80, completed: 0, quarantined: 0, fenced: 0, highlight: 'Hard ceiling enforced: 20 active leases across 4 pools (capacitySharingOnly: true).' },
  { idx: 1, title: 'Wait-Gate Hibernation & Zeroization', active: 20, peak: 20, hibernated: 10, queued: 70, completed: 0, quarantined: 0, fenced: 10, highlight: 'Actors 001–010 checkpoint AES-256-GCM + Ed25519 bundles, fence old leases, and yield slots 01–10.' },
  { idx: 2, title: 'Wave 1 Completions & Queue Advance', active: 20, peak: 20, hibernated: 10, queued: 60, completed: 10, quarantined: 0, fenced: 20, highlight: '10 completed, 20 running, 10 hibernated, 60 queued — peak leases remain 20.' },
  { idx: 3, title: 'Cross-Worker Migration After Gate Clear', active: 20, peak: 20, hibernated: 10, queued: 50, completed: 20, quarantined: 0, fenced: 40, highlight: 'actor-001 migrates worker-01 -> worker-20 with byte & row SHA-256 verification; stale lease -> 409 WORK_UNIT_FENCED.' },
  { idx: 4, title: 'Cleanup-Failure Quarantine (worker-09)', active: 19, peak: 20, hibernated: 0, queued: 50, completed: 31, quarantined: 1, fenced: 51, highlight: 'worker-09 cleanup fault quarantined fail-closed (500 SLOT_CLEANUP_FAILED); 19 healthy slots continue cleanly.' },
  { idx: 5, title: 'Operator Quarantine Release & Wave 3', active: 20, peak: 20, hibernated: 0, queued: 40, completed: 40, quarantined: 0, fenced: 60, highlight: 'Operator re-scrub verifies worker-09 clean; all 20 slots healthy.' },
  { idx: 6, title: 'Mid-Fleet Multiplexing Wave (50 Done)', active: 20, peak: 20, hibernated: 5, queued: 25, completed: 50, quarantined: 0, fenced: 75, highlight: 'Live ACL, node trust, local_only, and budget rechecked before every resume.' },
  { idx: 7, title: 'Clarification Resumes & Wave 4', active: 20, peak: 20, hibernated: 0, queued: 20, completed: 60, quarantined: 0, fenced: 85, highlight: 'Actors 051–055 migrate Local Desktop -> Direct LAN after clarification.' },
  { idx: 8, title: 'Wave 5 Advance (Actors 081–090)', active: 20, peak: 20, hibernated: 0, queued: 10, completed: 70, quarantined: 0, fenced: 95, highlight: '70/100 completed; 10 remaining in queue.' },
  { idx: 9, title: 'Final Queue Drain (Actors 091–100)', active: 20, peak: 20, hibernated: 0, queued: 0, completed: 80, quarantined: 0, fenced: 105, highlight: '80/100 completed, 20/20 active, 0 queued — 5:1 capacity sharing sustained.' },
  { idx: 10, title: 'Tail Rebalance Migration', active: 10, peak: 20, hibernated: 0, queued: 0, completed: 90, quarantined: 0, fenced: 120, highlight: '90/100 completed; 30 verified cross-worker migration hops total.' },
  { idx: 11, title: '100 / 100 Completed — All 20 Slots Idle', active: 0, peak: 20, hibernated: 0, queued: 0, completed: 100, quarantined: 0, fenced: 130, highlight: 'Capacity sharing only (5:1 ratio) — NOT a 5x single-task speedup. Offline synthetic replay.' },
];

export const HOSTED_FLEET_REPLAY_FRAME_COUNT = HOSTED_FLEET_REPLAY_STEPS.length;

function renderHostedElasticSlotSection(uiState, opts) {
  const canReadAuth = Boolean(opts?.canReadAuth);
  const p58Mode = uiState?.p58Mode === 'live' && canReadAuth ? 'live' : 'replay';
  const stepIdx = Math.min(HOSTED_FLEET_REPLAY_STEPS.length - 1, Math.max(0, Number(uiState?.p58Step ?? 0) || 0));
  const frame = HOSTED_FLEET_REPLAY_STEPS[stepIdx];
  const live = uiState?.p58LiveStatus;
  const liveErr = uiState?.p58LiveError;
  const liveBusy = Boolean(uiState?.p58LiveBusy);

  const liveHtml = canReadAuth
    ? `<div class="p58-hosted-live" data-testid="hosted-p58-live-view">
        <div class="p58-hosted-actions">
          <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-p58-load-live" data-testid="hosted-p58-load-live"${liveBusy ? ' disabled' : ''}>${live ? 'Refresh live slots' : 'Inspect live slots'}</button>
          <span class="p58-hosted-pill">Evidence: live_measured_multiplexer</span>
        </div>
        ${liveErr ? `<p class="p58-hosted-error" role="alert" data-testid="hosted-p58-live-error">${esc(liveErr)}</p>` : ''}
        ${
          live
            ? `<dl class="p58-hosted-kpis" data-testid="hosted-p58-live-kpis">
                <div><dt>Active / Ceiling</dt><dd>${esc(live.activeLeaseCount)} / ${esc(live.maxActiveSlots)}</dd></div>
                <div><dt>Peak Leases</dt><dd>${esc(live.peakSimultaneousLeases)}</dd></div>
                <div><dt>Actors (Done)</dt><dd>${esc(live.totalActors)} (${esc(live.completedActors)})</dd></div>
                <div><dt>Hibernated / Fenced</dt><dd>${esc(live.hibernatedActors)} / ${esc(live.fencedLeaseCount)}</dd></div>
                <div><dt>Quarantined</dt><dd>${esc(live.quarantinedSlotCount)}</dd></div>
                <div><dt>Access Mode</dt><dd>${live.canManage ? 'Manager' : 'Read-only'}</dd></div>
              </dl>`
            : '<p class="p58-hosted-note">Click “Inspect live slots” to query this lobby’s authenticated elastic multiplexer (zero unsolicited fetches).</p>'
        }
      </div>`
    : '<p class="p58-hosted-note" data-testid="hosted-p58-guest-note">Sign in as a workspace member to inspect live hosted slots. The bundled 100/20 offline replay below runs with zero network calls.</p>';

  const replayHtml = `<div class="p58-hosted-replay" data-testid="hosted-p58-replay-view">
      <div class="p58-hosted-actions">
        <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-p58-step" data-step="${esc(Math.max(0, stepIdx - 1))}" data-testid="hosted-p58-prev"${stepIdx <= 0 ? ' disabled' : ''}>Prev</button>
        <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-p58-step" data-step="${esc(Math.min(HOSTED_FLEET_REPLAY_STEPS.length - 1, stepIdx + 1))}" data-testid="hosted-p58-next"${stepIdx >= HOSTED_FLEET_REPLAY_STEPS.length - 1 ? ' disabled' : ''}>Next</button>
        <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-p58-step" data-step="3" data-testid="hosted-p58-jump-mig">Migration</button>
        <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-p58-step" data-step="4" data-testid="hosted-p58-jump-quar">Quarantine</button>
        <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-p58-step" data-step="11" data-testid="hosted-p58-jump-done">100/100</button>
        <span class="p58-hosted-pill" data-testid="hosted-p58-replay-kind">offline_synthetic_replay · 0 network calls</span>
      </div>
      <p class="p58-hosted-frame-title" data-testid="hosted-p58-frame-title"><strong>Frame ${esc(frame.idx + 1)} / ${esc(HOSTED_FLEET_REPLAY_STEPS.length)}: ${esc(frame.title)}</strong></p>
      <p class="p58-hosted-highlight">${esc(frame.highlight)}</p>
      <dl class="p58-hosted-kpis" data-testid="hosted-p58-replay-kpis">
        <div><dt>Active / Ceiling</dt><dd data-testid="hosted-p58-kpi-active">${esc(frame.active)} / 20</dd></div>
        <div><dt>Peak Leases</dt><dd>${esc(frame.peak)}</dd></div>
        <div><dt>Hibernated</dt><dd>${esc(frame.hibernated)}</dd></div>
        <div><dt>Completed</dt><dd data-testid="hosted-p58-kpi-completed">${esc(frame.completed)} / 100</dd></div>
        <div><dt>Quarantined</dt><dd>${esc(frame.quarantined)}</dd></div>
        <div><dt>Fenced Leases</dt><dd>${esc(frame.fenced)}</dd></div>
      </dl>
    </div>`;

  return `<section class="p58-hosted-shell" data-testid="hosted-p58-panel" aria-label="Elastic Actor Hibernation and 100/20 Fleet Replay">
    <div class="p58-hosted-head">
      <div>
        <h4 class="p58-hosted-title">Elastic Actor Hibernation &amp; Slot Multiplexing</h4>
        <span class="p58-hosted-badge" data-testid="hosted-p58-capacity-badge">Capacity sharing only (5:1) · NOT 5x single-task speedup · Browse only · $0</span>
      </div>
      <div class="p58-hosted-mode-row" role="group" aria-label="Hosted elastic slot view mode">
        ${canReadAuth ? `<button type="button" class="p39-btn-secondary p39-btn-sm${p58Mode === 'live' ? ' is-active' : ''}" data-action="pf-p58-mode" data-p58-mode="live" aria-pressed="${p58Mode === 'live' ? 'true' : 'false'}" data-testid="hosted-p58-mode-live">Live Slots</button>` : ''}
        <button type="button" class="p39-btn-secondary p39-btn-sm${p58Mode === 'replay' ? ' is-active' : ''}" data-action="pf-p58-mode" data-p58-mode="replay" aria-pressed="${p58Mode === 'replay' ? 'true' : 'false'}" data-testid="hosted-p58-mode-replay">100/20 Offline Replay</button>
      </div>
    </div>
    ${p58Mode === 'live' ? liveHtml : replayHtml}
  </section>`;
}

/**
 * Authenticated scoped SSE invalidation subscriber for Hosted Process Flow (`Sprint 56.0.3`).
 * Uses same-origin `fetch()` + `ReadableStream` so Bearer tokens never appear in URLs and
 * comment keepalives never advance observed work.
 */
export async function subscribeHostedProcessFlowStream(streamUrl, session, handlers, signal) {
  const headers = { Accept: 'text/event-stream' };
  if (session?.token) headers.Authorization = 'Bearer ' + session.token;
  let res;
  try {
    res = await fetch(streamUrl, {
      method: 'GET',
      credentials: 'same-origin',
      headers,
      signal,
      cache: 'no-store',
    });
  } catch (err) {
    if (signal?.aborted) return;
    handlers?.onDisconnect?.(err instanceof Error ? err.message : 'stream_connect_failed');
    return;
  }

  if (signal?.aborted) return;
  if (res.status === 401 || res.status === 403) {
    handlers?.onAccessChanged?.(null);
    return;
  }
  if (!res.ok || !res.body) {
    handlers?.onDisconnect?.(`HTTP ${res.status}`);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchBlock = (block) => {
    const lines = block.split(/\r?\n/);
    let eventName = 'message';
    const dataLines = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let parsed = null;
    try {
      const obj = JSON.parse(dataLines.join('\n'));
      if (obj && typeof obj === 'object' && typeof obj.seq === 'number' && typeof obj.scopeId === 'string') {
        parsed = obj;
      }
    } catch {
      return;
    }
    if (!parsed) return;
    if (eventName === 'access_changed' || parsed.reason === 'access_changed') {
      handlers?.onAccessChanged?.(parsed);
    } else if (eventName === 'connected') {
      handlers?.onConnected?.(parsed);
    } else {
      handlers?.onInvalidate?.(parsed);
    }
  };

  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf('\n\n');
      while (sep >= 0) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        dispatchBlock(block);
        sep = buffer.indexOf('\n\n');
      }
    }
    if (!signal?.aborted) {
      handlers?.onDisconnect?.('stream_ended');
    }
  } catch (err) {
    if (!signal?.aborted) {
      handlers?.onDisconnect?.(err instanceof Error ? err.message : 'stream_read_error');
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
}

export function formatHostedProcessFlowError(err) {
  const status = err?.status;
  const code = err?.code || err?.data?.code || '';
  if (
    status === 401 ||
    status === 403 ||
    code === 'AUTH_REQUIRED' ||
    code === 'ROLE_FORBIDDEN' ||
    code === 'MEMBERSHIP_REVOKED' ||
    code === 'MEMBERSHIP_EXPIRED'
  ) {
    return {
      message: 'Your current session does not have access to this workspace process flow. Sign in or request access to continue.',
      accessLost: true,
    };
  }
  if (status === 409 || code === 'REVISION_MISMATCH') {
    return {
      message: 'This node changed on the server. Refreshing to load the latest state.',
      accessLost: false,
    };
  }
  if (code === 'MARK_SEEN_DONE_NODES_ONLY') {
    return {
      message: 'Only completed reviewable deliverables can be marked seen. Pending requests require their explicit decision.',
      accessLost: false,
    };
  }
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (!msg || /unexpected token|json/i.test(msg)) {
    return {
      message: 'Could not load process flow snapshot. Check your connection and retry.',
      accessLost: false,
    };
  }
  return { message: msg.slice(0, 220), accessLost: false };
}

function stateSymbol(state) {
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

function stateTextLabel(state) {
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

function formatAge(ageMs) {
  if (ageMs === null || ageMs === undefined || !Number.isFinite(Number(ageMs))) return 'age unknown';
  const secs = Math.max(0, Math.round(Number(ageMs) / 1000));
  if (secs < 60) return `read ${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `read ${mins} min ago`;
  return `read ${Math.round(mins / 60)}h ago`;
}

function formatElapsed(elapsedMs) {
  if (elapsedMs === null || elapsedMs === undefined || !Number.isFinite(Number(elapsedMs))) return '';
  const secs = Math.max(0, Math.round(Number(elapsedMs) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

function formatUsd(metric) {
  if (!metric || metric.freshness === 'unavailable' || metric.value === null || metric.value === undefined) {
    return 'unavailable';
  }
  return `$${Number(metric.value).toFixed(2)} (${metric.freshness} · ${metric.source} · ${formatAge(metric.ageMs)})`;
}

function formatReset(metric) {
  if (!metric || metric.freshness === 'unavailable' || !metric.value) return 'reset time unavailable';
  if (metric.freshness === 'stale') return 'reset stale';
  const dt = new Date(metric.value);
  if (!Number.isFinite(dt.getTime())) return 'reset time unavailable';
  const hh = String(dt.getUTCHours()).padStart(2, '0');
  const mm = String(dt.getUTCMinutes()).padStart(2, '0');
  const day = dt.toUTCString().slice(0, 11);
  return `resets ${day} ${hh}:${mm} UTC`;
}

function computeVisibleGraph(snapshot, uiState) {
  const filter = uiState.filter || 'all';
  const expanded = uiState.expandedClusters || {};
  const coordById = new Map(snapshot.coordinators.map((c) => [c.id, c]));
  const nodeById = new Map(snapshot.nodes.map((n) => [n.id, n]));
  const matches = (st) => filter === 'all' || st === filter;

  const autoExpandedIds = new Set();
  const includedNodeIds = new Set();
  const includedCoordIds = new Set();

  if (filter === 'all') {
    for (const c of snapshot.coordinators) includedCoordIds.add(c.id);
    for (const n of snapshot.nodes) {
      if (n.column === 1) {
        includedNodeIds.add(n.id);
      } else {
        const parent = nodeById.get(n.parentId);
        if (!parent?.childCluster || expanded[parent.id]) {
          includedNodeIds.add(n.id);
        }
      }
    }
  } else {
    for (const c of snapshot.coordinators) {
      if (matches(c.state)) includedCoordIds.add(c.id);
    }
    for (const n of snapshot.nodes) {
      if (!matches(n.state)) continue;
      includedNodeIds.add(n.id);
      includedCoordIds.add(n.coordinatorId);
      let curParent = n.parentId;
      const guard = new Set([n.id]);
      while (nodeById.has(curParent) && !guard.has(curParent)) {
        guard.add(curParent);
        const anc = nodeById.get(curParent);
        includedNodeIds.add(anc.id);
        if (anc.childCluster) autoExpandedIds.add(anc.id);
        curParent = anc.parentId;
      }
    }
  }

  const coordinators = snapshot.coordinators.filter((c) => includedCoordIds.has(c.id));
  const col1Nodes = snapshot.nodes.filter((n) => n.column === 1 && includedNodeIds.has(n.id));
  const col2Nodes = snapshot.nodes.filter((n) => n.column === 2 && includedNodeIds.has(n.id));
  const visibleNodes = [...col1Nodes, ...col2Nodes];

  const rowHeight = 112;
  const maxRows = Math.max(1, coordinators.length, col1Nodes.length, col2Nodes.length);
  const svgHeight = Math.max(240, maxRows * rowHeight + 40);
  const yFor = (idx, count) => (count <= 0 ? Math.round(svgHeight / 2) : Math.round((svgHeight / (count + 1)) * (idx + 1)));

  const anchors = new Map();
  coordinators.forEach((c, idx) => anchors.set(c.id, { xRight: 260, y: yFor(idx, coordinators.length) }));
  col1Nodes.forEach((n, idx) => anchors.set(n.id, { xLeft: 370, xRight: 640, y: yFor(idx, col1Nodes.length) }));
  col2Nodes.forEach((n, idx) => anchors.set(n.id, { xLeft: 750, xRight: 980, y: yFor(idx, col2Nodes.length) }));

  const svgPaths = [];
  for (const edge of snapshot.edges) {
    const from = anchors.get(edge.fromId);
    const to = anchors.get(edge.toId);
    if (!from || !to) continue;
    const midX = Math.round((from.xRight + to.xLeft) / 2);
    svgPaths.push({
      id: edge.id,
      d: `M ${from.xRight} ${from.y} C ${midX} ${from.y}, ${midX} ${to.y}, ${to.xLeft} ${to.y}`,
      state: edge.state,
      semanticKind: edge.semanticKind,
    });
  }

  return {
    coordinators,
    col1Nodes,
    col2Nodes,
    visibleNodes,
    autoExpandedIds,
    coordById,
    nodeById,
    svgHeight,
    svgPaths,
    totalRecords: snapshot.coordinators.length + snapshot.nodes.length,
    visibleRecords: coordinators.length + visibleNodes.length,
  };
}

function renderNodeHtml(node, computed, uiState, streamDegraded, showAncestry) {
  const isBusy = Boolean(uiState.busyNodeIds?.[node.id]);
  const isExpanded = Boolean(uiState.expandedClusters?.[node.id] || computed.autoExpandedIds.has(node.id));
  const isSelected = uiState.selectedNodeId === node.id;
  const parentCoord = computed.coordById.get(node.coordinatorId);
  const parentUnit = computed.nodeById.get(node.parentId);
  const elapsed = formatElapsed(node.elapsedMs);
  const actions = Array.isArray(node.quickActions) ? node.quickActions : [];

  const clusterBtn = node.childCluster
    ? `<button type="button" class="pf-cluster-btn pf-badge-${esc(node.childCluster.state)}" data-action="pf-cluster-toggle" data-node-id="${esc(node.id)}" aria-expanded="${isExpanded ? 'true' : 'false'}" aria-controls="pf-cluster-panel-${esc(node.id)}" aria-label="${esc(`${isExpanded ? 'Collapse' : 'Expand'} +${node.childCluster.count} nested tasks under ${node.title}`)}" data-testid="pf-cluster-toggle-${esc(node.id)}">+${esc(String(node.childCluster.count))}</button>`
    : '';

  const markSeenBtn = actions.includes('mark_seen')
    ? `<button type="button" class="p39-btn-secondary p39-btn-sm pf-action-btn" data-action="pf-mark-seen" data-node-id="${esc(node.id)}" data-revision-digest="${esc(node.revisionDigest)}" aria-label="${esc(`Mark seen for ${node.title}`)}" data-testid="pf-action-mark-seen-${esc(node.id)}"${isBusy || streamDegraded ? ' disabled' : ''}>${isBusy ? 'Saving…' : node.seenByOperator ? 'Marked seen' : 'Mark seen'}</button>`
    : '';

  const openDiffBtn = actions.includes('open_diff')
    ? `<button type="button" class="p39-btn-secondary p39-btn-sm pf-action-btn" data-action="pf-open-diff" data-node-id="${esc(node.id)}" data-project-id="${esc(node.projectId)}" data-thread-id="${esc(node.threadId || '')}" aria-label="${esc(`Open diff for ${node.title}`)}" data-testid="pf-action-open-diff-${esc(node.id)}"${streamDegraded ? ' disabled' : ''}>Open Diff</button>`
    : '';

  const answerBtn = actions.includes('answer')
    ? `<button type="button" class="p39-btn-secondary p39-btn-sm pf-action-btn pf-action-warn" data-action="pf-preview-answer" data-node-id="${esc(node.id)}" aria-label="${esc(`Answer clarification for ${node.title}`)}" data-testid="pf-action-answer-${esc(node.id)}"${streamDegraded ? ' disabled' : ''}>Answer</button>`
    : '';

  const approveBtn = actions.includes('review_and_approve')
    ? `<button type="button" class="p39-btn-primary p39-btn-sm pf-action-btn" data-action="pf-preview-approve" data-node-id="${esc(node.id)}" aria-label="${esc(`Review and approve permission for ${node.title}`)}" data-testid="pf-action-approve-${esc(node.id)}"${streamDegraded ? ' disabled' : ''}>Review &amp; Approve</button>`
    : '';

  return `
    <article class="pf-node pf-state-${esc(node.state)}${isSelected ? ' is-selected' : ''}" data-testid="pf-node-${esc(node.id)}" data-state="${esc(node.state)}" data-column="${esc(String(node.column))}">
      <div class="pf-node-head">
        <span class="pf-state-badge pf-badge-${esc(node.state)}"><span aria-hidden="true">${esc(stateSymbol(node.state))}</span> <span>${esc(node.statusLabel)}</span></span>
        <span class="pf-workspace-pill">${esc(node.workspaceTag)}</span>
      </div>
      <h4 class="pf-node-title">${esc(node.title)}</h4>
      ${showAncestry ? `<p class="pf-node-ancestry">${esc(parentCoord?.label || node.projectId)}${parentUnit ? ` › ${esc(parentUnit.title)}` : ''}</p>` : ''}
      <div class="pf-node-meta">
        ${node.agentId ? `<span>${esc(node.agentId)}</span>` : ''}
        ${node.modelLabel ? `<span>${esc(node.modelLabel)}</span>` : ''}
        ${node.effortLabel ? `<span>${esc(node.effortLabel)}</span>` : ''}
        ${elapsed ? `<span>working for ${esc(elapsed)}</span>` : ''}
        ${node.seenByOperator ? `<span class="pf-seen-pill" data-testid="pf-seen-badge-${esc(node.id)}">Seen by you (review gate unchanged)</span>` : ''}
      </div>
      ${node.blockerLabel ? `<p class="pf-blocker pf-blocker-${esc(node.blockerKind || 'info')}"><span aria-hidden="true">${node.blockerKind === 'reconciliation' ? '⚠' : '!'}</span> <span>${esc(node.blockerLabel)}</span></p>` : ''}
      <div class="pf-node-actions">
        ${clusterBtn}${markSeenBtn}${openDiffBtn}${answerBtn}${approveBtn}
      </div>
    </article>
  `;
}

export function renderHostedProcessFlow(snapshot, uiState = createHostedProcessFlowState(), opts = {}) {
  const valid = validateHostedProcessFlowSnapshot(snapshot);
  const rawSnap = valid ? snapshot : null;
  const safeSnap =
    rawSnap && uiState.transportOffline
      ? {
          ...rawSnap,
          streamFreshness: 'offline',
          observedAt: rawSnap.observedAt || uiState.lastObservedAt || null,
        }
      : rawSnap;
  const mode = uiState.mode === 'board' ? 'board' : 'flow';
  const filter = uiState.filter || 'all';
  const summary = safeSnap?.summary || { waitingForYou: 0, toReview: 0, working: 0, idle: 0, fencedOrStale: 0 };
  const isStaleOrOffline = Boolean(
    uiState.transportOffline ||
      (safeSnap && (safeSnap.streamFreshness === 'stale' || safeSnap.streamFreshness === 'offline')),
  );
  const isReplay = Boolean(opts.replayBanner || safeSnap?.streamFreshness === 'replay');
  const hopCount = !isReplay && !uiState.p58LiveError ? uiState.p58LiveStatus?.recentMigrationCount : null;
  const swarmRuns = !isReplay && !uiState.p59LiveError ? uiState.p59LiveStatus?.runs : null;
  const modelRuns = Array.isArray(swarmRuns) ? swarmRuns.filter(r => r.executionMode === 'live_model_run') : null;
  const clusterSummary = modelRuns
    ? `Live model runs · Debate ${modelRuns.filter(r => r.protocol === 'adversarial_debate').length} · P2P ${modelRuns.filter(r => r.protocol === 'peer_to_peer').length} · Fixtures ${swarmRuns.filter(r => r.executionMode === 'scripted_offline_fixture').length}`
    : isReplay ? 'Replay' : 'No swarm snapshot';
  const computed = safeSnap ? computeVisibleGraph(safeSnap, uiState) : null;

  const replayBannerHtml = isReplay
    ? `<div class="pf-banner pf-banner-replay" data-testid="pf-replay-banner">${esc(opts.replayBanner || 'Replay Fixture · Zero Network · No Live Models — simulated in memory only.')}</div>`
    : '';

  const observedAtFallback = safeSnap?.observedAt || uiState.lastObservedAt || 'unavailable';
  const staleBannerHtml = isStaleOrOffline
    ? `<div class="pf-banner pf-banner-stale" role="alert" data-testid="pf-stale-banner">${esc(uiState.transportOffline || safeSnap?.streamFreshness === 'offline' ? 'Stream disconnected.' : 'Stream stale.')} Last observed at ${esc(observedAtFallback)}. Animations paused and inline mutations disabled until an authorized refresh succeeds.</div>`
    : '';

  const errorBannerHtml = uiState.error
    ? `<div class="pf-error-box" role="alert" data-testid="pf-error-banner"><span>${esc(uiState.error)}</span>${uiState.accessLost ? '' : '<button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-refresh">Retry</button>'}</div>`
    : '';

  let bodyHtml = '';
  if (!safeSnap || (safeSnap.coordinators.length === 0 && safeSnap.nodes.length === 0)) {
    bodyHtml = `<div class="pf-empty" data-testid="pf-empty-state"><p>${esc(
      uiState.accessLost
        ? 'Private process flow data has been cleared. Sign in with an authorized account to view workspace projects.'
        : 'No authorized active projects or work units in this lobby yet.',
    )}</p></div>`;
  } else if (mode === 'flow') {
    const svgPathsHtml = computed.svgPaths
      .map(
        (e) =>
          `<path d="${esc(e.d)}" class="pf-edge pf-edge--${esc(e.state)}${isStaleOrOffline ? ' pf-edge--static' : ''}" data-edge-state="${esc(e.state)}" data-semantic-kind="${esc(e.semanticKind)}"></path>`,
      )
      .join('');

    const coordItems = computed.coordinators
      .map((c) => {
        const elapsed = formatElapsed(c.elapsedMs);
        return `<div role="listitem">
          <article class="pf-coord pf-state-${esc(c.state)}" data-testid="pf-coord-${esc(c.id)}" data-state="${esc(c.state)}">
            <div class="pf-node-head">
              <span class="pf-state-badge pf-badge-${esc(c.state)}"><span aria-hidden="true">${esc(stateSymbol(c.state))}</span> <span>${esc(stateTextLabel(c.state))}</span></span>
              <span class="pf-workspace-pill">${esc(c.workspaceTag)}</span>
            </div>
            <h4 class="pf-node-title">${esc(c.label)}</h4>
            <div class="pf-node-meta">
              <span>${esc(c.agentId || 'Direct Roster')}</span>
              ${c.modelLabel ? `<span>${esc(c.modelLabel)}</span>` : ''}
              ${elapsed ? `<span>working for ${esc(elapsed)}</span>` : ''}
            </div>
          </article>
        </div>`;
      })
      .join('');

    const col1Items = computed.col1Nodes.length
      ? computed.col1Nodes.map((n) => `<div role="listitem">${renderNodeHtml(n, computed, uiState, Boolean(isStaleOrOffline), false)}</div>`).join('')
      : '<p class="pf-col-empty">No matching work units.</p>';

    const col2Items = computed.col2Nodes.length
      ? computed.col2Nodes
          .map((n) => `<div role="listitem" id="pf-cluster-panel-${esc(n.parentId)}">${renderNodeHtml(n, computed, uiState, Boolean(isStaleOrOffline), true)}</div>`)
          .join('')
      : '<p class="pf-col-empty">Select a +N cluster badge to expand nested sub-tasks.</p>';

    bodyHtml = `
      <div class="pf-canvas-stage" data-testid="pf-flow-view">
        <svg class="pf-edges-svg" viewBox="0 0 1000 ${esc(String(computed.svgHeight))}" preserveAspectRatio="none" aria-hidden="true" focusable="false">
          ${svgPathsHtml}
        </svg>
        <div class="pf-columns">
          <div class="pf-col" role="list" aria-label="Coordinators" data-testid="pf-col-coordinators">
            <div class="pf-col-heading">Coordinators (${esc(String(computed.coordinators.length))})</div>
            ${coordItems}
          </div>
          <div class="pf-col" role="list" aria-label="Work units" data-testid="pf-col-work-units">
            <div class="pf-col-heading">Work Units (${esc(String(computed.col1Nodes.length))})</div>
            ${col1Items}
          </div>
          <div class="pf-col" role="list" aria-label="Nested fan-out tasks" data-testid="pf-col-nested">
            <div class="pf-col-heading">Nested Tasks (${esc(String(computed.col2Nodes.length))})</div>
            ${col2Items}
          </div>
        </div>
      </div>
    `;
  } else {
    const coordCards = computed.coordinators
      .map(
        (c) => `<li><article class="pf-coord pf-state-${esc(c.state)}" data-testid="pf-board-coord-${esc(c.id)}">
          <div class="pf-node-head">
            <span class="pf-state-badge pf-badge-${esc(c.state)}"><span aria-hidden="true">${esc(stateSymbol(c.state))}</span> <span>${esc(stateTextLabel(c.state))}</span></span>
            <span class="pf-workspace-pill">${esc(c.workspaceTag)}</span>
          </div>
          <h4 class="pf-node-title">${esc(c.label)}</h4>
          <div class="pf-node-meta"><span>${esc(c.agentId || 'Direct Roster')}</span>${c.modelLabel ? `<span>${esc(c.modelLabel)}</span>` : ''}</div>
        </article></li>`,
      )
      .join('');
    const nodeCards = computed.visibleNodes.length
      ? computed.visibleNodes.map((n) => `<li>${renderNodeHtml(n, computed, uiState, Boolean(isStaleOrOffline), true)}</li>`).join('')
      : '';
    bodyHtml = `
      <div class="pf-board-stage" data-testid="pf-board-view">
        <div class="pf-board-section">
          <h4 class="pf-col-heading">Coordinators (${esc(String(computed.coordinators.length))})</h4>
          <ul class="pf-board-list">${coordCards}</ul>
        </div>
        <div class="pf-board-section">
          <h4 class="pf-col-heading">Work Items (${esc(String(computed.visibleNodes.length))})</h4>
          ${nodeCards ? `<ul class="pf-board-list">${nodeCards}</ul>` : '<p class="pf-col-empty">No work items match the current filter.</p>'}
        </div>
      </div>
    `;
  }

  const quotasHtml =
    safeSnap && safeSnap.quotaBar.length > 0
      ? safeSnap.quotaBar
          .map((provider) => {
            const wins = provider.windows
              .map((w) => {
                const hasPct = w.usedPct.freshness !== 'unavailable' && w.usedPct.value !== null;
                const usage = hasPct ? w.usedPct : w.remaining;
                const ageText = usage.freshness === 'unavailable' ? 'unavailable'
                  : `${usage.freshness} · ${usage.source} · ${formatAge(usage.ageMs)}`;
                const resetSource = w.resetsAt.value ? ` · ${w.resetsAt.source} · ${formatAge(w.resetsAt.ageMs)}` : '';
                const barHtml = hasPct
                  ? `<progress class="pf-progress pf-progress--${esc(w.usedPct.freshness)}" value="${esc(String(w.usedPct.value))}" max="100" aria-label="${esc(`${provider.label} ${w.windowLabel} usage ${Math.round(w.usedPct.value)} percent`)}"></progress>`
                  : '<span class="pf-unavail-pill">usage unavailable</span>';
                return `<div class="pf-quota-window">
                  <span class="pf-window-label">${esc(w.windowLabel)}</span>
                  ${barHtml}
                  <span class="pf-window-meta">${hasPct ? `${esc(String(Math.round(w.usedPct.value)))}% used · ` : ''}${esc(ageText)} · ${esc(formatReset(w.resetsAt) + resetSource)}</span>
                </div>`;
              })
              .join('');
            return `<div class="pf-quota-provider" data-testid="pf-quota-${esc(provider.providerId)}">
              <span class="pf-quota-name">${esc(provider.label)}</span>
              <div class="pf-quota-windows">${wins}</div>
            </div>`;
          })
          .join('')
      : '<span class="pf-window-meta" data-testid="pf-quota-empty">Provider quotas: unavailable (no authorized provider observations reported)</span>';

  return `
    <section class="p39-card pf-shell" data-testid="hosted-process-flow-canvas" data-stream-freshness="${esc(safeSnap?.streamFreshness || 'unavailable')}" aria-label="Live Agent Process Flow">
      <div class="pf-sr-only" role="status" aria-live="polite" data-testid="pf-live-status">${esc(uiState.announcement || '')}</div>
      ${replayBannerHtml}
      ${staleBannerHtml}
      <header class="pf-header">
        <div class="pf-header-left">
          <div class="pf-title-row">
            <h3 class="pf-heading">Process Flow</h3>
            ${computed ? `<span class="pf-count-summary" data-testid="pf-visible-total-summary">Showing ${esc(String(computed.visibleRecords))} of ${esc(String(computed.totalRecords))} authorized records</span>` : ''}
          </div>
          <div class="pf-filters" role="group" aria-label="Exception filters">
            <button type="button" class="pf-filter-pill pf-pill-waiting${filter === 'waiting_for_user' ? ' is-active' : ''}" data-action="pf-filter" data-filter="waiting_for_user" aria-pressed="${filter === 'waiting_for_user' ? 'true' : 'false'}" data-testid="pf-filter-waiting"><span aria-hidden="true">!</span> ${esc(String(summary.waitingForYou))} waiting for you</button>
            <button type="button" class="pf-filter-pill pf-pill-review${filter === 'done_to_review' ? ' is-active' : ''}" data-action="pf-filter" data-filter="done_to_review" aria-pressed="${filter === 'done_to_review' ? 'true' : 'false'}" data-testid="pf-filter-review"><span aria-hidden="true">✓</span> ${esc(String(summary.toReview))} to review</button>
            <button type="button" class="pf-filter-pill pf-pill-working${filter === 'working' ? ' is-active' : ''}" data-action="pf-filter" data-filter="working" aria-pressed="${filter === 'working' ? 'true' : 'false'}" data-testid="pf-filter-working"><span aria-hidden="true">●</span> ${esc(String(summary.working))} working</button>
            ${filter !== 'all' ? '<button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-filter" data-filter="all" data-testid="pf-filter-reset">Reset filter</button>' : ''}
          </div>
        </div>
        <div class="pf-header-right">
          <div class="pf-mode-toggle" role="group" aria-label="Canvas display mode">
            <button type="button" class="pf-mode-btn${mode === 'flow' ? ' is-active' : ''}" data-action="pf-mode" data-mode="flow" aria-pressed="${mode === 'flow' ? 'true' : 'false'}" data-testid="pf-mode-flow">Flow</button>
            <button type="button" class="pf-mode-btn${mode === 'board' ? ' is-active' : ''}" data-action="pf-mode" data-mode="board" aria-pressed="${mode === 'board' ? 'true' : 'false'}" data-testid="pf-mode-board">Board</button>
          </div>
          <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-refresh" data-testid="pf-refresh-btn">Refresh</button>
        </div>
      </header>
      ${errorBannerHtml}
      <div class="pf-body">${bodyHtml}</div>
      <footer class="pf-quota-footer" data-testid="pf-quota-footer" aria-label="Spend, quota, and safety controls">
        <div class="pf-spend-group">
          <div class="pf-metric-chip" data-testid="pf-spend-confirmed">
            <span class="pf-metric-label">Confirmed spend</span>
            <strong class="pf-metric-val">${esc(formatUsd(safeSnap?.spend?.confirmedUsd))}</strong>
          </div>
          <div class="pf-metric-chip" data-testid="pf-spend-reserved">
            <span class="pf-metric-label">Reserved spend</span>
            <strong class="pf-metric-val">${esc(formatUsd(safeSnap?.spend?.reservedUsd))}</strong>
          </div>
        </div>
        <div class="pf-quotas-group" data-testid="pf-quotas-list">${quotasHtml}</div>
        <div class="pf-safety-group">
          ${opts.canStopAll ? '<button type="button" class="p39-btn-secondary p39-btn-sm" data-action="stop-all" data-testid="pf-footer-emergency-pause">Emergency Pause</button>' : ''}
          <span class="p39-hosted-pill" data-testid="pf-footer-wallet">Browse only · $0</span>
          ${safeSnap?.observedAt ? `<span class="pf-obs-stamp" data-testid="pf-observed-at">Observed ${esc(safeSnap.observedAt)}</span>` : ''}
        </div>
      </footer>
      <section class="p58-hosted-shell p61-hosted-convergence" data-testid="hosted-p61-fleet-convergence-strip" aria-label="Full-Stack Fleet Convergence">
        <div class="p58-hosted-head">
          <div>
            <h4 class="p58-hosted-title">Full-Stack Fleet Convergence (v1.1)</h4>
            <span class="p58-hosted-badge" data-testid="hosted-p61-transport-isolation-badge">Paired-node migration isolated from node-local serve-local · Browse only · $0</span>
          </div>
        </div>
        <dl class="p61-hosted-convergence-grid">
          <div><dt>Swarm Protocol Clusters</dt><dd>${esc(clusterSummary)}</dd></div>
          <div><dt>Actor Migration Hops</dt><dd>${Number.isSafeInteger(hopCount) ? esc(hopCount) + ' recent' : isReplay ? 'Replay' : 'No migration snapshot'}</dd></div>
          <div><dt>Local Compositor</dt><dd>Node-local status available in Desktop</dd></div>
          <div><dt>Delivery Record</dt><dd>v1.1 offline parity · 5 readers</dd></div>
        </dl>
      </section>
      ${renderHostedElasticSlotSection(uiState, opts)}
      ${renderHostedSwarmProtocolsSection(uiState, opts)}
    </section>
  `;
}

const HOSTED_SWARM_PROTOCOLS = [
  {
    protocol: 'hierarchical',
    label: 'Hierarchical',
    summary: 'Tiered Lead -> Sub-Manager -> Specialist channels with strict ACL scoping (5 messages).',
    outcome: 'consensus_reached',
    winner: 'adopt_regional_outbox_with_canary',
    votes: 4,
    quorum: 3,
    dissent: 1,
    messages: 5,
    refused: 0,
    guard: '403 RECIPIENT_FORBIDDEN blocked unauthorized direct DM outside specialist ACL.',
    budgets: [
      { id: 'lead-arch', sent: 1, cap: 4 },
      { id: 'mgr-reliability', sent: 2, cap: 4 },
      { id: 'spec-idempotency', sent: 1, cap: 4 },
      { id: 'spec-latency', sent: 1, cap: 4 },
    ],
  },
  {
    protocol: 'peer_to_peer',
    label: 'Peer-to-Peer',
    summary: 'Four equal peers across evidence & critique boards; runaway chatter halted cleanly at 429 cap.',
    outcome: 'consensus_reached',
    winner: 'adopt_regional_outbox_with_canary',
    votes: 4,
    quorum: 3,
    dissent: 1,
    messages: 7,
    refused: 1,
    guard: '429 AGENT_SEND_BUDGET_EXCEEDED stopped peer-sre on 5th message (4/4 cap).',
    budgets: [
      { id: 'peer-sre', sent: 4, cap: 4 },
      { id: 'peer-sec', sent: 1, cap: 4 },
      { id: 'peer-cost', sent: 1, cap: 4 },
      { id: 'peer-qa', sent: 1, cap: 4 },
    ],
  },
  {
    protocol: 'adversarial_debate',
    label: 'Adversarial Debate',
    summary: 'Opposing PRO vs CON advocates challenged by an unconflicted independent judge (dissent preserved).',
    outcome: 'consensus_reached',
    winner: 'adopt_regional_outbox_with_canary',
    votes: 4,
    quorum: 3,
    dissent: 1,
    messages: 5,
    refused: 0,
    guard: '403 FORGED_VOTE_REJECTED & 403 JUDGE_CONFLICT_FORBIDDEN fail closed.',
    budgets: [
      { id: 'advocate-pro', sent: 2, cap: 4 },
      { id: 'advocate-con', sent: 1, cap: 4 },
      { id: 'verifier-peer', sent: 1, cap: 4 },
      { id: 'independent-judge', sent: 1, cap: 4 },
    ],
  },
  {
    protocol: 'self_organizing',
    label: 'Self-Organizing',
    summary: 'Budgeted blackboard discovery sharing the same spent budget and non-widening ACL ceiling.',
    outcome: 'consensus_reached',
    winner: 'adopt_regional_outbox_with_canary',
    votes: 3,
    quorum: 2,
    dissent: 1,
    messages: 4,
    refused: 0,
    guard: '403 ALIAS_VOTE_FORBIDDEN rejected duplicate vote from same principal.',
    budgets: [
      { id: 'worker-alpha', sent: 2, cap: 4 },
      { id: 'worker-beta', sent: 1, cap: 4 },
      { id: 'worker-gamma', sent: 1, cap: 4 },
    ],
  },
];

function renderHostedSwarmProtocolsSection(uiState, opts) {
  const canReadAuth = Boolean(opts?.canReadAuth);
  const p59Mode = uiState?.p59Mode === 'live' && canReadAuth ? 'live' : 'compare';
  const activeProto = HOSTED_SWARM_PROTOCOLS.find((p) => p.protocol === uiState?.p59Protocol) ?? HOSTED_SWARM_PROTOCOLS[2];
  const live = uiState?.p59LiveStatus;
  const liveErr = uiState?.p59LiveError;
  const liveBusy = Boolean(uiState?.p59LiveBusy);
  const flow = (live?.runs || []).map(run => {
    const b = run.busSnapshot;
    const heading = `<strong>${esc(run.name)} · ${esc(run.protocol)} · ${esc(run.executionMode)}</strong>`;
    if (!live.canManage || !b) return `<article>${heading}<p>${esc(run.messageCount)} messages · ${esc(run.refusalCount)} blocked</p></article>`;
    const round = run.rounds[run.rounds.length - 1];
    const votes = round.votes.filter(v => v.optionId !== 'abstain').length;
    return `<article>${heading}
      <p>Round ${esc(run.currentRoundNumber)} · ${esc(votes)}/${esc(round.tuple.quorum)} votes · ${round.finalized ? esc(round.finalized.outcome) + ' · ' + esc(round.finalized.dissent.length) + ' dissenting' : 'Open'}</p>
      <p>${esc(b.messageCount)}/${esc(b.budgets.maxRunMessages)} messages · ${esc(b.refusalCount)} blocked</p>
      <progress class="p59-hosted-progress" aria-label="Run message usage" max="${esc(b.budgets.maxRunMessages)}" value="${esc(b.messageCount)}"></progress>
      <p>${esc(b.spentCostMicroUsd)}/${esc(b.budgets.maxMeteredCostMicroUsd)} µUSD spent${b.hasUncertainReservations ? ' · Reconciliation required' : ''}</p>
      <strong>Recent sends</strong>
      ${b.recentFlow.map(m => `<p>R${esc(m.roundNumber)} · ${esc(m.senderAgentId)} → ${esc(m.channelId)} (${esc(m.recipientCount)})</p>`).join('') || '<p>No messages yet</p>'}
    </article>`;
  }).join('');
  const results = (live?.lastComparison?.results || []).map(r => `<article>
    <strong>${esc(r.protocol)} · ${esc(r.outcome)}</strong>
    <p>${esc(r.winnerOptionId ?? 'Unresolved')} · ${esc(r.validDistinctVotes)}/${esc(r.quorumRequired)} votes · ${esc(r.dissentCount)} dissenting</p>
    <p>${esc(r.messageCount)} messages · ${esc(r.refusalCount)} blocked</p>
  </article>`).join('');

  const liveHtml = canReadAuth
    ? `<div class="p59-hosted-live" data-testid="hosted-p59-live-view">
        <div class="p58-hosted-actions">
          <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-p59-load-live" data-testid="hosted-p59-load-live"${liveBusy ? ' disabled' : ''}>${live ? 'Refresh live protocols' : 'Inspect live protocols'}</button>
          ${live?.canManage ? `<button type="button" class="p39-btn-secondary p39-btn-sm" data-action="pf-p59-run-compare" data-testid="hosted-p59-run-compare"${liveBusy ? ' disabled' : ''}>Run 3-protocol server compare ($0)</button>` : ''}
          <span class="p58-hosted-pill">Bus logs never count as votes</span>
        </div>
        ${liveErr ? `<p class="p58-hosted-error" role="alert" data-testid="hosted-p59-live-error">${esc(liveErr)}</p>` : ''}
        ${
          live
            ? `<dl class="p58-hosted-kpis" data-testid="hosted-p59-live-kpis">
                <div><dt>Spend Posture</dt><dd>${esc(live.defaultSpendMode)}</dd></div>
                <div><dt>Runs</dt><dd>${esc(live.runCount)}</dd></div>
                <div><dt>Access Mode</dt><dd>${live.canManage ? 'Manager' : 'Read-only'}</dd></div>
                <div><dt>Comparison</dt><dd data-testid="hosted-p59-live-compare-state">${live.lastComparison ? esc(live.lastComparison.executionMode) : 'Ready'}</dd></div>
              </dl>
              ${flow ? `<section class="p59-hosted-runs" data-testid="hosted-p59-run-flow">${flow}</section>` : ''}
              ${results ? `<section class="p59-hosted-runs" data-testid="hosted-p59-results">${results}</section>` : ''}`
            : '<p class="p58-hosted-note">Click “Inspect live protocols” to query this lobby’s authenticated Swarm Protocol engine (zero unsolicited fetches).</p>'
        }
      </div>`
    : '<p class="p58-hosted-note" data-testid="hosted-p59-guest-note">Sign in as a workspace member to inspect live hosted swarm protocols. The bundled 3-protocol offline comparison below runs with zero network calls.</p>';

  const tabsHtml = HOSTED_SWARM_PROTOCOLS.map((p) => {
    const selected = p.protocol === activeProto.protocol;
    return `<button type="button" role="tab" class="p59-hosted-tab" aria-selected="${selected ? 'true' : 'false'}" tabindex="${selected ? '0' : '-1'}" data-action="pf-p59-proto" data-p59-proto="${esc(p.protocol)}" data-testid="hosted-p59-tab-${esc(p.protocol)}">${esc(p.label)}</button>`;
  }).join('');

  const budgetRowsHtml = activeProto.budgets
    .map(
      (b) =>
        `<div class="p59-hosted-budget-row">
          <label for="h-p59-${esc(b.id)}">${esc(b.id)} (${esc(b.sent)}/${esc(b.cap)})</label>
          <progress id="h-p59-${esc(b.id)}" class="p59-hosted-progress" max="${esc(b.cap)}" value="${esc(b.sent)}"></progress>
        </div>`,
    )
    .join('');

  const cmpRowsHtml = HOSTED_SWARM_PROTOCOLS.slice(0, 3)
    .map(
      (p) => `<tr>
        <th scope="row">${esc(p.label)}</th>
        <td>${esc(p.outcome)}</td>
        <td><code>${esc(p.winner)}</code></td>
        <td>${esc(p.votes)} / ${esc(p.quorum)}</td>
        <td>${esc(p.dissent)}</td>
        <td>${esc(p.messages)} (${esc(p.refused)} blocked)</td>
        <td>$0</td>
      </tr>`,
    )
    .join('');

  const compareHtml = `<div class="p59-hosted-compare" data-testid="hosted-p59-compare-view">
      <div class="p59-hosted-tablist" role="tablist" aria-label="Choose Swarm Communication Protocol" data-testid="hosted-p59-tablist">${tabsHtml}</div>
      <div class="p59-hosted-detail" role="tabpanel" data-testid="hosted-p59-active-panel">
        <p class="p58-hosted-frame-title" data-testid="hosted-p59-active-title"><strong>${esc(activeProto.label)}</strong> · <code>scripted_offline_fixture</code> · $0</p>
        <p class="p58-hosted-highlight">${esc(activeProto.summary)}</p>
        <p class="p58-hosted-note">Policy example <code>${esc(activeProto.guard)}</code></p>
        <div class="p59-hosted-budgets">${budgetRowsHtml}</div>
      </div>
      <div tabindex="0" role="region" aria-label="3-Protocol Comparison Table" class="p59-hosted-table-wrap">
        <table class="p59-hosted-table" data-testid="hosted-p59-table">
          <caption>Side-by-side 3-protocol comparison on identical inputs (scripted_offline_fixture · $0)</caption>
          <thead>
            <tr>
              <th scope="col">Protocol</th>
              <th scope="col">Outcome</th>
              <th scope="col">Winner</th>
              <th scope="col">Votes / Quorum</th>
              <th scope="col">Dissent</th>
              <th scope="col">Msgs (Blocked)</th>
              <th scope="col">Spend</th>
            </tr>
          </thead>
          <tbody>${cmpRowsHtml}</tbody>
        </table>
      </div>
    </div>`;

  return `<section class="p58-hosted-shell p59-hosted-shell" data-testid="hosted-p59-panel" aria-label="Declarative Swarm Protocols and 3-Protocol Comparison">
    <div class="p58-hosted-head">
      <div>
        <h4 class="p58-hosted-title">Declarative Swarm Protocols &amp; Budgeted Message Bus</h4>
        <span class="p58-hosted-badge" data-testid="hosted-p59-disclosure">scripted_offline_fixture vs live_model_run · Browse only · $0</span>
      </div>
      <div class="p58-hosted-mode-row" role="group" aria-label="Hosted swarm protocols view mode">
        <button type="button" class="p39-btn-secondary p39-btn-sm${p59Mode === 'compare' ? ' is-active' : ''}" data-action="pf-p59-mode" data-p59-mode="compare" aria-pressed="${p59Mode === 'compare' ? 'true' : 'false'}" data-testid="hosted-p59-mode-compare">3-Protocol Offline Compare</button>
        ${canReadAuth ? `<button type="button" class="p39-btn-secondary p39-btn-sm${p59Mode === 'live' ? ' is-active' : ''}" data-action="pf-p59-mode" data-p59-mode="live" aria-pressed="${p59Mode === 'live' ? 'true' : 'false'}" data-testid="hosted-p59-mode-live">Live Protocols</button>` : ''}
      </div>
    </div>
    ${p59Mode === 'live' ? liveHtml : compareHtml}
  </section>`;
}

/**
 * Opens a strict-CSP native modal `<dialog>` for Answer / Review & Approve preflight (`Sprint 56.0.3` §C.2).
 * Enforces read-only bound IDs, explicit unchecked confirmation for signed receipts, stable
 * `clientRequestId` for clarifications, revision-drift reload, focus return, and instant purge on access loss.
 */
export function openHostedProcessFlowPreflightDialog(
  root,
  { kind, node, choices = [], projectLabel, actorLabel, triggerEl, onSubmit, onReloadFreshTerms, onAccessLost },
) {
  const existing = root.querySelector('dialog[data-pf-dialog]');
  if (existing) existing.remove();

  let selected = choices.length === 1 ? choices[0] : null;
  const bind = () => ({ ...node, requestId: selected?.requestId || null });
  let currentNode = bind();
  let clientRequestId = `pf_hans_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  let needsFreshTerms = false;

  const dlg = document.createElement('dialog');
  dlg.className = 'pf-dialog';
  dlg.setAttribute('data-pf-dialog', 'true');
  dlg.setAttribute('data-testid', 'pf-preflight-dialog');
  const titleId = `pf-dlg-title-${Date.now()}`;
  dlg.setAttribute('aria-labelledby', titleId);

  const isAnswer = kind === 'answer';
  const hasLiveSubmit = typeof onSubmit === 'function';

  const form = document.createElement('form');
  form.className = 'pf-dialog-form';

  const h2 = document.createElement('h2');
  h2.id = titleId;
  h2.className = 'pf-dialog-title';
  h2.textContent = isAnswer ? 'Clarification Answer Preflight' : 'Scoped Human Permission Preflight';
  form.appendChild(h2);

  const picker = document.createElement('select');
  if (choices.length > 1) {
    picker.required = true;
    picker.setAttribute('aria-label', 'Choose a request');
    picker.add(new Option('Choose a request', ''));
    for (const item of choices) picker.add(new Option(`${item.title} (${item.requestId})`, item.requestId));
    form.appendChild(picker);
  }

  const dl = document.createElement('dl');
  dl.className = 'pf-preflight-dl';
  const populateDl = (targetNode) => {
    dl.innerHTML = '';
    const rows = [
      ['Acting Principal', actorLabel || 'Authenticated member'],
      ['Project', projectLabel || targetNode.projectId],
      ['Target Work Unit', targetNode.title],
      ['Bound Scope (Read-Only)', `agent=${targetNode.agentId || 'unassigned'} · thread=${targetNode.threadId || 'project-root'}`],
      ['Pending Request', `${targetNode.requestId || 'Choose a request'} (${selected?.title || targetNode.statusLabel})`],
      ['Task', selected ? `${selected.taskId} · ${selected.category}` : 'Choose a request'],
      ...(!isAnswer && selected ? [
        ['Signed terms digest', selected.termsDigest || 'Unavailable'],
        ['Estimated cost', selected.estimatedCostUsd == null ? 'Unavailable' : `USD ${selected.estimatedCostUsd}`],
      ] : []),
      [
        'Cost / Spend Boundary',
        isAnswer
          ? '$0 — Clarification replies NEVER grant permissions, receipts, or spend authority and preserve any concurrent permission blocker.'
          : 'Bound strictly to signed DecisionReceipt terms_digest. Merge, publication, payment, and independent code review stay on their dedicated surfaces.',
      ],
      ['Revision Pin', `${String(targetNode.revisionDigest || '').slice(0, 16)}…`],
    ];
    for (const [label, val] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = val;
      dl.appendChild(dt);
      dl.appendChild(dd);
    }
  };
  populateDl(currentNode);
  form.appendChild(dl);

  let textarea = null;
  let confirmCheckbox = null;
  if (hasLiveSubmit) {
    const field = document.createElement('div');
    field.className = 'pf-field';
    const lbl = document.createElement('label');
    const inputId = isAnswer ? 'pf-hosted-answer-input' : 'pf-hosted-receipt-input';
    lbl.setAttribute('for', inputId);
    lbl.textContent = isAnswer
      ? 'Your clarification reply (max 4,000 characters)'
      : 'Signed Ed25519 DecisionReceipt JSON (never enter private keys)';
    textarea = document.createElement('textarea');
    textarea.id = inputId;
    textarea.rows = isAnswer ? 3 : 4;
    if (isAnswer) textarea.maxLength = 4000;
    textarea.required = true;
    textarea.setAttribute('data-testid', isAnswer ? 'pf-answer-textarea' : 'pf-receipt-textarea');
    textarea.placeholder = isAnswer
      ? 'Provide the clarification needed to unblock this task…'
      : '{"payload": {...}, "payload_digest": "...", "signature_b64": "...", "signer": {...}}';
    field.appendChild(lbl);
    field.appendChild(textarea);
    form.appendChild(field);

    if (!isAnswer) {
      const checkRow = document.createElement('label');
      checkRow.className = 'pf-checkbox-row';
      confirmCheckbox = document.createElement('input');
      confirmCheckbox.type = 'checkbox';
      confirmCheckbox.checked = false; // Never preselected.
      confirmCheckbox.setAttribute('data-testid', 'pf-approval-confirm-checkbox');
      const checkText = document.createElement('span');
      checkText.textContent = 'I reviewed the exact project, agent, thread, revision, and signed receipt terms above.';
      checkRow.appendChild(confirmCheckbox);
      checkRow.appendChild(checkText);
      form.appendChild(checkRow);
    }
  } else {
    const notice = document.createElement('p');
    notice.className = 'pf-preview-notice';
    notice.setAttribute('data-testid', 'pf-preview-only-notice');
    notice.textContent = isAnswer
      ? 'Preview only — no state will be modified from this preview.'
      : 'Preview only — use Approvals or Project Requests for live signing.';
    form.appendChild(notice);
  }

  const driftBar = document.createElement('div');
  driftBar.className = 'pf-drift-bar';
  driftBar.setAttribute('data-testid', 'pf-dialog-drift-bar');
  driftBar.hidden = true;
  const driftText = document.createElement('span');
  driftText.textContent = 'This item changed on the server. Reload fresh terms before submitting again.';
  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'p39-btn-secondary p39-btn-sm';
  reloadBtn.setAttribute('data-testid', 'pf-dialog-reload-terms');
  reloadBtn.textContent = 'Reload fresh terms';
  driftBar.appendChild(driftText);
  driftBar.appendChild(reloadBtn);
  form.appendChild(driftBar);

  const errEl = document.createElement('p');
  errEl.className = 'pf-dialog-error';
  errEl.setAttribute('role', 'alert');
  errEl.setAttribute('data-testid', 'pf-dialog-error');
  errEl.hidden = true;
  form.appendChild(errEl);

  const actions = document.createElement('div');
  actions.className = 'pf-dialog-actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'p39-btn-secondary p39-btn-sm';
  cancelBtn.setAttribute('data-testid', 'pf-dialog-cancel');
  cancelBtn.textContent = 'Cancel';

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'p39-btn-primary p39-btn-sm';
  submitBtn.setAttribute('data-testid', 'pf-dialog-submit');

  const syncSubmitState = (busy = false) => {
    picker.disabled = busy;
    if (confirmCheckbox) confirmCheckbox.disabled = busy;
    submitBtn.disabled =
      busy || !currentNode.requestId ||
      needsFreshTerms ||
      !hasLiveSubmit ||
      (!isAnswer && confirmCheckbox ? !confirmCheckbox.checked : false);
    submitBtn.textContent = busy
      ? 'Submitting…'
      : isAnswer
        ? hasLiveSubmit
          ? 'Send Clarification Answer'
          : 'Answer (Preview only)'
        : hasLiveSubmit
          ? 'Submit Signed DecisionReceipt'
          : 'Approve (Preview only)';
  };
  syncSubmitState(false);

  picker.addEventListener('change', () => {
    selected = choices.find((item) => item.requestId === picker.value);
    currentNode = bind();
    clientRequestId = crypto.randomUUID();
    if (textarea) textarea.value = '';
    if (confirmCheckbox) confirmCheckbox.checked = false;
    populateDl(currentNode);
    syncSubmitState(false);
  });

  if (confirmCheckbox) {
    confirmCheckbox.addEventListener('change', () => syncSubmitState(false));
  }

  const restoreFocus = () => {
    if (triggerEl && triggerEl.isConnected && !triggerEl.hasAttribute('disabled')) {
      triggerEl.focus();
      return;
    }
    const fallback = root.querySelector('[data-testid="pf-filter-waiting"]');
    if (fallback instanceof HTMLElement) fallback.focus();
  };

  cancelBtn.addEventListener('click', () => {
    if (textarea) textarea.value = '';
    dlg.close();
  });

  reloadBtn.addEventListener('click', async () => {
    if (typeof onReloadFreshTerms !== 'function') return;
    reloadBtn.disabled = true;
    errEl.hidden = true;
    try {
      const freshNode = await onReloadFreshTerms(currentNode.id);
      if (!freshNode) {
        dlg.close();
        return;
      }
      if (textarea) textarea.value = '';
      currentNode = bind();
      clientRequestId = `pf_hans_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      needsFreshTerms = false;
      driftBar.hidden = true;
      if (confirmCheckbox) confirmCheckbox.checked = false;
      populateDl(currentNode);
      syncSubmitState(false);
    } catch (err) {
      const formatted = formatHostedProcessFlowError(err);
      if (formatted.accessLost) {
        if (textarea) textarea.value = '';
        dlg.close();
        onAccessLost?.(formatted.message);
        return;
      }
      errEl.textContent = formatted.message;
      errEl.hidden = false;
    } finally {
      reloadBtn.disabled = false;
    }
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(submitBtn);
  form.appendChild(actions);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!dlg.open || !currentNode.requestId || !hasLiveSubmit || !textarea || submitBtn.disabled) return;
    const val = textarea.value.trim();
    if (!val) {
      errEl.textContent = isAnswer
        ? 'Please enter an answer before submitting.'
        : 'Paste a signed Ed25519 DecisionReceipt JSON payload before submitting.';
      errEl.hidden = false;
      return;
    }
    if (!isAnswer) {
      if (confirmCheckbox && !confirmCheckbox.checked) {
        errEl.textContent = 'Confirm that you reviewed the exact scope and signed terms before submitting.';
        errEl.hidden = false;
        return;
      }
      try {
        JSON.parse(val);
      } catch {
        errEl.textContent = 'DecisionReceipt must be valid JSON.';
        errEl.hidden = false;
        return;
      }
    }
    syncSubmitState(true);
    errEl.hidden = true;
    try {
      await onSubmit(val, { node: currentNode, clientRequestId });
      textarea.value = '';
      dlg.close();
    } catch (err) {
      const formatted = formatHostedProcessFlowError(err);
      if (formatted.accessLost) {
        textarea.value = '';
        dlg.close();
        onAccessLost?.(formatted.message);
        return;
      }
      const code = err?.code || err?.data?.code || '';
      if (err?.status === 409 || code === 'REVISION_MISMATCH' || code === 'RECEIPT_STALE_REVISION') {
        needsFreshTerms = true;
        driftBar.hidden = false;
      }
      errEl.textContent = formatted.message;
      errEl.hidden = false;
      syncSubmitState(false);
    }
  });

  dlg.addEventListener('close', () => {
    if (textarea) textarea.value = '';
    dlg.remove();
    if (!root.querySelector('dialog[open]')) restoreFocus();
  });

  dlg.appendChild(form);
  root.appendChild(dlg);
  dlg.showModal();
  return dlg;
}

// Read-only. Review and publication stay on their dedicated surfaces.
export function openFlowArtifact(root, node, target, draft) {
  const dlg = document.createElement('dialog');
  dlg.className = 'pf-dialog';
  Object.assign(dlg.dataset, { pfDialog: 'true', testid: 'pf-artifact-review', pfNodeId: node.id,
    revision: node.revisionDigest, kind: 'open_diff' });
  dlg.setAttribute('aria-labelledby', 'pf-artifact-title');
  const unavailable = target.requiresWorktree
    ? 'Open this assignment in Desktop to inspect its local worktree. Hosted cannot read a local checkout.'
    : 'No draft is available for this assignment on Hosted.';
  dlg.innerHTML = `<div class="pf-dialog-form">
    <h2 id="pf-artifact-title" class="pf-dialog-title">${esc(node.title)}</h2>
    <p>${esc(target.assigneeId)} · Assignment ${esc(target.assignmentRevision)} · Read only</p>
    <p class="p39-mono">${esc(target.operationId)}</p>
    ${target.selectionDigest ? `<p>Reviewed selection <code>${esc(target.selectionDigest)}</code></p>` : ''}
    ${target.outputDigest ? `<p>Output <code>${esc(target.outputDigest)}</code></p>` : ''}
    <pre class="p39-output" data-pf-artifact-text></pre>
    <div class="pf-dialog-actions"><button type="button" class="p39-btn-secondary">Close</button></div>
  </div>`;
  dlg.querySelector('[data-pf-artifact-text]').textContent = draft?.content ?? unavailable;
  dlg.querySelector('button').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => {
    if (!dlg.isConnected) return;
    dlg.remove();
    root.querySelector(`[data-action="pf-open-diff"][data-node-id="${CSS.escape(node.id)}"]`)?.focus();
  }, { once: true });
  root.append(dlg);
  dlg.showModal();
}
