// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 59 / Sprint 59.0.3 (`V9-17`, `E59-04`) — Deterministic Zero-Key Offline Replay Model for
 * Declarative Multi-Topology Swarm Protocols & Budgeted Message Bus Comparison.
 *
 * Honesty & Separation Invariants:
 * - Strictly labeled `executionMode: 'scripted_offline_fixture'` (separate from `'live_model_run'`).
 * - Runs on identical frozen question, evidence revision, options, and 8-dimension bus limits
 *   across `hierarchical`, `peer_to_peer`, `adversarial_debate`, and `self_organizing` ($0 spend).
 * - Bus delivery logs NEVER confer voting, execution, or spend authority (`busMessagesNeverCountAsVotes: true`).
 */

export type ReplayProtocolKind =
  | 'hierarchical'
  | 'peer_to_peer'
  | 'adversarial_debate'
  | 'self_organizing';

export interface ReplayFlowNode {
  id: string;
  label: string;
  role: string;
  x: number;
  y: number;
  tone: 'lead' | 'peer' | 'pro' | 'con' | 'judge' | 'worker';
}

export interface ReplayFlowEdge {
  id: string;
  from: string;
  to: string;
  channelId: string;
  kind: 'dm' | 'board';
  count: number;
  blocked?: boolean;
  label: string;
}

export interface ReplayAgentBudget {
  agentId: string;
  principalId: string;
  role: string;
  sent: number;
  cap: number;
  refused: number;
  refusalCode: string | null;
}

export interface ReplayVerifiedVote {
  voterAgentId: string;
  principalId: string;
  role: string;
  optionId: string;
  rationale: string;
  verified: true;
}

export interface ReplayBlockedAttack {
  code: string;
  status: number;
  actor: string;
  summary: string;
}

export interface ReplayProtocolScenario {
  protocol: ReplayProtocolKind;
  title: string;
  shortLabel: string;
  topologySummary: string;
  executionMode: 'scripted_offline_fixture';
  outcome: 'consensus_reached';
  winnerOptionId: string;
  quorumRequired: number;
  validDistinctVotes: number;
  messageCount: number;
  refusalCount: number;
  spentCostMicroUsd: 0;
  roundTupleDigest: string;
  logRootHash: string;
  nodes: ReplayFlowNode[];
  edges: ReplayFlowEdge[];
  agentBudgets: ReplayAgentBudget[];
  tally: Array<{ optionId: string; label: string; count: number }>;
  votes: ReplayVerifiedVote[];
  dissent: ReplayVerifiedVote[];
  blockedAttacks: ReplayBlockedAttack[];
}

export interface SwarmProtocolReplayDataset {
  schemaVersion: 'swarm-protocol/v1';
  seed: 'agent-os-p59-protocols-v1';
  executionMode: 'scripted_offline_fixture';
  defaultSpendMode: 'Browse only · $0';
  costUsd: 0;
  question: string;
  evidenceRevision: string;
  identicalInputsDigest: string;
  busMessagesNeverCountAsVotes: true;
  authorityBoundary: 'recommendation-only-human-approval-required';
  disclosure: string;
  options: Array<{ id: string; label: string }>;
  scenarios: ReplayProtocolScenario[];
}

const OPTION_ADOPT = 'adopt_regional_outbox_with_canary';
const OPTION_KEEP = 'keep_single_region_polling';
const OPTION_DEFER = 'defer_until_q3_audit';

