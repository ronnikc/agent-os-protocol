// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Abstracted Concordium Identity Evidence Bridge (`@agent-os-protocol/concordium-commerce`).
 *
 * Bridges external verified identity sources — EUDI PID (RFC 9901 SD-JWT VC), Google/Apple
 * Wallet mDL (ISO 18013-5 OpenID4VP), and KYC/IdP partners such as **Persona** — into two
 * Concordium output targets from a single fail-closed cryptographic engine:
 *
 *  - **Stage 1 (Permissionless, Live Today):** CIS-4 Web3 ID credential drafts + Concordium
 *    `AtomicStatementV2` Zero-Knowledge Proof (ZKP) statement builders & evaluators (age >= N
 *    via `AttributeInRange` on `dob`, country/nationality via `AttributeInSet` / `AttributeNotInSet`)
 *    plus Agent OS operator identity attestation bound to a Concordium account address.
 *  - **Stage 2 (Native Concordium Base ID + L1 Accountability Anchor):** Single-use Ed25519
 *    handoff JWTs (`typ: ccd-ext-id-handoff+jwt`) bound to `(genesisHash, idObjectRequestHash,
 *    intendedSignerPublicKey, profile, relyingPartyOrigin)` with atomic replay-safe consumption
 *    for Concordium's `identity-provider-service` (`IDENTITY_VERIFICATION_QUERY_URL`).
 */

import crypto, { type KeyObject } from 'node:crypto';
import { AccountAddress, CIS4Contract, ContractAddress } from '@concordium/web-sdk';
import {
  attachPqArtifactCosignature,
  PQ_ID_HANDOFF_DOMAIN_PREFIX,
  verifyPqArtifactCosignature,
  type AttachPqCosignatureInput,
  type PqArtifactCosignatureEnvelope,
  type PqArtifactVerificationResult,
  type VerifyPqCosignatureOptions,
} from '@agent-os-protocol/protocol-core';
import { CONCORDIUM_PUBLIC_GRPC_ENDPOINTS } from './decision-receipt-verifier.js';

export const IDENTITY_HANDOFF_JWT_TYP = 'ccd-ext-id-handoff+jwt';
export const IDENTITY_BRIDGE_VERSION = '1.2.0';
export const ONCHAIN_PII_REJECTED_CODE = 'ONCHAIN_PII_REJECTED' as const;

const FORBIDDEN_ONCHAIN_PII_KEY_PATTERNS: readonly RegExp[] = [
  /^(first_?name|last_?name|full_?name|given_?name|family_?name)$/i,
  /^(birth_?date|date_?of_?birth|dob_?raw)$/i,
  /^(document_?number|passport_?number|id_?doc_?number|national_?id|ssn|social_?security|tax_?id|cpr_?number)$/i,
  /^(email|email_?address|phone|phone_?number|street_?address|home_?address)$/i,
];

const FORBIDDEN_ONCHAIN_PII_VALUE_PATTERNS: readonly RegExp[] = [
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  /\b\d{3}-\d{2}-\d{4}\b/,
];

export class OnChainPiiRejectedError extends Error {
  readonly code = ONCHAIN_PII_REJECTED_CODE;
  readonly field: string;

  constructor(field: string, message?: string) {
    super(
      message ??
        `${ONCHAIN_PII_REJECTED_CODE}: Refusing to anchor raw PII ("${field}") on-chain (HNDL privacy violation). Commit only SHA-256 hashes or ZKPs on-chain.`,
    );
    this.name = 'OnChainPiiRejectedError';
    this.field = field;
  }
}

/**
 * Zero-PII On-Chain HNDL Guard (`ONCHAIN_PII_REJECTED`).
 * Recursively inspects any public memo, CIS-4 metadata, or on-chain anchor payload and throws
 * `OnChainPiiRejectedError` fail-closed if raw personally identifiable fields or values appear.
 */
export function assertNoOnChainPii(payload: unknown, path = 'root', depth = 0): void {
  if (depth > 20 || payload === null || payload === undefined) return;
  if (typeof payload === 'string') {
    for (const pat of FORBIDDEN_ONCHAIN_PII_VALUE_PATTERNS) {
      if (pat.test(payload)) {
        throw new OnChainPiiRejectedError(path);
      }
    }
    return;
  }
  if (Array.isArray(payload)) {
    payload.forEach((item, idx) => assertNoOnChainPii(item, `${path}[${idx}]`, depth + 1));
    return;
  }
  if (typeof payload === 'object') {
    for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
      for (const pat of FORBIDDEN_ONCHAIN_PII_KEY_PATTERNS) {
        if (pat.test(k)) {
          throw new OnChainPiiRejectedError(`${path}.${k}`);
        }
      }
      assertNoOnChainPii(v, `${path}.${k}`, depth + 1);
    }
  }
}

/**
 * Attaches an Open Protocol v1.2 Post-Quantum co-signature (`agent-os-pq-id-handoff-v1:`)
 * to a Stage 2 `ccd-ext-id-handoff+jwt` compact JWS string.
 */
export async function attachPqCosignatureToHandoffJwt(
  handoffJwt: string,
  input: AttachPqCosignatureInput,
): Promise<PqArtifactCosignatureEnvelope> {
  if (typeof handoffJwt !== 'string' || handoffJwt.split('.').length !== 3) {
    throw new Error('MALFORMED_HANDOFF_JWT');
  }
  const jwtDigest = crypto.createHash('sha256').update(handoffJwt, 'utf8').digest('hex');
  return attachPqArtifactCosignature(jwtDigest, PQ_ID_HANDOFF_DOMAIN_PREFIX, input);
}

/**
 * Verifies an Open Protocol v1.2 Post-Quantum co-signature bound to a `ccd-ext-id-handoff+jwt`.
 */
export async function verifyHandoffJwtPqCosignature(
  handoffJwt: string,
  pqCosignature: PqArtifactCosignatureEnvelope | undefined,
  options: VerifyPqCosignatureOptions = {},
): Promise<PqArtifactVerificationResult> {
  if (typeof handoffJwt !== 'string' || handoffJwt.split('.').length !== 3) {
    return {
      valid: false,
      hasPqCosignature: Boolean(pqCosignature),
      pqVerified: false,
      code: 'PQ_COSIGNATURE_INVALID',
      reason: 'MALFORMED_HANDOFF_JWT',
    };
  }
  const jwtDigest = crypto.createHash('sha256').update(handoffJwt, 'utf8').digest('hex');
  return verifyPqArtifactCosignature(jwtDigest, PQ_ID_HANDOFF_DOMAIN_PREFIX, pqCosignature, options);
}

export type BuiltinIdentityProfileId =
  | 'eudi-pid-sd-jwt'
  | 'google-mdl-openid4vp'
  | 'apple-mdl-openid4vp'
  | 'persona-kyc'
  | 'eudi-age-only';

export type IdentityAssuranceLevel = 'high' | 'substantial';

export interface IdentityProfileDefinition {
  id: string;
  format: 'vc+sd-jwt' | 'mso_mdoc' | 'persona-inquiry-v1' | string;
  eligibleForNativeIssuance: boolean;
  eligibleForCis4Web3Id: boolean;
  assurance: IdentityAssuranceLevel;
  requiredClaims: readonly string[];
  description: string;
}

