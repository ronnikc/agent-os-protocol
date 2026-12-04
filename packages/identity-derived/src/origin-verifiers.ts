// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Multi-Wallet Origin Verifier Registry & Single-Use Presentation Session Manager.
 *
 * Supports:
 * - Concordium IdP (`concordium-idp`) — national_authority
 * - EUDI Wallet PID (`eudi-pid`) — national_authority (OpenID4VP `dc+sd-jwt`)
 * - EU Age Attestation (`eudi-age`) — predicate_attested (never promoted to national_authority)
 * - Google Wallet mDL (`google-mdl`) — national_authority (capability-gated until verifier/sandbox enabled)
 * - Apple Wallet mDL (`apple-mdl`) — national_authority (capability-gated until reader cert/sandbox enabled)
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  assertNoPiiInVerdict,
  type OriginPresentationRequest,
  type OriginVerificationVerdict,
  type OriginWalletId,
  type TrustQuality,
  type WalletCapabilityProfile,
} from './contracts.js';
import {
  verifySdJwtVc,
  type CachedStatusListSnapshot,
  type TrustedSdJwtIssuer,
} from './sd-jwt-verifier.js';

export interface OriginPresentationSubmission {
  /** Compact SD-JWT VC, Concordium Web3 ID proof, or mdoc presentation object. */
  presentation: unknown;
}

export interface OriginAdapterOutcome {
  verified: boolean;
  verifiedPredicates: string[];
  issuerId?: string;
  issuerCountry?: string;
  statusListVersion?: string;
  /** Optional raw stable subject seed used ONLY to compute a non-reversible pairwise hash (never stored). */
  rawSubjectSeed?: string;
  reason?: string;
}

export interface OriginWalletAdapter {
  profile: WalletCapabilityProfile;
  buildProtocolRequest(req: Omit<OriginPresentationRequest, 'protocolRequest'>): Record<string, unknown>;
  verify(
    req: OriginPresentationRequest,
    submission: OriginPresentationSubmission,
    nowMs: number,
  ): Promise<OriginAdapterOutcome>;
}

const EU_MEMBER_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
  'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'EU',
]);

function evaluateClaimsToPredicates(
  claims: Record<string, unknown>,
  requested: string[],
  allowIdentityPredicate: boolean,
): string[] {
  const proven = new Set<string>();

  if (claims.age_over_18 === true || claims.age_equal_or_over_18 === true) {
    proven.add('age_over_18');
    proven.add('adult');
  }
  if (claims.age_over_21 === true || claims.age_equal_or_over_21 === true) {
    proven.add('age_over_21');
    proven.add('age_over_18');
    proven.add('adult');
  }

  const residency = String(
    claims.resident_country ?? claims.issuing_country ?? claims.nationality ?? '',
  ).toUpperCase();
  if (claims.eu_resident === true || EU_MEMBER_COUNTRIES.has(residency)) {
    proven.add('eu_resident');
    proven.add('eu');
  }

  if (allowIdentityPredicate) {
    proven.add('pid_verified');
    proven.add('national_authority');
  }

  if (requested.length === 0) return [...proven];
  return requested.filter((p) => proven.has(p));
}

/**
 * EUDI Wallet PID adapter (`dc+sd-jwt` over OpenID4VP).
 * Establishes `national_authority` trust quality when verified against pinned EU Member State
 * or sandbox/reference PID issuers. Never retains raw PII in the verdict.
 */
