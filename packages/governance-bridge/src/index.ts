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

import { randomUUID, type KeyObject } from 'node:crypto';
import {
  BehavioralCircuitBreaker,
  CIRCUIT_BREAKER_TRIPPED_CODE,
  computeRequestTermsDigest,
  ExecutionGovernancePipeline,
  KILL_SWITCH_ACTIVE_CODE,
  KillSwitchController,
  PQ_COSIGNATURE_DOMAIN_PREFIX,
  runTaskVerifier,
  verifyDecisionReceipt,
  verifyPqArtifactCosignature,
  type CapabilityRefusalRecord,
  type ComplianceEvidencePack,
  type ComplianceFramework,
  type DecisionReceipt,
  type ExecutionInvocation,
  type ExecutionPipelineResult,
  type GovernanceAuditBundle,
  type HybridDecisionReceipt,
  type PqAlgorithm,
  type PqSignatureProvider,
  type TaskVerifierContract,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import {
  APPROVAL_WAIT_TIMEOUT_CODE,
  ApprovalChannelDispatcher,
  ApprovalWaitBroker,
  buildApprovalHandoffUrl,
  type ApprovalChannelDeliveryResult,
  type ApprovalChannelTarget,
  type ApprovalNotificationPayload,
} from './approval-channels.js';
import {
  CONCORDIUM_PUBLIC_GRPC_ENDPOINTS,
  createConcordiumOnChainAccountResolver,
  resolveFacilitatorSelection,
  verifyDecisionReceiptConcordium,
  type ConcordiumAccountInfoSnapshot,
  type ConcordiumOnChainAccountResolverOptions,
  type FacilitatorPresetId,
  type ResolvedFacilitatorSelection,
} from '@agent-os-protocol/concordium-commerce';

export {
  CONCORDIUM_PUBLIC_GRPC_ENDPOINTS,
  createConcordiumOnChainAccountResolver,
  type ConcordiumAccountInfoSnapshot,
  type ConcordiumOnChainAccountResolverOptions,
};

export type ConcordiumAccountInfoResolver = (
  accountAddress: string,
) =>
  | Promise<Parameters<typeof verifyDecisionReceiptConcordium>[1] | null>
  | Parameters<typeof verifyDecisionReceiptConcordium>[1]
  | null;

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
  /**
   * Trusted operator public keys (Ed25519 / ES256 SPKI PEM, JWK, hex, or KeyObject).
   * `requireApproval()` fails closed with `NO_TRUSTED_SIGNERS_CONFIGURED` unless at least one
   * trust anchor (`trustedPublicKeys` or `trustedConcordiumAccounts` + `resolveConcordiumAccountInfo`)
   * is configured, or `allowUntrustedSelfSigned: true` is explicitly set for local dev/testing.
   */
  trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
  /**
   * Trusted Concordium Base58 approver account addresses whose on-chain credentials act as the
   * cryptographic root of trust for `signer.scheme === "concordium-account"` receipts.
   */
  trustedConcordiumAccounts?: readonly string[];
  /**
   * Resolver returning on-chain Concordium `AccountInfo` (threshold + credentials) for a Base58
   * account address so `concordium-account` receipts verify directly against the chain.
   */
  resolveConcordiumAccountInfo?: ConcordiumAccountInfoResolver;
  /**
   * Explicit insecure dev/testing opt-out allowing self-signed receipts without pinned keys or
   * on-chain Concordium verification. Defaults strictly to `false` (fail-closed).
   */
  allowUntrustedSelfSigned?: boolean;
  /**
   * Open Protocol v1.2 Hybrid Post-Quantum policy: when `true`, `requireApproval()` fails closed
   * with `PQ_DOWNGRADE_REJECTED` unless a valid FIPS-204/205 `pq_cosignature` is attached alongside
   * the mandatory classical signature.
   */
  requirePostQuantum?: boolean;
  /** Optional single PQ signature verifier (e.g. `createMlDsa65Provider()` from `@agent-os-protocol/pq-crypto`). */
  pqProvider?: PqSignatureProvider;
  /** Optional algorithm-keyed PQ verifiers (`ML-DSA-65`, `SLH-DSA-SHA2-128s`). */
  pqProviders?: Partial<Record<PqAlgorithm, PqSignatureProvider>>;
  /** Optional pinned PQ public keys (base64url) enforced fail-closed (`UNTRUSTED_PQ_SIGNER`). */
  trustedPqPublicKeys?: readonly string[];
  /** Optional pinned SHA-256 hex fingerprints of PQ public keys enforced fail-closed (`UNTRUSTED_PQ_SIGNER`). */
  trustedPqKeyHashes?: readonly string[];
  /** When true, forbids offline HMAC reference providers (`PQ_VERIFIER_UNAVAILABLE`). */
  pqProductionMode?: boolean;
  /** Optional real-time fleet kill-switch checked O(1) before every approval or tool execution. */
  killSwitch?: KillSwitchController;
  /** Optional deterministic zero-token behavioral circuit breaker guarding velocity/refusals/spend. */
  circuitBreaker?: BehavioralCircuitBreaker;
  /** Optional outbound non-authorizing approval notification channels (Slack, Discord, Panel, PWA, Webhook). */
  approvalChannels?: ApprovalChannelTarget[];
  /** Optional shared async waiter broker for `requestAndWaitForApproval()`. */
  approvalBroker?: ApprovalWaitBroker;
}

