// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 58 / Sprint 58.0.3 (`V9-15`, `E58-04`) — Deterministic Zero-Key `100`-Actor / `20`-Worker
 * Fleet Handoff Replay Engine.
 *
 * Truthfulness & Evidence Labeling:
 * - Explicitly labeled `replayKind: 'offline_synthetic_replay'` and `capacitySharingOnly: true`.
 * - Demonstrates 5:1 elastic slot capacity sharing across 100 actors on a hard 20-slot ceiling
 *   (suspend-on-wait / preempt -> AES-256-GCM + Ed25519 hibernation bundle -> lease fence
 *   `409 WORK_UNIT_FENCED` -> slot zeroization & canary check -> quarantine on cleanup failure ->
 *   cross-worker migration & byte/row verification).
 * - NEVER claims a 5x single-task speedup and is kept strictly distinct from live `20/4`
 *   multiplexer runs (`live_measured_multiplexer`) and separate hardware observations.
 */

export const FLEET_REPLAY_SCHEMA_VERSION = 'agent-os/fleet-handoff-replay/v1' as const;
export const FLEET_REPLAY_SEED = 'agent-os-p58-fleet-100x20-v1' as const;
export const FLEET_REPLAY_TOTAL_ACTORS = 100;
export const FLEET_REPLAY_MAX_SLOTS = 20;

export type ReplayActorState = 'queued' | 'running' | 'hibernated' | 'completed';
export type ReplaySlotState = 'idle' | 'busy' | 'quarantined';
export type ReplayClusterId = 'local_desktop' | 'direct_lan' | 'wireguard_a' | 'wireguard_b';

export interface ReplayWorkerSlot {
  slotIndex: number;
  slotId: string;
  nodeId: string;
  cluster: ReplayClusterId;
  clusterLabel: string;
  state: ReplaySlotState;
  actorId: string | null;
  leaseEpoch: number;
  quarantineReason: string | null;
}

export interface ReplayActorSnapshot {
  actorIndex: number;
  actorId: string;
  state: ReplayActorState;
  slotId: string | null;
  nodeId: string | null;
  checkpointGeneration: number;
  pendingGate: string | null;
  migrationCount: number;
}

export interface ReplayMigrationHop {
  hopId: string;
  actorId: string;
  fromNodeId: string;
  toNodeId: string;
  checkpointGeneration: number;
  verifiedFiles: number;
  verifiedBytes: number;
  verifiedRows: number;
  fencedOldLeaseEpoch: number;
  note: string;
}

export interface FleetReplayFrame {
  stepIndex: number;
  title: string;
  summary: string;
  invariantHighlight: string;
  elapsedSimSeconds: number;
  activeLeases: number;
  peakSimultaneousLeases: number;
  runningCount: number;
  hibernatedCount: number;
  queuedCount: number;
  completedCount: number;
  quarantinedSlotCount: number;
  fencedLeaseCount: number;
  canaryScansPassed: number;
  cleanupFailures: number;
  slots: ReplayWorkerSlot[];
  actors: ReplayActorSnapshot[];
  migrations: ReplayMigrationHop[];
}

export interface FleetHandoffReplayTimeline {
  schemaVersion: typeof FLEET_REPLAY_SCHEMA_VERSION;
  seed: typeof FLEET_REPLAY_SEED;
  replayKind: 'offline_synthetic_replay';
  capacitySharingOnly: true;
  networkRequired: false;
  totalActors: number;
  maxActiveSlots: number;
  actorToSlotRatio: number;
  disclosure: string;
  frames: FleetReplayFrame[];
}

const CLUSTER_META: ReadonlyArray<{ id: ReplayClusterId; label: string; prefix: string }> = [
  { id: 'local_desktop', label: 'Local Desktop', prefix: 'desk' },
  { id: 'direct_lan', label: 'Direct LAN', prefix: 'lan' },
  { id: 'wireguard_a', label: 'WireGuard Pool A', prefix: 'wg-a' },
  { id: 'wireguard_b', label: 'WireGuard Pool B', prefix: 'wg-b' },
];

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function createInitialSlots(): ReplayWorkerSlot[] {
  const slots: ReplayWorkerSlot[] = [];
  for (let i = 1; i <= FLEET_REPLAY_MAX_SLOTS; i++) {
    const c = CLUSTER_META[Math.floor((i - 1) / 5)]!;
    slots.push({
      slotIndex: i,
      slotId: `worker-${pad2(i)}:slot-1`,
      nodeId: `worker-${pad2(i)}`,
      cluster: c.id,
      clusterLabel: c.label,
      state: 'idle',
      actorId: null,
      leaseEpoch: 0,
      quarantineReason: null,
    });
  }
  return slots;
}

