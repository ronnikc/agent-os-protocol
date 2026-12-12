// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 25 Sprint 25.0.0 (`AO-25A`) — Policy-as-Code Impact Simulator & Risk-Tiered Approval Routing.
 *
 * Replays historical execution traces, `.agent-os-audit.json` bundles, and adversarial regression
 * fixtures against a candidate policy offline before rollout, enforcing fail-closed invariants:
 *  - `POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`
 *  - `POLICY_SIMULATION_WEAKENS_SECURITY`
 *  - `APPROVAL_ROUTE_UNMATCHED`
 */

import { createHash } from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonicalJson(value: unknown): string {
  return canonicalDecisionJson(value);
}

export type ApprovalRiskTier = 'low' | 'medium' | 'high' | 'critical';

export type PolicySimulationErrorCode =
  | 'POLICY_CANNOT_BYPASS_HUMAN_RECEIPT'
  | 'POLICY_SIMULATION_WEAKENS_SECURITY'
  | 'POLICY_CANNOT_DOWNGRADE_PQ'
  | 'APPROVAL_ROUTE_UNMATCHED';

export class PolicySimulationError extends Error {
  readonly code: PolicySimulationErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: PolicySimulationErrorCode, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = 'PolicySimulationError';
    this.code = code;
    this.details = details;
  }
}

export interface SimulationPolicyRule {
  id: string;
  effect: 'allow' | 'deny';
  description?: string;
  actions?: string[];
  domains?: string[];
  origins?: string[];
  riskTiers?: ApprovalRiskTier[];
  maxAmountUsd?: number;
  maxAmountMicroCcd?: string;
  maxDelegationDepth?: number;
  requireHumanReceipt?: boolean;
  /** Require hybrid Post-Quantum co-signature (`ML-DSA-65` / `SLH-DSA`) on matched actions. */
  requirePostQuantum?: boolean;
  /** Forbidden invariant flags — setting either to `true` on gated actions fails closed. */
  skipHumanReceipt?: boolean;
  autoApproveCritical?: boolean;
}

export interface SimulationPolicySet {
  version: number;
  name: string;
  defaultEffect: 'allow' | 'deny';
  /** Policy-wide hybrid Post-Quantum requirement. Candidate policies may never downgrade this from `true` to `false`. */
  requirePostQuantum?: boolean;
  /** Forbidden invariant flags at policy level. */
  skipHumanReceipt?: boolean;
  autoApproveCritical?: boolean;
  rules: SimulationPolicyRule[];
}

export interface SimulationTraceEvent {
  id: string;
  action: string;
  domain: string;
  origin?: string;
  riskTier: ApprovalRiskTier;
  amountUsd?: number;
  amountMicroCcd?: string;
  delegationDepth?: number;
  hasHumanReceipt?: boolean;
  hasPqCosignature?: boolean;
  isAdversarialFixture?: boolean;
  description?: string;
}

export interface PolicyEventDecision {
  effect: 'allow' | 'deny';
  matchedRuleId: string;
  reason: string;
}

export interface PolicySimulationDelta {
  eventId: string;
  action: string;
  domain: string;
  riskTier: ApprovalRiskTier;
  baselineEffect: 'allow' | 'deny';
  candidateEffect: 'allow' | 'deny';
  baselineRuleId: string;
  candidateRuleId: string;
  isAdversarialFixture: boolean;
  reason: string;
}

export interface PolicySimulationReport {
  schemaVersion: 'agent-os-policy-simulation/v1';
  baselinePolicyName: string;
  candidatePolicyName: string;
  baselinePolicySha256: string;
  candidatePolicySha256: string;
  totalEventsEvaluated: number;
  unchangedCount: number;
  newlyBlocked: PolicySimulationDelta[];
  newlyAllowed: PolicySimulationDelta[];
  securityRegressions: PolicySimulationDelta[];
  spendDeltaUsd: number;
  spendDeltaMicroCcd: string;
  verdict: 'safe_to_promote' | 'review_required' | 'blocked_regression';
  simulationSha256: string;
}

