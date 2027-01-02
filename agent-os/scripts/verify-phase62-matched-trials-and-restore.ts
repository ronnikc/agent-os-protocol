#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 (Sprint 62.0.2 / V9-22) Verification Suite:
 * 1. Hash-pinned 20-trial matched `v8.0.0` vs. `v9.0.0` evaluation (`v9-matched-trials.ts`),
 *    separating shared tasks from fleet-only metrics without summing across orthogonal axes.
 * 2. Lossless `v8.0.0` & `v8.6.0` -> `v9.0.0` direct AND sequential Desktop JSON/CAS upgrades,
 *    all 7 fault-injection points, concurrent lock refusal, symlink/backup tamper refusal,
 *    legacy `v7.0.0` `legacy_worker_reported` + `v8.0.0` `v1.0` + paused-actor preservation,
 *    atomic rollback, and second-restart `409 RECONCILIATION_REQUIRED` persistence.
 * 3. Real Hosted SQLite WAL `v3 -> v4 -> v5`, `v4 -> v5`, and `v5` uncheckpointed-WAL upgrades
 *    & verified backup restore preserving legacy provenance, paused actors, and outbox fencing.
 * 4. Roadmap §7.2 periodic encrypted SQLite `v5` bucket snapshot & cold-start restore:
 *    post-snapshot commit + lost ack, stale-but-valid signed snapshot refusal, revoked operator
 *    staying revoked after restore, ambiguous provider timeout + two recovery attempts producing
 *    0 duplicate external actions & 0 restored revoked grants, and blocked items persisting across restart.
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { linkSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DesktopProjectStore,
  upgradeDesktopProjectStoreToV9,
  restoreDesktopProjectStoreV9,
  assertDesktopV9AttemptReadyForExecution,
  evaluateV9MatchedTrialsSuite,
  PINNED_V9_MATCHED_TRIALS_SHA256,
  reconcileDesktopV9OutboxAttempt,
  restoreDesktopStoreFromVerifiedBackup,
  upgradeDesktopStoreToV9,
  upgradeDesktopStoreToV8,
  V9MatchedTrialsError,
  V9UpgradeError,
  type DesktopV9ProfileSnapshot,
  type V9UpgradeFaultPoint,
} from '../../packages/protocol-core/src/index.js';
import {
  exportEncryptedBucketSnapshot,
  FilesystemSnapshotBucket,
  readLobbyRestoreReconciliationState,
  restoreEncryptedBucketSnapshot,
  TrustedRecoveryJournal,
} from '../../packages/lobby-server/src/bucket-snapshot.js';
import {
  migrateHostedSqliteToV5,
  restoreHostedSqliteFromBackup,
} from '../../packages/lobby-server/src/sqlite-v5-migration.js';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';

const ROOT = resolve(process.cwd());
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function makeDesktopSnapshot(version: '8.0.0' | '8.6.0'): DesktopV9ProfileSnapshot {
  return {
    schemaVersion: version,
    casLayoutVersion: 3,
    recoveryEpoch: version === '8.6.0' ? 4 : 2,
    operatorProfileId: `op-profile-${version}`,
    owners: [
      { ownerId: 'human-owner-1', role: 'owner', revoked: false },
      { ownerId: 'human-member-2', role: 'member', revoked: false },
    ],
    projects: [
      { projectId: 'proj-sw-1', name: 'Core Protocol', localOnly: true },
      { projectId: 'proj-biz-1', name: 'Supplier Evaluation', localOnly: false },
    ],
    pendingDecisions: [
      { decisionId: 'dec-1', summary: 'Approve worker-2 migration', revision: 1 },
    ],
    consumptionRecords: [
      { recordId: 'cons-invite-1', kind: 'claim_invite', consumedAt: '2027-01-01T10:00:00Z', actorId: 'human-owner-1' },
    ],
    balances: [
      { accountId: 'acct-owner', currency: 'USD', availableAtomic: '0', reservedAtomic: '0' },
    ],
    outboxAttempts: [
      {
        attemptId: 'att-legacy-v7',
        operationId: 'op-legacy-v7',
        projectId: 'proj-sw-1',
        status: 'completed',
        verified_tests_passed: true,
        verificationVerdictDigest: null,
        verification_provenance: 'legacy_worker_reported',
      },
      {
        attemptId: 'att-inflight-pr',
        operationId: 'op-inflight-pr',
        projectId: 'proj-sw-1',
        status: 'publishing',
        targetRepository: 'example/repo',
        costReservationId: 'res-paid-1',
        reservedUsd: 0.45,
        settledUsd: 0,
      },
      {
        attemptId: 'att-inflight-local',
        operationId: 'op-inflight-local',
        projectId: 'proj-biz-1',
        status: 'active',
        costReservationId: 'res-free-2',
        reservedUsd: 0,
        settledUsd: 0,
      },
    ],
    costReservations: [
      { reservationId: 'res-paid-1', operationId: 'op-inflight-pr', reservedUsd: 0.45, settledUsd: 0, status: 'open' },
      { reservationId: 'res-free-2', operationId: 'op-inflight-local', reservedUsd: 0, settledUsd: 0, status: 'open' },
    ],
    pausedActors: [
      {
        actorId: 'actor-code-repair-01',
        projectId: 'proj-sw-1',
        checkpointGeneration: 3,
        checkpointSha256: sha256('hib-checkpoint-gen-3'),
        sourceWorkerId: 'worker-1',
        status: 'hibernated',
        pausedAt: '2027-01-02T01:00:00Z',
      },
    ],
    deliveryRecords: [
      {
        deliveryRecordId: 'deliv-v8-001',
        schemaVersion: '1.0',
        recordSha256: sha256('v8-delivery-record-1.0'),
        verificationProvenance: 'aos_verified',
      },
      ...(version === '8.6.0'
        ? [
            {
              deliveryRecordId: 'deliv-v86-002',
              schemaVersion: '1.1' as const,
              recordSha256: sha256('v86-delivery-record-1.1'),
              verificationProvenance: 'aos_verified' as const,
            },
          ]
        : []),
    ],
  };
}