export function createEudiPidAdapter(config: {
  trustedIssuers: readonly TrustedSdJwtIssuer[];
  resolveStatusList?: (uri: string) => Promise<CachedStatusListSnapshot | undefined> | CachedStatusListSnapshot | undefined;
  environment?: WalletCapabilityProfile['environment'];
  enabled?: boolean;
}): OriginWalletAdapter {
  const enabled = config.enabled ?? config.trustedIssuers.length > 0;
  return {
    profile: {
      id: 'eudi-pid',
      displayName: 'EUDI Wallet (PID)',
      format: 'dc+sd-jwt',
      trustQuality: 'national_authority',
      supportedPredicates: ['pid_verified', 'national_authority', 'age_over_18', 'adult', 'eu_resident', 'eu'],
      enabled,
      ...(enabled ? {} : { gatedReason: 'No trusted EUDI PID issuers configured' }),
      environment: config.environment ?? 'sandbox',
      protocol: 'openid4vp',
    },
    buildProtocolRequest(req) {
      return {
        protocol: 'openid4vp',
        response_type: 'vp_token',
        nonce: req.nonce,
        aud: req.origin,
        dcql_query: {
          credentials: [
            {
              id: 'eudi_pid',
              format: 'dc+sd-jwt',
              meta: { vct_values: ['urn:eudi:pid:1'] },
              claims: req.requestedPredicates.map((p) => ({ path: [p] })),
            },
          ],
        },
      };
    },
    async verify(req, submission, nowMs) {
      if (typeof submission.presentation !== 'string') {
        return { verified: false, verifiedPredicates: [], reason: 'expected_compact_sd_jwt' };
      }
      const res = await verifySdJwtVc(submission.presentation, {
        trustedIssuers: config.trustedIssuers,
        expectedAudience: req.origin,
        expectedNonce: req.nonce,
        requireKeyBinding: true,
        resolveStatusList: config.resolveStatusList,
        nowMs,
      });
      if (!res.valid || !res.claims) {
        return { verified: false, verifiedPredicates: [], reason: res.reason ?? 'sd_jwt_invalid' };
      }
      const verifiedPredicates = evaluateClaimsToPredicates(res.claims, req.requestedPredicates, true);
      if (req.requestedPredicates.length > 0 && verifiedPredicates.length < req.requestedPredicates.length) {
        return { verified: false, verifiedPredicates, reason: 'requested_predicates_not_satisfied' };
      }
      return {
        verified: true,
        verifiedPredicates,
        issuerId: res.issuerId,
        issuerCountry: res.issuerCountry,
        statusListVersion: res.statusListVersion,
        rawSubjectSeed: res.holderJwkThumbprint,
      };
    },
  };
}

/**
 * EU Age Attestation adapter (`dc+sd-jwt` over OpenID4VP).
 * Strictly `predicate_attested` — proves age threshold without full identity and never promotes
 * to `national_authority`.
 */
export function createEudiAgeAdapter(config: {
  trustedIssuers: readonly TrustedSdJwtIssuer[];
  resolveStatusList?: (uri: string) => Promise<CachedStatusListSnapshot | undefined> | CachedStatusListSnapshot | undefined;
  environment?: WalletCapabilityProfile['environment'];
  enabled?: boolean;
}): OriginWalletAdapter {
  const enabled = config.enabled ?? config.trustedIssuers.length > 0;
  return {
    profile: {
      id: 'eudi-age',
      displayName: 'EU Age Verification Wallet',
      format: 'dc+sd-jwt',
      trustQuality: 'predicate_attested',
      supportedPredicates: ['age_over_18', 'adult', 'age_over_21'],
      enabled,
      ...(enabled ? {} : { gatedReason: 'No trusted EU age attestation issuers configured' }),
      environment: config.environment ?? 'sandbox',
      protocol: 'openid4vp',
    },
    buildProtocolRequest(req) {
      return {
        protocol: 'openid4vp',
        response_type: 'vp_token',
        nonce: req.nonce,
        aud: req.origin,
        dcql_query: {
          credentials: [
            {
              id: 'eu_age',
              format: 'dc+sd-jwt',
              meta: { vct_values: ['urn:eu:europa:ec:eudi:age:1'] },
              claims: [{ path: ['age_over_18'] }],
            },
          ],
        },
      };
    },
    async verify(req, submission, nowMs) {
      if (typeof submission.presentation !== 'string') {
        return { verified: false, verifiedPredicates: [], reason: 'expected_compact_sd_jwt' };
      }
      const res = await verifySdJwtVc(submission.presentation, {
        trustedIssuers: config.trustedIssuers,
        expectedAudience: req.origin,
        expectedNonce: req.nonce,
        requireKeyBinding: true,
        resolveStatusList: config.resolveStatusList,
        nowMs,
      });
      if (!res.valid || !res.claims) {
        return { verified: false, verifiedPredicates: [], reason: res.reason ?? 'sd_jwt_invalid' };
      }
      const verifiedPredicates = evaluateClaimsToPredicates(res.claims, req.requestedPredicates, false);
      if (req.requestedPredicates.length > 0 && verifiedPredicates.length < req.requestedPredicates.length) {
        return { verified: false, verifiedPredicates, reason: 'requested_predicates_not_satisfied' };
      }
      return {
        verified: true,
        verifiedPredicates,
        issuerId: res.issuerId,
        issuerCountry: res.issuerCountry,
        statusListVersion: res.statusListVersion,
      };
    },
  };
}