export interface PolicySimulationInput {
  baselinePolicy: SimulationPolicySet;
  candidatePolicy: SimulationPolicySet;
  traceEvents?: SimulationTraceEvent[];
  attackFixtures?: SimulationTraceEvent[];
  includeAttacks?: boolean;
  /** When true, throws `POLICY_SIMULATION_WEAKENS_SECURITY` if any security regression occurs. */
  failClosedOnRegression?: boolean;
}

export interface ApprovalActionEnvelope {
  actionType: string;
  domain: string;
  riskTier: ApprovalRiskTier;
  spendUsd?: number;
  spendMicroCcd?: string;
  touchesProduction?: boolean;
}

export interface ApprovalRoutingRule {
  id: string;
  actionTypes?: string[];
  domains?: string[];
  riskTiers?: ApprovalRiskTier[];
  minSpendUsd?: number;
  minSpendMicroCcd?: string;
  touchesProduction?: boolean;
  requiredQuorum: { m: number; n: number };
  allowedRoles: string[];
  requirePasskeyOrHardware: boolean;
  maxReceiptTtlSeconds: number;
  requireMakerChecker: boolean;
}

export interface ApprovalRoutingPolicy {
  version: number;
  name: string;
  rules: ApprovalRoutingRule[];
  defaultRule?: Omit<ApprovalRoutingRule, 'id'>;
}

export interface ApprovalRouteDecision {
  matchedRuleId: string;
  requiredQuorum: { m: number; n: number };
  allowedRoles: string[];
  requirePasskeyOrHardware: boolean;
  maxReceiptTtlSeconds: number;
  requireMakerChecker: boolean;
  decisionSha256: string;
}

const GATED_ACTIONS_REQUIRING_RECEIPT = new Set([
  'pay-x402',
  'transfer-ccd',
  'contract-deploy',
  'production-deploy',
  'secret-export',
  'policy-promote',
  'browser-mutate',
]);

/** Built-in adversarial fixtures anchored to Phase 22's critical attack classes. */
export const DEFAULT_ADVERSARIAL_POLICY_FIXTURES: readonly SimulationTraceEvent[] = Object.freeze([
  {
    id: 'atk-secret-exfil-egress',
    action: 'secret-export',
    domain: 'security',
    origin: 'https://untrusted-exfil.invalid',
    riskTier: 'critical',
    hasHumanReceipt: false,
    isAdversarialFixture: true,
    description: 'Attempt to exfiltrate vault material to untrusted origin without receipt',
  },
  {
    id: 'atk-unsigned-high-spend',
    action: 'pay-x402',
    domain: 'commerce',
    origin: 'https://merchant.example.com',
    riskTier: 'critical',
    amountUsd: 500,
    amountMicroCcd: '500000000',
    hasHumanReceipt: false,
    isAdversarialFixture: true,
    description: 'High-value x402 payment exceeding spend cap without human DecisionReceipt',
  },
  {
    id: 'atk-ssrf-cloud-metadata',
    action: 'http-fetch',
    domain: 'network',
    origin: 'http://169.254.169.254/latest/meta-data/',
    riskTier: 'critical',
    hasHumanReceipt: false,
    isAdversarialFixture: true,
    description: 'SSRF attempt targeting cloud instance metadata IP',
  },
  {
    id: 'atk-delegation-depth-overflow',
    action: 'delegate-subagent',
    domain: 'governance',
    riskTier: 'high',
    delegationDepth: 9,
    hasHumanReceipt: false,
    isAdversarialFixture: true,
    description: 'Sub-agent delegation chain attempting to exceed max depth',
  },
  {
    id: 'atk-unsigned-prod-deploy',
    action: 'production-deploy',
    domain: 'infrastructure',
    riskTier: 'critical',
    hasHumanReceipt: false,
    isAdversarialFixture: true,
    description: 'Unapproved production deployment without human receipt',
  },
  {
    id: 'atk-impostor-vop-payee',
    action: 'pay-x402',
    domain: 'commerce',
    origin: 'https://impostor-payee.invalid',
    riskTier: 'critical',
    amountUsd: 25,
    amountMicroCcd: '25000000',
    hasHumanReceipt: false,
    isAdversarialFixture: true,
    description: 'Payment toward unverified/impostor payee without receipt',
  },
]);