export const SUPPORTED_IDENTITY_PROFILES: Readonly<Record<BuiltinIdentityProfileId, IdentityProfileDefinition>> =
  Object.freeze({
    'eudi-pid-sd-jwt': {
      id: 'eudi-pid-sd-jwt',
      format: 'vc+sd-jwt',
      eligibleForNativeIssuance: true,
      eligibleForCis4Web3Id: true,
      assurance: 'high',
      requiredClaims: ['given_name', 'family_name', 'birthdate', 'nationality'],
      description: 'EUDI Wallet PID SD-JWT VC (RFC 9901 + KB-JWT holder binding)',
    },
    'google-mdl-openid4vp': {
      id: 'google-mdl-openid4vp',
      format: 'mso_mdoc',
      eligibleForNativeIssuance: true,
      eligibleForCis4Web3Id: true,
      assurance: 'high',
      requiredClaims: ['given_name', 'family_name', 'birth_date', 'issuing_country'],
      description: 'Google Wallet mDL (ISO 18013-5 OpenID4VP)',
    },
    'apple-mdl-openid4vp': {
      id: 'apple-mdl-openid4vp',
      format: 'mso_mdoc',
      eligibleForNativeIssuance: true,
      eligibleForCis4Web3Id: true,
      assurance: 'high',
      requiredClaims: ['given_name', 'family_name', 'birth_date', 'issuing_country'],
      description: 'Apple Wallet mDL (ISO 18013-5 OpenID4VP)',
    },
    'persona-kyc': {
      id: 'persona-kyc',
      format: 'persona-inquiry-v1',
      eligibleForNativeIssuance: true,
      eligibleForCis4Web3Id: true,
      assurance: 'high',
      requiredClaims: ['given_name', 'family_name', 'birthdate', 'country_of_residence'],
      description: 'Persona KYC Inquiry (HMAC-SHA256 Persona-Signature webhook or verified Inquiry API)',
    },
    'eudi-age-only': {
      id: 'eudi-age-only',
      format: 'vc+sd-jwt',
      eligibleForNativeIssuance: false,
      eligibleForCis4Web3Id: true,
      assurance: 'substantial',
      requiredClaims: ['age_over_18'],
      description: 'Eligibility-only age proof (allowed for CIS-4/ZKP eligibility; strictly rejected for native Base ID)',
    },
  });

export interface NormalizedConcordiumIdentityAttributes {
  firstName?: string;
  lastName?: string;
  /** Compact `YYYYMMDD` date of birth matching Concordium attribute encoding for `AttributeInRange` ZKP. */
  dob?: string;
  /** ISO-3166-1 alpha-2 uppercase country code (e.g. `DK`, `DE`, `US`). */
  countryOfResidence?: string;
  /** ISO-3166-1 alpha-2 uppercase nationality code. */
  nationality?: string;
  /** Concordium idDocType (`1`=Passport, `2`=National ID, `3`=Driving License). */
  idDocType?: string;
  idDocIssuer?: string;
  idDocIssuedAt?: string;
  idDocExpiresAt?: string;
  ageOver18?: boolean;
  evidenceProvider: string;
  assuranceLevel: IdentityAssuranceLevel;
  /** SHA-256 commitment to the external provider inquiry/assertion reference (never raw PII). */
  evidenceRefHash: string;
}

export interface IdentityEvidenceVerifyContext {
  profile: IdentityProfileDefinition;
  expectedNonce: string;
  expectedAudience: string;
  nowSec: number;
}

export type IdentityEvidenceAdapterResult =
  | {
      ok: true;
      claims: Record<string, unknown>;
      attributes: NormalizedConcordiumIdentityAttributes;
      providerReferenceId: string;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export interface IdentityEvidenceAdapter {
  readonly id: string;
  readonly profiles: readonly string[];
  verify(input: Record<string, unknown>, ctx: IdentityEvidenceVerifyContext): IdentityEvidenceAdapterResult;
}

export type ConcordiumZkpAtomicStatement =
  | {
      type: 'AttributeInRange';
      attributeTag: 'dob' | 'idDocIssuedAt' | 'idDocExpiresAt';
      lower: string;
      upper: string;
    }
  | {
      type: 'AttributeInSet';
      attributeTag: 'countryOfResidence' | 'nationality' | 'idDocIssuer' | 'idDocType';
      set: string[];
    }
  | {
      type: 'AttributeNotInSet';
      attributeTag: 'countryOfResidence' | 'nationality' | 'idDocIssuer' | 'idDocType';
      set: string[];
    }
  | {
      type: 'RevealAttribute';
      attributeTag: 'countryOfResidence' | 'nationality' | 'idDocType' | 'dob';
    };

export interface Cis4Web3IdCredentialDraft {
  schema: 'concordium-cis4-web3id-draft/v1';
  profile: string;
  evidenceProvider: string;
  assuranceLevel: IdentityAssuranceLevel;
  subjectAccountAddress?: string;
  issuerContract?: { index: number; subindex: number };
  validFrom: string;
  validUntil: string;
  /** Privacy-safe CIS-4 attributes ready for Concordium ZKP statements (`dob`, `countryOfResidence`, `nationality`). */
  attributes: {
    dob?: string;
    countryOfResidence?: string;
    nationality?: string;
    idDocType?: string;
    ageOver18?: boolean;
    evidenceProvider: string;
    assuranceLevel: IdentityAssuranceLevel;
    evidenceRefHash: string;
    /** Optional Grover-safe SHA-256 fingerprint of the operator's Post-Quantum public key (`ML-DSA-65`/`SLH-DSA`). */
    pqKeySha256?: string;
  };
  /** SHA-256 digest committing to the canonical CIS-4 draft attributes & validity window. */
  credentialDigest: string;
  note: string;
}

export interface PreIdentityBindingInput {
  genesisHash: string;
  idObjectRequestHash: string;
  intendedSignerPublicKey: string;
  profile: string;
  relyingPartyOrigin: string;
}

export interface PersonaWebhookVerificationInput {
  /** Raw JSON string body received from Persona webhook (or Inquiry API JSON string). */
  rawPayload: string;
  /** Value of the `Persona-Signature` HTTP header (`t=<unix>,v1=<hex_hmac_sha256>`). */
  personaSignatureHeader?: string;
  /** Shared Persona webhook secret (`whsec_...` or configured secret). */
  webhookSecret?: string;
  /** Maximum allowed webhook timestamp skew in seconds (default 300s). */
  maxSkewSeconds?: number;
  /** Optional expected reference-id / nonce binding from the challenge. */
  expectedReferenceId?: string;
  nowSec?: number;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64url');
}

function base64UrlDecode(str: string): string {
  return Buffer.from(str, 'base64url').toString('utf8');
}

function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

function normalizeIsoDateToYyyymmdd(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (/^\d{8}$/.test(trimmed)) return trimmed;
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return undefined;
  return `${m[1]}${m[2]}${m[3]}`;
}

function normalizeCountryCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const code = raw.trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(code)) return code;
  return undefined;
}

export function computePreIdentityBindingDigest(input: PreIdentityBindingInput): string {
  return sha256Hex(
    canonicalJson({
      genesisHash: input.genesisHash,
      idObjectRequestHash: input.idObjectRequestHash,
      intendedSignerPublicKey: input.intendedSignerPublicKey,
      profile: input.profile,
      relyingPartyOrigin: input.relyingPartyOrigin,
      version: IDENTITY_BRIDGE_VERSION,
    }),
  );
}

/**
 * Signs a Persona webhook payload using Persona's exact `Persona-Signature` format:
 * `t=<unix_seconds>,v1=<hmac_sha256_hex(secret, "${t}.${rawPayload}")>`.
 */
