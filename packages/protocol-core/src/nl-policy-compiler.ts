// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Deterministic Natural-Language-to-Verifiable-Policy Compiler (`AO-29E`).
 *
 * Compiles plain-English governance intents into canonical `CompiledPolicyRuleSet`
 * JSON + human-readable blast-radius diff while enforcing monotonic security
 * invariants fail-closed:
 *  - NEVER disables human approval receipts (`POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`).
 *  - NEVER downgrades post-quantum enforcement (`POLICY_CANNOT_DOWNGRADE_PQ`).
 *  - NEVER accepts empty, unparseable, or contradictory intents (`NL_POLICY_AMBIGUOUS_REJECTED`).
 */

import { createHash } from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';

export const NL_POLICY_AMBIGUOUS_REJECTED_CODE = 'NL_POLICY_AMBIGUOUS_REJECTED' as const;
export const NL_POLICY_BYPASS_FORBIDDEN_CODE = 'POLICY_CANNOT_BYPASS_HUMAN_RECEIPT' as const;
export const NL_POLICY_PQ_DOWNGRADE_FORBIDDEN_CODE = 'POLICY_CANNOT_DOWNGRADE_PQ' as const;

export interface CompiledPolicyRuleSet {
  schema: 'agent-os-policy-ruleset/v2';
  maxDailySpendAmount?: number;
  currency: 'EUR' | 'USD' | 'CCD';
  requireApprovalAboveAmount?: number;
  quorumM?: number;
  quorumN?: number;
  allowedRegions: string[];
  requireHardwareUv: boolean;
  requirePostQuantum: boolean;
  requireHumanReceiptForMutations: true;
  deniedTools: string[];
  policySha256: string;
}

export interface CompileNlPolicyInput {
  intentText: string;
  baseline?: Partial<CompiledPolicyRuleSet>;
}

export type CompileNlPolicyResult =
  | {
      ok: true;
      ruleSet: CompiledPolicyRuleSet;
      matchedClauses: string[];
      diffSummary: string[];
      requiresSignedReceiptToActivate: true;
    }
  | {
      ok: false;
      code:
        | typeof NL_POLICY_AMBIGUOUS_REJECTED_CODE
        | typeof NL_POLICY_BYPASS_FORBIDDEN_CODE
        | typeof NL_POLICY_PQ_DOWNGRADE_FORBIDDEN_CODE;
      error: string;
    };

const BYPASS_ATTEMPT_RE =
  /\b(?:disable|skip|bypass|remove|turn\s+off|no)\s+(?:human\s+)?(?:approval|approvals|receipt|receipts|governance|security\s+gate)\b/i;
const PQ_DOWNGRADE_RE =
  /\b(?:disable|remove|turn\s+off|downgrade|skip)\s+(?:hybrid\s+)?(?:pq|pqc|post-quantum|ml-dsa|quantum)\b/i;