function createInitialActors(): ReplayActorSnapshot[] {
  const actors: ReplayActorSnapshot[] = [];
  for (let i = 1; i <= FLEET_REPLAY_TOTAL_ACTORS; i++) {
    actors.push({
      actorIndex: i,
      actorId: `actor-${pad3(i)}`,
      state: 'queued',
      slotId: null,
      nodeId: null,
      checkpointGeneration: 0,
      pendingGate: null,
      migrationCount: 0,
    });
  }
  return actors;
}

function cloneFrame(
  stepIndex: number,
  title: string,
  summary: string,
  invariantHighlight: string,
  elapsedSimSeconds: number,
  slots: ReplayWorkerSlot[],
  actors: ReplayActorSnapshot[],
  migrations: ReplayMigrationHop[],
  counters: {
    peak: number;
    fenced: number;
    canaries: number;
    cleanupFailures: number;
  },
): FleetReplayFrame {
  const activeLeases = slots.filter((s) => s.state === 'busy').length;
  const peakSimultaneousLeases = Math.max(counters.peak, activeLeases);
  counters.peak = peakSimultaneousLeases;
  return {
    stepIndex,
    title,
    summary,
    invariantHighlight,
    elapsedSimSeconds,
    activeLeases,
    peakSimultaneousLeases,
    runningCount: actors.filter((a) => a.state === 'running').length,
    hibernatedCount: actors.filter((a) => a.state === 'hibernated').length,
    queuedCount: actors.filter((a) => a.state === 'queued').length,
    completedCount: actors.filter((a) => a.state === 'completed').length,
    quarantinedSlotCount: slots.filter((s) => s.state === 'quarantined').length,
    fencedLeaseCount: counters.fenced,
    canaryScansPassed: counters.canaries,
    cleanupFailures: counters.cleanupFailures,
    slots: slots.map((s) => ({ ...s })),
    actors: actors.map((a) => ({ ...a })),
    migrations: migrations.map((m) => ({ ...m })),
  };
}

