// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Cryptographic `ExecutionAttestation` (Open Protocol v1.2 — Phase 27 / AO-27D).
 *
 * SLSA-style verifiable execution provenance for AI agents binding:
 *  - Human intent (`promptSha256`, approved `decisionReceiptDigest`, optional `delegationRootDid`)
 *  - Execution runtime (`provider`, `modelId`, `harnessProfile`, `skillDigests[]`)
 *  - Deterministic SHA-256 Merkle roots over tool calls & file diffs (ZERO raw prompts/secrets/PII)
 *  - Independent verification outcome (`verifierContractSha256`, `verdictSha256`, `passed`)
 *  - Classical Ed25519 signature + optional NIST FIPS-204 (`ML-DSA-65`) / FIPS-205 (`SLH-DSA-SHA2-128s`)
 *    co-signature under domain prefix `agent-os-pq-attestation-v1:`.
 */

import {
  createHash,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';
import {
  attachPqArtifactCosignature,
  verifyPqArtifactCosignature,
  type AttachPqCosignatureInput,
  type PqArtifactCosignatureEnvelope,
  type PqDomainPrefix,
  type VerifyPqCosignatureOptions,
} from './pq-receipts.js';

export const EXECUTION_ATTESTATION_SCHEMA = 'agent-os-execution-attestation/v1.2' as const;
export const EXECUTION_ATTESTATION_DOMAIN_PREFIX = 'agent-os-execution-attestation-v1:' as const;
export const PQ_ATTESTATION_DOMAIN_PREFIX = 'agent-os-pq-attestation-v1:' as const;
export const ATTESTATION_SECRET_LEAK_REJECTED_CODE = 'ATTESTATION_SECRET_LEAK_REJECTED' as const;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{18,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
];

export interface ExecutionAttestationPayload {
  schema: typeof EXECUTION_ATTESTATION_SCHEMA;
  attestation_id: string;
  task_id: string;
  agent_id: string;
  lobby_id: string;
  started_at: string;
  completed_at: string;
  intent: {
    promptSha256: string;
    decisionReceiptDigest: string;
    delegationRootDid?: string;
    policySha256?: string;
  };
  runtime: {
    provider: string;
    modelId: string;
    harnessProfile: string;
    skillDigests: string[];
  };
  execution: {
    toolCallsMerkleRoot: string;
    fileDiffsMerkleRoot: string;
    toolCallCount: number;
    refusedCount: number;
    totalCostUsd: number;
  };
  verification: {
    verifierContractSha256?: string;
    verdictSha256?: string;
    passed: boolean;
  };
}

export interface SignedExecutionAttestation {
  payload: ExecutionAttestationPayload;
  payload_digest: string;
  signer: {
    scheme: 'ed25519';
    id: string;
    public_key: string;
  };
  signature: string;
  pq_cosignature?: PqArtifactCosignatureEnvelope;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function assertNoLeakedSecret(value: unknown, path = 'root', depth = 0): void {
  if (depth > 15 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    for (const pat of SECRET_PATTERNS) {
      if (pat.test(value)) {
        throw new Error(
          `${ATTESTATION_SECRET_LEAK_REJECTED_CODE}: Refusing to attest raw secret material at "${path}".`,
        );
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoLeakedSecret(v, `${path}[${i}]`, depth + 1));
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertNoLeakedSecret(v, `${path}.${k}`, depth + 1);
    }
  }
}

/**
 * Computes a deterministic SHA-256 binary Merkle root over an ordered list of canonical items
 * (tool call summaries or file diff digests). Empty list commits to `sha256("empty-merkle-v1")`.
 */
export function computeExecutionMerkleRoot(items: readonly unknown[]): string {
  if (items.length === 0) {
    return sha256Hex('agent-os-empty-merkle-v1');
  }
  let level: Buffer[] = items.map((item) =>
    createHash('sha256')
      .update(Buffer.from([0x00]))
      .update(canonicalDecisionJson(item), 'utf8')
      .digest(),
  );
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) {
        next.push(
          createHash('sha256')
            .update(Buffer.from([0x01]))
            .update(level[i])
            .update(level[i + 1])
            .digest(),
        );
      } else {
        next.push(level[i]);
      }
    }
    level = next;
  }
  return level[0].toString('hex');
}

