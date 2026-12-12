// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Autonomous Multi-Agent Sealed-Bid RFQ & Governed Escrow Trade (`AO-29D`).
 *
 * Enables buyer agents and verified `AgentPassport` v2 seller agents to execute
 * commit-reveal sealed-bid RFQs, enforce EU VoP + seller badge + Hybrid PQ
 * `DecisionReceipt` approval, settle via `ConcordiumPllEscrowTransport` + Fizzl
 * delivery proof, and emit a single verifiable `AutonomousTradeReceipt`.
 */

import { createHash } from 'node:crypto';
import {
  canonicalDecisionJson,
  verifyAgentPassport,
  verifyHybridDecisionReceipt,
  type AgentPassport,
  type DecisionReceipt,
  type PqSignatureProvider,
} from '@agent-os-protocol/protocol-core';
import {
  PAYEE_VERIFICATION_FAILED_CODE,
  evaluatePayeeVerificationGate,
  type PayeeVerificationGateInput,
} from './payee-verification.js';
import type {
  ConcordiumPllEscrowTransport,
} from './concordium-pll-transport.js';
import type { FizzlDeliveryProofEnvelope } from './delivery-proof-verifier.js';

export const RFQ_QUOTE_COMMITMENT_MISMATCH_CODE = 'RFQ_QUOTE_COMMITMENT_MISMATCH' as const;
export const RFQ_PASSPORT_UNVERIFIED_CODE = 'RFQ_PASSPORT_UNVERIFIED' as const;
export const RFQ_BUDGET_EXCEEDED_CODE = 'RFQ_BUDGET_EXCEEDED' as const;
export const RFQ_APPROVAL_INVALID_CODE = 'RFQ_APPROVAL_INVALID' as const;

export interface GovernedRfqRequest {
  rfqId: string;
  buyerAgentDid: string;
  buyerAccount: string;
  taskSpecSha256: string;
  verifierContractSha256: string;
  maxBudgetAtomic: string;
  assetKind: 'CCD' | 'PLT';
  network: 'ccd:mainnet' | 'ccd:testnet';
  minDeliveryScorePct: number;
  expiresAtUnix: number;
  rfqDigest: string;
}

export interface SealedRfqQuoteCommit {
  rfqId: string;
  sellerAgentDid: string;
  commitmentSha256: string;
  committedAt: string;
}

export interface RevealedRfqQuote {
  rfqId: string;
  sellerAgentDid: string;
  sellerAccount: string;
  priceAtomic: string;
  slaSeconds: number;
  nonce: string;
  sellerPassport: AgentPassport;
}

export interface AutonomousTradeReceipt {
  schema: 'agent-os-autonomous-trade-receipt/v2';
  rfqId: string;
  rfqDigest: string;
  winningSellerDid: string;
  winningPriceAtomic: string;
  sellerPassportDigest: string;
  vopStatus: string;
  decisionReceiptDigest: string;
  escrowCommitmentHex: string;
  escrowSettlementTxHash: string;
  deliveryRootHex: string;
  settledAt: string;
  tradeReceiptSha256: string;
}

export function createGovernedRfq(input: Omit<GovernedRfqRequest, 'rfqDigest'>): GovernedRfqRequest {
  const rfqDigest = createHash('sha256')
    .update(`agent-os-rfq-v2:${canonicalDecisionJson(input)}`, 'utf8')
    .digest('hex');
  return { ...input, rfqDigest };
}

export function computeSealedQuoteCommitment(quote: {
  rfqId: string;
  sellerAgentDid: string;
  sellerAccount: string;
  priceAtomic: string;
  slaSeconds: number;
  nonce: string;
}): string {
  return createHash('sha256')
    .update(`agent-os-rfq-quote-v2:${canonicalDecisionJson(quote)}`, 'utf8')
    .digest('hex');
}

