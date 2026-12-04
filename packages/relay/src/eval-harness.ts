// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Skill & Model A/B Eval Harness — compares two skill revisions (e.g. `skill@v1` vs `skill@v2`)
 * or two runtimes/models (e.g. `claude-cli` vs `codex-cli` vs `gemini-cli`) over a golden suite
 * of deterministic assertions, measuring pass rate, latency, token usage, and estimated cost
 * before promoting a skill revision or changing default models.
 */

export interface EvalVariant {
  id: string;
  label: string;
  runtime?: string;
  model?: string;
  skillRef?: string;
}

export interface EvalCase {
  id: string;
  title: string;
  prompt: string;
  expectedSubstrings?: string[];
  forbiddenSubstrings?: string[];
  check?: (output: string) => boolean;
}

export interface EvalCaseExecution {
  output: string;
  tokensUsed?: number;
  latencyMs?: number;
  costUsd?: number;
  error?: string;
}

export interface EvalCaseScore {
  caseId: string;
  title: string;
  passed: boolean;
  reasons: string[];
  tokensUsed: number;
  latencyMs: number;
  costUsd: number;
}

export interface EvalVariantSummary {
  variant: EvalVariant;
  passedCount: number;
  totalCases: number;
  passRate: number;
  totalTokens: number;
  avgLatencyMs: number;
  totalCostUsd: number;
  cases: EvalCaseScore[];
}

export interface AbEvalReport {
  suiteName: string;
  ranAt: string;
  variantA: EvalVariantSummary;
  variantB: EvalVariantSummary;
  winner: 'variantA' | 'variantB' | 'tie';
  recommendation: string;
}

function scoreCase(evalCase: EvalCase, exec: EvalCaseExecution): EvalCaseScore {
  const reasons: string[] = [];
  if (exec.error) {
    reasons.push(`error: ${exec.error}`);
  }
  for (const exp of evalCase.expectedSubstrings ?? []) {
    if (!exec.output.includes(exp)) reasons.push(`missing expected "${exp}"`);
  }
  for (const forb of evalCase.forbiddenSubstrings ?? []) {
    if (exec.output.includes(forb)) reasons.push(`contained forbidden "${forb}"`);
  }
  if (evalCase.check && !evalCase.check(exec.output)) {
    reasons.push('custom check returned false');
  }
  const tokens = exec.tokensUsed ?? Math.ceil(exec.output.length / 4);
  const cost = exec.costUsd ?? Math.round((tokens * 0.000006) * 100000) / 100000;
  return {
    caseId: evalCase.id,
    title: evalCase.title,
    passed: reasons.length === 0,
    reasons,
    tokensUsed: tokens,
    latencyMs: Math.round(exec.latencyMs ?? 0),
    costUsd: cost,
  };
}

function summarizeVariant(variant: EvalVariant, scores: EvalCaseScore[]): EvalVariantSummary {
  const totalCases = scores.length;
  const passedCount = scores.filter(s => s.passed).length;
  const totalTokens = scores.reduce((sum, s) => sum + s.tokensUsed, 0);
  const totalLatency = scores.reduce((sum, s) => sum + s.latencyMs, 0);
  const totalCostUsd = Math.round(scores.reduce((sum, s) => sum + s.costUsd, 0) * 100000) / 100000;
  return {
    variant,
    passedCount,
    totalCases,
    passRate: totalCases > 0 ? Math.round((passedCount / totalCases) * 1000) / 10 : 0,
    totalTokens,
    avgLatencyMs: totalCases > 0 ? Math.round(totalLatency / totalCases) : 0,
    totalCostUsd,
    cases: scores,
  };
}

