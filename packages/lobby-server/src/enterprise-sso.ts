// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Enterprise OIDC & SAML 2.0 SSO -> Org RBAC Bridge
 * (`@agent-os/lobby-server` — Phase 16 / AO-16C).
 *
 * Validates signed OIDC ID tokens (ES256 / RS256 / EdDSA) and signed SAML 2.0 assertion
 * envelopes from enterprise IdPs (Okta, Microsoft Entra ID, Keycloak) and maps verified
 * group claims onto 4-tier Org RBAC roles (`owner` | `approver` | `operator` | `viewer`).
 *
 * Non-custodial security invariant:
 *   SSO authenticates lobby membership and RBAC scope ONLY (`canCryptographicallySign: false`).
 *   High-risk & M-of-N approvals STILL require a verified cryptographic `DecisionReceipt`
 *   signed via Passkey, Embedded/Chrome Concordium Wallet, WalletConnect v2, or EUDI Wallet.
 */

import { createPublicKey, randomUUID, verify as cryptoVerify } from 'node:crypto';
import {
  verifyDecisionReceipt,
  type DecisionReceipt,
  type OrgMemberRole as OrgRole,
} from '@agent-os-protocol/protocol-core';

export interface EnterpriseSsoProviderConfig {
  providerId: string;
  kind: 'oidc' | 'saml';
  displayName: string;
  issuer: string;
  audience: string;
  publicKeyPem: string;
  /** Claim name holding group memberships in OIDC tokens (default: `groups`). */
  groupClaim?: string;
  /** Map of enterprise IdP group name -> Agent OS Org RBAC role. */
  roleMapping: Record<string, OrgRole>;
  /** Role assigned if no group matches, or `'deny'` to fail closed (`403 UNMAPPED_SSO_GROUP`). */
  defaultRole?: OrgRole | 'deny';
}

export interface SsoAuthenticatedSession {
  sessionId: string;
  providerId: string;
  kind: 'oidc' | 'saml';
  subject: string;
  email?: string;
  groups: string[];
  mappedOrgRole: OrgRole;
  /** Always false: SSO tokens alone can NEVER forge or replace a cryptographic DecisionReceipt. */
  canCryptographicallySign: false;
  issuedAt: string;
  expiresAt: string;
}

export type SsoVerificationResult =
  | { ok: true; session: SsoAuthenticatedSession }
  | {
      ok: false;
      status: 401 | 403;
      code:
        | 'MALFORMED_TOKEN'
        | 'INVALID_SIGNATURE'
        | 'ISSUER_MISMATCH'
        | 'AUDIENCE_MISMATCH'
        | 'TOKEN_EXPIRED'
        | 'UNMAPPED_SSO_GROUP';
      error: string;
    };

const ROLE_PRECEDENCE: Record<OrgRole, number> = {
  viewer: 1,
  operator: 2,
  approver: 3,
  owner: 4,
};

