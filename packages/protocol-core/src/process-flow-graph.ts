// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 56 / Sprint 56.0.1 — Authoritative Process Flow Graph Projection (`agent-os/process-flow/v1`),
 * Closed Draft 2020-12 Schema + Cross-Field Validator, Decision-Summary Reconciliation, and
 * Hardened Out-of-Checkout Atomic `ProcessFlowSeenStore`.
 *
 * Security & truthfulness invariants:
 * - Consumes ONLY prefiltered, ACL-authorized projects, threads, work units, requests, and metrics.
 * - Closed display DTOs only (`additionalProperties: false` at every object level); zero `leaseToken`,
 *   raw store payloads, filesystem paths, prompts, credentials, or unauthorized hidden records.
 * - Deterministic column/edge/cluster layout (`column: 0` Coordinators, `1` direct units, `2` nested
 *   fan-out preserving true `parentId` ancestry; dependencies NEVER invent delegation parentage).
 * - Exact state partition across all authorized coordinators + work units (`summary` sums to graph size).
 * - Missing timestamps never establish liveness; active observations expire strictly at `ageMs > staleThresholdMs`.
 * - `seenByOperator` is strictly a personal read marker bound to `revisionDigest`; never approves or clears review gates.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  DEFAULT_STALLED_WORK_THRESHOLD_MS,
  isStrictUtcIsoTimestamp,
  type CanonicalDecisionSummary,
  type ProviderQuotaInput,
  type ProviderQuotaSnapshot,
  type ProviderQuotaWindowInput,
  type ProviderQuotaWindowSnapshot,
  type TaggedMetricInput,
  type TaggedMetricValue,
  type ValueFreshness,
} from './decision-summary.js';
import type { LobbyTask, ProjectRecord } from './lobby-protocol.js';
import {
  hasAuthoritativeTestVerification,
  isHumanOnlyProjectCategory,
  type ProjectOutboxRecord,
} from './project-orchestration.js';
import { redactSensitiveText } from './guardrails.js';

export const PROCESS_FLOW_SCHEMA_VERSION = 'agent-os/process-flow/v1' as const;
export const DEFAULT_PROCESS_FLOW_STALE_THRESHOLD_MS = DEFAULT_STALLED_WORK_THRESHOLD_MS;

export type ProcessFlowState =
  | 'waiting_for_user'
  | 'done_to_review'
  | 'working'
  | 'idle'
  | 'fenced_or_stale';

export type ProcessFlowStreamFreshness = 'live' | 'stale' | 'offline' | 'replay';
export type ProcessFlowQuickAction = 'mark_seen' | 'answer' | 'review_and_approve' | 'open_diff';
export type ProcessFlowBlockerKind = 'permission' | 'answer' | 'review' | 'reconciliation' | null;
export type ProcessFlowEdgeSemanticKind = 'delegation' | 'fan_out' | 'review_gate';
export type ProcessFlowNodeProvenance = 'live_observed' | 'replay_fixture';

export interface ProcessFlowSummary {
  waitingForYou: number;
  toReview: number;
  working: number;
  idle: number;
  fencedOrStale: number;
}

export interface ProcessFlowCoordinator {
  id: string;
  projectId: string;
  agentId: string | null;
  modelLabel: string | null;
  effortLabel: string | null;
  workspaceTag: string;
  state: ProcessFlowState;
  elapsedMs: number | null;
  observedAt: string | null;
  label: string;
  privateScope: boolean;
  column: 0;
}

export interface ProcessFlowChildCluster {
  count: number;
  nodeIds: string[];
  state: ProcessFlowState;
}

export interface ProcessFlowNode {
  id: string;
  projectId: string;
  agentId: string | null;
  modelLabel: string | null;
  effortLabel: string | null;
  workspaceTag: string;
  state: ProcessFlowState;
  elapsedMs: number | null;
  observedAt: string | null;
  parentId: string;
  coordinatorId: string;
  column: 1 | 2;
  operationId: string | null;
  threadId: string | null;
  title: string;
  statusLabel: string;
  completedAt: string | null;
  revisionDigest: string;
  requestId: string | null;
  blockerKind: ProcessFlowBlockerKind;
  blockerLabel: string | null;
  seenByOperator: boolean;
  quickActions: ProcessFlowQuickAction[];
  childCluster?: ProcessFlowChildCluster;
  provenance: ProcessFlowNodeProvenance;
}

export interface ProcessFlowEdge {
  id: string;
  fromId: string;
  toId: string;
  state: ProcessFlowState;
  semanticKind: ProcessFlowEdgeSemanticKind;
}

export interface ProcessFlowMetric<T> {
  value: T | null;
  freshness: ValueFreshness;
  source: string;
  observedAt: string | null;
  ageMs: number | null;
  staleAfterMs: number | null;
}

export interface ProcessFlowQuotaWindow {
  windowLabel: string;
  remaining: ProcessFlowMetric<number>;
  usedPct: ProcessFlowMetric<number>;
  resetsAt: ProcessFlowMetric<string>;
}

export interface ProcessFlowQuotaProvider {
  providerId: string;
  label: string;
  windows: ProcessFlowQuotaWindow[];
}

export interface ProcessFlowSpend {
  confirmedUsd: ProcessFlowMetric<number>;
  reservedUsd: ProcessFlowMetric<number>;
}

export interface ProcessFlowSnapshot {
  schemaVersion: typeof PROCESS_FLOW_SCHEMA_VERSION;
  generatedAt: string;
  observedAt: string | null;
  streamFreshness: ProcessFlowStreamFreshness;
  summary: ProcessFlowSummary;
  coordinators: ProcessFlowCoordinator[];
  nodes: ProcessFlowNode[];
  edges: ProcessFlowEdge[];
  quotaBar: ProcessFlowQuotaProvider[];
  spend: ProcessFlowSpend;
}

export interface ProcessFlowThreadInput {
  threadId: string;
  parentThreadId: string | null;
  title: string;
  linkedTaskId?: string | null;
  linkedWorkUnitId?: string | null;
  updatedAt?: string | null;
  hasDiffAvailable?: boolean;
}

export interface ProcessFlowRequestInput {
  requestId: string;
  projectId: string;
  threadId?: string | null;
  taskId?: string | null;
  operationId?: string | null;
  category: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt?: string | null;
  termsDigest?: string | null;
  /** True when the current authenticated operator is eligible to resolve this request. */
  canCurrentOperatorResolve?: boolean;
  /** True when this request is a non-authorizing clarification question rather than a signed permission. */
  isClarification?: boolean;
}

// Returned only by the authenticated per-node actions read. The closed v1 graph stays unchanged.
export interface ProcessFlowReviewTarget {
  operationId: string;
  threadId: string;
  assignmentRevision: number;
  assigneeId: string;
  outputDigest: string | null;
  selectionDigest: string | null;
  testedTree: string | null;
  draftId: string | null;
  requiresWorktree: boolean;
}

export interface ProcessFlowActionItem {
  kind: 'answer' | 'review_and_approve';
  requestId: string;
  title: string;
  category: string;
  taskId: string;
  termsDigest: string | null;
  estimatedCostUsd: number | null;
}

export interface ProcessFlowProjectInput {
  project: ProjectRecord;
  workspaceTag: string;
  privateScope: boolean;
  /** Independently observed active coordinator state (active children alone NEVER imply active coordinator). */
  coordinatorActive?: boolean;
  coordinatorObservedAt?: string | null;
  coordinatorStartedAt?: string | null;
  coordinatorModelLabel?: string | null;
  coordinatorEffortLabel?: string | null;
  coordinatorFencedReason?: string | null;
  /** Whether the current operator may answer clarifications / write in this project. */
  canWrite: boolean;
  /** Whether the current operator may submit signed human approvals in this project. */
  canApprove: boolean;
  /** Whether the current operator may persist personal seen markers in this project. */
  canMarkSeen?: boolean;
  /** Whether scoped diff/artifact inspection is available on this surface. */
  canOpenDiff?: boolean;
  threads: ProcessFlowThreadInput[];
  outbox: Array<Omit<ProjectOutboxRecord, 'lease_token' | 'runtime_started_by'>>;
  tasks?: LobbyTask[];
  requests: ProcessFlowRequestInput[];
}

export interface ProcessFlowSeenRecord {
  scopeId: string;
  projectId: string;
  operatorId: string;
  nodeId: string;
  revisionDigest: string;
  seenAt: string;
}

/** Immutable non-authorizing clarification reply bound to a scoped project request (Phase 56/57). */
export interface ProjectClarificationReplyRecord {
  replyId: string;
  scopeId: string;
  projectId: string;
  requestId: string;
  threadId: string;
  operationId: string | null;
  revisionDigest: string;
  actorId: string;
  answer: string;
  answerHash: string;
  clientRequestId: string;
  answeredAt: string;
}

/** Minimal opaque invalidation event emitted on authenticated scoped Process Flow streams. */
export interface ProcessFlowInvalidationEvent {
  seq: number;
  scopeId: string;
  reason:
    | 'connected'
    | 'mark_seen'
    | 'request_answered'
    | 'request_triaged'
    | 'request_created'
    | 'outbox_updated'
    | 'project_updated'
    | 'access_changed';
  observedAt: string;
}

export interface BuildProcessFlowInput {
  /** Optional, never serialized into the snapshot. Collected from the exact same authorized projection. */
  actionItems?: Map<string, ProcessFlowActionItem[]>;
  reviewTargets?: Map<string, ProcessFlowReviewTarget>;
  /** Injected evaluation clock in epoch milliseconds (deterministic). */
  nowMs: number;
  /** Workspace or lobby scope identifier bound into every `revisionDigest`. */
  scopeId: string;
  /** Desired stream freshness (`live` | `stale` | `offline` | `replay`). */
  streamFreshness?: ProcessFlowStreamFreshness;
  /** Explicit stream disconnection indicator (degrades `live` -> `offline`). */
  streamDisconnected?: boolean;
  /** Last stream transport observation UTC ISO timestamp (used for transport staleness check). */
  streamObservedAt?: string | null;
  /** Active node/coordinator observation staleness threshold (ms). Default: 5 minutes. */
  staleThresholdMs?: number;
  /** Stream transport staleness threshold (ms). Default: `staleThresholdMs`. */
  streamStaleAfterMs?: number;
  /** Prefiltered, ACL-authorized projects only. */
  projects: ProcessFlowProjectInput[];
  /** Current operator's persisted personal `Mark seen` markers only. */
  seenMarkers?: ReadonlyArray<Pick<ProcessFlowSeenRecord, 'projectId' | 'nodeId' | 'revisionDigest' | 'seenAt'>>;
  /** Optional canonical decision summary for metrics (authorized for this principal only). */
  decisionSummary?: CanonicalDecisionSummary | null;
  /** Optional explicit authorized provider quota inputs (takes precedence over `decisionSummary`). */
  providerQuotas?: ProviderQuotaInput[];
  /** Optional explicit authorized confirmed USD metric. */
  confirmedSpendUsd?: TaggedMetricInput<number>;
  /** Optional explicit authorized reserved USD metric. */
  reservedSpendUsd?: TaggedMetricInput<number>;
  /** False for unauthenticated/unauthorized principals (forces empty quotaBar & unavailable spend). */
  operatorCanViewMetrics?: boolean;
}

export class ProcessFlowError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(`${code}: ${message}`);
    this.name = 'ProcessFlowError';
    this.code = code;
    this.status = status;
  }
}

const STATE_CLUSTER_PRIORITY: Record<ProcessFlowState, number> = {
  fenced_or_stale: 5,
  waiting_for_user: 4,
  working: 3,
  done_to_review: 2,
  idle: 1,
};

const VALID_STATES = new Set<ProcessFlowState>([
  'waiting_for_user',
  'done_to_review',
  'working',
  'idle',
  'fenced_or_stale',
]);

const VALID_STREAM_FRESHNESS = new Set<ProcessFlowStreamFreshness>(['live', 'stale', 'offline', 'replay']);
const VALID_METRIC_FRESHNESS = new Set<ValueFreshness>(['reported', 'estimated', 'stale', 'unavailable']);
const VALID_QUICK_ACTIONS = new Set<ProcessFlowQuickAction>(['mark_seen', 'answer', 'review_and_approve', 'open_diff']);
const VALID_BLOCKER_KINDS = new Set<Exclude<ProcessFlowBlockerKind, null>>([
  'permission',
  'answer',
  'review',
  'reconciliation',
]);
const VALID_EDGE_KINDS = new Set<ProcessFlowEdgeSemanticKind>(['delegation', 'fan_out', 'review_gate']);
const VALID_PROVENANCE = new Set<ProcessFlowNodeProvenance>(['live_observed', 'replay_fixture']);