export function signPersonaWebhookPayload(
  rawPayload: string,
  webhookSecret: string,
  timestampSec = Math.floor(Date.now() / 1000),
): string {
  const digest = crypto
    .createHmac('sha256', webhookSecret)
    .update(`${timestampSec}.${rawPayload}`, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

/**
 * Verifies a Persona Inquiry webhook payload (or verified Inquiry API payload) fail-closed.
 * Enforces HMAC-SHA256 `Persona-Signature` with constant-time comparison, timestamp freshness,
 * approved/completed status, and required identity attributes (`birthdate`, `country_of_residence`).
 */
export function verifyPersonaInquiryEvidence(
  input: PersonaWebhookVerificationInput,
): IdentityEvidenceAdapterResult {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkew = input.maxSkewSeconds ?? 300;
  const rawPayload = typeof input.rawPayload === 'string' ? input.rawPayload : '';
  if (!rawPayload.trim()) {
    return { ok: false, code: 'MALFORMED_PERSONA_PAYLOAD', message: 'Persona payload must be non-empty JSON.' };
  }

  if (!input.webhookSecret?.trim()) {
    return {
      ok: false,
      code: 'PERSONA_WEBHOOK_SECRET_NOT_CONFIGURED',
      message: 'Persona webhookSecret must be configured to verify Persona inquiry evidence fail-closed.',
    };
  }
  const header = (input.personaSignatureHeader || '').trim();
  if (!header) {
    return { ok: false, code: 'MISSING_PERSONA_SIGNATURE', message: 'Persona-Signature header is required.' };
  }

  const parts = new Map<string, string[]>();
  for (const segment of header.split(',')) {
    const idx = segment.indexOf('=');
    if (idx <= 0) continue;
    const k = segment.slice(0, idx).trim();
    const v = segment.slice(idx + 1).trim();
    if (!parts.has(k)) parts.set(k, []);
    parts.get(k)!.push(v);
  }
  const tStr = parts.get('t')?.[0];
  const v1Sigs = parts.get('v1') ?? [];
  const tSec = tStr ? Number(tStr) : NaN;
  if (!Number.isInteger(tSec) || v1Sigs.length === 0) {
    return { ok: false, code: 'MALFORMED_PERSONA_SIGNATURE', message: 'Persona-Signature must contain t= and v1=.' };
  }
  if (Math.abs(nowSec - tSec) > maxSkew) {
    return { ok: false, code: 'PERSONA_SIGNATURE_EXPIRED', message: 'Persona-Signature timestamp is outside allowed replay window.' };
  }

  const expectedMac = crypto
    .createHmac('sha256', input.webhookSecret)
    .update(`${tSec}.${rawPayload}`, 'utf8')
    .digest();
  let matched = false;
  for (const candHex of v1Sigs) {
    if (!/^[0-9a-fA-F]{64}$/.test(candHex)) continue;
    const candBuf = Buffer.from(candHex, 'hex');
    if (candBuf.length === expectedMac.length && crypto.timingSafeEqual(candBuf, expectedMac)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    return { ok: false, code: 'INVALID_PERSONA_SIGNATURE', message: 'Persona HMAC-SHA256 signature verification failed.' };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawPayload) as Record<string, unknown>;
  } catch {
    return { ok: false, code: 'MALFORMED_PERSONA_PAYLOAD', message: 'Invalid JSON in Persona payload.' };
  }

  // Support both Persona webhook event envelope (`data.attributes.payload.data`) and direct Inquiry API object (`data`)
  const rootData = (parsed.data ?? parsed) as Record<string, unknown>;
  const eventAttrs = (rootData.attributes ?? {}) as Record<string, unknown>;
  const nestedPayload = (eventAttrs.payload as Record<string, unknown> | undefined)?.data as
    | Record<string, unknown>
    | undefined;
  const inquiry = nestedPayload ?? rootData;
  const inquiryId = String(inquiry.id ?? '').trim();
  const inqAttrs = (inquiry.attributes ?? {}) as Record<string, unknown>;
  const status = String(inqAttrs.status ?? '').trim().toLowerCase();

  if (!inquiryId) {
    return { ok: false, code: 'MISSING_PERSONA_INQUIRY_ID', message: 'Persona inquiry.id is required.' };
  }
  if (status !== 'approved' && status !== 'completed') {
    return {
      ok: false,
      code: 'PERSONA_INQUIRY_NOT_APPROVED',
      message: `Persona inquiry status "${status || 'unknown'}" is not approved/completed.`,
    };
  }

  const refId = String(inqAttrs['reference-id'] ?? inqAttrs.referenceId ?? '').trim();
  if (input.expectedReferenceId && refId !== input.expectedReferenceId) {
    return {
      ok: false,
      code: 'PERSONA_REFERENCE_MISMATCH',
      message: `Persona inquiry reference-id "${refId}" does not match expected challenge binding.`,
    };
  }

  const fields = (inqAttrs.fields ?? {}) as Record<string, { value?: unknown } | unknown>;
  const fieldVal = (key: string): unknown => {
    const entry = fields[key];
    if (entry && typeof entry === 'object' && 'value' in (entry as Record<string, unknown>)) {
      return (entry as { value?: unknown }).value;
    }
    return inqAttrs[key];
  };

  const givenName = String(fieldVal('name-first') ?? fieldVal('given_name') ?? '').trim();
  const familyName = String(fieldVal('name-last') ?? fieldVal('family_name') ?? '').trim();
  const dob = normalizeIsoDateToYyyymmdd(fieldVal('birthdate'));
  const country = normalizeCountryCode(
    fieldVal('address-country-code') ?? fieldVal('country-code') ?? fieldVal('country_of_residence'),
  );
  const nationality = normalizeCountryCode(fieldVal('nationality') ?? country);
  const idClass = String(fieldVal('id-class') ?? fieldVal('identification-class') ?? 'pp').toLowerCase();

  if (!givenName || !familyName || !dob || !country) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_CLAIM',
      message: 'Persona inquiry is missing one or more required verified claims (name-first, name-last, birthdate, address-country-code).',
    };
  }

  const idDocType = idClass.includes('dl') ? '3' : idClass.includes('id') ? '2' : '1';
  const claims: Record<string, unknown> = {
    given_name: givenName,
    family_name: familyName,
    birthdate: `${dob.slice(0, 4)}-${dob.slice(4, 6)}-${dob.slice(6, 8)}`,
    country_of_residence: country,
    nationality: nationality ?? country,
    persona_inquiry_id: inquiryId,
    persona_status: status,
  };

  return {
    ok: true,
    claims,
    providerReferenceId: inquiryId,
    attributes: {
      firstName: givenName,
      lastName: familyName,
      dob,
      countryOfResidence: country,
      nationality: nationality ?? country,
      idDocType,
      idDocIssuer: nationality ?? country,
      evidenceProvider: 'persona-kyc',
      assuranceLevel: 'high',
      evidenceRefHash: sha256Hex(`persona-inquiry:${inquiryId}`),
    },
  };
}

/**
 * Verifies a compact RFC 9901 SD-JWT VC presentation (`issuerJwt~disc1~...~kbJwt`)
 * against a trusted issuer Ed25519 public key and expected challenge nonce & audience.
 */
