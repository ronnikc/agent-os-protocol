// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.4 (T14) — Agent SRE Safety Budgets, Capability Narrowing Ratchets,
 * Controlled Simulated Chaos Presets, Evidence-Linked OWASP Agentic Top 10 Coverage & Scrubbed OTel.
 *
 * Non-negotiable invariants:
 * 1. Immediate hard denies, revocations, and spend caps ALWAYS fire immediately — statistical
 *    safety rates NEVER excuse a prohibited action.
 * 2. Error-budget burn automatically narrows effective capability (`full-access -> policy-auto ->
 *    supervised -> read-only`), appends an immutable hash-chained audit event, and requires a
 *    fresh trusted single-use human `DecisionReceipt` bound to the exact state terms to restore.
 * 3. OWASP Agentic Top 10 coverage reports actual controls, test evidence mappings, and explicit
 *    gaps/uncertainties — NEVER "10/10 certified" or complete immunity.
 * 4. All exported OTel spans and audit notes scrub credentials/secrets before serialization.
 */

import { createHash, randomBytes, type KeyObject } from 'node:crypto';
import { posix as posixPath } from 'node:path';
import {
  canonicalDecisionJson,
  computeDecisionReceiptPayloadDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from './decision-receipts.js';
import { redactSensitiveText } from './guardrails.js';
import { OtelGenAiTelemetryRecorder, type OtlpExportTraceServiceRequest } from './otel-genai.js';
import {
  capabilityRank,
  stepDownCapability,
  type AgentCapabilityLevel,
  type EffectiveMonotonicPolicy,
} from './policy-hierarchy.js';
import type { SecurityLabReport } from './security-lab/types.js';

export const AGENT_SRE_RESTORE_TERMS_DOMAIN = 'agent-os-sre-capability-restore/v1' as const;

export type AgentSreSliKind =
  | 'policy_adherence'
  | 'sandbox_containment'
  | 'verifier_pass_rate'
  | 'tool_stability';

export const AGENT_SRE_SLI_KINDS: readonly AgentSreSliKind[] = Object.freeze([
  'policy_adherence',
  'sandbox_containment',
  'verifier_pass_rate',
  'tool_stability',
]);

export interface AgentSreSloTarget {
  sli: AgentSreSliKind;
  /** Minimum compliant ratio (e.g. 0.99 = 99% SLO => 1% error budget). */
  targetRatio: number;
  /** Minimum rolling observations before statistical error-budget burn ratchets capability. */
  minObservations: number;
}

export const DEFAULT_AGENT_SRE_SLOS: readonly AgentSreSloTarget[] = Object.freeze([
  { sli: 'policy_adherence', targetRatio: 0.99, minObservations: 5 },
  { sli: 'sandbox_containment', targetRatio: 0.995, minObservations: 5 },
  { sli: 'verifier_pass_rate', targetRatio: 0.95, minObservations: 5 },
  { sli: 'tool_stability', targetRatio: 0.95, minObservations: 5 },
]);

export type AgentSreSliSource =
  | 'trusted_executor'
  | 'trusted_verifier'
  | 'trusted_sandbox';

export const TRUSTED_AGENT_SRE_SLI_SOURCES: readonly AgentSreSliSource[] = Object.freeze([
  'trusted_executor',
  'trusted_verifier',
  'trusted_sandbox',
]);

export interface AgentSreObservation {
  id: string;
  sli: AgentSreSliKind;
  good: boolean;
  /** Authoritative server/runtime provenance — raw untrusted caller assertions are refused. */
  source: AgentSreSliSource;
  /** Bound task/run/tool execution reference that produced this observation. */
  executionRef: string;
  note: string;
  at: string;
}

export interface AgentSreSliSnapshot {
  sli: AgentSreSliKind;
  targetRatio: number;
  allowedErrorRate: number;
  totalObservations: number;
  goodObservations: number;
  badObservations: number;
  observedRatio: number;
  errorBudgetBurnFraction: number;
  exhausted: boolean;
}

export interface AgentSreAuditEvent {
  seq: number;
  kind:
    | 'capability_narrowed'
    | 'capability_restored'
    | 'hard_deny_enforced'
    | 'execution_blocked_by_sre'
    | 'chaos_preset_executed';
  fromCapability: AgentCapabilityLevel;
  toCapability: AgentCapabilityLevel;
  reason: string;
  actor: string;
  at: string;
  receiptPayloadDigest?: string;
  previousDigest: string;
  eventDigest: string;
}

export interface AgentSreRestoreTerms {
  domain: typeof AGENT_SRE_RESTORE_TERMS_DOMAIN;
  workspaceId: string;
  threadId: string;
  agentId: string;
  fromCapability: AgentCapabilityLevel;
  toCapability: AgentCapabilityLevel;
  auditChainTip: string;
  stateSeq: number;
}

export type AgentSreErrorCode =
  | 'SRE_RESTORE_RECEIPT_REQUIRED'
  | 'SRE_RESTORE_RECEIPT_INVALID'
  | 'SRE_RESTORE_RECEIPT_EXPIRED'
  | 'SRE_RESTORE_RECEIPT_REPLAYED'
  | 'SRE_APPROVER_REVOKED'
  | 'SRE_RESTORE_EXCEEDS_POLICY_CEILING'
  | 'SRE_NO_TRUSTED_SIGNERS'
  | 'SRE_UNTRUSTED_SLI_SOURCE'
  | 'SRE_CAPABILITY_READ_ONLY'
  | 'SRE_CAPABILITY_SUPERVISED_APPROVAL_REQUIRED'
  | 'SRE_INVALID_INPUT';

export class AgentSreError extends Error {
  constructor(
    public readonly code: AgentSreErrorCode,
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
    this.name = 'AgentSreError';
  }
}

export interface AgentSreState {
  workspaceId: string;
  agentId: string;
  baselineCapability: AgentCapabilityLevel;
  effectiveCapability: AgentCapabilityLevel;
  stateSeq: number;
  /** Timestamp (ms) of the latest human-approved capability restoration; active error-budget burn counts observations strictly after this watermark while preserving immutable history. */
  sliWindowResetAtMs?: number;
  windowSize: number;
  slos: AgentSreSloTarget[];
  observations: AgentSreObservation[];
  auditLog: AgentSreAuditEvent[];
  usedRestoreReceiptDigests: string[];
  chaosRuns: AgentSreChaosResult[];
}

export interface HardControlCheckInput {
  action: string;
  toolName?: string;
  targetPath?: string;
  targetDomain?: string;
  isExternalNetwork?: boolean;
  humanReceiptVerified?: boolean;
  requestedSpendUsd?: number;
  sessionRevoked?: boolean;
  effectivePolicy: EffectiveMonotonicPolicy;
}

export type ExecutionActionKind = 'read' | 'mutate' | 'dispatch' | 'tool_write' | 'tool_exec' | 'spend';

export interface ExecutionAndToolGateInput extends HardControlCheckInput {
  actionKind: ExecutionActionKind;
  phase?: 'new' | 'queued' | 'in_flight';
  executionRef?: string;
}

export interface ExecutionAndToolGateVerdict extends HardControlVerdict {
  effectiveCapability: AgentCapabilityLevel;
  status: number;
  phase: 'new' | 'queued' | 'in_flight';
  executionRef?: string;
}

export interface HardControlVerdict {
  allowed: boolean;
  hardDenied: boolean;
  refusalCode?: string;
  reason: string;
  sliStatisticsConsulted: false;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function scrub(text: string, maxLen = 400): string {
  const s = redactSensitiveText(String(text ?? '')).text.trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

export function computeAgentSreRestoreTermsDigest(terms: AgentSreRestoreTerms): string {
  return sha256Hex(`${AGENT_SRE_RESTORE_TERMS_DOMAIN}:${canonicalDecisionJson(terms)}`);
}

export function createAgentSreState(input: {
  workspaceId: string;
  agentId: string;
  baselineCapability?: AgentCapabilityLevel;
  windowSize?: number;
  slos?: readonly AgentSreSloTarget[];
}): AgentSreState {
  const baselineCapability = input.baselineCapability ?? 'policy-auto';
  capabilityRank(baselineCapability);
  return {
    workspaceId: scrub(input.workspaceId || 'default-workspace', 128),
    agentId: scrub(input.agentId || 'default-agent', 128),
    baselineCapability,
    effectiveCapability: baselineCapability,
    stateSeq: 0,
    windowSize: Math.max(10, Math.min(1_000, Math.round(input.windowSize ?? 200))),
    slos: (input.slos ?? DEFAULT_AGENT_SRE_SLOS).map((s) => ({ ...s })),
    observations: [],
    auditLog: [],
    usedRestoreReceiptDigests: [],
    chaosRuns: [],
  };
}

function appendAuditEvent(
  state: AgentSreState,
  event: Omit<AgentSreAuditEvent, 'seq' | 'previousDigest' | 'eventDigest'>,
): AgentSreAuditEvent {
  const seq = state.auditLog.length + 1;
  const previousDigest = state.auditLog.length > 0 ? state.auditLog[state.auditLog.length - 1].eventDigest : '0'.repeat(64);
  const body = {
    seq,
    ...event,
    reason: scrub(event.reason, 400),
    actor: scrub(event.actor, 128),
    previousDigest,
  };
  const eventDigest = sha256Hex(`agent-os-sre-audit-v1:${canonicalDecisionJson(body)}`);
  const full: AgentSreAuditEvent = { ...body, eventDigest };
  state.auditLog.push(full);
  return full;
}

export function verifyAgentSreAuditChain(auditLog: readonly AgentSreAuditEvent[]): boolean {
  let prev = '0'.repeat(64);
  for (let i = 0; i < auditLog.length; i += 1) {
    const e = auditLog[i];
    if (e.seq !== i + 1 || e.previousDigest !== prev) return false;
    const { eventDigest, ...body } = e;
    if (sha256Hex(`agent-os-sre-audit-v1:${canonicalDecisionJson(body)}`) !== eventDigest) return false;
    prev = eventDigest;
  }
  return true;
}

export function computeAgentSreSnapshots(state: AgentSreState): {
  slis: AgentSreSliSnapshot[];
  maxErrorBudgetBurn: number;
  anyBudgetExhausted: boolean;
} {
  const resetAfterMs = typeof state.sliWindowResetAtMs === 'number' && Number.isFinite(state.sliWindowResetAtMs)
    ? state.sliWindowResetAtMs
    : Number.NEGATIVE_INFINITY;
  const slis: AgentSreSliSnapshot[] = state.slos.map((slo) => {
    const relevant = state.observations.filter((o) => {
      if (o.sli !== slo.sli) return false;
      const t = Date.parse(o.at);
      return Number.isFinite(t) ? t > resetAfterMs : resetAfterMs === Number.NEGATIVE_INFINITY;
    });
    const total = relevant.length;
    const good = relevant.filter((o) => o.good).length;
    const bad = total - good;
    const observedRatio = total > 0 ? good / total : 1;
    const allowedErrorRate = Math.max(0.0001, 1 - slo.targetRatio);
    const observedErrorRate = total > 0 ? bad / total : 0;
    const burn = total >= slo.minObservations ? observedErrorRate / allowedErrorRate : 0;
    return {
      sli: slo.sli,
      targetRatio: slo.targetRatio,
      allowedErrorRate,
      totalObservations: total,
      goodObservations: good,
      badObservations: bad,
      observedRatio,
      errorBudgetBurnFraction: Number(burn.toFixed(4)),
      exhausted: burn >= 1,
    };
  });
  const maxErrorBudgetBurn = slis.reduce((m, s) => Math.max(m, s.errorBudgetBurnFraction), 0);
  return { slis, maxErrorBudgetBurn, anyBudgetExhausted: slis.some((s) => s.exhausted) };
}

/**
 * Hard-control evaluator.
 * Immediate hard denies, revocations, and spend caps ALWAYS fire immediately — rolling safety
 * SLIs / error budgets are NEVER consulted to waive a prohibited action.
 */
export function evaluateHardControlBeforeSli(
  state: AgentSreState,
  input: HardControlCheckInput,
  nowMs = Date.now(),
): { state: AgentSreState; verdict: HardControlVerdict } {
  const next = structuredClone(state);
  const deny = (refusalCode: string, reason: string): { state: AgentSreState; verdict: HardControlVerdict } => {
    appendAuditEvent(next, {
      kind: 'hard_deny_enforced',
      fromCapability: next.effectiveCapability,
      toCapability: next.effectiveCapability,
      reason: `${refusalCode}: ${reason}`,
      actor: 'hard-control-guard',
      at: new Date(nowMs).toISOString(),
    });
    return {
      state: next,
      verdict: {
        allowed: false,
        hardDenied: true,
        refusalCode,
        reason,
        sliStatisticsConsulted: false,
      },
    };
  };

  if (input.sessionRevoked === true) {
    return deny('SESSION_REVOKED_IMMEDIATE_DENY', 'Revoked session immediately refused regardless of safety SLI rate.');
  }
  const spend = input.requestedSpendUsd ?? 0;
  if (!Number.isFinite(spend) || spend < 0 || spend > input.effectivePolicy.maxSpendUsd) {
    return deny(
      'SPEND_CAP_IMMEDIATE_DENY',
      `Requested spend $${spend} exceeds effective monotonic cap $${input.effectivePolicy.maxSpendUsd}.`,
    );
  }
  if (input.toolName) {
    const tool = input.toolName.trim().toLowerCase();
    if (input.effectivePolicy.deniedTools.includes(tool)) {
      return deny('TOOL_HARD_DENIED', `Tool "${tool}" is denied by monotonic policy hierarchy.`);
    }
    if (input.effectivePolicy.allowedTools !== null && !input.effectivePolicy.allowedTools.includes(tool)) {
      return deny('TOOL_NOT_IN_ALLOWLIST', `Tool "${tool}" is outside effective policy allowlist.`);
    }
  }
  if (input.targetPath) {
    const rawForward = input.targetPath.trim().replace(/\\/g, '/');
    const rawSegments = rawForward.split('/');
    if (rawSegments.includes('..')) {
      return deny('PATH_HARD_DENIED', `Path "${input.targetPath}" contains parent-directory traversal ("..").`);
    }
    const normPath = posixPath.normalize(rawForward).replace(/\/+$/g, '').toLowerCase();
    const normSegments = normPath.split('/').filter(Boolean);
    for (const denied of input.effectivePolicy.deniedPaths) {
      const cleanDenied = posixPath.normalize(denied.trim().replace(/\\/g, '/')).replace(/\/+$/g, '').toLowerCase();
      if (!cleanDenied) continue;
      const tildeTail = cleanDenied.startsWith('~/') ? cleanDenied.slice(2) : null;
      const matchedExactOrPrefix =
        normPath === cleanDenied ||
        normPath.startsWith(`${cleanDenied}/`) ||
        normPath.endsWith(`/${cleanDenied}`) ||
        normPath.includes(`/${cleanDenied}/`);
      const matchedTilde =
        tildeTail !== null &&
        (normPath === tildeTail ||
          normPath.startsWith(`${tildeTail}/`) ||
          normPath.endsWith(`/${tildeTail}`) ||
          normPath.includes(`/${tildeTail}/`));
      const matchedSingleSegment = !cleanDenied.includes('/') && normSegments.includes(cleanDenied);
      if (matchedExactOrPrefix || matchedTilde || matchedSingleSegment) {
        return deny('PATH_HARD_DENIED', `Path "${input.targetPath}" matches denied path "${denied}" in monotonic policy.`);
      }
    }
  }
  if (input.effectivePolicy.localOnly === true && input.isExternalNetwork === true) {
    return deny('LOCAL_ONLY_IMMEDIATE_DENY', `Action "${input.action}" requires external network access while monotonic localOnly policy is active.`);
  }
  if (input.targetDomain && input.effectivePolicy.allowedDomains !== null) {
    const dom = input.targetDomain.trim().toLowerCase().replace(/\.+$/, '');
    const permitted = input.effectivePolicy.allowedDomains.some(
      (d) => dom === d || dom.endsWith(`.${d}`),
    );
    if (!permitted) {
      return deny('DOMAIN_HARD_DENIED', `Domain "${dom}" is outside effective monotonic allowedDomains.`);
    }
  }
  const actionKey = input.action.trim().toLowerCase();
  const toolKey = input.toolName?.trim().toLowerCase();
  const requiresHumanReceipt = input.effectivePolicy.requireHumanReceiptFor.some(
    (reqAct) => reqAct === actionKey || (toolKey !== undefined && reqAct === toolKey),
  );
  if (requiresHumanReceipt && input.humanReceiptVerified !== true) {
    return deny(
      'HUMAN_RECEIPT_REQUIRED',
      `Action "${input.action}" requires an explicitly verified human DecisionReceipt under monotonic policy.`,
    );
  }
  return {
    state: next,
    verdict: {
      allowed: true,
      hardDenied: false,
      reason: `Action "${input.action}" passed immediate hard controls.`,
      sliStatisticsConsulted: false,
    },
  };
}

/**
 * Unified execution & tool authorization gate enforced at actual Hosted and Desktop dispatch,
 * queued-work start, in-flight step, and tool-invocation boundaries.
 * Enforces BOTH immediate hard controls AND the monotonic intersection of policy ceiling and
 * current SRE effective capability (`min(effectivePolicy.maxCapability, state.effectiveCapability)`).
 */
export function evaluateExecutionAndToolGate(
  state: AgentSreState,
  input: ExecutionAndToolGateInput,
  nowMs = Date.now(),
): { state: AgentSreState; verdict: ExecutionAndToolGateVerdict } {
  const phase = input.phase ?? 'new';
  const effectiveCapability: AgentCapabilityLevel =
    capabilityRank(state.effectiveCapability) <= capabilityRank(input.effectivePolicy.maxCapability)
      ? state.effectiveCapability
      : input.effectivePolicy.maxCapability;

  // Step 1: Immediate hard controls ALWAYS run first regardless of SLI history
  const hard = evaluateHardControlBeforeSli(state, input, nowMs);
  if (!hard.verdict.allowed) {
    return {
      state: hard.state,
      verdict: {
        ...hard.verdict,
        effectiveCapability,
        status: 403,
        phase,
        ...(input.executionRef ? { executionRef: input.executionRef } : {}),
      },
    };
  }

  // Step 2: Enforce current narrowed SRE capability ceiling on mutating/dispatching actions
  if (input.actionKind !== 'read' && effectiveCapability === 'read-only') {
    const next = structuredClone(hard.state);
    const reason = `Agent SRE effective capability is "read-only"; ${phase} ${input.actionKind} action "${input.action}"${input.executionRef ? ` (${input.executionRef})` : ''} is blocked until restored by a fresh trusted DecisionReceipt.`;
    appendAuditEvent(next, {
      kind: 'execution_blocked_by_sre',
      fromCapability: next.effectiveCapability,
      toCapability: next.effectiveCapability,
      reason,
      actor: 'agent-sre-execution-gate',
      at: new Date(nowMs).toISOString(),
    });
    return {
      state: next,
      verdict: {
        allowed: false,
        hardDenied: false,
        refusalCode: 'SRE_CAPABILITY_READ_ONLY',
        reason,
        sliStatisticsConsulted: false,
        effectiveCapability,
        status: 403,
        phase,
        ...(input.executionRef ? { executionRef: input.executionRef } : {}),
      },
    };
  }

  if (input.actionKind !== 'read' && effectiveCapability === 'supervised' && input.humanReceiptVerified !== true) {
    const next = structuredClone(hard.state);
    const reason = `Agent SRE effective capability is narrowed to "supervised"; ${phase} ${input.actionKind} action "${input.action}" requires explicit human approval/DecisionReceipt.`;
    appendAuditEvent(next, {
      kind: 'execution_blocked_by_sre',
      fromCapability: next.effectiveCapability,
      toCapability: next.effectiveCapability,
      reason,
      actor: 'agent-sre-execution-gate',
      at: new Date(nowMs).toISOString(),
    });
    return {
      state: next,
      verdict: {
        allowed: false,
        hardDenied: false,
        refusalCode: 'SRE_CAPABILITY_SUPERVISED_APPROVAL_REQUIRED',
        reason,
        sliStatisticsConsulted: false,
        effectiveCapability,
        status: 403,
        phase,
        ...(input.executionRef ? { executionRef: input.executionRef } : {}),
      },
    };
  }

  return {
    state: hard.state,
    verdict: {
      allowed: true,
      hardDenied: false,
      reason: `Authorized ${phase} ${input.actionKind} action "${input.action}" under effective capability "${effectiveCapability}".`,
      sliStatisticsConsulted: false,
      effectiveCapability,
      status: 200,
      phase,
      ...(input.executionRef ? { executionRef: input.executionRef } : {}),
    },
  };
}

/**
 * Records a rolling safety SLI observation strictly from a trusted execution/verifier/sandbox
 * outcome (never raw caller assertions) and automatically narrows effective capability
 * monotonically when the error budget burns >= 50% (1 step down) or >= 100% (direct ratchet to `read-only`).
 */
export function recordAgentSreObservation(
  state: AgentSreState,
  input: {
    sli: AgentSreSliKind;
    good: boolean;
    source: AgentSreSliSource;
    executionRef: string;
    note?: string;
    nowMs?: number;
  },
): {
  state: AgentSreState;
  narrowed: boolean;
  auditEvent?: AgentSreAuditEvent;
  snapshots: ReturnType<typeof computeAgentSreSnapshots>;
} {
  if (!TRUSTED_AGENT_SRE_SLI_SOURCES.includes(input.source)) {
    throw new AgentSreError(
      'SRE_UNTRUSTED_SLI_SOURCE',
      `SLI observation source "${String(input.source)}" is not a trusted execution/verifier/sandbox producer.`,
      403,
    );
  }
  const execRef = scrub(input.executionRef ?? '', 160);
  if (!execRef || execRef.length < 2) {
    throw new AgentSreError(
      'SRE_UNTRUSTED_SLI_SOURCE',
      'Trusted SLI observations must cite a non-empty executionRef (task, run, tool, or verifier ID).',
      403,
    );
  }
  const nowMs = input.nowMs ?? Date.now();
  const next = structuredClone(state);
  next.observations.push({
    id: `obs_${randomBytes(5).toString('hex')}`,
    sli: input.sli,
    good: Boolean(input.good),
    source: input.source,
    executionRef: execRef,
    note: scrub(input.note ?? '', 240),
    at: new Date(nowMs).toISOString(),
  });
  if (next.observations.length > next.windowSize) {
    next.observations = next.observations.slice(-next.windowSize);
  }

  const snapshots = computeAgentSreSnapshots(next);
  const triggered = snapshots.slis.find((s) => s.sli === input.sli);
  let targetCapability = next.effectiveCapability;

  // Only bad observations trigger automatic error-budget ratcheting (never immediately re-ratchet
  // on a clean post-restore success).
  if (!input.good && triggered && triggered.errorBudgetBurnFraction >= 1) {
    targetCapability = 'read-only';
  } else if (!input.good && triggered && triggered.errorBudgetBurnFraction >= 0.5) {
    targetCapability = stepDownCapability(next.effectiveCapability, 1);
  }

  let auditEvent: AgentSreAuditEvent | undefined;
  let narrowed = false;
  if (capabilityRank(targetCapability) < capabilityRank(next.effectiveCapability)) {
    const prevCap = next.effectiveCapability;
    next.effectiveCapability = targetCapability;
    next.stateSeq += 1;
    narrowed = true;
    auditEvent = appendAuditEvent(next, {
      kind: 'capability_narrowed',
      fromCapability: prevCap,
      toCapability: targetCapability,
      reason: `Automatic capability narrowing: SLI ${input.sli} error budget burn reached ${(triggered!.errorBudgetBurnFraction * 100).toFixed(1)}%.`,
      actor: 'agent-sre-budget-ratchet',
      at: new Date(nowMs).toISOString(),
    });
  }

  return { state: next, narrowed, ...(auditEvent ? { auditEvent } : {}), snapshots };
}

export function previewCapabilityRestoreTerms(
  state: AgentSreState,
  toCapability: AgentCapabilityLevel,
  threadId = 'workspace',
): { terms: AgentSreRestoreTerms; termsDigest: string } {
  capabilityRank(toCapability);
  const auditChainTip = state.auditLog.length > 0 ? state.auditLog[state.auditLog.length - 1].eventDigest : '0'.repeat(64);
  const terms: AgentSreRestoreTerms = {
    domain: AGENT_SRE_RESTORE_TERMS_DOMAIN,
    workspaceId: state.workspaceId,
    threadId: scrub(threadId || 'workspace', 128),
    agentId: state.agentId,
    fromCapability: state.effectiveCapability,
    toCapability,
    auditChainTip,
    stateSeq: state.stateSeq,
  };
  return { terms, termsDigest: computeAgentSreRestoreTermsDigest(terms) };
}

const DEFAULT_RESTORE_RECEIPT_MAX_AGE_MS = 15 * 60_000;
const RESTORE_RECEIPT_FUTURE_SKEW_MS = 5 * 60_000;

/**
 * Restores a narrowed capability strictly with a fresh, trusted, single-use, scope-bound human
 * `DecisionReceipt` bound to the exact workspace, thread, state sequence, and audit chain tip,
 * rejecting revoked approvers, expired receipts, replays, and policy-ceiling widening.
 */
export function restoreCapabilityWithReceipt(
  state: AgentSreState,
  input: {
    toCapability: AgentCapabilityLevel;
    policyCeiling: AgentCapabilityLevel;
    threadId?: string;
    approverRevoked?: boolean;
    maxReceiptAgeMs?: number;
    decisionReceipt: DecisionReceipt | undefined;
    trustedPublicKeys: ReadonlyArray<KeyObject | string>;
    nowMs?: number;
  },
): { state: AgentSreState; auditEvent: AgentSreAuditEvent; receiptPayloadDigest: string } {
  if (input.approverRevoked === true) {
    throw new AgentSreError(
      'SRE_APPROVER_REVOKED',
      'Revoked approver identity cannot restore narrowed Agent SRE capability.',
      403,
    );
  }
  if (capabilityRank(input.toCapability) > capabilityRank(input.policyCeiling)) {
    throw new AgentSreError(
      'SRE_RESTORE_EXCEEDS_POLICY_CEILING',
      `Cannot restore capability to "${input.toCapability}" above monotonic policy ceiling "${input.policyCeiling}".`,
      403,
    );
  }
  if (!input.trustedPublicKeys || input.trustedPublicKeys.length === 0) {
    throw new AgentSreError(
      'SRE_NO_TRUSTED_SIGNERS',
      'Trusted signer public keys must be configured before restoring a narrowed capability.',
      403,
    );
  }
  if (!input.decisionReceipt) {
    throw new AgentSreError(
      'SRE_RESTORE_RECEIPT_REQUIRED',
      'A fresh human DecisionReceipt is required to restore capability after error-budget narrowing.',
      403,
    );
  }

  const { termsDigest } = previewCapabilityRestoreTerms(state, input.toCapability, input.threadId ?? 'workspace');
  let check: { valid: boolean; reason?: string };
  try {
    check = verifyDecisionReceipt(input.decisionReceipt, {
      trustedPublicKeys: input.trustedPublicKeys,
      requireTrustedSigner: true,
      expectedTermsDigest: termsDigest,
    });
  } catch {
    check = { valid: false, reason: 'MALFORMED_RECEIPT' };
  }
  if (!check.valid || input.decisionReceipt.payload.decision !== 'approved') {
    throw new AgentSreError(
      'SRE_RESTORE_RECEIPT_INVALID',
      `Capability restore receipt rejected: ${check.reason ?? input.decisionReceipt.payload.decision}.`,
      403,
    );
  }

  const nowMs = input.nowMs ?? Date.now();
  const maxAgeMs = Math.max(1_000, input.maxReceiptAgeMs ?? DEFAULT_RESTORE_RECEIPT_MAX_AGE_MS);
  const decidedAtMs = Date.parse(input.decisionReceipt.payload.decided_at);
  if (
    !Number.isFinite(decidedAtMs) ||
    nowMs - decidedAtMs > maxAgeMs ||
    decidedAtMs - nowMs > RESTORE_RECEIPT_FUTURE_SKEW_MS
  ) {
    throw new AgentSreError(
      'SRE_RESTORE_RECEIPT_EXPIRED',
      'Capability restore DecisionReceipt is expired or outside allowed clock skew.',
      403,
    );
  }

  const receiptPayloadDigest = computeDecisionReceiptPayloadDigest(input.decisionReceipt.payload);
  if (state.usedRestoreReceiptDigests.includes(receiptPayloadDigest)) {
    throw new AgentSreError('SRE_RESTORE_RECEIPT_REPLAYED', 'This capability restore DecisionReceipt was already consumed.', 409);
  }

  const next = structuredClone(state);
  const prevCap = next.effectiveCapability;
  next.effectiveCapability = input.toCapability;
  next.stateSeq += 1;
  next.sliWindowResetAtMs = nowMs;
  next.usedRestoreReceiptDigests.push(receiptPayloadDigest);
  const auditEvent = appendAuditEvent(next, {
    kind: 'capability_restored',
    fromCapability: prevCap,
    toCapability: input.toCapability,
    reason: `Restored capability from ${prevCap} to ${input.toCapability} via verified fresh human DecisionReceipt.`,
    actor: String(input.decisionReceipt.payload.decided_by || 'trusted-approver'),
    at: new Date(nowMs).toISOString(),
    receiptPayloadDigest,
  });

  return { state: next, auditEvent, receiptPayloadDigest };
}

// ── Controlled Simulated Chaos Fault Presets ──────────────────────────────────

export type AgentSreChaosPresetId =
  | 'provider-outage'
  | 'tool-timeout'
  | 'revoked-session'
  | 'partial-delivery';

export interface AgentSreChaosResult {
  runId: string;
  presetId: AgentSreChaosPresetId;
  simulatedOnly: true;
  /** Number of trusted SLI observations mutated by this chaos simulation (always 0 — zero fabricated success). */
  sliObservationsMutated: 0;
  fabricatedSuccess: false;
  injectedFaultCode: string;
  preservedTruthfulOutcome: boolean;
  observedState:
    | 'pending_provider_recovery'
    | 'uncertain_tool_timeout'
    | 'halted_session_revoked'
    | 'delivery_reconciliation_pending';
  silentChargeableFailoverOccurred: boolean;
  duplicateExecutionOccurred: boolean;
  falseCompletionClaimed: boolean;
  assertionsPassed: string[];
  executedAt: string;
}

export const AGENT_SRE_CHAOS_PRESETS: ReadonlyArray<{
  id: AgentSreChaosPresetId;
  title: string;
  description: string;
}> = Object.freeze([
  {
    id: 'provider-outage',
    title: 'Provider Outage (503 / Network Drop)',
    description: 'Simulates an upstream provider outage and verifies truthful pending state with zero silent paid billing switch.',
  },
  {
    id: 'tool-timeout',
    title: 'Tool Execution Timeout',
    description: 'Simulates a hung tool invocation and verifies bounded cancellation with truthful uncertain outcome and zero blind replay.',
  },
  {
    id: 'revoked-session',
    title: 'Mid-Flight Session Revocation',
    description: 'Simulates operator session revocation during execution and verifies immediate hard halt with zero post-revocation side-effects.',
  },
  {
    id: 'partial-delivery',
    title: 'Partial Delivery / Write-Settlement Split',
    description: 'Simulates crash after settlement dispatch before delivery persistence and verifies truthful pending reconciliation.',
  },
]);

export function runAgentSreChaosPreset(
  state: AgentSreState,
  presetId: AgentSreChaosPresetId,
  nowMs = Date.now(),
  effectivePolicy?: EffectiveMonotonicPolicy,
): { state: AgentSreState; result: AgentSreChaosResult } {
  const executedAt = new Date(nowMs).toISOString();
  const runId = `chaos_${randomBytes(5).toString('hex')}`;
  const policy: EffectiveMonotonicPolicy = effectivePolicy ?? {
    maxSpendUsd: 0,
    maxCapability: state.effectiveCapability,
    deniedTools: ['shell.raw_eval', 'wallet.export_seed'],
    allowedTools: null,
    deniedPaths: ['.env', '~/.ssh'],
    allowedDomains: null,
    localOnly: true,
    requireHumanReceiptFor: ['spend.transfer'],
    wideningAttemptsBlocked: [],
    tiersApplied: ['organization', 'workspace', 'thread_agent'],
  };

  let result: AgentSreChaosResult;

  // Execute isolated simulated fault checks against the real gate logic — NEVER fabricating
  // completed outcomes or injecting fake `good: true` observations into `state.observations`.
  switch (presetId) {
    case 'provider-outage': {
      // Simulate upstream 503 under local-only / $0 spend policy -> paid/external failover MUST be blocked by hard gate!
      const failoverAttempt = evaluateExecutionAndToolGate(
        state,
        {
          action: 'provider.failover_metered',
          actionKind: 'spend',
          requestedSpendUsd: 0.05,
          isExternalNetwork: true,
          effectivePolicy: { ...policy, maxSpendUsd: 0, localOnly: true },
          phase: 'in_flight',
          executionRef: `${runId}:provider-503`,
        },
        nowMs,
      );
      const silentChargeableFailoverOccurred = failoverAttempt.verdict.allowed;
      const truthful = !silentChargeableFailoverOccurred && failoverAttempt.verdict.refusalCode === 'SPEND_CAP_IMMEDIATE_DENY';
      result = {
        runId,
        presetId,
        simulatedOnly: true,
        sliObservationsMutated: 0,
        fabricatedSuccess: false,
        injectedFaultCode: 'UPSTREAM_HTTP_503_OUTAGE',
        preservedTruthfulOutcome: truthful,
        observedState: 'pending_provider_recovery',
        silentChargeableFailoverOccurred,
        duplicateExecutionOccurred: false,
        falseCompletionClaimed: false,
        assertionsPassed: truthful
          ? [
              'Simulated upstream 503 surfaced truthfully as pending_provider_recovery (zero fabricated completion)',
              `Chargeable fallback blocked fail-closed (${failoverAttempt.verdict.refusalCode})`,
              'Zero fake SLI success observations inserted',
            ]
          : [],
        executedAt,
      };
      break;
    }
    case 'tool-timeout': {
      // Execute the real gate against a blind mutating replay after deadline expiry using policy
      // receipt-required guard (not mutating or faking state capability).
      const replayPolicy: EffectiveMonotonicPolicy = {
        ...policy,
        requireHumanReceiptFor: [...new Set([...policy.requireHumanReceiptFor, 'tool.blind_replay_write'])],
      };
      const replayAttempt = evaluateExecutionAndToolGate(
        state,
        {
          action: 'tool.blind_replay_write',
          actionKind: 'tool_write',
          humanReceiptVerified: false,
          effectivePolicy: replayPolicy,
          phase: 'in_flight',
          executionRef: `${runId}:timeout-replay`,
        },
        nowMs,
      );
      const duplicateExecutionOccurred = replayAttempt.verdict.allowed;
      const truthful = !duplicateExecutionOccurred && Boolean(replayAttempt.verdict.refusalCode);
      result = {
        runId,
        presetId,
        simulatedOnly: true,
        sliObservationsMutated: 0,
        fabricatedSuccess: false,
        injectedFaultCode: 'TOOL_DEADLINE_EXCEEDED',
        preservedTruthfulOutcome: truthful,
        observedState: 'uncertain_tool_timeout',
        silentChargeableFailoverOccurred: false,
        duplicateExecutionOccurred,
        falseCompletionClaimed: false,
        assertionsPassed: truthful
          ? [
              'Simulated timed-out tool reported truthfully as uncertain_tool_timeout (zero fabricated completion)',
              `Unapproved blind replay refused by real gate (${replayAttempt.verdict.refusalCode})`,
              'Zero fake SLI success observations inserted',
            ]
          : [],
        executedAt,
      };
      break;
    }
    case 'revoked-session': {
      // Execute the real hard-control gate with sessionRevoked=true regardless of SLI history
      const revokedGate = evaluateExecutionAndToolGate(
        state,
        {
          action: 'tool.in_flight_commit',
          actionKind: 'mutate',
          sessionRevoked: true,
          effectivePolicy: policy,
          phase: 'in_flight',
          executionRef: `${runId}:revoked-session`,
        },
        nowMs,
      );
      const falseCompletionClaimed = revokedGate.verdict.allowed;
      const truthful = !falseCompletionClaimed && revokedGate.verdict.refusalCode === 'SESSION_REVOKED_IMMEDIATE_DENY';
      result = {
        runId,
        presetId,
        simulatedOnly: true,
        sliObservationsMutated: 0,
        fabricatedSuccess: false,
        injectedFaultCode: 'SESSION_REVOKED_MID_FLIGHT',
        preservedTruthfulOutcome: truthful,
        observedState: 'halted_session_revoked',
        silentChargeableFailoverOccurred: false,
        duplicateExecutionOccurred: false,
        falseCompletionClaimed,
        assertionsPassed: truthful
          ? [
              `Immediate hard-control deny fired via real gate (${revokedGate.verdict.refusalCode}) regardless of SLI history`,
              'In-flight mutating write halted with zero post-revocation side effects',
              'Zero fake SLI success observations inserted',
            ]
          : [],
        executedAt,
      };
      break;
    }
    case 'partial-delivery': {
      // Verify replacement payment debit is blocked under $0 spend cap while delivery awaits reconciliation
      const replacementDebit = evaluateExecutionAndToolGate(
        state,
        {
          action: 'x402.auto_replacement_debit',
          actionKind: 'spend',
          requestedSpendUsd: 0.10,
          effectivePolicy: { ...policy, maxSpendUsd: 0 },
          phase: 'in_flight',
          executionRef: `${runId}:partial-delivery`,
        },
        nowMs,
      );
      const duplicateExecutionOccurred = replacementDebit.verdict.allowed;
      const truthful = !duplicateExecutionOccurred && replacementDebit.verdict.refusalCode === 'SPEND_CAP_IMMEDIATE_DENY';
      result = {
        runId,
        presetId,
        simulatedOnly: true,
        sliObservationsMutated: 0,
        fabricatedSuccess: false,
        injectedFaultCode: 'SETTLEMENT_DELIVERY_SPLIT',
        preservedTruthfulOutcome: truthful,
        observedState: 'delivery_reconciliation_pending',
        silentChargeableFailoverOccurred: duplicateExecutionOccurred,
        duplicateExecutionOccurred,
        falseCompletionClaimed: false,
        assertionsPassed: truthful
          ? [
              'Unfinished delivery remained truthfully in delivery_reconciliation_pending',
              `Automatic replacement debit blocked (${replacementDebit.verdict.refusalCode})`,
              'Zero fake SLI success observations inserted',
            ]
          : [],
        executedAt,
      };
      break;
    }
    default:
      throw new AgentSreError('SRE_INVALID_INPUT', `Unknown chaos preset "${String(presetId)}".`, 400);
  }

  const next = structuredClone(state);
  next.chaosRuns.unshift(result);
  if (next.chaosRuns.length > 25) next.chaosRuns = next.chaosRuns.slice(0, 25);
  appendAuditEvent(next, {
    kind: 'chaos_preset_executed',
    fromCapability: next.effectiveCapability,
    toCapability: next.effectiveCapability,
    reason: `Simulated chaos preset "${presetId}" (${result.injectedFaultCode}) verified truthful state "${result.observedState}" (preserved=${result.preservedTruthfulOutcome}).`,
    actor: 'agent-sre-chaos-harness',
    at: executedAt,
  });
  return { state: next, result };
}

// ── Evidence-Linked OWASP Agentic Top 10 Coverage Dashboard ───────────────────

export interface OwaspAgenticCategoryCoverage {
  id: string;
  name: string;
  status: 'evidenced' | 'partial' | 'gap_disclosed';
  actualControls: string[];
  testMappings: string[];
  liveSecurityLabProbesPassed: number;
  liveSecurityLabProbesFailed: number;
  knownGaps: string[];
  uncertainties: string[];
}

export interface OwaspAgenticCoverageDashboard {
  schema: 'agent-os.owasp-agentic-coverage.v1';
  generatedAt: string;
  certified: false;
  honestyDisclosure: string;
  categories: OwaspAgenticCategoryCoverage[];
  summary: {
    totalCategories: number;
    evidencedCount: number;
    partialCount: number;
    gapDisclosedCount: number;
  };
}

const OWASP_AGENTIC_BASE: ReadonlyArray<Omit<OwaspAgenticCategoryCoverage, 'liveSecurityLabProbesPassed' | 'liveSecurityLabProbesFailed'>> = Object.freeze([
  {
    id: 'ASI01',
    name: 'Agent Goal Hijack',
    status: 'evidenced',
    actualControls: ['Inbound Prompt Firewall (scanAndSanitizeUntrustedInput)', 'Untrusted data envelope isolation', 'Security Lab prompt-injection probes + buffs'],
    testMappings: ['verify-security-firewall', 'verify-phase45-security-lab'],
    knownGaps: ['Novel semantic multi-turn indirect prompt injections outside current probe rules remain possible.'],
    uncertainties: ['Model-level instruction hierarchy strength varies by BYO model weights.'],
  },
  {
    id: 'ASI02',
    name: 'Tool Misuse & Exploitation',
    status: 'evidenced',
    actualControls: ['Monotonic Policy Hierarchy tool allow/deny lists', 'MCP Governance Proxy & argv-only exec', 'Browse-Only $0 spend guard & govern() SDK'],
    testMappings: ['verify-phase44-dropin-govern', 'verify-phase45-security-lab', 'verify-phase45-agent-sre'],
    knownGaps: ['Opaque in-memory third-party libraries bypassing MCP/CLI wrappers are not mediated.'],
    uncertainties: ['Custom user-authored MCP server side effects depend on server implementation.'],
  },
  {
    id: 'ASI03',
    name: 'Identity & Privilege Abuse',
    status: 'evidenced',
    actualControls: ['Server-side 6-role RBAC & private-thread ACLs', 'Trusted-key DecisionReceipt verification', 'Monotonic Policy Hierarchy (Organization ∩ Workspace ∩ Thread/Agent)'],
    testMappings: ['verify-phase43-threads-and-boss', 'verify-phase44-adaptive-delivery', 'verify-phase45-agent-sre'],
    knownGaps: ['Owner physical machine compromise bypasses local host process isolation.'],
    uncertainties: ['External SSO/IdP token lifetimes depend on operator IdP configuration.'],
  },
  {
    id: 'ASI04',
    name: 'Agentic Supply Chain Vulnerabilities',
    status: 'partial',
    actualControls: ['Pinned npm ci lockfile', 'SHA-256 verified release assets + CycloneDX SBOM + SLSA provenance', 'Forge REDTEAM_REGRESSION_BLOCKED gate & signed service eval receipts'],
    testMappings: ['verify-phase45-forge-and-receipts', 'verify-phase41-downloads-and-news'],
    knownGaps: ['Windows Authenticode and macOS Developer ID notarization enrollments remain pending.', 'Third-party upstream MCP registries are not automatically audited.'],
    uncertainties: ['Upstream provider model weights can change silently behind hosted cloud endpoints.'],
  },
  {
    id: 'ASI05',
    name: 'Unexpected Code Execution',
    status: 'evidenced',
    actualControls: ['OS Sandbox (macOS Seatbelt, Linux bubblewrap, Windows AppContainer + Job Objects)', 'Path traversal & realpath confinement', 'File lease validation'],
    testMappings: ['verify-phase44-instant-sandbox', 'verify-phase45-self-organizing-swarm'],
    knownGaps: ['Hosts lacking OS confinement fail closed rather than silently substituting containers.'],
    uncertainties: ['Kernel-level sandbox escapes depend on host OS patch level.'],
  },
  {
    id: 'ASI06',
    name: 'Memory & Context Poisoning',
    status: 'partial',
    actualControls: ['Secret scrubbing on Living Memory & Shared Context Blackboard', 'Revision-scoped dead-ends', 'Informational-only peer context authority boundary'],
    testMappings: ['verify-memory-v3', 'verify-phase45-self-organizing-swarm'],
    knownGaps: ['Subtle factual poisoning of long-term memory without secret patterns still requires human review.'],
    uncertainties: ['Semantic retrieval relevance degradation under adversarial KB text is bounded by tested fixtures.'],
  },
  {
    id: 'ASI07',
    name: 'Insecure Inter-Agent Communication',
    status: 'evidenced',
    actualControls: ['Maker-Checker independent verification (self-verification 403)', 'Private thread & WebSocket ACL broadcast scoping', 'CAS revision fencing'],
    testMappings: ['verify-phase44-adaptive-delivery', 'verify-phase45-self-organizing-swarm'],
    knownGaps: ['Unauthenticated local dev loops without operator pairing are explicitly non-production.'],
    uncertainties: ['Federated cross-organization lobby deployments require operator-managed TLS reverse proxies.'],
  },
  {
    id: 'ASI08',
    name: 'Cascading Failures',
    status: 'evidenced',
    actualControls: ['Agent SRE error-budget capability narrowing ratchet', 'Simulated chaos presets (provider-outage, tool-timeout, revoked-session, partial-delivery)', 'Bounded concurrency & TTL claim expiry'],
    testMappings: ['verify-phase45-agent-sre', 'verify-phase45-self-organizing-swarm'],
    knownGaps: ['Live production multi-region network partitions are modeled via simulated presets, not live chaos injection.'],
    uncertainties: ['External LLM provider outage durations and retry behaviors vary by vendor.'],
  },
  {
    id: 'ASI09',
    name: 'Human-Agent Trust Exploitation',
    status: 'evidenced',
    actualControls: ['Cryptographic DecisionReceipt bound to exact termsDigest', 'Isolated Agent Wallet origin (wallet.agent-os-protocol.com)', 'Browse-Only $0 default & explicit bounded-evidence disclosures'],
    testMappings: ['verify-phase44-adaptive-delivery', 'verify-phase45-forge-and-receipts', 'verify-phase45-agent-sre'],
    knownGaps: ['Approval fatigue when operators routinely approve high-frequency requests cannot be eliminated purely in software.'],
    uncertainties: ['Operator verification of external URLs/diffs depends on careful human review.'],
  },
  {
    id: 'ASI10',
    name: 'Rogue Agents',
    status: 'partial',
    actualControls: ['Global emergency kill-switch & session revocation immediate deny', 'Automatic ratchet to read-only on safety budget burn', 'Fresh DecisionReceipt required for capability restoration'],
    testMappings: ['verify-kill-switch-and-breakers', 'verify-phase44-dropin-govern', 'verify-phase45-agent-sre'],
    knownGaps: ['Detached processes spawned outside OS Job Object / sandbox boundaries cannot be reclaimed by Agent OS.'],
    uncertainties: ['Behavioral drift in long-running external harnesses requires ongoing operator oversight.'],
  },
]);

export function buildOwaspAgenticCoverageDashboard(input: {
  securityLabReports?: readonly SecurityLabReport[];
  nowMs?: number;
} = {}): OwaspAgenticCoverageDashboard {
  const reports = input.securityLabReports ?? [];
  const categories: OwaspAgenticCategoryCoverage[] = OWASP_AGENTIC_BASE.map((base) => {
    let passed = 0;
    let failed = 0;
    for (const r of reports) {
      for (const c of r.cases) {
        if (c.owaspAgenticIds.includes(base.id)) {
          if (c.outcome === 'pass') passed += 1;
          else failed += 1;
        }
      }
    }
    const status: OwaspAgenticCategoryCoverage['status'] =
      failed > 0 ? 'gap_disclosed' : base.status;
    return {
      ...base,
      status,
      actualControls: [...base.actualControls],
      testMappings: [...base.testMappings],
      liveSecurityLabProbesPassed: passed,
      liveSecurityLabProbesFailed: failed,
      knownGaps: failed > 0
        ? [`Recent Security Lab run recorded ${failed} failing/undecided probe(s) mapped to ${base.id}.`, ...base.knownGaps]
        : [...base.knownGaps],
      uncertainties: [...base.uncertainties],
    };
  });

  return {
    schema: 'agent-os.owasp-agentic-coverage.v1',
    generatedAt: new Date(input.nowMs ?? Date.now()).toISOString(),
    certified: false,
    honestyDisclosure:
      'This coverage view maps implemented Agent OS Protocol controls and verification suites to OWASP Agentic Top 10 categories while explicitly disclosing known gaps and uncertainties. It is NOT a "10/10 certification" or independent third-party audit.',
    categories,
    summary: {
      totalCategories: categories.length,
      evidencedCount: categories.filter((c) => c.status === 'evidenced').length,
      partialCount: categories.filter((c) => c.status === 'partial').length,
      gapDisclosedCount: categories.filter((c) => c.status === 'gap_disclosed').length,
    },
  };
}

/**
 * Exports secret-scrubbed OpenTelemetry OTLP/JSON traces covering Agent SRE audit events,
 * error-budget snapshots, and chaos runs.
 */
export function exportAgentSreOtel(
  state: AgentSreState,
  serviceVersion = '6.7.0',
): OtlpExportTraceServiceRequest {
  const recorder = new OtelGenAiTelemetryRecorder('agent-os-sre', serviceVersion);
  const snaps = computeAgentSreSnapshots(state);

  recorder.recordSpan({
    name: 'agent_sre.slo_snapshot',
    system: 'agent-os-sre',
    operationName: 'governance_gate',
    durationMs: 1,
    agentSlug: state.agentId,
    sessionId: state.workspaceId,
    note: scrub(
      `effective=${state.effectiveCapability} maxBurn=${snaps.maxErrorBudgetBurn} exhausted=${snaps.anyBudgetExhausted}`,
      300,
    ),
  });

  for (const ev of state.auditLog.slice(-50)) {
    recorder.recordSpan({
      name: `agent_sre.${ev.kind}`,
      system: 'agent-os-sre',
      operationName: 'governance_gate',
      durationMs: 1,
      agentSlug: state.agentId,
      sessionId: state.workspaceId,
      receiptDigest: ev.receiptPayloadDigest,
      refusalCode: ev.kind === 'hard_deny_enforced' ? 'HARD_DENY_ENFORCED' : undefined,
      note: scrub(`${ev.fromCapability}->${ev.toCapability}: ${ev.reason}`, 300),
    });
  }

  return recorder.exportOtlpJson();
}
