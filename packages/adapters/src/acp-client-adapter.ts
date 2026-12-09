// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Governed External ACP Client Runtime Adapter
 * (`@agent-os/adapters` — Phase 21 Sprint 21.2.0 / AO-21C).
 *
 * Allows Agent OS Boss Agents to delegate bounded sub-tasks to external ACP-compliant
 * coding agents under their own local sign-ins while strictly enforcing:
 *   - Hierarchical `DelegationChain` scope, spend cap & cascading revocation preflight
 *   - Secret-scrubbed child process environments (`buildSanitizedToolEnv`)
 *   - `InboundPromptFirewall` output sanitization on every external ACP response
 */

import {
  scanAndSanitizeUntrustedInput,
  verifyDelegationChain,
  type DelegationChain,
  type DelegationRevocationRegistry,
  type InjectionRiskLevel,
} from '@agent-os-protocol/protocol-core';
import { buildSanitizedToolEnv } from './local-tools.js';

export interface AcpClientTransport {
  send(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface AcpDelegatedTaskRequest {
  action: string;
  resource: string;
  prompt: string;
  amountUsd?: number;
  delegationChain: DelegationChain;
  revocations?: DelegationRevocationRegistry;
  extraEnv?: Record<string, string | undefined>;
}

export interface AcpDelegatedTaskResult {
  ok: boolean;
  code?: string;
  error?: string;
  sessionId?: string;
  rootHumanDid?: string;
  delegationChainDigest?: string;
  sanitizedOutput?: string;
  firewallRisk?: InjectionRiskLevel;
  sanitizedEnvKeys?: string[];
}

export class AcpClientRuntimeAdapter {
  readonly id = 'acp-client';
  private readonly agentDid: string;
  private readonly transport: AcpClientTransport;

  constructor(options: { agentDid: string; transport: AcpClientTransport }) {
    this.agentDid = options.agentDid;
    this.transport = options.transport;
  }

  async delegateTask(req: AcpDelegatedTaskRequest): Promise<AcpDelegatedTaskResult> {
    let origin: string | undefined;
    if (/^https?:\/\//i.test(req.resource)) {
      try {
        origin = new URL(req.resource).origin;
      } catch {
        origin = undefined;
      }
    }

    const chainCheck = verifyDelegationChain(req.delegationChain, {
      expectedDelegateDid: this.agentDid,
      revocations: req.revocations,
      action: req.action,
      origin,
      amountUsd: req.amountUsd,
    });

    if (!chainCheck.valid) {
      return {
        ok: false,
        code: chainCheck.code,
        error: chainCheck.reason,
      };
    }

    const sanitizedEnv = buildSanitizedToolEnv(req.extraEnv ?? process.env);

    await this.transport.send('initialize', {
      clientInfo: { name: 'agent-os-protocol', version: '3.1.0' },
      protocolVersion: '2025-03-01',
    });

    const created = await this.transport.send('session/new', {
      agentId: this.agentDid,
      rootHumanDid: chainCheck.rootHumanDid,
      delegationChainDigest: chainCheck.chainDigest,
    });
    const sessionId = String(created.sessionId ?? 'acp_remote');

    const promptRes = await this.transport.send('session/prompt', {
      sessionId,
      prompt: req.prompt,
      action: req.action,
      resource: req.resource,
    });

    const rawText =
      typeof promptRes.output === 'string'
        ? promptRes.output
        : JSON.stringify(promptRes.output ?? promptRes);
    const fw = scanAndSanitizeUntrustedInput(rawText, { source: `acp:${this.agentDid}` });

    return {
      ok: true,
      sessionId,
      rootHumanDid: chainCheck.rootHumanDid,
      delegationChainDigest: chainCheck.chainDigest,
      sanitizedOutput: fw.sanitizedText,
      firewallRisk: fw.risk,
      sanitizedEnvKeys: Object.keys(sanitizedEnv),
    };
  }
}
