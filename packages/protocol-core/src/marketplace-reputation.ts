// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Federated Marketplace Revocation & Proof-Backed Anti-Sybil Reputation
 * (`@agent-os-protocol/protocol-core` — Phase 16 / AO-16B).
 *
 * Reputation scores are derived EXCLUSIVELY from cryptographically verified
 * `DecisionReceipt`s + `VerificationVerdict`s tied to distinct verified buyer DIDs
 * and settled escrow IDs — unsigned star ratings and Sybil duplicates fail closed.
 */

import { createHash } from 'node:crypto';
import {
  canonicalDecisionJson,
  computeRequestTermsDigest,
  extractRequestTerms,
  verifyDecisionReceipt,
  type DecisionReceipt,
  type RequestTermsDigestInput,
} from './decision-receipts.js';
import {
  verifyMarketplacePackage,
  type SignedMarketplaceManifest,
  type VerifyMarketplacePackageResult,
} from './marketplace-manifest.js';
import type { VerificationVerdict } from './task-verifiers.js';

export interface PublisherRevocationList {
  /** Revoked publisher DIDs (e.g. `did:ccd:mainnet:compromised-pub`). */
  revokedPublisherDids: string[];
  /** Revoked SHA-256 artifact digests (lowercase 64-char hex). */
  revokedArtifactSha256s: string[];
  /** Optional key-rotation map: publisherDid -> active publicKeyPem. */
  activePublisherKeys?: Record<string, string>;
  updatedAt?: string;
}

export type RevocationAwareVerifyResult =
  | (Omit<VerifyMarketplacePackageResult, 'code'> & {
      code?:
        | VerifyMarketplacePackageResult['code']
        | 'PUBLISHER_REVOKED'
        | 'PACKAGE_DIGEST_REVOKED'
        | 'PUBLISHER_KEY_ROTATED_MISMATCH';
    });

/**
 * Offline verification of an `agent-os-package/v1` artifact against optional
 * publisher revocation and key-rotation lists (strictly fail-closed).
 */
export function verifyMarketplacePackageWithRevocation(
  manifest: SignedMarketplaceManifest,
  artifactContent: string,
  revocationList?: PublisherRevocationList,
  options?: { minSafetyScore?: number },
): RevocationAwareVerifyResult {
  const base = verifyMarketplacePackage(manifest, artifactContent, options);
  if (!base.valid) return base;

  if (revocationList) {
    const revokedDids = new Set(revocationList.revokedPublisherDids.map((d) => d.trim()));
    if (revokedDids.has(manifest.publisherDid.trim())) {
      return {
        valid: false,
        code: 'PUBLISHER_REVOKED',
        errors: [`Publisher DID is revoked: ${manifest.publisherDid}`],
        safetyReport: base.safetyReport,
      };
    }

    const revokedDigests = new Set(revocationList.revokedArtifactSha256s.map((h) => h.trim().toLowerCase()));
    if (revokedDigests.has(manifest.artifactSha256.trim().toLowerCase())) {
      return {
        valid: false,
        code: 'PACKAGE_DIGEST_REVOKED',
        errors: [`Package artifact SHA-256 is revoked: ${manifest.artifactSha256}`],
        safetyReport: base.safetyReport,
      };
    }

    const expectedKeyPem = revocationList.activePublisherKeys?.[manifest.publisherDid];
    if (expectedKeyPem && manifest.signature.publicKeyPem) {
      if (expectedKeyPem.trim() !== manifest.signature.publicKeyPem.trim()) {
        return {
          valid: false,
          code: 'PUBLISHER_KEY_ROTATED_MISMATCH',
          errors: [`Manifest signed with rotated/stale public key for ${manifest.publisherDid}`],
          safetyReport: base.safetyReport,
        };
      }
    }
  }

  return base;
}

export interface VerifiedReputationProof {
  proofId: string;
  packageId: string;
  artifactSha256: string;
  /** Optional durable listing incarnation ID bound to this proof. */
  listingId?: string;
  /** Optional verified publisher DID bound to this proof. */
  publisherDid?: string;
  /** Optional canonical terms preimage signed via `buyerDecisionReceipt.payload.terms_digest`. */
  signedTerms?: RequestTermsDigestInput;
  buyerDid: string;
  escrowId: string;
  escrowState: 'released' | 'settled_by_arbitration' | 'refunded';
  verdict: VerificationVerdict;
  buyerDecisionReceipt: DecisionReceipt;
  recordedAt: string;
}

