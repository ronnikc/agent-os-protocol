// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 / Sprint 54.0.1 (`P22`) — Multi-Machine Coordinator Priority Queue & Load Balancer.
 *
 * Extends Coordinator / Root Threads to steer prioritized queues across multiple paired
 * machines (`local_desktop`, `direct_lan`, `wireguard_mesh`, `remote_gpu_node`, `hosted_relay`)
 * for code, verification, batch render, and non-code workloads while upholding strict invariants:
 *
 * 1. Unauthenticated or revoked LAN/WireGuard/remote peers fail closed
 *    (`403 UNAUTHENTICATED_PEER_REFUSED`, `403 NODE_REVOKED`).
 * 2. `local_only: true` Projects execute exclusively on `local_desktop` — never on remote,
 *    LAN, WireGuard, or GPU offload nodes (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`, 0 bytes).
 * 3. Every active attempt carries a monotonic `assignmentEpoch` and secret `leaseToken`.
 *    Dropping or revoking a node mid-queue fences its in-flight attempts (`409 WORK_UNIT_FENCED`
 *    on any late result) and rebalances remaining items onto healthy eligible nodes with zero
 *    duplicate execution.
 * 4. Public queue snapshots (`getPublicSnapshot`) strip all `leaseToken`s and return immutable
 *    deep clones so callers cannot mutate internal state.
 * 5. Optional durable JSON persistence refuses paths inside a workspace checkout, symlinks,
 *    and hardlinks (`nlink > 1`), writing atomically with private `0o700`/`0o600` permissions.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export const MULTI_MACHINE_QUEUE_SCHEMA_VERSION = 'agent-os/multi-machine-queue/v1' as const;

export type CoordinatorNodeTransport =
  | 'local_desktop'
  | 'direct_lan'
  | 'wireguard_mesh'
  | 'remote_gpu_node'
  | 'hosted_relay';

export type CoordinatorTaskKind = 'code_work' | 'verification' | 'batch_render' | 'non_code';

export type CoordinatorNodeHealth = 'paired' | 'offline' | 'revoked';

export type QueueTelemetryFreshness = 'reported' | 'estimated' | 'stale' | 'unavailable';

export interface QueueMetricReading {
  value: number | null;
  freshness: QueueTelemetryFreshness;
  source: string;
  observedAt: string | null;
}

export interface NodeUtilizationSnapshot {
  cpuPct: QueueMetricReading;
  ramUsedMb: QueueMetricReading;
  gpuPct: QueueMetricReading;
  heartbeatProvesConnectivityOnly: true;
}

export interface CoordinatorMachineNode {
  nodeId: string;
  displayName: string;
  transport: CoordinatorNodeTransport;
  /** Must be `true` with valid 64-hex Ed25519 fingerprint for any non-local transport. */
  peerAuthenticated: boolean;
  publicKeyFingerprintSha256: string | null;
  supportedTaskKinds: CoordinatorTaskKind[];
  maxConcurrentUnits: number;
  status: CoordinatorNodeHealth;
  nodeEpoch: number;
  utilization: NodeUtilizationSnapshot;
  credentialsMounted: false;
  walletAccess: false;
  lastHeartbeatAt: string | null;
  revokedAt?: string;
  revokedReason?: string;
}

export interface RegisterCoordinatorNodeInput {
  nodeId: string;
  displayName: string;
  transport: CoordinatorNodeTransport;
  peerAuthenticated: boolean;
  publicKeyFingerprintSha256?: string | null;
  supportedTaskKinds: readonly CoordinatorTaskKind[];
  maxConcurrentUnits: number;
  utilization?: Partial<{
    cpuPct: Partial<QueueMetricReading>;
    ramUsedMb: Partial<QueueMetricReading>;
    gpuPct: Partial<QueueMetricReading>;
  }>;
  lastHeartbeatAt?: string | null;
}

export type QueueItemStatus = 'queued' | 'dispatched' | 'completed' | 'failed' | 'cancelled';

export interface ActiveAttemptRecord {
  attemptId: string;
  nodeId: string;
  assignmentEpoch: number;
  leaseToken: string;
  dispatchedAt: string;
}

export interface FencedAttemptRecord {
  attemptId: string;
  unitId: string;
  nodeId: string;
  assignmentEpoch: number;
  leaseToken: string;
  fencedAt: string;
  reason: string;
  orphanCleanupRequired: true;
}

export interface CoordinatorQueueItem {
  unitId: string;
  tenantId: string;
  projectId: string;
  coordinatorThreadId: string;
  title: string;
  taskKind: CoordinatorTaskKind;
  /** Integer 0..100 (higher runs first; FIFO tie-break via `createdSeq`). */
  priority: number;
  localOnly: boolean;
  approvedNodeIds: string[];
  status: QueueItemStatus;
  createdSeq: number;
  createdAt: string;
  updatedAt: string;
  assignmentEpoch: number;
  activeAttempt: ActiveAttemptRecord | null;
  completedByNodeId: string | null;
  completedAt: string | null;
  resultDigestSha256: string | null;
  reprioritizeHistory: Array<{
    operatorId: string;
    fromPriority: number;
    toPriority: number;
    reason: string;
    at: string;
  }>;
}

export interface PublicQueueItem extends Omit<CoordinatorQueueItem, 'activeAttempt'> {
  activeAttempt: Omit<ActiveAttemptRecord, 'leaseToken'> | null;
}

export interface PublicFencedAttempt extends Omit<FencedAttemptRecord, 'leaseToken'> {}

export interface PublicCoordinatorQueueSnapshot {
  schemaVersion: typeof MULTI_MACHINE_QUEUE_SCHEMA_VERSION;
  evaluatedAt: string;
  nodes: Array<
    CoordinatorMachineNode & {
      activeUnits: number;
      availableSlots: number;
    }
  >;
  items: PublicQueueItem[];
  fencedAttempts: PublicFencedAttempt[];
  summary: {
    totalNodes: number;
    healthyNodes: number;
    queuedCount: number;
    dispatchedCount: number;
    completedCount: number;
    fencedAttemptCount: number;
  };
}

export type MultiMachineQueueErrorCode =
  | 'INVALID_QUEUE_INPUT'
  | 'STATE_PATH_UNSAFE'
  | 'UNAUTHENTICATED_PEER_REFUSED'
  | 'NODE_NOT_FOUND'
  | 'NODE_REVOKED'
  | 'DUPLICATE_UNIT_ID'
  | 'UNIT_NOT_FOUND'
  | 'TENANT_SCOPE_MISMATCH'
  | 'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED'
  | 'NODE_NOT_APPROVED_FOR_PROJECT'
  | 'ITEM_NOT_REPRIORITIZABLE'
  | 'WORK_UNIT_FENCED';

export class MultiMachineQueueError extends Error {
  constructor(
    public readonly code: MultiMachineQueueErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(`${code}: ${message}`);
    this.name = 'MultiMachineQueueError';
  }
}

interface PersistedQueueState {
  schemaVersion: typeof MULTI_MACHINE_QUEUE_SCHEMA_VERSION;
  nextSeq: number;
  nodes: CoordinatorMachineNode[];
  items: CoordinatorQueueItem[];
  fencedAttempts: FencedAttemptRecord[];
}

const VALID_TRANSPORTS: ReadonlySet<string> = new Set<CoordinatorNodeTransport>([
  'local_desktop',
  'direct_lan',
  'wireguard_mesh',
  'remote_gpu_node',
  'hosted_relay',
]);

const VALID_TASK_KINDS: ReadonlySet<string> = new Set<CoordinatorTaskKind>([
  'code_work',
  'verification',
  'batch_render',
  'non_code',
]);

const SHA256_RE = /^[a-f0-9]{64}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,120}$/;

function normalizeReading(
  raw: Partial<QueueMetricReading> | undefined,
  defaultSource: string,
): QueueMetricReading {
  if (!raw || raw.value === null || raw.value === undefined || !Number.isFinite(raw.value)) {
    return {
      value: null,
      freshness: 'unavailable',
      source: raw?.source ? String(raw.source).trim() || defaultSource : defaultSource,
      observedAt: raw?.observedAt ?? null,
    };
  }
  const freshness: QueueTelemetryFreshness =
    raw.freshness === 'reported' || raw.freshness === 'estimated' || raw.freshness === 'stale'
      ? raw.freshness
      : 'estimated';
  return {
    value: raw.value,
    freshness,
    source: String(raw.source || defaultSource).trim() || defaultSource,
    observedAt: raw.observedAt ?? null,
  };
}

function constantTimeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function assertSafePrivateStatePath(stateFilePath: string, workspaceDir?: string): string {
  const resolved = resolve(stateFilePath);
  if (!isAbsolute(resolved)) {
    throw new MultiMachineQueueError('STATE_PATH_UNSAFE', 'State file path must be absolute.', 400);
  }
  if (workspaceDir) {
    const resolvedWs = resolve(workspaceDir);
    const rel = relative(resolvedWs, resolved);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      throw new MultiMachineQueueError(
        'STATE_PATH_UNSAFE',
        'Multi-machine queue state must be stored outside the repository checkout.',
        403,
      );
    }
  }
  if (existsSync(resolved)) {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink() || st.nlink > 1) {
      throw new MultiMachineQueueError(
        'STATE_PATH_UNSAFE',
        'Refusing symlink or hardlinked queue state file.',
        403,
      );
    }
  }
  const parent = dirname(resolved);
  if (existsSync(parent)) {
    const pSt = lstatSync(parent);
    if (pSt.isSymbolicLink()) {
      throw new MultiMachineQueueError(
        'STATE_PATH_UNSAFE',
        'Refusing symlink parent directory for queue state file.',
        403,
      );
    }
    if (workspaceDir) {
      const realParent = realpathSync(parent);
      const realWs = existsSync(workspaceDir) ? realpathSync(workspaceDir) : resolve(workspaceDir);
      const relReal = relative(realWs, realParent);
      if (relReal === '' || (!relReal.startsWith('..') && !isAbsolute(relReal))) {
        throw new MultiMachineQueueError(
          'STATE_PATH_UNSAFE',
          'Resolved state directory lies inside the workspace checkout.',
          403,
        );
      }
    }
  }
  return resolved;
}

export class MultiMachineCoordinatorQueue {
  private readonly nodes = new Map<string, CoordinatorMachineNode>();
  private readonly items = new Map<string, CoordinatorQueueItem>();
  private readonly fencedAttempts: FencedAttemptRecord[] = [];
  private nextSeq = 1;
  private readonly stateFilePath: string | null;
  private readonly workspaceDir?: string;

  constructor(options: { stateFilePath?: string; workspaceDir?: string } = {}) {
    this.workspaceDir = options.workspaceDir;
    this.stateFilePath = options.stateFilePath
      ? assertSafePrivateStatePath(options.stateFilePath, options.workspaceDir)
      : null;
    if (this.stateFilePath && existsSync(this.stateFilePath)) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.stateFilePath) return;
    assertSafePrivateStatePath(this.stateFilePath, this.workspaceDir);
    const raw = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as PersistedQueueState;
    if (!raw || raw.schemaVersion !== MULTI_MACHINE_QUEUE_SCHEMA_VERSION) {
      throw new MultiMachineQueueError('STATE_PATH_UNSAFE', 'Corrupt or incompatible queue state file.', 400);
    }
    this.nextSeq = Number.isSafeInteger(raw.nextSeq) && raw.nextSeq >= 1 ? raw.nextSeq : 1;
    this.nodes.clear();
    for (const n of raw.nodes ?? []) this.nodes.set(n.nodeId, structuredClone(n));
    this.items.clear();
    for (const it of raw.items ?? []) this.items.set(it.unitId, structuredClone(it));
    this.fencedAttempts.length = 0;
    for (const f of raw.fencedAttempts ?? []) this.fencedAttempts.push(structuredClone(f));
  }

  private persist(): void {
    if (!this.stateFilePath) return;
    assertSafePrivateStatePath(this.stateFilePath, this.workspaceDir);
    const dir = dirname(this.stateFilePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: PersistedQueueState = {
      schemaVersion: MULTI_MACHINE_QUEUE_SCHEMA_VERSION,
      nextSeq: this.nextSeq,
      nodes: [...this.nodes.values()],
      items: [...this.items.values()],
      fencedAttempts: [...this.fencedAttempts],
    };
    const tmp = `${this.stateFilePath}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.stateFilePath);
  }

  registerNode(input: RegisterCoordinatorNodeInput): CoordinatorMachineNode {
    const nodeId = String(input.nodeId || '').trim();
    const displayName = String(input.displayName || '').trim();
    if (!SAFE_ID_RE.test(nodeId) || !displayName || displayName.length > 120) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', 'Invalid nodeId or displayName.', 400);
    }
    if (!VALID_TRANSPORTS.has(input.transport)) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', `Unsupported node transport "${input.transport}".`, 400);
    }
    if (!Number.isSafeInteger(input.maxConcurrentUnits) || input.maxConcurrentUnits < 1 || input.maxConcurrentUnits > 32) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', 'maxConcurrentUnits must be an integer between 1 and 32.', 400);
    }
    const kinds = [...new Set(input.supportedTaskKinds ?? [])].filter((k) => VALID_TASK_KINDS.has(k));
    if (kinds.length === 0) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', 'Node must support at least one valid taskKind.', 400);
    }

    const isRemote = input.transport !== 'local_desktop';
    const fp = input.publicKeyFingerprintSha256 ? String(input.publicKeyFingerprintSha256).trim().toLowerCase() : null;
    if (isRemote && (!input.peerAuthenticated || !fp || !SHA256_RE.test(fp))) {
      throw new MultiMachineQueueError(
        'UNAUTHENTICATED_PEER_REFUSED',
        `Remote/mesh node "${nodeId}" (${input.transport}) requires explicit mutual Ed25519 peer authentication and a 64-hex publicKeyFingerprintSha256.`,
        403,
      );
    }

    const existing = this.nodes.get(nodeId);
    if (existing && existing.status === 'revoked') {
      throw new MultiMachineQueueError(
        'NODE_REVOKED',
        `Node "${nodeId}" was explicitly revoked and cannot silently re-register without a new node identity.`,
        403,
      );
    }

    const record: CoordinatorMachineNode = {
      nodeId,
      displayName,
      transport: input.transport,
      peerAuthenticated: isRemote ? true : Boolean(input.peerAuthenticated),
      publicKeyFingerprintSha256: fp,
      supportedTaskKinds: kinds as CoordinatorTaskKind[],
      maxConcurrentUnits: input.maxConcurrentUnits,
      status: 'paired',
      nodeEpoch: existing ? existing.nodeEpoch + 1 : 1,
      utilization: {
        cpuPct: normalizeReading(input.utilization?.cpuPct, `${nodeId}:cpu`),
        ramUsedMb: normalizeReading(input.utilization?.ramUsedMb, `${nodeId}:ram`),
        gpuPct: normalizeReading(input.utilization?.gpuPct, `${nodeId}:gpu`),
        heartbeatProvesConnectivityOnly: true,
      },
      credentialsMounted: false,
      walletAccess: false,
      lastHeartbeatAt: input.lastHeartbeatAt ?? new Date().toISOString(),
    };
    this.nodes.set(nodeId, record);
    this.persist();
    return structuredClone(record);
  }

  enqueueItem(input: {
    unitId: string;
    tenantId: string;
    projectId: string;
    coordinatorThreadId: string;
    title: string;
    taskKind: CoordinatorTaskKind;
    priority: number;
    localOnly: boolean;
    approvedNodeIds: readonly string[];
    now?: string;
  }): PublicQueueItem {
    const unitId = String(input.unitId || '').trim();
    const tenantId = String(input.tenantId || '').trim();
    const projectId = String(input.projectId || '').trim();
    const coordinatorThreadId = String(input.coordinatorThreadId || '').trim();
    const title = String(input.title || '').trim();

    if (!SAFE_ID_RE.test(unitId) || !SAFE_ID_RE.test(tenantId) || !SAFE_ID_RE.test(projectId) || !SAFE_ID_RE.test(coordinatorThreadId)) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', 'unitId, tenantId, projectId, and coordinatorThreadId must be valid identifiers.', 400);
    }
    if (!title || title.length > 200) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', 'Item title must be 1..200 characters.', 400);
    }
    if (!VALID_TASK_KINDS.has(input.taskKind)) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', `Invalid taskKind "${input.taskKind}".`, 400);
    }
    if (!Number.isSafeInteger(input.priority) || input.priority < 0 || input.priority > 100) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', 'priority must be an integer between 0 and 100.', 400);
    }
    if (this.items.has(unitId)) {
      throw new MultiMachineQueueError('DUPLICATE_UNIT_ID', `Queue unit "${unitId}" already exists.`, 409);
    }

    const approvedNodeIds = [...new Set((input.approvedNodeIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (approvedNodeIds.length === 0) {
      throw new MultiMachineQueueError('NODE_NOT_APPROVED_FOR_PROJECT', 'At least one approved nodeId is required.', 403);
    }

    // Hard local_only check at enqueue time so zero remote dispatch is ever attempted
    if (input.localOnly) {
      for (const nid of approvedNodeIds) {
        const node = this.nodes.get(nid);
        if (node && node.transport !== 'local_desktop') {
          throw new MultiMachineQueueError(
            'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
            `local_only Project "${projectId}" refuses dispatch to non-local node "${nid}" (${node.transport}); 0 outbound bytes transferred.`,
            403,
            { outboundBytes: 0, nodeId: nid, transport: node.transport },
          );
        }
      }
    }

    const now = input.now ?? new Date().toISOString();
    const item: CoordinatorQueueItem = {
      unitId,
      tenantId,
      projectId,
      coordinatorThreadId,
      title,
      taskKind: input.taskKind,
      priority: input.priority,
      localOnly: Boolean(input.localOnly),
      approvedNodeIds,
      status: 'queued',
      createdSeq: this.nextSeq++,
      createdAt: now,
      updatedAt: now,
      assignmentEpoch: 0,
      activeAttempt: null,
      completedByNodeId: null,
      completedAt: null,
      resultDigestSha256: null,
      reprioritizeHistory: [],
    };
    this.items.set(unitId, item);
    this.persist();
    return this.toPublicItem(item);
  }

  reprioritizeItem(input: {
    unitId: string;
    tenantId: string;
    projectId: string;
    operatorId: string;
    newPriority: number;
    reason: string;
    now?: string;
  }): PublicQueueItem {
    const item = this.items.get(input.unitId);
    if (!item) {
      throw new MultiMachineQueueError('UNIT_NOT_FOUND', `Queue unit "${input.unitId}" not found.`, 404);
    }
    if (item.tenantId !== input.tenantId || item.projectId !== input.projectId) {
      throw new MultiMachineQueueError('TENANT_SCOPE_MISMATCH', 'Caller tenant/project does not own this queue unit.', 403);
    }
    const operatorId = String(input.operatorId || '').trim();
    const reason = String(input.reason || '').trim();
    if (!operatorId || !reason) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', 'operatorId and reason are required to reprioritize a queue item.', 400);
    }
    if (!Number.isSafeInteger(input.newPriority) || input.newPriority < 0 || input.newPriority > 100) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', 'newPriority must be an integer between 0 and 100.', 400);
    }
    if (item.status !== 'queued') {
      throw new MultiMachineQueueError(
        'ITEM_NOT_REPRIORITIZABLE',
        `Queue unit "${item.unitId}" is "${item.status}" and can only be reprioritized while queued.`,
        409,
      );
    }
    const now = input.now ?? new Date().toISOString();
    const prev = item.priority;
    item.priority = input.newPriority;
    item.updatedAt = now;
    item.reprioritizeHistory.push({
      operatorId,
      fromPriority: prev,
      toPriority: input.newPriority,
      reason,
      at: now,
    });
    this.persist();
    return this.toPublicItem(item);
  }

  private countActiveUnits(nodeId: string): number {
    let count = 0;
    for (const item of this.items.values()) {
      if (item.status === 'dispatched' && item.activeAttempt?.nodeId === nodeId) {
        count++;
      }
    }
    return count;
  }

  private pickBestEligibleNode(item: CoordinatorQueueItem): CoordinatorMachineNode | null {
    const candidates: Array<{ node: CoordinatorMachineNode; active: number; loadRatio: number }> = [];
    for (const nodeId of item.approvedNodeIds) {
      const node = this.nodes.get(nodeId);
      if (!node || node.status !== 'paired') continue;
      if (item.localOnly && node.transport !== 'local_desktop') continue;
      if (node.transport !== 'local_desktop' && !node.peerAuthenticated) continue;
      if (!node.supportedTaskKinds.includes(item.taskKind)) continue;
      const active = this.countActiveUnits(node.nodeId);
      if (active >= node.maxConcurrentUnits) continue;
      candidates.push({
        node,
        active,
        loadRatio: active / node.maxConcurrentUnits,
      });
    }
    if (candidates.length === 0) return null;
    candidates.sort(
      (a, b) =>
        a.loadRatio - b.loadRatio ||
        a.active - b.active ||
        a.node.nodeId.localeCompare(b.node.nodeId),
    );
    return candidates[0]!.node;
  }

  /**
   * Dispatches as many queued items as eligible healthy nodes have capacity for,
   * strictly in `(priority DESC, createdSeq ASC)` order. Returns issued attempts
   * (including server-side `leaseToken` for the dispatching worker transport).
   */
  dispatchAvailable(now = new Date().toISOString()): Array<{
    unitId: string;
    nodeId: string;
    attemptId: string;
    assignmentEpoch: number;
    leaseToken: string;
  }> {
    const queued = [...this.items.values()]
      .filter((it) => it.status === 'queued')
      .sort((a, b) => b.priority - a.priority || a.createdSeq - b.createdSeq);

    const dispatched: Array<{
      unitId: string;
      nodeId: string;
      attemptId: string;
      assignmentEpoch: number;
      leaseToken: string;
    }> = [];

    for (const item of queued) {
      // Double-check local_only before dispatch even if state changed
      if (item.localOnly) {
        const anyNonLocalApproved = item.approvedNodeIds.some((nid) => {
          const n = this.nodes.get(nid);
          return n !== undefined && n.transport !== 'local_desktop';
        });
        if (anyNonLocalApproved) {
          throw new MultiMachineQueueError(
            'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
            `local_only Project "${item.projectId}" cannot dispatch to non-local nodes.`,
            403,
            { outboundBytes: 0 },
          );
        }
      }
      const node = this.pickBestEligibleNode(item);
      if (!node) continue;
      item.assignmentEpoch += 1;
      const attemptId = `att_${item.unitId}_e${item.assignmentEpoch}_${randomBytes(4).toString('hex')}`;
      const leaseToken = randomBytes(24).toString('hex');
      item.status = 'dispatched';
      item.updatedAt = now;
      item.activeAttempt = {
        attemptId,
        nodeId: node.nodeId,
        assignmentEpoch: item.assignmentEpoch,
        leaseToken,
        dispatchedAt: now,
      };
      dispatched.push({
        unitId: item.unitId,
        nodeId: node.nodeId,
        attemptId,
        assignmentEpoch: item.assignmentEpoch,
        leaseToken,
      });
    }

    if (dispatched.length > 0) this.persist();
    return dispatched;
  }

  /**
   * Marks a node `offline` or `revoked`, atomically fences every active attempt running on it,
   * re-queues those interrupted items without losing priority or creating duplicates, and
   * immediately rebalances onto remaining healthy eligible nodes.
   */
  fenceAndRebalanceNode(input: {
    nodeId: string;
    nextStatus: 'offline' | 'revoked';
    reason: string;
    now?: string;
  }): {
    fencedAttempts: PublicFencedAttempt[];
    requeuedUnitIds: string[];
    rebalancedDispatches: Array<{
      unitId: string;
      nodeId: string;
      attemptId: string;
      assignmentEpoch: number;
      leaseToken: string;
    }>;
  } {
    const node = this.nodes.get(input.nodeId);
    if (!node) {
      throw new MultiMachineQueueError('NODE_NOT_FOUND', `Node "${input.nodeId}" not found.`, 404);
    }
    const reason = String(input.reason || '').trim();
    if (!reason) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', 'Failover/revocation reason is required.', 400);
    }
    const now = input.now ?? new Date().toISOString();
    node.status = input.nextStatus;
    node.nodeEpoch += 1;
    if (input.nextStatus === 'revoked') {
      node.revokedAt = now;
      node.revokedReason = reason;
    }

    const newlyFenced: FencedAttemptRecord[] = [];
    const requeuedUnitIds: string[] = [];

    for (const item of this.items.values()) {
      if (item.status === 'dispatched' && item.activeAttempt?.nodeId === node.nodeId) {
        const fenced: FencedAttemptRecord = {
          attemptId: item.activeAttempt.attemptId,
          unitId: item.unitId,
          nodeId: node.nodeId,
          assignmentEpoch: item.activeAttempt.assignmentEpoch,
          leaseToken: item.activeAttempt.leaseToken,
          fencedAt: now,
          reason,
          orphanCleanupRequired: true,
        };
        this.fencedAttempts.push(fenced);
        newlyFenced.push(fenced);
        item.activeAttempt = null;
        item.status = 'queued';
        item.updatedAt = now;
        requeuedUnitIds.push(item.unitId);
      }
    }

    const rebalancedDispatches = this.dispatchAvailable(now);
    this.persist();
    return {
      fencedAttempts: newlyFenced.map((f) => this.toPublicFenced(f)),
      requeuedUnitIds,
      rebalancedDispatches,
    };
  }

  submitAttemptResult(input: {
    unitId: string;
    tenantId: string;
    projectId: string;
    nodeId: string;
    attemptId: string;
    assignmentEpoch: number;
    leaseToken: string;
    outcome: 'completed' | 'failed';
    resultDigestSha256: string;
    now?: string;
  }): PublicQueueItem {
    const item = this.items.get(input.unitId);
    if (!item) {
      throw new MultiMachineQueueError('UNIT_NOT_FOUND', `Queue unit "${input.unitId}" not found.`, 404);
    }
    if (item.tenantId !== input.tenantId || item.projectId !== input.projectId) {
      throw new MultiMachineQueueError('TENANT_SCOPE_MISMATCH', 'Tenant or project scope mismatch.', 403);
    }
    const digest = String(input.resultDigestSha256 || '').trim().toLowerCase();
    if (!SHA256_RE.test(digest)) {
      throw new MultiMachineQueueError('INVALID_QUEUE_INPUT', 'resultDigestSha256 must be a 64-character lowercase SHA-256 hex digest.', 400);
    }

    // Reject late results from any fenced/revoked/offline attempt with 409 WORK_UNIT_FENCED
    const node = this.nodes.get(input.nodeId);
    if (!node || node.status !== 'paired') {
      throw new MultiMachineQueueError(
        'WORK_UNIT_FENCED',
        `Late result from ${node ? node.status : 'unknown'} node "${input.nodeId}" is fenced (orphan cleanup required).`,
        409,
        { orphanCleanupRequired: true },
      );
    }
    const active = item.activeAttempt;
    if (
      item.status !== 'dispatched' ||
      !active ||
      active.nodeId !== input.nodeId ||
      active.attemptId !== input.attemptId ||
      active.assignmentEpoch !== input.assignmentEpoch ||
      !constantTimeTokenEquals(active.leaseToken, String(input.leaseToken || ''))
    ) {
      throw new MultiMachineQueueError(
        'WORK_UNIT_FENCED',
        `Attempt "${input.attemptId}" (epoch ${input.assignmentEpoch}) is stale or fenced for unit "${item.unitId}".`,
        409,
        { currentEpoch: item.assignmentEpoch, currentStatus: item.status, orphanCleanupRequired: true },
      );
    }

    const now = input.now ?? new Date().toISOString();
    item.status = input.outcome === 'completed' ? 'completed' : 'failed';
    item.completedByNodeId = input.nodeId;
    item.completedAt = now;
    item.updatedAt = now;
    item.resultDigestSha256 = digest;
    item.activeAttempt = null;
    this.persist();
    return this.toPublicItem(item);
  }

  private toPublicItem(item: CoordinatorQueueItem): PublicQueueItem {
    const cloned = structuredClone(item);
    const active = cloned.activeAttempt
      ? {
          attemptId: cloned.activeAttempt.attemptId,
          nodeId: cloned.activeAttempt.nodeId,
          assignmentEpoch: cloned.activeAttempt.assignmentEpoch,
          dispatchedAt: cloned.activeAttempt.dispatchedAt,
        }
      : null;
    return {
      ...cloned,
      activeAttempt: active,
    };
  }

  private toPublicFenced(f: FencedAttemptRecord): PublicFencedAttempt {
    return {
      attemptId: f.attemptId,
      unitId: f.unitId,
      nodeId: f.nodeId,
      assignmentEpoch: f.assignmentEpoch,
      fencedAt: f.fencedAt,
      reason: f.reason,
      orphanCleanupRequired: true,
    };
  }

  getPublicSnapshot(now = new Date().toISOString()): PublicCoordinatorQueueSnapshot {
    const nodes = [...this.nodes.values()]
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .map((n) => {
        const activeUnits = this.countActiveUnits(n.nodeId);
        return {
          ...structuredClone(n),
          activeUnits,
          availableSlots: n.status === 'paired' ? Math.max(0, n.maxConcurrentUnits - activeUnits) : 0,
        };
      });
    const items = [...this.items.values()]
      .sort((a, b) => b.priority - a.priority || a.createdSeq - b.createdSeq)
      .map((it) => this.toPublicItem(it));
    const fencedAttempts = this.fencedAttempts.map((f) => this.toPublicFenced(f));
    return {
      schemaVersion: MULTI_MACHINE_QUEUE_SCHEMA_VERSION,
      evaluatedAt: now,
      nodes,
      items,
      fencedAttempts,
      summary: {
        totalNodes: nodes.length,
        healthyNodes: nodes.filter((n) => n.status === 'paired').length,
        queuedCount: items.filter((i) => i.status === 'queued').length,
        dispatchedCount: items.filter((i) => i.status === 'dispatched').length,
        completedCount: items.filter((i) => i.status === 'completed').length,
        fencedAttemptCount: fencedAttempts.length,
      },
    };
  }
}
