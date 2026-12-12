// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Cryptographic AgentPassport (`agent-os-passport/v2`) — Open Protocol v2.0 (`AO-29B`).
 *
 * Portable, verifiable "digital passport + driving license" for autonomous AI agents:
 * binds Concordium CIS-8004 `did:ccd:` identity, root human accountability / CIS-4 ZKP
 * commitment (zero raw PII), classical Ed25519 + NIST FIPS-204 `ML-DSA-65` keys,
 * active `DelegationChain` ceiling, Merkle-verified `ExecutionAttestation` track record,
 * and revocation pointer into one fail-closed verifiable credential.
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
  PQ_COSIGNATURE_INVALID_CODE,
  PQ_DIGEST_BINDING_MISMATCH_CODE,
  PQ_DOWNGRADE_REJECTED_CODE,
  PQ_PASSPORT_V2_DOMAIN_PREFIX,
  PQ_PROVIDER_REQUIRED_CODE,
  UNTRUSTED_PQ_SIGNER_CODE,
  type PqArtifactCosignatureEnvelope,
  type PqSignatureProvider,
} from './pq-receipts.js';

export const AGENT_PASSPORT_SCHEMA = 'agent-os-passport/v2' as const;
export const AGENT_PASSPORT_DOMAIN_PREFIX = 'agent-os-passport-v2:' as const;

export const PASSPORT_EXPIRED_CODE = 'PASSPORT_EXPIRED' as const;
export const PASSPORT_REVOKED_CODE = 'PASSPORT_REVOKED' as const;
export const PASSPORT_UNTRUSTED_ISSUER_CODE = 'PASSPORT_UNTRUSTED_ISSUER' as const;
export const PASSPORT_SIGNATURE_INVALID_CODE = 'PASSPORT_SIGNATURE_INVALID' as const;
export const PASSPORT_PII_FORBIDDEN_CODE = 'PASSPORT_PII_FORBIDDEN' as const;

export interface AgentPassportDelegationCeiling {
  allowedActions: string[];
  allowedOrigins: string[];
  maxDailySpendUsd: number;
  maxDelegationDepth: number;
}

export interface AgentPassportTrackRecord {
  attestationsMerkleRoot: string;
  verifiedTaskCount: number;
  refusalCount: number;
  zeroIncidentStreak: number;
  deliveryScorePct: number;
}

export interface AgentPassportPayload {
  schema: typeof AGENT_PASSPORT_SCHEMA;
  passportId: string;
  agentDid: string;
  displayName: string;
  rootHumanAnchor: string;
  rootHumanAnchorKind: 'concordium-account' | 'concordium-cis4-zkp' | 'webauthn-passkey';
  issuerDid: string;
  delegationCeiling: AgentPassportDelegationCeiling;
  trackRecord: AgentPassportTrackRecord;
  revocationPointer: string;
  issuedAt: string;
  expiresAt: string;
}

export interface AgentPassport {
  payload: AgentPassportPayload;
  passportDigest: string;
  issuerPublicKeyPem: string;
  signatureBase64Url: string;
  pqCosignature?: PqArtifactCosignatureEnvelope;
}

const RAW_PII_RE =
  /\b(?:given_name|family_name|passport_number|ssn|national_id|date_of_birth|birthdate|home_address)\b/i;

function assertPassportZeroPii(payload: unknown): void {
  const serialized = JSON.stringify(payload ?? null);
  if (RAW_PII_RE.test(serialized)) {
    throw Object.assign(
      new Error(`${PASSPORT_PII_FORBIDDEN_CODE}: Raw PII fields are strictly forbidden inside AgentPassport v2.`),
      { code: PASSPORT_PII_FORBIDDEN_CODE },
    );
  }
}

export function computeAgentPassportDigest(payload: AgentPassportPayload): string {
  return createHash('sha256')
    .update(`${AGENT_PASSPORT_DOMAIN_PREFIX}${canonicalDecisionJson(payload)}`, 'utf8')
    .digest('hex');
}

export async function issueAgentPassport(input: {
  payload: AgentPassportPayload;
  issuerPrivateKey: KeyObject;
  issuerPublicKey: KeyObject;
  pq?: {
    provider: PqSignatureProvider;
    privateKey: Uint8Array;
    publicKeyBase64Url: string;
    signedAt?: string;
  };
}): Promise<AgentPassport> {
  assertPassportZeroPii(input.payload);
  const passportDigest = computeAgentPassportDigest(input.payload);
  const signingBytes = Buffer.from(`${AGENT_PASSPORT_DOMAIN_PREFIX}${passportDigest}`, 'utf8');
  const sigBuf = cryptoSign(null, signingBytes, input.issuerPrivateKey);
  const issuerPublicKeyPem = input.issuerPublicKey.export({ type: 'spki', format: 'pem' }).toString();

  let pqCosignature: PqArtifactCosignatureEnvelope | undefined;
  if (input.pq) {
    const pqMsg = Buffer.from(`${AGENT_PASSPORT_DOMAIN_PREFIX}${passportDigest}`, 'utf8');
    const pqSig = await input.pq.provider.sign(pqMsg, input.pq.privateKey);
    pqCosignature = {
      domainPrefix: PQ_PASSPORT_V2_DOMAIN_PREFIX,
      algorithm: input.pq.provider.algorithm,
      nistFips: input.pq.provider.nistFips,
      classicalPayloadDigest: passportDigest,
      publicKeyBase64Url: input.pq.publicKeyBase64Url,
      signatureBase64Url: Buffer.from(pqSig).toString('base64url'),
      signedAt: input.pq.signedAt ?? new Date().toISOString(),
    };
  }

  return {
    payload: input.payload,
    passportDigest,
    issuerPublicKeyPem,
    signatureBase64Url: sigBuf.toString('base64url'),
    ...(pqCosignature ? { pqCosignature } : {}),
  };
}