export interface ClaimedProofOwner {
  listingId: string;
  publisherDid: string;
  artifactSha256: string;
  packageId?: string;
  buyerDid?: string;
  /** True when established via an authoritative `recordVerifiedPurchase` ledger entry. */
  verifiedPurchase?: boolean;
}

export interface ReputationProofBinding {
  artifactSha256?: string;
  publisherDid?: string;
  listingId?: string;
  /** Require explicit matching `proof.listingId` and `proof.publisherDid` fields. */
  requireExplicitListingBinding?: boolean;
  /** Require `proof.signedTerms` matching `buyerDecisionReceipt.payload.terms_digest` and target binding. */
  requireSignedTerms?: boolean;
  /**
   * Require EVERY proof to be cryptographically attributed to this listing via EITHER:
   *  1. An authoritative recorded purchase in `claimedProofOwners` (`escrow:<id>` with `verifiedPurchase: true`)
   *     matching the exact `(listingId, publisherDid, packageId, artifactSha256, buyerDid)` tuple, OR
   *  2. A verified `proof.signedTerms` preimage hashing to `buyerDecisionReceipt.payload.terms_digest`
   *     and binding `(packageId, artifactSha256, listingId, publisherDid)`.
   */
  requireVerifiedAttribution?: boolean;
  /** Authoritative prior attributions keyed by `escrow:<id>`, `proof:<id>`, or `receipt:<digest>`. */
  claimedProofOwners?: ReadonlyMap<string, ClaimedProofOwner>;
}

/** Deterministic SHA-256 fingerprint over a `DecisionReceipt`'s canonical payload + signature. */
export function computeReputationProofReceiptDigest(receipt: DecisionReceipt): string {
  return createHash('sha256')
    .update(
      `agent-os-reputation-receipt-v1:${canonicalDecisionJson(receipt.payload)}:${String(receipt.signature ?? '')}`,
      'utf8',
    )
    .digest('hex');
}

export interface RejectedReputationProof {
  proofId: string;
  reason: string;
}

export interface ProofBackedReputationSummary {
  packageId: string;
  verifiedBuyerCount: number;
  passedVerdicts: number;
  failedVerdicts: number;
  /** Ratio of passed verdicts across unique verified buyers (0..1). */
  passRate: number;
  /** Composite 0..100 trust score weighted by unique verified buyer volume and pass rate. */
  trustScore: number;
  rejectedProofs: RejectedReputationProof[];
}

/**
 * Compute deterministic, anti-Sybil reputation strictly from cryptographically verified
 * buyer `DecisionReceipt`s + `VerificationVerdict`s + settled escrows.
 *
 * Rules:
 *  - Every proof MUST carry a valid cryptographic `DecisionReceipt` (`verifyDecisionReceipt`).
 *  - Receipt `decided_by` must match `buyerDid`.
 *  - At most ONE reputation vote per distinct `buyerDid` per `packageId` (blocks Sybil stuffing).
 *  - Duplicate `escrowId` entries are rejected.
 */
