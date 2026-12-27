// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 48 Sprint 48.0.4 — Canonical Decision Summary Contract (`P01`, `P04`).
 *
 * Produces ONE canonical read model consumed identically by Desktop Home, Project View,
 * Tauri System Tray, Hosted Panel, and CLI (`agent-os status`).
 *
 * Truthfulness & safety invariants:
 * - Every spend, quota, reset-window, and thermal value is explicitly tagged with
 *   `freshness`: `'reported' | 'estimated' | 'stale' | 'unavailable'` plus `source`
 *   and `observed_at`.
 * - Missing provider reset headers ALWAYS render `freshness: 'unavailable'` with
 *   `value: null` — never an invented countdown.
 * - Expired cached metrics automatically degrade to `freshness: 'stale'` with exact
 *   `age_ms` and preserved `observed_at`.
 * - Worker heartbeats prove connectivity only; displayed progress advances solely on
 *   observed events (`last_confirmed_event` / `last_confirmed_at`).
 * - Emergency Pause and isolated Wallet (`Browse only · $0`) controls stay one click away.
 */

export const DECISION_SUMMARY_SCHEMA_VERSION = '1.0' as const;

export const DEFAULT_STALLED_WORK_THRESHOLD_MS = 5 * 60 * 1000;
export const DEFAULT_QUOTA_STALE_AFTER_MS = 10 * 60 * 1000;

export type ValueFreshness = 'reported' | 'estimated' | 'stale' | 'unavailable';

export interface TaggedMetricValue<T> {
  value: T | null;
  freshness: ValueFreshness;
  source: string;
  observed_at: string | null;
  stale_after_ms: number | null;
  age_ms: number | null;
  note?: string;
}

export interface TaggedMetricInput<T> {
  value: T | null | undefined;
  freshness: ValueFreshness;
  source: string;
  observed_at?: string | null;
  stale_after_ms?: number | null;
  note?: string;
}

export type PendingDecisionKind = 'scope' | 'review' | 'draft_pr' | 'spend' | 'approval';

export interface PendingDecisionItem {
  decision_id: string;
  kind: PendingDecisionKind;
  title: string;
  summary: string;
  project_id?: string | null;
  operation_id?: string | null;
  request_id?: string | null;
  target_view: 'approvals' | 'projects' | 'work' | 'wallet';
  action_label: string;
  action_path: string;
  requested_at: string;
  estimated_cost_usd?: number | null;
}

export interface ActiveRunInput {
  run_id: string;
  title: string;
  project_id?: string | null;
  operation_id?: string | null;
  execution_mode?: string;
  status: string;
  last_confirmed_event: string;
  last_confirmed_at: string | null;
  last_heartbeat_at?: string | null;
  stalled_threshold_ms?: number;
  reconciliation_required?: boolean;
}

export interface ActiveRunItem {
  run_id: string;
  title: string;
  project_id: string | null;
  operation_id: string | null;
  execution_mode: string;
  status: string;
  last_confirmed_event: string;
  last_confirmed_at: string | null;
  last_heartbeat_at: string | null;
  heartbeat_only_note: string;
  quiet_ms: number | null;
  stalled: boolean;
  stalled_threshold_ms: number;
  recovery_action: 'wait' | 'inspect_or_cancel' | 'reconcile_external';
  reconciliation_required: boolean;
}

export interface ProviderQuotaInput {
  provider_id: string;
  label: string;
  limit_status?: TaggedMetricInput<string>;
  remaining?: TaggedMetricInput<number>;
  /** Omit or pass `value: null` when the provider exposes no reset header; never invented. */
  reset_at?: TaggedMetricInput<string>;
}

export interface ProviderQuotaSnapshot {
  provider_id: string;
  label: string;
  limit_status: TaggedMetricValue<string>;
  remaining: TaggedMetricValue<number>;
  reset_at: TaggedMetricValue<string>;
}