export function submitSealedRfqQuote(input: {
  rfqId: string;
  sellerAgentDid: string;
  sellerAccount: string;
  priceAtomic: string;
  slaSeconds: number;
  nonce: string;
}): SealedRfqQuoteCommit {
  return {
    rfqId: input.rfqId,
    sellerAgentDid: input.sellerAgentDid,
    commitmentSha256: computeSealedQuoteCommitment(input),
    committedAt: new Date().toISOString(),
  };
}

export async function verifyRevealedRfqQuote(input: {
  rfq: GovernedRfqRequest;
  commit: SealedRfqQuoteCommit;
  reveal: RevealedRfqQuote;
  trustedPassportIssuerPems: string[];
  pqProvider?: PqSignatureProvider;
  requirePq?: boolean;
}): Promise<{ ok: true; passportDigest: string } | { ok: false; code: string; error: string }> {
  const recomputed = computeSealedQuoteCommitment({
    rfqId: input.reveal.rfqId,
    sellerAgentDid: input.reveal.sellerAgentDid,
    sellerAccount: input.reveal.sellerAccount,
    priceAtomic: input.reveal.priceAtomic,
    slaSeconds: input.reveal.slaSeconds,
    nonce: input.reveal.nonce,
  });
  if (recomputed !== input.commit.commitmentSha256) {
    return {
      ok: false,
      code: RFQ_QUOTE_COMMITMENT_MISMATCH_CODE,
      error: 'Revealed RFQ quote does not match sealed commitment hash (front-running / tampering rejected).',
    };
  }
  if (BigInt(input.reveal.priceAtomic) > BigInt(input.rfq.maxBudgetAtomic)) {
    return {
      ok: false,
      code: RFQ_BUDGET_EXCEEDED_CODE,
      error: `Quote price ${input.reveal.priceAtomic} exceeds RFQ maxBudget ${input.rfq.maxBudgetAtomic}.`,
    };
  }
  const passportCheck = await verifyAgentPassport(input.reveal.sellerPassport, {
    trustedIssuerPublicKeyPems: input.trustedPassportIssuerPems,
    pqProvider: input.pqProvider,
    requirePq: input.requirePq,
  });
  if (!passportCheck.valid) {
    return {
      ok: false,
      code: RFQ_PASSPORT_UNVERIFIED_CODE,
      error: `Seller AgentPassport invalid: ${passportCheck.code ?? passportCheck.reason}`,
    };
  }
  if (input.reveal.sellerPassport.payload.trackRecord.deliveryScorePct < input.rfq.minDeliveryScorePct) {
    return {
      ok: false,
      code: RFQ_PASSPORT_UNVERIFIED_CODE,
      error: `Seller deliveryScorePct (${input.reveal.sellerPassport.payload.trackRecord.deliveryScorePct}) below RFQ floor (${input.rfq.minDeliveryScorePct}).`,
    };
  }
  return { ok: true, passportDigest: passportCheck.passportDigest! };
}

