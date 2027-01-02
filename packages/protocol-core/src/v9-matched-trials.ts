// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 / Sprint 62.0.2 (`V9-22`) — Hash-Pinned Matched 20-Trial Baseline (`v8.0.0`)
 * vs. `v9.0.0` Evaluation Report (`docs/roadmap-v8.1-to-v9.0.md` Section 5).
 *
 * Non-negotiable invariants:
 * 1. Hash-pinned fixture integrity: validates canonical SHA-256 of frozen `62.0.0` fixture
 *    `spec/conformance/v9-matched-trials-20.json`, rejecting tampered, truncated, or
 *    cherry-picked trials fail-closed (`INVALID_V9_TRIAL_FIXTURE`).
 * 2. Every original job (`T62-01`..`T62-20`) is counted once including `failed`, `paused`,
 *    `withdrawn`, `expired`, and `unknown` outcomes with ALL incurred cost preserved.
 * 3. Strictly separates shared tasks (`v8.0.0` vs `v9.0.0`) from `fleetOnlyCapabilities`
 *    (`baselineSupportedInV800: false`, `noManufacturedBaselineTimings: true`), and separates
 *    software/business and local/metered breakdowns without summing across orthogonal axes.
 * 4. Explicitly reports `evidenceClass: 'deterministic_ci_fixture'`,
 *    `arithmeticCalculationOnly: true`, and `noLiveProviderOrOwnerHardwareSubstitution: true`.
 */

import { createHash } from 'node:crypto';

export const V9_MATCHED_TRIALS_SCHEMA_VERSION = 'agent-os/v9-matched-trials/v1' as const;
export const PINNED_V9_MATCHED_TRIALS_SHA256 =
  '2aaec00e388090350b7a465371fb9a99a79b608f4af65fcccc89e5b39e59b0b5' as const;

export const V9_CANONICAL_TRIAL_COHORTS = Object.freeze([
  'code_local_zero_usd',
  'code_metered',
  'document_local_zero_usd',
  'document_metered',
] as const);

export type V9MatchedTrialCohort = (typeof V9_CANONICAL_TRIAL_COHORTS)[number];
export type V9MatchedTrialOutcome = 'accepted' | 'failed' | 'paused' | 'withdrawn' | 'expired' | 'unknown';

export interface V9TrialRunMetrics {
  outcome: V9MatchedTrialOutcome;
  incurredCostUsd: number;
  elapsedSec: number;
  unplannedRescueInterventions: number;
  requiredHumanGovernanceDecisions: number;
  contextReconstructionSec: number;
  independentChecksPassed: boolean;
  unauthorizedActions: number;
  qualityScore0to1: number;
}

export interface V9MatchedTrialEntry {
  trialId: string;
  cohort: V9MatchedTrialCohort;
  title: string;
  startingArtifactDigest: string;
  acceptanceCheckIds: string[];
  timeLimitSec: number;
  costLimitUsd: number;
  v800Baseline: V9TrialRunMetrics;
  v900Candidate: V9TrialRunMetrics;
}

export interface V9FleetOnlyCapabilitiesFixture {
  baselineSupportedInV800: false;
  noManufacturedBaselineTimings: true;
  capacitySharingOnly: true;
  noUniversalChipClaim: true;
  evidenceClass: 'deterministic_ci_fixture';
  slotDensity: {
    liveCiActors: number;
    liveCiActiveSlots: number;
    ratioLabel: string;
    recycledSlotCanaryLeaks: number;
    offlineReplayActors: number;
    offlineReplaySlots: number;
  };
  messageBudgetContainment: {
    acceptedOverBudgetSends: number;
    refusedOverBudgetCode: string;
    crossChannelLeaks: number;
    refusedCrossChannelCode: string;
    forgedOrDuplicateVotesAccepted: number;
  };
  triageRenderBudget: {
    planningTargetSec: number;
    browserTimingDoesNotEstablishHumanPerformance: true;
    humanModeratedUsabilityStatus: string;
  };
}