const FORBIDDEN_KEY_RE =
  /(?:^|_)(?:lease_?token|private_?key|secret|password|passwd|api_?key|auth_?token|access_?token|refresh_?token|session_?token|cookie|mnemonic|seed_?phrase|runtime_started_by)$/i;

const RAW_SECRET_VALUE_RE =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|sk-[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|dlease_[a-f0-9]{16,}|lease_[a-f0-9]{16,})/i;

/** Strips control chars, redacts accidental secrets, normalizes whitespace, and bounds display text. */
export function sanitizeProcessFlowText(raw: unknown, maxLen: number, fallback: string): string {
  const str = typeof raw === 'string' ? raw : '';
  const noCtrl = str.replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!noCtrl) return fallback;
  const redacted = redactSensitiveText(noCtrl).text
    .replace(/dlease_[a-f0-9]{8,}/gi, '[REDACTED]')
    .replace(/lease_[a-f0-9]{8,}/gi, '[REDACTED]')
    .replace(/https?:\/\/[^\s]+/gi, '[URL_REDACTED]');
  const clean = redacted.replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > maxLen ? `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…` : clean;
}

function sanitizeOptionalText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const noCtrl = raw.replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!noCtrl) return null;
  return sanitizeProcessFlowText(noCtrl, maxLen, '');
}

function parseStrictUtcMs(iso: unknown): number | null {
  if (!isStrictUtcIsoTimestamp(iso)) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function toUtcIso(ms: number): string {
  return new Date(ms).toISOString();
}

function normalizeUtcIso(iso: unknown): string | null {
  const ms = parseStrictUtcMs(iso);
  return ms !== null ? (iso as string) : null;
}

export function processFlowCoordinatorId(projectId: string): string {
  return `coord:${projectId}`;
}

export function processFlowNodeId(projectId: string, operationId: string): string {
  return `node:${projectId}:${operationId}`;
}

export function computeNodeRevisionDigest(input: {
  scopeId: string;
  projectId: string;
  projectRevision: number;
  nodeId: string;
  operationId: string;
  assignmentRevision: number;
  activeRequestId: string | null;
  outputDigest: string | null;
  reviewedSelectionDigest: string | null;
  reviewVerdict: string | null;
  status: string;
}): string {
  // Explicitly excludes secrets, lease tokens, operator identity, seenByOperator, and hidden child IDs.
  return createHash('sha256')
    .update(
      JSON.stringify([
        'agent-os/process-flow/revision/v1',
        input.scopeId,
        input.projectId,
        input.projectRevision,
        input.nodeId,
        input.operationId,
        input.assignmentRevision,
        input.activeRequestId,
        input.outputDigest,
        input.reviewedSelectionDigest,
        input.reviewVerdict,
        input.status,
      ]),
    )
    .digest('hex');
}

function buildUnavailableMetric<T>(source: string, staleAfterMs: number | null = null): ProcessFlowMetric<T> {
  return {
    value: null,
    freshness: 'unavailable',
    source: sanitizeProcessFlowText(source, 96, 'unavailable'),
    observedAt: null,
    ageMs: null,
    staleAfterMs:
      typeof staleAfterMs === 'number' && Number.isFinite(staleAfterMs) && staleAfterMs >= 0
        ? Math.floor(staleAfterMs)
        : null,
  };
}

function evaluateAmountMetric(
  raw: TaggedMetricInput<number> | TaggedMetricValue<number> | undefined,
  nowMs: number,
  defaultSource: string,
): ProcessFlowMetric<number> {
  const source = sanitizeProcessFlowText(raw?.source || defaultSource, 96, defaultSource);
  const staleAfter =
    raw && typeof raw.stale_after_ms === 'number' && Number.isFinite(raw.stale_after_ms) && raw.stale_after_ms >= 0
      ? Math.floor(raw.stale_after_ms)
      : null;
  if (!raw || raw.freshness === 'unavailable' || raw.value === null || raw.value === undefined) {
    return buildUnavailableMetric<number>(source, staleAfter);
  }
  if (typeof raw.value !== 'number' || !Number.isFinite(raw.value) || raw.value < 0) {
    return buildUnavailableMetric<number>(source, staleAfter);
  }
  const obsIso = normalizeUtcIso(raw.observed_at);
  const obsMs = parseStrictUtcMs(obsIso);
  // Schema & truthfulness rule: non-unavailable metrics MUST carry a valid UTC observedAt & ageMs.
  if (obsIso === null || obsMs === null || obsMs > nowMs) {
    return buildUnavailableMetric<number>(source, staleAfter);
  }
  const ageMs = Math.max(0, Math.floor(nowMs - obsMs));
  let freshness: ValueFreshness = VALID_METRIC_FRESHNESS.has(raw.freshness) ? raw.freshness : 'unavailable';
  if (freshness === 'unavailable') return buildUnavailableMetric<number>(source, staleAfter);
  if ((freshness === 'reported' || freshness === 'estimated') && staleAfter !== null && ageMs > staleAfter) {
    freshness = 'stale';
  }
  return {
    value: raw.value,
    freshness,
    source,
    observedAt: obsIso,
    ageMs,
    staleAfterMs: staleAfter,
  };
}

function evaluatePercentageMetric(
  raw: TaggedMetricInput<number> | TaggedMetricValue<number> | undefined,
  nowMs: number,
  defaultSource: string,
): ProcessFlowMetric<number> {
  const m = evaluateAmountMetric(raw, nowMs, defaultSource);
  if (m.freshness === 'unavailable' || m.value === null) return m;
  if (m.value < 0 || m.value > 100) {
    return buildUnavailableMetric<number>(m.source, m.staleAfterMs);
  }
  return m;
}

function evaluateResetMetric(
  raw: TaggedMetricInput<string> | TaggedMetricValue<string> | undefined,
  nowMs: number,
  defaultSource: string,
): ProcessFlowMetric<string> {
  const source = sanitizeProcessFlowText(raw?.source || defaultSource, 96, defaultSource);
  const staleAfter =
    raw && typeof raw.stale_after_ms === 'number' && Number.isFinite(raw.stale_after_ms) && raw.stale_after_ms >= 0
      ? Math.floor(raw.stale_after_ms)
      : null;
  if (!raw || raw.freshness === 'unavailable' || raw.value === null || raw.value === undefined) {
    return buildUnavailableMetric<string>(source, staleAfter);
  }
  const resetIso = normalizeUtcIso(raw.value);
  const obsIso = normalizeUtcIso(raw.observed_at);
  const obsMs = parseStrictUtcMs(obsIso);
  if (resetIso === null || obsIso === null || obsMs === null || obsMs > nowMs) {
    return buildUnavailableMetric<string>(source, staleAfter);
  }
  const ageMs = Math.max(0, Math.floor(nowMs - obsMs));
  let freshness: ValueFreshness = VALID_METRIC_FRESHNESS.has(raw.freshness) ? raw.freshness : 'unavailable';
  if (freshness === 'unavailable') return buildUnavailableMetric<string>(source, staleAfter);
  if ((freshness === 'reported' || freshness === 'estimated') && staleAfter !== null && ageMs > staleAfter) {
    freshness = 'stale';
  }
  if (Date.parse(resetIso) <= nowMs) freshness = 'stale';
  return {
    value: resetIso,
    freshness,
    source,
    observedAt: obsIso,
    ageMs,
    staleAfterMs: staleAfter,
  };
}

function deriveProcessFlowUsedPct(
  providerId: string,
  windowLabel: string,
  remaining: ProcessFlowMetric<number>,
  limitRaw: TaggedMetricInput<number> | TaggedMetricValue<number> | undefined,
  explicitUsedPct: TaggedMetricInput<number> | TaggedMetricValue<number> | undefined,
  remainingUnit: string | undefined,
  limitUnit: string | undefined,
  nowMs: number,
): ProcessFlowMetric<number> {
  const defaultSource = `${providerId}:${windowLabel}:quota`;
  if (explicitUsedPct) {
    return evaluatePercentageMetric(explicitUsedPct, nowMs, `${providerId}:${windowLabel}:used-pct`);
  }
  if (!limitRaw) {
    return buildUnavailableMetric<number>(defaultSource, remaining.staleAfterMs);
  }
  const limit = evaluateAmountMetric(limitRaw, nowMs, defaultSource);
  const remUnit = (remainingUnit ?? '').trim().toLowerCase();
  const limUnit = (limitUnit ?? '').trim().toLowerCase();
  const unitsMatch = (!remUnit && !limUnit) || (remUnit.length > 0 && remUnit === limUnit);
  if (
    !unitsMatch ||
    limit.freshness === 'unavailable' ||
    remaining.freshness === 'unavailable' ||
    limit.value === null ||
    remaining.value === null ||
    limit.value <= 0 ||
    remaining.value < 0 ||
    remaining.value > limit.value ||
    limit.observedAt === null ||
    remaining.observedAt === null
  ) {
    return buildUnavailableMetric<number>(defaultSource, remaining.staleAfterMs);
  }
  const pct = Math.min(100, Math.max(0, Math.round(((limit.value - remaining.value) / limit.value) * 10000) / 100));
  const freshness: ValueFreshness =
    limit.freshness === 'stale' || remaining.freshness === 'stale'
      ? 'stale'
      : limit.freshness === 'estimated' || remaining.freshness === 'estimated'
        ? 'estimated'
        : 'reported';
  const remMs = parseStrictUtcMs(remaining.observedAt)!;
  const limMs = parseStrictUtcMs(limit.observedAt)!;
  const obsMs = Math.min(remMs, limMs);
  const staleVals = [remaining.staleAfterMs, limit.staleAfterMs].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0,
  );
  return {
    value: pct,
    freshness,
    source: remaining.source,
    observedAt: toUtcIso(obsMs),
    ageMs: Math.max(0, Math.floor(nowMs - obsMs)),
    staleAfterMs: staleVals.length > 0 ? Math.min(...staleVals) : null,
  };
}

function projectQuotaWindow(
  providerId: string,
  w: ProviderQuotaWindowInput | ProviderQuotaWindowSnapshot,
  nowMs: number,
): ProcessFlowQuotaWindow {
  const windowLabel = sanitizeProcessFlowText(w.window_label, 48, 'window');
  const remaining = evaluateAmountMetric(w.remaining, nowMs, `${providerId}:${windowLabel}:quota`);
  const usedPct = deriveProcessFlowUsedPct(
    providerId,
    windowLabel,
    remaining,
    w.limit,
    w.used_pct,
    w.remaining_unit,
    w.limit_unit,
    nowMs,
  );
  const resetsAt = evaluateResetMetric(w.reset_at, nowMs, `${providerId}:${windowLabel}:reset-header`);
  return { windowLabel, remaining, usedPct, resetsAt };
}

function projectQuotaProviders(
  quotas: ReadonlyArray<ProviderQuotaInput | ProviderQuotaSnapshot>,
  nowMs: number,
): ProcessFlowQuotaProvider[] {
  const result: ProcessFlowQuotaProvider[] = [];
  const seenIds = new Set<string>();
  for (const pq of quotas) {
    const providerId = sanitizeProcessFlowText(pq.provider_id, 64, '');
    if (!providerId || seenIds.has(providerId)) continue;
    seenIds.add(providerId);
    const label = sanitizeProcessFlowText(pq.label, 96, providerId);
    let windows: ProcessFlowQuotaWindow[];
    if (Array.isArray(pq.windows) && pq.windows.length > 0) {
      windows = pq.windows.map((w) => projectQuotaWindow(providerId, w, nowMs));
    } else {
      // Single legacy reading maps strictly to ONE labelled window (never invents a second window).
      const legacyLabel =
        sanitizeOptionalText(pq.window_label, 48) ||
        (pq.limit_status?.value && typeof pq.limit_status.value === 'string'
          ? sanitizeProcessFlowText(pq.limit_status.value, 48, 'Current window')
          : 'Current window');
      const remaining = evaluateAmountMetric(pq.remaining, nowMs, `${providerId}:quota`);
      const usedPct = deriveProcessFlowUsedPct(
        providerId,
        legacyLabel,
        remaining,
        pq.limit,
        pq.used_pct,
        pq.remaining_unit,
        pq.limit_unit,
        nowMs,
      );
      const resetsAt = evaluateResetMetric(pq.reset_at, nowMs, `${providerId}:reset-header`);
      windows = [{ windowLabel: legacyLabel, remaining, usedPct, resetsAt }];
    }
    result.push({ providerId, label, windows });
  }
  result.sort((a, b) => a.providerId.localeCompare(b.providerId));
  return result;
}

