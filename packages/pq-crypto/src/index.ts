// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * `@agent-os-protocol/pq-crypto` — Production NIST FIPS-203 / FIPS-204 / FIPS-205
 * Hybrid Post-Quantum Cryptography provider for Agent OS Open Protocol v1.2.
 *
 * - FIPS-204 (`ML-DSA-65`): Operational hybrid co-signatures (`DecisionReceipt`, `DelegationChain`,
 *   Signed Marketplace Packs, `ccd-ext-id-handoff+jwt`).
 * - FIPS-205 (`SLH-DSA-SHA2-128s`): Stateless hash-based archival co-signatures for Offline
 *   Audit Bundles and Compliance Evidence Packs.
 * - FIPS-203 (`ML-KEM-768`): Hybrid `X25519 + ML-KEM-768` key encapsulation (`x25519-mlkem768-v1`)
 *   protecting Workstation Bridges and E2EE Sync against Harvest-Now, Decrypt-Later (HNDL).
 *
 * Zero native C++ compilation required: uses audited pure-JS `@noble/post-quantum` across
 * Node 22+, browsers, and edge runtimes, with native Node 24+ OpenSSL 3.5+ capability reporting.
 */

import { createHash, type KeyObject } from 'node:crypto';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';
import {
  detectNativeNodeMlDsaSupport,
  type HybridKemMlKemProvider,
  type PqSignatureProvider,
} from '@agent-os-protocol/protocol-core';

export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952 as const;
export const ML_DSA_65_SIGNATURE_BYTES = 3309 as const;
export const SLH_DSA_SHA2_128S_PUBLIC_KEY_BYTES = 32 as const;
export const SLH_DSA_SHA2_128S_SIGNATURE_BYTES = 7856 as const;
export const ML_KEM_768_PUBLIC_KEY_BYTES = 1184 as const;
export const ML_KEM_768_CIPHERTEXT_BYTES = 1088 as const;

export interface PqKeyPairBytes {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyBase64Url: string;
  publicKeySha256: string;
}

/**
 * Computes the canonical lowercase SHA-256 hex fingerprint of a Post-Quantum public key.
 * Used for compact on-chain Concordium memo commitments and `trustedPqKeyHashes` pinning.
 */
export function computePqPublicKeySha256(publicKey: Uint8Array | string): string {
  const bytes =
    typeof publicKey === 'string'
      ? Buffer.from(publicKey.trim(), 'base64url')
      : Buffer.from(publicKey);
  return createHash('sha256').update(bytes).digest('hex');
}

function toRawBytes(key: Uint8Array | KeyObject): Uint8Array {
  if (key instanceof Uint8Array) return key;
  throw new Error('Expected raw Uint8Array key bytes for FIPS-204/205 provider.');
}

/** Generates a real NIST FIPS-204 `ML-DSA-65` keypair (1952 B public key). */
export function generateMlDsa65KeyPair(seed?: Uint8Array): PqKeyPairBytes {
  const kp = seed ? ml_dsa65.keygen(seed) : ml_dsa65.keygen();
  return {
    publicKey: kp.publicKey,
    secretKey: kp.secretKey,
    publicKeyBase64Url: Buffer.from(kp.publicKey).toString('base64url'),
    publicKeySha256: computePqPublicKeySha256(kp.publicKey),
  };
}

/** Generates a real NIST FIPS-205 `SLH-DSA-SHA2-128s` keypair (32 B public key). */
export function generateSlhDsaSha2_128sKeyPair(seed?: Uint8Array): PqKeyPairBytes {
  const kp = seed ? slh_dsa_sha2_128s.keygen(seed) : slh_dsa_sha2_128s.keygen();
  return {
    publicKey: kp.publicKey,
    secretKey: kp.secretKey,
    publicKeyBase64Url: Buffer.from(kp.publicKey).toString('base64url'),
    publicKeySha256: computePqPublicKeySha256(kp.publicKey),
  };
}

/** Generates a real NIST FIPS-203 `ML-KEM-768` encapsulation keypair (1184 B public key). */
export function generateMlKem768KeyPair(seed?: Uint8Array): PqKeyPairBytes {
  const kp = seed ? ml_kem768.keygen(seed) : ml_kem768.keygen();
  return {
    publicKey: kp.publicKey,
    secretKey: kp.secretKey,
    publicKeyBase64Url: Buffer.from(kp.publicKey).toString('base64url'),
    publicKeySha256: computePqPublicKeySha256(kp.publicKey),
  };
}

