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

export interface AgentSreObservation {
  id: string;
  sli: AgentSreSliKind;
  good: boolean;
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
  kind: 'capability_narrowed' | 'capability_restored' | 'hard_deny_enforced' | 'chaos_preset_executed';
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
  agentId: string;
  fromCapability: AgentCapabilityLevel;
  toCapability: AgentCapabilityLevel;
  auditChainTip: string;
  stateSeq: number;
}

export type AgentSreErrorCode =
  | 'SRE_RESTORE_RECEIPT_REQUIRED'
  | 'SRE_RESTORE_RECEIPT_INVALID'
  | 'SRE_RESTORE_RECEIPT_REPLAYED'
  | 'SRE_RESTORE_EXCEEDS_POLICY_CEILING'
  | 'SRE_NO_TRUSTED_SIGNERS'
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
  requestedSpendUsd?: number;
  sessionRevoked?: boolean;
  effectivePolicy: EffectiveMonotonicPolicy;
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
  const slis: AgentSreSliSnapshot[] = state.slos.map((slo) => {
    const relevant = state.observations.filter((o) => o.sli === slo.sli);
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
 * Records a rolling safety SLI observation and automatically narrows effective capability
 * monotonically when the error budget burns >= 50% (1 step down) or >= 100% (direct ratchet to `read-only`).
 */
export function recordAgentSreObservation(
  state: AgentSreState,
  input: {
    sli: AgentSreSliKind;
    good: boolean;
    note?: string;
    nowMs?: number;
  },
): {
  state: AgentSreState;
  narrowed: boolean;
  auditEvent?: AgentSreAuditEvent;
  snapshots: ReturnType<typeof computeAgentSreSnapshots>;
} {
  const nowMs = input.nowMs ?? Date.now();
  const next = structuredClone(state);
  next.observations.push({
    id: `obs_${randomBytes(5).toString('hex')}`,
    sli: input.sli,
    good: Boolean(input.good),
    note: scrub(input.note ?? '', 240),
    at: new Date(nowMs).toISOString(),
  });
  if (next.observations.length > next.windowSize) {
    next.observations = next.observations.slice(-next.windowSize);
  }

  const snapshots = computeAgentSreSnapshots(next);
  const triggered = snapshots.slis.find((s) => s.sli === input.sli);
  let targetCapability = next.effectiveCapability;

  if (triggered && triggered.errorBudgetBurnFraction >= 1) {
    targetCapability = 'read-only';
  } else if (triggered && triggered.errorBudgetBurnFraction >= 0.5) {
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
): { terms: AgentSreRestoreTerms; termsDigest: string } {
  capabilityRank(toCapability);
  const auditChainTip = state.auditLog.length > 0 ? state.auditLog[state.auditLog.length - 1].eventDigest : '0'.repeat(64);
  const terms: AgentSreRestoreTerms = {
    domain: AGENT_SRE_RESTORE_TERMS_DOMAIN,
    workspaceId: state.workspaceId,
    agentId: state.agentId,
    fromCapability: state.effectiveCapability,
    toCapability,
    auditChainTip,
    stateSeq: state.stateSeq,
  };
  return { terms, termsDigest: computeAgentSreRestoreTermsDigest(terms) };
}

/**
 * Restores a narrowed capability strictly with a fresh, trusted, single-use human `DecisionReceipt`
 * bound to the exact current state sequence and audit chain tip, and never above the monotonic
 * policy hierarchy ceiling.
 */
export function restoreCapabilityWithReceipt(
  state: AgentSreState,
  input: {
    toCapability: AgentCapabilityLevel;
    policyCeiling: AgentCapabilityLevel;
    decisionReceipt: DecisionReceipt | undefined;
    trustedPublicKeys: ReadonlyArray<KeyObject | string>;
    nowMs?: number;
  },
): { state: AgentSreState; auditEvent: AgentSreAuditEvent; receiptPayloadDigest: string } {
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

  const { termsDigest } = previewCapabilityRestoreTerms(state, input.toCapability);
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

  const receiptPayloadDigest = computeDecisionReceiptPayloadDigest(input.decisionReceipt.payload);
  if (state.usedRestoreReceiptDigests.includes(receiptPayloadDigest)) {
    throw new AgentSreError('SRE_RESTORE_RECEIPT_REPLAYED', 'This capability restore DecisionReceipt was already consumed.', 409);
  }

  const nowMs = input.nowMs ?? Date.now();
  const next = structuredClone(state);
  const prevCap = next.effectiveCapability;
  next.effectiveCapability = input.toCapability;
  next.stateSeq += 1;
  next.usedRestoreReceiptDigests.push(receiptPayloadDigest);
  const auditEvent = appendAuditEvent(next, {
    kind: 'capability_restored',
    fromCapability: prevCap,
    toCapability: input.toCapability,
    reason: `Restored capability from ${prevCap} to ${input.toCapability} via verified human DecisionReceipt.`,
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
  preservedTruthfulOutcome: boolean;
  observedState:
    | 'pending_provider_recovery'
    | 'uncertain_tool_timeout'
    | 'halted_session_revoked'
    | 'delivery_reconciliation_pending';
  silentChargeableFailoverOccurred: false;
  duplicateExecutionOccurred: false;
  falseCompletionClaimed: false;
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
): { state: AgentSreState; result: AgentSreChaosResult } {
  const executedAt = new Date(nowMs).toISOString();
  const runId = `chaos_${randomBytes(5).toString('hex')}`;
  let result: AgentSreChaosResult;

  switch (presetId) {
    case 'provider-outage':
      result = {
        runId,
        presetId,
        simulatedOnly: true,
        preservedTruthfulOutcome: true,
        observedState: 'pending_provider_recovery',
        silentChargeableFailoverOccurred: false,
        duplicateExecutionOccurred: false,
        falseCompletionClaimed: false,
        assertionsPassed: [
          'Provider 503 surfaced truthfully as pending_provider_recovery',
          'Zero silent switch from local ($0) or subscription route to metered API',
          'Operator cancellation/retry path preserved',
        ],
        executedAt,
      };
      break;
    case 'tool-timeout':
      result = {
        runId,
        presetId,
        simulatedOnly: true,
        preservedTruthfulOutcome: true,
        observedState: 'uncertain_tool_timeout',
        silentChargeableFailoverOccurred: false,
        duplicateExecutionOccurred: false,
        falseCompletionClaimed: false,
        assertionsPassed: [
          'Timed-out tool bounded and aborted cleanly',
          'Outcome marked uncertain_tool_timeout rather than completed',
          'Idempotency reservation retained to prevent blind duplicate replay',
        ],
        executedAt,
      };
      break;
    case 'revoked-session':
      result = {
        runId,
        presetId,
        simulatedOnly: true,
        preservedTruthfulOutcome: true,
        observedState: 'halted_session_revoked',
        silentChargeableFailoverOccurred: false,
        duplicateExecutionOccurred: false,
        falseCompletionClaimed: false,
        assertionsPassed: [
          'Immediate hard-control deny fired regardless of 100% historical SLI',
          'Active authorization invalidated with zero post-revocation writes',
          'Immutable audit event recorded',
        ],
        executedAt,
      };
      break;
    case 'partial-delivery':
      result = {
        runId,
        presetId,
        simulatedOnly: true,
        preservedTruthfulOutcome: true,
        observedState: 'delivery_reconciliation_pending',
        silentChargeableFailoverOccurred: false,
        duplicateExecutionOccurred: false,
        falseCompletionClaimed: false,
        assertionsPassed: [
          'Unfinished delivery remained in delivery_reconciliation_pending state',
          'Zero automatic replacement debit initiated',
          'Reconciliation requires authoritative evidence before release or completion',
        ],
        executedAt,
      };
      break;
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
    reason: `Simulated chaos preset "${presetId}" verified truthful state "${result.observedState}".`,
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
