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
export const DELIVERY_LEAF_MISMATCH_CODE = 'DELIVERY_LEAF_MISMATCH' as const;
export const DELIVERY_TX_MISMATCH_CODE = 'DELIVERY_TX_MISMATCH' as const;
export const DELIVERY_RESOURCE_MISMATCH_CODE = 'DELIVERY_RESOURCE_MISMATCH' as const;
export const DELIVERY_JEV_NOT_DELIVERED_CODE = 'DELIVERY_JEV_NOT_DELIVERED' as const;
export const DELIVERY_JEV_UNCLEAR_CODE = 'DELIVERY_JEV_UNCLEAR' as const;

export const AGENT_OS_DELIVERY_PROFILE = 'agent-os-delivery-v1' as const;
export const FIZZL_DELIVERY_PROFILE = 'fizzl-fzdl-v1' as const;
export type DeliveryProofProfile = typeof AGENT_OS_DELIVERY_PROFILE | typeof FIZZL_DELIVERY_PROFILE;

/**
 * Live Fizzl `GET /delivery/:tx` TypeSafe Jev `delivered/v1` verdicts (`"yes" | "no" | "unsure"`),
 * plus backward-compatible legacy aliases (`"delivered" | "not_what_was_paid_for" | "unclear"`).
 */
export type FizzlJevVerdict =
  | 'yes'
  | 'no'
  | 'unsure'
  | 'delivered'
  | 'not_what_was_paid_for'
  | 'unclear';

export interface FizzlJevJudgment {
  verdict: FizzlJevVerdict;
  p: number;
  by: string;
  q: string;
}

export interface FizzlDeliveryRecord {
  v: 1;
  day: string;
  at: string;
  network: string;
  /** Concordium payment transaction hash (64-char hex in production). */
  tx: string;
  /** Payment fingerprint (e.g. `x402r:...`), also used as the tree `key`. */
  fingerprint: string;
  /** `sha256(salt + ":" + url)` live (or `sha256(url)` in unsalted vectors). */
  resource_sha256: string;
  /** Legacy/optional raw resource URL if present on older fixtures. */
  resource?: string;
  status: number;
  body_sha256: string;
  jev: FizzlJevJudgment | null;
  [extra: string]: unknown;
}

export interface FizzlMerklePathStep {
  /** Side of the sibling node (`"L"` = sibling is left child, `"R"` = sibling is right child). */
  s: 'L' | 'R';
  /** 32-byte lowercase hex sibling hash. */
  h: string;
}

export interface FizzlDeliveryProofEnvelope {
  key: string;
  record: FizzlDeliveryRecord;
  leaf: string;
  path: FizzlMerklePathStep[];
  root: string;
  day: string;
  anchor: { tx: string } | null;
}

export interface FizzlDailyAnchorMemo {
  FZDL: 1;
  index: 'Fizzl deliveries';
  day: string;
  records: number;
  root: string;
  verify: string;
}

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
  profile?: DeliveryProofProfile;
  txHash: string;
  deliverySha256?: string;
  dailyRoot?: string;
  merkleProof?: DeliveryMerkleStep[];
  fizzlEnvelope?: FizzlDeliveryProofEnvelope;
  endpointUrl: string;
  error?: string;
}

// ============================================================================
// Profile 2: `fizzl-fzdl-v1` (Fizzl Deliveries + Trust Index RFC-6962 Binary Merkle + Jev)
// ============================================================================

/**
 * Computes the `fizzl-fzdl-v1` `resource_sha256` commitment:
 *   - Live (salted, buyer holds salt from seller reply): `sha256(salt + ":" + url)`
 *   - Unsalted test vectors: `sha256(url)`
 */
export function computeFizzlResourceSha256(url: string, salt?: string): string {
  return sha256Hex(salt !== undefined ? `${salt}:${url}` : url);
}

/**
 * Computes the `fizzl-fzdl-v1` leaf hash:
 *   `sha256(0x00 || utf8(JSON.stringify([key, record])))`
 * Preserves exact JS property insertion order of `record` (do NOT re-sort keys).
 */
