// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 49 / Sprint 49.0.1 (P06) — Named Stateful Session Negotiation,
 * Quota-Reset 3-Choice Recovery & Explicit Previewed Cross-Provider Handoffs.
 *
 * Non-negotiable security & honesty invariants:
 * 1. Explicit session resume truthfulness: strictly distinguishes `native_resume` vs
 *    `rebuilt_context` vs `fresh_start` — NEVER claims native vendor session continuity
 *    when switching runtimes or when the target adapter lacks `supportsNativeResume`.
 * 2. Local-only boundary: `local_only: true` Projects fail closed (`LOCAL_ONLY_CLOUD_EXPORT_BLOCKED`)
 *    on any cloud handoff target with zero outbound data assembly or transfer.
 * 3. Zero ambient authority inheritance: handoff bundles NEVER inherit prior worker auth tokens,
 *    environment credentials, wallet grants, hidden chain-of-thought reasoning, or unspent permissions
 *    (`AMBIENT_AUTHORITY_INHERITANCE_BLOCKED`).
 * 4. External reconciliation gate: unconfirmed external actions (e.g. ambiguous GitHub PR or
 *    metered charge) block dispatching a second worker (`RECONCILIATION_REQUIRED_BEFORE_HANDOFF`)
 *    until reconciled or explicitly resolved by the operator.
 * 5. Honest quota freshness: missing provider reset headers stay `'unavailable'` (never invented
 *    countdowns); expired cached windows degrade to `'stale'`.
 * 6. Digest-pinned human authorization: committing a handoff requires `confirmed: true` plus the
 *    exact SHA-256 `previewDigest` computed over the redacted preview payload, and produces a
 *    revocable handoff record.
 */

import { createHash, randomUUID } from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';
import { redactSensitiveText } from './guardrails.js';
import type { ValueFreshness } from './decision-summary.js';

export type HandoffBillingMode = 'free_local' | 'included_plan' | 'metered_api';

export const SESSION_EVENT_SCHEMA_VERSION = 'agent-os/session-event/v1' as const;
export const WORKER_HANDOFF_SCHEMA_VERSION = 'agent-os/worker-handoff/v1' as const;

export type SessionResumeMode = 'native_resume' | 'rebuilt_context' | 'fresh_start';

export type WorkerHandoffErrorCode =
  | 'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED'
  | 'RECONCILIATION_REQUIRED_BEFORE_HANDOFF'
  | 'AMBIENT_AUTHORITY_INHERITANCE_BLOCKED'
  | 'HANDOFF_APPROVAL_REQUIRED'
  | 'HANDOFF_PREVIEW_DRIFT'
  | 'HANDOFF_REVOKED'
  | 'SAME_PROVIDER_REVIEW_REFUSED'
  | 'INVALID_HANDOFF_TARGET'
  | 'SECRET_EXCERPT_BLOCKED';

export class WorkerHandoffError extends Error {
  readonly code: WorkerHandoffErrorCode;
  readonly status: number;

  constructor(code: WorkerHandoffErrorCode, message: string, status = 400) {
    super(`${code}: ${message}`);
    this.name = 'WorkerHandoffError';
    this.code = code;
    this.status = status;
  }
}

export interface SessionCapabilityDeclaration {
  agentId?: string;
  runtimeId: string;
  model?: string;
  supportsNativeResume: boolean;
  supportsContextRebuild: boolean;
  supportsToolCalling: boolean;
  supportsIsolatedWorktree: boolean;
  isLocalOnly: boolean;
  billingMode: HandoffBillingMode;
  label?: string;
}

export interface NegotiatedSessionResume {
  mode: SessionResumeMode;
  nativeVendorContinuityClaimed: boolean;
  reason: string;
  resumeSessionId?: string;
}

