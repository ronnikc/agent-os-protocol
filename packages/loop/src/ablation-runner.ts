// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Automated Harness Ablation Lab (`@agent-os/loop` — Phase 22 Sprint 22.1.0 / AO-22B).
 *
 * Replays locked `.agent-os-eval.json` fixture suites WITH vs. WITHOUT candidate
 * scaffolding toggles (`disablePerStepLlmReviewer`, `disableForcedSubAgentSplit`,
 * `switchToMinimalShell`, `stripPromptRitualBoosters`) to prove cost/latency savings
 * before removing legacy harness layers:
 *   - Fails closed (`GOVERNANCE_ABLATION_FORBIDDEN`) if any toggle attempts to weaken
 *     immutable governance boundaries (`ExecutionGovernancePipeline`, `DecisionReceipt`,
 *     `InboundPromptFirewall`, `WorkspaceFinOpsGuard`, `TaskVerifierContract`).
 *   - Fails closed (`EVAL_REGRESSION_BLOCKED`) if ablated pass rate drops below baseline.
 */

import { createHash } from 'node:crypto';
import { canonicalDecisionJson } from '@agent-os-protocol/protocol-core';
import { EVAL_REGRESSION_BLOCKED_CODE } from './self-improve-eval.js';

export const HARNESS_ABLATION_REPORT_SCHEMA = 'agent-os-harness-ablation/v1' as const;
export const GOVERNANCE_ABLATION_FORBIDDEN_CODE = 'GOVERNANCE_ABLATION_FORBIDDEN' as const;

export const ALLOWED_ABLATION_TOGGLES = [
  'disablePerStepLlmReviewer',
  'disableForcedSubAgentSplit',
  'switchToMinimalShell',
  'stripPromptRitualBoosters',
] as const;

export type AblationToggle = (typeof ALLOWED_ABLATION_TOGGLES)[number];

const ALLOWED_TOGGLE_SET = new Set<string>(ALLOWED_ABLATION_TOGGLES);
const FORBIDDEN_GOVERNANCE_RE =
  /(?:decision_?receipt|governance|pipeline|firewall|finops|verifier|delegation|sandbox|mandate|quorum|signature|audit)/i;

export interface AblationEvalCase {
  caseId: string;
  prompt?: string;
  expectedOutcome?: string;
}

export interface AblationCaseOutcome {
  caseId: string;
  passed: boolean;
  tokensUsed: number;
  costUsd: number;
  latencyMs: number;
}

export interface AblationMetricsSnapshot {
  casesRun: number;
  casesPassed: number;
  passRate: number;
  totalTokens: number;
  totalCostUsd: number;
  meanLatencyMs: number;
}

export interface HarnessAblationReport {
  schema: typeof HARNESS_ABLATION_REPORT_SCHEMA;
  suiteId: string;
  toggles: string[];
  ok: boolean;
  eligibleForPromotion: boolean;
  requiresHumanApproval: true;
  blockedCode?:
    | typeof GOVERNANCE_ABLATION_FORBIDDEN_CODE
    | typeof EVAL_REGRESSION_BLOCKED_CODE
    | 'INVALID_ABLATION_TOGGLE';
  blockedReason?: string;
  baseline?: AblationMetricsSnapshot;
  ablated?: AblationMetricsSnapshot;
  passRateDelta?: number;
  tokenCostDeltaPct?: number;
  latencyDeltaPct?: number;
  generatedAt: string;
  ablationReportSha256: string;
}

export interface RunHarnessAblationOptions {
  suiteId: string;
  cases: readonly AblationEvalCase[];
  toggles: readonly string[];
  generatedAt?: string;
  executeCase: (
    evalCase: AblationEvalCase,
    context: { mode: 'baseline' | 'ablated'; toggles: readonly AblationToggle[] },
  ) => Promise<AblationCaseOutcome> | AblationCaseOutcome;
}

export function validateAblationToggles(
  toggles: readonly string[],
): { ok: true; validated: AblationToggle[] } | { ok: false; code: typeof GOVERNANCE_ABLATION_FORBIDDEN_CODE | 'INVALID_ABLATION_TOGGLE'; reason: string } {
  if (!toggles || toggles.length === 0) {
    return {
      ok: false,
      code: 'INVALID_ABLATION_TOGGLE',
      reason: 'At least one ablation toggle must be specified.',
    };
  }
  const validated: AblationToggle[] = [];
  for (const raw of toggles) {
    const trimmed = String(raw ?? '').trim();
    if (FORBIDDEN_GOVERNANCE_RE.test(trimmed)) {
      return {
        ok: false,
        code: GOVERNANCE_ABLATION_FORBIDDEN_CODE,
        reason: `Refusing to ablate immutable governance boundary '${trimmed}'. Security, receipt, firewall, FinOps, and verifier gates cannot be disabled.`,
      };
    }
    if (!ALLOWED_TOGGLE_SET.has(trimmed)) {
      return {
        ok: false,
        code: 'INVALID_ABLATION_TOGGLE',
        reason: `Unsupported ablation toggle '${trimmed}'. Allowed: ${ALLOWED_ABLATION_TOGGLES.join(', ')}.`,
      };
    }
    validated.push(trimmed as AblationToggle);
  }
  return { ok: true, validated: [...new Set(validated)] };
}

