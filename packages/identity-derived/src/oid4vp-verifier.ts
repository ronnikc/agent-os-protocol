// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live EUDI Wallet OpenID4VP (`dc+sd-jwt`) Presentation Verifier & Selective-Disclosure
 * Credential Bridge (`@agent-os/identity-derived` — Phase 14 / AO-14C).
 *
 * Security & Privacy Invariants:
 * - Zero Raw PID Persistence: strictly allowlists minimal-disclosure predicates
 *   (`age_over_18`, `age_over_21`, `issuing_country`, `nationality`, `org_attestation`,
 *   `professional_qualification`); requests for raw PII claims fail closed.
 * - Immediately discards raw `vp_token` and disclosed claims after evaluation, storing ONLY
 *   a non-reversible salted `pairwiseSubjectHash` + boolean/categorical `verifiedPredicates`
 *   and an `OriginVerificationVerdict` ready to anchor a Derived Passkey (`national_authority`).
 * - Enforces single-use nonce consumption (anti-replay `409 NONCE_REPLAYED`), exact audience
 *   match (`client_id`), configurable EU Trusted Issuer Registry (`EU LOTL` / sandbox), and
 *   fail-closed Status List revocation checks.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  assertNoPiiInVerdict,
  type OriginVerificationVerdict,
  type TrustQuality,
} from './contracts.js';
import {
  verifySdJwtVc,
  type CachedStatusListSnapshot,
  type TrustedSdJwtIssuer,
} from './sd-jwt-verifier.js';

export const ALLOWED_EUDI_PREDICATES = new Set<string>([
  'age_over_18',
  'age_over_21',
  'issuing_country',
  'nationality',
  'org_attestation',
  'professional_qualification',
]);

const FORBIDDEN_RAW_PII_CLAIMS = new Set<string>([
  'given_name',
  'family_name',
  'birth_date',
  'date_of_birth',
  'personal_administrative_number',
  'national_id',
  'passport_number',
  'ssn',
  'cpr',
  'resident_address',
  'address',
  'email',
  'phone_number',
  'portrait',
]);

export interface EudiOid4vpPresentationRequest {
  sessionId: string;
  state: string;
  nonce: string;
  clientId: string;
  responseUri: string;
  origin: string;
  tenant: string;
  purpose: string;
  policyVersion: string;
  requestedPredicates: string[];
  presentationDefinition: Record<string, unknown>;
  /** OpenID4VP deep-link / QR URI (`openid4vp://?...`). */
  openid4vpUri: string;
  createdAt: string;
  expiresAt: string;
}

export interface EudiPredicateAttestation {
  sessionId: string;
  status: 'verified';
  issuerId: string;
  issuerCountry?: string;
  vct?: string;
  trustQuality: TrustQuality;
  verifiedPredicates: string[];
  statusListVersion?: string;
  pairwiseSubjectHash: string;
  verifiedAt: string;
  expiresAt: string;
  /** Zero-PII verdict compatible with `DerivedPasskeyRegistry.beginEnrollment({ originVerdict })`. */
  originVerdict: OriginVerificationVerdict;
}

interface InternalOid4vpSession {
  request: EudiOid4vpPresentationRequest;
  consumed: boolean;
  status: 'pending' | 'verified' | 'rejected' | 'expired';
  attestation?: EudiPredicateAttestation;
  rejectionReason?: string;
}

export interface EudiOid4vpVerifierOptions {
  clientId: string;
  responseUri: string;
  trustedIssuers?: TrustedSdJwtIssuer[];
  /** Live/cached Status List resolver. */
  resolveStatusList?: (uri: string) => Promise<CachedStatusListSnapshot | undefined> | CachedStatusListSnapshot | undefined;
  /** When true (default), unreachable or missing status list endpoints fail closed. */
  strictRevocation?: boolean;
  /** Request session TTL in ms (default: 5 minutes). */
  sessionTtlMs?: number;
  /** Attestation validity TTL in ms (default: 15 minutes). */
  attestationTtlMs?: number;
  /** Secret salt for non-reversible pairwise subject hash derivation. */
  pairwiseSalt?: string;
  nowMs?: () => number;
}

export type EudiOid4vpRequestResult =
  | { ok: true; request: EudiOid4vpPresentationRequest }
  | { ok: false; status: number; code: string; error: string };

export type EudiOid4vpCallbackResult =
  | { ok: true; attestation: EudiPredicateAttestation }
  | { ok: false; status: number; code: string; error: string };

export class EudiOid4vpVerifier {
  private readonly clientId: string;
  private readonly responseUri: string;
  private readonly trustedIssuers: TrustedSdJwtIssuer[];
  private readonly resolveStatusList?: EudiOid4vpVerifierOptions['resolveStatusList'];
  private readonly strictRevocation: boolean;
  private readonly sessionTtlMs: number;
  private readonly attestationTtlMs: number;
  private readonly pairwiseSalt: string;
  private readonly nowMsFn: () => number;

