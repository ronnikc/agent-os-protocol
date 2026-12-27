// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 48 / Sprint 48.0.1 — Shared Revision-Pinned Event Reconciler, Bundled Offline PR #827 Replay,
 * Rate-Limited & SSRF-Safe Public PR Check, and Restart-Durable Event Observation Store.
 *
 * Reconciliation Invariants (order-independent, fail-closed):
 * 1. Stale Red Cannot Overturn Current Pass: an `earlier` revision timeout/failure arriving AFTER a
 *    passing check on `reviewed` or `merged` stays in `reliability_history` with a clear explanation
 *    and NEVER flips current readiness to red.
 * 2. Stale Green Cannot Mask Current Failure (Dangerous Inverse): an `earlier` passing check arriving
 *    out-of-order or cached NEVER clears a current `failed`/`timed_out` required check on
 *    `current_head`, `reviewed`, or `merged` (`BLOCKED_REQUIRED_CHECK_FAILED`).
 * 3. Deployment Confirmation Is Per-Service: a green deployment workflow marks each service
 *    `"Deployment finished — awaiting live probe"` until that service's own `/health` probe matches
 *    the exact merged SHA.
 * 4. Offline / Silent Worker Honesty: preserves the last confirmed event + `observed_at` timestamp
 *    and explicitly marks `stale` or `offline` (never fabricating freshness).
 * 5. Restart Durability: normalized observations and `observed_at` timestamps persist atomically and
 *    reproduce identical verdicts across restarts.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type ReconciledSubjectKind = 'pr' | 'project_outbox' | 'deployment';
export type RevisionRole = 'reviewed' | 'earlier' | 'merged' | 'current_head';
export type CheckVerdict = 'passed' | 'failed' | 'timed_out' | 'running' | 'unknown';
export type ObservationSourceKind = 'bundled_replay' | 'github_api' | 'local_verifier' | 'worker_reported';

export interface CheckObservationRecord {
  observation_id: string;
  subject_kind: ReconciledSubjectKind;
  subject_id: string;
  commit_sha: string;
  revision_role: RevisionRole;
  check_name: string;
  /** Separate checks with identical display names from different suites. */
  check_key?: string;
  required: boolean;
  verdict: CheckVerdict;
  completed_at: string | null;
  observed_at: string;
  source_kind: ObservationSourceKind;
  source_url?: string | null;
  service_name?: string | null;
  health_sha?: string | null;
  event_label?: string | null;
  note?: string | null;
}

export type ReconciledReadinessStatus =
  | 'ready'
  | 'blocked_required_check_failed'
  | 'awaiting_live_probe'
  | 'running'
  | 'stale'
  | 'offline'
  | 'unknown';

export interface ReliabilityHistoryEntry {
  observation_id: string;
  commit_sha: string;
  revision_role: RevisionRole;
  check_name: string;
  verdict: CheckVerdict;
  completed_at: string | null;
  observed_at: string;
  explanation: string;
}

export interface DeploymentServiceProbeStatus {
  service_name: string;
  expected_sha: string;
  observed_health_sha: string | null;
  status: 'awaiting_live_probe' | 'live_verified' | 'sha_mismatch';
  label: string;
  observed_at: string;
}

export interface FirstMinuteDecisionAnswers {
  what_changed: string;
  what_is_blocking: string;
  next_step_cost_or_disclosure: string;
  what_can_i_do_now: string;
}

export interface ReconciledSubjectSummary {
  subject_kind: ReconciledSubjectKind;
  subject_id: string;
  status: ReconciledReadinessStatus;
  blocking_code: string | null;
  blocking_reasons: string[];
  current_head_sha: string | null;
  reviewed_sha: string | null;
  merged_sha: string | null;
  required_checks: CheckObservationRecord[];
  reliability_history: ReliabilityHistoryEntry[];
  deployments: DeploymentServiceProbeStatus[];
  freshness: 'live' | 'cached' | 'stale' | 'offline';
  last_confirmed_event: CheckObservationRecord | null;
  observed_at: string | null;
  answers: FirstMinuteDecisionAnswers;
}

export interface ReconcileEventHistoryInput {
  subject_kind: ReconciledSubjectKind;
  subject_id: string;
  observations: readonly CheckObservationRecord[];
  current_head_sha?: string | null;
  reviewed_sha?: string | null;
  merged_sha?: string | null;
  expected_services?: readonly string[];
  /** Explicit network/worker connectivity state (never inferred optimistically). */
  connectivity?: 'online' | 'offline';
  /** Current clock timestamp (ms) for staleness evaluation. */
  now_ms?: number;
  /** Threshold after which observations without fresh updates are labeled stale (default 15m). */
  stale_after_ms?: number;
  /** True when reading from cached ETag/persisted observations rather than live network fetch. */
  from_cache?: boolean;
  /** Optional summary text override for what changed. */
  change_summary?: string;
  /** Optional cost/disclosure note. */
  cost_or_disclosure?: string;
}

const VALID_SHA_RE = /^[0-9a-f]{40}$/i;

function parseTimeMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 8) : 'unknown';
}

function isCurrentRole(role: RevisionRole): boolean {
  return role === 'merged' || role === 'current_head' || role === 'reviewed';
}

function rolePriority(role: RevisionRole): number {
  switch (role) {
    case 'merged':
      return 3;
    case 'current_head':
      return 2;
    case 'reviewed':
      return 1;
    case 'earlier':
    default:
      return 0;
  }
}