/**
 * Concordium IdP / Web3 ID adapter (`national_authority`).
 * Wraps Concordium's Web3 ID ZKP verifier (regulated IdP credentials issued from passports / IDs).
 */
export function createConcordiumIdpAdapter(config: {
  verifyPresentation?: (
    req: OriginPresentationRequest,
    presentation: unknown,
  ) => Promise<OriginAdapterOutcome>;
  environment?: WalletCapabilityProfile['environment'];
  enabled?: boolean;
}): OriginWalletAdapter {
  const enabled = config.enabled ?? Boolean(config.verifyPresentation);
  return {
    profile: {
      id: 'concordium-idp',
      displayName: 'Concordium ID (Regulated IdP)',
      format: 'concordium-web3id',
      trustQuality: 'national_authority',
      supportedPredicates: ['national_authority', 'age_over_18', 'adult', 'eu_resident', 'eu'],
      enabled,
      ...(enabled ? {} : { gatedReason: 'Concordium Web3 ID verifier callback not configured' }),
      environment: config.environment ?? 'testnet',
      protocol: 'concordium-web3id',
    },
    buildProtocolRequest(req) {
      return {
        protocol: 'concordium-web3id',
        challenge: req.nonce,
        origin: req.origin,
        predicates: req.requestedPredicates,
      };
    },
    async verify(req, submission) {
      if (!config.verifyPresentation) {
        return { verified: false, verifiedPredicates: [], reason: 'concordium_verifier_unconfigured' };
      }
      return config.verifyPresentation(req, submission.presentation);
    },
  };
}

/**
 * Capability-gated ISO 18013-5 mDL adapter factory for Google Wallet (`google-mdl`)
 * and Apple Wallet (`apple-mdl`). Stays disabled with a clear `gatedReason` until
 * an approved reader/verifier callback is supplied.
 */
