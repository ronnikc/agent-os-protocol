// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 58 / Sprint 58.0.2 (`V9-15`) — Elastic Worker-Slot Multiplexer & Cross-Worker Migration.
 *
 * Security & Operational Invariants:
 * 1. Strict hard active-slot ceiling (`maxActiveSlots`). Never allocates more than `maxActiveSlots`
 *    simultaneous active leases; tracks measured `peakSimultaneousLeases`, wait times, checkpoint
 *    cost, completion count, and cleanup failures, explicitly labeled `capacitySharingOnly: true`.
 * 2. Mandatory suspend-on-wait / preempt barrier:
 *      quiesce writes -> preserve unresolved external attempts -> durably verify complete signed
 *      encrypted ActorHibernationBundle -> fence old lease (`409 WORK_UNIT_FENCED`) -> zeroize &
 *      canary-scan slot workspace/caches/logs -> quarantine slot if cleanup fails -> release slot.
 * 3. Atomic generation-checked concurrent resume (`resumeHibernatedActor`):
 *      simultaneous wakes compete for ONE fresh lease via atomic generation CAS; live-rechecks
 *      actor access, target node trust (`403 NODE_REVOKED`), `local_only` pinning
 *      (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`), pending human gates (`409 PENDING_GATE_REQUIRED`),
 *      unresolved external attempts (`409 RECONCILIATION_REQUIRED`), and live budget
 *      (`429 BUDGET_EXCEEDED`) BEFORE materializing work onto a target slot.
 * 4. Recovery across injected crashes at every boundary (pre-checkpoint, mid-write, ENOSPC,
 *    post-checkpoint pre-fence, post-fence pre-cleanup) preserves the last verified checkpoint
 *    and NEVER creates two executing owners.
 * 5. Public snapshots (`getPublicSnapshot`) strip all `leaseToken`s, encryption keys, and signing keys.
 */

import { createHash, generateKeyPairSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  ActorHibernationError,
  ActorHibernationManager,
  inspectActorCheckpoint,
  assertSafeOutOfCheckoutStoreDir,
  verifyRestoredWorkspaceIntegrity,
  type ActorHibernationBundleEnvelope,
  type DestinationEligibilityPolicy,
  type HibernationPendingGate,
  type HibernationUnresolvedExternalAttempt,
  type RestoredActorHibernationResult,
} from './actor-hibernation.js';
import { MultiMachineCoordinatorQueue, type CoordinatorNodeTransport } from './multi-machine-queue.js';
import type { PairedExecutionNodeRegistry } from './paired-execution-node.js';

export const WORKER_SLOT_MULTIPLEXER_SCHEMA_VERSION = 'agent-os/worker-slot-multiplexer/v1' as const;

export type WorkerSlotMultiplexerErrorCode =
  | 'MULTIPLEXER_INVALID_INPUT'
  | 'MULTIPLEXER_SLOT_UNAVAILABLE'
  | 'SLOT_QUARANTINED'
  | 'NODE_NOT_FOUND'
  | 'NODE_REVOKED'
  | 'UNAUTHENTICATED_PEER_REFUSED'
  | 'ACTOR_NOT_FOUND'
  | 'ACTOR_INVALID_STATE'
  | 'WORK_UNIT_FENCED'
  | 'HIBERNATION_ALREADY_CLAIMED'
  | 'PENDING_GATE_REQUIRED'
  | 'RECONCILIATION_REQUIRED'
  | 'ACCESS_REVOKED'
  | 'BUDGET_EXCEEDED'
  | 'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED'
  | 'SLOT_CLEANUP_FAILED';

export class WorkerSlotMultiplexerError extends Error {
  constructor(
    public readonly code: WorkerSlotMultiplexerErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(`${code}: ${message}`);
    this.name = 'WorkerSlotMultiplexerError';
  }
}

export type WorkerSlotStatus = 'idle' | 'busy' | 'quiescing' | 'quarantined';

export type MultiplexedActorState =
  | 'queued'
  | 'running'
  | 'hibernated_waiting_gate'
  | 'hibernated_preempted'
  | 'completed'
  | 'failed';

export interface MultiplexerWorkerNode {
  nodeId: string;
  displayName: string;
  transport: CoordinatorNodeTransport;
  peerAuthenticated: boolean;
  publicKeyFingerprintSha256: string | null;
  status: 'paired' | 'offline' | 'revoked';
  slotCount: number;
  revokedAt?: string;
  revokedReason?: string;
}

export interface WorkerSlotRecord {
  slotId: string;
  nodeId: string;
  transport: CoordinatorNodeTransport;
  status: WorkerSlotStatus;
  workspaceDir: string;
  cacheDir: string;
  logFile: string;
  actorId: string | null;
  leaseEpoch: number | null;
  assignedAt: string | null;
  quarantineReason: string | null;
  cleanupCount: number;
  quarantineCount: number;
}

export interface ActiveSlotLease {
  slotId: string;
  nodeId: string;
  actorId: string;
  leaseEpoch: number;
  leaseToken: string;
  workspaceDir: string;
  cacheDir: string;
  logFile: string;
  startedAt: string;
}

export interface FencedSlotLease {
  slotId: string;
  nodeId: string;
  actorId: string;
  leaseEpoch: number;
  leaseToken: string;
  fencedAt: string;
  reason: string;
}

export interface MultiplexedActorRecord {
  actorId: string;
  tenantId: string;
  projectId: string;
  baseRevision: string;
  policyDigest: string;
  localOnly: boolean;
  allowedTransports: CoordinatorNodeTransport[];
  allowedNodeIds: string[];
  state: MultiplexedActorState;
  assignmentRevision: number;
  leaseEpoch: number;
  checkpointGeneration: number;
  threadCursor: string;
  pinnedContextDigest: string;
  currentSlotId: string | null;
  currentNodeId: string | null;
  lastBundleId: string | null;
  pendingGate: HibernationPendingGate | null;
  unresolvedExternalAttempts: HibernationUnresolvedExternalAttempt[];
  requiredBudgetUsd: number;
  enqueuedAtMs: number;
  totalWaitMs: number;
  totalCheckpointMs: number;
  migrationCount: number;
  completedAt: string | null;
  completionDigestSha256: string | null;
}

export interface MigrationHopEvent {
  eventId: string;
  actorId: string;
  fromSlotId: string;
  fromNodeId: string;
  toSlotId: string;
  toNodeId: string;
  checkpointGeneration: number;
  bundleId: string;
  verifiedFiles: number;
  verifiedBytes: number;
  verifiedRows: number;
  at: string;
}

export interface PublicMultiplexerSnapshot {
  schemaVersion: typeof WORKER_SLOT_MULTIPLEXER_SCHEMA_VERSION;
  replayKind: 'live_measured_multiplexer';
  capacitySharingOnly: true;
  evaluatedAt: string;
  maxActiveSlots: number;
  activeLeaseCount: number;
  peakSimultaneousLeases: number;
  totalActors: number;
  runningActors: number;
  hibernatedActors: number;
  queuedActors: number;
  completedActors: number;
  actorToSlotRatio: number;
  cleanupFailures: number;
  quarantinedSlotCount: number;
  fencedLeaseCount: number;
  totalWaitMs: number;
  totalCheckpointMs: number;
  nodes: MultiplexerWorkerNode[];
  slots: Array<Omit<WorkerSlotRecord, 'workspaceDir' | 'cacheDir' | 'logFile'>>;
  actors: MultiplexedActorRecord[];
  recentMigrations: MigrationHopEvent[];
}

export type SuspendFaultInjection =
  | 'pre_checkpoint_crash'
  | 'mid_write_crash'
  | 'enospc'
  | 'post_checkpoint_pre_fence_crash'
  | 'post_fence_pre_cleanup_crash'
  | 'cleanup_failure';

export interface WorkerSlotMultiplexerOptions {
  /** Private directory outside any workspace checkout for ActorHibernationStore. */
  hibernationStoreDir: string;
  /** Isolated root directory holding per-slot workspace/cache/log directories. */
  slotRootDir: string;
  forbiddenCheckoutDirs?: readonly string[];
  maxActiveSlots: number;
  /** Optional externally provisioned 32-byte AES-256-GCM key + Ed25519 signing/verification keys. */
  encryptionKey?: Buffer;
  signerKeyId?: string;
  signerPrivateKeyPem?: string;
  trustedPublicKeysById?: Record<string, string>;
  /** HTTP surfaces resolve pairings from the existing machine registry, never from request assertions. */
  pairedRegistry?: () => PairedExecutionNodeRegistry | undefined;
  /** Live external authority hooks evaluated before any wake/resume releases work. */
  liveAccessCheck?: (ctx: { tenantId: string; projectId: string; actorId: string }) => boolean;
  liveBudgetCheck?: (ctx: { tenantId: string; projectId: string; actorId: string; requiredUsd: number }) => boolean;
  nowMs?: () => number;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function scanDirForResidualOrCanaries(dirPath: string, canaries: ReadonlySet<string>): string | null {
  if (!existsSync(dirPath)) return null;
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const e of entries) {
    const full = join(dirPath, e.name);
    const st = lstatSync(full);
    if (st.isDirectory()) {
      const sub = scanDirForResidualOrCanaries(full, canaries);
      if (sub) return sub;
      return `residual directory "${e.name}"`;
    }
    if (st.isFile() && canaries.size > 0) {
      try {
        const txt = readFileSync(full, 'utf8');
        for (const c of canaries) {
          if (txt.includes(c)) return `residual canary "${c}" in "${e.name}"`;
        }
      } catch {
        // binary file
      }
    }
    return `residual file "${e.name}"`;
  }
  return null;
}

export class WorkerSlotMultiplexer {
  public readonly hibernation: ActorHibernationManager;
  public readonly maxActiveSlots: number;
  private readonly slotRootDir: string;
  private readonly encryptionKey: Buffer;
  private readonly signerKeyId: string;
  private readonly signerPrivateKeyPem: string;
  private readonly trustedPublicKeysById: Record<string, string>;
  private readonly liveAccessCheck: (ctx: { tenantId: string; projectId: string; actorId: string }) => boolean;
  private readonly liveBudgetCheck: (ctx: { tenantId: string; projectId: string; actorId: string; requiredUsd: number }) => boolean;
  private readonly nowMs: () => number;

  private readonly coordinator = new MultiMachineCoordinatorQueue();
  private readonly reservations = new Map<string, ReturnType<MultiMachineCoordinatorQueue['dispatchAvailable']>[number]
    & { tenantId: string; projectId: string }>();
  private readonly pairedRegistry: WorkerSlotMultiplexerOptions['pairedRegistry'];
  private readonly nodes = new Map<string, MultiplexerWorkerNode>();
  private readonly slots = new Map<string, WorkerSlotRecord>();
  private readonly actors = new Map<string, MultiplexedActorRecord>();
  private readonly activeLeasesByActor = new Map<string, ActiveSlotLease>();
  private readonly activeLeasesBySlot = new Map<string, ActiveSlotLease>();
  private readonly fencedLeases: FencedSlotLease[] = [];
  private readonly previousSlots = new Map<string, { nodeId: string; slotId: string }>();
  private readonly registeredCanaries = new Set<string>();
  private readonly recentMigrations: MigrationHopEvent[] = [];
  private readonly reservedWakeSlots = new Set<string>();
  private readonly inFlightResumeClaims = new Set<string>();
  private readonly slotChildPids = new Map<string, number>();
  private readonly actorClearedGateIds = new Map<string, Set<string>>();
  private readonly actorReconciledAttemptIds = new Map<string, Set<string>>();

  private peakSimultaneousLeases = 0;
  private cleanupFailures = 0;

  constructor(opts: WorkerSlotMultiplexerOptions) {
    if (!Number.isInteger(opts.maxActiveSlots) || opts.maxActiveSlots < 1 || opts.maxActiveSlots > 256) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_INVALID_INPUT', 'maxActiveSlots must be integer 1..256.', 400);
    }
    this.maxActiveSlots = opts.maxActiveSlots;
    this.pairedRegistry = opts.pairedRegistry;
    this.slotRootDir = assertSafeOutOfCheckoutStoreDir(resolve(opts.slotRootDir), opts.forbiddenCheckoutDirs ?? []);
    this.hibernation = new ActorHibernationManager({
      storeDir: opts.hibernationStoreDir,
      forbiddenCheckoutDirs: opts.forbiddenCheckoutDirs,
    });
    this.encryptionKey = opts.encryptionKey ?? randomBytes(32);
    if (opts.signerPrivateKeyPem && opts.trustedPublicKeysById && opts.signerKeyId) {
      this.signerKeyId = opts.signerKeyId;
      this.signerPrivateKeyPem = opts.signerPrivateKeyPem;
      this.trustedPublicKeysById = { ...opts.trustedPublicKeysById };
    } else {
      const kp = generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      this.signerKeyId = opts.signerKeyId ?? 'mux-ephemeral-v1';
      this.signerPrivateKeyPem = kp.privateKey;
      this.trustedPublicKeysById = { [this.signerKeyId]: kp.publicKey };
    }
    this.liveAccessCheck = opts.liveAccessCheck ?? (() => true);
    this.liveBudgetCheck = opts.liveBudgetCheck ?? (({ requiredUsd }) => requiredUsd === 0);
    this.nowMs = opts.nowMs ?? Date.now;
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  registerCanary(canaryToken: string): void {
    if (canaryToken && canaryToken.trim()) this.registeredCanaries.add(canaryToken.trim());
  }

  recordSlotProcessPid(slotId: string, pid: number): void {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || !this.activeLeasesBySlot.has(slotId) ||
        this.slotChildPids.has(slotId)) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_INVALID_INPUT', 'Expected a unique active worker process.', 400);
    }
    this.slotChildPids.set(slotId, pid);
  }

  private requireQuiescent(slot: WorkerSlotRecord): void {
    const pid = this.slotChildPids.get(slot.slotId);
    if (!pid) return;
    try { process.kill(pid, 0); }
    catch (error: any) {
      if (error.code === 'ESRCH') { this.slotChildPids.delete(slot.slotId); return; }
    }
    throw new WorkerSlotMultiplexerError('MULTIPLEXER_SLOT_UNAVAILABLE', 'Wait for the registered worker to stop.', 409);
  }

  private assertSlotDirectories(slot: WorkerSlotRecord): void {
    for (const dir of [this.slotRootDir, dirname(slot.workspaceDir), slot.workspaceDir, slot.cacheDir, dirname(slot.logFile)]) {
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
        throw new WorkerSlotMultiplexerError('SLOT_CLEANUP_FAILED', 'Unsafe slot directory.', 500);
      }
    }
  }

  registerNode(input: {
    nodeId: string;
    displayName?: string;
    transport: CoordinatorNodeTransport;
    peerAuthenticated: boolean;
    publicKeyFingerprintSha256?: string | null;
    slotCount?: number;
  }): { node: MultiplexerWorkerNode; createdSlotIds: string[] } {
    const nodeId = input.nodeId.trim();
    if (!nodeId || !/^[a-zA-Z0-9._-]{1,64}$/.test(nodeId)) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_INVALID_INPUT', 'Invalid nodeId.', 400);
    }
    const existing = [...this.nodes.values()].find(node => node.nodeId.toLowerCase() === nodeId.toLowerCase());
    if (existing?.status === 'revoked') {
      throw new WorkerSlotMultiplexerError('NODE_REVOKED', 'Revoked nodes require a new pairing.', 403);
    }
    if (existing) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_INVALID_INPUT', 'Node already registered.', 409);
    }
    if (input.transport !== 'local_desktop') {
      if (!input.peerAuthenticated || !input.publicKeyFingerprintSha256 || !SHA256_HEX_RE.test(input.publicKeyFingerprintSha256)) {
        throw new WorkerSlotMultiplexerError(
          'UNAUTHENTICATED_PEER_REFUSED',
          `Non-local node "${nodeId}" requires peerAuthenticated=true and a 64-hex Ed25519 fingerprint.`,
          403,
        );
      }
    }
    const slotCount = input.slotCount ?? 1;
    if (!Number.isInteger(slotCount) || slotCount < 1 || slotCount > 32) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_INVALID_INPUT', 'slotCount must be integer 1..32.', 400);
    }
    const node: MultiplexerWorkerNode = {
      nodeId,
      displayName: input.displayName?.trim() || nodeId,
      transport: input.transport,
      peerAuthenticated: input.transport === 'local_desktop' ? true : input.peerAuthenticated,
      publicKeyFingerprintSha256: input.publicKeyFingerprintSha256 ?? null,
      status: 'paired',
      slotCount,
    };
    for (let i = 1; i <= slotCount; i++) {
      const base = join(this.slotRootDir, `${nodeId}_slot_${i}`);
      if (lstatSync(base, { throwIfNoEntry: false })) {
        throw new WorkerSlotMultiplexerError('SLOT_QUARANTINED', 'Refusing an existing slot directory from another runtime.', 409);
      }
    }
    this.assertPairing(node);
    this.coordinator.registerNode({ ...node, maxConcurrentUnits: slotCount, supportedTaskKinds: ['non_code'] });
    this.nodes.set(nodeId, node);

    const createdSlotIds: string[] = [];
    for (let i = 1; i <= slotCount; i++) {
      const slotId = `${nodeId}:slot-${i}`;
      if (this.slots.has(slotId)) continue;
      const base = join(this.slotRootDir, `${nodeId}_slot_${i}`);
      mkdirSync(base, { mode: 0o700 });
      const workspaceDir = join(base, 'workspace');
      const cacheDir = join(base, 'cache');
      const logsDir = join(base, 'logs');
      mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      const logFile = join(logsDir, 'slot.log');
      writeFileSync(logFile, '', 'utf8');
      this.slots.set(slotId, {
        slotId,
        nodeId,
        transport: input.transport,
        status: 'idle',
        workspaceDir,
        cacheDir,
        logFile,
        actorId: null,
        leaseEpoch: null,
        assignedAt: null,
        quarantineReason: null,
        cleanupCount: 0,
        quarantineCount: 0,
      });
      createdSlotIds.push(slotId);
    }
    return { node: structuredClone(node), createdSlotIds };
  }

  revokeNode(nodeId: string, reason = 'operator_revoked'): { fencedLeases: number } {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new WorkerSlotMultiplexerError('NODE_NOT_FOUND', `Unknown node "${nodeId}".`, 404);
    }
    node.status = 'revoked';
    node.revokedAt = this.nowIso();
    node.revokedReason = reason;

    let fencedCount = 0;
    for (const slot of this.slots.values()) {
      if (slot.nodeId !== nodeId) continue;
      const lease = this.activeLeasesBySlot.get(slot.slotId);
      if (lease) {
        this.fenceLease(lease, `node_revoked:${reason}`);
        const actor = this.actors.get(lease.actorId);
        if (actor && actor.state === 'running') {
          actor.state = 'queued';
          actor.currentSlotId = null;
          actor.currentNodeId = null;
          actor.enqueuedAtMs = this.nowMs();
        }
        slot.status = 'quarantined';
        slot.actorId = null;
        slot.leaseEpoch = null;
        slot.quarantineReason = `node_revoked:${reason}`;
        slot.quarantineCount += 1;
        fencedCount += 1;
      }
    }
    return { fencedLeases: fencedCount };
  }

  registerActor(input: {
    actorId: string;
    tenantId: string;
    projectId: string;
    baseRevision: string;
    policyDigest: string;
    localOnly: boolean;
    allowedTransports?: CoordinatorNodeTransport[];
    allowedNodeIds?: string[];
    threadCursor: string;
    pinnedContextDigest: string;
    requiredBudgetUsd?: number;
  }): MultiplexedActorRecord {
    const actorId = input.actorId.trim();
    if (!actorId) throw new WorkerSlotMultiplexerError('MULTIPLEXER_INVALID_INPUT', 'actorId is required.', 400);
    if (this.actors.has(actorId)) {
      throw new WorkerSlotMultiplexerError('ACTOR_INVALID_STATE', 'An existing actor cannot be replaced by registration.', 409);
    }
    if (!input.tenantId.trim() || !input.projectId.trim() || !input.baseRevision.trim() || !input.threadCursor.trim() ||
        !SHA256_HEX_RE.test(input.policyDigest) || !SHA256_HEX_RE.test(input.pinnedContextDigest) ||
        !Number.isFinite(input.requiredBudgetUsd ?? 0) || (input.requiredBudgetUsd ?? 0) < 0) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_INVALID_INPUT', 'Invalid actor scope, revision, context or budget.', 400);
    }
    const allowedTransports: CoordinatorNodeTransport[] = input.allowedTransports?.length
      ? [...new Set(input.allowedTransports)]
      : input.localOnly
        ? ['local_desktop']
        : ['local_desktop', 'direct_lan', 'wireguard_mesh'];
    if (input.localOnly && allowedTransports.some((t) => t !== 'local_desktop')) {
      throw new WorkerSlotMultiplexerError(
        'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
        'local_only actor cannot declare non-local transports.',
        403,
      );
    }
    const rec: MultiplexedActorRecord = {
      actorId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      baseRevision: input.baseRevision,
      policyDigest: input.policyDigest,
      localOnly: input.localOnly,
      allowedTransports,
      allowedNodeIds: [...new Set(input.allowedNodeIds ?? [])],
      state: 'queued',
      assignmentRevision: 1,
      leaseEpoch: 0,
      checkpointGeneration: 0,
      threadCursor: input.threadCursor,
      pinnedContextDigest: input.pinnedContextDigest,
      currentSlotId: null,
      currentNodeId: null,
      lastBundleId: null,
      pendingGate: null,
      unresolvedExternalAttempts: [],
      requiredBudgetUsd: input.requiredBudgetUsd ?? 0,
      enqueuedAtMs: this.nowMs(),
      totalWaitMs: 0,
      totalCheckpointMs: 0,
      migrationCount: 0,
      completedAt: null,
      completionDigestSha256: null,
    };
    // A restart must never turn an unfinished or already claimed checkpoint into a new job.
    const checkpoint = this.hibernation.store.loadLatestBundle(rec.tenantId, rec.projectId, actorId);
    if (checkpoint) {
      if (this.hibernation.store.isBundleConsumed(rec.tenantId, rec.projectId, actorId, checkpoint.bundleId)) {
        throw new ActorHibernationError('HIBERNATION_REPLAY_DETECTED', 'Checkpoint already claimed. Reconcile before new work.', 409);
      }
      const restored = inspectActorCheckpoint({ bundle: checkpoint, expectedActorId: actorId,
        expectedTenantId: rec.tenantId, expectedProjectId: rec.projectId, expectedBaseRevision: rec.baseRevision,
        expectedPolicyDigest: rec.policyDigest, trustedPublicKeysById: this.trustedPublicKeysById, encryptionKey: this.encryptionKey });
      if (checkpoint.localOnly !== rec.localOnly || checkpoint.pinnedContextDigest !== rec.pinnedContextDigest ||
          restored.metadata.requiredBudgetUsd !== rec.requiredBudgetUsd) {
        throw new ActorHibernationError('HIBERNATION_STALE_INPUT', 'Checkpoint locality, context or budget changed.', 409);
      }
      rec.state = restored.pendingGate ? 'hibernated_waiting_gate' : 'hibernated_preempted';
      rec.pendingGate = restored.pendingGate;
      rec.unresolvedExternalAttempts = restored.unresolvedExternalAttempts;
      rec.checkpointGeneration = checkpoint.checkpointGeneration;
      rec.lastBundleId = checkpoint.bundleId;
      rec.threadCursor = checkpoint.threadCursor;
      rec.leaseEpoch = checkpoint.sourceLeaseEpoch;
      rec.assignmentRevision = checkpoint.assignmentRevision;
      this.previousSlots.set(actorId, { nodeId: String(restored.metadata.suspendedFromNode),
        slotId: String(restored.metadata.suspendedFromSlot) });
    }
    this.actors.set(actorId, rec);
    return structuredClone(rec);
  }

  private assertPairing(node: MultiplexerWorkerNode, projectId?: string): void {
    if (node.transport === 'local_desktop' || !this.pairedRegistry) return;
    const registry = this.pairedRegistry();
    const peer = registry?.getNode(node.nodeId);
    if (!peer || peer.status !== 'paired' || peer.transport !== node.transport ||
        peer.keyFingerprintSha256 !== node.publicKeyFingerprintSha256) {
      throw new WorkerSlotMultiplexerError(peer?.status === 'revoked' ? 'NODE_REVOKED' : 'UNAUTHENTICATED_PEER_REFUSED',
        'A current, matching machine pairing is required.', 403);
    }
    if (projectId !== undefined) {
      const policy = registry?.getProjectOffloadPolicy(projectId);
      if (peer.heartbeatFreshness !== 'reported' || !policy?.remoteOffloadApproved || policy.localOnly ||
          policy.approvedNodeId !== peer.nodeId || policy.approvedEpoch !== peer.nodeEpoch ||
          policy.approvedKey !== peer.keyFingerprintSha256) {
        throw new WorkerSlotMultiplexerError('ACCESS_REVOKED', 'Fresh heartbeat and current project approval required.', 403);
      }
    }
  }

  private assertNodeEligibleForActor(actor: MultiplexedActorRecord, node: MultiplexerWorkerNode): void {
    if (node.status === 'revoked') {
      throw new WorkerSlotMultiplexerError('NODE_REVOKED', `Node "${node.nodeId}" is revoked.`, 403);
    }
    if (node.status !== 'paired') {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_SLOT_UNAVAILABLE', `Node "${node.nodeId}" is ${node.status}.`, 409);
    }
    if (node.transport !== 'local_desktop' && !node.peerAuthenticated) {
      throw new WorkerSlotMultiplexerError('UNAUTHENTICATED_PEER_REFUSED', `Node "${node.nodeId}" is not peer-authenticated.`, 403);
    }
    if (actor.localOnly && node.transport !== 'local_desktop') {
      throw new WorkerSlotMultiplexerError(
        'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
        `local_only actor "${actor.actorId}" refused non-local node "${node.nodeId}" (${node.transport}).`,
        403,
      );
    }
    this.assertPairing(node, actor.projectId);
    if (!actor.allowedTransports.includes(node.transport)) {
      throw new WorkerSlotMultiplexerError(
        'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
        `Transport "${node.transport}" is not eligible for actor "${actor.actorId}".`,
        403,
      );
    }
    if (actor.allowedNodeIds.length > 0 && !actor.allowedNodeIds.includes(node.nodeId)) {
      throw new WorkerSlotMultiplexerError(
        'MULTIPLEXER_SLOT_UNAVAILABLE',
        `Node "${node.nodeId}" is not in actor "${actor.actorId}" allowedNodeIds.`,
        403,
      );
    }
  }

  private pickIdleSlotForActor(actor: MultiplexedActorRecord, preferredNodeId?: string, excludeNodeId?: string): WorkerSlotRecord {
    if (this.activeLeasesBySlot.size + this.reservedWakeSlots.size >= this.maxActiveSlots) {
      throw new WorkerSlotMultiplexerError(
        'MULTIPLEXER_SLOT_UNAVAILABLE',
        `Active slot ceiling (${this.maxActiveSlots}) reached; hibernate or complete an active actor first.`,
        409,
      );
    }

    if (preferredNodeId && preferredNodeId === excludeNodeId) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_SLOT_UNAVAILABLE', 'Previous node was excluded.', 409);
    }
    if (preferredNodeId) {
      const node = this.nodes.get(preferredNodeId);
      if (!node) throw new WorkerSlotMultiplexerError('NODE_NOT_FOUND', `Unknown node "${preferredNodeId}".`, 404);
      this.assertNodeEligibleForActor(actor, node);
      for (const slot of this.slots.values()) {
        if (slot.nodeId === preferredNodeId && slot.status === 'idle') return slot;
      }
      const anyQuarantined = [...this.slots.values()].some((s) => s.nodeId === preferredNodeId && s.status === 'quarantined');
      if (anyQuarantined) {
        throw new WorkerSlotMultiplexerError('SLOT_QUARANTINED', `Slots on node "${preferredNodeId}" are quarantined.`, 409);
      }
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_SLOT_UNAVAILABLE', `No idle slot on node "${preferredNodeId}".`, 409);
    }

    const candidates: WorkerSlotRecord[] = [];
    for (const slot of this.slots.values()) {
      if (slot.status !== 'idle') continue;
      if (excludeNodeId && slot.nodeId === excludeNodeId) continue;
      const node = this.nodes.get(slot.nodeId);
      if (!node) continue;
      try {
        this.assertNodeEligibleForActor(actor, node);
        candidates.push(slot);
      } catch {
        // ineligible node
      }
    }
    if (candidates.length === 0) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_SLOT_UNAVAILABLE', `No eligible idle slot for actor "${actor.actorId}".`, 409);
    }
    return candidates[0]!;
  }

  private assertLiveExecutionEligibility(actor: MultiplexedActorRecord): void {
    if (!this.liveAccessCheck({ tenantId: actor.tenantId, projectId: actor.projectId, actorId: actor.actorId })) {
      throw new WorkerSlotMultiplexerError('ACCESS_REVOKED', `Live access revoked for actor "${actor.actorId}".`, 403);
    }
    if (actor.pendingGate) {
      throw new WorkerSlotMultiplexerError(
        'PENDING_GATE_REQUIRED',
        `Actor "${actor.actorId}" remains blocked on pending ${actor.pendingGate.kind} gate "${actor.pendingGate.gateId}".`,
        409,
      );
    }
    if (actor.unresolvedExternalAttempts.length > 0) {
      throw new WorkerSlotMultiplexerError(
        'RECONCILIATION_REQUIRED',
        `Actor "${actor.actorId}" has ${actor.unresolvedExternalAttempts.length} unresolved external attempt(s); reconcile before executing.`,
        409,
      );
    }
    if (!this.liveBudgetCheck({ tenantId: actor.tenantId, projectId: actor.projectId, actorId: actor.actorId, requiredUsd: actor.requiredBudgetUsd })) {
      throw new WorkerSlotMultiplexerError('BUDGET_EXCEEDED', `Budget exhausted for actor "${actor.actorId}".`, 429);
    }
  }

  private allocateLease(actor: MultiplexedActorRecord, slot: WorkerSlotRecord, commitWake?: () => void): ActiveSlotLease {
    if (this.activeLeasesByActor.has(actor.actorId)) {
      throw new WorkerSlotMultiplexerError('HIBERNATION_ALREADY_CLAIMED', `Actor "${actor.actorId}" already holds an active lease.`, 409);
    }
    if (this.activeLeasesBySlot.size >= this.maxActiveSlots) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_SLOT_UNAVAILABLE', `Slot ceiling (${this.maxActiveSlots}) reached.`, 409);
    }
    // One coordinator reservation per execution. Consume a checkpoint only after dispatch succeeds.
    const scope = (value: string) => createHash('sha256').update(value).digest('hex');
    const unitId = randomUUID();
    const identity = { unitId, tenantId: scope(actor.tenantId), projectId: scope(actor.projectId) };
    this.coordinator.enqueueItem({ ...identity, coordinatorThreadId: scope(actor.actorId), title: 'Actor execution',
      taskKind: 'non_code', priority: 0, localOnly: actor.localOnly, approvedNodeIds: [slot.nodeId], now: this.nowIso() });
    const reservation = this.coordinator.dispatchAvailable(this.nowIso()).find(record => record.unitId === unitId);
    if (!reservation) {
      this.coordinator.cancelReservation({ ...identity, assignmentEpoch: 0 });
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_SLOT_UNAVAILABLE', 'Coordinator refused dispatch.', 409);
    }
    try { commitWake?.(); }
    catch (error) {
      this.coordinator.cancelReservation({ ...identity, assignmentEpoch: reservation.assignmentEpoch });
      throw error;
    }
    this.reservations.set(actor.actorId, { ...identity, ...reservation });
    actor.leaseEpoch += 1;
    actor.assignmentRevision += 1;
    actor.state = 'running';
    actor.currentSlotId = slot.slotId;
    actor.currentNodeId = slot.nodeId;
    actor.totalWaitMs += Math.max(0, this.nowMs() - actor.enqueuedAtMs);

    const lease: ActiveSlotLease = {
      slotId: slot.slotId,
      nodeId: slot.nodeId,
      actorId: actor.actorId,
      leaseEpoch: actor.leaseEpoch,
      leaseToken: `sltl_${reservation.leaseToken}`,
      workspaceDir: slot.workspaceDir,
      cacheDir: slot.cacheDir,
      logFile: slot.logFile,
      startedAt: this.nowIso(),
    };
    slot.status = 'busy';
    slot.actorId = actor.actorId;
    slot.leaseEpoch = lease.leaseEpoch;
    slot.assignedAt = lease.startedAt;

    this.activeLeasesByActor.set(actor.actorId, lease);
    this.activeLeasesBySlot.set(slot.slotId, lease);
    if (this.activeLeasesBySlot.size > this.peakSimultaneousLeases) {
      this.peakSimultaneousLeases = this.activeLeasesBySlot.size;
    }
    return structuredClone(lease);
  }

  private fenceLease(lease: ActiveSlotLease, reason: string, digest?: string): void {
    const reservation = this.reservations.get(lease.actorId)!;
    if (digest !== undefined) {
      this.coordinator.submitAttemptResult({ ...reservation, outcome: 'completed', resultDigestSha256: digest, now: this.nowIso() });
    } else {
      this.coordinator.cancelReservation(reservation);
    }
    this.reservations.delete(lease.actorId);
    this.activeLeasesByActor.delete(lease.actorId);
    this.activeLeasesBySlot.delete(lease.slotId);
    this.previousSlots.set(lease.actorId, { nodeId: lease.nodeId, slotId: lease.slotId });
    this.fencedLeases.push({
      slotId: lease.slotId,
      nodeId: lease.nodeId,
      actorId: lease.actorId,
      leaseEpoch: lease.leaseEpoch,
      leaseToken: '[revoked]',
      fencedAt: this.nowIso(),
      reason,
    });
  }

  private assertActiveLeaseValid(actorId: string, leaseEpoch: number, leaseToken: string): ActiveSlotLease {
    const active = this.activeLeasesByActor.get(actorId);
    if (!active || active.leaseEpoch !== leaseEpoch || !safeEqual(active.leaseToken, leaseToken)) {
      throw new WorkerSlotMultiplexerError(
        'WORK_UNIT_FENCED',
        `Stale or revoked lease for actor "${actorId}" (epoch=${leaseEpoch}).`,
        409,
      );
    }
    return active;
  }

  /**
   * Zeroizes workspace, cache, slot log, and any recorded process on `slot`, then runs a
   * strict residual & canary check. On ANY failure or leftover artifact, QUARANTINES the slot!
   */
  private scrubAndVerifySlot(slot: WorkerSlotRecord, faultInject?: SuspendFaultInjection): void {
    // The executor must confirm exit. A failed signal or pending exit is never proof of cleanup.
    if (faultInject === 'cleanup_failure') {
      slot.status = 'quarantined';
      slot.actorId = null;
      slot.leaseEpoch = null;
      slot.quarantineReason = 'Simulated slot cleanup failure — workspace zeroization incomplete';
      slot.quarantineCount += 1;
      this.cleanupFailures += 1;
      throw new WorkerSlotMultiplexerError('SLOT_CLEANUP_FAILED', slot.quarantineReason, 500);
    }

    try {
      this.requireQuiescent(slot);
      this.assertSlotDirectories(slot);
      for (const dir of [slot.workspaceDir, slot.cacheDir, dirname(slot.logFile)]) {
        if (existsSync(dir)) {
          for (const entry of readdirSync(dir)) {
            rmSync(join(dir, entry), { recursive: true, force: true });
          }
        } else {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
      }
      writeFileSync(slot.logFile, '', { flag: 'wx', mode: 0o600 });

      // Verify zero residual files or canary strings in workspace, cache, and log file!
      const wsResidual = scanDirForResidualOrCanaries(slot.workspaceDir, this.registeredCanaries);
      const cacheResidual = scanDirForResidualOrCanaries(slot.cacheDir, this.registeredCanaries);
      const logContent = existsSync(slot.logFile) ? readFileSync(slot.logFile, 'utf8') : '';
      let logResidual: string | null = logContent.length > 0 ? 'non-empty slot log' : null;
      if (!logResidual) {
        for (const c of this.registeredCanaries) {
          if (logContent.includes(c)) {
            logResidual = `canary "${c}" in slot.log`;
            break;
          }
        }
      }
      const problem = wsResidual || cacheResidual || logResidual;
      if (problem) {
        throw new Error(`Post-scrub verification failed: ${problem}`);
      }
      slot.status = 'idle';
      slot.actorId = null;
      slot.leaseEpoch = null;
      slot.assignedAt = null;
      slot.cleanupCount += 1;
    } catch (err) {
      slot.status = 'quarantined';
      slot.actorId = null;
      slot.leaseEpoch = null;
      slot.quarantineReason = err instanceof Error ? err.message : String(err);
      slot.quarantineCount += 1;
      this.cleanupFailures += 1;
      throw new WorkerSlotMultiplexerError('SLOT_CLEANUP_FAILED', slot.quarantineReason, 500);
    }
  }

  /**
   * Starts a queued actor on an eligible idle slot.
   */
  startActor(actorId: string, opts?: { preferredNodeId?: string }): ActiveSlotLease {
    const actor = this.actors.get(actorId);
    if (!actor) throw new WorkerSlotMultiplexerError('ACTOR_NOT_FOUND', `Unknown actor "${actorId}".`, 404);
    if (actor.state !== 'queued') {
      throw new WorkerSlotMultiplexerError('ACTOR_INVALID_STATE', `Actor "${actorId}" is "${actor.state}", not queued.`, 409);
    }
    this.assertLiveExecutionEligibility(actor);
    const slot = this.pickIdleSlotForActor(actor, opts?.preferredNodeId);
    return this.allocateLease(actor, slot);
  }

  /**
   * Suspends/hibernates a running actor following the strict barrier:
   *   quiesce -> preserve unresolved attempts -> durable verified checkpoint -> fence old lease
   *   -> scrub/zeroize & canary-scan slot (quarantine on failure) -> release slot.
   */
  suspendActorOnSlot(input: {
    actorId: string;
    leaseEpoch: number;
    leaseToken: string;
    reason: 'waiting_gate' | 'preempted';
    threadCursor: string;
    pinnedContextDigest?: string;
    deletions?: readonly string[];
    writeArtifacts?: readonly { relPath: string; content: string }[];
    pendingGate?: HibernationPendingGate | null;
    unresolvedExternalAttempts?: readonly HibernationUnresolvedExternalAttempt[];
    metadata?: Record<string, unknown>;
    faultInject?: SuspendFaultInjection;
  }): { bundle: ActorHibernationBundleEnvelope; slotStatusAfter: WorkerSlotStatus; checkpointMs: number } {
    const actor = this.actors.get(input.actorId);
    if (!actor) throw new WorkerSlotMultiplexerError('ACTOR_NOT_FOUND', `Unknown actor "${input.actorId}".`, 404);
    const lease = this.assertActiveLeaseValid(input.actorId, input.leaseEpoch, input.leaseToken);
    const slot = this.slots.get(lease.slotId)!;

    // 1. Quiesce slot writes
    if (input.reason === 'waiting_gate' && !input.pendingGate) {
      throw new WorkerSlotMultiplexerError('PENDING_GATE_REQUIRED', 'Suspending for approval requires the original gate.', 409);
    }
    this.requireQuiescent(slot);
    this.assertSlotDirectories(slot);
    const prevSlotStatus = slot.status;
    slot.status = 'quiescing';
    const t0 = this.nowMs();

    try {
      if (input.faultInject === 'pre_checkpoint_crash') {
        slot.status = prevSlotStatus;
        throw new Error('INJECTED_PRE_CHECKPOINT_CRASH');
      }

      // 2. Preserve unresolved attempts & pending gate, then durably write & verify signed encrypted bundle
      const nextGen = Math.max(
        actor.checkpointGeneration,
        this.hibernation.store.getHighestGeneration(actor.tenantId, actor.projectId, actor.actorId),
      ) + 1;
      const destPolicy: DestinationEligibilityPolicy = {
        allowedTransports: [...actor.allowedTransports],
        allowedNodeIds: [...actor.allowedNodeIds],
        requiredPolicyDigest: actor.policyDigest,
      };
      const storeFault =
        input.faultInject === 'mid_write_crash' || input.faultInject === 'enospc' ? input.faultInject : undefined;

      const saved = this.hibernation.hibernateActor({
        tenantId: actor.tenantId,
        projectId: actor.projectId,
        actorId: actor.actorId,
        checkpointGeneration: nextGen,
        baseRevision: actor.baseRevision,
        sourceLeaseEpoch: lease.leaseEpoch,
        assignmentRevision: actor.assignmentRevision,
        policyDigest: actor.policyDigest,
        localOnly: actor.localOnly,
        destinationEligibility: destPolicy,
        threadCursor: input.threadCursor,
        pinnedContextDigest: input.pinnedContextDigest ?? actor.pinnedContextDigest,
        workspaceDir: slot.workspaceDir,
        writeArtifacts: input.writeArtifacts,
        deletions: input.deletions,
        pendingGate: input.pendingGate ?? actor.pendingGate,
        unresolvedExternalAttempts: input.unresolvedExternalAttempts ?? actor.unresolvedExternalAttempts,
        metadata: {
          ...(input.metadata ?? {}),
          requiredBudgetUsd: actor.requiredBudgetUsd,
          suspendedFromNode: slot.nodeId,
          suspendedFromSlot: slot.slotId,
        },
        encryptionKey: this.encryptionKey,
        signerKeyId: this.signerKeyId,
        signerPrivateKeyPem: this.signerPrivateKeyPem,
        trustedPublicKeysById: this.trustedPublicKeysById,
        nowMs: this.nowMs(),
        faultInject: storeFault,
      });

      if (input.faultInject === 'post_checkpoint_pre_fence_crash') {
        // Crash AFTER durable checkpoint BEFORE fencing old lease -> fence immediately on recovery!
        this.fenceLease(lease, 'recovery_post_checkpoint_crash');
        actor.checkpointGeneration = saved.bundle.checkpointGeneration;
        actor.lastBundleId = saved.bundle.bundleId;
        actor.threadCursor = input.threadCursor;
        actor.pinnedContextDigest = saved.bundle.pinnedContextDigest;
        actor.pendingGate = input.pendingGate ?? actor.pendingGate;
        actor.unresolvedExternalAttempts = [...(input.unresolvedExternalAttempts ?? actor.unresolvedExternalAttempts)];
        actor.state = input.reason === 'waiting_gate' ? 'hibernated_waiting_gate' : 'hibernated_preempted';
        actor.currentSlotId = null;
        actor.currentNodeId = null;
        slot.status = 'quarantined';
        slot.actorId = null;
        slot.leaseEpoch = null;
        slot.quarantineReason = 'Crash after durable checkpoint before slot cleanup';
        slot.quarantineCount += 1;
        throw new Error('INJECTED_POST_CHECKPOINT_PRE_FENCE_CRASH');
      }

      // 3. Fence old lease BEFORE scrubbing & releasing slot
      this.fenceLease(lease, `hibernated:${input.reason}`);
      const checkpointMs = Math.max(1, this.nowMs() - t0);
      actor.totalCheckpointMs += checkpointMs;
      actor.checkpointGeneration = saved.bundle.checkpointGeneration;
      actor.lastBundleId = saved.bundle.bundleId;
      actor.threadCursor = input.threadCursor;
      if (input.pinnedContextDigest) actor.pinnedContextDigest = input.pinnedContextDigest;
      actor.pendingGate = input.pendingGate !== undefined ? input.pendingGate : actor.pendingGate;
      if (actor.pendingGate) {
        this.actorClearedGateIds.get(actor.actorId)?.delete(actor.pendingGate.gateId);
      }
      if (input.unresolvedExternalAttempts !== undefined) {
        actor.unresolvedExternalAttempts = [...input.unresolvedExternalAttempts];
        const reconciled = this.actorReconciledAttemptIds.get(actor.actorId);
        if (reconciled) {
          for (const u of actor.unresolvedExternalAttempts) reconciled.delete(u.attemptId);
        }
      }
      actor.state = input.reason === 'waiting_gate' ? 'hibernated_waiting_gate' : 'hibernated_preempted';
      actor.currentSlotId = null;
      actor.currentNodeId = null;
      actor.enqueuedAtMs = this.nowMs();

      if (input.faultInject === 'post_fence_pre_cleanup_crash') {
        slot.status = 'quarantined';
        slot.actorId = null;
        slot.leaseEpoch = null;
        slot.quarantineReason = 'Crash after lease fence before slot zeroization';
        slot.quarantineCount += 1;
        throw new Error('INJECTED_POST_FENCE_PRE_CLEANUP_CRASH');
      }

      // 4. Zeroize/scrub slot + canary check (quarantines slot if cleanup fails!)
      this.scrubAndVerifySlot(slot, input.faultInject);
      return { bundle: saved.bundle, slotStatusAfter: slot.status, checkpointMs };
    } catch (err) {
      if (slot.status === 'quiescing') {
        slot.status = prevSlotStatus;
      }
      throw err;
    }
  }

  /**
   * Clears a pending human approval/clarification gate on a hibernated actor so it becomes eligible to wake.
   */
  clearActorGate(actorId: string, gateId: string): MultiplexedActorRecord {
    const actor = this.actors.get(actorId);
    if (!actor) throw new WorkerSlotMultiplexerError('ACTOR_NOT_FOUND', `Unknown actor "${actorId}".`, 404);
    if (!actor.pendingGate || actor.pendingGate.gateId !== gateId) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_INVALID_INPUT', `Pending gate "${gateId}" not found on actor "${actorId}".`, 404);
    }
    let cleared = this.actorClearedGateIds.get(actorId);
    if (!cleared) {
      cleared = new Set();
      this.actorClearedGateIds.set(actorId, cleared);
    }
    cleared.add(gateId);
    actor.pendingGate = null;
    actor.enqueuedAtMs = this.nowMs();
    return structuredClone(actor);
  }

  /**
   * Marks unresolved external attempts reconciled for an actor after operator verification.
   */
  reconcileActorExternalAttempts(actorId: string): MultiplexedActorRecord {
    const actor = this.actors.get(actorId);
    if (!actor) throw new WorkerSlotMultiplexerError('ACTOR_NOT_FOUND', `Unknown actor "${actorId}".`, 404);
    let reconciled = this.actorReconciledAttemptIds.get(actorId);
    if (!reconciled) {
      reconciled = new Set();
      this.actorReconciledAttemptIds.set(actorId, reconciled);
    }
    for (const attempt of actor.unresolvedExternalAttempts) {
      reconciled.add(attempt.attemptId);
    }
    actor.unresolvedExternalAttempts = [];
    actor.enqueuedAtMs = this.nowMs();
    return structuredClone(actor);
  }

  /**
   * Operator-only explicit release of a quarantined slot after verifying zero residual files/canaries.
   */
  releaseQuarantinedSlot(slotId: string): WorkerSlotRecord {
    const slot = this.slots.get(slotId);
    if (!slot) throw new WorkerSlotMultiplexerError('MULTIPLEXER_SLOT_UNAVAILABLE', `Unknown slot "${slotId}".`, 404);
    if (slot.status !== 'quarantined' || this.activeLeasesBySlot.has(slotId) || this.reservedWakeSlots.has(slotId)) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_SLOT_UNAVAILABLE', 'Only quarantined, unowned slots may be released.', 409);
    }
    this.scrubAndVerifySlot(slot);
    slot.quarantineReason = null;
    return structuredClone(slot);
  }

  /**
   * Atomically claims and resumes a hibernated actor on an eligible idle slot (optionally on a
   * different worker node). Concurrent calls race on an atomic per-actor claim + generation CAS so
   * two owners can NEVER execute simultaneously!
   */
  async resumeHibernatedActor(input: {
    actorId: string;
    expectedCheckpointGeneration?: number;
    preferredNodeId?: string;
    excludePreviousNode?: boolean;
    /** Optional artificial async yield inside CAS lock to exercise simultaneous wake races deterministically. */
    simulateRaceDelayMs?: number;
  }): Promise<{ lease: ActiveSlotLease; restored: RestoredActorHibernationResult; hop: MigrationHopEvent }> {
    const actor = this.actors.get(input.actorId);
    if (!actor) throw new WorkerSlotMultiplexerError('ACTOR_NOT_FOUND', `Unknown actor "${input.actorId}".`, 404);

    // Atomic single-winner claim guard BEFORE any async yield!
    if (this.inFlightResumeClaims.has(input.actorId) || this.activeLeasesByActor.has(input.actorId)) {
      throw new WorkerSlotMultiplexerError(
        'HIBERNATION_ALREADY_CLAIMED',
        `Actor "${input.actorId}" resume is already in flight or active on another slot.`,
        409,
      );
    }
    if (actor.state !== 'hibernated_waiting_gate' && actor.state !== 'hibernated_preempted') {
      throw new WorkerSlotMultiplexerError(
        'ACTOR_INVALID_STATE',
        `Actor "${input.actorId}" is "${actor.state}", not hibernated.`,
        409,
      );
    }
    if (
      typeof input.expectedCheckpointGeneration === 'number' &&
      input.expectedCheckpointGeneration !== actor.checkpointGeneration
    ) {
      throw new WorkerSlotMultiplexerError(
        'HIBERNATION_ALREADY_CLAIMED',
        `Generation CAS mismatch: expected ${input.expectedCheckpointGeneration}, live is ${actor.checkpointGeneration}.`,
        409,
      );
    }

    this.inFlightResumeClaims.add(input.actorId);
    try {
      // Live re-evaluation of access, pending gates, unresolved external attempts, and budget BEFORE releasing work!
      this.assertLiveExecutionEligibility(actor);

      const latest = this.hibernation.store.loadLatestBundle(actor.tenantId, actor.projectId, actor.actorId);
      if (!latest) {
        throw new ActorHibernationError('HIBERNATION_NOT_FOUND', `No checkpoint on disk for "${actor.actorId}".`, 404);
      }

      const source = this.previousSlots.get(actor.actorId);
      const prevNode = input.excludePreviousNode ? source?.nodeId : undefined;
      const prevSlotId = source?.slotId ?? 'unknown-slot';
      const prevNodeId = source?.nodeId ?? 'unknown-node';

      const targetSlot = this.pickIdleSlotForActor(actor, input.preferredNodeId, prevNode);
      const targetNode = this.nodes.get(targetSlot.nodeId)!;
      this.assertNodeEligibleForActor(actor, targetNode);

      // Reserve slot immediately so concurrent resumes for OTHER actors cannot collide on targetSlot
      this.reservedWakeSlots.add(targetSlot.slotId);
      targetSlot.status = 'quiescing';

      try {
        if (input.simulateRaceDelayMs && input.simulateRaceDelayMs > 0) {
          await new Promise((r) => setTimeout(r, input.simulateRaceDelayMs));
        }

        // Re-verify live node & access after async boundary
        this.assertLiveExecutionEligibility(actor);
        this.assertNodeEligibleForActor(actor, targetNode);

        // Clean restore + strict byte & per-row verification on target slot workspace
        if (latest.bundleId !== actor.lastBundleId || latest.checkpointGeneration !== actor.checkpointGeneration ||
            latest.sourceLeaseEpoch !== actor.leaseEpoch || latest.assignmentRevision !== actor.assignmentRevision ||
            latest.pinnedContextDigest !== actor.pinnedContextDigest || latest.threadCursor !== actor.threadCursor) {
          throw new ActorHibernationError('HIBERNATION_STALE_INPUT', 'Checkpoint differs from the current suspended assignment.', 409);
        }
        const restored = this.hibernation.resumeActor({
          consumeReplayToken: false,
          bundle: latest,
          targetWorkspaceDir: targetSlot.workspaceDir,
          expectedTenantId: actor.tenantId,
          expectedProjectId: actor.projectId,
          expectedActorId: actor.actorId,
          expectedBaseRevision: actor.baseRevision,
          expectedPolicyDigest: actor.policyDigest,
          destinationNodeId: targetNode.nodeId,
          destinationTransport: targetNode.transport,
          trustedPublicKeysById: this.trustedPublicKeysById,
          encryptionKey: this.encryptionKey,
        });

        // Cross-check decrypted bundle's pending gate & unresolved attempts against explicit coordinator clearances
        if (restored.pendingGate) {
          const cleared = this.actorClearedGateIds.get(actor.actorId);
          if (!cleared || !cleared.has(restored.pendingGate.gateId)) {
            throw new WorkerSlotMultiplexerError(
              'PENDING_GATE_REQUIRED',
              `Restored bundle carries uncleared ${restored.pendingGate.kind} gate "${restored.pendingGate.gateId}".`,
              409,
            );
          }
        }
        if (restored.unresolvedExternalAttempts.length > 0) {
          const reconciled = this.actorReconciledAttemptIds.get(actor.actorId);
          const stillUnreconciled = restored.unresolvedExternalAttempts.filter(
            (u) => !reconciled || !reconciled.has(u.attemptId),
          );
          if (stillUnreconciled.length > 0) {
            throw new WorkerSlotMultiplexerError(
              'RECONCILIATION_REQUIRED',
              `Restored bundle carries ${stillUnreconciled.length} unreconciled external attempt(s).`,
              409,
            );
          }
        }

        // Double-check exact restored integrity right before granting lease
        verifyRestoredWorkspaceIntegrity(targetSlot.workspaceDir, restored.manifest, restored.deletions);

        const lease = this.allocateLease(actor, targetSlot, () =>
          this.hibernation.store.markBundleConsumed(actor.tenantId, actor.projectId, actor.actorId,
            restored.bundleId, restored.checkpointGeneration));
        actor.migrationCount += 1;

        const hop: MigrationHopEvent = {
          eventId: `hop_${randomUUID().slice(0, 12)}`,
          actorId: actor.actorId,
          fromSlotId: prevSlotId,
          fromNodeId: prevNodeId,
          toSlotId: targetSlot.slotId,
          toNodeId: targetNode.nodeId,
          checkpointGeneration: restored.checkpointGeneration,
          bundleId: restored.bundleId,
          verifiedFiles: restored.restoredFileCount,
          verifiedBytes: restored.verifiedByteCount,
          verifiedRows: restored.verifiedRowCount,
          at: this.nowIso(),
        };
        this.recentMigrations.push(hop);
        if (this.recentMigrations.length > 100) this.recentMigrations.shift();

        return { lease, restored, hop };
      } catch (err) {
        // On failed restore, scrub/reset slot safely so no partial files leak
        if (targetSlot.status === 'quiescing') {
          try {
            this.scrubAndVerifySlot(targetSlot);
          } catch {
            // already quarantined
          }
        }
        throw err;
      } finally {
        this.reservedWakeSlots.delete(targetSlot.slotId);
      }
    } finally {
      this.inFlightResumeClaims.delete(input.actorId);
    }
  }

  /**
   * Completes an active actor on its current slot, rejecting stale/fenced leases (`409 WORK_UNIT_FENCED`),
   * scrubbing & canary-verifying the slot before releasing it.
   */
  completeActorOnSlot(input: {
    actorId: string;
    leaseEpoch: number;
    leaseToken: string;
    resultDigestSha256: string;
    faultInject?: SuspendFaultInjection;
  }): { actor: MultiplexedActorRecord; slotStatusAfter: WorkerSlotStatus } {
    const actor = this.actors.get(input.actorId);
    if (!actor) throw new WorkerSlotMultiplexerError('ACTOR_NOT_FOUND', `Unknown actor "${input.actorId}".`, 404);
    const lease = this.assertActiveLeaseValid(input.actorId, input.leaseEpoch, input.leaseToken);
    const slot = this.slots.get(lease.slotId)!;

    this.assertLiveExecutionEligibility(actor);
    this.assertNodeEligibleForActor(actor, this.nodes.get(lease.nodeId)!);
    if (!SHA256_HEX_RE.test(input.resultDigestSha256)) {
      throw new WorkerSlotMultiplexerError('MULTIPLEXER_INVALID_INPUT', 'A valid result digest is required.', 400);
    }
    this.requireQuiescent(slot);
    this.fenceLease(lease, 'completed', input.resultDigestSha256);
    actor.state = 'completed';
    actor.currentSlotId = null;
    actor.currentNodeId = null;
    actor.completedAt = this.nowIso();
    actor.completionDigestSha256 = input.resultDigestSha256;

    this.scrubAndVerifySlot(slot, input.faultInject);
    return { actor: structuredClone(actor), slotStatusAfter: slot.status };
  }

  getActiveLease(actorId: string): ActiveSlotLease | null {
    const l = this.activeLeasesByActor.get(actorId);
    return l ? structuredClone(l) : null;
  }

  getSlot(slotId: string): WorkerSlotRecord | null {
    const s = this.slots.get(slotId);
    return s ? structuredClone(s) : null;
  }

  /**
   * Public read-only snapshot stripping ALL secret `leaseToken`s, encryption keys, and host paths.
   */
  getPublicSnapshot(): PublicMultiplexerSnapshot {
    const actors = [...this.actors.values()].map((a) => structuredClone(a));
    const slots = [...this.slots.values()].map((s) => ({
      slotId: s.slotId,
      nodeId: s.nodeId,
      transport: s.transport,
      status: s.status,
      actorId: s.actorId,
      leaseEpoch: s.leaseEpoch,
      assignedAt: s.assignedAt,
      quarantineReason: s.quarantineReason,
      cleanupCount: s.cleanupCount,
      quarantineCount: s.quarantineCount,
    }));
    const runningActors = actors.filter((a) => a.state === 'running').length;
    const hibernatedActors = actors.filter(
      (a) => a.state === 'hibernated_waiting_gate' || a.state === 'hibernated_preempted',
    ).length;
    const queuedActors = actors.filter((a) => a.state === 'queued').length;
    const completedActors = actors.filter((a) => a.state === 'completed').length;
    const totalWaitMs = actors.reduce((acc, a) => acc + a.totalWaitMs, 0);
    const totalCheckpointMs = actors.reduce((acc, a) => acc + a.totalCheckpointMs, 0);

    return {
      schemaVersion: WORKER_SLOT_MULTIPLEXER_SCHEMA_VERSION,
      replayKind: 'live_measured_multiplexer',
      capacitySharingOnly: true,
      evaluatedAt: this.nowIso(),
      maxActiveSlots: this.maxActiveSlots,
      activeLeaseCount: this.activeLeasesBySlot.size,
      peakSimultaneousLeases: this.peakSimultaneousLeases,
      totalActors: actors.length,
      runningActors,
      hibernatedActors,
      queuedActors,
      completedActors,
      actorToSlotRatio: Number((actors.length / Math.max(1, this.maxActiveSlots)).toFixed(2)),
      cleanupFailures: this.cleanupFailures,
      quarantinedSlotCount: slots.filter((s) => s.status === 'quarantined').length,
      fencedLeaseCount: this.fencedLeases.length,
      totalWaitMs,
      totalCheckpointMs,
      nodes: [...this.nodes.values()].map((n) => structuredClone(n)),
      slots,
      actors,
      recentMigrations: this.recentMigrations.map((h) => structuredClone(h)),
    };
  }
}