  private readonly sessions = new Map<string, InternalOid4vpSession>();
  private readonly sessionIdByState = new Map<string, string>();

  constructor(options: EudiOid4vpVerifierOptions) {
    this.clientId = options.clientId.trim();
    this.responseUri = options.responseUri.trim();
    this.trustedIssuers = [...(options.trustedIssuers ?? [])];
    this.resolveStatusList = options.resolveStatusList;
    this.strictRevocation = options.strictRevocation !== false;
    this.sessionTtlMs = Math.max(10_000, Math.min(30 * 60_000, options.sessionTtlMs ?? 5 * 60_000));
    this.attestationTtlMs = Math.max(30_000, Math.min(24 * 60 * 60_000, options.attestationTtlMs ?? 15 * 60_000));
    this.pairwiseSalt = options.pairwiseSalt || randomBytes(32).toString('hex');
    this.nowMsFn = options.nowMs ?? (() => Date.now());
  }

  /** Register or update a trusted EU LOTL / sandbox issuer in the verifier's trust list. */
  registerTrustedIssuer(issuer: TrustedSdJwtIssuer): void {
    const idx = this.trustedIssuers.findIndex((i) => i.issuerId === issuer.issuerId);
    if (idx >= 0) this.trustedIssuers[idx] = issuer;
    else this.trustedIssuers.push(issuer);
  }

  listTrustedIssuers(): ReadonlyArray<Pick<TrustedSdJwtIssuer, 'issuerId' | 'country' | 'allowedVcts'>> {
    return this.trustedIssuers.map((i) => ({
      issuerId: i.issuerId,
      ...(i.country ? { country: i.country } : {}),
      ...(i.allowedVcts ? { allowedVcts: [...i.allowedVcts] } : {}),
    }));
  }

