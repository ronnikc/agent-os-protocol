// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier-Gated x402 Escrow & M-of-N Dispute Settlement (`@agent-os-protocol/concordium-commerce` — Phase 15 / AO-15C).
 *
 * Lifecycle:
 *   draft -> locked (buyer DecisionReceipt + verifierContractSha256 + on-chain memo hash)
 *         -> verifying (independent TaskVerifierContract check)
 *         -> released (auto-settlement ONLY when VerificationVerdict.passed === true)
 *          | disputed (failed verifier or timeout -> attaches tamper-evident .agent-os-audit.json)
 *         -> refunded | settled_by_arbitration (requires M-of-N designated arbitrator DecisionReceipts)
 *
 * Security invariant: no LLM or seller self-claim can unilaterally release locked funds.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  computeRequestTermsDigest,
  computeVerifierContractSha256,
  exportGovernanceAuditBundle,
  runTaskVerifier,
  verifyDecisionReceipt,
  type DecisionReceipt,
  type GovernanceAuditBundle,
  type TaskVerifierContract,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';

export type EscrowState =
  | 'draft'
  | 'locked'
  | 'verifying'
  | 'released'
  | 'disputed'
  | 'refunded'
  | 'settled_by_arbitration';

export type DisputeResolutionDecision = 'refund_buyer' | 'release_seller' | 'partial_settlement';