export interface ReconciliationItem {
  id: string;
  summary: string;
  external_action_note: string;
}

export interface SafetyControlsSnapshot {
  background_paused: boolean;
  emergency_pause_available: true;
  wallet_mode: 'browse_only_zero' | 'locked' | 'unlocked';
  wallet_automatic_spend_usd: number;
  wallet_label: string;
  reconciliation_required_count: number;
  reconciliation_items: ReconciliationItem[];
}

export interface CanonicalDecisionSummary {
  schema_version: typeof DECISION_SUMMARY_SCHEMA_VERSION;
  surface: 'desktop' | 'hosted' | 'cli' | 'tray';
  /** Timestamp of the latest observed fact reflected in this summary (falls back to `evaluated_at`). */
  observed_at: string;
  /** Timestamp when freshness and stalled thresholds were evaluated. */
  evaluated_at: string;
  needs_decision: {
    count: number;
    items: PendingDecisionItem[];
  };
  still_moving: {
    active_count: number;
    stalled_count: number;
    runs: ActiveRunItem[];
  };
  spend_and_quota: {
    confirmed_spend_usd: TaggedMetricValue<number>;
    reserved_spend_usd: TaggedMetricValue<number>;
    provider_quotas: ProviderQuotaSnapshot[];
    gpu_thermal: TaggedMetricValue<string>;
  };
  safety_controls: SafetyControlsSnapshot;
}

export interface TrayDecisionPayload {
  background_paused: boolean;
  pending_approvals: number;
  stalled_work_count: number;
  confirmed_spend_label: string;
  reserved_spend_label: string;
  quota_status_label: string;
  gpu_thermal_label: string | null;
  observed_at: string;
}

export interface BuildDecisionSummaryInput {
  surface: 'desktop' | 'hosted' | 'cli' | 'tray';
  nowMs?: number;
  observedAtOverride?: string | null;
  backgroundPaused?: boolean;
  walletMode?: 'browse_only_zero' | 'locked' | 'unlocked';
  walletAutomaticSpendUsd?: number;
  pendingDecisions?: PendingDecisionItem[];
  activeRuns?: ActiveRunInput[];
  confirmedSpendUsd?: TaggedMetricInput<number>;
  reservedSpendUsd?: TaggedMetricInput<number>;
  providerQuotas?: ProviderQuotaInput[];
  gpuThermal?: TaggedMetricInput<string>;
  reconciliationItems?: ReconciliationItem[];
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso || typeof iso !== 'string') return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Evaluates a metric's freshness at `nowMs`.
 * - Missing/null values become `'unavailable'`.
 * - Cached `'reported'` or `'estimated'` values whose `age_ms > stale_after_ms` degrade to `'stale'`.
 */
export function evaluateTaggedMetricFreshness<T>(
  input: TaggedMetricInput<T> | undefined,
  nowMs: number,
  defaultSource: string,
  defaultNote?: string,
): TaggedMetricValue<T> {
  if (!input || input.value === undefined || input.value === null || input.freshness === 'unavailable') {
    return {
      value: null,
      freshness: 'unavailable',
      source: input?.source || defaultSource,
      observed_at: input?.observed_at ?? null,
      stale_after_ms: input?.stale_after_ms ?? null,
      age_ms: null,
      ...(input?.note || defaultNote ? { note: input?.note ?? defaultNote } : {}),
    };
  }

  const obsMs = parseIsoMs(input.observed_at);
  const ageMs = obsMs !== null ? Math.max(0, nowMs - obsMs) : null;
  const staleAfterMs = typeof input.stale_after_ms === 'number' && input.stale_after_ms >= 0
    ? input.stale_after_ms
    : null;

  let freshness: ValueFreshness = input.freshness;
  let note = input.note;
  if (
    (freshness === 'reported' || freshness === 'estimated') &&
    staleAfterMs !== null &&
    ageMs !== null &&
    ageMs > staleAfterMs
  ) {
    freshness = 'stale';
    note = note || `Cached observation exceeded freshness window (${Math.round(ageMs / 1000)}s old).`;
  }

  return {
    value: input.value,
    freshness,
    source: input.source,
    observed_at: input.observed_at ?? null,
    stale_after_ms: staleAfterMs,
    age_ms: ageMs,
    ...(note ? { note } : {}),
  };
}

