// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * HA Multi-Instance PostgreSQL State Coordinator & Advisory-Lock Fencing
 * (`@agent-os/lobby-server` — Phase 16 / AO-16C).
 *
 * Driver-agnostic (`PgQueryClient` compatible with `pg`, `postgres.js`, Neon, Supabase)
 * providing transactional optimistic-concurrency KV storage and `pg_try_advisory_xact_lock`
 * worker fencing so horizontally scaled Lobby pods never split-brain on M-of-N quorums
 * or FinOps budget reservations.
 */

import { createHash } from 'node:crypto';

export interface PgQueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount?: number;
}

export interface PgQueryClient {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<T>>;
}

export const POSTGRES_LOBBY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_os_lobby_kv (
  namespace TEXT NOT NULL,
  record_key TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (namespace, record_key)
);
CREATE INDEX IF NOT EXISTS idx_agent_os_lobby_kv_ns ON agent_os_lobby_kv (namespace);
`.trim();

export function computePgAdvisoryLockKey(lockName: string): number {
  const hash = createHash('sha256').update(lockName, 'utf8').digest();
  // Signed 32-bit integer safe for pg_try_advisory_xact_lock(int)
  return hash.readInt32BE(0);
}

export interface VersionedLobbyRecord<T = Record<string, unknown>> {
  namespace: string;
  key: string;
  version: number;
  payload: T;
  updatedAt: string;
}

export type FenceExecutionResult<T> =
  | { ok: true; value: T; lockKey: number }
  | { ok: false; code: 'FENCE_LOCK_CONTENDED' | 'TRANSACTION_FAILED'; error: string; lockKey: number };

export type OccUpsertResult<T> =
  | { ok: true; record: VersionedLobbyRecord<T> }
  | { ok: false; code: 'OCC_VERSION_CONFLICT'; currentVersion: number; error: string };

export class PostgresStateCoordinator {
  constructor(private readonly client: PgQueryClient) {}

  async initializeSchema(): Promise<void> {
    await this.client.query(POSTGRES_LOBBY_SCHEMA_SQL);
  }

  /**
   * Execute `fn` inside a PostgreSQL transaction guarded by `pg_try_advisory_xact_lock`.
   * Fails closed with `FENCE_LOCK_CONTENDED` if another pod already holds the fence.
   */
  async withAdvisoryFence<T>(lockName: string, fn: (tx: PgQueryClient) => Promise<T>): Promise<FenceExecutionResult<T>> {
    const lockKey = computePgAdvisoryLockKey(lockName);
    await this.client.query('BEGIN');
    try {
      const lockRes = await this.client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock($1) AS acquired',
        [lockKey],
      );
      const acquired = Boolean(lockRes.rows[0]?.acquired);
      if (!acquired) {
        await this.client.query('ROLLBACK');
        return {
          ok: false,
          code: 'FENCE_LOCK_CONTENDED',
          error: `Advisory fence "${lockName}" (key=${lockKey}) is held by another Lobby instance.`,
          lockKey,
        };
      }
      const value = await fn(this.client);
      await this.client.query('COMMIT');
      return { ok: true, value, lockKey };
    } catch (err) {
      await this.client.query('ROLLBACK').catch(() => {});
      return {
        ok: false,
        code: 'TRANSACTION_FAILED',
        error: (err as Error).message,
        lockKey,
      };
    }
  }

  async getRecord<T = Record<string, unknown>>(
    namespace: string,
    key: string,
  ): Promise<VersionedLobbyRecord<T> | undefined> {
    const res = await this.client.query<{
      namespace: string;
      record_key: string;
      version: number;
      payload: T | string;
      updated_at: string;
    }>(
      'SELECT namespace, record_key, version, payload, updated_at FROM agent_os_lobby_kv WHERE namespace = $1 AND record_key = $2',
      [namespace, key],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    const payload = typeof row.payload === 'string' ? (JSON.parse(row.payload) as T) : row.payload;
    return {
      namespace: row.namespace,
      key: row.record_key,
      version: Number(row.version),
      payload,
      updatedAt: String(row.updated_at),
    };
  }

  /**
   * Optimistic-concurrency upsert: pass `expectedVersion: 0` for new records or the
   * exact current version for updates. Returns `OCC_VERSION_CONFLICT` if stale.
   */
  async upsertVersionedRecord<T = Record<string, unknown>>(
    namespace: string,
    key: string,
    expectedVersion: number,
    payload: T,
    nowIso = new Date().toISOString(),
  ): Promise<OccUpsertResult<T>> {
    const existing = await this.getRecord<T>(namespace, key);
    const currentVersion = existing?.version ?? 0;
    if (currentVersion !== expectedVersion) {
      return {
        ok: false,
        code: 'OCC_VERSION_CONFLICT',
        currentVersion,
        error: `OCC conflict on ${namespace}/${key}: expected version ${expectedVersion}, actual ${currentVersion}.`,
      };
    }

    const nextVersion = currentVersion + 1;
    await this.client.query(
      `INSERT INTO agent_os_lobby_kv (namespace, record_key, version, payload, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (namespace, record_key) DO UPDATE
       SET version = $3, payload = $4, updated_at = $5`,
      [namespace, key, nextVersion, JSON.stringify(payload), nowIso],
    );

    return {
      ok: true,
      record: {
        namespace,
        key,
        version: nextVersion,
        payload,
        updatedAt: nowIso,
      },
    };
  }
}

/**
 * Shared in-process PostgreSQL contract simulator for deterministic multi-pod unit & CI tests
 * without requiring an external Postgres daemon. Supports advisory locks and transactional KV.
 */
export class InMemoryPgCluster {
  readonly activeLocks = new Set<number>();
  readonly rows = new Map<string, { namespace: string; record_key: string; version: number; payload: string; updated_at: string }>();

  createPodClient(): PgQueryClient {
    const heldByThisPod = new Set<number>();
    const cluster = this;

    return {
      async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<PgQueryResult<T>> {
        const trimmed = sql.trim().toUpperCase();
        if (trimmed.startsWith('CREATE TABLE')) {
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'BEGIN') {
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
          for (const k of heldByThisPod) cluster.activeLocks.delete(k);
          heldByThisPod.clear();
          return { rows: [], rowCount: 0 };
        }
        if (trimmed.includes('PG_TRY_ADVISORY_XACT_LOCK')) {
          const lockKey = Number(params[0]);
          if (cluster.activeLocks.has(lockKey)) {
            return { rows: [{ acquired: false } as unknown as T], rowCount: 1 };
          }
          cluster.activeLocks.add(lockKey);
          heldByThisPod.add(lockKey);
          return { rows: [{ acquired: true } as unknown as T], rowCount: 1 };
        }
        if (trimmed.startsWith('SELECT NAMESPACE, RECORD_KEY')) {
          const composite = `${String(params[0])}::${String(params[1])}`;
          const row = cluster.rows.get(composite);
          return { rows: row ? [row as unknown as T] : [], rowCount: row ? 1 : 0 };
        }
        if (trimmed.startsWith('INSERT INTO AGENT_OS_LOBBY_KV')) {
          const [ns, rk, ver, payload, updatedAt] = params;
          const composite = `${String(ns)}::${String(rk)}`;
          cluster.rows.set(composite, {
            namespace: String(ns),
            record_key: String(rk),
            version: Number(ver),
            payload: String(payload),
            updated_at: String(updatedAt),
          });
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unsupported SQL in InMemoryPgCluster: ${sql}`);
      },
    };
  }
}