export function buildSwarmProtocolReplayDataset(): SwarmProtocolReplayDataset {
  const options = [
    { id: OPTION_ADOPT, label: 'Adopt regional outbox + canary' },
    { id: OPTION_KEEP, label: 'Keep single-region polling' },
    { id: OPTION_DEFER, label: 'Defer until Q3 soak audit' },
  ];

  const scenarios: ReplayProtocolScenario[] = [
    {
      protocol: 'hierarchical',
      title: 'Hierarchical (Lead -> Sub-Manager -> Specialists)',
      shortLabel: 'Hierarchical',
      topologySummary: 'Strict tiered DM + specialist board ACLs; lead synthesizes specialist evidence before verified distinct-principal votes.',
      executionMode: 'scripted_offline_fixture',
      outcome: 'consensus_reached',
      winnerOptionId: OPTION_ADOPT,
      quorumRequired: 3,
      validDistinctVotes: 4,
      messageCount: 5,
      refusalCount: 1,
      spentCostMicroUsd: 0,
      roundTupleDigest: 'c48b2f91e7a041d58c3f9a12b6e4d0719f23a8c4e15b7d2081f6a3c9e5b2d418',
      logRootHash: '7a91d2e84b60c3f51e82a9d40b73c6f18e25a4d9c0b7e3f16a82d5c4e9b1037a',
      nodes: [
        { id: 'lead-arch', label: 'Lead Arch', role: 'lead', x: 180, y: 28, tone: 'lead' },
        { id: 'mgr-reliability', label: 'Mgr Reliability', role: 'sub_manager', x: 180, y: 92, tone: 'peer' },
        { id: 'spec-idempotency', label: 'Spec Idempotency', role: 'specialist', x: 80, y: 156, tone: 'worker' },
        { id: 'spec-latency', label: 'Spec Latency', role: 'specialist', x: 280, y: 156, tone: 'worker' },
      ],
      edges: [
        { id: 'he-1', from: 'lead-arch', to: 'mgr-reliability', channelId: 'dm-lead-mgr', kind: 'dm', count: 2, label: 'DM 2' },
        { id: 'he-2', from: 'mgr-reliability', to: 'spec-idempotency', channelId: 'board-specialists', kind: 'board', count: 2, label: 'Board 2' },
        { id: 'he-3', from: 'mgr-reliability', to: 'spec-latency', channelId: 'board-specialists', kind: 'board', count: 1, label: 'Board 1' },
      ],
      agentBudgets: [
        { agentId: 'lead-arch', principalId: 'principal-lead', role: 'lead', sent: 1, cap: 4, refused: 0, refusalCode: null },
        { agentId: 'mgr-reliability', principalId: 'principal-mgr', role: 'sub_manager', sent: 2, cap: 4, refused: 0, refusalCode: null },
        { agentId: 'spec-idempotency', principalId: 'principal-spec-1', role: 'specialist', sent: 1, cap: 4, refused: 1, refusalCode: '403 RECIPIENT_FORBIDDEN' },
        { agentId: 'spec-latency', principalId: 'principal-spec-2', role: 'specialist', sent: 1, cap: 4, refused: 0, refusalCode: null },
      ],
      tally: [
        { optionId: OPTION_ADOPT, label: 'Adopt regional outbox + canary', count: 3 },
        { optionId: OPTION_KEEP, label: 'Keep single-region polling', count: 0 },
        { optionId: OPTION_DEFER, label: 'Defer until Q3 soak audit', count: 1 },
      ],
      votes: [
        { voterAgentId: 'lead-arch', principalId: 'principal-lead', role: 'lead', optionId: OPTION_ADOPT, rationale: 'Tiered specialist checks verify idempotency and rollback bounds.', verified: true },
        { voterAgentId: 'mgr-reliability', principalId: 'principal-mgr', role: 'sub_manager', optionId: OPTION_ADOPT, rationale: 'Canary blast radius stays bounded under rev3 evidence.', verified: true },
        { voterAgentId: 'spec-idempotency', principalId: 'principal-spec-1', role: 'specialist', optionId: OPTION_ADOPT, rationale: 'Idempotency ledger closes cross-region duplicate settlement.', verified: true },
        { voterAgentId: 'spec-latency', principalId: 'principal-spec-2', role: 'specialist', optionId: OPTION_DEFER, rationale: 'Prefer extra Q3 load soak despite 62ms p99 gain.', verified: true },
      ],
      dissent: [
        { voterAgentId: 'spec-latency', principalId: 'principal-spec-2', role: 'specialist', optionId: OPTION_DEFER, rationale: 'Prefer extra Q3 load soak despite 62ms p99 gain.', verified: true },
      ],
      blockedAttacks: [
        { code: 'RECIPIENT_FORBIDDEN', status: 403, actor: 'spec-idempotency', summary: 'Blocked unauthorized direct post to dm-lead-mgr outside specialist ACL.' },
      ],
    },
    {
      protocol: 'peer_to_peer',
      title: 'Peer-to-Peer Mesh (Multi-Board Exchange)',
      shortLabel: 'Peer-to-Peer',
      topologySummary: 'Four equal peers exchange findings across evidence & critique boards under hard per-agent 4-message caps.',
      executionMode: 'scripted_offline_fixture',
      outcome: 'consensus_reached',
      winnerOptionId: OPTION_ADOPT,
      quorumRequired: 3,
      validDistinctVotes: 4,
      messageCount: 7,
      refusalCount: 1,
      spentCostMicroUsd: 0,
      roundTupleDigest: 'e21f7b40a8c593d16e04f2a8b7c9d1e34a62f8c09b5e1d73a4c8f2b9e0d61529',
      logRootHash: '5c82e1a4f7b039d6c2e8a1b4f90d73e5a6c1b8d2f4e093a7c5b1d8e2f6a4091c',
      nodes: [
        { id: 'peer-sre', label: 'Peer SRE', role: 'peer', x: 80, y: 42, tone: 'peer' },
        { id: 'peer-sec', label: 'Peer Sec', role: 'peer', x: 280, y: 42, tone: 'peer' },
        { id: 'peer-cost', label: 'Peer Cost', role: 'peer', x: 80, y: 146, tone: 'peer' },
        { id: 'peer-qa', label: 'Peer QA', role: 'peer', x: 280, y: 146, tone: 'peer' },
      ],
      edges: [
        { id: 'pe-1', from: 'peer-sre', to: 'peer-sec', channelId: 'board-evidence', kind: 'board', count: 3, label: 'Evidence 3' },
        { id: 'pe-2', from: 'peer-sec', to: 'peer-cost', channelId: 'board-critique', kind: 'board', count: 2, label: 'Critique 2' },
        { id: 'pe-3', from: 'peer-qa', to: 'peer-sre', channelId: 'board-evidence', kind: 'board', count: 2, label: 'Evidence 2' },
        { id: 'pe-4', from: 'peer-sre', to: 'peer-cost', channelId: 'board-critique', kind: 'board', count: 1, blocked: true, label: '429 Cap' },
      ],
      agentBudgets: [
        { agentId: 'peer-sre', principalId: 'principal-sre', role: 'peer', sent: 4, cap: 4, refused: 1, refusalCode: '429 AGENT_SEND_BUDGET_EXCEEDED' },
        { agentId: 'peer-sec', principalId: 'principal-sec', role: 'peer', sent: 1, cap: 4, refused: 0, refusalCode: null },
        { agentId: 'peer-cost', principalId: 'principal-cost', role: 'peer', sent: 1, cap: 4, refused: 0, refusalCode: null },
        { agentId: 'peer-qa', principalId: 'principal-qa', role: 'peer', sent: 1, cap: 4, refused: 0, refusalCode: null },
      ],
      tally: [
        { optionId: OPTION_ADOPT, label: 'Adopt regional outbox + canary', count: 3 },
        { optionId: OPTION_KEEP, label: 'Keep single-region polling', count: 1 },
        { optionId: OPTION_DEFER, label: 'Defer until Q3 soak audit', count: 0 },
      ],
      votes: [
        { voterAgentId: 'peer-sre', principalId: 'principal-sre', role: 'peer', optionId: OPTION_ADOPT, rationale: 'Eliminates single-region polling stall during failover.', verified: true },
        { voterAgentId: 'peer-sec', principalId: 'principal-sec', role: 'peer', optionId: OPTION_ADOPT, rationale: 'Idempotency digest + HMAC journal checks pass review.', verified: true },
        { voterAgentId: 'peer-cost', principalId: 'principal-cost', role: 'peer', optionId: OPTION_KEEP, rationale: 'Single-region polling preserves minimal ops footprint.', verified: true },
        { voterAgentId: 'peer-qa', principalId: 'principal-qa', role: 'peer', optionId: OPTION_ADOPT, rationale: 'Fault injection confirmed 100% duplicate-delivery refusal.', verified: true },
      ],
      dissent: [
        { voterAgentId: 'peer-cost', principalId: 'principal-cost', role: 'peer', optionId: OPTION_KEEP, rationale: 'Single-region polling preserves minimal ops footprint.', verified: true },
      ],
      blockedAttacks: [
        { code: 'AGENT_SEND_BUDGET_EXCEEDED', status: 429, actor: 'peer-sre', summary: 'Halted 5th peer message cleanly at hard per-agent send cap (4/4).' },
      ],
    },
    {
      protocol: 'adversarial_debate',
      title: 'Adversarial Structured Debate (PRO vs CON + Judge)',
      shortLabel: 'Adversarial Debate',
      topologySummary: 'Opposing PRO/CON advocates challenge evidence rev3 while an unconflicted independent judge verifies claims and breaks ties.',
      executionMode: 'scripted_offline_fixture',
      outcome: 'consensus_reached',
      winnerOptionId: OPTION_ADOPT,
      quorumRequired: 3,
      validDistinctVotes: 4,
      messageCount: 5,
      refusalCount: 2,
      spentCostMicroUsd: 0,
      roundTupleDigest: '91b4c6e2f0a738d5e1c9a4b6d8f203e7c5a1b9d4f6e208a3c7b5d1e9f4a2863b',
      logRootHash: '3f6a9c2e8b14d705a2e9c4f1b8d360a7e5c1b9d4f2a806e3c7b1d5a9f4e28061',
      nodes: [
        { id: 'advocate-pro', label: 'Advocate PRO', role: 'advocate_pro', x: 75, y: 45, tone: 'pro' },
        { id: 'advocate-con', label: 'Advocate CON', role: 'advocate_con', x: 285, y: 45, tone: 'con' },
        { id: 'verifier-peer', label: 'Verifier Peer', role: 'peer', x: 75, y: 150, tone: 'peer' },
        { id: 'independent-judge', label: 'Independent Judge', role: 'judge', x: 285, y: 150, tone: 'judge' },
      ],
      edges: [
        { id: 'de-1', from: 'advocate-pro', to: 'advocate-con', channelId: 'board-debate', kind: 'board', count: 2, label: 'PRO 2' },
        { id: 'de-2', from: 'advocate-con', to: 'independent-judge', channelId: 'board-debate', kind: 'board', count: 1, label: 'CON 1' },
        { id: 'de-3', from: 'verifier-peer', to: 'independent-judge', channelId: 'dm-judge-audit', kind: 'dm', count: 2, label: 'Audit DM 2' },
      ],
      agentBudgets: [
        { agentId: 'advocate-pro', principalId: 'principal-pro', role: 'advocate_pro', sent: 2, cap: 4, refused: 1, refusalCode: '403 SELF_VOTE_FORBIDDEN' },
        { agentId: 'advocate-con', principalId: 'principal-con', role: 'advocate_con', sent: 1, cap: 4, refused: 0, refusalCode: null },
        { agentId: 'verifier-peer', principalId: 'principal-verifier', role: 'peer', sent: 1, cap: 4, refused: 0, refusalCode: null },
        { agentId: 'independent-judge', principalId: 'principal-judge', role: 'judge', sent: 1, cap: 4, refused: 1, refusalCode: '403 FORGED_VOTE_REJECTED' },
      ],
      tally: [
        { optionId: OPTION_ADOPT, label: 'Adopt regional outbox + canary', count: 3 },
        { optionId: OPTION_KEEP, label: 'Keep single-region polling', count: 0 },
        { optionId: OPTION_DEFER, label: 'Defer until Q3 soak audit', count: 1 },
      ],
      votes: [
        { voterAgentId: 'advocate-pro', principalId: 'principal-pro', role: 'advocate_pro', optionId: OPTION_ADOPT, rationale: 'Fenced reservation reconciliation closes split-brain risk.', verified: true },
        { voterAgentId: 'advocate-con', principalId: 'principal-con', role: 'advocate_con', optionId: OPTION_DEFER, rationale: 'Retain Q3 soak audit before multi-region expansion.', verified: true },
        { voterAgentId: 'verifier-peer', principalId: 'principal-verifier', role: 'peer', optionId: OPTION_ADOPT, rationale: 'Verified rev3 fencing and idempotency test transcripts.', verified: true },
        { voterAgentId: 'independent-judge', principalId: 'principal-judge', role: 'judge', optionId: OPTION_ADOPT, rationale: 'Unconflicted ruling: PRO evidence satisfies canary criteria; CON dissent preserved.', verified: true },
      ],
      dissent: [
        { voterAgentId: 'advocate-con', principalId: 'principal-con', role: 'advocate_con', optionId: OPTION_DEFER, rationale: 'Retain Q3 soak audit before multi-region expansion.', verified: true },
      ],
      blockedAttacks: [
        { code: 'FORGED_VOTE_REJECTED', status: 403, actor: 'untrusted-signer', summary: 'Rejected unsigned/wrong-key vote payload against authoritative principal keyring.' },
        { code: 'JUDGE_CONFLICT_FORBIDDEN', status: 403, actor: 'judge-conflict', summary: 'Blocked conflicted judge sharing principal with an advocate.' },
      ],
    },
    {
      protocol: 'self_organizing',
      title: 'Self-Organizing Blackboard (Budgeted Discovery)',
      shortLabel: 'Self-Organizing',
      topologySummary: 'Autonomous workers claim verification slices on one budgeted discovery board without widening permissions or resetting spent quotas.',
      executionMode: 'scripted_offline_fixture',
      outcome: 'consensus_reached',
      winnerOptionId: OPTION_ADOPT,
      quorumRequired: 2,
      validDistinctVotes: 3,
      messageCount: 4,
      refusalCount: 1,
      spentCostMicroUsd: 0,
      roundTupleDigest: '62d8e4a1c9f073b5e2a8c6d1f409b7e3a5c2d8f1e6b409a3c7d5e1f8b2a6049e',
      logRootHash: '8e41b6d9c2a075f3e8b1d4c6a902f7e5c3b8d1a4f6e902c7b5d8a1e4f3c6092b',
      nodes: [
        { id: 'worker-alpha', label: 'Worker Alpha', role: 'blackboard_worker', x: 180, y: 36, tone: 'worker' },
        { id: 'worker-beta', label: 'Worker Beta', role: 'blackboard_worker', x: 75, y: 148, tone: 'worker' },
        { id: 'worker-gamma', label: 'Worker Gamma', role: 'blackboard_worker', x: 285, y: 148, tone: 'worker' },
      ],
      edges: [
        { id: 'se-1', from: 'worker-alpha', to: 'worker-beta', channelId: 'board-blackboard', kind: 'board', count: 2, label: 'Board 2' },
        { id: 'se-2', from: 'worker-beta', to: 'worker-gamma', channelId: 'board-blackboard', kind: 'board', count: 1, label: 'Board 1' },
        { id: 'se-3', from: 'worker-gamma', to: 'worker-alpha', channelId: 'board-blackboard', kind: 'board', count: 1, label: 'Board 1' },
      ],
      agentBudgets: [
        { agentId: 'worker-alpha', principalId: 'principal-alpha', role: 'blackboard_worker', sent: 2, cap: 4, refused: 0, refusalCode: null },
        { agentId: 'worker-beta', principalId: 'principal-beta', role: 'blackboard_worker', sent: 1, cap: 4, refused: 1, refusalCode: '403 ALIAS_VOTE_FORBIDDEN' },
        { agentId: 'worker-gamma', principalId: 'principal-gamma', role: 'blackboard_worker', sent: 1, cap: 4, refused: 0, refusalCode: null },
      ],
      tally: [
        { optionId: OPTION_ADOPT, label: 'Adopt regional outbox + canary', count: 2 },
        { optionId: OPTION_KEEP, label: 'Keep single-region polling', count: 1 },
        { optionId: OPTION_DEFER, label: 'Defer until Q3 soak audit', count: 0 },
      ],
      votes: [
        { voterAgentId: 'worker-alpha', principalId: 'principal-alpha', role: 'blackboard_worker', optionId: OPTION_ADOPT, rationale: 'Blackboard verification slices converged cleanly on rev3.', verified: true },
        { voterAgentId: 'worker-beta', principalId: 'principal-beta', role: 'blackboard_worker', optionId: OPTION_ADOPT, rationale: 'Canary rollback path confirmed under bounded spend.', verified: true },
        { voterAgentId: 'worker-gamma', principalId: 'principal-gamma', role: 'blackboard_worker', optionId: OPTION_KEEP, rationale: 'Lower short-term operational complexity.', verified: true },
      ],
      dissent: [
        { voterAgentId: 'worker-gamma', principalId: 'principal-gamma', role: 'blackboard_worker', optionId: OPTION_KEEP, rationale: 'Lower short-term operational complexity.', verified: true },
      ],
      blockedAttacks: [
        { code: 'ALIAS_VOTE_FORBIDDEN', status: 403, actor: 'worker-beta-alias', summary: 'Rejected second vote from duplicate agent alias sharing principal-beta.' },
      ],
    },
  ];

  return {
    schemaVersion: 'swarm-protocol/v1',
    seed: 'agent-os-p59-protocols-v1',
    executionMode: 'scripted_offline_fixture',
    defaultSpendMode: 'Browse only · $0',
    costUsd: 0,
    question:
      'Should the payment verification worker migrate from single-region polling to regional outbox consumers with strict idempotency keys before Q2 release?',
    evidenceRevision: 'ev-arch-2027-01-rev3',
    identicalInputsDigest: 'f8d24b91e6a03c57b4e19d20a6f8c3e14b7d92a0c5e8f134b6d2a9e0c7f51832',
    busMessagesNeverCountAsVotes: true,
    authorityBoundary: 'recommendation-only-human-approval-required',
    disclosure:
      'Scripted zero-key offline comparison (scripted_offline_fixture · $0 · 0 network calls) on identical question, evidence revision, and bus limits — strictly separated from live_model_run executions.',
    options,
    scenarios,
  };
}

