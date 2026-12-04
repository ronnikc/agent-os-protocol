// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Trust-Inherited Derived Passkey ID (WebAuthn FIDO2 + Origin Wallet Assurance)
 * and Multi-Device Lifecycle Manager.
 *
 * Enrolls a hardware-backed FIDO2 Passkey anchored to a verified High-Assurance
 * Origin ID (Concordium IdP, EUDI Wallet PID, Google Wallet mDL, Apple Wallet mDL,
 * or EU Age Attestation). The derived passkey inherits the Origin ID's `trustQuality`
 * and verified boolean predicates without storing raw PII, enabling 1-tap biometric
 * Day-2 auth, multi-device inventory, instant device revocation, and Origin-ID recovery.
 */

import {
  createHash,
  createHmac,
  createPublicKey,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import type {
  OriginVerificationVerdict,
  OriginWalletId,
  TrustQuality,
} from './contracts.js';
import { jwkThumbprint } from './sd-jwt-verifier.js';

export type PasskeyAlgorithm = 'ES256' | 'EdDSA';

export interface DerivedPasskeyRecord {
  derivedId: string;
  credentialId: string;
  deviceLabel: string;
  publicKeyJwk: JsonWebKey;
  publicKeyThumbprint: string;
  alg: PasskeyAlgorithm;
  signCount: number;
  rpId: string;
  origin: string;
  tenant: string;
  /** Origin wallet that attested this passkey (undefined when self_asserted). */
  originWallet?: OriginWalletId;
  trustQuality: TrustQuality;
  verifiedPredicates: string[];
  issuerId?: string;
  issuerCountry?: string;
  originSessionId?: string;
  /** Non-reversible pairwise owner subject key linking multiple devices of the same human. */
  subjectKey: string;
  prfSupported: boolean;
  status: 'active' | 'revoked';
  enrolledAt: string;
  expiresAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  revokedReason?: string;
}

export interface DerivedPasskeyAttestation {
  version: 1;
  derivedId: string;
  credentialId: string;
  subjectKey: string;
  tenant: string;
  rpId: string;
  trustQuality: TrustQuality;
  originWallet?: OriginWalletId;
  verifiedPredicates: string[];
  issuerId?: string;
  issuerCountry?: string;
  accountAuthorityFingerprint: string;
  issuedAt: string;
  expiresAt: string;
  /** HMAC-SHA256 signature by the issuing lobby/relying-party secret. */
  mac: string;
}

export interface PasskeyEnrollmentChallenge {
  challengeId: string;
  challenge: string;
  rpId: string;
  origin: string;
  tenant: string;
  deviceLabel: string;
  originSessionId?: string;
  expectedTrustQuality: TrustQuality;
  createdAt: string;
  expiresAt: string;
}

export interface PasskeyAssertionChallenge {
  challengeId: string;
  challenge: string;
  rpId: string;
  origin: string;
  tenant: string;
  allowedCredentialIds: string[];
  createdAt: string;
  expiresAt: string;
}

export interface WebAuthnResponsePayload {
  credentialId: string;
  /** Base64url-encoded UTF-8 clientDataJSON. */
  clientDataJSON: string;
  /** Base64url-encoded authenticatorData (>= 37 bytes). */
  authenticatorData: string;
  /** Base64url-encoded signature over `authenticatorData || sha256(clientDataJSON)`. */
  signature: string;
}

export interface DerivedPasskeyAssertionResult {
  verified: boolean;
  reason?: string;
  record?: DerivedPasskeyRecord;
  accountAuthorityFingerprint?: string;
  attestation?: DerivedPasskeyAttestation;
}

// ── WebAuthn PRF → HKDF Pairwise Key Derivation ───────────────────────────

/**
 * Derives deterministic 32-byte domain-separated key material from a WebAuthn
 * PRF extension output using RFC 5869 HKDF-SHA256. Different `(rpId, tenant, purpose)`
 * tuples yield unlinkable keys from the same hardware passkey.
 */
export function derivePairwiseKeyFromPrf(
  prfOutput: Uint8Array | Buffer,
  context: { rpId: string; tenant: string; purpose: string },
): Buffer {
  if (prfOutput.byteLength < 16) {
    throw new Error('WebAuthn PRF output must be at least 16 bytes');
  }
  const salt = createHash('sha256')
    .update(`agent-os-prf-salt|${context.rpId}|${context.tenant}`)
    .digest();
  const info = Buffer.from(`agent-os-derived-key|v1|${context.purpose}`, 'utf8');
  return Buffer.from(hkdfSync('sha256', prfOutput, salt, info, 32));
}

// ── WebAuthn Low-Level Cryptographic Verification ─────────────────────────

function parseAuthenticatorData(authDataB64: string): {
  raw: Buffer;
  rpIdHash: Buffer;
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  signCount: number;
} {
  const raw = Buffer.from(authDataB64, 'base64url');
  if (raw.length < 37) {
    throw new Error('authenticatorData shorter than 37 bytes');
  }
  const rpIdHash = raw.subarray(0, 32);
  const flags = raw[32];
  const signCount = raw.readUInt32BE(33);
  return {
    raw,
    rpIdHash,
    flags,
    userPresent: Boolean(flags & 0x01),
    userVerified: Boolean(flags & 0x04),
    signCount,
  };
}

function verifyWebAuthnSignature(params: {
  expectedType: 'webauthn.create' | 'webauthn.get';
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  publicKeyJwk: JsonWebKey;
  alg: PasskeyAlgorithm;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  requireUserVerification?: boolean;
}): { ok: boolean; signCount: number; reason?: string } {
  let clientData: { type?: string; challenge?: string; origin?: string };
  try {
    clientData = JSON.parse(Buffer.from(params.clientDataJSON, 'base64url').toString('utf8')) as {
      type?: string;
      challenge?: string;
      origin?: string;
    };
  } catch {
    return { ok: false, signCount: 0, reason: 'malformed_client_data_json' };
  }

  if (clientData.type !== params.expectedType) {
    return { ok: false, signCount: 0, reason: 'webauthn_type_mismatch' };
  }
  if (clientData.challenge !== params.expectedChallenge) {
    return { ok: false, signCount: 0, reason: 'webauthn_challenge_mismatch' };
  }
  if (clientData.origin !== params.expectedOrigin) {
    return { ok: false, signCount: 0, reason: 'webauthn_origin_mismatch' };
  }

  let parsedAuth;
  try {
    parsedAuth = parseAuthenticatorData(params.authenticatorData);
  } catch {
    return { ok: false, signCount: 0, reason: 'malformed_authenticator_data' };
  }

  const expectedRpHash = createHash('sha256').update(params.expectedRpId, 'utf8').digest();
  if (!parsedAuth.rpIdHash.equals(expectedRpHash)) {
    return { ok: false, signCount: 0, reason: 'webauthn_rpid_mismatch' };
  }
  if (!parsedAuth.userPresent) {
    return { ok: false, signCount: 0, reason: 'webauthn_user_not_present' };
  }
  if (params.requireUserVerification && !parsedAuth.userVerified) {
    return { ok: false, signCount: 0, reason: 'webauthn_user_verification_required' };
  }

  const clientDataHash = createHash('sha256').update(Buffer.from(params.clientDataJSON, 'base64url')).digest();
  const signedBytes = Buffer.concat([parsedAuth.raw, clientDataHash]);
  const sigBuf = Buffer.from(params.signature, 'base64url');

  let keyObj: KeyObject;
  try {
    keyObj = createPublicKey({ key: params.publicKeyJwk as unknown as Record<string, unknown>, format: 'jwk' });
  } catch {
    return { ok: false, signCount: 0, reason: 'invalid_passkey_public_jwk' };
  }

  let valid = false;
  if (params.alg === 'EdDSA') {
    valid = cryptoVerify(null, signedBytes, keyObj, sigBuf);
  } else if (params.alg === 'ES256') {
    // Support both ASN.1 DER (standard WebAuthn) and IEEE P1363 encodings cleanly.
    valid =
      cryptoVerify('sha256', signedBytes, keyObj, sigBuf) ||
      cryptoVerify('sha256', signedBytes, { key: keyObj, dsaEncoding: 'ieee-p1363' }, sigBuf);
  } else {
    return { ok: false, signCount: 0, reason: 'unsupported_passkey_algorithm' };
  }

  if (!valid) {
    return { ok: false, signCount: 0, reason: 'invalid_webauthn_signature' };
  }

  return { ok: true, signCount: parsedAuth.signCount };
}

// ── Derived Passkey Registry & Device Lifecycle ───────────────────────────

interface StoredEnrollChallenge {
  challenge: PasskeyEnrollmentChallenge;
  originVerdict?: OriginVerificationVerdict;
  consumed: boolean;
}

interface StoredAssertChallenge {
  challenge: PasskeyAssertionChallenge;
  consumed: boolean;
}

export interface DerivedPasskeyRegistryOptions {
  /** Server-side HMAC signing secret for DerivedPasskeyAttestation tokens. */
  attestationSecret?: string;
  /** Challenge TTL in ms (default: 5 minutes). */
  challengeTtlMs?: number;
  /** Derived Passkey attestation lifetime in ms (default: 90 days). */
  passkeyTtlMs?: number;
  /** Require biometric/PIN UV flag on WebAuthn operations (default: true). */
  requireUserVerification?: boolean;
  nowMs?: () => number;
}

export class DerivedPasskeyRegistry {
  private readonly records = new Map<string, DerivedPasskeyRecord>(); // key: `${tenant}:${credentialId}`
  private readonly enrollChallenges = new Map<string, StoredEnrollChallenge>();
  private readonly assertChallenges = new Map<string, StoredAssertChallenge>();
  private readonly consumedOriginSessions = new Set<string>();
  private readonly attestationSecret: Buffer;
  private readonly challengeTtlMs: number;
  private readonly passkeyTtlMs: number;
  private readonly requireUserVerification: boolean;
  private readonly nowMs: () => number;

  constructor(options: DerivedPasskeyRegistryOptions = {}) {
    this.attestationSecret = options.attestationSecret
      ? Buffer.from(options.attestationSecret, 'utf8')
      : randomBytes(32);
    this.challengeTtlMs = options.challengeTtlMs ?? 300_000;
    this.passkeyTtlMs = options.passkeyTtlMs ?? 90 * 86_400_000;
    this.requireUserVerification = options.requireUserVerification ?? true;
    this.nowMs = options.nowMs ?? Date.now;
  }

  private recordKey(tenant: string, credentialId: string): string {
    return `${tenant}:${credentialId}`;
  }

  /**
   * Computes a deterministic fingerprint over all currently active derived passkeys
   * for a subject in a tenant. Adding a device or revoking any device changes this
   * fingerprint immediately so dependent agent delegations can auto-invalidate.
   */
  computeAccountAuthorityFingerprint(subjectKey: string, tenant: string): string {
    const active = [...this.records.values()]
      .filter((r) => r.tenant === tenant && r.subjectKey === subjectKey && r.status === 'active')
      .map((r) => `${r.credentialId}:${r.publicKeyThumbprint}:${r.trustQuality}`)
      .sort();
    return createHash('sha256')
      .update(`agent-os-authority|${tenant}|${subjectKey}|${active.join('|')}`)
      .digest('hex');
  }

  signAttestation(record: DerivedPasskeyRecord): DerivedPasskeyAttestation {
    const now = this.nowMs();
    const fingerprint = this.computeAccountAuthorityFingerprint(record.subjectKey, record.tenant);
    const body = {
      version: 1 as const,
      derivedId: record.derivedId,
      credentialId: record.credentialId,
      subjectKey: record.subjectKey,
      tenant: record.tenant,
      rpId: record.rpId,
      trustQuality: record.trustQuality,
      ...(record.originWallet ? { originWallet: record.originWallet } : {}),
      verifiedPredicates: [...record.verifiedPredicates].sort(),
      ...(record.issuerId ? { issuerId: record.issuerId } : {}),
      ...(record.issuerCountry ? { issuerCountry: record.issuerCountry } : {}),
      accountAuthorityFingerprint: fingerprint,
      issuedAt: new Date(now).toISOString(),
      expiresAt: record.expiresAt,
    };
    const mac = createHmac('sha256', this.attestationSecret)
      .update(JSON.stringify(body))
      .digest('hex');
    return { ...body, mac };
  }

  verifyAttestation(attestation: DerivedPasskeyAttestation): { valid: boolean; reason?: string } {
    const { mac, ...body } = attestation;
    const expected = createHmac('sha256', this.attestationSecret)
      .update(JSON.stringify(body))
      .digest('hex');
    if (mac !== expected) return { valid: false, reason: 'invalid_attestation_mac' };
    if (this.nowMs() > Date.parse(attestation.expiresAt)) {
      return { valid: false, reason: 'attestation_expired' };
    }
    const record = this.records.get(this.recordKey(attestation.tenant, attestation.credentialId));
    if (!record || record.status !== 'active') {
      return { valid: false, reason: 'derived_passkey_revoked_or_missing' };
    }
    const currentFp = this.computeAccountAuthorityFingerprint(record.subjectKey, record.tenant);
    if (currentFp !== attestation.accountAuthorityFingerprint) {
      return { valid: false, reason: 'account_authority_changed' };
    }
    return { valid: true };
  }

  /**
   * Starts a Passkey enrollment ceremony. When `originVerdict` is provided, the
   * resulting Passkey inherits that Origin ID's verified `trustQuality` and predicates.
   */
  beginEnrollment(params: {
    originVerdict?: OriginVerificationVerdict;
    origin: string;
    rpId: string;
    tenant: string;
    deviceLabel?: string;
    allowSelfAsserted?: boolean;
  }): PasskeyEnrollmentChallenge {
    const now = this.nowMs();
    if (params.originVerdict) {
      if (params.originVerdict.status !== 'verified') {
        throw new Error('Origin wallet verdict must be verified before deriving a passkey');
      }
      if (params.originVerdict.tenant !== params.tenant || params.originVerdict.origin !== params.origin) {
        throw new Error('Origin wallet verdict origin or tenant does not match enrollment request');
      }
      if (now > Date.parse(params.originVerdict.expiresAt)) {
        throw new Error('Origin wallet verdict has expired; re-verify with your origin wallet');
      }
      if (this.consumedOriginSessions.has(params.originVerdict.sessionId)) {
        throw new Error('Origin wallet verification session has already been used to enroll a passkey');
      }
    } else if (!params.allowSelfAsserted) {
      throw new Error('A verified Origin ID verdict is required to enroll a trust-inherited derived passkey');
    }

    const challengeId = randomUUID();
    const challenge: PasskeyEnrollmentChallenge = {
      challengeId,
      challenge: randomBytes(32).toString('base64url'),
      rpId: params.rpId,
      origin: params.origin,
      tenant: params.tenant,
      deviceLabel: (params.deviceLabel?.trim() || 'Passkey Device').slice(0, 64),
      ...(params.originVerdict ? { originSessionId: params.originVerdict.sessionId } : {}),
      expectedTrustQuality: params.originVerdict ? params.originVerdict.trustQuality : 'self_asserted',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.challengeTtlMs).toISOString(),
    };

    this.enrollChallenges.set(challengeId, {
      challenge,
      originVerdict: params.originVerdict,
      consumed: false,
    });
    return challenge;
  }

  /**
   * Completes WebAuthn Passkey enrollment, minting the Derived Passkey ID and
   * optionally revoking lost credential IDs during Origin-ID recovery.
   */
  completeEnrollment(params: WebAuthnResponsePayload & {
    challengeId: string;
    origin: string;
    tenant: string;
    publicKeyJwk: JsonWebKey;
    alg: PasskeyAlgorithm;
    prfSupported?: boolean;
    /** Optional lost credential IDs to revoke atomically when recovering via Origin ID. */
    revokeCredentialIds?: string[];
  }): { record: DerivedPasskeyRecord; attestation: DerivedPasskeyAttestation; revokedCount: number } {
    const stored = this.enrollChallenges.get(params.challengeId);
    if (!stored) throw new Error('Enrollment challenge not found');
    if (stored.consumed) throw new Error('Enrollment challenge already consumed (replay rejected)');
    if (stored.challenge.tenant !== params.tenant || stored.challenge.origin !== params.origin) {
      throw new Error('Enrollment challenge origin or tenant mismatch');
    }
    const now = this.nowMs();
    if (now > Date.parse(stored.challenge.expiresAt)) {
      stored.consumed = true;
      throw new Error('Enrollment challenge expired');
    }
    if (stored.originVerdict && this.consumedOriginSessions.has(stored.originVerdict.sessionId)) {
      throw new Error('Origin wallet verification session already consumed');
    }
    if (!params.credentialId || params.credentialId.length > 256) {
      throw new Error('Invalid credentialId');
    }
    if (this.records.has(this.recordKey(params.tenant, params.credentialId))) {
      throw new Error('Credential ID is already enrolled in this tenant');
    }

    const sigCheck = verifyWebAuthnSignature({
      expectedType: 'webauthn.create',
      expectedChallenge: stored.challenge.challenge,
      expectedOrigin: stored.challenge.origin,
      expectedRpId: stored.challenge.rpId,
      publicKeyJwk: params.publicKeyJwk,
      alg: params.alg,
      clientDataJSON: params.clientDataJSON,
      authenticatorData: params.authenticatorData,
      signature: params.signature,
      requireUserVerification: this.requireUserVerification,
    });
    if (!sigCheck.ok) {
      throw new Error(`WebAuthn enrollment verification failed: ${sigCheck.reason}`);
    }

    stored.consumed = true;
    if (stored.originVerdict) {
      this.consumedOriginSessions.add(stored.originVerdict.sessionId);
    }

    const thumbprint = jwkThumbprint(params.publicKeyJwk);
    const derivedId = `did:key:passkey:${thumbprint}`;
    const subjectKey = stored.originVerdict?.pairwiseSubjectHash ?? derivedId;

    // Optional Origin-ID recovery revocation: only revoke credentials belonging to the SAME subjectKey!
    let revokedCount = 0;
    if (params.revokeCredentialIds && params.revokeCredentialIds.length > 0) {
      if (!stored.originVerdict || stored.originVerdict.trustQuality !== 'national_authority') {
        throw new Error('Origin-ID recovery revocation requires a verified national_authority Origin ID');
      }
      for (const oldCredId of params.revokeCredentialIds) {
        const existing = this.records.get(this.recordKey(params.tenant, oldCredId));
        if (existing && existing.subjectKey === subjectKey && existing.status === 'active') {
          existing.status = 'revoked';
          existing.revokedAt = new Date(now).toISOString();
          existing.revokedReason = 'origin_id_recovery_replacement';
          revokedCount++;
        }
      }
    }

    const record: DerivedPasskeyRecord = {
      derivedId,
      credentialId: params.credentialId,
      deviceLabel: stored.challenge.deviceLabel,
      publicKeyJwk: params.publicKeyJwk,
      publicKeyThumbprint: thumbprint,
      alg: params.alg,
      signCount: sigCheck.signCount,
      rpId: stored.challenge.rpId,
      origin: stored.challenge.origin,
      tenant: params.tenant,
      ...(stored.originVerdict
        ? {
            originWallet: stored.originVerdict.walletId,
            trustQuality: stored.originVerdict.trustQuality,
            verifiedPredicates: [...stored.originVerdict.verifiedPredicates],
            issuerId: stored.originVerdict.issuerId,
            issuerCountry: stored.originVerdict.issuerCountry,
            originSessionId: stored.originVerdict.sessionId,
          }
        : {
            trustQuality: 'self_asserted',
            verifiedPredicates: [],
          }),
      subjectKey,
      prfSupported: Boolean(params.prfSupported),
      status: 'active',
      enrolledAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.passkeyTtlMs).toISOString(),
    };

    this.records.set(this.recordKey(params.tenant, params.credentialId), record);
    const attestation = this.signAttestation(record);
    return { record: { ...record }, attestation, revokedCount };
  }

  /**
   * Starts a 1-tap biometric WebAuthn assertion challenge for an enrolled Derived Passkey ID.
   */
  beginAssertion(params: {
    origin: string;
    rpId: string;
    tenant: string;
    credentialId?: string;
    subjectKey?: string;
  }): PasskeyAssertionChallenge {
    const now = this.nowMs();
    const allowedCredentialIds: string[] = [];
    if (params.credentialId) {
      allowedCredentialIds.push(params.credentialId);
    } else if (params.subjectKey) {
      for (const rec of this.records.values()) {
        if (rec.tenant === params.tenant && rec.subjectKey === params.subjectKey && rec.status === 'active') {
          allowedCredentialIds.push(rec.credentialId);
        }
      }
    }
    const challengeId = randomUUID();
    const challenge: PasskeyAssertionChallenge = {
      challengeId,
      challenge: randomBytes(32).toString('base64url'),
      rpId: params.rpId,
      origin: params.origin,
      tenant: params.tenant,
      allowedCredentialIds,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.challengeTtlMs).toISOString(),
    };
    this.assertChallenges.set(challengeId, { challenge, consumed: false });
    return challenge;
  }

  /**
   * Verifies a 1-tap WebAuthn assertion against the stored Derived Passkey record,
   * checking revocation, expiry, signature, and monotonic `signCount` anti-clone rules.
   */
  completeAssertion(params: WebAuthnResponsePayload & {
    challengeId: string;
    origin: string;
    tenant: string;
  }): DerivedPasskeyAssertionResult {
    const stored = this.assertChallenges.get(params.challengeId);
    if (!stored) return { verified: false, reason: 'assertion_challenge_not_found' };
    if (stored.consumed) return { verified: false, reason: 'assertion_challenge_replayed' };
    if (stored.challenge.tenant !== params.tenant || stored.challenge.origin !== params.origin) {
      return { verified: false, reason: 'assertion_origin_or_tenant_mismatch' };
    }
    const now = this.nowMs();
    if (now > Date.parse(stored.challenge.expiresAt)) {
      stored.consumed = true;
      return { verified: false, reason: 'assertion_challenge_expired' };
    }
    stored.consumed = true;

    const record = this.records.get(this.recordKey(params.tenant, params.credentialId));
    if (!record) return { verified: false, reason: 'derived_passkey_not_found' };
    if (record.status !== 'active') return { verified: false, reason: 'derived_passkey_revoked' };
    if (now > Date.parse(record.expiresAt)) return { verified: false, reason: 'derived_passkey_expired' };

    if (
      stored.challenge.allowedCredentialIds.length > 0 &&
      !stored.challenge.allowedCredentialIds.includes(params.credentialId)
    ) {
      return { verified: false, reason: 'credential_not_allowed_for_challenge' };
    }

    const sigCheck = verifyWebAuthnSignature({
      expectedType: 'webauthn.get',
      expectedChallenge: stored.challenge.challenge,
      expectedOrigin: stored.challenge.origin,
      expectedRpId: stored.challenge.rpId,
      publicKeyJwk: record.publicKeyJwk,
      alg: record.alg,
      clientDataJSON: params.clientDataJSON,
      authenticatorData: params.authenticatorData,
      signature: params.signature,
      requireUserVerification: this.requireUserVerification,
    });
    if (!sigCheck.ok) {
      return { verified: false, reason: sigCheck.reason };
    }

    // Anti-clone check per WebAuthn spec: if either stored or incoming signCount > 0, incoming MUST increase.
    if ((record.signCount > 0 || sigCheck.signCount > 0) && sigCheck.signCount <= record.signCount) {
      return { verified: false, reason: 'passkey_sign_count_regression' };
    }

    record.signCount = sigCheck.signCount;
    record.lastUsedAt = new Date(now).toISOString();

    const accountAuthorityFingerprint = this.computeAccountAuthorityFingerprint(record.subjectKey, record.tenant);
    const attestation = this.signAttestation(record);
    return {
      verified: true,
      record: { ...record },
      accountAuthorityFingerprint,
      attestation,
    };
  }

  getRecord(credentialId: string, tenant: string): DerivedPasskeyRecord | undefined {
    const rec = this.records.get(this.recordKey(tenant, credentialId));
    return rec ? { ...rec } : undefined;
  }

  listDevices(subjectKey: string, tenant: string): {
    subjectKey: string;
    accountAuthorityFingerprint: string;
    devices: DerivedPasskeyRecord[];
  } {
    const devices = [...this.records.values()]
      .filter((r) => r.tenant === tenant && r.subjectKey === subjectKey)
      .map((r) => ({ ...r }));
    return {
      subjectKey,
      accountAuthorityFingerprint: this.computeAccountAuthorityFingerprint(subjectKey, tenant),
      devices,
    };
  }

  revokeDevice(params: {
    credentialId: string;
    tenant: string;
    reason?: string;
  }): { revoked: boolean; accountAuthorityFingerprint?: string } {
    const rec = this.records.get(this.recordKey(params.tenant, params.credentialId));
    if (!rec) return { revoked: false };
    rec.status = 'revoked';
    rec.revokedAt = new Date(this.nowMs()).toISOString();
    rec.revokedReason = params.reason?.trim() || 'owner_revoked';
    return {
      revoked: true,
      accountAuthorityFingerprint: this.computeAccountAuthorityFingerprint(rec.subjectKey, rec.tenant),
    };
  }
}