export interface VerifyAgentPassportOptions {
  trustedIssuerPublicKeyPems?: string[];
  trustedPqKeyHashes?: string[];
  pqProvider?: PqSignatureProvider;
  requirePq?: boolean;
  revokedPassportIds?: ReadonlySet<string> | string[];
  nowIso?: string;
}

export interface VerifyAgentPassportResult {
  valid: boolean;
  code?: string;
  reason?: string;
  passportDigest?: string;
  pqVerified: boolean;
  pqAlgorithm?: string;
}

export async function verifyAgentPassport(
  passport: AgentPassport,
  options: VerifyAgentPassportOptions = {},
): Promise<VerifyAgentPassportResult> {
  if (!passport || passport.payload?.schema !== AGENT_PASSPORT_SCHEMA) {
    return { valid: false, code: PASSPORT_SIGNATURE_INVALID_CODE, reason: 'Invalid AgentPassport v2 schema.', pqVerified: false };
  }
  try {
    assertPassportZeroPii(passport.payload);
  } catch (err) {
    return { valid: false, code: PASSPORT_PII_FORBIDDEN_CODE, reason: (err as Error).message, pqVerified: false };
  }

  const nowMs = Date.parse(options.nowIso ?? new Date().toISOString());
  const expMs = Date.parse(passport.payload.expiresAt);
  if (!Number.isFinite(expMs) || nowMs > expMs) {
    return { valid: false, code: PASSPORT_EXPIRED_CODE, reason: `AgentPassport "${passport.payload.passportId}" has expired.`, pqVerified: false };
  }

  const revokedSet = options.revokedPassportIds
    ? new Set(options.revokedPassportIds)
    : undefined;
  if (revokedSet?.has(passport.payload.passportId)) {
    return { valid: false, code: PASSPORT_REVOKED_CODE, reason: `AgentPassport "${passport.payload.passportId}" is revoked.`, pqVerified: false };
  }

  if (options.trustedIssuerPublicKeyPems && options.trustedIssuerPublicKeyPems.length > 0) {
    const normalized = passport.issuerPublicKeyPem.trim();
    const pinned = options.trustedIssuerPublicKeyPems.some((p) => p.trim() === normalized);
    if (!pinned) {
      return {
        valid: false,
        code: PASSPORT_UNTRUSTED_ISSUER_CODE,
        reason: 'AgentPassport issuer public key is not in trustedIssuerPublicKeyPems.',
        pqVerified: false,
      };
    }
  }

  const expectedDigest = computeAgentPassportDigest(passport.payload);
  if (passport.passportDigest !== expectedDigest) {
    return { valid: false, code: PASSPORT_SIGNATURE_INVALID_CODE, reason: 'AgentPassport digest mismatch.', pqVerified: false };
  }

  let classicalOk = false;
  try {
    const pubKey = createPublicKey(passport.issuerPublicKeyPem);
    const signingBytes = Buffer.from(`${AGENT_PASSPORT_DOMAIN_PREFIX}${expectedDigest}`, 'utf8');
    classicalOk = cryptoVerify(null, signingBytes, pubKey, Buffer.from(passport.signatureBase64Url, 'base64url'));
  } catch {
    classicalOk = false;
  }
  if (!classicalOk) {
    return { valid: false, code: PASSPORT_SIGNATURE_INVALID_CODE, reason: 'Classical Ed25519 signature verification failed.', pqVerified: false };
  }

  const pq = passport.pqCosignature;
  if (!pq) {
    if (options.requirePq) {
      return { valid: false, code: PQ_DOWNGRADE_REJECTED_CODE, reason: 'requirePq=true rejected classical-only AgentPassport.', pqVerified: false };
    }
    return { valid: true, passportDigest: expectedDigest, pqVerified: false };
  }

  if (pq.classicalPayloadDigest !== expectedDigest) {
    return { valid: false, code: PQ_DIGEST_BINDING_MISMATCH_CODE, reason: 'PQ cosignature digest binding mismatch.', pqVerified: false };
  }
  const actualPubHash = createHash('sha256')
    .update(Buffer.from(pq.publicKeyBase64Url, 'base64url'))
    .digest('hex');
  if (options.trustedPqKeyHashes && options.trustedPqKeyHashes.length > 0) {
    if (!options.trustedPqKeyHashes.includes(actualPubHash)) {
      return { valid: false, code: UNTRUSTED_PQ_SIGNER_CODE, reason: 'PQ public key hash not pinned.', pqVerified: false };
    }
  }
  if (!options.pqProvider) {
    return { valid: false, code: PQ_PROVIDER_REQUIRED_CODE, reason: 'pqProvider required to verify Hybrid PQ AgentPassport.', pqVerified: false };
  }
  const pqMsg = Buffer.from(`${AGENT_PASSPORT_DOMAIN_PREFIX}${expectedDigest}`, 'utf8');
  const pqValid = await options.pqProvider.verify(
    pqMsg,
    Buffer.from(pq.signatureBase64Url, 'base64url'),
    Buffer.from(pq.publicKeyBase64Url, 'base64url'),
  );
  if (!pqValid) {
    return { valid: false, code: PQ_COSIGNATURE_INVALID_CODE, reason: 'PQ signature verification failed.', pqVerified: false };
  }

  return {
    valid: true,
    passportDigest: expectedDigest,
    pqVerified: true,
    pqAlgorithm: pq.algorithm,
  };
}