function sameSha(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  return VALID_SHA_RE.test(na) && na === nb;
}

/**
 * Deterministically reconciles revision-pinned observations regardless of arrival order.
 */
export function reconcileEventHistory(input: ReconcileEventHistoryInput): ReconciledSubjectSummary {
  const obs = [...input.observations].filter(
    (o) => o && o.subject_id === input.subject_id && (o.subject_kind === input.subject_kind || o.subject_kind === 'deployment')
      && o.source_kind !== 'worker_reported' && VALID_SHA_RE.test(String(o.commit_sha || '')),
  );

  // Determine authoritative revision SHAs deterministically across any arrival permutation.
  const mergedObs = obs.filter((o) => o.revision_role === 'merged');
  const headObs = obs.filter((o) => o.revision_role === 'current_head');
  const reviewedObs = obs.filter((o) => o.revision_role === 'reviewed');

  const pickLatestSha = (list: CheckObservationRecord[]): string | null => {
    if (!list.length) return null;
    const sorted = [...list].sort((a, b) => {
      const tDiff = parseTimeMs(b.observed_at) - parseTimeMs(a.observed_at);
      if (tDiff !== 0) return tDiff;
      return a.observation_id.localeCompare(b.observation_id);
    });
    return sorted[0]!.commit_sha;
  };

  const mergedSha = input.merged_sha ?? pickLatestSha(mergedObs);
  const reviewedSha = input.reviewed_sha ?? pickLatestSha(reviewedObs);
  const currentHeadSha = input.current_head_sha ?? pickLatestSha(headObs) ?? mergedSha ?? reviewedSha;

  // Only the pinned head can supply pre-merge checks. After merge, a workflow
  // on the reviewed SHA cannot certify the merge commit. During historical
  // replay the merge event alone has no CI result, so retain the reviewed pass
  // until the first required merge check arrives.
  const replayBeforeMergeCi = mergedSha && reviewedSha && !input.merged_sha
    && obs.every(o => o.source_kind === 'bundled_replay')
    && !obs.some(o => o.required && sameSha(o.commit_sha, mergedSha));
  const targetSha = replayBeforeMergeCi ? reviewedSha : mergedSha ?? currentHeadSha;
  const matchesAuthoritative = (o: CheckObservationRecord): boolean =>
    isCurrentRole(o.revision_role) && sameSha(o.commit_sha, targetSha);

  // Separate check observations from deployment job & per-service /health probe observations.
  const deployJobObs = obs.filter(
    (o) => o.subject_kind === 'deployment' && !o.service_name && matchesAuthoritative(o),
  );
  const healthProbeObs = obs.filter(
    (o) => o.subject_kind === 'deployment' && Boolean(o.service_name) && matchesAuthoritative(o),
  );
  const checkObs = obs.filter((o) => o.subject_kind !== 'deployment');

  // Group current-revision checks by check_name, picking highest revision role priority, then newest completion time.
  // Never let an `earlier` revision observation enter `currentChecksByName`!
  const currentChecksByName = new Map<string, CheckObservationRecord>();
  const earlierChecks: CheckObservationRecord[] = [];

  for (const o of checkObs) {
    if (!matchesAuthoritative(o)) {
      // Reviewed checks and merge events remain on the timeline. Neither
      // belongs to the substituted commit's results or its earlier CI runs.
      if (o.revision_role === 'earlier' || (o.required && o.revision_role === 'current_head')) {
        earlierChecks.push(o);
      }
      continue;
    }
    const existing = currentChecksByName.get(o.check_key ?? o.check_name);
    if (!existing) {
      currentChecksByName.set(o.check_key ?? o.check_name, o);
      continue;
    }
    // Prefer higher role priority (merged > current_head > reviewed), then later completion time, then deterministic id.
    const rpDiff = rolePriority(o.revision_role) - rolePriority(existing.revision_role);
    if (rpDiff > 0) {
      currentChecksByName.set(o.check_key ?? o.check_name, o);
    } else if (rpDiff === 0) {
      const tDiff = parseTimeMs(o.completed_at ?? o.observed_at) - parseTimeMs(existing.completed_at ?? existing.observed_at);
      if (tDiff > 0 || (tDiff === 0 && o.observation_id.localeCompare(existing.observation_id) > 0)) {
        currentChecksByName.set(o.check_key ?? o.check_name, o);
      }
    }
  }

  const requiredChecks = [...currentChecksByName.values()].sort((a, b) => a.check_name.localeCompare(b.check_name));

  // Build reliability history from earlier-revision observations (with explicit delta explanations!).
  const reliabilityHistory: ReliabilityHistoryEntry[] = [];
  for (const e of [...earlierChecks].sort((a, b) => parseTimeMs(a.completed_at ?? a.observed_at) - parseTimeMs(b.completed_at ?? b.observed_at))) {
    const matchingCurrent = currentChecksByName.get(e.check_key ?? e.check_name);
    let explanation: string;
    if (matchingCurrent && matchingCurrent.verdict === 'passed' && (e.verdict === 'timed_out' || e.verdict === 'failed')) {
      const currentMs = parseTimeMs(matchingCurrent.completed_at ?? matchingCurrent.observed_at);
      const earlierMs = parseTimeMs(e.completed_at ?? e.observed_at);
      const deltaSec = currentMs && earlierMs ? Math.round((earlierMs - currentMs) / 1000) : null;
      const verb = e.verdict === 'timed_out' ? 'timed out' : 'failed';
      if (deltaSec !== null && deltaSec > 0) {
        explanation = `An earlier revision (${shortSha(e.commit_sha)}) ${verb} ${deltaSec} seconds after the ${matchingCurrent.revision_role} revision (${shortSha(matchingCurrent.commit_sha)}) passed; retained in test-reliability history without flipping current status.`;
      } else {
        explanation = `An earlier revision (${shortSha(e.commit_sha)}) ${verb} while the ${matchingCurrent.revision_role} revision (${shortSha(matchingCurrent.commit_sha)}) passed; retained in test-reliability history without overturning readiness.`;
      }
    } else if (matchingCurrent && (matchingCurrent.verdict === 'failed' || matchingCurrent.verdict === 'timed_out') && e.verdict === 'passed') {
      explanation = `An earlier revision (${shortSha(e.commit_sha)}) passed, but it cannot clear the current ${matchingCurrent.verdict} required check "${e.check_name}" on ${shortSha(matchingCurrent.commit_sha)}.`;
    } else {
      explanation = `Earlier revision (${shortSha(e.commit_sha)}) recorded "${e.check_name}" = ${e.verdict}; superseded by newer revision.`;
    }
    reliabilityHistory.push({
      observation_id: e.observation_id,
      commit_sha: e.commit_sha,
      revision_role: e.revision_role,
      check_name: e.check_name,
      verdict: e.verdict,
      completed_at: e.completed_at,
      observed_at: e.observed_at,
      explanation,
    });
  }

  // Evaluate per-service deployment /health probes when deployment job succeeded.
  const latestDeployJob = [...deployJobObs].sort(
    (a, b) => parseTimeMs(b.completed_at ?? b.observed_at) - parseTimeMs(a.completed_at ?? a.observed_at),
  )[0] ?? null;

  const expectedServices = new Set<string>(input.expected_services ?? []);
  for (const hp of healthProbeObs) {
    if (hp.service_name) expectedServices.add(hp.service_name);
  }
  const deployments: DeploymentServiceProbeStatus[] = [];
  if (latestDeployJob && latestDeployJob.verdict === 'passed') {
    const deployExpectedSha = mergedSha ?? latestDeployJob.commit_sha;
    const svcList = expectedServices.size > 0 ? [...expectedServices] : ['primary-service'];
    for (const svc of svcList.sort()) {
      const latestProbe = healthProbeObs
        .filter((h) => h.service_name === svc && parseTimeMs(h.observed_at) >= parseTimeMs(latestDeployJob.completed_at ?? latestDeployJob.observed_at))
        .sort((a, b) => parseTimeMs(b.observed_at) - parseTimeMs(a.observed_at))[0];
      if (!latestProbe || latestProbe.verdict !== 'passed' || !latestProbe.health_sha) {
        deployments.push({
          service_name: svc,
          expected_sha: deployExpectedSha,
          observed_health_sha: null,
          status: 'awaiting_live_probe',
          label: 'Deployment finished — awaiting live probe',
          observed_at: latestDeployJob.observed_at,
        });
      } else if (sameSha(latestProbe.health_sha, deployExpectedSha)) {
        deployments.push({
          service_name: svc,
          expected_sha: deployExpectedSha,
          observed_health_sha: latestProbe.health_sha,
          status: 'live_verified',
          label: `Live /health verified at ${shortSha(latestProbe.health_sha)}`,
          observed_at: latestProbe.observed_at,
        });
      } else {
        deployments.push({
          service_name: svc,
          expected_sha: deployExpectedSha,
          observed_health_sha: latestProbe.health_sha,
          status: 'sha_mismatch',
          label: `Deployment finished — /health reports ${shortSha(latestProbe.health_sha)} instead of ${shortSha(deployExpectedSha)}`,
          observed_at: latestProbe.observed_at,
        });
      }
    }
  }

  // Last confirmed observation & freshness/offline check.
  const sortedByObserved = obs.filter(matchesAuthoritative).sort((a, b) => {
    const tDiff = parseTimeMs(b.observed_at) - parseTimeMs(a.observed_at);
    if (tDiff !== 0) return tDiff;
    return parseTimeMs(b.completed_at) - parseTimeMs(a.completed_at);
  });
  const lastConfirmedEvent = sortedByObserved[0] ?? null;
  const observedAt = lastConfirmedEvent?.observed_at ?? null;

  const staleAfterMs = input.stale_after_ms ?? 15 * 60_000;
  const isStaleByAge = Boolean(
    input.now_ms !== undefined &&
    observedAt &&
    input.now_ms - parseTimeMs(observedAt) > staleAfterMs,
  );

  let freshness: 'live' | 'cached' | 'stale' | 'offline' = 'live';
  if (input.connectivity === 'offline') freshness = 'offline';
  else if (isStaleByAge) freshness = 'stale';
  else if (input.from_cache) freshness = 'cached';

  // Compute readiness status & blocking reasons.
  const blockingReasons: string[] = [];
  let status: ReconciledReadinessStatus = 'unknown';
  let blockingCode: string | null = null;

  const gates = latestDeployJob ? [...requiredChecks, latestDeployJob] : requiredChecks;
  const failedRequired = gates.filter(
    (c) => c.required && (c.verdict === 'failed' || c.verdict === 'timed_out'),
  );
  const runningRequired = gates.filter((c) => c.required && c.verdict === 'running');
  const pendingDeployProbes = deployments.filter((d) => d.status !== 'live_verified');

  if (failedRequired.length > 0) {
    status = 'blocked_required_check_failed';
    blockingCode = 'BLOCKED_REQUIRED_CHECK_FAILED';
    for (const fc of failedRequired) {
      blockingReasons.push(
        `Required check "${fc.check_name}" ${fc.verdict === 'timed_out' ? 'timed out' : 'failed'} on ${fc.revision_role} revision ${shortSha(fc.commit_sha)}.`,
      );
    }
  } else if (freshness === 'offline') {
    status = 'offline';
    blockingCode = 'OBSERVATION_OFFLINE';
    blockingReasons.push(
      observedAt
        ? `Live status offline; showing last confirmed event from ${observedAt}.`
        : 'Live status offline with no confirmed observation yet.',
    );
  } else if (freshness === 'stale') {
    status = 'stale';
    blockingCode = 'OBSERVATION_STALE';
    blockingReasons.push(`Last confirmed observation (${observedAt}) is older than the freshness threshold.`);
  } else if (runningRequired.length > 0) {
    status = 'running';
    for (const rc of runningRequired) {
      blockingReasons.push(`Required check "${rc.check_name}" is still running on ${shortSha(rc.commit_sha)}.`);
    }
  } else if (gates.some(c => c.required && c.verdict !== 'passed')) {
    blockingCode = 'REQUIRED_CHECK_UNKNOWN';
    blockingReasons.push('At least one required result is unknown. Refresh the checks before proceeding.');
  } else if (pendingDeployProbes.length > 0) {
    status = 'awaiting_live_probe';
    blockingCode = 'AWAITING_LIVE_PROBE';
    for (const dp of pendingDeployProbes) {
      blockingReasons.push(`${dp.service_name}: ${dp.label}`);
    }
  } else if (requiredChecks.some((c) => c.required && c.verdict === 'passed')) {
    status = 'ready';
  } else if (obs.length === 0) {
    status = 'unknown';
    blockingReasons.push('No revision-pinned observations recorded yet.');
  } else {
    status = 'unknown';
    blockingReasons.push('No required check verdict observed for the current revision.');
  }

  // Four clear first-minute operator answers.
  const whatChanged =
    input.change_summary ??
    (mergedSha
      ? `Revision ${shortSha(reviewedSha ?? currentHeadSha)} was reviewed and merged as ${shortSha(mergedSha)}.`
      : currentHeadSha
        ? `Tracking revision ${shortSha(currentHeadSha)} (${requiredChecks.length} current check observation(s)).`
        : 'No revision observed yet.');

  const whatIsBlocking =
    blockingReasons.length > 0
      ? blockingReasons.join(' ')
      : reliabilityHistory.length > 0
        ? `Nothing is blocking current revision ${shortSha(mergedSha ?? currentHeadSha)}. ${reliabilityHistory[0]!.explanation}`
        : `Nothing is blocking current revision ${shortSha(mergedSha ?? currentHeadSha)}.`;

  const nextStepCost =
    input.cost_or_disclosure ??
    'Read-only inspection · $0 spend · zero credentials sent unless you explicitly configure GitHub auth or start a job.';

  const whatCanIDoNow =
    status === 'blocked_required_check_failed'
      ? 'Inspect the failing current-revision check logs, repair the regression in an isolated worktree, and re-verify before merging.'
      : status === 'awaiting_live_probe'
        ? 'Wait for each service /health endpoint to report the exact merged SHA before marking deployment confirmed.'
        : status === 'offline' || status === 'stale'
          ? 'Reconnect or refresh observations to confirm live state; last confirmed timestamps remain preserved.'
          : status === 'ready'
            ? 'The observed checks passed. Confirm branch rules and outstanding reviews on GitHub before proceeding.'
            : 'Inspect a public GitHub PR, step through the offline PR #827 replay, or start an isolated local job.';

  return {
    subject_kind: input.subject_kind,
    subject_id: input.subject_id,
    status,
    blocking_code: blockingCode,
    blocking_reasons: blockingReasons,
    current_head_sha: currentHeadSha,
    reviewed_sha: reviewedSha,
    merged_sha: mergedSha,
    required_checks: requiredChecks,
    reliability_history: reliabilityHistory,
    deployments,
    freshness,
    last_confirmed_event: lastConfirmedEvent,
    observed_at: observedAt,
    answers: {
      what_changed: whatChanged,
      what_is_blocking: whatIsBlocking,
      next_step_cost_or_disclosure: nextStepCost,
      what_can_i_do_now: whatCanIDoNow,
    },
  };
}