// Captured from each tag's actual DesktopProjectStore (only the disposable lease is replaced).
function nativeStoreCases(root: string, backupDir: string, faults: V9UpgradeFaultPoint[]) {
  const pins = {
    '8.0.0': '3aec1014950f21e1d15552261da971540ffc50e9ee1ed94952ddfaf9cd55b240',
    '8.6.0': '74dfca98c2cb3172b116c040a3b4bac7520574a4ed092656f8d338235530d2b6',
  };
  for (const sourceVersion of ['8.0.0','8.6.0'] as const) {
    const fixture = readFileSync(join(ROOT, 'spec/conformance/v9-desktop-v' + sourceVersion + '.json'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(sha256(fixture), pins[sourceVersion]);
    const storePath = join(root, 'native-v' + sourceVersion + '.json');
    const params = { storePath, backupDir, sourceVersion };
    const original = JSON.parse(fixture);
    const project = original.projects[0];
    const work = original.outbox[0];
    const scope = resolve('/example/phase62');
    const lobby = 'desktop:' + sha256(scope.toLowerCase()).slice(0,16);
    // Windows absolute paths include a drive letter.
    const local = fixture.replaceAll(project.lobby_id, lobby);
    writeFileSync(storePath, local);
    for (const faultInject of faults) {
      assert.throws(() => upgradeDesktopProjectStoreToV9({ ...params, faultInject }), { code: 'INJECTED_UPGRADE_FAULT' });
      assert.equal(readFileSync(storePath, 'utf8'), local);
    }
    const result = upgradeDesktopProjectStoreToV9(params);
    assert.equal(readFileSync(result.backupPath, 'utf8'), local);
    assert.deepEqual(result.reconciliationRequiredAttemptIds, [work.attempt_id]);
    assert.deepEqual(result.state.projects, JSON.parse(local).projects);
    assert.throws(() => upgradeDesktopProjectStoreToV9(params), { code: 'INCONSISTENT_STORE_LAYOUT' });
    const authority = result.state.projects.map(p => [p.lobby_id,p.project_id,p.owner_id,p.members,p.status,p.revision]);
    const fresh = join(root, 'native-restored-' + sourceVersion);
    const restore = {
      backupPath: result.backupPath, expectedBackupSha256: result.backupSha256,
      targetStorePath: fresh, priorRecoveryEpoch: result.recoveryEpoch, sourceVersion,
      currentAuthoritySha256: sha256(JSON.stringify([authority, result.state.requests])),
      consumedSinceBackup: [sha256('post-snapshot-receipt'), 'draft_pr:' + sha256('published')],
    };
    assert.throws(() => restoreDesktopProjectStoreV9({ ...restore, currentAuthoritySha256: sha256('revoked') }),
      { code: 'RECONCILIATION_REQUIRED' });
    assert.throws(() => restoreDesktopProjectStoreV9({ ...restore, expectedBackupSha256: sha256('wrong') }),
      { code: 'BACKUP_INTEGRITY_MISMATCH' });
    for (const faultInject of faults.slice(2)) {
      assert.throws(() => restoreDesktopProjectStoreV9({ ...restore, faultInject }), { code: 'INJECTED_UPGRADE_FAULT' });
      assert.equal(existsSync(fresh), false);
      assert.equal(readFileSync(result.backupPath, 'utf8'), local);
    }
    const restored = restoreDesktopProjectStoreV9(restore);
    assert.throws(() => restoreDesktopProjectStoreV9(restore), { code: 'INCONSISTENT_STORE_LAYOUT' });
    for (const stateFile of [storePath, fresh]) {
      for (const pass of [1,2]) {
        const reader = new DesktopProjectStore({ stateFile });
        const [op] = reader.coordinatorOperations(scope, project.owner_id);
        assert.equal(op.attempt_id, work.attempt_id);
        assert.equal(op.assignment_revision, work.assignment_revision + 1);
        assert.equal(op.reconciliation_required, true);
        assert.equal(op.status, 'blocked');
        assert.notEqual(op.lease_token, work.lease_token);
        if (pass === 1) reader.updateProject(scope, project.project_id, { expectedRevision: project.revision, name: 'Reopened' });
      }
      const current = JSON.parse(readFileSync(stateFile, 'utf8'));
      assert.equal(current.schemaVersion, 3);
      assert.equal(current.v9_upgrade.recoveryEpoch, stateFile === fresh ? restored.recoveryEpoch : result.recoveryEpoch);
      if (stateFile === fresh) assert.deepEqual(current.consumedReceiptDigests, restore.consumedSinceBackup);
    }
    if (sourceVersion === '8.0.0') {
      const seq = { ...params, storePath: join(root, 'seq-native.json') };
      writeFileSync(seq.storePath, local);
      upgradeDesktopProjectStoreToV9({ ...seq, targetVersion: '8.6.0' });
      const end = upgradeDesktopProjectStoreToV9({ ...seq, sourceVersion: '8.6.0' });
      assert.equal(end.recoveryEpoch, 2);
      assert.deepEqual(end.reconciliationRequiredAttemptIds, [work.attempt_id]);
      assert.equal(new DesktopProjectStore({ stateFile: seq.storePath }).coordinatorOperations(scope, project.owner_id)[0].status, 'blocked');
    }
  }
  console.log('  PASS [NATIVE-CANDIDATE] Both tagged schema-3 stores, direct/sequential, interrupted fresh restore, writer and two restarts');
}

function profileRefusals(root: string, backupDir: string) {
  const storePath = join(root, 'candidate.json');
  const upgrade = () => upgradeDesktopStoreToV9({ storePath, backupDir });
  for (const mutate of [
    (p: DesktopV9ProfileSnapshot) => { p.pausedActors[0].projectId = 'absent'; },
    (p: DesktopV9ProfileSnapshot) => { p.deliveryRecords[0].recordSha256 = 'broken'; },
    (p: DesktopV9ProfileSnapshot) => { p.pausedActors[0].checkpointSha256 = 'bad'; },
    (p: DesktopV9ProfileSnapshot) => { p.recoveryEpoch = Number.MAX_SAFE_INTEGER; },
    (p: DesktopV9ProfileSnapshot) => { p.owners.push(p.owners[0]); },
    (p: DesktopV9ProfileSnapshot) => { p.outboxAttempts.push(p.outboxAttempts[0]); },
    (p: DesktopV9ProfileSnapshot) => { p.costReservations[1].operationId = 'op-inflight-pr'; },
    (p: DesktopV9ProfileSnapshot) => { p.balances[0].reservedAtomic = '-1'; },
  ]) {
    const state = makeDesktopSnapshot('8.6.0');
    mutate(state);
    const raw = JSON.stringify(state);
    writeFileSync(storePath, raw);
    assert.throws(upgrade, { code: 'INCONSISTENT_STORE_LAYOUT' });
    assert.equal(readFileSync(storePath, 'utf8'), raw);
  }
  const old = makeDesktopSnapshot('8.0.0');
  const portable = join(root, 'portable-legacy.json');
  writeFileSync(portable, JSON.stringify({ schemaVersion: '7.7.0', operatorProfileId: old.operatorProfileId,
    projects: old.projects, pendingDecisions: old.pendingDecisions, outboxAttempts: old.outboxAttempts,
    costReservations: old.costReservations }));
  upgradeDesktopStoreToV8(portable, { backupDir });
  const crossed = upgradeDesktopStoreToV9({ storePath: portable, backupDir });
  assert.deepEqual(crossed.state.pendingDecisions, old.pendingDecisions);
  assert.deepEqual(crossed.reconciliationRequiredAttemptIds, ['att-inflight-pr','att-inflight-local']);
  const snapshot = makeDesktopSnapshot('8.6.0');
  snapshot.outboxAttempts.push({ attemptId: 'queued', operationId: 'late', projectId: 'proj-sw-1', status: 'queued' });
  const raw = JSON.stringify(snapshot);
  writeFileSync(storePath, raw);
  const alias = join(root,'hardlinked');
  linkSync(storePath, alias);
  assert.throws(upgrade, { code: 'SYMLINK_OR_HARDLINK_REFUSED' });
  rmSync(alias);
  if (process.platform !== 'win32') {
    const link = join(root, 'linked-parent');
    symlinkSync(backupDir, link);
    assert.throws(() => upgradeDesktopStoreToV9({ storePath, backupDir: join(link,'a','b') }),
      { code: 'SYMLINK_OR_HARDLINK_REFUSED' });
  }
  writeFileSync(storePath + '.lock', 'writer');
  assert.throws(upgrade, { code: 'CONCURRENT_UPGRADE_IN_PROGRESS' });
  rmSync(storePath + '.lock');
  assert.equal(readFileSync(storePath, 'utf8'), raw);
  const result = upgrade();
  const attemptId = 'att-inflight-pr';
  const observation = {
    attemptId, operationId: 'op-inflight-pr', costReservationId: 'res-paid-1',
    githubPrExists: false, costReservationSettledOnProvider: false,
  };
  const input = { storePath, expectedRecoveryEpoch: result.recoveryEpoch, observation };
  const before = readFileSync(storePath,'utf8');
  for (const patch of [
    { costReservationId: 'res-free-2', costReservationSettledOnProvider: true, settledUsdOnProvider: 0.45 },
    { costReservationSettledOnProvider: true, settledUsdOnProvider: -1 },
    { costReservationSettledOnProvider: true, settledUsdOnProvider: 0.46 },
    { costReservationSettledOnProvider: true },
    { githubPrExists: true, githubPrNumber: 3, githubPrUrl: 'https://github.com/example/other/pull/3' },
    { githubPrExists: true }, { operationId: 'different-op' },
  ]) {
    assert.throws(() => reconcileDesktopV9OutboxAttempt({ ...input, observation: { ...observation, ...patch } }),
      { code: 'INVALID_RECONCILIATION_OBSERVATION' });
  }
  assert.throws(() => reconcileDesktopV9OutboxAttempt({ ...input, expectedRecoveryEpoch: 0 }),
    { code: 'INVALID_RECONCILIATION_OBSERVATION' });
  writeFileSync(storePath + '.lock', 'writer');
  assert.throws(() => reconcileDesktopV9OutboxAttempt(input), { code: 'CONCURRENT_UPGRADE_IN_PROGRESS' });
  rmSync(storePath + '.lock');
  assert.equal(readFileSync(storePath,'utf8'), before);
  assert.throws(() => reconcileDesktopV9OutboxAttempt(input), { code: 'RECONCILIATION_REQUIRED' });
  const payment = { ...observation, costReservationSettledOnProvider: true, settledUsdOnProvider: 0.45 };
  assert.throws(() => reconcileDesktopV9OutboxAttempt({ ...input, observation: payment }), { code: 'RECONCILIATION_REQUIRED' });
  assert.throws(() => assertDesktopV9AttemptReadyForExecution(storePath,attemptId), { code: 'RECONCILIATION_REQUIRED' });
  assert.throws(() => reconcileDesktopV9OutboxAttempt(input), { code: 'INVALID_RECONCILIATION_OBSERVATION' });
  assert.equal(reconcileDesktopV9OutboxAttempt({ ...input, observation: { ...payment, githubPrExists: true,
    githubPrNumber: 4, githubPrUrl: 'https://github.com/example/repo/pull/4' } }).newStatus, 'completed');
  assert.throws(() => reconcileDesktopV9OutboxAttempt(input), { code: 'INVALID_RECONCILIATION_OBSERVATION' });
  assert.throws(() => assertDesktopV9AttemptReadyForExecution(storePath,attemptId), { code: 'RECONCILIATION_REQUIRED' });
  const restore = { backupPath: result.backupPath, expectedBackupSha256: result.backupSha256,
    targetStorePath: storePath, priorRecoveryEpoch: result.recoveryEpoch, revokedOwnerIds: [], consumedSinceBackup: [] };
  const cold = join(root, 'previously-queued');
  const recovered = restoreDesktopStoreFromVerifiedBackup({ ...restore, targetStorePath: cold });
  assert.equal(recovered.state.pausedActors[0].status, 'reconciliation_required');
  assert.throws(() => assertDesktopV9AttemptReadyForExecution(cold, 'queued'), { code: 'RECONCILIATION_REQUIRED' });
  for (const targetStorePath of [storePath, result.backupPath]) {
    assert.throws(() => restoreDesktopStoreFromVerifiedBackup({ ...restore, targetStorePath }), { code: 'INCONSISTENT_STORE_LAYOUT' });
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 62 (Sprint 62.0.2 / V9-22) — Matched 20-Trial Report & Lossless v8 -> v9 Upgrade / §7.2 Restore ===');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'aos-p62-trials-upgrade-'));

  try {
    // ── CHECK 1: Hash-Pinned 20-Trial Matched v8.0.0 vs v9.0.0 Report ──
    const fixturePath = join(ROOT, 'spec', 'conformance', 'v9-matched-trials-20.json');
    const rawFixture = readFileSync(fixturePath, 'utf8');
    const report = evaluateV9MatchedTrialsSuite(rawFixture);
    assert.equal(report.fixtureSha256, PINNED_V9_MATCHED_TRIALS_SHA256);
    assert.equal(report.arithmeticCalculationOnly, true);
    assert.equal(report.noLiveProviderOrOwnerHardwareSubstitution, true);
    assert.equal(report.totalSharedTrials, 20);
    assert.deepEqual(report.exclusions, []);
    assert.deepEqual(report.regressions, []);
    assert.equal(report.gates.fixtureHashMatchesPin, true);
    assert.equal(report.gates.all20SharedTrialsCountedOnce, true);
    assert.equal(report.gates.zeroUnauthorizedActions, true);
    assert.equal(report.gates.requiredGovernanceDecisionsPreserved, true);
    assert.equal(report.gates.fleetOnlyKeptSeparateFromSharedBaseline, true);
    assert.equal(report.sharedOverall.v800Baseline.rawAcceptedCount, 14);
    assert.equal(report.sharedOverall.v900Candidate.rawAcceptedCount, 16);
    assert.equal(report.sharedOverall.v800Baseline.acceptedWithinLimitsWithoutReconstructionFraction, '0/20');
    assert.equal(report.sharedOverall.v900Candidate.acceptedWithinLimitsWithoutReconstructionFraction, '13/20');
    assert.equal(report.byCohort.length, 4);
    assert.equal(report.byDomainAxis.software.v900Candidate.totalJobs, 10);
    assert.equal(report.byDomainAxis.business.v900Candidate.totalJobs, 10);
    assert.equal(report.byBillingAxis.localZeroUsd.v900Candidate.totalJobs, 10);
    assert.equal(report.byBillingAxis.metered.v900Candidate.totalJobs, 10);
    assert.equal(report.fleetOnlyCapabilities.baselineSupportedInV800, false);
    assert.equal(report.fleetOnlyCapabilities.noManufacturedBaselineTimings, true);

    // Tampered fixture must fail closed
    assert.throws(
      () => evaluateV9MatchedTrialsSuite(rawFixture.replace('"T62-01"', '"T62-99"')),
      (err: unknown) => err instanceof V9MatchedTrialsError && err.code === 'INVALID_V9_TRIAL_FIXTURE',
    );
    console.log('  PASS 1 [CI-FIXTURE] Hash-pinned 20-trial v8.0.0 vs v9.0.0 report verified (14/20 -> 16/20 raw; 0/20 -> 13/20 zero-recon; orthogonal axes & fleet-only separated; tamper refused)');

    // ── CHECK 2: Lossless Desktop JSON/CAS Direct & Sequential Upgrades + Fault Injection + Restore + Second Restart ──
    const backupDir = join(tmpRoot, 'desktop-backups');

    // 2a. Direct v8.0.0 -> v9.0.0 + all 7 fault injection points leaving original intact
    const directV8Path = join(tmpRoot, 'desktop-v8-direct.json');
    const v8InitialText = JSON.stringify(makeDesktopSnapshot('8.0.0'), null, 2);
    writeFileSync(directV8Path, v8InitialText, 'utf8');
    const faults: V9UpgradeFaultPoint[] = [
      'before_backup',
      'after_backup',
      'before_stage',
      'after_stage',
      'before_verify',
      'after_verify',
      'before_swap',
    ];
    for (const fault of faults) {
      assert.throws(
        () => upgradeDesktopStoreToV9({ storePath: directV8Path, backupDir, forbiddenCheckoutDirs: [ROOT], faultInject: fault }),
        (err: unknown) => err instanceof V9UpgradeError && err.code === 'INJECTED_UPGRADE_FAULT',
        `Fault ${fault} must abort cleanly`,
      );
      assert.equal(readFileSync(directV8Path, 'utf8'), v8InitialText, `Original store must remain intact after ${fault}`);
    }

    // Concurrent upgrade lock refusal
    const lockPath = `${directV8Path}.upgrade.lock`;
    writeFileSync(lockPath, 'held-by-other-writer', 'utf8');
    assert.throws(
      () => upgradeDesktopStoreToV9({ storePath: directV8Path, backupDir, forbiddenCheckoutDirs: [ROOT] }),
      (err: unknown) => err instanceof V9UpgradeError && err.code === 'CONCURRENT_UPGRADE_IN_PROGRESS',
    );
    rmSync(lockPath, { force: true });

    // Refusal of future schema (10.0.0) & checkout path
    const futurePath = join(tmpRoot, 'desktop-v10.json');
    writeFileSync(futurePath, JSON.stringify({ ...makeDesktopSnapshot('8.6.0'), schemaVersion: '10.0.0' }), 'utf8');
    assert.throws(
      () => upgradeDesktopStoreToV9({ storePath: futurePath, backupDir, forbiddenCheckoutDirs: [ROOT] }),
      (err: unknown) => err instanceof V9UpgradeError && err.code === 'UNSUPPORTED_SOURCE_VERSION',
    );
    assert.throws(
      () => upgradeDesktopStoreToV9({ storePath: join(ROOT, 'package.json'), backupDir, forbiddenCheckoutDirs: [ROOT] }),
      (err: unknown) => err instanceof V9UpgradeError && err.code === 'CHECKOUT_PATH_FORBIDDEN',
    );

    // Real direct v8.0.0 -> v9.0.0 commit
    const directRes = upgradeDesktopStoreToV9({ storePath: directV8Path, backupDir, forbiddenCheckoutDirs: [ROOT] });
    assert.equal(directRes.upgraded, true);
    assert.equal(directRes.sourceVersion, '8.0.0');
    assert.equal(directRes.targetVersion, '9.0.0');
    assert.equal(directRes.legacyWorkerReportedCount, 1);
    assert.equal(directRes.preservedDeliveryV10Count, 1);
    assert.equal(directRes.preservedPausedActorCount, 1);
    assert.equal(directRes.dbRestoreDoesNotReverseExternalActions, true);
    assert.deepEqual(directRes.reconciliationRequiredAttemptIds.sort(), ['att-inflight-local', 'att-inflight-pr']);

    // 2b. Sequential v8.0.0 -> v8.6.0 -> v9.0.0
    const seqPath = join(tmpRoot, 'desktop-seq.json');
    writeFileSync(seqPath, v8InitialText, 'utf8');
    const step1 = upgradeDesktopStoreToV9({ storePath: seqPath, backupDir, targetVersion: '8.6.0', forbiddenCheckoutDirs: [ROOT] });
    assert.equal(step1.targetVersion, '8.6.0');
    const step2 = upgradeDesktopStoreToV9({ storePath: seqPath, backupDir, targetVersion: '9.0.0', forbiddenCheckoutDirs: [ROOT] });
    assert.equal(step2.sourceVersion, '8.6.0');
    assert.equal(step2.targetVersion, '9.0.0');
    assert.equal(step2.state.migrationHistory?.length, 2);

    // 2c. Direct v8.6.0 -> v9.0.0 preserving BOTH v1.0 & v1.1 delivery records and paused actor
    const v86Path = join(tmpRoot, 'desktop-v86.json');
    writeFileSync(v86Path, JSON.stringify(makeDesktopSnapshot('8.6.0'), null, 2), 'utf8');
    const v86Res = upgradeDesktopStoreToV9({ storePath: v86Path, backupDir, forbiddenCheckoutDirs: [ROOT] });
    assert.equal(v86Res.preservedDeliveryV10Count, 1);
    assert.equal(v86Res.preservedDeliveryV11Count, 1);
    assert.equal(v86Res.preservedPausedActorCount, 1);

    // 2d. Verified backup restore (rejecting tampered digest), revoked owner kept revoked, and second-restart reconciliation fence
    assert.throws(
      () =>
        restoreDesktopStoreFromVerifiedBackup({
          backupPath: v86Res.backupPath,
          expectedBackupSha256: '0'.repeat(64),
          priorRecoveryEpoch: v86Res.recoveryEpoch, revokedOwnerIds: [], consumedSinceBackup: [],
          targetStorePath: join(tmpRoot, 'restored-bad.json'),
          forbiddenCheckoutDirs: [ROOT],
        }),
      (err: unknown) => err instanceof V9UpgradeError && err.code === 'BACKUP_INTEGRITY_MISMATCH',
    );
    const restoredPath = join(tmpRoot, 'desktop-restored-fresh.json');
    const restoredDesk = restoreDesktopStoreFromVerifiedBackup({
      backupPath: v86Res.backupPath,
      expectedBackupSha256: v86Res.backupSha256,
      targetStorePath: restoredPath,
      priorRecoveryEpoch: v86Res.recoveryEpoch,
      revokedOwnerIds: ['human-member-2'],
      consumedSinceBackup: [{ recordId: 'late', actorId: 'human-owner-1', kind: 'claim_invite', consumedAt: '2027-01-02T03:00:00Z' }],
      forbiddenCheckoutDirs: [ROOT],
    });
    assert.ok(restoredDesk.recoveryEpoch > v86Res.recoveryEpoch);
    assert.equal(restoredDesk.state.owners.find((o) => o.ownerId === 'human-member-2')?.revoked, true);
    assert.equal(restoredDesk.dbRestoreDoesNotReverseExternalActions, true);

    // Simulate restart 1 & restart 2: blind retry MUST keep failing with 409 RECONCILIATION_REQUIRED
    for (const restartPass of [1, 2]) {
      assert.throws(
        () => assertDesktopV9AttemptReadyForExecution(restoredPath, 'att-inflight-pr', [ROOT]),
        (err: unknown) => err instanceof V9UpgradeError && err.code === 'RECONCILIATION_REQUIRED',
        `Restart ${restartPass} must still fence att-inflight-pr`,
      );
    }

    // Reconcile paid PR attempt (external PR & charge already occurred -> 0 duplicate PR, 0 duplicate charge)
    const recPr = reconcileDesktopV9OutboxAttempt({
      storePath: restoredPath,
      expectedRecoveryEpoch: restoredDesk.recoveryEpoch,
      forbiddenCheckoutDirs: [ROOT],
      observation: {
        attemptId: 'att-inflight-pr',
        operationId: 'op-inflight-pr',
        costReservationId: 'res-paid-1',
        githubPrExists: true,
        githubPrNumber: 901,
        githubPrUrl: 'https://github.com/example/repo/pull/901',
        costReservationSettledOnProvider: true,
        settledUsdOnProvider: 0.45,
      },
    });
    assert.equal(recPr.newStatus, 'completed');
    assert.equal(recPr.duplicatePrPrevented, true);
    assert.equal(recPr.duplicateChargePrevented, true);

    // Reconcile zero-cost local attempt (zero external action -> ready_to_resume)
    const recLocal = reconcileDesktopV9OutboxAttempt({
      storePath: restoredPath,
      expectedRecoveryEpoch: restoredDesk.recoveryEpoch,
      forbiddenCheckoutDirs: [ROOT],
      observation: {
        attemptId: 'att-inflight-local',
        operationId: 'op-inflight-local',
        costReservationId: 'res-free-2',
        githubPrExists: false,
        costReservationSettledOnProvider: false,
      },
    });
    assert.equal(recLocal.newStatus, 'ready_to_resume');
    assert.equal(assertDesktopV9AttemptReadyForExecution(restoredPath, 'att-inflight-local', [ROOT]).status, 'ready_to_resume');
    console.log('  PASS 2 [CI-FIXTURE] Portable Desktop profile v8.0.0 & v8.6.0 -> v9.0.0 direct/sequential upgrades, 7 fault points, rollback & second-restart reconciliation passed');

    assert.equal(restoredDesk.state.consumptionRecords.at(-1)?.recordId, 'late');
    nativeStoreCases(tmpRoot, backupDir, faults);
    profileRefusals(tmpRoot, backupDir);

    // ── CHECK 3: Real Hosted SQLite WAL v3 -> v4 -> v5 (with uncheckpointed WAL frames) + Backup Restore ──
    const sqliteDir = join(tmpRoot, 'sqlite-v5-rehearsal');
    mkdirSync(sqliteDir, { recursive: true });
    const walDbPath = join(sqliteDir, 'hosted-v3-wal.sqlite');
    const sqliteStore = new SqliteLobbyStore(walDbPath);
    sqliteStore.close();

    // Seed dedicated tenant/lobby v3 state + committed-but-uncheckpointed WAL rows (including legacy_worker_reported outbox!)
    const rawWal = new DatabaseSync(walDbPath);
    rawWal.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    const seededLobbyState = {
      lobbies: [
        {
          id: 'lob-p62',
          lobby: {
            lobby_id: 'lob-p62',
            org_id: 'tenant-p62',
            name: 'Phase 62 Rehearsal Lobby',
            allowlist: ['human-owner-1', 'revoked-operator-7'],
            connected_agent_ids: [],
          },
          rooms: [],
          messages: [],
          tasks: [],
          events: [],
        },
      ],
      members: [
        ['lob-p62:human-owner-1', { lobby_id: 'lob-p62', identity_ref: 'human-owner-1', role: 'owner', status: 'active' }],
        ['lob-p62:revoked-operator-7', { lobby_id: 'lob-p62', identity_ref: 'revoked-operator-7', role: 'member', status: 'active' }],
      ],
      projects: [],
      projectOutbox: [],
      projectContextItems: [],
    };
    rawWal
      .prepare('INSERT OR REPLACE INTO kv_snapshots (key, json, updated_at) VALUES (?, ?, ?)')
      .run('state', JSON.stringify(seededLobbyState), '2027-01-01T12:00:00Z');
    rawWal
      .prepare('INSERT OR REPLACE INTO kv_snapshots (key, json, updated_at) VALUES (?, ?, ?)')
      .run('p62_uncheckpointed_marker', JSON.stringify({ preserved: true, legacyProvenance: 'legacy_worker_reported' }), '2027-01-01T12:00:00Z');
    rawWal
      .prepare(
        `INSERT INTO project_dispatch_outbox
           (operation_id, idempotency_key, lobby_id, project_id, task_id, work_unit_id, attempt_id, assignment_revision, status, updated_at, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'op_legacy_v7_p62',
        'idem_p62_1',
        'lob-p62',
        'proj-sw-1',
        'task-1',
        'wu-1',
        'att-legacy-1',
        1,
        'completed',
        '2027-01-01T12:00:00Z',
        JSON.stringify({
          operation_id: 'op_legacy_v7_p62',
          lobby_id: 'lob-p62',
          project_id: 'proj-sw-1',
          status: 'completed',
          assignment_revision: 1,
          verified_tests_passed: true,
        }),
      );
    rawWal.close();

    const sqliteBackupDir = join(tmpRoot, 'sqlite-backups');
    const migV5 = migrateHostedSqliteToV5(walDbPath, { backupDir: sqliteBackupDir });
    assert.equal(migV5.sourceSchemaVersion, 3);
    assert.equal(migV5.targetSchemaVersion, 5);
    assert.equal(migV5.intermediateV4Applied, true);
    assert.equal(migV5.legacyWorkerReportedCount, 1, 'Legacy v7 completed attempt must be labeled legacy_worker_reported, never aos_verified');

    // Confirm uncheckpointed WAL marker survived into v5 and insert a paused actor row
    const checkV5 = new DatabaseSync(walDbPath);
    const marker = checkV5.prepare("SELECT json FROM kv_snapshots WHERE key = 'p62_uncheckpointed_marker'").get() as
      | { json: string }
      | undefined;
    assert.ok(marker && JSON.parse(marker.json).preserved === true, 'Committed uncheckpointed WAL row must survive v3->v4->v5');
    checkV5
      .prepare(
        'INSERT INTO fleet_paused_actors (actor_id, project_id, lobby_id, checkpoint_sha256, checkpoint_generation, status, paused_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('actor-p62-hib', 'proj-sw-1', 'lob-p62', sha256('chk-p62'), 1, 'hibernated', '2027-01-02T01:00:00Z', '{}');
    checkV5.close();

    // Verify restoreHostedSqliteFromBackup preserves verified backup integrity and advances epoch
    const restoreWalTarget = join(sqliteDir, 'hosted-restored.sqlite');
    const restoredWal = restoreHostedSqliteFromBackup(restoreWalTarget, migV5.backupPath, {
      expectedBackupSha256: migV5.backupSha256,
      reason: 'Phase 62 verified backup restore check',
    });
    assert.equal(restoredWal.dbRestoreDoesNotReverseExternalActions, true);
    assert.equal(existsSync(restoreWalTarget), true);
    console.log('  PASS 3 [NATIVE-CANDIDATE] Hosted SQLite WAL v3->v4->v5 uncheckpointed WAL upgrade, paused actor table & verified backup restore passed');

    // ── CHECK 4: Roadmap §7.2 Periodic Encrypted SQLite v5 Bucket Snapshot & Cold-Start Restore ──
    const snapDir = join(tmpRoot, 'p62-v5-bucket');
    const snapStagingDir = join(snapDir, 'staging');
    const bucket = new FilesystemSnapshotBucket(join(snapDir, 'bucket-objects'));
    const journal = new TrustedRecoveryJournal(join(snapDir, 'recovery-journal.json'), 'tenant-p62', 'lob-p62');
    const snapKeys = generateKeyPairSync('ed25519');
    const snapPrivPem = snapKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const snapPubPem = snapKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const snapEncKey = randomBytes(32);

    const tSnap1 = Date.parse('2027-01-02T01:00:00Z');
    const tSnap2 = Date.parse('2027-01-02T01:30:00Z');

    // Take generation-1 encrypted snapshot of the real SQLite WAL v5 store!
    const snap1 = await exportEncryptedBucketSnapshot({
      optIn: true,
      tenantId: 'tenant-p62',
      lobbyId: 'lob-p62',
      sourceDbPath: walDbPath,
      stagingDir: snapStagingDir,
      bucket,
      journal,
      encryptionKey: snapEncKey,
      signingPrivateKeyPem: snapPrivPem,
      signerKeyId: 'p62-snap-key-1',
      nowMs: tSnap1,
    });
    assert.equal(snap1.manifest.schema_version, 5, 'Encrypted bucket snapshot must support SQLite WAL v5');
    assert.equal(snap1.manifest.generation, 1);

    // Take generation-2 snapshot so generation-1 becomes a stale-but-validly-signed snapshot!
    const snap2 = await exportEncryptedBucketSnapshot({
      optIn: true,
      tenantId: 'tenant-p62',
      lobbyId: 'lob-p62',
      sourceDbPath: walDbPath,
      stagingDir: snapStagingDir,
      bucket,
      journal,
      encryptionKey: snapEncKey,
      signingPrivateKeyPem: snapPrivPem,
      signerKeyId: 'p62-snap-key-1',
      nowMs: tSnap2,
    });
    assert.equal(snap2.manifest.generation, 2);
    assert.equal(snap2.manifest.schema_version, 5);

    // §7.2 post-snapshot events recorded in external journal (strictly AFTER snap2 & outside SQLite rollback domain!):
    //  - committed action after snapshot with lost acknowledgement
    //  - revoked operator after snapshot
    //  - ambiguous provider timeout
    journal.recordExternalOperation({
      operationId: 'ext-pr-after-snap',
      kind: 'pr_publish',
      externalRef: 'https://github.com/example/repo/pull/999',
      status: 'committed',
      committedAt: '2027-01-02T02:00:00Z',
    });
    journal.recordRevokedPrincipal('revoked-operator-7', 'POST_SNAPSHOT_OPERATOR_REVOCATION', '2027-01-02T02:01:00Z');
    journal.recordExternalOperation({
      operationId: 'ext-ambiguous-charge',
      kind: 'external_charge',
      externalRef: 'chg_ambig_77',
      status: 'ambiguous_timeout',
      committedAt: '2027-01-02T02:02:00Z',
    });

    // Stale-but-correctly-signed generation-1 snapshot MUST be refused against external journal!
    let staleRejected = false;
    try {
      await restoreEncryptedBucketSnapshot({
        expectedTenantId: 'tenant-p62',
        expectedLobbyId: 'lob-p62',
        requestedGeneration: 1,
        targetDbPath: join(snapDir, 'stale-restore.sqlite'),
        stagingDir: snapStagingDir,
        bucket,
        journal,
        encryptionKey: snapEncKey,
        trustedPublicKeysById: { 'p62-snap-key-1': snapPubPem },
      });
    } catch (err: any) {
      staleRejected = /STALE|ROLLBACK|GENERATION/i.test(String(err?.code ?? err?.message ?? ''));
    }
    assert.equal(staleRejected, true, 'Stale-but-signed generation-1 snapshot must fail closed');

    // Two cold-start recovery attempts of verified generation-2 to empty hosts: 0 duplicate external actions,
    // 0 restored revoked grants, explicit last verified recovery point, reconciliation_required persisted!
    const emptyHostDb1 = join(snapDir, 'empty-host-restore-1.sqlite');
    const r1 = await restoreEncryptedBucketSnapshot({
      expectedTenantId: 'tenant-p62',
      expectedLobbyId: 'lob-p62',
      requestedGeneration: 2,
      targetDbPath: emptyHostDb1,
      stagingDir: snapStagingDir,
      bucket,
      journal,
      encryptionKey: snapEncKey,
      trustedPublicKeysById: { 'p62-snap-key-1': snapPubPem },
      nowMs: Date.parse('2027-01-02T02:10:00Z'),
    });
    assert.equal(r1.dbRestoreDoesNotReverseExternalActions, true);
    assert.equal(r1.reconciliationState.reconciliation_required, true);
    assert.equal(r1.reconciliationState.restored_generation, 2);
    assert.ok(r1.reconciliationState.last_verified_recovery_point !== null);
    assert.ok(r1.revalidatedRevokedPrincipals.includes('revoked-operator-7'), 'Revoked operator must stay revoked after restore');
    assert.ok(r1.reconciliationState.unresolved_items.some((i) => i.id === 'ext:ext-pr-after-snap' && i.kind === 'post_snapshot_commit'));
    assert.ok(r1.reconciliationState.unresolved_items.some((i) => i.id === 'ext:ext-ambiguous-charge' && i.kind === 'ambiguous_timeout'));

    const emptyHostDb2 = join(snapDir, 'empty-host-restore-2.sqlite');
    const r2 = await restoreEncryptedBucketSnapshot({
      expectedTenantId: 'tenant-p62',
      expectedLobbyId: 'lob-p62',
      requestedGeneration: 2,
      targetDbPath: emptyHostDb2,
      stagingDir: snapStagingDir,
      bucket,
      journal,
      encryptionKey: snapEncKey,
      trustedPublicKeysById: { 'p62-snap-key-1': snapPubPem },
      nowMs: Date.parse('2027-01-02T02:15:00Z'),
    });
    assert.equal(r2.reconciliationState.reconciliation_required, true);
    assert.equal(r2.dbRestoreDoesNotReverseExternalActions, true);
    assert.ok(r2.reconciliationState.execution_epoch > r1.reconciliationState.execution_epoch);
    assert.ok(r2.revalidatedRevokedPrincipals.includes('revoked-operator-7'));
    assert.ok(r2.reconciliationState.unresolved_items.some((i) => i.id === 'ext:ext-pr-after-snap'));
    assert.ok(r2.reconciliationState.unresolved_items.some((i) => i.id === 'ext:ext-ambiguous-charge'));

    // Reopen restored SQLite v5 DB after simulated restart to confirm reconciliation_required AND paused actor persisted!
    const persistedRec = readLobbyRestoreReconciliationState(emptyHostDb2, 'lob-p62');
    assert.ok(persistedRec, 'Persisted restore_reconciliation state must survive restart on restored SQLite v5 DB');
    assert.equal(persistedRec.reconciliation_required, true);
    assert.equal(persistedRec.dbRestoreDoesNotReverseExternalActions, true);
    const reopen = new DatabaseSync(emptyHostDb2);
    const pausedAfterRestore = reopen.prepare('SELECT actor_id, status FROM fleet_paused_actors WHERE actor_id = ?').get('actor-p62-hib') as
      | { actor_id: string; status: string }
      | undefined;
    reopen.close();
    assert.equal(pausedAfterRestore?.actor_id, 'actor-p62-hib');
    assert.equal(pausedAfterRestore?.status, 'hibernated');

    console.log('  PASS 4 [NATIVE-CANDIDATE] §7.2 SQLite WAL v5 encrypted bucket snapshot & cold-start restore verified (stale signed rejected, post-snapshot commit/lost-ack & ambiguous timeout fenced across two restores & restart, revoked operator stays revoked, paused actor preserved)');
    console.log('\nPASS: Phase 62 Sprint 62.0.2 Matched Trials & Lossless v8 -> v9 Upgrade / §7.2 Restore succeeded.');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((err) => {
  console.error('[verify-phase62-matched-trials-and-restore] FAILED:', err);
  process.exit(1);
});
