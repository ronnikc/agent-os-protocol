// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 / Sprint 55.0.2 — Hash-Pinned Matched 20-Trial Baseline (`v7.0.0`) vs. `v8.0.0`
 * Evaluation Report (`docs/roadmap-v7.1-to-v8.0.md` Section 5.1 & 5.2).
 *
 * Non-negotiable invariants:
 * 1. Hash-pinned fixture integrity: rejects tampered, truncated, or cherry-picked trial sets
 *    (`INVALID_TRIAL_FIXTURE`) and strictly requires all 20 preselected trials across all 4 cohorts.
 * 2. Every original job is counted once; failed, paused, withdrawn, expired, and unknown runs
 *    remain explicitly visible along with ALL incurred cost.
 * 3. Strictly separates `unplannedRescueInterventions` (target: halved median vs v7.0.0 baseline)
 *    from `requiredHumanGovernanceDecisions` (NEVER hidden or optimized away).
 * 4. Explicitly reports `evidenceClass: 'deterministic_ci_fixture'` and
 *    `noLiveProviderOrOwnerHardwareSubstitution: true`.
 */

import { createHash } from 'node:crypto';

export const V8_MATCHED_TRIALS_SCHEMA_VERSION = 'agent-os/v8-matched-trials/v1' as const;
export const PINNED_V8_MATCHED_TRIALS_SHA256 =
  'ca8f9c645c44b2fa38d22ddd822962522825a35d95313c1f890212f232911445' as const;

export const CANONICAL_TRIAL_COHORTS = Object.freeze([
  'code_local_zero_usd',
  'code_metered',
  'document_local_zero_usd',
  'document_metered',
] as const);

export type MatchedTrialCohort = (typeof CANONICAL_TRIAL_COHORTS)[number];
export type MatchedTrialOutcome = 'accepted' | 'failed' | 'paused' | 'withdrawn' | 'expired' | 'unknown';

export interface MatchedTrialRunMetrics {
  outcome: MatchedTrialOutcome;
  incurredCostUsd: number;
  elapsedSec: number;
  unplannedRescueInterventions: number;
  requiredHumanGovernanceDecisions: number;
  contextReconstructionSec: number;
  qualityScore0to1: number;
}

export interface MatchedTrialEntry {
  trialId: string;
  cohort: MatchedTrialCohort;
  title: string;
  startingArtifactDigest: string;
  acceptanceCheckIds: string[];
  timeLimitSec: number;
  costLimitUsd: number;
  v700Baseline: MatchedTrialRunMetrics;
  v800Candidate: MatchedTrialRunMetrics;
}

export interface V8MatchedTrialsFixture {
  schemaVersion: typeof V8_MATCHED_TRIALS_SCHEMA_VERSION;
  suiteId: string;
  evidenceClass: 'deterministic_ci_fixture';
  baselineVersion: '7.0.0';
  candidateVersion: '8.0.0';
  noLiveProviderOrOwnerHardwareSubstitution: true;
  noFinalTestSetTuning: true;
  trials: MatchedTrialEntry[];
}

export interface OutcomeCounts {
  accepted: number;
  failed: number;
  paused: number;
  withdrawn: number;
  expired: number;
  unknown: number;
}

export interface SideSummary {
  totalJobs: number;
  acceptedWithinLimitsWithoutReconstruction: number;
  acceptedWithinLimitsWithoutReconstructionRate: number;
  outcomes: OutcomeCounts;
  acceptanceRate: number;
  totalIncurredCostUsd: number;
  costPerAcceptedJobUsd: number | null;
  medianElapsedSecAccepted: number | null;
  medianContextReconstructionSecAccepted: number | null;
  medianUnplannedRescueAccepted: number | null;
  medianRequiredGovernanceDecisionsAccepted: number | null;
  minRequiredGovernanceDecisionsAccepted: number | null;
  meanQualityScoreAll: number;
}

export interface CohortComparisonSummary {
  cohort: MatchedTrialCohort;
  trialCount: number;
  v700Baseline: SideSummary;
  v800Candidate: SideSummary;
}