/**
 * Production NIST FIPS-204 (`ML-DSA-65`) `PqSignatureProvider` backed by `@noble/post-quantum`.
 * Strictly enforces canonical key (1,952 B) and signature (3,309 B) lengths fail-closed.
 */
export function createMlDsa65Provider(): PqSignatureProvider {
  return {
    algorithm: 'ML-DSA-65',
    nistFips: 'FIPS-204',
    providerId: 'noble-fips204-ml-dsa-65',
    sign(messageBytes, privateKey) {
      return ml_dsa65.sign(messageBytes, toRawBytes(privateKey));
    },
    verify(messageBytes, signatureBytes, publicKey) {
      const pk = toRawBytes(publicKey);
      if (pk.length !== ML_DSA_65_PUBLIC_KEY_BYTES || signatureBytes.length !== ML_DSA_65_SIGNATURE_BYTES) {
        return false;
      }
      try {
        return ml_dsa65.verify(signatureBytes, messageBytes, pk);
      } catch {
        return false;
      }
    },
  };
}

/**
 * Production NIST FIPS-205 (`SLH-DSA-SHA2-128s`) stateless hash-based `PqSignatureProvider`
 * backed by `@noble/post-quantum` for multi-decade audit & compliance bundle seals.
 */
export function createSlhDsaSha2_128sProvider(): PqSignatureProvider {
  return {
    algorithm: 'SLH-DSA-SHA2-128s',
    nistFips: 'FIPS-205',
    providerId: 'noble-fips205-slh-dsa-sha2-128s',
    sign(messageBytes, privateKey) {
      return slh_dsa_sha2_128s.sign(messageBytes, toRawBytes(privateKey));
    },
    verify(messageBytes, signatureBytes, publicKey) {
      const pk = toRawBytes(publicKey);
      if (pk.length !== SLH_DSA_SHA2_128S_PUBLIC_KEY_BYTES || signatureBytes.length !== SLH_DSA_SHA2_128S_SIGNATURE_BYTES) {
        return false;
      }
      try {
        return slh_dsa_sha2_128s.verify(signatureBytes, messageBytes, pk);
      } catch {
        return false;
      }
    },
  };
}

/**
 * Production NIST FIPS-203 (`ML-KEM-768`) provider pluggable into `packages/protocol-core`
 * `encapsulateHybridKem` / `decapsulateHybridKem` (`x25519-mlkem768-v1`).
 */
export function createMlKem768Provider(): HybridKemMlKemProvider {
  return {
    algorithm: 'ML-KEM-768',
    nistFips: 'FIPS-203',
    providerId: 'noble-fips203-ml-kem-768',
    keygen(seed?: Uint8Array) {
      const kp = seed ? ml_kem768.keygen(seed) : ml_kem768.keygen();
      return { publicKey: kp.publicKey, secretKey: kp.secretKey };
    },
    encapsulate(peerPublicKey: Uint8Array) {
      if (peerPublicKey.length !== ML_KEM_768_PUBLIC_KEY_BYTES) {
        throw new Error(`INVALID_ML_KEM_768_PUBLIC_KEY_LENGTH:${peerPublicKey.length}`);
      }
      return ml_kem768.encapsulate(peerPublicKey);
    },
    decapsulate(cipherText: Uint8Array, secretKey: Uint8Array) {
      if (cipherText.length !== ML_KEM_768_CIPHERTEXT_BYTES) {
        throw new Error(`INVALID_ML_KEM_768_CIPHERTEXT_LENGTH:${cipherText.length}`);
      }
      return ml_kem768.decapsulate(cipherText, secretKey);
    },
  };
}

/** Reports live PQC runtime capabilities for `agent-os doctor --pqc` and telemetry. */
export function probePqcCapabilities(): {
  nativeOpenSslMlDsa65: boolean;
  fips203MlKem768: string;
  fips204MlDsa65: string;
  fips205SlhDsaSha2_128s: string;
} {
  return {
    nativeOpenSslMlDsa65: detectNativeNodeMlDsaSupport(),
    fips203MlKem768: 'noble-fips203-ml-kem-768',
    fips204MlDsa65: 'noble-fips204-ml-dsa-65',
    fips205SlhDsaSha2_128s: 'noble-fips205-slh-dsa-sha2-128s',
  };
}

export * from './cbom-scanner.js';
export * from './cbom-mcp-server.js';
