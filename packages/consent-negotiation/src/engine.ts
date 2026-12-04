// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Phase 4 Sprint 4.1.0 — Compliant Agentic Consent Negotiation Engine,
// Bilateral Cryptographic Agreement Receipts, and Revocation Signal Outbox.

import crypto from 'node:crypto';
import {
  CONSENT_NEGOTIATION_PROTOCOL_VERSION,
  IEEE_7012_STANDARD_TERMS,
  canonicalJson,
  evaluateGpcPrecedence,
  hasActiveUsOptOut,
  isGpcActive,
  validateDisclosureManifest,
  validatePreferenceProfile,
  type CoarseInterestCategory,
  type ConsentPurposeCategory,
  type DisclosureManifest,
  type DisclosurePurpose,
  type Ieee7012AgreementId,
  type PortablePreferenceProfile,
  type PrivacyRegime,
} from './contracts.js';

export type NegotiationOutcomeKind =
  | 'auto-reject'
  | 'auto-opt-out'
  | 'bounded-auto-accept'
  | 'escalate-to-human';

export type PurposeDecisionStatus = 'allow' | 'deny' | 'opt-out' | 'pending-human-approval';

export interface PurposeNegotiationResult {
  purpose: ConsentPurposeCategory;
  decision: PurposeDecisionStatus;
  reasonCode: string;
}

export interface EscalationDetail {
  purpose?: ConsentPurposeCategory;
  code: string;
  message: string;
}

export interface NegotiationEvaluationResult {
  outcome: NegotiationOutcomeKind;
  regime: PrivacyRegime;
  gpcActive: boolean;
  usOptOutActive: boolean;
  matchedIeee7012Term: Ieee7012AgreementId | null;
  disclosureHash: string;
  policyVersion: string;
  purposeDecisions: PurposeNegotiationResult[];
  sharedCoarseInterests: CoarseInterestCategory[];
  escalations: EscalationDetail[];
  requiresHumanApproval: boolean;
}

export interface BilateralAgreementPayload {
  receiptId: string;
  protocolVersion: string;
  principalId: string;
  agentDid?: string;
  actorType: 'human' | 'delegated-agent';
  controllerOrigin: string;
  controllerName: string;
  policyVersion: string;
  disclosureHash: string;
  regime: PrivacyRegime;
  outcome: NegotiationOutcomeKind;
  agreedIeee7012Term: Ieee7012AgreementId | null;
  gpcActive: boolean;
  usOptOutActive: boolean;
  purposeDecisions: PurposeNegotiationResult[];
  sharedCoarseInterests: CoarseInterestCategory[];
  issuedAt: number;
  expiresAt: number;
}

export interface BilateralAgreementReceipt {
  payload: BilateralAgreementPayload;
  userOrAgentSignature: string;
  userOrAgentPublicKeyPem: string;
  siteCmpSignature: string;
  siteCmpPublicKeyPem: string;
}

export interface RevocationSignal {
  revocationId: string;
  receiptId: string;
  principalId: string;
  controllerOrigin: string;
  disclosureHash: string;
  actorType: 'human' | 'delegated-agent';
  reason: string;
  revokedAt: number;
}

export interface RevocationOutboxAdapter {
  dispatch(signal: RevocationSignal): void | Promise<void>;
}

function hasThirdPartyRecipients(purpose: DisclosurePurpose): boolean {
  return purpose.namedRecipients.some(
    (r) => r.role === 'third-party-recipient' || r.role === 'joint-controller'
  );
}

function satisfiesIeee7012PurposeRule(termId: Ieee7012AgreementId, purpose: DisclosurePurpose): boolean {
  const def = IEEE_7012_STANDARD_TERMS[termId];
  if (!def.allowsThirdPartyRecipients && hasThirdPartyRecipients(purpose)) {
    return false;
  }
  if (!def.allowsCrossSiteTracking && purpose.involvesCrossSiteTracking) {
    return false;
  }
  if (!def.allowsSaleOrSharing && purpose.involvesSaleOrSharing) {
    return false;
  }
  if (termId === 'IEEE-7012:SD-BASE' || termId === 'IEEE-7012:NO-TRACKING-PAY') {
    return purpose.id === 'strictly-necessary';
  }
  if (termId === 'IEEE-7012:FIRST-PARTY-ONLY') {
    return purpose.id === 'strictly-necessary' || purpose.id === 'first-party-analytics';
  }
  if (termId === 'IEEE-7012:INTENT-PERSONALIZATION') {
    return (
      purpose.id === 'strictly-necessary' ||
      purpose.id === 'first-party-analytics' ||
      purpose.id === 'personalization'
    );
  }
  return false;
}