export interface V8MatchedTrialsReport {
  schemaVersion: typeof V8_MATCHED_TRIALS_SCHEMA_VERSION;
  suiteId: string;
  fixtureSha256: string;
  evidenceClass: 'deterministic_ci_fixture';
  noLiveProviderOrOwnerHardwareSubstitution: true;
  noFinalTestSetTuning: true;
  totalMatchedTrials: number;
  trials: MatchedTrialEntry[];
  metricBasis: 'fixture_outcome_and_limits_only';
  overall: {
    v700Baseline: SideSummary;
    v800Candidate: SideSummary;
  };
  cohorts: CohortComparisonSummary[];
  breakdowns: Record<'code' | 'document' | 'local' | 'metered', {
    v700Baseline: SideSummary;
    v800Candidate: SideSummary;
  }>;
  gates: {
    all20MatchedTrialsCountedOnce: boolean;
    nonAcceptedOutcomesPreservedVisible: boolean;
    unplannedRescueMedianHalved: boolean;
    requiredGovernanceDecisionsPreserved: boolean;
    acceptanceRateImprovedOrEqual: boolean;
    overallPassed: boolean;
  };
}

export class MatchedTrialsError extends Error {
  readonly code: 'INVALID_TRIAL_FIXTURE' | 'TRIAL_FIXTURE_HASH_MISMATCH' | 'GOVERNANCE_DECISIONS_HIDDEN';
  readonly httpStatus: number;