// ── Bundled Offline PR #827 Replay (Zero Setup, Zero Network) ────────────────

export const PR_827_EXPECTED_SERVICES = [
  'agent-os-protocol.com',
  'lobby.agent-os-protocol.com',
  'wallet.agent-os-protocol.com',
] as const;

export const PR_827_REPLAY_TIMELINE: readonly CheckObservationRecord[] = Object.freeze([
  {
    observation_id: 'pr827-step-1-reviewed-win-pass',
    subject_kind: 'pr',
    subject_id: 'ronnikc/agent-os-protocol#827',
    commit_sha: 'bb4105aa9a86653fd4ffa87bafd616bc17ed4fb8',
    revision_role: 'reviewed',
    check_name: 'CI / Windows',
    required: true,
    verdict: 'passed',
    completed_at: '2026-12-27T01:05:35+07:00',
    observed_at: '2026-12-27T01:05:35+07:00',
    source_kind: 'bundled_replay',
    source_url: 'https://github.com/ronnikc/agent-os-protocol/pull/827',
    event_label: '01:05:35 (UTC+7) — Windows passed on reviewed revision bb4105aa',
  },
  {
    observation_id: 'pr827-step-2-merged-main',
    subject_kind: 'pr',
    subject_id: 'ronnikc/agent-os-protocol#827',
    commit_sha: 'e567cd8f36f8653f2c140aadde7991eb58a99b8b',
    revision_role: 'merged',
    check_name: 'PR Merge',
    required: false,
    verdict: 'passed',
    completed_at: '2026-12-27T01:06:15+07:00',
    observed_at: '2026-12-27T01:06:15+07:00',
    source_kind: 'bundled_replay',
    source_url: 'https://github.com/ronnikc/agent-os-protocol/pull/827',
    event_label: '01:06:15 (UTC+7) — PR #827 merged to main as e567cd8f',
  },
  {
    observation_id: 'pr827-step-3-earlier-win-timeout',
    subject_kind: 'pr',
    subject_id: 'ronnikc/agent-os-protocol#827',
    commit_sha: 'd07ea7e489ce48d28e61bae93f921c42f14e04e4',
    revision_role: 'earlier',
    check_name: 'CI / Windows',
    required: true,
    verdict: 'timed_out',
    completed_at: '2026-12-27T01:07:09+07:00',
    observed_at: '2026-12-27T01:07:09+07:00',
    source_kind: 'bundled_replay',
    source_url: 'https://github.com/ronnikc/agent-os-protocol/pull/827',
    event_label: '01:07:09 (UTC+7) — Late Windows timeout on earlier revision d07ea7e4 (+94s after reviewed pass)',
  },
  {
    observation_id: 'pr827-step-4-merged-win-pass',
    subject_kind: 'pr',
    subject_id: 'ronnikc/agent-os-protocol#827',
    commit_sha: 'e567cd8f36f8653f2c140aadde7991eb58a99b8b',
    revision_role: 'merged',
    check_name: 'CI / Windows',
    required: true,
    verdict: 'passed',
    completed_at: '2026-12-27T01:27:28+07:00',
    observed_at: '2026-12-27T01:27:28+07:00',
    source_kind: 'bundled_replay',
    source_url: 'https://github.com/ronnikc/agent-os-protocol/pull/827',
    event_label: '01:27:28 (UTC+7) — Windows passed on merged revision e567cd8f',
  },
  {
    observation_id: 'pr827-step-5-deploy-job-success',
    subject_kind: 'deployment',
    subject_id: 'ronnikc/agent-os-protocol#827',
    commit_sha: 'e567cd8f36f8653f2c140aadde7991eb58a99b8b',
    revision_role: 'merged',
    check_name: 'Deploy Production',
    required: true,
    verdict: 'passed',
    completed_at: '2026-12-27T01:30:10+07:00',
    observed_at: '2026-12-27T01:30:10+07:00',
    source_kind: 'bundled_replay',
    source_url: 'https://github.com/ronnikc/agent-os-protocol/pull/827',
    event_label: '01:30:10 (UTC+7) — Deployment workflow succeeded (awaiting per-service /health probes)',
  },
]);