export function buildFleetHandoffReplayTimeline(): FleetHandoffReplayTimeline {
  const slots = createInitialSlots();
  const actors = createInitialActors();
  const migrations: ReplayMigrationHop[] = [];
  const counters = { peak: 0, fenced: 0, canaries: 0, cleanupFailures: 0 };
  const frames: FleetReplayFrame[] = [];

  const assign = (actorNum: number, slotNum: number) => {
    const actor = actors[actorNum - 1]!;
    const slot = slots[slotNum - 1]!;
    slot.state = 'busy';
    slot.actorId = actor.actorId;
    slot.leaseEpoch += 1;
    actor.state = 'running';
    actor.slotId = slot.slotId;
    actor.nodeId = slot.nodeId;
    actor.pendingGate = null;
  };

  const fencedEpoch = new Map<number, number>();
  const hibernate = (actorNum: number, gate: string | null) => {
    const actor = actors[actorNum - 1]!;
    const slot = slots.find((s) => s.actorId === actor.actorId);
    if (slot) {
      fencedEpoch.set(actorNum, slot.leaseEpoch);
      slot.state = 'idle';
      slot.actorId = null;
      counters.fenced += 1;
      counters.canaries += 1;
    }
    actor.state = 'hibernated';
    actor.slotId = null;
    actor.nodeId = null;
    actor.checkpointGeneration += 1;
    actor.pendingGate = gate;
  };

  const complete = (actorNum: number, cleanupPassed = true) => {
    const actor = actors[actorNum - 1]!;
    const slot = slots.find((s) => s.actorId === actor.actorId);
    if (slot) {
      slot.state = 'idle';
      slot.actorId = null;
      counters.fenced += 1;
      if (cleanupPassed) counters.canaries += 1;
    }
    actor.state = 'completed';
    actor.slotId = null;
    actor.nodeId = null;
    actor.pendingGate = null;
  };

  // Frame 0: Wave 1 fills all 20 slots (actors 001..020), 80 actors queued
  for (let i = 1; i <= 20; i++) assign(i, i);
  frames.push(
    cloneFrame(
      0,
      'Wave 1 Cold Start (20 / 20 Slots Filled)',
      'Actors 001–020 claim all 20 paired worker slots across Local Desktop, Direct LAN, and WireGuard pools. Actors 021–100 stay queued under the hard 20-slot ceiling.',
      'Hard ceiling enforced: activeLeases = 20 / 20 (never exceeds maxActiveSlots).',
      0,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 1: Actors 001..010 hit human approval / clarification gates -> hibernate, fence, zeroize, slots 01..10 reused by 021..030
  for (let i = 1; i <= 10; i++) hibernate(i, `gate-${pad3(i)}`);
  for (let i = 1; i <= 10; i++) assign(20 + i, i);
  frames.push(
    cloneFrame(
      1,
      'Wait-Gate Hibernation & Verified Zeroization',
      'Actors 001–010 pause on human review gates, persist AES-256-GCM + Ed25519 hibernation bundles outside checkouts, fence old leases (409 WORK_UNIT_FENCED), zeroize slots 01–10, and immediately yield them to actors 021–030.',
      '10 slots canary-verified clean before reuse; waiting actors consume 0 active worker slots.',
      18,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 2: Actors 011..020 complete; slots 11..20 accept 031..040
  for (let i = 11; i <= 20; i++) complete(i);
  for (let i = 11; i <= 20; i++) assign(20 + i, i);
  frames.push(
    cloneFrame(
      2,
      'Wave 1 Completions & Queue Advance (Actors 031–040)',
      'Actors 011–020 finish on workers 11–20, pass post-run slot zeroization and canary scans, and hand slots to queued actors 031–040 while 001–010 wait safely hibernated.',
      '10 completed, 20 running, 10 hibernated, 60 queued — peak leases remain 20.',
      42,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 3: Actors 021..030 hibernate (preempted); 031..040 complete; gates cleared on 001..010 -> cross-worker migration onto slots 11..20!
  for (let i = 21; i <= 30; i++) hibernate(i, null);
  for (let i = 31; i <= 40; i++) complete(i);
  for (let i = 1; i <= 10; i++) {
    const targetSlot = 21 - i; // actor-001 migrates worker-01 -> worker-20, actor-004 -> worker-17, etc.
    assign(i, targetSlot);
    actors[i - 1]!.migrationCount += 1;
    migrations.push({
      hopId: `hop-w1-${pad2(i)}`,
      actorId: `actor-${pad3(i)}`,
      fromNodeId: `worker-${pad2(i)}`,
      toNodeId: `worker-${pad2(targetSlot)}`,
      checkpointGeneration: actors[i - 1]!.checkpointGeneration,
      verifiedFiles: 3 + (i % 4),
      verifiedBytes: 18_420 + i * 1_140,
      verifiedRows: 50 + i * 5,
      fencedOldLeaseEpoch: fencedEpoch.get(i)!,
      note: 'Gate cleared; byte + per-row SHA-256 manifest verified on target slot.',
    });
  }
  for (let i = 1; i <= 10; i++) assign(40 + i, i);
  frames.push(
    cloneFrame(
      3,
      'Cross-Worker Migration After Gate Clearance',
      'Human gates clear for actors 001–010. Each actor resumes via atomic generation CAS on a DIFFERENT worker pool (e.g. actor-001: worker-01 -> worker-20) with exact byte & CSV row digest verification while actors 041–050 claim slots 01–10.',
      'Exact byte & row integrity verified; stale worker-01 lease returns 409 WORK_UNIT_FENCED.',
      67,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 4: Cleanup failure injected on worker-09 -> slot quarantined! Scheduler bypasses worker-09 (19/20 healthy slots)
  complete(49, false); // actor-049 was on slot 9
  const slot9 = slots[8]!;
  slot9.state = 'quarantined';
  slot9.actorId = null;
  slot9.quarantineReason = 'Canary scan detected residual temp artifact — slot quarantined (500 SLOT_CLEANUP_FAILED)';
  counters.cleanupFailures += 1;
  for (let i = 1; i <= 10; i++) complete(i); // migrated 001..010 complete on slots 11..20
  for (let i = 11; i <= 20; i++) {
    const actorNum = 10 + i; // resume hibernated 021..030 on slots 11..20
    assign(actorNum, i);
    actors[actorNum - 1]!.migrationCount += 1;
    migrations.push({
      hopId: `hop-w2-${pad2(i - 10)}`,
      actorId: `actor-${pad3(actorNum)}`,
      fromNodeId: `worker-${pad2(i - 10)}`,
      toNodeId: `worker-${pad2(i)}`,
      checkpointGeneration: actors[actorNum - 1]!.checkpointGeneration,
      verifiedFiles: 4,
      verifiedBytes: 24_800 + i * 512,
      verifiedRows: 80 + i * 2,
      fencedOldLeaseEpoch: fencedEpoch.get(actorNum)!,
      note: 'Preempted actor migrated onto clean pool while worker-09 stayed quarantined.',
    });
  }
  frames.push(
    cloneFrame(
      4,
      'Cleanup-Failure Quarantine on worker-09 (Fail-Closed)',
      'Post-run zeroization fails on worker-09. The multiplexer immediately quarantines worker-09 (refusing reuse) while migrating hibernated actors 021–030 onto healthy slots 11–20 (19 active leases).',
      'Quarantined slot refused reuse; 0 cross-tenant leaks across remaining 19 healthy slots.',
      94,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 5: Operator scrubs & releases worker-09; actors 041..048, 050 complete -> 051..060 claim slots 01..10
  slot9.state = 'idle';
  slot9.quarantineReason = null;
  counters.canaries += 1;
  for (let i = 41; i <= 50; i++) {
    if (i !== 49) complete(i);
  }
  for (let i = 1; i <= 10; i++) assign(50 + i, i);
  frames.push(
    cloneFrame(
      5,
      'Operator Quarantine Release & Wave 3 (Actors 051–060)',
      'Operator triggers clean zeroization and canary re-scan on worker-09, returning it to idle. Actors 041–050 complete and queued actors 051–060 fill slots 01–10.',
      'All 20 slots healthy again; 40/100 actors completed with peak leases = 20.',
      121,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 6: Actors 021..030 complete; actors 051..055 hibernate on review gates; 061..075 start
  for (let i = 21; i <= 30; i++) complete(i);
  for (let i = 51; i <= 55; i++) hibernate(i, `gate-${pad3(i)}`);
  for (let i = 1; i <= 5; i++) assign(60 + i, i);
  for (let i = 11; i <= 20; i++) assign(55 + i, i); // 066..075
  frames.push(
    cloneFrame(
      6,
      'Mid-Fleet Multiplexing Wave (50 Completed · 5 Hibernated)',
      'Actors 021–030 finish after cross-worker migration; actors 051–055 hibernate on clarification gates while 061–075 take freed slots under the 20-slot cap.',
      '50/100 actors completed; live budget & access rechecked before every resume.',
      148,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 7: 056..060 and 061..065 complete; 051..055 clear gates & migrate to slots 06..10; 076..080 take slots 01..05
  for (let i = 56; i <= 65; i++) complete(i);
  for (let i = 1; i <= 5; i++) {
    const actorNum = 50 + i;
    const targetSlot = 5 + i;
    assign(actorNum, targetSlot);
    actors[actorNum - 1]!.migrationCount += 1;
    migrations.push({
      hopId: `hop-w3-${pad2(i)}`,
      actorId: `actor-${pad3(actorNum)}`,
      fromNodeId: `worker-${pad2(i)}`,
      toNodeId: `worker-${pad2(targetSlot)}`,
      checkpointGeneration: actors[actorNum - 1]!.checkpointGeneration,
      verifiedFiles: 6,
      verifiedBytes: 41_900 + i * 900,
      verifiedRows: 120 + i * 4,
      fencedOldLeaseEpoch: fencedEpoch.get(actorNum)!,
      note: 'Clarification answered; migrated from Local Desktop to Direct LAN slot.',
    });
  }
  for (let i = 1; i <= 5; i++) assign(75 + i, i);
  frames.push(
    cloneFrame(
      7,
      'Clarification Resumes & Wave 4 (Actors 076–080)',
      'Clarification gates clear for actors 051–055, migrating them onto Direct LAN slots 06–10 while queued actors 076–080 start on slots 01–05.',
      '60/100 completed; 20 active across 4 pools; zero dual-owner conflicts.',
      176,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 8: 066..075 complete; 081..090 claim slots 11..20
  for (let i = 66; i <= 75; i++) complete(i);
  for (let i = 11; i <= 20; i++) assign(70 + i, i); // 081..090
  frames.push(
    cloneFrame(
      8,
      'Wave 5 Advance (Actors 081–090 Active)',
      'Actors 066–075 complete and pass canary verification on WireGuard pools A & B, handing slots 11–20 to actors 081–090.',
      '70/100 completed; 10 remaining in queue (091–100).',
      204,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 9: 051..055 and 076..080 complete; final queued batch 091..100 starts on slots 01..10
  for (let i = 51; i <= 55; i++) complete(i);
  for (let i = 76; i <= 80; i++) complete(i);
  for (let i = 1; i <= 10; i++) assign(90 + i, i);
  frames.push(
    cloneFrame(
      9,
      'Final Queue Drain (Actors 091–100 Launched)',
      'The final 10 queued actors (091–100) claim slots 01–10 as 051–055 and 076–080 finish. Zero actors remain queued.',
      '80/100 completed, 20/20 active, 0 queued — 5:1 slot multiplexing sustained.',
      232,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 10: 081..090 complete; 091..095 preempted & migrated onto slots 11..15 to drain local desktop cleanly
  for (let i = 81; i <= 90; i++) complete(i);
  for (let i = 91; i <= 95; i++) hibernate(i, null);
  for (let i = 1; i <= 5; i++) {
    const actorNum = 90 + i;
    const targetSlot = 10 + i;
    assign(actorNum, targetSlot);
    actors[actorNum - 1]!.migrationCount += 1;
    migrations.push({
      hopId: `hop-w4-${pad2(i)}`,
      actorId: `actor-${pad3(actorNum)}`,
      fromNodeId: `worker-${pad2(i)}`,
      toNodeId: `worker-${pad2(targetSlot)}`,
      checkpointGeneration: actors[actorNum - 1]!.checkpointGeneration,
      verifiedFiles: 5,
      verifiedBytes: 31_200 + i * 700,
      verifiedRows: 96 + i * 3,
      fencedOldLeaseEpoch: fencedEpoch.get(actorNum)!,
      note: 'Final tail rebalance migrated off local desktop onto WireGuard Pool A.',
    });
  }
  frames.push(
    cloneFrame(
      10,
      'Tail Rebalance & Final Migration Verification',
      'Actors 081–090 finish; tail actors 091–095 migrate cleanly off Local Desktop slots 01–05 onto WireGuard Pool A slots 11–15 with full digest verification.',
      '90/100 completed; 10/20 active; all 30 cross-worker hops verified byte-for-byte.',
      259,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  // Frame 11: Final 10 actors (091..100) complete -> 100/100 done, all 20 slots zeroized & idle
  for (let i = 91; i <= 100; i++) complete(i);
  frames.push(
    cloneFrame(
      11,
      '100 / 100 Completed — All 20 Slots Zeroized & Idle',
      'All 100 actors completed across the 20-slot pool with peakSimultaneousLeases = 20, zero dual-owner conflicts, one quarantined cleanup fault isolated and recovered, and 30 verified cross-worker migrations.',
      'Capacity sharing only (5:1 ratio) — NOT a 5x single-task speedup. Offline synthetic replay.',
      284,
      slots,
      actors,
      migrations,
      counters,
    ),
  );

  return {
    schemaVersion: FLEET_REPLAY_SCHEMA_VERSION,
    seed: FLEET_REPLAY_SEED,
    replayKind: 'offline_synthetic_replay',
    capacitySharingOnly: true,
    networkRequired: false,
    totalActors: FLEET_REPLAY_TOTAL_ACTORS,
    maxActiveSlots: FLEET_REPLAY_MAX_SLOTS,
    actorToSlotRatio: FLEET_REPLAY_TOTAL_ACTORS / FLEET_REPLAY_MAX_SLOTS,
    disclosure:
      'Bundled offline synthetic replay (100 actors sharing 20 worker slots, capacitySharingOnly: true — NOT a 5x single-task speedup). Distinct from live 20/4 multiplexer runs (live_measured_multiplexer) and separate hardware observations.',
    frames,
  };
}

export function verifyFleetReplayInvariants(timeline: FleetHandoffReplayTimeline): {
  ok: true;
  frameCount: number;
  maxObservedLeases: number;
  totalMigrations: number;
} {
  if (timeline.replayKind !== 'offline_synthetic_replay') {
    throw new Error(`Expected offline_synthetic_replay, got ${String(timeline.replayKind)}`);
  }
  if (timeline.capacitySharingOnly !== true) {
    throw new Error('capacitySharingOnly must be strictly true');
  }
  if (timeline.totalActors !== 100 || timeline.maxActiveSlots !== 20) {
    throw new Error(`Expected 100/20 replay geometry, got ${timeline.totalActors}/${timeline.maxActiveSlots}`);
  }
  let maxObservedLeases = 0;
  const sources = new Map<string, FleetReplayFrame['slots'][number]>();
  let migrations = 0;
  for (const frame of timeline.frames) {
    if (frame.canaryScansPassed + frame.quarantinedSlotCount !== frame.fencedLeaseCount) {
      throw new Error(`Frame ${frame.stepIndex} counts unsuccessful cleanup as verified`);
    }
    for (const hop of frame.migrations.slice(migrations)) {
      const source = sources.get(hop.actorId);
      const destination = frame.slots.find(slot => slot.actorId === hop.actorId);
      if (!source || source.nodeId !== hop.fromNodeId || source.leaseEpoch !== hop.fencedOldLeaseEpoch ||
          destination?.nodeId !== hop.toNodeId || hop.fromNodeId === hop.toNodeId) {
        throw new Error(`Frame ${frame.stepIndex} migration differs from its source lease or destination`);
      }
    }
    migrations = frame.migrations.length;
    if (frame.activeLeases > timeline.maxActiveSlots) {
      throw new Error(`Frame ${frame.stepIndex} exceeded slot ceiling: ${frame.activeLeases} > ${timeline.maxActiveSlots}`);
    }
    if (frame.peakSimultaneousLeases > timeline.maxActiveSlots) {
      throw new Error(`Frame ${frame.stepIndex} peakSimultaneousLeases exceeded ceiling`);
    }
    const sum = frame.runningCount + frame.hibernatedCount + frame.queuedCount + frame.completedCount;
    if (sum !== timeline.totalActors) {
      throw new Error(`Frame ${frame.stepIndex} actor partition mismatch: ${sum} !== ${timeline.totalActors}`);
    }
    const seenActors = new Set<string>();
    for (const slot of frame.slots) {
      if (slot.state === 'busy') {
        if (!slot.actorId) throw new Error(`Frame ${frame.stepIndex} busy slot ${slot.slotId} missing actorId`);
        if (seenActors.has(slot.actorId)) {
          throw new Error(`Frame ${frame.stepIndex} duplicate active owner for ${slot.actorId}`);
        }
        const owner = frame.actors.find(actor => actor.actorId === slot.actorId);
        if (!owner || owner.state !== 'running' || owner.slotId !== slot.slotId || owner.nodeId !== slot.nodeId) {
          throw new Error(`Frame ${frame.stepIndex} actor and slot disagree`);
        }
        sources.set(slot.actorId, slot);
        seenActors.add(slot.actorId);
      }
    }
    if (seenActors.size !== frame.runningCount || seenActors.size !== frame.activeLeases) {
      throw new Error(`Frame ${frame.stepIndex} busy slot count mismatch with running actors`);
    }
    if (frame.activeLeases > maxObservedLeases) maxObservedLeases = frame.activeLeases;
  }
  const last = timeline.frames[timeline.frames.length - 1]!;
  if (last.completedCount !== 100 || last.activeLeases !== 0) {
    throw new Error(`Final frame expected 100 completed & 0 active, got ${last.completedCount}/${last.activeLeases}`);
  }
  return {
    ok: true,
    frameCount: timeline.frames.length,
    maxObservedLeases,
    totalMigrations: last.migrations.length,
  };
}
