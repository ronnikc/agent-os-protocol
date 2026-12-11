// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifiable Request Decision Receipts & Canonical Terms Digests (`@agent-os-protocol/protocol-core`).
 *
 * Allows an operator (human wallet, passkey, automated policy reviewer, or local signing
 * hook) to sign an independently verifiable receipt at the exact point Agent OS records a
 * `LobbyRequest` decision — binding `request_id`, `decision`, `agent_id`, `mandate_ref`,
 * and a deterministic SHA-256 digest of the exact terms shown before the decision.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import type { LobbyRequestCategory, LobbyRequestStatus } from './lobby-protocol.js';

export const DECISION_TERMS_DOMAIN_PREFIX = 'agent-os-decision-terms-v1:';
export const DECISION_RECEIPT_DOMAIN_PREFIX = 'agent-os-decision-receipt-v1:';

export type DecisionOutcome = Exclude<LobbyRequestStatus, 'pending' | 'quorum_pending'>;

export type DecisionReceiptSignerScheme =
  | 'ed25519'
  | 'es256'
  | 'concordium-account'
  | 'custom';

export interface DecisionReceiptSigner {
  scheme: DecisionReceiptSignerScheme;
  /** Operator identifier (e.g. Concordium account address, DID, or operator key ID). */
  id: string;
  /** Optional public key (SPKI PEM, JWK JSON string, or hex) for self-contained verification. */
  public_key?: string;
}

export interface DecisionReceiptPayload {
  version: 1;
  request_id: string;
  lobby_id: string;
  decision: DecisionOutcome;
  agent_id: string;
  mandate_ref?: string;
  terms_digest: string;
  decided_by: string;
  decided_at: string;
}

export interface DecisionReceipt {
  payload: DecisionReceiptPayload;
  /** Lowercase hex SHA-256 over `canonicalDecisionReceiptBytes(payload)`. */
  payload_digest: string;
  signer: DecisionReceiptSigner;
  /** Scheme-defined signature encoding (base64url or hex). */
  signature: string;
  /** Optional scheme-specific proof metadata (e.g. Concordium credential/key indices). */
  metadata?: Record<string, unknown>;
}

export interface RequestTermsDigestInput {
  title: string;
  category: LobbyRequestCategory | string;
  description?: string;
  context?: Record<string, unknown>;
  mandate_ref?: string;
  terms?: Record<string, unknown>;
}

export interface DecisionReceiptValidationResult {
  valid: boolean;
  reason?: string;
}

const VALID_SIGNER_SCHEMES = new Set<string>(['ed25519', 'es256', 'concordium-account', 'custom']);
const VALID_DECISIONS = new Set<string>(['approved', 'rejected', 'deferred']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Deterministic canonical JSON (RFC 8259 primitives + recursively sorted object keys,
 * omitting `undefined` object properties).
 */
export function canonicalDecisionJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalDecisionJson(item))).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalDecisionJson(obj[k])).join(',') + '}';
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Extract normalized `mandate_ref` from top-level request or `context.mandate_ref`. */
export function extractRequestMandateRef(
  request: Pick<RequestTermsDigestInput, 'mandate_ref' | 'context'>,
): string | undefined {
  const direct = typeof request.mandate_ref === 'string' ? request.mandate_ref.trim() : '';
  if (direct) return direct;
  const fromContext =
    isPlainRecord(request.context) && typeof request.context.mandate_ref === 'string'
      ? request.context.mandate_ref.trim()
      : '';
  return fromContext || undefined;
}

/** Extract structured `terms` from top-level request or `context.terms`. */
export function extractRequestTerms(
  request: Pick<RequestTermsDigestInput, 'terms' | 'context'>,
): Record<string, unknown> | undefined {
  if (isPlainRecord(request.terms)) return request.terms;
  if (isPlainRecord(request.context) && isPlainRecord(request.context.terms)) {
    return request.context.terms;
  }
  return undefined;
}