export type Pr827ReplayMode = 'forward' | 'out_of_order' | 'reversed';

export interface Pr827ReplayResult {
  mode: Pr827ReplayMode;
  step: number;
  total_steps: number;
  offline: true;
  network_calls_made: 0;
  cost_usd: 0;
  timeline: CheckObservationRecord[];
  reconciled: ReconciledSubjectSummary;
}

/**
 * Builds the deterministic offline PR #827 replay in `forward`, `out_of_order`, or `reversed`
 * (dangerous inverse: current fails while an earlier green arrives later) mode.
 */
export function buildPr827ReplayScenario(
  mode: Pr827ReplayMode = 'forward',
  step?: number,
  options: { includeLiveHealthProbes?: boolean } = {},
): Pr827ReplayResult {
  let base: CheckObservationRecord[];
  if (mode === 'out_of_order') {
    // Deliver earlier timeout first, deploy job before merged pass, reviewed pass last.
    base = [
      PR_827_REPLAY_TIMELINE[2]!,
      PR_827_REPLAY_TIMELINE[4]!,
      PR_827_REPLAY_TIMELINE[1]!,
      PR_827_REPLAY_TIMELINE[3]!,
      PR_827_REPLAY_TIMELINE[0]!,
    ];
  } else if (mode === 'reversed') {
    // Dangerous inverse: current reviewed/merged revision FAILS/TIMES OUT while an earlier revision PASSED and arrives late!
    base = [
      {
        ...PR_827_REPLAY_TIMELINE[0]!,
        observation_id: 'pr827-rev-1-reviewed-win-timeout',
        verdict: 'timed_out',
        event_label: '01:05:35 (UTC+7) — [Reversed] Windows timed out on reviewed revision bb4105aa',
      },
      {
        ...PR_827_REPLAY_TIMELINE[1]!,
        observation_id: 'pr827-rev-2-current-head-fail',
        revision_role: 'current_head',
        check_name: 'CI / Windows',
        required: true,
        verdict: 'failed',
        event_label: '01:06:15 (UTC+7) — [Reversed] Current revision e567cd8f failed CI / Windows',
      },
      {
        ...PR_827_REPLAY_TIMELINE[2]!,
        observation_id: 'pr827-rev-3-earlier-win-pass-late',
        verdict: 'passed',
        event_label: '01:07:09 (UTC+7) — [Reversed] Late green CI / Windows arrived for earlier revision d07ea7e4',
      },
    ];
  } else {
    base = [...PR_827_REPLAY_TIMELINE];
  }

  if (options.includeLiveHealthProbes && mode !== 'reversed') {
    for (const svc of PR_827_EXPECTED_SERVICES) {
      base.push({
        observation_id: `pr827-probe-${svc}`,
        subject_kind: 'deployment',
        subject_id: 'ronnikc/agent-os-protocol#827',
        commit_sha: 'e567cd8f36f8653f2c140aadde7991eb58a99b8b',
        revision_role: 'merged',
        check_name: `Live /health (${svc})`,
        required: true,
        verdict: 'passed',
        completed_at: '2026-12-27T01:30:45+07:00',
        observed_at: '2026-12-27T01:30:45+07:00',
        source_kind: 'bundled_replay',
        service_name: svc,
        health_sha: 'e567cd8f36f8653f2c140aadde7991eb58a99b8b',
        event_label: `01:30:45 (UTC+7) — ${svc} /health verified at e567cd8f`,
      });
    }
  }

  const total = base.length;
  const clampedStep = step === undefined ? total : Math.max(1, Math.min(total, Math.floor(step)));
  const slice = base.slice(0, clampedStep);

  const reconciled = reconcileEventHistory({
    subject_kind: 'pr',
    subject_id: 'ronnikc/agent-os-protocol#827',
    observations: slice,
    expected_services: PR_827_EXPECTED_SERVICES,
    connectivity: 'online',
    change_summary:
      mode === 'reversed'
        ? 'Reversed safety test on PR #827: current revision e567cd8f failed CI / Windows while an earlier revision d07ea7e4 later reported green.'
        : 'PR #827 enforced project boundaries, verified local learning, and hardened release checks (bb4105aa reviewed -> e567cd8f merged).',
    cost_or_disclosure:
      'Bundled offline replay · 0 network calls · $0 spend · zero credentials or model account required.',
  });

  return {
    mode,
    step: clampedStep,
    total_steps: total,
    offline: true,
    network_calls_made: 0,
    cost_usd: 0,
    timeline: slice,
    reconciled,
  };
}