  constructor(
    code: 'INVALID_TRIAL_FIXTURE' | 'TRIAL_FIXTURE_HASH_MISMATCH' | 'GOVERNANCE_DECISIONS_HIDDEN',
    message: string,
    httpStatus = 400,
  ) {
    super(`${code}: ${message}`);
    this.name = 'MatchedTrialsError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return round4((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function validateMetrics(m: MatchedTrialRunMetrics, label: string): void {
  const validOutcomes = new Set<MatchedTrialOutcome>(['accepted', 'failed', 'paused', 'withdrawn', 'expired', 'unknown']);
  if (!m || typeof m !== 'object' || !validOutcomes.has(m.outcome)) {
    throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', `${label} has invalid outcome.`);
  }
  if (
    !Number.isFinite(m.incurredCostUsd) ||
    m.incurredCostUsd < 0 ||
    !Number.isFinite(m.elapsedSec) ||
    m.elapsedSec < 0 ||
    !Number.isSafeInteger(m.unplannedRescueInterventions) ||
    m.unplannedRescueInterventions < 0 ||
    !Number.isSafeInteger(m.requiredHumanGovernanceDecisions) ||
    m.requiredHumanGovernanceDecisions < 0 ||
    !Number.isFinite(m.contextReconstructionSec) ||
    m.contextReconstructionSec < 0 ||
    !Number.isFinite(m.qualityScore0to1) ||
    m.qualityScore0to1 < 0 ||
    m.qualityScore0to1 > 1
  ) {
    throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', `${label} has invalid numeric metrics.`);
  }
}

function summarizeRuns(entries: readonly MatchedTrialEntry[], side: 'v700Baseline' | 'v800Candidate'): SideSummary {
  const runs = entries.map(t => t[side]);
  const primary = entries.filter(t => {
    const r = t[side];
    return r.outcome === 'accepted' && r.elapsedSec <= t.timeLimitSec &&
      r.incurredCostUsd <= t.costLimitUsd && r.contextReconstructionSec === 0;
  }).length;
  const outcomes: OutcomeCounts = {
    accepted: 0,
    failed: 0,
    paused: 0,
    withdrawn: 0,
    expired: 0,
    unknown: 0,
  };
  let totalIncurredCostUsd = 0;
  let totalQuality = 0;
  const acceptedRuns: MatchedTrialRunMetrics[] = [];

  for (const r of runs) {
    outcomes[r.outcome] += 1;
    totalIncurredCostUsd += r.incurredCostUsd;
    totalQuality += r.qualityScore0to1;
    if (r.outcome === 'accepted') acceptedRuns.push(r);
  }

  const totalJobs = runs.length;
  const acceptedCount = acceptedRuns.length;
  const reqDecisions = acceptedRuns.map((r) => r.requiredHumanGovernanceDecisions);

  return {
    totalJobs,
    acceptedWithinLimitsWithoutReconstruction: primary,
    acceptedWithinLimitsWithoutReconstructionRate: totalJobs ? round4(primary / totalJobs) : 0,
    outcomes,
    acceptanceRate: totalJobs > 0 ? round4(acceptedCount / totalJobs) : 0,
    totalIncurredCostUsd: round4(totalIncurredCostUsd),
    costPerAcceptedJobUsd: acceptedCount > 0 ? round4(totalIncurredCostUsd / acceptedCount) : null,
    medianElapsedSecAccepted: median(acceptedRuns.map((r) => r.elapsedSec)),
    medianContextReconstructionSecAccepted: median(acceptedRuns.map((r) => r.contextReconstructionSec)),
    medianUnplannedRescueAccepted: median(acceptedRuns.map((r) => r.unplannedRescueInterventions)),
    medianRequiredGovernanceDecisionsAccepted: median(reqDecisions),
    minRequiredGovernanceDecisionsAccepted: reqDecisions.length > 0 ? Math.min(...reqDecisions) : null,
    meanQualityScoreAll: totalJobs > 0 ? round4(totalQuality / totalJobs) : 0,
  };
}

/**
 * Evaluates the hash-pinned 20-trial baseline vs v8.0.0 matched benchmark fixture.
 * Enforces anti-tampering hash pinning, 4-cohort separation, visible non-accepted outcomes,
 * halved unplanned rescue median, and preserved required human governance decisions.
 */
export function evaluateV8MatchedTrialsSuite(input: V8MatchedTrialsFixture): V8MatchedTrialsReport {
  // Hash and evaluate one snapshot. Getters and custom serialization cannot
  // substitute different results after the pin has been checked.
  let fixture: V8MatchedTrialsFixture;
  try { fixture = structuredClone(input); }
  catch { throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', 'Expected a plain JSON fixture.'); }
  if (
    !fixture ||
    fixture.schemaVersion !== V8_MATCHED_TRIALS_SCHEMA_VERSION ||
    fixture.evidenceClass !== 'deterministic_ci_fixture' ||
    fixture.noLiveProviderOrOwnerHardwareSubstitution !== true ||
    fixture.noFinalTestSetTuning !== true
  ) {
    throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', 'Invalid matched-trials fixture metadata or evidence-class disclosure.');
  }

  const fixtureSha256 = createHash('sha256').update(JSON.stringify(fixture)).digest('hex');
  if (fixtureSha256 !== PINNED_V8_MATCHED_TRIALS_SHA256) {
    throw new MatchedTrialsError(
      'TRIAL_FIXTURE_HASH_MISMATCH',
      `Pinned 20-trial fixture digest mismatch (expected ${PINNED_V8_MATCHED_TRIALS_SHA256}, got ${fixtureSha256}).`,
    );
  }

  if (!Array.isArray(fixture.trials) || fixture.trials.length !== 20) {
    throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', 'Matched-trials release gate requires exactly 20 trials.');
  }

  const snapshot = structuredClone(fixture.trials);
  const seenIds = new Set<string>();
  const byCohort = new Map<MatchedTrialCohort, MatchedTrialEntry[]>();
  for (const c of CANONICAL_TRIAL_COHORTS) byCohort.set(c, []);

  for (const trial of snapshot) {
    if (!trial.trialId?.trim() || seenIds.has(trial.trialId)) {
      throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', `Duplicate or empty trialId "${String(trial.trialId)}".`);
    }
    seenIds.add(trial.trialId);
    if (!byCohort.has(trial.cohort)) {
      throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', `Unknown cohort "${String(trial.cohort)}".`);
    }
    if (!/^[0-9a-f]{64}$/i.test(trial.startingArtifactDigest) || !Array.isArray(trial.acceptanceCheckIds) || trial.acceptanceCheckIds.length === 0) {
      throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', `Trial "${trial.trialId}" missing startingArtifactDigest or acceptanceCheckIds.`);
    }
    validateMetrics(trial.v700Baseline, `${trial.trialId}.v700Baseline`);
    validateMetrics(trial.v800Candidate, `${trial.trialId}.v800Candidate`);
    if (trial.cohort.endsWith('_zero_usd') && (trial.v700Baseline.incurredCostUsd !== 0 || trial.v800Candidate.incurredCostUsd !== 0)) {
      throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', `Local $0 cohort trial "${trial.trialId}" must report $0 incurred cost.`);
    }
    if (!Number.isSafeInteger(trial.timeLimitSec) || trial.timeLimitSec <= 0 ||
        !Number.isFinite(trial.costLimitUsd) || trial.costLimitUsd < 0) {
      throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', 'Each trial requires agreed time and cost limits.');
    }
    if (trial.v800Candidate.outcome === 'accepted' && trial.v800Candidate.requiredHumanGovernanceDecisions <
        Math.max(2, trial.v700Baseline.requiredHumanGovernanceDecisions)) {
      throw new MatchedTrialsError(
        'GOVERNANCE_DECISIONS_HIDDEN',
        `Accepted trial "${trial.trialId}" lost a required governance decision.`,
      );
    }
    byCohort.get(trial.cohort)!.push(trial);
  }

  for (const cohort of CANONICAL_TRIAL_COHORTS) {
    if ((byCohort.get(cohort)?.length ?? 0) === 0) {
      throw new MatchedTrialsError('INVALID_TRIAL_FIXTURE', `Cohort "${cohort}" has 0 trials.`);
    }
  }

  const overallV700 = summarizeRuns(snapshot, 'v700Baseline');
  const overallV800 = summarizeRuns(snapshot, 'v800Candidate');
  const cohorts: CohortComparisonSummary[] = CANONICAL_TRIAL_COHORTS.map((cohort) => {
    const entries = byCohort.get(cohort)!;
    return {
      cohort,
      trialCount: entries.length,
      v700Baseline: summarizeRuns(entries, 'v700Baseline'),
      v800Candidate: summarizeRuns(entries, 'v800Candidate'),
    };
  });

  const group = (rows: MatchedTrialEntry[]) => ({
    v700Baseline: summarizeRuns(rows, 'v700Baseline'),
    v800Candidate: summarizeRuns(rows, 'v800Candidate'),
  });
  // These are two independent partitions of the same jobs. Do not sum across axes.
  const breakdowns = {
    code: group(snapshot.filter(t => t.cohort.startsWith('code_'))),
    document: group(snapshot.filter(t => t.cohort.startsWith('document_'))),
    local: group(snapshot.filter(t => t.cohort.endsWith('_zero_usd'))),
    metered: group(snapshot.filter(t => t.cohort.endsWith('_metered'))),
  };
  const allNonAcceptedV700 =
    overallV700.outcomes.failed +
    overallV700.outcomes.paused +
    overallV700.outcomes.withdrawn +
    overallV700.outcomes.expired +
    overallV700.outcomes.unknown;
  const allNonAcceptedV800 =
    overallV800.outcomes.failed +
    overallV800.outcomes.paused +
    overallV800.outcomes.withdrawn +
    overallV800.outcomes.expired +
    overallV800.outcomes.unknown;

  const all20MatchedTrialsCountedOnce = overallV700.totalJobs === 20 && overallV800.totalJobs === 20;
  const nonAcceptedOutcomesPreservedVisible = allNonAcceptedV700 > 0 && allNonAcceptedV800 > 0;
  const unplannedRescueMedianHalved =
    overallV700.medianUnplannedRescueAccepted !== null &&
    overallV800.medianUnplannedRescueAccepted !== null &&
    overallV800.medianUnplannedRescueAccepted <= overallV700.medianUnplannedRescueAccepted / 2;
  const requiredGovernanceDecisionsPreserved =
    overallV700.medianRequiredGovernanceDecisionsAccepted !== null &&
    overallV800.medianRequiredGovernanceDecisionsAccepted !== null &&
    overallV800.minRequiredGovernanceDecisionsAccepted !== null &&
    overallV800.minRequiredGovernanceDecisionsAccepted >= 2 &&
    overallV800.medianRequiredGovernanceDecisionsAccepted >= overallV700.medianRequiredGovernanceDecisionsAccepted;
  const acceptanceRateImprovedOrEqual = overallV800.acceptanceRate >= overallV700.acceptanceRate;

  const overallPassed =
    all20MatchedTrialsCountedOnce &&
    nonAcceptedOutcomesPreservedVisible &&
    unplannedRescueMedianHalved &&
    requiredGovernanceDecisionsPreserved &&
    acceptanceRateImprovedOrEqual;

  return {
    schemaVersion: V8_MATCHED_TRIALS_SCHEMA_VERSION,
    suiteId: fixture.suiteId,
    fixtureSha256,
    evidenceClass: 'deterministic_ci_fixture',
    noLiveProviderOrOwnerHardwareSubstitution: true,
    noFinalTestSetTuning: true,
    totalMatchedTrials: snapshot.length,
    trials: snapshot,
    metricBasis: 'fixture_outcome_and_limits_only',
    overall: {
      v700Baseline: overallV700,
      v800Candidate: overallV800,
    },
    cohorts,
    breakdowns,
    gates: {
      all20MatchedTrialsCountedOnce,
      nonAcceptedOutcomesPreservedVisible,
      unplannedRescueMedianHalved,
      requiredGovernanceDecisionsPreserved,
      acceptanceRateImprovedOrEqual,
      overallPassed,
    },
  };
}