export function computeFizzlDeliveryLeafHash(key: string, record: FizzlDeliveryRecord): string {
  const payload = Buffer.from(JSON.stringify([key, record]), 'utf8');
  return createHash('sha256')
    .update(Buffer.concat([Buffer.from([0x00]), payload]))
    .digest('hex');
}

/**
 * Computes a `fizzl-fzdl-v1` internal node hash over raw 32-byte child hashes:
 *   `sha256(0x01 || left32 || right32)`
 */
export function hashFizzlMerkleNode(leftHex: string, rightHex: string): string {
  if (!/^[0-9a-f]{64}$/i.test(leftHex) || !/^[0-9a-f]{64}$/i.test(rightHex)) {
    throw new Error('Fizzl Merkle node inputs must be 32-byte (64-char) hex strings.');
  }
  return createHash('sha256')
    .update(Buffer.concat([Buffer.from([0x01]), Buffer.from(leftHex, 'hex'), Buffer.from(rightHex, 'hex')]))
    .digest('hex');
}

/**
 * Builds a deterministic `fizzl-fzdl-v1` Merkle tree:
 *   - Entries sorted lexicographically by `key`
 *   - `leaf = sha256(0x00 || utf8(JSON.stringify([key, record])))`
 *   - `node = sha256(0x01 || left32 || right32)`
 *   - Odd trailing node moves up unchanged (NOT duplicated)
 *   - Path step `s: "L" | "R"` indicates the side of the sibling hash
 */
