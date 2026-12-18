// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Governed x402 Commerce Orchestrator (`payGovernedX402`)
 * (`@agent-os-protocol/concordium-commerce` — Phase 27 / AO-27C).
 *
 * Composes all 6 fail-closed x402 commerce safety stages into one atomic orchestrator:
 *  1. `402` preflight & top-level `buyer-requirements` validation
 *  2. Optional Seller Concordium badge / CIS-8004 verification (`x402-doctor`)
 *  3. EU Reg 2024/886 Payee VoP + `PayOnceIdempotencyLedger` anti-duplicate guard
 *  4. Human `DecisionReceipt` verification + linkable `concordium-buyer-proof` attachment
 *  5. Multi-facilitator settlement callback (`FacilitatorRouter`-compatible)
 *  6. Optional post-settlement `fizzl-fzdl-v1` Merkle delivery-proof + Jev verdict verification
 *     emitting a deterministic SHA-256 `GovernedCommerceProofChain` for `.agent-os-audit.json`
 *     and `PllEscrowTransport`.
 */

import { createHash } from 'node:crypto';
import {
  canonicalDecisionJson,
  computeRequestTermsDigest,
  verifyHybridDecisionReceipt,
  type HybridDecisionReceipt,
  type PqAlgorithm,
  type PqSignatureProvider,
} from '@agent-os-protocol/protocol-core';
import {
  verifyFizzlDeliveryProofForEscrow,
  type FizzlDeliveryProofEnvelope,
} from './delivery-proof-verifier.js';
import {
  evaluatePayeeVerificationGate,
  PayOnceIdempotencyLedger,
  validPayOnceTerms,
  type PayeeVerificationProvider,
  type PayeeVerificationVerdict,
} from './payee-verification.js';
import {
  attachBuyerProofToPaymentPayload,
  parseBuyerRequirementsFrom402,
  type BuyerProofCapabilityPredicate,
  type ConcordiumBuyerProofPayerKey,
  type ConcordiumBuyerProofProvider,
  type X402BuyerProofMinimumLevel,
  type X402PaymentPayloadLike,
  type X402PaymentRequiredLike,
} from './x402-buyer-requirements.js';

export const SELLER_BADGE_INVALID_CODE = 'SELLER_BADGE_INVALID' as const;

export interface GovernedX402PipelineInput {
  resourceUrl: string;
  payableId: string;
  paymentRequired: X402PaymentRequiredLike;
  chosenNetwork: string;
  payerAddress: string;
  payerKey?: ConcordiumBuyerProofPayerKey;
  expectedLegalName?: string;
  amountUsd: number;
  decisionReceipt?: HybridDecisionReceipt;
  /** Optional classical trusted keys forwarded to `verifyHybridDecisionReceipt`. */
  trustedPublicKeys?: readonly string[];
  requireTrustedSigner?: boolean;
  /** Optional Hybrid PQ v1.2 policy settings. */
  requirePostQuantum?: boolean;
  pqProviders?: Partial<Record<PqAlgorithm, PqSignatureProvider>>;
  trustedPqKeyHashes?: readonly string[];
  /** Optional seller badge verifier (e.g. `probeX402DoctorSeller`). */
  verifySellerBadge?: (resourceUrl: string, payTo: string) => Promise<{ valid: boolean; reason?: string }>;
  /** Optional EU Reg 2024/886 VoP provider (e.g. `createPayOnceVopProvider`). */
  vopProvider?: PayeeVerificationProvider;
  /** Optional idempotency ledger preventing duplicate settlement of the same payableId. */
  payOnceLedger?: PayOnceIdempotencyLedger;
  /** Optional `concordium-buyer-proof` provider when the 402 advertises `buyer-requirements`. */
  buyerProofProvider?: ConcordiumBuyerProofProvider;
  /** Optional local wallet capability hint describing the available Concordium credential network. */
  proofNetwork?: 'mainnet' | 'testnet';
  /** Optional local wallet capability hint describing the available Concordium identity provider index. */
  issuerIdentityProviderIndex?: number;
  /** Optional local wallet capability hint listing supported Concordium proof versions. Never serialized. */
  supportedProofVersions?: readonly (1 | 2)[];
  /** Optional local wallet capability hint describing the credential assurance level. Never serialized. */
  issuerAssurance?: X402BuyerProofMinimumLevel;
  /** Optional local wallet capability predicate evaluated before prompting `buyerProofProvider`. Never serialized. */
  canSatisfyBuyerProof?: BuyerProofCapabilityPredicate;
  trustedLinkableOrigins?: readonly string[];
  allowLinkableProofDisclosure?: boolean;
  /** Settlement executor receiving the enriched `PaymentPayload` (with buyer-proof & receipt digest). */
  settlePayment: (ctx: {
    paymentPayload: X402PaymentPayloadLike;
    termsDigest: string;
    decisionReceiptDigest: string;
  }) => Promise<{ ok: true; txHash: string; responseBody?: string | Buffer; deliveryProof?: FizzlDeliveryProofEnvelope } | { ok: false; code: string; reason: string }>;
  /** When true, requires a valid `fizzl-fzdl-v1` Merkle proof (+ optional Jev verdict) after settlement. */
  requireDeliveryProof?: boolean;
  requireJevDelivered?: boolean;
  expectedDailyAnchorRoot?: string;
  referenceDate?: Date;
  allowLoopbackHttp?: boolean;
}