export function computeExecutionAttestationDigest(payload: ExecutionAttestationPayload): string {
  return sha256Hex(`${EXECUTION_ATTESTATION_DOMAIN_PREFIX}${canonicalDecisionJson(payload)}`);
}

export function buildExecutionAttestationPayload(
  input: Omit<ExecutionAttestationPayload, 'schema'>,
): ExecutionAttestationPayload {
  assertNoLeakedSecret(input);
  const payload: ExecutionAttestationPayload = {
    schema: EXECUTION_ATTESTATION_SCHEMA,
    ...input,
    runtime: {
      ...input.runtime,
      skillDigests: [...input.runtime.skillDigests].sort(),
    },
  };
  return payload;
}

export function signExecutionAttestationEd25519(
  payload: ExecutionAttestationPayload,
  signer: {
    privateKey: KeyObject;
    publicKey: KeyObject;
    signerId: string;
  },
): SignedExecutionAttestation {
  assertNoLeakedSecret(payload);
  const payloadDigest = computeExecutionAttestationDigest(payload);
  const signingBytes = Buffer.from(
    `${EXECUTION_ATTESTATION_DOMAIN_PREFIX}${canonicalDecisionJson(payload)}`,
    'utf8',
  );
  const sig = cryptoSign(null, signingBytes, signer.privateKey).toString('base64url');
  const pubPem = signer.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return {
    payload,
    payload_digest: payloadDigest,
    signer: {
      scheme: 'ed25519',
      id: signer.signerId.trim(),
      public_key: pubPem,
    },
    signature: sig,
  };
}

/**
 * Attaches a NIST FIPS-204 (`ML-DSA-65`) or FIPS-205 (`SLH-DSA-SHA2-128s`) co-signature
 * over `agent-os-pq-attestation-v1:<payload_digest>` to a classically signed `ExecutionAttestation`.
 */
export async function attachPqCosignatureToAttestation(
  attestation: SignedExecutionAttestation,
  input: AttachPqCosignatureInput,
): Promise<SignedExecutionAttestation> {
  const classical = await verifyExecutionAttestation(attestation, {
    allowUntrustedSigner: true,
  });
  if (!classical.valid) {
    throw new Error(`CLASSICAL_ATTESTATION_INVALID: ${classical.reason ?? 'unknown'}`);
  }
  const pq = await attachPqArtifactCosignature(
    attestation.payload_digest,
    PQ_ATTESTATION_DOMAIN_PREFIX as unknown as PqDomainPrefix,
    input,
  );
  return {
    ...attestation,
    pq_cosignature: pq,
  };
}

export interface VerifyExecutionAttestationOptions extends VerifyPqCosignatureOptions {
  expectedDecisionReceiptDigest?: string;
  trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
  allowUntrustedSigner?: boolean;
}

export interface ExecutionAttestationVerificationResult {
  valid: boolean;
  classicalValid: boolean;
  pqVerified: boolean;
  code?: string;
  reason?: string;
}

/**
 * Fail-closed verifier for Open Protocol v1.2 `ExecutionAttestation`s (classical Ed25519 + optional Hybrid PQ).
 */
