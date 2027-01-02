// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 61 / Sprint 61.0.2 (V9-21) — Transactional Multi-Tenant Worker-Slot Fairness Plane
 * across live PostgreSQL 16+ (`pg_advisory_xact_lock` + `SELECT ... FOR UPDATE`) and native
 * SQLite WAL (`node:sqlite` `BEGIN IMMEDIATE`, schema `v5`).
 *
 * Enforces identically across PostgreSQL 16+ and SQLite WAL:
 * 1. Bounded global worker-slot pool (`globalMaxSlots`) + per-tenant ceilings (`maxSlots`).
 * 2. Weighted deficit round-robin with hard starvation bound (`maxWaitRounds`) so two
 *    continuously eligible tenants both make progress within bound while a busy tenant retries.
 * 3. Waiter cancellation (`cancelWaiter`), slot release (`releaseSlot`), and live tenant
 *    revocation (`revokeTenant` — immediately fences active leases, purges queued waiters,
 *    bumps `policyEpoch`, and fails closed `403 TENANT_REVOKED`).
 * 4. Stale lease expiration & fencing (`expireStaleLeases`, `assertActiveLease` -> `409 WORK_UNIT_FENCED`).
 * 5. Atomic 2-scheduler contention on the last available slot across restarts (strictly 1 winner).
 * 6. Strict transport credential boundary between authenticated paired-node migration and
 *    node-local `serve-local` inference compositor endpoints.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { computePgAdvisoryLockKey, type PgQueryClient } from './postgres-store.js';
import type { PgConnectionPoolLike } from './postgres-governance-plane.js';

export const FLEET_FAIRNESS_SCHEMA_VERSION = 5 as const;