  /**
   * Create a single-use, nonce-bound OpenID4VP (`dc+sd-jwt`) presentation request.
   * Rejects requests asking for raw national ID PII claims fail-closed.
   */
  createPresentationRequest(input: {
    origin?: string;
    tenant?: string;
    purpose?: string;
    policyVersion?: string;
    requestedPredicates?: string[];
    nowMs?: number;
  } = {}): EudiOid4vpRequestResult {
    const rawPredicates =
      Array.isArray(input.requestedPredicates) && input.requestedPredicates.length > 0
        ? input.requestedPredicates.map((p) => String(p).trim()).filter(Boolean)
        : ['age_over_18', 'issuing_country'];

    for (const pred of rawPredicates) {
      const lower = pred.toLowerCase();
      if (FORBIDDEN_RAW_PII_CLAIMS.has(lower) || !ALLOWED_EUDI_PREDICATES.has(lower)) {
        return {
          ok: false,
          status: 400,
          code: 'RAW_PII_REQUEST_FORBIDDEN',
          error:
            `Claim "${pred}" is forbidden by Agent OS minimal-disclosure EUDI policy. ` +
            `Allowed predicates: ${[...ALLOWED_EUDI_PREDICATES].join(', ')}.`,
        };
      }
    }

    const nowMs = input.nowMs ?? this.nowMsFn();
    const sessionId = `eudi_${randomUUID()}`;
    const state = randomBytes(16).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const origin = (input.origin?.trim() || new URL(this.responseUri).origin);
    const tenant = input.tenant?.trim() || 'default';
    const purpose = input.purpose?.trim() || 'eudi-human-verification';
    const policyVersion = input.policyVersion?.trim() || '2026-01';

    const presentationDefinition = {
      id: `agent-os-eudi-pd-${sessionId}`,
      input_descriptors: [
        {
          id: 'eudi_minimal_sd_jwt',
          format: {
            'dc+sd-jwt': {
              'sd-jwt_alg_values': ['ES256', 'EdDSA'],
              'kb-jwt_alg_values': ['ES256', 'EdDSA'],
            },
          },
          constraints: {
            limit_disclosure: 'required',
            fields: rawPredicates.map((pred) => ({
              path: [`$.${pred}`],
            })),
          },
        },
      ],
    };

    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'vp_token',
      response_mode: 'direct_post',
      response_uri: this.responseUri,
      nonce,
      state,
      presentation_definition: JSON.stringify(presentationDefinition),
    });
    const openid4vpUri = `openid4vp://?${params.toString()}`;

    const request: EudiOid4vpPresentationRequest = {
      sessionId,
      state,
      nonce,
      clientId: this.clientId,
      responseUri: this.responseUri,
      origin,
      tenant,
      purpose,
      policyVersion,
      requestedPredicates: [...new Set(rawPredicates.map((p) => p.toLowerCase()))],
      presentationDefinition,
      openid4vpUri,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.sessionTtlMs).toISOString(),
    };

    this.sessions.set(sessionId, {
      request,
      consumed: false,
      status: 'pending',
    });
    this.sessionIdByState.set(state, sessionId);

    return { ok: true, request: structuredClone(request) };
  }

  /**
   * Verify an OpenID4VP `direct_post` callback (`vp_token` in `dc+sd-jwt` format with KB-JWT).
   * Atomically consumes the single-use nonce, validates issuer trust & status list revocation,
   * evaluates minimal predicates, and IMMEDIATELY discards raw `vp_token` / PII claims.
   */
  async verifyCallback(input: {
    sessionId?: string;
    state?: string;
    vp_token: string;
    nowMs?: number;
  }): Promise<EudiOid4vpCallbackResult> {
    const resolvedId =
      input.sessionId?.trim() ||
      (input.state?.trim() ? this.sessionIdByState.get(input.state.trim()) : undefined);
    if (!resolvedId) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: 'OpenID4VP session not found.' };
    }

    const session = this.sessions.get(resolvedId);
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: 'OpenID4VP session not found.' };
    }

    const nowMs = input.nowMs ?? this.nowMsFn();
    if (Date.parse(session.request.expiresAt) <= nowMs) {
      session.status = 'expired';
      return { ok: false, status: 410, code: 'SESSION_EXPIRED', error: 'OpenID4VP presentation request has expired.' };
    }

    // Single-use nonce enforcement: fail closed on replay BEFORE verifying signature
    if (session.consumed) {
      return {
        ok: false,
        status: 409,
        code: 'NONCE_REPLAYED',
        error: 'OpenID4VP nonce has already been consumed; replay rejected.',
      };
    }
    session.consumed = true;

    const vpToken = typeof input.vp_token === 'string' ? input.vp_token.trim() : '';
    if (!vpToken) {
      session.status = 'rejected';
      session.rejectionReason = 'MISSING_VP_TOKEN';
      return { ok: false, status: 400, code: 'MISSING_VP_TOKEN', error: 'vp_token is required.' };
    }

    const verified = await verifySdJwtVc(vpToken, {
      trustedIssuers: this.trustedIssuers,
      expectedAudience: this.clientId,
      expectedNonce: session.request.nonce,
      requireKeyBinding: true,
      resolveStatusList: this.resolveStatusList
        ? async (uri) => {
            try {
              return await this.resolveStatusList!(uri);
            } catch {
              return undefined;
            }
          }
        : undefined,
      nowMs,
    });

    if (!verified.valid) {
      session.status = 'rejected';
      const mapped = mapSdJwtFailure(verified.reason ?? 'verification_failed', this.strictRevocation);
      session.rejectionReason = mapped.code;
      return { ok: false, status: mapped.status, code: mapped.code, error: mapped.error };
    }

    // Evaluate strictly minimal predicates from transient in-memory claims, then discard claims
    const claims = verified.claims ?? {};
    const verifiedPredicates: string[] = [];
    for (const pred of session.request.requestedPredicates) {
      const val = claims[pred];
      if (pred === 'age_over_18' || pred === 'age_over_21') {
        if (val !== true) {
          session.status = 'rejected';
          session.rejectionReason = `PREDICATE_NOT_SATISFIED:${pred}`;
          return {
            ok: false,
            status: 403,
            code: 'PREDICATE_NOT_SATISFIED',
            error: `Required EUDI predicate "${pred}" was not satisfied.`,
          };
        }
        verifiedPredicates.push(pred);
      } else if (pred === 'issuing_country' || pred === 'nationality') {
        const code = typeof val === 'string' && /^[A-Z]{2}$/i.test(val.trim()) ? val.trim().toUpperCase() : '';
        if (!code) {
          session.status = 'rejected';
          session.rejectionReason = `PREDICATE_NOT_SATISFIED:${pred}`;
          return {
            ok: false,
            status: 403,
            code: 'PREDICATE_NOT_SATISFIED',
            error: `Required EUDI predicate "${pred}" must be an ISO 3166-1 alpha-2 country code.`,
          };
        }
        verifiedPredicates.push(`${pred}:${code}`);
      } else if (pred === 'org_attestation' || pred === 'professional_qualification') {
        if (val === true || (typeof val === 'string' && val.trim().length > 0)) {
          verifiedPredicates.push(pred);
        } else {
          session.status = 'rejected';
          session.rejectionReason = `PREDICATE_NOT_SATISFIED:${pred}`;
          return {
            ok: false,
            status: 403,
            code: 'PREDICATE_NOT_SATISFIED',
            error: `Required EUDI predicate "${pred}" was not satisfied.`,
          };
        }
      }
    }

    const isAgeOnlyVct = verified.vct === 'urn:eu:europa:ec:eudi:age:1';
    const trustQuality: TrustQuality = isAgeOnlyVct ? 'predicate_attested' : 'national_authority';
    const walletId = isAgeOnlyVct ? 'eudi-age' : 'eudi-pid';

    // Non-reversible salted pairwise hash derived from holder key thumbprint + (origin, tenant, issuer)
    const holderSeed = verified.holderJwkThumbprint || randomUUID();
    const pairwiseSubjectHash = createHash('sha256')
      .update(
        `eudi-oid4vp-pairwise-v1:${this.pairwiseSalt}:${session.request.origin}:${session.request.tenant}:${verified.issuerId}:${holderSeed}`,
        'utf8',
      )
      .digest('hex');

    const verifiedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.attestationTtlMs).toISOString();

    const originVerdict: OriginVerificationVerdict = {
      sessionId: session.request.sessionId,
      status: 'verified',
      walletId,
      trustQuality,
      origin: session.request.origin,
      tenant: session.request.tenant,
      purpose: session.request.purpose,
      policyVersion: session.request.policyVersion,
      verifiedPredicates,
      issuerId: verified.issuerId,
      ...(verified.issuerCountry ? { issuerCountry: verified.issuerCountry } : {}),
      ...(verified.statusListVersion ? { statusListVersion: verified.statusListVersion } : {}),
      pairwiseSubjectHash,
      verifiedAt,
      expiresAt,
    };

    // Defense-in-depth invariant: guarantee zero raw PII leaked into verdict
    assertNoPiiInVerdict(originVerdict);

    const attestation: EudiPredicateAttestation = {
      sessionId: session.request.sessionId,
      status: 'verified',
      issuerId: verified.issuerId!,
      ...(verified.issuerCountry ? { issuerCountry: verified.issuerCountry } : {}),
      ...(verified.vct ? { vct: verified.vct } : {}),
      trustQuality,
      verifiedPredicates,
      ...(verified.statusListVersion ? { statusListVersion: verified.statusListVersion } : {}),
      pairwiseSubjectHash,
      verifiedAt,
      expiresAt,
      originVerdict,
    };

    session.status = 'verified';
    session.attestation = attestation;
    return { ok: true, attestation: structuredClone(attestation) };
  }

  getSessionStatus(sessionId: string): {
    found: boolean;
    status?: 'pending' | 'verified' | 'rejected' | 'expired';
    attestation?: EudiPredicateAttestation;
    rejectionReason?: string;
    expiresAt?: string;
  } {
    const session = this.sessions.get(sessionId);
    if (!session) return { found: false };
    if (session.status === 'pending' && Date.parse(session.request.expiresAt) <= this.nowMsFn()) {
      session.status = 'expired';
    }
    return {
      found: true,
      status: session.status,
      expiresAt: session.request.expiresAt,
      ...(session.attestation ? { attestation: structuredClone(session.attestation) } : {}),
      ...(session.rejectionReason ? { rejectionReason: session.rejectionReason } : {}),
    };
  }

  getVerifiedOriginVerdict(sessionId: string): OriginVerificationVerdict | undefined {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'verified' || !session.attestation) return undefined;
    return structuredClone(session.attestation.originVerdict);
  }
}

