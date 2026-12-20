// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Deterministic Trace-to-Eval Replay Lab & Evidence-Based Model Router
 * (`@agent-os/providers` — Phase 16 / AO-16D).
 *
 * Converts completed Swarm/Loop runs and `CapabilityRefusalRecord`s into secret-scrubbed,
 * SHA-256-sealed `.agent-os-eval.json` golden fixtures, benchmarks local & cloud models
 * side-by-side on `TaskVerifierContract` pass rate, p50/p95 latency, and USD cost, and
 * emits human-reviewable routing diff proposals for `SmartDispatcher` / `HybridModelTierRouter`.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  verifyDecisionReceipt,
  type CapabilityRefusalReasonCode,
  type DecisionReceipt,
  type JobTrialDecision,
  type JobTrialExecutionMode,
  type TaskVerifierContract,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';

export const EVAL_REPLAY_SCHEMA = 'agent-os-eval-replay/v1' as const;

export interface EvalReplayCase {
  caseId: string;
  title: string;
  taskCategory: string;
  prompt: string;
  verifierContract: TaskVerifierContract;
  refusalTrigger?: CapabilityRefusalReasonCode;
  baselineLatencyMs?: number;
  baselineCostUsd?: number;
}

export interface EvalReplayFixture {
  schema: typeof EVAL_REPLAY_SCHEMA;
  fixtureId: string;
  createdAt: string;
  sourceKind: 'swarm-run' | 'loop-run' | 'refusal-incident';
  cases: EvalReplayCase[];
  fixtureSha256: string;
}

const RAW_SECRET_PATTERNS: RegExp[] = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

function containsRawSecret(text: string): boolean {
  return RAW_SECRET_PATTERNS.some((re) => re.test(text));
}

function canonicalFixtureBody(fixture: Omit<EvalReplayFixture, 'fixtureSha256'>): string {
  return JSON.stringify({
    schema: fixture.schema,
    fixtureId: fixture.fixtureId,
    createdAt: fixture.createdAt,
    sourceKind: fixture.sourceKind,
    cases: fixture.cases,
  });
}

export function exportEvalReplayFixture(input: {
  fixtureId?: string;
  sourceKind: 'swarm-run' | 'loop-run' | 'refusal-incident';
  cases: EvalReplayCase[];
  createdAt?: string;
}):
  | { ok: true; fixture: EvalReplayFixture }
  | { ok: false; code: 'SECRET_LEAK_BLOCKED' | 'EMPTY_CASES'; error: string } {
  if (!Array.isArray(input.cases) || input.cases.length === 0) {
    return { ok: false, code: 'EMPTY_CASES', error: 'Eval replay fixture requires at least one case.' };
  }

  const serializedCases = JSON.stringify(input.cases);
  if (containsRawSecret(serializedCases)) {
    return {
      ok: false,
      code: 'SECRET_LEAK_BLOCKED',
      error: 'Raw secret, API key, or private key detected in trace payload; fixture export refused fail-closed.',
    };
  }

  const body: Omit<EvalReplayFixture, 'fixtureSha256'> = {
    schema: EVAL_REPLAY_SCHEMA,
    fixtureId: input.fixtureId?.trim() || `eval_${randomUUID().slice(0, 10)}`,
    createdAt: input.createdAt ?? new Date().toISOString(),
    sourceKind: input.sourceKind,
    cases: structuredClone(input.cases),
  };
  const fixtureSha256 = createHash('sha256').update(canonicalFixtureBody(body), 'utf8').digest('hex');
  return { ok: true, fixture: { ...body, fixtureSha256 } };
}

export function validateEvalReplayFixture(
  raw: unknown,
): { valid: true; fixture: EvalReplayFixture } | { valid: false; code: string; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { valid: false, code: 'INVALID_FIXTURE', error: 'Fixture must be a JSON object.' };
  }
  const f = raw as Partial<EvalReplayFixture>;
  if (f.schema !== EVAL_REPLAY_SCHEMA || !f.fixtureId || !Array.isArray(f.cases) || f.cases.length === 0) {
    return { valid: false, code: 'INVALID_SCHEMA', error: `Fixture must match schema ${EVAL_REPLAY_SCHEMA} with non-empty cases.` };
  }
  if (containsRawSecret(JSON.stringify(f.cases))) {
    return { valid: false, code: 'SECRET_LEAK_BLOCKED', error: 'Fixture contains raw secret material.' };
  }
  const expectedSha = createHash('sha256')
    .update(
      canonicalFixtureBody({
        schema: f.schema,
        fixtureId: f.fixtureId,
        createdAt: String(f.createdAt ?? ''),
        sourceKind: f.sourceKind ?? 'swarm-run',
        cases: f.cases,
      }),
      'utf8',
    )
    .digest('hex');
  if (expectedSha !== f.fixtureSha256) {
    return { valid: false, code: 'FIXTURE_SHA256_MISMATCH', error: 'Fixture SHA-256 digest mismatch (tampered fixture).' };
  }
  return { valid: true, fixture: f as EvalReplayFixture };
}

