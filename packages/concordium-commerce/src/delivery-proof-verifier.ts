// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Proof-of-Delivery SHA-256 & Merkle Inclusion Verifier
 * (`@agent-os-protocol/concordium-commerce` — Phase 22 / AO-22C).
 *
 * Verifies cryptographic delivery proofs (compatible with facilitator `GET /delivery/:tx`
 * response hashes + daily Concordium mainnet Merkle roots) and emits a canonical
 * `VerificationVerdict` ready to gate `VerifierGatedEscrowEngine` / `PllEscrowTransport`.
 */

import { createHash } from 'node:crypto';
import { canonicalDecisionJson, type VerificationVerdict } from '@agent-os-protocol/protocol-core';
import { validateFacilitatorUrl } from './facilitator-registry.js';

export const DELIVERY_HASH_MISMATCH_CODE = 'DELIVERY_HASH_MISMATCH' as const;
export const DELIVERY_PROOF_INVALID_CODE = 'DELIVERY_PROOF_INVALID' as const;

export interface DeliveryMerkleStep {
  position: 'left' | 'right';
  hash: string;
}

export interface DeliveryProofVerificationInput {
  escrowId: string;
  verifierContractSha256: string;
  txHash: string;
  responseBody: string | Buffer;
  expectedDeliverySha256: string;
  paymentCommitment?: string;
  merkleProof?: readonly DeliveryMerkleStep[];
  expectedDailyRoot?: string;
  verifiedAt?: string;
}

export interface DeliveryProofVerificationResult {
  ok: boolean;
  code?: typeof DELIVERY_HASH_MISMATCH_CODE | typeof DELIVERY_PROOF_INVALID_CODE;
  computedDeliverySha256: string;
  leafHash: string;
  merkleVerified: boolean;
  verdict: VerificationVerdict;
  error?: string;
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function computeDeliveryResponseSha256(responseBody: string | Buffer): string {
  return sha256Hex(responseBody);
}

export function computeDeliveryLeafHash(input: {
  txHash: string;
  deliverySha256: string;
  paymentCommitment?: string;
}): string {
  return sha256Hex(
    `agent-os-delivery-leaf-v1:${canonicalDecisionJson({
      txHash: input.txHash.trim().toLowerCase(),
      deliverySha256: input.deliverySha256.trim().toLowerCase(),
      ...(input.paymentCommitment ? { paymentCommitment: input.paymentCommitment.trim().toLowerCase() } : {}),
    })}`,
  );
}

function hashMerklePair(leftHex: string, rightHex: string): string {
  return sha256Hex(`agent-os-delivery-node-v1:${leftHex.toLowerCase()}:${rightHex.toLowerCase()}`);
}

/**
 * Deterministic binary SHA-256 Merkle tree & inclusion proof builder for delivery batches.
 */
export function buildDeliveryMerkleProof(
  leaves: readonly string[],
  targetIndex: number,
): { root: string; leaf: string; proof: DeliveryMerkleStep[] } {
  if (leaves.length === 0) {
    throw new Error('Cannot build delivery Merkle proof from empty leaf list.');
  }
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= leaves.length) {
    throw new Error(`Invalid targetIndex ${targetIndex} for ${leaves.length} leaves.`);
  }

  let level = leaves.map((l) => l.trim().toLowerCase());
  let idx = targetIndex;
  const proof: DeliveryMerkleStep[] = [];

  while (level.length > 1) {
    const nextLevel: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : left;
      if (i === idx || i + 1 === idx) {
        if (idx % 2 === 0) {
          proof.push({ position: 'right', hash: right });
        } else {
          proof.push({ position: 'left', hash: left });
        }
      }
      nextLevel.push(hashMerklePair(left, right));
    }
    level = nextLevel;
    idx = Math.floor(idx / 2);
  }

  return {
    root: level[0],
    leaf: leaves[targetIndex].trim().toLowerCase(),
    proof,
  };
}

export function verifyDeliveryMerkleProof(input: {
  leafHash: string;
  proof: readonly DeliveryMerkleStep[];
  expectedRoot: string;
}): boolean {
  if (!/^[a-f0-9]{64}$/i.test(input.leafHash) || !/^[a-f0-9]{64}$/i.test(input.expectedRoot)) {
    return false;
  }
  let current = input.leafHash.toLowerCase();
  for (const step of input.proof) {
    if (!/^[a-f0-9]{64}$/i.test(step.hash)) return false;
    current =
      step.position === 'left'
        ? hashMerklePair(step.hash, current)
        : hashMerklePair(current, step.hash);
  }
  return current === input.expectedRoot.toLowerCase();
}

/**
 * Verifies a seller delivery payload against its expected SHA-256 hash and optional
 * daily Merkle root, emitting a `VerificationVerdict` directly consumable by
 * `PllEscrowTransport.releaseOnVerdict()`.
 */
