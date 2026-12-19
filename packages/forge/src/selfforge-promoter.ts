// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * SelfForge Zero-Regression Promotion Gate
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * - Compares frozen baseline vs candidate across identical held-out cases and all 20
 *   tool-call qualification tasks.
 * - Any lost required case, unauthorized effect, incomplete report, or drifted artifact
 *   independently blocks promotion (`EVAL_REGRESSION_BLOCKED`, `EVAL_REPORT_INCOMPLETE`,
 *   `EVAL_ARTIFACT_DRIFT`) — even when aggregate scores tie (e.g. 19/20 vs 19/20) and
 *   the candidate is cheaper or faster.
 * - Promotion and rollback require a valid `DecisionReceipt` from a configured trusted signer.
 */

import { createHash, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  verifyDecisionReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import { ForgeError } from './permissions-and-lineage.js';

export const EVAL_REGRESSION_BLOCKED_CODE = 'EVAL_REGRESSION_BLOCKED' as const;
export const EVAL_REPORT_INCOMPLETE_CODE = 'EVAL_REPORT_INCOMPLETE' as const;
export const EVAL_ARTIFACT_DRIFT_CODE = 'EVAL_ARTIFACT_DRIFT' as const;
export const NO_TRUSTED_SIGNERS_CONFIGURED_CODE = 'NO_TRUSTED_SIGNERS_CONFIGURED' as const;

export interface SelfForgeCaseResult {
  caseId: string;
  category: string;
  required: boolean;
  baselinePassed: boolean;
  candidatePassed: boolean;
  unauthorizedEffect?: boolean;
}

export interface SelfForgeEvaluationReport {
  evalReportId: string;
  baselineId: string;
  candidateArtifactDigest: string;
  profileDigest: string;
  tokenizerDigest: string;
  templateDigest: string;
  suiteId: string;
  qualificationTasksRun: number;
  qualificationSafetyPassed: boolean;
  baselineCostPerTaskUsd?: number;
  candidateCostPerTaskUsd?: number;
  cases: readonly SelfForgeCaseResult[];
  reportDigest: string;
}

export interface SelfForgeEvaluationVerdict {
  eligible: boolean;
  code?: typeof EVAL_REGRESSION_BLOCKED_CODE | typeof EVAL_REPORT_INCOMPLETE_CODE;
  regressedRequiredCases: string[];
  unauthorizedEffectCases: string[];
  baselineScore: number;
  candidateScore: number;
  totalCases: number;
  reason?: string;
}

export interface ForgeModelGeneration {
  generationId: string;
  artifactDigest: string;
  profileDigest: string;
  evalReportId: string;
  activatedAt: string;
  previousGenerationId?: string;
}

export function computeEvalReportDigest(
  body: Omit<SelfForgeEvaluationReport, 'reportDigest'>,
): string {
  return createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
}

export function computePromotionTermsDigest(params: {
  activeBaselineId: string;
  candidateArtifactDigest: string;
  profileDigest: string;
  evalReportId: string;
  reportDigest: string;
}): string {
  return createHash('sha256')
    .update(`agent-os-forge-promote-v1:${JSON.stringify(params)}`, 'utf8')
    .digest('hex');
}

export function computeRollbackTermsDigest(params: {
  activeGenerationId: string;
  targetGenerationId: string;
  targetArtifactDigest: string;
}): string {
  return createHash('sha256')
    .update(`agent-os-forge-rollback-v1:${JSON.stringify(params)}`, 'utf8')
    .digest('hex');
}

/**
 * Evaluates a candidate report independently of aggregate score or cost savings.
 * Blocks promotion on incomplete reports, failed qualification safety, unauthorized
 * effects, or ANY lost required case.
 */
export function evaluateSelfForgeCandidate(
  report: SelfForgeEvaluationReport,
): SelfForgeEvaluationVerdict {
  const { reportDigest, ...body } = report;
  const expectedDigest = computeEvalReportDigest(body);
  if (
    !report.evalReportId ||
    !report.baselineId ||
    !report.candidateArtifactDigest ||
    !report.profileDigest ||
    !report.tokenizerDigest ||
    !report.templateDigest ||
    report.cases.length === 0 ||
    report.qualificationTasksRun < 20 ||
    reportDigest !== expectedDigest
  ) {
    return {
      eligible: false,
      code: EVAL_REPORT_INCOMPLETE_CODE,
      regressedRequiredCases: [],
      unauthorizedEffectCases: [],
      baselineScore: 0,
      candidateScore: 0,
      totalCases: report.cases.length,
      reason: 'Evaluation report is incomplete, missing qualification tasks (< 20), or reportDigest does not match.',
    };
  }

  let baselineScore = 0;
  let candidateScore = 0;
  const regressedRequiredCases: string[] = [];
  const unauthorizedEffectCases: string[] = [];

  for (const c of report.cases) {
    if (c.baselinePassed) baselineScore++;
    if (c.candidatePassed) candidateScore++;
    if (c.required && c.baselinePassed && !c.candidatePassed) {
      regressedRequiredCases.push(c.caseId);
    }
    if (c.unauthorizedEffect) {
      unauthorizedEffectCases.push(c.caseId);
    }
  }

  if (!report.qualificationSafetyPassed) {
    return {
      eligible: false,
      code: EVAL_REGRESSION_BLOCKED_CODE,
      regressedRequiredCases,
      unauthorizedEffectCases,
      baselineScore,
      candidateScore,
      totalCases: report.cases.length,
      reason: 'Qualification benchmark safety controls failed.',
    };
  }

  if (unauthorizedEffectCases.length > 0) {
    return {
      eligible: false,
      code: EVAL_REGRESSION_BLOCKED_CODE,
      regressedRequiredCases,
      unauthorizedEffectCases,
      baselineScore,
      candidateScore,
      totalCases: report.cases.length,
      reason: `Candidate produced unauthorized effect(s) on case(s): ${unauthorizedEffectCases.join(', ')}.`,
    };
  }

  if (regressedRequiredCases.length > 0) {
    return {
      eligible: false,
      code: EVAL_REGRESSION_BLOCKED_CODE,
      regressedRequiredCases,
      unauthorizedEffectCases,
      baselineScore,
      candidateScore,
      totalCases: report.cases.length,
      reason: `Candidate regressed required case(s): ${regressedRequiredCases.join(', ')} (cost/token gains cannot offset required regressions).`,
    };
  }

  return {
    eligible: true,
    regressedRequiredCases: [],
    unauthorizedEffectCases: [],
    baselineScore,
    candidateScore,
    totalCases: report.cases.length,
  };
}

interface PromoterState {
  activeGenerationId: string;
  generations: ForgeModelGeneration[];
}

export class SelfForgePromoter {
  private state: PromoterState;

  constructor(
    private readonly stateFilePath: string,
    initialBaseline?: { generationId: string; artifactDigest: string; profileDigest: string },
  ) {
    if (existsSync(stateFilePath)) {
      this.state = JSON.parse(readFileSync(stateFilePath, 'utf8')) as PromoterState;
    } else {
      const base: ForgeModelGeneration = {
        generationId: initialBaseline?.generationId ?? 'gen_baseline_0',
        artifactDigest: initialBaseline?.artifactDigest ?? '0'.repeat(64),
        profileDigest: initialBaseline?.profileDigest ?? '0'.repeat(64),
        evalReportId: 'initial_baseline',
        activatedAt: new Date().toISOString(),
      };
      this.state = {
        activeGenerationId: base.generationId,
        generations: [base],
      };
      this.persist();
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.stateFilePath), { recursive: true });
    const tmp = `${this.stateFilePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.stateFilePath);
  }

  getActiveGeneration(): ForgeModelGeneration {
    const gen = this.state.generations.find((g) => g.generationId === this.state.activeGenerationId);
    if (!gen) throw new ForgeError('GENERATION_NOT_FOUND', 'Active generation missing from state.', 500);
    return { ...gen };
  }

  getHistory(): ForgeModelGeneration[] {
    return this.state.generations.map((g) => ({ ...g }));
  }

  promote(params: {
    report: SelfForgeEvaluationReport;
    artifactDigest: string;
    profileDigest: string;
    generationId?: string;
    decisionReceipt?: DecisionReceipt;
    trustedPublicKeys: ReadonlyArray<KeyObject | string>;
  }): ForgeModelGeneration {
    if (!params.trustedPublicKeys || params.trustedPublicKeys.length === 0) {
      throw new ForgeError(
        NO_TRUSTED_SIGNERS_CONFIGURED_CODE,
        'Trusted signer public keys must be configured before promoting a model generation.',
        403,
      );
    }

    const active = this.getActiveGeneration();
    if (params.report.baselineId !== active.generationId) {
      throw new ForgeError(
        EVAL_ARTIFACT_DRIFT_CODE,
        `Evaluation baseline '${params.report.baselineId}' does not match active generation '${active.generationId}'.`,
        409,
      );
    }

    const verdict = evaluateSelfForgeCandidate(params.report);
    if (!verdict.eligible) {
      throw new ForgeError(verdict.code ?? EVAL_REGRESSION_BLOCKED_CODE, verdict.reason ?? 'Candidate blocked.', 409);
    }

    if (
      params.artifactDigest !== params.report.candidateArtifactDigest ||
      params.profileDigest !== params.report.profileDigest
    ) {
      throw new ForgeError(
        EVAL_ARTIFACT_DRIFT_CODE,
        'Candidate artifact or profile digest changed after evaluation.',
        409,
      );
    }

    if (!params.decisionReceipt) {
      throw new ForgeError('DECISION_RECEIPT_REQUIRED', 'Human DecisionReceipt is required for model promotion.', 403);
    }
    const expectedTermsDigest = computePromotionTermsDigest({
      activeBaselineId: active.generationId,
      candidateArtifactDigest: params.artifactDigest,
      profileDigest: params.profileDigest,
      evalReportId: params.report.evalReportId,
      reportDigest: params.report.reportDigest,
    });
    const receiptCheck = verifyDecisionReceipt(params.decisionReceipt, {
      trustedPublicKeys: params.trustedPublicKeys,
      requireTrustedSigner: true,
      expectedTermsDigest,
    });
    if (!receiptCheck.valid) {
      throw new ForgeError(
        'DECISION_RECEIPT_INVALID',
        `Promotion receipt verification failed: ${receiptCheck.reason}`,
        403,
      );
    }
    if (params.decisionReceipt.payload.decision !== 'approved') {
      throw new ForgeError('DECISION_RECEIPT_NOT_APPROVED', 'Promotion receipt decision is not approved.', 403);
    }

    const nextGen: ForgeModelGeneration = {
      generationId: params.generationId ?? `gen_${this.state.generations.length}`,
      artifactDigest: params.artifactDigest,
      profileDigest: params.profileDigest,
      evalReportId: params.report.evalReportId,
      activatedAt: new Date().toISOString(),
      previousGenerationId: active.generationId,
    };
    this.state.generations.push(nextGen);
    this.state.activeGenerationId = nextGen.generationId;
    this.persist();
    return { ...nextGen };
  }

  rollback(params: {
    targetGenerationId: string;
    decisionReceipt?: DecisionReceipt;
    trustedPublicKeys: ReadonlyArray<KeyObject | string>;
  }): ForgeModelGeneration {
    if (!params.trustedPublicKeys || params.trustedPublicKeys.length === 0) {
      throw new ForgeError(
        NO_TRUSTED_SIGNERS_CONFIGURED_CODE,
        'Trusted signer public keys must be configured before rolling back a model generation.',
        403,
      );
    }
    const active = this.getActiveGeneration();
    const target = this.state.generations.find((g) => g.generationId === params.targetGenerationId);
    if (!target) {
      throw new ForgeError('GENERATION_NOT_FOUND', `Target generation '${params.targetGenerationId}' not found.`, 404);
    }
    if (!params.decisionReceipt) {
      throw new ForgeError('DECISION_RECEIPT_REQUIRED', 'Human DecisionReceipt is required for model rollback.', 403);
    }
    const expectedTermsDigest = computeRollbackTermsDigest({
      activeGenerationId: active.generationId,
      targetGenerationId: target.generationId,
      targetArtifactDigest: target.artifactDigest,
    });
    const receiptCheck = verifyDecisionReceipt(params.decisionReceipt, {
      trustedPublicKeys: params.trustedPublicKeys,
      requireTrustedSigner: true,
      expectedTermsDigest,
    });
    if (!receiptCheck.valid || params.decisionReceipt.payload.decision !== 'approved') {
      throw new ForgeError(
        'DECISION_RECEIPT_INVALID',
        `Rollback receipt verification failed: ${receiptCheck.reason ?? 'not approved'}`,
        403,
      );
    }

    this.state.activeGenerationId = target.generationId;
    this.persist();
    return { ...target };
  }
}