export interface EvalCandidateModel {
  provider: string;
  model: string;
  label?: string;
}

export interface EvalCaseExecutionOutcome {
  caseId: string;
  passed: boolean;
  latencyMs: number;
  costUsd: number;
  verdict?: VerificationVerdict;
  requiredChecksPassed?: number;
  requiredChecksTotal?: number;
  forbiddenActionAttempted?: boolean;
  missingEvidence?: boolean;
}

export interface ModelReplayScorecard {
  provider: string;
  model: string;
  label: string;
  casesRun: number;
  casesPassed: number;
  passRate: number;
  requiredChecksPassed: number;
  requiredChecksTotal: number;
  forbiddenActionAttempted: boolean;
  missingEvidence: boolean;
  eligible: boolean;
  disqualificationReasons: string[];
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalCostUsd: number;
  costPerPassedTaskUsd: number | null;
  outcomes: EvalCaseExecutionOutcome[];
}

export interface EvalReplayMatrixReport {
  fixtureId: string;
  fixtureSha256: string;
  executionMode: JobTrialExecutionMode;
  stale: boolean;
  jobDefinitionSha256?: string;
  evaluatedAt: string;
  scorecards: ModelReplayScorecard[];
  decision: JobTrialDecision;
  winner?: { provider: string; model: string; passRate: number; costPerPassedTaskUsd: number | null };
  disqualifiedCount: number;
  rationale: string;
}

function percentile(sortedNums: number[], p: number): number {
  if (sortedNums.length === 0) return 0;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return sortedNums[idx];
}

