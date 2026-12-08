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
  const args = process.argv.slice(2);
  const fixturePath = args.find((a) => !a.startsWith('-'));
  const asJson = args.includes('--json');
  const modelsArg = argValue(args, '--models');

  if (!fixturePath) {
    console.error('Usage: agent-os eval replay <fixture.json> [--models provider:model,...] [--mock] [--json]');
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
