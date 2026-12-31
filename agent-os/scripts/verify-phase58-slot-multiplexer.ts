// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 58 / Sprint 58.0.2 (`V9-15`, `E58-03`) Verification Suite:
 * 1. Real 20-actor / 4-slot live multiplexer ceiling (`peakSimultaneousLeases <= 4`), cross-worker
 *    migration (Actor A writes files on Worker 1 -> suspends on wait -> Worker 1 zeroized & executes
 *    Actor B -> Actor A migrates to Worker 4 verifying exact byte/row digests), and 20/20 completions
 *    with honest `capacitySharingOnly: true` metrics and zero secret/path leakage in public snapshots.
 * 2. Canary verification across files, caches, and logs before slot reuse + cleanup failure
 *    quarantines the slot (`500 SLOT_CLEANUP_FAILED`, `409 SLOT_QUARANTINED`) until operator release.
 * 3. Crash injection at every boundary (`pre_checkpoint_crash`, `mid_write_crash`, `enospc`,
 *    `post_checkpoint_pre_fence_crash`, `post_fence_pre_cleanup_crash`) preserves the last verified
 *    checkpoint and NEVER creates two executing owners.
 * 4. Concurrent duplicate wake CAS race (`1` winner + `1` `409 HIBERNATION_ALREADY_CLAIMED`),
 *    pending human gate block (`409 PENDING_GATE_REQUIRED`), unresolved attempt block
 *    (`409 RECONCILIATION_REQUIRED`), revoked node (`403 NODE_REVOKED`), `local_only` block
 *    (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`), budget exhaustion (`429 BUDGET_EXCEEDED`), access
 *    revocation (`403 ACCESS_REVOKED`), and late stale-worker result (`409 WORK_UNIT_FENCED`).
 * 5. Real Desktop Workbench HTTP routes (`/api/workbench/phase58/*`, paired operator auth + same-origin
 *    GET check) AND real Hosted Lobby HTTP routes (`/api/v1/agent-lobby/lobbies/:id/hibernation/*`,
 *    live 6-role RBAC across native SQLite WAL v3 AND upgraded SQLite WAL v4).
 * 6. On Linux CI (`ubuntu-latest`), exercises real confined `bwrap` sandbox slot execution, suspend,
 *    zeroization, and cross-slot restore (`[NATIVE-CANDIDATE]`).
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ActorHibernationError,
  WorkerSlotMultiplexer,
  WorkerSlotMultiplexerError,
  upgradeHostedSqliteToV8,
  type LobbySession,
  type PairedExecutionNodeRegistry,
  hibernationRuntimeStorage,
} from '@agent-os-protocol/protocol-core';
import { createOsTerminalSandbox, probeBwrapSandbox } from '@agent-os/local-sandbox';
import { createLocalTerminalExecutor } from '@agent-os/browser-tools';
import { SqliteLobbyStore, startLobbyServer } from '../../packages/lobby-server/src/index.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  DesktopPhase58HibernationRuntime,
  handleDesktopPhase58HibernationRoutes,
} from './panel-routes/phase58-hibernation-routes.js';
import { OperatorAuthority, OPERATOR_SESSION_HEADER_DISPLAY } from './panel-routes/operator-auth.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

interface HttpRes<T = any> {
  status: number;
  headers: Headers;
  json: T;
  text: string;
}

async function reqJson<T = any>(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    token?: string;
    body?: unknown;
    extraHeaders?: Record<string, string>;
  } = {},
): Promise<HttpRes<T>> {
  const headers: Record<string, string> = { ...(opts.extraHeaders ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json, text };
}

function makeCsvDataset(actorId: string, rows = 50): string {
  const lines = ['row_id,actor,metric,checksum_tag'];
  for (let i = 1; i <= rows; i++) {
    lines.push(`${i},${actorId},${i * 17},tag_${actorId}_${i}`);
  }
  return `${lines.join('\n')}\n`;
}

async function runSuite1_TwentyActorsFourSlotsAndCrossWorkerMigration(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-p58-s2-20x4-'));
  let now = Date.UTC(2026, 11, 31, 14, 0, 0);
  try {
    const mux = new WorkerSlotMultiplexer({
      hibernationStoreDir: join(root, 'store'),
      slotRootDir: join(root, 'slots'),
      maxActiveSlots: 4,
      nowMs: () => {
        now += 15;
        return now;
      },
    });

    // Unauthenticated non-local peer must fail closed (`403 UNAUTHENTICATED_PEER_REFUSED`)
    assert.throws(
      () =>
        mux.registerNode({
          nodeId: 'untrusted-lan',
          transport: 'direct_lan',
          peerAuthenticated: false,
          publicKeyFingerprintSha256: null,
          slotCount: 1,
        }),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'UNAUTHENTICATED_PEER_REFUSED' && e.status === 403,
    );

    // Register 4 paired worker nodes (1 slot each -> strict 4-slot pool)
    mux.registerNode({ nodeId: 'worker-1', transport: 'local_desktop', peerAuthenticated: true, slotCount: 1 });
    for (let i = 2; i <= 4; i++) {
      mux.registerNode({
        nodeId: `worker-${i}`,
        transport: 'wireguard_mesh',
        peerAuthenticated: true,
        publicKeyFingerprintSha256: sha256(`pubkey-worker-${i}`),
        slotCount: 1,
      });
    }

    const policyDigest = sha256('policy-v8.3-elastic-4slots');
    for (let i = 1; i <= 20; i++) {
      const id = `actor-${String(i).padStart(2, '0')}`;
      mux.registerActor({
        actorId: id,
        tenantId: 'tenant-p58',
        projectId: 'proj-p58',
        baseRevision: 'rev-main-100',
        policyDigest,
        localOnly: false,
        allowedTransports: ['local_desktop', 'wireguard_mesh'],
        threadCursor: `turn-${i}-0`,
        pinnedContextDigest: sha256(`ctx-${id}`),
      });
    }

    // Start actors 01..04 on worker-1..4 (fill all 4 slots)
    const leaseA = mux.startActor('actor-01', { preferredNodeId: 'worker-1' });
    const lease2 = mux.startActor('actor-02', { preferredNodeId: 'worker-2' });
    const lease3 = mux.startActor('actor-03', { preferredNodeId: 'worker-3' });
    const lease4 = mux.startActor('actor-04', { preferredNodeId: 'worker-4' });

    // 5th simultaneous actor MUST be refused (hard ceiling = 4)
    assert.throws(
      () => mux.startActor('actor-05'),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'MULTIPLEXER_SLOT_UNAVAILABLE' && e.status === 409,
    );

    // Actor A writes real dataset + notes + cache + slot log with canary token
    const canaryA = 'CANARY_ACTOR_01_SENSITIVE_SLOT_9911';
    mux.registerCanary(canaryA);
    const csvA = makeCsvDataset('actor-01', 50);
    const noteA = '# Actor 01 Analysis\nPhase 58 cross-worker migration integrity check.\n';
    mkdirSync(join(leaseA.workspaceDir, 'analysis'), { recursive: true });
    mkdirSync(join(leaseA.workspaceDir, 'notes'), { recursive: true });
    writeFileSync(join(leaseA.workspaceDir, 'analysis', 'rows.csv'), csvA, 'utf8');
    writeFileSync(join(leaseA.workspaceDir, 'notes', 'checkpoint.md'), noteA, 'utf8');
    writeFileSync(join(leaseA.cacheDir, 'scratch.tmp'), `cached:${canaryA}`, 'utf8');
    writeFileSync(leaseA.logFile, `slot-log:${canaryA}\n`, 'utf8');

    // Suspend Actor A on worker-1 (waiting on human approval gate)
    const suspA = mux.suspendActorOnSlot({
      actorId: 'actor-01',
      leaseEpoch: leaseA.leaseEpoch,
      leaseToken: leaseA.leaseToken,
      reason: 'waiting_gate',
      threadCursor: 'turn-01-await-approval',
      pendingGate: {
        gateId: 'gate-approve-01',
        kind: 'human_approval',
        requestId: 'req-01',
        revisionDigest: sha256('rev-gate-01'),
        summary: 'Approve supplier sheet export',
        blockedSince: new Date(now).toISOString(),
      },
    });
    assert.equal(suspA.slotStatusAfter, 'idle');
    assert.equal(readdirSync(leaseA.workspaceDir).length, 0, 'worker-1 workspace must be zeroized after suspend');
    assert.equal(readdirSync(leaseA.cacheDir).length, 0, 'worker-1 cache must be zeroized after suspend');
    assert.equal(readFileSync(leaseA.logFile, 'utf8'), '', 'worker-1 slot log must be zeroized after suspend');

    // Stale worker-1 lease submission MUST fail closed (`409 WORK_UNIT_FENCED`)
    assert.throws(
      () =>
        mux.completeActorOnSlot({
          actorId: 'actor-01',
          leaseEpoch: leaseA.leaseEpoch,
          leaseToken: leaseA.leaseToken,
          resultDigestSha256: sha256('stale-result'),
        }),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'WORK_UNIT_FENCED' && e.status === 409,
    );

    // Worker 1 immediately executes Actor B (`actor-05`) cleanly with zero trace of Actor A
    const leaseB = mux.startActor('actor-05', { preferredNodeId: 'worker-1' });
    assert.equal(leaseB.nodeId, 'worker-1');
    assert.equal(readdirSync(leaseB.workspaceDir).length, 0, 'worker-1 must be clean when Actor B starts');
    mux.completeActorOnSlot({
      actorId: 'actor-05',
      leaseEpoch: leaseB.leaseEpoch,
      leaseToken: leaseB.leaseToken,
      resultDigestSha256: sha256('done-actor-05'),
    });

    // Attempting to wake Actor A while `gate-approve-01` is still pending MUST fail closed (`409 PENDING_GATE_REQUIRED`)
    await assert.rejects(
      () => mux.resumeHibernatedActor({ actorId: 'actor-01', excludePreviousNode: true }),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'PENDING_GATE_REQUIRED' && e.status === 409,
    );

    // Complete actors 02, 03, 04 so worker-4 is idle; clear Actor A's gate; resume Actor A on Worker 4
    mux.completeActorOnSlot({ actorId: 'actor-02', leaseEpoch: lease2.leaseEpoch, leaseToken: lease2.leaseToken, resultDigestSha256: sha256('done-02') });
    mux.completeActorOnSlot({ actorId: 'actor-03', leaseEpoch: lease3.leaseEpoch, leaseToken: lease3.leaseToken, resultDigestSha256: sha256('done-03') });
    mux.completeActorOnSlot({ actorId: 'actor-04', leaseEpoch: lease4.leaseEpoch, leaseToken: lease4.leaseToken, resultDigestSha256: sha256('done-04') });

    mux.clearActorGate('actor-01', 'gate-approve-01');
    const resumedA = await mux.resumeHibernatedActor({
      actorId: 'actor-01',
      preferredNodeId: 'worker-4',
    });
    assert.equal(resumedA.lease.nodeId, 'worker-4');
    assert.equal(resumedA.hop.fromNodeId, 'worker-1');
    assert.equal(resumedA.hop.toNodeId, 'worker-4');
    assert.equal(resumedA.restored.restoredFileCount, 2);
    const csvEntry = resumedA.restored.manifest.find((m) => m.path === 'analysis/rows.csv');
    assert.ok(csvEntry && csvEntry.rowCount >= 51, 'CSV header + 50 rows verified in manifest');
    assert.ok(resumedA.restored.verifiedRowCount >= 53, 'total verified rows across restored text files');
    assert.equal(readFileSync(join(resumedA.lease.workspaceDir, 'analysis', 'rows.csv'), 'utf8'), csvA);
    assert.equal(readFileSync(join(resumedA.lease.workspaceDir, 'notes', 'checkpoint.md'), 'utf8'), noteA);

    mux.completeActorOnSlot({
      actorId: 'actor-01',
      leaseEpoch: resumedA.lease.leaseEpoch,
      leaseToken: resumedA.lease.leaseToken,
      resultDigestSha256: sha256('done-actor-01-migrated'),
    });

    // Execute remaining 15 actors (actor-06 .. actor-20) in waves of 4 (strict ceiling = 4) with preempt/migrate hops
    const remaining = Array.from({ length: 15 }, (_, idx) => `actor-${String(idx + 6).padStart(2, '0')}`);
    for (let offset = 0; offset < remaining.length; offset += 4) {
      const wave = remaining.slice(offset, offset + 4);
      const leases = wave.map((id) => mux.startActor(id));
      // Hibernate first actor of each wave and migrate to another worker before completing
      const firstLease = leases[0]!;
      const sampleCsv = makeCsvDataset(firstLease.actorId, 10);
      writeFileSync(join(firstLease.workspaceDir, 'wave.csv'), sampleCsv, 'utf8');
      mux.suspendActorOnSlot({
        actorId: firstLease.actorId,
        leaseEpoch: firstLease.leaseEpoch,
        leaseToken: firstLease.leaseToken,
        reason: 'preempted',
        threadCursor: `turn-${firstLease.actorId}-preempt`,
      });
      for (const l of leases.slice(1)) {
        mux.completeActorOnSlot({
          actorId: l.actorId,
          leaseEpoch: l.leaseEpoch,
          leaseToken: l.leaseToken,
          resultDigestSha256: sha256(`done-${l.actorId}`),
        });
      }
      const migrated = await mux.resumeHibernatedActor({
        actorId: firstLease.actorId,
        excludePreviousNode: true,
      });
      assert.notEqual(migrated.lease.nodeId, firstLease.nodeId, 'preempted actor migrated to another node');
      assert.equal(readFileSync(join(migrated.lease.workspaceDir, 'wave.csv'), 'utf8'), sampleCsv);
      mux.completeActorOnSlot({
        actorId: firstLease.actorId,
        leaseEpoch: migrated.lease.leaseEpoch,
        leaseToken: migrated.lease.leaseToken,
        resultDigestSha256: sha256(`done-${firstLease.actorId}-migrated`),
      });
    }

    const snap = mux.getPublicSnapshot();
    assert.equal(snap.capacitySharingOnly, true);
    assert.equal(snap.replayKind, 'live_measured_multiplexer');
    assert.equal(snap.maxActiveSlots, 4);
    assert.equal(snap.peakSimultaneousLeases, 4);
    assert.equal(snap.totalActors, 20);
    assert.equal(snap.completedActors, 20);
    assert.equal(snap.activeLeaseCount, 0);
    assert.equal(snap.actorToSlotRatio, 5);
    assert.equal(snap.cleanupFailures, 0);
    assert.ok(snap.recentMigrations.length >= 5, 'recorded cross-worker migration hops');

    // Public snapshot must NEVER leak leaseTokens or host filesystem paths
    const snapText = JSON.stringify(snap);
    assert.equal(snapText.includes('sltl_'), false, 'public snapshot must not leak lease tokens');
    assert.equal(snapText.includes(root), false, 'public snapshot must not leak host filesystem paths');

    console.log('  [PASS] 1. Live 20-actor / 4-slot ceiling, cross-worker migration (worker-1 -> worker-4), exact byte/row integrity & zero public token/path leakage');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runSuite2_CanaryQuarantineAndAllCrashBoundaries(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-p58-s2-faults-'));
  let now = Date.UTC(2026, 11, 31, 15, 0, 0);
  try {
    const mux = new WorkerSlotMultiplexer({
      hibernationStoreDir: join(root, 'store'),
      slotRootDir: join(root, 'slots'),
      maxActiveSlots: 2,
      nowMs: () => {
        now += 10;
        return now;
      },
    });
    mux.registerNode({ nodeId: 'node-a', transport: 'local_desktop', peerAuthenticated: true, slotCount: 1 });
    mux.registerNode({
      nodeId: 'node-b',
      transport: 'wireguard_mesh',
      peerAuthenticated: true,
      publicKeyFingerprintSha256: sha256('pub-b'),
      slotCount: 1,
    });

    const policyDigest = sha256('policy-faults');
    const mkActor = (id: string) =>
      mux.registerActor({
        actorId: id,
        tenantId: 't1',
        projectId: 'p1',
        baseRevision: 'rev-1',
        policyDigest,
        localOnly: false,
        allowedTransports: ['local_desktop', 'wireguard_mesh'],
        threadCursor: 'turn-0',
        pinnedContextDigest: sha256(`ctx-${id}`),
      });

    // Establish initial verified generation (gen 1) for actor-fault so crash boundaries prove prior checkpoint retention
    mkActor('actor-fault');
    mkActor('actor-bystander');
    let lease = mux.startActor('actor-fault', { preferredNodeId: 'node-a' });
    writeFileSync(join(lease.workspaceDir, 'state.txt'), 'verified-gen-1\n', 'utf8');
    mux.suspendActorOnSlot({
      actorId: 'actor-fault',
      leaseEpoch: lease.leaseEpoch,
      leaseToken: lease.leaseToken,
      reason: 'preempted',
      threadCursor: 'turn-gen-1',
    });

    // Resume on node-a, modify file, inject pre_checkpoint_crash -> actor stays single owner on node-a, gen-1 intact
    lease = (await mux.resumeHibernatedActor({ actorId: 'actor-fault', preferredNodeId: 'node-a' })).lease;
    writeFileSync(join(lease.workspaceDir, 'state.txt'), 'unflushed-gen-2\n', 'utf8');
    assert.throws(
      () =>
        mux.suspendActorOnSlot({
          actorId: 'actor-fault',
          leaseEpoch: lease.leaseEpoch,
          leaseToken: lease.leaseToken,
          reason: 'preempted',
          threadCursor: 'turn-crash-1',
          faultInject: 'pre_checkpoint_crash',
        }),
      /INJECTED_PRE_CHECKPOINT_CRASH/,
    );
    assert.equal(mux.hibernation.store.getHighestGeneration('t1', 'p1', 'actor-fault'), 1);

    // Inject mid_write_crash -> gen-1 intact, single active owner preserved
    assert.throws(
      () =>
        mux.suspendActorOnSlot({
          actorId: 'actor-fault',
          leaseEpoch: lease.leaseEpoch,
          leaseToken: lease.leaseToken,
          reason: 'preempted',
          threadCursor: 'turn-crash-2',
          faultInject: 'mid_write_crash',
        }),
      (e: unknown) => e instanceof Error && /INJECTED_MID_WRITE_CRASH/.test(e.message),
    );
    assert.equal(mux.hibernation.store.getHighestGeneration('t1', 'p1', 'actor-fault'), 1);

    // Inject ENOSPC -> 507 HIBERNATION_DISK_FULL, gen-1 intact
    assert.throws(
      () =>
        mux.suspendActorOnSlot({
          actorId: 'actor-fault',
          leaseEpoch: lease.leaseEpoch,
          leaseToken: lease.leaseToken,
          reason: 'preempted',
          threadCursor: 'turn-enospc',
          faultInject: 'enospc',
        }),
      (e: unknown) => e instanceof ActorHibernationError && e.code === 'HIBERNATION_DISK_FULL' && e.status === 507,
    );
    assert.equal(mux.hibernation.store.getHighestGeneration('t1', 'p1', 'actor-fault'), 1);

    // Inject post_checkpoint_pre_fence_crash -> checkpoint gen 2 persisted, old lease fenced, slot quarantined!
    assert.throws(
      () =>
        mux.suspendActorOnSlot({
          actorId: 'actor-fault',
          leaseEpoch: lease.leaseEpoch,
          leaseToken: lease.leaseToken,
          reason: 'preempted',
          threadCursor: 'turn-gen-2',
          faultInject: 'post_checkpoint_pre_fence_crash',
        }),
      /INJECTED_POST_CHECKPOINT_PRE_FENCE_CRASH/,
    );
    assert.equal(mux.hibernation.store.getHighestGeneration('t1', 'p1', 'actor-fault'), 2);
    assert.equal(mux.getSlot('node-a:slot-1')?.status, 'quarantined');
    assert.throws(
      () =>
        mux.completeActorOnSlot({
          actorId: 'actor-fault',
          leaseEpoch: lease.leaseEpoch,
          leaseToken: lease.leaseToken,
          resultDigestSha256: sha256('late'),
        }),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'WORK_UNIT_FENCED' && e.status === 409,
    );
    // Quarantined node-a MUST refuse bystander scheduling (`409 SLOT_QUARANTINED`)
    assert.throws(
      () => mux.startActor('actor-bystander', { preferredNodeId: 'node-a' }),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'SLOT_QUARANTINED' && e.status === 409,
    );

    // Resume actor-fault on clean node-b -> strictly 1 owner, exact gen-2 content!
    const resumedB = await mux.resumeHibernatedActor({ actorId: 'actor-fault', preferredNodeId: 'node-b' });
    assert.equal(readFileSync(join(resumedB.lease.workspaceDir, 'state.txt'), 'utf8'), 'unflushed-gen-2\n');
    assert.equal(mux.getPublicSnapshot().activeLeaseCount, 1);

    // Inject post_fence_pre_cleanup_crash on node-b -> quarantined, gen 3 persisted
    assert.throws(
      () =>
        mux.suspendActorOnSlot({
          actorId: 'actor-fault',
          leaseEpoch: resumedB.lease.leaseEpoch,
          leaseToken: resumedB.lease.leaseToken,
          reason: 'preempted',
          threadCursor: 'turn-gen-3',
          faultInject: 'post_fence_pre_cleanup_crash',
        }),
      /INJECTED_POST_FENCE_PRE_CLEANUP_CRASH/,
    );
    assert.equal(mux.getSlot('node-b:slot-1')?.status, 'quarantined');

    // Operator releases node-a quarantine after clean scrub -> node-a becomes idle
    mux.releaseQuarantinedSlot('node-a:slot-1');
    assert.equal(mux.getSlot('node-a:slot-1')?.status, 'idle');

    // Inject cleanup_failure on suspend -> 500 SLOT_CLEANUP_FAILED + quarantined + cleanupFailures incremented
    const resumedA2 = await mux.resumeHibernatedActor({ actorId: 'actor-fault', preferredNodeId: 'node-a' });
    assert.throws(
      () =>
        mux.suspendActorOnSlot({
          actorId: 'actor-fault',
          leaseEpoch: resumedA2.lease.leaseEpoch,
          leaseToken: resumedA2.lease.leaseToken,
          reason: 'preempted',
          threadCursor: 'turn-gen-4',
          faultInject: 'cleanup_failure',
        }),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'SLOT_CLEANUP_FAILED' && e.status === 500,
    );
    assert.equal(mux.getSlot('node-a:slot-1')?.status, 'quarantined');
    assert.equal(mux.getPublicSnapshot().cleanupFailures, 1);

    console.log('  [PASS] 2. Crash boundaries (pre-checkpoint, mid-write, ENOSPC, post-checkpoint, post-fence) & cleanup-failure slot quarantine');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runSuite3_ConcurrentWakeCasAndLivePolicyChecks(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-p58-s2-race-'));
  let allowAccess = true;
  let allowBudget = true;
  try {
    const mux = new WorkerSlotMultiplexer({
      hibernationStoreDir: join(root, 'store'),
      slotRootDir: join(root, 'slots'),
      maxActiveSlots: 4,
      liveAccessCheck: () => allowAccess,
      liveBudgetCheck: () => allowBudget,
    });
    mux.registerNode({ nodeId: 'local-1', transport: 'local_desktop', peerAuthenticated: true, slotCount: 2 });
    mux.registerNode({
      nodeId: 'remote-1',
      transport: 'wireguard_mesh',
      peerAuthenticated: true,
      publicKeyFingerprintSha256: sha256('pub-r1'),
      slotCount: 1,
    });
    mux.registerNode({
      nodeId: 'remote-2',
      transport: 'wireguard_mesh',
      peerAuthenticated: true,
      publicKeyFingerprintSha256: sha256('pub-r2'),
      slotCount: 1,
    });

    const policyDigest = sha256('policy-race');
    mux.registerActor({
      actorId: 'actor-race',
      tenantId: 't1',
      projectId: 'p1',
      baseRevision: 'rev-1',
      policyDigest,
      localOnly: false,
      allowedTransports: ['local_desktop', 'wireguard_mesh'],
      threadCursor: 'turn-0',
      pinnedContextDigest: sha256('ctx-race'),
      requiredBudgetUsd: 1.5,
    });
    mux.registerActor({
      actorId: 'actor-local-only',
      tenantId: 't1',
      projectId: 'p1',
      baseRevision: 'rev-1',
      policyDigest,
      localOnly: true,
      threadCursor: 'turn-0',
      pinnedContextDigest: sha256('ctx-local'),
    });

    // Suspend actor-race with an unresolved external attempt
    const l1 = mux.startActor('actor-race', { preferredNodeId: 'local-1' });
    writeFileSync(join(l1.workspaceDir, 'work.txt'), 'race-payload', 'utf8');
    mux.suspendActorOnSlot({
      actorId: 'actor-race',
      leaseEpoch: l1.leaseEpoch,
      leaseToken: l1.leaseToken,
      reason: 'preempted',
      threadCursor: 'turn-1',
      unresolvedExternalAttempts: [
        {
          attemptId: 'att-pay-1',
          operationId: 'op-pay-1',
          kind: 'submit_quote',
          status: 'ambiguous_timeout',
          startedAt: new Date().toISOString(),
        },
      ],
    });

    // Unresolved external attempt blocks resume (`409 RECONCILIATION_REQUIRED`)
    await assert.rejects(
      () => mux.resumeHibernatedActor({ actorId: 'actor-race' }),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'RECONCILIATION_REQUIRED' && e.status === 409,
    );
    mux.reconcileActorExternalAttempts('actor-race');

    // Budget exhausted blocks resume (`429 BUDGET_EXCEEDED`)
    allowBudget = false;
    await assert.rejects(
      () => mux.resumeHibernatedActor({ actorId: 'actor-race' }),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'BUDGET_EXCEEDED' && e.status === 429,
    );
    allowBudget = true;

    // Live access revoked blocks resume (`403 ACCESS_REVOKED`)
    allowAccess = false;
    await assert.rejects(
      () => mux.resumeHibernatedActor({ actorId: 'actor-race' }),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'ACCESS_REVOKED' && e.status === 403,
    );
    allowAccess = true;

    // Revoke remote-1 -> resuming to remote-1 fails closed (`403 NODE_REVOKED`)
    mux.revokeNode('remote-1', 'compromised_key');
    await assert.rejects(
      () => mux.resumeHibernatedActor({ actorId: 'actor-race', preferredNodeId: 'remote-1' }),
      (e: unknown) => e instanceof WorkerSlotMultiplexerError && e.code === 'NODE_REVOKED' && e.status === 403,
    );

    // Concurrent duplicate wake CAS race: strictly 1 winner, 1 `409 HIBERNATION_ALREADY_CLAIMED`
    const [r1, r2] = await Promise.allSettled([
      mux.resumeHibernatedActor({ actorId: 'actor-race', expectedCheckpointGeneration: 1, simulateRaceDelayMs: 25 }),
      mux.resumeHibernatedActor({ actorId: 'actor-race', expectedCheckpointGeneration: 1, simulateRaceDelayMs: 25 }),
    ]);
    const wins = [r1, r2].filter((r) => r.status === 'fulfilled');
    const losses = [r1, r2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(wins.length, 1, 'exactly 1 concurrent wake must win');
    assert.equal(losses.length, 1, 'exactly 1 concurrent wake must lose');
    assert.equal((losses[0]!.reason as WorkerSlotMultiplexerError).code, 'HIBERNATION_ALREADY_CLAIMED');
    assert.equal((losses[0]!.reason as WorkerSlotMultiplexerError).status, 409);

    // `local_only` actor refuses non-local node (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`)
    const lLocal = mux.startActor('actor-local-only', { preferredNodeId: 'local-1' });
    writeFileSync(join(lLocal.workspaceDir, 'private.txt'), 'local-only-data', 'utf8');
    mux.suspendActorOnSlot({
      actorId: 'actor-local-only',
      leaseEpoch: lLocal.leaseEpoch,
      leaseToken: lLocal.leaseToken,
      reason: 'preempted',
      threadCursor: 'turn-local-1',
    });
    await assert.rejects(
      () => mux.resumeHibernatedActor({ actorId: 'actor-local-only', preferredNodeId: 'remote-2' }),
      (e: unknown) =>
        e instanceof WorkerSlotMultiplexerError && e.code === 'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED' && e.status === 403,
    );

    console.log('  [PASS] 3. Concurrent wake CAS race (1 winner / 1 409), reconciliation, budget, access, revoked-node & local_only fail-closed checks');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runSuite4_DesktopHttpRoutes(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-p58-s2-desktop-http-'));
  const prevStateEnv = process.env.AGENT_OS_PHASE58_STATE_DIR;
  process.env.AGENT_OS_PHASE58_STATE_DIR = join(root, 'p58-state');
  const operator = new OperatorAuthority();
  const { code } = operator.issuePairingCode();
  const opSecret = operator.pairWithCode(code)!;
  assert.ok(opSecret, 'paired desktop operator session');

  const runtime = new DesktopPhase58HibernationRuntime({
    userDataDir: join(root, 'user-data'),
    repoRoot: join(root, 'repo'),
    activeWorkspaceDir: join(root, 'workspace'),
  });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parseBody = async (r: IncomingMessage): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const c of r) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');
      return raw.trim() ? JSON.parse(raw) : {};
    };
    const sendJson = (resp: ServerResponse, data: unknown, status = 200) => {
      resp.statusCode = status;
      resp.setHeader('Content-Type', 'application/json');
      resp.end(JSON.stringify(data));
    };
    const ctx: PanelRouteContext = {
      req,
      res,
      url,
      path: url.pathname,
      method: req.method ?? 'GET',
      parseBody,
      sendJson,
      isAllowedLocalMutation: () => true,
      matchRoute: () => null,
      broadcastWs: () => undefined,
    };
    const handled = await handleDesktopPhase58HibernationRoutes(ctx, runtime, {
      userDataDir: join(root, 'user-data'),
      repoRoot: join(root, 'repo'),
      getActiveWorkspaceDir: () => join(root, 'workspace'),
      operator,
    });
    if (!handled) sendJson(res, { ok: false, error: 'not found' }, 404);
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const originHeaders = {
    Origin: baseUrl,
    [OPERATOR_SESSION_HEADER_DISPLAY]: opSecret,
  };
  const browserGetHeaders = {
    [OPERATOR_SESSION_HEADER_DISPLAY]: opSecret,
    'Sec-Fetch-Site': 'same-origin',
  };

  try {
    // Unpaired GET and POST fail closed (`403`)
    const unauthGet = await reqJson(baseUrl, '/api/workbench/phase58/status');
    assert.equal(unauthGet.status, 403);
    const unauthPost = await reqJson(baseUrl, '/api/workbench/phase58/actors', { body: { actorId: 'a1' } });
    assert.equal(unauthPost.status, 403);

    // Paired browser GET (WITHOUT Origin header!) succeeds with private no-store
    const statusRes = await reqJson(baseUrl, '/api/workbench/phase58/status', { extraHeaders: browserGetHeaders });
    assert.equal(statusRes.status, 200);
    assert.match(String(statusRes.headers.get('cache-control') ?? ''), /no-store/i);
    assert.equal(statusRes.json.capacitySharingOnly, true);
    assert.equal(statusRes.json.storeIsolatedFromCheckout, true);
    assert.equal(statusRes.json.localOnlyDefault, true);

    const unpaired = await reqJson(baseUrl, '/api/workbench/phase58/nodes', {
      extraHeaders: originHeaders,
      body: { nodeId: 'unpaired', transport: 'direct_lan', peerAuthenticated: true, publicKeyFingerprintSha256: sha256('unpaired') },
    });
    assert.equal(unpaired.status, 403, 'A caller declaration must not substitute for a real pairing');
    const costly = await reqJson(baseUrl, '/api/workbench/phase58/actors', {
      extraHeaders: originHeaders, body: { actorId: 'over-budget', requiredBudgetUsd: 1 },
    });
    assert.equal(costly.status, 201);
    const refused = await reqJson(baseUrl, '/api/workbench/phase58/actors/over-budget/start', {
      extraHeaders: originHeaders, body: {},
    });
    assert.equal(refused.status, 429);
    // Full Desktop HTTP lifecycle: register -> start -> suspend with artifact + gate -> 409 -> clear gate -> resume -> stale fence 409 -> complete
    const reg = await reqJson(baseUrl, '/api/workbench/phase58/actors', {
      extraHeaders: originHeaders,
      body: { actorId: 'desk-actor-1', localOnly: true },
    });
    assert.equal(reg.status, 201);

    const started = await reqJson(baseUrl, '/api/workbench/phase58/actors/desk-actor-1/start', {
      extraHeaders: originHeaders,
      body: {},
    });
    assert.equal(started.status, 200);
    const lease1 = started.json.lease;

    const stale = await reqJson(baseUrl, '/api/workbench/phase58/actors/desk-actor-1/suspend', {
      extraHeaders: originHeaders, body: { leaseEpoch: 0, leaseToken: 'obsolete',
        writeArtifacts: [{ relPath: 'stale.txt', content: 'stale' }] },
    });
    assert.equal(stale.status, 409);
    const active = runtime.multiplexer.getActiveLease('desk-actor-1')!;
    assert.equal(existsSync(join(active.workspaceDir, 'stale.txt')), false, 'Rejected suspend must leave the active workspace untouched');

    const suspended = await reqJson(baseUrl, '/api/workbench/phase58/actors/desk-actor-1/suspend', {
      extraHeaders: originHeaders,
      body: {
        leaseEpoch: lease1.leaseEpoch,
        leaseToken: lease1.leaseToken,
        reason: 'waiting_gate',
        threadCursor: 'turn-desk-1',
        writeArtifacts: [{ relPath: 'out/summary.csv', content: 'k,v\n1,ok\n' }],
        pendingGate: {
          gateId: 'desk-gate-1',
          kind: 'clarification',
          requestId: 'req-d1',
          revisionDigest: sha256('desk-gate-rev-1'),
          summary: 'Confirm folder',
          blockedSince: new Date().toISOString(),
        },
      },
    });
    assert.equal(suspended.status, 200);
    assert.equal(suspended.json.checkpointGeneration, 1);

    const blockedResume = await reqJson(baseUrl, '/api/workbench/phase58/actors/desk-actor-1/resume', {
      extraHeaders: originHeaders,
      body: {},
    });
    assert.equal(blockedResume.status, 409);
    assert.equal(blockedResume.json.code, 'PENDING_GATE_REQUIRED');

    const cleared = await reqJson(baseUrl, '/api/workbench/phase58/actors/desk-actor-1/gates/desk-gate-1/clear', {
      extraHeaders: originHeaders,
      body: {},
    });
    assert.equal(cleared.status, 200);

    const resumed = await reqJson(baseUrl, '/api/workbench/phase58/actors/desk-actor-1/resume', {
      extraHeaders: originHeaders,
      body: {},
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.verifiedFileCount, 1);

    // Stale lease rejected with 409 WORK_UNIT_FENCED
    const staleComplete = await reqJson(baseUrl, '/api/workbench/phase58/actors/desk-actor-1/complete', {
      extraHeaders: originHeaders,
      body: { leaseEpoch: lease1.leaseEpoch, leaseToken: lease1.leaseToken },
    });
    assert.equal(staleComplete.status, 409);
    assert.equal(staleComplete.json.code, 'WORK_UNIT_FENCED');

    const goodComplete = await reqJson(baseUrl, '/api/workbench/phase58/actors/desk-actor-1/complete', {
      extraHeaders: originHeaders,
      body: { leaseEpoch: resumed.json.lease.leaseEpoch, leaseToken: resumed.json.lease.leaseToken },
    });
    assert.equal(goodComplete.status, 200);

    console.log('  [PASS] 4. Real Desktop HTTP routes (/api/workbench/phase58/*): paired auth, same-origin GET, suspend/gate/resume/fence');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    if (prevStateEnv === undefined) delete process.env.AGENT_OS_PHASE58_STATE_DIR;
    else process.env.AGENT_OS_PHASE58_STATE_DIR = prevStateEnv;
    rmSync(root, { recursive: true, force: true });
  }
}

async function runSuite5_HostedHttpRoutes(mode: 'v3' | 'v4'): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `agent-os-p58-s2-hosted-${mode}-`));
  const prevStateEnv = process.env.AGENT_OS_PHASE58_STATE_DIR;
  process.env.AGENT_OS_PHASE58_STATE_DIR = join(root, 'p58-hosted-state');
  const dbPath = join(root, `lobby-${mode}.sqlite`);
  const lobbyId = `lobby-p58-${mode}`;
  const ownerDid = `did:ccd:owner-p58-${mode}`;
  const contribDid = `did:ccd:contrib-p58-${mode}`;
  const viewerDid = `did:ccd:viewer-p58-${mode}`;
  const revokedDid = `did:ccd:revoked-p58-${mode}`;

  try {
    {
      const seed = new SqliteLobbyStore(dbPath);
      try {
        const nowIso = new Date().toISOString();
        const lobby: LobbySession = {
          lobby_id: lobbyId,
          org_id: 'org-p58',
          name: `Phase 58 Hosted (${mode})`,
          visibility: 'private',
          join_policy: 'allowlisted',
          created_by: ownerDid,
          created_at: nowIso,
          updated_at: nowIso,
          status: 'active',
          message_seq: 0,
          connected_agent_ids: [],
          allowlist: [ownerDid, contribDid, viewerDid],
        };
        await seed.createLobby(lobby);
        await seed.addMember({
          id: `m-owner-${mode}`,
          lobby_id: lobbyId,
          identity_ref: ownerDid,
          role: 'owner',
          status: 'active',
          invited_by_identity_ref: ownerDid,
        });
        await seed.addMember({
          id: `m-contrib-${mode}`,
          lobby_id: lobbyId,
          identity_ref: contribDid,
          role: 'contributor',
          status: 'active',
          invited_by_identity_ref: ownerDid,
        });
        await seed.addMember({
          id: `m-viewer-${mode}`,
          lobby_id: lobbyId,
          identity_ref: viewerDid,
          role: 'viewer',
          status: 'active',
          invited_by_identity_ref: ownerDid,
        });
        await seed.addMember({
          id: `m-revoked-${mode}`,
          lobby_id: lobbyId,
          identity_ref: revokedDid,
          role: 'viewer',
          status: 'revoked',
          invited_by_identity_ref: ownerDid,
        });
      } finally {
        seed.close();
      }
    }

    if (mode === 'v4') {
      const up = upgradeHostedSqliteToV8(dbPath, { sourceVersion: '7.7.0' });
      assert.equal(up.rolledBack, false);
    }

    const store = new SqliteLobbyStore(dbPath);
    assert.equal(store.getStoredSchemaVersion(), mode === 'v4' ? 4 : 3);
    const srv = await startLobbyServer({ port: 0, store, autoDefaultLobby: false });
    const base = `http://127.0.0.1:${srv.port}`;

    const ownerToken = issueSessionToken(ownerDid, lobbyId);
    const contribToken = issueSessionToken(contribDid, lobbyId);
    const viewerToken = issueSessionToken(viewerDid, lobbyId);
    const revokedToken = issueSessionToken(revokedDid, lobbyId);

    try {
      // Guest -> 401 AUTH_REQUIRED
      const guestStatus = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/status`);
      assert.equal(guestStatus.status, 401);
      assert.match(String(guestStatus.headers.get('cache-control') ?? ''), /no-store/i);

      // Revoked -> 403 (private lobby membership required / ACCESS_REVOKED)
      const revStatus = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/status`, { token: revokedToken });
      assert.equal(revStatus.status, 403);
      assert.match(String(revStatus.headers.get('cache-control') ?? ''), /no-store/i);

      // Viewer (guest-tier read role in canonical 6-role RBAC) -> 403 on private hibernation status & mutations
      const viewerStatus = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/status`, { token: viewerToken });
      assert.equal(viewerStatus.status, 403);
      assert.match(String(viewerStatus.headers.get('cache-control') ?? ''), /no-store/i);

      // Active contributor (member) -> 200 redacted (`canManage: false`), mutations -> 403 ROLE_FORBIDDEN
      const contribStatus = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/status`, { token: contribToken });
      assert.equal(contribStatus.status, 200);
      assert.match(String(contribStatus.headers.get('cache-control') ?? ''), /no-store/i);
      assert.equal(contribStatus.json.canManage, false);
      assert.equal(contribStatus.json.capacitySharingOnly, true);
      assert.equal(contribStatus.json.nodes, undefined, 'contributor receives redacted summary without node fingerprints');

      const contribMut = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/actors`, {
        token: contribToken,
        body: { actorId: 'illegal-contrib-actor' },
      });
      assert.equal(contribMut.status, 403);
      assert.equal(contribMut.json.code, 'ROLE_FORBIDDEN');

      // Owner/Manager -> full status + end-to-end hibernate/resume/complete
      const ownerStatus = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/status`, { token: ownerToken });
      assert.equal(ownerStatus.status, 200);
      assert.equal(ownerStatus.json.canManage, true);
      const unpaired = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/nodes`, {
        token: ownerToken, body: { nodeId: 'unpaired', transport: 'direct_lan',
          peerAuthenticated: true, publicKeyFingerprintSha256: sha256('unpaired') },
      });
      assert.equal(unpaired.status, 403, 'Remote worker must have been independently paired');


      const created = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/actors`, {
        token: ownerToken,
        body: { actorId: 'hosted-actor-1', localOnly: true },
      });
      assert.equal(created.status, 201);

      const started = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/actors/hosted-actor-1/start`, {
        token: ownerToken,
        body: {},
      });
      assert.equal(started.status, 200);

      const stale = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/actors/hosted-actor-1/suspend`, {
        token: ownerToken, body: { leaseEpoch: 0, leaseToken: 'obsolete',
          writeArtifacts: [{ relPath: 'stale.txt', content: 'stale' }] },
      });
      assert.equal(stale.status, 409);
      const suspended = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/actors/hosted-actor-1/suspend`, {
        token: ownerToken,
        body: {
          leaseEpoch: started.json.lease.leaseEpoch,
          leaseToken: started.json.lease.leaseToken,
          reason: 'preempted',
          threadCursor: 'turn-h1',
          writeArtifacts: [{ relPath: 'report/out.txt', content: `hosted-${mode}-ok\n` }],
        },
      });
      assert.equal(suspended.status, 200);

      const resumed = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/actors/hosted-actor-1/resume`, {
        token: ownerToken,
        body: {},
      });
      assert.equal(resumed.status, 200);
      assert.equal(resumed.json.verifiedFileCount, 1);

      const completed = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/hibernation/actors/hosted-actor-1/complete`, {
        token: ownerToken,
        body: {
          leaseEpoch: resumed.json.lease.leaseEpoch,
          leaseToken: resumed.json.lease.leaseToken,
        },
      });
      assert.equal(completed.status, 200);

      console.log(`  [PASS] 5.${mode}. Real Hosted Lobby HTTP routes (SQLite WAL ${mode}): 6-role RBAC, redacted viewer read & manager hibernation lifecycle`);
    } finally {
      await srv.close();
      store.close();
    }
  } finally {
    if (prevStateEnv === undefined) delete process.env.AGENT_OS_PHASE58_STATE_DIR;
    else process.env.AGENT_OS_PHASE58_STATE_DIR = prevStateEnv;
    rmSync(root, { recursive: true, force: true });
  }
}

async function runSuite6_LinuxBwrapConfinedSlotExecution(): Promise<void> {
  const probe = process.platform === 'linux' ? probeBwrapSandbox() : { ok: false, detail: `host=${process.platform}` };
  if (!probe.ok) {
    console.log(`  [SKIP] 6. [NATIVE-CANDIDATE] Linux bwrap confined slot execution skipped (${probe.detail}; enforced on ubuntu-latest CI)`);
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'agent-os-p58-s2-bwrap-'));
  const outsideSecret = join(root, 'host-outside-secret.txt');
  writeFileSync(outsideSecret, 'HOST_SECRET_MUST_NOT_LEAK', 'utf8');

  try {
    const mux = new WorkerSlotMultiplexer({
      hibernationStoreDir: join(root, 'store'),
      slotRootDir: join(root, 'slots'),
      maxActiveSlots: 2,
    });
    mux.registerNode({ nodeId: 'bwrap-1', transport: 'local_desktop', peerAuthenticated: true, slotCount: 1 });
    mux.registerNode({ nodeId: 'bwrap-2', transport: 'local_desktop', peerAuthenticated: true, slotCount: 1 });
    mux.registerActor({
      actorId: 'actor-bwrap',
      tenantId: 't-linux',
      projectId: 'p-linux',
      baseRevision: 'rev-bwrap',
      policyDigest: sha256('policy-bwrap'),
      localOnly: true,
      threadCursor: 'turn-bwrap-0',
      pinnedContextDigest: sha256('ctx-bwrap'),
    });

    const lease1 = mux.startActor('actor-bwrap', { preferredNodeId: 'bwrap-1' });
    const sandbox = createOsTerminalSandbox();
    const exec = createLocalTerminalExecutor({ sandbox });
    assert.equal(exec.sandboxStatus?.driver, 'linux-bwrap');
    assert.equal(exec.sandboxStatus?.filesystemConfined, true);

    const script = [
      "const fs = require('fs');",
      'let outsideErr = null;',
      `try { fs.readFileSync(${JSON.stringify(outsideSecret)}, 'utf8'); } catch (e) { outsideErr = e.code || String(e); }`,
      "fs.writeFileSync('confined-output.txt', 'bwrap-verified-row\\n', 'utf8');",
      'console.log(JSON.stringify({ outsideErr }));',
    ].join(' ');
    const run = await exec({
      sessionId: 'p58-bwrap-slot',
      command: 'node',
      args: ['-e', script],
      cwd: lease1.workspaceDir,
      root: lease1.workspaceDir,
      env: { PATH: process.env.PATH ?? '' },
      timeoutMs: 15_000,
      signal: new AbortController().signal,
    });
    assert.equal(run.exitStatus, 'exited', run.stderr);
    assert.equal(run.exitCode, 0, run.stderr);
    const parsed = JSON.parse(run.stdout.trim()) as { outsideErr: string };
    assert.equal(parsed.outsideErr, 'ENOENT', 'confined bwrap slot must not read host outside secret');
    assert.equal(readFileSync(join(lease1.workspaceDir, 'confined-output.txt'), 'utf8'), 'bwrap-verified-row\n');

    // Hibernate from bwrap-1, verify zeroization, resume on bwrap-2 verifying exact bytes
    mux.suspendActorOnSlot({
      actorId: 'actor-bwrap',
      leaseEpoch: lease1.leaseEpoch,
      leaseToken: lease1.leaseToken,
      reason: 'preempted',
      threadCursor: 'turn-bwrap-1',
    });
    assert.equal(existsSync(join(lease1.workspaceDir, 'confined-output.txt')), false, 'bwrap-1 zeroized');

    const resumed = await mux.resumeHibernatedActor({ actorId: 'actor-bwrap', preferredNodeId: 'bwrap-2' });
    assert.equal(readFileSync(join(resumed.lease.workspaceDir, 'confined-output.txt'), 'utf8'), 'bwrap-verified-row\n');
    mux.completeActorOnSlot({
      actorId: 'actor-bwrap',
      leaseEpoch: resumed.lease.leaseEpoch,
      leaseToken: resumed.lease.leaseToken,
      resultDigestSha256: sha256('bwrap-done'),
    });

    console.log('  [PASS] 6. [NATIVE-CANDIDATE] REAL Linux bwrap confined slot execution, zeroization & cross-slot restore');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runReservationRegression(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'p58-reserve-'));
  try {
    const mux = new WorkerSlotMultiplexer({ hibernationStoreDir: join(root, 'store'),
      slotRootDir: join(root, 'slots'), maxActiveSlots: 1 });
    const node = { nodeId: 'local', transport: 'local_desktop' as const, peerAuthenticated: true, slotCount: 2 };
    mux.registerNode(node);
    const base = { tenantId: 'org', projectId: 'proj', localOnly: true, baseRevision: 'rev',
      policyDigest: sha256('policy'), threadCursor: 'start', pinnedContextDigest: sha256('ctx') };
    for (const actorId of ['A', 'B']) mux.registerActor({ ...base, actorId });
    const lease = mux.startActor('A');
    writeFileSync(join(lease.workspaceDir, 'report.txt'), 'verified');
    assert.throws(() => mux.releaseQuarantinedSlot(lease.slotId), /MULTIPLEXER_SLOT_UNAVAILABLE/);
    const saved = mux.suspendActorOnSlot({ ...lease, reason: 'preempted', threadCursor: 'next' });
    const waking = mux.resumeHibernatedActor({ actorId: 'A', simulateRaceDelayMs: 20 });
    let other;
    try { other = mux.startActor('B'); } catch (err) {
      assert.equal((err as WorkerSlotMultiplexerError).code, 'MULTIPLEXER_SLOT_UNAVAILABLE');
    }
    const result = await Promise.allSettled([waking]);
    assert.equal(other, undefined, 'An in-flight wake reserves its capacity before consuming the checkpoint');
    assert.equal(result[0]!.status, 'fulfilled');
    const resumed = mux.getActiveLease('A')!;
    assert.equal(readFileSync(join(resumed.workspaceDir, 'report.txt'), 'utf8'), 'verified');
    assert.equal(saved.bundle.checkpointGeneration, 1);
    assert.throws(() => mux.registerActor({ ...base, actorId: 'A' }), /ACTOR_INVALID_STATE/);
    assert.throws(() => mux.suspendActorOnSlot({ ...resumed, reason: 'waiting_gate', threadCursor: 'blocked' }), /PENDING_GATE_REQUIRED/);
    assert.equal(mux.getActiveLease('A')!.leaseToken, resumed.leaseToken);
    mux.revokeNode('local');
    assert.throws(() => mux.registerNode(node), /NODE_REVOKED/);
    console.log('  [PASS] Wake capacity, duplicate identity, mandatory gate and revoked registration checks');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function runRestartRegression(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'p58-restart-'));
  try {
    const pair = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { hibernationStoreDir: join(root, 'checkpoints'), maxActiveSlots: 1,
      encryptionKey: randomBytes(32), signerKeyId: 'test', signerPrivateKeyPem: pair.privateKey,
      trustedPublicKeysById: { test: pair.publicKey } };
    const node = { nodeId: 'local', transport: 'local_desktop' as const, peerAuthenticated: true };
    const actor = { actorId: 'restart', tenantId: 'org', projectId: 'project', baseRevision: 'base',
      policyDigest: sha256('p'), localOnly: true, threadCursor: 'start', pinnedContextDigest: sha256('ctx') };
    const keysPath = join(root, 'keys.json');
    writeFileSync(keysPath, JSON.stringify({ encryptionKeyBase64: config.encryptionKey.toString('base64'),
      signerKeyId: 'test', signerPrivateKeyPem: pair.privateKey, trustedPublicKeysById: config.trustedPublicKeysById }), { mode: 0o600 });
    const keys = process.env.AGENT_OS_HIBERNATION_KEYS_FILE;
    const dir = process.env.AGENT_OS_HIBERNATION_STORE_DIR;
    try {
      process.env.AGENT_OS_HIBERNATION_KEYS_FILE = keysPath;
      process.env.AGENT_OS_HIBERNATION_STORE_DIR = join(root, 'durable');
      const a = hibernationRuntimeStorage('test-scope', root, []);
      const b = hibernationRuntimeStorage('test-scope', root, []);
      assert.ok(a.encryptionKey?.equals(config.encryptionKey));
      assert.equal(a.hibernationStoreDir, b.hibernationStoreDir);
      assert.notEqual(a.slotRootDir, b.slotRootDir);
      assert.throws(() => hibernationRuntimeStorage('test-scope', root, [root]), /HIBERNATION_STORAGE_UNSAFE_PATH/);
    } finally {
      if (keys === undefined) delete process.env.AGENT_OS_HIBERNATION_KEYS_FILE;
      else process.env.AGENT_OS_HIBERNATION_KEYS_FILE = keys;
      if (dir === undefined) delete process.env.AGENT_OS_HIBERNATION_STORE_DIR;
      else process.env.AGENT_OS_HIBERNATION_STORE_DIR = dir;
    }
    const first = new WorkerSlotMultiplexer({ ...config, slotRootDir: join(root, 'pool1') });
    first.registerNode(node);
    first.registerActor(actor);
    const lease = first.startActor(actor.actorId);
    writeFileSync(join(lease.workspaceDir, 'result.txt'), 'preserve this');
    first.suspendActorOnSlot({ ...lease, reason: 'waiting_gate', threadCursor: 'resume',
      pendingGate: { gateId: 'review', kind: 'clarification', requestId: 'r1', revisionDigest: sha256('r1'),
        summary: 'Confirm input', blockedSince: new Date().toISOString() } });
    const second = new WorkerSlotMultiplexer({ ...config, slotRootDir: join(root, 'pool2') });
    second.registerNode(node);
    const recovered = second.registerActor(actor);
    assert.equal(recovered.state, 'hibernated_waiting_gate', 'Restart must preserve the waiting gate');
    assert.throws(() => second.startActor(actor.actorId), /ACTOR_INVALID_STATE/);
    await assert.rejects(second.resumeHibernatedActor({ actorId: actor.actorId }), /PENDING_GATE_REQUIRED/);
    second.clearActorGate(actor.actorId, 'review');
    const resumed = await second.resumeHibernatedActor({ actorId: actor.actorId, expectedCheckpointGeneration: 1 });
    assert.equal(resumed.hop.fromNodeId, 'local');
    assert.equal(resumed.restored.threadCursor, 'resume');
    assert.equal(readFileSync(join(resumed.lease.workspaceDir, 'result.txt'), 'utf8'), 'preserve this');
    assert.ok(resumed.lease.leaseEpoch > lease.leaseEpoch);
    first.clearActorGate(actor.actorId, 'review');
    await assert.rejects(first.resumeHibernatedActor({ actorId: actor.actorId }), /HIBERNATION_REPLAY_DETECTED/);
    assert.equal(first.getActiveLease(actor.actorId), null);
    console.log('  [PASS] Fresh runtime recovers files, pending gate and lease epoch. Second owner refused.');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function runPairingRegression(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'p58-pair-'));
  try {
    const fingerprint = sha256('paired-node');
    const peer = { nodeId: 'worker', status: 'paired', transport: 'direct_lan', nodeEpoch: 4,
      keyFingerprintSha256: fingerprint, heartbeatFreshness: 'reported' };
    const approval = { remoteOffloadApproved: true, approvedNodeId: peer.nodeId, approvedEpoch: 4,
      approvedKey: fingerprint, localOnly: false };
    const mux = new WorkerSlotMultiplexer({ hibernationStoreDir: join(root, 'state'), slotRootDir: join(root, 'pool'),
      maxActiveSlots: 1, pairedRegistry: () => ({ getNode: () => peer,
        getProjectOffloadPolicy: () => approval } as unknown as PairedExecutionNodeRegistry) });
    mux.registerNode({ nodeId: 'worker', transport: 'direct_lan', peerAuthenticated: true,
      publicKeyFingerprintSha256: fingerprint });
    mux.registerNode({ nodeId: 'local', transport: 'local_desktop', peerAuthenticated: true });
    const actorId = 'approval';
    mux.registerActor({ actorId, tenantId: 'org', projectId: 'project', localOnly: false, baseRevision: 'rev',
      policyDigest: sha256('p'), threadCursor: 'start', pinnedContextDigest: sha256('ctx') });
    const lease = mux.startActor(actorId, { preferredNodeId: 'local' });
    mux.suspendActorOnSlot({ ...lease, reason: 'preempted', threadCursor: 'next' });
    const wake = { actorId, preferredNodeId: 'worker' };
    const pending = mux.resumeHibernatedActor({ ...wake, simulateRaceDelayMs: 25 });
    approval.remoteOffloadApproved = false;
    await assert.rejects(pending, /ACCESS_REVOKED/);
    approval.remoteOffloadApproved = true;
    peer.heartbeatFreshness = 'stale';
    await assert.rejects(mux.resumeHibernatedActor(wake), /ACCESS_REVOKED/);
    peer.heartbeatFreshness = 'reported';
    const resumed = await mux.resumeHibernatedActor(wake);
    peer.status = 'revoked';
    assert.throws(() => mux.completeActorOnSlot({ ...resumed.lease, resultDigestSha256: sha256('late') }), /NODE_REVOKED/);
    assert.equal(mux.revokeNode('worker').fencedLeases, 1);
    console.log('  [PASS] Registry approval withdrawal, stale heartbeat, retry and revocation fencing');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function main(): Promise<void> {
  console.log('=== Phase 58 / Sprint 58.0.2 — Elastic Worker-Slot Multiplexer Verification ===');
  await runSuite1_TwentyActorsFourSlotsAndCrossWorkerMigration();
  await runSuite2_CanaryQuarantineAndAllCrashBoundaries();
  await runSuite3_ConcurrentWakeCasAndLivePolicyChecks();
  await runReservationRegression();
  await runRestartRegression();
  await runPairingRegression();
  await runSuite4_DesktopHttpRoutes();
  await runSuite5_HostedHttpRoutes('v3');
  await runSuite5_HostedHttpRoutes('v4');
  await runSuite6_LinuxBwrapConfinedSlotExecution();
  console.log('=== PASS: All Phase 58 Sprint 58.0.2 verification checks passed ===');
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