/**
 * Deterministic legal-compliance negotiation evaluator.
 * - Fails closed on any invalid ePD 5(3) Disclosure Manifest or invalid preference profile.
 * - Honors reject-all, Sec-GPC: 1, and CCPA/CPRA opt-outs automatically without silent override.
 * - Allows bounded-auto-accept ONLY when ePD 5(3) specificity holds AND either a mutually
 *   accepted IEEE 7012 agreement or explicit user purpose bounds are strictly satisfied.
 * - Escalates any broadened scope, unlisted third-party vendor, or missing disclosure to the human.
 */
export function evaluateConsentNegotiation(params: {
  manifest: DisclosureManifest;
  profile: PortablePreferenceProfile;
  regime?: PrivacyRegime;
  explicitHumanSiteOverride?: boolean;
}): NegotiationEvaluationResult {
  const regime = params.regime ?? params.profile.defaultRegime;
  const gpcActive = isGpcActive(params.profile.gpc);
  const usOptOutActive = hasActiveUsOptOut(params.profile.gpc, params.profile.usOptOut);

  const manifestCheck = validateDisclosureManifest(params.manifest);
  if (!manifestCheck.valid) {
    return {
      outcome: 'escalate-to-human',
      regime,
      gpcActive,
      usOptOutActive,
      matchedIeee7012Term: null,
      disclosureHash: params.manifest.disclosureHash,
      policyVersion: params.manifest.policyVersion,
      purposeDecisions: params.manifest.purposes.map((p) => ({
        purpose: p.id,
        decision: p.id === 'strictly-necessary' ? 'allow' : 'pending-human-approval',
        reasonCode: p.id === 'strictly-necessary' ? 'STRICTLY_NECESSARY' : 'INVALID_DISCLOSURE_MANIFEST',
      })),
      sharedCoarseInterests: [],
      escalations: manifestCheck.issues.map((i) => ({
        code: i.code,
        message: i.message,
      })),
      requiresHumanApproval: true,
    };
  }

  const profileCheck = validatePreferenceProfile(params.profile);
  if (!profileCheck.valid) {
    return {
      outcome: 'escalate-to-human',
      regime,
      gpcActive,
      usOptOutActive,
      matchedIeee7012Term: null,
      disclosureHash: params.manifest.disclosureHash,
      policyVersion: params.manifest.policyVersion,
      purposeDecisions: params.manifest.purposes.map((p) => ({
        purpose: p.id,
        decision: p.id === 'strictly-necessary' ? 'allow' : 'pending-human-approval',
        reasonCode: 'INVALID_PREFERENCE_PROFILE',
      })),
      sharedCoarseInterests: [],
      escalations: profileCheck.issues.map((i) => ({
        code: i.code,
        message: i.message,
      })),
      requiresHumanApproval: true,
    };
  }

  // Case 1: Global reject-all executes immediately with zero human friction.
  if (params.profile.defaultAction === 'reject-all') {
    return {
      outcome: 'auto-reject',
      regime,
      gpcActive,
      usOptOutActive,
      matchedIeee7012Term: params.manifest.supportedIeee7012Terms.includes('IEEE-7012:SD-BASE')
        ? 'IEEE-7012:SD-BASE'
        : null,
      disclosureHash: params.manifest.disclosureHash,
      policyVersion: params.manifest.policyVersion,
      purposeDecisions: params.manifest.purposes.map((p) => ({
        purpose: p.id,
        decision: p.id === 'strictly-necessary' ? 'allow' : 'deny',
        reasonCode: p.id === 'strictly-necessary' ? 'STRICTLY_NECESSARY' : 'USER_DEFAULT_REJECT_ALL',
      })),
      sharedCoarseInterests: [],
      escalations: [],
      requiresHumanApproval: false,
    };
  }

  // Find mutually accepted IEEE 7012 standard agreement (prefer richest mutually supported term).
  let matchedTerm: Ieee7012AgreementId | null = null;
  for (const termId of [...params.profile.ieee7012AcceptedTerms].reverse()) {
    if (params.manifest.supportedIeee7012Terms.includes(termId)) {
      matchedTerm = termId;
      break;
    }
  }

  const purposeDecisions: PurposeNegotiationResult[] = [];
  const escalations: EscalationDetail[] = [];
  let anyOptOut = false;
  let anyNonEssentialAllow = false;

  for (const purpose of params.manifest.purposes) {
    if (purpose.id === 'strictly-necessary') {
      purposeDecisions.push({
        purpose: purpose.id,
        decision: 'allow',
        reasonCode: 'STRICTLY_NECESSARY',
      });
      continue;
    }

    // Hard GPC / CCPA opt-out precedence check comes FIRST.
    const gpcCheck = evaluateGpcPrecedence({
      gpc: params.profile.gpc,
      usOptOut: params.profile.usOptOut,
      purpose,
      explicitHumanSiteOverride: params.explicitHumanSiteOverride,
    });
    if (gpcCheck.blockedByOptOut) {
      anyOptOut = true;
      purposeDecisions.push({
        purpose: purpose.id,
        decision: 'opt-out',
        reasonCode: gpcCheck.reason ?? 'GPC_OPT_OUT',
      });
      continue;
    }

    const bound = params.profile.purposeBounds[purpose.id];
    if (bound?.mode === 'auto-reject') {
      purposeDecisions.push({
        purpose: purpose.id,
        decision: 'deny',
        reasonCode: 'USER_BOUND_AUTO_REJECT',
      });
      continue;
    }

    // Check IEEE 7012 match (must strictly honor zero-third-party/no-cross-site-tracking invariants).
    if (matchedTerm && satisfiesIeee7012PurposeRule(matchedTerm, purpose)) {
      const boundRetentionOk = !bound || purpose.retentionDays <= bound.maxRetentionDays;
      if (boundRetentionOk) {
        anyNonEssentialAllow = true;
        purposeDecisions.push({
          purpose: purpose.id,
          decision: 'allow',
          reasonCode: `IEEE7012_MATCH:${matchedTerm}`,
        });
        continue;
      }
      escalations.push({
        purpose: purpose.id,
        code: 'RETENTION_EXCEEDS_USER_BOUND',
        message: `Purpose '${purpose.id}' retention (${purpose.retentionDays}d) exceeds user max (${bound?.maxRetentionDays}d).`,
      });
      purposeDecisions.push({
        purpose: purpose.id,
        decision: 'pending-human-approval',
        reasonCode: 'RETENTION_EXCEEDS_USER_BOUND',
      });
      continue;
    }

    // Check explicit bounded-auto-accept rule for this purpose.
    if (bound?.mode === 'bounded-auto-accept') {
      const originAllowed =
        !bound.allowedControllerOrigins ||
        bound.allowedControllerOrigins.length === 0 ||
        bound.allowedControllerOrigins.includes(params.manifest.controllerOrigin);
      const retentionAllowed = purpose.retentionDays <= bound.maxRetentionDays;
      const thirdPartyAllowed =
        bound.allowThirdPartyRecipients || !hasThirdPartyRecipients(purpose);
      const recipientsAllowed = purpose.namedRecipients.every(
        (r) => r.role === 'controller' || bound.allowedRecipientIds.includes(r.id)
      );

      if (originAllowed && retentionAllowed && thirdPartyAllowed && recipientsAllowed) {
        anyNonEssentialAllow = true;
        purposeDecisions.push({
          purpose: purpose.id,
          decision: 'allow',
          reasonCode: 'USER_BOUND_EXACT_MATCH',
        });
        continue;
      }

      const reasonCode = !thirdPartyAllowed || !recipientsAllowed
        ? 'UNLISTED_OR_DISALLOWED_RECIPIENT'
        : !retentionAllowed
          ? 'RETENTION_EXCEEDS_USER_BOUND'
          : 'CONTROLLER_ORIGIN_NOT_ALLOWLISTED';
      escalations.push({
        purpose: purpose.id,
        code: reasonCode,
        message: `Purpose '${purpose.id}' exceeded pre-authorized user bounds (${reasonCode}); human approval required.`,
      });
      purposeDecisions.push({
        purpose: purpose.id,
        decision: 'pending-human-approval',
        reasonCode,
      });
      continue;
    }

    // US opt-out regime for non-sale, non-blocked purposes without opt-in requirement still checks user policy,
    // while EU opt-in regime MUST fail closed to human approval.
    if (regime === 'us-opt-out' && purpose.legalBasis === 'opt-out-permitted' && !usOptOutActive) {
      anyNonEssentialAllow = true;
      purposeDecisions.push({
        purpose: purpose.id,
        decision: 'allow',
        reasonCode: 'US_OPT_OUT_REGIME_NO_OPT_OUT_ACTIVE',
      });
      continue;
    }

    escalations.push({
      purpose: purpose.id,
      code: 'EPD53_EXPLICIT_HUMAN_APPROVAL_REQUIRED',
      message: `Purpose '${purpose.id}' is not covered by an accepted IEEE 7012 term or explicit user bound.`,
    });
    purposeDecisions.push({
      purpose: purpose.id,
      decision: 'pending-human-approval',
      reasonCode: 'EPD53_EXPLICIT_HUMAN_APPROVAL_REQUIRED',
    });
  }

  const requiresHumanApproval = escalations.length > 0;
  let outcome: NegotiationOutcomeKind;
  if (requiresHumanApproval) {
    outcome = 'escalate-to-human';
  } else if (anyNonEssentialAllow) {
    outcome = 'bounded-auto-accept';
  } else if (anyOptOut) {
    outcome = 'auto-opt-out';
  } else {
    outcome = 'auto-reject';
  }

  // Share coarse interests ONLY when personalization is allowed AND the site has no cross-site tracking commitment breach.
  const personalizationAllowed = purposeDecisions.some(
    (d) => d.purpose === 'personalization' && d.decision === 'allow'
  );
  const noTrackingCommitted =
    matchedTerm !== null && IEEE_7012_STANDARD_TERMS[matchedTerm].allowsCoarseInterestPersonalization &&
    !params.manifest.purposes.some((p) => p.involvesCrossSiteTracking || p.involvesSaleOrSharing);

  const sharedCoarseInterests =
    !requiresHumanApproval &&
    personalizationAllowed &&
    (!params.profile.shareCoarseInterestsOnlyWithNoTrackingCommitment || noTrackingCommitted)
      ? [...params.profile.coarseInterests]
      : [];

  return {
    outcome,
    regime,
    gpcActive,
    usOptOutActive,
    matchedIeee7012Term: matchedTerm,
    disclosureHash: params.manifest.disclosureHash,
    policyVersion: params.manifest.policyVersion,
    purposeDecisions,
    sharedCoarseInterests,
    escalations,
    requiresHumanApproval,
  };
}

