// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Optional Hybrid Post-Quantum Co-Signed DecisionReceipts (Phase 22 — Sprint 22.4.0 / AO-22E).
 *
 * Backward-compatible extension to Open Protocol v1.0 `DecisionReceipt`:
 *  - Classical Ed25519 / ES256 / Concordium signature remains mandatory and unchanged.
 *  - Optional `pq_cosignature` binds an ML-DSA-65 (NIST FIPS-204) or SLH-DSA-SHA2-128s
 *    (NIST FIPS-205) signature over `agent-os-pq-cosig-v1:<classicalPayloadDigest>`.
 *  - Verification is strictly fail-closed: BOTH classical and PQ signatures must hold
 *    whenever `pq_cosignature` is present (or `requirePq: true`).
 *  - Zero native binary bloat in base installs: supports native runtime OpenSSL ML-DSA
 *    when available plus pluggable FIPS-204/205 providers.
 */

import { createHmac, createPublicKey, generateKeyPairSync, sign as cryptoSign, timingSafeEqual, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import {
  verifyDecisionReceipt,
  type DecisionReceipt,
} from './decision-receipts.js';

export const PQ_COSIGNATURE_DOMAIN_PREFIX = 'agent-os-pq-cosig-v1:' as const;
export const PQ_COSIGNATURE_INVALID_CODE = 'PQ_COSIGNATURE_INVALID' as const;
export const PQ_DIGEST_BINDING_MISMATCH_CODE = 'PQ_DIGEST_BINDING_MISMATCH' as const;
export const PQ_PROVIDER_REQUIRED_CODE = 'PQ_PROVIDER_REQUIRED' as const;

export type PqAlgorithm = 'ML-DSA-65' | 'SLH-DSA-SHA2-128s';
export type PqNistFips = 'FIPS-204' | 'FIPS-205';

export const PQ_ALGORITHM_FIPS: Record<PqAlgorithm, PqNistFips> = {
  'ML-DSA-65': 'FIPS-204',
  'SLH-DSA-SHA2-128s': 'FIPS-205',
};

export interface PqCosignatureEnvelope {
  algorithm: PqAlgorithm;
  nistFips: PqNistFips;
  domainPrefix: typeof PQ_COSIGNATURE_DOMAIN_PREFIX;
  classicalPayloadDigest: string;
  publicKeyBase64Url: string;
  signatureBase64Url: string;
  signedAt: string;
}

export type HybridDecisionReceipt = DecisionReceipt & {
  pq_cosignature?: PqCosignatureEnvelope;
};

export interface PqSignatureProvider {
  readonly algorithm: PqAlgorithm;
  readonly nistFips: PqNistFips;
  readonly providerId: string;
  sign(messageBytes: Uint8Array, privateKey: Uint8Array | KeyObject): Promise<Uint8Array> | Uint8Array;
  verify(
    messageBytes: Uint8Array,
    signatureBytes: Uint8Array,
    publicKey: Uint8Array | KeyObject,
  ): Promise<boolean> | boolean;
}

export interface AttachPqCosignatureInput {
  provider: PqSignatureProvider;
  privateKey: Uint8Array | KeyObject;
  publicKeyBase64Url: string;
  signedAt?: string;
}

export interface VerifyHybridDecisionReceiptOptions {
  expectedTermsDigest?: string;
  pqProvider?: PqSignatureProvider;
  requirePq?: boolean;
}

export interface HybridDecisionReceiptVerificationResult {
  valid: boolean;
  classicalValid: boolean;
  hasPqCosignature: boolean;
  pqVerified: boolean;
  pqAlgorithm?: PqAlgorithm;
  pqNistFips?: PqNistFips;
  code?:
    | typeof PQ_COSIGNATURE_INVALID_CODE
    | typeof PQ_DIGEST_BINDING_MISMATCH_CODE
    | typeof PQ_PROVIDER_REQUIRED_CODE
    | 'CLASSICAL_RECEIPT_INVALID';
  reason?: string;
}

/**
 * Computes canonical domain-separated bytes signed by the PQ co-signature.
 */
export function computePqCosignatureSigningBytes(classicalPayloadDigest: string): Buffer {
  return Buffer.from(
    `${PQ_COSIGNATURE_DOMAIN_PREFIX}${classicalPayloadDigest.trim().toLowerCase()}`,
    'utf8',
  );
}

/**
 * Probes whether the host Node/OpenSSL runtime natively supports ML-DSA-65.
 */
export function detectNativeNodeMlDsaSupport(): boolean {
  try {
    // Node/OpenSSL 3.5+ supports 'ml-dsa-65' in generateKeyPairSync
    const kp = (generateKeyPairSync as unknown as (alg: string) => { publicKey: KeyObject; privateKey: KeyObject })('ml-dsa-65');
    return Boolean(kp?.publicKey && kp?.privateKey);
  } catch {
    return false;
  }
}

/**
 * Creates a native Node OpenSSL ML-DSA-65 provider if supported by the current runtime.
 * Throws a descriptive error if the host OpenSSL lacks ML-DSA-65.
 */
export function createNativeMlDsa65Provider(): PqSignatureProvider {
  if (!detectNativeNodeMlDsaSupport()) {
    throw new Error(
      'Native OpenSSL ML-DSA-65 is unavailable in this Node runtime; pass a pluggable FIPS-204/205 PqSignatureProvider.',
    );
  }
  return {
    algorithm: 'ML-DSA-65',
    nistFips: 'FIPS-204',
    providerId: 'node-openssl-ml-dsa-65',
    sign(messageBytes, privateKey) {
      if (privateKey instanceof Uint8Array) {
        throw new Error('node-openssl-ml-dsa-65 requires a Node KeyObject privateKey.');
      }
      return new Uint8Array(cryptoSign(null, Buffer.from(messageBytes), privateKey));
    },
    verify(messageBytes, signatureBytes, publicKey) {
      const keyObj =
        publicKey instanceof Uint8Array
          ? createPublicKey({ key: Buffer.from(publicKey), format: 'der', type: 'spki' })
          : publicKey;
      return cryptoVerify(null, Buffer.from(messageBytes), keyObj, Buffer.from(signatureBytes));
    },
  };
}

/**
 * Deterministic reference PQ provider for offline conformance tests and CI gates
 * where native OpenSSL 3.5 ML-DSA-65 is not installed. NOT a substitute for a
 * production FIPS-204/205 hardware or audited native library.
 */
export function createDeterministicReferencePqProvider(
  algorithm: PqAlgorithm = 'ML-DSA-65',
): {
  provider: PqSignatureProvider;
  generateKeyPair(seed?: string): { privateKey: Uint8Array; publicKeyBase64Url: string };
} {
  const nistFips = PQ_ALGORITHM_FIPS[algorithm];
  const deriveSig = (msg: Uint8Array, secretBytes: Uint8Array): Buffer =>
    createHmac('sha512', Buffer.from(secretBytes))
      .update(`${algorithm}:${nistFips}:`)
      .update(Buffer.from(msg))
      .digest();

  const provider: PqSignatureProvider = {
    algorithm,
    nistFips,
    providerId: `reference-offline-${algorithm.toLowerCase()}`,
    sign(messageBytes, privateKey) {
      if (!(privateKey instanceof Uint8Array)) {
        throw new Error('Reference PQ provider expects Uint8Array privateKey.');
      }
      return new Uint8Array(deriveSig(messageBytes, privateKey));
    },
    verify(messageBytes, signatureBytes, publicKey) {
      if (!(publicKey instanceof Uint8Array)) return false;
      const expected = deriveSig(messageBytes, publicKey);
      const actual = Buffer.from(signatureBytes);
      if (expected.length !== actual.length) return false;
      return timingSafeEqual(expected, actual);
    },
  };

  return {
    provider,
    generateKeyPair(seed = 'agent-os-pq-reference-seed-v1') {
      const keyBytes = createHmac('sha256', 'agent-os-pq-ref-key')
        .update(`${algorithm}:${seed}`)
        .digest();
      return {
        privateKey: new Uint8Array(keyBytes),
        publicKeyBase64Url: keyBytes.toString('base64url'),
      };
    },
  };
}

/**
 * Attaches an optional Hybrid Post-Quantum co-signature to an already-signed classical
 * `DecisionReceipt`. Verifies the classical receipt fail-closed BEFORE co-signing.
 */
export async function attachPqCosignature(
  receipt: DecisionReceipt,
  input: AttachPqCosignatureInput,
): Promise<HybridDecisionReceipt> {
  const classicalCheck = verifyDecisionReceipt(receipt);
  if (!classicalCheck.valid) {
    throw new Error(
      `CLASSICAL_RECEIPT_INVALID: refusing to attach PQ co-signature to invalid classical receipt (${classicalCheck.reason ?? 'unknown'}).`,
    );
  }
  const expectedFips = PQ_ALGORITHM_FIPS[input.provider.algorithm];
  if (!expectedFips || input.provider.nistFips !== expectedFips) {
    throw new Error(`${PQ_COSIGNATURE_INVALID_CODE}: unsupported PQ algorithm/FIPS pair.`);
  }
  if (!input.publicKeyBase64Url || !/^[A-Za-z0-9_-]+$/.test(input.publicKeyBase64Url)) {
    throw new Error(`${PQ_COSIGNATURE_INVALID_CODE}: invalid base64url publicKeyBase64Url.`);
  }

  const signingBytes = computePqCosignatureSigningBytes(receipt.payload_digest);
  const sigBytes = await input.provider.sign(signingBytes, input.privateKey);
  const envelope: PqCosignatureEnvelope = {
    algorithm: input.provider.algorithm,
    nistFips: input.provider.nistFips,
    domainPrefix: PQ_COSIGNATURE_DOMAIN_PREFIX,
    classicalPayloadDigest: receipt.payload_digest,
    publicKeyBase64Url: input.publicKeyBase64Url,
    signatureBase64Url: Buffer.from(sigBytes).toString('base64url'),
    signedAt: input.signedAt ?? new Date().toISOString(),
  };

  return {
    ...receipt,
    pq_cosignature: envelope,
  };
}

/**
 * Fail-closed verifier for classical and hybrid post-quantum `DecisionReceipt`s.
 *
 * Rules:
 *  1. Classical signature + payload digest + optional terms digest MUST ALWAYS verify.
 *  2. If `pq_cosignature` is absent:
 *     - Valid if `requirePq` is false/omitted (100% backward compatible with classical v1 receipts).
 *     - Fails closed with `PQ_COSIGNATURE_INVALID` if `requirePq: true`.
 *  3. If `pq_cosignature` is present:
 *     - Domain prefix must equal `agent-os-pq-cosig-v1:`.
 *     - `classicalPayloadDigest` must strictly equal `receipt.payload_digest` (`PQ_DIGEST_BINDING_MISMATCH`).
 *     - Algorithm/FIPS pair must be recognized (`ML-DSA-65`/`FIPS-204` or `SLH-DSA-SHA2-128s`/`FIPS-205`).
 *     - A matching `pqProvider` MUST be provided (`PQ_PROVIDER_REQUIRED`).
 *     - PQ signature verification MUST return `true` (`PQ_COSIGNATURE_INVALID`).
 */
export async function verifyHybridDecisionReceipt(
  receipt: HybridDecisionReceipt,
  options: VerifyHybridDecisionReceiptOptions = {},
): Promise<HybridDecisionReceiptVerificationResult> {
  const classical = verifyDecisionReceipt(receipt, {
    ...(options.expectedTermsDigest ? { expectedTermsDigest: options.expectedTermsDigest } : {}),
  });
  const hasPq = Boolean(receipt.pq_cosignature);

  if (!classical.valid) {
    return {
      valid: false,
      classicalValid: false,
      hasPqCosignature: hasPq,
      pqVerified: false,
      code: 'CLASSICAL_RECEIPT_INVALID',
      reason: classical.reason ?? 'Classical DecisionReceipt verification failed.',
    };
  }

  if (!hasPq) {
    if (options.requirePq) {
      return {
        valid: false,
        classicalValid: true,
        hasPqCosignature: false,
        pqVerified: false,
        code: PQ_COSIGNATURE_INVALID_CODE,
        reason: 'Hybrid PQ co-signature required by policy but absent from DecisionReceipt.',
      };
    }
    return {
      valid: true,
      classicalValid: true,
      hasPqCosignature: false,
      pqVerified: false,
    };
  }

  const pq = receipt.pq_cosignature!;
  if (pq.domainPrefix !== PQ_COSIGNATURE_DOMAIN_PREFIX) {
    return {
      valid: false,
      classicalValid: true,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: pq.algorithm,
      pqNistFips: pq.nistFips,
      code: PQ_COSIGNATURE_INVALID_CODE,
      reason: `Unexpected PQ domainPrefix: ${String(pq.domainPrefix)}`,
    };
  }

  if (pq.classicalPayloadDigest !== receipt.payload_digest) {
    return {
      valid: false,
      classicalValid: true,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: pq.algorithm,
      pqNistFips: pq.nistFips,
      code: PQ_DIGEST_BINDING_MISMATCH_CODE,
      reason: 'PQ co-signature classicalPayloadDigest does not match receipt.payload_digest.',
    };
  }

  const expectedFips = PQ_ALGORITHM_FIPS[pq.algorithm];
  if (!expectedFips || pq.nistFips !== expectedFips) {
    return {
      valid: false,
      classicalValid: true,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: pq.algorithm,
      pqNistFips: pq.nistFips,
      code: PQ_COSIGNATURE_INVALID_CODE,
      reason: `Unsupported PQ algorithm/FIPS pair: ${String(pq.algorithm)} / ${String(pq.nistFips)}`,
    };
  }

  if (!options.pqProvider || options.pqProvider.algorithm !== pq.algorithm) {
    return {
      valid: false,
      classicalValid: true,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: pq.algorithm,
      pqNistFips: pq.nistFips,
      code: PQ_PROVIDER_REQUIRED_CODE,
      reason: `Matching PqSignatureProvider for ${pq.algorithm} is required to verify hybrid PQ co-signature.`,
    };
  }

  try {
    const signingBytes = computePqCosignatureSigningBytes(receipt.payload_digest);
    const sigBytes = new Uint8Array(Buffer.from(pq.signatureBase64Url, 'base64url'));
    const pubBytes = new Uint8Array(Buffer.from(pq.publicKeyBase64Url, 'base64url'));
    if (sigBytes.length === 0 || pubBytes.length === 0) {
      return {
        valid: false,
        classicalValid: true,
        hasPqCosignature: true,
        pqVerified: false,
        pqAlgorithm: pq.algorithm,
        pqNistFips: pq.nistFips,
        code: PQ_COSIGNATURE_INVALID_CODE,
        reason: 'Empty PQ public key or signature bytes.',
      };
    }
    const ok = await options.pqProvider.verify(signingBytes, sigBytes, pubBytes);
    if (!ok) {
      return {
        valid: false,
        classicalValid: true,
        hasPqCosignature: true,
        pqVerified: false,
        pqAlgorithm: pq.algorithm,
        pqNistFips: pq.nistFips,
        code: PQ_COSIGNATURE_INVALID_CODE,
        reason: 'PQ co-signature verification returned false.',
      };
    }
    return {
      valid: true,
      classicalValid: true,
      hasPqCosignature: true,
      pqVerified: true,
      pqAlgorithm: pq.algorithm,
      pqNistFips: pq.nistFips,
    };
  } catch (err) {
    return {
      valid: false,
      classicalValid: true,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: pq.algorithm,
      pqNistFips: pq.nistFips,
      code: PQ_COSIGNATURE_INVALID_CODE,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