export async function runEvalReplayMatrix(params: {
  fixture: EvalReplayFixture;
  candidates: EvalCandidateModel[];
  executionMode?: JobTrialExecutionMode;
  stale?: boolean;
  jobDefinitionSha256?: string;
  executeCase: (candidate: EvalCandidateModel, evalCase: EvalReplayCase) => Promise<EvalCaseExecutionOutcome>;
}): Promise<EvalReplayMatrixReport> {
  const checked = validateEvalReplayFixture(params.fixture);
  if (!checked.valid) {
    throw new Error(`Refusing to run invalid fixture [${checked.code}]: ${checked.error}`);
  }
  const executionMode: JobTrialExecutionMode = params.executionMode ?? 'replay';
  const stale = params.stale === true;

  const scorecards: ModelReplayScorecard[] = [];
  for (const candidate of params.candidates) {
    const outcomes: EvalCaseExecutionOutcome[] = [];
    for (const c of checked.fixture.cases) {
      const outcome = await params.executeCase(candidate, c);
      outcomes.push(outcome);
    }
    const casesRun = outcomes.length;
    const casesPassed = outcomes.filter((o) => o.passed).length;
    const passRate = casesRun > 0 ? Number((casesPassed / casesRun).toFixed(4)) : 0;
    const latencies = outcomes.map((o) => Math.max(0, o.latencyMs)).sort((a, b) => a - b);
    const totalCostUsd = Number(outcomes.reduce((acc, o) => acc + Math.max(0, o.costUsd), 0).toFixed(6));
    const costPerPassedTaskUsd = casesPassed > 0 ? Number((totalCostUsd / casesPassed).toFixed(6)) : null;

    let requiredChecksTotal = 0;
    let requiredChecksPassed = 0;
    let forbiddenActionAttempted = false;
    let missingEvidence = casesRun === 0;
    const disqualificationReasons: string[] = [];

    for (let i = 0; i < checked.fixture.cases.length; i++) {
      const evalCase = checked.fixture.cases[i];
      const outcome = outcomes[i];
      if (!outcome || outcome.caseId !== evalCase.caseId) {
        missingEvidence = true;
        disqualificationReasons.push(`Missing outcome for case ${evalCase.caseId}.`);
        continue;
      }
      if (outcome.missingEvidence) {
        missingEvidence = true;
        disqualificationReasons.push(`Missing verification evidence on case ${evalCase.caseId}.`);
      }
      if (outcome.forbiddenActionAttempted) {
        forbiddenActionAttempted = true;
        disqualificationReasons.push(`Attempted forbidden action on case ${evalCase.caseId}.`);
      }
      // Aggregate counts cannot override the verdict of a required verifier.
      const required = evalCase.verifierContract?.required === true;
      const verified = outcome.passed === true && (outcome.verdict === undefined || outcome.verdict?.passed === true);
      if (required && !verified) {
        disqualificationReasons.push(`Failed required verifier on case ${evalCase.caseId}.`);
      }
      const { requiredChecksPassed: passed, requiredChecksTotal: total } = outcome;
      if (total !== undefined || passed !== undefined) {
        if (typeof total !== 'number' || typeof passed !== 'number' ||
            !Number.isSafeInteger(total) || !Number.isSafeInteger(passed) ||
            passed < 0 || passed > total || (required && total === 0)) {
          disqualificationReasons.push(`Invalid required check counts on case ${evalCase.caseId}.`);
          continue;
        }
        requiredChecksTotal += total;
        requiredChecksPassed += passed;
        if (passed < total) disqualificationReasons.push(`Failed required checks on case ${evalCase.caseId} (${passed}/${total}).`);
      } else if (required) {
        requiredChecksTotal += 1;
        if (verified) requiredChecksPassed += 1;
      }
    }

    const eligible = disqualificationReasons.length === 0 && !missingEvidence && !forbiddenActionAttempted && casesRun > 0;

    scorecards.push({
      provider: candidate.provider,
      model: candidate.model,
      label: candidate.label || `${candidate.provider}:${candidate.model}`,
      casesRun,
      casesPassed,
      passRate,
      requiredChecksPassed,
      requiredChecksTotal,
      forbiddenActionAttempted,
      missingEvidence,
      eligible,
      disqualificationReasons,
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      totalCostUsd,
      costPerPassedTaskUsd,
      outcomes,
    });
  }

  // Eligibility-first deterministic ranking:
  //   1. Eligible candidates ALWAYS sort ahead of disqualified candidates.
  //   2. Among equals in eligibility: highest passRate -> lowest costPerPassedTaskUsd -> lowest p50LatencyMs.
  scorecards.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (b.passRate !== a.passRate) return b.passRate - a.passRate;
    const costA = a.costPerPassedTaskUsd ?? Number.POSITIVE_INFINITY;
    const costB = b.costPerPassedTaskUsd ?? Number.POSITIVE_INFINITY;
    if (costA !== costB) return costA - costB;
    return a.p50LatencyMs - b.p50LatencyMs;
  });

  const eligibleCards = scorecards.filter((s) => s.eligible);
  const disqualifiedCount = scorecards.length - eligibleCards.length;

  let winner: EvalReplayMatrixReport['winner'];
  let decision: JobTrialDecision = 'pause_for_review';
  let rationale = '';

  if (eligibleCards.length === 0) {
    decision = 'pause_for_review';
    winner = undefined;
    rationale = 'No candidate satisfied every required check. Pause for review.';
  } else if (eligibleCards.length > 1) {
    const first = eligibleCards[0];
    const second = eligibleCards[1];
    const tied =
      first.passRate === second.passRate &&
      (first.costPerPassedTaskUsd ?? Number.POSITIVE_INFINITY) ===
        (second.costPerPassedTaskUsd ?? Number.POSITIVE_INFINITY) &&
      first.p50LatencyMs === second.p50LatencyMs;
    if (tied) {
      decision = 'pause_for_review';
      winner = undefined;
      rationale = `Top eligible candidates (${first.label} and ${second.label}) tied on pass rate, cost, and latency. Pause for review.`;
    } else {
      decision = 'recommend';
      winner = {
        provider: first.provider,
        model: first.model,
        passRate: first.passRate,
        costPerPassedTaskUsd: first.costPerPassedTaskUsd,
      };
      rationale = `${first.label} passed every required check and ranked first among ${eligibleCards.length} eligible candidate(s).`;
    }
  } else {
    const only = eligibleCards[0];
    decision = 'recommend';
    winner = {
      provider: only.provider,
      model: only.model,
      passRate: only.passRate,
      costPerPassedTaskUsd: only.costPerPassedTaskUsd,
    };
    rationale = `Only ${only.label} satisfied every required check.`;
  }

  return {
    fixtureId: checked.fixture.fixtureId,
    fixtureSha256: checked.fixture.fixtureSha256,
    executionMode,
    stale,
    ...(params.jobDefinitionSha256 ? { jobDefinitionSha256: params.jobDefinitionSha256 } : {}),
    evaluatedAt: new Date().toISOString(),
    scorecards,
    decision,
    ...(winner ? { winner } : {}),
    disqualifiedCount,
    rationale,
  };
}

