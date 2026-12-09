// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Scoped Agent Delegations, Human Consent Relay, Instant Authority-Fingerprint
 * Invalidation, and x402 Buyer-Proof Bridge.
 *
 * Allows a verified human principal (via a Trust-Inherited Derived Passkey ID or
 * Concordium owner identity) to delegate narrowly scoped, short-lived authority
 * to a named agent key. Every agent action is verified against live authority state
 * so revoking a passkey/device immediately invalidates dependent grants.
 */

import {
  createHash,
  createPublicKey,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import {
  meetsTrustQuality,
  type TrustQuality,
} from './contracts.js';
import {
  DerivedPasskeyRegistry,
  type DerivedPasskeyAttestation,
  type PasskeyAlgorithm,
} from './derived-passkey.js';

export type DelegationAction =
  | 'read'
  | 'relay-consent'
  | 'withdraw-consent'
  | 'request-human-approval'
  | 'pay-x402';

export interface DelegationSpendingCap {
  asset: string;
  maxAmount: string;
}

export interface AgentDelegationGrant {
  grantId: string;
  tenant: string;
  principalId: string;
  principalType: 'derived-passkey' | 'concordium-owner';
  trustQuality: TrustQuality;
  verifiedPredicates: string[];
  agentDid: string;
  agentHolderPublicJwk: JsonWebKey;
  agentHolderAlg: PasskeyAlgorithm;
  allowedResources: string[];
  allowedActions: DelegationAction[];
  purpose: string;
  policyVersion: string;
  /** Pinned at issuance; verified live on every agent use for instant revocation. */
  accountAuthorityFingerprint: string;
  spendingCap?: DelegationSpendingCap;
  status: 'active' | 'revoked' | 'frozen';
  issuedAt: string;
  expiresAt: string;
  revokedAt?: string;
  revokedReason?: string;
}

export interface AgentActionProof {
  grantId: string;
  agentDid: string;
  resource: string;
  action: DelegationAction;
  purpose: string;
  policyVersion: string;
  nonce: string;
  requestDigest: string;
  /** Base64url signature by `agentHolderPublicJwk` over canonical action message. */
  signature: string;
}

export interface DelegationVerifyOutcome {
  authorized: boolean;
  reason?: string;
  grant?: AgentDelegationGrant;
}

export interface HumanConsentChoice {
  choiceId: string;
  tenant: string;
  controllerOrigin: string;
  principalId: string;
  purpose: string;
  policyVersion: string;
  decision: 'allow' | 'deny' | 'withdrawn';
  recordedAt: string;
  updatedAt: string;
}

export interface ConsentExecutionReceipt {
  receiptId: string;
  idempotencyKey: string;
  tenant: string;
  choiceId: string;
  grantId: string;
  /** Human who recorded the choice (strictly distinct from actorAgentDid). */
  principalId: string;
  /** Agent that relayed the choice. */
  actorAgentDid: string;
  controllerOrigin: string;
  action: DelegationAction;
  purpose: string;
  policyVersion: string;
  relayedDecision: 'allow' | 'deny' | 'withdrawn';
  executedAt: string;
}

export interface AgentDelegationManagerOptions {
  /** Optional DerivedPasskeyRegistry for live attestation & authority-fingerprint checks. */
  passkeyRegistry?: DerivedPasskeyRegistry;
  /** Optional custom live authority-fingerprint resolver (e.g. for Concordium owners). */
  resolveAuthorityFingerprint?: (principalId: string, tenant: string) => Promise<string | undefined> | string | undefined;
  /** Default grant TTL in ms (default: 1 hour, max: 24 hours). */
  defaultGrantTtlMs?: number;
  nowMs?: () => number;
}

export function canonicalAgentActionMessage(proof: Omit<AgentActionProof, 'signature'>): Buffer {
  const canonical = JSON.stringify({
    v: 1,
    grantId: proof.grantId,
    agentDid: proof.agentDid,
    resource: proof.resource,
    action: proof.action,
    purpose: proof.purpose,
    policyVersion: proof.policyVersion,
    nonce: proof.nonce,
    requestDigest: proof.requestDigest,
  });
  return Buffer.from(canonical, 'utf8');
}

export function signAgentActionProof(
  proof: Omit<AgentActionProof, 'signature'>,
  privateKey: KeyObject,
  alg: PasskeyAlgorithm,
): AgentActionProof {
  const msg = canonicalAgentActionMessage(proof);
  const sig =
    alg === 'EdDSA'
      ? cryptoSign(null, msg, privateKey)
      : cryptoSign('sha256', msg, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return { ...proof, signature: sig.toString('base64url') };
}

function verifyHolderSignature(proof: AgentActionProof, jwk: JsonWebKey, alg: PasskeyAlgorithm): boolean {
  try {
    const keyObj = createPublicKey({ key: jwk as unknown as Record<string, unknown>, format: 'jwk' });
    const msg = canonicalAgentActionMessage(proof);
    const sig = Buffer.from(proof.signature, 'base64url');
    if (alg === 'EdDSA') {
      return cryptoVerify(null, msg, keyObj, sig);
    }
    return (
      cryptoVerify('sha256', msg, { key: keyObj, dsaEncoding: 'ieee-p1363' }, sig) ||
      cryptoVerify('sha256', msg, keyObj, sig)
    );
  } catch {
    return false;
  }
}

function resourceAllowed(allowedResources: readonly string[], targetResource: string): boolean {
  return allowedResources.some((allowed) => {
    if (allowed === targetResource) return true;
    if (allowed.endsWith('*')) {
      return targetResource.startsWith(allowed.slice(0, -1));
    }
    return false;
  });
}

export class AgentDelegationManager {
  private readonly grants = new Map<string, AgentDelegationGrant>();
  private readonly usedNonces = new Set<string>();
  private readonly choices = new Map<string, HumanConsentChoice>();
  private readonly relayReceiptsByKey = new Map<string, ConsentExecutionReceipt>();
  private readonly passkeyRegistry?: DerivedPasskeyRegistry;
  private readonly resolveAuthorityFingerprint?: AgentDelegationManagerOptions['resolveAuthorityFingerprint'];
  private readonly defaultGrantTtlMs: number;
  private readonly nowMs: () => number;

  constructor(options: AgentDelegationManagerOptions = {}) {
    this.passkeyRegistry = options.passkeyRegistry;
    this.resolveAuthorityFingerprint = options.resolveAuthorityFingerprint;
    this.defaultGrantTtlMs = options.defaultGrantTtlMs ?? 3_600_000;
    this.nowMs = options.nowMs ?? Date.now;
  }

  /**
   * Issues a scoped delegation grant backed by a verified Derived Passkey Attestation
   * (enforcing minimum trust quality, default `national_authority`).
   */
  issueFromDerivedPasskey(params: {
    attestation: DerivedPasskeyAttestation;
    agentDid: string;
    agentHolderPublicJwk: JsonWebKey;
    agentHolderAlg: PasskeyAlgorithm;
    allowedResources: string[];
    allowedActions: DelegationAction[];
    purpose: string;
    policyVersion: string;
    minTrustQuality?: TrustQuality;
    spendingCap?: DelegationSpendingCap;
    ttlMs?: number;
  }): AgentDelegationGrant {
    if (!this.passkeyRegistry) {
      throw new Error('DerivedPasskeyRegistry is required to issue passkey-backed delegations');
    }
    const check = this.passkeyRegistry.verifyAttestation(params.attestation);
    if (!check.valid) {
      throw new Error(`Derived passkey attestation rejected: ${check.reason}`);
    }
    const minTrust = params.minTrustQuality ?? 'national_authority';
    if (!meetsTrustQuality(params.attestation.trustQuality, minTrust)) {
      throw new Error(
        `Insufficient trust quality (${params.attestation.trustQuality}); requires at least ${minTrust}`,
      );
    }

    return this.createGrantInternal({
      tenant: params.attestation.tenant,
      principalId: params.attestation.subjectKey,
      principalType: 'derived-passkey',
      trustQuality: params.attestation.trustQuality,
      verifiedPredicates: params.attestation.verifiedPredicates,
      accountAuthorityFingerprint: params.attestation.accountAuthorityFingerprint,
      agentDid: params.agentDid,
      agentHolderPublicJwk: params.agentHolderPublicJwk,
      agentHolderAlg: params.agentHolderAlg,
      allowedResources: params.allowedResources,
      allowedActions: params.allowedActions,
      purpose: params.purpose,
      policyVersion: params.policyVersion,
      spendingCap: params.spendingCap,
      ttlMs: params.ttlMs,
    });
  }

  /**
   * Issues a scoped delegation grant backed by a verified Concordium owner identity.
   */
  issueFromConcordiumOwner(params: {
    tenant: string;
    ownerDid: string;
    accountAuthorityFingerprint: string;
    agentDid: string;
    agentHolderPublicJwk: JsonWebKey;
    agentHolderAlg: PasskeyAlgorithm;
    allowedResources: string[];
    allowedActions: DelegationAction[];
    purpose: string;
    policyVersion: string;
    verifiedPredicates?: string[];
    spendingCap?: DelegationSpendingCap;
    ttlMs?: number;
  }): AgentDelegationGrant {
    return this.createGrantInternal({
      tenant: params.tenant,
      principalId: params.ownerDid,
      principalType: 'concordium-owner',
      trustQuality: 'national_authority',
      verifiedPredicates: params.verifiedPredicates ?? ['national_authority'],
      accountAuthorityFingerprint: params.accountAuthorityFingerprint,
      agentDid: params.agentDid,
      agentHolderPublicJwk: params.agentHolderPublicJwk,
      agentHolderAlg: params.agentHolderAlg,
      allowedResources: params.allowedResources,
      allowedActions: params.allowedActions,
      purpose: params.purpose,
      policyVersion: params.policyVersion,
      spendingCap: params.spendingCap,
      ttlMs: params.ttlMs,
    });
  }

  private createGrantInternal(params: {
    tenant: string;
    principalId: string;
    principalType: 'derived-passkey' | 'concordium-owner';
    trustQuality: TrustQuality;
    verifiedPredicates: string[];
    accountAuthorityFingerprint: string;
    agentDid: string;
    agentHolderPublicJwk: JsonWebKey;
    agentHolderAlg: PasskeyAlgorithm;
    allowedResources: string[];
    allowedActions: DelegationAction[];
    purpose: string;
    policyVersion: string;
    spendingCap?: DelegationSpendingCap;
    ttlMs?: number;
  }): AgentDelegationGrant {
    if (!params.agentDid.trim()) throw new Error('agentDid is required');
    if (params.allowedResources.length === 0) throw new Error('At least one allowedResource is required');
    if (params.allowedActions.length === 0) throw new Error('At least one allowedAction is required');
    if (!params.purpose.trim() || !params.policyVersion.trim()) {
      throw new Error('purpose and policyVersion are required');
    }

    const now = this.nowMs();
    const ttl = Math.min(86_400_000, Math.max(60_000, params.ttlMs ?? this.defaultGrantTtlMs));
    const grant: AgentDelegationGrant = {
      grantId: randomUUID(),
      tenant: params.tenant,
      principalId: params.principalId,
      principalType: params.principalType,
      trustQuality: params.trustQuality,
      verifiedPredicates: [...params.verifiedPredicates],
      agentDid: params.agentDid.trim(),
      agentHolderPublicJwk: params.agentHolderPublicJwk,
      agentHolderAlg: params.agentHolderAlg,
      allowedResources: [...params.allowedResources],
      allowedActions: [...params.allowedActions],
      purpose: params.purpose.trim(),
      policyVersion: params.policyVersion.trim(),
      accountAuthorityFingerprint: params.accountAuthorityFingerprint,
      ...(params.spendingCap ? { spendingCap: { ...params.spendingCap } } : {}),
      status: 'active',
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttl).toISOString(),
    };

    this.grants.set(grant.grantId, grant);
    return { ...grant };
  }

  getGrant(grantId: string): AgentDelegationGrant | undefined {
    const grant = this.grants.get(grantId);
    return grant ? { ...grant } : undefined;
  }

  /**
   * Evaluate a mandate reference (`grantId`) against live delegation state: active status,
   * expiry, live `accountAuthorityFingerprint`, optional allowed action, and optional
   * numeric spending cap (`amount` + `asset`). Fails closed on any violation.
   */
  async checkMandateGrant(params: {
    grantId: string;
    tenant?: string;
    action?: DelegationAction;
    amount?: string | number;
    asset?: string;
  }): Promise<{ valid: boolean; reason?: string; grant?: AgentDelegationGrant }> {
    const grant = this.grants.get(params.grantId);
    if (!grant) return { valid: false, reason: 'grant_not_found' };
    if (params.tenant && grant.tenant !== params.tenant) {
      return { valid: false, reason: 'grant_tenant_mismatch' };
    }
    if (grant.status === 'revoked') return { valid: false, reason: 'grant_revoked' };
    if (grant.status === 'frozen') return { valid: false, reason: 'grant_frozen' };
    if (this.nowMs() > Date.parse(grant.expiresAt)) {
      return { valid: false, reason: 'grant_expired' };
    }
    const liveFp = await this.liveAuthorityFingerprint(grant);
    if (!liveFp || liveFp !== grant.accountAuthorityFingerprint) {
      return { valid: false, reason: 'authority_fingerprint_rotated' };
    }
    if (params.action && !grant.allowedActions.includes(params.action)) {
      return { valid: false, reason: 'action_not_allowed' };
    }
    if (grant.spendingCap && params.amount !== undefined && params.amount !== '') {
      const requested = Number(params.amount);
      const cap = Number(grant.spendingCap.maxAmount);
      if (!Number.isFinite(requested) || requested < 0 || !Number.isFinite(cap)) {
        return { valid: false, reason: 'invalid_spending_amount' };
      }
      if (params.asset && grant.spendingCap.asset.toUpperCase() !== params.asset.trim().toUpperCase()) {
        return { valid: false, reason: 'spending_cap_asset_mismatch' };
      }
      if (requested > cap) {
        return { valid: false, reason: 'spending_cap_exceeded' };
      }
    }
    return { valid: true, grant: { ...grant } };
  }

  listGrants(principalId: string, tenant: string, offset = 0, limit = 50): {
    data: AgentDelegationGrant[];
    total: number;
    offset: number;
    limit: number;
  } {
    const all = [...this.grants.values()]
      .filter((g) => g.tenant === tenant && g.principalId === principalId)
      .map((g) => ({ ...g }));
    const clampedLimit = Math.max(1, Math.min(100, limit));
    const clampedOffset = Math.max(0, offset);
    return {
      data: all.slice(clampedOffset, clampedOffset + clampedLimit),
      total: all.length,
      offset: clampedOffset,
      limit: clampedLimit,
    };
  }

  revokeGrant(grantId: string, principalId: string, tenant: string, reason = 'owner_revoked'): boolean {
    const grant = this.grants.get(grantId);
    if (!grant || grant.tenant !== tenant || grant.principalId !== principalId) return false;
    grant.status = 'revoked';
    grant.revokedAt = new Date(this.nowMs()).toISOString();
    grant.revokedReason = reason;
    return true;
  }

  /**
   * Freezes all active grants belonging to a single principal inside a tenant
   * without affecting any other operator in the same lobby.
   */
  freezePrincipalGrants(principalId: string, tenant: string, reason = 'principal_emergency_freeze'): number {
    let count = 0;
    const nowIso = new Date(this.nowMs()).toISOString();
    for (const grant of this.grants.values()) {
      if (grant.tenant === tenant && grant.principalId === principalId && grant.status === 'active') {
        grant.status = 'frozen';
        grant.revokedAt = nowIso;
        grant.revokedReason = reason;
        count++;
      }
    }
    return count;
  }

  private async liveAuthorityFingerprint(grant: AgentDelegationGrant): Promise<string | undefined> {
    if (grant.principalType === 'derived-passkey' && this.passkeyRegistry) {
      return this.passkeyRegistry.computeAccountAuthorityFingerprint(grant.principalId, grant.tenant);
    }
    if (this.resolveAuthorityFingerprint) {
      return this.resolveAuthorityFingerprint(grant.principalId, grant.tenant);
    }
    return grant.accountAuthorityFingerprint;
  }

  /**
   * Verifies an agent action proof against grant scope, policy version, purpose,
   * holder signature, single-use nonce, AND live `accountAuthorityFingerprint`.
   */
  async verifyAgentAction(proof: AgentActionProof, tenant: string): Promise<DelegationVerifyOutcome> {
    const grant = this.grants.get(proof.grantId);
    if (!grant || grant.tenant !== tenant) {
      return { authorized: false, reason: 'grant_not_found' };
    }
    if (grant.status === 'revoked') return { authorized: false, reason: 'grant_revoked' };
    if (grant.status === 'frozen') return { authorized: false, reason: 'grant_frozen' };
    if (this.nowMs() > Date.parse(grant.expiresAt)) {
      return { authorized: false, reason: 'grant_expired' };
    }
    if (grant.agentDid !== proof.agentDid) {
      return { authorized: false, reason: 'agent_did_mismatch' };
    }
    if (!grant.allowedActions.includes(proof.action)) {
      return { authorized: false, reason: 'action_not_permitted' };
    }
    if (!resourceAllowed(grant.allowedResources, proof.resource)) {
      return { authorized: false, reason: 'resource_not_permitted' };
    }
    if (grant.purpose !== proof.purpose) {
      return { authorized: false, reason: 'purpose_mismatch' };
    }
    if (grant.policyVersion !== proof.policyVersion) {
      return { authorized: false, reason: 'policy_version_mismatch' };
    }

    // Live account-authority fingerprint check: instantly blocks actions when a passkey/device is rotated or revoked.
    const currentFp = await this.liveAuthorityFingerprint(grant);
    if (!currentFp || currentFp !== grant.accountAuthorityFingerprint) {
      return { authorized: false, reason: 'account_authority_changed' };
    }

    const nonceKey = `${tenant}:${grant.grantId}:${proof.nonce}`;
    if (!proof.nonce || this.usedNonces.has(nonceKey)) {
      return { authorized: false, reason: 'action_nonce_replayed' };
    }

    if (!verifyHolderSignature(proof, grant.agentHolderPublicJwk, grant.agentHolderAlg)) {
      return { authorized: false, reason: 'invalid_agent_holder_signature' };
    }

    this.usedNonces.add(nonceKey);
    return { authorized: true, grant: { ...grant } };
  }

  // ── Human Consent Choices & Agentic Consent Relay ───────────────────────

  recordHumanChoice(params: {
    tenant: string;
    controllerOrigin: string;
    principalId: string;
    purpose: string;
    policyVersion: string;
    decision: 'allow' | 'deny';
  }): HumanConsentChoice {
    const nowIso = new Date(this.nowMs()).toISOString();
    const choice: HumanConsentChoice = {
      choiceId: randomUUID(),
      tenant: params.tenant,
      controllerOrigin: params.controllerOrigin,
      principalId: params.principalId,
      purpose: params.purpose.trim(),
      policyVersion: params.policyVersion.trim(),
      decision: params.decision,
      recordedAt: nowIso,
      updatedAt: nowIso,
    };
    this.choices.set(choice.choiceId, choice);
    return { ...choice };
  }

  withdrawHumanChoice(choiceId: string, principalId: string, tenant: string): HumanConsentChoice | undefined {
    const choice = this.choices.get(choiceId);
    if (!choice || choice.tenant !== tenant || choice.principalId !== principalId) return undefined;
    choice.decision = 'withdrawn';
    choice.updatedAt = new Date(this.nowMs()).toISOString();
    return { ...choice };
  }

  /**
   * Relays a recorded human consent choice (or authorized withdrawal) on behalf of
   * the human principal. Enforces principal match, purpose/policy version stability,
   * live authority fingerprint, holder signature, and idempotency.
   */
  async relayConsent(params: {
    tenant: string;
    choiceId: string;
    idempotencyKey: string;
    proof: AgentActionProof;
  }): Promise<{ ok: true; receipt: ConsentExecutionReceipt; idempotentReplay: boolean } | { ok: false; reason: string }> {
    const idemKey = `${params.tenant}:${params.choiceId}:${params.idempotencyKey}`;
    const existingReceipt = this.relayReceiptsByKey.get(idemKey);
    if (existingReceipt) {
      return { ok: true, receipt: { ...existingReceipt }, idempotentReplay: true };
    }

    const choice = this.choices.get(params.choiceId);
    if (!choice || choice.tenant !== params.tenant) {
      return { ok: false, reason: 'consent_choice_not_found' };
    }

    const verification = await this.verifyAgentAction(params.proof, params.tenant);
    if (!verification.authorized || !verification.grant) {
      return { ok: false, reason: verification.reason ?? 'delegation_denied' };
    }
    const grant = verification.grant;

    // Cross-user isolation: an agent delegated by Principal A can NEVER relay Principal B's consent!
    if (choice.principalId !== grant.principalId) {
      return { ok: false, reason: 'cross_principal_consent_denied' };
    }
    if (choice.purpose !== params.proof.purpose) {
      return { ok: false, reason: 'consent_purpose_changed' };
    }
    if (choice.policyVersion !== params.proof.policyVersion) {
      return { ok: false, reason: 'consent_policy_version_changed' };
    }
    if (choice.decision === 'withdrawn' && params.proof.action !== 'withdraw-consent') {
      return { ok: false, reason: 'consent_already_withdrawn' };
    }

    const receipt: ConsentExecutionReceipt = {
      receiptId: randomUUID(),
      idempotencyKey: params.idempotencyKey,
      tenant: params.tenant,
      choiceId: choice.choiceId,
      grantId: grant.grantId,
      principalId: choice.principalId,
      actorAgentDid: grant.agentDid,
      controllerOrigin: choice.controllerOrigin,
      action: params.proof.action,
      purpose: choice.purpose,
      policyVersion: choice.policyVersion,
      relayedDecision: params.proof.action === 'withdraw-consent' ? 'withdrawn' : choice.decision,
      executedAt: new Date(this.nowMs()).toISOString(),
    };
    this.relayReceiptsByKey.set(idemKey, receipt);
    return { ok: true, receipt: { ...receipt }, idempotentReplay: false };
  }
}

// ── Bridge to x402 Counterparty Buyer-Proof Policy ────────────────────────

/**
 * Produces a `verifyBuyerZkProof` callback compatible with
 * `@agent-os-protocol/concordium-commerce`'s `createCounterpartyPolicyHook()`.
 *
 * When a paid x402 resource requests `extra.buyerProof` (e.g. `["adult", "eu"]`),
 * a buyer presenting a verified Trust-Inherited Derived Passkey Attestation satisfies
 * the check only if the attestation MAC is valid, the passkey is active, its
 * `accountAuthorityFingerprint` is current, and every required predicate was proven.
 */
export function createDerivedPasskeyBuyerVerifier(
  registry: DerivedPasskeyRegistry,
  options: { minTrustQuality?: TrustQuality } = {},
) {
  const minTrust = options.minTrustQuality ?? 'predicate_attested';
  return async (
    proof: { payer: string; predicates: string[]; presentation: unknown },
    requiredPredicates: string[],
  ): Promise<{ valid: boolean; predicates?: string[]; reason?: string }> => {
    const attestation = proof.presentation as Partial<DerivedPasskeyAttestation> | undefined;
    if (!attestation || attestation.version !== 1 || typeof attestation.mac !== 'string') {
      return { valid: false, reason: 'expected_derived_passkey_attestation' };
    }
    const check = registry.verifyAttestation(attestation as DerivedPasskeyAttestation);
    if (!check.valid) {
      return { valid: false, reason: check.reason };
    }
    if (!meetsTrustQuality(attestation.trustQuality as TrustQuality, minTrust)) {
      return { valid: false, reason: 'derived_passkey_trust_quality_insufficient' };
    }
    const proven = new Set<string>(attestation.verifiedPredicates ?? []);
    if (proven.has('age_over_18')) proven.add('adult');
    if (proven.has('eu_resident')) proven.add('eu');
    const allSatisfied = requiredPredicates.every((p) => proven.has(p));
    if (!allSatisfied) {
      return { valid: false, predicates: [...proven], reason: 'required_buyer_predicates_missing' };
    }
    return { valid: true, predicates: [...proven] };
  };
}

export function hashRequestBody(body: unknown): string {
  return createHash('sha256').update(JSON.stringify(body ?? {})).digest('hex');
}
