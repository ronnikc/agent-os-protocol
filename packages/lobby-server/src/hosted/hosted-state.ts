// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import type { SkillRecord, WorkspaceAllocation, WorkspaceArtifacts, WorkspaceAttempt, WorkspaceCleanup, WorkspaceState } from '@agent-os-protocol/protocol-core';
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

export interface HostedState {
  rosterDrafts?: import('./roster-drafts.js').RosterDraft[];
  skills?: SkillRecord[];
  wallets?: AgentWalletRecord[];
  policy?: HostedPolicy;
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