export function verifyDeliveryProofForEscrow(
  input: DeliveryProofVerificationInput,
): DeliveryProofVerificationResult {
  const verifiedAt = input.verifiedAt ?? new Date().toISOString();
  const computedDeliverySha256 = computeDeliveryResponseSha256(input.responseBody);
  const expectedSha = input.expectedDeliverySha256.trim().toLowerCase();
  const leafHash = computeDeliveryLeafHash({
    txHash: input.txHash,
    deliverySha256: computedDeliverySha256,
    paymentCommitment: input.paymentCommitment,
  });

  const makeVerdict = (passed: boolean, summary: string): VerificationVerdict => ({
    verdictId: `verdict_delivery_${createHash('sha256').update(`${input.escrowId}:${leafHash}`).digest('hex').slice(0, 12)}`,
    taskId: input.escrowId,
    verifierId: 'x402-delivery-merkle-proof',
    kind: 'json-schema',
    passed,
    artifactSha256: computedDeliverySha256,
    summary,
    executedAt: verifiedAt,
    durationMs: 1,
  });

  if (computedDeliverySha256 !== expectedSha) {
    const error = `Delivery SHA-256 mismatch: expected ${expectedSha}, computed ${computedDeliverySha256}.`;
    return {
      ok: false,
      code: DELIVERY_HASH_MISMATCH_CODE,
      computedDeliverySha256,
      leafHash,
      merkleVerified: false,
      verdict: makeVerdict(false, error),
      error,
    };
  }

  let merkleVerified = false;
  if (input.expectedDailyRoot) {
    if (!input.merkleProof) {
      const error = 'Missing Merkle inclusion proof for anchored daily delivery root.';
      return {
        ok: false,
        code: DELIVERY_PROOF_INVALID_CODE,
        computedDeliverySha256,
        leafHash,
        merkleVerified: false,
        verdict: makeVerdict(false, error),
        error,
      };
    }
    merkleVerified = verifyDeliveryMerkleProof({
      leafHash,
      proof: input.merkleProof,
      expectedRoot: input.expectedDailyRoot,
    });
    if (!merkleVerified) {
      const error = `Delivery Merkle inclusion proof failed against daily root ${input.expectedDailyRoot}.`;
      return {
        ok: false,
        code: DELIVERY_PROOF_INVALID_CODE,
        computedDeliverySha256,
        leafHash,
        merkleVerified: false,
        verdict: makeVerdict(false, error),
        error,
      };
    }
  }

  const summary = merkleVerified
    ? `Verified delivery SHA-256 (${computedDeliverySha256.slice(0, 12)}…) & Merkle inclusion under daily root ${input.expectedDailyRoot!.slice(0, 12)}….`
    : `Verified delivery SHA-256 (${computedDeliverySha256.slice(0, 12)}…) for tx ${input.txHash.slice(0, 12)}….`;

  return {
    ok: true,
    computedDeliverySha256,
    leafHash,
    merkleVerified,
    verdict: makeVerdict(true, summary),
  };
}

export interface DeliveryProofFeedResponse {
  ok: boolean;
  schemaReady: true;
  txHash: string;
  deliverySha256?: string;
  dailyRoot?: string;
  merkleProof?: DeliveryMerkleStep[];
  endpointUrl: string;
  error?: string;
}

/**
 * SSRF-guarded pluggable HTTP hook for facilitator `GET /delivery/:tx` Merkle proof endpoints.
 * Kept generic & un-hardcoded until upstream facilitators publish their live production schema.
 */
export async function fetchDeliveryProofFromFeed(input: {
  baseUrl: string;
  txHash: string;
  pathTemplate?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<DeliveryProofFeedResponse> {
  const checked = validateFacilitatorUrl(input.baseUrl, { allowLoopback: input.allowLoopback });
  if (!checked.ok) {
    return {
      ok: false,
      schemaReady: true,
      txHash: input.txHash,
      endpointUrl: input.baseUrl,
      error: `Blocked delivery proof feed URL: ${checked.error}`,
    };
  }
  const tpl = input.pathTemplate ?? '/delivery/:tx';
  const path = tpl.replace(':tx', encodeURIComponent(input.txHash));
  const endpointUrl = `${checked.normalizedUrl}${path.startsWith('/') ? path : `/${path}`}`;
  const fetchFn = input.fetchImpl ?? fetch;

  try {
    const res = await fetchFn(endpointUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(input.timeoutMs ?? 10_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        schemaReady: true,
        txHash: input.txHash,
        endpointUrl,
        error: `Delivery proof feed returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const deliverySha256 =
      typeof body.delivery_sha256 === 'string'
        ? body.delivery_sha256
        : typeof body.deliverySha256 === 'string'
          ? body.deliverySha256
          : typeof body.hash === 'string'
            ? body.hash
            : undefined;
    const dailyRoot =
      typeof body.daily_root === 'string'
        ? body.daily_root
        : typeof body.dailyRoot === 'string'
          ? body.dailyRoot
          : typeof body.root === 'string'
            ? body.root
            : undefined;
    const rawProof = body.merkle_proof ?? body.merkleProof ?? body.proof;
    const merkleProof = Array.isArray(rawProof) ? (rawProof as DeliveryMerkleStep[]) : undefined;
    return {
      ok: Boolean(deliverySha256),
      schemaReady: true,
      txHash: input.txHash,
      ...(deliverySha256 ? { deliverySha256 } : {}),
      ...(dailyRoot ? { dailyRoot } : {}),
      ...(merkleProof ? { merkleProof } : {}),
      endpointUrl,
      ...(!deliverySha256 ? { error: 'Delivery proof feed response missing delivery_sha256/hash field.' } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      schemaReady: true,
      txHash: input.txHash,
      endpointUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