function resolveMappedOrgRole(
  groups: string[],
  config: EnterpriseSsoProviderConfig,
): OrgRole | null {
  let best: OrgRole | null = null;
  for (const g of groups) {
    const mapped = config.roleMapping[g];
    if (mapped && (!best || ROLE_PRECEDENCE[mapped] > ROLE_PRECEDENCE[best])) {
      best = mapped;
    }
  }
  if (best) return best;
  if (config.defaultRole && config.defaultRole !== 'deny') return config.defaultRole;
  return null;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Verify a signed OIDC ID Token (compact JWS: `header.payload.signature`) supporting
 * `RS256`, `ES256`, and `EdDSA`, and map verified IdP groups to an Agent OS Org RBAC role.
 */
export function verifyOidcIdToken(
  jwt: string,
  config: EnterpriseSsoProviderConfig,
  nowMs = Date.now(),
): SsoVerificationResult {
  const parts = jwt.trim().split('.');
  if (parts.length !== 3) {
    return { ok: false, status: 401, code: 'MALFORMED_TOKEN', error: 'OIDC ID token must be a 3-part JWS.' };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) {
    return { ok: false, status: 401, code: 'MALFORMED_TOKEN', error: 'Invalid base64url JSON in OIDC token.' };
  }

  const alg = String(header.alg ?? '');
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const sigBuf = Buffer.from(sigB64, 'base64url');
  const pubKey = createPublicKey(config.publicKeyPem);

  let sigOk = false;
  try {
    if (alg === 'EdDSA') {
      sigOk = cryptoVerify(null, signingInput, pubKey, sigBuf);
    } else if (alg === 'ES256') {
      sigOk = cryptoVerify('sha256', signingInput, { key: pubKey, dsaEncoding: 'ieee-p1363' }, sigBuf) ||
        cryptoVerify('sha256', signingInput, pubKey, sigBuf);
    } else if (alg === 'RS256') {
      sigOk = cryptoVerify('sha256', signingInput, pubKey, sigBuf);
    }
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return { ok: false, status: 401, code: 'INVALID_SIGNATURE', error: `OIDC signature verification failed (alg=${alg}).` };
  }

  if (payload.iss !== config.issuer) {
    return { ok: false, status: 401, code: 'ISSUER_MISMATCH', error: `OIDC issuer mismatch: ${String(payload.iss)}` };
  }
  const aud = payload.aud;
  const audMatch = Array.isArray(aud) ? aud.includes(config.audience) : aud === config.audience;
  if (!audMatch) {
    return { ok: false, status: 401, code: 'AUDIENCE_MISMATCH', error: 'OIDC audience mismatch.' };
  }
  const expSec = Number(payload.exp ?? 0);
  if (!Number.isFinite(expSec) || expSec * 1000 <= nowMs) {
    return { ok: false, status: 401, code: 'TOKEN_EXPIRED', error: 'OIDC ID token is expired.' };
  }

  const sub = typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub.trim() : '';
  if (!sub) {
    return { ok: false, status: 401, code: 'MALFORMED_TOKEN', error: 'OIDC token missing sub claim.' };
  }

  const claimKey = config.groupClaim || 'groups';
  const rawGroups = payload[claimKey];
  const groups = Array.isArray(rawGroups) ? rawGroups.map((g) => String(g).trim()).filter(Boolean) : [];
  const mappedRole = resolveMappedOrgRole(groups, config);
  if (!mappedRole) {
    return {
      ok: false,
      status: 403,
      code: 'UNMAPPED_SSO_GROUP',
      error: `No enterprise group in [${groups.join(', ')}] maps to an authorized Org RBAC role.`,
    };
  }

  return {
    ok: true,
    session: {
      sessionId: `sso_${randomUUID().slice(0, 12)}`,
      providerId: config.providerId,
      kind: 'oidc',
      subject: sub,
      ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
      groups,
      mappedOrgRole: mappedRole,
      canCryptographicallySign: false,
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expSec * 1000).toISOString(),
    },
  };
}

export interface SignedSamlAssertionEnvelope {
  issuer: string;
  audience: string;
  nameId: string;
  email?: string;
  groups: string[];
  notOnOrAfter: string;
  signatureBase64: string;
  alg: 'RS256' | 'ES256' | 'EdDSA';
}

export function canonicalSamlEnvelopePayload(env: Omit<SignedSamlAssertionEnvelope, 'signatureBase64' | 'alg'>): string {
  return JSON.stringify({
    audience: env.audience,
    email: env.email ?? null,
    groups: [...env.groups].sort(),
    issuer: env.issuer,
    nameId: env.nameId,
    notOnOrAfter: env.notOnOrAfter,
  });
}

/**
 * Verify a signed SAML 2.0 assertion envelope and map verified groups to an Org RBAC role.
 */
