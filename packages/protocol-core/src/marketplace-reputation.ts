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

import {
  verifyDecisionReceipt,
  type DecisionReceipt,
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
  buyerDid: string;
  escrowId: string;
  escrowState: 'released' | 'settled_by_arbitration' | 'refunded';
  verdict: VerificationVerdict;
  buyerDecisionReceipt: DecisionReceipt;
  recordedAt: string;
}

export interface ReputationProofBinding {
  artifactSha256?: string;
  publisherDid?: string;
  listingId?: string;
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
    if (expectedPublisher && proof.publisherDid && proof.publisherDid.trim() !== expectedPublisher) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'PUBLISHER_DID_MISMATCH' });
      continue;
    }
    if (expectedListingId && proof.listingId && proof.listingId.trim() !== expectedListingId) {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'LISTING_ID_MISMATCH' });
      continue;
    }
    if (!proof.verdict || typeof proof.verdict.passed !== 'boolean') {
      rejectedProofs.push({ proofId: proof.proofId, reason: 'INVALID_VERDICT' });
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