/** Run an A/B evaluation suite comparing Variant A against Variant B using an injectable runner. */
export async function runAbEvalSuite(opts: {
  suiteName: string;
  cases: EvalCase[];
  variantA: EvalVariant;
  variantB: EvalVariant;
  executeCase: (variant: EvalVariant, evalCase: EvalCase) => Promise<EvalCaseExecution>;
}): Promise<AbEvalReport> {
  const scoresA: EvalCaseScore[] = [];
  const scoresB: EvalCaseScore[] = [];

  for (const evalCase of opts.cases) {
    const startA = Date.now();
    const resA = await opts.executeCase(opts.variantA, evalCase);
    scoresA.push(scoreCase(evalCase, { ...resA, latencyMs: resA.latencyMs ?? (Date.now() - startA) }));

    const startB = Date.now();
    const resB = await opts.executeCase(opts.variantB, evalCase);
    scoresB.push(scoreCase(evalCase, { ...resB, latencyMs: resB.latencyMs ?? (Date.now() - startB) }));
  }

  const summaryA = summarizeVariant(opts.variantA, scoresA);
  const summaryB = summarizeVariant(opts.variantB, scoresB);

  let winner: AbEvalReport['winner'] = 'tie';
  let recommendation: string;
  if (summaryB.passRate > summaryA.passRate) {
    winner = 'variantB';
    recommendation = `Promote ${summaryB.variant.label} (+${(summaryB.passRate - summaryA.passRate).toFixed(1)}% pass rate).`;
  } else if (summaryA.passRate > summaryB.passRate) {
    winner = 'variantA';
    recommendation = `Keep ${summaryA.variant.label} (+${(summaryA.passRate - summaryB.passRate).toFixed(1)}% pass rate over ${summaryB.variant.label}).`;
  } else if (summaryB.totalTokens < summaryA.totalTokens * 0.9) {
    winner = 'variantB';
    recommendation = `Promote ${summaryB.variant.label} (equal ${summaryB.passRate}% pass rate with fewer tokens: ${summaryB.totalTokens} vs ${summaryA.totalTokens}).`;
  } else if (summaryA.totalTokens < summaryB.totalTokens * 0.9) {
    winner = 'variantA';
    recommendation = `Keep ${summaryA.variant.label} (equal ${summaryA.passRate}% pass rate with fewer tokens: ${summaryA.totalTokens} vs ${summaryB.totalTokens}).`;
  } else {
    recommendation = `Tie (${summaryA.passRate}% pass rate on both variants); review qualitative diff before promoting.`;
  }

  return {
    suiteName: opts.suiteName,
    ranAt: new Date().toISOString(),
    variantA: summaryA,
    variantB: summaryB,
    winner,
    recommendation,
  };
}

/** Render an A/B evaluation report as Markdown suitable for PR comments or terminal output. */
export function formatEvalMarkdownReport(report: AbEvalReport): string {
  const a = report.variantA;
  const b = report.variantB;
  const rows = a.cases.map((ca, i) => {
    const cb = b.cases[i];
    return `| ${ca.caseId} | ${ca.passed ? 'PASS' : 'FAIL'} (${ca.tokensUsed} tok) | ${cb.passed ? 'PASS' : 'FAIL'} (${cb.tokensUsed} tok) |`;
  });
  return [
    `# Eval Report: ${report.suiteName}`,
    '',
    `| Metric | ${a.variant.label} | ${b.variant.label} |`,
    '|---|---|---|',
    `| Pass Rate | ${a.passRate}% (${a.passedCount}/${a.totalCases}) | ${b.passRate}% (${b.passedCount}/${b.totalCases}) |`,
    `| Total Tokens | ${a.totalTokens} | ${b.totalTokens} |`,
    `| Avg Latency | ${a.avgLatencyMs} ms | ${b.avgLatencyMs} ms |`,
    `| Est. Cost | $${a.totalCostUsd.toFixed(5)} | $${b.totalCostUsd.toFixed(5)} |`,
    '',
    `**Winner:** \`${report.winner}\` — ${report.recommendation}`,
    '',
    '| Case | Variant A | Variant B |',
    '|---|---|---|',
    ...rows,
  ].join('\n');
}