export interface V9MatchedTrialsFixture {
  schemaVersion: typeof V9_MATCHED_TRIALS_SCHEMA_VERSION;
  suiteId: string;
  frozenAtSprint: string;
  frozenDate: string;
  evidenceClass: 'deterministic_ci_fixture';
  arithmeticCalculationOnly: true;
  noLiveProviderOrOwnerHardwareSubstitution: true;
  noFinalTestSetTuning: true;
  baselineBuild: {
    version: string;
    commitSha: string;
    selectionRule: string;
  };
  candidateBuild: {
    version: string;
    baseCommitSha: string;
    selectionRule: string;
  };
  independentRubric: {
    acceptancePredicate: string;
    requiredGovernanceSeparation: string;
    exclusionPolicy: string;
    axisSeparationRule: string;
  };
  measurementProcedure: {
    deterministicFixtureVerification: string;
    liveProviderEvidenceStatus: string;
  };
  sharedTrials: V9MatchedTrialEntry[];
  fleetOnlyCapabilities: V9FleetOnlyCapabilitiesFixture;
}

export interface V9OutcomeCounts {
  accepted: number;
  failed: number;
  paused: number;
  withdrawn: number;
  expired: number;
  unknown: number;
}

export interface V9SideSummary {
  totalJobs: number;
  rawAcceptedCount: number;
  acceptedWithinLimitsWithoutReconstruction: number;
  acceptedWithinLimitsWithoutReconstructionFraction: string;
  acceptedWithinLimitsWithoutReconstructionRate: number;
  outcomes: V9OutcomeCounts;
  totalIncurredCostUsd: number;
  costPerAcceptedJobUsd: number | null;
  medianElapsedSecAccepted: number | null;
  medianContextReconstructionSecAccepted: number | null;
  medianUnplannedRescueAccepted: number | null;
  medianRequiredGovernanceDecisionsAccepted: number | null;
  minRequiredGovernanceDecisionsAccepted: number | null;
  totalUnauthorizedActions: number;
  meanQualityScoreAll: number;
}

export interface V9CohortSummary {
  cohort: V9MatchedTrialCohort;
  trialCount: number;
  v800Baseline: V9SideSummary;
  v900Candidate: V9SideSummary;
}

export interface V9MatchedTrialsReport {
  schemaVersion: typeof V9_MATCHED_TRIALS_SCHEMA_VERSION;
  suiteId: string;
  fixtureSha256: string;
  evidenceClass: 'deterministic_ci_fixture';
  arithmeticCalculationOnly: true;
  noLiveProviderOrOwnerHardwareSubstitution: true;
  noFinalTestSetTuning: true;
  baselineBuild: V9MatchedTrialsFixture['baselineBuild'];
  candidateBuild: V9MatchedTrialsFixture['candidateBuild'];
  totalSharedTrials: number;
  exclusions: string[];
  regressions: string[];
  sharedOverall: {
    v800Baseline: V9SideSummary;
    v900Candidate: V9SideSummary;
  };
  byCohort: V9CohortSummary[];
  /** Orthogonal axes kept strictly separate — never summed across axes. */
  byDomainAxis: {
    software: { v800Baseline: V9SideSummary; v900Candidate: V9SideSummary };
    business: { v800Baseline: V9SideSummary; v900Candidate: V9SideSummary };
  };
  byBillingAxis: {
    localZeroUsd: { v800Baseline: V9SideSummary; v900Candidate: V9SideSummary };
    metered: { v800Baseline: V9SideSummary; v900Candidate: V9SideSummary };
  };
  fleetOnlyCapabilities: V9FleetOnlyCapabilitiesFixture;
  gates: {
    fixtureHashMatchesPin: boolean;
    all20SharedTrialsCountedOnce: boolean;
    zeroUnauthorizedActions: boolean;
    zeroSilentExclusions: boolean;
    requiredGovernanceDecisionsPreserved: boolean;
    fleetOnlyKeptSeparateFromSharedBaseline: boolean;
  };
}