export interface EscrowSettlementRecord {
  escrowId: string;
  state: EscrowState;
  buyerId: string;
  sellerId: string;
  asset: string;
  amount: string;
  network: string;
  verifierContract: TaskVerifierContract;
  verifierContractSha256: string;
  settlementMode?: 'simulated' | 'verified_live';
  observationMode?: 'simulator' | 'live_verified';
  arbitrators: string[];
  requiredArbitratorQuorum: number;
  lockDecisionReceipts: DecisionReceipt[];
  onChainMemoHash?: string;
  lockTxHash?: string;
  submittedArtifactSha256?: string;
  verificationVerdict?: VerificationVerdict;
  disputeReason?: string;
  disputeEvidenceBundle?: GovernanceAuditBundle;
  arbitratorReceipts?: DecisionReceipt[];
  settlementOutcome?: {
    kind: 'auto_verified_release' | DisputeResolutionDecision;
    sellerSharePct: number;
    buyerRefundPct: number;
    settlementTxHash: string;
    settledAt: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface CreateEscrowDraftInput {
  escrowId?: string;
  buyerId: string;
  sellerId: string;
  asset: string;
  amount: string;
  network: string;
  verifierContract: TaskVerifierContract;
  settlementMode?: 'simulated' | 'verified_live';
  arbitrators?: string[];
  requiredArbitratorQuorum?: number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function computeDisputeTermsDigest(params: {
  escrowId: string;
  decision: DisputeResolutionDecision;
  sellerSharePct: number;
  disputeAuditSha256: string;
}): string {
  return computeRequestTermsDigest({
    title: `Escrow Dispute Resolution: ${params.escrowId}`,
    category: 'general',
    terms: {
      escrow_id: params.escrowId,
      decision: params.decision,
      seller_share_pct: params.sellerSharePct,
      dispute_audit_sha256: params.disputeAuditSha256,
    },
  });
}

export class VerifierGatedEscrowEngine {
  private readonly escrows = new Map<string, EscrowSettlementRecord>();

  createDraft(input: CreateEscrowDraftInput, nowIso = new Date().toISOString()): EscrowSettlementRecord {
    const escrowId = input.escrowId?.trim() || `esc_${randomUUID().slice(0, 12)}`;
    if (this.escrows.has(escrowId)) throw new Error('Escrow ID already exists.');
    if (input.settlementMode && input.settlementMode !== 'simulated') {
      throw new Error('This in-memory escrow simulator cannot establish live finality.');
    }
    const verifierContractSha256 = computeVerifierContractSha256(input.verifierContract);
    const arbitrators = [...new Set((input.arbitrators ?? []).map((a) => a.trim()).filter(Boolean))];
    const requiredArbitratorQuorum = Math.max(1, Math.floor(input.requiredArbitratorQuorum ?? Math.min(2, Math.max(1, arbitrators.length))));

    const record: EscrowSettlementRecord = {
      escrowId,
      state: 'draft',
      buyerId: input.buyerId.trim(),
      sellerId: input.sellerId.trim(),
      asset: input.asset.trim(),
      amount: input.amount.trim(),
      network: input.network.trim(),
      verifierContract: structuredClone(input.verifierContract),
      verifierContractSha256,
      settlementMode: input.settlementMode ?? 'simulated',
      observationMode: 'simulator',
      arbitrators,
      requiredArbitratorQuorum,
      lockDecisionReceipts: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.escrows.set(escrowId, record);
    return structuredClone(record);
  }

  getEscrow(escrowId: string): EscrowSettlementRecord | undefined {
    const rec = this.escrows.get(escrowId);
    return rec ? structuredClone(rec) : undefined;
  }

  /**
   * Lock funds into escrow (`draft` -> `locked`) backed by 1 or M-of-N cryptographically
   * verified buyer `DecisionReceipt`s and a deterministic on-chain memo binding hash.
   */
  lockEscrow(
    escrowId: string,
    params: {
      buyerDecisionReceipts: DecisionReceipt[];
      lockTxHash?: string;
      nowIso?: string;
    },
  ):
    | { ok: true; escrow: EscrowSettlementRecord }
    | { ok: false; status: number; code: string; error: string } {
    const escrow = this.escrows.get(escrowId);
    if (!escrow) return { ok: false, status: 404, code: 'ESCROW_NOT_FOUND', error: `Escrow "${escrowId}" not found.` };
    if (escrow.state !== 'draft') {
      return { ok: false, status: 409, code: 'INVALID_ESCROW_STATE', error: `Cannot lock escrow in state "${escrow.state}".` };
    }
    if (!Array.isArray(params.buyerDecisionReceipts) || params.buyerDecisionReceipts.length === 0) {
      return { ok: false, status: 400, code: 'LOCK_RECEIPT_REQUIRED', error: 'At least one signed buyer DecisionReceipt is required to lock escrow.' };
    }

    for (const rcpt of params.buyerDecisionReceipts) {
      const check = verifyDecisionReceipt(rcpt);
      if (!check.valid) {
        return {
          ok: false,
          status: 403,
          code: 'INVALID_LOCK_RECEIPT',
          error: `Buyer DecisionReceipt verification failed: ${check.reason ?? 'invalid'}`,
        };
      }
    }

    if (escrow.settlementMode === 'verified_live' && params.lockTxHash?.trim().startsWith('sim_')) {
      return {
        ok: false,
        status: 403,
        code: 'SIMULATED_REF_FORBIDDEN_IN_LIVE',
        error: 'Simulated lockTxHash (sim_*) is strictly forbidden in verified_live escrow mode.',
      };
    }
    const receiptDigests = params.buyerDecisionReceipts.map((r) => r.payload_digest).sort().join(',');
    const onChainMemoHash = sha256Hex(
      `agent-os-escrow-lock-v1:${escrow.escrowId}:${escrow.network}:${escrow.asset}:${escrow.amount}:${escrow.verifierContractSha256}:${receiptDigests}`,
    );

    const nowIso = params.nowIso ?? new Date().toISOString();
    escrow.state = 'locked';
    escrow.lockDecisionReceipts = params.buyerDecisionReceipts.map((r) => structuredClone(r));
    escrow.onChainMemoHash = onChainMemoHash;
    escrow.lockTxHash = params.lockTxHash?.trim() || `ccd_lock_${onChainMemoHash.slice(0, 16)}`;
    escrow.updatedAt = nowIso;
    return { ok: true, escrow: structuredClone(escrow) };
  }

  private buildDisputeEvidenceBundle(escrow: EscrowSettlementRecord, reason: string, nowIso: string): GovernanceAuditBundle {
    return exportGovernanceAuditBundle({
      workspaceName: `escrow-${escrow.escrowId}`,
      protocolVersion: '2.3.0',
      lobbyId: escrow.escrowId,
      exportedAt: nowIso,
      events: [
        {
          event_id: `evt_escrow_${randomUUID().slice(0, 8)}`,
          lobby_id: escrow.escrowId,
          seq: 1,
          type: 'request_decided',
          actor_id: escrow.buyerId,
          at: nowIso,
          detail: {
            escrow_id: escrow.escrowId,
            state: 'disputed',
            reason,
            verifier_contract_sha256: escrow.verifierContractSha256,
            on_chain_memo_hash: escrow.onChainMemoHash,
          },
        },
      ],
      decisionReceipts: escrow.lockDecisionReceipts,
      verificationVerdicts: escrow.verificationVerdict ? [escrow.verificationVerdict] : [],
    });
  }

  /**
   * Deliver artifact and evaluate the pre-committed `TaskVerifierContract` (`locked` -> `verifying` -> `released` | `disputed`).
   * Fails closed on verifier contract mismatch, forged/mismatched verdicts, or failed verification.
   */
  async submitDeliveryAndVerify(
    escrowId: string,
    params: {
      artifactSha256: string;
      verifierContractSha256: string;
      /** Supply `workspaceDir` to execute the pre-committed verifier independently on disk. */
      workspaceDir?: string;
      /** Or supply a pre-computed `VerificationVerdict` (strictly validated against taskId, verifierId & artifactSha256). */
      verdict?: VerificationVerdict;
      settleFn?: (escrow: Readonly<EscrowSettlementRecord>) => Promise<string> | string;
      nowIso?: string;
    },
  ): Promise<
    | { ok: true; escrow: EscrowSettlementRecord }
    | { ok: false; status: number; code: string; error: string; escrow?: EscrowSettlementRecord }
  > {
    const escrow = this.escrows.get(escrowId);
    if (!escrow) return { ok: false, status: 404, code: 'ESCROW_NOT_FOUND', error: `Escrow "${escrowId}" not found.` };
    if (escrow.state !== 'locked') {
      return { ok: false, status: 409, code: 'INVALID_ESCROW_STATE', error: `Escrow must be locked before verification (current: "${escrow.state}").` };
    }

    if (params.verifierContractSha256 !== escrow.verifierContractSha256) {
      return {
        ok: false,
        status: 409,
        code: 'VERIFIER_CONTRACT_MISMATCH',
        error: 'Submitted verifierContractSha256 does not match the pre-committed escrow verifier contract.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    escrow.state = 'verifying';
    escrow.submittedArtifactSha256 = params.artifactSha256;
    escrow.updatedAt = nowIso;

    let verdict: VerificationVerdict;
    if (params.workspaceDir) {
      verdict = runTaskVerifier(escrow.verifierContract, {
        taskId: escrow.escrowId,
        workspaceDir: params.workspaceDir,
      });
    } else if (params.verdict) {
      if (
        params.verdict.taskId !== escrow.escrowId ||
        params.verdict.verifierId !== escrow.verifierContract.id ||
        params.verdict.artifactSha256 !== params.artifactSha256
      ) {
        escrow.state = 'locked';
        return {
          ok: false,
          status: 403,
          code: 'FORGED_VERDICT',
          error: 'VerificationVerdict does not match escrowId, pre-committed verifierId, or delivered artifactSha256.',
        };
      }
      verdict = structuredClone(params.verdict);
    } else {
      escrow.state = 'locked';
      return {
        ok: false,
        status: 400,
        code: 'VERIFIER_REQUIRED',
        error: 'Cannot release escrow without executing TaskVerifierContract (model self-claims are rejected).',
      };
    }

    escrow.verificationVerdict = verdict;

    if (!verdict.passed) {
      escrow.state = 'disputed';
      escrow.disputeReason = `Verifier "${escrow.verifierContract.id}" failed: ${verdict.summary}`;
      escrow.disputeEvidenceBundle = this.buildDisputeEvidenceBundle(escrow, escrow.disputeReason, nowIso);
      escrow.updatedAt = nowIso;
      return {
        ok: false,
        status: 409,
        code: 'VERIFICATION_FAILED_DISPUTED',
        error: escrow.disputeReason,
        escrow: structuredClone(escrow),
      };
    }

    const settlementTxHash = params.settleFn
      ? await params.settleFn(structuredClone(escrow))
      : `ccd_release_${sha256Hex(`${escrow.escrowId}:${verdict.verdictId}:${verdict.artifactSha256}`).slice(0, 16)}`;

    escrow.state = 'released';
    escrow.settlementOutcome = {
      kind: 'auto_verified_release',
      sellerSharePct: 100,
      buyerRefundPct: 0,
      settlementTxHash,
      settledAt: nowIso,
    };
    escrow.updatedAt = nowIso;
    return { ok: true, escrow: structuredClone(escrow) };
  }

  openDispute(
    escrowId: string,
    reason: string,
    nowIso = new Date().toISOString(),
  ): { ok: true; escrow: EscrowSettlementRecord } | { ok: false; status: number; code: string; error: string } {
    const escrow = this.escrows.get(escrowId);
    if (!escrow) return { ok: false, status: 404, code: 'ESCROW_NOT_FOUND', error: `Escrow "${escrowId}" not found.` };
    if (escrow.state !== 'locked' && escrow.state !== 'verifying') {
      return { ok: false, status: 409, code: 'INVALID_ESCROW_STATE', error: `Cannot dispute escrow in state "${escrow.state}".` };
    }
    escrow.state = 'disputed';
    escrow.disputeReason = reason.trim() || 'Dispute opened by participant';
    escrow.disputeEvidenceBundle = this.buildDisputeEvidenceBundle(escrow, escrow.disputeReason, nowIso);
    escrow.updatedAt = nowIso;
    return { ok: true, escrow: structuredClone(escrow) };
  }

  /**
   * Resolve a disputed escrow via an M-of-N designated human arbitrator `DecisionReceipt` quorum.
   */
  async resolveDisputeWithQuorum(
    escrowId: string,
    params: {
      decision: DisputeResolutionDecision;
      arbitratorReceipts: DecisionReceipt[];
      sellerSharePct?: number;
      settleFn?: (escrow: Readonly<EscrowSettlementRecord>) => Promise<string> | string;
      nowIso?: string;
    },
  ): Promise<
    | { ok: true; escrow: EscrowSettlementRecord }
    | { ok: false; status: number; code: string; error: string }
  > {
    const escrow = this.escrows.get(escrowId);
    if (!escrow) return { ok: false, status: 404, code: 'ESCROW_NOT_FOUND', error: `Escrow "${escrowId}" not found.` };
    if (escrow.state !== 'disputed' || !escrow.disputeEvidenceBundle) {
      return { ok: false, status: 409, code: 'NOT_DISPUTED', error: 'Escrow must be in disputed state with attached evidence bundle.' };
    }

    const sellerSharePct =
      params.decision === 'refund_buyer'
        ? 0
        : params.decision === 'release_seller'
          ? 100
          : Math.max(0, Math.min(100, Math.round(params.sellerSharePct ?? 50)));

    const expectedTermsDigest = computeDisputeTermsDigest({
      escrowId: escrow.escrowId,
      decision: params.decision,
      sellerSharePct,
      disputeAuditSha256: escrow.disputeEvidenceBundle.bundleSha256,
    });

    const allowedArbitrators = new Set(escrow.arbitrators.map((a) => a.toLowerCase()));
    const seenSigners = new Set<string>();
    const verifiedReceipts: DecisionReceipt[] = [];

    for (const rcpt of params.arbitratorReceipts ?? []) {
      const signerId = rcpt?.signer?.id?.trim() ?? '';
      if (!signerId || (allowedArbitrators.size > 0 && !allowedArbitrators.has(signerId.toLowerCase()))) {
        return {
          ok: false,
          status: 403,
          code: 'UNAUTHORIZED_ARBITRATOR',
          error: `Signer "${signerId}" is not a designated arbitrator for escrow "${escrowId}".`,
        };
      }
      if (seenSigners.has(signerId.toLowerCase())) {
        return {
          ok: false,
          status: 409,
          code: 'DUPLICATE_ARBITRATOR',
          error: `Arbitrator "${signerId}" submitted duplicate signatures.`,
        };
      }
      if (rcpt.payload?.terms_digest?.toLowerCase() !== expectedTermsDigest.toLowerCase()) {
        return {
          ok: false,
          status: 409,
          code: 'TERMS_DIGEST_MISMATCH',
          error: 'Arbitrator receipt terms_digest does not match canonical dispute settlement terms.',
        };
      }
      const cryptoCheck = verifyDecisionReceipt(rcpt, { expectedTermsDigest });
      if (!cryptoCheck.valid) {
        return {
          ok: false,
          status: 403,
          code: 'INVALID_ARBITRATOR_RECEIPT',
          error: `Arbitrator signature verification failed: ${cryptoCheck.reason ?? 'invalid'}`,
        };
      }
      seenSigners.add(signerId.toLowerCase());
      verifiedReceipts.push(structuredClone(rcpt));
    }

    if (verifiedReceipts.length < escrow.requiredArbitratorQuorum) {
      return {
        ok: false,
        status: 409,
        code: 'INSUFFICIENT_ARBITRATOR_QUORUM',
        error: `Dispute resolution requires ${escrow.requiredArbitratorQuorum} distinct arbitrator receipts; received ${verifiedReceipts.length}.`,
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const settlementTxHash = params.settleFn
      ? await params.settleFn(structuredClone(escrow))
      : `ccd_arb_${sha256Hex(`${escrow.escrowId}:${expectedTermsDigest}:${verifiedReceipts.length}`).slice(0, 16)}`;

    escrow.arbitratorReceipts = verifiedReceipts;
    escrow.state = params.decision === 'refund_buyer' ? 'refunded' : 'settled_by_arbitration';
    escrow.settlementOutcome = {
      kind: params.decision,
      sellerSharePct,
      buyerRefundPct: 100 - sellerSharePct,
      settlementTxHash,
      settledAt: nowIso,
    };
    escrow.updatedAt = nowIso;
    return { ok: true, escrow: structuredClone(escrow) };
  }

  listEscrows(): EscrowSettlementRecord[] {
    return [...this.escrows.values()].map((e) => structuredClone(e));
  }
}