export function createMdlWalletAdapter(config: {
  walletId: 'google-mdl' | 'apple-mdl';
  verifyMdl?: (
    req: OriginPresentationRequest,
    presentation: unknown,
  ) => Promise<OriginAdapterOutcome>;
  environment?: WalletCapabilityProfile['environment'];
  enabled?: boolean;
}): OriginWalletAdapter {
  const isGoogle = config.walletId === 'google-mdl';
  const enabled = config.enabled ?? Boolean(config.verifyMdl);
  return {
    profile: {
      id: config.walletId,
      displayName: isGoogle ? 'Google Wallet (mDL / ID Pass)' : 'Apple Wallet (mDL / Verify with Wallet)',
      format: isGoogle ? 'mso_mdoc_zk' : 'mso_mdoc',
      trustQuality: 'national_authority',
      supportedPredicates: ['national_authority', 'age_over_18', 'adult', 'eu_resident', 'eu'],
      enabled,
      ...(enabled
        ? {}
        : {
            gatedReason: isGoogle
              ? 'Google Wallet relying-party verifier not configured'
              : 'Apple Wallet reader certificate verifier not configured',
          }),
      environment: config.environment ?? 'sandbox',
      protocol: isGoogle ? 'openid4vp' : 'digital-credentials-api',
    },
    buildProtocolRequest(req) {
      return {
        protocol: isGoogle ? 'openid4vp' : 'digital-credentials-api',
        format: isGoogle ? 'mso_mdoc_zk' : 'mso_mdoc',
        nonce: req.nonce,
        origin: req.origin,
        docType: 'org.iso.18013.5.1.mDL',
        predicates: req.requestedPredicates,
      };
    },
    async verify(req, submission) {
      if (!config.verifyMdl) {
        return {
          verified: false,
          verifiedPredicates: [],
          reason: isGoogle ? 'google_mdl_verifier_unconfigured' : 'apple_mdl_verifier_unconfigured',
        };
      }
      return config.verifyMdl(req, submission.presentation);
    },
  };
}

// ── Single-Use Presentation Session Manager ───────────────────────────────

interface StoredSession {
  request: OriginPresentationRequest;
  consumed: boolean;
  verdict: OriginVerificationVerdict;
}

export interface PresentationSessionManagerOptions {
  adapters: readonly OriginWalletAdapter[];
  /** Default challenge TTL in ms (default: 5 minutes). */
  challengeTtlMs?: number;
  /** Default verified verdict TTL in ms (default: 15 minutes — window to complete Derived Passkey enrollment). */
  verdictTtlMs?: number;
  /** Server-local salt for computing non-reversible pairwise subject hashes. */
  pairwiseSalt?: string;
  nowMs?: () => number;
}

export class PresentationSessionManager {
  private readonly adapters = new Map<OriginWalletId, OriginWalletAdapter>();
  private readonly sessions = new Map<string, StoredSession>();
  private readonly challengeTtlMs: number;
  private readonly verdictTtlMs: number;
  private readonly pairwiseSalt: string;
  private readonly nowMs: () => number;

  constructor(options: PresentationSessionManagerOptions) {
    for (const adapter of options.adapters) {
      this.adapters.set(adapter.profile.id, adapter);
    }
    this.challengeTtlMs = options.challengeTtlMs ?? 300_000;
    this.verdictTtlMs = options.verdictTtlMs ?? 900_000;
    this.pairwiseSalt = options.pairwiseSalt ?? randomBytes(32).toString('hex');
    this.nowMs = options.nowMs ?? Date.now;
  }

  listCapabilities(): WalletCapabilityProfile[] {
    return [...this.adapters.values()].map((a) => ({ ...a.profile }));
  }

  createRequest(params: {
    walletId: OriginWalletId;
    origin: string;
    tenant: string;
    purpose: string;
    policyVersion: string;
    requestedPredicates?: string[];
  }): OriginPresentationRequest {
    const adapter = this.adapters.get(params.walletId);
    if (!adapter) {
      throw new Error(`Unknown origin wallet "${params.walletId}"`);
    }
    if (!adapter.profile.enabled) {
      throw new Error(adapter.profile.gatedReason ?? `Origin wallet "${params.walletId}" is currently disabled`);
    }

    const now = this.nowMs();
    const sessionId = randomUUID();
    const nonce = randomBytes(24).toString('base64url');
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + this.challengeTtlMs).toISOString();
    const requestedPredicates = (params.requestedPredicates ?? []).map((p) => p.trim()).filter(Boolean);

    const baseReq = {
      sessionId,
      walletId: params.walletId,
      origin: params.origin,
      tenant: params.tenant,
      purpose: params.purpose,
      policyVersion: params.policyVersion,
      nonce,
      requestedPredicates,
      createdAt,
      expiresAt,
    };