export function buildFizzlDeliveryMerkleTree(
  entries: ReadonlyArray<{ key: string; record: FizzlDeliveryRecord }>,
): {
  profile: typeof FIZZL_DELIVERY_PROFILE;
  root: string;
  orderedKeys: string[];
  leaves: string[];
  getProof: (key: string) => {
    key: string;
    record: FizzlDeliveryRecord;
    leaf: string;
    path: FizzlMerklePathStep[];
    root: string;
  };
} {
  if (entries.length === 0) {
    throw new Error('Cannot build fizzl-fzdl-v1 Merkle tree from empty entry list.');
  }
  const sorted = [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const leaves = sorted.map((e) => computeFizzlDeliveryLeafHash(e.key, e.record));

  const levels: string[][] = [leaves];
  while (levels[levels.length - 1]!.length > 1) {
    const cur = levels[levels.length - 1]!;
    const next: string[] = [];
    for (let i = 0; i < cur.length; i += 2) {
      if (i + 1 < cur.length) {
        next.push(hashFizzlMerkleNode(cur[i]!, cur[i + 1]!));
      } else {
        // Odd node moves up unchanged (NOT duplicated)
        next.push(cur[i]!);
      }
    }
    levels.push(next);
  }

  const root = levels[levels.length - 1]![0]!;
  return {
    profile: FIZZL_DELIVERY_PROFILE,
    root,
    orderedKeys: sorted.map((e) => e.key),
    leaves,
    getProof(targetKey: string) {
      let idx = sorted.findIndex((e) => e.key === targetKey);
      if (idx === -1) {
        throw new Error(`Key '${targetKey}' not found in fizzl-fzdl-v1 Merkle tree.`);
      }
      const entry = sorted[idx]!;
      const leaf = leaves[idx]!;
      const path: FizzlMerklePathStep[] = [];
      for (let lvl = 0; lvl < levels.length - 1; lvl += 1) {
        const nodes = levels[lvl]!;
        if (idx % 2 === 0) {
          if (idx + 1 < nodes.length) {
            path.push({ s: 'R', h: nodes[idx + 1]! });
          }
          // When idx is the odd trailing node, it promoted unchanged (no sibling step emitted)
        } else {
          path.push({ s: 'L', h: nodes[idx - 1]! });
        }
        idx = Math.floor(idx / 2);
      }
      return { key: entry.key, record: entry.record, leaf, path, root };
    },
  };
}

/**
 * Verifies a `fizzl-fzdl-v1` Merkle inclusion proof (`path: [{ s: "L"|"R", h }]`) over raw 32-byte hashes.
 */
export function verifyFizzlDeliveryMerkleProof(input: {
  leafHash: string;
  path: readonly FizzlMerklePathStep[];
  expectedRoot: string;
}): boolean {
  if (!/^[0-9a-f]{64}$/i.test(input.leafHash) || !/^[0-9a-f]{64}$/i.test(input.expectedRoot)) {
    return false;
  }
  let current = input.leafHash.toLowerCase();
  for (const step of input.path) {
    if ((step.s !== 'L' && step.s !== 'R') || !/^[0-9a-f]{64}$/i.test(step.h)) {
      return false;
    }
    current =
      step.s === 'L'
        ? hashFizzlMerkleNode(step.h, current)
        : hashFizzlMerkleNode(current, step.h);
  }
  return current === input.expectedRoot.toLowerCase();
}

/**
 * Parses and validates a Fizzl Concordium mainnet daily anchor memo:
 * `{"FZDL":1,"index":"Fizzl deliveries","day":"YYYY-MM-DD","records":N,"root":"<64-hex>","verify":"fizzl.eu/concordium"}`
 */
export function parseFizzlDailyAnchorMemo(rawMemo: string | Record<string, unknown>): {
  valid: boolean;
  anchor?: FizzlDailyAnchorMemo;
  error?: string;
} {
  let obj: Record<string, unknown>;
  if (typeof rawMemo === 'string') {
    try {
      obj = JSON.parse(rawMemo) as Record<string, unknown>;
    } catch {
      return { valid: false, error: 'Invalid JSON in FZDL anchor memo.' };
    }
  } else {
    obj = rawMemo;
  }
  if (
    obj.FZDL !== 1 ||
    obj.index !== 'Fizzl deliveries' ||
    typeof obj.day !== 'string' ||
    typeof obj.records !== 'number' ||
    !Number.isInteger(obj.records) ||
    obj.records < 0 ||
    typeof obj.root !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(obj.root) ||
    typeof obj.verify !== 'string'
  ) {
    return { valid: false, error: 'Memo does not conform to Fizzl FZDL v1 daily anchor schema.' };
  }
  return {
    valid: true,
    anchor: {
      FZDL: 1,
      index: 'Fizzl deliveries',
      day: obj.day,
      records: obj.records,
      root: obj.root.toLowerCase(),
      verify: obj.verify,
    },
  };
}

export interface VerifyFizzlDeliveryEscrowInput {
  escrowId: string;
  verifierContractSha256: string;
  responseBody: string | Buffer;
  envelope: {
    key: string;
    record?: FizzlDeliveryRecord;
    bodySha256?: string;
    leaf: string;
    path: readonly FizzlMerklePathStep[];
    root: string;
    day?: string;
    anchor?: { tx: string } | null;
    jev?: FizzlJevJudgment | null;
  };
  /** Optional expected Concordium payment tx hash (`record.tx` must match when supplied; `key` is the payment fingerprint `x402r:…`). */
  expectedTxHash?: string;
  /** Optional resource URL to verify against `record.resource_sha256` when `resourceSalt` (or `verifyUnsaltedResourceUrl`) is provided. */
  expectedResourceUrl?: string;
  /** Buyer-held resource salt from the seller reply (`sha256(salt + ":" + url)`). Omit if unknown to skip the `resource_sha256` check. */
  resourceSalt?: string;
  /** When true (e.g. unsalted test vectors), verifies `record.resource_sha256 === sha256(expectedResourceUrl)` without a salt. */
  verifyUnsaltedResourceUrl?: boolean;
  /** Optional anchored daily root read from Concordium mainnet FZDL memo (defaults to `envelope.root`). */
  expectedAnchoredRoot?: string;
  /** When true, requires `jev.verdict === "delivered"` in addition to hash + Merkle proof. */
  requireJevDelivered?: boolean;
  /** Verify `leaf === sha256(0x00 || JSON.stringify([key, record]))` when `envelope.record` is present (default `true`). */
  verifyLeafFromRecord?: boolean;
  verifiedAt?: string;
}

export interface VerifyFizzlDeliveryEscrowResult {
  ok: boolean;
  profile: typeof FIZZL_DELIVERY_PROFILE;
  code?:
    | typeof DELIVERY_HASH_MISMATCH_CODE
    | typeof DELIVERY_LEAF_MISMATCH_CODE
    | typeof DELIVERY_TX_MISMATCH_CODE
    | typeof DELIVERY_RESOURCE_MISMATCH_CODE
    | typeof DELIVERY_PROOF_INVALID_CODE
    | typeof DELIVERY_JEV_NOT_DELIVERED_CODE
    | typeof DELIVERY_JEV_UNCLEAR_CODE;
  computedBodySha256: string;
  leafHash: string;
  merkleVerified: boolean;
  jevVerdict: FizzlJevVerdict | null;
  verdict: VerificationVerdict;
  error?: string;
}

/**
 * Verifies a `fizzl-fzdl-v1` delivery proof (body SHA-256 + leaf hash + raw-byte Merkle path +
 * optional TypeSafe Jev judgment) and emits a canonical `VerificationVerdict` directly consumable
 * by `PllEscrowTransport.releaseWithVerdict()`.
 */
export function verifyFizzlDeliveryProofForEscrow(
  input: VerifyFizzlDeliveryEscrowInput,
): VerifyFizzlDeliveryEscrowResult {
  const verifiedAt = input.verifiedAt ?? new Date().toISOString();
  const computedBodySha256 = computeDeliveryResponseSha256(input.responseBody);
  const expectedBodySha = (input.envelope.record?.body_sha256 ?? input.envelope.bodySha256 ?? '')
    .trim()
    .toLowerCase();
  const leafHash = input.envelope.leaf.trim().toLowerCase();
  const rawJev: unknown = input.envelope.record?.jev ?? input.envelope.jev ?? null;
  const isPendingJev =
    typeof rawJev === 'string' && rawJev.trim().toLowerCase() === 'pending';
  const jev: FizzlJevJudgment | null =
    rawJev && typeof rawJev === 'object' ? (rawJev as FizzlJevJudgment) : null;
  const jevVerdict: FizzlJevVerdict | null = jev?.verdict ?? null;

  const makeVerdict = (passed: boolean, summary: string): VerificationVerdict => ({
    verdictId: `verdict_fzdl_${createHash('sha256').update(`${input.escrowId}:${leafHash}`).digest('hex').slice(0, 12)}`,
    taskId: input.escrowId,
    verifierId: 'x402-delivery-fizzl-fzdl-v1',
    kind: 'json-schema',
    passed,
    artifactSha256: computedBodySha256,
    summary,
    executedAt: verifiedAt,
    durationMs: 1,
  });

  // 1a. Verify record.tx matches the looked-up Concordium payment tx hash when expectedTxHash is supplied
  if (input.expectedTxHash !== undefined) {
    const expectedTx = input.expectedTxHash.trim().toLowerCase();
    const recordTx = (input.envelope.record?.tx ?? '').trim().toLowerCase();
    if (!recordTx || recordTx !== expectedTx) {
      const error = `fizzl-fzdl-v1 record.tx mismatch: expected ${expectedTx}, got ${recordTx || 'missing'}.`;
      return {
        ok: false,
        profile: FIZZL_DELIVERY_PROFILE,
        code: DELIVERY_TX_MISMATCH_CODE,
        computedBodySha256,
        leafHash,
        merkleVerified: false,
        jevVerdict,
        verdict: makeVerdict(false, error),
        error,
      };
    }
  }

  // 1b. Optional resource_sha256 check (only when buyer provides salt or explicit unsalted check; skipped otherwise)
  if (
    input.expectedResourceUrl !== undefined &&
    (input.resourceSalt !== undefined || input.verifyUnsaltedResourceUrl === true)
  ) {
    const expectedResourceSha = computeFizzlResourceSha256(input.expectedResourceUrl, input.resourceSalt);
    const actualResourceSha = (input.envelope.record?.resource_sha256 ?? '').trim().toLowerCase();
    if (!actualResourceSha || actualResourceSha !== expectedResourceSha) {
      const error = `fizzl-fzdl-v1 resource_sha256 mismatch: expected ${expectedResourceSha}, got ${actualResourceSha || 'missing'}.`;
      return {
        ok: false,
        profile: FIZZL_DELIVERY_PROFILE,
        code: DELIVERY_RESOURCE_MISMATCH_CODE,
        computedBodySha256,
        leafHash,
        merkleVerified: false,
        jevVerdict,
        verdict: makeVerdict(false, error),
        error,
      };
    }
  }

  // 1c. Body SHA-256 check
  if (!expectedBodySha || computedBodySha256 !== expectedBodySha) {
    const error = `fizzl-fzdl-v1 body_sha256 mismatch: expected ${expectedBodySha || 'missing'}, computed ${computedBodySha256}.`;
    return {
      ok: false,
      profile: FIZZL_DELIVERY_PROFILE,
      code: DELIVERY_HASH_MISMATCH_CODE,
      computedBodySha256,
      leafHash,
      merkleVerified: false,
      jevVerdict,
      verdict: makeVerdict(false, error),
      error,
    };
  }

  // 2. Recompute leaf from [key, record] when full record is supplied
  if (input.envelope.record && (input.verifyLeafFromRecord ?? true)) {
    const computedLeaf = computeFizzlDeliveryLeafHash(input.envelope.key, input.envelope.record);
    if (computedLeaf !== leafHash) {
      const error = `fizzl-fzdl-v1 leaf hash mismatch: envelope leaf ${leafHash} != computed ${computedLeaf}.`;
      return {
        ok: false,
        profile: FIZZL_DELIVERY_PROFILE,
        code: DELIVERY_LEAF_MISMATCH_CODE,
        computedBodySha256,
        leafHash,
        merkleVerified: false,
        jevVerdict,
        verdict: makeVerdict(false, error),
        error,
      };
    }
  }

  // 3. Verify raw-32-byte Merkle inclusion path against anchored daily root
  const targetRoot = (input.expectedAnchoredRoot ?? input.envelope.root).trim().toLowerCase();
  const merkleVerified = verifyFizzlDeliveryMerkleProof({
    leafHash,
    path: input.envelope.path,
    expectedRoot: targetRoot,
  });
  if (!merkleVerified) {
    const error = `fizzl-fzdl-v1 Merkle path failed against root ${targetRoot}.`;
    return {
      ok: false,
      profile: FIZZL_DELIVERY_PROFILE,
      code: DELIVERY_PROOF_INVALID_CODE,
      computedBodySha256,
      leafHash,
      merkleVerified: false,
      jevVerdict,
      verdict: makeVerdict(false, error),
      error,
    };
  }

  // 4. Evaluate TypeSafe Jev semantic verdict:
  //    - Preliminary paid-reply `jev: "pending"` is never final and never in the leaf -> fail closed
  //    - `"no"` (or legacy `"not_what_was_paid_for"`) -> ALWAYS fail closed (DELIVERY_JEV_NOT_DELIVERED)
  //    - `"yes"` (or legacy `"delivered"`) -> passes even when requireJevDelivered=true
  //    - `"unsure"` (or legacy `"unclear"`) or `null` -> blocks when requireJevDelivered=true (DELIVERY_JEV_UNCLEAR)
  if (isPendingJev) {
    const error = `Preliminary jev='pending' from paid reply is not a finalized GET /delivery/:tx proof; fetch finalized /delivery/:tx before releasing escrow.`;
    return {
      ok: false,
      profile: FIZZL_DELIVERY_PROFILE,
      code: DELIVERY_JEV_UNCLEAR_CODE,
      computedBodySha256,
      leafHash,
      merkleVerified: true,
      jevVerdict: null,
      verdict: makeVerdict(false, error),
      error,
    };
  }
  const isJevRejected = jevVerdict === 'no' || jevVerdict === 'not_what_was_paid_for';
  const isJevApproved = jevVerdict === 'yes' || jevVerdict === 'delivered';
  if (isJevRejected) {
    const error = `TypeSafe Jev judged delivery as '${jevVerdict}' (by=${jev?.by ?? 'unknown'}, p=${jev?.p ?? '?'}); blocking escrow release.`;
    return {
      ok: false,
      profile: FIZZL_DELIVERY_PROFILE,
      code: DELIVERY_JEV_NOT_DELIVERED_CODE,
      computedBodySha256,
      leafHash,
      merkleVerified: true,
      jevVerdict,
      verdict: makeVerdict(false, error),
      error,
    };
  }
  if (input.requireJevDelivered && !isJevApproved) {
    const error = `Escrow requires Jev verdict 'yes', got '${jevVerdict ?? 'null'}'; pausing for human/arbitrator review.`;
    return {
      ok: false,
      profile: FIZZL_DELIVERY_PROFILE,
      code: DELIVERY_JEV_UNCLEAR_CODE,
      computedBodySha256,
      leafHash,
      merkleVerified: true,
      jevVerdict,
      verdict: makeVerdict(false, error),
      error,
    };
  }

  const summary = `Verified fizzl-fzdl-v1 delivery (body_sha256=${computedBodySha256.slice(0, 12)}…, root=${targetRoot.slice(0, 12)}…, jev=${jevVerdict ?? 'none'}).`;
  return {
    ok: true,
    profile: FIZZL_DELIVERY_PROFILE,
    computedBodySha256,
    leafHash,
    merkleVerified: true,
    jevVerdict,
    verdict: makeVerdict(true, summary),
  };
}

/**
 * SSRF-guarded HTTP fetcher for facilitator `GET /delivery/:tx` Merkle proof endpoints,
 * natively decoding both Fizzl's `fizzl-fzdl-v1` envelope (`{ key, record, leaf, path, root, day, anchor }`)
 * and generic `agent-os-delivery-v1` feeds.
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

    // Detect Fizzl `fizzl-fzdl-v1` envelope: { key, record, leaf, path, root, day, anchor }
    if (
      typeof body.key === 'string' &&
      body.record &&
      typeof body.record === 'object' &&
      typeof body.leaf === 'string' &&
      Array.isArray(body.path) &&
      typeof body.root === 'string'
    ) {
      const rec = body.record as FizzlDeliveryRecord;
      if (typeof (rec as { jev?: unknown }).jev === 'string') {
        return {
          ok: false,
          schemaReady: true,
          profile: FIZZL_DELIVERY_PROFILE,
          txHash: input.txHash,
          endpointUrl,
          error: `${DELIVERY_JEV_UNCLEAR_CODE}: GET /delivery/:tx returned non-final string jev='${String((rec as { jev?: unknown }).jev)}' (must be judgment object or null).`,
        };
      }
      const expectedTx = input.txHash.trim().toLowerCase();
      const recordTx = typeof rec.tx === 'string' ? rec.tx.trim().toLowerCase() : '';
      if (!recordTx || recordTx !== expectedTx) {
        return {
          ok: false,
          schemaReady: true,
          profile: FIZZL_DELIVERY_PROFILE,
          txHash: input.txHash,
          endpointUrl,
          error: `${DELIVERY_TX_MISMATCH_CODE}: GET /delivery/:tx returned record.tx '${recordTx || 'missing'}' != requested tx '${expectedTx}'.`,
        };
      }
      const fizzlEnvelope: FizzlDeliveryProofEnvelope = {
        key: body.key,
        record: rec,
        leaf: body.leaf,
        path: body.path as FizzlMerklePathStep[],
        root: body.root,
        day: typeof body.day === 'string' ? body.day : rec.day,
        anchor:
          body.anchor && typeof body.anchor === 'object' && typeof (body.anchor as { tx?: unknown }).tx === 'string'
            ? { tx: String((body.anchor as { tx: string }).tx) }
            : null,
      };
      return {
        ok: typeof rec.body_sha256 === 'string',
        schemaReady: true,
        profile: FIZZL_DELIVERY_PROFILE,
        txHash: input.txHash,
        deliverySha256: rec.body_sha256,
        dailyRoot: fizzlEnvelope.root,
        fizzlEnvelope,
        endpointUrl,
      };
    }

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
      profile: AGENT_OS_DELIVERY_PROFILE,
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
