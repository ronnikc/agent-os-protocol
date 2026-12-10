// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * IETF Workload Authorization Grant (WAG) & MCP `ext-auth` Workload Identity Federation
 * (`@agent-os-protocol/protocol-core` — Phase 23 / AO-23A & AO-23B).
 *
 * Implements `draft-carleton-workload-authz-grant` (profile of RFC 7523 JWT Bearer Grant)
 * and MCP `workload-identity-federation` with zero external JWT dependencies using Node 22
 * `node:crypto` (`ES256` P-256 and `EdDSA` Ed25519):
 *
 *   - Strict JWT header enforcement: `typ === "oauth-wag+jwt"`, allowlisted `alg` (`ES256` | `EdDSA`)
 *   - Operator-allowlisted `trustedIssuers[]` + SSRF-guarded OIDC/JWKS discovery (zero wildcard trust)
 *   - Exact `aud`, short-TTL `exp`/`iat` bounds, and atomic `jti` anti-replay protection
 *   - Non-custodial governance invariant (`WAG_CANNOT_REPLACE_HUMAN_RECEIPT`): WAG proves workload
 *     authentication and attribution; it NEVER replaces human-signed `DecisionReceipt` approvals.
 */

import {
  createPublicKey,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { isIP } from 'node:net';

export const WAG_JWT_TYP = 'oauth-wag+jwt' as const;
export const WAG_ACCESS_TOKEN_TYP = 'at+jwt' as const;
export const WAG_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer' as const;
export const WAG_GRANT_PROFILE = 'urn:ietf:params:oauth:grant-profile:wag' as const;
export const WAG_ALLOWED_ALGS = ['ES256', 'EdDSA'] as const;

export type WagSigningAlgorithm = (typeof WAG_ALLOWED_ALGS)[number];

export const WAG_ERROR_CODES = {
  INVALID_FORMAT: 'WAG_INVALID_FORMAT',
  INVALID_TYP: 'WAG_INVALID_TYP',
  UNSUPPORTED_ALG: 'WAG_UNSUPPORTED_ALG',
  UNTRUSTED_ISSUER: 'WAG_UNTRUSTED_ISSUER',
  SSRF_BLOCKED: 'WAG_SSRF_BLOCKED',
  JWKS_KEY_NOT_FOUND: 'WAG_JWKS_KEY_NOT_FOUND',
  SIGNATURE_INVALID: 'WAG_SIGNATURE_INVALID',
  AUDIENCE_MISMATCH: 'WAG_AUDIENCE_MISMATCH',
  EXPIRED: 'WAG_EXPIRED',
  TTL_EXCEEDED: 'WAG_TTL_EXCEEDED',
  MISSING_CLAIM: 'WAG_MISSING_CLAIM',
  REPLAY_DETECTED: 'WAG_REPLAY_DETECTED',
  CANNOT_REPLACE_HUMAN_RECEIPT: 'WAG_CANNOT_REPLACE_HUMAN_RECEIPT',
  RESOURCE_MISMATCH: 'WAG_RESOURCE_MISMATCH',
  ACCESS_TOKEN_INVALID: 'WAG_ACCESS_TOKEN_INVALID',
} as const;

export type WagErrorCode = (typeof WAG_ERROR_CODES)[keyof typeof WAG_ERROR_CODES];

export interface WagJwkPublicKey {
  kty: 'EC' | 'OKP';
  crv: 'P-256' | 'Ed25519';
  x: string;
  y?: string;
  kid: string;
  use?: 'sig';
  alg?: WagSigningAlgorithm;
}

export interface WagJwksDocument {
  keys: WagJwkPublicKey[];
}

export interface WagAuthorizationServerMetadata {
  issuer: string;
  token_endpoint: string;
  jwks_uri?: string;
  grant_types_supported: string[];
  authorization_grant_profiles_supported: string[];
  token_endpoint_auth_methods_supported?: string[];
  scopes_supported?: string[];
}

export interface WagAssertionHeader {
  typ: typeof WAG_JWT_TYP;
  alg: WagSigningAlgorithm;
  kid: string;
}

export interface WagAssertionClaims {
  iss: string;
  sub: string;
  aud: string;
  jti: string;
  iat: number;
  exp: number;
  tenant?: string;
  scope?: string;
  delegation_digest?: string;
  receipt_digest?: string;
  [extra: string]: unknown;
}

export interface WorkloadIdentityContext {
  scheme: typeof WAG_JWT_TYP;
  issuer: string;
  subject: string;
  tenant?: string;
  resource?: string;
  assertionJti: string;
  scopes: string[];
  verifiedAt: string;
  delegationDigest?: string;
  receiptDigest?: string;
}

export interface WagTrustedIssuer {
  /** Exact issuer identifier (`iss` claim). */
  issuer: string;
  /** Optional inline static JWKS (ideal for offline/air-gapped verification). */
  jwks?: WagJwksDocument;
  /** Optional explicit JWKS URL (defaults to `<issuer>/.well-known/jwks.json`). */
  jwksUri?: string;
  /** Optional per-issuer scope allowlist (intersection with requested scopes). */
  allowedScopes?: string[];
  /** Optional tenant allowlist for this issuer. */
  allowedTenants?: string[];
}

export interface WagReplayStore {
  /**
   * Atomically records `(issuer, jti)` until `expiresAtMs`.
   * Returns `true` if newly recorded, `false` if already seen (replay!).
   */
  consume(issuer: string, jti: string, expiresAtMs: number): boolean;
}

/**
 * Bounded in-memory `jti` anti-replay store with automatic expiry eviction.
 */
export class InMemoryWagReplayStore implements WagReplayStore {
  private readonly seen = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries = 50_000) {
    this.maxEntries = Math.max(64, maxEntries);
  }

  consume(issuer: string, jti: string, expiresAtMs: number): boolean {
    const now = Date.now();
    // Prune expired entries opportunistically
    if (this.seen.size >= this.maxEntries / 2) {
      for (const [k, exp] of this.seen.entries()) {
        if (exp <= now) this.seen.delete(k);
      }
    }
    const key = `${issuer}\u0000${jti}`;
    const existing = this.seen.get(key);
    if (existing !== undefined && existing > now) {
      return false;
    }
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(key, expiresAtMs);
    return true;
  }

  size(): number {
    return this.seen.size;
  }
}