function summarizeClusterState(states: readonly ProcessFlowState[]): ProcessFlowState {
  let best: ProcessFlowState = 'idle';
  for (const st of states) {
    if (STATE_CLUSTER_PRIORITY[st] > STATE_CLUSTER_PRIORITY[best]) {
      best = st;
    }
  }
  return best;
}

const CLARIFICATION_CATEGORIES = new Set([
  'clarification',
  'hand_raise',
  'question',
  'info_request',
  'input_required',
  'general',
]);

export function isClarificationCategory(category: string): boolean {
  const cat = String(category ?? '').trim().toLowerCase();
  if (!cat || isHumanOnlyProjectCategory(cat)) return false;
  return CLARIFICATION_CATEGORIES.has(cat);
}

export function isRequestClarification(req: ProcessFlowRequestInput): boolean {
  if (!isClarificationCategory(req.category)) return false;
  return req.isClarification !== false;
}

/**
 * Projects prefiltered, ACL-authorized project/thread/outbox/request/telemetry records into a
 * single closed `agent-os/process-flow/v1` snapshot.
 */
export function buildProcessFlowSnapshot(input: BuildProcessFlowInput): ProcessFlowSnapshot {
  if (!Number.isFinite(input.nowMs) || input.nowMs < 0) {
    throw new ProcessFlowError('INVALID_CLOCK', 'nowMs must be a finite non-negative epoch millisecond timestamp.', 400);
  }
  const scopeId = String(input.scopeId ?? '').trim();
  if (!scopeId) {
    throw new ProcessFlowError('SCOPE_REQUIRED', 'scopeId is required for process flow projection.', 400);
  }

  const nowMs = Math.floor(input.nowMs);
  const generatedAt = toUtcIso(nowMs);
  const staleThresholdMs =
    typeof input.staleThresholdMs === 'number' && Number.isFinite(input.staleThresholdMs) && input.staleThresholdMs >= 0
      ? Math.floor(input.staleThresholdMs)
      : DEFAULT_PROCESS_FLOW_STALE_THRESHOLD_MS;
  const streamStaleAfterMs =
    typeof input.streamStaleAfterMs === 'number' && Number.isFinite(input.streamStaleAfterMs) && input.streamStaleAfterMs >= 0
      ? Math.floor(input.streamStaleAfterMs)
      : staleThresholdMs;

  // Determine effective streamFreshness (transport drop or expired stream timestamp degrades live -> offline/stale).
  let streamFreshness: ProcessFlowStreamFreshness = input.streamFreshness ?? 'live';
  if (!VALID_STREAM_FRESHNESS.has(streamFreshness)) {
    throw new ProcessFlowError('INVALID_STREAM_FRESHNESS', `Unsupported streamFreshness "${String(streamFreshness)}".`, 400);
  }
  const observed = (raw: unknown) => {
    const ms = parseStrictUtcMs(raw);
    return ms !== null && ms <= nowMs ? toUtcIso(ms) : null;
  };
  const streamObsIso = observed(input.streamObservedAt);
  const streamObsMs = parseStrictUtcMs(streamObsIso);
  if (streamFreshness === 'live') {
    if (input.streamDisconnected === true) {
      streamFreshness = 'offline';
    } else if (input.streamObservedAt != null && (streamObsMs === null || nowMs - streamObsMs > streamStaleAfterMs)) {
      streamFreshness = 'stale';
    }
  }
  const isReplay = streamFreshness === 'replay';
  const streamDegraded = streamFreshness === 'stale' || streamFreshness === 'offline';
  const provenance: ProcessFlowNodeProvenance = isReplay ? 'replay_fixture' : 'live_observed';

  // Index current operator's seen markers strictly by `(projectId, nodeId)`.
  const seenByKey = new Map<string, { revisionDigest: string; seenAt: string }>();
  for (const m of input.seenMarkers ?? []) {
    if (!m.projectId || !m.nodeId || !m.revisionDigest) continue;
    seenByKey.set(`${m.projectId}::${m.nodeId}`, {
      revisionDigest: m.revisionDigest,
      seenAt: m.seenAt,
    });
  }

  const observationTimesMs: number[] = [];
  const collectObservation = (iso: string | null | undefined) => {
    const ms = parseStrictUtcMs(iso);
    if (ms !== null) observationTimesMs.push(ms);
  };
  if (streamObsIso) collectObservation(streamObsIso);

  const coordinators: ProcessFlowCoordinator[] = [];
  const nodes: ProcessFlowNode[] = [];
  const edges: ProcessFlowEdge[] = [];
  const seenProjectIds = new Set<string>();
  const globalIds = new Set<string>();

  const sortedProjects = [...input.projects].sort((a, b) =>
    a.project.project_id.localeCompare(b.project.project_id),
  );

  for (const projInput of sortedProjects) {
    const { project } = projInput;
    const projectId = String(project.project_id ?? '').trim();
    if (!projectId) {
      throw new ProcessFlowError('INVALID_TOPOLOGY', 'Project record is missing project_id.', 400);
    }
    if (seenProjectIds.has(projectId)) {
      throw new ProcessFlowError('DUPLICATE_PROJECT_ID', `Duplicate project "${projectId}" in process flow input.`, 400);
    }
    seenProjectIds.add(projectId);

    const coordId = processFlowCoordinatorId(projectId);
    if (globalIds.has(coordId)) {
      throw new ProcessFlowError('DUPLICATE_NODE_ID', `Duplicate coordinator ID "${coordId}".`, 400);
    }
    globalIds.add(coordId);

    const workspaceTag = sanitizeProcessFlowText(projInput.workspaceTag || project.name, 64, 'workspace');
    const coordObsIso = observed(projInput.coordinatorObservedAt);
    const coordObsMs = parseStrictUtcMs(coordObsIso);
    const coordStartMs = parseStrictUtcMs(projInput.coordinatorStartedAt) ?? coordObsMs;
    if (coordObsIso) collectObservation(coordObsIso);

    // Coordinator state: working ONLY from confirmed active coordinator observation (active children alone NEVER imply working).
    let coordState: ProcessFlowState;
    let coordElapsedMs: number | null = null;
    if (projInput.coordinatorFencedReason) {
      coordState = 'fenced_or_stale';
    } else if (projInput.coordinatorActive === true) {
      if (coordObsMs === null || (!isReplay && (streamDegraded || nowMs - coordObsMs > staleThresholdMs))) {
        coordState = 'fenced_or_stale';
      } else {
        coordState = 'working';
        coordElapsedMs = coordStartMs !== null ? Math.max(0, Math.floor(nowMs - coordStartMs)) : 0;
      }
    } else {
      coordState = 'idle';
    }

    coordinators.push({
      id: coordId,
      projectId,
      agentId: project.boss_agent_id ? sanitizeOptionalText(project.boss_agent_id, 96) : null,
      modelLabel: sanitizeOptionalText(projInput.coordinatorModelLabel, 96),
      effortLabel: sanitizeOptionalText(projInput.coordinatorEffortLabel, 48),
      workspaceTag,
      state: coordState,
      elapsedMs: coordElapsedMs,
      observedAt: coordObsIso,
      label: sanitizeProcessFlowText(project.name, 160, projectId),
      privateScope: Boolean(projInput.privateScope),
      column: 0,
    });

    // Build thread lookup and validate acyclicity within this project.
    const threadsById = new Map<string, ProcessFlowThreadInput>();
    for (const th of projInput.threads) {
      if (!th.threadId) {
        throw new ProcessFlowError('INVALID_TOPOLOGY', 'Thread record missing threadId.', 400);
      }
      if (threadsById.has(th.threadId)) {
        throw new ProcessFlowError('DUPLICATE_THREAD_ID', `Duplicate thread "${th.threadId}" in project.`, 400);
      }
      threadsById.set(th.threadId, th);
    }

    // Validate thread parent chains are acyclic.
    for (const th of threadsById.values()) {
      const visited = new Set<string>([th.threadId]);
      let curParent = th.parentThreadId;
      while (curParent) {
        if (visited.has(curParent)) {
          throw new ProcessFlowError('TOPOLOGY_CYCLE_DETECTED', 'Cycle detected in project thread hierarchy.', 400);
        }
        visited.add(curParent);
        if (curParent === project.root_thread_id) break;
        const parentTh = threadsById.get(curParent);
        if (!parentTh) {
          throw new ProcessFlowError('UNRESOLVED_ANCESTOR_REFERENCE', 'Unresolved parent thread reference in authorized scope.', 400);
        }
        curParent = parentTh.parentThreadId;
      }
    }

    // Index tasks by task_id for title fallback.
    const tasksById = new Map<string, LobbyTask>();
    for (const t of projInput.tasks ?? []) {
      if (t.task_id) tasksById.set(t.task_id, t);
    }

    // Index work units by operation_id, work_unit_id, and child_thread_id (reject duplicates).
    const opsByOpId = new Map<string, Omit<ProjectOutboxRecord, 'lease_token' | 'runtime_started_by'>>();
    const opsByUnitId = new Map<string, Omit<ProjectOutboxRecord, 'lease_token' | 'runtime_started_by'>>();
    const opByChildThreadId = new Map<string, Omit<ProjectOutboxRecord, 'lease_token' | 'runtime_started_by'>>();

    for (const op of projInput.outbox) {
      if (!op.operation_id || !op.work_unit_id) {
        throw new ProcessFlowError('INVALID_TOPOLOGY', 'Work unit missing operation_id or work_unit_id.', 400);
      }
      if (op.project_id !== projectId) {
        throw new ProcessFlowError('CROSS_PROJECT_REFERENCE', 'Work unit project_id does not match project scope.', 400);
      }
      if (opsByOpId.has(op.operation_id)) {
        throw new ProcessFlowError('DUPLICATE_NODE_ID', `Duplicate operation_id "${op.operation_id}".`, 400);
      }
      if (opsByUnitId.has(op.work_unit_id)) {
        throw new ProcessFlowError('DUPLICATE_WORK_UNIT_ID', `Duplicate work_unit_id "${op.work_unit_id}".`, 400);
      }
      if (op.child_thread_id) {
        if (!threadsById.has(op.child_thread_id)) {
          throw new ProcessFlowError('UNRESOLVED_THREAD_REFERENCE', 'Work unit references an inaccessible or missing child thread.', 400);
        }
        if (opByChildThreadId.has(op.child_thread_id)) {
          throw new ProcessFlowError('DUPLICATE_THREAD_BINDING', 'Multiple work units bound to the same child thread.', 400);
        }
        opByChildThreadId.set(op.child_thread_id, op);
      }
      opsByOpId.set(op.operation_id, op);
      opsByUnitId.set(op.work_unit_id, op);
    }

    // Resolve canonical parent for each work unit strictly from thread ancestry / explicit parent_work_unit_id (NEVER depends_on!).
    const parentNodeIdByOpId = new Map<string, { parentId: string; column: 1 | 2 }>();
    const parentOpIdByOpId = new Map<string, string | null>();

    for (const op of projInput.outbox) {
      let threadParentOp: Omit<ProjectOutboxRecord, 'lease_token' | 'runtime_started_by'> | null = null;
      if (op.child_thread_id) {
        const th = threadsById.get(op.child_thread_id)!;
        let curParentThread = th.parentThreadId;
        const visited = new Set<string>([th.threadId]);
        while (curParentThread && curParentThread !== project.root_thread_id) {
          if (visited.has(curParentThread)) {
            throw new ProcessFlowError('TOPOLOGY_CYCLE_DETECTED', 'Cycle detected resolving parent work unit.', 400);
          }
          visited.add(curParentThread);
          const candidateOp = opByChildThreadId.get(curParentThread);
          if (candidateOp) {
            threadParentOp = candidateOp;
            break;
          }
          const anc = threadsById.get(curParentThread);
          if (!anc) {
            throw new ProcessFlowError('UNRESOLVED_ANCESTOR_REFERENCE', 'Broken ancestor chain in authorized project.', 400);
          }
          curParentThread = anc.parentThreadId;
        }
      }

      let explicitParentOp: Omit<ProjectOutboxRecord, 'lease_token' | 'runtime_started_by'> | null = null;
      if (op.parent_work_unit_id) {
        explicitParentOp = opsByUnitId.get(op.parent_work_unit_id) ?? null;
        if (!explicitParentOp) {
          throw new ProcessFlowError('UNRESOLVED_PARENT_WORK_UNIT', 'Work unit references missing parent_work_unit_id.', 400);
        }
        if (explicitParentOp.operation_id === op.operation_id) {
          throw new ProcessFlowError('TOPOLOGY_CYCLE_DETECTED', 'Work unit cannot be its own parent.', 400);
        }
      }

      if (threadParentOp && explicitParentOp && threadParentOp.operation_id !== explicitParentOp.operation_id) {
        throw new ProcessFlowError(
          'PARENT_ANCESTRY_CONFLICT',
          'Work unit parent_work_unit_id conflicts with child thread parent ancestry.',
          400,
        );
      }

      const resolvedParentOp = threadParentOp ?? explicitParentOp;
      if (resolvedParentOp) {
        parentOpIdByOpId.set(op.operation_id, resolvedParentOp.operation_id);
        parentNodeIdByOpId.set(op.operation_id, {
          parentId: processFlowNodeId(projectId, resolvedParentOp.operation_id),
          column: 2,
        });
      } else {
        parentOpIdByOpId.set(op.operation_id, null);
        parentNodeIdByOpId.set(op.operation_id, {
          parentId: coordId,
          column: 1,
        });
      }
    }

    // Verify work-unit parent links are acyclic (even if explicit parent_work_unit_id formed a loop).
    for (const opId of parentOpIdByOpId.keys()) {
      const visited = new Set<string>([opId]);
      let cur = parentOpIdByOpId.get(opId) ?? null;
      while (cur) {
        if (visited.has(cur)) {
          throw new ProcessFlowError('TOPOLOGY_CYCLE_DETECTED', 'Cycle detected in work unit parentage.', 400);
        }
        visited.add(cur);
        cur = parentOpIdByOpId.get(cur) ?? null;
      }
    }

    // Group pending authorized requests per operation.
    const pendingRequestsByOpId = new Map<string, ProcessFlowRequestInput[]>();
    for (const req of projInput.requests) {
      if (req.projectId !== projectId) continue;
      if (req.status !== 'pending' && req.status !== 'quorum_pending') continue;
      let targetOp: Omit<ProjectOutboxRecord, 'lease_token' | 'runtime_started_by'> | undefined;
      if (req.operationId && opsByOpId.has(req.operationId)) {
        targetOp = opsByOpId.get(req.operationId);
      } else if (req.threadId && opByChildThreadId.has(req.threadId)) {
        targetOp = opByChildThreadId.get(req.threadId);
      } else if (req.taskId) {
        targetOp = projInput.outbox.find((o) => o.task_id === req.taskId);
      } else {
        targetOp = projInput.outbox.find((o) => o.blocked_by_request_id === req.requestId);
      }
      if (!targetOp || (req.operationId && req.operationId !== targetOp.operation_id)
          || (req.threadId && req.threadId !== targetOp.child_thread_id)
          || (req.taskId && req.taskId !== targetOp.task_id)) continue;
      const list = pendingRequestsByOpId.get(targetOp.operation_id) ?? [];
      list.push(req);
      pendingRequestsByOpId.set(targetOp.operation_id, list);
    }

    // Build projected nodes for this project.
    const projectNodes: ProcessFlowNode[] = [];
    const projectNodeById = new Map<string, ProcessFlowNode>();
    const nodeDeliverableKind = new Map<string, string>();

    for (const op of projInput.outbox) {
      const nodeId = processFlowNodeId(projectId, op.operation_id);
      if (globalIds.has(nodeId)) {
        throw new ProcessFlowError('DUPLICATE_NODE_ID', `Duplicate node ID "${nodeId}".`, 400);
      }
      globalIds.add(nodeId);

      const parentInfo = parentNodeIdByOpId.get(op.operation_id)!;
      const childThread = op.child_thread_id ? threadsById.get(op.child_thread_id) : undefined;
      const linkedTask = op.task_id ? tasksById.get(op.task_id) : undefined;

      const rawTitle = childThread?.title || linkedTask?.title || op.work_unit_id;
      const title = sanitizeProcessFlowText(rawTitle, 200, op.work_unit_id);

      const nodeRequests = [...(pendingRequestsByOpId.get(op.operation_id) ?? [])].sort((a, b) => {
        const cmp = a.createdAt.localeCompare(b.createdAt);
        return cmp !== 0 ? cmp : a.requestId.localeCompare(b.requestId);
      });

      const pendingPermissions = nodeRequests.filter((r) => !isRequestClarification(r));
      const pendingClarifications = nodeRequests.filter((r) => isRequestClarification(r));

      const resolvablePermissions = pendingPermissions.filter(
        (r) => projInput.canApprove && r.canCurrentOperatorResolve !== false && r.status === 'pending'
          && r.requestId === op.blocked_by_request_id && op.status === 'blocked'
          && ['scope_change', 'tool_access', 'repo_access'].includes(r.category),
      );
      const resolvableClarifications = pendingClarifications.filter(
        (r) => projInput.canWrite && r.canCurrentOperatorResolve !== false && r.status === 'pending'
          && r.requestId !== op.blocked_by_request_id,
      );

      // Select canonical observation timestamp for this work unit (only strict UTC ISO counts!).
      const rawObsCandidate =
        op.evidence?.reported_at ||
        op.completed_at ||
        op.updated_at ||
        op.created_at ||
        null;
      const obsIso = observed(rawObsCandidate);
      const obsMs = parseStrictUtcMs(obsIso);
      if (obsIso) collectObservation(obsIso);

      const completedIso = normalizeUtcIso(op.completed_at);
      const createdMs = parseStrictUtcMs(op.created_at) ?? obsMs;

      // Detect inconsistent evidence (e.g. code_repo claiming completed with conflicting test verification or fenced state).
      const evidenceInconsistent = Boolean(
        op.evidence &&
          op.evidence.verified_tests_passed === true &&
          op.tested_tree_sha256 &&
          op.evidence.tested_tree_sha256 &&
          op.evidence.tested_tree_sha256 !== op.tested_tree_sha256,
      );

      const isActiveExpired = op.status === 'active' && !isReplay &&
        (streamDegraded || obsMs === null || nowMs - obsMs > staleThresholdMs);

      const isFencedReason = Boolean(
        op.blocked_reason &&
          (op.blocked_reason.startsWith('fenced') ||
            op.blocked_reason.startsWith('reconciliation') ||
            op.blocked_reason === 'upstream_dependency_failed'),
      );

      // Determine state strictly in the sprint-56.0.1 priority order:
      // 1. fenced_or_stale
      // 2. waiting_for_user (current operator can resolve pending permission or clarification)
      // 3. done_to_review (reviewable completed/in_review output with review outstanding)
      // 4. working (observed active run within staleness window)
      // 5. idle (actual lifecycle label: queued, cancelled, waiting on someone else, completed w/ verdict)
      let state: ProcessFlowState;
      let statusLabel: string;
      let blockerKind: ProcessFlowBlockerKind = null;
      let blockerLabel: string | null = null;
      let activeRequestId: string | null = null;
      let elapsedMs: number | null = null;
      const quickActions: ProcessFlowQuickAction[] = [];

      const hasDiff = Boolean(
        projInput.canOpenDiff &&
          (op.requires_worktree ||
            op.deliverable_kind === 'code_repo' ||
            op.reviewed_selection_digest ||
            op.tested_tree_sha256 ||
            childThread?.hasDiffAvailable ||
            (op.evidence?.artifact_refs && op.evidence.artifact_refs.length > 0)),
      );

      if (op.reconciliation_required || op.status === 'failed' || evidenceInconsistent || isFencedReason || isActiveExpired) {
        state = 'fenced_or_stale';
        if (op.reconciliation_required) {
          blockerKind = 'reconciliation';
          blockerLabel = 'Reconciliation required before retrying';
          statusLabel = 'reconciliation required';
        } else if (op.status === 'failed') {
          blockerLabel = 'Execution failed. Check the authorized task details.';
          statusLabel = 'failed';
        } else if (evidenceInconsistent) {
          blockerLabel = 'Evidence digest mismatch';
          statusLabel = 'evidence mismatch';
        } else if (isFencedReason) {
          blockerLabel = 'Work unit fenced. Check the authorized task details.';
          statusLabel = 'fenced';
        } else {
          blockerLabel =
            obsMs === null
              ? 'Missing confirmed observation timestamp'
              : streamFreshness === 'offline'
                ? 'Stream disconnected'
                : 'Observation expired (stale)';
          statusLabel = streamFreshness === 'offline' ? 'offline · stale' : 'stale';
        }
        if (hasDiff && !streamDegraded) {
          quickActions.push('open_diff');
        }
      } else if (resolvablePermissions.length > 0 || resolvableClarifications.length > 0) {
        state = 'waiting_for_user';
        if (resolvablePermissions.length > 0) {
          const primary =
            resolvablePermissions.find((r) => r.requestId === op.blocked_by_request_id) ?? resolvablePermissions[0]!;
          activeRequestId = primary.requestId;
          blockerKind = 'permission';
          const extraCount = nodeRequests.length - 1;
          blockerLabel = sanitizeProcessFlowText(
            extraCount > 0 ? `Needs permission (+${extraCount} more)` : `Needs permission: ${primary.title}`,
            160,
            'Needs permission',
          );
          statusLabel = 'needs you · permission';
          if (!streamDegraded && !isReplay) {
            quickActions.push('review_and_approve');
          } else if (isReplay) {
            quickActions.push('review_and_approve');
          }
          if (resolvableClarifications.length > 0 && (!streamDegraded || isReplay)) {
            quickActions.push('answer');
          }
        } else {
          const primary = resolvableClarifications[0]!;
          activeRequestId = primary.requestId;
          blockerKind = 'answer';
          const extraCount = nodeRequests.length - 1;
          blockerLabel = sanitizeProcessFlowText(
            extraCount > 0 ? `Needs answer (+${extraCount} more)` : `Needs answer: ${primary.title}`,
            160,
            'Needs an answer',
          );
          statusLabel = 'needs you · answer';
          if (!streamDegraded || isReplay) {
            quickActions.push('answer');
          }
        }
        if (hasDiff) quickActions.push('open_diff');
      } else if (
        op.status === 'in_review' ||
        (op.status === 'completed' &&
          op.deliverable_kind !== 'review' &&
          op.evidence !== null &&
          op.evidence.review_verdict !== 'approved')
      ) {
        state = 'done_to_review';
        blockerKind = 'review';
        blockerLabel =
          op.deliverable_kind === 'code_repo' && !hasAuthoritativeTestVerification(op.evidence, op.tested_tree_sha256)
            ? 'Ready for review (checks pending)'
            : 'Ready for review';
        statusLabel = completedIso ? 'done · to review' : 'in review';
        const canMark = projInput.canMarkSeen !== false;
        if (canMark && (!streamDegraded || isReplay)) {
          quickActions.push('mark_seen');
        }
        if (hasDiff) quickActions.push('open_diff');
      } else if (op.status === 'active' && !nodeRequests.length) {
        state = 'working';
        statusLabel = 'working';
        elapsedMs = createdMs !== null ? Math.max(0, Math.floor(nowMs - createdMs)) : 0;
        if (hasDiff) quickActions.push('open_diff');
      } else {
        state = 'idle';
        if (pendingPermissions.length > 0) {
          activeRequestId = pendingPermissions[0]!.requestId;
          statusLabel = 'waiting on permission';
        } else if (pendingClarifications.length > 0) {
          activeRequestId = pendingClarifications[0]!.requestId;
          statusLabel = 'waiting on clarification';
        } else if (op.status === 'queued') {
          statusLabel = op.blocked_reason === 'waiting_on_dependencies' ? 'queued · waiting on dependency' : 'queued';
        } else if (op.status === 'cancelled') {
          statusLabel = 'cancelled';
        } else if (op.status === 'completed') {
          if (op.evidence?.review_verdict === 'approved') {
            statusLabel = op.deliverable_kind === 'review' ? 'review approved' : 'completed · approved';
          } else if (op.evidence?.review_verdict === 'changes_requested') {
            statusLabel = 'review · changes requested';
          } else {
            statusLabel = 'completed';
          }
        } else if (op.status === 'blocked') {
          statusLabel = 'blocked';
        } else {
          statusLabel = 'idle';
        }
        if (hasDiff) quickActions.push('open_diff');
      }

      // Carry only the exact authorized assignment. Never return arbitrary artifact refs or checkout paths.
      if (input.reviewTargets && !streamDegraded && !isReplay && quickActions.includes('open_diff')) {
        const draftId = 'draft_' + op.attempt_id;
        input.reviewTargets.set(nodeId, {
          operationId: op.operation_id, threadId: op.child_thread_id, assignmentRevision: op.assignment_revision,
          assigneeId: op.assignee_agent_id, outputDigest: op.evidence?.output_digest ?? null,
          selectionDigest: op.reviewed_selection_digest ?? null, testedTree: op.tested_tree_sha256 ?? null,
          draftId: op.evidence?.artifact_refs?.[0] === draftId ? draftId : null,
          requiresWorktree: op.requires_worktree || op.deliverable_kind === 'code_repo',
        });
      }

      // Multiple requests can share one work unit. A permission ID is never an answer target.
      const eligible = [...resolvablePermissions, ...resolvableClarifications];
      if (state === 'waiting_for_user' && !streamDegraded && !isReplay && input.actionItems) {
        input.actionItems.set(nodeId, eligible.map((r) => ({
          kind: isRequestClarification(r) ? 'answer' : 'review_and_approve',
          requestId: r.requestId,
          title: sanitizeProcessFlowText(r.title, 200, 'Project request'),
          category: r.category,
          taskId: op.task_id,
          termsDigest: r.termsDigest && /^[a-f0-9]{64}$/i.test(r.termsDigest) ? r.termsDigest : null,
          estimatedCostUsd: op.billing_mode === 'free_local' ? 0 :
            Number.isFinite(op.estimated_cost_usd) && op.estimated_cost_usd >= 0 ? op.estimated_cost_usd : null,
        })));
      }
      const revisionDigest = computeNodeRevisionDigest({
        scopeId,
        projectId,
        projectRevision: project.revision,
        nodeId,
        operationId: op.operation_id,
        assignmentRevision: op.assignment_revision,
        activeRequestId: state === 'waiting_for_user' ? JSON.stringify(eligible.map((r) =>
          [r.requestId, r.category, r.termsDigest ?? null, r.title, r.updatedAt ?? r.createdAt])) : activeRequestId,
        outputDigest: op.evidence?.output_digest ?? null,
        reviewedSelectionDigest: op.reviewed_selection_digest ?? null,
        reviewVerdict: op.evidence?.review_verdict ?? null,
        status: op.status,
      });

      const marker = seenByKey.get(`${projectId}::${nodeId}`);
      const seenByOperator = Boolean(
        state === 'done_to_review' && marker && marker.revisionDigest === revisionDigest,
      );

      const nodeObj: ProcessFlowNode = {
        id: nodeId,
        projectId,
        agentId: sanitizeOptionalText(op.assignee_agent_id, 96),
        modelLabel: sanitizeOptionalText(op.runtime_model || op.provider_profile, 96),
        effortLabel: sanitizeOptionalText(op.execution_mode || op.billing_mode, 48),
        workspaceTag,
        state,
        elapsedMs,
        observedAt: obsIso,
        parentId: parentInfo.parentId,
        coordinatorId: coordId,
        column: parentInfo.column,
        operationId: op.operation_id,
        threadId: op.child_thread_id || null,
        title,
        statusLabel: sanitizeProcessFlowText(statusLabel, 120, state),
        completedAt: completedIso,
        revisionDigest,
        requestId: activeRequestId,
        blockerKind,
        blockerLabel,
        seenByOperator,
        quickActions: [...new Set(quickActions)],
        provenance,
      };
      projectNodes.push(nodeObj);
      projectNodeById.set(nodeId, nodeObj);
      nodeDeliverableKind.set(nodeId, op.deliverable_kind);
    }

    // Attach childCluster descriptors for any node with >= 2 direct authorized children.
    const directChildrenByParent = new Map<string, ProcessFlowNode[]>();
    for (const n of projectNodes) {
      if (n.parentId === coordId) continue;
      const list = directChildrenByParent.get(n.parentId) ?? [];
      list.push(n);
      directChildrenByParent.set(n.parentId, list);
    }
    for (const [parentNodeId, children] of directChildrenByParent.entries()) {
      if (children.length < 2) continue;
      const parentNode = projectNodeById.get(parentNodeId);
      if (!parentNode) continue;
      const sortedChildren = [...children].sort((a, b) => a.id.localeCompare(b.id));
      parentNode.childCluster = {
        count: sortedChildren.length,
        nodeIds: sortedChildren.map((c) => c.id),
        state: summarizeClusterState(sortedChildren.map((c) => c.state)),
      };
    }

    // Deterministic node order: projectId, column, parentId, id.
    projectNodes.sort((a, b) => {
      if (a.column !== b.column) return a.column - b.column;
      const pCmp = a.parentId.localeCompare(b.parentId);
      return pCmp !== 0 ? pCmp : a.id.localeCompare(b.id);
    });
    nodes.push(...projectNodes);

    // Build semantic parent edges (state ALWAYS equals target node's state!).
    for (const n of projectNodes) {
      const deliv = nodeDeliverableKind.get(n.id);
      const semanticKind: ProcessFlowEdgeSemanticKind =
        deliv === 'review'
          ? 'review_gate'
          : n.parentId === coordId
            ? 'delegation'
            : 'fan_out';
      edges.push({
        id: `edge:${n.parentId}->${n.id}`,
        fromId: n.parentId,
        toId: n.id,
        state: n.state,
        semanticKind,
      });
    }
  }

  // Deterministic global sort for coordinators, nodes, edges.
  coordinators.sort((a, b) => {
    const pCmp = a.projectId.localeCompare(b.projectId);
    return pCmp !== 0 ? pCmp : a.id.localeCompare(b.id);
  });
  nodes.sort((a, b) => {
    const pCmp = a.projectId.localeCompare(b.projectId);
    if (pCmp !== 0) return pCmp;
    if (a.column !== b.column) return a.column - b.column;
    const parCmp = a.parentId.localeCompare(b.parentId);
    return parCmp !== 0 ? parCmp : a.id.localeCompare(b.id);
  });
  edges.sort((a, b) => {
    const fCmp = a.fromId.localeCompare(b.fromId);
    if (fCmp !== 0) return fCmp;
    const tCmp = a.toId.localeCompare(b.toId);
    return tCmp !== 0 ? tCmp : a.id.localeCompare(b.id);
  });

  // Partition ALL authorized coordinators + nodes into exact summary counts (each counted once).
  const summary: ProcessFlowSummary = {
    waitingForYou: 0,
    toReview: 0,
    working: 0,
    idle: 0,
    fencedOrStale: 0,
  };
  const tally = (st: ProcessFlowState) => {
    switch (st) {
      case 'waiting_for_user':
        summary.waitingForYou += 1;
        break;
      case 'done_to_review':
        summary.toReview += 1;
        break;
      case 'working':
        summary.working += 1;
        break;
      case 'idle':
        summary.idle += 1;
        break;
      case 'fenced_or_stale':
        summary.fencedOrStale += 1;
        break;
    }
  };
  for (const c of coordinators) tally(c.state);
  for (const n of nodes) tally(n.state);

  // Project authorized quotaBar & spend.
  const canViewMetrics = input.operatorCanViewMetrics !== false;
  let quotaBar: ProcessFlowQuotaProvider[] = [];
  let spend: ProcessFlowSpend = {
    confirmedUsd: buildUnavailableMetric<number>('spend-ledger'),
    reservedUsd: buildUnavailableMetric<number>('spend-ledger'),
  };

  if (canViewMetrics) {
    const rawQuotas: ReadonlyArray<ProviderQuotaInput | ProviderQuotaSnapshot> =
      input.providerQuotas ?? input.decisionSummary?.spend_and_quota.provider_quotas ?? [];
    quotaBar = projectQuotaProviders(rawQuotas, nowMs);
    for (const q of quotaBar) {
      for (const w of q.windows) {
        collectObservation(w.remaining.observedAt);
        collectObservation(w.usedPct.observedAt);
        collectObservation(w.resetsAt.observedAt);
      }
    }
    const rawConfirmed = input.confirmedSpendUsd ?? input.decisionSummary?.spend_and_quota.confirmed_spend_usd;
    const rawReserved = input.reservedSpendUsd ?? input.decisionSummary?.spend_and_quota.reserved_spend_usd;
    spend = {
      confirmedUsd: evaluateAmountMetric(rawConfirmed, nowMs, 'spend-ledger'),
      reservedUsd: evaluateAmountMetric(rawReserved, nowMs, 'spend-ledger'),
    };
    collectObservation(spend.confirmedUsd.observedAt);
    collectObservation(spend.reservedUsd.observedAt);
  }

  const observedAt = observationTimesMs.length > 0 ? toUtcIso(Math.max(...observationTimesMs)) : null;

  const snapshot: ProcessFlowSnapshot = {
    schemaVersion: PROCESS_FLOW_SCHEMA_VERSION,
    generatedAt,
    observedAt,
    streamFreshness,
    summary,
    coordinators,
    nodes,
    edges,
    quotaBar,
    spend,
  };

  const validation = validateProcessFlowSnapshot(snapshot);
  if (!validation.valid) {
    throw new ProcessFlowError(
      'PROCESS_FLOW_INVARIANT_FAILED',
      `Projected process flow violated schema/invariants: ${validation.errors.slice(0, 5).join('; ')}`,
      500,
    );
  }

  return snapshot;
}