/**
 * Build the canonical terms object representing what is shown to the operator before
 * clicking Approve / Reject / Defer.
 *
 * When structured `terms` are present, only `{ mode, title, category, mandate_ref?, terms }`
 * are hashed so internal transport metadata (e.g. `lobby_id`) cannot perturb the digest.
 * Otherwise, falls back to the full visible request summary (excluding internal `lobby_id`).
 */
export function buildCanonicalTermsEnvelope(
  request: RequestTermsDigestInput,
): Record<string, unknown> {
  const mandateRef = extractRequestMandateRef(request);
  const terms = extractRequestTerms(request);

  if (terms) {
    return {
      mode: 'structured-terms',
      title: String(request.title ?? ''),
      category: String(request.category ?? 'general'),
      ...(mandateRef ? { mandate_ref: mandateRef } : {}),
      terms,
    };
  }

  let visibleContext: Record<string, unknown> | undefined;
  if (isPlainRecord(request.context)) {
    const filtered: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(request.context)) {
      if (k === 'lobby_id' || v === undefined) continue;
      filtered[k] = v;
    }
    if (Object.keys(filtered).length > 0) {
      visibleContext = filtered;
    }
  }

  return {
    mode: 'request-summary',
    title: String(request.title ?? ''),
    category: String(request.category ?? 'general'),
    description: String(request.description ?? ''),
    ...(mandateRef ? { mandate_ref: mandateRef } : {}),
    ...(visibleContext ? { context: visibleContext } : {}),
  };
}

/**
 * Compute the deterministic 32-byte lowercase hex SHA-256 digest of the terms shown
 * for a `LobbyRequest`.
 */
export function computeRequestTermsDigest(request: RequestTermsDigestInput): string {
  const envelope = buildCanonicalTermsEnvelope(request);
  return sha256Hex(`${DECISION_TERMS_DOMAIN_PREFIX}${canonicalDecisionJson(envelope)}`);
}

/** Normalize a `DecisionReceiptPayload` (omitting empty optional `mandate_ref`). */
export function buildDecisionReceiptPayload(input: {
  request_id: string;
  lobby_id: string;
  decision: DecisionOutcome;
  agent_id: string;
  mandate_ref?: string;
  terms_digest: string;
  decided_by: string;
  decided_at: string;
}): DecisionReceiptPayload {
  const mandateRef = typeof input.mandate_ref === 'string' ? input.mandate_ref.trim() : '';
  return {
    version: 1,
    request_id: input.request_id,
    lobby_id: input.lobby_id,
    decision: input.decision,
    agent_id: input.agent_id,
    ...(mandateRef ? { mandate_ref: mandateRef } : {}),
    terms_digest: input.terms_digest.toLowerCase(),
    decided_by: input.decided_by,
    decided_at: input.decided_at,
  };
}

/** Canonical domain-separated bytes signed by the operator for a `DecisionReceiptPayload`. */
export function canonicalDecisionReceiptBytes(payload: DecisionReceiptPayload): Buffer {
  const normalized = buildDecisionReceiptPayload(payload);
  return Buffer.from(`${DECISION_RECEIPT_DOMAIN_PREFIX}${canonicalDecisionJson(normalized)}`, 'utf8');
}

/** Lowercase hex SHA-256 digest of `canonicalDecisionReceiptBytes(payload)`. */
export function computeDecisionReceiptPayloadDigest(payload: DecisionReceiptPayload): string {
  return sha256Hex(canonicalDecisionReceiptBytes(payload));
}

export interface ValidateDecisionReceiptOptions {
  /**
   * When validating a client-submitted receipt signed before the HTTP POST arrived,
   * allow `decided_at` to differ from `expected.decided_at` by up to this many ms
   * (default: `0` — exact match required).
   */
  maxClockSkewMs?: number;
  /** When false, allows any non-empty `decided_by` in a client-submitted receipt. Default: true. */
  requireExactDecidedBy?: boolean;
}