export interface WagUrlValidationResult {
  ok: boolean;
  normalizedUrl?: string;
  error?: string;
}

function isPrivateOrMetadataHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) {
    return true;
  }
  const ipKind = isIP(lower);
  if (ipKind === 4) {
    const parts = lower.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true; // CGNAT
    return false;
  }
  if (ipKind === 6) {
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
    return false;
  }
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

/**
 * SSRF-guarded URL validator for WAG issuer, discovery, and JWKS endpoints.
 */
export function validateWagEndpointUrl(
  rawUrl: string,
  options: { allowLoopback?: boolean } = {},
): WagUrlValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Malformed URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Credentials in URL are forbidden' };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === 'http:') {
    if (!options.allowLoopback || !loopback) {
      return { ok: false, error: 'Only HTTPS URLs are permitted for WAG endpoints' };
    }
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, error: `Unsupported URL scheme '${parsed.protocol}'` };
  }
  if (isPrivateOrMetadataHost(parsed.hostname) && !(options.allowLoopback && loopback)) {
    return {
      ok: false,
      error: `Blocked private, link-local, or cloud metadata host '${parsed.hostname}'`,
    };
  }
  return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') };
}

function base64UrlEncode(input: Buffer | Uint8Array | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return buf.toString('base64url');
}

function base64UrlDecode(input: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error('Invalid base64url segment');
  }
  return Buffer.from(input, 'base64url');
}

/**
 * Exports an asymmetric Node `KeyObject` (`ec` P-256 or `ed25519`) into a public RFC 7517 JWK.
 */
export function exportPublicKeyToWagJwk(publicKey: KeyObject, kid: string): WagJwkPublicKey {
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519' && typeof jwk.x === 'string') {
    return {
      kty: 'OKP',
      crv: 'Ed25519',
      x: jwk.x,
      kid,
      use: 'sig',
      alg: 'EdDSA',
    };
  }
  if (
    jwk.kty === 'EC' &&
    jwk.crv === 'P-256' &&
    typeof jwk.x === 'string' &&
    typeof jwk.y === 'string'
  ) {
    return {
      kty: 'EC',
      crv: 'P-256',
      x: jwk.x,
      y: jwk.y,
      kid,
      use: 'sig',
      alg: 'ES256',
    };
  }
  throw new Error(
    `Unsupported WAG key type (${String(jwk.kty)}/${String(jwk.crv)}); only Ed25519 (EdDSA) and P-256 (ES256) are allowed.`,
  );
}