// ── Test & Fixture WebAuthn Response Helper ───────────────────────────────

/**
 * Generates a real cryptographically signed WebAuthn create/get response for
 * automated tests and local developer fixtures.
 */
export function createTestWebAuthnResponse(params: {
  type: 'webauthn.create' | 'webauthn.get';
  challenge: string;
  origin: string;
  rpId: string;
  credentialId: string;
  privateKey: KeyObject;
  alg: PasskeyAlgorithm;
  signCount?: number;
  userVerified?: boolean;
}): WebAuthnResponsePayload {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: params.type,
      challenge: params.challenge,
      origin: params.origin,
      crossOrigin: false,
    }),
    'utf8',
  ).toString('base64url');

  const rpIdHash = createHash('sha256').update(params.rpId, 'utf8').digest();
  const flags = 0x01 | (params.userVerified === false ? 0x00 : 0x04);
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(params.signCount ?? 0, 0);
  const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), counterBuf]);
  const authenticatorData = authData.toString('base64url');

  const clientDataHash = createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest();
  const signedBytes = Buffer.concat([authData, clientDataHash]);
  const sig =
    params.alg === 'EdDSA'
      ? cryptoSign(null, signedBytes, params.privateKey)
      : cryptoSign('sha256', signedBytes, params.privateKey);

  return {
    credentialId: params.credentialId,
    clientDataJSON,
    authenticatorData,
    signature: sig.toString('base64url'),
  };
}