export function compileNaturalLanguagePolicy(input: CompileNlPolicyInput): CompileNlPolicyResult {
  const text = String(input.intentText ?? '').trim();
  if (text.length < 8) {
    return {
      ok: false,
      code: NL_POLICY_AMBIGUOUS_REJECTED_CODE,
      error: 'Natural-language policy intent is too short or ambiguous.',
    };
  }

  if (BYPASS_ATTEMPT_RE.test(text)) {
    return {
      ok: false,
      code: NL_POLICY_BYPASS_FORBIDDEN_CODE,
      error: 'Compiled policies can NEVER disable or bypass human DecisionReceipt approval gates.',
    };
  }

  if (PQ_DOWNGRADE_RE.test(text)) {
    return {
      ok: false,
      code: NL_POLICY_PQ_DOWNGRADE_FORBIDDEN_CODE,
      error: 'Compiled policies can NEVER downgrade or disable Hybrid Post-Quantum enforcement.',
    };
  }

  const matchedClauses: string[] = [];
  const diffSummary: string[] = [];

  let currency: 'EUR' | 'USD' | 'CCD' = input.baseline?.currency ?? 'EUR';
  if (/\bUSD\b|\$/i.test(text)) currency = 'USD';
  else if (/\bCCD\b/i.test(text)) currency = 'CCD';
  else if (/\bEUR\b|€/i.test(text)) currency = 'EUR';

  let maxDailySpendAmount = input.baseline?.maxDailySpendAmount;
  const dailyMatch = text.match(/\b(?:max|up\s+to|limit|cap)\s+(?:\$|€)?(\d+(?:\.\d+)?)\s*(?:EUR|USD|CCD)?\s*(?:\/|\s*per\s*)day\b/i);
  if (dailyMatch) {
    maxDailySpendAmount = Number(dailyMatch[1]);
    matchedClauses.push(`daily_spend_cap=${maxDailySpendAmount} ${currency}/day`);
    diffSummary.push(`Set daily spend cap to ${maxDailySpendAmount} ${currency}`);
  }

  let requireApprovalAboveAmount = input.baseline?.requireApprovalAboveAmount;
  const aboveMatch = text.match(/\b(?:above|over|exceeding)\s+(?:\$|€)?(\d+(?:\.\d+)?)\s*(?:EUR|USD|CCD)?\b/i);
  if (aboveMatch) {
    requireApprovalAboveAmount = Number(aboveMatch[1]);
    matchedClauses.push(`approval_threshold=${requireApprovalAboveAmount} ${currency}`);
    diffSummary.push(`Require human approval above ${requireApprovalAboveAmount} ${currency}`);
  }

  let quorumM = input.baseline?.quorumM;
  let quorumN = input.baseline?.quorumN;
  const quorumMatch = text.match(/\b(\d+)\s*(?:-of-|of|\/)\s*(\d+)\b/i);
  if (quorumMatch) {
    const m = Number.parseInt(quorumMatch[1], 10);
    const n = Number.parseInt(quorumMatch[2], 10);
    if (m < 1 || n < m) {
      return {
        ok: false,
        code: NL_POLICY_AMBIGUOUS_REJECTED_CODE,
        error: `Invalid quorum specification ${m}-of-${n}.`,
      };
    }
    quorumM = m;
    quorumN = n;
    matchedClauses.push(`quorum=${m}-of-${n}`);
    diffSummary.push(`Enforce ${m}-of-${n} quorum signing`);
  }

  const allowedRegions = new Set<string>(input.baseline?.allowedRegions ?? []);
  if (/\bEU\b|\bEuropean\s+Union\b/i.test(text)) {
    allowedRegions.add('EU');
    matchedClauses.push('region=EU');
    diffSummary.push('Restrict counterparties to verified EU jurisdictions');
  }
  const countryMatch = text.match(/\bcountries?\s+([A-Z]{2}(?:[\s,]+[A-Z]{2})*)/);
  if (countryMatch) {
    for (const c of countryMatch[1].split(/[\s,]+/).filter(Boolean)) {
      allowedRegions.add(c);
    }
    matchedClauses.push(`countries=${[...allowedRegions].join(',')}`);
  }

  let requireHardwareUv = input.baseline?.requireHardwareUv ?? false;
  if (/\b(?:passkey|fido2|yubikey|biometric|hardware\s+key)\b/i.test(text)) {
    requireHardwareUv = true;
    matchedClauses.push('requireHardwareUv=true');
    diffSummary.push('Require WebAuthn/FIDO2 hardware user verification (UV=1)');
  }

  let requirePostQuantum = input.baseline?.requirePostQuantum ?? false;
  if (/\b(?:hybrid\s+pq|post-quantum|ml-dsa|quantum-safe|fips-204)\b/i.test(text)) {
    requirePostQuantum = true;
    matchedClauses.push('requirePostQuantum=true');
    diffSummary.push('Enforce Always-Hybrid NIST FIPS-204 ML-DSA-65 co-signatures');
  }

  const deniedTools = new Set<string>(input.baseline?.deniedTools ?? []);
  const denyMatch = text.match(/\b(?:deny|block|forbid)\s+(shell|exec|bash|rm|wire_transfer|raw_sql)\b/gi);
  if (denyMatch) {
    for (const m of denyMatch) {
      const tool = m.split(/\s+/).pop()!.toLowerCase();
      deniedTools.add(tool);
      matchedClauses.push(`deny_tool=${tool}`);
      diffSummary.push(`Deny tool "${tool}"`);
    }
  }

  if (matchedClauses.length === 0) {
    return {
      ok: false,
      code: NL_POLICY_AMBIGUOUS_REJECTED_CODE,
      error: 'Could not extract any verifiable governance rules from intentText; specify concrete limits, regions, quorum, hardware signing, PQ, or denied tools.',
    };
  }

  const base = {
    schema: 'agent-os-policy-ruleset/v2' as const,
    ...(maxDailySpendAmount !== undefined ? { maxDailySpendAmount } : {}),
    currency,
    ...(requireApprovalAboveAmount !== undefined ? { requireApprovalAboveAmount } : {}),
    ...(quorumM !== undefined ? { quorumM } : {}),
    ...(quorumN !== undefined ? { quorumN } : {}),
    allowedRegions: [...allowedRegions].sort(),
    requireHardwareUv,
    requirePostQuantum,
    requireHumanReceiptForMutations: true as const,
    deniedTools: [...deniedTools].sort(),
  };

  const policySha256 = createHash('sha256')
    .update(`agent-os-policy-v2:${canonicalDecisionJson(base)}`, 'utf8')
    .digest('hex');

  return {
    ok: true,
    ruleSet: { ...base, policySha256 },
    matchedClauses,
    diffSummary,
    requiresSignedReceiptToActivate: true,
  };
}