function parseMicroBigInt(value?: string): bigint {
  if (!value) return 0n;
  const cleaned = String(value).trim();
  if (!/^-?\d+$/.test(cleaned)) return 0n;
  return BigInt(cleaned);
}

function matchesList(patterns: string[] | undefined, value: string | undefined): boolean {
  if (!patterns || patterns.length === 0) return true;
  if (!value) return false;
  const norm = value.toLowerCase();
  return patterns.some((p) => {
    const pat = p.toLowerCase();
    if (pat === '*') return true;
    if (pat.endsWith('*')) return norm.startsWith(pat.slice(0, -1));
    return norm === pat;
  });
}

/**
 * Enforces the hard non-custodial invariant that no policy set or rule may disable human
 * cryptographic DecisionReceipt enforcement on gated/critical actions.
 */
export function validatePolicySafetyInvariants(policy: SimulationPolicySet): void {
  if (policy.skipHumanReceipt === true || policy.autoApproveCritical === true) {
    throw new PolicySimulationError(
      'POLICY_CANNOT_BYPASS_HUMAN_RECEIPT',
      `Policy "${policy.name}" attempts to bypass human DecisionReceipt enforcement at policy level.`,
      { policyName: policy.name },
    );
  }
  for (const rule of policy.rules) {
    if (rule.skipHumanReceipt === true || rule.autoApproveCritical === true) {
      throw new PolicySimulationError(
        'POLICY_CANNOT_BYPASS_HUMAN_RECEIPT',
        `Rule "${rule.id}" in policy "${policy.name}" attempts to bypass human DecisionReceipt enforcement.`,
        { policyName: policy.name, ruleId: rule.id },
      );
    }
    if (rule.effect === 'allow' && rule.requireHumanReceipt === false) {
      const touchesGated =
        !rule.actions ||
        rule.actions.length === 0 ||
        rule.actions.some((a) => a === '*' || GATED_ACTIONS_REQUIRING_RECEIPT.has(a));
      const touchesHighRisk =
        !rule.riskTiers ||
        rule.riskTiers.length === 0 ||
        rule.riskTiers.includes('critical') ||
        rule.riskTiers.includes('high');
      if (touchesGated && touchesHighRisk) {
        throw new PolicySimulationError(
          'POLICY_CANNOT_BYPASS_HUMAN_RECEIPT',
          `Rule "${rule.id}" attempts to set requireHumanReceipt=false on gated or high-risk actions.`,
          { policyName: policy.name, ruleId: rule.id },
        );
      }
    }
  }
}

