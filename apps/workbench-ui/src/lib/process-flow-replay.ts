// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 56 / Sprint 56.0.3 — Zero-Setup Bundled Offline Process Flow Replay (`V9-06`).
 *
 * Pure deterministic in-memory Anchor A walkthrough requiring ZERO network, ZERO API keys,
 * ZERO wallet connection, and ZERO live model accounts:
 * - 2 Coordinators (`Project Alpha`, `Project Beta`) + 7 direct work units + expandable `+3`
 *   nested fan-out cluster (`C1`, `C2`, `C3`) = 12 records, 10 parent edges.
 * - Initial summary `2/2/5/3/0` (`waitingForYou: 2`, `toReview: 2`, `working: 5`, `idle: 3`, `fencedOrStale: 0`).
 * - Step-by-step and interactive in-memory simulation of `+3` cluster expand, personal `Mark seen`
 *   (preserving `toReview: 2`), inline `DecisionReceipt` transition (`waiting_for_user` -> `working`,
 *   summary `1/2/6/3/0`), and simulated stream-disconnect stale degradation (`offline`).
 */

import type { ProcessFlowNodeView, ProcessFlowSnapshotView } from '../api.js';

export const PROCESS_FLOW_REPLAY_BANNER =
  'Replay Fixture · Zero Network · No Live Models — all transitions run strictly in memory with zero external calls.';

export interface OfflineReplayStepMeta {
  id: 'initial' | 'expand_cluster' | 'mark_seen' | 'approve_receipt' | 'stream_disconnect';
  label: string;
  summary: string;
}

export const OFFLINE_REPLAY_STEPS: readonly OfflineReplayStepMeta[] = [
  {
    id: 'initial',
    label: '1. Anchor A Baseline (2/2/5/3/0)',
    summary: '2 Coordinators, 7 direct units, collapsed +3 fan-out cluster, and multi-window quota bar.',
  },
  {
    id: 'expand_cluster',
    label: '2. Expand +3 Fan-Out Cluster',
    summary: 'Reveals nested sub-tasks C1, C2, and independent review C3 under A3.',
  },
  {
    id: 'mark_seen',
    label: '3. Mark A2 Seen (Personal Read Marker)',
    summary: 'Marks A2 seen in memory while keeping toReview = 2 and the review gate intact.',
  },
  {
    id: 'approve_receipt',
    label: '4. Inline DecisionReceipt on A1 (1/2/6/3/0)',
    summary: 'Simulates verified scoped Ed25519 receipt moving A1 from waiting_for_user to working.',
  },
  {
    id: 'stream_disconnect',
    label: '5. Simulate Stream Disconnect (Stale)',
    summary: 'Degrades streamFreshness to offline, pauses edge animations, disables mutations, and keeps observedAt.',
  },
] as const;

export interface OfflineReplayState {
  stepIndex: number;
  expandedClusters: Record<string, boolean>;
  seenNodeIds: Record<string, boolean>;
  a1Approved: boolean;
  b1Answered: boolean;
  disconnected: boolean;
}

export const REPLAY_FIXED_OBSERVED_AT = '2026-12-30T10:00:00.000Z';
export const REPLAY_FIXED_RESET_AT = '2026-12-30T15:00:00.000Z';

export function createInitialOfflineReplayState(): OfflineReplayState {
  return {
    stepIndex: 0,
    expandedClusters: {},
    seenNodeIds: {},
    a1Approved: false,
    b1Answered: false,
    disconnected: false,
  };
}

export function createOfflineReplayStateForStep(stepIndex: number): OfflineReplayState {
  const clamped = Math.max(0, Math.min(OFFLINE_REPLAY_STEPS.length - 1, Math.floor(stepIndex)));
  return {
    stepIndex: clamped,
    expandedClusters: clamped >= 1 ? { 'node:proj_a:op_a3': true } : {},
    seenNodeIds: clamped >= 2 ? { 'node:proj_a:op_a2': true } : {},
    a1Approved: clamped >= 3,
    b1Answered: false,
    disconnected: clamped >= 4,
  };
}