export function negotiateSessionResumeMode(input: {
  priorSessionId?: string | null;
  priorRuntimeId?: string | null;
  target: SessionCapabilityDeclaration;
  hasStructuredContextSummary: boolean;
}): NegotiatedSessionResume {
  const priorSid = input.priorSessionId?.trim() || '';
  const priorRt = input.priorRuntimeId?.trim() || '';

  if (priorSid && priorRt && priorRt === input.target.runtimeId && input.target.supportsNativeResume) {
    return {
      mode: 'native_resume',
      nativeVendorContinuityClaimed: true,
      reason: `Runtime "${input.target.runtimeId}" supports native session resume for session "${priorSid}".`,
      resumeSessionId: priorSid,
    };
  }

  if (input.target.supportsContextRebuild && input.hasStructuredContextSummary) {
    const why = priorRt && priorRt !== input.target.runtimeId
      ? `Switching runtime from "${priorRt}" to "${input.target.runtimeId}" — rebuilding structured context without claiming native vendor continuity.`
      : `Runtime "${input.target.runtimeId}" does not support native session resume — rebuilding from structured handoff context.`;
    return {
      mode: 'rebuilt_context',
      nativeVendorContinuityClaimed: false,
      reason: why,
    };
  }

  return {
    mode: 'fresh_start',
    nativeVendorContinuityClaimed: false,
    reason: `Starting a fresh session on "${input.target.runtimeId}" (no native resume session or structured context rebuild available).`,
  };
}

export type SessionNdjsonEventType =
  | 'session_started'
  | 'turn_completed'
  | 'turn_failed'
  | 'quota_interrupted'
  | 'handoff_previewed'
  | 'handoff_committed'
  | 'handoff_revoked'
  | 'session_stopped';

export interface SessionNdjsonEvent {
  schema: typeof SESSION_EVENT_SCHEMA_VERSION;
  eventId: string;
  timestamp: string;
  sessionSlug: string;
  runtimeId: string;
  resumeMode: SessionResumeMode;
  type: SessionNdjsonEventType;
  detail: Record<string, unknown>;
}

function sanitizeDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  const clean = (value: unknown): unknown => Array.isArray(value) ? value.map(clean)
    : value && typeof value === 'object' ? sanitizeDetail(value as Record<string, unknown>)
    : typeof value === 'string' ? redactSensitiveText(value).text : value;
  for (const [k, v] of Object.entries(detail)) {
    if (/(token|secret|password|authorization|cookie|private[_-]?key|api[_-]?key)/i.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = clean(v);
    }
  }
  return out;
}

export function formatSessionNdjsonEvent(input: {
  sessionSlug: string;
  runtimeId: string;
  resumeMode: SessionResumeMode;
  type: SessionNdjsonEventType;
  detail?: Record<string, unknown>;
  eventId?: string;
  timestamp?: string;
}): string {
  const event: SessionNdjsonEvent = {
    schema: SESSION_EVENT_SCHEMA_VERSION,
    eventId: input.eventId || `sevt_${randomUUID().slice(0, 12)}`,
    timestamp: input.timestamp || new Date().toISOString(),
    sessionSlug: input.sessionSlug,
    runtimeId: input.runtimeId,
    resumeMode: input.resumeMode,
    type: input.type,
    detail: sanitizeDetail(input.detail ?? {}),
  };
  return JSON.stringify(event);
}

export function parseSessionNdjsonEvent(line: string): SessionNdjsonEvent {
  const parsed = JSON.parse(line) as Partial<SessionNdjsonEvent>;
  if (!parsed || typeof parsed !== 'object' || parsed.schema !== SESSION_EVENT_SCHEMA_VERSION) {
    throw new Error(`Invalid session NDJSON event: expected schema "${SESSION_EVENT_SCHEMA_VERSION}".`);
  }
  if (!parsed.sessionSlug || !parsed.runtimeId || !parsed.type || !parsed.resumeMode) {
    throw new Error('Invalid session NDJSON event: missing required fields.');
  }
  return parsed as SessionNdjsonEvent;
}