export function createBilateralReceipt(params: {
  evaluation: NegotiationEvaluationResult;
  manifest: DisclosureManifest;
  principalId: string;
  agentDid?: string;
  actorType: 'human' | 'delegated-agent';
  userOrAgentKeyPair: crypto.KeyPairKeyObjectResult;
  siteCmpKeyPair: crypto.KeyPairKeyObjectResult;
  ttlSeconds?: number;
  nowSec?: number;
}): BilateralAgreementReceipt {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const payload: BilateralAgreementPayload = {
    receiptId: crypto.randomUUID(),
    protocolVersion: CONSENT_NEGOTIATION_PROTOCOL_VERSION,
    principalId: params.principalId,
    ...(params.agentDid ? { agentDid: params.agentDid } : {}),
    actorType: params.actorType,
    controllerOrigin: params.manifest.controllerOrigin,
    controllerName: params.manifest.controllerName,
    policyVersion: params.manifest.policyVersion,
    disclosureHash: params.manifest.disclosureHash,
    regime: params.evaluation.regime,
    outcome: params.evaluation.outcome,
    agreedIeee7012Term: params.evaluation.matchedIeee7012Term,
    gpcActive: params.evaluation.gpcActive,
    usOptOutActive: params.evaluation.usOptOutActive,
    purposeDecisions: params.evaluation.purposeDecisions,
    sharedCoarseInterests: params.evaluation.sharedCoarseInterests,
    issuedAt: nowSec,
    expiresAt: nowSec + (params.ttlSeconds ?? 86400 * 30),
  };

  const canonicalBytes = Buffer.from(`ccd-consent-receipt-v1:${canonicalJson(payload)}`, 'utf8');
  const userOrAgentSignature = crypto
    .sign(null, canonicalBytes, params.userOrAgentKeyPair.privateKey)
    .toString('base64url');
  const siteCmpSignature = crypto
    .sign(null, canonicalBytes, params.siteCmpKeyPair.privateKey)
    .toString('base64url');

  return {
    payload,
    userOrAgentSignature,
    userOrAgentPublicKeyPem: params.userOrAgentKeyPair.publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString(),
    siteCmpSignature,
    siteCmpPublicKeyPem: params.siteCmpKeyPair.publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString(),
  };
}