    const request: OriginPresentationRequest = {
      ...baseReq,
      protocolRequest: adapter.buildProtocolRequest(baseReq),
    };

    const pendingVerdict: OriginVerificationVerdict = {
      sessionId,
      status: 'pending',
      walletId: params.walletId,
      trustQuality: 'self_asserted',
      origin: params.origin,
      tenant: params.tenant,
      purpose: params.purpose,
      policyVersion: params.policyVersion,
      verifiedPredicates: [],
      expiresAt,
    };

    this.sessions.set(sessionId, { request, consumed: false, verdict: pendingVerdict });
    return request;
  }

  async submitPresentation(params: {
    sessionId: string;
    origin: string;
    tenant: string;
    presentation: unknown;
  }): Promise<OriginVerificationVerdict> {
    const entry = this.sessions.get(params.sessionId);
    if (!entry) {
      throw new Error('Presentation session not found');
    }
    if (entry.request.tenant !== params.tenant) {
      throw new Error('Presentation session tenant mismatch');
    }
    if (entry.request.origin !== params.origin) {
      throw new Error('Presentation session origin mismatch');
    }
    if (entry.consumed) {
      throw new Error('Presentation session has already been consumed (replay rejected)');
    }

    const now = this.nowMs();
    if (now > Date.parse(entry.request.expiresAt)) {
      entry.consumed = true;
      entry.verdict = {
        ...entry.verdict,
        status: 'expired',
        reason: 'challenge_expired',
      };
      return entry.verdict;
    }

    // Consume atomically before awaiting async verification so concurrent replays fail closed.
    entry.consumed = true;

    const adapter = this.adapters.get(entry.request.walletId)!;
    const outcome = await adapter.verify(entry.request, { presentation: params.presentation }, now);

    if (!outcome.verified) {
      entry.verdict = {
        ...entry.verdict,
        status: 'rejected',
        trustQuality: 'self_asserted',
        verifiedPredicates: [],
        reason: outcome.reason ?? 'verification_failed',
      };
      return entry.verdict;
    }

    const pairwiseSubjectHash = outcome.rawSubjectSeed
      ? createHash('sha256')
          .update(`${this.pairwiseSalt}|${entry.request.origin}|${entry.request.tenant}|${outcome.issuerId ?? ''}|${outcome.rawSubjectSeed}`)
          .digest('hex')
      : undefined;

    const trustQuality: TrustQuality = adapter.profile.trustQuality;
    const verifiedVerdict: OriginVerificationVerdict = {
      sessionId: entry.request.sessionId,
      status: 'verified',
      walletId: entry.request.walletId,
      trustQuality,
      origin: entry.request.origin,
      tenant: entry.request.tenant,
      purpose: entry.request.purpose,
      policyVersion: entry.request.policyVersion,
      verifiedPredicates: outcome.verifiedPredicates,
      ...(outcome.issuerId ? { issuerId: outcome.issuerId } : {}),
      ...(outcome.issuerCountry ? { issuerCountry: outcome.issuerCountry } : {}),
      ...(outcome.statusListVersion ? { statusListVersion: outcome.statusListVersion } : {}),
      ...(pairwiseSubjectHash ? { pairwiseSubjectHash } : {}),
      verifiedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.verdictTtlMs).toISOString(),
    };

    assertNoPiiInVerdict(verifiedVerdict);
    entry.verdict = verifiedVerdict;
    return verifiedVerdict;
  }

  getVerdict(sessionId: string, tenant: string): OriginVerificationVerdict | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.request.tenant !== tenant) return undefined;
    if (entry.verdict.status === 'pending' && this.nowMs() > Date.parse(entry.request.expiresAt)) {
      entry.verdict = { ...entry.verdict, status: 'expired', reason: 'challenge_expired' };
    }
    return { ...entry.verdict };
  }
}