// ── Quota-Reset & Pause 3-Choice Recovery Surface ──

export type InterruptionReason =
  | 'quota_exceeded'
  | 'rate_limited'
  | 'operator_paused'
  | 'worker_disconnected';

export type RecoveryOptionId = 'wait_for_reset' | 'continue_locally' | 'review_another_provider';

export interface UnconfirmedExternalAction {
  actionId: string;
  kind: 'github_pr_publish' | 'metered_provider_call' | 'x402_payment' | 'external_webhook';
  summary: string;
  observedAt: string;
  reconciliationHint: string;
}

export interface QuotaWindowObservation {
  freshness: ValueFreshness;
  resetAt: string | null;
  remainingLabel: string | null;
  observedAt: string | null;
  source: string | null;
}

export interface RecoveryChoice {
  id: RecoveryOptionId;
  label: string;
  available: boolean;
  blockedCode?: WorkerHandoffErrorCode;
  reason: string;
  eligibleTargets?: Array<{
    agentId?: string;
    runtimeId: string;
    model?: string;
    label: string;
    billingMode: SessionCapabilityDeclaration['billingMode'];
    isLocalOnly: boolean;
  }>;
}

export interface QuotaRecoveryState {
  schema: typeof WORKER_HANDOFF_SCHEMA_VERSION;
  projectId: string;
  operationId: string;
  workUnitId: string;
  localOnly: boolean;
  interruptionReason: InterruptionReason;
  lastConfirmedEdit: {
    treeSha256: string | null;
    summary: string;
    observedAt: string | null;
  };
  lastVerifiedTest: {
    provenance: 'aos_verified' | 'ci_observed' | 'worker_reported' | 'legacy_worker_reported' | 'none';
    passed: boolean | null;
    testedTreeSha256: string | null;
    observedAt: string | null;
  };
  unconfirmedExternalActions: UnconfirmedExternalAction[];
  reconciliationRequired: boolean;
  dispatchBlocked: boolean;
  recoveryAction: 'reconcile_external_state_first' | 'choose_recovery_path';
  quotaWindow: QuotaWindowObservation & { resetCountdownInvented: false };
  remainingAllowanceUsd: {
    value: number | null;
    freshness: ValueFreshness;
    observedAt: string | null;
  };
  choices: [RecoveryChoice, RecoveryChoice, RecoveryChoice];
  observedAt: string;
}

