// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * `@agent-os-protocol/governance-bridge` — Universal External Agent Governance Bridge
 * (Phase 17 Sprint 17.1.0 / AO-17B, 5th Public Standalone SDK).
 *
 * Lets any external agent framework (LangGraph, CrewAI, AutoGen, Vercel AI SDK,
 * OpenAI Agents SDK, Claude Agent SDK) drop in Agent OS Protocol's:
 *  - Non-custodial `DecisionReceipt` approval gating (`requireApproval`, `wrapGovernedTool`)
 *  - Independent `TaskVerifierContract` deliverable checks (`verifyDeliverable`)
 *  - Pluggable x402 payment preflight & authorization (`authorizeX402Payment`)
 *  - Tamper-evident `.agent-os-audit.json` & EU AI Act / ISO 27001 / SOC 2 Compliance Packs
 */

import { randomUUID } from 'node:crypto';
import {
  computeRequestTermsDigest,
  ExecutionGovernancePipeline,
  runTaskVerifier,
  verifyDecisionReceipt,
  type CapabilityRefusalRecord,
  type ComplianceEvidencePack,
  type ComplianceFramework,
  type DecisionReceipt,
  type ExecutionInvocation,
  type ExecutionPipelineResult,
  type GovernanceAuditBundle,
  type TaskVerifierContract,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import {
  resolveFacilitatorSelection,
  type FacilitatorPresetId,
  type ResolvedFacilitatorSelection,
} from '@agent-os-protocol/concordium-commerce';

export interface GovernanceBridgeConfig {
  organizationId: string;
  lobbyId: string;
  agentId: string;
  workspaceName?: string;
  /** Optional local Panel or Remote Lobby base URL for remote approval requests. */
  lobbyUrl?: string;
  /** Default x402 facilitator selection (`self-hosted` default, or opt-in community preset / HTTPS URL). */
  facilitatorPreset?: FacilitatorPresetId | string;
  /** Optional per-action USD spending cap enforced fail-closed before payment authorization. */
  maxSpendUsd?: number;
  /** Optional shared `ExecutionGovernancePipeline` unifying evidence across local tools, background agents, and bridge callers. */
  pipeline?: ExecutionGovernancePipeline;
}

export interface ApprovalGateRequest {
  requestId?: string;
  title: string;
  category?: string;
  terms: Record<string, unknown>;
  /** Verified cryptographic DecisionReceipt (Passkey ES256, Ed25519, or Concordium). */
  decisionReceipt?: DecisionReceipt;
}

export type ApprovalGateResult =
  | { ok: true; requestId: string; termsDigest: string; receipt: DecisionReceipt }
  | {
      ok: false;
      code: 'APPROVAL_REQUIRED' | 'TERMS_DIGEST_MISMATCH' | 'INVALID_DECISION_RECEIPT' | 'DECISION_DENIED';
      requestId: string;
      termsDigest: string;
      error: string;
      refusal: CapabilityRefusalRecord;
    };

export interface X402AuthorizationRequest {
  resource: string;
  amountUsd: number;
  asset: string;
  payTo: string;
  network: 'ccd:mainnet' | 'ccd:testnet';
  facilitatorOverride?: FacilitatorPresetId | string;
  decisionReceipt?: DecisionReceipt;
}

export type X402AuthorizationResult =
  | {
      ok: true;
      termsDigest: string;
      decisionReceiptDigest: string;
      facilitator: ResolvedFacilitatorSelection;
      memoHint: string;
    }
  | {
      ok: false;
      code: 'SPEND_CAP_EXCEEDED' | 'INVALID_FACILITATOR' | 'APPROVAL_REQUIRED' | 'INVALID_DECISION_RECEIPT' | 'TERMS_DIGEST_MISMATCH';
      error: string;
      refusal: CapabilityRefusalRecord;
    };

export class AgentOsGovernanceBridge {
  readonly organizationId: string;
  readonly lobbyId: string;
  readonly agentId: string;
  readonly workspaceName: string;
  readonly lobbyUrl?: string;
  readonly facilitatorPreset: string;
  readonly maxSpendUsd: number;

  private readonly pipeline: ExecutionGovernancePipeline;

  constructor(config: GovernanceBridgeConfig) {
    this.organizationId = config.organizationId.trim();
    this.lobbyId = config.lobbyId.trim();
    this.agentId = config.agentId.trim();
    this.workspaceName = config.workspaceName?.trim() || `${this.organizationId}-workspace`;
    this.lobbyUrl = config.lobbyUrl?.trim() || undefined;
    this.facilitatorPreset = config.facilitatorPreset?.trim() || 'self-hosted';
    this.maxSpendUsd = typeof config.maxSpendUsd === 'number' ? config.maxSpendUsd : 100;
    this.pipeline =
      config.pipeline ??
      new ExecutionGovernancePipeline({
        organizationId: this.organizationId,
        lobbyId: this.lobbyId,
        agentId: this.agentId,
        workspaceName: this.workspaceName,
      });
  }

  getPipeline(): ExecutionGovernancePipeline {
    return this.pipeline;
  }

  async executeGoverned<TResult>(
    invocation: Omit<ExecutionInvocation<TResult>, 'callerKind'> & {
      callerKind?: ExecutionInvocation<TResult>['callerKind'];
    },
  ): Promise<ExecutionPipelineResult<TResult>> {
    return this.pipeline.execute<TResult>({
      ...invocation,
      callerKind: invocation.callerKind ?? 'governance-bridge',
    });
  }

  private recordRefusal(params: {
    action: string;
    resource: string;
    reasonCode: CapabilityRefusalRecord['reasonCode'];
    reason: string;
  }): CapabilityRefusalRecord {
    return this.pipeline.recordRefusal(params);
  }

  /**
   * Compute canonical `terms_digest` and verify a cryptographic human `DecisionReceipt`.
   * Fails closed and logs a `CapabilityRefusalRecord` if missing, denied, mismatched, or forged.
   */
  async requireApproval(req: ApprovalGateRequest): Promise<ApprovalGateResult> {
    const requestId = req.requestId?.trim() || `req_brg_${randomUUID().slice(0, 8)}`;
    const category = req.category?.trim() || 'general';
    const termsDigest = computeRequestTermsDigest({
      title: req.title,
      category,
      terms: req.terms,
    });

    if (!req.decisionReceipt) {
      const refusal = this.recordRefusal({
        action: category,
        resource: req.title,
        reasonCode: 'POLICY_DENIED',
        reason: `Missing verified DecisionReceipt for "${req.title}" (terms_digest=${termsDigest}).`,
      });
      return {
        ok: false,
        code: 'APPROVAL_REQUIRED',
        requestId,
        termsDigest,
        error: refusal.reason,
        refusal,
      };
    }

    if (req.decisionReceipt.payload.terms_digest !== termsDigest) {
      const refusal = this.recordRefusal({
        action: category,
        resource: req.title,
        reasonCode: 'POLICY_DENIED',
        reason: `DecisionReceipt terms_digest mismatch (expected ${termsDigest}, got ${req.decisionReceipt.payload.terms_digest}).`,
      });
      return {
        ok: false,
        code: 'TERMS_DIGEST_MISMATCH',
        requestId,
        termsDigest,
        error: refusal.reason,
        refusal,
      };
    }

    if (req.decisionReceipt.payload.decision !== 'approved') {
      const refusal = this.recordRefusal({
        action: category,
        resource: req.title,
        reasonCode: 'POLICY_DENIED',
        reason: `Operator DecisionReceipt was '${req.decisionReceipt.payload.decision}', not 'approved'.`,
      });
      return {
        ok: false,
        code: 'DECISION_DENIED',
        requestId,
        termsDigest,
        error: refusal.reason,
        refusal,
      };
    }

    const check = await verifyDecisionReceipt(req.decisionReceipt, { expectedTermsDigest: termsDigest });
    if (!check.valid) {
      const refusal = this.recordRefusal({
        action: category,
        resource: req.title,
        reasonCode: 'POLICY_DENIED',
        reason: `DecisionReceipt signature invalid: ${check.reason || 'verification failed'}.`,
      });
      return {
        ok: false,
        code: 'INVALID_DECISION_RECEIPT',
        requestId,
        termsDigest,
        error: refusal.reason,
        refusal,
      };
    }

    this.pipeline.recordReceipt(req.decisionReceipt);
    return { ok: true, requestId, termsDigest, receipt: req.decisionReceipt };
  }

  /**
   * Run an independent `TaskVerifierContract` against a workspace directory and record
   * the resulting `VerificationVerdict` for audit & compliance exports.
   */
  async verifyDeliverable(
    taskId: string,
    contract: TaskVerifierContract,
    workspaceDir: string,
  ): Promise<VerificationVerdict> {
    const verdict = await runTaskVerifier(contract, { taskId, workspaceDir });
    this.pipeline.recordVerdict(verdict);
    if (!verdict.passed) {
      this.recordRefusal({
        action: 'verify_deliverable',
        resource: taskId,
        reasonCode: 'VERIFICATION_FAILED',
        reason: verdict.summary,
      });
    }
    return verdict;
  }

  /**
   * Authorize a non-custodial Concordium x402 payment bound to a verified `DecisionReceipt`,
   * enforcing spend caps and resolving the configured `FacilitatorRegistry` preset.
   */
  async authorizeX402Payment(req: X402AuthorizationRequest): Promise<X402AuthorizationResult> {
    if (req.amountUsd > this.maxSpendUsd) {
      const refusal = this.recordRefusal({
        action: 'pay_x402',
        resource: req.resource,
        reasonCode: 'SPEND_CAP_EXCEEDED',
        reason: `Requested $${req.amountUsd} exceeds bridge maxSpendUsd ($${this.maxSpendUsd}).`,
      });
      return { ok: false, code: 'SPEND_CAP_EXCEEDED', error: refusal.reason, refusal };
    }

    const facSel = resolveFacilitatorSelection(req.facilitatorOverride || this.facilitatorPreset);
    if (!facSel.ok) {
      const refusal = this.recordRefusal({
        action: 'pay_x402',
        resource: req.resource,
        reasonCode: 'POLICY_DENIED',
        reason: facSel.error,
      });
      return { ok: false, code: 'INVALID_FACILITATOR', error: facSel.error, refusal };
    }

    const approval = await this.requireApproval({
      title: `Authorize x402 payment to ${req.payTo}`,
      category: 'payment',
      terms: {
        resource: req.resource,
        amountUsd: req.amountUsd,
        asset: req.asset,
        payTo: req.payTo,
        network: req.network,
        facilitator: facSel.presetId,
      },
      decisionReceipt: req.decisionReceipt,
    });

    if (!approval.ok) {
      return {
        ok: false,
        code: approval.code === 'DECISION_DENIED' ? 'APPROVAL_REQUIRED' : approval.code,
        error: approval.error,
        refusal: approval.refusal,
      };
    }

    return {
      ok: true,
      termsDigest: approval.termsDigest,
      decisionReceiptDigest: approval.receipt.payload_digest,
      facilitator: facSel,
      memoHint: `agent-os:receipt:${approval.receipt.payload_digest}`,
    };
  }

  /**
   * Export tamper-evident `.agent-os-audit.json` and EU AI Act / ISO 27001 / SOC 2
   * Compliance Evidence Pack covering all external agent actions.
   */
  exportAuditAndCompliance(framework: ComplianceFramework = 'all'): {
    auditBundle: GovernanceAuditBundle;
    compliancePack: ComplianceEvidencePack;
  } {
    const { auditBundle, compliancePack } = this.pipeline.exportEvidence(framework);
    return { auditBundle, compliancePack };
  }

  recordExternalRefusal(params: {
    action: string;
    resource: string;
    reasonCode: CapabilityRefusalRecord['reasonCode'];
    reason: string;
  }): CapabilityRefusalRecord {
    return this.recordRefusal(params);
  }

  getLedgerSnapshot(): {
    receipts: DecisionReceipt[];
    verdicts: VerificationVerdict[];
    refusals: CapabilityRefusalRecord[];
  } {
    const snap = this.pipeline.getLedgerSnapshot();
    return {
      receipts: snap.receipts,
      verdicts: snap.verdicts,
      refusals: snap.refusals,
    };
  }
}

/**
 * Universal drop-in middleware wrapper for external framework tools (Vercel AI SDK,
 * LangGraph.js, OpenAI/Claude Agents SDK). Fails closed unless a verified human
 * `DecisionReceipt` matching the invocation's canonical `terms_digest` is provided.
 */
export function wrapGovernedTool<TArgs extends Record<string, unknown>, TResult>(options: {
  bridge: AgentOsGovernanceBridge;
  toolName: string;
  category?: string;
  execute: (args: TArgs) => Promise<TResult> | TResult;
}): (args: TArgs, meta?: { decisionReceipt?: DecisionReceipt }) => Promise<
  | { ok: true; result: TResult; termsDigest: string; receiptDigest: string }
  | { ok: false; code: string; termsDigest: string; error: string; refusal: CapabilityRefusalRecord }
> {
  return async (args: TArgs, meta?: { decisionReceipt?: DecisionReceipt }) => {
    const approval = await options.bridge.requireApproval({
      title: `Invoke tool ${options.toolName}`,
      category: options.category ?? 'tool_execution',
      terms: { tool: options.toolName, args },
      decisionReceipt: meta?.decisionReceipt,
    });
    if (!approval.ok) {
      return {
        ok: false,
        code: approval.code,
        termsDigest: approval.termsDigest,
        error: approval.error,
        refusal: approval.refusal,
      };
    }
    const result = await options.execute(args);
    return {
      ok: true,
      result,
      termsDigest: approval.termsDigest,
      receiptDigest: approval.receipt.payload_digest,
    };
  };
}

export * from './mcp-proxy.js';
export * from './wag-token-endpoint.js';
export * from './wag-mcp-client.js';
