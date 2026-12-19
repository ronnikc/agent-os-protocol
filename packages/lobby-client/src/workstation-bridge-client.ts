// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Cross-Machine Workstation Bridge Client (`@agent-os-protocol/lobby-client` — Phase 14 / AO-14B).
 *
 * Connects a local Desktop workstation to a shared Remote Swarm Lobby while enforcing
 * zero-secret isolation (only non-secret capability descriptors leave the laptop).
 */

import type { GovernanceAuditBundle, VerificationVerdict } from '@agent-os-protocol/protocol-core';

export interface WorkstationBridgeClientOptions {
  baseUrl: string;
  lobbyId: string;
  bearerToken: string;
  fetchFn?: typeof fetch;
}

export interface BridgeRegistrationInput {
  node_id?: string;
  display_name: string;
  platform?: 'windows' | 'macos' | 'linux' | 'unknown';
  local_models?: string[];
  room_ids?: string[];
  read_only?: boolean;
}

export class WorkstationBridgeClient {
  private readonly baseUrl: string;
  private readonly lobbyId: string;
  private readonly bearerToken: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: WorkstationBridgeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.lobbyId = options.lobbyId;
    this.bearerToken = options.bearerToken;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async request<T>(method: string, suffix: string, body?: unknown): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.bearerToken}`,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.fetchFn(
      `${this.baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(this.lobbyId)}${suffix}`,
      {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
    );
    const text = await res.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data };
  }

  registerWorkstation(input: BridgeRegistrationInput) {
    return this.request<any>('POST', '/bridges/register', input);
  }

  listWorkstations() {
    return this.request<any>('GET', '/bridges');
  }

  proposeHandoff(
    targetNodeId: string,
    input: {
      title: string;
      description?: string;
      room_id?: string;
      target_files?: string[];
      require_verifier?: boolean;
      execute_immediately?: boolean;
    },
  ) {
    return this.request<any>('POST', `/bridges/${encodeURIComponent(targetNodeId)}/proposals`, input);
  }

  listProposals(targetNodeId: string) {
    return this.request<any>('GET', `/bridges/${encodeURIComponent(targetNodeId)}/proposals`);
  }

  decideProposalLocally(
    targetNodeId: string,
    proposalId: string,
    input: { decision: 'approve' | 'reject'; notes?: string; verifier_verdict?: VerificationVerdict },
  ) {
    return this.request<any>(
      'POST',
      `/bridges/${encodeURIComponent(targetNodeId)}/proposals/${encodeURIComponent(proposalId)}/local-approve`,
      input,
    );
  }

  /** The workstation owner reports the outcome of an approved proposal (feeds the lobby Task DAG). */
  completeProposalLocally(
    targetNodeId: string,
    proposalId: string,
    input: { outcome: 'completed' | 'failed'; result?: string; notes?: string },
  ) {
    return this.request<any>(
      'POST',
      `/bridges/${encodeURIComponent(targetNodeId)}/proposals/${encodeURIComponent(proposalId)}/complete`,
      input,
    );
  }

  acquireFileLease(input: { agent_id: string; task_id: string; scopes: string[]; ttl_ms?: number }) {
    return this.request<any>('POST', '/team/leases/acquire', input);
  }

  releaseFileLease(leaseId: string) {
    return this.request<any>('POST', '/team/leases/release', { lease_id: leaseId });
  }

  listFileLeases() {
    return this.request<any>('GET', '/team/leases');
  }

  createBlackboard(input: {
    goal_id?: string;
    title: string;
    plan_steps?: string[];
    constraints?: string[];
    decisions?: string[];
  }) {
    return this.request<any>('POST', '/team/blackboards', input);
  }

  updateBlackboard(
    goalId: string,
    input: {
      expected_revision: number;
      patch: {
        title?: string;
        planSteps?: string[];
        constraints?: string[];
        decisions?: string[];
      };
    },
  ) {
    return this.request<any>('PATCH', `/team/blackboards/${encodeURIComponent(goalId)}`, input);
  }

  exportOrgAuditBundle() {
    return this.request<{ ok: boolean; bundle: GovernanceAuditBundle }>('GET', '/org/audit-export');
  }
}