export function buildQuotaRecoveryState(input: {
  projectId: string;
  operationId: string;
  workUnitId: string;
  localOnly: boolean;
  interruptionReason: InterruptionReason;
  lastConfirmedEdit: { treeSha256: string | null; summary: string; observedAt: string | null };
  lastVerifiedTest: QuotaRecoveryState['lastVerifiedTest'];
  unconfirmedExternalActions?: UnconfirmedExternalAction[];
  quotaWindow?: Partial<QuotaWindowObservation>;
  remainingAllowanceUsd?: { value: number | null; freshness: ValueFreshness; observedAt: string | null };
  eligibleLocalTargets?: SessionCapabilityDeclaration[];
  eligibleCloudTargets?: SessionCapabilityDeclaration[];
  observedAt?: string;
}): QuotaRecoveryState {
  const unconfirmed = Array.isArray(input.unconfirmedExternalActions) ? input.unconfirmedExternalActions : [];
  const reconciliationRequired = unconfirmed.length > 0;
  const localTargets = (input.eligibleLocalTargets ?? []).filter((t) => t.isLocalOnly);
  const cloudTargets = input.localOnly ? [] : (input.eligibleCloudTargets ?? []).filter((t) => !t.isLocalOnly);

  const hasReset = typeof input.quotaWindow?.resetAt === 'string' && Number.isFinite(Date.parse(input.quotaWindow.resetAt));
  const quotaFreshness: ValueFreshness = !hasReset && (!input.quotaWindow?.freshness || input.quotaWindow.freshness === 'reported')
    ? 'unavailable'
    : (input.quotaWindow?.freshness ?? 'unavailable');

  const waitChoice: RecoveryChoice = {
    id: 'wait_for_reset',
    label: 'Wait for reset',
    available: !reconciliationRequired,
    ...(reconciliationRequired ? { blockedCode: 'RECONCILIATION_REQUIRED_BEFORE_HANDOFF' as const } : {}),
    reason: reconciliationRequired
      ? 'Reconcile unconfirmed external actions before resuming on the current runtime.'
      : hasReset
        ? `Keep current runtime queued until provider reset (${input.quotaWindow!.resetAt}; freshness: ${quotaFreshness}).`
        : 'Wait until your provider quota resets (reset timestamp unavailable — provider did not report a reset header; no countdown invented).',
  };

  const localChoice: RecoveryChoice = {
    id: 'continue_locally',
    label: 'Continue locally',
    available: !reconciliationRequired && localTargets.length > 0,
    ...(reconciliationRequired ? { blockedCode: 'RECONCILIATION_REQUIRED_BEFORE_HANDOFF' as const } : {}),
    reason: reconciliationRequired
      ? 'Reconcile unconfirmed external actions before dispatching a local worker.'
      : localTargets.length > 0
        ? `Continue on an approved local-only runtime (${localTargets.map((t) => t.label || t.runtimeId).join(', ')}) with $0 cloud spend and zero data leaving this device.`
        : 'No eligible local runtime is configured on this machine.',
    eligibleTargets: localTargets.map((t) => ({
      agentId: t.agentId,
      runtimeId: t.runtimeId,
      model: t.model,
      label: t.label || t.runtimeId,
      billingMode: t.billingMode,
      isLocalOnly: true,
    })),
  };

  const cloudChoice: RecoveryChoice = input.localOnly
    ? {
        id: 'review_another_provider',
        label: 'Review another provider',
        available: false,
        blockedCode: 'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED',
        reason: 'Refused: this Project is local_only. Cloud provider handoff and outbound data export are blocked.',
        eligibleTargets: [],
      }
    : {
        id: 'review_another_provider',
        label: 'Review another provider',
        available: !reconciliationRequired && cloudTargets.length > 0,
        ...(reconciliationRequired ? { blockedCode: 'RECONCILIATION_REQUIRED_BEFORE_HANDOFF' as const } : {}),
        reason: reconciliationRequired
          ? 'Reconcile unconfirmed external actions before handing off to another provider.'
          : cloudTargets.length > 0
            ? 'Preview exact files/excerpts leaving this device, billing changes, and capability differences before handing off.'
            : 'No alternative policy-eligible cloud provider is configured.',
        eligibleTargets: cloudTargets.map((t) => ({
          runtimeId: t.runtimeId,
          model: t.model,
          label: t.label || t.runtimeId,
          billingMode: t.billingMode,
          isLocalOnly: false,
        })),
      };

  return {
    schema: WORKER_HANDOFF_SCHEMA_VERSION,
    projectId: input.projectId,
    operationId: input.operationId,
    workUnitId: input.workUnitId,
    localOnly: input.localOnly,
    interruptionReason: input.interruptionReason,
    lastConfirmedEdit: { ...input.lastConfirmedEdit },
    lastVerifiedTest: { ...input.lastVerifiedTest },
    unconfirmedExternalActions: unconfirmed.map((a) => ({ ...a })),
    reconciliationRequired,
    dispatchBlocked: reconciliationRequired,
    recoveryAction: reconciliationRequired ? 'reconcile_external_state_first' : 'choose_recovery_path',
    quotaWindow: {
      freshness: quotaFreshness,
      resetAt: hasReset ? input.quotaWindow!.resetAt!.trim() : null,
      remainingLabel: input.quotaWindow?.remainingLabel ?? null,
      observedAt: input.quotaWindow?.observedAt ?? null,
      source: input.quotaWindow?.source ?? null,
      resetCountdownInvented: false,
    },
    remainingAllowanceUsd: input.remainingAllowanceUsd ?? {
      value: null,
      freshness: 'unavailable',
      observedAt: null,
    },
    choices: [waitChoice, localChoice, cloudChoice],
    observedAt: input.observedAt || new Date().toISOString(),
  };
}

