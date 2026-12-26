// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * 2-Line Drop-In `govern()` Facade & Canonical Fail-Closed Policy Evaluator (Phase 44 Sprint 44.0.3 + 44.0.5).
 *
 * Implements the single authoritative `agent-os-govern-policy/v1` evaluation contract
 * shared across TypeScript, Python, Go, and Rust (`spec/conformance/govern-policy-v1.json`).
 *
 * Security & monetary invariants:
 * - Absent `maxSpendUsd` ALWAYS enforces Browse-Only `$0` inside `evaluateGovernPolicy` itself.
 * - Negative, NaN, or non-finite `maxSpendUsd` / `defaultEffect` fails closed (`INVALID_POLICY`).
 * - Negative, NaN, or non-finite `spendUsd` / `cumulativeSpendUsd` fails closed (`INVALID_SPEND_AMOUNT`).
 * - Exact integer micro-USD accounting (`1 USD = 1_000_000 micro-USD`) eliminates IEEE-754 drift.
 * - Atomic reservation before invoking the wrapped tool (with explicit per-handle or shared
 *   `GovernBudgetLedger`) prevents concurrent calls from exceeding spend caps or racing `revoke()`.
 * - Policy is deep-cloned and frozen on construction so caller mutations after `govern()` have zero effect.
 * - Real cryptographic `DecisionReceipt` verification against authoritative trusted signer keys
 *   (or remote Panel/Lobby endpoint returning a signed receipt verified locally against pinned keys,
 *   exact termsDigest, freshness/expiry, revocation, and single-use replay ledger). Never trusts
 *   unsigned boolean flags from an arbitrary remote endpoint.
 */

import type { KeyObject } from 'node:crypto';
import {
  computeRequestTermsDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
  type HybridDecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import type { AgentOsGovernanceBridge } from './index.js';

export const GOVERN_POLICY_SCHEMA_VERSION = 'agent-os-govern-policy/v1' as const;
export const GOVERN_DEFAULT_RECEIPT_MAX_AGE_MS = 5 * 60_000;
export const GOVERN_RECEIPT_CLOCK_SKEW_MS = 30_000;
const MICRO_USD_SCALE = 1_000_000;
const MAX_SAFE_USD = 1_000_000_000; // $1B USD = 1e15 micro-USD (safe integer across TS/Python/Go/Rust)

export const GOVERN_MEDIATION_BOUNDARY =
  'Mediates wrapped tool calls, MCP traffic, child process OS confinement, and declared approval gates; does not mediate opaque uninstrumented in-memory library internals.' as const;

export interface GovernPolicy {
  schemaVersion?: typeof GOVERN_POLICY_SCHEMA_VERSION;
  defaultEffect?: 'deny' | 'allow';
  /** Maximum cumulative USD spend (defaults strictly to 0 = Browse-Only $0 when omitted). */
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
  /** Internal deterministic conformance-vector flags (NOT exposed on production wrapper call signatures). */
  hasVerifiedReceipt?: boolean;
  receiptApproved?: boolean;
  receiptTermsDigestMatches?: boolean;
}

export type GovernDecisionCode =
  | 'INVALID_POLICY'
  | 'INVALID_INVOCATION'
  | 'KILL_SWITCH_ACTIVE'
  | 'INVALID_SPEND_AMOUNT'
  | 'SPEND_CAP_EXCEEDED'
  | 'TOOL_DENIED'
  | 'RESOURCE_DENIED'
  | 'RESOURCE_NOT_ALLOWED'
  | 'TOOL_NOT_ALLOWED'
  | 'APPROVAL_REQUIRED'
  | 'NO_TRUSTED_SIGNERS_CONFIGURED'
  | 'UNTRUSTED_RECEIPT_SIGNER'
  | 'RECEIPT_EXPIRED'
  | 'RECEIPT_REPLAYED'
  | 'SIGNER_REVOKED'
  | 'REMOTE_APPROVAL_UNVERIFIED'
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

/** Fail-safe micro-USD conversion for spend amounts: any value > 0 rounds UP (>= 1 micro-USD) to prevent sub-micro-USD salami slicing. */
function spendToMicroUsd(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_SAFE_USD) return null;
  if (value === 0) return 0;
  const scaled = value * MICRO_USD_SCALE;
  const nearest = Math.floor(scaled + 0.5);
  if (nearest > 0 && Math.abs(scaled - nearest) <= 1e-6) return nearest;
  const ceiled = Math.max(1, Math.ceil(scaled));
  return Number.isSafeInteger(ceiled) ? ceiled : null;
}