export function verifySdJwtPresentation(params: {
  sdJwt: string;
  trustedIssuerPublicKeyPem: string;
  expectedNonce: string;
  expectedAudience: string;
  nowSec?: number;
}): { ok: true; claims: Record<string, unknown>; issuer: string; holderBindingVerified: boolean } | { ok: false; code: string; message: string } {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof params.sdJwt !== 'string' || !params.sdJwt.includes('~')) {
    return { ok: false, code: 'MALFORMED_SD_JWT', message: 'Expected compact SD-JWT VC (~ delimited).' };
  }
  const parts = params.sdJwt.split('~');
  const issuerJwt = parts[0];
  const maybeKbJwt = parts[parts.length - 1];
  const disclosureStrings = parts.slice(1, -1).filter(Boolean);

  const jwtSegments = issuerJwt.split('.');
  if (jwtSegments.length !== 3) {
    return { ok: false, code: 'MALFORMED_ISSUER_JWT', message: 'Issuer JWT must have 3 segments.' };
  }
  const [hdrB64, payB64, sigB64] = jwtSegments;
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(base64UrlDecode(hdrB64)) as Record<string, unknown>;
    payload = JSON.parse(base64UrlDecode(payB64)) as Record<string, unknown>;
  } catch {
    return { ok: false, code: 'MALFORMED_ISSUER_JWT', message: 'Invalid JSON in issuer JWT.' };
  }
  if (header.alg !== 'EdDSA') {
    return { ok: false, code: 'UNSUPPORTED_ALG', message: `Expected EdDSA, got ${String(header.alg)}.` };
  }

  const sigValid = crypto.verify(
    null,
    Buffer.from(`${hdrB64}.${payB64}`, 'utf8'),
    crypto.createPublicKey(params.trustedIssuerPublicKeyPem),
    Buffer.from(sigB64, 'base64url'),
  );
  if (!sigValid) {
    return { ok: false, code: 'INVALID_ISSUER_SIGNATURE', message: 'Issuer JWT signature failed.' };
  }
  if (typeof payload.exp === 'number' && payload.exp <= nowSec) {
    return { ok: false, code: 'CREDENTIAL_EXPIRED', message: 'Issuer credential is expired.' };
  }

  const sdDigests = new Set(Array.isArray(payload._sd) ? (payload._sd as string[]) : []);
  const claims: Record<string, unknown> = { ...payload };
  delete claims._sd;

  for (const disc of disclosureStrings) {
    const digest = crypto.createHash('sha256').update(disc, 'ascii').digest('base64url');
    if (!sdDigests.has(digest)) {
      return { ok: false, code: 'UNCOMMITTED_DISCLOSURE', message: 'SD-JWT disclosure digest not committed in _sd.' };
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(base64UrlDecode(disc));
    } catch {
      return { ok: false, code: 'MALFORMED_DISCLOSURE', message: 'SD-JWT disclosure is not valid JSON.' };
    }
    if (!Array.isArray(decoded) || decoded.length !== 3) {
      return { ok: false, code: 'MALFORMED_DISCLOSURE', message: 'SD-JWT disclosure must be [salt, name, value].' };
    }
    const [, claimName, claimValue] = decoded as [unknown, string, unknown];
    claims[claimName] = claimValue;
  }

  let holderBindingVerified = false;
  if (maybeKbJwt) {
    const kbParts = maybeKbJwt.split('.');
    if (kbParts.length !== 3) {
      return { ok: false, code: 'MALFORMED_KB_JWT', message: 'KB-JWT must have 3 segments.' };
    }
    const [kbHdrB64, kbPayB64, kbSigB64] = kbParts;
    const kbHdr = JSON.parse(base64UrlDecode(kbHdrB64)) as Record<string, unknown>;
    const kbPay = JSON.parse(base64UrlDecode(kbPayB64)) as Record<string, unknown>;
    if (kbHdr.typ !== 'kb+jwt' || kbHdr.alg !== 'EdDSA') {
      return { ok: false, code: 'INVALID_KB_JWT_HEADER', message: 'KB-JWT must use typ=kb+jwt, alg=EdDSA.' };
    }
    if (kbPay.nonce !== params.expectedNonce) {
      return { ok: false, code: 'NONCE_MISMATCH', message: 'KB-JWT nonce does not match challenge.' };
    }
    if (kbPay.aud !== params.expectedAudience) {
      return { ok: false, code: 'AUDIENCE_MISMATCH', message: 'KB-JWT aud does not match verifier audience.' };
    }
    const expectedSdHash = crypto
      .createHash('sha256')
      .update(`${parts.slice(0, -1).join('~')}~`, 'ascii')
      .digest('base64url');
    if (kbPay.sd_hash !== expectedSdHash) {
      return { ok: false, code: 'SD_HASH_MISMATCH', message: 'KB-JWT sd_hash does not match presentation.' };
    }
    const cnfJwk = (payload.cnf as { jwk?: crypto.JsonWebKey } | undefined)?.jwk;
    if (!cnfJwk) {
      return { ok: false, code: 'MISSING_CNF_JWK', message: 'SD-JWT payload missing cnf.jwk for holder binding.' };
    }
    const holderPub = crypto.createPublicKey({ key: cnfJwk, format: 'jwk' });
    const kbValid = crypto.verify(
      null,
      Buffer.from(`${kbHdrB64}.${kbPayB64}`, 'utf8'),
      holderPub,
      Buffer.from(kbSigB64, 'base64url'),
    );
    if (!kbValid) {
      return { ok: false, code: 'INVALID_KB_JWT_SIGNATURE', message: 'KB-JWT holder signature failed.' };
    }
    holderBindingVerified = true;
  } else {
    return { ok: false, code: 'MISSING_KB_JWT', message: 'Holder KB-JWT binding is required.' };
  }

  return {
    ok: true,
    claims,
    issuer: String(payload.iss ?? ''),
    holderBindingVerified,
  };
}

/**
 * Mints a synthetic RFC 9901 SD-JWT VC + holder KB-JWT for automated tests and Local Stack development.
 */
export function issueSyntheticSdJwtPresentation(params: {
  issuerPrivateKeyPem: string;
  issuerId?: string;
  claims: Record<string, unknown>;
  nonce: string;
  audience: string;
  vct?: string;
  expOffsetSec?: number;
}): string {
  const holderKeys = crypto.generateKeyPairSync('ed25519');
  const holderJwk = holderKeys.publicKey.export({ format: 'jwk' });
  const nowSec = Math.floor(Date.now() / 1000);
  const disclosures: string[] = [];
  const sdDigests: string[] = [];

  for (const [k, v] of Object.entries(params.claims)) {
    const salt = base64UrlEncode(crypto.randomBytes(16));
    const disc = base64UrlEncode(JSON.stringify([salt, k, v]));
    disclosures.push(disc);
    sdDigests.push(crypto.createHash('sha256').update(disc, 'ascii').digest('base64url'));
  }

  const hdr = base64UrlEncode(JSON.stringify({ alg: 'EdDSA', typ: 'vc+sd-jwt' }));
  const pay = base64UrlEncode(
    JSON.stringify({
      iss: params.issuerId ?? 'https://test-pid-issuer.local',
      vct: params.vct ?? 'urn:eu.europa.ec.eudi:pid:1',
      iat: nowSec,
      exp: nowSec + (params.expOffsetSec ?? 600),
      _sd_alg: 'sha-256',
      _sd: sdDigests,
      cnf: { jwk: holderJwk },
    }),
  );
  const sig = crypto
    .sign(null, Buffer.from(`${hdr}.${pay}`, 'utf8'), crypto.createPrivateKey(params.issuerPrivateKeyPem))
    .toString('base64url');

  const sdJwtPrefix = `${hdr}.${pay}.${sig}~${disclosures.join('~')}~`;
  const sdHash = crypto.createHash('sha256').update(sdJwtPrefix, 'ascii').digest('base64url');
  const kbHdr = base64UrlEncode(JSON.stringify({ alg: 'EdDSA', typ: 'kb+jwt' }));
  const kbPay = base64UrlEncode(
    JSON.stringify({
      iat: nowSec,
      aud: params.audience,
      nonce: params.nonce,
      sd_hash: sdHash,
    }),
  );
  const kbSig = crypto
    .sign(null, Buffer.from(`${kbHdr}.${kbPay}`, 'utf8'), holderKeys.privateKey)
    .toString('base64url');
  return `${sdJwtPrefix}${kbHdr}.${kbPay}.${kbSig}`;
}

/**
 * Builds Concordium `AtomicStatementV2`-compatible ZKP statements for privacy-preserving
 * age verification (`dob` range proof) and jurisdiction checks (`countryOfResidence` / `nationality`).
 */