// ── Explicit Previewed In-Thread Cross-Provider Handoff & 1-Command Review Routing ──

export type HandoffPurpose = 'continue_work' | 'cross_provider_review';

export interface HandoffFileExcerpt {
  relativePath: string;
  excerpt: string;
}

export interface BuildHandoffPreviewInput {
  projectId: string;
  operationId: string;
  workUnitId: string;
  threadId: string;
  purpose: HandoffPurpose;
  localOnly: boolean;
  sourceAgentId: string;
  targetAgentId: string;
  sourceSessionId?: string | null;
  source: SessionCapabilityDeclaration;
  target: SessionCapabilityDeclaration;
  baseCommitSha: string | null;
  lastTestedTreeSha256: string | null;
  structuredBrief: string;
  fileExcerpts: HandoffFileExcerpt[];
  acceptanceCheckIds: string[];
  estimatedTargetCostUsd: number;
  unconfirmedExternalActions?: UnconfirmedExternalAction[];
  /** External state must be resolved by the store removing pending actions. */
  reconciliationResolved?: boolean;
  assignmentRevision?: number;
  attemptId?: string;
  editorBinding?: string;
  worktreeDigest?: string;
  /** Caller flags that MUST remain false — setting any to true fails closed. */
  inheritTokens?: boolean;
  inheritWalletGrants?: boolean;
  inheritHiddenReasoning?: boolean;
  inheritPermissions?: boolean;
  createdAt?: string;
}

export interface WorkerHandoffPreview {
  schema: typeof WORKER_HANDOFF_SCHEMA_VERSION;
  previewId: string;
  assignmentRevision: number | null;
  attemptId: string | null;
  editorBinding: string | null;
  worktreeDigest: string | null;
  targetLocalOnly: boolean;
  sourceSessionDigest: string | null;
  createdAt: string;
  projectId: string;
  operationId: string;
  workUnitId: string;
  threadId: string;
  purpose: HandoffPurpose;
  localOnly: boolean;
  sourceAgentId: string;
  targetAgentId: string;
  sourceRuntimeId: string;
  targetRuntimeId: string;
  sourceModel: string | null;
  targetModel: string | null;
  resumeNegotiation: NegotiatedSessionResume;
  baseCommitSha: string | null;
  lastTestedTreeSha256: string | null;
  acceptanceCheckIds: string[];
  structuredBrief: string;
  filesLeavingDevice: string[];
  redactedExcerpts: Array<{ relativePath: string; excerpt: string; bytes: number; redacted: boolean }>;
  totalOutboundBytes: number;
  billingDelta: {
    fromBillingMode: SessionCapabilityDeclaration['billingMode'];
    toBillingMode: SessionCapabilityDeclaration['billingMode'];
    billingModeChanged: boolean;
    estimatedTargetCostUsd: number;
    disclosure: string;
  };
  missingCapabilities: string[];
  ambientAuthorityBoundary: {
    inheritedTokens: [];
    inheritedWalletGrants: [];
    inheritedHiddenReasoning: false;
    inheritedUnspentPermissions: [];
  };
  previewDigest: string;
}

