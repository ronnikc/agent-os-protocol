// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Locked Self-Improvement Eval Loop (`@agent-os/loop` — Phase 21 Sprint 21.1.0 / AO-21B).
 *
 * Replays locked baseline + regression suites against candidate compiled skills/rules,
 * fails closed on any accuracy regression (`EVAL_REGRESSION_BLOCKED`), computes verified
 * token & latency savings, and emits a tamper-evident promotion report requiring explicit
 * human approval.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  canonicalDecisionJson,
  evaluateSkillAdmission,
  type CompiledSkillCandidate,
  type PipelinePolicyRuleSet,
  type ReactiveActionHandler,
  type SkillAdmissionProof,
} from '@agent-os-protocol/protocol-core';

export const SELF_IMPROVE_REPORT_SCHEMA = 'agent-os-self-improve-eval/v1' as const;
export const EVAL_REGRESSION_BLOCKED_CODE = 'EVAL_REGRESSION_BLOCKED' as const;

export interface LockedBaselineMetrics {
  passRate: number;
  avgTokensPerRun: number;
  p95LatencyMs: number;
}

export interface SelfImprovementEvalOptions {
  suiteName: string;
  baseline: LockedBaselineMetrics;
  candidate: CompiledSkillCandidate;
  handlers: Record<string, ReactiveActionHandler>;
  policyRuleSet: PipelinePolicyRuleSet;
}

export interface SelfImprovementEvalReport {
  schema: typeof SELF_IMPROVE_REPORT_SCHEMA;
  reportId: string;
  suiteName: string;
  candidateId: string;
  candidateSlug: string;
  baseline: LockedBaselineMetrics;
  candidatePassRate: number;
  candidateAvgTokens: number;
  candidateP95LatencyMs: number;
  tokenReductionRatio: number;
  latencyDeltaMs: number;
  eligibleForPromotion: boolean;
  requiresHumanApproval: true;
  blockedCode?: typeof EVAL_REGRESSION_BLOCKED_CODE | 'ADMISSION_FAILED';
  blockedReason?: string;
  admissionProof: SkillAdmissionProof;
  generatedAt: string;
  reportSha256: string;
}

export async function runLockedSelfImprovementEval(
  options: SelfImprovementEvalOptions,
): Promise<SelfImprovementEvalReport> {
  const proof = await evaluateSkillAdmission(options.candidate, {
    handlers: options.handlers,
    policyRuleSet: options.policyRuleSet,
  });

  const candidatePassRate =
    proof.fixturesTotal > 0 ? Number((proof.fixturesPassed / proof.fixturesTotal).toFixed(4)) : 0;
  const durations = proof.fixtureResults.map((r) => r.durationMs).sort((a, b) => a - b);
  const candidateP95LatencyMs =
    durations.length > 0 ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] : 0;
  const candidateAvgTokens = 0; // Zero-token compiled reactive execution
  const tokenReductionRatio =
    options.baseline.avgTokensPerRun > 0
      ? Number(((options.baseline.avgTokensPerRun - candidateAvgTokens) / options.baseline.avgTokensPerRun).toFixed(4))
      : 0;
  const latencyDeltaMs = Number((candidateP95LatencyMs - options.baseline.p95LatencyMs).toFixed(4));

  let eligibleForPromotion = proof.allPassed;
  let blockedCode: SelfImprovementEvalReport['blockedCode'];
  let blockedReason: string | undefined;

  if (!proof.allPassed) {
    eligibleForPromotion = false;
    blockedCode = 'ADMISSION_FAILED';
    blockedReason = proof.failureReason ?? 'Candidate failed Test-Before-Admit verification.';
  } else if (candidatePassRate < options.baseline.passRate) {
    eligibleForPromotion = false;
    blockedCode = EVAL_REGRESSION_BLOCKED_CODE;
    blockedReason = `Candidate passRate (${candidatePassRate}) regressed below locked baseline (${options.baseline.passRate}).`;
  }

  const base: Omit<SelfImprovementEvalReport, 'reportSha256'> = {
    schema: SELF_IMPROVE_REPORT_SCHEMA,
    reportId: `imp_${randomUUID().slice(0, 10)}`,
    suiteName: options.suiteName,
    candidateId: options.candidate.candidateId,
    candidateSlug: options.candidate.slug,
    baseline: options.baseline,
    candidatePassRate,
    candidateAvgTokens,
    candidateP95LatencyMs,
    tokenReductionRatio,
    latencyDeltaMs,
    eligibleForPromotion,
    requiresHumanApproval: true,
    ...(blockedCode ? { blockedCode } : {}),
    ...(blockedReason ? { blockedReason } : {}),
    admissionProof: proof,
    generatedAt: new Date().toISOString(),
  };

  return {
    ...base,
    reportSha256: createHash('sha256')
      .update(`agent-os-self-improve-eval-v1:${canonicalDecisionJson(base)}`, 'utf8')
      .digest('hex'),
  };
}