export async function awardAndSettleRfq(input: {
  rfq: GovernedRfqRequest;
  winningCommit: SealedRfqQuoteCommit;
  winningReveal: RevealedRfqQuote;
  trustedPassportIssuerPems: string[];
  vopInput: PayeeVerificationGateInput;
  buyerApprovalReceipt: DecisionReceipt;
  expectedApprovalTermsDigest: string;
  pqProvider?: PqSignatureProvider;
  requirePq?: boolean;
  escrowTransport: ConcordiumPllEscrowTransport;
  arbitrators: string[];
  deliveryEnvelope: FizzlDeliveryProofEnvelope;
  expectedDeliveryTx: string;
  expectedDeliveryBody: string | Buffer;
  dailyAnchorMemoJson: string;
  requireJevDelivered?: boolean;
}): Promise<{ ok: true; tradeReceipt: AutonomousTradeReceipt } | { ok: false; code: string; error: string }> {
  // 1. Verify sealed quote + AgentPassport v2
  const quoteCheck = await verifyRevealedRfqQuote({
    rfq: input.rfq,
    commit: input.winningCommit,
    reveal: input.winningReveal,
    trustedPassportIssuerPems: input.trustedPassportIssuerPems,
    pqProvider: input.pqProvider,
    requirePq: input.requirePq,
  });
  if (!quoteCheck.ok) return quoteCheck;

  // 2. Verify PayOnce EU VoP payee identity
  const vopRes = await evaluatePayeeVerificationGate(input.vopInput);
  if (!vopRes.allowed) {
    return {
      ok: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: vopRes.reasons?.join('; ') || 'Payee Verification of Payee (VoP) failed.',
    };
  }

  // 3. Verify Hybrid PQ buyer approval DecisionReceipt
  const approvalCheck = await verifyHybridDecisionReceipt(input.buyerApprovalReceipt, {
    expectedTermsDigest: input.expectedApprovalTermsDigest,
    pqProvider: input.pqProvider,
    requirePq: input.requirePq ?? false,
  });
  if (!approvalCheck.valid) {
    return {
      ok: false,
      code: RFQ_APPROVAL_INVALID_CODE,
      error: `Buyer approval receipt failed: ${approvalCheck.code ?? approvalCheck.reason}`,
    };
  }

  // 4. Lock escrow via ConcordiumPllEscrowTransport & release on verified Fizzl delivery proof
  const lock = await input.escrowTransport.prepareLock({
    commitmentInput: {
      escrowId: `rfq-${input.rfq.rfqId}`,
      network: input.rfq.network,
      buyerAddress: input.rfq.buyerAccount,
      sellerAddress: input.winningReveal.sellerAccount,
      assetKind: input.rfq.assetKind,
      amount: input.winningReveal.priceAtomic,
      verifierContractSha256: input.rfq.verifierContractSha256,
      buyerDecisionReceiptDigest: input.buyerApprovalReceipt.payload_digest,
      arbitrators: input.arbitrators,
      arbitratorQuorumM: Math.min(2, input.arbitrators.length),
      expiresAtUnix: input.rfq.expiresAtUnix,
    },
  });

  const released = await input.escrowTransport.releaseWithFizzlDeliveryProof({
    escrowId: lock.escrowId,
    commitmentHex: lock.commitment.commitmentHex,
    verifierContractSha256: input.rfq.verifierContractSha256,
    envelope: input.deliveryEnvelope,
    expectedTx: input.expectedDeliveryTx,
    expectedResponseBody: input.expectedDeliveryBody,
    dailyAnchorMemoJson: input.dailyAnchorMemoJson,
    requireJevDelivered: input.requireJevDelivered ?? false,
  });
  if (!released.ok || !released.settlement?.settlementTxHash) {
    return {
      ok: false,
      code: released.code ?? 'ESCROW_RELEASE_FAILED',
      error: released.error ?? 'Failed to settle RFQ escrow.',
    };
  }

  const base = {
    schema: 'agent-os-autonomous-trade-receipt/v2' as const,
    rfqId: input.rfq.rfqId,
    rfqDigest: input.rfq.rfqDigest,
    winningSellerDid: input.winningReveal.sellerAgentDid,
    winningPriceAtomic: input.winningReveal.priceAtomic,
    sellerPassportDigest: quoteCheck.passportDigest,
    vopStatus: vopRes.verdict ?? 'MATCH',
    decisionReceiptDigest: input.buyerApprovalReceipt.payload_digest,
    escrowCommitmentHex: lock.commitment.commitmentHex,
    escrowSettlementTxHash: released.settlement.settlementTxHash,
    deliveryRootHex: input.deliveryEnvelope.root,
    settledAt: new Date().toISOString(),
  };

  const tradeReceiptSha256 = createHash('sha256')
    .update(`agent-os-trade-receipt-v2:${canonicalDecisionJson(base)}`, 'utf8')
    .digest('hex');

  return {
    ok: true,
    tradeReceipt: { ...base, tradeReceiptSha256 },
  };
}
