// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * 2-Line Drop-In `govern()` Facade & Canonical Policy Evaluator (Phase 44 Sprint 44.0.3).
 *
 * Implements the single authoritative `agent-os-govern-policy/v1` evaluation contract
 * shared across TypeScript, Python, Go, and Rust (`spec/conformance/govern-policy-v1.json`).
 *
 * Truthful mediation boundary disclosure:
 * Mediates wrapped tool calls, MCP traffic, child process OS confinement, and declared
 * approval gates; does not mediate opaque uninstrumented in-memory library internals.
 */

import {
  computeRequestTermsDigest,
  type DecisionReceipt,
  type HybridDecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import type { AgentOsGovernanceBridge } from './index.js';

export const GOVERN_POLICY_SCHEMA_VERSION = 'agent-os-govern-policy/v1' as const;

export const GOVERN_MEDIATION_BOUNDARY =
  'Mediates wrapped tool calls, MCP traffic, child process OS confinement, and declared approval gates; does not mediate opaque uninstrumented in-memory library internals.' as const;

export interface GovernPolicy {
  schemaVersion?: typeof GOVERN_POLICY_SCHEMA_VERSION;
  defaultEffect?: 'deny' | 'allow';
  /** Maximum cumulative USD spend (defaults to 0 = Browse-Only $0). */
  maxSpendUsd?: number;
  deniedTools?: string[];
  allowedTools?: string[];
  approvalRequiredTools?: string[];
  deniedResourcePrefixes?: string[];
  allowedResourcePrefixes?: string[];
}

export interface GovernPolicyInvocation {
  tool: string;
  resource?: string;
  spendUsd?: number;
  cumulativeSpendUsd?: number;
  killSwitchActive?: boolean;
  hasVerifiedReceipt?: boolean;
  receiptApproved?: boolean;
  receiptTermsDigestMatches?: boolean;
}

export type GovernDecisionCode =
  | 'KILL_SWITCH_ACTIVE'
  | 'INVALID_SPEND_AMOUNT'
  | 'SPEND_CAP_EXCEEDED'
  | 'TOOL_DENIED'
  | 'RESOURCE_DENIED'
  | 'RESOURCE_NOT_ALLOWED'
  | 'TOOL_NOT_ALLOWED'
  | 'APPROVAL_REQUIRED'
  | 'DECISION_DENIED'
  | 'TERMS_DIGEST_MISMATCH'
  | 'ALLOWED_WITH_RECEIPT'
  | 'ALLOWED_BY_POLICY'
  | 'ALLOWED_BY_DEFAULT'
  | 'DEFAULT_DENY';

export interface GovernPolicyDecision {
  allowed: boolean;
  code: GovernDecisionCode;
  requiresApproval: boolean;
  reason: string;
  mediationBoundary: typeof GOVERN_MEDIATION_BOUNDARY;
}

function matchesPattern(value: string, pattern: string): boolean {
  const p = String(pattern ?? '').trim();
  if (!p) return false;
  if (p === '*') return true;
  if (p.endsWith('*')) return value.startsWith(p.slice(0, -1));
  return value === p;
}

function matchesAnyPattern(value: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((p) => matchesPattern(value, p));
}

function matchesAnyPrefix(value: string, prefixes: readonly string[] | undefined): boolean {
  if (!prefixes || prefixes.length === 0) return false;
  return prefixes.some((pref) => {
    const p = String(pref ?? '').trim();
    return p.length > 0 && value.startsWith(p);
  });
}

/**
 * Deterministic single-source-of-truth evaluator matching `spec/conformance/govern-policy-v1.json`
 * identically across TypeScript, Python, Go, and Rust.
 */
export function evaluateGovernPolicy(
  policy: GovernPolicy,
  invocation: GovernPolicyInvocation,
): GovernPolicyDecision {
  const tool = String(invocation.tool ?? '').trim();
  const resource = String(invocation.resource ?? '').trim();
  const spendUsd = invocation.spendUsd ?? 0;
  const cumulative = invocation.cumulativeSpendUsd ?? 0;
  const maxSpend = policy.maxSpendUsd;
  const deny = (code: GovernDecisionCode, reason: string, requiresApproval = false): GovernPolicyDecision => ({
    allowed: false,
    code,
    requiresApproval,
    reason,
    mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
  });
  const allow = (code: GovernDecisionCode, reason: string, requiresApproval = false): GovernPolicyDecision => ({
    allowed: true,
    code,
    requiresApproval,
    reason,
    mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
  });

  if (invocation.killSwitchActive) {
    return deny('KILL_SWITCH_ACTIVE', `Kill switch is active; blocked "${tool}".`);
  }
  if (typeof spendUsd !== 'number' || !Number.isFinite(spendUsd) || spendUsd < 0) {
    return deny('INVALID_SPEND_AMOUNT', `Spend amount must be a finite non-negative number (got ${String(spendUsd)}).`);
  }
  if (typeof maxSpend === 'number' && Number.isFinite(maxSpend)) {
    if (cumulative + spendUsd > maxSpend + 1e-9) {
      return deny(
        'SPEND_CAP_EXCEEDED',
        `Projected spend $${(cumulative + spendUsd).toFixed(4)} exceeds cap $${maxSpend.toFixed(2)}.`,
      );
    }
  }
  if (matchesAnyPattern(tool, policy.deniedTools)) {
    return deny('TOOL_DENIED', `Tool "${tool}" is explicitly denied by policy.`);
  }
  if (resource && matchesAnyPrefix(resource, policy.deniedResourcePrefixes)) {
    return deny('RESOURCE_DENIED', `Resource "${resource}" matches a denied prefix.`);
  }
  if (policy.allowedResourcePrefixes && policy.allowedResourcePrefixes.length > 0) {
    if (!resource || !matchesAnyPrefix(resource, policy.allowedResourcePrefixes)) {
      return deny('RESOURCE_NOT_ALLOWED', `Resource "${resource}" is outside allowedResourcePrefixes.`);
    }
  }
  const hasAllowList = Array.isArray(policy.allowedTools) && policy.allowedTools.length > 0;
  const toolAllowed = hasAllowList ? matchesAnyPattern(tool, policy.allowedTools) : false;
  if (hasAllowList && !toolAllowed) {
    return deny('TOOL_NOT_ALLOWED', `Tool "${tool}" is not in allowedTools.`);
  }
  if (matchesAnyPattern(tool, policy.approvalRequiredTools)) {
    if (invocation.hasVerifiedReceipt) {
      if (!invocation.receiptApproved) {
        return deny('DECISION_DENIED', `DecisionReceipt denied "${tool}".`, true);
      }
      if (!invocation.receiptTermsDigestMatches) {
        return deny('TERMS_DIGEST_MISMATCH', `DecisionReceipt terms_digest does not match "${tool}".`, true);
      }
      return allow('ALLOWED_WITH_RECEIPT', `Approved by verified DecisionReceipt for "${tool}".`, true);
    }
    return deny('APPROVAL_REQUIRED', `Tool "${tool}" requires a verified DecisionReceipt.`, true);
  }
  if (toolAllowed) {
    return allow('ALLOWED_BY_POLICY', `Tool "${tool}" permitted by allowlist.`);
  }
  if (policy.defaultEffect === 'allow') {
    return allow('ALLOWED_BY_DEFAULT', `Tool "${tool}" permitted by defaultEffect=allow.`);
  }
  return deny('DEFAULT_DENY', `Tool "${tool}" denied by fail-closed defaultEffect=deny.`);
}

export interface GovernAuditEvent {
  timestamp: string;
  tool: string;
  resource: string;
  spendUsd: number;
  allowed: boolean;
  code: GovernDecisionCode;
  termsDigest: string;
}

export interface GovernOptions {
  toolName?: string;
  policy?: GovernPolicy;
  bridge?: AgentOsGovernanceBridge;
  /** Optional Panel/Lobby approval endpoint for delegating remote policy/approval checks. */
  approvalServerUrl?: string;
  fetchFn?: typeof fetch;
  onEvent?: (event: GovernAuditEvent) => void;
}

export interface GovernCallMeta {
  resource?: string;
  spendUsd?: number;
  decisionReceipt?: HybridDecisionReceipt;
}

export interface GovernCallResult<T> {
  ok: boolean;
  code: GovernDecisionCode | string;
  result?: T;
  error?: string;
  termsDigest: string;
  mediationBoundary: typeof GOVERN_MEDIATION_BOUNDARY;
}

export interface GovernedHandle<TArgs extends Record<string, unknown>, TResult> {
  (args: TArgs, meta?: GovernCallMeta): Promise<GovernCallResult<TResult>>;
  readonly mediationBoundary: typeof GOVERN_MEDIATION_BOUNDARY;
  revoke(reason?: string): void;
  isRevoked(): boolean;
  getSpentUsd(): number;
  getAuditEvents(): GovernAuditEvent[];
}

/**
 * 2-line drop-in governance wrapper:
 * ```ts
 * const safeTool = govern(myToolFn, { toolName: 'git.push', policy: { allowedTools: ['git.push'], approvalRequiredTools: ['git.push'] } });
 * const res = await safeTool({ branch: 'feat' }, { decisionReceipt });
 * ```
 */
export function govern<TArgs extends Record<string, unknown>, TResult>(
  fn: (args: TArgs) => Promise<TResult> | TResult,
  options: GovernOptions = {},
): GovernedHandle<TArgs, TResult> {
  const toolName = (options.toolName || fn.name || 'wrapped_tool').trim();
  const policy: GovernPolicy = {
    schemaVersion: GOVERN_POLICY_SCHEMA_VERSION,
    defaultEffect: 'deny',
    maxSpendUsd: 0,
    ...(options.policy ?? {}),
  };
  let revoked = false;
  let cumulativeSpendUsd = 0;
  const auditEvents: GovernAuditEvent[] = [];

  const wrapped = (async (args: TArgs, meta?: GovernCallMeta): Promise<GovernCallResult<TResult>> => {
    const resource = meta?.resource ?? `tool:${toolName}`;
    const spendUsd = meta?.spendUsd ?? 0;
    const termsDigest = computeRequestTermsDigest({
      title: `Invoke ${toolName}`,
      category: 'govern_tool',
      terms: { tool: toolName, resource, spendUsd, args },
    });

    let hasVerifiedReceipt = false;
    let receiptApproved = false;
    let receiptTermsDigestMatches = false;

    if (meta?.decisionReceipt) {
      if (options.bridge) {
        const check = await options.bridge.requireApproval({
          title: `Invoke ${toolName}`,
          category: 'govern_tool',
          terms: { tool: toolName, resource, spendUsd, args },
          spendUsd,
          decisionReceipt: meta.decisionReceipt,
        });
        hasVerifiedReceipt = true;
        receiptApproved = check.ok || meta.decisionReceipt.payload.decision === 'approved';
        receiptTermsDigestMatches = check.ok || check.code !== 'TERMS_DIGEST_MISMATCH';
        if (!check.ok && check.code !== 'DECISION_DENIED' && check.code !== 'TERMS_DIGEST_MISMATCH') {
          hasVerifiedReceipt = false;
        }
      } else {
        // Without a cryptographic bridge configured, never treat an unverified receipt as verified!
        hasVerifiedReceipt = false;
      }
    } else if (options.approvalServerUrl && matchesAnyPattern(toolName, policy.approvalRequiredTools)) {
      const fetchFn = options.fetchFn ?? globalThis.fetch;
      try {
        const res = await fetchFn(`${options.approvalServerUrl.replace(/\/+$/, '')}/api/govern/check`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tool: toolName, resource, spendUsd, termsDigest }),
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            hasVerifiedReceipt?: boolean;
            receiptApproved?: boolean;
            receiptTermsDigestMatches?: boolean;
          };
          hasVerifiedReceipt = Boolean(data.hasVerifiedReceipt);
          receiptApproved = Boolean(data.receiptApproved);
          receiptTermsDigestMatches = Boolean(data.receiptTermsDigestMatches);
        }
      } catch {
        // Fail closed on unreachable approval server
      }
    }

    const decision = evaluateGovernPolicy(policy, {
      tool: toolName,
      resource,
      spendUsd,
      cumulativeSpendUsd,
      killSwitchActive: revoked,
      hasVerifiedReceipt,
      receiptApproved,
      receiptTermsDigestMatches,
    });

    const ev: GovernAuditEvent = {
      timestamp: new Date().toISOString(),
      tool: toolName,
      resource,
      spendUsd,
      allowed: decision.allowed,
      code: decision.code,
      termsDigest,
    };
    auditEvents.push(ev);
    options.onEvent?.(ev);

    if (!decision.allowed) {
      return {
        ok: false,
        code: decision.code,
        error: decision.reason,
        termsDigest,
        mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
      };
    }

    cumulativeSpendUsd += spendUsd;
    const result = await fn(args);
    return {
      ok: true,
      code: decision.code,
      result,
      termsDigest,
      mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
    };
  }) as GovernedHandle<TArgs, TResult>;

  Object.defineProperty(wrapped, 'mediationBoundary', {
    value: GOVERN_MEDIATION_BOUNDARY,
    enumerable: true,
  });
  wrapped.revoke = () => {
    revoked = true;
  };
  wrapped.isRevoked = () => revoked;
  wrapped.getSpentUsd = () => cumulativeSpendUsd;
  wrapped.getAuditEvents = () => [...auditEvents];

  return wrapped;
}
