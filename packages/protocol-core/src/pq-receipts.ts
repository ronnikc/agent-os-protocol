// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hybrid Post-Quantum Co-Signed DecisionReceipts & Governance Artifacts
 * (Open Protocol v1.2 — Phase 26 `AO-26A`/`AO-26B`, building on Sprint 22.4.0).
 *
 * Backward-compatible hybrid extension to Open Protocol v1.0/v1.1:
 *  - Classical Ed25519 / ES256 / Concordium signature remains mandatory and unchanged.
 *  - Optional `pq_cosignature` binds an ML-DSA-65 (NIST FIPS-204) or SLH-DSA-SHA2-128s
 *    (NIST FIPS-205) signature over `<domainPrefix><artifactDigest>`.
 *  - Verification is strictly fail-closed: BOTH classical and PQ signatures must hold
 *    whenever `pq_cosignature` is present (or `requirePq: true`).
 *  - Supports key pinning (`trustedPqPublicKeys` / `trustedPqKeyHashes` -> `UNTRUSTED_PQ_SIGNER`),
 *    downgrade refusal (`PQ_DOWNGRADE_REJECTED`), and production-mode refusal of offline
 *    HMAC reference providers (`PQ_VERIFIER_UNAVAILABLE`).
 */

import {
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import {
  verifyDecisionReceipt,
  type DecisionReceipt,
} from './decision-receipts.js';

export const PQ_COSIGNATURE_DOMAIN_PREFIX = 'agent-os-pq-cosig-v1:' as const;
export const PQ_DELEGATION_DOMAIN_PREFIX = 'agent-os-pq-delegation-v1:' as const;
export const PQ_PACK_DOMAIN_PREFIX = 'agent-os-pq-pack-v1:' as const;
export const PQ_AUDIT_DOMAIN_PREFIX = 'agent-os-pq-audit-v1:' as const;
export const PQ_ID_HANDOFF_DOMAIN_PREFIX = 'agent-os-pq-id-handoff-v1:' as const;
export const PQ_ATTESTATION_ARTIFACT_DOMAIN_PREFIX = 'agent-os-pq-attestation-v1:' as const;
export const PQ_PASSPORT_V2_DOMAIN_PREFIX = 'agent-os-passport-v2:' as const;
export const PQ_RESILIENCE_CERT_V2_DOMAIN_PREFIX = 'agent-os-resilience-cert-v2:' as const;
export const PQ_MODEL_PROVENANCE_V2_DOMAIN_PREFIX = 'agent-os-model-provenance-v2:' as const;

export type PqDomainPrefix =
  | typeof PQ_COSIGNATURE_DOMAIN_PREFIX
  | typeof PQ_DELEGATION_DOMAIN_PREFIX
  | typeof PQ_PACK_DOMAIN_PREFIX
  | typeof PQ_AUDIT_DOMAIN_PREFIX
  | typeof PQ_ID_HANDOFF_DOMAIN_PREFIX
  | typeof PQ_ATTESTATION_ARTIFACT_DOMAIN_PREFIX
  | typeof PQ_PASSPORT_V2_DOMAIN_PREFIX
  | typeof PQ_RESILIENCE_CERT_V2_DOMAIN_PREFIX
  | typeof PQ_MODEL_PROVENANCE_V2_DOMAIN_PREFIX;

export const PQ_COSIGNATURE_INVALID_CODE = 'PQ_COSIGNATURE_INVALID' as const;
export const PQ_DIGEST_BINDING_MISMATCH_CODE = 'PQ_DIGEST_BINDING_MISMATCH' as const;
export const PQ_PROVIDER_REQUIRED_CODE = 'PQ_PROVIDER_REQUIRED' as const;
export const UNTRUSTED_PQ_SIGNER_CODE = 'UNTRUSTED_PQ_SIGNER' as const;
export const PQ_DOWNGRADE_REJECTED_CODE = 'PQ_DOWNGRADE_REJECTED' as const;
export const PQ_VERIFIER_UNAVAILABLE_CODE = 'PQ_VERIFIER_UNAVAILABLE' as const;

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

export interface PqArtifactCosignatureEnvelope {
  algorithm: PqAlgorithm;
  nistFips: PqNistFips;
  domainPrefix: PqDomainPrefix;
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

export interface VerifyPqCosignatureOptions {
  pqProvider?: PqSignatureProvider;
  pqProviders?: Partial<Record<PqAlgorithm, PqSignatureProvider>>;
  requirePq?: boolean;
  /** Optional pinned PQ public keys (base64url). Enforces `UNTRUSTED_PQ_SIGNER` if supplied. */
  trustedPqPublicKeys?: readonly string[];
  /** Optional pinned SHA-256 hex fingerprints of PQ public keys. Enforces `UNTRUSTED_PQ_SIGNER` if supplied. */
  trustedPqKeyHashes?: readonly string[];
  /** When true, refuses non-FIPS offline reference providers (`reference-offline-*`) with `PQ_VERIFIER_UNAVAILABLE`. */
  productionMode?: boolean;
}

export interface VerifyHybridDecisionReceiptOptions extends VerifyPqCosignatureOptions {
  expectedTermsDigest?: string;
  /** Forwarded to classical `verifyDecisionReceipt()` for Ed25519/ES256 key pinning. */
  trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
  /** Forwarded to classical `verifyDecisionReceipt()` to enforce trusted classical signers. */
  requireTrustedSigner?: boolean;
}

export type PqVerificationFailureCode =
  | typeof PQ_COSIGNATURE_INVALID_CODE
  | typeof PQ_DIGEST_BINDING_MISMATCH_CODE
  | typeof PQ_PROVIDER_REQUIRED_CODE
  | typeof UNTRUSTED_PQ_SIGNER_CODE
  | typeof PQ_DOWNGRADE_REJECTED_CODE
  | typeof PQ_VERIFIER_UNAVAILABLE_CODE;

export interface PqArtifactVerificationResult {
  valid: boolean;
  hasPqCosignature: boolean;
  pqVerified: boolean;
  pqAlgorithm?: PqAlgorithm;
  pqNistFips?: PqNistFips;
  pqKeySha256?: string;
  code?: PqVerificationFailureCode;
  reason?: string;
}

export interface HybridDecisionReceiptVerificationResult {
  valid: boolean;
  classicalValid: boolean;
  hasPqCosignature: boolean;
  pqVerified: boolean;
  pqAlgorithm?: PqAlgorithm;
  pqNistFips?: PqNistFips;
  pqKeySha256?: string;
  code?:
    | PqVerificationFailureCode
    | 'CLASSICAL_RECEIPT_INVALID'
    | 'NO_TRUSTED_SIGNERS_CONFIGURED'
    | 'UNTRUSTED_RECEIPT_SIGNER';
  reason?: string;
}

/**
 * Computes the canonical lowercase SHA-256 hex fingerprint of a PQ public key.
 * Used for `trustedPqKeyHashes` pinning and compact on-chain Concordium commitments.
 */
export function computePqPublicKeyDigest(publicKey: Uint8Array | string): string {
  const bytes =
    typeof publicKey === 'string'
      ? Buffer.from(publicKey.trim(), 'base64url')
      : Buffer.from(publicKey);
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Computes canonical domain-separated bytes signed by a PQ co-signature for any artifact.
 */
export function computePqArtifactSigningBytes(
  domainPrefix: PqDomainPrefix,
  artifactDigest: string,
): Buffer {
  return Buffer.from(`${domainPrefix}${artifactDigest.trim().toLowerCase()}`, 'utf8');
}

/**
 * Computes canonical domain-separated bytes signed by the PQ co-signature on a `DecisionReceipt`.
 */
export function computePqCosignatureSigningBytes(classicalPayloadDigest: string): Buffer {
  return computePqArtifactSigningBytes(PQ_COSIGNATURE_DOMAIN_PREFIX, classicalPayloadDigest);
}

/**
 * Probes whether the host Node/OpenSSL runtime natively supports ML-DSA-65.
 */
export function detectNativeNodeMlDsaSupport(): boolean {
  try {
    // Node/OpenSSL 3.5+ supports 'ml-dsa-65' in generateKeyPairSync
    const kp = (
      generateKeyPairSync as unknown as (alg: string) => { publicKey: KeyObject; privateKey: KeyObject }
    )('ml-dsa-65');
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
      'Native OpenSSL ML-DSA-65 is unavailable in this Node runtime; install @agent-os-protocol/pq-crypto or pass a pluggable FIPS-204/205 PqSignatureProvider.',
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
 * Deterministic HMAC-SHA512 reference stub retained ONLY for legacy unit tests.
 *
 * @deprecated Use real NIST FIPS-204 (`ML-DSA-65`) and FIPS-205 (`SLH-DSA-SHA2-128s`)
 * providers from `@agent-os-protocol/pq-crypto`. Rejected fail-closed when `productionMode: true`.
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

function resolvePqProvider(
  algorithm: PqAlgorithm,
  options: VerifyPqCosignatureOptions,
): PqSignatureProvider | undefined {
  if (options.pqProvider && options.pqProvider.algorithm === algorithm) {
    return options.pqProvider;
  }
  const fromMap = options.pqProviders?.[algorithm];
  if (fromMap && fromMap.algorithm === algorithm) {
    return fromMap;
  }
  return undefined;
}

/**
 * Signs any domain-separated governance artifact digest (`DelegationChain`, Marketplace Pack,
 * Audit Bundle, Identity Handoff JWT, or `DecisionReceipt`) with a PQ provider.
 */
export async function attachPqArtifactCosignature(
  artifactDigest: string,
  domainPrefix: PqDomainPrefix,
  input: AttachPqCosignatureInput,
): Promise<PqArtifactCosignatureEnvelope> {
  const normalizedDigest = artifactDigest.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedDigest)) {
    throw new Error(`${PQ_COSIGNATURE_INVALID_CODE}: artifactDigest must be a 64-char hex SHA-256 digest.`);
  }
  const expectedFips = PQ_ALGORITHM_FIPS[input.provider.algorithm];
  if (!expectedFips || input.provider.nistFips !== expectedFips) {
    throw new Error(`${PQ_COSIGNATURE_INVALID_CODE}: unsupported PQ algorithm/FIPS pair.`);
  }
  if (!input.publicKeyBase64Url || !/^[A-Za-z0-9_-]+$/.test(input.publicKeyBase64Url)) {
    throw new Error(`${PQ_COSIGNATURE_INVALID_CODE}: invalid base64url publicKeyBase64Url.`);
  }

  const signingBytes = computePqArtifactSigningBytes(domainPrefix, normalizedDigest);
  const sigBytes = await input.provider.sign(signingBytes, input.privateKey);
  return {
    algorithm: input.provider.algorithm,
    nistFips: input.provider.nistFips,
    domainPrefix,
    classicalPayloadDigest: normalizedDigest,
    publicKeyBase64Url: input.publicKeyBase64Url,
    signatureBase64Url: Buffer.from(sigBytes).toString('base64url'),
    signedAt: input.signedAt ?? new Date().toISOString(),
  };
}

/**
 * Fail-closed verifier for any domain-separated `PqArtifactCosignatureEnvelope`.
 * Enforces digest binding, key pinning (`UNTRUSTED_PQ_SIGNER`), downgrade refusal
 * (`PQ_DOWNGRADE_REJECTED`), production provider guard (`PQ_VERIFIER_UNAVAILABLE`),
 * and cryptographic FIPS-204/205 signature verification.
 */
export async function verifyPqArtifactCosignature(
  expectedArtifactDigest: string,
  expectedDomainPrefix: PqDomainPrefix,
  envelope: PqArtifactCosignatureEnvelope | undefined,
  options: VerifyPqCosignatureOptions = {},
): Promise<PqArtifactVerificationResult> {
  if (!envelope) {
    if (options.requirePq) {
      return {
        valid: false,
        hasPqCosignature: false,
        pqVerified: false,
        code: PQ_DOWNGRADE_REJECTED_CODE,
        reason: 'Hybrid PQ co-signature required by policy but absent (downgrade rejected).',
      };
    }
    return {
      valid: true,
      hasPqCosignature: false,
      pqVerified: false,
    };
  }

  if (envelope.domainPrefix !== expectedDomainPrefix) {
    return {
      valid: false,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: envelope.algorithm,
      pqNistFips: envelope.nistFips,
      code: PQ_COSIGNATURE_INVALID_CODE,
      reason: `Unexpected PQ domainPrefix: expected ${expectedDomainPrefix}, got ${String(envelope.domainPrefix)}`,
    };
  }

  const normalizedExpected = expectedArtifactDigest.trim().toLowerCase();
  if (envelope.classicalPayloadDigest.trim().toLowerCase() !== normalizedExpected) {
    return {
      valid: false,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: envelope.algorithm,
      pqNistFips: envelope.nistFips,
      code: PQ_DIGEST_BINDING_MISMATCH_CODE,
      reason: 'PQ co-signature classicalPayloadDigest does not match artifact digest.',
    };
  }

  const expectedFips = PQ_ALGORITHM_FIPS[envelope.algorithm];
  if (!expectedFips || envelope.nistFips !== expectedFips) {
    return {
      valid: false,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: envelope.algorithm,
      pqNistFips: envelope.nistFips,
      code: PQ_COSIGNATURE_INVALID_CODE,
      reason: `Unsupported PQ algorithm/FIPS pair: ${String(envelope.algorithm)} / ${String(envelope.nistFips)}`,
    };
  }

  const pqKeySha256 = computePqPublicKeyDigest(envelope.publicKeyBase64Url);

  // Enforce PQ signer pinning whenever trustedPqPublicKeys or trustedPqKeyHashes is supplied
  const hasPinnedKeys = Boolean(options.trustedPqPublicKeys && options.trustedPqPublicKeys.length > 0);
  const hasPinnedHashes = Boolean(options.trustedPqKeyHashes && options.trustedPqKeyHashes.length > 0);
  if (hasPinnedKeys || hasPinnedHashes) {
    const keyMatch =
      hasPinnedKeys && options.trustedPqPublicKeys!.includes(envelope.publicKeyBase64Url);
    const hashMatch =
      hasPinnedHashes &&
      options.trustedPqKeyHashes!.some((h) => h.trim().toLowerCase() === pqKeySha256);
    if (!keyMatch && !hashMatch) {
      return {
        valid: false,
        hasPqCosignature: true,
        pqVerified: false,
        pqAlgorithm: envelope.algorithm,
        pqNistFips: envelope.nistFips,
        pqKeySha256,
        code: UNTRUSTED_PQ_SIGNER_CODE,
        reason: `PQ signer key (${pqKeySha256.slice(0, 16)}...) is not in trustedPqPublicKeys / trustedPqKeyHashes.`,
      };
    }
  }

  const provider = resolvePqProvider(envelope.algorithm, options);
  if (!provider) {
    return {
      valid: false,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: envelope.algorithm,
      pqNistFips: envelope.nistFips,
      pqKeySha256,
      code: PQ_PROVIDER_REQUIRED_CODE,
      reason: `Matching PqSignatureProvider for ${envelope.algorithm} is required to verify hybrid PQ co-signature.`,
    };
  }

  if (options.productionMode && provider.providerId.startsWith('reference-offline-')) {
    return {
      valid: false,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: envelope.algorithm,
      pqNistFips: envelope.nistFips,
      pqKeySha256,
      code: PQ_VERIFIER_UNAVAILABLE_CODE,
      reason: `Production mode forbids non-FIPS reference provider "${provider.providerId}"; supply a real FIPS-204/205 provider from @agent-os-protocol/pq-crypto.`,
    };
  }

  try {
    const signingBytes = computePqArtifactSigningBytes(expectedDomainPrefix, normalizedExpected);
    const sigBytes = new Uint8Array(Buffer.from(envelope.signatureBase64Url, 'base64url'));
    const pubBytes = new Uint8Array(Buffer.from(envelope.publicKeyBase64Url, 'base64url'));
    if (sigBytes.length === 0 || pubBytes.length === 0) {
      return {
        valid: false,
        hasPqCosignature: true,
        pqVerified: false,
        pqAlgorithm: envelope.algorithm,
        pqNistFips: envelope.nistFips,
        pqKeySha256,
        code: PQ_COSIGNATURE_INVALID_CODE,
        reason: 'Empty PQ public key or signature bytes.',
      };
    }
    const ok = await provider.verify(signingBytes, sigBytes, pubBytes);
    if (!ok) {
      return {
        valid: false,
        hasPqCosignature: true,
        pqVerified: false,
        pqAlgorithm: envelope.algorithm,
        pqNistFips: envelope.nistFips,
        pqKeySha256,
        code: PQ_COSIGNATURE_INVALID_CODE,
        reason: 'PQ co-signature verification returned false.',
      };
    }
    return {
      valid: true,
      hasPqCosignature: true,
      pqVerified: true,
      pqAlgorithm: envelope.algorithm,
      pqNistFips: envelope.nistFips,
      pqKeySha256,
    };
  } catch (err) {
    return {
      valid: false,
      hasPqCosignature: true,
      pqVerified: false,
      pqAlgorithm: envelope.algorithm,
      pqNistFips: envelope.nistFips,
      pqKeySha256,
      code: PQ_COSIGNATURE_INVALID_CODE,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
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
  const envelope = (await attachPqArtifactCosignature(
    receipt.payload_digest,
    PQ_COSIGNATURE_DOMAIN_PREFIX,
    input,
  )) as PqCosignatureEnvelope;

  return {
    ...receipt,
    pq_cosignature: envelope,
  };
}

/**
 * Fail-closed verifier for classical and hybrid post-quantum `DecisionReceipt`s.
 *
 * Rules:
 *  1. Classical signature + payload digest + optional terms digest + trusted signer pinning MUST ALWAYS verify.
 *  2. If `pq_cosignature` is absent:
 *     - Valid if `requirePq` is false/omitted (100% backward compatible with classical v1.0/v1.1 receipts).
 *     - Fails closed with `PQ_DOWNGRADE_REJECTED` if `requirePq: true`.
 *  3. If `pq_cosignature` is present:
 *     - Domain prefix must equal `agent-os-pq-cosig-v1:`.
 *     - `classicalPayloadDigest` must strictly equal `receipt.payload_digest` (`PQ_DIGEST_BINDING_MISMATCH`).
 *     - Pinned PQ keys/hashes are enforced (`UNTRUSTED_PQ_SIGNER`) when configured.
 *     - Algorithm/FIPS pair must be recognized (`ML-DSA-65`/`FIPS-204` or `SLH-DSA-SHA2-128s`/`FIPS-205`).
 *     - A matching `pqProvider` MUST be provided (`PQ_PROVIDER_REQUIRED`), and non-FIPS reference stubs
 *       are rejected under `productionMode: true` (`PQ_VERIFIER_UNAVAILABLE`).
 *     - PQ signature verification MUST return `true` (`PQ_COSIGNATURE_INVALID`).
 */
export async function verifyHybridDecisionReceipt(
  receipt: HybridDecisionReceipt,
  options: VerifyHybridDecisionReceiptOptions = {},
): Promise<HybridDecisionReceiptVerificationResult> {
  const classical = verifyDecisionReceipt(receipt, {
    ...(options.expectedTermsDigest ? { expectedTermsDigest: options.expectedTermsDigest } : {}),
    ...(options.trustedPublicKeys ? { trustedPublicKeys: options.trustedPublicKeys } : {}),
    ...(options.requireTrustedSigner !== undefined
      ? { requireTrustedSigner: options.requireTrustedSigner }
      : {}),
  });
  const hasPq = Boolean(receipt.pq_cosignature);

  if (!classical.valid) {
    const mappedCode =
      classical.reason === 'NO_TRUSTED_SIGNERS_CONFIGURED'
        ? 'NO_TRUSTED_SIGNERS_CONFIGURED'
        : classical.reason === 'UNTRUSTED_RECEIPT_SIGNER'
          ? 'UNTRUSTED_RECEIPT_SIGNER'
          : 'CLASSICAL_RECEIPT_INVALID';
    return {
      valid: false,
      classicalValid: false,
      hasPqCosignature: hasPq,
      pqVerified: false,
      code: mappedCode,
      reason: classical.reason ?? 'Classical DecisionReceipt verification failed.',
    };
  }

  const pqResult = await verifyPqArtifactCosignature(
    receipt.payload_digest,
    PQ_COSIGNATURE_DOMAIN_PREFIX,
    receipt.pq_cosignature,
    options,
  );

  return {
    valid: pqResult.valid,
    classicalValid: true,
    hasPqCosignature: pqResult.hasPqCosignature,
    pqVerified: pqResult.pqVerified,
    ...(pqResult.pqAlgorithm ? { pqAlgorithm: pqResult.pqAlgorithm } : {}),
    ...(pqResult.pqNistFips ? { pqNistFips: pqResult.pqNistFips } : {}),
    ...(pqResult.pqKeySha256 ? { pqKeySha256: pqResult.pqKeySha256 } : {}),
    ...(pqResult.code ? { code: pqResult.code } : {}),
    ...(pqResult.reason ? { reason: pqResult.reason } : {}),
  };
}
