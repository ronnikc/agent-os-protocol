// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Declarative Policy-as-Code Evaluator (`policy-rules.json` + optional SSRF-guarded
 * OPA / Rego HTTP endpoint) (`@agent-os/lobby-server` — Phase 15 / AO-15D).
 *
 * Runs as a pre-commit hook alongside `MandatePolicyHook`, emitting typed
 * `CapabilityRefusalRecord` entries whenever an action is denied.
 */

import { randomUUID } from 'node:crypto';
import {
  validateFederationEndpointUrl,
  type CapabilityRefusalRecord,
} from '@agent-os-protocol/protocol-core';
import type { RequestDecisionHook } from './decision-hooks.js';

export interface PolicyRule {
  id: string;
  description?: string;
  effect: 'allow' | 'deny';
  /** Action names matched (e.g. `['pay-x402', 'deploy']` or `['*']`). */
  actions?: string[];
  /** Resource path/URL prefixes matched. */
  resourcePrefixes?: string[];
  /** Roles matched (e.g. `['viewer', 'operator']`). */
  roles?: string[];
  /** If set on a `deny` rule, denies whenever `amountUsd > maxAmountUsd`. */
  maxAmountUsd?: number;
  /** If true on a `deny` rule, blocks voice-originated actions. */
  blockVoiceOrigin?: boolean;
}

export interface PolicyRuleSet {
  version: 1;
  name: string;
  defaultEffect: 'allow' | 'deny';
  rules: PolicyRule[];
}

export interface PolicyEvaluationInput {
  agentId: string;
  action: string;
  resource: string;
  role?: string;
  amountUsd?: number;
  inputSource?: string;
}

export interface PolicyEvaluationOutcome {
  allowed: boolean;
  matchedRuleId?: string;
  reason: string;
  refusal?: CapabilityRefusalRecord;
}

function matchesRule(rule: PolicyRule, input: PolicyEvaluationInput): boolean {
  if (rule.actions && rule.actions.length > 0 && !rule.actions.includes('*') && !rule.actions.includes(input.action)) {
    return false;
  }
  if (
    rule.resourcePrefixes &&
    rule.resourcePrefixes.length > 0 &&
    !rule.resourcePrefixes.some((prefix) => input.resource.startsWith(prefix))
  ) {
    return false;
  }
  if (rule.roles && rule.roles.length > 0 && (!input.role || !rule.roles.includes(input.role))) {
    return false;
  }
  if (rule.blockVoiceOrigin && input.inputSource !== 'voice') {
    return false;
  }
  if (typeof rule.maxAmountUsd === 'number' && Number.isFinite(rule.maxAmountUsd)) {
    if (typeof input.amountUsd !== 'number') return false;
    if (rule.effect === 'deny') return input.amountUsd > rule.maxAmountUsd;
    return input.amountUsd <= rule.maxAmountUsd;
  }
  return true;
}

/**
 * Deterministically evaluates a local declarative `PolicyRuleSet` (`policy-rules.json`).
 * Explicit `deny` rules take precedence; emits a typed `CapabilityRefusalRecord` on denial.
 */
export function evaluateLocalPolicyRuleSet(
  ruleSet: PolicyRuleSet,
  input: PolicyEvaluationInput,
): PolicyEvaluationOutcome {
  for (const rule of ruleSet.rules) {
    if (rule.effect === 'deny' && matchesRule(rule, input)) {
      const reason = rule.description || `Denied by policy rule "${rule.id}"`;
      const refusal: CapabilityRefusalRecord = {
        refusalId: `polref_${randomUUID().slice(0, 10)}`,
        agentId: input.agentId,
        action: input.action,
        resource: input.resource,
        reasonCode:
          typeof rule.maxAmountUsd === 'number' && typeof input.amountUsd === 'number' && input.amountUsd > rule.maxAmountUsd
            ? 'SPEND_CAP_EXCEEDED'
            : 'ACTION_NOT_ALLOWED',
        reason,
        recordedAt: new Date().toISOString(),
      };
      return { allowed: false, matchedRuleId: rule.id, reason, refusal };
    }
  }

  for (const rule of ruleSet.rules) {
    if (rule.effect === 'allow' && matchesRule(rule, input)) {
      return {
        allowed: true,
        matchedRuleId: rule.id,
        reason: rule.description || `Allowed by policy rule "${rule.id}"`,
      };
    }
  }

  if (ruleSet.defaultEffect === 'allow') {
    return { allowed: true, reason: `Allowed by defaultEffect of "${ruleSet.name}"` };
  }

  const reason = `Denied by fail-closed defaultEffect of "${ruleSet.name}"`;
  return {
    allowed: false,
    reason,
    refusal: {
      refusalId: `polref_${randomUUID().slice(0, 10)}`,
      agentId: input.agentId,
      action: input.action,
      resource: input.resource,
      reasonCode: 'ACTION_NOT_ALLOWED',
      reason,
      recordedAt: new Date().toISOString(),
    },
  };
}