function importWagJwkPublicKey(jwk: WagJwkPublicKey): KeyObject {
  return createPublicKey({ key: jwk as unknown as Record<string, string>, format: 'jwk' });
}

function detectAlgForPrivateKey(privateKey: KeyObject): WagSigningAlgorithm {
  if (privateKey.asymmetricKeyType === 'ed25519') return 'EdDSA';
  if (privateKey.asymmetricKeyType === 'ec') return 'ES256';
  throw new Error(
    `Unsupported WAG private key type '${String(privateKey.asymmetricKeyType)}'; use Ed25519 or P-256 EC.`,
  );
}

function signJwsCompact(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: KeyObject,
  alg: WagSigningAlgorithm,
): string {
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii');
  const sig =
    alg === 'EdDSA'
      ? sign(null, signingInput, privateKey)
      : sign('sha256', signingInput, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${encodedHeader}.${encodedPayload}.${base64UrlEncode(sig)}`;
}

function verifyJwsSignature(
  signingInput: Buffer,
  signature: Buffer,
  publicKey: KeyObject,
  alg: WagSigningAlgorithm,
): boolean {
  try {
    if (alg === 'EdDSA') {
      if (publicKey.asymmetricKeyType !== 'ed25519') return false;
      return verify(null, signingInput, publicKey, signature);
    }
    if (alg === 'ES256') {
      if (publicKey.asymmetricKeyType !== 'ec') return false;
      return verify('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
    }
    return false;
  } catch {
    return false;
  }
}

export interface MintWagAssertionInput {
  issuer: string;
  subject: string;
  audience: string;
  privateKey: KeyObject;
  kid: string;
  alg?: WagSigningAlgorithm;
  tenant?: string;
  scope?: string;
  delegationDigest?: string;
  receiptDigest?: string;
  ttlSeconds?: number;
  jti?: string;
  nowSeconds?: number;
}

/**
 * Signs a conformant IETF `oauth-wag+jwt` Workload Authorization Grant assertion.
 */
export function mintWorkloadAuthorizationGrant(input: MintWagAssertionInput): {
  assertion: string;
  header: WagAssertionHeader;
  claims: WagAssertionClaims;
} {
  const alg = input.alg ?? detectAlgForPrivateKey(input.privateKey);
  if (!WAG_ALLOWED_ALGS.includes(alg)) {
    throw new Error(`Unsupported WAG algorithm '${alg}'`);
  }
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = Math.max(10, Math.min(300, Math.floor(input.ttlSeconds ?? 120)));
  const header: WagAssertionHeader = {
    typ: WAG_JWT_TYP,
    alg,
    kid: input.kid,
  };
  const claims: WagAssertionClaims = {
    iss: input.issuer,
    sub: input.subject,
    aud: input.audience,
    jti: input.jti ?? randomUUID(),
    iat: now,
    exp: now + ttl,
    ...(input.tenant ? { tenant: input.tenant } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.delegationDigest ? { delegation_digest: input.delegationDigest } : {}),
    ...(input.receiptDigest ? { receipt_digest: input.receiptDigest } : {}),
  };
  return {
    assertion: signJwsCompact(header as unknown as Record<string, unknown>, claims, input.privateKey, alg),
    header,
    claims,
  };
}

export interface WagVerifyOptions {
  /** Exact expected `aud` claim (our Authorization Server issuer identifier). */
  expectedAudience: string;
  /** Explicit allowlist of trusted WAG issuers (zero open/wildcard trust). */
  trustedIssuers: WagTrustedIssuer[];
  /** Anti-replay store consuming `(iss, jti)` until `exp`. */
  replayStore?: WagReplayStore;
  /** Maximum allowed `exp - iat` assertion lifetime in seconds (default `300`). */
  maxAssertionTtlSeconds?: number;
  /** Allowed clock skew in seconds (default `30`). */
  clockSkewSeconds?: number;
  /** Allow loopback HTTP JWKS endpoints for local dev/testing (default `false`). */
  allowLoopback?: boolean;
  /** Custom `fetch` implementation for JWKS retrieval. */
  fetchImpl?: typeof fetch;
  /** Optional JWKS fetch timeout in milliseconds (default `5000`). */
  jwksTimeoutMs?: number;
  /** Optional deterministic current time in epoch seconds (for testing). */
  nowSeconds?: number;
  /** Optional target resource URI to attach to returned `WorkloadIdentityContext`. */
  resource?: string;
}

export type WagVerifyResult =
  | {
      ok: true;
      identity: WorkloadIdentityContext;
      header: WagAssertionHeader;
      claims: WagAssertionClaims;
      trustedIssuer: WagTrustedIssuer;
    }
  | {
      ok: false;
      code: WagErrorCode;
      error: string;
    };

const defaultReplayStore = new InMemoryWagReplayStore();

async function resolveIssuerJwks(
  trusted: WagTrustedIssuer,
  options: Pick<WagVerifyOptions, 'allowLoopback' | 'fetchImpl' | 'jwksTimeoutMs'>,
): Promise<{ ok: true; jwks: WagJwksDocument } | { ok: false; code: WagErrorCode; error: string }> {
  if (trusted.jwks) {
    return { ok: true, jwks: trusted.jwks };
  }
  const candidateUrl = trusted.jwksUri ?? `${trusted.issuer.replace(/\/+$/, '')}/.well-known/jwks.json`;
  const checked = validateWagEndpointUrl(candidateUrl, { allowLoopback: options.allowLoopback });
  if (!checked.ok || !checked.normalizedUrl) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.SSRF_BLOCKED,
      error: `Blocked WAG JWKS URL '${candidateUrl}': ${checked.error ?? 'invalid URL'}`,
    };
  }
  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(checked.normalizedUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(options.jwksTimeoutMs ?? 5_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        code: WAG_ERROR_CODES.JWKS_KEY_NOT_FOUND,
        error: `JWKS endpoint returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as { keys?: unknown };
    if (!Array.isArray(body.keys)) {
      return {
        ok: false,
        code: WAG_ERROR_CODES.JWKS_KEY_NOT_FOUND,
        error: 'JWKS response missing keys array',
      };
    }
    return { ok: true, jwks: { keys: body.keys as WagJwkPublicKey[] } };
  } catch (err) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.JWKS_KEY_NOT_FOUND,
      error: `Failed to fetch JWKS: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Verifies an incoming `oauth-wag+jwt` assertion fail-closed per `draft-carleton-workload-authz-grant`.
 */
export async function verifyWorkloadAuthorizationGrant(
  assertion: string,
  options: WagVerifyOptions,
): Promise<WagVerifyResult> {
  if (typeof assertion !== 'string' || !assertion.trim()) {
    return { ok: false, code: WAG_ERROR_CODES.INVALID_FORMAT, error: 'Empty WAG assertion.' };
  }
  const parts = assertion.trim().split('.');
  if (parts.length !== 3) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.INVALID_FORMAT,
      error: 'WAG assertion must be a 3-segment compact JWS.',
    };
  }

  let headerRaw: Record<string, unknown>;
  let claimsRaw: Record<string, unknown>;
  let sigBytes: Buffer;
  try {
    headerRaw = JSON.parse(base64UrlDecode(parts[0]!).toString('utf8')) as Record<string, unknown>;
    claimsRaw = JSON.parse(base64UrlDecode(parts[1]!).toString('utf8')) as Record<string, unknown>;
    sigBytes = base64UrlDecode(parts[2]!);
  } catch {
    return {
      ok: false,
      code: WAG_ERROR_CODES.INVALID_FORMAT,
      error: 'Failed to decode WAG JWS base64url segments or JSON.',
    };
  }

  // 1. Strict `typ` header check (`oauth-wag+jwt` exact)
  if (headerRaw.typ !== WAG_JWT_TYP) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.INVALID_TYP,
      error: `WAG header typ must be '${WAG_JWT_TYP}', got '${String(headerRaw.typ ?? '')}'.`,
    };
  }

  // 2. Strict asymmetric `alg` allowlist (`ES256` | `EdDSA` only)
  const alg = headerRaw.alg as WagSigningAlgorithm;
  if (typeof alg !== 'string' || !WAG_ALLOWED_ALGS.includes(alg)) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.UNSUPPORTED_ALG,
      error: `Unsupported WAG signing algorithm '${String(headerRaw.alg ?? '')}'; allowed: ${WAG_ALLOWED_ALGS.join(', ')}.`,
    };
  }

  const kid = typeof headerRaw.kid === 'string' ? headerRaw.kid.trim() : '';
  if (!kid) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.MISSING_CLAIM,
      error: 'WAG header is missing required kid.',
    };
  }

  // 3. Required claims check
  const iss = typeof claimsRaw.iss === 'string' ? claimsRaw.iss.trim() : '';
  const sub = typeof claimsRaw.sub === 'string' ? claimsRaw.sub.trim() : '';
  const aud = claimsRaw.aud;
  const jti = typeof claimsRaw.jti === 'string' ? claimsRaw.jti.trim() : '';
  const iat = claimsRaw.iat;
  const exp = claimsRaw.exp;

  if (!iss || !sub || !jti || typeof iat !== 'number' || typeof exp !== 'number') {
    return {
      ok: false,
      code: WAG_ERROR_CODES.MISSING_CLAIM,
      error: 'WAG assertion missing required claim(s): iss, sub, jti, iat, exp.',
    };
  }

  // 4. Explicit trusted issuer check + SSRF guard on issuer URL
  const issCheck = validateWagEndpointUrl(iss, { allowLoopback: options.allowLoopback });
  if (!issCheck.ok) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.SSRF_BLOCKED,
      error: `Blocked WAG issuer URL '${iss}': ${issCheck.error}`,
    };
  }
  const normalizedIss = iss.replace(/\/+$/, '');
  const trustedIssuer = options.trustedIssuers.find(
    (t) => t.issuer.trim().replace(/\/+$/, '') === normalizedIss,
  );
  if (!trustedIssuer) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.UNTRUSTED_ISSUER,
      error: `WAG issuer '${iss}' is not in trustedIssuers allowlist.`,
    };
  }

  // 5. Exact audience match
  const expectedAud = options.expectedAudience.trim().replace(/\/+$/, '');
  const audMatches =
    typeof aud === 'string'
      ? aud.trim().replace(/\/+$/, '') === expectedAud
      : Array.isArray(aud) &&
        aud.length === 1 &&
        typeof aud[0] === 'string' &&
        aud[0].trim().replace(/\/+$/, '') === expectedAud;
  if (!audMatches) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.AUDIENCE_MISMATCH,
      error: `WAG aud '${JSON.stringify(aud)}' does not match expected audience '${options.expectedAudience}'.`,
    };
  }

  // 6. Strict TTL and expiration bounds
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = options.clockSkewSeconds ?? 30;
  const maxTtl = options.maxAssertionTtlSeconds ?? 300;
  if (exp <= iat || exp - iat > maxTtl) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.TTL_EXCEEDED,
      error: `WAG assertion TTL (${exp - iat}s) exceeds maximum allowed (${maxTtl}s).`,
    };
  }
  if (now > exp + skew) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.EXPIRED,
      error: 'WAG assertion has expired.',
    };
  }
  if (iat > now + skew) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.EXPIRED,
      error: 'WAG assertion iat is in the future beyond allowed clock skew.',
    };
  }

  // 7. Optional tenant allowlist check
  const tenant = typeof claimsRaw.tenant === 'string' && claimsRaw.tenant.trim() ? claimsRaw.tenant.trim() : undefined;
  if (trustedIssuer.allowedTenants && trustedIssuer.allowedTenants.length > 0) {
    if (!tenant || !trustedIssuer.allowedTenants.includes(tenant)) {
      return {
        ok: false,
        code: WAG_ERROR_CODES.UNTRUSTED_ISSUER,
        error: `WAG tenant '${tenant ?? 'missing'}' is not permitted for issuer '${iss}'.`,
      };
    }
  }

  // 8. Resolve JWKS and verify asymmetric signature BEFORE consuming replay nonce
  const jwksRes = await resolveIssuerJwks(trustedIssuer, options);
  if (!jwksRes.ok) {
    return jwksRes;
  }
  const jwk = jwksRes.jwks.keys.find((k) => k.kid === kid);
  if (!jwk) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.JWKS_KEY_NOT_FOUND,
      error: `No matching key for kid '${kid}' in issuer JWKS.`,
    };
  }
  let publicKey: KeyObject;
  try {
    publicKey = importWagJwkPublicKey(jwk);
  } catch (err) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.SIGNATURE_INVALID,
      error: `Invalid JWK for kid '${kid}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii');
  if (!verifyJwsSignature(signingInput, sigBytes, publicKey, alg)) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.SIGNATURE_INVALID,
      error: 'WAG assertion cryptographic signature verification failed.',
    };
  }

  // 9. Atomic `jti` anti-replay consumption
  const replayStore = options.replayStore ?? defaultReplayStore;
  const fresh = replayStore.consume(normalizedIss, jti, (exp + skew) * 1000);
  if (!fresh) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.REPLAY_DETECTED,
      error: `WAG assertion jti '${jti}' has already been consumed (replay blocked).`,
    };
  }

  const rawScopes =
    typeof claimsRaw.scope === 'string'
      ? claimsRaw.scope
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  const effectiveScopes =
    trustedIssuer.allowedScopes && trustedIssuer.allowedScopes.length > 0
      ? rawScopes.filter((s) => trustedIssuer.allowedScopes!.includes(s))
      : rawScopes;

  const identity: WorkloadIdentityContext = {
    scheme: WAG_JWT_TYP,
    issuer: normalizedIss,
    subject: sub,
    ...(tenant ? { tenant } : {}),
    ...(options.resource ? { resource: options.resource } : {}),
    assertionJti: jti,
    scopes: effectiveScopes,
    verifiedAt: new Date(now * 1000).toISOString(),
    ...(typeof claimsRaw.delegation_digest === 'string'
      ? { delegationDigest: claimsRaw.delegation_digest }
      : {}),
    ...(typeof claimsRaw.receipt_digest === 'string'
      ? { receiptDigest: claimsRaw.receipt_digest }
      : {}),
  };

  return {
    ok: true,
    identity,
    header: { typ: WAG_JWT_TYP, alg, kid },
    claims: claimsRaw as WagAssertionClaims,
    trustedIssuer,
  };
}