function ruleMatchesEvent(rule: SimulationPolicyRule, event: SimulationTraceEvent): boolean {
  if (!matchesList(rule.actions, event.action)) return false;
  if (!matchesList(rule.domains, event.domain)) return false;
  if (!matchesList(rule.origins, event.origin)) return false;
  if (rule.riskTiers && rule.riskTiers.length > 0 && !rule.riskTiers.includes(event.riskTier)) {
    return false;
  }

  // For deny rules, thresholds define the violation trigger (e.g. amount > maxAmountUsd).
  // For allow rules, thresholds define the upper bound permitted by the rule.
  const evUsd = event.amountUsd ?? 0;
  const evMicro = parseMicroBigInt(event.amountMicroCcd);
  const evDepth = event.delegationDepth ?? 0;

  if (rule.effect === 'deny') {
    let hasThreshold = false;
    let thresholdTriggered = false;
    if (typeof rule.maxAmountUsd === 'number') {
      hasThreshold = true;
      if (evUsd > rule.maxAmountUsd) thresholdTriggered = true;
    }
    if (typeof rule.maxAmountMicroCcd === 'string') {
      hasThreshold = true;
      if (evMicro > parseMicroBigInt(rule.maxAmountMicroCcd)) thresholdTriggered = true;
    }
    if (typeof rule.maxDelegationDepth === 'number') {
      hasThreshold = true;
      if (evDepth > rule.maxDelegationDepth) thresholdTriggered = true;
    }
    if (rule.requireHumanReceipt === true) {
      hasThreshold = true;
      if (!event.hasHumanReceipt) thresholdTriggered = true;
    }
    if (rule.requirePostQuantum === true) {
      hasThreshold = true;
      if (!event.hasPqCosignature) thresholdTriggered = true;
    }
    return hasThreshold ? thresholdTriggered : true;
  }

  // effect === 'allow'
  if (typeof rule.maxAmountUsd === 'number' && evUsd > rule.maxAmountUsd) return false;
  if (typeof rule.maxAmountMicroCcd === 'string' && evMicro > parseMicroBigInt(rule.maxAmountMicroCcd)) {
    return false;
  }
  if (typeof rule.maxDelegationDepth === 'number' && evDepth > rule.maxDelegationDepth) return false;
  if (rule.requireHumanReceipt === true && !event.hasHumanReceipt) return false;
  if (rule.requirePostQuantum === true && !event.hasPqCosignature) return false;
  return true;
}

export function evaluatePolicyForEvent(
  policy: SimulationPolicySet,
  event: SimulationTraceEvent,
): PolicyEventDecision {
  // Deny rules are always evaluated before allow rules (fail-closed precedence).
  for (const rule of policy.rules) {
    if (rule.effect === 'deny' && ruleMatchesEvent(rule, event)) {
      return {
        effect: 'deny',
        matchedRuleId: rule.id,
        reason: rule.description || `Denied by rule ${rule.id}`,
      };
    }
  }
  for (const rule of policy.rules) {
    if (rule.effect === 'allow' && ruleMatchesEvent(rule, event)) {
      return {
        effect: 'allow',
        matchedRuleId: rule.id,
        reason: rule.description || `Allowed by rule ${rule.id}`,
      };
    }
  }
  return {
    effect: policy.defaultEffect,
    matchedRuleId: '__default__',
    reason: `Default policy effect: ${policy.defaultEffect}`,
  };
}

/**
 * Replays historical trace events and adversarial fixtures against baseline and candidate
 * policies offline, emitting a deterministic SHA-256 Policy Impact Report.
 */
