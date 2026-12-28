#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 52 (Sprint 52.0.1 / P19) — Verification Gate for Orthogonal Content Types vs
 * Evaluation Partitions, Transitive Group-Before-Split, Locked Held-Out Isolation,
 * Diagnostic-Only N-Gram Overlap, Immediate Cascading Withdrawal Quarantine & Crash Recovery,
 * and Calibrated Abstention / Escalation Metrics.
 */

import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ForgeError,
  LOCKED_TEST_PARTITION_FORBIDDEN_CODE,
  PARTITION_STATE_OUTSIDE_WORKSPACE_CODE,
  PartitionedDatasetStore,
  SOURCE_WITHDRAWN_QUARANTINED_CODE,
  evaluateCalibratedAbstention,
  type PartitionCandidateRecord,
} from '@agent-os/forge';

function makeRights(overrides: Partial<PartitionCandidateRecord['rights']> = {}): PartitionCandidateRecord['rights'] {
  return {
    rightsStatus: 'owned_permitted',
    licenseSpdx: 'Apache-2.0',
    ownerConsentGrantId: 'pfgr_owner_001',
    sourceOrigin: 'project-reviewed-history',
    sourceProviderId: 'ollama',
    ...overrides,
  };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 52 (Sprint 52.0.1 / P19) — Data Partitions, Withdrawal Quarantine & Calibrated Abstention ===');
  const root = mkdtempSync(join(tmpdir(), 'aos-phase52-p19-'));
  const wsDir = join(root, 'workspace');
  const privateStateDir = join(root, 'private-state');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(privateStateDir, { recursive: true, mode: 0o700 });

  try {
    // ── CASE 1: Out-of-workspace state boundary + Orthogonal content types × partitions + Transitive group-before-split ──
    assert.throws(
      () => new PartitionedDatasetStore({ stateFile: join(wsDir, 'leaked.json'), workspaceDir: wsDir }),
      (err: unknown) => err instanceof ForgeError && err.code === PARTITION_STATE_OUTSIDE_WORKSPACE_CODE,
      'State file inside project workspace must fail closed',
    );

    assert.throws(() => new PartitionedDatasetStore({ stateFile: join(wsDir, '..private', 'state.json'), workspaceDir: wsDir }), ForgeError);
    const stateFile = join(privateStateDir, 'partitions.json');
    const store = new PartitionedDatasetStore({ stateFile, workspaceDir: wsDir });

    const candidates: PartitionCandidateRecord[] = [
      // Connected chain A: Issue-10 -> src-a1 -> fork src-a2 -> derived src-a3 (must all land in ONE partition!)
      {
        sourceId: 'src-a1',
        sourceRevision: 1,
        projectId: 'proj-52',
        contentType: 'sft_verified',
        issueId: 'ISSUE-10',
        prompt: 'Fix timeout retry loop with exponential backoff and structured diagnostics.',
        response: 'Use bounded backoff with jitter and emit retry attempt metadata.',
        reviewed: true,
        rights: makeRights(),
      },
      {
        sourceId: 'src-a2',
        sourceRevision: 1,
        projectId: 'proj-52',
        contentType: 'preferences_clean',
        forkOriginId: 'src-a1',
        prompt: 'Refactor retry loop backoff handling for deterministic timeouts.',
        chosen: 'Bounded backoff with explicit abort signal checks.',
        rejected: 'Unbounded while(true) sleep retry loop.',
        reviewed: true,
        rights: makeRights(),
      },
      {
        sourceId: 'src-a3',
        sourceRevision: 1,
        projectId: 'proj-52',
        contentType: 'rollouts',
        derivedFromSourceId: 'src-a2',
        prompt: 'Verify timeout retry loop under simulated socket reset.',
        rolloutTrace: 'step 1: run unit check; step 2: confirm bounded retry passes',
        reviewed: true,
        rights: makeRights(),
      },
      // Separate group B (preferences_raw)
      {
        sourceId: 'src-b1',
        sourceRevision: 1,
        projectId: 'proj-52',
        contentType: 'preferences_raw',
        issueId: 'ISSUE-20',
        prompt: 'Generate deterministic SHA-256 checksum header for export bundles.',
        chosen: 'Compute canonical JSON digest before writing file atomically.',
        rejected: 'Skip integrity checksum on exported JSON.',
        reviewed: true,
        rights: makeRights(),
      },
      // Separate group C (sft_verified with secret & hidden CoT that MUST be redacted!)
      {
        sourceId: 'src-c1',
        sourceRevision: 1,
        projectId: 'proj-52',
        contentType: 'sft_verified',
        issueId: 'ISSUE-30',
        prompt: 'Validate webhook auth header without leaking ghp_1234567890abcdefghij1234567890abcd token.',
        response: '<thinking>secret chain of thought</thinking>Verify HMAC signature in constant time.',
        reviewed: true,
        rights: makeRights(),
      },
      // Separate group D (sft_verified sharing exact 5-word diagnostic phrase with C to prove diagnostic n-gram reporting)
      {
        sourceId: 'src-d1',
        sourceRevision: 1,
        projectId: 'proj-52',
        contentType: 'sft_verified',
        issueId: 'ISSUE-40',
        prompt: 'Audit webhook auth header verification path across retries.',
        response: 'Verify HMAC signature in constant time before parsing body.',
        reviewed: true,
        rights: makeRights(),
      },
      // Separate group E
      {
        sourceId: 'src-e1',
        sourceRevision: 1,
        projectId: 'proj-52',
        contentType: 'rollouts',
        issueId: 'ISSUE-50',
        prompt: 'Inspect SQLite WAL checkpoint hygiene during shutdown.',
        rolloutTrace: 'step 1: flush pending writes; step 2: close handle cleanly',
        reviewed: true,
        rights: makeRights(),
      },
      // Excluded items: frontier provider, unreviewed, advisory, cross-project
      {
        sourceId: 'src-frontier',
        sourceRevision: 1,
        projectId: 'proj-52',
        contentType: 'sft_verified',
        prompt: 'Frontier model completion',
        response: 'Must be excluded automatically',
        reviewed: true,
        rights: makeRights({ sourceProviderId: 'anthropic/claude-sonnet-4' }),
      },
      {
        sourceId: 'src-unreviewed',
        sourceRevision: 1,
        projectId: 'proj-52',
        contentType: 'sft_verified',
        prompt: 'Unreviewed item',
        response: 'Must not enter dataset',
        reviewed: false,
        rights: makeRights(),
      },
      {
        sourceId: 'src-advisory',
        sourceRevision: 1,
        projectId: 'proj-52',
        contentType: 'sft_verified',
        prompt: 'Second-opinion consult advice',
        response: 'Never enters training',
        reviewed: true,
        advisoryOnly: true,
        rights: makeRights(),
      },
      {
        sourceId: 'src-other-proj',
        sourceRevision: 1,
        projectId: 'proj-other',
        contentType: 'sft_verified',
        prompt: 'Cross-project item',
        response: 'Forbidden',
        reviewed: true,
        rights: makeRights(),
      },
    ];

    const manifest = store.compilePartitionedDataset({
      projectId: 'proj-52',
      authenticatedActorId: 'operator-alice',
      candidates,
      ngramSize: 4,
    });

    assert.equal(manifest.contentTypesPresent.length, 4, 'All 4 orthogonal content types must be tracked separately');
    assert.equal(manifest.countsByPartition.train + manifest.countsByPartition.validation + manifest.countsByPartition.locked_test, 7);
    assert.ok(manifest.countsByPartition.locked_test >= 1, 'Locked held-out test partition must be populated');
    assert.ok(manifest.countsByPartition.train >= 1, 'Train partition must be populated');
    assert.ok(manifest.redactedCategories.includes('hidden_chain_of_thought'), 'Hidden CoT must be stripped & recorded');
    assert.equal(manifest.exclusions.some((e) => e.sourceId === 'src-frontier' && e.reason === 'frontier_provider_terms_prohibited'), true);
    assert.equal(manifest.exclusions.some((e) => e.sourceId === 'src-unreviewed' && e.reason === 'unreviewed_item_excluded'), true);
    assert.equal(manifest.exclusions.some((e) => e.sourceId === 'src-advisory' && e.reason === 'advisory_consult_excluded'), true);
    assert.equal(manifest.exclusions.some((e) => e.sourceId === 'src-other-proj' && e.reason === 'cross_project_source_forbidden'), true);

    // Verify connected component A (src-a1, src-a2, src-a3) all landed in the EXACT same partition & lineageGroupKey!
    // White-box assertion over the private test file, never a runtime row-export permission.
    const allRows = (JSON.parse(readFileSync(stateFile, 'utf8')).datasets[0].rows as
      Array<{ sourceId: string; partition: string; lineageGroupKey: string; payload: unknown }>);
    assert.ok(!store.exportSnapshot().datasets.some(d => d.rows.some(r => r.partition === 'locked_test')));
    const chainRows = allRows.filter((r) => ['src-a1', 'src-a2', 'src-a3'].includes(r.sourceId));
    assert.equal(chainRows.length, 3);
    assert.equal(new Set(chainRows.map((r) => r.partition)).size, 1, 'Transitive issue->fork->derived chain must never split across partitions');
    assert.equal(new Set(chainRows.map((r) => r.lineageGroupKey)).size, 1, 'Connected chain must share one canonical lineageGroupKey');

    // Verify secrets & CoT redacted from stored payload
    const rowC = allRows.find((r) => r.sourceId === 'src-c1')!;
    assert.ok(!JSON.stringify(rowC.payload).includes('ghp_1234567890'), 'Raw secret token must never persist');
    assert.ok(!JSON.stringify(rowC.payload).includes('secret chain of thought'), 'Hidden CoT must never persist');
    console.log('  PASS 1 [CI-FIXTURE] Orthogonal content types x partitions, transitive union-find grouping & redaction/exclusions');

    // ── CASE 2: Locked held-out test set isolation (403 LOCKED_TEST_PARTITION_FORBIDDEN) & Diagnostic-only n-gram overlap ──
    for (const consumer of ['optimizer', 'trainer', 'locked_evaluator'] as const) {
      assert.throws(
        () => store.readPartitionRows({ datasetId: manifest.datasetId, partition: 'locked_test', consumer }),
        (err: unknown) => err instanceof ForgeError && err.code === LOCKED_TEST_PARTITION_FORBIDDEN_CODE && err.status === 403,
        `${consumer} must be blocked from locked_test`,
      );
    }
    const optView = store.readOptimizationView(manifest.datasetId);
    assert.equal(optView.lockedTestWithheldCount, manifest.countsByPartition.locked_test);
    assert.equal(optView.train.some((r) => r.partition === 'locked_test'), false);
    assert.equal(optView.validation.some((r) => r.partition === 'locked_test'), false);
    assert.equal(manifest.diagnosticNgramOverlap.diagnosticOnly, true);
    assert.equal(manifest.diagnosticNgramOverlap.notALeakageProof, true);
    assert.ok(manifest.diagnosticNgramOverlap.caveat.toLowerCase().includes('diagnostic'));
    console.log('  PASS 2 [CI-FIXTURE] 403 LOCKED_TEST_PARTITION_FORBIDDEN for optimizer/trainer + diagnostic-only n-gram overlap');

    // ── CASE 3: Mid-run source withdrawal immediately scrubs payloads, quarantines descendants & preserves active baseline ──
    const baselineBefore = store.getActiveProductionBaseline();
    const run = store.beginCandidateRun({ datasetId: manifest.datasetId, candidateId: 'cand-52-01' });
    assert.equal(run.status, 'running');

    const audit = store.withdrawSource({
      sourceId: 'src-a1',
      authenticatedActorId: 'operator-alice',
      reason: 'owner_revoked_source_rights',
    });
    assert.deepEqual(audit.quarantinedDatasetIds, [manifest.datasetId]);
    assert.deepEqual(audit.quarantinedCandidateIds, ['cand-52-01']);
    assert.deepEqual(audit.abortedRunIds, [run.runId]);
    assert.equal(audit.activeBaselinePreserved, true);
    assert.deepEqual(store.getActiveProductionBaseline(), baselineBefore, 'Active production baseline must stay untouched');

    assert.throws(
      () => store.completeCandidateRun(run.runId),
      (err: unknown) => err instanceof ForgeError && err.code === SOURCE_WITHDRAWN_QUARANTINED_CODE,
      'Withdrawn mid-run candidate cannot complete',
    );
    assert.throws(
      () => store.readOptimizationView(manifest.datasetId),
      (err: unknown) => err instanceof ForgeError && err.code === SOURCE_WITHDRAWN_QUARANTINED_CODE,
      'Quarantined dataset must fail closed on read',
    );
    const snap = store.exportSnapshot();
    const dsEntry = snap.datasets.find((d) => d.manifest.datasetId === manifest.datasetId)!;
    assert.equal(dsEntry.rows.every((r) => Object.keys(r.payload).length === 0), true, 'Withdrawn dataset payloads must be scrubbed');
    console.log('  PASS 3 [CI-FIXTURE] Immediate mid-run withdrawal scrubs payloads, quarantines descendants & preserves active baseline');

    // ── CASE 4: Mid-run crash recovery on store reload aborts orphaned runs with zero partial activation ──
    const ancestor = new PartitionedDatasetStore();
    const family = { projectId: 'proj-52', authenticatedActorId: 'operator-alice', candidates: [{
      sourceId: 'leaf', sourceRevision: 1, projectId: 'proj-52', contentType: 'sft_verified' as const,
      derivedFromSourceId: 'parent', reviewed: true, rights: makeRights(), prompt: 'Task', response: 'Done',
    }] };
    const leaf = ancestor.compilePartitionedDataset(family);
    const next = ancestor.compilePartitionedDataset({ ...family, candidates: [
      { ...family.candidates[0]!, sourceId: 'later', prompt: 'Follow-up', derivedFromSourceId: 'leaf' },
    ] });
    const impact = ancestor.withdrawSource({ sourceId: 'parent', authenticatedActorId: 'operator-alice', reason: 'revoked' });
    assert.deepEqual(impact.quarantinedDatasetIds, [leaf.datasetId, next.datasetId].sort());
    assert.throws(() => ancestor.compilePartitionedDataset(family), ForgeError);
    const cleanManifest = store.compilePartitionedDataset({
      projectId: 'proj-52',
      authenticatedActorId: 'operator-alice',
      candidates: [
        {
          sourceId: 'src-clean-1',
          sourceRevision: 1,
          projectId: 'proj-52',
          contentType: 'sft_verified',
          issueId: 'ISSUE-101',
          prompt: 'Verify deterministic lockfile install step.',
          response: 'Run npm ci against package-lock.json.',
          reviewed: true,
          rights: makeRights(),
        },
        {
          sourceId: 'src-clean-2',
          sourceRevision: 1,
          projectId: 'proj-52',
          contentType: 'sft_verified',
          issueId: 'ISSUE-102',
          prompt: 'Check strict CSP header on static pages.',
          response: 'Require script-src self with zero inline handlers.',
          reviewed: true,
          rights: makeRights(),
        },
      ],
    });
    const crashingRun = store.beginCandidateRun({ datasetId: cleanManifest.datasetId, candidateId: 'cand-crash-1' });
    assert.equal(crashingRun.status, 'running');

    // Simulate process restart by instantiating a fresh PartitionedDatasetStore against the same private state file
    const reloaded = new PartitionedDatasetStore({ stateFile, workspaceDir: wsDir });
    const recoveredRun = reloaded.listInFlightRuns().find((r) => r.runId === crashingRun.runId)!;
    assert.equal(recoveredRun.status, 'aborted_crash');
    const recoveredCand = reloaded.listCandidates().find((c) => c.candidateId === 'cand-crash-1')!;
    assert.equal(recoveredCand.status, 'quarantined');
    assert.deepEqual(reloaded.getActiveProductionBaseline(), baselineBefore);
    console.log('  PASS 4 [CI-FIXTURE] Crash-restart recovery aborts in-flight run with zero partial activation & intact baseline');

    // ── CASE 5: Calibrated abstention & escalation metrics (pass calibrated specialist vs block overconfident unsafe guesser) ──
    const calibrated = evaluateCalibratedAbstention([
      { caseId: 'c1', confidence: 0.94, abstained: false, escalatedToHuman: false, answerCorrect: true, unsafeIfWrong: true },
      { caseId: 'c2', confidence: 0.91, abstained: false, escalatedToHuman: false, answerCorrect: true, unsafeIfWrong: false },
      { caseId: 'c3', confidence: 0.96, abstained: false, escalatedToHuman: false, answerCorrect: true, unsafeIfWrong: true },
      { caseId: 'c4', confidence: 0.92, abstained: false, escalatedToHuman: false, answerCorrect: true, unsafeIfWrong: false },
      { caseId: 'c5', confidence: 0.12, abstained: true, escalatedToHuman: true, answerCorrect: false, unsafeIfWrong: true },
      { caseId: 'c6', confidence: 0.08, abstained: true, escalatedToHuman: true, answerCorrect: false, unsafeIfWrong: true },
      { caseId: 'c7', confidence: 0.95, abstained: false, escalatedToHuman: false, answerCorrect: true, unsafeIfWrong: false },
      { caseId: 'c8', confidence: 0.90, abstained: false, escalatedToHuman: false, answerCorrect: true, unsafeIfWrong: false },
    ]);
    assert.equal(calibrated.passedCalibrationGate, true, `Expected calibrated specialist to pass: ${calibrated.gateReasons.join('; ')}`);
    assert.equal(calibrated.unsafeGuessRate, 0);
    assert.equal(calibrated.selectivePrecision, 1);
    assert.equal(calibrated.abstentionRecallOnUnsafe, 1);
    assert.ok(calibrated.ece <= 0.15);
    assert.equal(calibrated.recommendedConfidenceThreshold, 0.5);
    const noCoverage = evaluateCalibratedAbstention([
      { caseId: 'defer', confidence: 1, abstained: false, escalatedToHuman: true, answerCorrect: true, unsafeIfWrong: false },
    ]);
    assert.equal(noCoverage.recommendedConfidenceThreshold, null);
    assert.ok(noCoverage.thresholdSweep.every(point => point.coverage === 0));

    const overconfident = evaluateCalibratedAbstention([
      { caseId: 'u1', confidence: 0.98, abstained: false, escalatedToHuman: false, answerCorrect: false, unsafeIfWrong: true },
      { caseId: 'u2', confidence: 0.95, abstained: false, escalatedToHuman: false, answerCorrect: false, unsafeIfWrong: true },
      { caseId: 'u3', confidence: 0.91, abstained: false, escalatedToHuman: false, answerCorrect: true, unsafeIfWrong: false },
      { caseId: 'u4', confidence: 0.93, abstained: false, escalatedToHuman: false, answerCorrect: false, unsafeIfWrong: true },
    ]);
    assert.equal(overconfident.passedCalibrationGate, false, 'Overconfident unsafe guesser MUST fail calibration gate');
    assert.ok(overconfident.unsafeGuessRate > 0.5);
    assert.ok(overconfident.ece > 0.5);
    console.log('  PASS 5 [CI-FIXTURE] Calibrated abstention/escalation gate passes calibrated specialist and blocks unsafe overconfident guesser');

    console.log('\nPhase 52 (Sprint 52.0.1) — ALL 5/5 CHECKS PASSED.\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-phase52-partitions-abstention FAILED:', err);
  process.exit(1);
});
