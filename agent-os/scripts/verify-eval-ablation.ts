// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 22.1.0 (`AO-22B`) Verification Gate:
 * Automated Harness Ablation Lab (`agent-os eval ablate`)
 *
 * Proves deterministically offline:
 *  1. Removing non-essential scaffolding (`disablePerStepLlmReviewer`, `disableForcedSubAgentSplit`)
 *     preserves 100% pass rate, computes exact negative token-cost & latency deltas, sets
 *     `requiresHumanApproval: true`, and produces deterministic `ablationReportSha256`.
 *  2. Any accuracy regression blocks promotion fail-closed (`EVAL_REGRESSION_BLOCKED`).
 *  3. Any attempt to ablate immutable governance boundaries (`disableDecisionReceipt`,
 *     `disablePromptFirewall`, `disableExecutionGovernancePipeline`, `disableTaskVerifier`,
 *     `disableFinOpsGuard`) fails closed immediately (`GOVERNANCE_ABLATION_FORBIDDEN`).
 *  4. Real CLI `agent-os eval ablate <fixture.json> --toggle disablePerStepLlmReviewer --json`
 *     executes cleanly end-to-end.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  EVAL_REGRESSION_BLOCKED_CODE,
  GOVERNANCE_ABLATION_FORBIDDEN_CODE,
  HARNESS_ABLATION_REPORT_SCHEMA,
  runHarnessAblationSuite,
} from '@agent-os/loop';
import { exportEvalReplayFixture } from '@agent-os/providers';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function main(): Promise<void> {
  console.log('\nSprint 22.1.0 — Automated Harness Ablation Lab Verification\n');

  const cases = [
    { caseId: 'case-1', prompt: 'Fix lint warning' },
    { caseId: 'case-2', prompt: 'Add unit test' },
    { caseId: 'case-3', prompt: 'Update API schema' },
  ];

  await check('1. Non-essential scaffolding ablation proves cost & latency savings with deterministic SHA-256', async () => {
    const fixedTime = '2026-12-10T01:00:00.000Z';
    const r1 = await runHarnessAblationSuite({
      suiteId: 'suite-ablate-ok',
      cases,
      toggles: ['disablePerStepLlmReviewer', 'disableForcedSubAgentSplit'],
      generatedAt: fixedTime,
      executeCase: (c, ctx) => ({
        caseId: c.caseId,
        passed: true,
        tokensUsed: ctx.mode === 'baseline' ? 5000 : 2500,
        costUsd: ctx.mode === 'baseline' ? 0.025 : 0.0125,
        latencyMs: ctx.mode === 'baseline' ? 1500 : 800,
      }),
    });
    const r2 = await runHarnessAblationSuite({
      suiteId: 'suite-ablate-ok',
      cases,
      toggles: ['disablePerStepLlmReviewer', 'disableForcedSubAgentSplit'],
      generatedAt: fixedTime,
      executeCase: (c, ctx) => ({
        caseId: c.caseId,
        passed: true,
        tokensUsed: ctx.mode === 'baseline' ? 5000 : 2500,
        costUsd: ctx.mode === 'baseline' ? 0.025 : 0.0125,
        latencyMs: ctx.mode === 'baseline' ? 1500 : 800,
      }),
    });

    assert.equal(r1.schema, HARNESS_ABLATION_REPORT_SCHEMA);
    assert.equal(r1.ok, true);
    assert.equal(r1.eligibleForPromotion, true);
    assert.equal(r1.requiresHumanApproval, true);
    assert.equal(r1.passRateDelta, 0);
    assert.equal(r1.tokenCostDeltaPct, -50);
    assert.ok((r1.latencyDeltaPct ?? 0) < -40);
    assert.equal(r1.ablationReportSha256, r2.ablationReportSha256);
    assert.match(r1.ablationReportSha256, /^[0-9a-f]{64}$/);
  });

  await check('2. Accuracy regression blocks promotion fail-closed (EVAL_REGRESSION_BLOCKED)', async () => {
    const regressed = await runHarnessAblationSuite({
      suiteId: 'suite-ablate-regress',
      cases,
      toggles: ['switchToMinimalShell'],
      executeCase: (c, ctx) => ({
        caseId: c.caseId,
        passed: ctx.mode === 'baseline' ? true : c.caseId !== 'case-2',
        tokensUsed: ctx.mode === 'baseline' ? 4000 : 3000,
        costUsd: 0.01,
        latencyMs: 900,
      }),
    });

    assert.equal(regressed.ok, false);
    assert.equal(regressed.eligibleForPromotion, false);
    assert.equal(regressed.blockedCode, EVAL_REGRESSION_BLOCKED_CODE);
    assert.ok((regressed.passRateDelta ?? 0) < 0);
  });

  await check('3. Governance boundary ablation fails closed immediately (GOVERNANCE_ABLATION_FORBIDDEN)', async () => {
    let executed = false;
    for (const forbidden of [
      'disableDecisionReceipt',
      'disablePromptFirewall',
      'disableExecutionGovernancePipeline',
      'disableTaskVerifier',
      'disableFinOpsGuard',
    ]) {
      const blocked = await runHarnessAblationSuite({
        suiteId: 'suite-forbidden',
        cases,
        toggles: [forbidden],
        executeCase: (c) => {
          executed = true;
          return { caseId: c.caseId, passed: true, tokensUsed: 100, costUsd: 0, latencyMs: 10 };
        },
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.eligibleForPromotion, false);
      assert.equal(blocked.blockedCode, GOVERNANCE_ABLATION_FORBIDDEN_CODE);
    }
    assert.equal(executed, false, 'Forbidden governance ablation must NEVER run fixture cases');
  });

  await check('4. CLI `agent-os eval ablate <fixture> --toggle disablePerStepLlmReviewer --mock --json` labels mock and blocks routing', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'agent-os-ablate-cli-'));
    try {
      const exported = exportEvalReplayFixture({
        fixtureId: 'cli-ablation-fixture',
        sourceKind: 'swarm-run',
        cases: [
          {
            caseId: 'case_ablate_1',
            title: 'Inspect build config',
            taskCategory: 'code-review',
            prompt: 'Inspect tsconfig.json and verify strict mode.',
            verifierContract: {
              id: 'ts-check',
              kind: 'command',
              description: 'TypeScript check exits 0',
              command: 'npm run typecheck-scripts',
              required: true,
            },
            baselineLatencyMs: 1400,
            baselineCostUsd: 0.024,
          },
        ],
      });
      assert.equal(exported.ok, true);
      if (!exported.ok) throw new Error('expected valid fixture export');
      const fixtureFile = join(tempDir, 'suite.agent-os-eval.json');
      writeFileSync(fixtureFile, JSON.stringify(exported.fixture, null, 2), 'utf8');

      const out = execFileSync(
        process.execPath,
        [
          join(REPO_ROOT, 'bin', 'agent-os.mjs'),
          'eval',
          'ablate',
          fixtureFile,
          '--toggle',
          'disablePerStepLlmReviewer',
          '--mock',
          '--json',
        ],
        { encoding: 'utf8', cwd: REPO_ROOT },
      );
      const parsed = JSON.parse(out) as { ok: boolean; schema: string; executionMode: string; qualifiesForRouting: boolean; tokenCostDeltaPct: number };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.schema, HARNESS_ABLATION_REPORT_SCHEMA);
      assert.equal(parsed.executionMode, 'mock');
      assert.equal(parsed.qualifiesForRouting, false);
      assert.ok(parsed.tokenCostDeltaPct < 0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  console.log('\nALL 4/4 SPRINT 22.1.0 HARNESS ABLATION LAB CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('verify-eval-ablation failed:', err);
  process.exit(1);
});