/** Fail-safe micro-USD conversion for caps: fractional sub-micro-USD caps round DOWN so caps never loosen. */
function capToMicroUsd(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_SAFE_USD) return null;
  if (value === 0) return 0;
  const scaled = value * MICRO_USD_SCALE;
  const nearest = Math.floor(scaled + 0.5);
  if (Math.abs(scaled - nearest) <= 1e-6) return nearest;
  const floored = Math.floor(scaled);
  return Number.isSafeInteger(floored) && floored >= 0 ? floored : null;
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

function cloneAndFreezePolicy(raw: GovernPolicy | undefined): Readonly<GovernPolicy> {
  const src = raw ?? {};
  const copy: GovernPolicy = {
    schemaVersion: src.schemaVersion ?? GOVERN_POLICY_SCHEMA_VERSION,
    defaultEffect: src.defaultEffect === undefined || src.defaultEffect === null || (src.defaultEffect as string) === '' ? 'deny' : src.defaultEffect,
    maxSpendUsd: src.maxSpendUsd === undefined || src.maxSpendUsd === null ? 0 : src.maxSpendUsd,
    deniedTools: Array.isArray(src.deniedTools) ? [...src.deniedTools.map(String)] : [],
    allowedTools: Array.isArray(src.allowedTools) ? [...src.allowedTools.map(String)] : [],
    approvalRequiredTools: Array.isArray(src.approvalRequiredTools) ? [...src.approvalRequiredTools.map(String)] : [],
    deniedResourcePrefixes: Array.isArray(src.deniedResourcePrefixes) ? [...src.deniedResourcePrefixes.map(String)] : [],
    allowedResourcePrefixes: Array.isArray(src.allowedResourcePrefixes) ? [...src.allowedResourcePrefixes.map(String)] : [],
  };
  Object.freeze(copy.deniedTools);
  Object.freeze(copy.allowedTools);
  Object.freeze(copy.approvalRequiredTools);
  Object.freeze(copy.deniedResourcePrefixes);
  Object.freeze(copy.allowedResourcePrefixes);
  return Object.freeze(copy);
}

/**
 * Deterministic single-source-of-truth evaluator matching `spec/conformance/govern-policy-v1.json`
 * identically across TypeScript, Python, Go, and Rust.
 *
 * Always validates policy schema (`defaultEffect`, `maxSpendUsd` defaulting strictly to `$0`),
 * both immediate and cumulative spend amounts, and uses exact micro-USD integer arithmetic.
 */