export function verifySamlAssertion(
  envelope: SignedSamlAssertionEnvelope,
  config: EnterpriseSsoProviderConfig,
  nowMs = Date.now(),
): SsoVerificationResult {
  if (envelope.issuer !== config.issuer) {
    return { ok: false, status: 401, code: 'ISSUER_MISMATCH', error: `SAML issuer mismatch: ${envelope.issuer}` };
  }
  if (envelope.audience !== config.audience) {
    return { ok: false, status: 401, code: 'AUDIENCE_MISMATCH', error: 'SAML audience mismatch.' };
  }
  const expMs = Date.parse(envelope.notOnOrAfter);
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return { ok: false, status: 401, code: 'TOKEN_EXPIRED', error: 'SAML assertion is expired.' };
  }

  const canonical = Buffer.from(
    canonicalSamlEnvelopePayload({
      issuer: envelope.issuer,
      audience: envelope.audience,
      nameId: envelope.nameId,
      email: envelope.email,
      groups: envelope.groups,
      notOnOrAfter: envelope.notOnOrAfter,
    }),
    'utf8',
  );
  const sigBuf = Buffer.from(envelope.signatureBase64, 'base64');
  const pubKey = createPublicKey(config.publicKeyPem);

  let sigOk = false;
  try {
    if (envelope.alg === 'EdDSA') {
      sigOk = cryptoVerify(null, canonical, pubKey, sigBuf);
    } else {
      sigOk = cryptoVerify('sha256', canonical, pubKey, sigBuf);
    }
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return { ok: false, status: 401, code: 'INVALID_SIGNATURE', error: 'SAML assertion signature verification failed.' };
  }

  const mappedRole = resolveMappedOrgRole(envelope.groups, config);
  if (!mappedRole) {
    return {
      ok: false,
      status: 403,
      code: 'UNMAPPED_SSO_GROUP',
      error: `SAML groups [${envelope.groups.join(', ')}] do not map to an authorized Org RBAC role.`,
    };
  }

  return {
    ok: true,
    session: {
      sessionId: `sso_${randomUUID().slice(0, 12)}`,
      providerId: config.providerId,
      kind: 'saml',
      subject: envelope.nameId,
      ...(envelope.email ? { email: envelope.email } : {}),
      groups: [...envelope.groups],
      mappedOrgRole: mappedRole,
      canCryptographicallySign: false,
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expMs).toISOString(),
    },
  };
}

/**
 * Non-custodial enforcement guard: an Enterprise SSO session grants lobby membership & RBAC
 * scope ONLY. Signed approvals MUST include a verified cryptographic `DecisionReceipt`.
 */
export async function assertNotBareSsoForSignedDecision(params: {
  ssoSession?: SsoAuthenticatedSession;
  decisionReceipt?: DecisionReceipt;
}): Promise<{ allowed: true } | { allowed: false; status: 403; code: 'CRYPTOGRAPHIC_RECEIPT_REQUIRED' | 'ROLE_CANNOT_SIGN'; error: string }> {
  if (params.ssoSession && params.ssoSession.mappedOrgRole !== 'owner' && params.ssoSession.mappedOrgRole !== 'approver') {
    return {
      allowed: false,
      status: 403,
      code: 'ROLE_CANNOT_SIGN',
      error: `SSO-mapped Org role '${params.ssoSession.mappedOrgRole}' cannot sign approvals.`,
    };
  }
  if (!params.decisionReceipt) {
    return {
      allowed: false,
      status: 403,
      code: 'CRYPTOGRAPHIC_RECEIPT_REQUIRED',
      error: 'Enterprise SSO session alone cannot approve signed/quorum actions; attach a verified Passkey, Concordium Wallet, or EUDI DecisionReceipt.',
    };
  }
  const check = await verifyDecisionReceipt(params.decisionReceipt);
  if (!check.valid) {
    return {
      allowed: false,
      status: 403,
      code: 'CRYPTOGRAPHIC_RECEIPT_REQUIRED',
      error: `Invalid DecisionReceipt attached to SSO approval: ${check.reason || 'verification failed'}`,
    };
  }
  return { allowed: true };
}
