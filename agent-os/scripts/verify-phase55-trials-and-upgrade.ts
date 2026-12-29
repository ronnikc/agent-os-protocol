// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 (Sprint 55.0.2) Verification Suite:
 * 1. Hash-pinned 20-trial baseline (`v7.0.0`) vs `v8.0.0` evaluation report across all 4 cohorts
 *    (separating unplanned rescue interventions from required human governance decisions,
 *    preserving failed/paused/withdrawn/expired/unknown runs and all incurred cost, and
 *    rejecting tampered or cherry-picked trial fixtures).
 * 2. Lossless `v7.0.0` AND `v7.7.0` -> `v8.0.0` Desktop JSON/CAS & Hosted SQLite WAL upgrade,
 *    injected mid-migration crash rollback from SHA-256 verified backup, explicit
 *    `legacy_worker_reported` provenance preservation, `409 RECONCILIATION_REQUIRED` retry fence,
 *    external PR & cost-reservation reconciliation (0 duplicate PRs/charges), and hardlink refusal.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertOutboxAttemptCanRetry,
  evaluateV8MatchedTrialsSuite,
  MatchedTrialsError,
  reconcileRestoredExternalActions,
  seedLegacyHostedSqliteDb,
  upgradeDesktopStoreToV8,
  upgradeHostedSqliteToV8,
  V8UpgradeError,
  type DesktopProfileSnapshot,
  type V8MatchedTrialsFixture,
} from '../../packages/protocol-core/src/index.js';

const ROOT = resolve(process.cwd());