/**
 * Validate structural integrity and exact field binding of a `DecisionReceipt` against
 * the server's authoritative decision context. Fails closed on any mismatch.
 */
export function validateDecisionReceiptBinding(
  receipt: unknown,
  expected: DecisionReceiptPayload,
  options: ValidateDecisionReceiptOptions = {},
): DecisionReceiptValidationResult {
  if (!isPlainRecord(receipt)) {
    return { valid: false, reason: 'RECEIPT_NOT_OBJECT' };
  }
  const payload = receipt.payload;
  if (!isPlainRecord(payload)) {
    return { valid: false, reason: 'MISSING_RECEIPT_PAYLOAD' };
  }
  if (payload.version !== 1) {
    return { valid: false, reason: 'UNSUPPORTED_RECEIPT_VERSION' };
  }
  if (typeof payload.request_id !== 'string' || payload.request_id !== expected.request_id) {
    return { valid: false, reason: 'REQUEST_ID_MISMATCH' };
  }
  if (typeof payload.lobby_id !== 'string' || payload.lobby_id !== expected.lobby_id) {
    return { valid: false, reason: 'LOBBY_ID_MISMATCH' };
  }
  if (typeof payload.decision !== 'string' || !VALID_DECISIONS.has(payload.decision) || payload.decision !== expected.decision) {
    return { valid: false, reason: 'DECISION_MISMATCH' };
  }
  if (typeof payload.agent_id !== 'string' || payload.agent_id !== expected.agent_id) {
    return { valid: false, reason: 'AGENT_ID_MISMATCH' };
  }

  const expectedMandate = expected.mandate_ref?.trim() || undefined;
  const actualMandate = typeof payload.mandate_ref === 'string' ? payload.mandate_ref.trim() || undefined : undefined;
  if (actualMandate !== expectedMandate) {
    return { valid: false, reason: 'MANDATE_REF_MISMATCH' };
  }

  if (typeof payload.terms_digest !== 'string' || !SHA256_HEX_RE.test(payload.terms_digest)) {
    return { valid: false, reason: 'INVALID_TERMS_DIGEST' };
  }
  if (payload.terms_digest !== expected.terms_digest.toLowerCase()) {
    return { valid: false, reason: 'TERMS_DIGEST_MISMATCH' };
  }

  if (typeof payload.decided_by !== 'string' || !payload.decided_by.trim()) {
    return { valid: false, reason: 'MISSING_DECIDED_BY' };
  }
  if (options.requireExactDecidedBy !== false && payload.decided_by !== expected.decided_by) {
    return { valid: false, reason: 'DECIDED_BY_MISMATCH' };
  }

  if (typeof payload.decided_at !== 'string' || Number.isNaN(Date.parse(payload.decided_at))) {
    return { valid: false, reason: 'INVALID_DECIDED_AT' };
  }
  const skewLimit = options.maxClockSkewMs ?? 0;
  if (skewLimit <= 0) {
    if (payload.decided_at !== expected.decided_at) {
      return { valid: false, reason: 'DECIDED_AT_MISMATCH' };
    }
  } else {
    const diff = Math.abs(Date.parse(payload.decided_at) - Date.parse(expected.decided_at));
    if (!Number.isFinite(diff) || diff > skewLimit) {
      return { valid: false, reason: 'DECIDED_AT_CLOCK_SKEW' };
    }
  }

  const signer = receipt.signer;
  if (!isPlainRecord(signer)) {
    return { valid: false, reason: 'MISSING_SIGNER' };
  }
  if (typeof signer.scheme !== 'string' || !VALID_SIGNER_SCHEMES.has(signer.scheme)) {
    return { valid: false, reason: 'UNSUPPORTED_SIGNER_SCHEME' };
  }
  if (typeof signer.id !== 'string' || !signer.id.trim()) {
    return { valid: false, reason: 'MISSING_SIGNER_ID' };
  }
  if (signer.public_key !== undefined && (typeof signer.public_key !== 'string' || !signer.public_key.trim())) {
    return { valid: false, reason: 'INVALID_SIGNER_PUBLIC_KEY' };
  }
  if (typeof receipt.signature !== 'string' || !receipt.signature.trim()) {
    return { valid: false, reason: 'MISSING_SIGNATURE' };
  }
  if (typeof receipt.payload_digest !== 'string' || !SHA256_HEX_RE.test(receipt.payload_digest)) {
    return { valid: false, reason: 'INVALID_PAYLOAD_DIGEST' };
  }

  const recomputedDigest = computeDecisionReceiptPayloadDigest(payload as unknown as DecisionReceiptPayload);
  if (receipt.payload_digest !== recomputedDigest) {
    return { valid: false, reason: 'PAYLOAD_DIGEST_MISMATCH' };
  }

  return { valid: true };
}