// ── Strict GitHub PR URL Validation & Rate-Limited ETag Checker ──────────────

export interface ParsedPublicGithubPrUrl {
  ok: true;
  owner: string;
  repo: string;
  prNumber: number;
  canonicalUrl: string;
  subjectId: string;
}

export interface InvalidPublicGithubPrUrl {
  ok: false;
  code: 'INVALID_PR_URL';
  error: string;
}

const STRICT_GITHUB_PR_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([0-9]+)$/;

export function validatePublicGithubPrUrl(rawUrl: string): ParsedPublicGithubPrUrl | InvalidPublicGithubPrUrl {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed || trimmed.length > 300 || /[\r\n\s]/.test(trimmed)) {
    return {
      ok: false,
      code: 'INVALID_PR_URL',
      error: 'Enter a valid public GitHub pull request URL: https://github.com/<owner>/<repo>/pull/<number>.',
    };
  }
  const m = trimmed.match(STRICT_GITHUB_PR_RE);
  if (!m) {
    return {
      ok: false,
      code: 'INVALID_PR_URL',
      error: 'Only exact https://github.com/<owner>/<repo>/pull/<number> URLs are permitted (no query, credentials, redirects, or non-GitHub hosts).',
    };
  }
  const [, owner, repo, numStr] = m;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..' || owner.includes('..') || repo.includes('..')) {
    return {
      ok: false,
      code: 'INVALID_PR_URL',
      error: 'Invalid repository owner or name.',
    };
  }
  const prNumber = Number.parseInt(numStr!, 10);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    return {
      ok: false,
      code: 'INVALID_PR_URL',
      error: 'Invalid pull request number.',
    };
  }
  const canonicalUrl = `https://github.com/${owner}/${repo}/pull/${prNumber}`;
  return {
    ok: true,
    owner: owner!,
    repo: repo!,
    prNumber,
    canonicalUrl,
    subjectId: `${owner}/${repo}#${prNumber}`,
  };
}