export interface GovernedCommerceProofChain {
  schema: 'agent-os-governed-commerce-proof-chain/v1.2';
  resourceUrl: string;
  payableId: string;
  chosenNetwork: string;
  payTo: string;
  termsDigest: string;
  decisionReceiptDigest: string;
  pqVerified: boolean;
  sellerBadgeVerified: boolean;
  vopVerdict?: PayeeVerificationVerdict;
  buyerProofAttached: boolean;
  buyerProofChallenge?: string;
  txHash: string;
  deliveryProofVerified: boolean;
  deliveryRoot?: string;
  proofChainSha256: string;
}

export type GovernedX402PipelineResult =
  | {
      ok: true;
      stage: 'completed';
      proofChain: GovernedCommerceProofChain;
      paymentPayload: X402PaymentPayloadLike;
    }
  | {
      ok: false;
      stage:
        | 'preflight'
        | 'seller_badge'
        | 'payee_vop'
        | 'approval_receipt'
        | 'buyer_proof'
        | 'settlement'
        | 'delivery_proof';
      code: string;
      reason: string;
      termsDigest?: string;
    };

/**
 * Executes the complete 6-stage fail-closed Agent OS governed x402 commerce pipeline.
 */
export async function payGovernedX402(
  input: GovernedX402PipelineInput,
): Promise<GovernedX402PipelineResult> {
  // Stage 1: Preflight quote & top-level buyer-requirements validation
  const quote = (input.paymentRequired.accepts ?? []).find(
    (q) => q.network === input.chosenNetwork,
  );
  if (!quote) {
    return {
      ok: false,
      stage: 'preflight',
      code: 'NO_MATCHING_QUOTE',
      reason: `402 PaymentRequired does not accept network "${input.chosenNetwork}".`,
    };
  }

  const payable = {
    invoiceId: input.payableId, payTo: quote.payTo, network: input.chosenNetwork,
    asset: quote.asset, amount: quote.amount,
  };
  if (input.payOnceLedger && !validPayOnceTerms(payable)) {
    return {
      ok: false, stage: 'preflight', code: 'PAY_ONCE_INVALID_TERMS',
      reason: 'A PayOnce payment requires a nonempty invoice, network, payee, asset and amount.',
    };
  }

  const buyerReqParsed = parseBuyerRequirementsFrom402(input.paymentRequired, {
    resourceUrl: input.resourceUrl,
    allowLoopbackHttp: input.allowLoopbackHttp,
  });
  if (buyerReqParsed.present && !buyerReqParsed.valid) {
    return {
      ok: false,
      stage: 'preflight',
      code: buyerReqParsed.code,
      reason: buyerReqParsed.errors.join('; '),
    };
  }

  // Stage 2: Optional Seller Concordium badge / CIS-8004 verification
  let sellerBadgeVerified = false;
  if (input.verifySellerBadge) {
    const badgeRes = await input.verifySellerBadge(input.resourceUrl, quote.payTo);
    if (!badgeRes.valid) {
      return {
        ok: false,
        stage: 'seller_badge',
        code: SELLER_BADGE_INVALID_CODE,
        reason: badgeRes.reason ?? 'Seller Concordium badge verification failed.',
      };
    }
    sellerBadgeVerified = true;
  }

  // Stage 3: EU Reg 2024/886 VoP + Pay-Once Idempotency
  let vopVerdict: PayeeVerificationVerdict | undefined;
  if (input.vopProvider && input.expectedLegalName) {
    const vopNetwork: 'ccd:mainnet' | 'ccd:testnet' =
      input.chosenNetwork.includes('testnet') || input.chosenNetwork.includes('4221332d')
        ? 'ccd:testnet'
        : 'ccd:mainnet';
    const vopRes = await evaluatePayeeVerificationGate({
      provider: input.vopProvider,
      request: {
        payTo: quote.payTo,
        expectedLegalName: input.expectedLegalName,
        network: vopNetwork,
      },
      humanDecisionReceipt: input.decisionReceipt,
    });
    vopVerdict = vopRes.verdict;
    if (!vopRes.allowed) {
      return {
        ok: false,
        stage: 'payee_vop',
        code: vopRes.code ?? 'PAYEE_VERIFICATION_FAILED',
        reason: vopRes.error ?? (vopRes.reasons.join('; ') || 'Payee VoP verification refused payment.'),
      };
    }
  }

  const ledger = input.payOnceLedger;
  let reservedIdempotencyKey: string | undefined;
  let reservedToken: string | undefined;
  if (ledger) {
    const resv = ledger.reservePayable(payable);
    if (!resv.ok) {
      return {
        ok: false,
        stage: 'payee_vop',
        code: resv.code,
        reason: resv.error,
      };
    }
    reservedIdempotencyKey = resv.idempotencyKey;
    reservedToken = resv.reservationToken;
  }

  // Guard stages 4 & 4b so any pre-settlement refusal or exception releases ONLY the reservation
  // acquired by this call. Once settlement is invoked, keep the reservation intact for duplicate protection.
  let settlementStarted = false;
  try {
    // Stage 4: Human DecisionReceipt (classical or Hybrid PQ v1.2)
  const termsDigest = computeRequestTermsDigest({
    title: `Governed x402 payment (${input.payableId})`,
    category: 'payment',
    terms: {
      payableId: input.payableId,
      resourceUrl: input.resourceUrl,
      network: input.chosenNetwork,
      payTo: quote.payTo,
      asset: quote.asset,
      amount: quote.amount,
      amountUsd: input.amountUsd,
    },
  });

  if (!input.decisionReceipt) {
    return {
      ok: false,
      stage: 'approval_receipt',
      code: 'APPROVAL_REQUIRED',
      reason: `Missing verified DecisionReceipt for payableId="${input.payableId}".`,
      termsDigest,
    };
  }

  const receiptCheck = await verifyHybridDecisionReceipt(input.decisionReceipt, {
    expectedTermsDigest: termsDigest,
    trustedPublicKeys: input.trustedPublicKeys,
    requireTrustedSigner: input.requireTrustedSigner,
    requirePq: input.requirePostQuantum,
    pqProviders: input.pqProviders,
    trustedPqKeyHashes: input.trustedPqKeyHashes,
    productionMode: Boolean(input.requirePostQuantum),
  });
  if (!receiptCheck.valid) {
    return {
      ok: false,
      stage: 'approval_receipt',
      code: receiptCheck.code ?? 'INVALID_DECISION_RECEIPT',
      reason: receiptCheck.reason ?? 'DecisionReceipt verification failed.',
      termsDigest,
    };
  }

  // Stage 4b: Attach x402 buyer-requirements + concordium-buyer-proof when required
  let paymentPayload: X402PaymentPayloadLike = {
    x402Version: 2,
    accepted: {
      scheme: quote.scheme,
      network: quote.network,
      amount: quote.amount,
      asset: quote.asset,
      payTo: quote.payTo,
    },
    extensions: {
      'agent-os-decision-receipt': {
        receipt: input.decisionReceipt,
      },
    },
  };

  let buyerProofAttached = false;
  let buyerProofChallenge: string | undefined;
  if (buyerReqParsed.present) {
    if (!input.buyerProofProvider) {
      return {
        ok: false,
        stage: 'buyer_proof',
        code: 'buyer_proof_required',
        reason: 'Seller advertised buyer-requirements but no buyerProofProvider was configured.',
        termsDigest,
      };
    }
    const attached = await attachBuyerProofToPaymentPayload({
      paymentRequired: input.paymentRequired,
      paymentPayload,
      resourceUrl: input.resourceUrl,
      payerAddress: input.payerAddress,
      payerKey: input.payerKey,
      proofProvider: input.buyerProofProvider,
      ...(input.proofNetwork !== undefined ? { proofNetwork: input.proofNetwork } : {}),
      ...(input.issuerIdentityProviderIndex !== undefined
        ? { issuerIdentityProviderIndex: input.issuerIdentityProviderIndex }
        : {}),
      ...(input.supportedProofVersions !== undefined
        ? { supportedProofVersions: input.supportedProofVersions }
        : {}),
      ...(input.issuerAssurance !== undefined ? { issuerAssurance: input.issuerAssurance } : {}),
      ...(input.canSatisfyBuyerProof !== undefined
        ? { canSatisfyBuyerProof: input.canSatisfyBuyerProof }
        : {}),
      trustedLinkableOrigins: input.trustedLinkableOrigins,
      allowLinkableProofDisclosure: input.allowLinkableProofDisclosure,
      referenceDate: input.referenceDate,
      allowLoopbackHttp: input.allowLoopbackHttp,
    });
    if (!attached.ok) {
      return {
        ok: false,
        stage: 'buyer_proof',
        code: attached.code,
        reason: attached.reason,
        termsDigest,
      };
    }
    paymentPayload = attached.paymentPayload;
    buyerProofAttached = attached.attached;
    buyerProofChallenge = attached.challenge;
  }

  // Stage 5: Settlement execution
  if (ledger && (!reservedIdempotencyKey || !reservedToken ||
      !ledger.beginSettlement(reservedIdempotencyKey, reservedToken))) {
    return {
      ok: false, stage: 'settlement', code: 'PAY_ONCE_RESERVATION_LOST',
      reason: 'Unable to confirm ownership of the reservation. No payment was submitted.',
      termsDigest,
    };
  }
  settlementStarted = true;
  const settlement = await input.settlePayment({
    paymentPayload,
    termsDigest,
    decisionReceiptDigest: input.decisionReceipt.payload_digest,
  });
  if (!settlement.ok) {
    return {
      ok: false,
      stage: 'settlement',
      code: settlement.code,
      reason: settlement.reason,
      termsDigest,
    };
  }

  if (ledger && reservedIdempotencyKey) {
    const saved = ledger.markSettled(reservedIdempotencyKey, settlement.txHash, reservedToken);
    if (!saved || saved.txHash !== settlement.txHash) {
      return {
        ok: false, stage: 'settlement', code: 'PAY_ONCE_RECONCILIATION_REQUIRED',
        reason: 'Settlement may have completed. Reconcile the transaction before attempting another payment.',
        termsDigest,
      };
    }
  }

  // Stage 6: Optional Fizzl fizzl-fzdl-v1 Merkle delivery proof & Jev verdict verification
  let deliveryProofVerified = false;
  let deliveryRoot: string | undefined;
  if (input.requireDeliveryProof || settlement.deliveryProof) {
    if (!settlement.deliveryProof) {
      return {
        ok: false,
        stage: 'delivery_proof',
        code: 'DELIVERY_PROOF_INVALID',
        reason: 'requireDeliveryProof=true but settlement returned no fizzl-fzdl-v1 deliveryProof.',
        termsDigest,
      };
    }
    const deliveryRes = verifyFizzlDeliveryProofForEscrow({
      escrowId: input.payableId,
      verifierContractSha256: termsDigest,
      envelope: settlement.deliveryProof,
      expectedTxHash: settlement.txHash,
      responseBody: settlement.responseBody ?? '',
      expectedAnchoredRoot: input.expectedDailyAnchorRoot,
      requireJevDelivered: Boolean(input.requireJevDelivered),
    });
    if (!deliveryRes.ok) {
      return {
        ok: false,
        stage: 'delivery_proof',
        code: deliveryRes.code ?? 'DELIVERY_PROOF_INVALID',
        reason: deliveryRes.error ?? 'Fizzl delivery proof verification failed.',
        termsDigest,
      };
    }
    deliveryProofVerified = true;
    deliveryRoot = settlement.deliveryProof.root;
  }

  const chainBody = {
    schema: 'agent-os-governed-commerce-proof-chain/v1.2' as const,
    resourceUrl: input.resourceUrl,
    payableId: input.payableId,
    chosenNetwork: input.chosenNetwork,
    payTo: quote.payTo,
    termsDigest,
    decisionReceiptDigest: input.decisionReceipt.payload_digest,
    pqVerified: receiptCheck.pqVerified,
    sellerBadgeVerified,
    ...(vopVerdict ? { vopVerdict } : {}),
    buyerProofAttached,
    ...(buyerProofChallenge ? { buyerProofChallenge } : {}),
    txHash: settlement.txHash,
    deliveryProofVerified,
    ...(deliveryRoot ? { deliveryRoot } : {}),
  };

  const proofChainSha256 = createHash('sha256')
    .update(canonicalDecisionJson(chainBody), 'utf8')
    .digest('hex');

  return {
    ok: true,
    stage: 'completed',
    proofChain: { ...chainBody, proofChainSha256 },
    paymentPayload,
  };
  } finally {
    if (!settlementStarted && ledger && reservedIdempotencyKey) {
      ledger.releaseUnsentReservation(reservedIdempotencyKey, reservedToken);
    }
  }
}