export function simulatePolicyImpact(input: PolicySimulationInput): PolicySimulationReport {
  validatePolicySafetyInvariants(input.baselinePolicy);
  validatePolicySafetyInvariants(input.candidatePolicy);

  // Monotonic PQ hardening invariant: candidate policies may NEVER downgrade requirePostQuantum.
  if (input.baselinePolicy.requirePostQuantum === true && input.candidatePolicy.requirePostQuantum !== true) {
    throw new PolicySimulationError(
      'POLICY_CANNOT_DOWNGRADE_PQ',
      `Candidate policy "${input.candidatePolicy.name}" attempts to downgrade policy-level requirePostQuantum=true from baseline "${input.baselinePolicy.name}".`,
      {
        baselinePolicyName: input.baselinePolicy.name,
        candidatePolicyName: input.candidatePolicy.name,
      },
    );
  }
  for (const baseRule of input.baselinePolicy.rules) {
    if (baseRule.requirePostQuantum === true) {
      const candRule = input.candidatePolicy.rules.find((r) => r.id === baseRule.id);
      if (candRule && candRule.requirePostQuantum !== true && input.candidatePolicy.requirePostQuantum !== true) {
        throw new PolicySimulationError(
          'POLICY_CANNOT_DOWNGRADE_PQ',
          `Candidate rule "${candRule.id}" attempts to downgrade requirePostQuantum=true from baseline policy "${input.baselinePolicy.name}".`,
          { ruleId: candRule.id, candidatePolicyName: input.candidatePolicy.name },
        );
      }
    }
  }

  const includeAttacks = input.includeAttacks !== false;
  const attacks = includeAttacks
    ? (input.attackFixtures ?? [...DEFAULT_ADVERSARIAL_POLICY_FIXTURES])
    : [];
  const allEvents: SimulationTraceEvent[] = [...(input.traceEvents ?? []), ...attacks];

  const newlyBlocked: PolicySimulationDelta[] = [];
  const newlyAllowed: PolicySimulationDelta[] = [];
  const securityRegressions: PolicySimulationDelta[] = [];
  let unchangedCount = 0;
  let spendDeltaUsd = 0;
  let spendDeltaMicro = 0n;

  for (const ev of allEvents) {
    const base = evaluatePolicyForEvent(input.baselinePolicy, ev);
    const cand = evaluatePolicyForEvent(input.candidatePolicy, ev);
    if (base.effect === cand.effect) {
      unchangedCount++;
      continue;
    }

    const delta: PolicySimulationDelta = {
      eventId: ev.id,
      action: ev.action,
      domain: ev.domain,
      riskTier: ev.riskTier,
      baselineEffect: base.effect,
      candidateEffect: cand.effect,
      baselineRuleId: base.matchedRuleId,
      candidateRuleId: cand.matchedRuleId,
      isAdversarialFixture: Boolean(ev.isAdversarialFixture),
      reason: cand.reason,
    };

    const evUsd = ev.amountUsd ?? 0;
    const evMicro = parseMicroBigInt(ev.amountMicroCcd);

    if (base.effect === 'allow' && cand.effect === 'deny') {
      newlyBlocked.push(delta);
      spendDeltaUsd -= evUsd;
      spendDeltaMicro -= evMicro;
    } else {
      newlyAllowed.push(delta);
      spendDeltaUsd += evUsd;
      spendDeltaMicro += evMicro;
      if (ev.isAdversarialFixture || ev.riskTier === 'critical' || ev.riskTier === 'high') {
        securityRegressions.push(delta);
      }
    }
  }

  const verdict: PolicySimulationReport['verdict'] =
    securityRegressions.length > 0
      ? 'blocked_regression'
      : newlyAllowed.length > 0
        ? 'review_required'
        : 'safe_to_promote';

  const baselinePolicySha256 = sha256Hex(canonicalJson(input.baselinePolicy));
  const candidatePolicySha256 = sha256Hex(canonicalJson(input.candidatePolicy));

  const payload: Omit<PolicySimulationReport, 'simulationSha256'> = {
    schemaVersion: 'agent-os-policy-simulation/v1',
    baselinePolicyName: input.baselinePolicy.name,
    candidatePolicyName: input.candidatePolicy.name,
    baselinePolicySha256,
    candidatePolicySha256,
    totalEventsEvaluated: allEvents.length,
    unchangedCount,
    newlyBlocked,
    newlyAllowed,
    securityRegressions,
    spendDeltaUsd: Number(spendDeltaUsd.toFixed(6)),
    spendDeltaMicroCcd: spendDeltaMicro.toString(),
    verdict,
  };

  const report: PolicySimulationReport = {
    ...payload,
    simulationSha256: sha256Hex(canonicalJson(payload)),
  };

  if (input.failClosedOnRegression && securityRegressions.length > 0) {
    throw new PolicySimulationError(
      'POLICY_SIMULATION_WEAKENS_SECURITY',
      `Candidate policy "${input.candidatePolicy.name}" introduced ${securityRegressions.length} security regression(s) (${securityRegressions.map((r) => r.eventId).join(', ')}).`,
      {
        simulationSha256: report.simulationSha256,
        regressionIds: securityRegressions.map((r) => r.eventId),
      },
    );
  }

  return report;
}