/**
 * Builds RFC 8414 Authorization Server metadata advertising MCP `ext-auth` WAG support.
 */
export function buildWagAuthorizationServerMetadata(input: {
  issuer: string;
  tokenEndpoint: string;
  jwksUri?: string;
  scopesSupported?: string[];
}): WagAuthorizationServerMetadata {
  return {
    issuer: input.issuer.replace(/\/+$/, ''),
    token_endpoint: input.tokenEndpoint,
    ...(input.jwksUri ? { jwks_uri: input.jwksUri } : {}),
    grant_types_supported: [WAG_GRANT_TYPE],
    authorization_grant_profiles_supported: [WAG_GRANT_PROFILE],
    token_endpoint_auth_methods_supported: ['none'],
    ...(input.scopesSupported ? { scopes_supported: input.scopesSupported } : {}),
  };
}

export interface WagAccessTokenPayload {
  iss: string;
  sub: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
  scope: string;
  wag_iss: string;
  wag_sub: string;
  wag_jti: string;
  wag_tenant?: string;
  delegation_digest?: string;
  receipt_digest?: string;
}

/**
 * Mints a short-lived, audience-restricted Bearer access token (`at+jwt`) bound to a verified WAG identity.
 */
export function mintWagAccessToken(input: {
  issuer: string;
  resource: string;
  identity: WorkloadIdentityContext;
  scopes: string[];
  privateKey: KeyObject;
  kid: string;
  alg?: WagSigningAlgorithm;
  ttlSeconds?: number;
  nowSeconds?: number;
}): { accessToken: string; expiresIn: number; payload: WagAccessTokenPayload } {
  const alg = input.alg ?? detectAlgForPrivateKey(input.privateKey);
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const expiresIn = Math.max(30, Math.min(900, Math.floor(input.ttlSeconds ?? 600)));
  const payload: WagAccessTokenPayload = {
    iss: input.issuer.replace(/\/+$/, ''),
    sub: `${input.identity.issuer}#${input.identity.subject}`,
    aud: input.resource,
    iat: now,
    exp: now + expiresIn,
    jti: randomUUID(),
    scope: input.scopes.join(' '),
    wag_iss: input.identity.issuer,
    wag_sub: input.identity.subject,
    wag_jti: input.identity.assertionJti,
    ...(input.identity.tenant ? { wag_tenant: input.identity.tenant } : {}),
    ...(input.identity.delegationDigest ? { delegation_digest: input.identity.delegationDigest } : {}),
    ...(input.identity.receiptDigest ? { receipt_digest: input.identity.receiptDigest } : {}),
  };
  const header = { typ: WAG_ACCESS_TOKEN_TYP, alg, kid: input.kid };
  const accessToken = signJwsCompact(header, payload as unknown as Record<string, unknown>, input.privateKey, alg);
  return { accessToken, expiresIn, payload };
}