/**
 * Builds the single canonical decision summary shared across Desktop, Hosted, Tray, and CLI.
 */
export function buildCanonicalDecisionSummary(input: BuildDecisionSummaryInput): CanonicalDecisionSummary {
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();

  const observationTimestamps: number[] = [];
  const collectObs = (iso: string | null | undefined) => {
    const ms = parseIsoMs(iso);
    if (ms !== null) observationTimestamps.push(ms);
  };

  const pendingItems: PendingDecisionItem[] = [...(input.pendingDecisions ?? [])].sort((a, b) => {
    const cmp = a.requested_at.localeCompare(b.requested_at);
    return cmp !== 0 ? cmp : a.decision_id.localeCompare(b.decision_id);
  });
  for (const item of pendingItems) {
    collectObs(item.requested_at);
  }

  const runs: ActiveRunItem[] = [...(input.activeRuns ?? [])]
    .sort((a, b) => a.run_id.localeCompare(b.run_id))
    .map((run) => {
      const thresholdMs =
        typeof run.stalled_threshold_ms === 'number' && run.stalled_threshold_ms > 0
          ? run.stalled_threshold_ms
          : DEFAULT_STALLED_WORK_THRESHOLD_MS;
      const confirmedMs = parseIsoMs(run.last_confirmed_at);
      collectObs(run.last_confirmed_at);
      collectObs(run.last_heartbeat_at);
      // Heartbeats prove connectivity only — quiet duration is computed strictly from last CONFIRMED event.
      const quietMs = confirmedMs !== null ? Math.max(0, nowMs - confirmedMs) : null;
      const stalled = quietMs !== null && quietMs >= thresholdMs;
      const reconciliationRequired = Boolean(run.reconciliation_required);
      const recoveryAction: ActiveRunItem['recovery_action'] = reconciliationRequired
        ? 'reconcile_external'
        : stalled
          ? 'inspect_or_cancel'
          : 'wait';
      return {
        run_id: run.run_id,
        title: run.title,
        project_id: run.project_id ?? null,
        operation_id: run.operation_id ?? null,
        execution_mode: run.execution_mode || 'isolated_worktree',
        status: run.status,
        last_confirmed_event: run.last_confirmed_event,
        last_confirmed_at: run.last_confirmed_at,
        last_heartbeat_at: run.last_heartbeat_at ?? null,
        heartbeat_only_note: 'Heartbeats prove connectivity only; progress advances solely on observed events.',
        quiet_ms: quietMs,
        stalled,
        stalled_threshold_ms: thresholdMs,
        recovery_action: recoveryAction,
        reconciliation_required: reconciliationRequired,
      };
    });

  const confirmedSpend = evaluateTaggedMetricFreshness<number>(
    input.confirmedSpendUsd ?? {
      value: 0,
      freshness: 'reported',
      source: 'local-spend-ledger',
      observed_at: null,
    },
    nowMs,
    'local-spend-ledger',
  );
  collectObs(confirmedSpend.observed_at);

  const reservedSpend = evaluateTaggedMetricFreshness<number>(
    input.reservedSpendUsd ?? {
      value: 0,
      freshness: 'reported',
      source: 'local-spend-ledger',
      observed_at: null,
    },
    nowMs,
    'local-spend-ledger',
  );
  collectObs(reservedSpend.observed_at);

  const providerQuotas: ProviderQuotaSnapshot[] = (input.providerQuotas ?? []).map((pq) => {
    const limitStatus = evaluateTaggedMetricFreshness<string>(
      pq.limit_status,
      nowMs,
      `${pq.provider_id}:quota`,
      'Provider limit status unavailable.',
    );
    const remaining = evaluateTaggedMetricFreshness<number>(
      pq.remaining,
      nowMs,
      `${pq.provider_id}:quota`,
      'Provider remaining quota not reported.',
    );
    const resetAt = evaluateTaggedMetricFreshness<string>(
      pq.reset_at,
      nowMs,
      `${pq.provider_id}:reset-header`,
      'Provider did not expose a reset header; countdown not invented.',
    );
    collectObs(limitStatus.observed_at);
    collectObs(remaining.observed_at);
    collectObs(resetAt.observed_at);
    return {
      provider_id: pq.provider_id,
      label: pq.label,
      limit_status: limitStatus,
      remaining,
      reset_at: resetAt,
    };
  });

  const gpuThermal = evaluateTaggedMetricFreshness<string>(
    input.gpuThermal,
    nowMs,
    'os-hardware-sensor',
    'GPU thermal sensor unavailable on this host.',
  );
  collectObs(gpuThermal.observed_at);

  const reconciliationItems: ReconciliationItem[] = [...(input.reconciliationItems ?? [])];
  for (const run of runs) {
    if (run.reconciliation_required && !reconciliationItems.some((r) => r.id === (run.operation_id || run.run_id))) {
      reconciliationItems.push({
        id: run.operation_id || run.run_id,
        summary: `In-flight external action on "${run.title}" requires operator reconciliation.`,
        external_action_note:
          'Local state rollback never reverses external actions such as payments or public GitHub PRs.',
      });
    }
  }

  const latestObsMs = observationTimestamps.length > 0 ? Math.max(...observationTimestamps) : null;
  const observedAt =
    input.observedAtOverride ??
    (latestObsMs !== null ? new Date(latestObsMs).toISOString() : evaluatedAt);

  const walletMode = input.walletMode ?? 'browse_only_zero';
  const autoSpend = typeof input.walletAutomaticSpendUsd === 'number' ? input.walletAutomaticSpendUsd : 0;
  const walletLabel =
    walletMode === 'browse_only_zero' || autoSpend === 0
      ? 'Browse only · $0'
      : `Wallet ${walletMode} · auto $${autoSpend.toFixed(2)}`;

  return {
    schema_version: DECISION_SUMMARY_SCHEMA_VERSION,
    surface: input.surface,
    observed_at: observedAt,
    evaluated_at: evaluatedAt,
    needs_decision: {
      count: pendingItems.length,
      items: pendingItems,
    },
    still_moving: {
      active_count: runs.length,
      stalled_count: runs.filter((r) => r.stalled).length,
      runs,
    },
    spend_and_quota: {
      confirmed_spend_usd: confirmedSpend,
      reserved_spend_usd: reservedSpend,
      provider_quotas: providerQuotas,
      gpu_thermal: gpuThermal,
    },
    safety_controls: {
      background_paused: Boolean(input.backgroundPaused),
      emergency_pause_available: true,
      wallet_mode: walletMode,
      wallet_automatic_spend_usd: autoSpend,
      wallet_label: walletLabel,
      reconciliation_required_count: reconciliationItems.length,
      reconciliation_items: reconciliationItems,
    },
  };
}