export function evaluateGovernPolicy(
  policy: GovernPolicy,
  invocation: GovernPolicyInvocation,
): GovernPolicyDecision {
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

  if (!policy || typeof policy !== 'object') {
    return deny('INVALID_POLICY', 'Policy must be an object.');
  }
  const rawDefault = policy.defaultEffect;
  if (rawDefault !== undefined && rawDefault !== null && (rawDefault as string) !== '' && rawDefault !== 'deny' && rawDefault !== 'allow') {
    return deny('INVALID_POLICY', `Invalid defaultEffect "${String(rawDefault)}"; must be "deny" or "allow".`);
  }
  const effectiveDefault: 'deny' | 'allow' = rawDefault === 'allow' ? 'allow' : 'deny';

  // Absent/null maxSpendUsd enforces Browse-Only $0 default fail-closed across all 4 SDKs!
  const effectiveCapMicros =
    policy.maxSpendUsd === undefined || policy.maxSpendUsd === null ? 0 : capToMicroUsd(policy.maxSpendUsd);
  if (effectiveCapMicros === null) {
    return deny('INVALID_POLICY', `Invalid maxSpendUsd (${String(policy.maxSpendUsd)}); must be a finite number in [0, ${MAX_SAFE_USD}].`);
  }

  const tool = String(invocation?.tool ?? '').trim();
  if (!tool) {
    return deny('INVALID_INVOCATION', 'Invocation tool name must be non-empty.');
  }
  const resource = String(invocation.resource ?? '').trim();

  if (invocation.killSwitchActive) {
    return deny('KILL_SWITCH_ACTIVE', `Kill switch is active; blocked "${tool}".`);
  }

  const spendMicros = spendToMicroUsd(invocation.spendUsd ?? 0);
  if (spendMicros === null) {
    return deny('INVALID_SPEND_AMOUNT', `Spend amount must be a finite number in [0, ${MAX_SAFE_USD}] (got ${String(invocation.spendUsd)}).`);
  }
  const cumulativeMicros = spendToMicroUsd(invocation.cumulativeSpendUsd ?? 0);
  if (cumulativeMicros === null) {
    return deny(
      'INVALID_SPEND_AMOUNT',
      `Cumulative spend must be a finite number in [0, ${MAX_SAFE_USD}] (got ${String(invocation.cumulativeSpendUsd)}).`,
    );
  }
  if (cumulativeMicros + spendMicros > effectiveCapMicros) {
    return deny(
      'SPEND_CAP_EXCEEDED',
      `Projected spend $${((cumulativeMicros + spendMicros) / MICRO_USD_SCALE).toFixed(4)} exceeds cap $${(effectiveCapMicros / MICRO_USD_SCALE).toFixed(2)}.`,
    );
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
  if (effectiveDefault === 'allow') {
    return allow('ALLOWED_BY_DEFAULT', `Tool "${tool}" permitted by defaultEffect=allow.`);
  }
  return deny('DEFAULT_DENY', `Tool "${tool}" denied by fail-closed defaultEffect=deny.`);
}

/**
 * Atomic micro-USD budget ledger supporting explicit per-handle or shared multi-tool spend caps,
 * atomic reservation before tool execution, settlement/rollback, single-use receipt replay
 * tracking, and synchronized kill-switch revocation.
 */
export class GovernBudgetLedger {
  readonly scope: 'handle' | 'shared';
  readonly capMicros: number;
  private spentMicros = 0;
  private reservedMicros = 0;
  private revoked = false;
  private readonly usedReceiptDigests = new Set<string>();

  constructor(options: { maxSpendUsd?: number; scope?: 'handle' | 'shared' } = {}) {
    this.scope = options.scope ?? 'shared';
    const cap = capToMicroUsd(options.maxSpendUsd ?? 0);
    if (cap === null) {
      throw new Error(`INVALID_POLICY: GovernBudgetLedger maxSpendUsd must be finite in [0, ${MAX_SAFE_USD}] (got ${String(options.maxSpendUsd)}).`);
    }
    this.capMicros = cap;
  }

  revoke(): void {
    this.revoked = true;
  }

  isRevoked(): boolean {
    return this.revoked;
  }

  getSpentUsd(): number {
    return this.spentMicros / MICRO_USD_SCALE;
  }

  getCommittedAndReservedUsd(): number {
    return (this.spentMicros + this.reservedMicros) / MICRO_USD_SCALE;
  }

  hasConsumedReceipt(digest: string): boolean {
    return this.usedReceiptDigests.has(digest.toLowerCase());
  }

  /** Atomically checks revocation + cap + replay and reserves spend in one synchronous step. */
  atomicReserve(params: {
    spendUsd: number;
    receiptDigest?: string;
    allowReplay?: boolean;
  }): { ok: true; reservationMicros: number } | { ok: false; code: GovernDecisionCode; reason: string } {
    if (this.revoked) {
      return { ok: false, code: 'KILL_SWITCH_ACTIVE', reason: 'Budget ledger has been revoked.' };
    }
    const micros = spendToMicroUsd(params.spendUsd);
    if (micros === null) {
      return { ok: false, code: 'INVALID_SPEND_AMOUNT', reason: `Invalid spend amount ${String(params.spendUsd)}.` };
    }
    if (this.spentMicros + this.reservedMicros + micros > this.capMicros) {
      return {
        ok: false,
        code: 'SPEND_CAP_EXCEEDED',
        reason: `Atomic spend reservation $${((this.spentMicros + this.reservedMicros + micros) / MICRO_USD_SCALE).toFixed(4)} exceeds cap $${(this.capMicros / MICRO_USD_SCALE).toFixed(2)}.`,
      };
    }
    if (params.receiptDigest && !params.allowReplay) {
      const key = params.receiptDigest.toLowerCase();
      if (this.usedReceiptDigests.has(key)) {
        return { ok: false, code: 'RECEIPT_REPLAYED', reason: `DecisionReceipt "${key.slice(0, 16)}…" was already consumed.` };
      }
      this.usedReceiptDigests.add(key);
    }
    this.reservedMicros += micros;
    return { ok: true, reservationMicros: micros };
  }

  settle(reservationMicros: number): void {
    this.reservedMicros = Math.max(0, this.reservedMicros - reservationMicros);
    this.spentMicros += reservationMicros;
  }

  rollback(reservationMicros: number): void {
    this.reservedMicros = Math.max(0, this.reservedMicros - reservationMicros);
  }
}

export interface GovernAuditEvent {
  timestamp: string;
  tool: string;
  resource: string;
  spendUsd: number;
  allowed: boolean;
  code: GovernDecisionCode | string;
  termsDigest: string;
  budgetScope: 'handle' | 'shared';
}

export interface GovernOptions {
  toolName?: string;
  policy?: GovernPolicy;
  /** Authoritative workspace/scope identifier bound into canonical terms_digest & receipt lobby_id. */
  scopeId?: string;
  /** Trusted operator signer keys (Ed25519 / ES256) used to verify real DecisionReceipts fail-closed. */
  trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
  /** Revoked signer IDs or public keys refused even if cryptographically signed. */
  revokedSigners?: ReadonlySet<string> | readonly string[];
  /** Optional dynamic revocation check. */
  isSignerRevoked?: (signerId: string, publicKey?: string) => Promise<boolean> | boolean;
  /** Maximum accepted receipt age in ms (default 5 min). */
  maxReceiptAgeMs?: number;
  /** Whether a single receipt may be reused across calls (default strictly false = single-use). */
  allowReceiptReplay?: boolean;
  /** Optional shared atomic budget ledger across multiple governed handles (defaults to isolated per-handle ledger). */
  budgetLedger?: GovernBudgetLedger;
  /** Whether to rollback reserved budget if wrapped callback throws before completing (default false = fail-safe keep reserved unless caller opts in). */
  rollbackBudgetOnError?: boolean;
  bridge?: AgentOsGovernanceBridge;
  /**
   * Optional trusted Panel/Lobby approval endpoint (must be `https:` or loopback `127.0.0.1`/`localhost`).
   * MUST return a signed `decisionReceipt` which is verified locally against `trustedPublicKeys`!
   */
  approvalServerUrl?: string;
  /** Optional authenticated headers (e.g. `Authorization` / `X-Agent-OS-Operator-Session`) sent to `approvalServerUrl`. */
  approvalServerHeaders?: Record<string, string>;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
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
  budgetScope: 'handle' | 'shared';
  mediationBoundary: typeof GOVERN_MEDIATION_BOUNDARY;
}

export interface GovernedHandle<TArgs extends Record<string, unknown>, TResult> {
  (args: TArgs, meta?: GovernCallMeta): Promise<GovernCallResult<TResult>>;
  readonly mediationBoundary: typeof GOVERN_MEDIATION_BOUNDARY;
  readonly budgetScope: 'handle' | 'shared';
  revoke(reason?: string): void;
  isRevoked(): boolean;
  getSpentUsd(): number;
  getAuditEvents(): GovernAuditEvent[];
}

function isTrustedApprovalEndpoint(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:') {
      const h = u.hostname.toLowerCase();
      return h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 2-line drop-in governance wrapper with fail-closed signed receipt verification, atomic
 * micro-USD budget enforcement (per-handle or shared), policy-mutation immunity, and revocation.
 */
export function govern<TArgs extends Record<string, unknown>, TResult>(
  fn: (args: TArgs) => Promise<TResult> | TResult,
  options: GovernOptions = {},
): GovernedHandle<TArgs, TResult> {
  const toolName = (options.toolName || fn.name || 'wrapped_tool').trim();
  const frozenPolicy = cloneAndFreezePolicy(options.policy);
  const policyCapMicros = capToMicroUsd(frozenPolicy.maxSpendUsd ?? 0);
  const ledger =
    options.budgetLedger ??
    new GovernBudgetLedger({
      maxSpendUsd: policyCapMicros !== null ? policyCapMicros / MICRO_USD_SCALE : 0,
      scope: 'handle',
    });
  const budgetScope = ledger.scope;
  const trustedKeys: ReadonlyArray<KeyObject | string> = [
    ...(options.trustedPublicKeys ?? []),
    ...(options.bridge?.trustedPublicKeys ?? []),
  ];
  const revokedSignerSet = new Set<string>(
    options.revokedSigners ? Array.from(options.revokedSigners) : [],
  );
  const maxReceiptAgeMs = Math.max(1_000, Math.min(options.maxReceiptAgeMs ?? GOVERN_DEFAULT_RECEIPT_MAX_AGE_MS, 24 * 60 * 60_000));
  const nowMs = options.nowMs ?? Date.now;
  let handleRevoked = false;
  const auditEvents: GovernAuditEvent[] = [];

  const verifyRealReceipt = async (
    receipt: DecisionReceipt,
    termsDigest: string,
  ): Promise<
    | { ok: true; approved: boolean; termsMatch: boolean; receiptDigest: string }
    | { ok: false; code: GovernDecisionCode; reason: string }
  > => {
    if (trustedKeys.length === 0) {
      return { ok: false, code: 'NO_TRUSTED_SIGNERS_CONFIGURED', reason: 'No trustedPublicKeys configured for receipt verification.' };
    }
    const payload = receipt?.payload;
    if (!payload || typeof payload !== 'object') {
      return { ok: false, code: 'APPROVAL_REQUIRED', reason: 'Malformed DecisionReceipt payload.' };
    }
    if (options.scopeId && payload.lobby_id !== options.scopeId) {
      return {
        ok: false,
        code: 'TERMS_DIGEST_MISMATCH',
        reason: `Receipt lobby_id "${payload.lobby_id}" does not match scopeId "${options.scopeId}".`,
      };
    }
    const signerId = String(receipt.signer?.id ?? '');
    const signerPub = typeof receipt.signer?.public_key === 'string' ? receipt.signer.public_key : undefined;
    if (revokedSignerSet.has(signerId) || (signerPub && revokedSignerSet.has(signerPub))) {
      return { ok: false, code: 'SIGNER_REVOKED', reason: `Receipt signer "${signerId}" has been revoked.` };
    }
    if (options.isSignerRevoked && (await options.isSignerRevoked(signerId, signerPub))) {
      return { ok: false, code: 'SIGNER_REVOKED', reason: `Receipt signer "${signerId}" is revoked.` };
    }
    // Check freshness / expiry
    const currentMs = nowMs();
    const decidedAtMs = Date.parse(String(payload.decided_at ?? ''));
    if (!Number.isFinite(decidedAtMs) || decidedAtMs > currentMs + GOVERN_RECEIPT_CLOCK_SKEW_MS || currentMs - decidedAtMs > maxReceiptAgeMs) {
      return { ok: false, code: 'RECEIPT_EXPIRED', reason: 'DecisionReceipt decided_at is missing, in the future, or expired.' };
    }
    // Verify signature against pinned keys (without checking termsDigest first so we distinguish UNTRUSTED vs TERMS_DIGEST_MISMATCH)
    const sigCheck = await verifyDecisionReceipt(receipt, {
      trustedPublicKeys: trustedKeys,
      requireTrustedSigner: true,
    });
    if (!sigCheck.valid) {
      const reason = String(sigCheck.reason ?? 'UNTRUSTED_RECEIPT_SIGNER');
      const code: GovernDecisionCode = reason.includes('UNTRUSTED')
        ? 'UNTRUSTED_RECEIPT_SIGNER'
        : reason.includes('NO_TRUSTED')
          ? 'NO_TRUSTED_SIGNERS_CONFIGURED'
          : 'APPROVAL_REQUIRED';
      return { ok: false, code, reason: `DecisionReceipt verification failed: ${reason}.` };
    }
    const receiptDigest = String(receipt.payload_digest ?? '').toLowerCase();
    if (!options.allowReceiptReplay && ledger.hasConsumedReceipt(receiptDigest)) {
      return { ok: false, code: 'RECEIPT_REPLAYED', reason: `DecisionReceipt "${receiptDigest.slice(0, 16)}…" was already used.` };
    }
    const termsMatch = String(payload.terms_digest ?? '').toLowerCase() === termsDigest.toLowerCase();
    return {
      ok: true,
      approved: payload.decision === 'approved',
      termsMatch,
      receiptDigest,
    };
  };

  const wrapped = (async (args: TArgs, meta?: GovernCallMeta): Promise<GovernCallResult<TResult>> => {
    const resource = meta?.resource ?? `tool:${toolName}`;
    const spendUsd = meta?.spendUsd ?? 0;
    const termsDigest = computeRequestTermsDigest({
      title: `Invoke ${toolName}`,
      category: 'govern_tool',
      terms: {
        ...(options.scopeId ? { scopeId: options.scopeId } : {}),
        tool: toolName,
        resource,
        spendUsd,
        args,
      },
    });

    const recordAndDeny = (code: GovernDecisionCode | string, error: string): GovernCallResult<TResult> => {
      const ev: GovernAuditEvent = {
        timestamp: new Date(nowMs()).toISOString(),
        tool: toolName,
        resource,
        spendUsd,
        allowed: false,
        code,
        termsDigest,
        budgetScope,
      };
      auditEvents.push(ev);
      options.onEvent?.(ev);
      return { ok: false, code, error, termsDigest, budgetScope, mediationBoundary: GOVERN_MEDIATION_BOUNDARY };
    };

    if (handleRevoked || ledger.isRevoked()) {
      return recordAndDeny('KILL_SWITCH_ACTIVE', `Kill switch is active; blocked "${toolName}".`);
    }
    if (spendToMicroUsd(spendUsd) === null) {
      return recordAndDeny('INVALID_SPEND_AMOUNT', `Spend amount must be a finite number in [0, ${MAX_SAFE_USD}] (got ${String(spendUsd)}).`);
    }

    let candidateReceipt: DecisionReceipt | undefined = meta?.decisionReceipt;

    // Remote approval server MUST be trusted (HTTPS/loopback) and return a real signed DecisionReceipt verified locally!
    if (!candidateReceipt && options.approvalServerUrl && matchesAnyPattern(toolName, frozenPolicy.approvalRequiredTools)) {
      if (!isTrustedApprovalEndpoint(options.approvalServerUrl)) {
        return recordAndDeny('REMOTE_APPROVAL_UNVERIFIED', 'Remote approvalServerUrl must use https: or loopback http://127.0.0.1.');
      }
      const fetchFn = options.fetchFn ?? globalThis.fetch;
      try {
        const res = await fetchFn(`${options.approvalServerUrl.replace(/\/+$/, '')}/api/govern/check`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(options.approvalServerHeaders ?? {}) },
          body: JSON.stringify({ tool: toolName, resource, spendUsd, termsDigest, ...(options.scopeId ? { scopeId: options.scopeId } : {}) }),
          redirect: 'error',
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          return recordAndDeny('REMOTE_APPROVAL_UNVERIFIED', `Remote approval server returned HTTP ${res.status}.`);
        }
        const data = (await res.json()) as { decisionReceipt?: DecisionReceipt; decision_receipt?: DecisionReceipt };
        const returnedReceipt = data.decisionReceipt ?? data.decision_receipt;
        if (!returnedReceipt || typeof returnedReceipt !== 'object') {
          return recordAndDeny(
            'REMOTE_APPROVAL_UNVERIFIED',
            'Remote approval server did not return a signed DecisionReceipt (unsigned boolean flags are refused).',
          );
        }
        candidateReceipt = returnedReceipt;
      } catch {
        return recordAndDeny('REMOTE_APPROVAL_UNVERIFIED', 'Remote approval server request failed (fail-closed).');
      }
    }

    let hasVerifiedReceipt = false;
    let receiptApproved = false;
    let receiptTermsDigestMatches = false;
    let verifiedReceiptDigest: string | undefined;

    if (candidateReceipt) {
      const rCheck = await verifyRealReceipt(candidateReceipt, termsDigest);
      if (!rCheck.ok) {
        return recordAndDeny(rCheck.code, rCheck.reason);
      }
      hasVerifiedReceipt = true;
      receiptApproved = rCheck.approved;
      receiptTermsDigestMatches = rCheck.termsMatch;
      verifiedReceiptDigest = rCheck.receiptDigest;
    }

    // Re-check revocation & evaluate policy against current atomic ledger state (post any await!)
    const decision = evaluateGovernPolicy(frozenPolicy, {
      tool: toolName,
      resource,
      spendUsd,
      cumulativeSpendUsd: ledger.getCommittedAndReservedUsd(),
      killSwitchActive: handleRevoked || ledger.isRevoked(),
      hasVerifiedReceipt,
      receiptApproved,
      receiptTermsDigestMatches,
    });

    if (!decision.allowed) {
      return recordAndDeny(decision.code, decision.reason);
    }

    // Atomic reservation (checks revoke, cap, and single-use replay synchronously before executing callback!)
    const reservation = ledger.atomicReserve({
      spendUsd,
      receiptDigest: verifiedReceiptDigest,
      allowReplay: options.allowReceiptReplay === true,
    });
    if (!reservation.ok) {
      return recordAndDeny(reservation.code, reservation.reason);
    }

    const ev: GovernAuditEvent = {
      timestamp: new Date(nowMs()).toISOString(),
      tool: toolName,
      resource,
      spendUsd,
      allowed: true,
      code: decision.code,
      termsDigest,
      budgetScope,
    };
    auditEvents.push(ev);
    options.onEvent?.(ev);

    try {
      const result = await fn(args);
      ledger.settle(reservation.reservationMicros);
      return {
        ok: true,
        code: decision.code,
        result,
        termsDigest,
        budgetScope,
        mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
      };
    } catch (err) {
      if (options.rollbackBudgetOnError) {
        ledger.rollback(reservation.reservationMicros);
      } else {
        ledger.settle(reservation.reservationMicros);
      }
      throw err;
    }
  }) as GovernedHandle<TArgs, TResult>;

  Object.defineProperty(wrapped, 'mediationBoundary', {
    value: GOVERN_MEDIATION_BOUNDARY,
    enumerable: true,
  });
  Object.defineProperty(wrapped, 'budgetScope', {
    value: budgetScope,
    enumerable: true,
  });
  wrapped.revoke = () => {
    handleRevoked = true;
    if (budgetScope === 'handle') ledger.revoke();
  };
  wrapped.isRevoked = () => handleRevoked || ledger.isRevoked();
  wrapped.getSpentUsd = () => ledger.getSpentUsd();
  wrapped.getAuditEvents = () => [...auditEvents];

  return wrapped;
}