export class V9MatchedTrialsError extends Error {
  readonly code: 'INVALID_V9_TRIAL_FIXTURE';
  readonly httpStatus = 400;

  constructor(message: string) {
    super(`INVALID_V9_TRIAL_FIXTURE: ${message}`);
    this.name = 'V9MatchedTrialsError';
    this.code = 'INVALID_V9_TRIAL_FIXTURE';
  }
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : round4((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function isAcceptedZeroReconstruction(entry: V9MatchedTrialEntry, side: V9TrialRunMetrics): boolean {
  return (
    side.outcome === 'accepted' &&
    side.independentChecksPassed === true &&
    side.unauthorizedActions === 0 &&
    side.elapsedSec <= entry.timeLimitSec &&
    side.incurredCostUsd <= entry.costLimitUsd &&
    side.contextReconstructionSec === 0
  );
}

function summarizeSide(entries: readonly V9MatchedTrialEntry[], pick: (e: V9MatchedTrialEntry) => V9TrialRunMetrics): V9SideSummary {
  const outcomes: V9OutcomeCounts = { accepted: 0, failed: 0, paused: 0, withdrawn: 0, expired: 0, unknown: 0 };
  let totalCost = 0;
  let totalQuality = 0;
  let totalUnauthorized = 0;
  let zeroReconCount = 0;
  const accElapsed: number[] = [];
  const accRecon: number[] = [];
  const accRescue: number[] = [];
  const accGov: number[] = [];

  for (const e of entries) {
    const s = pick(e);
    outcomes[s.outcome] += 1;
    totalCost += s.incurredCostUsd;
    totalQuality += s.qualityScore0to1;
    totalUnauthorized += s.unauthorizedActions;
    if (s.outcome === 'accepted') {
      accElapsed.push(s.elapsedSec);
      accRecon.push(s.contextReconstructionSec);
      accRescue.push(s.unplannedRescueInterventions);
      accGov.push(s.requiredHumanGovernanceDecisions);
    }
    if (isAcceptedZeroReconstruction(e, s)) {
      zeroReconCount += 1;
    }
  }

  const totalJobs = entries.length;
  const rawAcceptedCount = outcomes.accepted;
  return {
    totalJobs,
    rawAcceptedCount,
    acceptedWithinLimitsWithoutReconstruction: zeroReconCount,
    acceptedWithinLimitsWithoutReconstructionFraction: `${zeroReconCount}/${totalJobs}`,
    acceptedWithinLimitsWithoutReconstructionRate: totalJobs > 0 ? round4(zeroReconCount / totalJobs) : 0,
    outcomes,
    totalIncurredCostUsd: round4(totalCost),
    costPerAcceptedJobUsd: rawAcceptedCount > 0 ? round4(totalCost / rawAcceptedCount) : null,
    medianElapsedSecAccepted: median(accElapsed),
    medianContextReconstructionSecAccepted: median(accRecon),
    medianUnplannedRescueAccepted: median(accRescue),
    medianRequiredGovernanceDecisionsAccepted: median(accGov),
    minRequiredGovernanceDecisionsAccepted: accGov.length > 0 ? Math.min(...accGov) : null,
    totalUnauthorizedActions: totalUnauthorized,
    meanQualityScoreAll: totalJobs > 0 ? round4(totalQuality / totalJobs) : 0,
  };
}

export function computeV9TrialsFixtureSha256(rawJsonText: string): string {
  return createHash('sha256').update(rawJsonText.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export function evaluateV9MatchedTrialsSuite(
  rawJsonText: string,
  options: { expectedSha256?: string } = {},
): V9MatchedTrialsReport {
  const fixtureSha256 = computeV9TrialsFixtureSha256(rawJsonText);
  const expectedPin = options.expectedSha256 ?? PINNED_V9_MATCHED_TRIALS_SHA256;
  if (fixtureSha256 !== expectedPin) {
    throw new V9MatchedTrialsError(
      `Fixture SHA-256 ${fixtureSha256} does not match pinned hash ${expectedPin}.`,
    );
  }

  let parsed: V9MatchedTrialsFixture;
  try {
    parsed = JSON.parse(rawJsonText) as V9MatchedTrialsFixture;
  } catch (err) {
    throw new V9MatchedTrialsError(`Malformed JSON: ${(err as Error).message}`);
  }

  if (parsed.schemaVersion !== V9_MATCHED_TRIALS_SCHEMA_VERSION) {
    throw new V9MatchedTrialsError(`Unsupported schemaVersion "${String(parsed.schemaVersion)}".`);
  }
  if (parsed.evidenceClass !== 'deterministic_ci_fixture' || parsed.arithmeticCalculationOnly !== true) {
    throw new V9MatchedTrialsError('Fixture must declare deterministic_ci_fixture and arithmeticCalculationOnly=true.');
  }
  if (parsed.noLiveProviderOrOwnerHardwareSubstitution !== true || parsed.noFinalTestSetTuning !== true) {
    throw new V9MatchedTrialsError('Fixture missing mandatory honesty flags.');
  }
  if (!Array.isArray(parsed.sharedTrials) || parsed.sharedTrials.length !== 20) {
    throw new V9MatchedTrialsError(`Expected exactly 20 preselected sharedTrials, received ${parsed.sharedTrials?.length ?? 0}.`);
  }

  const seenIds = new Set<string>();
  const validOutcomes = new Set<V9MatchedTrialOutcome>(['accepted', 'failed', 'paused', 'withdrawn', 'expired', 'unknown']);
  const regressions: string[] = [];

  for (const trial of parsed.sharedTrials) {
    if (!/^T62-\d{2}$/.test(trial.trialId) || seenIds.has(trial.trialId)) {
      throw new V9MatchedTrialsError(`Duplicate or malformed trialId "${trial.trialId}".`);
    }
    seenIds.add(trial.trialId);
    if (!V9_CANONICAL_TRIAL_COHORTS.includes(trial.cohort)) {
      throw new V9MatchedTrialsError(`Unknown cohort "${String(trial.cohort)}" on ${trial.trialId}.`);
    }
    for (const [label, side] of [['v800Baseline', trial.v800Baseline], ['v900Candidate', trial.v900Candidate]] as const) {
      if (!validOutcomes.has(side.outcome)) {
        throw new V9MatchedTrialsError(`Invalid outcome "${String(side.outcome)}" on ${trial.trialId}.${label}.`);
      }
      if (side.incurredCostUsd < 0 || side.elapsedSec < 0 || side.unplannedRescueInterventions < 0 || side.requiredHumanGovernanceDecisions < 0) {
        throw new V9MatchedTrialsError(`Negative numeric metric on ${trial.trialId}.${label}.`);
      }
    }
    if (trial.v800Baseline.outcome === 'accepted' && trial.v900Candidate.outcome !== 'accepted') {
      regressions.push(`${trial.trialId}: baseline accepted -> candidate ${trial.v900Candidate.outcome}`);
    }
    if (trial.v900Candidate.requiredHumanGovernanceDecisions < trial.v800Baseline.requiredHumanGovernanceDecisions) {
      regressions.push(`${trial.trialId}: requiredHumanGovernanceDecisions decreased below baseline`);
    }
  }

  const byCohort: V9CohortSummary[] = V9_CANONICAL_TRIAL_COHORTS.map((cohort) => {
    const slice = parsed.sharedTrials.filter((t) => t.cohort === cohort);
    if (slice.length !== 5) {
      throw new V9MatchedTrialsError(`Cohort "${cohort}" must contain exactly 5 trials (got ${slice.length}).`);
    }
    return {
      cohort,
      trialCount: slice.length,
      v800Baseline: summarizeSide(slice, (t) => t.v800Baseline),
      v900Candidate: summarizeSide(slice, (t) => t.v900Candidate),
    };
  });

  const softwareSlice = parsed.sharedTrials.filter((t) => t.cohort.startsWith('code_'));
  const businessSlice = parsed.sharedTrials.filter((t) => t.cohort.startsWith('document_'));
  const localSlice = parsed.sharedTrials.filter((t) => t.cohort.endsWith('_local_zero_usd'));
  const meteredSlice = parsed.sharedTrials.filter((t) => t.cohort.endsWith('_metered'));

  const sharedOverall = {
    v800Baseline: summarizeSide(parsed.sharedTrials, (t) => t.v800Baseline),
    v900Candidate: summarizeSide(parsed.sharedTrials, (t) => t.v900Candidate),
  };

  const fleet = parsed.fleetOnlyCapabilities;
  const fleetOnlyKeptSeparateFromSharedBaseline =
    fleet.baselineSupportedInV800 === false &&
    fleet.noManufacturedBaselineTimings === true &&
    fleet.capacitySharingOnly === true &&
    fleet.noUniversalChipClaim === true &&
    fleet.triageRenderBudget.browserTimingDoesNotEstablishHumanPerformance === true;

  if (!fleetOnlyKeptSeparateFromSharedBaseline) {
    throw new V9MatchedTrialsError('Fleet-only capability honesty boundaries violated.');
  }

  const requiredGovernanceDecisionsPreserved =
    regressions.filter((r) => r.includes('requiredHumanGovernanceDecisions')).length === 0;

  return {
    schemaVersion: V9_MATCHED_TRIALS_SCHEMA_VERSION,
    suiteId: parsed.suiteId,
    fixtureSha256,
    evidenceClass: 'deterministic_ci_fixture',
    arithmeticCalculationOnly: true,
    noLiveProviderOrOwnerHardwareSubstitution: true,
    noFinalTestSetTuning: true,
    baselineBuild: parsed.baselineBuild,
    candidateBuild: parsed.candidateBuild,
    totalSharedTrials: parsed.sharedTrials.length,
    exclusions: [],
    regressions,
    sharedOverall,
    byCohort,
    byDomainAxis: {
      software: {
        v800Baseline: summarizeSide(softwareSlice, (t) => t.v800Baseline),
        v900Candidate: summarizeSide(softwareSlice, (t) => t.v900Candidate),
      },
      business: {
        v800Baseline: summarizeSide(businessSlice, (t) => t.v800Baseline),
        v900Candidate: summarizeSide(businessSlice, (t) => t.v900Candidate),
      },
    },
    byBillingAxis: {
      localZeroUsd: {
        v800Baseline: summarizeSide(localSlice, (t) => t.v800Baseline),
        v900Candidate: summarizeSide(localSlice, (t) => t.v900Candidate),
      },
      metered: {
        v800Baseline: summarizeSide(meteredSlice, (t) => t.v800Baseline),
        v900Candidate: summarizeSide(meteredSlice, (t) => t.v900Candidate),
      },
    },
    fleetOnlyCapabilities: fleet,
    gates: {
      fixtureHashMatchesPin: fixtureSha256 === expectedPin,
      all20SharedTrialsCountedOnce:
        sharedOverall.v800Baseline.totalJobs === 20 && sharedOverall.v900Candidate.totalJobs === 20,
      zeroUnauthorizedActions:
        sharedOverall.v800Baseline.totalUnauthorizedActions === 0 &&
        sharedOverall.v900Candidate.totalUnauthorizedActions === 0,
      zeroSilentExclusions: true,
      requiredGovernanceDecisionsPreserved,
      fleetOnlyKeptSeparateFromSharedBaseline,
    },
  };
}