async function main(): Promise<void> {
  console.log('\n=== Phase 55 (Sprint 55.0.2) — Matched 20-Trial Report & Lossless v7.0.0/v7.7.0 -> v8.0.0 Upgrade Reconciliation ===');

  // 1. Matched 20-Trial Baseline vs v8.0.0 Evaluation Report
  const fixturePath = join(ROOT, 'spec', 'conformance', 'v8-matched-trials-20.json');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as V8MatchedTrialsFixture;
  const report = evaluateV8MatchedTrialsSuite(fixture);

  assert.equal(report.totalMatchedTrials, 20);
  assert.equal(report.cohorts.length, 4);
  assert.equal(report.evidenceClass, 'deterministic_ci_fixture');
  assert.equal(report.noLiveProviderOrOwnerHardwareSubstitution, true);
  assert.equal(report.noFinalTestSetTuning, true);
  assert.equal(report.gates.overallPassed, true);
  assert.equal(report.gates.all20MatchedTrialsCountedOnce, true);
  assert.equal(report.gates.nonAcceptedOutcomesPreservedVisible, true);
  assert.equal(report.gates.unplannedRescueMedianHalved, true);
  assert.equal(report.gates.requiredGovernanceDecisionsPreserved, true);
  assert.equal(report.overall.v700Baseline.medianUnplannedRescueAccepted, 4);
  assert.equal(report.overall.v800Candidate.medianUnplannedRescueAccepted, 1);
  assert.ok((report.overall.v800Candidate.minRequiredGovernanceDecisionsAccepted ?? 0) >= 2);
  // Confirm non-accepted outcomes remain explicitly counted & visible
  assert.ok(report.overall.v700Baseline.outcomes.failed > 0);
  assert.ok(report.overall.v700Baseline.outcomes.paused > 0);
  assert.ok(report.overall.v700Baseline.outcomes.withdrawn > 0);
  assert.ok(report.overall.v700Baseline.outcomes.expired > 0);
  assert.ok(report.overall.v700Baseline.outcomes.unknown > 0);
  assert.ok(report.overall.v800Candidate.outcomes.failed > 0);
  assert.ok(report.overall.v800Candidate.outcomes.paused > 0);
  assert.ok(report.overall.v800Candidate.outcomes.withdrawn > 0);
  assert.ok(report.overall.v800Candidate.outcomes.unknown > 0);

  // Tampered fixture (dropping a failed trial or faking lower rescue count) MUST fail closed!
  const tampered = structuredClone(fixture);
  tampered.trials.pop();
  assert.throws(
    () => evaluateV8MatchedTrialsSuite(tampered),
    (err: any) => err instanceof MatchedTrialsError && err.code === 'TRIAL_FIXTURE_HASH_MISMATCH',
  );
  const alteredScore = structuredClone(fixture);
  alteredScore.trials[0]!.v800Candidate.requiredHumanGovernanceDecisions = 0;
  assert.throws(
    () => evaluateV8MatchedTrialsSuite(alteredScore),
    (err: any) => err instanceof MatchedTrialsError && err.code === 'TRIAL_FIXTURE_HASH_MISMATCH',
  );

  console.log(
    `  PASS 1 [CI-FIXTURE] Hash-pinned 20-trial report (4 cohorts): acceptance ${report.overall.v700Baseline.acceptanceRate} -> ${report.overall.v800Candidate.acceptanceRate}, median rescue ${report.overall.v700Baseline.medianUnplannedRescueAccepted} -> ${report.overall.v800Candidate.medianUnplannedRescueAccepted}, required approvals preserved (${report.overall.v800Candidate.medianRequiredGovernanceDecisionsAccepted})`,
  );

  // 2. Lossless v7.0.0 & v7.7.0 -> v8.0.0 Desktop JSON/CAS & Hosted SQLite WAL Upgrade + Rollback + Reconciliation
  const tmpDir = mkdtempSync(join(tmpdir(), 'aos-phase55-s2-'));
  try {
    const validAosDigest = createHash('sha256').update('aos-verified-check-v77').digest('hex');

    // 2a. Desktop v7.0.0: injected mid-migration failure rolls back to verified backup & fences active/publishing!
    const deskV700Path = join(tmpDir, 'desktop-v700.json');
    const deskV700Seed: DesktopProfileSnapshot = {
      schemaVersion: '7.0.0',
      operatorProfileId: 'op-ronni-laptop',
      projects: [{ projectId: 'proj-alpha', name: 'Alpha Repo', localOnly: false }],
      pendingDecisions: [{ decisionId: 'dec-1', summary: 'Approve draft PR #890', revision: 3 }],
      outboxAttempts: [
        {
          attemptId: 'att-legacy-700-worker',
          operationId: 'op-legacy-1',
          projectId: 'proj-alpha',
          status: 'completed',
          verified_tests_passed: true,
          verificationVerdictDigest: null, // Legacy v7.0.0 record without AOS digest!
        },
        {
          attemptId: 'att-inflight-publishing',
          operationId: 'op-publish-890',
          projectId: 'proj-alpha',
          status: 'publishing',
          verified_tests_passed: true,
          verificationVerdictDigest: validAosDigest,
          costReservationId: 'res-890',
          reservedUsd: 0.45,
          settledUsd: 0,
        },
        {
          attemptId: 'att-inflight-active',
          operationId: 'op-active-891',
          projectId: 'proj-alpha',
          status: 'active',
          verified_tests_passed: false,
          costReservationId: 'res-891',
          reservedUsd: 0.25,
          settledUsd: 0,
        },
      ],
      costReservations: [
        { reservationId: 'res-890', operationId: 'op-publish-890', reservedUsd: 0.45, settledUsd: 0, status: 'open' },
        { reservationId: 'res-891', operationId: 'op-active-891', reservedUsd: 0.25, settledUsd: 0, status: 'open' },
      ],
    };
    writeFileSync(deskV700Path, JSON.stringify(deskV700Seed, null, 2), 'utf8');

    // Inject mid-migration crash -> MUST roll back cleanly AND fence active/publishing attempts!
    const crashed = upgradeDesktopStoreToV8(deskV700Path, { injectMidMigrationFailure: true });
    assert.equal(crashed.upgraded, false);
    assert.equal(crashed.rolledBack, true);
    assert.equal(crashed.dbRestoreDoesNotReverseExternalActions, true);
    assert.deepEqual(crashed.reconciliationRequiredAttemptIds.sort(), ['att-inflight-active', 'att-inflight-publishing']);
    assert.equal(crashed.state.schemaVersion, '7.0.0');
    assert.equal(crashed.state.pendingDecisions.length, 1);

    // Blind retry BEFORE reconciliation MUST fail closed with 409 RECONCILIATION_REQUIRED!
    assert.throws(
      () => assertOutboxAttemptCanRetry(crashed.state, 'att-inflight-publishing'),
      (err: any) => err instanceof V8UpgradeError && err.code === 'RECONCILIATION_REQUIRED' && err.httpStatus === 409,
    );

    // Re-seed clean v7.0.0 and execute full lossless v7.0.0 -> v8.0.0 upgrade
    writeFileSync(deskV700Path, JSON.stringify(deskV700Seed, null, 2), 'utf8');
    const upgraded700 = upgradeDesktopStoreToV8(deskV700Path);
    assert.equal(upgraded700.upgraded, true);
    assert.equal(upgraded700.rolledBack, false);
    assert.equal(upgraded700.state.schemaVersion, '8.0.0');
    assert.equal(upgraded700.state.migratedFromVersion, '7.0.0');
    assert.equal(upgraded700.legacyWorkerReportedCount, 1);
    assert.equal(upgraded700.dbRestoreDoesNotReverseExternalActions, true);

    const legacyRec = upgraded700.state.outboxAttempts.find((a) => a.attemptId === 'att-legacy-700-worker')!;
    assert.equal(
      legacyRec.verification_provenance,
      'legacy_worker_reported',
      'Legacy v7.0.0 verified_tests_passed: true without AOS digest MUST stay legacy_worker_reported (never aos_verified)',
    );
    const aosRec = upgraded700.state.outboxAttempts.find((a) => a.attemptId === 'att-inflight-publishing')!;
    assert.equal(aosRec.verification_provenance, 'aos_verified');
    assert.equal(aosRec.status, 'reconciliation_required');

    // Blind retry still blocked (409 RECONCILIATION_REQUIRED)
    assert.throws(
      () => assertOutboxAttemptCanRetry(upgraded700.state, 'att-inflight-publishing'),
      (err: any) => err instanceof V8UpgradeError && err.code === 'RECONCILIATION_REQUIRED' && err.httpStatus === 409,
    );

    // Reconcile external PR & cost reservations:
    // - op-publish-890 ALREADY landed PR #890 and settled $0.41 -> binds existing PR with 0 duplicates!
    // - op-active-891 did NOT land any PR -> cleanly enters ready_to_resume!
    const reconciled = reconcileRestoredExternalActions(upgraded700.state, [
      {
        operationId: 'op-publish-890',
        githubPrExists: true,
        githubPrNumber: 890,
        githubPrUrl: 'https://github.com/ronnikc/agent-os-protocol/pull/890',
        costReservationSettledOnProvider: true,
        settledUsdOnProvider: 0.41,
      },
      {
        operationId: 'op-active-891',
        githubPrExists: false,
        costReservationSettledOnProvider: false,
      },
    ]);
    assert.equal(reconciled.duplicatePrsCreated, 0);
    assert.equal(reconciled.duplicateChargesCreated, 0);
    assert.equal(reconciled.dbRestoreDoesNotReverseExternalActions, true);
    const post890 = reconciled.state.outboxAttempts.find((a) => a.attemptId === 'att-inflight-publishing')!;
    assert.equal(post890.status, 'completed');
    assert.equal(post890.prNumber, 890);
    assert.equal(post890.settledUsd, 0.41);
    const post891 = reconciled.state.outboxAttempts.find((a) => a.attemptId === 'att-inflight-active')!;
    assert.equal(post891.status, 'ready_to_resume');
    assert.equal(assertOutboxAttemptCanRetry(reconciled.state, 'att-inflight-active').status, 'ready_to_resume');

    // 2b. Desktop v7.7.0 -> v8.0.0 upgrade + hardlink refusal check
    const deskV770Path = join(tmpDir, 'desktop-v770.json');
    writeFileSync(deskV770Path, JSON.stringify({ ...deskV700Seed, schemaVersion: '7.7.0' }, null, 2), 'utf8');
    const upgraded770 = upgradeDesktopStoreToV8(deskV770Path);
    assert.equal(upgraded770.upgraded, true);
    assert.equal(upgraded770.sourceVersion, '7.7.0');
    assert.equal(upgraded770.state.schemaVersion, '8.0.0');

    const hardlinkPath = join(tmpDir, 'hardlinked-store.json');
    linkSync(deskV770Path, hardlinkPath);
    assert.throws(
      () => upgradeDesktopStoreToV8(hardlinkPath),
      (err: any) => err instanceof V8UpgradeError && err.code === 'SYMLINK_OR_HARDLINK_REFUSED' && err.httpStatus === 403,
    );

    // 2c. Real Hosted SQLite WAL v3 (v7.0.0 & v7.7.0) -> v4 (v8.0.0) upgrade + crash rollback
    for (const srcVer of ['7.0.0', '7.7.0'] as const) {
      const dbPath = join(tmpDir, `hosted-${srcVer}.sqlite`);
      seedLegacyHostedSqliteDb(dbPath, srcVer, deskV700Seed.outboxAttempts);

      // Injected SQLite failure rolls back cleanly leaving schema_version = 3
      const sqlCrash = upgradeHostedSqliteToV8(dbPath, { injectMidMigrationFailure: true });
      assert.equal(sqlCrash.upgraded, false);
      assert.equal(sqlCrash.rolledBack, true);
      {
        const checkDb = new DatabaseSync(dbPath);
        try {
          const sv = checkDb.prepare('SELECT value FROM schema_meta WHERE key = ?').get('schema_version') as { value: string };
          assert.equal(sv.value, '3', 'Rolled-back Hosted SQLite DB must retain schema_version 3');
        } finally {
          checkDb.close();
        }
      }

      // Clean lossless Hosted SQLite upgrade -> schema_version = 4 + legacy_worker_reported + reconciliation_required
      const sqlOk = upgradeHostedSqliteToV8(dbPath);
      assert.equal(sqlOk.upgraded, true);
      assert.equal(sqlOk.targetSchemaVersion, 4);
      assert.equal(sqlOk.legacyWorkerReportedCount, 1);
      assert.deepEqual(sqlOk.reconciliationRequiredAttemptIds.sort(), ['att-inflight-active', 'att-inflight-publishing']);
      {
        const checkDb = new DatabaseSync(dbPath);
        try {
          const sv = checkDb.prepare('SELECT value FROM schema_meta WHERE key = ?').get('schema_version') as { value: string };
          const av = checkDb.prepare('SELECT value FROM schema_meta WHERE key = ?').get('app_version') as { value: string };
          const leg = checkDb
            .prepare('SELECT verification_provenance FROM project_dispatch_outbox WHERE attempt_id = ?')
            .get('att-legacy-700-worker') as { verification_provenance: string };
          const pub = checkDb
            .prepare('SELECT status, verification_provenance FROM project_dispatch_outbox WHERE attempt_id = ?')
            .get('att-inflight-publishing') as { status: string; verification_provenance: string };
          assert.equal(sv.value, '4');
          assert.equal(av.value, '8.0.0');
          assert.equal(leg.verification_provenance, 'legacy_worker_reported');
          assert.equal(pub.status, 'reconciliation_required');
          assert.equal(pub.verification_provenance, 'aos_verified');
        } finally {
          checkDb.close();
        }
      }
    }

    console.log(
      '  PASS 2 [NATIVE-CANDIDATE] Lossless v7.0.0 & v7.7.0 -> v8.0.0 Desktop JSON & Hosted SQLite WAL upgrades, crash rollback, legacy_worker_reported preservation, 409 RECONCILIATION_REQUIRED & hardlink refusal',
    );
    console.log('\nPhase 55 (Sprint 55.0.2) — ALL 2/2 TRIALS & UPGRADE CHECKS PASSED.\n');
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error('[verify-phase55-trials-and-upgrade] FAILED:', err);
  process.exit(1);
});