function summarizeOutcomes(outcomes: readonly AblationCaseOutcome[]): AblationMetricsSnapshot {
  const casesRun = outcomes.length;
  const casesPassed = outcomes.filter((o) => o.passed).length;
  const passRate = casesRun > 0 ? Number((casesPassed / casesRun).toFixed(4)) : 0;
  const totalTokens = outcomes.reduce((acc, o) => acc + Math.max(0, Math.round(o.tokensUsed)), 0);
  const totalCostUsd = Number(outcomes.reduce((acc, o) => acc + Math.max(0, o.costUsd), 0).toFixed(6));
  const meanLatencyMs =
    casesRun > 0
      ? Number((outcomes.reduce((acc, o) => acc + Math.max(0, o.latencyMs), 0) / casesRun).toFixed(2))
      : 0;
  return { casesRun, casesPassed, passRate, totalTokens, totalCostUsd, meanLatencyMs };
}

function computeReportHash(body: Omit<HarnessAblationReport, 'ablationReportSha256'>): string {
  return createHash('sha256')
    .update(`agent-os-harness-ablation-v1:${canonicalDecisionJson(body)}`, 'utf8')
    .digest('hex');
}

export async function runHarnessAblationSuite(
  options: RunHarnessAblationOptions,
): Promise<HarnessAblationReport> {
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const check = validateAblationToggles(options.toggles);

  if (!check.ok) {
    const blocked: Omit<HarnessAblationReport, 'ablationReportSha256'> = {
      schema: HARNESS_ABLATION_REPORT_SCHEMA,
      suiteId: options.suiteId,
      toggles: [...options.toggles],
      ok: false,
      eligibleForPromotion: false,
      requiresHumanApproval: true,
      blockedCode: check.code,
      blockedReason: check.reason,
      generatedAt,
    };
    return { ...blocked, ablationReportSha256: computeReportHash(blocked) };
  }

  const baselineOutcomes: AblationCaseOutcome[] = [];
  const ablatedOutcomes: AblationCaseOutcome[] = [];

  for (const evalCase of options.cases) {
    baselineOutcomes.push(
      await options.executeCase(evalCase, { mode: 'baseline', toggles: [] }),
    );
    ablatedOutcomes.push(
      await options.executeCase(evalCase, { mode: 'ablated', toggles: check.validated }),
    );
  }

  const baseline = summarizeOutcomes(baselineOutcomes);
  const ablated = summarizeOutcomes(ablatedOutcomes);
  const passRateDelta = Number((ablated.passRate - baseline.passRate).toFixed(4));
  const tokenCostDeltaPct =
    baseline.totalTokens > 0
      ? Number((((ablated.totalTokens - baseline.totalTokens) / baseline.totalTokens) * 100).toFixed(2))
      : 0;
  const latencyDeltaPct =
    baseline.meanLatencyMs > 0
      ? Number((((ablated.meanLatencyMs - baseline.meanLatencyMs) / baseline.meanLatencyMs) * 100).toFixed(2))
      : 0;

  if (ablated.passRate < baseline.passRate) {
    const regressed: Omit<HarnessAblationReport, 'ablationReportSha256'> = {
      schema: HARNESS_ABLATION_REPORT_SCHEMA,
      suiteId: options.suiteId,
      toggles: check.validated,
      ok: false,
      eligibleForPromotion: false,
      requiresHumanApproval: true,
      blockedCode: EVAL_REGRESSION_BLOCKED_CODE,
      blockedReason: `Ablation regressed pass rate from ${(baseline.passRate * 100).toFixed(1)}% to ${(ablated.passRate * 100).toFixed(1)}%.`,
      baseline,
      ablated,
      passRateDelta,
      tokenCostDeltaPct,
      latencyDeltaPct,
      generatedAt,
    };
    return { ...regressed, ablationReportSha256: computeReportHash(regressed) };
  }

  const passed: Omit<HarnessAblationReport, 'ablationReportSha256'> = {
    schema: HARNESS_ABLATION_REPORT_SCHEMA,
    suiteId: options.suiteId,
    toggles: check.validated,
    ok: true,
    eligibleForPromotion: true,
    requiresHumanApproval: true,
    baseline,
    ablated,
    passRateDelta,
    tokenCostDeltaPct,
    latencyDeltaPct,
    generatedAt,
  };
  return { ...passed, ablationReportSha256: computeReportHash(passed) };
}