/**
 * Verifies a Bearer access token issued by an Agent OS WAG Token Endpoint, enforcing exact `aud === expectedResource`.
 */
export function verifyWagAccessToken(
  token: string,
  options: {
    expectedIssuer: string;
    expectedResource: string;
    publicKey: KeyObject;
    expectedKid?: string;
    clockSkewSeconds?: number;
    nowSeconds?: number;
  },
):
  | { ok: true; identity: WorkloadIdentityContext; payload: WagAccessTokenPayload }
  | { ok: false; code: WagErrorCode; error: string } {
  const parts = token.trim().split('.');
  if (parts.length !== 3) {
    return { ok: false, code: WAG_ERROR_CODES.ACCESS_TOKEN_INVALID, error: 'Malformed Bearer access token.' };
  }
  let header: Record<string, unknown>;
  let payload: WagAccessTokenPayload;
  let sigBytes: Buffer;
  try {
    header = JSON.parse(base64UrlDecode(parts[0]!).toString('utf8')) as Record<string, unknown>;
    payload = JSON.parse(base64UrlDecode(parts[1]!).toString('utf8')) as WagAccessTokenPayload;
    sigBytes = base64UrlDecode(parts[2]!);
  } catch {
    return { ok: false, code: WAG_ERROR_CODES.ACCESS_TOKEN_INVALID, error: 'Invalid Bearer token encoding.' };
  }
  const alg = header.alg as WagSigningAlgorithm;
  if (header.typ !== WAG_ACCESS_TOKEN_TYP || !WAG_ALLOWED_ALGS.includes(alg)) {
    return { ok: false, code: WAG_ERROR_CODES.ACCESS_TOKEN_INVALID, error: 'Invalid Bearer token header typ/alg.' };
  }
  if (options.expectedKid && header.kid !== options.expectedKid) {
    return { ok: false, code: WAG_ERROR_CODES.ACCESS_TOKEN_INVALID, error: 'Bearer token kid mismatch.' };
  }
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii');
  if (!verifyJwsSignature(signingInput, sigBytes, options.publicKey, alg)) {
    return { ok: false, code: WAG_ERROR_CODES.SIGNATURE_INVALID, error: 'Bearer access token signature invalid.' };
  }
  const expectedIss = options.expectedIssuer.replace(/\/+$/, '');
  if (payload.iss !== expectedIss) {
    return { ok: false, code: WAG_ERROR_CODES.UNTRUSTED_ISSUER, error: 'Bearer token issuer mismatch.' };
  }
  if (payload.aud !== options.expectedResource) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.RESOURCE_MISMATCH,
      error: `Bearer token audience '${payload.aud}' does not match MCP resource '${options.expectedResource}'.`,
    };
  }
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = options.clockSkewSeconds ?? 30;
  if (typeof payload.exp !== 'number' || now > payload.exp + skew) {
    return { ok: false, code: WAG_ERROR_CODES.EXPIRED, error: 'Bearer access token expired.' };
  }
  return {
    ok: true,
    payload,
    identity: {
      scheme: WAG_JWT_TYP,
      issuer: payload.wag_iss,
      subject: payload.wag_sub,
      ...(payload.wag_tenant ? { tenant: payload.wag_tenant } : {}),
      resource: payload.aud,
      assertionJti: payload.wag_jti,
      scopes: payload.scope ? payload.scope.split(/\s+/).filter(Boolean) : [],
      verifiedAt: new Date(now * 1000).toISOString(),
      ...(payload.delegation_digest ? { delegationDigest: payload.delegation_digest } : {}),
      ...(payload.receipt_digest ? { receiptDigest: payload.receipt_digest } : {}),
    },
  };
}

/**
 * Non-custodial governance guard: a verified WAG workload identity authenticates an agent
 * but can NEVER replace a human-signed `DecisionReceipt`.
 */
export function assertWagCannotReplaceHumanReceipt(
  identity: WorkloadIdentityContext | undefined,
  hasVerifiedHumanReceipt: boolean,
): { ok: true } | { ok: false; code: typeof WAG_ERROR_CODES.CANNOT_REPLACE_HUMAN_RECEIPT; error: string } {
  if (identity && !hasVerifiedHumanReceipt) {
    return {
      ok: false,
      code: WAG_ERROR_CODES.CANNOT_REPLACE_HUMAN_RECEIPT,
      error: `Verified WAG workload (${identity.issuer}#${identity.subject}) cannot replace a human-signed DecisionReceipt for guarded mutations or spend.`,
    };
  }
  return { ok: true };
}