/** Recursively scans any serialized payload for forbidden secret keys or credential patterns. */
export function scanProcessFlowForForbiddenFields(value: unknown, path = '$', findings: string[] = []): string[] {
  if (typeof value === 'string') {
    if (RAW_SECRET_VALUE_RE.test(value)) {
      findings.push(`Forbidden secret-like value at ${path}`);
    }
    return findings;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanProcessFlowForForbiddenFields(value[i], `${path}[${i}]`, findings);
    }
    return findings;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEY_RE.test(k)) {
        findings.push(`Forbidden field key "${k}" at ${path}`);
      }
      scanProcessFlowForForbiddenFields(v, `${path}.${k}`, findings);
    }
  }
  return findings;
}

function checkClosedKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  path: string,
  errors: string[],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!(key in obj)) {
      errors.push(`${path}: missing required property "${key}"`);
    }
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${path}: unexpected additional property "${key}"`);
    }
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function validateMetric(
  raw: unknown,
  kind: 'amount' | 'percentage' | 'reset',
  path: string,
  errors: string[],
): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  const m = raw as Record<string, unknown>;
  checkClosedKeys(m, ['value', 'freshness', 'source', 'observedAt', 'ageMs', 'staleAfterMs'], [], path, errors);
  if (!VALID_METRIC_FRESHNESS.has(m.freshness as ValueFreshness)) {
    errors.push(`${path}.freshness: invalid value "${String(m.freshness)}"`);
  }
  if (!isNonEmptyString(m.source)) {
    errors.push(`${path}.source: must be a non-empty string`);
  }
  if (m.observedAt !== null && !isStrictUtcIsoTimestamp(m.observedAt)) {
    errors.push(`${path}.observedAt: must be strict UTC ISO timestamp or null`);
  }
  if (m.ageMs !== null && !isNonNegativeInt(m.ageMs)) {
    errors.push(`${path}.ageMs: must be non-negative integer or null`);
  }
  if (m.staleAfterMs !== null && !isNonNegativeInt(m.staleAfterMs)) {
    errors.push(`${path}.staleAfterMs: must be non-negative integer or null`);
  }
  if (m.freshness === 'unavailable') {
    if (m.value !== null) {
      errors.push(`${path}.value: must be null when freshness is unavailable`);
    }
  } else {
    if (!isStrictUtcIsoTimestamp(m.observedAt)) {
      errors.push(`${path}.observedAt: required strict UTC ISO timestamp when freshness is ${String(m.freshness)}`);
    }
    if (!isNonNegativeInt(m.ageMs)) {
      errors.push(`${path}.ageMs: required non-negative integer when freshness is ${String(m.freshness)}`);
    }
    if (kind === 'amount') {
      if (typeof m.value !== 'number' || !Number.isFinite(m.value) || m.value < 0) {
        errors.push(`${path}.value: must be finite number >= 0`);
      }
    } else if (kind === 'percentage') {
      if (typeof m.value !== 'number' || !Number.isFinite(m.value) || m.value < 0 || m.value > 100) {
        errors.push(`${path}.value: must be finite number in [0, 100]`);
      }
    } else {
      if (!isStrictUtcIsoTimestamp(m.value)) {
        errors.push(`${path}.value: must be strict UTC ISO timestamp`);
      }
    }
  }
}

/**
 * Validates any candidate object against the closed `docs/phase-56/process-flow-v1.schema.json`
 * contract AND all cross-field semantic invariants (summary arithmetic, acyclic parentage,
 * exact edge targets/states, cluster membership, provenance matching, and zero secret leaks).
 */
export function validateProcessFlowSnapshot(raw: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Root snapshot must be an object'] };
  }
  const s = raw as Record<string, unknown>;
  checkClosedKeys(
    s,
    [
      'schemaVersion',
      'generatedAt',
      'observedAt',
      'streamFreshness',
      'summary',
      'coordinators',
      'nodes',
      'edges',
      'quotaBar',
      'spend',
    ],
    [],
    '$',
    errors,
  );

  if (s.schemaVersion !== PROCESS_FLOW_SCHEMA_VERSION) {
    errors.push(`$.schemaVersion: expected "${PROCESS_FLOW_SCHEMA_VERSION}"`);
  }
  if (!isStrictUtcIsoTimestamp(s.generatedAt)) {
    errors.push('$.generatedAt: must be strict UTC ISO timestamp');
  }
  if (s.observedAt !== null && !isStrictUtcIsoTimestamp(s.observedAt)) {
    errors.push('$.observedAt: must be strict UTC ISO timestamp or null');
  }
  if (!VALID_STREAM_FRESHNESS.has(s.streamFreshness as ProcessFlowStreamFreshness)) {
    errors.push(`$.streamFreshness: invalid value "${String(s.streamFreshness)}"`);
  }
  const expectedProvenance: ProcessFlowNodeProvenance =
    s.streamFreshness === 'replay' ? 'replay_fixture' : 'live_observed';

  // Summary
  if (!s.summary || typeof s.summary !== 'object' || Array.isArray(s.summary)) {
    errors.push('$.summary: must be an object');
  } else {
    const sum = s.summary as Record<string, unknown>;
    checkClosedKeys(sum, ['waitingForYou', 'toReview', 'working', 'idle', 'fencedOrStale'], [], '$.summary', errors);
    for (const k of ['waitingForYou', 'toReview', 'working', 'idle', 'fencedOrStale']) {
      if (!isNonNegativeInt(sum[k])) errors.push(`$.summary.${k}: must be non-negative integer`);
    }
  }

  // Coordinators
  const coordMap = new Map<string, Record<string, unknown>>();
  const allRecordIds = new Set<string>();
  const computedCounts: ProcessFlowSummary = {
    waitingForYou: 0,
    toReview: 0,
    working: 0,
    idle: 0,
    fencedOrStale: 0,
  };
  const tally = (st: unknown) => {
    if (st === 'waiting_for_user') computedCounts.waitingForYou++;
    else if (st === 'done_to_review') computedCounts.toReview++;
    else if (st === 'working') computedCounts.working++;
    else if (st === 'idle') computedCounts.idle++;
    else if (st === 'fenced_or_stale') computedCounts.fencedOrStale++;
  };

  if (!Array.isArray(s.coordinators)) {
    errors.push('$.coordinators: must be an array');
  } else {
    for (let i = 0; i < s.coordinators.length; i++) {
      const item = s.coordinators[i];
      const p = `$.coordinators[${i}]`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        errors.push(`${p}: must be an object`);
        continue;
      }
      const c = item as Record<string, unknown>;
      checkClosedKeys(
        c,
        [
          'id',
          'projectId',
          'agentId',
          'modelLabel',
          'effortLabel',
          'workspaceTag',
          'state',
          'elapsedMs',
          'observedAt',
          'label',
          'privateScope',
          'column',
        ],
        [],
        p,
        errors,
      );
      if (!isNonEmptyString(c.id)) errors.push(`${p}.id: non-empty string required`);
      else if (allRecordIds.has(c.id)) errors.push(`${p}.id: duplicate record id "${c.id}"`);
      else {
        allRecordIds.add(c.id);
        coordMap.set(c.id, c);
      }
      if (!isNonEmptyString(c.projectId)) errors.push(`${p}.projectId: non-empty string required`);
      if (c.agentId !== null && !isNonEmptyString(c.agentId)) errors.push(`${p}.agentId: non-empty string or null required`);
      if (c.modelLabel !== null && !isNonEmptyString(c.modelLabel)) errors.push(`${p}.modelLabel: non-empty string or null required`);
      if (c.effortLabel !== null && !isNonEmptyString(c.effortLabel)) errors.push(`${p}.effortLabel: non-empty string or null required`);
      if (!isNonEmptyString(c.workspaceTag)) errors.push(`${p}.workspaceTag: non-empty string required`);
      if (!VALID_STATES.has(c.state as ProcessFlowState)) errors.push(`${p}.state: invalid state`);
      else tally(c.state);
      if (c.elapsedMs !== null && !isNonNegativeInt(c.elapsedMs)) errors.push(`${p}.elapsedMs: non-negative int or null required`);
      if (c.observedAt !== null && !isStrictUtcIsoTimestamp(c.observedAt)) errors.push(`${p}.observedAt: strict UTC ISO or null required`);
      if (!isNonEmptyString(c.label)) errors.push(`${p}.label: non-empty string required`);
      if (typeof c.privateScope !== 'boolean') errors.push(`${p}.privateScope: boolean required`);
      if (c.column !== 0) errors.push(`${p}.column: must be 0`);
    }
  }

  // Nodes
  const nodeMap = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(s.nodes)) {
    errors.push('$.nodes: must be an array');
  } else {
    for (let i = 0; i < s.nodes.length; i++) {
      const item = s.nodes[i];
      const p = `$.nodes[${i}]`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        errors.push(`${p}: must be an object`);
        continue;
      }
      const n = item as Record<string, unknown>;
      checkClosedKeys(
        n,
        [
          'id',
          'projectId',
          'agentId',
          'modelLabel',
          'effortLabel',
          'workspaceTag',
          'state',
          'elapsedMs',
          'observedAt',
          'parentId',
          'coordinatorId',
          'column',
          'operationId',
          'threadId',
          'title',
          'statusLabel',
          'completedAt',
          'revisionDigest',
          'requestId',
          'blockerKind',
          'blockerLabel',
          'seenByOperator',
          'quickActions',
          'provenance',
        ],
        ['childCluster'],
        p,
        errors,
      );
      if (!isNonEmptyString(n.id)) errors.push(`${p}.id: non-empty string required`);
      else if (allRecordIds.has(n.id)) errors.push(`${p}.id: duplicate record id "${n.id}"`);
      else {
        allRecordIds.add(n.id);
        nodeMap.set(n.id, n);
      }
      if (!isNonEmptyString(n.projectId)) errors.push(`${p}.projectId: non-empty string required`);
      if (n.agentId !== null && !isNonEmptyString(n.agentId)) errors.push(`${p}.agentId: non-empty string or null`);
      if (n.modelLabel !== null && !isNonEmptyString(n.modelLabel)) errors.push(`${p}.modelLabel: non-empty string or null`);
      if (n.effortLabel !== null && !isNonEmptyString(n.effortLabel)) errors.push(`${p}.effortLabel: non-empty string or null`);
      if (!isNonEmptyString(n.workspaceTag)) errors.push(`${p}.workspaceTag: non-empty string required`);
      if (!VALID_STATES.has(n.state as ProcessFlowState)) errors.push(`${p}.state: invalid state`);
      else tally(n.state);
      if (n.elapsedMs !== null && !isNonNegativeInt(n.elapsedMs)) errors.push(`${p}.elapsedMs: non-negative int or null`);
      if (n.observedAt !== null && !isStrictUtcIsoTimestamp(n.observedAt)) errors.push(`${p}.observedAt: strict UTC ISO or null`);
      if (!isNonEmptyString(n.parentId)) errors.push(`${p}.parentId: non-empty string required`);
      if (!isNonEmptyString(n.coordinatorId)) errors.push(`${p}.coordinatorId: non-empty string required`);
      if (n.column !== 1 && n.column !== 2) errors.push(`${p}.column: must be 1 or 2`);
      if (n.operationId !== null && !isNonEmptyString(n.operationId)) errors.push(`${p}.operationId: non-empty string or null`);
      if (n.threadId !== null && !isNonEmptyString(n.threadId)) errors.push(`${p}.threadId: non-empty string or null`);
      if (!isNonEmptyString(n.title)) errors.push(`${p}.title: non-empty string required`);
      if (!isNonEmptyString(n.statusLabel)) errors.push(`${p}.statusLabel: non-empty string required`);
      if (n.completedAt !== null && !isStrictUtcIsoTimestamp(n.completedAt)) errors.push(`${p}.completedAt: strict UTC ISO or null`);
      if (!isNonEmptyString(n.revisionDigest)) errors.push(`${p}.revisionDigest: non-empty string required`);
      if (n.requestId !== null && !isNonEmptyString(n.requestId)) errors.push(`${p}.requestId: non-empty string or null`);
      if (n.blockerKind !== null && !VALID_BLOCKER_KINDS.has(n.blockerKind as Exclude<ProcessFlowBlockerKind, null>)) {
        errors.push(`${p}.blockerKind: invalid value`);
      }
      if (n.blockerLabel !== null && !isNonEmptyString(n.blockerLabel)) errors.push(`${p}.blockerLabel: non-empty string or null`);
      if (typeof n.seenByOperator !== 'boolean') errors.push(`${p}.seenByOperator: boolean required`);
      if (!Array.isArray(n.quickActions)) {
        errors.push(`${p}.quickActions: must be an array`);
      } else {
        const qaSet = new Set<string>();
        for (const qa of n.quickActions) {
          if (!VALID_QUICK_ACTIONS.has(qa as ProcessFlowQuickAction)) {
            errors.push(`${p}.quickActions: invalid action "${String(qa)}"`);
          } else if (qaSet.has(qa as string)) {
            errors.push(`${p}.quickActions: duplicate action "${String(qa)}"`);
          } else {
            qaSet.add(qa as string);
          }
        }
      }
      if (!VALID_PROVENANCE.has(n.provenance as ProcessFlowNodeProvenance) || n.provenance !== expectedProvenance) {
        errors.push(`${p}.provenance: expected "${expectedProvenance}" for streamFreshness "${String(s.streamFreshness)}"`);
      }
      if ('childCluster' in n) {
        const cc = n.childCluster;
        if (!cc || typeof cc !== 'object' || Array.isArray(cc)) {
          errors.push(`${p}.childCluster: must be an object when present`);
        } else {
          const cluster = cc as Record<string, unknown>;
          checkClosedKeys(cluster, ['count', 'nodeIds', 'state'], [], `${p}.childCluster`, errors);
          if (!isNonNegativeInt(cluster.count) || cluster.count < 2) {
            errors.push(`${p}.childCluster.count: integer >= 2 required`);
          }
          if (!Array.isArray(cluster.nodeIds) || cluster.nodeIds.length < 2) {
            errors.push(`${p}.childCluster.nodeIds: array with >= 2 unique IDs required`);
          } else {
            const unique = new Set(cluster.nodeIds);
            if (unique.size !== cluster.nodeIds.length) {
              errors.push(`${p}.childCluster.nodeIds: duplicate IDs`);
            }
            if (cluster.count !== cluster.nodeIds.length) {
              errors.push(`${p}.childCluster.count: must equal nodeIds.length`);
            }
          }
          if (!VALID_STATES.has(cluster.state as ProcessFlowState)) {
            errors.push(`${p}.childCluster.state: invalid state`);
          }
        }
      }
    }
  }

  // Cross-field node reference, acyclicity, and childCluster checks.
  const actualChildrenByParent = new Map<string, string[]>();
  for (const [id, n] of nodeMap.entries()) {
    const coord = coordMap.get(String(n.coordinatorId));
    if (!coord) {
      errors.push(`Node "${id}": coordinatorId "${String(n.coordinatorId)}" not found`);
    } else if (coord.projectId !== n.projectId) {
      errors.push(`Node "${id}": coordinatorId project mismatch`);
    }
    const parentId = String(n.parentId);
    const parentRecord = coordMap.get(parentId) ?? nodeMap.get(parentId);
    if (!parentRecord) {
      errors.push(`Node "${id}": parentId "${parentId}" not found`);
    } else if (parentRecord.projectId !== n.projectId) {
      errors.push(`Node "${id}": parentId project mismatch`);
    }
    if (n.column === 1 && !coordMap.has(parentId)) {
      errors.push(`Node "${id}": column 1 node must have coordinator parent`);
    }
    if (n.column === 2 && !nodeMap.has(parentId)) {
      errors.push(`Node "${id}": column 2 node must have work-unit parent`);
    }
    if (nodeMap.has(parentId)) {
      const list = actualChildrenByParent.get(parentId) ?? [];
      list.push(id);
      actualChildrenByParent.set(parentId, list);
    }
    // Cycle check
    const seen = new Set<string>([id]);
    let cur = parentId;
    while (nodeMap.has(cur)) {
      if (seen.has(cur)) {
        errors.push(`Node "${id}": cycle detected in parentId ancestry`);
        break;
      }
      seen.add(cur);
      cur = String(nodeMap.get(cur)!.parentId);
    }
  }

  for (const [id, n] of nodeMap.entries()) {
    const actualChildren = (actualChildrenByParent.get(id) ?? []).sort();
    const cc = n.childCluster as Record<string, unknown> | undefined;
    if (actualChildren.length >= 2) {
      if (!cc) {
        errors.push(`Node "${id}": missing childCluster for ${actualChildren.length} direct children`);
      } else if (Array.isArray(cc.nodeIds)) {
        const sortedCluster = [...cc.nodeIds.map(String)].sort();
        if (JSON.stringify(sortedCluster) !== JSON.stringify(actualChildren)) {
          errors.push(`Node "${id}": childCluster.nodeIds does not match direct authorized children`);
        }
      }
    } else if (cc) {
      errors.push(`Node "${id}": childCluster must be omitted when direct children < 2`);
    }
  }

  // Edges
  if (!Array.isArray(s.edges)) {
    errors.push('$.edges: must be an array');
  } else {
    const edgeIds = new Set<string>();
    for (let i = 0; i < s.edges.length; i++) {
      const item = s.edges[i];
      const p = `$.edges[${i}]`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        errors.push(`${p}: must be an object`);
        continue;
      }
      const e = item as Record<string, unknown>;
      checkClosedKeys(e, ['id', 'fromId', 'toId', 'state', 'semanticKind'], [], p, errors);
      if (!isNonEmptyString(e.id)) errors.push(`${p}.id: non-empty string required`);
      else if (edgeIds.has(e.id)) errors.push(`${p}.id: duplicate edge id`);
      else edgeIds.add(e.id);
      const fromRec = coordMap.get(String(e.fromId)) ?? nodeMap.get(String(e.fromId));
      const toRec = nodeMap.get(String(e.toId));
      if (!fromRec) errors.push(`${p}.fromId: "${String(e.fromId)}" not found`);
      if (!toRec) errors.push(`${p}.toId: "${String(e.toId)}" not found`);
      if (fromRec && toRec && fromRec.projectId !== toRec.projectId) {
        errors.push(`${p}: cross-project edge forbidden`);
      }
      if (!VALID_STATES.has(e.state as ProcessFlowState)) {
        errors.push(`${p}.state: invalid state`);
      } else if (toRec && e.state !== toRec.state) {
        errors.push(`${p}.state: must match target node state "${String(toRec.state)}"`);
      }
      if (!VALID_EDGE_KINDS.has(e.semanticKind as ProcessFlowEdgeSemanticKind)) {
        errors.push(`${p}.semanticKind: invalid value`);
      }
    }
  }

  // Exact summary arithmetic
  if (s.summary && typeof s.summary === 'object' && !Array.isArray(s.summary)) {
    const sum = s.summary as Record<string, unknown>;
    for (const k of ['waitingForYou', 'toReview', 'working', 'idle', 'fencedOrStale'] as const) {
      if (sum[k] !== computedCounts[k]) {
        errors.push(`$.summary.${k}: expected ${computedCounts[k]}, got ${String(sum[k])}`);
      }
    }
  }

  // QuotaBar
  if (!Array.isArray(s.quotaBar)) {
    errors.push('$.quotaBar: must be an array');
  } else {
    for (let i = 0; i < s.quotaBar.length; i++) {
      const item = s.quotaBar[i];
      const p = `$.quotaBar[${i}]`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        errors.push(`${p}: must be an object`);
        continue;
      }
      const q = item as Record<string, unknown>;
      checkClosedKeys(q, ['providerId', 'label', 'windows'], [], p, errors);
      if (!isNonEmptyString(q.providerId)) errors.push(`${p}.providerId: non-empty string required`);
      if (!isNonEmptyString(q.label)) errors.push(`${p}.label: non-empty string required`);
      if (!Array.isArray(q.windows)) {
        errors.push(`${p}.windows: must be an array`);
      } else {
        for (let j = 0; j < q.windows.length; j++) {
          const wItem = q.windows[j];
          const wp = `${p}.windows[${j}]`;
          if (!wItem || typeof wItem !== 'object' || Array.isArray(wItem)) {
            errors.push(`${wp}: must be an object`);
            continue;
          }
          const w = wItem as Record<string, unknown>;
          checkClosedKeys(w, ['windowLabel', 'remaining', 'usedPct', 'resetsAt'], [], wp, errors);
          if (!isNonEmptyString(w.windowLabel)) errors.push(`${wp}.windowLabel: non-empty string required`);
          validateMetric(w.remaining, 'amount', `${wp}.remaining`, errors);
          validateMetric(w.usedPct, 'percentage', `${wp}.usedPct`, errors);
          validateMetric(w.resetsAt, 'reset', `${wp}.resetsAt`, errors);
        }
      }
    }
  }

  // Spend
  if (!s.spend || typeof s.spend !== 'object' || Array.isArray(s.spend)) {
    errors.push('$.spend: must be an object');
  } else {
    const sp = s.spend as Record<string, unknown>;
    checkClosedKeys(sp, ['confirmedUsd', 'reservedUsd'], [], '$.spend', errors);
    validateMetric(sp.confirmedUsd, 'amount', '$.spend.confirmedUsd', errors);
    validateMetric(sp.reservedUsd, 'amount', '$.spend.reservedUsd', errors);
  }

  // Secret/canary field scan
  const leakFindings = scanProcessFlowForForbiddenFields(raw);
  errors.push(...leakFindings);

  return { valid: errors.length === 0, errors };
}

export interface ProcessFlowDecisionReconciliation {
  reconciled: boolean;
  waitingNodeCount: number;
  scopedDecisionItemCount: number;
  unlinkedDecisionIds: string[];
  multiDecisionNodeIds: string[];
  matchedDecisionIds: string[];
  mismatches: string[];
}

/**
 * Reconciles a `ProcessFlowSnapshot` against a `CanonicalDecisionSummary` built from the exact
 * same authorized inputs:
 * - Preserves the distinction between **nodes** (`summary.waitingForYou`) and **decision items**
 *   (`decisionSummary.needs_decision.items`), allowing multiple decisions on one node and
 *   preserving non-project / unlinked decisions in the Approvals inbox.
 */
export function reconcileProcessFlowWithDecisionSummary(
  flow: ProcessFlowSnapshot,
  decisionSummary: CanonicalDecisionSummary,
): ProcessFlowDecisionReconciliation {
  const projectIds = new Set(flow.coordinators.map((c) => c.projectId));
  const nodeByOpId = new Map<string, ProcessFlowNode>();
  const nodeByReqId = new Map<string, ProcessFlowNode>();
  for (const n of flow.nodes) {
    if (n.operationId) nodeByOpId.set(JSON.stringify([n.projectId, n.operationId]), n);
    if (n.requestId) nodeByReqId.set(JSON.stringify([n.projectId, n.requestId]), n);
  }

  const unlinkedDecisionIds: string[] = [];
  const matchedDecisionIds: string[] = [];
  const decisionsPerNode = new Map<string, string[]>();
  const mismatches: string[] = [];

  for (const item of decisionSummary.needs_decision.items) {
    if (!item.project_id || !projectIds.has(item.project_id)) {
      unlinkedDecisionIds.push(item.decision_id);
      continue;
    }
    const targetNode =
      (item.operation_id ? nodeByOpId.get(JSON.stringify([item.project_id, item.operation_id])) : undefined) ??
      (item.request_id ? nodeByReqId.get(JSON.stringify([item.project_id, item.request_id])) : undefined) ??
      nodeByReqId.get(JSON.stringify([item.project_id, item.decision_id]));
    if (!targetNode) {
      unlinkedDecisionIds.push(item.decision_id);
      continue;
    }
    matchedDecisionIds.push(item.decision_id);
    const list = decisionsPerNode.get(targetNode.id) ?? [];
    list.push(item.decision_id);
    decisionsPerNode.set(targetNode.id, list);
    if (targetNode.state !== 'waiting_for_user' && targetNode.state !== 'fenced_or_stale') {
      mismatches.push(
        `Decision "${item.decision_id}" targets node "${targetNode.id}" in non-waiting state "${targetNode.state}".`,
      );
    }
  }

  const multiDecisionNodeIds = [...decisionsPerNode.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([nodeId]) => nodeId)
    .sort();

  return {
    reconciled: mismatches.length === 0,
    waitingNodeCount: flow.summary.waitingForYou,
    scopedDecisionItemCount: matchedDecisionIds.length,
    unlinkedDecisionIds: unlinkedDecisionIds.sort(),
    multiDecisionNodeIds,
    matchedDecisionIds: matchedDecisionIds.sort(),
    mismatches,
  };
}

// ──────────────────────────────────────────────────────────────────────────────
// Hardened Out-of-Checkout Private Atomic `ProcessFlowSeenStore` (Desktop)
// ──────────────────────────────────────────────────────────────────────────────

export class ProcessFlowSeenStorageError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 403) {
    super(`${code}: ${message}`);
    this.name = 'ProcessFlowSeenStorageError';
    this.code = code;
    this.status = status;
  }
}

interface ProcessFlowSeenFileShape {
  schemaVersion: 1;
  markers: ProcessFlowSeenRecord[];
}

export interface ProcessFlowSeenStoreOptions {
  /** Absolute path to the private out-of-checkout JSON file (e.g. `<userDataDir>/workbench/process-flow-seen.json`). */
  stateFile: string;
  /** Workspace / repo checkout directories where persisting private markers is strictly refused. */
  forbiddenCheckoutDirs?: readonly string[];
  /** Reject any path inside a directory tree containing `.git` (default: `true`). */
  forbidGitCheckout?: boolean;
  /** Bounded marker retention ceiling (default: `2000`). */
  maxEntries?: number;
  /** Optional clock seam for deterministic tests. */
  nowMs?: () => number;
}

function normalizeDarwinSystemMount(p: string): string {
  const abs = resolve(p);
  if (process.platform !== 'darwin') return abs;
  for (const prefix of ['/var', '/tmp', '/etc']) {
    if (
      (abs === prefix || abs.startsWith(`${prefix}/`)) &&
      isDarwinCanonicalRootSymlink(prefix)
    ) {
      return `/private${abs}`;
    }
  }
  return abs;
}

function sameOrInsideDir(candidate: string, dir: string): boolean {
  const normA =
    process.platform === 'win32'
      ? resolve(candidate).toLowerCase()
      : normalizeDarwinSystemMount(candidate);
  const normB =
    process.platform === 'win32'
      ? resolve(dir).toLowerCase()
      : normalizeDarwinSystemMount(dir);
  const rel = relative(normB, normA);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertNotSymlinkOrHardlink(targetPath: string, expectFile: boolean): void {
  if (!existsSync(targetPath)) return;
  const lst = lstatSync(targetPath);
  if (lst.isSymbolicLink()) {
    throw new ProcessFlowSeenStorageError(
      'SYMLINK_FORBIDDEN',
      `Refusing symlink at private seen-marker path "${targetPath}".`,
      403,
    );
  }
  if (expectFile && lst.isFile() && lst.nlink > 1) {
    throw new ProcessFlowSeenStorageError(
      'HARDLINK_FORBIDDEN',
      `Refusing hardlinked file (nlink=${lst.nlink}) at private seen-marker path "${targetPath}".`,
      403,
    );
  }
}

function isDarwinCanonicalRootSymlink(dir: string): boolean {
  if (process.platform !== 'darwin') return false;
  if (dir !== '/var' && dir !== '/tmp' && dir !== '/etc') return false;
  try {
    const linkTarget = readlinkSync(dir).replace(/\/+$/, '');
    const expected = `private${dir}`;
    return linkTarget === expected || linkTarget === `/${expected}`;
  } catch {
    return false;
  }
}

function assertAncestorDirsSafe(targetFile: string, forbidGitCheckout: boolean): void {
  const abs = resolve(targetFile);
  const parent = dirname(abs);
  const ancestors: string[] = [];
  let cur = parent;
  while (true) {
    ancestors.push(cur);
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  // Check top-down for any symlink along existing ancestors AND any `.git` checkout marker.
  for (const dir of [...ancestors].reverse()) {
    if (existsSync(dir)) {
      const lst = lstatSync(dir);
      if (lst.isSymbolicLink() && !isDarwinCanonicalRootSymlink(dir)) {
        throw new ProcessFlowSeenStorageError(
          'SYMLINK_FORBIDDEN',
          `Refusing symlink ancestor directory "${dir}" for private seen-marker store.`,
          403,
        );
      }
      if (forbidGitCheckout && existsSync(resolve(dir, '.git'))) {
        throw new ProcessFlowSeenStorageError(
          'IN_CHECKOUT_STORAGE_FORBIDDEN',
          `Refusing in-checkout storage inside Git repository "${dir}".`,
          403,
        );
      }
    }
  }
}

function enforceOwnerOnlyPermissions(targetPath: string, isDir: boolean): void {
  if (process.platform !== 'win32') {
    try {
      chmodSync(targetPath, isDir ? 0o700 : 0o600);
    } catch {
      // best effort if filesystem does not support POSIX modes
    }
    return;
  }
  // Windows equivalent owner-only NTFS ACL hardening (no shell invocation).
  try {
    const username = userInfo().username;
    if (!username || /[\r\n"&|<>^]/.test(username)) return;
    const grant = isDir ? `${username}:(OI)(CI)F` : `${username}:F`;
    execFileSync('icacls', [targetPath, '/inheritance:r', '/grant:r', grant], {
      windowsHide: true,
      timeout: 5_000,
      stdio: 'ignore',
    });
  } catch {
    // Fallback cleanly on restricted CI service accounts while keeping file out-of-checkout
  }
}

/**
 * Private out-of-checkout atomic store for Desktop operator `Mark seen` acknowledgements.
 * - Refuses in-checkout Git paths, symlinks, and hardlinks fail-closed.
 * - Enforces exclusive lockfile serialization across processes and atomic temp-write + fsync + rename.
 * - Keys markers strictly by `(scopeId, projectId, operatorId, nodeId)`.
 */
export class ProcessFlowSeenStore {
  private readonly stateFile: string;
  private readonly lockFile: string;
  private readonly forbiddenCheckoutDirs: string[];
  private readonly forbidGitCheckout: boolean;
  private readonly maxEntries: number;
  private readonly nowMs: () => number;
  private dirHardened = false;

  constructor(options: ProcessFlowSeenStoreOptions) {
    if (!options.stateFile || !String(options.stateFile).trim()) {
      throw new ProcessFlowSeenStorageError('INVALID_STORAGE_PATH', 'stateFile path is required.', 400);
    }
    this.stateFile = resolve(options.stateFile);
    this.lockFile = `${this.stateFile}.lock`;
    this.forbiddenCheckoutDirs = (options.forbiddenCheckoutDirs ?? []).map((d) => resolve(d));
    this.forbidGitCheckout = options.forbidGitCheckout !== false;
    this.maxEntries = Math.max(10, Math.min(20_000, Math.floor(options.maxEntries ?? 2000)));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.validateStoragePath();
  }

  validateStoragePath(): void {
    for (const forbidden of this.forbiddenCheckoutDirs) {
      if (sameOrInsideDir(this.stateFile, forbidden)) {
        throw new ProcessFlowSeenStorageError(
          'IN_CHECKOUT_STORAGE_FORBIDDEN',
          `Refusing to store private seen markers inside workspace checkout "${forbidden}".`,
          403,
        );
      }
    }
    assertAncestorDirsSafe(this.stateFile, this.forbidGitCheckout);
    assertNotSymlinkOrHardlink(this.stateFile, true);
    assertNotSymlinkOrHardlink(this.lockFile, true);
  }

  private ensurePrivateParentDir(): void {
    this.validateStoragePath();
    const dir = dirname(this.stateFile);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    assertAncestorDirsSafe(this.stateFile, this.forbidGitCheckout);
    if (!this.dirHardened) {
      enforceOwnerOnlyPermissions(dir, true);
      this.dirHardened = true;
    }
  }

  private withLock<T>(fn: () => T): T {
    this.ensurePrivateParentDir();
    const token = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + 5_000;
    let acquired = false;
    while (!acquired) {
      assertNotSymlinkOrHardlink(this.lockFile, true);
      try {
        const fd = openSync(this.lockFile, 'wx', 0o600);
        try {
          writeSync(fd, `${token}\n`, null, 'utf8');
        } finally {
          closeSync(fd);
        }
        acquired = true;
      } catch (err: any) {
        if (err?.code !== 'EEXIST') {
          throw new ProcessFlowSeenStorageError(
            'SEEN_STORE_LOCK_FAILED',
            `Could not lock private seen-marker store: ${err instanceof Error ? err.message : String(err)}`,
            503,
          );
        }
        try {
          const st = lstatSync(this.lockFile);
          if (st.isSymbolicLink() || st.nlink > 1) {
            throw new ProcessFlowSeenStorageError('SYMLINK_FORBIDDEN', 'Lockfile is a symlink or hardlink.', 403);
          }
          if (Date.now() - st.mtimeMs > 15_000) {
            try {
              unlinkSync(this.lockFile);
              continue;
            } catch {
              // another process cleaned it up
            }
          }
        } catch (inner) {
          if (inner instanceof ProcessFlowSeenStorageError) throw inner;
          continue;
        }
        if (Date.now() > deadline) {
          throw new ProcessFlowSeenStorageError(
            'SEEN_STORE_LOCK_TIMEOUT',
            'Timed out waiting for private seen-marker store lock.',
            503,
          );
        }
        const sab = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(sab), 0, 0, 15);
      }
    }
    try {
      return fn();
    } finally {
      try {
        const held = readFileSync(this.lockFile, 'utf8').trim();
        if (held === token) unlinkSync(this.lockFile);
      } catch {
        // ignore unlock race
      }
    }
  }

  private readAllNoLock(): Map<string, ProcessFlowSeenRecord> {
    this.validateStoragePath();
    const map = new Map<string, ProcessFlowSeenRecord>();
    if (!existsSync(this.stateFile)) return map;
    const raw = readFileSync(this.stateFile, 'utf8').trim();
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Partial<ProcessFlowSeenFileShape>;
    if (Array.isArray(parsed.markers)) {
      for (const m of parsed.markers) {
        if (
          m &&
          typeof m.scopeId === 'string' &&
          typeof m.projectId === 'string' &&
          typeof m.operatorId === 'string' &&
          typeof m.nodeId === 'string' &&
          typeof m.revisionDigest === 'string' &&
          typeof m.seenAt === 'string'
        ) {
          map.set(this.keyOf(m), {
            scopeId: m.scopeId,
            projectId: m.projectId,
            operatorId: m.operatorId,
            nodeId: m.nodeId,
            revisionDigest: m.revisionDigest,
            seenAt: m.seenAt,
          });
        }
      }
    }
    return map;
  }

  private writeAllNoLock(map: Map<string, ProcessFlowSeenRecord>): void {
    this.validateStoragePath();
    let list = [...map.values()];
    if (list.length > this.maxEntries) {
      list.sort((a, b) => a.seenAt.localeCompare(b.seenAt));
      list = list.slice(list.length - this.maxEntries);
    }
    const payload: ProcessFlowSeenFileShape = { schemaVersion: 1, markers: list };
    const tmpFile = `${this.stateFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    assertNotSymlinkOrHardlink(tmpFile, true);
    let fd: number | null = null;
    try {
      fd = openSync(tmpFile, 'wx', 0o600);
      writeSync(fd, JSON.stringify(payload, null, 2) + '\n', null, 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      enforceOwnerOnlyPermissions(tmpFile, false);
      assertNotSymlinkOrHardlink(this.stateFile, true);
      renameSync(tmpFile, this.stateFile);
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (existsSync(tmpFile)) unlinkSync(tmpFile);
      } catch {
        // ignore
      }
      if (err instanceof ProcessFlowSeenStorageError) throw err;
      throw new ProcessFlowSeenStorageError(
        'SEEN_STORE_WRITE_FAILED',
        `Failed to persist private seen markers atomically: ${err instanceof Error ? err.message : String(err)}`,
        503,
      );
    }
  }

  private keyOf(k: Pick<ProcessFlowSeenRecord, 'scopeId' | 'projectId' | 'operatorId' | 'nodeId'>): string {
    return JSON.stringify([k.scopeId, k.projectId, k.operatorId, k.nodeId]);
  }

  listMarkers(scopeId: string, operatorId: string, projectId?: string): ProcessFlowSeenRecord[] {
    return this.withLock(() => {
      const map = this.readAllNoLock();
      return [...map.values()].filter(
        (m) => m.scopeId === scopeId && m.operatorId === operatorId && (!projectId || m.projectId === projectId),
      );
    });
  }

  /**
   * Commits one personal seen marker atomically. Identical repeat for the same
   * `(scopeId, projectId, operatorId, nodeId, revisionDigest)` returns the existing marker unchanged.
   */
  upsertMarker(input: {
    scopeId: string;
    projectId: string;
    operatorId: string;
    nodeId: string;
    revisionDigest: string;
    seenAt?: string;
  }): ProcessFlowSeenRecord {
    return this.withLock(() => {
      const map = this.readAllNoLock();
      const key = this.keyOf(input);
      const existing = map.get(key);
      if (existing && existing.revisionDigest === input.revisionDigest) {
        return { ...existing };
      }
      const seenAt = input.seenAt && isStrictUtcIsoTimestamp(input.seenAt)
        ? input.seenAt
        : toUtcIso(this.nowMs());
      const next: ProcessFlowSeenRecord = {
        scopeId: input.scopeId,
        projectId: input.projectId,
        operatorId: input.operatorId,
        nodeId: input.nodeId,
        revisionDigest: input.revisionDigest,
        seenAt,
      };
      map.set(key, next);
      this.writeAllNoLock(map);
      return { ...next };
    });
  }

  deleteMarkers(filter: {
    scopeId: string;
    projectId?: string;
    operatorId?: string;
    nodeId?: string;
  }): number {
    return this.withLock(() => {
      const map = this.readAllNoLock();
      let removed = 0;
      for (const [k, m] of [...map.entries()]) {
        if (m.scopeId !== filter.scopeId) continue;
        if (filter.projectId && m.projectId !== filter.projectId) continue;
        if (filter.operatorId && m.operatorId !== filter.operatorId) continue;
        if (filter.nodeId && m.nodeId !== filter.nodeId) continue;
        map.delete(k);
        removed += 1;
      }
      if (removed > 0) this.writeAllNoLock(map);
      return removed;
    });
  }
}