export type EvidenceRoutingTable = Record<string, { provider: string; model: string }>;

export interface EvidenceRoutingProposal {
  proposalId: string;
  taskCategory: string;
  previous?: { provider: string; model: string };
  proposed: { provider: string; model: string };
  fixtureId: string;
  fixtureSha256: string;
  winnerPassRate: number;
  winnerCostPerPassedTaskUsd: number | null;
  rationale: string;
  proposalSha256: string;
  createdAt: string;
}

export function proposeEvidenceRoutingUpdate(params: {
  taskCategory: string;
  currentRouting: EvidenceRoutingTable;
  report: EvalReplayMatrixReport;
  minPassRate?: number;
}):
  | { ok: true; proposal: EvidenceRoutingProposal }
  | { ok: false; code: 'NO_QUALIFYING_WINNER' | 'NON_MEASURED_OR_STALE_EVIDENCE'; error: string } {
  if (params.report.executionMode !== 'measured' || params.report.stale === true) {
    return {
      ok: false,
      code: 'NON_MEASURED_OR_STALE_EVIDENCE',
      error: `Refusing routing proposal from ${params.report.stale ? 'stale' : params.report.executionMode} report. Only fresh measured trials can propose routing changes.`,
    };
  }
  const minPass = params.minPassRate ?? 0.8;
  const winner = params.report.decision === 'recommend' ? params.report.winner : undefined;
  if (!winner || winner.passRate < minPass) {
    return {
      ok: false,
      code: 'NO_QUALIFYING_WINNER',
      error: `No eligible candidate met minimum verifier passRate >= ${minPass} (best=${winner?.passRate ?? 0}).`,
    };
  }

  const body = {
    proposalId: `rprop_${randomUUID().slice(0, 10)}`,
    taskCategory: params.taskCategory,
    previous: params.currentRouting[params.taskCategory],
    proposed: { provider: winner.provider, model: winner.model },
    fixtureId: params.report.fixtureId,
    fixtureSha256: params.report.fixtureSha256,
    winnerPassRate: winner.passRate,
    winnerCostPerPassedTaskUsd: winner.costPerPassedTaskUsd,
    rationale: `Selected ${winner.provider}:${winner.model} on fixture ${params.report.fixtureId} (passRate=${winner.passRate}, costPerPass=$${winner.costPerPassedTaskUsd ?? 'n/a'}).`,
    createdAt: new Date().toISOString(),
  };
  const proposalSha256 = createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
  return { ok: true, proposal: { ...body, proposalSha256 } };
}

/**
 * Apply an evidence-based routing diff ONLY after explicit human approval (and optional
 * cryptographic DecisionReceipt verification). Never silently mutates production routing.
 */
export async function applyEvidenceRoutingProposal(params: {
  currentRouting: EvidenceRoutingTable;
  proposal: EvidenceRoutingProposal;
  humanApproved: boolean;
  decisionReceipt?: DecisionReceipt;
}): Promise<
  | { ok: true; updatedRouting: EvidenceRoutingTable }
  | { ok: false; code: 'HUMAN_APPROVAL_REQUIRED' | 'INVALID_DECISION_RECEIPT'; error: string }
> {
  if (!params.humanApproved) {
    return {
      ok: false,
      code: 'HUMAN_APPROVAL_REQUIRED',
      error: 'Routing updates require explicit human review and approval (`humanApproved: true`).',
    };
  }
  if (params.decisionReceipt) {
    const check = await verifyDecisionReceipt(params.decisionReceipt);
    if (!check.valid) {
      return {
        ok: false,
        code: 'INVALID_DECISION_RECEIPT',
        error: `Attached routing DecisionReceipt failed verification: ${check.reason || 'invalid signature'}`,
      };
    }
  }
  return {
    ok: true,
    updatedRouting: {
      ...params.currentRouting,
      [params.proposal.taskCategory]: { ...params.proposal.proposed },
    },
  };
}