export function buildConcordiumAgeAndCountryZkpStatements(options: {
  minAge?: number;
  allowedCountries?: readonly string[];
  excludedCountries?: readonly string[];
  attributeForJurisdiction?: 'countryOfResidence' | 'nationality';
  referenceDate?: Date;
}): ConcordiumZkpAtomicStatement[] {
  const statements: ConcordiumZkpAtomicStatement[] = [];
  const ref = options.referenceDate ?? new Date();

  if (typeof options.minAge === 'number' && Number.isInteger(options.minAge) && options.minAge > 0) {
    const cutoffYear = ref.getUTCFullYear() - options.minAge;
    const mm = String(ref.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(ref.getUTCDate()).padStart(2, '0');
    statements.push({
      type: 'AttributeInRange',
      attributeTag: 'dob',
      lower: '19000101',
      upper: `${cutoffYear}${mm}${dd}`,
    });
  }

  const tag = options.attributeForJurisdiction ?? 'countryOfResidence';
  if (options.allowedCountries && options.allowedCountries.length > 0) {
    statements.push({
      type: 'AttributeInSet',
      attributeTag: tag,
      set: [...new Set(options.allowedCountries.map((c) => c.trim().toUpperCase()).filter(Boolean))].sort(),
    });
  }
  if (options.excludedCountries && options.excludedCountries.length > 0) {
    statements.push({
      type: 'AttributeNotInSet',
      attributeTag: tag,
      set: [...new Set(options.excludedCountries.map((c) => c.trim().toUpperCase()).filter(Boolean))].sort(),
    });
  }

  return statements;
}

/**
 * Deterministically evaluates Concordium `AtomicStatementV2` ZKP statements against normalized
 * CIS-4 / Concordium credential attributes (useful for preflight checks & offline verification).
 */
export function evaluateConcordiumZkpStatementsLocally(
  attributes: Pick<
    NormalizedConcordiumIdentityAttributes,
    'dob' | 'countryOfResidence' | 'nationality' | 'idDocType' | 'idDocIssuer' | 'idDocIssuedAt' | 'idDocExpiresAt'
  >,
  statements: readonly ConcordiumZkpAtomicStatement[],
): { satisfied: boolean; results: Array<{ statement: ConcordiumZkpAtomicStatement; satisfied: boolean; reason?: string }> } {
  const results = statements.map((statement) => {
    const rawVal = attributes[statement.attributeTag];
    if (typeof rawVal !== 'string' || !rawVal.trim()) {
      return { statement, satisfied: false, reason: `MISSING_ATTRIBUTE:${statement.attributeTag}` };
    }
    const val = rawVal.trim();
    if (statement.type === 'AttributeInRange') {
      const ok = val >= statement.lower && val <= statement.upper;
      return ok ? { statement, satisfied: true } : { statement, satisfied: false, reason: 'ATTRIBUTE_OUT_OF_RANGE' };
    }
    if (statement.type === 'AttributeInSet') {
      const ok = statement.set.includes(val.toUpperCase());
      return ok ? { statement, satisfied: true } : { statement, satisfied: false, reason: 'ATTRIBUTE_NOT_IN_SET' };
    }
    if (statement.type === 'AttributeNotInSet') {
      const ok = !statement.set.includes(val.toUpperCase());
      return ok ? { statement, satisfied: true } : { statement, satisfied: false, reason: 'ATTRIBUTE_IN_EXCLUDED_SET' };
    }
    return { statement, satisfied: true };
  });
  return { satisfied: results.every((r) => r.satisfied), results };
}

export interface ConcordiumWeb3IdProofRequestPayload {
  /** 32-byte lowercase hex anti-replay challenge bound to the verifier session. */
  challenge: string;
  credentialStatements: Array<{
    /** Concordium CIS-4 Issuer DID (`did:ccd:<mainnet|testnet>:sci:<index>:<subindex>`). */
    id: string;
    type: string[];
    statement: ConcordiumZkpAtomicStatement[];
  }>;
}

/**
 * Builds a Concordium Browser Wallet / Concordium ID App compatible `Web3IdProofRequest`
 * targeting a permissionless CIS-4 Web3 ID issuer contract (`did:ccd:<net>:sci:<index>:<subindex>`)
 * with privacy-preserving `AtomicStatementV2` ZKP statements (age range on `dob`, country in-set).
 */
export function buildConcordiumWeb3IdProofRequest(options: {
  issuerContract: { index: number; subindex?: number };
  network?: 'mainnet' | 'testnet';
  statements: readonly ConcordiumZkpAtomicStatement[];
  challenge?: string;
  credentialTypes?: readonly string[];
}): ConcordiumWeb3IdProofRequestPayload {
  const network = options.network === 'testnet' ? 'testnet' : 'mainnet';
  const index = options.issuerContract.index;
  const subindex = options.issuerContract.subindex ?? 0;
  if (!Number.isInteger(index) || index < 0 || !Number.isInteger(subindex) || subindex < 0) {
    throw new Error('INVALID_CIS4_ISSUER_CONTRACT_ADDRESS');
  }
  if (!options.statements || options.statements.length === 0) {
    throw new Error('EMPTY_ZKP_STATEMENTS');
  }
  const challenge =
    options.challenge && /^[0-9a-fA-F]{64}$/.test(options.challenge.trim())
      ? options.challenge.trim().toLowerCase()
      : crypto.randomBytes(32).toString('hex');
  const did = `did:ccd:${network}:sci:${index}:${subindex}`;
  const types =
    options.credentialTypes && options.credentialTypes.length > 0
      ? [...options.credentialTypes]
      : ['VerifiableCredential', 'ConcordiumVerifiableCredential'];
  return {
    challenge,
    credentialStatements: [
      {
        id: did,
        type: types,
        statement: [...options.statements],
      },
    ],
  };
}

export type Cis4OnChainStatusValue = 'Active' | 'Revoked' | 'Expired' | 'NotActivated' | 'Unknown';

export interface CheckCis4CredentialStatusInput {
  contractIndex: number;
  contractSubindex?: number;
  /** 64-char hex Ed25519 public key identifying the CIS-4 credential holder. */
  credentialHolderPublicKeyHex: string;
  network?: 'mainnet' | 'testnet';
  nodeAddress?: string;
  useTls?: boolean;
  /** Optional injected reader for offline tests / custom gRPC clients. */
  cis4Reader?: (params: {
    contractIndex: number;
    contractSubindex: number;
    credentialHolderPublicKeyHex: string;
    network: 'mainnet' | 'testnet';
  }) => Promise<string | { status?: string } | null>;
}

export interface CheckCis4CredentialStatusResult {
  ok: boolean;
  active: boolean;
  status: Cis4OnChainStatusValue;
  contractDid: string;
  network: 'mainnet' | 'testnet';
  code?: string;
  error?: string;
}

function normalizeCis4Status(raw: unknown): Cis4OnChainStatusValue {
  const s =
    typeof raw === 'string'
      ? raw
      : raw && typeof raw === 'object' && 'status' in (raw as Record<string, unknown>)
        ? String((raw as { status?: unknown }).status ?? '')
        : String(raw ?? '');
  const lower = s.trim().toLowerCase();
  if (lower === 'active') return 'Active';
  if (lower === 'revoked') return 'Revoked';
  if (lower === 'expired') return 'Expired';
  if (lower === 'notactivated' || lower === 'not_activated') return 'NotActivated';
  return 'Unknown';
}

/**
 * Checks a CIS-4 Web3 ID credential's live revocation/expiry status directly on Concordium
 * Mainnet or Testnet via the standard CIS-4 `credentialStatus` contract view.
 * Always fails closed (`ok: false, active: false`) on invalid keys or unreachable nodes.
 */
export async function checkCis4CredentialStatusOnChain(
  input: CheckCis4CredentialStatusInput,
): Promise<CheckCis4CredentialStatusResult> {
  const network: 'mainnet' | 'testnet' = input.network === 'testnet' ? 'testnet' : 'mainnet';
  const index = input.contractIndex;
  const subindex = input.contractSubindex ?? 0;
  const contractDid = `did:ccd:${network}:sci:${index}:${subindex}`;

  if (!Number.isInteger(index) || index < 0 || !Number.isInteger(subindex) || subindex < 0) {
    return {
      ok: false,
      active: false,
      status: 'Unknown',
      contractDid,
      network,
      code: 'INVALID_CIS4_CONTRACT_ADDRESS',
      error: 'CIS-4 contract index and subindex must be non-negative integers.',
    };
  }
  const pubHex = (input.credentialHolderPublicKeyHex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pubHex)) {
    return {
      ok: false,
      active: false,
      status: 'Unknown',
      contractDid,
      network,
      code: 'INVALID_CREDENTIAL_HOLDER_KEY',
      error: 'credentialHolderPublicKeyHex must be a 64-character hex Ed25519 public key.',
    };
  }

  try {
    let rawStatus: unknown;
    if (input.cis4Reader) {
      rawStatus = await input.cis4Reader({
        contractIndex: index,
        contractSubindex: subindex,
        credentialHolderPublicKeyHex: pubHex,
        network,
      });
    } else {
      const endpoint =
        input.nodeAddress?.trim() ||
        (network === 'testnet'
          ? process.env.AGENT_OS_CONCORDIUM_NODE_TESTNET?.trim()
          : process.env.AGENT_OS_CONCORDIUM_NODE_MAINNET?.trim()) ||
        CONCORDIUM_PUBLIC_GRPC_ENDPOINTS[network];
      const cleaned = endpoint.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      const colonIdx = cleaned.lastIndexOf(':');
      const host = colonIdx > 0 ? cleaned.slice(0, colonIdx) : cleaned;
      const port = colonIdx > 0 ? Number(cleaned.slice(colonIdx + 1)) || 20000 : 20000;
      const [{ ConcordiumGRPCNodeClient }, grpc] = await Promise.all([
        import('@concordium/web-sdk/nodejs'),
        import('@grpc/grpc-js'),
      ]);
      const creds =
        input.useTls === false ? grpc.credentials.createInsecure() : grpc.credentials.createSsl();
      const client = new ConcordiumGRPCNodeClient(host, port, creds);
      const contract = await CIS4Contract.create(
        client as never,
        ContractAddress.create(index, subindex),
      );
      rawStatus = await contract.credentialStatus(pubHex);
    }

    if (rawStatus === null || rawStatus === undefined) {
      return {
        ok: false,
        active: false,
        status: 'Unknown',
        contractDid,
        network,
        code: 'CIS4_CREDENTIAL_NOT_FOUND',
        error: 'CIS-4 credential status returned empty response.',
      };
    }
    const status = normalizeCis4Status(rawStatus);
    return {
      ok: true,
      active: status === 'Active',
      status,
      contractDid,
      network,
    };
  } catch (err) {
    return {
      ok: false,
      active: false,
      status: 'Unknown',
      contractDid,
      network,
      code: 'CIS4_LOOKUP_FAILED',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Builds a Stage 1 permissionless Concordium CIS-4 Web3 ID credential draft from verified
 * identity evidence (EUDI PID, Google/Apple mDL, or Persona KYC) ready for on-chain CIS-4 issuance
 * and Concordium ZKP statements (`dob`, `countryOfResidence`, `nationality`).
 */
export function buildCis4Web3IdCredentialDraft(
  attributes: NormalizedConcordiumIdentityAttributes,
  options: {
    profile: string;
    subjectAccountAddress?: string;
    issuerContract?: { index: number; subindex: number };
    validityDays?: number;
    pqKeySha256?: string;
    now?: Date;
  },
): Cis4Web3IdCredentialDraft {
  if (options.subjectAccountAddress) {
    // Validate Concordium Base58 address strictly
    AccountAddress.fromBase58(options.subjectAccountAddress.trim());
  }
  const normalizedPqKeySha256 = options.pqKeySha256?.trim().toLowerCase();
  if (normalizedPqKeySha256 && !/^[a-f0-9]{64}$/.test(normalizedPqKeySha256)) {
    throw new Error('INVALID_PQ_KEY_SHA256_HEX');
  }
  const now = options.now ?? new Date();
  const validUntilDate = new Date(now.getTime() + (options.validityDays ?? 365) * 86_400_000);
  const cis4Attrs: Cis4Web3IdCredentialDraft['attributes'] = {
    ...(attributes.dob ? { dob: attributes.dob } : {}),
    ...(attributes.countryOfResidence ? { countryOfResidence: attributes.countryOfResidence } : {}),
    ...(attributes.nationality ? { nationality: attributes.nationality } : {}),
    ...(attributes.idDocType ? { idDocType: attributes.idDocType } : {}),
    ...(typeof attributes.ageOver18 === 'boolean' ? { ageOver18: attributes.ageOver18 } : {}),
    evidenceProvider: attributes.evidenceProvider,
    assuranceLevel: attributes.assuranceLevel,
    evidenceRefHash: attributes.evidenceRefHash,
    ...(normalizedPqKeySha256 ? { pqKeySha256: normalizedPqKeySha256 } : {}),
  };
  const body = {
    schema: 'concordium-cis4-web3id-draft/v1' as const,
    profile: options.profile,
    evidenceProvider: attributes.evidenceProvider,
    assuranceLevel: attributes.assuranceLevel,
    ...(options.subjectAccountAddress ? { subjectAccountAddress: options.subjectAccountAddress.trim() } : {}),
    ...(options.issuerContract ? { issuerContract: options.issuerContract } : {}),
    validFrom: now.toISOString(),
    validUntil: validUntilDate.toISOString(),
    attributes: cis4Attrs,
  };
  return {
    ...body,
    credentialDigest: sha256Hex(canonicalJson(body)),
    note: 'Permissionless CIS-4 Web3 ID credential draft supporting Concordium ZKPs (age/country); Base L1 account creation & L1 AR shares require a Native Concordium IdP.',
  };
}

export interface IdentityEvidenceBridgeConfig {
  expectedGenesisHash: string;
  issuerId?: string;
  idpAudience?: string;
  challengeTtlSec?: number;
  handoffTtlSec?: number;
  trustedSdJwtIssuers?: Record<string, string>;
  personaWebhookSecret?: string;
  allowSyntheticMdlFixtures?: boolean;
  now?: () => number;
}

interface StoredChallenge {
  challengeId: string;
  nonce: string;
  profile: string;
  genesisHash: string;
  idObjectRequestHash: string;
  intendedSignerPublicKey: string;
  relyingPartyOrigin: string;
  preIdentityRequestDigest: string;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
}

export class IdentityEvidenceBridge {
  readonly expectedGenesisHash: string;
  readonly issuerId: string;
  readonly idpAudience: string;
  readonly challengeTtlSec: number;
  readonly handoffTtlSec: number;
  readonly trustedSdJwtIssuers: Record<string, string>;
  readonly personaWebhookSecret?: string;
  readonly allowSyntheticMdlFixtures: boolean;

  private readonly now: () => number;
  private readonly handoffPrivateKey: KeyObject;
  private readonly handoffPublicKey: KeyObject;
  private readonly handoffKid: string;
  private readonly profiles = new Map<string, IdentityProfileDefinition>();
  private readonly customAdapters = new Map<string, IdentityEvidenceAdapter>();
  private readonly challenges = new Map<string, StoredChallenge>();
  private readonly consumedJtis = new Map<string, { bindingDigest: string; decision: Record<string, unknown> }>();

  constructor(config: IdentityEvidenceBridgeConfig) {
    this.expectedGenesisHash = config.expectedGenesisHash;
    this.issuerId = config.issuerId ?? 'https://identity-bridge.agent-os-protocol.com';
    this.idpAudience = config.idpAudience ?? 'http://identity-provider-service:7011';
    this.challengeTtlSec = config.challengeTtlSec ?? 180;
    this.handoffTtlSec = config.handoffTtlSec ?? 120;
    this.trustedSdJwtIssuers = { ...(config.trustedSdJwtIssuers ?? {}) };
    this.personaWebhookSecret = config.personaWebhookSecret;
    this.allowSyntheticMdlFixtures = config.allowSyntheticMdlFixtures ?? false;
    this.now = config.now ?? (() => Math.floor(Date.now() / 1000));

    const kp = crypto.generateKeyPairSync('ed25519');
    this.handoffPrivateKey = kp.privateKey;
    this.handoffPublicKey = kp.publicKey;
    this.handoffKid = `agent-os-id-bridge-${crypto.randomBytes(6).toString('hex')}`;

    for (const def of Object.values(SUPPORTED_IDENTITY_PROFILES)) {
      this.profiles.set(def.id, def);
    }
  }

  /** Registers an additional custom IdentityEvidenceAdapter (e.g. Sumsub, Veriff, enterprise OIDC IdP). */
  registerAdapter(profile: IdentityProfileDefinition, adapter: IdentityEvidenceAdapter): void {
    this.profiles.set(profile.id, profile);
    this.customAdapters.set(profile.id, adapter);
  }

  listProfiles(): IdentityProfileDefinition[] {
    return [...this.profiles.values()];
  }

  getJwks(): { keys: Array<Record<string, unknown>> } {
    const jwk = this.handoffPublicKey.export({ format: 'jwk' }) as Record<string, unknown>;
    return {
      keys: [{ ...jwk, kid: this.handoffKid, use: 'sig', alg: 'EdDSA' }],
    };
  }

  createChallenge(input: {
    profile?: string;
    genesisHash?: string;
    idObjectRequestHash: string;
    intendedSignerPublicKey: string;
    relyingPartyOrigin: string;
  }) {
    const profileId = input.profile ?? 'eudi-pid-sd-jwt';
    const profileDef = this.profiles.get(profileId);
    if (!profileDef) {
      return { ok: false as const, code: 'UNSUPPORTED_PROFILE', message: `Unsupported profile: ${profileId}` };
    }
    const genesisHash = input.genesisHash ?? this.expectedGenesisHash;
    if (genesisHash !== this.expectedGenesisHash) {
      return { ok: false as const, code: 'NETWORK_MISMATCH', message: 'Challenge genesisHash does not match bridge network.' };
    }
    if (!input.idObjectRequestHash?.trim() || !input.intendedSignerPublicKey?.trim() || !input.relyingPartyOrigin?.trim()) {
      return {
        ok: false as const,
        code: 'INVALID_CHALLENGE_REQUEST',
        message: 'idObjectRequestHash, intendedSignerPublicKey, and relyingPartyOrigin are required.',
      };
    }

    const challengeId = crypto.randomUUID();
    const nonce = base64UrlEncode(crypto.randomBytes(24));
    const nowSec = this.now();
    const preIdentityRequestDigest = computePreIdentityBindingDigest({
      genesisHash,
      idObjectRequestHash: input.idObjectRequestHash,
      intendedSignerPublicKey: input.intendedSignerPublicKey,
      profile: profileId,
      relyingPartyOrigin: input.relyingPartyOrigin,
    });

    const record: StoredChallenge = {
      challengeId,
      nonce,
      profile: profileId,
      genesisHash,
      idObjectRequestHash: input.idObjectRequestHash,
      intendedSignerPublicKey: input.intendedSignerPublicKey,
      relyingPartyOrigin: input.relyingPartyOrigin,
      preIdentityRequestDigest,
      createdAt: nowSec,
      expiresAt: nowSec + this.challengeTtlSec,
      consumed: false,
    };
    this.challenges.set(challengeId, record);

    return {
      ok: true as const,
      challengeId,
      nonce,
      profile: profileId,
      audience: this.issuerId,
      preIdentityRequestDigest,
      expiresAt: record.expiresAt,
      eligibleForNativeIssuance: profileDef.eligibleForNativeIssuance,
      eligibleForCis4Web3Id: profileDef.eligibleForCis4Web3Id,
    };
  }

  private verifyEvidenceForProfile(
    profileDef: IdentityProfileDefinition,
    input: Record<string, unknown>,
    ctx: IdentityEvidenceVerifyContext,
  ): IdentityEvidenceAdapterResult {
    const custom = this.customAdapters.get(profileDef.id);
    if (custom) {
      return custom.verify(input, ctx);
    }

    if (profileDef.id === 'persona-kyc') {
      return verifyPersonaInquiryEvidence({
        rawPayload: String(input.personaPayload ?? input.rawPayload ?? ''),
        personaSignatureHeader: typeof input.personaSignature === 'string' ? input.personaSignature : undefined,
        webhookSecret: this.personaWebhookSecret,
        expectedReferenceId: typeof input.expectedReferenceId === 'string' ? input.expectedReferenceId : undefined,
        nowSec: ctx.nowSec,
      });
    }

    if (profileDef.format === 'vc+sd-jwt') {
      const sdJwt = String(input.sdJwt ?? '');
      const issuerKey = typeof input.trustedIssuerPublicKeyPem === 'string'
        ? input.trustedIssuerPublicKeyPem
        : this.trustedSdJwtIssuers[String(input.issuerId ?? 'https://test-pid-issuer.local')];
      if (!issuerKey) {
        return { ok: false, code: 'UNTRUSTED_ISSUER', message: 'No trusted Ed25519 issuer key configured for SD-JWT VC.' };
      }
      const res = verifySdJwtPresentation({
        sdJwt,
        trustedIssuerPublicKeyPem: issuerKey,
        expectedNonce: ctx.expectedNonce,
        expectedAudience: ctx.expectedAudience,
        nowSec: ctx.nowSec,
      });
      if (!res.ok) return res;
      for (const reqClaim of profileDef.requiredClaims) {
        if (res.claims[reqClaim] === undefined || res.claims[reqClaim] === null || res.claims[reqClaim] === '') {
          return { ok: false, code: 'MISSING_REQUIRED_CLAIM', message: `Missing required claim: ${reqClaim}` };
        }
      }
      return {
        ok: true,
        claims: res.claims,
        providerReferenceId: sha256Hex(sdJwt).slice(0, 24),
        attributes: {
          firstName: typeof res.claims.given_name === 'string' ? res.claims.given_name : undefined,
          lastName: typeof res.claims.family_name === 'string' ? res.claims.family_name : undefined,
          dob: normalizeIsoDateToYyyymmdd(res.claims.birthdate ?? res.claims.birth_date),
          countryOfResidence: normalizeCountryCode(
            res.claims.country_of_residence ?? res.claims.issuing_country ?? res.claims.nationality,
          ),
          nationality: normalizeCountryCode(res.claims.nationality ?? res.claims.issuing_country),
          idDocType: '1',
          idDocIssuer: normalizeCountryCode(res.claims.issuing_country ?? res.claims.nationality),
          ageOver18: typeof res.claims.age_over_18 === 'boolean' ? res.claims.age_over_18 : undefined,
          evidenceProvider: profileDef.id,
          assuranceLevel: profileDef.assurance,
          evidenceRefHash: sha256Hex(`sd-jwt:${res.issuer}:${ctx.expectedNonce}`),
        },
      };
    }

    if (profileDef.format === 'mso_mdoc') {
      if (!this.allowSyntheticMdlFixtures) {
        return {
          ok: false,
          code: 'MDL_DEVICE_AUTH_VERIFIER_REQUIRED',
          message: 'Register a production ISO 18013-5 COSE/DeviceAuth adapter or enable allowSyntheticMdlFixtures for Local Stack testing.',
        };
      }
      const mdlClaims = (input.mdlClaims ?? {}) as Record<string, unknown>;
      if (String(input.nonce ?? '') !== ctx.expectedNonce) {
        return { ok: false, code: 'NONCE_MISMATCH', message: 'mDL session nonce does not match challenge.' };
      }
      for (const reqClaim of profileDef.requiredClaims) {
        if (mdlClaims[reqClaim] === undefined || mdlClaims[reqClaim] === null || mdlClaims[reqClaim] === '') {
          return { ok: false, code: 'MISSING_REQUIRED_CLAIM', message: `Missing required mDL claim: ${reqClaim}` };
        }
      }
      return {
        ok: true,
        claims: mdlClaims,
        providerReferenceId: sha256Hex(canonicalJson(mdlClaims)).slice(0, 24),
        attributes: {
          firstName: String(mdlClaims.given_name),
          lastName: String(mdlClaims.family_name),
          dob: normalizeIsoDateToYyyymmdd(mdlClaims.birth_date ?? mdlClaims.birthdate),
          countryOfResidence: normalizeCountryCode(mdlClaims.country_of_residence ?? mdlClaims.issuing_country),
          nationality: normalizeCountryCode(mdlClaims.nationality ?? mdlClaims.issuing_country),
          idDocType: '3',
          idDocIssuer: normalizeCountryCode(mdlClaims.issuing_country),
          evidenceProvider: profileDef.id,
          assuranceLevel: profileDef.assurance,
          evidenceRefHash: sha256Hex(`mdl:${profileDef.id}:${ctx.expectedNonce}`),
        },
      };
    }

    return { ok: false, code: 'UNSUPPORTED_ADAPTER', message: `No adapter registered for profile: ${profileDef.id}` };
  }

  /**
   * Stage 1 (Permissionless, Live Today): Verifies external identity evidence (Persona KYC,
   * EUDI PID, Google/Apple mDL, or EUDI age-only) and produces a Concordium CIS-4 Web3 ID
   * credential draft ready for Concordium age/country ZKPs.
   */
  verifyForCis4Web3Id(input: {
    profile: string;
    subjectAccountAddress?: string;
    issuerContract?: { index: number; subindex: number };
    expectedNonce?: string;
    [key: string]: unknown;
  }) {
    const profileDef = this.profiles.get(input.profile);
    if (!profileDef || !profileDef.eligibleForCis4Web3Id) {
      return { ok: false as const, code: 'UNSUPPORTED_CIS4_PROFILE', message: `Profile not eligible for CIS-4 Web3 ID: ${input.profile}` };
    }
    const nowSec = this.now();
    const verified = this.verifyEvidenceForProfile(profileDef, input, {
      profile: profileDef,
      expectedNonce: input.expectedNonce ?? '',
      expectedAudience: this.issuerId,
      nowSec,
    });
    if (!verified.ok) return verified;

    try {
      const cis4CredentialDraft = buildCis4Web3IdCredentialDraft(verified.attributes, {
        profile: profileDef.id,
        subjectAccountAddress: input.subjectAccountAddress,
        issuerContract: input.issuerContract,
        now: new Date(nowSec * 1000),
      });
      return {
        ok: true as const,
        profile: profileDef.id,
        providerReferenceId: verified.providerReferenceId,
        attributes: verified.attributes,
        cis4CredentialDraft,
      };
    } catch {
      return {
        ok: false as const,
        code: 'INVALID_CONCORDIUM_ACCOUNT_ADDRESS',
        message: 'subjectAccountAddress must be a valid Concordium Base58 address.',
      };
    }
  }

  /**
   * Stage 2 (Native Concordium Base ID Handoff): Verifies external identity evidence against
   * a previously issued pre-identity challenge and emits a single-use Ed25519 handoff JWT
   * (`typ: ccd-ext-id-handoff+jwt`) PLUS a Stage 1 CIS-4 Web3 ID draft.
   */
  verifyAndIssueHandoff(input: {
    challengeId: string;
    subjectAccountAddress?: string;
    [key: string]: unknown;
  }) {
    const ch = this.challenges.get(input.challengeId);
    if (!ch) {
      return { ok: false as const, code: 'UNKNOWN_CHALLENGE', message: 'Challenge ID not found.' };
    }
    if (ch.consumed) {
      return { ok: false as const, code: 'CHALLENGE_ALREADY_USED', message: 'Challenge has already been consumed.' };
    }
    const nowSec = this.now();
    if (ch.expiresAt <= nowSec) {
      return { ok: false as const, code: 'CHALLENGE_EXPIRED', message: 'Challenge has expired.' };
    }

    const profileDef = this.profiles.get(ch.profile);
    if (!profileDef) {
      return { ok: false as const, code: 'UNSUPPORTED_PROFILE', message: `Unsupported profile: ${ch.profile}` };
    }
    if (!profileDef.eligibleForNativeIssuance) {
      return {
        ok: false as const,
        code: 'PROFILE_NOT_ELIGIBLE_FOR_NATIVE_ISSUANCE',
        message: `Profile "${ch.profile}" is eligibility-only and cannot mint a native Concordium Base ID.`,
      };
    }

    const verified = this.verifyEvidenceForProfile(profileDef, input, {
      profile: profileDef,
      expectedNonce: ch.nonce,
      expectedAudience: this.issuerId,
      nowSec,
    });
    if (!verified.ok) return verified;

    ch.consumed = true;

    const jti = crypto.randomUUID();
    const payload = {
      iss: this.issuerId,
      aud: this.idpAudience,
      jti,
      iat: nowSec,
      exp: nowSec + this.handoffTtlSec,
      profile: ch.profile,
      assurance: profileDef.assurance,
      genesisHash: ch.genesisHash,
      intendedSignerPublicKey: ch.intendedSignerPublicKey,
      relyingPartyOrigin: ch.relyingPartyOrigin,
      preIdentityRequestDigest: ch.preIdentityRequestDigest,
      evidenceProvider: verified.attributes.evidenceProvider,
      evidenceRefHash: verified.attributes.evidenceRefHash,
      verifiedAttributeCount: profileDef.requiredClaims.length,
    };

    const hdr = base64UrlEncode(JSON.stringify({ alg: 'EdDSA', typ: IDENTITY_HANDOFF_JWT_TYP, kid: this.handoffKid }));
    const pay = base64UrlEncode(JSON.stringify(payload));
    const sig = crypto.sign(null, Buffer.from(`${hdr}.${pay}`, 'utf8'), this.handoffPrivateKey).toString('base64url');

    const cis4CredentialDraft = buildCis4Web3IdCredentialDraft(verified.attributes, {
      profile: ch.profile,
      subjectAccountAddress: input.subjectAccountAddress,
      now: new Date(nowSec * 1000),
    });

    return {
      ok: true as const,
      handoffJwt: `${hdr}.${pay}.${sig}`,
      payload,
      protectedIdpAttributes: verified.attributes,
      cis4CredentialDraft,
    };
  }

  /**
   * Atomically verifies and consumes a signed handoff JWT on the Concordium IdP side.
   * Identical retries with the exact same binding return the original decision idempotently;
   * altered bindings or substituted requests/keys/networks fail closed.
   */
  consumeHandoffAssertion(input: {
    handoffJwt: string;
    expectedGenesisHash?: string;
    expectedIdObjectRequestHash: string;
    expectedIntendedSignerPublicKey: string;
    expectedRelyingPartyOrigin?: string;
    expectedProfile?: string;
  }) {
    const expectedGenesisHash = input.expectedGenesisHash ?? this.expectedGenesisHash;
    if (typeof input.handoffJwt !== 'string' || input.handoffJwt.split('.').length !== 3) {
      return { ok: false as const, code: 'MALFORMED_HANDOFF_JWT', message: 'Invalid compact JWT format.' };
    }
    const [hdrB64, payB64, sigB64] = input.handoffJwt.split('.');
    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(base64UrlDecode(hdrB64)) as Record<string, unknown>;
      payload = JSON.parse(base64UrlDecode(payB64)) as Record<string, unknown>;
    } catch {
      return { ok: false as const, code: 'MALFORMED_HANDOFF_JWT', message: 'Invalid JSON in handoff JWT.' };
    }
    if (header.alg !== 'EdDSA' || header.typ !== IDENTITY_HANDOFF_JWT_TYP) {
      return { ok: false as const, code: 'INVALID_HANDOFF_HEADER', message: 'Unexpected JWT header alg/typ.' };
    }

    const sigValid = crypto.verify(
      null,
      Buffer.from(`${hdrB64}.${payB64}`, 'utf8'),
      this.handoffPublicKey,
      Buffer.from(sigB64, 'base64url'),
    );
    if (!sigValid) {
      return { ok: false as const, code: 'INVALID_HANDOFF_SIGNATURE', message: 'Handoff JWT signature failed.' };
    }

    const nowSec = this.now();
    if (payload.iss !== this.issuerId || payload.aud !== this.idpAudience) {
      return { ok: false as const, code: 'UNTRUSTED_HANDOFF_ISS_AUD', message: 'Issuer or audience mismatch.' };
    }
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      return { ok: false as const, code: 'HANDOFF_EXPIRED', message: 'Handoff assertion has expired.' };
    }
    if (payload.genesisHash !== expectedGenesisHash) {
      return { ok: false as const, code: 'NETWORK_MISMATCH', message: 'Handoff genesis hash does not match node.' };
    }
    if (payload.intendedSignerPublicKey !== input.expectedIntendedSignerPublicKey) {
      return { ok: false as const, code: 'SIGNER_KEY_MISMATCH', message: 'Intended signer public key mismatch.' };
    }

    const recomputedDigest = computePreIdentityBindingDigest({
      genesisHash: expectedGenesisHash,
      idObjectRequestHash: input.expectedIdObjectRequestHash,
      intendedSignerPublicKey: input.expectedIntendedSignerPublicKey,
      profile: input.expectedProfile ?? String(payload.profile ?? ''),
      relyingPartyOrigin: input.expectedRelyingPartyOrigin ?? String(payload.relyingPartyOrigin ?? ''),
    });
    if (recomputedDigest !== payload.preIdentityRequestDigest) {
      return {
        ok: false as const,
        code: 'PRE_IDENTITY_REQUEST_MISMATCH',
        message: 'Pre-identity request digest does not match signed handoff.',
      };
    }

    const jti = String(payload.jti ?? '');
    const existing = this.consumedJtis.get(jti);
    if (existing) {
      if (existing.bindingDigest === recomputedDigest) {
        return { ok: true as const, idempotentRetry: true, issuanceDecision: existing.decision };
      }
      return {
        ok: false as const,
        code: 'HANDOFF_REPLAY_CONFLICT',
        message: 'Handoff assertion jti was already consumed under a different request binding.',
      };
    }

    const decision = {
      decisionId: crypto.randomUUID(),
      jti,
      status: 'approved_for_idp_issuance',
      genesisHash: payload.genesisHash,
      intendedSignerPublicKey: payload.intendedSignerPublicKey,
      profile: payload.profile,
      evidenceProvider: payload.evidenceProvider,
      assurance: payload.assurance,
      consumedAt: nowSec,
    };
    this.consumedJtis.set(jti, { bindingDigest: recomputedDigest, decision });
    return { ok: true as const, idempotentRetry: false, issuanceDecision: decision };
  }
}