export interface PrEtagCacheEntry {
  etag: string | null;
  data: unknown;
  observedAt: string;
}

export interface CheckPublicPrOptions {
  prUrl: string;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  /** Optional explicit token or local `gh auth token` resolver (Desktop only). */
  getToken?: () => Promise<string | null>;
  cache?: Map<string, PrEtagCacheEntry>;
  now?: () => Date;
  timeoutMs?: number;
}

export interface PublicPrCheckResult {
  ok: boolean;
  code?: string;
  error?: string;
  guidance?: string;
  subject_id?: string;
  pr_url?: string;
  cached?: boolean;
  authenticated?: boolean;
  rate_limit?: {
    remaining: number | null;
    reset_at: string | null;
  };
  observed_at: string;
  observations: CheckObservationRecord[];
  reconciled?: ReconciledSubjectSummary;
}

export async function resolveDesktopGithubToken(): Promise<string | null> {
  const fromEnv = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: 4_000, windowsHide: true });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function parseRateLimit(headers: Headers): { remaining: number | null; reset_at: string | null } {
  const remRaw = headers.get('x-ratelimit-remaining');
  const resetRaw = headers.get('x-ratelimit-reset');
  const remaining = remRaw !== null && /^\d+$/.test(remRaw.trim()) ? Number.parseInt(remRaw.trim(), 10) : null;
  const resetEpoch = resetRaw !== null && /^\d+$/.test(resetRaw.trim()) ? Number.parseInt(resetRaw.trim(), 10) : null;
  return {
    remaining,
    reset_at: resetEpoch ? new Date(resetEpoch * 1000).toISOString() : null,
  };
}

