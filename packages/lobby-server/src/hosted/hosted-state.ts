// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import type { AgentSreState, DeliveryWorkflowRecord, PolicyTierSpec, SecurityLabReport, SkillRecord, SwarmBlackboardRecord, WorkspaceAllocation, WorkspaceArtifacts, WorkspaceAttempt, WorkspaceCleanup, WorkspaceState } from '@agent-os-protocol/protocol-core';
import type { IntegrationSecret, LobbyIntegration } from '../models.js';
import type { AgentWalletRecord } from './agent-wallets.js';

export interface HostedPolicy {
  workspaceEnabled: boolean;
  periodHours: number;
  modelPerRun: number;
  modelPerPeriod: number;
  computePerRun: number;
  computePerPeriod: number;
  concurrency: number;
  deadlineMs: number;
}

export interface HostedConnection {
  integration: LobbyIntegration;
  secret?: IntegrationSecret;
  hint?: string;
}

export interface Usage {
  reserved: number;
  actual?: number;
}

export interface HostedRun {
  id: string;
  kind: 'model' | 'workspace';
  taskId?: string;
  attempt?: WorkspaceAttempt;
  allocation?: WorkspaceAllocation;
  workspaceAgent?: 'started' | 'finished';
  state: WorkspaceState;
  cleanup: WorkspaceCleanup;
  started: number;
  deadline: number;
  usage: Usage[];
  artifacts?: WorkspaceArtifacts;
  failure?: string;
  parentWorkspaceId?: string;
  supervision?: {
    controller: string;
    viewers: string[];
    shareTests?: boolean;
    evidenceReview?: { id: string; status: 'pending' | 'approved' | 'rejected'; requestedBy: string; decidedBy?: string };
  };
}

export interface HostedLinkedWallet {
  id: string;
  ownerDid: string;
  family: 'concordium' | 'evm' | 'solana';
  chain: string;
  address: string;
  label: string;
  connector: string;
  assetSymbol: string;
  decimals: number;
  ownershipProof?: { message: string; signature: string; verifiedAt: string };
  linkedAt: string;
}

export interface HostedAgentWalletLock {
  sessionId: string;
  ownerDid: string;
  agentDid: string;
  agentSlug: string;
  agentName: string;
  chain: string;
  account: string;
  boundWallets: Array<{
    id?: string;
    family: 'concordium' | 'evm' | 'solana';
    chain: string;
    address: string;
    provider: string;
    assetSymbol: string;
    decimals: number;
    label?: string;
  }>;
  assetSymbol: string;
  decimals: number;
  maxPerPaymentRaw: string;
  maxPerDayRaw: string;
  autoApproveMaxRaw: string;
  allowedRecipients: string[];
  spentTodayRaw: string;
  revoked: boolean;
  frozen: boolean;
  issuedAt: string;
  revokedAt?: string;
}

export interface HostedPlanningSprint {
  id: string;
  name: string;
  status: 'planned' | 'in_progress' | 'needs_review' | 'complete';
  linked_thread_id?: string | null;
  target_date?: string | null;
  completion_evidence?: string | null;
}

export interface HostedPlanningPhase {
  id: string;
  name: string;
  description?: string;
  status: 'planned' | 'active' | 'complete';
  start_date?: string | null;
  target_date?: string | null;
  linked_thread_id?: string | null;
  completion_evidence?: string | null;
  sprints: HostedPlanningSprint[];
  created_at: string;
  updated_at: string;
  updated_by?: string;
}

export interface HostedPlanningState {
  phases: HostedPlanningPhase[];
  git_source_sha?: string | null;
  revision: number;
  updated_at: string;
}

export interface HostedMemoryEntry {
  id: string;
  title: string;
  content: string;
  scope: string; // 'workspace' | 'thread:<id>'
  tags: string[];
  pinned: boolean;
  provenance: 'manual' | 'retrospective' | 'repo-sync';
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: string;
}

export interface HostedWorkUnitClaim {
  task_id: string;
  agent_id: string;
  claimed_by: string;
  claimed_at: string;
  status: 'active' | 'released' | 'completed';
  reviewer_id?: string | null;
  reviewed_at?: string | null;
  completion_evidence?: string | null;
}

export interface HostedWorkflowDispatchRecord {
  dispatchId: string;
  workflowId: string;
  unitId: string;
  planRevision: number;
  taskId: string;
  threadId: string;
  executorId: string;
  transport: 'hosted-runner' | 'relay-ws';
  executionState: 'queued' | 'acknowledged' | 'running' | 'succeeded' | 'failed';
  hostedRunId?: string;
  expectedRepository?: string;
  expectedBranch?: string;
  executorWorkspace?: string;
  executorPermissionVerified: boolean;
  privateWorkflow: boolean;
  dispatchedAt: string;
  acknowledgedAt?: string;
  startedAt?: string;
  completedAt?: string;
  outputDigest?: string;
  summary?: string;
  error?: string;
}