function formatUsdMetric(metric: TaggedMetricValue<number>): string {
  if (metric.value === null || metric.freshness === 'unavailable') {
    return 'unavailable';
  }
  return `$${metric.value.toFixed(2)} (${metric.freshness})`;
}

/**
 * Formats the canonical decision summary into the exact payload consumed by the
 * Tauri System Tray (`apps/desktop/src-tauri/src/tray.rs`).
 */
export function formatTrayDecisionPayload(summary: CanonicalDecisionSummary): TrayDecisionPayload {
  const quotas = summary.spend_and_quota.provider_quotas;
  let quotaStatusLabel = 'Provider limits: unavailable';
  if (quotas.length > 0) {
    const staleCount = quotas.filter(
      (q) => q.limit_status.freshness === 'stale' || q.reset_at.freshness === 'stale',
    ).length;
    const unavailableResetCount = quotas.filter((q) => q.reset_at.freshness === 'unavailable').length;
    const first = quotas[0];
    if (staleCount > 0) {
      quotaStatusLabel = `${first.label}: stale (${staleCount} stale · observed ${first.limit_status.observed_at ?? summary.observed_at})`;
    } else if (unavailableResetCount === quotas.length) {
      quotaStatusLabel = `${first.label}: ${first.limit_status.value ?? 'unknown'} (reset unavailable)`;
    } else {
      quotaStatusLabel = `${first.label}: ${first.limit_status.value ?? 'ok'} (${first.limit_status.freshness})`;
    }
  }

  return {
    background_paused: summary.safety_controls.background_paused,
    pending_approvals: summary.needs_decision.count,
    stalled_work_count: summary.still_moving.stalled_count,
    confirmed_spend_label: formatUsdMetric(summary.spend_and_quota.confirmed_spend_usd),
    reserved_spend_label: formatUsdMetric(summary.spend_and_quota.reserved_spend_usd),
    quota_status_label: quotaStatusLabel,
    gpu_thermal_label:
      summary.spend_and_quota.gpu_thermal.freshness === 'unavailable'
        ? null
        : summary.spend_and_quota.gpu_thermal.value,
    observed_at: summary.observed_at,
  };
}