/**
 * Evaluate an external OPA / Rego HTTP policy endpoint behind the federation SSRF guard
 * (`HTTPS` only or explicit `allowLoopback: true`, `redirect: 'error'`). Fails closed on error.
 */
export async function evaluateExternalOpaPolicy(
  opaUrl: string,
  input: PolicyEvaluationInput,
  options: { allowLoopback?: boolean; fetchFn?: typeof fetch } = {},
): Promise<PolicyEvaluationOutcome> {
  const urlCheck = validateFederationEndpointUrl(opaUrl, { allowLoopback: options.allowLoopback });
  if (!urlCheck.ok) {
    return {
      allowed: false,
      reason: urlCheck.error,
      refusal: {
        refusalId: `oparef_${randomUUID().slice(0, 10)}`,
        agentId: input.agentId,
        action: input.action,
        resource: input.resource,
        reasonCode: 'ACTION_NOT_ALLOWED',
        reason: urlCheck.error,
        recordedAt: new Date().toISOString(),
      },
    };
  }

  const fetchFn = options.fetchFn ?? fetch;
  try {
    const res = await fetchFn(urlCheck.url.toString(), {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input }),
    });
    if (!res.ok) {
      const reason = `OPA policy endpoint returned HTTP ${res.status} (fail-closed)`;
      return {
        allowed: false,
        reason,
        refusal: {
          refusalId: `oparef_${randomUUID().slice(0, 10)}`,
          agentId: input.agentId,
          action: input.action,
          resource: input.resource,
          reasonCode: 'ACTION_NOT_ALLOWED',
          reason,
          recordedAt: new Date().toISOString(),
        },
      };
    }
    const data = (await res.json()) as { result?: boolean | { allow?: boolean; reason?: string } };
    const allow = typeof data.result === 'boolean' ? data.result : data.result?.allow === true;
    const reason =
      typeof data.result === 'object' && data.result?.reason
        ? data.result.reason
        : allow
          ? 'Allowed by OPA/Rego policy'
          : 'Denied by OPA/Rego policy';
    if (allow) return { allowed: true, matchedRuleId: 'opa-rego', reason };
    return {
      allowed: false,
      matchedRuleId: 'opa-rego',
      reason,
      refusal: {
        refusalId: `oparef_${randomUUID().slice(0, 10)}`,
        agentId: input.agentId,
        action: input.action,
        resource: input.resource,
        reasonCode: 'ACTION_NOT_ALLOWED',
        reason,
        recordedAt: new Date().toISOString(),
      },
    };
  } catch (err: any) {
    const reason = `OPA policy endpoint unreachable (fail-closed): ${err?.message ?? 'error'}`;
    return {
      allowed: false,
      reason,
      refusal: {
        refusalId: `oparef_${randomUUID().slice(0, 10)}`,
        agentId: input.agentId,
        action: input.action,
        resource: input.resource,
        reasonCode: 'ACTION_NOT_ALLOWED',
        reason,
        recordedAt: new Date().toISOString(),
      },
    };
  }
}

/**
 * Wrap a `PolicyRuleSet` as a `RequestDecisionHook` for `LobbyServer` pre-commit enforcement.
 */
export function createPolicyAsCodeDecisionHook(
  ruleSet: PolicyRuleSet,
  onRefusal?: (refusal: CapabilityRefusalRecord) => void,
): RequestDecisionHook {
  return (ctx) => {
    const amountRaw = ctx.terms?.amount_usd ?? ctx.request.context?.amount_usd;
    const amountUsd = typeof amountRaw === 'number' ? amountRaw : undefined;
    const outcome = evaluateLocalPolicyRuleSet(ruleSet, {
      agentId: ctx.request.agent_id,
      action: ctx.request.category,
      resource: `lobby://${ctx.lobby_id}/${ctx.request.request_id}`,
      amountUsd,
    });
    if (!outcome.allowed) {
      if (outcome.refusal && onRefusal) onRefusal(outcome.refusal);
      return { allow: false, status: 403, reason: outcome.reason };
    }
    return { allow: true };
  };
}