export interface HostedAgentSrePolicyTiers {
  organization?: Omit<PolicyTierSpec, 'tier'>;
  workspace?: Omit<PolicyTierSpec, 'tier'>;
  threads?: Record<string, Omit<PolicyTierSpec, 'tier'>>;
}

export interface HostedShootoutRunRecord {
  runId: string;
  lobbyId: string;
  runStatus: 'completed' | 'partial' | 'unavailable' | 'blocked';
  title: string;
  prompt: string;
  repositoryName?: string;
  repoSha: string;
  repositoryVisibility: 'public' | 'private' | 'synthetic';
  publishAsPublicBenchmark: boolean;
  executionModesPresent: Array<'model-only' | 'full-harness'>;
  mixedExecutionModesWarning: boolean;
  contenders: Array<{
    contenderId: string;
    label: string;
    provider: string;
    model: string;
    executionMode: 'model-only' | 'full-harness';
    billingMode: 'local-free' | 'subscription-entitled' | 'metered-api';
    status: 'completed' | 'failed' | 'unavailable' | 'blocked' | 'budget-blocked';
    adoptable: boolean;
    passedCount: number;
    totalCount: number;
    passRate: number;
    elapsedMs: number;
    securityLabStatus: 'passed' | 'failed' | 'skipped-unconfigured';
    securityLabReportDigest?: string;
    costStatus: 'metered' | 'estimated' | 'unavailable';
    costAmountUsd: number | null;
    linesAdded: number;
    linesRemoved: number;
    filesChanged: number;
    patchDigestSha256: string | null;
    patchFiles?: Array<{ path: string; content: string }>;
    summary: string;
    error?: string;
  }>;
  recommendedContenderId: string | null;
  autoMerged: false;
  adopted: {
    contenderId: string;
    patchDigestSha256: string;
    targetBranch: string;
    baseRepoSha: string;
    adoptedCommitSha: string;
    reviewerId: string;
    adoptedAt: string;
  } | null;
  createdBy: string;
  createdAt: string;
}

export interface HostedHarnessMigrationBackup {
  backupId: string;
  createdAt: string;
  actor: string;
  sourceRepo: string;
  sourceRevisionSha: string;
  previewDigestSha256: string;
  createdSkillIds: string[];
  createdDraftIds: string[];
  createdMemoryIds: string[];
  createdMcpServerNames: string[];
  appliedDigests: Record<string, string>;
  rolledBackAt: string | null;
  rolledBackBy: string | null;
}

export interface HostedHarnessMigrationPendingMcp {
  name: string;
  sourcePath: string;
  transport: 'stdio' | 'http' | 'unknown';
  command?: string;
  args?: string[];
  url?: string;
  requiredEnvVarNames: string[];
  enabled: false;
  autoStart: false;
  reviewRequired: true;
  approvalStatus: 'pending-human-review';
  importedAt: string;
  sourceRevisionSha: string;
}

export interface HostedHarnessMigrationState {
  pendingMcpServers: HostedHarnessMigrationPendingMcp[];
  backups: HostedHarnessMigrationBackup[];
  lastPreviewDigestSha256: string | null;
  lastPreviewRepo: string | null;
  lastPreviewRevisionSha: string | null;
  lastPreviewAt: string | null;
}

export interface HostedState {
  rosterDrafts?: import('./roster-drafts.js').RosterDraft[];
  skills?: SkillRecord[];
  wallets?: AgentWalletRecord[];
  linkedExternalWallets?: HostedLinkedWallet[];
  agentWalletLocks?: HostedAgentWalletLock[];
  policy?: HostedPolicy;
  planning?: HostedPlanningState;
  workflows?: DeliveryWorkflowRecord[];
  workflowStateRevision?: number;
  workflowConsumedReceiptDigests?: string[];
  workflowTrustedSigners?: string[];
  workflowDispatches?: HostedWorkflowDispatchRecord[];
  memories?: HostedMemoryEntry[];
  workUnitClaims?: Record<string, HostedWorkUnitClaim>;
  swarmBlackboards?: Record<string, SwarmBlackboardRecord>;
  securityLabRuns?: SecurityLabReport[];
  agentSre?: AgentSreState;
  agentSrePolicyTiers?: HostedAgentSrePolicyTiers;
  shootoutRuns?: HostedShootoutRunRecord[];
  harnessMigration?: HostedHarnessMigrationState;
  runs: HostedRun[];
  connections: HostedConnection[];
  audit: { at: number; actor: string; action: string; subject?: string; target?: string; lessonIds?: string[] }[];
}

export function emptyHostedState(): HostedState {
  return { runs: [], connections: [], audit: [] };
}

export function terminal(run: HostedRun): boolean {
  return run.state === 'succeeded' || run.state === 'failed' || run.state === 'cancelled';
}
