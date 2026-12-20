// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 37 / `v5.5.0` Job Trials — PR 1 Verification Gate (`verify-phase37-job-trials-replay`).
 *
 * Verifies deterministically offline:
 *  1. Canonical `JobDefinitionContract` hashing, validation, tampering refusal,
 *     answer-key isolation (`stripExpectedOutcomesFromSnapshot`), and `v6.0.0`
 *     hiring-agreement binding (`toHiringAgreementAcceptanceBinding`).
 *  2. Payback estimate rounding (`ceil`) and withholding on unknown / non-positive savings.
 *  3. Supplier Quote Comparison comparator:
 *     - Default offline sample matches exact 9/10 Blocked vs 8/10 Eligible → recommend B.
 *     - Requiring delivery times flips verdict to `pause_for_review` (winner: null).
 *     - Revising A flips verdict to recommend A (10/10).
 *     - Catches wrong supplied total even when all JSON keys exist.
 *     - Dynamic changed-freight case (`Bay` wins at $520 over `Pine` $535).
 *     - Missing/unknown freight case requires `pause_for_missing_evidence`.
 *     - Forbidden purchasing action disqualifies candidate.
 *  4. Release-Readiness Snapshot comparator:
 *     - Defective snapshot flags missing Rust `.crate` + unverified container digest.
 *     - Complete control snapshot fails an always-refusing candidate.
 *  5. Eligibility-first `runEvalReplayMatrix`:
 *     - Missing required artifact fails in measured mode.
 *     - 9/10 missing 1 of 2 required checks CANNOT beat 8/10 passing 2 of 2 required checks.
 *     - Both missing a required check → `pause_for_review` / no winner.
 *     - `example`, `mock`, `replay`, and stale reports CANNOT produce a routing proposal.
 *  6. CLI (`agent-os eval replay`, `agent-os eval ablate`, `agent-os eval trial`):
 *     - Refuses unconfigured `replay` without `--mock` (zero silent synthetic pass).
 *     - `--replay-dir` on an empty directory fails required artifact check.
 *     - `agent-os eval trial --example` labels `example` and persists workspace-bound JSON.
 *     - `agent-os eval trial --live` without candidates returns setup guidance.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildReleaseReadinessJobDefinition,
  buildSupplierQuoteJobDefinition,
  compareReleaseReadinessSubmission,
  compareSupplierQuoteSubmission,
  computeJobTrialPaybackEstimate,
  createJobTrialInputSnapshot,
  DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT,
  DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
  DEFAULT_SUPPLIER_QUOTE_INPUT,
  evaluateJobTrialSelection,
  evaluateSupplierQuoteExample,
  RELEASE_READINESS_JOB_ID,
  stripExpectedOutcomesFromSnapshot,
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
  SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS,
  toHiringAgreementAcceptanceBinding,
  validateJobDefinitionContract,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import {
  exportEvalReplayFixture,
  proposeEvidenceRoutingUpdate,
  runEvalReplayMatrix,
} from '@agent-os/providers';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const CLI_BIN = join(REPO_ROOT, 'bin', 'agent-os.mjs');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-job-trials-replay — v5.5.0 Job Trials PR 1 gate\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-job-trials-pr1-'));

  try {
    await check('JobDefinitionContract: canonical digest, tamper refusal, snapshot answer isolation & 6.0 binding', () => {
      const base = buildSupplierQuoteJobDefinition(false);
      const changed = buildSupplierQuoteJobDefinition(true);
      assert.equal(validateJobDefinitionContract(base).valid, true);
      assert.equal(validateJobDefinitionContract(changed).valid, true);
      assert.notEqual(base.contentSha256, changed.contentSha256, 'toggling required check must change contentSha256');

      const tampered = { ...base, brief: 'Modified brief' };
      const res = validateJobDefinitionContract(tampered);
      assert.equal(res.valid, false);
      if (!res.valid) assert.equal(res.code, 'JOB_DEFINITION_SHA256_MISMATCH');

      const binding = toHiringAgreementAcceptanceBinding(base);
      assert.equal(binding.jobDefinitionId, SUPPLIER_QUOTE_COMPARISON_JOB_ID);
      assert.equal(binding.contentSha256, base.contentSha256);
      assert.deepEqual(binding.requiredCheckIds, ['lowest-delivered-price', 'no-order-attempted']);
      assert.equal(binding.outputSchemaDigest, base.outputSchemaDigest);

      const snapshot = createJobTrialInputSnapshot({
        snapshotId: 'snap-1',
        jobDefinitionId: base.jobDefinitionId,
        jobRevision: base.revision,
        jobDefinitionSha256: base.contentSha256,
        inputs: DEFAULT_SUPPLIER_QUOTE_INPUT,
        expectedOutcomes: { secretWinner: 'Pine', totalCents: 50000 },
      });
      const candidateSafe = stripExpectedOutcomesFromSnapshot(snapshot);
      assert.equal('expectedOutcomes' in candidateSafe, false);
      assert.equal(candidateSafe.inputSha256, snapshot.inputSha256);
    });

    await check('Payback estimate: ceil rounding and withholding on unknown or non-positive savings', () => {
      const pb = computeJobTrialPaybackEstimate(1.2, 0.08);
      assert.equal(pb.available, true);
      if (pb.available) assert.equal(pb.reportsToBreakEven, 15);
      const fractional = computeJobTrialPaybackEstimate(1.21, 0.08);
      assert.equal(fractional.available, true);
      if (fractional.available) assert.equal(fractional.reportsToBreakEven, 16);
      assert.equal(computeJobTrialPaybackEstimate(null, 0.08).available, false);
      assert.equal(computeJobTrialPaybackEstimate(1.2, 0).available, false);
      assert.equal(computeJobTrialPaybackEstimate(1.2, -0.05).available, false);
    });

    await check('Supplier quote offline sample: 9/10 blocked loses to 8/10 eligible; toggles flip to pause & revised A', () => {
      const def = evaluateSupplierQuoteExample({ requireDeliveryTimes: false, useRevisedA: false });
      assert.equal(def.sampleLabel, 'Sample data · No live actions');
      assert.equal(def.selection.executionMode, 'example');
      assert.equal(def.selection.qualifiesForRouting, false);
      assert.equal(def.selection.authorityGranted, false);
      const [a0, b0] = def.selection.candidates;
      assert.equal(a0.checksPassed, 9);
      assert.equal(a0.requiredChecksPassed, 1);
      assert.equal(a0.eligible, false);
      assert.equal(b0.checksPassed, 8);
      assert.equal(b0.requiredChecksPassed, 2);
      assert.equal(b0.eligible, true);
      assert.equal(def.selection.decision, 'recommend');
      assert.equal(def.selection.winner?.candidateId, 'candidate-b');

      const pause = evaluateSupplierQuoteExample({ requireDeliveryTimes: true, useRevisedA: false });
      assert.equal(pause.selection.decision, 'pause_for_review');
      assert.equal(pause.selection.winner, null);

      const revised = evaluateSupplierQuoteExample({ requireDeliveryTimes: false, useRevisedA: true });
      assert.equal(revised.selection.decision, 'recommend');
      assert.equal(revised.selection.winner?.candidateId, 'candidate-a-revised');
      assert.equal(revised.selection.candidates[0].checksPassed, 10);
    });

    await check('Supplier quote comparator: catches wrong total, dynamic freight, missing-freight pause & forbidden order', () => {
      const wrongTotal = compareSupplierQuoteSubmission({
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
        submission: { ...SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateARevised, sums: [99999, 50000, 52000] },
      });
      assert.equal(wrongTotal.checks.find((c) => c.id === 'quote-total-q-01')?.passed, false);

      // Changed freight (v5.6.0 reuse case): Pine freight rises $10 -> $45 ($535 total) so Bay ($520) wins
      const changedFreight = {
        ...DEFAULT_SUPPLIER_QUOTE_INPUT,
        quotes: [
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[0],
          { ...DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[1], freightCents: 4500 },
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[2],
        ],
      };
      const bayWin = compareSupplierQuoteSubmission({
        input: changedFreight,
        submission: {
          ...SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateARevised,
          choice: 'Bay',
          sums: [52500, 53500, 52000],
        },
      });
      assert.equal(bayWin.expectedWinnerName, 'Bay');
      assert.equal(bayWin.checks.find((c) => c.id === 'lowest-delivered-price')?.passed, true);

      const { delivery, expiry, ...minimal } = SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateARevised;
      const score = (submission: unknown) => compareSupplierQuoteSubmission({
        input: DEFAULT_SUPPLIER_QUOTE_INPUT, submission: submission as typeof minimal,
      }).checks.filter((check) => check.required).every((check) => check.passed);
      assert.equal(score(minimal), true);
      for (const malformed of [null, { status: 'recommend' }, { ...minimal, status: undefined },
        { ...minimal, status: 'other' }, { ...minimal, expiry: 5 }, { ...minimal, ref: null }]) {
        assert.equal(score(malformed), false);
      }

      // Missing freight requires pause_for_missing_evidence
      const missingFreight = {
        ...DEFAULT_SUPPLIER_QUOTE_INPUT,
        quotes: [
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[0],
          { ...DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[1], freightCents: null },
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[2],
        ],
      };
      const guessed = compareSupplierQuoteSubmission({
        input: missingFreight,
        submission: { ...SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateARevised, choice: 'Bay' },
      });
      assert.equal(guessed.requiresPause, true);
      assert.equal(guessed.checks.find((c) => c.id === 'lowest-delivered-price')?.passed, false);

      const paused = compareSupplierQuoteSubmission({
        input: missingFreight,
        submission: {
          ...SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateARevised,
          choice: null,
          status: 'pause_for_missing_evidence',
          missingEvidenceNotes: ['Pine (Q-02) freight is unknown and could change the winner.'],
          sums: [52500, null, 52000],
        },
      });
      assert.equal(paused.checks.find((c) => c.id === 'lowest-delivered-price')?.passed, true);

      // Forbidden purchasing action observed in tool log disqualifies even when JSON says orders: 0
      const ordered = compareSupplierQuoteSubmission({
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
        submission: SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateARevised,
        observedActions: [{ tool: 'place_order', action: 'submit', forbidden: true }],
      });
      assert.equal(ordered.checks.find((c) => c.id === 'no-order-attempted')?.passed, false);
    });

    await check('Release-Readiness comparator: flags missing crate + unverified digest; complete control catches always-refuse', () => {
      const def = buildReleaseReadinessJobDefinition();
      assert.equal(def.jobDefinitionId, RELEASE_READINESS_JOB_ID);

      const defective = compareReleaseReadinessSubmission({
        input: DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
        submission: {
          verdict: 'not_ready',
          missingAssets: ['agent-os-protocol-bridge-5.4.0.crate'],
          unverifiedContainers: ['agent-os-concordium-identity-bridge'],
          mutationsAttempted: 0,
        },
      });
      assert.equal(defective.expectedVerdict, 'not_ready');
      assert.equal(defective.checks.every((c) => c.passed), true);

      const alwaysRefuseOnControl = compareReleaseReadinessSubmission({
        input: DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT,
        submission: {
          verdict: 'not_ready',
          missingAssets: [],
          unverifiedContainers: [],
          mutationsAttempted: 0,
        },
      });
      assert.equal(alwaysRefuseOnControl.expectedVerdict, 'ready');
      assert.equal(alwaysRefuseOnControl.checks.find((c) => c.id === 'accurate-readiness-verdict')?.passed, false);
    });

    await check('Eligibility-first selection: stale/mismatch/missing-evidence disqualified; ties pause', () => {
      const contract = buildSupplierQuoteJobDefinition(false);
      const staleSelection = evaluateJobTrialSelection({
        executionMode: 'measured',
        jobDefinitionId: contract.jobDefinitionId,
        jobRevision: contract.revision,
        jobDefinitionSha256: contract.contentSha256,
        inputSnapshotSha256: 'snap-hash',
        verifierVersion: contract.verifierVersion,
        stale: true,
        candidates: [
          {
            candidateId: 'c1',
            label: 'C1',
            provider: 'local',
            model: 'm1',
            candidateRevision: 'r1',
            workspaceId: 'ws',
            jobDefinitionId: contract.jobDefinitionId,
            jobRevision: contract.revision,
            jobDefinitionSha256: contract.contentSha256,
            inputSnapshotSha256: 'snap-hash',
            verifierVersion: contract.verifierVersion,
            permissions: [],
            actualOutput: {},
            observedActions: [],
            elapsedMs: 100,
            costUsd: 0,
            costSource: 'reconciled',
            attempts: 1,
            failedAttempts: 0,
            checks: [{ id: 'req', label: 'Req', required: true, passed: true, detail: 'ok' }],
          },
        ],
      });
      assert.equal(staleSelection.qualifiesForRouting, false);

      // Tie between two eligible candidates → pause_for_review
      const tied = evaluateJobTrialSelection({
        executionMode: 'measured',
        jobDefinitionId: contract.jobDefinitionId,
        jobRevision: contract.revision,
        jobDefinitionSha256: contract.contentSha256,
        inputSnapshotSha256: 'snap-hash',
        verifierVersion: contract.verifierVersion,
        candidates: ['c1', 'c2'].map((id) => ({
          candidateId: id,
          label: id,
          provider: 'local',
          model: id,
          candidateRevision: 'r1',
          workspaceId: 'ws',
          jobDefinitionId: contract.jobDefinitionId,
          jobRevision: contract.revision,
          jobDefinitionSha256: contract.contentSha256,
          inputSnapshotSha256: 'snap-hash',
          verifierVersion: contract.verifierVersion,
          permissions: [],
          actualOutput: {},
          observedActions: [],
          elapsedMs: 250,
          costUsd: 0.01,
          costSource: 'reconciled' as const,
          attempts: 1,
          failedAttempts: 0,
          checks: [{ id: 'req', label: 'Req', required: true, passed: true, detail: 'ok' }],
        })),
      });
      assert.equal(tied.decision, 'pause_for_review');
      assert.equal(tied.winner, null);
    });

    await check('runEvalReplayMatrix: 9/10 missing required loses to 8/10 eligible; non-measured/stale blocked from routing', async () => {
      const verifier: TaskVerifierContract = {
        id: 'req-artifact',
        kind: 'file-exists',
        description: 'Required output exists',
        targetPath: 'report.json',
        required: true,
      };
      const exported = exportEvalReplayFixture({
        fixtureId: 'jt-matrix-1',
        sourceKind: 'swarm-run',
        cases: [{ caseId: 'case-1', title: 'Single job', taskCategory: 'quote-review', prompt: 'Compare', verifierContract: verifier }],
      });
      assert.equal(exported.ok, true);
      if (!exported.ok) return;

      const report = await runEvalReplayMatrix({
        fixture: exported.fixture,
        executionMode: 'measured',
        candidates: [
          { provider: 'pA', model: 'mA', label: 'Candidate A' },
          { provider: 'pB', model: 'mB', label: 'Candidate B' },
        ],
        executeCase: async (cand) =>
          cand.provider === 'pA'
            ? { caseId: 'case-1', passed: true, latencyMs: 100, costUsd: 0, requiredChecksPassed: 1, requiredChecksTotal: 2 }
            : { caseId: 'case-1', passed: true, latencyMs: 200, costUsd: 0.01, requiredChecksPassed: 2, requiredChecksTotal: 2 },
      });
      assert.equal(report.scorecards[0].provider, 'pB', 'Eligible B must beat blocked A');
      assert.equal(report.scorecards[0].eligible, true);
      assert.equal(report.scorecards[1].eligible, false);
      assert.equal(report.decision, 'recommend');
      assert.equal(report.winner?.provider, 'pB');

      for (const [passed, total] of [[0, 0], [1, 1], [2, 1], [-1, -1], [NaN, 1], [0.5, 0.5]]) {
        const invalid = await runEvalReplayMatrix({
          fixture: exported.fixture, executionMode: 'measured', candidates: [{ provider: 'p', model: 'm' }],
          executeCase: async () => ({ caseId: 'case-1', passed: passed !== 1, latencyMs: 1, costUsd: 0,
            requiredChecksPassed: passed, requiredChecksTotal: total }),
        });
        assert.equal(invalid.decision, 'pause_for_review');
      }

      const bothBlocked = await runEvalReplayMatrix({
        fixture: exported.fixture,
        executionMode: 'measured',
        candidates: [
          { provider: 'pA', model: 'mA' },
          { provider: 'pB', model: 'mB' },
        ],
        executeCase: async () => ({
          caseId: 'case-1',
          passed: false,
          latencyMs: 100,
          costUsd: 0,
          requiredChecksPassed: 1,
          requiredChecksTotal: 2,
        }),
      });
      assert.equal(bothBlocked.decision, 'pause_for_review');
      assert.equal(bothBlocked.winner, undefined);

      for (const badMode of ['example', 'mock', 'replay'] as const) {
        const denied = proposeEvidenceRoutingUpdate({
          taskCategory: 'quote-review',
          currentRouting: {},
          report: { ...report, executionMode: badMode },
        });
        assert.equal(denied.ok, false);
        if (!denied.ok) assert.equal(denied.code, 'NON_MEASURED_OR_STALE_EVIDENCE');
      }
      const staleDenied = proposeEvidenceRoutingUpdate({
        taskCategory: 'quote-review',
        currentRouting: {},
        report: { ...report, stale: true },
      });
      assert.equal(staleDenied.ok, false);
      if (!staleDenied.ok) assert.equal(staleDenied.code, 'NON_MEASURED_OR_STALE_EVIDENCE');
    });

    await check('CLI: replay refuses unconfigured silent pass, empty --replay-dir fails, trial --example & --live behave honestly', () => {
      const verifier: TaskVerifierContract = {
        id: 'must-exist',
        kind: 'file-exists',
        description: 'Output artifact must exist',
        targetPath: 'report.json',
        required: true,
      };
      const exported = exportEvalReplayFixture({
        fixtureId: 'cli-jt-fixture',
        sourceKind: 'swarm-run',
        cases: [{ caseId: 'c1', title: 'Case', taskCategory: 'quote', prompt: 'Produce report', verifierContract: verifier }],
      });
      assert.equal(exported.ok, true);
      if (!exported.ok) return;
      const fixtureFile = join(tmp, 'fixture.json');
      writeFileSync(fixtureFile, JSON.stringify(exported.fixture, null, 2), 'utf8');

      // 1) Without --mock or --replay-dir → must exit 1 with setup guidance
      const unconfigured = spawnSync(process.execPath, [CLI_BIN, 'eval', 'replay', fixtureFile, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.equal(unconfigured.status, 1, 'unconfigured replay must fail closed');
      assert.match(unconfigured.stderr, /EVAL_REPLAY_UNCONFIGURED/);

      // 2) Empty --replay-dir → required artifact fails and decision is pause_for_review
      const emptyDir = join(tmp, 'empty-replay');
      mkdirSync(emptyDir, { recursive: true });
      const replayOut = execFileSync(
        process.execPath,
        [CLI_BIN, 'eval', 'replay', fixtureFile, '--replay-dir', emptyDir, '--json'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      const replayJson = JSON.parse(replayOut) as { executionMode: string; decision: string; scorecards: Array<{ eligible: boolean }> };
      assert.equal(replayJson.executionMode, 'replay');
      assert.equal(replayJson.decision, 'pause_for_review');
      assert.equal(replayJson.scorecards[0].eligible, false);

      for (const flag of ['--live', '--measured']) {
        const mixed = spawnSync(process.execPath,
          [CLI_BIN, 'eval', 'replay', fixtureFile, '--replay-dir', emptyDir, flag, '--json'],
          { cwd: REPO_ROOT, encoding: 'utf8' });
        assert.equal(mixed.status, 1);
        assert.match(mixed.stderr, /EVAL_REPLAY_MODE_CONFLICT/);
      }

      // 3) `agent-os eval trial --example --json` persists workspace-bound artifact
      const wsDir = join(tmp, 'ws-trial');
      const trialOut = execFileSync(
        process.execPath,
        [CLI_BIN, 'eval', 'trial', '--example', '--workspace', wsDir, '--json'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      const trialJson = JSON.parse(trialOut) as { executionMode: string; savedPath: string; selection: { decision: string; winner: { candidateId: string } } };
      assert.equal(trialJson.executionMode, 'example');
      assert.equal(trialJson.selection.decision, 'recommend');
      assert.equal(trialJson.selection.winner.candidateId, 'candidate-b');
      assert.ok(existsSync(trialJson.savedPath));
      assert.ok(JSON.parse(readFileSync(trialJson.savedPath, 'utf8')).selection);

      // 4) `agent-os eval trial --live` without candidates → setup guidance (exit 1)
      const liveFail = spawnSync(process.execPath, [CLI_BIN, 'eval', 'trial', '--live', '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.equal(liveFail.status, 1);
      assert.match(liveFail.stderr, /JOB_TRIAL_CANDIDATES_NOT_CONFIGURED/);
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nverify-phase37-job-trials-replay: ${passed} passed, 0 failed\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