export function buildOfflineProcessFlowReplaySnapshot(
  state: OfflineReplayState = createInitialOfflineReplayState(),
): ProcessFlowSnapshotView {
  const streamDegraded = state.disconnected;
  const a1State = streamDegraded
    ? 'fenced_or_stale'
    : state.a1Approved
      ? 'working'
      : 'waiting_for_user';
  const b1State = streamDegraded
    ? 'fenced_or_stale'
    : state.b1Answered
      ? 'working'
      : 'waiting_for_user';

  const workingOrStale = (baseState: 'working' | 'done_to_review' | 'idle') =>
    streamDegraded && baseState === 'working' ? 'fenced_or_stale' : baseState;

  const coordAState = workingOrStale('working');
  const coordBState = workingOrStale('working');

  const nodes: ProcessFlowSnapshotView['nodes'] = [
    {
      id: 'node:proj_a:op_a1',
      projectId: 'proj_a',
      agentId: 'worker-1',
      modelLabel: 'claude-sonnet',
      effortLabel: 'isolated_worktree',
      workspaceTag: 'ronnikc/proj-alpha',
      state: a1State,
      elapsedMs: a1State === 'working' ? 42_000 : null,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      parentId: 'coord:proj_a',
      coordinatorId: 'coord:proj_a',
      column: 1,
      operationId: 'op_a1',
      threadId: 'th_a1',
      title: 'A1: Scoped production deploy config change',
      statusLabel:
        a1State === 'fenced_or_stale'
          ? 'offline · stale'
          : a1State === 'working'
            ? 'working'
            : 'needs you · permission',
      completedAt: null,
      revisionDigest: state.a1Approved
        ? 'a100000000000000000000000000000000000000000000000000000000000002'
        : 'a100000000000000000000000000000000000000000000000000000000000001',
      requestId: state.a1Approved ? null : 'preq_a1_perm',
      blockerKind: state.a1Approved || streamDegraded ? null : 'permission',
      blockerLabel:
        streamDegraded
          ? 'Stream disconnected'
          : state.a1Approved
            ? null
            : 'Needs permission: Approve scoped config scope_change ($0)',
      seenByOperator: false,
      quickActions: streamDegraded
        ? []
        : state.a1Approved
          ? ['open_diff']
          : ['review_and_approve', 'open_diff'],
      provenance: 'replay_fixture',
    },
    {
      id: 'node:proj_a:op_a2',
      projectId: 'proj_a',
      agentId: 'worker-2',
      modelLabel: 'gpt-5-codex',
      effortLabel: 'isolated_worktree',
      workspaceTag: 'ronnikc/proj-alpha',
      state: 'done_to_review',
      elapsedMs: null,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      parentId: 'coord:proj_a',
      coordinatorId: 'coord:proj_a',
      column: 1,
      operationId: 'op_a2',
      threadId: 'th_a2',
      title: 'A2: Schema validator unit coverage',
      statusLabel: 'done · to review',
      completedAt: '2026-12-30T09:57:00.000Z',
      revisionDigest: 'a200000000000000000000000000000000000000000000000000000000000001',
      requestId: null,
      blockerKind: 'review',
      blockerLabel: 'Ready for review',
      seenByOperator: Boolean(state.seenNodeIds['node:proj_a:op_a2']),
      quickActions: streamDegraded ? ['open_diff'] : ['mark_seen', 'open_diff'],
      provenance: 'replay_fixture',
    },
    {
      id: 'node:proj_a:op_a3',
      projectId: 'proj_a',
      agentId: 'worker-1',
      modelLabel: 'claude-sonnet',
      effortLabel: 'isolated_worktree',
      workspaceTag: 'ronnikc/proj-alpha',
      state: workingOrStale('working'),
      elapsedMs: streamDegraded ? null : 185_000,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      parentId: 'coord:proj_a',
      coordinatorId: 'coord:proj_a',
      column: 1,
      operationId: 'op_a3',
      threadId: 'th_a3',
      title: 'A3: Fan-out coordinator for audit checks',
      statusLabel: streamDegraded ? 'offline · stale' : 'working',
      completedAt: null,
      revisionDigest: 'a300000000000000000000000000000000000000000000000000000000000001',
      requestId: null,
      blockerKind: null,
      blockerLabel: streamDegraded ? 'Stream disconnected' : null,
      seenByOperator: false,
      quickActions: streamDegraded ? [] : ['open_diff'],
      childCluster: {
        count: 3,
        nodeIds: ['node:proj_a:op_c1', 'node:proj_a:op_c2', 'node:proj_a:op_c3'],
        state: 'idle',
      },
      provenance: 'replay_fixture',
    },
    {
      id: 'node:proj_a:op_a4',
      projectId: 'proj_a',
      agentId: 'worker-2',
      modelLabel: 'local-ollama',
      effortLabel: 'free_local',
      workspaceTag: 'ronnikc/proj-alpha',
      state: workingOrStale('working'),
      elapsedMs: streamDegraded ? null : 95_000,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      parentId: 'coord:proj_a',
      coordinatorId: 'coord:proj_a',
      column: 1,
      operationId: 'op_a4',
      threadId: 'th_a4',
      title: 'A4: Static strict-CSP audit check',
      statusLabel: streamDegraded ? 'offline · stale' : 'working',
      completedAt: null,
      revisionDigest: 'a400000000000000000000000000000000000000000000000000000000000001',
      requestId: null,
      blockerKind: null,
      blockerLabel: streamDegraded ? 'Stream disconnected' : null,
      seenByOperator: false,
      quickActions: streamDegraded ? [] : ['open_diff'],
      provenance: 'replay_fixture',
    },
    {
      id: 'node:proj_a:op_c1',
      projectId: 'proj_a',
      agentId: 'worker-1',
      modelLabel: 'local-ollama',
      effortLabel: 'free_local',
      workspaceTag: 'ronnikc/proj-alpha',
      state: 'idle',
      elapsedMs: null,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      parentId: 'node:proj_a:op_a3',
      coordinatorId: 'coord:proj_a',
      column: 2,
      operationId: 'op_c1',
      threadId: 'th_c1',
      title: 'C1: Queued nested diff verification',
      statusLabel: 'queued',
      completedAt: null,
      revisionDigest: 'c100000000000000000000000000000000000000000000000000000000000001',
      requestId: null,
      blockerKind: null,
      blockerLabel: null,
      seenByOperator: false,
      quickActions: [],
      provenance: 'replay_fixture',
    },
    {
      id: 'node:proj_a:op_c2',
      projectId: 'proj_a',
      agentId: 'worker-2',
      modelLabel: 'local-ollama',
      effortLabel: 'free_local',
      workspaceTag: 'ronnikc/proj-alpha',
      state: 'idle',
      elapsedMs: null,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      parentId: 'node:proj_a:op_a3',
      coordinatorId: 'coord:proj_a',
      column: 2,
      operationId: 'op_c2',
      threadId: 'th_c2',
      title: 'C2: Queued nested ACL fixture check',
      statusLabel: 'queued',
      completedAt: null,
      revisionDigest: 'c200000000000000000000000000000000000000000000000000000000000001',
      requestId: null,
      blockerKind: null,
      blockerLabel: null,
      seenByOperator: false,
      quickActions: [],
      provenance: 'replay_fixture',
    },
    {
      id: 'node:proj_a:op_c3',
      projectId: 'proj_a',
      agentId: 'reviewer-1',
      modelLabel: 'claude-sonnet',
      effortLabel: 'independent_review',
      workspaceTag: 'ronnikc/proj-alpha',
      state: 'idle',
      elapsedMs: null,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      parentId: 'node:proj_a:op_a3',
      coordinatorId: 'coord:proj_a',
      column: 2,
      operationId: 'op_c3',
      threadId: 'th_c3',
      title: 'C3: Independent review approved',
      statusLabel: 'review approved',
      completedAt: '2026-12-30T09:56:00.000Z',
      revisionDigest: 'c300000000000000000000000000000000000000000000000000000000000001',
      requestId: null,
      blockerKind: null,
      blockerLabel: null,
      seenByOperator: false,
      quickActions: ['open_diff'],
      provenance: 'replay_fixture',
    },
    {
      id: 'node:proj_b:op_b1',
      projectId: 'proj_b',
      agentId: 'worker-1',
      modelLabel: 'gemini-pro',
      effortLabel: 'draft_proposal',
      workspaceTag: 'ronnikc/proj-beta',
      state: b1State,
      elapsedMs: b1State === 'working' ? 30_000 : null,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      parentId: 'coord:proj_b',
      coordinatorId: 'coord:proj_b',
      column: 1,
      operationId: 'op_b1',
      threadId: 'th_b1',
      title: 'B1: Release documentation timezone format',
      statusLabel:
        b1State === 'fenced_or_stale'
          ? 'offline · stale'
          : b1State === 'working'
            ? 'working'
            : 'needs you · answer',
      completedAt: null,
      revisionDigest: state.b1Answered
        ? 'b100000000000000000000000000000000000000000000000000000000000002'
        : 'b100000000000000000000000000000000000000000000000000000000000001',
      requestId: state.b1Answered ? null : 'preq_b1_clarif',
      blockerKind: state.b1Answered || streamDegraded ? null : 'answer',
      blockerLabel:
        streamDegraded
          ? 'Stream disconnected'
          : state.b1Answered
            ? null
            : 'Needs answer: Use UTC timestamps in summary tables?',
      seenByOperator: false,
      quickActions: streamDegraded ? [] : state.b1Answered ? [] : ['answer'],
      provenance: 'replay_fixture',
    },
    {
      id: 'node:proj_b:op_b2',
      projectId: 'proj_b',
      agentId: 'worker-2',
      modelLabel: 'gpt-5-codex',
      effortLabel: 'draft_proposal',
      workspaceTag: 'ronnikc/proj-beta',
      state: 'done_to_review',
      elapsedMs: null,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      parentId: 'coord:proj_b',
      coordinatorId: 'coord:proj_b',
      column: 1,
      operationId: 'op_b2',
      threadId: 'th_b2',
      title: 'B2: Quota footer accessibility copy',
      statusLabel: 'done · to review',
      completedAt: '2026-12-30T09:58:00.000Z',
      revisionDigest: 'b200000000000000000000000000000000000000000000000000000000000001',
      requestId: null,
      blockerKind: 'review',
      blockerLabel: 'Ready for review',
      seenByOperator: Boolean(state.seenNodeIds['node:proj_b:op_b2']),
      quickActions: streamDegraded ? ['open_diff'] : ['mark_seen', 'open_diff'],
      provenance: 'replay_fixture',
    },
    {
      id: 'node:proj_b:op_b3',
      projectId: 'proj_b',
      agentId: 'worker-2',
      modelLabel: 'local-ollama',
      effortLabel: 'free_local',
      workspaceTag: 'ronnikc/proj-beta',
      state: workingOrStale('working'),
      elapsedMs: streamDegraded ? null : 112_000,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      parentId: 'coord:proj_b',
      coordinatorId: 'coord:proj_b',
      column: 1,
      operationId: 'op_b3',
      threadId: 'th_b3',
      title: 'B3: Mobile 390px layout check',
      statusLabel: streamDegraded ? 'offline · stale' : 'working',
      completedAt: null,
      revisionDigest: 'b300000000000000000000000000000000000000000000000000000000000001',
      requestId: null,
      blockerKind: null,
      blockerLabel: streamDegraded ? 'Stream disconnected' : null,
      seenByOperator: false,
      quickActions: [],
      provenance: 'replay_fixture',
    },
  ];

  const coordinators: ProcessFlowSnapshotView['coordinators'] = [
    {
      id: 'coord:proj_a',
      projectId: 'proj_a',
      label: 'Project Alpha',
      agentId: 'boss-a',
      modelLabel: 'claude-opus',
      effortLabel: 'high',
      workspaceTag: 'ronnikc/proj-alpha',
      state: coordAState,
      elapsedMs: coordAState === 'working' ? 420_000 : null,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      privateScope: false,
      column: 0,
    },
    {
      id: 'coord:proj_b',
      projectId: 'proj_b',
      label: 'Project Beta',
      agentId: 'boss-b',
      modelLabel: 'gpt-5',
      effortLabel: 'medium',
      workspaceTag: 'ronnikc/proj-beta',
      state: coordBState,
      elapsedMs: coordBState === 'working' ? 310_000 : null,
      observedAt: REPLAY_FIXED_OBSERVED_AT,
      privateScope: false,
      column: 0,
    },
  ];

  const summary = {
    waitingForYou: 0,
    toReview: 0,
    working: 0,
    idle: 0,
    fencedOrStale: 0,
  };
  for (const item of [...coordinators, ...nodes]) {
    if (item.state === 'waiting_for_user') summary.waitingForYou += 1;
    else if (item.state === 'done_to_review') summary.toReview += 1;
    else if (item.state === 'working') summary.working += 1;
    else if (item.state === 'fenced_or_stale') summary.fencedOrStale += 1;
    else summary.idle += 1;
  }

  const edges: ProcessFlowSnapshotView['edges'] = nodes.map((n: ProcessFlowNodeView) => ({
    id: `edge:${n.parentId}->${n.id}`,
    fromId: n.parentId,
    toId: n.id,
    state: n.state,
    semanticKind:
      n.id === 'node:proj_a:op_c3'
        ? 'review_gate'
        : n.column === 2
          ? 'fan_out'
          : 'delegation',
  }));

  return {
    schemaVersion: 'agent-os/process-flow/v1',
    generatedAt: REPLAY_FIXED_OBSERVED_AT,
    observedAt: REPLAY_FIXED_OBSERVED_AT,
    streamFreshness: 'replay',
    summary,
    coordinators,
    nodes,
    edges,
    quotaBar: [
      {
        providerId: 'claude-replay',
        label: 'Claude (Replay Fixture)',
        windows: [
          {
            windowLabel: '5-hour window',
            remaining: {
              value: 62,
              freshness: 'reported',
              source: 'replay-fixture',
              observedAt: REPLAY_FIXED_OBSERVED_AT,
              ageMs: 45_000,
              staleAfterMs: 300_000,
            },
            usedPct: {
              value: 38,
              freshness: 'reported',
              source: 'replay-fixture',
              observedAt: REPLAY_FIXED_OBSERVED_AT,
              ageMs: 45_000,
              staleAfterMs: 300_000,
            },
            resetsAt: {
              value: REPLAY_FIXED_RESET_AT,
              freshness: 'reported',
              source: 'replay-fixture',
              observedAt: REPLAY_FIXED_OBSERVED_AT,
              ageMs: 45_000,
              staleAfterMs: 300_000,
            },
          },
          {
            windowLabel: 'Weekly window',
            remaining: {
              value: null,
              freshness: 'unavailable',
              source: 'replay-fixture',
              observedAt: null,
              ageMs: null,
              staleAfterMs: null,
            },
            usedPct: {
              value: null,
              freshness: 'unavailable',
              source: 'replay-fixture',
              observedAt: null,
              ageMs: null,
              staleAfterMs: null,
            },
            resetsAt: {
              value: null,
              freshness: 'unavailable',
              source: 'replay-fixture',
              observedAt: null,
              ageMs: null,
              staleAfterMs: null,
            },
          },
        ],
      },
    ],
    spend: {
      confirmedUsd: {
        value: 0,
        freshness: 'reported',
        source: 'replay-fixture',
        observedAt: REPLAY_FIXED_OBSERVED_AT,
        ageMs: 0,
        staleAfterMs: 300_000,
      },
      reservedUsd: {
        value: 0,
        freshness: 'reported',
        source: 'replay-fixture',
        observedAt: REPLAY_FIXED_OBSERVED_AT,
        ageMs: 0,
        staleAfterMs: 300_000,
      },
    },
  };
}