/**
 * Formats the canonical decision summary for terminal output (`agent-os status`).
 */
export function formatCliStatusReport(summary: CanonicalDecisionSummary): string {
  const lines: string[] = [
    `Agent OS Decision Summary (${summary.surface})`,
    `  Observed at: ${summary.observed_at}`,
    `  1. Needs a decision now: ${summary.needs_decision.count}`,
  ];
  for (const item of summary.needs_decision.items.slice(0, 5)) {
    lines.push(`     - [${item.kind}] ${item.title} (${item.action_path})`);
  }
  lines.push(
    `  2. Still moving: ${summary.still_moving.active_count} active, ${summary.still_moving.stalled_count} stalled`,
  );
  for (const run of summary.still_moving.runs.slice(0, 5)) {
    lines.push(
      `     - ${run.title}: ${run.stalled ? 'STALLED' : run.status} · last event "${run.last_confirmed_event}" @ ${run.last_confirmed_at ?? 'none'}`,
    );
  }
  lines.push(
    `  3. Spend & quota: confirmed ${formatUsdMetric(summary.spend_and_quota.confirmed_spend_usd)} [${summary.spend_and_quota.confirmed_spend_usd.source}], reserved ${formatUsdMetric(summary.spend_and_quota.reserved_spend_usd)} [${summary.spend_and_quota.reserved_spend_usd.source}]`,
  );
  if (summary.spend_and_quota.provider_quotas.length === 0) {
    lines.push('     - Provider quotas: unavailable (no providers polled)');
  } else {
    for (const pq of summary.spend_and_quota.provider_quotas) {
      lines.push(
        `     - ${pq.label}: status=${pq.limit_status.value ?? 'unavailable'} (${pq.limit_status.freshness}, src=${pq.limit_status.source}), reset=${pq.reset_at.value ?? 'unavailable'} (${pq.reset_at.freshness})`,
      );
    }
  }
  lines.push(
    `     - GPU thermal: ${summary.spend_and_quota.gpu_thermal.value ?? 'unavailable'} (${summary.spend_and_quota.gpu_thermal.freshness})`,
  );
  lines.push(
    `  4. Safety controls: ${summary.safety_controls.background_paused ? 'PAUSED' : 'Active'} · ${summary.safety_controls.wallet_label} · Reconciliation needed: ${summary.safety_controls.reconciliation_required_count}`,
  );
  return lines.join('\n');
}
