// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 61 (Sprint 61.0.2 / V9-21) Verification Suite:
 * 1. Multi-Tenant Worker-Slot Fairness across native SQLite WAL (`v5`) AND live PostgreSQL 16+
 *    (`AGENT_OS_REQUIRE_LIVE_POSTGRES=1` enforced in CI `postgres-governance` job):
 *    - Reproducible fairness workload: 2 continuously eligible tenants (`tenant-alpha` weight 2,
 *      `tenant-beta` weight 1, `maxSlots: 2`, `globalMaxSlots: 2`, `maxWaitRounds: 2`) while
 *      busy `tenant-alpha` continuously retries -> both make bounded progress within `maxWaitRounds`
 *      scheduling rounds without violating global or per-tenant ceilings.
 *    - Waiter cancellation (`cancelWaiter`), slot release (`releaseSlot`), live tenant revocation
 *      (`revokeTenant` fencing active leases & purging queued waiters -> `403 TENANT_REVOKED`),
 *      stale lease expiration (`expireStaleLeases` -> `409 WORK_UNIT_FENCED`), and 2 concurrent
 *      schedulers racing for the last slot across simulated process restart.
 * 2. Paired-node migration transport vs. node-local `serve-local` compositor credential boundary.
 * 3. Native Hosted SQLite WAL `v3 -> v4 -> v5`, `v4 -> v5`, and fresh `v5` migrations with
 *    committed-but-uncheckpointed WAL frames, exclusive SHA-256 backups outside checkouts,
 *    legacy `legacy_worker_reported` provenance preservation, fault injection before/after every
 *    durable step, atomic rollback, `409 RECONCILIATION_REQUIRED` across restart, and
 *    `dbRestoreDoesNotReverseExternalActions: true`.
 */

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import {
  assertMigrationCompositorCredentialBoundary,
  assertOutboxOperationReadyToDispatch,
  initializeFreshV5HostedSqliteStore,
  inspectHostedSqliteStore,
  migrateHostedSqliteToV5,
  PostgresFleetFairnessPlane,
  restoreHostedSqliteFromBackup,
  SqliteFleetFairnessPlane,
  SqliteLobbyStore,
  SqliteV5MigrationError,
  type FleetFairnessPlane,
  type SqliteV5FaultPoint,
} from '@agent-os/lobby-server';

const require = createRequire(import.meta.url);
const ROOT = resolve(process.cwd());