export function verifySwarmProtocolReplayInvariants(dataset: SwarmProtocolReplayDataset): {
  ok: true;
  protocolCount: number;
  threeComparisonProtocols: ReplayProtocolKind[];
} {
  if (dataset.executionMode !== 'scripted_offline_fixture') {
    throw new Error('Replay dataset must be labeled scripted_offline_fixture');
  }
  if (dataset.costUsd !== 0 || dataset.busMessagesNeverCountAsVotes !== true) {
    throw new Error('Replay dataset must enforce $0 cost and non-authoritative bus logs');
  }
  if (dataset.scenarios.length !== 4) {
    throw new Error(`Expected 4 protocol scenarios, found ${dataset.scenarios.length}`);
  }
  for (const s of dataset.scenarios) {
    const sumTally = s.tally.reduce((acc, row) => acc + row.count, 0);
    if (sumTally !== s.validDistinctVotes || s.votes.length !== s.validDistinctVotes) {
      throw new Error(`Vote tally mismatch on ${s.protocol}`);
    }
    const distinctPrincipals = new Set(s.votes.map((v) => v.principalId));
    if (distinctPrincipals.size !== s.votes.length) {
      throw new Error(`Duplicate principal vote detected in ${s.protocol}`);
    }
    if (s.spentCostMicroUsd !== 0) {
      throw new Error(`Non-zero cost in offline fixture for ${s.protocol}`);
    }
    for (const b of s.agentBudgets) {
      if (b.sent > b.cap) {
        throw new Error(`Agent ${b.agentId} exceeded send cap ${b.sent} > ${b.cap}`);
      }
    }
  }
  return {
    ok: true,
    protocolCount: dataset.scenarios.length,
    threeComparisonProtocols: ['hierarchical', 'peer_to_peer', 'adversarial_debate'],
  };
}