export async function computeProofBackedReputation(
  packageId: string,
  proofs: VerifiedReputationProof[],
  binding?: ReputationProofBinding,
): Promise<ProofBackedReputationSummary> {
  const seenBuyers = new Set<string>();
  const seenEscrows = new Set<string>();
  const rejectedProofs: RejectedReputationProof[] = [];

  let passedVerdicts = 0;
  let failedVerdicts = 0;

  const expectedSha = binding?.artifactSha256?.trim().toLowerCase();
  const expectedPublisher = binding?.publisherDid?.trim();
  const expectedListingId = binding?.listingId?.trim();
  const requireExplicit = Boolean(binding?.requireExplicitListingBinding);
  const requireSignedTerms = Boolean(binding?.requireSignedTerms);
  const requireVerifiedAttribution = Boolean(binding?.requireVerifiedAttribution);
  const claimedProofOwners = binding?.claimedProofOwners;

  for (const proof of proofs) {
    if (!proof || typeof proof !== 'object') {
      rejectedProofs.push({ proofId: 'unknown', reason: 'INVALID_PROOF_OBJECT' });
      continue;
    }
    if (proof.packageId !== packageId) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'PACKAGE_ID_MISMATCH' });
      continue;
    }
    if (!proof.buyerDid?.trim() || !proof.escrowId?.trim()) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'MISSING_BUYER_OR_ESCROW_ID' });
      continue;
    }
    const proofSha = typeof proof.artifactSha256 === 'string' ? proof.artifactSha256.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(proofSha)) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'INVALID_ARTIFACT_SHA256' });
      continue;
    }
    if (expectedSha && proofSha !== expectedSha) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'ARTIFACT_SHA256_MISMATCH' });
      continue;
    }
    const proofPublisher = typeof proof.publisherDid === 'string' ? proof.publisherDid.trim() : '';
    const proofListingId = typeof proof.listingId === 'string' ? proof.listingId.trim() : '';
    if (expectedPublisher) {
      if (proofPublisher && proofPublisher !== expectedPublisher) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'PUBLISHER_DID_MISMATCH' });
        continue;
      }
      if (requireExplicit && !proofPublisher) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'MISSING_PUBLISHER_DID' });
        continue;
      }
    }
    if (expectedListingId) {
      if (proofListingId && proofListingId !== expectedListingId) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'LISTING_ID_MISMATCH' });
        continue;
      }
      if (requireExplicit && !proofListingId) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'MISSING_LISTING_ID' });
        continue;
      }
    }
    if (!proof.verdict || typeof proof.verdict.passed !== 'boolean') {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'INVALID_VERDICT' });
      continue;
    }
    if (binding && proof.verdict.taskId && proof.verdict.taskId !== proof.escrowId) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'VERDICT_ESCROW_MISMATCH' });
      continue;
    }
    const verdictSha =
      typeof proof.verdict.artifactSha256 === 'string' ? proof.verdict.artifactSha256.trim().toLowerCase() : '';
    if (verdictSha && verdictSha !== proofSha) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'VERDICT_ARTIFACT_MISMATCH' });
      continue;
    }
    if (expectedSha && verdictSha && verdictSha !== expectedSha) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'VERDICT_ARTIFACT_MISMATCH' });
      continue;
    }
    if (seenEscrows.has(proof.escrowId)) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'DUPLICATE_ESCROW_PROOF' });
      continue;
    }
    if (seenBuyers.has(proof.buyerDid)) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'DUPLICATE_BUYER_SYBIL_BLOCKED' });
      continue;
    }
    if (!proof.buyerDecisionReceipt?.payload || proof.buyerDecisionReceipt.payload.decided_by !== proof.buyerDid) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'SIGNER_BUYER_DID_MISMATCH' });
      continue;
    }
    if (binding && proof.buyerDecisionReceipt.payload.decision !== 'approved') {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'RECEIPT_DECISION_NOT_APPROVED' });
      continue;
    }
    if (
      binding &&
      proof.buyerDecisionReceipt.payload.agent_id &&
      proof.buyerDecisionReceipt.payload.agent_id !== packageId
    ) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'RECEIPT_PACKAGE_MISMATCH' });
      continue;
    }
    if (
      binding &&
      proof.buyerDecisionReceipt.payload.request_id &&
      proof.buyerDecisionReceipt.payload.request_id !== proof.escrowId
    ) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'RECEIPT_ESCROW_MISMATCH' });
      continue;
    }
    let hasVerifiedSignedTerms = false;
    if (proof.signedTerms !== undefined || requireSignedTerms) {
      if (!proof.signedTerms || typeof proof.signedTerms !== 'object') {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'MISSING_SIGNED_TERMS' });
        continue;
      }
      const computedTermsDigest = computeRequestTermsDigest(proof.signedTerms);
      if (computedTermsDigest !== proof.buyerDecisionReceipt.payload.terms_digest) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'SIGNED_TERMS_DIGEST_MISMATCH' });
        continue;
      }
      const structuredTerms = extractRequestTerms(proof.signedTerms);
      if (!structuredTerms) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'SIGNED_TERMS_MISSING_STRUCTURED_TERMS' });
        continue;
      }
      if (structuredTerms.packageId !== packageId) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'SIGNED_TERMS_PACKAGE_MISMATCH' });
        continue;
      }
      const termsSha =
        typeof structuredTerms.artifactSha256 === 'string'
          ? structuredTerms.artifactSha256.trim().toLowerCase()
          : '';
      if (termsSha !== proofSha) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'SIGNED_TERMS_ARTIFACT_MISMATCH' });
        continue;
      }
      const termsPublisher =
        typeof structuredTerms.publisherDid === 'string' ? structuredTerms.publisherDid.trim() : '';
      if (expectedPublisher && termsPublisher !== expectedPublisher) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'SIGNED_TERMS_PUBLISHER_MISMATCH' });
        continue;
      }
      const termsListingId =
        typeof structuredTerms.listingId === 'string' ? structuredTerms.listingId.trim() : '';
      if (expectedListingId && termsListingId !== expectedListingId) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'SIGNED_TERMS_LISTING_MISMATCH' });
        continue;
      }
      hasVerifiedSignedTerms = Boolean(
        (!expectedPublisher || termsPublisher === expectedPublisher) &&
          (!expectedListingId || termsListingId === expectedListingId),
      );
    }
    let hasVerifiedRecordedPurchase = false;
    if (claimedProofOwners && claimedProofOwners.size > 0) {
      const receiptDigest = computeReputationProofReceiptDigest(proof.buyerDecisionReceipt);
      const ownerMatches = (owner: ClaimedProofOwner | undefined): boolean => {
        if (!owner) return true;
        if (expectedListingId && owner.listingId !== expectedListingId) return false;
        if (expectedPublisher && owner.publisherDid !== expectedPublisher) return false;
        if (expectedSha && owner.artifactSha256.trim().toLowerCase() !== expectedSha) return false;
        if (owner.packageId && owner.packageId !== packageId) return false;
        if (owner.buyerDid && owner.buyerDid !== proof.buyerDid.trim()) return false;
        return true;
      };
      const escrowOwner = claimedProofOwners.get(`escrow:${proof.escrowId.trim()}`);
      const proofOwner = claimedProofOwners.get(`proof:${proof.proofId.trim()}`);
      const receiptOwner = claimedProofOwners.get(`receipt:${receiptDigest}`);
      if (!ownerMatches(escrowOwner) || !ownerMatches(proofOwner) || !ownerMatches(receiptOwner)) {
        rejectedProofs.push({ proofId: proof.proofId, reason: 'PROOF_BOUND_TO_OTHER_LISTING' });
        continue;
      }
      if (
        escrowOwner &&
        escrowOwner.verifiedPurchase === true &&
        ownerMatches(escrowOwner) &&
        (!expectedListingId || escrowOwner.listingId === expectedListingId) &&
        (!expectedPublisher || escrowOwner.publisherDid === expectedPublisher)
      ) {
        hasVerifiedRecordedPurchase = true;
      }
    }
    if (requireVerifiedAttribution && !hasVerifiedSignedTerms && !hasVerifiedRecordedPurchase) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'MISSING_VERIFIED_PURCHASE_OR_SIGNED_TERMS' });
      continue;
    }

    const receiptCheck = await verifyDecisionReceipt(proof.buyerDecisionReceipt);
    if (!receiptCheck.valid) {
      rejectedProofs.push({
        proofId: proof.proofId,
        reason: `INVALID_BUYER_RECEIPT: ${receiptCheck.reason || 'signature verification failed'}`,
      });
      continue;
    }

    seenBuyers.add(proof.buyerDid);
    seenEscrows.add(proof.escrowId);
    if (proof.verdict.passed && proof.escrowState !== 'refunded') {
      passedVerdicts += 1;
    } else {
      failedVerdicts += 1;
    }
  }

  const verifiedBuyerCount = passedVerdicts + failedVerdicts;
  const passRate = verifiedBuyerCount > 0 ? Number((passedVerdicts / verifiedBuyerCount).toFixed(4)) : 0;
  // Bayesian smoothing with neutral prior so 1/1 doesn't falsely outrank 10/10
  const smoothed = verifiedBuyerCount > 0 ? (passedVerdicts + 1) / (verifiedBuyerCount + 2) : 0;
  const trustScore = Math.round(smoothed * 100);

  return {
    packageId,
    verifiedBuyerCount,
    passedVerdicts,
    failedVerdicts,
    passRate,
    trustScore,
    rejectedProofs,
  };
}
