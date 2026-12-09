// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Signed Org Fleet Policy Distributor & Emergency Kill-Switch
 * (`@agent-os/lobby-server` — Phase 20 / AO-20C).
 *
 * Distributes Ed25519/ES256-signed `OrgFleetPolicyEnvelope` baselines across
 * enterprise workstations (`PolicyRuleSet`, allowed model providers, minimum
 * OS/Browser sandbox tier, max delegation depth, and `FLEET_EMERGENCY_HALT`).
 *
 * Security & Non-Custodial Invariants:
 *   - Workstations verify envelope signature against pinned org admin public key
 *     offline and reject tampered, expired, or version-downgraded envelopes fail-closed.
 *   - `FLEET_EMERGENCY_HALT` stops agent execution immediately on every workstation.
 *   - Non-custodial boundary: org admins can tighten guardrails and trigger halt,
 *     but CANNOT forge or sign employee `DecisionReceipt`s (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`).
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  canonicalDecisionJson,
  verifyDecisionReceipt,
  type DecisionReceipt,
  type PipelinePolicyRuleSet,
} from '@agent-os-protocol/protocol-core';

export const ORG_FLEET_POLICY_SCHEMA = 'agent-os-org-fleet-policy/v1' as const;
export const ORG_FLEET_POLICY_DOMAIN_PREFIX = 'agent-os-org-policy-v1:' as const;
export const FLEET_EMERGENCY_HALT_CODE = 'FLEET_EMERGENCY_HALT' as const;

export type MinimumSandboxTier = 'snapshot' | 'os-native' | 'os-native-strict' | 'container';

const SANDBOX_TIER_RANK: Record<MinimumSandboxTier, number> = {
  snapshot: 1,
  'os-native': 2,
  'os-native-strict': 3,
  container: 4,
};

export interface OrgFleetPolicyBody {
  schema: typeof ORG_FLEET_POLICY_SCHEMA;
  orgId: string;
  /** Strictly monotonic positive integer version (prevents replay/downgrade attacks). */
  version: number;
  issuerDid: string;
  issuedAt: string;
  expiresAt: string;
  policyRuleSet?: PipelinePolicyRuleSet;
  allowedProviders: string[];
  minimumSandboxTier: MinimumSandboxTier;
  maxDelegationDepth: number;
  emergencyHalt: {
    active: boolean;
    reason?: string;
    triggeredAt?: string;
  };
}

export interface SignedOrgFleetPolicyEnvelope extends OrgFleetPolicyBody {
  policySha256: string;
  alg: 'ed25519' | 'es256';
  publicKeyPem: string;
  signature: string;
}

export interface SignOrgFleetPolicyInput {
  body: Omit<OrgFleetPolicyBody, 'schema'>;
  privateKey: KeyObject | string;
  publicKey?: KeyObject | string;
  alg?: 'ed25519' | 'es256';
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function stripEnvelopeSignature(env: SignedOrgFleetPolicyEnvelope): OrgFleetPolicyBody {
  return {
    schema: env.schema,
    orgId: env.orgId,
    version: env.version,
    issuerDid: env.issuerDid,
    issuedAt: env.issuedAt,
    expiresAt: env.expiresAt,
    ...(env.policyRuleSet ? { policyRuleSet: env.policyRuleSet } : {}),
    allowedProviders: env.allowedProviders,
    minimumSandboxTier: env.minimumSandboxTier,
    maxDelegationDepth: env.maxDelegationDepth,
    emergencyHalt: env.emergencyHalt,
  };
}

export function computeOrgFleetPolicySha256(body: OrgFleetPolicyBody): string {
  return sha256Hex(`${ORG_FLEET_POLICY_DOMAIN_PREFIX}${canonicalDecisionJson(body)}`);
}

export function signOrgFleetPolicyEnvelope(input: SignOrgFleetPolicyInput): SignedOrgFleetPolicyEnvelope {
  const fullBody: OrgFleetPolicyBody = {
    schema: ORG_FLEET_POLICY_SCHEMA,
    ...input.body,
  };
  const alg = input.alg ?? 'ed25519';
  const priv = typeof input.privateKey === 'string' ? createPrivateKey(input.privateKey) : input.privateKey;
  const pub = input.publicKey
    ? typeof input.publicKey === 'string'
      ? createPublicKey(input.publicKey)
      : input.publicKey
    : createPublicKey(priv);
  const bytes = Buffer.from(`${ORG_FLEET_POLICY_DOMAIN_PREFIX}${canonicalDecisionJson(fullBody)}`, 'utf8');
  const signature =
    alg === 'ed25519'
      ? cryptoSign(null, bytes, priv).toString('base64url')
      : cryptoSign('sha256', bytes, { key: priv, dsaEncoding: 'ieee-p1363' }).toString('base64url');

  return {
    ...fullBody,
    policySha256: computeOrgFleetPolicySha256(fullBody),
    alg,
    publicKeyPem: pub.export({ type: 'spki', format: 'pem' }).toString(),
    signature,
  };
}

export interface VerifyOrgFleetPolicyOptions {
  expectedOrgId?: string;
  trustedIssuerPublicKeyPem?: string;
  minVersion?: number;
  nowMs?: number;
}

export type VerifyOrgFleetPolicyResult =
  | { valid: true; policy: SignedOrgFleetPolicyEnvelope }
  | {
      valid: false;
      code:
        | 'INVALID_POLICY_SCHEMA'
        | 'ORG_ID_MISMATCH'
        | 'UNTRUSTED_POLICY_ISSUER'
        | 'POLICY_ROLLBACK_REJECTED'
        | 'POLICY_EXPIRED'
        | 'POLICY_DIGEST_MISMATCH'
        | 'INVALID_POLICY_SIGNATURE';
      reason: string;
    };

/**
 * Offline cryptographic verification of a signed `OrgFleetPolicyEnvelope`.
 */
export function verifyOrgFleetPolicyEnvelope(
  envelope: SignedOrgFleetPolicyEnvelope,
  options: VerifyOrgFleetPolicyOptions = {},
): VerifyOrgFleetPolicyResult {
  if (!envelope || envelope.schema !== ORG_FLEET_POLICY_SCHEMA) {
    return { valid: false, code: 'INVALID_POLICY_SCHEMA', reason: 'Unsupported org fleet policy schema.' };
  }
  if (!Number.isInteger(envelope.version) || envelope.version < 1) {
    return { valid: false, code: 'INVALID_POLICY_SCHEMA', reason: 'Policy version must be a positive integer.' };
  }
  if (options.expectedOrgId && envelope.orgId !== options.expectedOrgId) {
    return {
      valid: false,
      code: 'ORG_ID_MISMATCH',
      reason: `Policy orgId "${envelope.orgId}" does not match expected "${options.expectedOrgId}".`,
    };
  }
  if (options.minVersion !== undefined && envelope.version < options.minVersion) {
    return {
      valid: false,
      code: 'POLICY_ROLLBACK_REJECTED',
      reason: `Policy downgrade rejected: received v${envelope.version}, minimum allowed is v${options.minVersion}.`,
    };
  }
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(Date.parse(envelope.expiresAt)) || Date.parse(envelope.expiresAt) <= nowMs) {
    return { valid: false, code: 'POLICY_EXPIRED', reason: `Org fleet policy expired at ${envelope.expiresAt}.` };
  }
  if (
    options.trustedIssuerPublicKeyPem &&
    envelope.publicKeyPem.trim() !== options.trustedIssuerPublicKeyPem.trim()
  ) {
    return {
      valid: false,
      code: 'UNTRUSTED_POLICY_ISSUER',
      reason: 'Policy signer public key does not match pinned org admin public key.',
    };
  }

  const body = stripEnvelopeSignature(envelope);
  if (envelope.policySha256 !== computeOrgFleetPolicySha256(body)) {
    return { valid: false, code: 'POLICY_DIGEST_MISMATCH', reason: 'Org fleet policy SHA-256 digest mismatch.' };
  }

  try {
    const pub = createPublicKey(options.trustedIssuerPublicKeyPem ?? envelope.publicKeyPem);
    const bytes = Buffer.from(`${ORG_FLEET_POLICY_DOMAIN_PREFIX}${canonicalDecisionJson(body)}`, 'utf8');
    const sig = Buffer.from(envelope.signature, 'base64url');
    const ok =
      envelope.alg === 'ed25519'
        ? cryptoVerify(null, bytes, pub, sig)
        : cryptoVerify('sha256', bytes, { key: pub, dsaEncoding: 'ieee-p1363' }, sig) ||
          cryptoVerify('sha256', bytes, pub, sig);
    if (!ok) {
      return { valid: false, code: 'INVALID_POLICY_SIGNATURE', reason: 'Invalid org fleet policy cryptographic signature.' };
    }
  } catch {
    return { valid: false, code: 'INVALID_POLICY_SIGNATURE', reason: 'Org fleet policy verification threw an error.' };
  }

  return { valid: true, policy: envelope };
}

/**
 * Workstation-side fleet policy enforcer that applies ONLY verified, monotonic
 * `OrgFleetPolicyEnvelope`s and enforces `FLEET_EMERGENCY_HALT`, provider allowlists,
 * minimum sandbox tiers, and non-custodial signing boundaries.
 */
export class WorkstationFleetPolicyEnforcer {
  private readonly orgId: string;
  private readonly trustedIssuerPublicKeyPem: string;
  private activePolicy?: SignedOrgFleetPolicyEnvelope;

  constructor(options: { orgId: string; trustedIssuerPublicKeyPem: string }) {
    this.orgId = options.orgId.trim();
    this.trustedIssuerPublicKeyPem = options.trustedIssuerPublicKeyPem.trim();
  }

  applySignedPolicy(
    envelope: SignedOrgFleetPolicyEnvelope,
    nowMs?: number,
  ): VerifyOrgFleetPolicyResult {
    const minVersion = this.activePolicy ? this.activePolicy.version + 1 : 1;
    const verified = verifyOrgFleetPolicyEnvelope(envelope, {
      expectedOrgId: this.orgId,
      trustedIssuerPublicKeyPem: this.trustedIssuerPublicKeyPem,
      minVersion,
      nowMs,
    });
    if (!verified.valid) return verified;
    this.activePolicy = verified.policy;
    return verified;
  }

  getActivePolicy(): SignedOrgFleetPolicyEnvelope | undefined {
    return this.activePolicy;
  }

  evaluateExecution(input: {
    provider?: string;
    sandboxTier?: MinimumSandboxTier;
    delegationDepth?: number;
  }): { allowed: true } | { allowed: false; code: string; reason: string } {
    const p = this.activePolicy;
    if (!p) return { allowed: true };

    if (p.emergencyHalt.active) {
      return {
        allowed: false,
        code: FLEET_EMERGENCY_HALT_CODE,
        reason: p.emergencyHalt.reason || 'Fleet emergency halt is active across organization.',
      };
    }

    if (
      input.provider &&
      p.allowedProviders.length > 0 &&
      !p.allowedProviders.includes('*') &&
      !p.allowedProviders.includes(input.provider)
    ) {
      return {
        allowed: false,
        code: 'ORG_PROVIDER_NOT_ALLOWED',
        reason: `Provider "${input.provider}" is not permitted by org fleet policy v${p.version}.`,
      };
    }

    if (input.sandboxTier) {
      if (SANDBOX_TIER_RANK[input.sandboxTier] < SANDBOX_TIER_RANK[p.minimumSandboxTier]) {
        return {
          allowed: false,
          code: 'ORG_SANDBOX_TIER_TOO_LOW',
          reason: `Sandbox tier "${input.sandboxTier}" is below org minimum "${p.minimumSandboxTier}".`,
        };
      }
    }

    if (typeof input.delegationDepth === 'number' && input.delegationDepth > p.maxDelegationDepth) {
      return {
        allowed: false,
        code: 'DELEGATION_DEPTH_EXCEEDED',
        reason: `Delegation depth ${input.delegationDepth} exceeds org maxDelegationDepth (${p.maxDelegationDepth}).`,
      };
    }

    return { allowed: true };
  }
}

/**
 * Proves the non-custodial invariant: an employee `DecisionReceipt` MUST be signed by
 * the employee's own pinned public key (`employeePublicKeyPem`) and NEVER by the org admin key.
 */
export function verifyNonCustodialEmployeeReceipt(params: {
  receipt: DecisionReceipt;
  expectedEmployeeDid: string;
  expectedEmployeePublicKeyPem: string;
  expectedTermsDigest: string;
}): { valid: boolean; code?: string; reason?: string } {
  if (params.receipt.payload?.decided_by !== params.expectedEmployeeDid) {
    return {
      valid: false,
      code: 'ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE',
      reason: 'DecisionReceipt decided_by does not match expected employee DID.',
    };
  }
  const res = verifyDecisionReceipt(params.receipt, {
    expectedPublicKey: params.expectedEmployeePublicKeyPem,
    expectedTermsDigest: params.expectedTermsDigest,
  });
  if (!res.valid) {
    return {
      valid: false,
      code: 'ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE',
      reason: `Receipt failed employee non-custodial key verification: ${res.reason || 'INVALID_SIGNATURE'}`,
    };
  }
  return { valid: true };
}

/**
 * Server-side Org Fleet Policy Distributor storing strictly verified, monotonic
 * `SignedOrgFleetPolicyEnvelope`s per `orgId` (Node 20 compatible, zero SQLite dependency).
 */
export class OrgPolicyDistributor {
  private readonly policies = new Map<string, SignedOrgFleetPolicyEnvelope>();
  private readonly trustedOrgKeys = new Map<string, string>();

  registerTrustedOrgKey(orgId: string, publicKeyPem: string): void {
    this.trustedOrgKeys.set(orgId.trim(), publicKeyPem.trim());
  }

  publishPolicy(envelope: SignedOrgFleetPolicyEnvelope): {
    status: number;
    ok: boolean;
    code: string;
    policy?: SignedOrgFleetPolicyEnvelope;
    error?: string;
  } {
    const orgId = envelope?.orgId?.trim() || '';
    const existing = this.policies.get(orgId);
    const trustedKey = this.trustedOrgKeys.get(orgId);
    const minVersion = existing ? existing.version + 1 : 1;

    const verified = verifyOrgFleetPolicyEnvelope(envelope, {
      expectedOrgId: orgId || undefined,
      trustedIssuerPublicKeyPem: trustedKey,
      minVersion,
    });

    if (!verified.valid) {
      const status = verified.code === 'POLICY_ROLLBACK_REJECTED' ? 409 : 403;
      return {
        status,
        ok: false,
        code: verified.code,
        error: verified.reason,
      };
    }

    this.policies.set(orgId, verified.policy);
    return {
      status: 200,
      ok: true,
      code: verified.policy.emergencyHalt.active ? FLEET_EMERGENCY_HALT_CODE : 'ORG_POLICY_PUBLISHED',
      policy: verified.policy,
    };
  }

  getLatestPolicy(orgId: string): SignedOrgFleetPolicyEnvelope | undefined {
    return this.policies.get(orgId.trim());
  }
}

export interface FleetPolicyRouteContext {
  path: string;
  url: URL;
  req: IncomingMessage;
  distributor: OrgPolicyDistributor;
  readBody: (req: IncomingMessage) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
}

/**
 * Handles `GET /api/v1/fleet/policy?orgId=...` and `PUT /api/v1/fleet/policy`.
 */
export async function handleFleetPolicyRoutes(ctx: FleetPolicyRouteContext): Promise<boolean> {
  const { path, url, req, distributor, readBody, json } = ctx;
  if (path !== '/api/v1/fleet/policy') return false;

  if (req.method === 'GET') {
    const orgId = (url.searchParams.get('orgId') || '').trim();
    if (!orgId) {
      json({ ok: false, error: 'orgId query parameter is required.' }, 400);
      return true;
    }
    const policy = distributor.getLatestPolicy(orgId);
    if (!policy) {
      json({ ok: false, code: 'ORG_POLICY_NOT_FOUND', error: `No fleet policy published for org '${orgId}'.` }, 404);
      return true;
    }
    json({ ok: true, policy });
    return true;
  }

  if (req.method === 'PUT') {
    const body = await readBody(req);
    const envelope = (body.policy ?? body) as SignedOrgFleetPolicyEnvelope;
    const res = distributor.publishPolicy(envelope);
    json(res, res.status);
    return true;
  }

  return false;
}
