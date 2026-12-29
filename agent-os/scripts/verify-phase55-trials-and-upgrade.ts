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
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { linkSync, symlinkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertOutboxAttemptCanRetry,
  evaluateV8MatchedTrialsSuite,
  MatchedTrialsError,
  reconcileRestoredExternalActions,
  reconcileV8ProjectStore,
  restoreV8ProjectBackup,
  seedLegacyHostedSqliteDb,
  DesktopProjectStore,
  type ProjectOutboxRecord,
  upgradeDesktopProjectStoreToV8,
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
  assert.deepEqual(report.trials, fixture.trials);
  for (const side of [report.overall.v700Baseline, report.overall.v800Candidate]) {
    assert.equal(side.acceptedWithinLimitsWithoutReconstruction, 0);
    assert.equal(side.acceptedWithinLimitsWithoutReconstructionRate, 0);
  }
  assert.throws(() => evaluateV8MatchedTrialsSuite(Object.assign(structuredClone(fixture), {
    trials: [], toJSON: () => fixture,
  })), MatchedTrialsError);

  assert.equal(report.totalMatchedTrials, 20);
  assert.equal(report.cohorts.length, 4);
  for (const side of ['v700Baseline', 'v800Candidate'] as const) {
    for (const [one, two] of [['code', 'document'], ['local', 'metered']] as const) {
      const left = report.breakdowns[one][side], right = report.breakdowns[two][side];
      assert.equal(left.totalJobs, 10);
      assert.equal(right.totalJobs, 10);
      assert.equal(left.outcomes.accepted + right.outcomes.accepted, report.overall[side].outcomes.accepted);
      assert.equal(Number((left.totalIncurredCostUsd + right.totalIncurredCostUsd).toFixed(4)), report.overall[side].totalIncurredCostUsd);
    }
  }
  assert.equal(report.breakdowns.local.v800Candidate.totalIncurredCostUsd, 0);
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
          verification_provenance: 'aos_verified',
          targetRepository: 'ronnikc/agent-os-protocol',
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
        operationId: 'op-publish-890', attemptId: 'att-inflight-publishing', costReservationId: 'res-890',
        githubPrExists: true,
        githubPrNumber: 890,
        githubPrUrl: 'https://github.com/ronnikc/agent-os-protocol/pull/890',
        costReservationSettledOnProvider: true,
        settledUsdOnProvider: 0.41,
      },
      {
        operationId: 'op-active-891', attemptId: 'att-inflight-active', costReservationId: 'res-891', reservationOpenOnProvider: true,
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
    assert.throws(() => assertOutboxAttemptCanRetry(reconciled.state, 'att-inflight-publishing'), V8UpgradeError);
    const observed = {
      operationId: 'op-active-891', attemptId: 'att-inflight-active', costReservationId: 'res-891',
      githubPrExists: false, costReservationSettledOnProvider: false, reservationOpenOnProvider: true,
    };
    for (const observations of [[observed, observed], [{ ...observed, attemptId: 'stale' }],
      [{ ...observed, costReservationId: 'res-890' }], [{ ...observed, githubPrExists: 'false' as unknown as boolean }]]) {
      assert.throws(() => reconcileRestoredExternalActions(upgraded700.state, observations), V8UpgradeError);
    }
    const paidOnly = reconcileRestoredExternalActions(upgraded700.state, [{
      ...observed, reservationOpenOnProvider: false, costReservationSettledOnProvider: true, settledUsdOnProvider: 0.17,
    }]);
    assert.throws(() => assertOutboxAttemptCanRetry(paidOnly.state, observed.attemptId), V8UpgradeError);
    assert.throws(() => reconcileRestoredExternalActions(paidOnly.state, [observed]), V8UpgradeError);
    const bypass = join(tmpDir, 'bypass.json');
    writeFileSync(bypass, JSON.stringify(deskV700Seed));
    assert.throws(() => upgradeDesktopStoreToV8(bypass, { markInFlightForReconciliation: false }), V8UpgradeError);
    if (process.platform !== 'win32') {
      const alias = join(tmpDir, 'alias.json');
      symlinkSync(bypass, alias);
      assert.throws(() => upgradeDesktopStoreToV8(alias), V8UpgradeError);
    }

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
      // Use the actual project store and WAL layout, not just the portable rehearsal format.
      const lobby = 'desktop:' + createHash('sha256').update(resolve(tmpDir).toLowerCase()).digest('hex').slice(0, 16);
      const work = {
        operation_id: 'op1', attempt_id: 'a1', status: 'active', idempotency_key: 'key', lobby_id: lobby,
        project_id: 'p1', task_id: 't1', work_unit_id: 'u1', assignment_revision: 1, lease_token: 'before',
        local_only: true, billing_mode: 'free_local', estimated_cost_usd: 0,
        updated_at: new Date().toISOString(), evidence: { verified_tests_passed: true },
      } as unknown as ProjectOutboxRecord;
      const nativePath = join(tmpDir, 'projects-' + srcVer + '.json');
      const fixture = JSON.stringify({
        schemaVersion: srcVer === '7.0.0' ? 1 : 3,
        projects: [{ project_id: 'p1', lobby_id: lobby, owner_id: 'op', status: 'active' }],
        outbox: [work], requests: [], extra: { budget: 'preserve' },
      });
      writeFileSync(nativePath, fixture);
      const interrupted = upgradeDesktopProjectStoreToV8(nativePath, srcVer, { injectMidMigrationFailure: true });
      assert.equal(interrupted.rolledBack, true);
      assert.equal(readFileSync(interrupted.backupPath, 'utf8'), fixture);
      assert.equal(JSON.parse(readFileSync(nativePath, 'utf8')).outbox[0].status, 'blocked');
      const migrated = upgradeDesktopProjectStoreToV8(nativePath, srcVer);
      assert.notEqual(migrated.backupPath, interrupted.backupPath);
      assert.deepEqual(migrated.reconciliationRequiredAttemptIds, ['a1']);
      assert.equal(JSON.parse(readFileSync(nativePath, 'utf8')).extra.budget, 'preserve');
      const [desk] = new DesktopProjectStore({ stateFile: nativePath }).coordinatorOperations(tmpDir, 'op');
      assert.equal(desk?.status, 'blocked');
      assert.equal(desk?.reconciliation_required, true);
      assert.equal(desk?.assignment_revision, 2);
      assert.notEqual(desk?.lease_token, 'before');
      assert.equal(desk?.evidence?.verification_provenance, 'legacy_worker_reported');
      const realPath = join(tmpDir, 'real-' + srcVer + '.sqlite');
      const original = new SqliteLobbyStore(realPath);
      try { await original.createProjectOutboxAtomic(work); } finally { original.close(); }
      let realBackup: { backupPath: string; backupSha256: string } | undefined;
      for (const crash of [true, false]) {
        const result = upgradeHostedSqliteToV8(realPath, { sourceVersion: srcVer, injectMidMigrationFailure: crash });
        if (crash) realBackup = result;
        assert.equal(result.rolledBack, crash);
        assert.deepEqual(result.reconciliationRequiredAttemptIds, ['a1']);
        const reopened = new SqliteLobbyStore(realPath);
        try {
          assert.equal(reopened.getStoredSchemaVersion(), crash ? 3 : 4);
          const restored = await reopened.getProjectOutbox(lobby, 'p1', 'op1');
          assert.equal(restored?.status, 'blocked');
          assert.equal(restored?.assignment_revision, 2);
          assert.equal(restored?.reconciliation_required, true);
          assert.notEqual(restored?.lease_token, work.lease_token);
          assert.equal(restored?.evidence?.verification_provenance, 'legacy_worker_reported');
          await assert.rejects(reopened.updateProjectOutboxCas(lobby, 'p1', 'op1', 2, r => r), { code: 'RECONCILIATION_REQUIRED' });
        } finally { reopened.close(); }
      }

      for (const kind of ['desktop', 'hosted'] as const) {
        const path = join(tmpDir, 'restore-' + kind + '-' + srcVer);
        const snap = kind === 'desktop' ? interrupted : realBackup!;
        const restore = (hash: string) => restoreV8ProjectBackup(kind, srcVer, snap.backupPath, hash, path);
        assert.throws(() => restore('a'.repeat(64)), { code: 'BACKUP_INTEGRITY_MISMATCH' });
        assert.deepEqual(restore(snap.backupSha256).reconciliationRequiredAttemptIds, ['a1']);
        assert.throws(() => restore(snap.backupSha256), V8UpgradeError);
        const observed = {
          lobbyId: lobby, projectId: 'p1', operationId: 'op1', attemptId: 'a1', expectedAssignmentRevision: 2,
          idempotencyKey: 'key', publication: 'none', cost: 'no_charge_or_reservation',
          evidenceSha256: createHash('sha256').update('fixture: no PR, no charge, no open reservation').digest('hex'),
        } as const;
        for (const change of [{ publication: 'found' }, { cost: 'settled' }, { cost: 'reserved' },
          { publication: 'unknown' }, { lobbyId: 'different' }, { attemptId: 'stale' }] as const) {
          assert.throws(() => reconcileV8ProjectStore(kind, path, { ...observed, ...change }), V8UpgradeError);
        }
        assert.deepEqual(reconcileV8ProjectStore(kind, path, observed), { status: 'blocked', revision: 3 });
        assert.throws(() => reconcileV8ProjectStore(kind, path, observed), V8UpgradeError);
      }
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