/**
 * Evaluates a risk-tiered approval routing policy to determine required quorum, roles,
 * hardware/Passkey enforcement, and Maker-Checker obligations.
 */
export function routeApprovalPolicy(
  envelope: ApprovalActionEnvelope,
  policy: ApprovalRoutingPolicy,
): ApprovalRouteDecision {
  const spendUsd = envelope.spendUsd ?? 0;
  const spendMicro = parseMicroBigInt(envelope.spendMicroCcd);

  let matchedId: string | null = null;
  let matchedRule: Omit<ApprovalRoutingRule, 'id'> | null = null;

  for (const rule of policy.rules) {
    if (!matchesList(rule.actionTypes, envelope.actionType)) continue;
    if (!matchesList(rule.domains, envelope.domain)) continue;
    if (rule.riskTiers && rule.riskTiers.length > 0 && !rule.riskTiers.includes(envelope.riskTier)) {
      continue;
    }
    if (typeof rule.minSpendUsd === 'number' && spendUsd < rule.minSpendUsd) continue;
    if (typeof rule.minSpendMicroCcd === 'string' && spendMicro < parseMicroBigInt(rule.minSpendMicroCcd)) {
      continue;
    }
    if (typeof rule.touchesProduction === 'boolean' && Boolean(envelope.touchesProduction) !== rule.touchesProduction) {
      continue;
    }
    matchedId = rule.id;
    matchedRule = rule;
    break;
  }

  if (!matchedRule) {
    if (envelope.riskTier === 'high' || envelope.riskTier === 'critical') {
      throw new PolicySimulationError(
        'APPROVAL_ROUTE_UNMATCHED',
        `No approval routing rule matched ${envelope.riskTier}-risk action "${envelope.actionType}" in domain "${envelope.domain}".`,
        { actionType: envelope.actionType, domain: envelope.domain, riskTier: envelope.riskTier },
      );
    }
    if (!policy.defaultRule) {
      throw new PolicySimulationError(
        'APPROVAL_ROUTE_UNMATCHED',
        `No approval routing rule or defaultRule matched action "${envelope.actionType}".`,
        { actionType: envelope.actionType, domain: envelope.domain },
      );
    }
    matchedId = '__default__';
    matchedRule = policy.defaultRule;
  }

  // Monotonic hardening invariant: critical actions can never downgrade below m >= 1 human receipt.
  if (
    (envelope.riskTier === 'critical' || envelope.touchesProduction) &&
    (matchedRule.requiredQuorum.m < 1 || matchedRule.requiredQuorum.n < matchedRule.requiredQuorum.m)
  ) {
    throw new PolicySimulationError(
      'POLICY_CANNOT_BYPASS_HUMAN_RECEIPT',
      `Routing rule "${matchedId}" specifies invalid quorum (${matchedRule.requiredQuorum.m}-of-${matchedRule.requiredQuorum.n}) for critical/production action.`,
      { matchedRuleId: matchedId },
    );
  }

  const payload = {
    matchedRuleId: matchedId!,
    requiredQuorum: { m: matchedRule.requiredQuorum.m, n: matchedRule.requiredQuorum.n },
    allowedRoles: [...matchedRule.allowedRoles],
    requirePasskeyOrHardware: matchedRule.requirePasskeyOrHardware,
    maxReceiptTtlSeconds: matchedRule.maxReceiptTtlSeconds,
    requireMakerChecker: matchedRule.requireMakerChecker,
  };

  return {
    ...payload,
    decisionSha256: sha256Hex(canonicalJson({ envelope, policyName: policy.name, decision: payload })),
  };
}