function mapGitHubConclusionToVerdict(status: string | undefined, conclusion: string | null | undefined): CheckVerdict {
  const st = String(status || '').toLowerCase();
  const c = String(conclusion || '').toLowerCase();
  if (st !== 'completed') return 'running';
  if (c === 'success' || c === 'neutral' || c === 'skipped') return 'passed';
  if (c === 'timed_out') return 'timed_out';
  if (c === 'failure' || c === 'cancelled' || c === 'action_required' || c === 'startup_failure') return 'failed';
  return 'unknown';
}

/**
 * Fetches read-only GitHub PR metadata & check-runs using strict URL allowlisting, `redirect: 'error'`,
 * ETag conditional caching (`304 Not Modified`), and graceful rate-limit degradation.
 */
export async function checkPublicGitHubPr(options: CheckPublicPrOptions): Promise<PublicPrCheckResult> {
  const nowDate = (options.now ?? (() => new Date()))();
  const observedAt = nowDate.toISOString();
  const parsed = validatePublicGithubPrUrl(options.prUrl);
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code,
      error: parsed.error,
      observed_at: observedAt,
      observations: [],
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const cache = options.cache ?? new Map<string, PrEtagCacheEntry>();
  const token = options.getToken ? await options.getToken() : null;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const fetchJsonCached = async (path: string): Promise<{
    ok: boolean;
    status: number;
    cached: boolean;
    data: unknown;
    rateLimit: { remaining: number | null; reset_at: string | null };
    errorMessage?: string;
  }> => {
    const requestUrl = apiBase + path;
    const scope = token ? createHash('sha256').update(token).digest('hex') : 'public';
    const cacheKey = scope + ':' + requestUrl;
    const prev = cache.get(cacheKey);
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'agent-os-protocol-pr-check',
    };
    if (token) headers.authorization = `Bearer ${token}`;
    if (prev?.etag) headers['if-none-match'] = prev.etag;

    const res = await fetchImpl(requestUrl, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rateLimit = parseRateLimit(res.headers);
    if (res.status === 304 && prev) {
      prev.observedAt = observedAt;
      return { ok: true, status: 304, cached: true, data: prev.data, rateLimit };
    }
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300);
      try {
        const j = JSON.parse(text) as { message?: string };
        if (j.message) msg = j.message;
      } catch {
        // raw text fallback
      }
      return { ok: false, status: res.status, cached: false, data: null, rateLimit, errorMessage: msg };
    }
    const data = text ? (JSON.parse(text) as unknown) : null;
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(cacheKey, {
      etag: res.headers.get('etag'),
      data,
      observedAt,
    });
    return { ok: true, status: res.status, cached: false, data, rateLimit };
  };

  try {
    const prPath = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pulls/${parsed.prNumber}`;
    const prRes = await fetchJsonCached(prPath);
    if (!prRes.ok) {
      if (prRes.status === 403 || prRes.status === 429) {
        return {
          ok: false,
          code: 'GITHUB_RATE_LIMITED',
          error: prRes.errorMessage || 'GitHub API rate limit reached.',
          guidance:
            'Sign in with GitHub (`gh auth login` or set GH_TOKEN on Desktop) to raise the rate limit, or open the bundled offline PR #827 replay.',
          subject_id: parsed.subjectId,
          pr_url: parsed.canonicalUrl,
          authenticated: Boolean(token),
          rate_limit: prRes.rateLimit,
          observed_at: observedAt,
          observations: [],
        };
      }
      return {
        ok: false,
        code: prRes.status === 404 ? 'PR_NOT_FOUND' : 'GITHUB_API_ERROR',
        error: prRes.errorMessage || `GitHub returned HTTP ${prRes.status}.`,
        subject_id: parsed.subjectId,
        pr_url: parsed.canonicalUrl,
        authenticated: Boolean(token),
        rate_limit: prRes.rateLimit,
        observed_at: observedAt,
        observations: [],
      };
    }

    const prData = (prRes.data ?? {}) as {
      title?: string;
      state?: string;
      merged?: boolean;
      merge_commit_sha?: string | null;
      head?: { sha?: string };
      base?: { ref?: string };
    };
    const headSha = String(prData.head?.sha ?? '').trim();
    const mergedSha = prData.merged && prData.merge_commit_sha ? String(prData.merge_commit_sha).trim() : null;
    const targetRef = mergedSha ?? headSha;
    if (!VALID_SHA_RE.test(headSha) || !VALID_SHA_RE.test(targetRef) || (prData.merged && !mergedSha)) {
      throw new Error('GitHub did not return an exact revision for this PR.');
    }

    const checksPath = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits/${encodeURIComponent(targetRef)}/check-runs?per_page=100`;
    const checksRes = await fetchJsonCached(checksPath);
    if (!checksRes.ok && (checksRes.status === 403 || checksRes.status === 429)) {
      return {
        ok: false,
        code: 'GITHUB_RATE_LIMITED',
        error: checksRes.errorMessage || 'GitHub API rate limit reached while loading check-runs.',
        guidance:
          'Sign in with GitHub (`gh auth login` or set GH_TOKEN on Desktop) or open the bundled offline PR #827 replay.',
        subject_id: parsed.subjectId,
        pr_url: parsed.canonicalUrl,
        authenticated: Boolean(token),
        rate_limit: checksRes.rateLimit,
        observed_at: observedAt,
        observations: [],
      };
    }

    const page = checksRes.data as { check_runs?: Array<Record<string, unknown>>; total_count?: number } | null;
    if (!checksRes.ok || !Array.isArray(page?.check_runs)) {
      throw new Error('Unable to load GitHub checks. Refresh before relying on this result.');
    }
    const rawRuns = page.check_runs;
    if ((page.total_count ?? rawRuns.length) !== rawRuns.length) {
      throw new Error('Only part of the check list was returned. Review the full set on GitHub.');
    }
    const observations: CheckObservationRecord[] = rawRuns.map((run, idx) => {
      const sha = String(run.head_sha || '');
      if (!sameSha(sha, targetRef)) throw new Error('A check did not match the requested GitHub commit.');
      const suite = (run.check_suite as { id?: number } | undefined)?.id;
      const app = (run.app as { id?: number } | undefined)?.id;
      const isMerged = Boolean(mergedSha && sameSha(sha, mergedSha));
      const isHead = Boolean(headSha && sameSha(sha, headSha));
      const role: RevisionRole = isMerged ? 'merged' : isHead ? 'current_head' : 'earlier';
      const name = String(run.name || `check-${idx + 1}`);
      const verdict = mapGitHubConclusionToVerdict(
        typeof run.status === 'string' ? run.status : undefined,
        typeof run.conclusion === 'string' ? run.conclusion : null,
      );
      const idSuffix = createHash('sha256')
        .update(`${parsed.subjectId}:${sha}:${name}:${String(run.id ?? idx)}`)
        .digest('hex')
        .slice(0, 12);
      return {
        observation_id: `gh-${idSuffix}`,
        subject_kind: 'pr',
        subject_id: parsed.subjectId,
        commit_sha: sha,
        revision_role: role,
        check_name: name,
        check_key: JSON.stringify([app, suite, name, run.id ?? idx]),
        required: true,
        verdict,
        completed_at: typeof run.completed_at === 'string' ? run.completed_at : null,
        observed_at: observedAt,
        source_kind: 'github_api',
        source_url: typeof run.html_url === 'string' ? run.html_url : parsed.canonicalUrl,
      };
    });

    const reconciled = reconcileEventHistory({
      subject_kind: 'pr',
      subject_id: parsed.subjectId,
      observations,
      current_head_sha: headSha || null,
      merged_sha: mergedSha,
      connectivity: 'online',
      from_cache: prRes.cached && checksRes.cached,
      change_summary: prData.title
        ? `PR #${parsed.prNumber}: ${prData.title} (base ${prData.base?.ref ?? 'main'}, head ${shortSha(headSha)}).`
        : undefined,
      cost_or_disclosure: token
        ? 'Read-only GitHub API lookup using configured local GitHub token · $0 spend.'
        : 'Read-only unauthenticated public GitHub lookup (ETag cached) · $0 spend · zero credentials sent.',
    });

    return {
      ok: true,
      subject_id: parsed.subjectId,
      pr_url: parsed.canonicalUrl,
      cached: prRes.cached && checksRes.cached,
      authenticated: Boolean(token),
      rate_limit: checksRes.rateLimit,
      observed_at: observedAt,
      observations,
      reconciled,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'GITHUB_FETCH_FAILED',
      error: err instanceof Error ? err.message : String(err),
      guidance: 'Check network connectivity or open the bundled offline PR #827 replay.',
      subject_id: parsed.subjectId,
      pr_url: parsed.canonicalUrl,
      authenticated: Boolean(token),
      observed_at: observedAt,
      observations: [],
    };
  }
}