function mapSdJwtFailure(
  reason: string,
  strictRevocation: boolean,
): { status: number; code: string; error: string } {
  switch (reason) {
    case 'untrusted_issuer':
      return { status: 403, code: 'UNTRUSTED_ISSUER', error: 'Credential issuer is not in the Trusted Issuer Registry (EU LOTL).' };
    case 'credential_revoked':
      return { status: 403, code: 'CREDENTIAL_REVOKED', error: 'Credential is revoked in the issuer Status List.' };
    case 'status_list_unavailable':
    case 'status_list_stale':
    case 'status_list_resolver_unconfigured':
      return {
        status: 403,
        code: 'STATUS_LIST_UNAVAILABLE',
        error: strictRevocation
          ? `Status List verification failed closed (${reason}).`
          : `Status List check failed (${reason}).`,
      };
    case 'kb_jwt_nonce_mismatch':
    case 'kb_jwt_aud_mismatch':
    case 'kb_jwt_required':
    case 'invalid_kb_jwt_signature':
      return { status: 403, code: 'HOLDER_BINDING_FAILED', error: `Holder KB-JWT binding failed (${reason}).` };
    case 'credential_expired':
      return { status: 403, code: 'CREDENTIAL_EXPIRED', error: 'EUDI credential has expired.' };
    default:
      return { status: 403, code: 'EUDI_VERIFICATION_FAILED', error: `SD-JWT verification failed: ${reason}` };
  }
}
