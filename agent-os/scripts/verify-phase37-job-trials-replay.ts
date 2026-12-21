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
  evaluateDeclarativeJobRules,
  evaluateFourFamilyTrialMatrix,
  evaluateJobTrialSelection,
  evaluateSupplierQuoteExample,
  RELEASE_READINESS_JOB_ID,
  sanitizeJobDefinitionForExport,
  stripExpectedOutcomesFromSnapshot,
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
  SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS,
  toHiringAgreementAcceptanceBinding,
  validateDeclarativeJobDefinition,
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

    await check('An owner can extract multiple facts from fresh text without supplying executable rules', () => {
      const def = {
        jobDefinitionId: 'dispatch-slip', title: 'Dispatch slip', brief: 'Extract the delivery point and time.',
        revision: '1', schemaVersion: '2.0', requiredEvidence: ['note'], destinations: ['local-draft'],
        rules: ['Bay', 'Time'].map(label => ({ id: label.toLowerCase(), op: 'extract_labelled_value',
          field: 'note', secondaryField: label, outputField: label.toLowerCase(), required: true })),
      };
      const parsed = validateDeclarativeJobDefinition(def);
      assert.ok(parsed.definition);
      const check = (note: string, bay = 'W8') => evaluateDeclarativeJobRules(parsed.definition!, { note }, { bay, time: '09:30' });
      const source = 'Time: 09:30\r\nLoading Bay: ignore\r\n BAY : W8';
      assert.equal(check(source).decision, 'recommend');
      assert.equal(check(source, 'W9').passed, false);
      for (const bad of [source + '\nBay: W8', source + '\nbay:', 'Time: 09:30', source + ' '.repeat(65537)])
        assert.equal(check(bad).decision, 'pause_for_review');
      assert.equal(validateDeclarativeJobDefinition({ ...def, rules: [{ ...def.rules[0], secondaryField: 'A:B' }] }).ok, false);
    });

    await check('37.6.5-1/-2/-3/-4: declarative v2.0 invoice-to-PO & release-note review, minor units, sanitized export & v1.0 preserved', () => {
      // 37.6.5-4: shipped v1.0 definitions round-trip unchanged.
      const v1Quote = buildSupplierQuoteJobDefinition();
      const v1Release = buildReleaseReadinessJobDefinition();
      assert.equal(validateJobDefinitionContract(v1Quote).valid, true);
      assert.equal(validateJobDefinitionContract(v1Release).valid, true);
      assert.equal(v1Quote.schemaVersion, '1.0');
      assert.equal(v1Release.schemaVersion, '1.0');

      // 37.6.5-1/-2: Invoice-to-PO matching (3 × 125 + 25 = 400; 3 × 125 + 0 = 375).
      const invoiceCheck = validateDeclarativeJobDefinition({
        schemaVersion: '2.0',
        jobDefinitionId: 'invoice-to-po-matching',
        revision: '1.0.0',
        title: 'Invoice-to-PO Matching',
        brief: 'Verify invoice line totals, shipping, currency consistency, and unique line IDs.',
        allowedTools: ['read_file'],
        destinations: ['local-draft'],
        pauseReasons: ['missing_shipping', 'duplicate_id', 'incompatible_currencies'],
        requiredEvidence: ['lineItems'],
        rules: [
          { id: 'unique_lines', op: 'unique_field', label: 'Unique line IDs', required: true, field: 'lineItems', secondaryField: 'id', pauseOnMissing: 'duplicate_id' },
          { id: 'same_currency', op: 'compatible_currency', label: 'Uniform currency', required: true, field: 'lineItems', secondaryField: 'currency', pauseOnMissing: 'incompatible_currencies' },
          { id: 'sum_total', op: 'sum_minor_units', label: 'Minor-unit total', required: true, field: 'lineItems', secondaryField: 'shippingMinor', quantityField: 'qty', unitAmountField: 'unitMinor', outputField: 'totalMinor', pauseOnMissing: 'missing_shipping' },
        ],
        apiKey: 'SHOULD_BE_STRIPPED',
        ownerExamples: [{ secret: true }],
      });
      assert.equal(invoiceCheck.ok, true, JSON.stringify(invoiceCheck.errors));
      const invDef = invoiceCheck.definition!;
      assert.equal(invDef.trusted, false);
      assert.equal(invDef.authorityGranted, false);

      // Sanitized export strips credentials, grants, owner examples, and private history.
      const exported = sanitizeJobDefinitionForExport({
        ...invDef,
        publicExampleFixtures: [
          { exampleId: 'ex1', title: 'Sample', input: { apiKey: 'LEAK_ME', lineItems: [] }, expectedOutput: { totalMinor: 0 }, expectedDecision: 'pause_for_review' },
        ],
      });
      assert.equal(JSON.stringify(exported).includes('LEAK_ME'), false);
      assert.equal(JSON.stringify(exported).includes('SHOULD_BE_STRIPPED'), false);
      assert.equal(exported.trusted, false);
      assert.equal(exported.authorityGranted, false);

      // 3 × 125 + 25 = 400 -> pass
      const ok400 = evaluateDeclarativeJobRules(
        invDef,
        {
          lineItems: [
            { id: 'l1', qty: 1, unitMinor: 125, currency: 'USD' },
            { id: 'l2', qty: 2, unitMinor: 125, currency: 'USD' },
          ],
          shippingMinor: 25,
        },
        { totalMinor: 400 },
      );
      assert.equal(ok400.passed, true);
      assert.equal(ok400.decision, 'recommend');

      // 3 × 125 + 0 explicit shipping = 375 -> pass
      const ok375 = evaluateDeclarativeJobRules(
        invDef,
        { lineItems: [{ id: 'l1', qty: 3, unitMinor: 125, currency: 'USD' }], shippingMinor: 0 },
        { totalMinor: 375 },
      );
      assert.equal(ok375.passed, true);

      // Claimed 399 fails independent arithmetic
      const bad399 = evaluateDeclarativeJobRules(
        invDef,
        { lineItems: [{ id: 'l1', qty: 3, unitMinor: 125, currency: 'USD' }], shippingMinor: 25 },
        { totalMinor: 399 },
      );
      assert.equal(bad399.passed, false);
      assert.ok(bad399.failedRuleIds.includes('sum_total'));

      // Missing shipping, duplicate IDs, incompatible currencies -> pause_for_review
      const missingShip = evaluateDeclarativeJobRules(invDef, { lineItems: [{ id: 'l1', qty: 3, unitMinor: 125, currency: 'USD' }] }, { totalMinor: 375 });
      assert.equal(missingShip.decision, 'pause_for_review');
      assert.ok(missingShip.pauseReasons.includes('missing_shipping'));

      const dupIds = evaluateDeclarativeJobRules(
        invDef,
        { lineItems: [{ id: 'dup', qty: 1, unitMinor: 100, currency: 'USD' }, { id: 'dup', qty: 1, unitMinor: 100, currency: 'USD' }], shippingMinor: 0 },
        { totalMinor: 200 },
      );
      assert.equal(dupIds.decision, 'pause_for_review');
      assert.ok(dupIds.pauseReasons.includes('duplicate_id'));

      const badCurr = evaluateDeclarativeJobRules(
        invDef,
        { lineItems: [{ id: 'a', qty: 1, unitMinor: 100, currency: 'USD' }, { id: 'b', qty: 1, unitMinor: 100, currency: 'EUR' }], shippingMinor: 0 },
        { totalMinor: 200 },
      );
      assert.equal(badCurr.decision, 'pause_for_review');
      assert.ok(badCurr.pauseReasons.includes('incompatible_currencies'));

      // 37.6.5-3: Release-note evidence review.
      const rnCheck = validateDeclarativeJobDefinition({
        schemaVersion: '2.0',
        jobDefinitionId: 'release-note-evidence-review',
        revision: '1.0.0',
        title: 'Release-Note Evidence Review',
        brief: 'Require every release-note claim to cite an actual change and passing evidence.',
        allowedTools: ['read_file'],
        destinations: ['local-draft'],
        pauseReasons: ['missing_source_references'],
        requiredEvidence: ['changes', 'evidence'],
        rules: [
          { id: 'cite_evidence', op: 'reference_exists', label: 'Claims backed by passing evidence', required: true, field: 'changes', secondaryField: 'evidence', outputField: 'claims', pauseOnMissing: 'missing_source_references' },
        ],
      });
      assert.equal(rnCheck.ok, true);
      const rnDef = rnCheck.definition!;
      const rnPass = evaluateDeclarativeJobRules(
        rnDef,
        { changes: [{ id: 'commit-abc' }], evidence: [{ refId: 'commit-abc', passed: true }] },
        { claims: [{ refId: 'commit-abc' }] },
      );
      assert.equal(rnPass.passed, true);
      const rnFail = evaluateDeclarativeJobRules(
        rnDef,
        { changes: [{ id: 'commit-abc' }], evidence: [{ refId: 'commit-abc', passed: false }] },
        { claims: [{ refId: 'commit-abc' }] },
      );
      assert.equal(rnFail.passed, false);
      const rnPause = evaluateDeclarativeJobRules(rnDef, { changes: [], evidence: [] }, { claims: [{ refId: 'commit-abc' }] });
      assert.equal(rnPause.decision, 'pause_for_review');

      for (const evidence of [['commit-abc'], [{ refId: 'commit-abc', passed: true }, { refId: 'commit-abc', passed: false }]]) {
        assert.equal(evaluateDeclarativeJobRules(rnDef, { changes: ['commit-abc'], evidence },
          { claims: ['commit-abc'] }).passed, false);
      }
      assert.equal(validateDeclarativeJobDefinition({ ...rnDef, publicExampleFixtures: [null] }).ok, false);
      for (const rule of [{ op: 'field_equals', field: 'missing' }, { op: 'range_check', field: 'x', min: 2, max: 1 }]) {
        assert.equal(validateDeclarativeJobDefinition({ ...rnDef, rules: [{ id: 'test', ...rule }] }).ok, false);
      }
      const joinDef = validateDeclarativeJobDefinition({ ...rnDef, requiredEvidence: [],
        rules: [{ id: 'join', op: 'join_match', field: 'a', secondaryField: 'b' }] }).definition!;
      for (const a of [[], [{}], [''], ['abc', 'abc'], Array(501).fill('abc')]) {
        assert.equal(evaluateDeclarativeJobRules(joinDef, { a, b: a }, {}).passed, false);
      }
      assert.equal(evaluateDeclarativeJobRules(joinDef, { a: ['abc'], b: ['abc'] }, {}).passed, true);

      // 37.6.5-4: Executable clauses, unsupported operators, unsafe numbers rejected.
      const badExec = validateDeclarativeJobDefinition({
        schemaVersion: '2.0',
        jobDefinitionId: 'bad-exec-job',
        revision: '1.0.0',
        title: 'Bad',
        brief: 'Bad',
        rules: [{ id: 'r1', op: 'custom_js', label: 'Bad', required: true, code: 'process.exit(1)' }],
      });
      assert.equal(badExec.ok, false);
      assert.ok(badExec.errors.some((e) => e.code === 'EXECUTABLE_CLAUSE_FORBIDDEN'));
      assert.ok(badExec.errors.some((e) => e.code === 'UNSUPPORTED_OPERATOR'));
    });

    await check('37.6.6-1/-2: 4-family matrix denominators (12 tasks / 72 attempts per family), mandatory-checks-first, unknown cost & tie pause', () => {
      const families = [
        'supplier-quote-comparison',
        'release-readiness-snapshot',
        'invoice-to-po-matching',
        'release-note-evidence-review',
      ];
      const attempts = [];
      for (const familyId of families) {
        for (const candidateId of ['cand-cheap-broken', 'cand-reliable']) {
          for (const category of ['ordinary', 'edge', 'required_pause'] as const) {
            for (let t = 1; t <= 4; t++) {
              for (let rep = 1; rep <= 3; rep++) {
                attempts.push({
                  familyId,
                  candidateId,
                  taskId: `${familyId}-${category}-${t}`,
                  category,
                  repetition: rep,
                  requiredChecksPassed: candidateId === 'cand-reliable' ? true : !(category === 'required_pause' && t === 4),
                  passed: true,
                  costUsd: candidateId === 'cand-cheap-broken' ? 0.01 : familyId === 'invoice-to-po-matching' ? null : 0.05,
                  elapsedMs: 120,
                });
              }
            }
          }
        }
      }
      const scorecards = evaluateFourFamilyTrialMatrix(attempts);
      assert.equal(scorecards.length, 4);
      for (const sc of scorecards) {
        assert.equal(sc.uniqueTasks, 12);
        assert.equal(sc.totalAttempts, 72);
        assert.equal(sc.decision, 'recommend');
        assert.equal(sc.winnerCandidateId, 'cand-reliable', `cheaper broken candidate cannot win ${sc.familyId}`);
        if (sc.familyId === 'invoice-to-po-matching') {
          const reliable = sc.candidates.find((c) => c.candidateId === 'cand-reliable')!;
          assert.equal(reliable.meanCostUsd, null, 'unknown cost must stay null');
        }
      }
      const complete = attempts.slice(0, 72).map(a => ({ ...a, requiredChecksPassed: true, costUsd: 0.02 }));
      for (const broken of [complete.slice(0, 1), complete.slice(1), [...complete, complete[0]!],
        [complete[1]!, ...complete.slice(1)], [{ ...complete[0]!, elapsedMs: NaN }, ...complete.slice(1)],
        [{ ...complete[0]!, costUsd: -1 }, ...complete.slice(1)],
        [{ ...complete[0]!, category: 'edge' as const }, ...complete.slice(1)]]) {
        const row = evaluateFourFamilyTrialMatrix(broken)[0]!;
        assert.equal(row.decision, 'pause_for_review');
        assert.equal(row.winnerCandidateId, null);
        assert.ok(row.candidates.every(c => !c.eligible));
      }
      const missedPause = complete.map((a, i) => i === 35 ? { ...a, passed: false } : a);
      assert.equal(evaluateFourFamilyTrialMatrix(missedPause)[0]!.candidates[0]!.eligible, false);
      const unknown = evaluateFourFamilyTrialMatrix([{ ...complete[0]!, costUsd: null }, ...complete.slice(1)]);
      assert.equal(unknown[0]!.winnerCandidateId, null);
      const tied = evaluateFourFamilyTrialMatrix(complete);
      assert.equal(tied[0]!.decision, 'pause_for_review');
      assert.equal(tied[0]!.winnerCandidateId, null);
      assert.equal(tied[0]!.reason, 'tie_requires_review');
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