export async function verifyExecutionAttestation(
  attestation: SignedExecutionAttestation,
  options: VerifyExecutionAttestationOptions = {},
): Promise<ExecutionAttestationVerificationResult> {
  try {
    assertNoLeakedSecret(attestation.payload);
  } catch (err) {
    return {
      valid: false,
      classicalValid: false,
      pqVerified: false,
      code: ATTESTATION_SECRET_LEAK_REJECTED_CODE,
      reason: err instanceof Error ? err.message : 'Secret leak detected in attestation.',
    };
  }

  if (attestation.payload?.schema !== EXECUTION_ATTESTATION_SCHEMA) {
    return {
      valid: false,
      classicalValid: false,
      pqVerified: false,
      code: 'INVALID_ATTESTATION_SCHEMA',
      reason: `Expected schema ${EXECUTION_ATTESTATION_SCHEMA}.`,
    };
  }

  if (
    options.expectedDecisionReceiptDigest &&
    attestation.payload.intent.decisionReceiptDigest !== options.expectedDecisionReceiptDigest
  ) {
    return {
      valid: false,
      classicalValid: false,
      pqVerified: false,
      code: 'RECEIPT_DIGEST_MISMATCH',
      reason: 'ExecutionAttestation intent.decisionReceiptDigest does not match expected DecisionReceipt.',
    };
  }

  const recomputedDigest = computeExecutionAttestationDigest(attestation.payload);
  if (recomputedDigest !== attestation.payload_digest) {
    return {
      valid: false,
      classicalValid: false,
      pqVerified: false,
      code: 'PAYLOAD_DIGEST_MISMATCH',
      reason: 'ExecutionAttestation payload_digest mismatch.',
    };
  }

  const hasPinned = Boolean(options.trustedPublicKeys && options.trustedPublicKeys.length > 0);
  if (!hasPinned && !options.allowUntrustedSigner) {
    return {
      valid: false,
      classicalValid: false,
      pqVerified: false,
      code: 'NO_TRUSTED_SIGNERS_CONFIGURED',
      reason: 'Configure trustedPublicKeys before verifying ExecutionAttestations.',
    };
  }

  let pubObj: KeyObject;
  try {
    pubObj = createPublicKey(attestation.signer.public_key);
  } catch {
    return {
      valid: false,
      classicalValid: false,
      pqVerified: false,
      code: 'INVALID_SIGNER_KEY',
      reason: 'Malformed Ed25519 signer public_key.',
    };
  }

  if (hasPinned) {
    const actualDer = pubObj.export({ type: 'spki', format: 'der' });
    const pinnedMatch = options.trustedPublicKeys!.some((k) => {
      try {
        const ko = typeof k === 'string' ? createPublicKey(k) : k;
        return ko.export({ type: 'spki', format: 'der' }).equals(actualDer);
      } catch {
        return false;
      }
    });
    if (!pinnedMatch) {
      return {
        valid: false,
        classicalValid: false,
        pqVerified: false,
        code: 'UNTRUSTED_ATTESTATION_SIGNER',
        reason: 'ExecutionAttestation signer public_key is not in trustedPublicKeys.',
      };
    }
  }

  const signingBytes = Buffer.from(
    `${EXECUTION_ATTESTATION_DOMAIN_PREFIX}${canonicalDecisionJson(attestation.payload)}`,
    'utf8',
  );
  const sigOk = cryptoVerify(
    null,
    signingBytes,
    pubObj,
    Buffer.from(attestation.signature, 'base64url'),
  );
  if (!sigOk) {
    return {
      valid: false,
      classicalValid: false,
      pqVerified: false,
      code: 'INVALID_ATTESTATION_SIGNATURE',
      reason: 'Ed25519 signature verification failed on ExecutionAttestation.',
    };
  }

  if (options.requirePq || attestation.pq_cosignature) {
    const pqRes = await verifyPqArtifactCosignature(
      attestation.payload_digest,
      PQ_ATTESTATION_DOMAIN_PREFIX as unknown as PqDomainPrefix,
      attestation.pq_cosignature,
      options,
    );
    if (!pqRes.valid) {
      return {
        valid: false,
        classicalValid: true,
        pqVerified: false,
        code: pqRes.code ?? 'PQ_COSIGNATURE_INVALID',
        reason: pqRes.reason,
      };
    }
    return { valid: true, classicalValid: true, pqVerified: pqRes.pqVerified };
  }

  return { valid: true, classicalValid: true, pqVerified: false };
}