export const POSTGRES_FLEET_FAIRNESS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_os_fleet_pools (
  pool_id TEXT PRIMARY KEY,
  global_max_slots INTEGER NOT NULL CHECK (global_max_slots >= 1),
  scheduling_round BIGINT NOT NULL DEFAULT 0 CHECK (scheduling_round >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_os_fleet_tenants (
  pool_id TEXT NOT NULL REFERENCES agent_os_fleet_pools(pool_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  max_slots INTEGER NOT NULL CHECK (max_slots >= 1),
  weight INTEGER NOT NULL CHECK (weight >= 1),
  max_wait_rounds INTEGER NOT NULL CHECK (max_wait_rounds >= 1),
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  revoked_at TIMESTAMPTZ,
  deficit_credits INTEGER NOT NULL DEFAULT 0,
  wait_rounds INTEGER NOT NULL DEFAULT 0 CHECK (wait_rounds >= 0),
  grants_count BIGINT NOT NULL DEFAULT 0 CHECK (grants_count >= 0),
  policy_epoch INTEGER NOT NULL DEFAULT 1 CHECK (policy_epoch >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (pool_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS agent_os_fleet_wait_queue (
  wait_id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL REFERENCES agent_os_fleet_pools(pool_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_seq BIGSERIAL,
  enqueued_round BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('queued', 'dispatched', 'cancelled', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_fleet_wait_pool_status ON agent_os_fleet_wait_queue (pool_id, status, request_seq);

CREATE TABLE IF NOT EXISTS agent_os_fleet_slot_leases (
  lease_id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL REFERENCES agent_os_fleet_pools(pool_id) ON DELETE CASCADE,
  slot_index INTEGER NOT NULL CHECK (slot_index >= 0),
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  scheduler_id TEXT NOT NULL,
  lease_epoch INTEGER NOT NULL DEFAULT 1 CHECK (lease_epoch >= 1),
  status TEXT NOT NULL CHECK (status IN ('active', 'released', 'fenced')),
  expires_at_ms BIGINT NOT NULL,
  fenced_reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fleet_active_slot_unique
  ON agent_os_fleet_slot_leases (pool_id, slot_index)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_fleet_leases_pool_tenant_status
  ON agent_os_fleet_slot_leases (pool_id, tenant_id, status);
`.trim();

export const SQLITE_FLEET_FAIRNESS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_os_fleet_pools (
  pool_id TEXT PRIMARY KEY,
  global_max_slots INTEGER NOT NULL CHECK (global_max_slots >= 1),
  scheduling_round INTEGER NOT NULL DEFAULT 0 CHECK (scheduling_round >= 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_os_fleet_tenants (
  pool_id TEXT NOT NULL REFERENCES agent_os_fleet_pools(pool_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  max_slots INTEGER NOT NULL CHECK (max_slots >= 1),
  weight INTEGER NOT NULL CHECK (weight >= 1),
  max_wait_rounds INTEGER NOT NULL CHECK (max_wait_rounds >= 1),
  revoked INTEGER NOT NULL DEFAULT 0,
  revoked_at TEXT,
  deficit_credits INTEGER NOT NULL DEFAULT 0,
  wait_rounds INTEGER NOT NULL DEFAULT 0 CHECK (wait_rounds >= 0),
  grants_count INTEGER NOT NULL DEFAULT 0 CHECK (grants_count >= 0),
  policy_epoch INTEGER NOT NULL DEFAULT 1 CHECK (policy_epoch >= 1),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (pool_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS agent_os_fleet_wait_queue (
  wait_id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL REFERENCES agent_os_fleet_pools(pool_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_seq INTEGER NOT NULL,
  enqueued_round INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('queued', 'dispatched', 'cancelled', 'revoked')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fleet_wait_pool_status ON agent_os_fleet_wait_queue (pool_id, status, request_seq);

CREATE TABLE IF NOT EXISTS agent_os_fleet_slot_leases (
  lease_id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL REFERENCES agent_os_fleet_pools(pool_id) ON DELETE CASCADE,
  slot_index INTEGER NOT NULL CHECK (slot_index >= 0),
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  scheduler_id TEXT NOT NULL,
  lease_epoch INTEGER NOT NULL DEFAULT 1 CHECK (lease_epoch >= 1),
  status TEXT NOT NULL CHECK (status IN ('active', 'released', 'fenced')),
  expires_at_ms INTEGER NOT NULL,
  fenced_reason TEXT,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fleet_active_slot_unique
  ON agent_os_fleet_slot_leases (pool_id, slot_index)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_fleet_leases_pool_tenant_status
  ON agent_os_fleet_slot_leases (pool_id, tenant_id, status);
`.trim();

export interface FleetTenantPolicy {
  poolId: string;
  tenantId: string;
  maxSlots: number;
  weight: number;
  maxWaitRounds: number;
}

export interface FleetSlotLease {
  leaseId: string;
  poolId: string;
  slotIndex: number;
  tenantId: string;
  actorId: string;
  schedulerId: string;
  leaseEpoch: number;
  status: 'active' | 'released' | 'fenced';
  expiresAtMs: number;
  fencedReason: string | null;
}

export interface FleetPoolSnapshot {
  poolId: string;
  globalMaxSlots: number;
  schedulingRound: number;
  activeLeases: FleetSlotLease[];
  queuedWaiters: Array<{ waitId: string; tenantId: string; actorId: string; enqueuedRound: number }>;
  tenants: Array<{
    tenantId: string;
    maxSlots: number;
    weight: number;
    maxWaitRounds: number;
    revoked: boolean;
    deficitCredits: number;
    waitRounds: number;
    grantsCount: number;
    policyEpoch: number;
    activeSlots: number;
  }>;
}

export type FleetEnqueueResult =
  | { ok: true; status: 201; waitId: string; enqueuedRound: number }
  | { ok: false; status: 400 | 403 | 404; code: 'INVALID_INPUT' | 'POOL_NOT_FOUND' | 'TENANT_NOT_REGISTERED' | 'TENANT_REVOKED'; error: string };

export type FleetDispatchResult =
  | {
      ok: true;
      status: 201;
      lease: FleetSlotLease;
      waitId: string | null;
      schedulingRound: number;
      starvationOverrideUsed: boolean;
    }
  | {
      ok: false;
      status: 403 | 404 | 409 | 429;
      code:
        | 'POOL_NOT_FOUND'
        | 'TENANT_NOT_REGISTERED'
        | 'TENANT_REVOKED'
        | 'FAIR_QUEUE_PENDING'
        | 'NO_ELIGIBLE_WAITER'
        | 'SLOT_POOL_EXHAUSTED'
        | 'TENANT_CEILING_EXCEEDED';
      error: string;
    };

export type FleetLeaseCheckResult =
  | { ok: true; status: 200; lease: FleetSlotLease }
  | { ok: false; status: 403 | 404 | 409; code: 'LEASE_NOT_FOUND' | 'TENANT_REVOKED' | 'WORK_UNIT_FENCED'; error: string };

export interface FleetFairnessPlane {
  readonly backend: 'postgres' | 'sqlite';
  initializeSchema(): Promise<void>;
  configurePool(input: { poolId: string; globalMaxSlots: number }): Promise<void>;
  registerTenant(policy: FleetTenantPolicy): Promise<void>;
  enqueueWaiter(input: { poolId: string; tenantId: string; actorId: string; waitId?: string }): Promise<FleetEnqueueResult>;
  cancelWaiter(input: { poolId: string; waitId: string }): Promise<{ ok: boolean; cancelled: boolean }>;
  dispatchNextFairSlot(input: {
    poolId: string;
    schedulerId: string;
    nowMs: number;
    leaseTtlMs: number;
    lockHoldMsForTest?: number;
  }): Promise<FleetDispatchResult>;
  acquireSlotDirect(input: {
    poolId: string;
    tenantId: string;
    actorId: string;
    schedulerId: string;
    nowMs: number;
    leaseTtlMs: number;
    lockHoldMsForTest?: number;
  }): Promise<FleetDispatchResult>;
  releaseSlot(input: { poolId: string; leaseId: string; schedulerId?: string }): Promise<{ ok: boolean; released: boolean }>;
  expireStaleLeases(input: { poolId: string; nowMs: number }): Promise<{ fencedLeaseIds: string[] }>;
  assertActiveLease(input: { poolId: string; leaseId: string; leaseEpoch: number; nowMs: number }): Promise<FleetLeaseCheckResult>;
  revokeTenant(input: { poolId: string; tenantId: string; reason?: string }): Promise<{
    revoked: boolean;
    fencedLeaseIds: string[];
    purgedWaitIds: string[];
    policyEpoch: number;
  }>;
  getPoolSnapshot(poolId: string): Promise<FleetPoolSnapshot | null>;
}

interface InternalTenantRow {
  tenantId: string;
  maxSlots: number;
  weight: number;
  maxWaitRounds: number;
  revoked: boolean;
  deficitCredits: number;
  waitRounds: number;
  grantsCount: number;
  policyEpoch: number;
}

interface InternalWaitRow {
  waitId: string;
  tenantId: string;
  actorId: string;
  requestSeq: number;
  enqueuedRound: number;
}

interface InternalLeaseRow {
  leaseId: string;
  poolId: string;
  slotIndex: number;
  tenantId: string;
  actorId: string;
  schedulerId: string;
  leaseEpoch: number;
  status: 'active' | 'released' | 'fenced';
  expiresAtMs: number;
  fencedReason: string | null;
}

// Used under the same pool lock as expiry and admission. Waiters at their
// tenant ceiling must not leave otherwise available slots idle.
const ELIGIBLE_QUEUE_SQL = `SELECT 1 FROM agent_os_fleet_wait_queue q
  JOIN agent_os_fleet_tenants t ON t.pool_id=q.pool_id AND t.tenant_id=q.tenant_id
  WHERE q.pool_id=? AND q.status='queued' AND NOT t.revoked
    AND t.max_slots > (SELECT COUNT(*) FROM agent_os_fleet_slot_leases l
      WHERE l.pool_id=q.pool_id AND l.tenant_id=q.tenant_id AND l.status='active')
  LIMIT 1`;
const POOL_CONFLICT_SQL = `SELECT 1 FROM agent_os_fleet_slot_leases
  WHERE pool_id=? AND status='active' AND slot_index >= ? LIMIT 1`;
const TENANT_USAGE_SQL = `SELECT COUNT(*) AS used FROM agent_os_fleet_slot_leases
  WHERE pool_id=? AND tenant_id=? AND status='active'`;

function pgParams(query: string): string {
  let index = 0;
  return query.replace(/\?/g, () => `$${++index}`);
}

function validatePosInt(n: number): boolean {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1;
}

function findLowestFreeSlot(globalMaxSlots: number, activeLeases: InternalLeaseRow[]): number | null {
  const occupied = new Set(activeLeases.filter((l) => l.status === 'active').map((l) => l.slotIndex));
  for (let i = 0; i < globalMaxSlots; i += 1) {
    if (!occupied.has(i)) return i;
  }
  return null;
}

/**
 * Deterministic Weighted Deficit + Starvation-Bound selector shared by PostgreSQL 16 and SQLite WAL.
 * Any eligible tenant with `waitRounds >= maxWaitRounds` receives immediate starvation-override
 * priority ahead of higher-weight tenants, guaranteeing bounded progress for all eligible tenants.
 */
function selectNextFairTenant(
  tenants: InternalTenantRow[],
  queuedWaiters: InternalWaitRow[],
  activeCountsByTenant: Map<string, number>,
): {
  winner: InternalTenantRow;
  waiter: InternalWaitRow;
  starvationOverrideUsed: boolean;
  eligibleTenantIds: Set<string>;
} | null {
  const firstWaiterByTenant = new Map<string, InternalWaitRow>();
  for (const w of queuedWaiters) {
    if (!firstWaiterByTenant.has(w.tenantId)) {
      firstWaiterByTenant.set(w.tenantId, w);
    }
  }

  const eligible = tenants.filter((t) => {
    if (t.revoked) return false;
    if (!firstWaiterByTenant.has(t.tenantId)) return false;
    const active = activeCountsByTenant.get(t.tenantId) ?? 0;
    return active < t.maxSlots;
  });

  if (eligible.length === 0) return null;
  const eligibleTenantIds = new Set(eligible.map((t) => t.tenantId));

  // Add weighted quantum to every eligible tenant for this round
  const scored = eligible.map((t) => ({
    tenant: t,
    projectedDeficit: t.deficitCredits + t.weight,
    starved: t.waitRounds >= t.maxWaitRounds,
    waiter: firstWaiterByTenant.get(t.tenantId)!,
  }));

  scored.sort((a, b) => {
    // 1. Starvation bound always wins first (longest waiter breaks ties)
    if (a.starved !== b.starved) return a.starved ? -1 : 1;
    if (a.starved && b.starved && a.tenant.waitRounds !== b.tenant.waitRounds) {
      return b.tenant.waitRounds - a.tenant.waitRounds;
    }
    // 2. Highest weighted deficit credit wins
    if (a.projectedDeficit !== b.projectedDeficit) {
      return b.projectedDeficit - a.projectedDeficit;
    }
    // 3. Longest waiting rounds wins
    if (a.tenant.waitRounds !== b.tenant.waitRounds) {
      return b.tenant.waitRounds - a.tenant.waitRounds;
    }
    // 4. Deterministic tie-break by FIFO request sequence, then tenantId
    if (a.waiter.requestSeq !== b.waiter.requestSeq) {
      return a.waiter.requestSeq - b.waiter.requestSeq;
    }
    return a.tenant.tenantId.localeCompare(b.tenant.tenantId);
  });

  const best = scored[0]!;
  return {
    winner: best.tenant,
    waiter: best.waiter,
    starvationOverrideUsed: best.starved,
    eligibleTenantIds,
  };
}

/**
 * Enforces the Phase 61 Sprint 61.0.2 transport isolation invariant:
 * - Authenticated paired-node transport carries migration bearer tokens/keys.
 * - Node-local `serve-local` inference compositor serves inference on its own node
 *   and MUST NEVER receive paired-node migration credentials or authorization headers.
 */
export function assertMigrationCompositorCredentialBoundary(input: {
  migrationEndpointUrl: string;
  migrationAuthHeader: string;
  compositorEndpointUrl: string;
  compositorRequestHeaders: Record<string, string>;
}): { isolated: true; compositorLoopbackOnly: boolean } {
  const migToken = input.migrationAuthHeader.trim();
  if (!migToken) {
    throw new Error('MIGRATION_AUTH_REQUIRED: Paired-node migration transport requires explicit authentication.');
  }
  const compUrl = new URL(input.compositorEndpointUrl);
  const credential = migToken.replace(/^Bearer\s+/i, '');
  const migUrl = new URL(input.migrationEndpointUrl);
  for (const endpoint of [migUrl, compUrl]) {
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
      throw new Error('INVALID_TRANSPORT_ENDPOINT');
    }
  }
  if (decodeURIComponent(compUrl.href).includes(credential)) throw new Error('MIGRATION_CREDENTIAL_LEAK_TO_COMPOSITOR');
  const host = compUrl.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'localhost';
  if (!isLoopback) {
    throw new Error(`COMPOSITOR_NON_LOOPBACK_FORBIDDEN: Node-local compositor must remain loopback-bound, got "${host}".`);
  }
  if (migUrl.origin === compUrl.origin) {
    throw new Error('TRANSPORT_ORIGIN_COLLISION: Paired-node migration transport and node-local compositor must stay distinct.');
  }
  for (const [k, v] of Object.entries(input.compositorRequestHeaders)) {
    const lowerK = k.toLowerCase();
    const val = String(v ?? '');
    if (
      val.includes(credential) ||
      lowerK.startsWith('x-aos-') ||
      lowerK.includes('migration') ||
      lowerK === 'x-paired-node-token' ||
      lowerK === 'x-migration-key'
    ) {
      throw new Error(`MIGRATION_CREDENTIAL_LEAK_TO_COMPOSITOR: Header "${k}" leaked migration credentials to local compositor.`);
    }
  }
  return { isolated: true, compositorLoopbackOnly: true };
}

// ── SQLite WAL (v5) implementation via built-in `node:sqlite` ─────────────────

interface SqliteStatementLike {
  run(...params: unknown[]): { changes?: number };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

const require = createRequire(import.meta.url);

function openDatabaseSync(dbPath: string): DatabaseSyncLike {
  const mod = require('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
  return new mod.DatabaseSync(dbPath);
}

export class SqliteFleetFairnessPlane implements FleetFairnessPlane {
  readonly backend = 'sqlite' as const;
  private readonly db: DatabaseSyncLike;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      if (existsSync(`${dbPath}.v5-migration.lock`)) throw Error('Hosted migration or restore in progress.');
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = openDatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  private withTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  async initializeSchema(): Promise<void> {
    this.db.exec(SQLITE_FLEET_FAIRNESS_SCHEMA_SQL);
  }

  async configurePool(input: { poolId: string; globalMaxSlots: number }): Promise<void> {
    if (!input.poolId?.trim() || !validatePosInt(input.globalMaxSlots)) {
      throw new Error('INVALID_POOL_CONFIG');
    }
    const now = new Date().toISOString();
    this.withTx(() => {
      if (this.db.prepare(POOL_CONFLICT_SQL).get(input.poolId.trim(), input.globalMaxSlots)) {
        throw new Error('POOL_RESIZE_CONFLICT');
      }
      this.db
        .prepare(
          `INSERT INTO agent_os_fleet_pools (pool_id, global_max_slots, scheduling_round, updated_at)
           VALUES (?, ?, 0, ?)
           ON CONFLICT(pool_id) DO UPDATE SET global_max_slots = excluded.global_max_slots, updated_at = excluded.updated_at`,
        )
        .run(input.poolId.trim(), input.globalMaxSlots, now);
    });
  }

  async registerTenant(policy: FleetTenantPolicy): Promise<void> {
    if (
      !policy.poolId?.trim() ||
      !policy.tenantId?.trim() ||
      !validatePosInt(policy.maxSlots) ||
      !validatePosInt(policy.weight) ||
      !validatePosInt(policy.maxWaitRounds)
    ) {
      throw new Error('INVALID_TENANT_POLICY');
    }
    const now = new Date().toISOString();
    this.withTx(() => {
      const usage = this.db.prepare(TENANT_USAGE_SQL).get(policy.poolId.trim(), policy.tenantId.trim());
      if (Number(usage?.used) > policy.maxSlots) throw new Error('TENANT_RESIZE_CONFLICT');
      this.db
        .prepare(
          `INSERT INTO agent_os_fleet_tenants
             (pool_id, tenant_id, max_slots, weight, max_wait_rounds, revoked, revoked_at, deficit_credits, wait_rounds, grants_count, policy_epoch, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, NULL, 0, 0, 0, 1, ?)
           ON CONFLICT(pool_id, tenant_id) DO UPDATE SET
             max_slots = excluded.max_slots,
             weight = excluded.weight,
             max_wait_rounds = excluded.max_wait_rounds,
             updated_at = excluded.updated_at`,
        )
        .run(policy.poolId.trim(), policy.tenantId.trim(), policy.maxSlots, policy.weight, policy.maxWaitRounds, now);
    });
  }

  async enqueueWaiter(input: { poolId: string; tenantId: string; actorId: string; waitId?: string }): Promise<FleetEnqueueResult> {
    if (!input.poolId?.trim() || !input.tenantId?.trim() || !input.actorId?.trim()) {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'poolId, tenantId, and actorId are required.' };
    }
    return this.withTx<FleetEnqueueResult>(() => {
      const pool = this.db.prepare('SELECT scheduling_round FROM agent_os_fleet_pools WHERE pool_id = ?').get(input.poolId);
      if (!pool) return { ok: false, status: 404, code: 'POOL_NOT_FOUND', error: `Pool "${input.poolId}" not found.` };
      const tenant = this.db
        .prepare('SELECT revoked FROM agent_os_fleet_tenants WHERE pool_id = ? AND tenant_id = ?')
        .get(input.poolId, input.tenantId);
      if (!tenant) {
        return { ok: false, status: 404, code: 'TENANT_NOT_REGISTERED', error: `Tenant "${input.tenantId}" is not registered.` };
      }
      if (Number(tenant.revoked) !== 0) {
        return { ok: false, status: 403, code: 'TENANT_REVOKED', error: `Tenant "${input.tenantId}" is revoked.` };
      }
      const maxSeqRow = this.db
        .prepare('SELECT COALESCE(MAX(request_seq), 0) AS max_seq FROM agent_os_fleet_wait_queue WHERE pool_id = ?')
        .get(input.poolId);
      const nextSeq = Number(maxSeqRow?.max_seq ?? 0) + 1;
      const waitId = input.waitId?.trim() || `wait_${randomUUID()}`;
      const round = Number(pool.scheduling_round ?? 0);
      this.db
        .prepare(
          `INSERT INTO agent_os_fleet_wait_queue (wait_id, pool_id, tenant_id, actor_id, request_seq, enqueued_round, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)`,
        )
        .run(waitId, input.poolId, input.tenantId, input.actorId, nextSeq, round, new Date().toISOString());
      return { ok: true, status: 201, waitId, enqueuedRound: round };
    });
  }

  async cancelWaiter(input: { poolId: string; waitId: string }): Promise<{ ok: boolean; cancelled: boolean }> {
    return this.withTx(() => {
      const res = this.db
        .prepare(`UPDATE agent_os_fleet_wait_queue SET status = 'cancelled' WHERE pool_id = ? AND wait_id = ? AND status = 'queued'`)
        .run(input.poolId, input.waitId);
      return { ok: true, cancelled: Number(res.changes ?? 0) > 0 };
    });
  }

  private expireStaleInTx(poolId: string, nowMs: number): string[] {
    const stale = this.db
      .prepare(`SELECT lease_id FROM agent_os_fleet_slot_leases WHERE pool_id = ? AND status = 'active' AND expires_at_ms <= ?`)
      .all(poolId, nowMs);
    const ids = stale.map((r) => String(r.lease_id));
    if (ids.length > 0) {
      const nowIso = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE agent_os_fleet_slot_leases
             SET status = 'fenced', fenced_reason = 'LEASE_EXPIRED', updated_at = ?
           WHERE pool_id = ? AND status = 'active' AND expires_at_ms <= ?`,
        )
        .run(nowIso, poolId, nowMs);
    }
    return ids;
  }

  async expireStaleLeases(input: { poolId: string; nowMs: number }): Promise<{ fencedLeaseIds: string[] }> {
    return this.withTx(() => ({ fencedLeaseIds: this.expireStaleInTx(input.poolId, input.nowMs) }));
  }

  private loadActiveLeasesInTx(poolId: string): InternalLeaseRow[] {
    return this.db
      .prepare(`SELECT * FROM agent_os_fleet_slot_leases WHERE pool_id = ? AND status = 'active' ORDER BY slot_index ASC`)
      .all(poolId)
      .map((r) => ({
        leaseId: String(r.lease_id),
        poolId: String(r.pool_id),
        slotIndex: Number(r.slot_index),
        tenantId: String(r.tenant_id),
        actorId: String(r.actor_id),
        schedulerId: String(r.scheduler_id),
        leaseEpoch: Number(r.lease_epoch),
        status: String(r.status) as 'active' | 'released' | 'fenced',
        expiresAtMs: Number(r.expires_at_ms),
        fencedReason: r.fenced_reason == null ? null : String(r.fenced_reason),
      }));
  }

  async dispatchNextFairSlot(input: {
    poolId: string;
    schedulerId: string;
    nowMs: number;
    leaseTtlMs: number;
  }): Promise<FleetDispatchResult> {
    return this.withTx<FleetDispatchResult>(() => {
      const pool = this.db
        .prepare('SELECT global_max_slots, scheduling_round FROM agent_os_fleet_pools WHERE pool_id = ?')
        .get(input.poolId);
      if (!pool) return { ok: false, status: 404, code: 'POOL_NOT_FOUND', error: `Pool "${input.poolId}" not found.` };

      this.expireStaleInTx(input.poolId, input.nowMs);
      const globalMax = Number(pool.global_max_slots);
      const nextRound = Number(pool.scheduling_round) + 1;
      const activeLeases = this.loadActiveLeasesInTx(input.poolId);
      const freeSlot = findLowestFreeSlot(globalMax, activeLeases);
      if (freeSlot === null) {
        return { ok: false, status: 429, code: 'SLOT_POOL_EXHAUSTED', error: 'Global worker-slot ceiling reached.' };
      }

      const activeByTenant = new Map<string, number>();
      for (const l of activeLeases) {
        activeByTenant.set(l.tenantId, (activeByTenant.get(l.tenantId) ?? 0) + 1);
      }

      const tenants: InternalTenantRow[] = this.db
        .prepare('SELECT * FROM agent_os_fleet_tenants WHERE pool_id = ? ORDER BY tenant_id ASC')
        .all(input.poolId)
        .map((r) => ({
          tenantId: String(r.tenant_id),
          maxSlots: Number(r.max_slots),
          weight: Number(r.weight),
          maxWaitRounds: Number(r.max_wait_rounds),
          revoked: Number(r.revoked) !== 0,
          deficitCredits: Number(r.deficit_credits),
          waitRounds: Number(r.wait_rounds),
          grantsCount: Number(r.grants_count),
          policyEpoch: Number(r.policy_epoch),
        }));

      const waiters: InternalWaitRow[] = this.db
        .prepare(`SELECT * FROM agent_os_fleet_wait_queue WHERE pool_id = ? AND status = 'queued' ORDER BY request_seq ASC`)
        .all(input.poolId)
        .map((r) => ({
          waitId: String(r.wait_id),
          tenantId: String(r.tenant_id),
          actorId: String(r.actor_id),
          requestSeq: Number(r.request_seq),
          enqueuedRound: Number(r.enqueued_round),
        }));

      const pick = selectNextFairTenant(tenants, waiters, activeByTenant);
      if (!pick) {
        return { ok: false, status: 429, code: 'NO_ELIGIBLE_WAITER', error: 'No eligible tenant waiter under ceiling.' };
      }

      const nowIso = new Date().toISOString();
      const maxEpochRow = this.db
        .prepare('SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch FROM agent_os_fleet_slot_leases WHERE pool_id = ? AND slot_index = ?')
        .get(input.poolId, freeSlot);
      const leaseEpoch = Number(maxEpochRow?.max_epoch ?? 0) + 1;
      const leaseId = `lease_${randomUUID()}`;
      const expiresAtMs = input.nowMs + Math.max(1, Math.trunc(input.leaseTtlMs));

      this.db
        .prepare(`UPDATE agent_os_fleet_wait_queue SET status = 'dispatched' WHERE wait_id = ?`)
        .run(pick.waiter.waitId);
      this.db
        .prepare(
          `INSERT INTO agent_os_fleet_slot_leases
             (lease_id, pool_id, slot_index, tenant_id, actor_id, scheduler_id, lease_epoch, status, expires_at_ms, fenced_reason, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?)`,
        )
        .run(leaseId, input.poolId, freeSlot, pick.winner.tenantId, pick.waiter.actorId, input.schedulerId, leaseEpoch, expiresAtMs, nowIso);

      // Update deficit credits & wait_rounds for every eligible tenant
      const costUnit = tenants.reduce((sum, t) => sum + (pick.eligibleTenantIds.has(t.tenantId) ? t.weight : 0), 0);
      for (const t of tenants) {
        if (!pick.eligibleTenantIds.has(t.tenantId)) continue;
        if (t.tenantId === pick.winner.tenantId) {
          const nextDeficit = Math.max(-costUnit * 2, t.deficitCredits + t.weight - costUnit);
          this.db
            .prepare(
              `UPDATE agent_os_fleet_tenants
                 SET deficit_credits = ?, wait_rounds = 0, grants_count = grants_count + 1, updated_at = ?
               WHERE pool_id = ? AND tenant_id = ?`,
            )
            .run(nextDeficit, nowIso, input.poolId, t.tenantId);
        } else {
          const nextDeficit = Math.min(costUnit * 4, t.deficitCredits + t.weight);
          this.db
            .prepare(
              `UPDATE agent_os_fleet_tenants
                 SET deficit_credits = ?, wait_rounds = wait_rounds + 1, updated_at = ?
               WHERE pool_id = ? AND tenant_id = ?`,
            )
            .run(nextDeficit, nowIso, input.poolId, t.tenantId);
        }
      }

      this.db
        .prepare('UPDATE agent_os_fleet_pools SET scheduling_round = ?, updated_at = ? WHERE pool_id = ?')
        .run(nextRound, nowIso, input.poolId);

      return {
        ok: true,
        status: 201,
        lease: {
          leaseId,
          poolId: input.poolId,
          slotIndex: freeSlot,
          tenantId: pick.winner.tenantId,
          actorId: pick.waiter.actorId,
          schedulerId: input.schedulerId,
          leaseEpoch,
          status: 'active',
          expiresAtMs,
          fencedReason: null,
        },
        waitId: pick.waiter.waitId,
        schedulingRound: nextRound,
        starvationOverrideUsed: pick.starvationOverrideUsed,
      };
    });
  }

  async acquireSlotDirect(input: {
    poolId: string;
    tenantId: string;
    actorId: string;
    schedulerId: string;
    nowMs: number;
    leaseTtlMs: number;
  }): Promise<FleetDispatchResult> {
    return this.withTx<FleetDispatchResult>(() => {
      const pool = this.db
        .prepare('SELECT global_max_slots, scheduling_round FROM agent_os_fleet_pools WHERE pool_id = ?')
        .get(input.poolId);
      if (!pool) return { ok: false, status: 404, code: 'POOL_NOT_FOUND', error: `Pool "${input.poolId}" not found.` };
      const tenant = this.db
        .prepare('SELECT max_slots, revoked FROM agent_os_fleet_tenants WHERE pool_id = ? AND tenant_id = ?')
        .get(input.poolId, input.tenantId);
      if (!tenant) {
        return { ok: false, status: 404, code: 'TENANT_NOT_REGISTERED', error: `Tenant "${input.tenantId}" is not registered.` };
      }
      if (Number(tenant.revoked) !== 0) {
        return { ok: false, status: 403, code: 'TENANT_REVOKED', error: `Tenant "${input.tenantId}" is revoked.` };
      }

      this.expireStaleInTx(input.poolId, input.nowMs);
      const activeLeases = this.loadActiveLeasesInTx(input.poolId);
      const tenantActive = activeLeases.filter((l) => l.tenantId === input.tenantId).length;
      if (tenantActive >= Number(tenant.max_slots)) {
        return { ok: false, status: 429, code: 'TENANT_CEILING_EXCEEDED', error: `Tenant "${input.tenantId}" reached maxSlots ceiling.` };
      }
      const freeSlot = findLowestFreeSlot(Number(pool.global_max_slots), activeLeases);
      if (freeSlot === null) {
        return { ok: false, status: 429, code: 'SLOT_POOL_EXHAUSTED', error: 'Global worker-slot ceiling reached.' };
      }

      if (this.db.prepare(ELIGIBLE_QUEUE_SQL).get(input.poolId)) {
        return { ok: false, status: 429, code: 'FAIR_QUEUE_PENDING', error: 'Dispatch eligible queued work first.' };
      }

      const nowIso = new Date().toISOString();
      const nextRound = Number(pool.scheduling_round) + 1;
      const maxEpochRow = this.db
        .prepare('SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch FROM agent_os_fleet_slot_leases WHERE pool_id = ? AND slot_index = ?')
        .get(input.poolId, freeSlot);
      const leaseEpoch = Number(maxEpochRow?.max_epoch ?? 0) + 1;
      const leaseId = `lease_${randomUUID()}`;
      const expiresAtMs = input.nowMs + Math.max(1, Math.trunc(input.leaseTtlMs));

      this.db
        .prepare(
          `INSERT INTO agent_os_fleet_slot_leases
             (lease_id, pool_id, slot_index, tenant_id, actor_id, scheduler_id, lease_epoch, status, expires_at_ms, fenced_reason, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?)`,
        )
        .run(leaseId, input.poolId, freeSlot, input.tenantId, input.actorId, input.schedulerId, leaseEpoch, expiresAtMs, nowIso);
      this.db
        .prepare('UPDATE agent_os_fleet_tenants SET grants_count = grants_count + 1, wait_rounds = 0, updated_at = ? WHERE pool_id = ? AND tenant_id = ?')
        .run(nowIso, input.poolId, input.tenantId);
      this.db
        .prepare('UPDATE agent_os_fleet_pools SET scheduling_round = ?, updated_at = ? WHERE pool_id = ?')
        .run(nextRound, nowIso, input.poolId);

      return {
        ok: true,
        status: 201,
        lease: {
          leaseId,
          poolId: input.poolId,
          slotIndex: freeSlot,
          tenantId: input.tenantId,
          actorId: input.actorId,
          schedulerId: input.schedulerId,
          leaseEpoch,
          status: 'active',
          expiresAtMs,
          fencedReason: null,
        },
        waitId: null,
        schedulingRound: nextRound,
        starvationOverrideUsed: false,
      };
    });
  }

  async releaseSlot(input: { poolId: string; leaseId: string; schedulerId?: string }): Promise<{ ok: boolean; released: boolean }> {
    return this.withTx(() => {
      const res = this.db
        .prepare(`UPDATE agent_os_fleet_slot_leases SET status = 'released', updated_at = ? WHERE pool_id = ? AND lease_id = ? AND status = 'active'
          AND (? IS NULL OR scheduler_id = ?)`)
        .run(new Date().toISOString(), input.poolId, input.leaseId, input.schedulerId ?? null, input.schedulerId ?? null);
      return { ok: true, released: Number(res.changes ?? 0) > 0 };
    });
  }

  async assertActiveLease(input: { poolId: string; leaseId: string; leaseEpoch: number; nowMs: number }): Promise<FleetLeaseCheckResult> {
    return this.withTx<FleetLeaseCheckResult>(() => {
      this.expireStaleInTx(input.poolId, input.nowMs);
      const row = this.db
        .prepare('SELECT * FROM agent_os_fleet_slot_leases WHERE pool_id = ? AND lease_id = ?')
        .get(input.poolId, input.leaseId);
      if (!row) {
        return { ok: false, status: 404, code: 'LEASE_NOT_FOUND', error: `Lease "${input.leaseId}" not found.` };
      }
      const tenant = this.db
        .prepare('SELECT revoked FROM agent_os_fleet_tenants WHERE pool_id = ? AND tenant_id = ?')
        .get(input.poolId, String(row.tenant_id));
      if (tenant && Number(tenant.revoked) !== 0) {
        return { ok: false, status: 403, code: 'TENANT_REVOKED', error: 'Tenant has been revoked.' };
      }
      if (String(row.status) !== 'active' || Number(row.lease_epoch) !== input.leaseEpoch) {
        return {
          ok: false,
          status: 409,
          code: 'WORK_UNIT_FENCED',
          error: `Lease "${input.leaseId}" is fenced (${String(row.fenced_reason ?? row.status)}).`,
        };
      }
      return {
        ok: true,
        status: 200,
        lease: {
          leaseId: String(row.lease_id),
          poolId: String(row.pool_id),
          slotIndex: Number(row.slot_index),
          tenantId: String(row.tenant_id),
          actorId: String(row.actor_id),
          schedulerId: String(row.scheduler_id),
          leaseEpoch: Number(row.lease_epoch),
          status: 'active',
          expiresAtMs: Number(row.expires_at_ms),
          fencedReason: null,
        },
      };
    });
  }

  async revokeTenant(input: { poolId: string; tenantId: string; reason?: string }): Promise<{
    revoked: boolean;
    fencedLeaseIds: string[];
    purgedWaitIds: string[];
    policyEpoch: number;
  }> {
    return this.withTx(() => {
      const nowIso = new Date().toISOString();
      const reason = input.reason?.trim() || 'TENANT_REVOKED';
      const activeLeases = this.db
        .prepare(`SELECT lease_id FROM agent_os_fleet_slot_leases WHERE pool_id = ? AND tenant_id = ? AND status = 'active'`)
        .all(input.poolId, input.tenantId);
      const queuedWaits = this.db
        .prepare(`SELECT wait_id FROM agent_os_fleet_wait_queue WHERE pool_id = ? AND tenant_id = ? AND status = 'queued'`)
        .all(input.poolId, input.tenantId);

      this.db
        .prepare(
          `UPDATE agent_os_fleet_tenants
             SET revoked = 1, revoked_at = ?, policy_epoch = policy_epoch + 1, updated_at = ?
           WHERE pool_id = ? AND tenant_id = ?`,
        )
        .run(nowIso, nowIso, input.poolId, input.tenantId);
      this.db
        .prepare(
          `UPDATE agent_os_fleet_slot_leases
             SET status = 'fenced', fenced_reason = ?, updated_at = ?
           WHERE pool_id = ? AND tenant_id = ? AND status = 'active'`,
        )
        .run(reason, nowIso, input.poolId, input.tenantId);
      this.db
        .prepare(
          `UPDATE agent_os_fleet_wait_queue
             SET status = 'revoked'
           WHERE pool_id = ? AND tenant_id = ? AND status = 'queued'`,
        )
        .run(input.poolId, input.tenantId);

      const tRow = this.db
        .prepare('SELECT policy_epoch FROM agent_os_fleet_tenants WHERE pool_id = ? AND tenant_id = ?')
        .get(input.poolId, input.tenantId);

      return {
        revoked: Boolean(tRow),
        fencedLeaseIds: activeLeases.map((r) => String(r.lease_id)),
        purgedWaitIds: queuedWaits.map((r) => String(r.wait_id)),
        policyEpoch: Number(tRow?.policy_epoch ?? 0),
      };
    });
  }

  async getPoolSnapshot(poolId: string): Promise<FleetPoolSnapshot | null> {
    const pool = this.db.prepare('SELECT * FROM agent_os_fleet_pools WHERE pool_id = ?').get(poolId);
    if (!pool) return null;
    const activeLeases = this.loadActiveLeasesInTx(poolId);
    const activeByTenant = new Map<string, number>();
    for (const l of activeLeases) {
      activeByTenant.set(l.tenantId, (activeByTenant.get(l.tenantId) ?? 0) + 1);
    }
    const queuedWaiters = this.db
      .prepare(`SELECT wait_id, tenant_id, actor_id, enqueued_round FROM agent_os_fleet_wait_queue WHERE pool_id = ? AND status = 'queued' ORDER BY request_seq ASC`)
      .all(poolId)
      .map((r) => ({
        waitId: String(r.wait_id),
        tenantId: String(r.tenant_id),
        actorId: String(r.actor_id),
        enqueuedRound: Number(r.enqueued_round),
      }));
    const tenants = this.db
      .prepare('SELECT * FROM agent_os_fleet_tenants WHERE pool_id = ? ORDER BY tenant_id ASC')
      .all(poolId)
      .map((r) => ({
        tenantId: String(r.tenant_id),
        maxSlots: Number(r.max_slots),
        weight: Number(r.weight),
        maxWaitRounds: Number(r.max_wait_rounds),
        revoked: Number(r.revoked) !== 0,
        deficitCredits: Number(r.deficit_credits),
        waitRounds: Number(r.wait_rounds),
        grantsCount: Number(r.grants_count),
        policyEpoch: Number(r.policy_epoch),
        activeSlots: activeByTenant.get(String(r.tenant_id)) ?? 0,
      }));
    return {
      poolId: String(pool.pool_id),
      globalMaxSlots: Number(pool.global_max_slots),
      schedulingRound: Number(pool.scheduling_round),
      activeLeases,
      queuedWaiters,
      tenants,
    };
  }
}

// ── Live PostgreSQL 16+ implementation (`pg_advisory_xact_lock` + `FOR UPDATE`) ──

export class PostgresFleetFairnessPlane implements FleetFairnessPlane {
  readonly backend = 'postgres' as const;
  private readonly pool: PgConnectionPoolLike;

  constructor(pool: PgConnectionPoolLike) {
    this.pool = pool;
  }

  private async withTx<T>(lockScope: string, fn: (client: PgQueryClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [computePgAdvisoryLockKey(`fleet_fairness:${lockScope.trim()}`)]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async initializeSchema(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(POSTGRES_FLEET_FAIRNESS_SCHEMA_SQL);
    } finally {
      client.release();
    }
  }

  async configurePool(input: { poolId: string; globalMaxSlots: number }): Promise<void> {
    if (!input.poolId?.trim() || !validatePosInt(input.globalMaxSlots)) {
      throw new Error('INVALID_POOL_CONFIG');
    }
    await this.withTx(input.poolId, async (client) => {
      if ((await client.query(pgParams(POOL_CONFLICT_SQL), [input.poolId.trim(), input.globalMaxSlots])).rows.length) {
        throw new Error('POOL_RESIZE_CONFLICT');
      }
      await client.query(
        `INSERT INTO agent_os_fleet_pools (pool_id, global_max_slots, scheduling_round, updated_at)
         VALUES ($1, $2, 0, NOW())
         ON CONFLICT (pool_id) DO UPDATE SET global_max_slots = EXCLUDED.global_max_slots, updated_at = NOW()`,
        [input.poolId.trim(), input.globalMaxSlots],
      );
    });
  }

  async registerTenant(policy: FleetTenantPolicy): Promise<void> {
    if (
      !policy.poolId?.trim() ||
      !policy.tenantId?.trim() ||
      !validatePosInt(policy.maxSlots) ||
      !validatePosInt(policy.weight) ||
      !validatePosInt(policy.maxWaitRounds)
    ) {
      throw new Error('INVALID_TENANT_POLICY');
    }
    await this.withTx(policy.poolId, async (client) => {
      const usage = (await client.query(pgParams(TENANT_USAGE_SQL), [policy.poolId.trim(), policy.tenantId.trim()])).rows[0];
      if (Number(usage?.used) > policy.maxSlots) throw new Error('TENANT_RESIZE_CONFLICT');
      await client.query(
        `INSERT INTO agent_os_fleet_tenants
           (pool_id, tenant_id, max_slots, weight, max_wait_rounds, revoked, revoked_at, deficit_credits, wait_rounds, grants_count, policy_epoch, updated_at)
         VALUES ($1, $2, $3, $4, $5, FALSE, NULL, 0, 0, 0, 1, NOW())
         ON CONFLICT (pool_id, tenant_id) DO UPDATE SET
           max_slots = EXCLUDED.max_slots,
           weight = EXCLUDED.weight,
           max_wait_rounds = EXCLUDED.max_wait_rounds,
           updated_at = NOW()`,
        [policy.poolId.trim(), policy.tenantId.trim(), policy.maxSlots, policy.weight, policy.maxWaitRounds],
      );
    });
  }

  async enqueueWaiter(input: { poolId: string; tenantId: string; actorId: string; waitId?: string }): Promise<FleetEnqueueResult> {
    if (!input.poolId?.trim() || !input.tenantId?.trim() || !input.actorId?.trim()) {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'poolId, tenantId, and actorId are required.' };
    }
    return this.withTx<FleetEnqueueResult>(input.poolId, async (client) => {
      const pRes = await client.query('SELECT scheduling_round FROM agent_os_fleet_pools WHERE pool_id = $1 FOR UPDATE', [input.poolId]);
      if (pRes.rows.length === 0) return { ok: false, status: 404, code: 'POOL_NOT_FOUND', error: `Pool "${input.poolId}" not found.` };
      const tRes = await client.query(
        'SELECT revoked FROM agent_os_fleet_tenants WHERE pool_id = $1 AND tenant_id = $2 FOR UPDATE',
        [input.poolId, input.tenantId],
      );
      if (tRes.rows.length === 0) {
        return { ok: false, status: 404, code: 'TENANT_NOT_REGISTERED', error: `Tenant "${input.tenantId}" is not registered.` };
      }
      if (Boolean(tRes.rows[0]?.revoked)) {
        return { ok: false, status: 403, code: 'TENANT_REVOKED', error: `Tenant "${input.tenantId}" is revoked.` };
      }
      const waitId = input.waitId?.trim() || `wait_${randomUUID()}`;
      const round = Number(pRes.rows[0]?.scheduling_round ?? 0);
      await client.query(
        `INSERT INTO agent_os_fleet_wait_queue (wait_id, pool_id, tenant_id, actor_id, enqueued_round, status, created_at)
         VALUES ($1, $2, $3, $4, $5, 'queued', NOW())`,
        [waitId, input.poolId, input.tenantId, input.actorId, round],
      );
      return { ok: true, status: 201, waitId, enqueuedRound: round };
    });
  }

  async cancelWaiter(input: { poolId: string; waitId: string }): Promise<{ ok: boolean; cancelled: boolean }> {
    return this.withTx(input.poolId, async (client) => {
      const res = await client.query(
        `UPDATE agent_os_fleet_wait_queue SET status = 'cancelled' WHERE pool_id = $1 AND wait_id = $2 AND status = 'queued' RETURNING wait_id`,
        [input.poolId, input.waitId],
      );
      return { ok: true, cancelled: res.rows.length > 0 };
    });
  }

  private async expireStaleInTx(client: PgQueryClient, poolId: string, nowMs: number): Promise<string[]> {
    const res = await client.query(
      `UPDATE agent_os_fleet_slot_leases
         SET status = 'fenced', fenced_reason = 'LEASE_EXPIRED', updated_at = NOW()
       WHERE pool_id = $1 AND status = 'active' AND expires_at_ms <= $2
       RETURNING lease_id`,
      [poolId, nowMs],
    );
    return res.rows.map((r) => String(r.lease_id));
  }

  async expireStaleLeases(input: { poolId: string; nowMs: number }): Promise<{ fencedLeaseIds: string[] }> {
    return this.withTx(input.poolId, async (client) => ({
      fencedLeaseIds: await this.expireStaleInTx(client, input.poolId, input.nowMs),
    }));
  }

  private async loadActiveLeasesInTx(client: PgQueryClient, poolId: string): Promise<InternalLeaseRow[]> {
    const res = await client.query(
      `SELECT * FROM agent_os_fleet_slot_leases WHERE pool_id = $1 AND status = 'active' ORDER BY slot_index ASC FOR UPDATE`,
      [poolId],
    );
    return res.rows.map((r) => ({
      leaseId: String(r.lease_id),
      poolId: String(r.pool_id),
      slotIndex: Number(r.slot_index),
      tenantId: String(r.tenant_id),
      actorId: String(r.actor_id),
      schedulerId: String(r.scheduler_id),
      leaseEpoch: Number(r.lease_epoch),
      status: String(r.status) as 'active' | 'released' | 'fenced',
      expiresAtMs: Number(r.expires_at_ms),
      fencedReason: r.fenced_reason == null ? null : String(r.fenced_reason),
    }));
  }

  async dispatchNextFairSlot(input: {
    poolId: string;
    schedulerId: string;
    nowMs: number;
    leaseTtlMs: number;
    lockHoldMsForTest?: number;
  }): Promise<FleetDispatchResult> {
    return this.withTx<FleetDispatchResult>(input.poolId, async (client) => {
      const pRes = await client.query(
        'SELECT global_max_slots, scheduling_round FROM agent_os_fleet_pools WHERE pool_id = $1 FOR UPDATE',
        [input.poolId],
      );
      if (pRes.rows.length === 0) return { ok: false, status: 404, code: 'POOL_NOT_FOUND', error: `Pool "${input.poolId}" not found.` };
      if (input.lockHoldMsForTest && input.lockHoldMsForTest > 0) {
        await new Promise((r) => setTimeout(r, Math.min(250, input.lockHoldMsForTest!)));
      }
      await this.expireStaleInTx(client, input.poolId, input.nowMs);
      const globalMax = Number(pRes.rows[0]!.global_max_slots);
      const nextRound = Number(pRes.rows[0]!.scheduling_round) + 1;
      const activeLeases = await this.loadActiveLeasesInTx(client, input.poolId);
      const freeSlot = findLowestFreeSlot(globalMax, activeLeases);
      if (freeSlot === null) {
        return { ok: false, status: 429, code: 'SLOT_POOL_EXHAUSTED', error: 'Global worker-slot ceiling reached.' };
      }

      const activeByTenant = new Map<string, number>();
      for (const l of activeLeases) {
        activeByTenant.set(l.tenantId, (activeByTenant.get(l.tenantId) ?? 0) + 1);
      }

      const tRes = await client.query(
        'SELECT * FROM agent_os_fleet_tenants WHERE pool_id = $1 ORDER BY tenant_id ASC FOR UPDATE',
        [input.poolId],
      );
      const tenants: InternalTenantRow[] = tRes.rows.map((r) => ({
        tenantId: String(r.tenant_id),
        maxSlots: Number(r.max_slots),
        weight: Number(r.weight),
        maxWaitRounds: Number(r.max_wait_rounds),
        revoked: Boolean(r.revoked),
        deficitCredits: Number(r.deficit_credits),
        waitRounds: Number(r.wait_rounds),
        grantsCount: Number(r.grants_count),
        policyEpoch: Number(r.policy_epoch),
      }));

      const wRes = await client.query(
        `SELECT * FROM agent_os_fleet_wait_queue WHERE pool_id = $1 AND status = 'queued' ORDER BY request_seq ASC FOR UPDATE`,
        [input.poolId],
      );
      const waiters: InternalWaitRow[] = wRes.rows.map((r) => ({
        waitId: String(r.wait_id),
        tenantId: String(r.tenant_id),
        actorId: String(r.actor_id),
        requestSeq: Number(r.request_seq),
        enqueuedRound: Number(r.enqueued_round),
      }));

      const pick = selectNextFairTenant(tenants, waiters, activeByTenant);
      if (!pick) {
        return { ok: false, status: 429, code: 'NO_ELIGIBLE_WAITER', error: 'No eligible tenant waiter under ceiling.' };
      }

      const epRes = await client.query(
        'SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch FROM agent_os_fleet_slot_leases WHERE pool_id = $1 AND slot_index = $2',
        [input.poolId, freeSlot],
      );
      const leaseEpoch = Number(epRes.rows[0]?.max_epoch ?? 0) + 1;
      const leaseId = `lease_${randomUUID()}`;
      const expiresAtMs = input.nowMs + Math.max(1, Math.trunc(input.leaseTtlMs));

      await client.query(`UPDATE agent_os_fleet_wait_queue SET status = 'dispatched' WHERE wait_id = $1`, [pick.waiter.waitId]);
      await client.query(
        `INSERT INTO agent_os_fleet_slot_leases
           (lease_id, pool_id, slot_index, tenant_id, actor_id, scheduler_id, lease_epoch, status, expires_at_ms, fenced_reason, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, NULL, NOW())`,
        [leaseId, input.poolId, freeSlot, pick.winner.tenantId, pick.waiter.actorId, input.schedulerId, leaseEpoch, expiresAtMs],
      );

      const costUnit = tenants.reduce((sum, t) => sum + (pick.eligibleTenantIds.has(t.tenantId) ? t.weight : 0), 0);
      for (const t of tenants) {
        if (!pick.eligibleTenantIds.has(t.tenantId)) continue;
        if (t.tenantId === pick.winner.tenantId) {
          const nextDeficit = Math.max(-costUnit * 2, t.deficitCredits + t.weight - costUnit);
          await client.query(
            `UPDATE agent_os_fleet_tenants
               SET deficit_credits = $1, wait_rounds = 0, grants_count = grants_count + 1, updated_at = NOW()
             WHERE pool_id = $2 AND tenant_id = $3`,
            [nextDeficit, input.poolId, t.tenantId],
          );
        } else {
          const nextDeficit = Math.min(costUnit * 4, t.deficitCredits + t.weight);
          await client.query(
            `UPDATE agent_os_fleet_tenants
               SET deficit_credits = $1, wait_rounds = wait_rounds + 1, updated_at = NOW()
             WHERE pool_id = $2 AND tenant_id = $3`,
            [nextDeficit, input.poolId, t.tenantId],
          );
        }
      }

      await client.query('UPDATE agent_os_fleet_pools SET scheduling_round = $1, updated_at = NOW() WHERE pool_id = $2', [
        nextRound,
        input.poolId,
      ]);

      return {
        ok: true,
        status: 201,
        lease: {
          leaseId,
          poolId: input.poolId,
          slotIndex: freeSlot,
          tenantId: pick.winner.tenantId,
          actorId: pick.waiter.actorId,
          schedulerId: input.schedulerId,
          leaseEpoch,
          status: 'active',
          expiresAtMs,
          fencedReason: null,
        },
        waitId: pick.waiter.waitId,
        schedulingRound: nextRound,
        starvationOverrideUsed: pick.starvationOverrideUsed,
      };
    });
  }

  async acquireSlotDirect(input: {
    poolId: string;
    tenantId: string;
    actorId: string;
    schedulerId: string;
    nowMs: number;
    leaseTtlMs: number;
    lockHoldMsForTest?: number;
  }): Promise<FleetDispatchResult> {
    return this.withTx<FleetDispatchResult>(input.poolId, async (client) => {
      const pRes = await client.query(
        'SELECT global_max_slots, scheduling_round FROM agent_os_fleet_pools WHERE pool_id = $1 FOR UPDATE',
        [input.poolId],
      );
      if (pRes.rows.length === 0) return { ok: false, status: 404, code: 'POOL_NOT_FOUND', error: `Pool "${input.poolId}" not found.` };
      const tRes = await client.query(
        'SELECT max_slots, revoked FROM agent_os_fleet_tenants WHERE pool_id = $1 AND tenant_id = $2 FOR UPDATE',
        [input.poolId, input.tenantId],
      );
      if (tRes.rows.length === 0) {
        return { ok: false, status: 404, code: 'TENANT_NOT_REGISTERED', error: `Tenant "${input.tenantId}" is not registered.` };
      }
      if (Boolean(tRes.rows[0]?.revoked)) {
        return { ok: false, status: 403, code: 'TENANT_REVOKED', error: `Tenant "${input.tenantId}" is revoked.` };
      }
      if (input.lockHoldMsForTest && input.lockHoldMsForTest > 0) {
        await new Promise((r) => setTimeout(r, Math.min(250, input.lockHoldMsForTest!)));
      }

      await this.expireStaleInTx(client, input.poolId, input.nowMs);
      const activeLeases = await this.loadActiveLeasesInTx(client, input.poolId);
      const tenantActive = activeLeases.filter((l) => l.tenantId === input.tenantId).length;
      if (tenantActive >= Number(tRes.rows[0]!.max_slots)) {
        return { ok: false, status: 429, code: 'TENANT_CEILING_EXCEEDED', error: `Tenant "${input.tenantId}" reached maxSlots ceiling.` };
      }
      const freeSlot = findLowestFreeSlot(Number(pRes.rows[0]!.global_max_slots), activeLeases);
      if (freeSlot === null) {
        return { ok: false, status: 429, code: 'SLOT_POOL_EXHAUSTED', error: 'Global worker-slot ceiling reached.' };
      }

      if ((await client.query(pgParams(ELIGIBLE_QUEUE_SQL), [input.poolId])).rows.length) {
        return { ok: false, status: 429, code: 'FAIR_QUEUE_PENDING', error: 'Dispatch eligible queued work first.' };
      }

      const nextRound = Number(pRes.rows[0]!.scheduling_round) + 1;
      const epRes = await client.query(
        'SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch FROM agent_os_fleet_slot_leases WHERE pool_id = $1 AND slot_index = $2',
        [input.poolId, freeSlot],
      );
      const leaseEpoch = Number(epRes.rows[0]?.max_epoch ?? 0) + 1;
      const leaseId = `lease_${randomUUID()}`;
      const expiresAtMs = input.nowMs + Math.max(1, Math.trunc(input.leaseTtlMs));

      await client.query(
        `INSERT INTO agent_os_fleet_slot_leases
           (lease_id, pool_id, slot_index, tenant_id, actor_id, scheduler_id, lease_epoch, status, expires_at_ms, fenced_reason, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, NULL, NOW())`,
        [leaseId, input.poolId, freeSlot, input.tenantId, input.actorId, input.schedulerId, leaseEpoch, expiresAtMs],
      );
      await client.query(
        'UPDATE agent_os_fleet_tenants SET grants_count = grants_count + 1, wait_rounds = 0, updated_at = NOW() WHERE pool_id = $1 AND tenant_id = $2',
        [input.poolId, input.tenantId],
      );
      await client.query('UPDATE agent_os_fleet_pools SET scheduling_round = $1, updated_at = NOW() WHERE pool_id = $2', [
        nextRound,
        input.poolId,
      ]);

      return {
        ok: true,
        status: 201,
        lease: {
          leaseId,
          poolId: input.poolId,
          slotIndex: freeSlot,
          tenantId: input.tenantId,
          actorId: input.actorId,
          schedulerId: input.schedulerId,
          leaseEpoch,
          status: 'active',
          expiresAtMs,
          fencedReason: null,
        },
        waitId: null,
        schedulingRound: nextRound,
        starvationOverrideUsed: false,
      };
    });
  }

  async releaseSlot(input: { poolId: string; leaseId: string; schedulerId?: string }): Promise<{ ok: boolean; released: boolean }> {
    return this.withTx(input.poolId, async (client) => {
      const res = await client.query(
        `UPDATE agent_os_fleet_slot_leases SET status = 'released', updated_at = NOW() WHERE pool_id = $1 AND lease_id = $2 AND status = 'active'
          AND ($3::text IS NULL OR scheduler_id = $3) RETURNING lease_id`,
        [input.poolId, input.leaseId, input.schedulerId ?? null],
      );
      return { ok: true, released: res.rows.length > 0 };
    });
  }

  async assertActiveLease(input: { poolId: string; leaseId: string; leaseEpoch: number; nowMs: number }): Promise<FleetLeaseCheckResult> {
    return this.withTx<FleetLeaseCheckResult>(input.poolId, async (client) => {
      await this.expireStaleInTx(client, input.poolId, input.nowMs);
      const res = await client.query('SELECT * FROM agent_os_fleet_slot_leases WHERE pool_id = $1 AND lease_id = $2', [
        input.poolId,
        input.leaseId,
      ]);
      if (res.rows.length === 0) {
        return { ok: false, status: 404, code: 'LEASE_NOT_FOUND', error: `Lease "${input.leaseId}" not found.` };
      }
      const row = res.rows[0]!;
      const tRes = await client.query('SELECT revoked FROM agent_os_fleet_tenants WHERE pool_id = $1 AND tenant_id = $2', [
        input.poolId,
        String(row.tenant_id),
      ]);
      if (tRes.rows.length > 0 && Boolean(tRes.rows[0]?.revoked)) {
        return { ok: false, status: 403, code: 'TENANT_REVOKED', error: 'Tenant has been revoked.' };
      }
      if (String(row.status) !== 'active' || Number(row.lease_epoch) !== input.leaseEpoch) {
        return {
          ok: false,
          status: 409,
          code: 'WORK_UNIT_FENCED',
          error: `Lease "${input.leaseId}" is fenced (${String(row.fenced_reason ?? row.status)}).`,
        };
      }
      return {
        ok: true,
        status: 200,
        lease: {
          leaseId: String(row.lease_id),
          poolId: String(row.pool_id),
          slotIndex: Number(row.slot_index),
          tenantId: String(row.tenant_id),
          actorId: String(row.actor_id),
          schedulerId: String(row.scheduler_id),
          leaseEpoch: Number(row.lease_epoch),
          status: 'active',
          expiresAtMs: Number(row.expires_at_ms),
          fencedReason: null,
        },
      };
    });
  }

  async revokeTenant(input: { poolId: string; tenantId: string; reason?: string }): Promise<{
    revoked: boolean;
    fencedLeaseIds: string[];
    purgedWaitIds: string[];
    policyEpoch: number;
  }> {
    return this.withTx(input.poolId, async (client) => {
      const reason = input.reason?.trim() || 'TENANT_REVOKED';
      const fRes = await client.query(
        `UPDATE agent_os_fleet_slot_leases
           SET status = 'fenced', fenced_reason = $1, updated_at = NOW()
         WHERE pool_id = $2 AND tenant_id = $3 AND status = 'active'
         RETURNING lease_id`,
        [reason, input.poolId, input.tenantId],
      );
      const wRes = await client.query(
        `UPDATE agent_os_fleet_wait_queue
           SET status = 'revoked'
         WHERE pool_id = $1 AND tenant_id = $2 AND status = 'queued'
         RETURNING wait_id`,
        [input.poolId, input.tenantId],
      );
      const tRes = await client.query(
        `UPDATE agent_os_fleet_tenants
           SET revoked = TRUE, revoked_at = NOW(), policy_epoch = policy_epoch + 1, updated_at = NOW()
         WHERE pool_id = $1 AND tenant_id = $2
         RETURNING policy_epoch`,
        [input.poolId, input.tenantId],
      );
      return {
        revoked: tRes.rows.length > 0,
        fencedLeaseIds: fRes.rows.map((r) => String(r.lease_id)),
        purgedWaitIds: wRes.rows.map((r) => String(r.wait_id)),
        policyEpoch: Number(tRes.rows[0]?.policy_epoch ?? 0),
      };
    });
  }

  async getPoolSnapshot(poolId: string): Promise<FleetPoolSnapshot | null> {
    const client = await this.pool.connect();
    try {
      const pRes = await client.query('SELECT * FROM agent_os_fleet_pools WHERE pool_id = $1', [poolId]);
      if (pRes.rows.length === 0) return null;
      const pool = pRes.rows[0]!;
      const lRes = await client.query(
        `SELECT * FROM agent_os_fleet_slot_leases WHERE pool_id = $1 AND status = 'active' ORDER BY slot_index ASC`,
        [poolId],
      );
      const activeLeases: FleetSlotLease[] = lRes.rows.map((r) => ({
        leaseId: String(r.lease_id),
        poolId: String(r.pool_id),
        slotIndex: Number(r.slot_index),
        tenantId: String(r.tenant_id),
        actorId: String(r.actor_id),
        schedulerId: String(r.scheduler_id),
        leaseEpoch: Number(r.lease_epoch),
        status: 'active',
        expiresAtMs: Number(r.expires_at_ms),
        fencedReason: null,
      }));
      const activeByTenant = new Map<string, number>();
      for (const l of activeLeases) {
        activeByTenant.set(l.tenantId, (activeByTenant.get(l.tenantId) ?? 0) + 1);
      }
      const wRes = await client.query(
        `SELECT wait_id, tenant_id, actor_id, enqueued_round FROM agent_os_fleet_wait_queue WHERE pool_id = $1 AND status = 'queued' ORDER BY request_seq ASC`,
        [poolId],
      );
      const tRes = await client.query('SELECT * FROM agent_os_fleet_tenants WHERE pool_id = $1 ORDER BY tenant_id ASC', [poolId]);
      return {
        poolId: String(pool.pool_id),
        globalMaxSlots: Number(pool.global_max_slots),
        schedulingRound: Number(pool.scheduling_round),
        activeLeases,
        queuedWaiters: wRes.rows.map((r) => ({
          waitId: String(r.wait_id),
          tenantId: String(r.tenant_id),
          actorId: String(r.actor_id),
          enqueuedRound: Number(r.enqueued_round),
        })),
        tenants: tRes.rows.map((r) => ({
          tenantId: String(r.tenant_id),
          maxSlots: Number(r.max_slots),
          weight: Number(r.weight),
          maxWaitRounds: Number(r.max_wait_rounds),
          revoked: Boolean(r.revoked),
          deficitCredits: Number(r.deficit_credits),
          waitRounds: Number(r.wait_rounds),
          grantsCount: Number(r.grants_count),
          policyEpoch: Number(r.policy_epoch),
          activeSlots: activeByTenant.get(String(r.tenant_id)) ?? 0,
        })),
      };
    } finally {
      client.release();
    }
  }
}
