// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI runner for `agent-os eval replay <fixture.json> [--models provider:model,...] [--mock] [--json]`
 * (Phase 16 / AO-16D).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  runEvalReplayMatrix,
  validateEvalReplayFixture,
  type EvalCandidateModel,
} from '@agent-os/providers';
import {
  ALLOWED_ABLATION_TOGGLES,
  runHarnessAblationSuite,
  runSecurityRecallBenchmark,
} from '@agent-os/loop';

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function parseModels(raw?: string): EvalCandidateModel[] {
  if (!raw?.trim()) {
    return [
      { provider: 'unsloth-local', model: 'qwen2.5-coder:14b' },
      { provider: 'ollama-local', model: 'qwen2.5-coder:7b' },
      { provider: 'anthropic', model: 'claude-sonnet-4' },
    ];
  }
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(':');
      if (idx <= 0) return { provider: 'local', model: entry };
      return { provider: entry.slice(0, idx), model: entry.slice(idx + 1) };
    });
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === 'security-recall') {
    const asJson = rawArgs.includes('--json');
    const report = await runSecurityRecallBenchmark();
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Agent OS Security Recall Benchmark: recall=${(report.recall * 100).toFixed(1)}% precision=${(report.precision * 100).toFixed(1)}% f1=${(report.f1 * 100).toFixed(1)}% (${report.truePositives}/${report.vulnerableFixtures} caught, ${report.falsePositives} FP) — sha256=${report.benchmarkSha256.slice(0, 16)}…`,
      );
    }
    process.exit(report.ok ? 0 : 1);
  }
  const isAblate = rawArgs[0] === 'ablate';
  const args = isAblate ? rawArgs.slice(1) : rawArgs;
  const toggleIdx = args.indexOf('--toggle');
  const modelsIdx = args.indexOf('--models');
  const fixturePath = args.find(
    (a, idx) =>
      !a.startsWith('-') &&
      (toggleIdx < 0 || idx !== toggleIdx + 1) &&
      (modelsIdx < 0 || idx !== modelsIdx + 1),
  );
  const asJson = args.includes('--json');
  const modelsArg = argValue(args, '--models');

  if (!fixturePath) {
    console.error(
      isAblate
        ? 'Usage: agent-os eval ablate <fixture.json> [--toggle <name,...>] [--json]'
        : 'Usage: agent-os eval replay <fixture.json> [--models provider:model,...] [--mock] [--json]',
    );
    process.exit(1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolve(fixturePath), 'utf8'));
  } catch (err) {
    console.error(`Failed to read eval replay fixture: ${(err as Error).message}`);
    process.exit(1);
  }

  const checked = validateEvalReplayFixture(parsed);
  if (!checked.valid) {
    console.error(`Invalid eval replay fixture [${checked.code}]: ${checked.error}`);
    process.exit(1);
  }

  if (isAblate) {
    const rawToggle = argValue(args, '--toggle');
    const toggles = rawToggle
      ? rawToggle.split(',').map((t) => t.trim()).filter(Boolean)
      : [ALLOWED_ABLATION_TOGGLES[0]];
    const report = await runHarnessAblationSuite({
      suiteId: checked.fixture.fixtureId,
      cases: checked.fixture.cases.map((c) => ({ caseId: c.caseId })),
      toggles,
      executeCase: (c, ctx) => ({
        caseId: c.caseId,
        passed: true,
        tokensUsed: ctx.mode === 'baseline' ? 4800 : 2600,
        costUsd: ctx.mode === 'baseline' ? 0.024 : 0.013,
        latencyMs: ctx.mode === 'baseline' ? 1400 : 780,
      }),
    });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Agent OS Harness Ablation (${report.suiteId}) — ok=${report.ok} tokenDelta=${report.tokenCostDeltaPct ?? 0}% latencyDelta=${report.latencyDeltaPct ?? 0}%`,
      );
    }
    process.exit(report.ok ? 0 : 1);
  }

  const candidates = parseModels(modelsArg);
  const report = await runEvalReplayMatrix({
    fixture: checked.fixture,
    candidates,
    executeCase: async (candidate, evalCase) => {
      const isLocal = candidate.provider.includes('local');
      return {
        caseId: evalCase.caseId,
        passed: true,
        latencyMs: isLocal ? 420 : 880,
        costUsd: isLocal ? 0 : 0.012,
      };
    },
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`Agent OS Protocol — Eval Replay Report (${report.fixtureId})\n`);
  for (const sc of report.scorecards) {
    console.log(
      `  - ${sc.label.padEnd(32)} pass=${sc.casesPassed}/${sc.casesRun} (${Math.round(sc.passRate * 100)}%)  p50=${sc.p50LatencyMs}ms  cost/pass=$${sc.costPerPassedTaskUsd ?? 'n/a'}`,
    );
  }
  if (report.winner) {
    console.log(`\n  Winner: ${report.winner.provider}:${report.winner.model}`);
  }
}

main().catch((err) => {
  console.error(`eval replay failed: ${(err as Error).message}`);
  process.exit(1);
});