/** Sign a `DecisionReceiptPayload` using an Ed25519 private key. */
export function signDecisionReceiptEd25519(
  payload: DecisionReceiptPayload,
  params: {
    privateKey: KeyObject | string;
    publicKey?: KeyObject | string;
    signerId: string;
    metadata?: Record<string, unknown>;
  },
): DecisionReceipt {
  const normalized = buildDecisionReceiptPayload(payload);
  const privKey = typeof params.privateKey === 'string'
    ? createPrivateKey(params.privateKey)
    : params.privateKey;
  const pubKey = params.publicKey
    ? (typeof params.publicKey === 'string' ? createPublicKey(params.publicKey) : params.publicKey)
    : createPublicKey(privKey);
  const bytes = canonicalDecisionReceiptBytes(normalized);
  const signature = cryptoSign(null, bytes, privKey).toString('base64url');
  const publicKeyPem = pubKey.export({ type: 'spki', format: 'pem' }).toString();

  return {
    payload: normalized,
    payload_digest: sha256Hex(bytes),
    signer: {
      scheme: 'ed25519',
      id: params.signerId,
      public_key: publicKeyPem,
    },
    signature,
    ...(params.metadata ? { metadata: params.metadata } : {}),
  };
}

function decodeSignatureBytes(signature: string): Buffer | null {
  const trimmed = signature.trim();
  if (!trimmed) return null;
  if (/^[a-fA-F0-9]{128}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const buf = Buffer.from(trimmed, 'base64url');
  return buf.length === 64 ? buf : null;
}

function resolveEd25519PublicKey(raw: KeyObject | string): KeyObject {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (/^[a-fA-F0-9]{64}$/.test(trimmed)) {
    // Wrap raw 32-byte Ed25519 public key in RFC 8410 SPKI DER prefix.
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    return createPublicKey({
      key: Buffer.concat([spkiPrefix, Buffer.from(trimmed, 'hex')]),
      format: 'der',
      type: 'spki',
    });
  }
  return createPublicKey(trimmed);
}

function spkiDerHexFromKeyObject(key: KeyObject): string {
  return key.export({ type: 'spki', format: 'der' }).toString('hex');
}

function matchesTrustedPublicKey(
  actualKey: KeyObject,
  trustedKeys: readonly (KeyObject | string)[],
  resolver: (raw: KeyObject | string) => KeyObject,
): boolean {
  const actualDer = spkiDerHexFromKeyObject(actualKey);
  for (const candidate of trustedKeys) {
    try {
      const candKey = resolver(candidate);
      if (spkiDerHexFromKeyObject(candKey) === actualDer) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Cryptographically verify an Ed25519 `DecisionReceipt` (payload digest, optional
 * expected `terms_digest`, and Ed25519 signature over `canonicalDecisionReceiptBytes`).
 *
 * When `requireTrustedSigner` is `true`, verification fails closed with
 * `NO_TRUSTED_SIGNERS_CONFIGURED` unless `expectedPublicKey` or a non-empty
 * `trustedPublicKeys` allowlist is supplied.
 */
export function verifyDecisionReceiptEd25519(
  receipt: DecisionReceipt,
  options: {
    expectedPublicKey?: KeyObject | string;
    trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
    requireTrustedSigner?: boolean;
    expectedTermsDigest?: string;
  } = {},
): DecisionReceiptValidationResult {
  if (!receipt || receipt.signer?.scheme !== 'ed25519') {
    return { valid: false, reason: 'NOT_ED25519_RECEIPT' };
  }
  if (options.expectedTermsDigest && receipt.payload.terms_digest !== options.expectedTermsDigest.toLowerCase()) {
    return { valid: false, reason: 'TERMS_DIGEST_MISMATCH' };
  }
  const bytes = canonicalDecisionReceiptBytes(receipt.payload);
  if (receipt.payload_digest !== sha256Hex(bytes)) {
    return { valid: false, reason: 'PAYLOAD_DIGEST_MISMATCH' };
  }
  const hasTrustedList = options.trustedPublicKeys !== undefined;
  const trustedList = options.trustedPublicKeys ?? [];
  if ((options.requireTrustedSigner || hasTrustedList) && !options.expectedPublicKey && trustedList.length === 0) {
    return { valid: false, reason: 'NO_TRUSTED_SIGNERS_CONFIGURED' };
  }
  const keyInput = options.expectedPublicKey ?? receipt.signer.public_key;
  if (!keyInput) {
    return { valid: false, reason: 'MISSING_PUBLIC_KEY' };
  }
  const sigBytes = decodeSignatureBytes(receipt.signature);
  if (!sigBytes) {
    return { valid: false, reason: 'INVALID_ED25519_SIGNATURE_FORMAT' };
  }
  try {
    const pubKey = resolveEd25519PublicKey(keyInput);
    if (!options.expectedPublicKey && trustedList.length > 0) {
      if (!matchesTrustedPublicKey(pubKey, trustedList, resolveEd25519PublicKey)) {
        return { valid: false, reason: 'UNTRUSTED_RECEIPT_SIGNER' };
      }
    }
    const ok = cryptoVerify(null, bytes, pubKey, sigBytes);
    return ok ? { valid: true } : { valid: false, reason: 'INVALID_SIGNATURE' };
  } catch {
    return { valid: false, reason: 'PUBLIC_KEY_OR_VERIFY_ERROR' };
  }
}

function resolveEs256PublicKey(raw: KeyObject | string): KeyObject {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    const jwk = JSON.parse(trimmed) as Record<string, unknown>;
    return createPublicKey({ key: jwk, format: 'jwk' });
  }
  return createPublicKey(trimmed);
}

/** Sign a `DecisionReceiptPayload` using an ECDSA P-256 (`ES256`) private key (IEEE P1363 base64url). */
export function signDecisionReceiptEs256(
  payload: DecisionReceiptPayload,
  params: {
    privateKey: KeyObject | string;
    publicKey?: KeyObject | string;
    signerId: string;
    metadata?: Record<string, unknown>;
  },
): DecisionReceipt {
  const normalized = buildDecisionReceiptPayload(payload);
  const privKey = typeof params.privateKey === 'string'
    ? createPrivateKey(params.privateKey)
    : params.privateKey;
  const pubKey = params.publicKey
    ? resolveEs256PublicKey(params.publicKey)
    : createPublicKey(privKey);
  const bytes = canonicalDecisionReceiptBytes(normalized);
  const signature = cryptoSign('sha256', bytes, {
    key: privKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  const publicKeyPem = pubKey.export({ type: 'spki', format: 'pem' }).toString();

  return {
    payload: normalized,
    payload_digest: sha256Hex(bytes),
    signer: {
      scheme: 'es256',
      id: params.signerId,
      public_key: publicKeyPem,
    },
    signature,
    ...(params.metadata ? { metadata: params.metadata } : {}),
  };
}

/**
 * Cryptographically verify an ECDSA P-256 (`ES256`) `DecisionReceipt` (WebAuthn / Derived Passkey
 * or raw P-256 key). Supports SPKI PEM or JWK public keys and both IEEE P1363 and DER signatures.
 */
export function verifyDecisionReceiptEs256(
  receipt: DecisionReceipt,
  options: {
    expectedPublicKey?: KeyObject | string;
    trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
    requireTrustedSigner?: boolean;
    expectedTermsDigest?: string;
  } = {},
): DecisionReceiptValidationResult {
  if (!receipt || receipt.signer?.scheme !== 'es256') {
    return { valid: false, reason: 'NOT_ES256_RECEIPT' };
  }
  if (options.expectedTermsDigest && receipt.payload.terms_digest !== options.expectedTermsDigest.toLowerCase()) {
    return { valid: false, reason: 'TERMS_DIGEST_MISMATCH' };
  }
  const bytes = canonicalDecisionReceiptBytes(receipt.payload);
  if (receipt.payload_digest !== sha256Hex(bytes)) {
    return { valid: false, reason: 'PAYLOAD_DIGEST_MISMATCH' };
  }
  const hasTrustedList = options.trustedPublicKeys !== undefined;
  const trustedList = options.trustedPublicKeys ?? [];
  if ((options.requireTrustedSigner || hasTrustedList) && !options.expectedPublicKey && trustedList.length === 0) {
    return { valid: false, reason: 'NO_TRUSTED_SIGNERS_CONFIGURED' };
  }
  const keyInput = options.expectedPublicKey ?? receipt.signer.public_key;
  if (!keyInput) {
    return { valid: false, reason: 'MISSING_PUBLIC_KEY' };
  }
  const trimmedSig = receipt.signature.trim();
  if (!trimmedSig) {
    return { valid: false, reason: 'MISSING_SIGNATURE' };
  }
  const sigBytes = /^[a-fA-F0-9]{128,}$/.test(trimmedSig) && trimmedSig.length % 2 === 0
    ? Buffer.from(trimmedSig, 'hex')
    : Buffer.from(trimmedSig, 'base64url');
  if (sigBytes.length < 64) {
    return { valid: false, reason: 'INVALID_ES256_SIGNATURE_FORMAT' };
  }
  try {
    const pubKey = resolveEs256PublicKey(keyInput);
    if (!options.expectedPublicKey && trustedList.length > 0) {
      if (!matchesTrustedPublicKey(pubKey, trustedList, resolveEs256PublicKey)) {
        return { valid: false, reason: 'UNTRUSTED_RECEIPT_SIGNER' };
      }
    }
    const okP1363 = cryptoVerify('sha256', bytes, { key: pubKey, dsaEncoding: 'ieee-p1363' }, sigBytes);
    if (okP1363) return { valid: true };
    const okDer = cryptoVerify('sha256', bytes, pubKey, sigBytes);
    return okDer ? { valid: true } : { valid: false, reason: 'INVALID_SIGNATURE' };
  } catch {
    return { valid: false, reason: 'PUBLIC_KEY_OR_VERIFY_ERROR' };
  }
}

/** Dispatch built-in cryptographic verification (`ed25519` or `es256`) on a `DecisionReceipt`. */
export function verifyDecisionReceipt(
  receipt: DecisionReceipt,
  options: {
    expectedPublicKey?: KeyObject | string;
    trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
    requireTrustedSigner?: boolean;
    expectedTermsDigest?: string;
  } = {},
): DecisionReceiptValidationResult {
  if (!receipt || !receipt.signer) {
    return { valid: false, reason: 'MISSING_SIGNER' };
  }
  if (receipt.signer.scheme === 'ed25519') {
    return verifyDecisionReceiptEd25519(receipt, options);
  }
  if (receipt.signer.scheme === 'es256') {
    return verifyDecisionReceiptEs256(receipt, options);
  }
  return { valid: false, reason: `EXTERNAL_VERIFIER_REQUIRED:${receipt.signer.scheme}` };
}