export interface AuthorizedWorkerHandoffRecord {
  approvedPreview: WorkerHandoffPreview;
  schema: typeof WORKER_HANDOFF_SCHEMA_VERSION;
  handoffId: string;
  previewDigest: string;
  projectId: string;
  operationId: string;
  workUnitId: string;
  threadId: string;
  purpose: HandoffPurpose;
  sourceAgentId: string;
  targetAgentId: string;
  sourceRuntimeId: string;
  targetRuntimeId: string;
  targetModel: string | null;
  resumeMode: SessionResumeMode;
  nativeVendorContinuityClaimed: boolean;
  filesLeavingDevice: string[];
  totalOutboundBytes: number;
  billingDelta: WorkerHandoffPreview['billingDelta'];
  missingCapabilities: string[];
  zeroAmbientAuthorityVerified: true;
  authorizedBy: string;
  authorizedAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

function normalizeRelativePath(raw: string): string {
  const clean = raw.replace(/\\/g, '/').trim();
  if (!clean || /[:\x00-\x1f]/.test(clean) || clean.split('/').some(p => !p || p === '.' || p === '..') || redactSensitiveText(clean).redacted) {
    throw new WorkerHandoffError('INVALID_HANDOFF_TARGET', `Invalid relative handoff path "${raw}".`, 400);
  }
  return clean;
}

export function buildHandoffPreview(input: BuildHandoffPreviewInput): WorkerHandoffPreview {
  if (!input.target?.runtimeId?.trim() || !input.targetAgentId?.trim()) {
    throw new WorkerHandoffError('INVALID_HANDOFF_TARGET', 'Target runtime and agent ID are required.', 400);
  }

  // 1. Refuse any request attempting to inherit ambient authority across worker boundaries.
  if (
    input.inheritTokens === true
    || input.inheritWalletGrants === true
    || input.inheritHiddenReasoning === true
    || input.inheritPermissions === true
  ) {
    throw new WorkerHandoffError(
      'AMBIENT_AUTHORITY_INHERITANCE_BLOCKED',
      'Handoffs never inherit prior worker tokens, wallet grants, hidden reasoning, or unspent permissions.',
      400,
    );
  }

  // 2. Fail closed if Project is local_only and target leaves the local device.
  if (input.localOnly && !input.target.isLocalOnly) {
    throw new WorkerHandoffError(
      'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED',
      `Project "${input.projectId}" is local_only; cloud handoff to "${input.target.runtimeId}" is refused with 0 outbound transfer.`,
      403,
    );
  }

  // 3. Enforce external reconciliation before dispatching a second worker.
  const unconfirmed = input.unconfirmedExternalActions ?? [];
  if (unconfirmed.length > 0) {
    throw new WorkerHandoffError(
      'RECONCILIATION_REQUIRED_BEFORE_HANDOFF',
      `Cannot hand off while ${unconfirmed.length} unconfirmed external action(s) remain unreconciled.`,
      409,
    );
  }

  // 4. Cross-provider review routing must use an independent reviewer/provider.
  if (input.purpose === 'cross_provider_review') {
    const sameAgent = input.sourceAgentId.trim() === input.targetAgentId.trim();
    const sameProvider = input.source.runtimeId.trim().toLowerCase() === input.target.runtimeId.trim().toLowerCase();
    if (sameAgent || sameProvider) {
      throw new WorkerHandoffError(
        'SAME_PROVIDER_REVIEW_REFUSED',
        'Cross-provider review routing requires a distinct reviewer agent and provider/model from the authoring worker.',
        409,
      );
    }
  }

  if ((input.fileExcerpts ?? []).length > 64 || (input.fileExcerpts ?? []).reduce(
    (bytes, item) => bytes + Buffer.byteLength(item.excerpt ?? ''), 0) + Buffer.byteLength(input.structuredBrief ?? '') > 65536) {
    throw new WorkerHandoffError('INVALID_HANDOFF_TARGET', 'Handoff context exceeds the 64 KiB limit.', 400);
  }
  const redactedBrief = redactSensitiveText(input.structuredBrief || '').text.trim();
  const redactedExcerpts = (input.fileExcerpts ?? []).map((item) => {
    const rel = normalizeRelativePath(item.relativePath);
    const scanned = redactSensitiveText(item.excerpt ?? '');
    return {
      relativePath: rel,
      excerpt: scanned.text,
      bytes: Buffer.byteLength(scanned.text, 'utf8'),
      redacted: scanned.redacted,
    };
  }).sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const filesLeavingDevice = input.target.isLocalOnly
    ? []
    : [...new Set(redactedExcerpts.map((e) => e.relativePath))];
  const totalOutboundBytes = input.target.isLocalOnly
    ? 0
    : Buffer.byteLength(redactedBrief, 'utf8') + redactedExcerpts.reduce((sum, e) => sum + e.bytes, 0);

  const missingCapabilities: string[] = [];
  if (input.source.supportsIsolatedWorktree && !input.target.supportsIsolatedWorktree) {
    missingCapabilities.push('isolated_worktree_editing');
  }
  if (input.source.supportsToolCalling && !input.target.supportsToolCalling) {
    missingCapabilities.push('structured_tool_calling');
  }
  if (input.source.supportsNativeResume && !input.target.supportsNativeResume) {
    missingCapabilities.push('native_session_resume');
  }

  const resumeNegotiation = negotiateSessionResumeMode({
    priorSessionId: input.sourceSessionId,
    priorRuntimeId: input.source.runtimeId,
    target: input.target,
    hasStructuredContextSummary: redactedBrief.length > 0 || redactedExcerpts.length > 0,
  });

  const billingModeChanged = input.source.billingMode !== input.target.billingMode;
  const estCost = input.estimatedTargetCostUsd;
  if (!Number.isFinite(estCost) || estCost < 0) {
    throw new WorkerHandoffError('INVALID_HANDOFF_TARGET', 'Expected a finite non-negative cost.', 400);
  }
  const billingDisclosure = billingModeChanged
    ? `Billing mode changes from ${input.source.billingMode} to ${input.target.billingMode} (estimated target cost: $${estCost.toFixed(4)}). Explicit approval required.`
    : `Billing mode stays ${input.target.billingMode} (estimated target cost: $${estCost.toFixed(4)}).`;

  const preview: WorkerHandoffPreview = {
    assignmentRevision: input.assignmentRevision ?? null,
    attemptId: input.attemptId ?? null,
    editorBinding: input.editorBinding ?? null,
    worktreeDigest: input.worktreeDigest ?? null,
    targetLocalOnly: input.target.isLocalOnly,
    sourceSessionDigest: input.sourceSessionId ? createHash('sha256').update(input.sourceSessionId).digest('hex') : null,
    schema: WORKER_HANDOFF_SCHEMA_VERSION,
    previewId: `hprev_${randomUUID().slice(0, 12)}`,
    createdAt: input.createdAt || new Date().toISOString(),
    projectId: input.projectId,
    operationId: input.operationId,
    workUnitId: input.workUnitId,
    threadId: input.threadId,
    purpose: input.purpose,
    localOnly: input.localOnly,
    sourceAgentId: input.sourceAgentId,
    targetAgentId: input.targetAgentId,
    sourceRuntimeId: input.source.runtimeId,
    targetRuntimeId: input.target.runtimeId,
    sourceModel: input.source.model ?? null,
    targetModel: input.target.model ?? null,
    resumeNegotiation,
    baseCommitSha: input.baseCommitSha,
    lastTestedTreeSha256: input.lastTestedTreeSha256,
    acceptanceCheckIds: [...input.acceptanceCheckIds].sort(),
    structuredBrief: redactedBrief,
    filesLeavingDevice,
    redactedExcerpts,
    totalOutboundBytes,
    billingDelta: {
      fromBillingMode: input.source.billingMode,
      toBillingMode: input.target.billingMode,
      billingModeChanged,
      estimatedTargetCostUsd: estCost,
      disclosure: billingDisclosure,
    },
    missingCapabilities,
    ambientAuthorityBoundary: {
      inheritedTokens: [],
      inheritedWalletGrants: [],
      inheritedHiddenReasoning: false,
      inheritedUnspentPermissions: [],
    },
    previewDigest: '',
  };
  preview.previewDigest = digestHandoff(preview);
  return preview;
}

function digestHandoff({ previewDigest: _, ...payload }: WorkerHandoffPreview): string {
  return createHash('sha256').update('agent-os-worker-handoff-v1:' + canonicalDecisionJson(payload)).digest('hex');
}

// A serialized receipt is audit evidence and never a bearer capability.
const availableHandoffs = new WeakMap<AuthorizedWorkerHandoffRecord, string>();

export function consumeWorkerHandoff(record: AuthorizedWorkerHandoffRecord): void {
  if (!availableHandoffs.has(record) || record.revokedAt ||
      availableHandoffs.get(record) !== JSON.stringify(record)) {
    throw new WorkerHandoffError('HANDOFF_PREVIEW_DRIFT', 'Approval is stale, altered or already used.', 409);
  }
  availableHandoffs.delete(record);
}

export function authorizeWorkerHandoff(
  preview: WorkerHandoffPreview,
  confirmation: {
    confirmed: boolean;
    previewDigest: string;
    authorizedBy: string;
    authorizedAt?: string;
  },
): AuthorizedWorkerHandoffRecord {
  if (confirmation.confirmed !== true || !confirmation.authorizedBy?.trim()) {
    throw new WorkerHandoffError(
      'HANDOFF_APPROVAL_REQUIRED',
      'Explicit human confirmation and actor identity are required to execute a worker handoff.',
      400,
    );
  }
  if (confirmation.previewDigest !== preview.previewDigest || digestHandoff(preview) !== preview.previewDigest) {
    throw new WorkerHandoffError(
      'HANDOFF_PREVIEW_DRIFT',
      'Handoff preview digest mismatch — re-preview the exact handoff payload before confirming.',
      409,
    );
  }
  const record: AuthorizedWorkerHandoffRecord = {
    schema: WORKER_HANDOFF_SCHEMA_VERSION,
    approvedPreview: structuredClone(preview),
    handoffId: `hoff_${randomUUID().slice(0, 12)}`,
    previewDigest: preview.previewDigest,
    projectId: preview.projectId,
    operationId: preview.operationId,
    workUnitId: preview.workUnitId,
    threadId: preview.threadId,
    purpose: preview.purpose,
    sourceAgentId: preview.sourceAgentId,
    targetAgentId: preview.targetAgentId,
    sourceRuntimeId: preview.sourceRuntimeId,
    targetRuntimeId: preview.targetRuntimeId,
    targetModel: preview.targetModel,
    resumeMode: preview.resumeNegotiation.mode,
    nativeVendorContinuityClaimed: preview.resumeNegotiation.nativeVendorContinuityClaimed,
    filesLeavingDevice: [...preview.filesLeavingDevice],
    totalOutboundBytes: preview.totalOutboundBytes,
    billingDelta: { ...preview.billingDelta },
    missingCapabilities: [...preview.missingCapabilities],
    zeroAmbientAuthorityVerified: true,
    authorizedBy: confirmation.authorizedBy.trim(),
    authorizedAt: confirmation.authorizedAt || new Date().toISOString(),
    revokedAt: null,
    revokedReason: null,
  };
  availableHandoffs.set(record, JSON.stringify(record));
  return record;
}

export function revokeWorkerHandoff(
  record: AuthorizedWorkerHandoffRecord,
  reason: string,
  revokedAt?: string,
): AuthorizedWorkerHandoffRecord {
  availableHandoffs.delete(record);
  return {
    ...record,
    revokedAt: record.revokedAt || revokedAt || new Date().toISOString(),
    revokedReason: record.revokedReason || reason.trim() || 'operator_revoked',
  };
}