function openRawSqlite(dbPath: string): {
  exec(sql: string): void;
  prepare(sql: string): { run(...p: unknown[]): unknown; get(...p: unknown[]): Record<string, unknown> | undefined; all(...p: unknown[]): Array<Record<string, unknown>> };
  close(): void;
} {
  const mod = require('node:sqlite') as { DatabaseSync: new (p: string) => any };
  return new mod.DatabaseSync(dbPath);
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function runFairnessSuite(
  schedA: FleetFairnessPlane,
  schedB: FleetFairnessPlane,
  reopenAfterRestart: () => Promise<{ plane: FleetFairnessPlane; close: () => Promise<void> }>,
  label: string,
): Promise<void> {
  await schedA.initializeSchema();

  const poolId = `pool-fair-${schedA.backend}`;
  const baseNow = Date.parse('2027-01-01T12:00:00Z');
  await schedA.configurePool({ poolId, globalMaxSlots: 2 });
  await schedA.registerTenant({ poolId, tenantId: 'tenant-alpha', maxSlots: 2, weight: 2, maxWaitRounds: 2 });
  await schedA.registerTenant({ poolId, tenantId: 'tenant-beta', maxSlots: 2, weight: 1, maxWaitRounds: 2 });

  // 1. Reproducible bounded-fairness workload: busy tenant-alpha keeps retrying while tenant-beta is continuously eligible
  const alphaGrants: number[] = [];
  const betaGrants: number[] = [];
  let maxBetaGap = 0;
  let lastBetaRound = 0;

  for (let round = 1; round <= 10; round += 1) {
    // Both tenants always have eligible queued work; busy tenant-alpha enqueues extra retry pressure
    const enqA1 = await schedA.enqueueWaiter({ poolId, tenantId: 'tenant-alpha', actorId: `alpha-actor-${round}a` });
    const enqA2 = await schedB.enqueueWaiter({ poolId, tenantId: 'tenant-alpha', actorId: `alpha-actor-${round}b` });
    const enqB = await schedA.enqueueWaiter({ poolId, tenantId: 'tenant-beta', actorId: `beta-actor-${round}` });
    assert.equal(enqA1.ok, true);
    assert.equal(enqA2.ok, true);
    assert.equal(enqB.ok, true);

    const bypass = await schedB.acquireSlotDirect({
      poolId, tenantId: 'tenant-alpha', actorId: 'retry', schedulerId: 'sched-b',
      nowMs: baseNow + round * 1000, leaseTtlMs: 30_000,
    });
    assert.ok(!bypass.ok && bypass.code === 'FAIR_QUEUE_PENDING', `${label}: direct retry jumped eligible work`);
    const d = await schedA.dispatchNextFairSlot({
      poolId,
      schedulerId: 'sched-a',
      nowMs: baseNow + round * 1000,
      leaseTtlMs: 30_000,
    });
    assert.equal(d.ok, true, `${label}: expected dispatch ok on round ${round}`);
    if (d.ok) {
      if (d.lease.tenantId === 'tenant-alpha') {
        alphaGrants.push(d.schedulingRound);
      } else {
        betaGrants.push(d.schedulingRound);
        const gap = d.schedulingRound - lastBetaRound;
        if (lastBetaRound > 0 && gap > maxBetaGap) maxBetaGap = gap;
        lastBetaRound = d.schedulingRound;
      }
      // Keep 1 slot occupied and release on next step to exercise ceiling & continual churn
      const snap = await schedA.getPoolSnapshot(poolId);
      assert.ok(snap && snap.activeLeases.length <= 2, `${label}: globalMaxSlots=2 must never be exceeded`);
      if (snap.activeLeases.length >= 2) {
        const oldest = snap.activeLeases[0]!;
        await schedB.releaseSlot({ poolId, leaseId: oldest.leaseId });
      }
    }
  }
  assert.ok(alphaGrants.length >= 4, `${label}: higher-weight tenant-alpha should receive >=4 grants, got ${alphaGrants.length}`);
  assert.ok(betaGrants.length >= 3, `${label}: lower-weight tenant-beta must make bounded progress (>=3 grants), got ${betaGrants.length}`);
  assert.ok(maxBetaGap <= 3, `${label}: tenant-beta wait gap ${maxBetaGap} exceeded maxWaitRounds+1 bound`);

  // Release remaining active slots and verify waiter cancellation
  const midSnap = await schedA.getPoolSnapshot(poolId);
  assert.ok(midSnap);
  for (const l of midSnap.activeLeases) {
    await schedA.releaseSlot({ poolId, leaseId: l.leaseId });
  }
  const toCancel = await schedA.enqueueWaiter({ poolId, tenantId: 'tenant-beta', actorId: 'beta-cancel-me' });
  assert.equal(toCancel.ok, true);
  if (toCancel.ok) {
    const cancelRes = await schedB.cancelWaiter({ poolId, waitId: toCancel.waitId });
    assert.equal(cancelRes.cancelled, true);
    const cancelAgain = await schedB.cancelWaiter({ poolId, waitId: toCancel.waitId });
    assert.equal(cancelAgain.cancelled, false);
  }

  // 2. Stale lease expiration & fencing (`409 WORK_UNIT_FENCED`)
  const leasePool = `pool-race-${schedA.backend}`;
  await schedA.configurePool({ poolId: leasePool, globalMaxSlots: 2 });
  await schedA.registerTenant({ poolId: leasePool, tenantId: 'tenant-1', maxSlots: 2, weight: 1, maxWaitRounds: 2 });
  await schedA.registerTenant({ poolId: leasePool, tenantId: 'tenant-2', maxSlots: 2, weight: 1, maxWaitRounds: 2 });

  const shortLease = await schedA.acquireSlotDirect({
    poolId: leasePool,
    tenantId: 'tenant-1',
    actorId: 'actor-short-ttl',
    schedulerId: 'sched-a',
    nowMs: baseNow,
    leaseTtlMs: 5_000,
  });
  assert.equal(shortLease.ok, true);
  assert.ok(shortLease.ok);
  assert.equal((await schedB.releaseSlot({
    poolId: leasePool, leaseId: shortLease.lease.leaseId, schedulerId: 'sched-b',
  })).released, false);
  const okBeforeExpiry = await schedB.assertActiveLease({
    poolId: leasePool,
    leaseId: shortLease.lease.leaseId,
    leaseEpoch: shortLease.lease.leaseEpoch,
    nowMs: baseNow + 2_000,
  });
  assert.equal(okBeforeExpiry.ok, true);

  // Advance clock past TTL -> lease expires and is fenced (`409 WORK_UNIT_FENCED`)
  const expRes = await schedB.expireStaleLeases({ poolId: leasePool, nowMs: baseNow + 6_000 });
  assert.ok(expRes.fencedLeaseIds.includes(shortLease.lease.leaseId));
  const fencedCheck = await schedA.assertActiveLease({
    poolId: leasePool,
    leaseId: shortLease.lease.leaseId,
    leaseEpoch: shortLease.lease.leaseEpoch,
    nowMs: baseNow + 6_000,
  });
  assert.equal(fencedCheck.ok, false);
  if (!fencedCheck.ok) {
    assert.equal(fencedCheck.status, 409);
    assert.equal(fencedCheck.code, 'WORK_UNIT_FENCED');
  }

  // 3. Two schedulers racing concurrently for the LAST free slot across simulated restart
  // Occupy slot 0 first so only slot 1 remains free
  const slot0 = await schedA.acquireSlotDirect({
    poolId: leasePool,
    tenantId: 'tenant-1',
    actorId: 'actor-slot-0',
    schedulerId: 'sched-a',
    nowMs: baseNow + 10_000,
    leaseTtlMs: 60_000,
  });
  assert.equal(slot0.ok, true);

  const [raceA, raceB] = await Promise.all([
    schedA.acquireSlotDirect({
      poolId: leasePool,
      tenantId: 'tenant-1',
      actorId: 'actor-race-a',
      schedulerId: 'sched-a',
      nowMs: baseNow + 10_500,
      leaseTtlMs: 60_000,
      lockHoldMsForTest: schedA.backend === 'postgres' ? 40 : 0,
    }),
    schedB.acquireSlotDirect({
      poolId: leasePool,
      tenantId: 'tenant-2',
      actorId: 'actor-race-b',
      schedulerId: 'sched-b',
      nowMs: baseNow + 10_500,
      leaseTtlMs: 60_000,
      lockHoldMsForTest: schedB.backend === 'postgres' ? 40 : 0,
    }),
  ]);
  const winners = [raceA, raceB].filter((r) => r.ok);
  const losers = [raceA, raceB].filter((r) => !r.ok);
  assert.equal(winners.length, 1, `${label}: strictly 1 scheduler may win the last slot`);
  assert.equal(losers.length, 1, `${label}: losing scheduler must fail closed`);
  if (!losers[0]!.ok) {
    assert.equal(losers[0]!.status, 429);
    assert.equal(losers[0]!.code, 'SLOT_POOL_EXHAUSTED');
  }

  await assert.rejects(schedA.configurePool({ poolId: leasePool, globalMaxSlots: 1 }), /POOL_RESIZE_CONFLICT/);
  const policyPool = 'pool-weight-' + schedA.backend;
  await schedA.configurePool({ poolId: policyPool, globalMaxSlots: 2 });
  const policy = { poolId: policyPool, tenantId: 'high', maxSlots: 2, weight: 5, maxWaitRounds: 10 };
  await schedA.registerTenant(policy);
  await schedA.registerTenant({ ...policy, tenantId: 'low', weight: 2 });
  await schedA.registerTenant({ ...policy, tenantId: 'idle', weight: 100 });
  const admission = { poolId: policyPool, schedulerId: 'scheduler', nowMs: baseNow, leaseTtlMs: 1000 };
  for (const actorId of ['a', 'b']) {
    assert.ok((await schedA.acquireSlotDirect({ ...admission, tenantId: 'high', actorId })).ok);
  }
  await assert.rejects(schedB.registerTenant({ ...policy, maxSlots: 1 }), /TENANT_RESIZE_CONFLICT/);
  await schedA.expireStaleLeases({ poolId: policyPool, nowMs: baseNow + 1100 });
  let highGrants = 0;
  for (let step = 0; step < 14; step++) {
    for (const tenantId of ['high', 'low']) {
      await schedA.enqueueWaiter({ poolId: policyPool, tenantId, actorId: tenantId + step });
    }
    const result = await schedB.dispatchNextFairSlot({ ...admission, nowMs: baseNow + 1200 });
    assert.ok(result.ok);
    if (result.lease.tenantId === 'high') highGrants++;
    await schedB.releaseSlot({ poolId: policyPool, leaseId: result.lease.leaseId, schedulerId: 'scheduler' });
  }
  assert.equal(highGrants, 10, `${label}: idle tenant distorted 5:2 grants`);

  // 4. Tenant revocation immediately fences active leases, purges queued waiters & persists across restart
  const queuedBeforeRevoke = await schedA.enqueueWaiter({ poolId: leasePool, tenantId: 'tenant-1', actorId: 'actor-queued-rev' });
  assert.equal(queuedBeforeRevoke.ok, true);
  const revRes = await schedB.revokeTenant({ poolId: leasePool, tenantId: 'tenant-1', reason: 'POLICY_REVOKED' });
  assert.equal(revRes.revoked, true);
  assert.ok(revRes.fencedLeaseIds.length >= 1, `${label}: revoking tenant-1 must fence active lease(s)`);
  assert.ok(revRes.purgedWaitIds.length >= 1, `${label}: revoking tenant-1 must purge queued waiter(s)`);
  assert.equal(revRes.policyEpoch, 2);

  // Reopen brand-new scheduler instance (simulated process restart) and verify persisted leases + revocation
  const restarted = await reopenAfterRestart();
  try {
    const snapAfterRestart = await restarted.plane.getPoolSnapshot(leasePool);
    assert.ok(snapAfterRestart);
    const t1 = snapAfterRestart.tenants.find((t) => t.tenantId === 'tenant-1');
    assert.equal(t1?.revoked, true, `${label}: revoked tenant must stay revoked across restart`);
    assert.equal(t1?.activeSlots, 0, `${label}: revoked tenant must have 0 active slots across restart`);

    const blockedAfterRestart = await restarted.plane.acquireSlotDirect({
      poolId: leasePool,
      tenantId: 'tenant-1',
      actorId: 'actor-revoked-retry',
      schedulerId: 'sched-restarted',
      nowMs: baseNow + 12_000,
      leaseTtlMs: 30_000,
    });
    assert.equal(blockedAfterRestart.ok, false);
    if (!blockedAfterRestart.ok) {
      assert.equal(blockedAfterRestart.status, 403);
      assert.equal(blockedAfterRestart.code, 'TENANT_REVOKED');
    }

    if (slot0.ok) {
      const slot0PostRevoke = await restarted.plane.assertActiveLease({
        poolId: leasePool,
        leaseId: slot0.lease.leaseId,
        leaseEpoch: slot0.lease.leaseEpoch,
        nowMs: baseNow + 12_000,
      });
      assert.equal(slot0PostRevoke.ok, false);
    }
  } finally {
    await restarted.close();
  }
}

async function runSqliteMigrationAndRollbackSuite(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'aos-phase61-v5-mig-'));
  const backupDir = join(workDir, 'backups');
  try {
    // A. Fresh v5 store creation + reopen via SqliteLobbyStore
    const freshPath = join(workDir, 'fresh-v5.sqlite');
    const freshInsp = initializeFreshV5HostedSqliteStore(freshPath);
    assert.equal(freshInsp.schemaVersion, 5);
    assert.equal(freshInsp.hasV5Tables, true);
    assert.equal(freshInsp.consistent, true);
    const freshStore = new SqliteLobbyStore(freshPath);
    assert.equal(freshStore.getStoredSchemaVersion(), 5);
    freshStore.close();

    // A live v5 connection retains committed WAL frames. Busy checkpoints must
    // fail closed and an idempotent backup must include its last commitment.
    const writer = openRawSqlite(freshPath);
    writer.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO kv_snapshots VALUES('wal-proof','42','now'); BEGIN IMMEDIATE");
    assert.throws(() => migrateHostedSqliteToV5(freshPath, { backupDir }), { code: 'CONCURRENT_MIGRATION_IN_PROGRESS' });
    writer.exec('ROLLBACK');
    const currentBackup = migrateHostedSqliteToV5(freshPath, { backupDir });
    writer.close();
    const backupReader = openRawSqlite(currentBackup.backupPath);
    assert.equal(backupReader.prepare("SELECT json FROM kv_snapshots WHERE key='wal-proof'").get()?.json, '42');
    backupReader.close();

    const fleet = new SqliteFleetFairnessPlane(freshPath);
    const job = { poolId: 'restore', tenantId: 'team', actorId: 'actor' };
    await fleet.configurePool({ poolId: job.poolId, globalMaxSlots: 1 });
    await fleet.registerTenant({ ...job, maxSlots: 1, maxWaitRounds: 1, weight: 1 });
    assert.ok((await fleet.acquireSlotDirect({ ...job, schedulerId: 's', nowMs: 1, leaseTtlMs: 1000 })).ok);
    assert.ok((await fleet.enqueueWaiter({ ...job, actorId: 'waiting' })).ok);
    fleet.close();
    const queuedBackup = migrateHostedSqliteToV5(freshPath, { backupDir });
    writeFileSync(freshPath + '.v5-migration.lock', 'held');
    assert.throws(() => restoreHostedSqliteFromBackup(freshPath, queuedBackup.backupPath), { code: 'CONCURRENT_MIGRATION_IN_PROGRESS' });
    rmSync(freshPath + '.v5-migration.lock');
    assert.equal(restoreHostedSqliteFromBackup(freshPath, queuedBackup.backupPath).fencedLeaseCount, 1);
    const restoredFleet = new SqliteFleetFairnessPlane(freshPath);
    const stale = await restoredFleet.dispatchNextFairSlot({ poolId: job.poolId, schedulerId: 's', nowMs: 2, leaseTtlMs: 1000 });
    assert.ok(!stale.ok && stale.code === 'NO_ELIGIBLE_WAITER');
    restoredFleet.close();

    // B. v3 -> v4 -> v5 migration with committed-but-uncheckpointed WAL frames + legacy_worker_reported preservation
    const v3Path = join(workDir, 'hosted-v3.sqlite');
    const storeV3 = new SqliteLobbyStore(v3Path);
    assert.equal(storeV3.getStoredSchemaVersion(), 3);
    storeV3.close();

    // Populate v3 DB with legacy_worker_reported outbox attempt, active in-flight attempt, and owner record WITHOUT checkpointing WAL!
    const rawV3 = openRawSqlite(v3Path);
    const nowIso = '2027-01-01T12:00:00Z';
    rawV3.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    rawV3
      .prepare(
        `INSERT INTO project_dispatch_outbox
           (operation_id, idempotency_key, lobby_id, project_id, task_id, work_unit_id, attempt_id, assignment_revision, status, updated_at, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'op_legacy_v7',
        'idem_1',
        'lob_1',
        'proj_1',
        'task_1',
        'wu_1',
        'att_1',
        1,
        'completed',
        nowIso,
        JSON.stringify({
          operationId: 'op_legacy_v7',
          status: 'completed',
          verified_tests_passed: true,
        }),
      );
    rawV3
      .prepare(
        `INSERT INTO project_dispatch_outbox
           (operation_id, idempotency_key, lobby_id, project_id, task_id, work_unit_id, attempt_id, assignment_revision, status, updated_at, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'op_inflight_pr',
        'idem_2',
        'lob_1',
        'proj_1',
        'task_2',
        'wu_2',
        'att_2',
        1,
        'publishing',
        nowIso,
        JSON.stringify({
          operationId: 'op_inflight_pr',
          status: 'publishing',
          verified_tests_passed: false,
        }),
      );
    rawV3
      .prepare(
        `INSERT INTO agent_human_ownership
           (lobby_id, agent_id, owned_by_human_id, ownership_status, verified_at, verified_by, ownership_epoch, updated_at, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('lob_1', 'agent_coder', 'human_owner_1', 'verified', nowIso, 'human_owner_1', 1, nowIso, JSON.stringify({ lobby_id: 'lob_1', agent_id: 'agent_coder', owned_by_human_id: 'human_owner_1', ownership_status: 'verified' }));
    // Keep rawV3 open through checkpoint and publication to exercise real WAL frames.

    // Fault injection at EVERY transactional boundary leaves original v3 DB intact and untouched!
    const transactionFaults: SqliteV5FaultPoint[] = [
      'before_backup',
      'after_backup',
      'before_stage_v4',
      'after_stage_v4',
      'before_stage_v5',
      'after_stage_v5',
      'before_verify',
      'after_verify',
      'before_atomic_switch',
      'after_atomic_switch',
    ];
    for (const fault of transactionFaults) {
      assert.throws(
        () => migrateHostedSqliteToV5(v3Path, { backupDir, injectFaultAt: fault }),
        (err: unknown) => err instanceof SqliteV5MigrationError && err.code === 'INJECTED_MIGRATION_FAULT',
        `Expected injected fault at ${fault}`,
      );
      const afterFaultInsp = inspectHostedSqliteStore(v3Path);
      assert.equal(afterFaultInsp.schemaVersion, 3, `Original DB must stay at v3 after fault at ${fault}`);
      assert.equal(afterFaultInsp.outboxCount, 2, `Original DB rows must survive fault at ${fault}`);
    }

    // Now run full clean v3 -> v4 -> v5 migration
    const migV3Res = migrateHostedSqliteToV5(v3Path, { backupDir });
    assert.equal(rawV3.prepare("SELECT json FROM kv_snapshots WHERE key='schema_version'").get()?.json, '5');
    rawV3.close();
    assert.equal(migV3Res.migrated, true);
    assert.equal(migV3Res.sourceSchemaVersion, 3);
    assert.equal(migV3Res.intermediateV4Applied, true);
    assert.equal(migV3Res.targetSchemaVersion, 5);
    assert.equal(migV3Res.preservedOutboxCount, 2);
    assert.equal(migV3Res.legacyWorkerReportedCount, 1);
    assert.equal(migV3Res.preservedOwnershipCount, 1);
    assert.ok(migV3Res.reconciliationRequiredOperationIds.includes('op_inflight_pr'));
    assert.equal(migV3Res.dbRestoreDoesNotReverseExternalActions, true);

    // Verify legacy provenance was NEVER silently upgraded to aos_verified
    const v5Db = openRawSqlite(v3Path);
    const legRow = v5Db.prepare('SELECT payload FROM project_dispatch_outbox WHERE operation_id = ?').get('op_legacy_v7');
    const legParsed = JSON.parse(String(legRow?.payload ?? '{}'));
    assert.equal(legParsed.verification_provenance, 'legacy_worker_reported');
    v5Db.close();

    // Verify reopened SqliteLobbyStore accepts v5 cleanly
    const reopenedV5 = new SqliteLobbyStore(v3Path);
    assert.equal(reopenedV5.getStoredSchemaVersion(), 5);
    const assertFenced = (store: SqliteLobbyStore) => assert.rejects(
      store.updateProjectOutboxCas('lob_1', 'proj_1', 'op_inflight_pr', 1, current => current),
      { code: 'RECONCILIATION_REQUIRED' },
    );
    await assertFenced(reopenedV5);
    reopenedV5.close();

    // C. v4 -> v5 direct migration
    const v4Path = join(workDir, 'hosted-v4.sqlite');
    const s4 = new SqliteLobbyStore(v4Path);
    s4.close();
    const raw4 = openRawSqlite(v4Path);
    raw4.prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)').run('schema_version', '4', nowIso);
    raw4.prepare(`INSERT INTO project_dispatch_outbox
      (operation_id,idempotency_key,lobby_id,project_id,task_id,work_unit_id,attempt_id,assignment_revision,status,updated_at,payload)
      VALUES ('op_inflight_pr','key','lob_1','proj_1','task','unit','attempt',1,'active',?,?)`)
      .run(nowIso, JSON.stringify({ operation_id: 'op_inflight_pr', assignment_revision: 1, lease_token: 'old',
        status: 'active', verification_provenance: 'ci_observed' }));
    raw4.close();
    const migV4Res = migrateHostedSqliteToV5(v4Path, { backupDir });
    assert.equal(migV4Res.migrated, true);
    assert.equal(migV4Res.sourceSchemaVersion, 4);
    assert.equal(migV4Res.intermediateV4Applied, false);
    assert.equal(migV4Res.targetSchemaVersion, 5);
    assert.equal(assertOutboxOperationReadyToDispatch(v4Path, 'op_inflight_pr').allowed, false);
    assert.equal(assertOutboxOperationReadyToDispatch(v4Path, 'missing').allowed, false);
    const fromV4 = new SqliteLobbyStore(v4Path);
    await assertFenced(fromV4);
    fromV4.close();
    const migrated = openRawSqlite(v4Path);
    const op = JSON.parse(String(migrated.prepare('SELECT payload FROM project_dispatch_outbox').get()?.payload));
    assert.equal(op.verification_provenance, 'ci_observed');
    assert.equal(op.assignment_revision, 2);
    assert.notEqual(op.lease_token, 'old');
    migrated.close();

    // D. Reject future (v6) & inconsistent (v5 missing fleet tables) layouts BEFORE any write
    const v6Path = join(workDir, 'future-v6.sqlite');
    const s6 = new SqliteLobbyStore(v6Path);
    s6.close();
    const raw6 = openRawSqlite(v6Path);
    raw6.prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)').run('schema_version', '6', nowIso);
    raw6.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    raw6.close();
    const v6ShaBefore = sha256File(v6Path);
    assert.throws(
      () => migrateHostedSqliteToV5(v6Path, { backupDir }),
      (err: unknown) => err instanceof SqliteV5MigrationError && err.code === 'UNSUPPORTED_SCHEMA_VERSION',
    );
    assert.equal(sha256File(v6Path), v6ShaBefore, 'Future v6 DB must not be mutated before rejection');
    assert.throws(() => new SqliteLobbyStore(v6Path), /Unsupported future hosted database schema/);

    const badV5Path = join(workDir, 'inconsistent-v5.sqlite');
    const sb5 = new SqliteLobbyStore(badV5Path);
    sb5.close();
    const rawBad5 = openRawSqlite(badV5Path);
    rawBad5.prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)').run('schema_version', '5', nowIso);
    rawBad5.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    rawBad5.close();
    assert.throws(
      () => migrateHostedSqliteToV5(badV5Path, { backupDir }),
      (err: unknown) => err instanceof SqliteV5MigrationError && err.code === 'INCONSISTENT_SCHEMA_LAYOUT',
    );
    assert.throws(() => new SqliteLobbyStore(badV5Path), /Inconsistent v5 hosted database schema/);

    // E. Reject hardlinks and inside-checkout paths fail-closed
    const hardlinkPath = join(workDir, 'hardlinked.sqlite');
    linkSync(v4Path, hardlinkPath);
    assert.throws(
      () => migrateHostedSqliteToV5(hardlinkPath, { backupDir }),
      (err: unknown) => err instanceof SqliteV5MigrationError && err.code === 'SYMLINK_OR_HARDLINK_REFUSED',
    );
    assert.throws(
      () => migrateHostedSqliteToV5(join(ROOT, 'package.json'), { backupDir }),
      (err: unknown) => err instanceof SqliteV5MigrationError && err.code === 'SYMLINK_OR_HARDLINK_REFUSED',
    );

    // F. Post-restore rollback: tampered backup refused; verified backup restores, rotates epoch, blocks blind retry with 409 RECONCILIATION_REQUIRED across restart
    const badBackup = join(backupDir, 'corrupt.sqlite');
    writeFileSync(badBackup, Buffer.from('corrupt-bytes'));
    writeFileSync(`${badBackup}.sha256`, `${'f'.repeat(64)}\n`);
    assert.throws(
      () => restoreHostedSqliteFromBackup(v3Path, badBackup),
      (err: unknown) => err instanceof SqliteV5MigrationError && err.code === 'BACKUP_INTEGRITY_MISMATCH',
    );

    const restoreRes = restoreHostedSqliteFromBackup(v3Path, migV3Res.backupPath, {
      expectedBackupSha256: migV3Res.backupSha256,
    });
    assert.equal(restoreRes.restored, true);
    assert.equal(restoreRes.priorSessionEpoch, 1);
    assert.equal(restoreRes.newSessionEpoch, 2);
    assert.ok(restoreRes.reconciliationRequiredOperationIds.includes('op_inflight_pr'));
    assert.equal(restoreRes.dbRestoreDoesNotReverseExternalActions, true);

    const blindRetry = assertOutboxOperationReadyToDispatch(v3Path, 'op_inflight_pr');
    assert.equal(blindRetry.allowed, false);
    assert.equal(blindRetry.status, 409);
    assert.equal(blindRetry.code, 'RECONCILIATION_REQUIRED');
    assert.equal(blindRetry.dbRestoreDoesNotReverseExternalActions, true);

    // Reopen via SqliteLobbyStore across restart -> epoch=2 and isRecoveryPending=true!
    const reopenedRestored = new SqliteLobbyStore(v3Path);
    assert.equal(reopenedRestored.sessionEpoch, 2);
    assert.equal(reopenedRestored.isRecoveryPending, true);
    await assertFenced(reopenedRestored);
    assert.equal(reopenedRestored.getRestoreReconciliationState('lob_1')?.unresolved_items[0]?.id, 'outbox:op_inflight_pr');
    assert.equal(reopenedRestored.getRestoreReconciliationState('lob_2'), null);
    reopenedRestored.close();
    const second = restoreHostedSqliteFromBackup(v3Path, migV3Res.backupPath);
    assert.equal(second.priorSessionEpoch, 2);
    assert.equal(second.newSessionEpoch, 3);
    const again = new SqliteLobbyStore(v3Path);
    assert.equal(again.sessionEpoch, 3);
    await assertFenced(again);
    again.close();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 61 (Sprint 61.0.2 / V9-21) — Multi-Tenant Fairness, Transport Isolation & SQLite v5 / PG16 ===');

  // 1. Transport credential boundary: paired-node migration vs node-local serve-local compositor
  {
    const ok = assertMigrationCompositorCredentialBoundary({
      migrationEndpointUrl: 'https://paired-node-2.lan.internal:9443/v1/migrations/restore',
      migrationAuthHeader: 'Bearer mig_secret_paired_node_token_001',
      compositorEndpointUrl: 'http://127.0.0.1:4141/v1/chat/completions',
      compositorRequestHeaders: {
        Authorization: 'Bearer local_compositor_scoped_client_token',
        'Content-Type': 'application/json',
      },
    });
    assert.equal(ok.isolated, true);
    assert.equal(ok.compositorLoopbackOnly, true);
    assert.throws(() => assertMigrationCompositorCredentialBoundary({
      migrationEndpointUrl: 'https://paired-node.lan:9443/restore',
      migrationAuthHeader: 'Bearer paired-only', compositorEndpointUrl: 'http://localhost:4141/inference',
      compositorRequestHeaders: { 'X-Token': 'paired-only' },
    }), /MIGRATION_CREDENTIAL_LEAK/);

    assert.throws(
      () =>
        assertMigrationCompositorCredentialBoundary({
          migrationEndpointUrl: 'https://paired-node-2.lan.internal:9443/v1/migrations/restore',
          migrationAuthHeader: 'Bearer mig_secret_paired_node_token_001',
          compositorEndpointUrl: 'http://127.0.0.1:4141/v1/chat/completions',
          compositorRequestHeaders: { Authorization: 'Bearer mig_secret_paired_node_token_001' },
        }),
      /MIGRATION_CREDENTIAL_LEAK_TO_COMPOSITOR/,
    );
    assert.throws(
      () =>
        assertMigrationCompositorCredentialBoundary({
          migrationEndpointUrl: 'https://paired-node-2.lan.internal:9443/v1/migrations/restore',
          migrationAuthHeader: 'Bearer mig_secret_paired_node_token_001',
          compositorEndpointUrl: 'http://192.168.1.50:4141/v1/chat/completions',
          compositorRequestHeaders: { Authorization: 'Bearer local_token' },
        }),
      /COMPOSITOR_NON_LOOPBACK_FORBIDDEN/,
    );
  }
  console.log('  PASS 1 [CI-FIXTURE] Paired-node migration transport strictly isolated from node-local serve-local compositor');

  // 2. Native SQLite WAL (v5) multi-tenant fairness + 2-scheduler contention + restart
  const sqliteDir = mkdtempSync(join(tmpdir(), 'aos-phase61-sqlite-fair-'));
  const sqliteFairDb = join(sqliteDir, 'fairness-v5.sqlite');
  const sqA = new SqliteFleetFairnessPlane(sqliteFairDb);
  const sqB = new SqliteFleetFairnessPlane(sqliteFairDb);
  try {
    await runFairnessSuite(
      sqA,
      sqB,
      async () => {
        const reopened = new SqliteFleetFairnessPlane(sqliteFairDb);
        return { plane: reopened, close: async () => reopened.close() };
      },
      'SQLite WAL v5',
    );
  } finally {
    sqB.close();
    sqA.close();
    rmSync(sqliteDir, { recursive: true, force: true });
  }
  console.log('  PASS 2 [NATIVE-CANDIDATE] SQLite WAL v5 multi-tenant fairness, revocation, stale lease fencing & 2-scheduler restart race passed');

  // 3. Hosted SQLite WAL v3->v4->v5, v4->v5, fresh v5, 10-point fault injection & post-restore reconciliation
  await runSqliteMigrationAndRollbackSuite();
  console.log('  PASS 3 [NATIVE-CANDIDATE] SQLite WAL v3/v4->v5 migration, fresh v5, 10-point fault injection, legacy provenance & 409 RECONCILIATION_REQUIRED passed');

  // 4. Live PostgreSQL 16+ multi-tenant fairness (enforced mandatory when AGENT_OS_REQUIRE_LIVE_POSTGRES=1 in CI)
  const pgUrl = process.env.AGENT_OS_TEST_POSTGRES_URL?.trim() || '';
  const requirePg = process.env.AGENT_OS_REQUIRE_LIVE_POSTGRES === '1';

  if (!pgUrl) {
    if (requirePg) {
      throw new Error('AGENT_OS_REQUIRE_LIVE_POSTGRES=1 is set, but AGENT_OS_TEST_POSTGRES_URL is missing.');
    }
    console.log('  INFO 4 [SKIP-NO-PG-DAEMON] Live PostgreSQL 16+ fairness test skipped locally (AGENT_OS_TEST_POSTGRES_URL unset; mandatory in CI postgres-governance job)');
    console.log('\nPhase 61 (Sprint 61.0.2 / V9-21) — SQLITE PARITY & MIGRATION SUITE PASSED.\n');
    return;
  }

  const schema = 'fleet_' + randomUUID().replaceAll('-', '');
  const poolA = new Pool({ connectionString: pgUrl, max: 6, options: '-c search_path=' + schema });
  const poolB = new Pool({ connectionString: pgUrl, max: 6, options: '-c search_path=' + schema });
  let created = false;
  try {
    const verRes = await poolA.query<{ version: string; num: string }>(
      "SELECT version(), current_setting('server_version_num') AS num",
    );
    const verNum = Number(verRes.rows[0]?.num ?? 0);
    assert.ok(verNum >= 160000, `Expected PostgreSQL 16+ (>=160000), got ${verNum}`);

    await poolA.query(`CREATE SCHEMA ${schema}`);
    created = true;
    const pgA = new PostgresFleetFairnessPlane(poolA);
    const pgB = new PostgresFleetFairnessPlane(poolB);
    await runFairnessSuite(
      pgA,
      pgB,
      async () => {
        const freshPool = new Pool({ connectionString: pgUrl, max: 4, options: '-c search_path=' + schema });
        return { plane: new PostgresFleetFairnessPlane(freshPool), close: async () => freshPool.end() };
      },
      'PostgreSQL 16+',
    );
    console.log(`  PASS 4 [CI-FIXTURE] Live PostgreSQL 16+ (${verRes.rows[0]?.version.split(' ').slice(0, 2).join(' ')}) multi-tenant fairness, revocation, stale leases & 2-scheduler restart race passed`);
  } finally {
    try {
      if (created) await poolA.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await poolB.end();
      await poolA.end();
    }
  }

  console.log('\nPhase 61 (Sprint 61.0.2 / V9-21) — ALL 4/4 CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('[verify-phase61-fairness-and-migration] FAILED:', err);
  process.exit(1);
});