export interface ApprovalGateRequest {
  requestId?: string;
  title: string;
  category?: string;
  terms: Record<string, unknown>;
  /** Optional mandate or delegation IDs checked against `killSwitch`. */
  mandateRef?: string;
  delegationGrantIds?: readonly string[];
  /** Optional USD spend reported to `circuitBreaker`. */
  spendUsd?: number;
  /** Verified cryptographic DecisionReceipt (Passkey ES256, Ed25519, Concordium, or Hybrid PQ v1.2). */
  decisionReceipt?: HybridDecisionReceipt;
}

export type ApprovalGateResult =
  | { ok: true; requestId: string; termsDigest: string; receipt: HybridDecisionReceipt; pqVerified?: boolean }
  | {
      ok: false;
      code:
        | 'APPROVAL_REQUIRED'
        | 'TERMS_DIGEST_MISMATCH'
        | 'INVALID_DECISION_RECEIPT'
        | 'DECISION_DENIED'
        | 'NO_TRUSTED_SIGNERS_CONFIGURED'
        | 'UNTRUSTED_RECEIPT_SIGNER'
        | 'PQ_DOWNGRADE_REJECTED'
        | 'PQ_COSIGNATURE_INVALID'
        | 'PQ_DIGEST_BINDING_MISMATCH'
        | 'PQ_PROVIDER_REQUIRED'
        | 'UNTRUSTED_PQ_SIGNER'
        | 'PQ_VERIFIER_UNAVAILABLE'
        | typeof KILL_SWITCH_ACTIVE_CODE
        | typeof CIRCUIT_BREAKER_TRIPPED_CODE
        | typeof APPROVAL_WAIT_TIMEOUT_CODE;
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
  decisionReceipt?: HybridDecisionReceipt;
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
      code:
        | 'SPEND_CAP_EXCEEDED'
        | 'INVALID_FACILITATOR'
        | 'APPROVAL_REQUIRED'
        | 'INVALID_DECISION_RECEIPT'
        | 'TERMS_DIGEST_MISMATCH'
        | 'NO_TRUSTED_SIGNERS_CONFIGURED'
        | 'UNTRUSTED_RECEIPT_SIGNER'
        | 'PQ_DOWNGRADE_REJECTED'
        | 'PQ_COSIGNATURE_INVALID'
        | 'PQ_DIGEST_BINDING_MISMATCH'
        | 'PQ_PROVIDER_REQUIRED'
        | 'UNTRUSTED_PQ_SIGNER'
        | 'PQ_VERIFIER_UNAVAILABLE'
        | typeof KILL_SWITCH_ACTIVE_CODE
        | typeof CIRCUIT_BREAKER_TRIPPED_CODE
        | typeof APPROVAL_WAIT_TIMEOUT_CODE;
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
  readonly trustedPublicKeys: ReadonlyArray<KeyObject | string>;
  readonly trustedConcordiumAccounts: readonly string[];
  readonly allowUntrustedSelfSigned: boolean;
  readonly requirePostQuantum: boolean;
  readonly trustedPqPublicKeys: readonly string[];
  readonly trustedPqKeyHashes: readonly string[];
  readonly pqProductionMode: boolean;

  private readonly pqProvider?: PqSignatureProvider;
  private readonly pqProviders?: Partial<Record<PqAlgorithm, PqSignatureProvider>>;
  private readonly resolveConcordiumAccountInfo?: ConcordiumAccountInfoResolver;
  private readonly killSwitch?: KillSwitchController;
  private readonly circuitBreaker?: BehavioralCircuitBreaker;
  private readonly approvalDispatcher: ApprovalChannelDispatcher;
  private readonly approvalBroker: ApprovalWaitBroker;
  private readonly pipeline: ExecutionGovernancePipeline;

  constructor(config: GovernanceBridgeConfig) {
    this.organizationId = config.organizationId.trim();
    this.lobbyId = config.lobbyId.trim();
    this.agentId = config.agentId.trim();
    this.workspaceName = config.workspaceName?.trim() || `${this.organizationId}-workspace`;
    this.lobbyUrl = config.lobbyUrl?.trim() || undefined;
    this.facilitatorPreset = config.facilitatorPreset?.trim() || 'self-hosted';
    this.maxSpendUsd = typeof config.maxSpendUsd === 'number' ? config.maxSpendUsd : 100;
    this.trustedPublicKeys = config.trustedPublicKeys ? [...config.trustedPublicKeys] : [];
    this.trustedConcordiumAccounts = config.trustedConcordiumAccounts
      ? config.trustedConcordiumAccounts.map((a) => a.trim()).filter(Boolean)
      : [];
    this.resolveConcordiumAccountInfo = config.resolveConcordiumAccountInfo;
    this.allowUntrustedSelfSigned = Boolean(config.allowUntrustedSelfSigned);
    this.requirePostQuantum = Boolean(config.requirePostQuantum);
    this.pqProvider = config.pqProvider;
    this.pqProviders = config.pqProviders;
    this.trustedPqPublicKeys = config.trustedPqPublicKeys ? [...config.trustedPqPublicKeys] : [];
    this.trustedPqKeyHashes = config.trustedPqKeyHashes ? [...config.trustedPqKeyHashes] : [];
    this.pqProductionMode = Boolean(config.pqProductionMode);
    this.killSwitch = config.killSwitch;
    this.circuitBreaker = config.circuitBreaker;
    this.approvalDispatcher = new ApprovalChannelDispatcher(config.approvalChannels ?? []);
    this.approvalBroker = config.approvalBroker ?? new ApprovalWaitBroker();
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

  getApprovalBroker(): ApprovalWaitBroker {
    return this.approvalBroker;
  }

  /**
   * Publishes a non-authorizing approval notification across configured channels (Slack, Discord,
   * Panel, Mobile PWA, Webhook) and asynchronously waits for a human operator to submit a
   * cryptographically verified `DecisionReceipt` (Passkey / Ed25519 / Concordium / Hybrid PQ).
   */
  async requestAndWaitForApproval(
    req: Omit<ApprovalGateRequest, 'decisionReceipt'> & {
      timeoutMs?: number;
      vopVerdict?: string;
      onPending?: (notification: ApprovalNotificationPayload) => Promise<void> | void;
    },
  ): Promise<
    ApprovalGateResult & {
      notifications?: ApprovalChannelDeliveryResult[];
      approvalUrl?: string;
    }
  > {
    const requestId = req.requestId?.trim() || `req_hitl_${randomUUID().slice(0, 8)}`;
    const category = req.category?.trim() || 'general';
    const termsDigest = computeRequestTermsDigest({
      title: req.title,
      category,
      terms: req.terms,
    });
    const timeoutMs = req.timeoutMs ?? 60_000;
    const now = new Date();
    const approvalUrl = buildApprovalHandoffUrl(this.lobbyUrl || 'http://127.0.0.1:4720', {
      requestId,
      termsDigest,
      lobbyId: this.lobbyId,
    });
    const notification: ApprovalNotificationPayload = {
      requestId,
      organizationId: this.organizationId,
      lobbyId: this.lobbyId,
      agentId: this.agentId,
      title: req.title,
      category,
      termsDigest,
      ...(typeof req.spendUsd === 'number' ? { spendUsd: req.spendUsd } : {}),
      ...(req.vopVerdict ? { vopVerdict: req.vopVerdict } : {}),
      approvalUrl,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + timeoutMs).toISOString(),
      cryptographicReceiptRequired: true,
    };

    const waitPromise = this.approvalBroker.registerPending(requestId, termsDigest, timeoutMs);
    const notifications = await this.approvalDispatcher.notifyAll(notification);
    if (req.onPending) {
      await req.onPending(notification);
    }

    try {
      const receipt = await waitPromise;
      const verified = await this.requireApproval({
        ...req,
        requestId,
        decisionReceipt: receipt,
      });
      return { ...verified, notifications, approvalUrl };
    } catch (err) {
      const reason = err instanceof Error ? err.message : `${APPROVAL_WAIT_TIMEOUT_CODE}: Approval timed out.`;
      const refusal = this.recordRefusal({
        action: category,
        resource: req.title,
        reasonCode: 'POLICY_DENIED',
        reason,
      });
      return {
        ok: false,
        code: APPROVAL_WAIT_TIMEOUT_CODE,
        requestId,
        termsDigest,
        error: reason,
        refusal,
        notifications,
        approvalUrl,
      };
    }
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

    if (this.killSwitch) {
      const ks = this.killSwitch.check({
        agentId: this.agentId,
        mandateRef: req.mandateRef,
        delegationGrantIds: req.delegationGrantIds,
      });
      if (!ks.allowed) {
        const refusal = this.recordRefusal({
          action: category,
          resource: req.title,
          reasonCode: 'POLICY_DENIED',
          reason: ks.reason,
        });
        return {
          ok: false,
          code: KILL_SWITCH_ACTIVE_CODE,
          requestId,
          termsDigest,
          error: ks.reason,
          refusal,
        };
      }
    }

    if (this.circuitBreaker) {
      const cb = this.circuitBreaker.checkAndRecordAttempt(this.agentId, req.spendUsd ?? 0);
      if (!cb.allowed) {
        const refusal = this.recordRefusal({
          action: category,
          resource: req.title,
          reasonCode: 'POLICY_DENIED',
          reason: cb.reason,
        });
        return {
          ok: false,
          code: CIRCUIT_BREAKER_TRIPPED_CODE,
          requestId,
          termsDigest,
          error: cb.reason,
          refusal,
        };
      }
    }

    if (!req.decisionReceipt) {
      this.circuitBreaker?.recordOutcome(this.agentId, 'refused');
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

    const hasPinnedKeys = this.trustedPublicKeys.length > 0;
    const hasConcordiumTrust =
      Boolean(this.resolveConcordiumAccountInfo) && this.trustedConcordiumAccounts.length > 0;

    if (!hasPinnedKeys && !hasConcordiumTrust && !this.allowUntrustedSelfSigned) {
      const refusal = this.recordRefusal({
        action: category,
        resource: req.title,
        reasonCode: 'POLICY_DENIED',
        reason:
          'NO_TRUSTED_SIGNERS_CONFIGURED: configure trustedPublicKeys or trustedConcordiumAccounts + resolveConcordiumAccountInfo before verifying DecisionReceipts.',
      });
      return {
        ok: false,
        code: 'NO_TRUSTED_SIGNERS_CONFIGURED',
        requestId,
        termsDigest,
        error: refusal.reason,
        refusal,
      };
    }

    let check: { valid: boolean; reason?: string };
    if (req.decisionReceipt.signer?.scheme === 'concordium-account') {
      if (!this.resolveConcordiumAccountInfo) {
        const refusal = this.recordRefusal({
          action: category,
          resource: req.title,
          reasonCode: 'POLICY_DENIED',
          reason:
            'NO_TRUSTED_SIGNERS_CONFIGURED: resolveConcordiumAccountInfo is required to verify concordium-account receipts on-chain.',
        });
        return {
          ok: false,
          code: 'NO_TRUSTED_SIGNERS_CONFIGURED',
          requestId,
          termsDigest,
          error: refusal.reason,
          refusal,
        };
      }
      const signerAddr = (req.decisionReceipt.signer.id || '').trim();
      if (this.trustedConcordiumAccounts.length > 0 && !this.trustedConcordiumAccounts.includes(signerAddr)) {
        const refusal = this.recordRefusal({
          action: category,
          resource: req.title,
          reasonCode: 'POLICY_DENIED',
          reason: `UNTRUSTED_RECEIPT_SIGNER: Concordium account "${signerAddr}" is not in trustedConcordiumAccounts.`,
        });
        return {
          ok: false,
          code: 'UNTRUSTED_RECEIPT_SIGNER',
          requestId,
          termsDigest,
          error: refusal.reason,
          refusal,
        };
      }
      const accountInfo = await this.resolveConcordiumAccountInfo(signerAddr);
      if (!accountInfo) {
        check = { valid: false, reason: 'CONCORDIUM_ACCOUNT_NOT_FOUND' };
      } else {
        check = await verifyDecisionReceiptConcordium(req.decisionReceipt, accountInfo, {
          expectedTermsDigest: termsDigest,
          expectedAccountAddress: signerAddr,
        });
      }
    } else {
      check = await verifyDecisionReceipt(req.decisionReceipt, {
        expectedTermsDigest: termsDigest,
        ...(hasPinnedKeys ? { trustedPublicKeys: this.trustedPublicKeys } : {}),
        requireTrustedSigner: !this.allowUntrustedSelfSigned,
      });
    }

    if (!check.valid) {
      const mappedCode =
        check.reason === 'NO_TRUSTED_SIGNERS_CONFIGURED'
          ? 'NO_TRUSTED_SIGNERS_CONFIGURED'
          : check.reason === 'UNTRUSTED_RECEIPT_SIGNER'
            ? 'UNTRUSTED_RECEIPT_SIGNER'
            : 'INVALID_DECISION_RECEIPT';
      const refusal = this.recordRefusal({
        action: category,
        resource: req.title,
        reasonCode: 'POLICY_DENIED',
        reason: `DecisionReceipt signature invalid: ${check.reason || 'verification failed'}.`,
      });
      return {
        ok: false,
        code: mappedCode,
        requestId,
        termsDigest,
        error: refusal.reason,
        refusal,
      };
    }

    let pqVerified = false;
    if (this.requirePostQuantum || req.decisionReceipt.pq_cosignature) {
      const pqCheck = await verifyPqArtifactCosignature(
        req.decisionReceipt.payload_digest,
        PQ_COSIGNATURE_DOMAIN_PREFIX,
        req.decisionReceipt.pq_cosignature,
        {
          pqProvider: this.pqProvider,
          pqProviders: this.pqProviders,
          requirePq: this.requirePostQuantum,
          trustedPqPublicKeys: this.trustedPqPublicKeys,
          trustedPqKeyHashes: this.trustedPqKeyHashes,
          productionMode: this.pqProductionMode,
        },
      );
      if (!pqCheck.valid) {
        const pqCode = pqCheck.code ?? 'PQ_COSIGNATURE_INVALID';
        const refusal = this.recordRefusal({
          action: category,
          resource: req.title,
          reasonCode: 'POLICY_DENIED',
          reason: `${pqCode}: ${pqCheck.reason || 'Hybrid PQ co-signature verification failed.'}`,
        });
        return {
          ok: false,
          code: pqCode,
          requestId,
          termsDigest,
          error: refusal.reason,
          refusal,
        };
      }
      pqVerified = pqCheck.pqVerified;
    }

    this.circuitBreaker?.recordOutcome(this.agentId, 'allowed');
    this.pipeline.recordReceipt(req.decisionReceipt);
    return { ok: true, requestId, termsDigest, receipt: req.decisionReceipt, pqVerified };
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
    if (!Number.isFinite(req.amountUsd) || req.amountUsd < 0 || req.amountUsd > this.maxSpendUsd) {
      const refusal = this.recordRefusal({
        action: 'pay_x402',
        resource: req.resource,
        reasonCode: 'SPEND_CAP_EXCEEDED',
        reason: `Requested $${req.amountUsd} is invalid or exceeds bridge maxSpendUsd ($${this.maxSpendUsd}).`,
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
export * from './approval-channels.js';
export * from './framework-adapters.js';
export * from './a2a-gateway.js';
export * from './ag-ui-adapter.js';
export * from './byoa-harnesses.js';
export * from './govern.js';
export * from './sdk-v2-contract.js';
export * from './typed-mcp-client.js';