export function verifyBilateralReceipt(receipt: BilateralAgreementReceipt): { valid: boolean; reason?: string } {
  const canonicalBytes = Buffer.from(`ccd-consent-receipt-v1:${canonicalJson(receipt.payload)}`, 'utf8');
  const userOk = crypto.verify(
    null,
    canonicalBytes,
    crypto.createPublicKey(receipt.userOrAgentPublicKeyPem),
    Buffer.from(receipt.userOrAgentSignature, 'base64url')
  );
  if (!userOk) {
    return { valid: false, reason: 'INVALID_USER_OR_AGENT_SIGNATURE' };
  }
  const siteOk = crypto.verify(
    null,
    canonicalBytes,
    crypto.createPublicKey(receipt.siteCmpPublicKeyPem),
    Buffer.from(receipt.siteCmpSignature, 'base64url')
  );
  if (!siteOk) {
    return { valid: false, reason: 'INVALID_SITE_CMP_SIGNATURE' };
  }
  return { valid: true };
}

interface StoredAgreementRecord {
  receipt: BilateralAgreementReceipt;
  revokedAt: number | null;
  revocationSignal: RevocationSignal | null;
}

/**
 * Fail-closed site CMP consent session store enforcing disclosureHash pinning,
 * expiry, bilateral receipt validation, and instant withdrawal outbox propagation.
 */