// ── Restart-Durable Desktop Event History Store (Atomic JSON) ────────────────

interface EventHistoryFileShape {
  schemaVersion: 1;
  observations: CheckObservationRecord[];
}

export class EventHistoryStore {
  private readonly stateFile: string;
  private observations = new Map<string, CheckObservationRecord>();

  constructor(stateFile: string) {
    this.stateFile = stateFile;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.stateFile)) return;
    try {
      const raw = readFileSync(this.stateFile, 'utf8').trim();
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<EventHistoryFileShape>;
      if (Array.isArray(parsed.observations)) {
        for (const item of parsed.observations) {
          if (item && typeof item.observation_id === 'string' && typeof item.subject_id === 'string') {
            this.observations.set(item.observation_id, item);
          }
        }
      }
    } catch {
      // Corrupt file is ignored safely rather than crashing startup; next save rewrites valid JSON.
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp.${process.pid}.${Date.now()}`;
    const payload: EventHistoryFileShape = {
      schemaVersion: 1,
      observations: [...this.observations.values()],
    };
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify(payload, null, 2) + '\n', 0, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.stateFile);
  }

  upsertObservations(items: readonly CheckObservationRecord[]): CheckObservationRecord[] {
    for (const item of items) {
      if (!item || !item.observation_id) continue;
      this.observations.set(item.observation_id, { ...item });
    }
    this.persist();
    return items.map((i) => ({ ...i }));
  }

  listObservations(subjectId?: string): CheckObservationRecord[] {
    const all = [...this.observations.values()];
    const filtered = subjectId ? all.filter((o) => o.subject_id === subjectId) : all;
    return filtered.sort((a, b) => parseTimeMs(a.observed_at) - parseTimeMs(b.observed_at));
  }

  listSubjectIds(): string[] {
    return [...new Set([...this.observations.values()].map((o) => o.subject_id))].sort();
  }
}