export class ConsentNegotiationSessionStore {
  private readonly records = new Map<string, StoredAgreementRecord>();
  private readonly outbox?: RevocationOutboxAdapter;
  private readonly now: () => number;

  constructor(options: { outbox?: RevocationOutboxAdapter; now?: () => number } = {}) {
    this.outbox = options.outbox;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  recordAgreement(receipt: BilateralAgreementReceipt): void {
    const check = verifyBilateralReceipt(receipt);
    if (!check.valid) {
      throw new Error(`Refusing unverified bilateral receipt: ${check.reason}`);
    }
    this.records.set(receipt.payload.receiptId, {
      receipt,
      revokedAt: null,
      revocationSignal: null,
    });
  }

  isPurposeAllowed(params: {
    principalId: string;
    controllerOrigin: string;
    purpose: ConsentPurposeCategory;
    currentDisclosureHash: string;
  }): boolean {
    if (params.purpose === 'strictly-necessary') {
      return true;
    }
    const nowSec = this.now();
    for (const rec of this.records.values()) {
      if (rec.revokedAt !== null) continue;
      const p = rec.receipt.payload;
      if (p.principalId !== params.principalId) continue;
      if (p.controllerOrigin !== params.controllerOrigin) continue;
      if (p.disclosureHash !== params.currentDisclosureHash) continue;
      if (p.expiresAt <= nowSec) continue;
      const match = p.purposeDecisions.find((d) => d.purpose === params.purpose);
      if (match?.decision === 'allow') {
        return true;
      }
    }
    return false;
  }

  getActiveCoarseInterests(params: {
    principalId: string;
    controllerOrigin: string;
    currentDisclosureHash: string;
  }): CoarseInterestCategory[] {
    const nowSec = this.now();
    for (const rec of this.records.values()) {
      if (rec.revokedAt !== null) continue;
      const p = rec.receipt.payload;
      if (
        p.principalId === params.principalId &&
        p.controllerOrigin === params.controllerOrigin &&
        p.disclosureHash === params.currentDisclosureHash &&
        p.expiresAt > nowSec
      ) {
        return [...p.sharedCoarseInterests];
      }
    }
    return [];
  }

  async withdrawAgreement(params: {
    receiptId: string;
    principalId: string;
    actorType: 'human' | 'delegated-agent';
    reason?: string;
  }): Promise<{ ok: true; signal: RevocationSignal; alreadyRevoked: boolean }> {
    const rec = this.records.get(params.receiptId);
    if (!rec || rec.receipt.payload.principalId !== params.principalId) {
      throw new Error('Agreement receipt not found for principal');
    }
    if (rec.revocationSignal) {
      return { ok: true, signal: rec.revocationSignal, alreadyRevoked: true };
    }
    const nowSec = this.now();
    const signal: RevocationSignal = {
      revocationId: crypto.randomUUID(),
      receiptId: params.receiptId,
      principalId: params.principalId,
      controllerOrigin: rec.receipt.payload.controllerOrigin,
      disclosureHash: rec.receipt.payload.disclosureHash,
      actorType: params.actorType,
      reason: params.reason ?? 'user-withdrawal',
      revokedAt: nowSec,
    };
    rec.revokedAt = nowSec;
    rec.revocationSignal = signal;
    if (this.outbox) {
      await this.outbox.dispatch(signal);
    }
    return { ok: true, signal, alreadyRevoked: false };
  }
}
