// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Single Authoritative Order & Budget Reservation Engine (`@agent-os-protocol/concordium-commerce`, Phase 36 / v5.0.0).
 *
 * Guarantees:
 *  1. Transactional SQLite WAL (`BEGIN IMMEDIATE`) persistence across instances and OS processes:
 *     two separate instances or processes opening the same ledger cannot produce conflicting
 *     reservations, overwrite records, or miss a freeze.
 *  2. Payer-wide available balance accounting across all budgets sharing `(network, payerAddress)`,
 *     deducting BOTH prior purchase holds AND prior same-asset fee holds.
 *  3. Budget usage (settled spend, order count, open holds) survives policy edits, connector rotations,
 *     restarts, and UTC midnight rollovers. Policy edits invalidate superseded pending approvals AND
 *     un-submitted reserved orders.
 *  4. Mandatory owner cryptographic verification in production (`requireCryptographicVerification`),
 *     plus signing-boundary re-checks in `markSubmitted()` against current policy version, freeze,
 *     quote expiry, policy expiry, and finalized payer binding.
 *  5. Strict lifecycle separation: `quoted` -> `approval_pending` -> `authorized` -> `reserved` ->
 *     `submitted` -> `settled` -> `delivered`, plus `recovery_pending`, `paid_delivery_pending`,
 *     `failed_before_submit`, and `failed_onchain` (reconciling burned gas).
 *  6. Out-of-band owner approval only: requires explicit `'approve' | 'reject'` + fresh owner evidence
 *     bound to a single-use challenge; voice/chat/model origins are rejected fail-closed.
 *  7. Private delivery by default: issues expiring opaque retrieval tokens; never leaks prompts publicly.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import {
  SPEND_CONTROL_ERROR_CODES,
  evaluateSpendControlDecision,
  validateSpendControlPolicy,
  type PinnedUsdRate,
  type SignedSpendControlPolicy,
  type SpendOrderQuoteForDecision,
} from './spend-control-policy.js';
import { validatePngImageBytes } from './png-validator.js';
import { ensureSharedSqliteFile } from './shared-sqlite-file.js';

interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

const requireSqlite = createRequire(import.meta.url);

function loadNodeSqliteModule(): { DatabaseSync: new (path: string) => DatabaseSyncLike } | null {
  try {
    return requireSqlite('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
  } catch (err: any) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    if (
      code === 'ERR_UNKNOWN_BUILTIN_MODULE' ||
      code === 'MODULE_NOT_FOUND' ||
      msg.includes("No such built-in module: node:sqlite") ||
      msg.includes("Cannot find module 'node:sqlite'")
    ) {
      return null;
    }
    throw err;
  }
}

function tryOpenOrderEngineDb(dbPath: string): { available: false; db: null } | { available: true; db: DatabaseSyncLike } {
  const mod = loadNodeSqliteModule();
  if (!mod) return { available: false, db: null };
  // Shared setgid ledger dir: make the file group-writable before SQLite creates it as 0640.
  ensureSharedSqliteFile(dbPath);
  // Never silently swallow a real database-open/corruption error when node:sqlite IS available!
  return { available: true, db: new mod.DatabaseSync(dbPath) };
}

export function resolveOrderEngineStorePaths(persistPath?: string): {
  sqlitePath: string;
  lockedFilePath?: string;
} {
  if (!persistPath) return { sqlitePath: ':memory:' };
  if (persistPath.endsWith('.json')) {
    return { sqlitePath: `${persistPath}.sqlite`, lockedFilePath: persistPath };
  }
  return { sqlitePath: persistPath, lockedFilePath: `${persistPath}.json` };
}

function canonicalLedgerStateDigest(state: LegacyJsonPersistedState): string {
  const sortedBudgets = Object.keys(state.budgets)
    .sort()
    .map((k) => [k, state.budgets[k]]);
  const sortedOrders = Object.keys(state.orders)
    .sort()
    .map((k) => [k, state.orders[k]]);
  const sortedIdem = Object.keys(state.idempotencyIndex)
    .sort()
    .map((k) => [k, state.idempotencyIndex[k]]);
  return createHash('sha256')
    .update(JSON.stringify({ budgets: sortedBudgets, orders: sortedOrders, idempotencyIndex: sortedIdem }))
    .digest('hex');
}

function loadValidatedLockedJsonState(filePath: string): LegacyJsonPersistedState | null {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return null;
  let parsed: LegacyJsonPersistedState;
  try {
    parsed = JSON.parse(raw) as LegacyJsonPersistedState;
  } catch (err) {
    throw new Error(
      `ORDER_LEDGER_CORRUPT_STORE: Could not parse JSON order ledger at "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsed?.schema !== 'agent-os-order-engine-state/v1') {
    throw new Error(`ORDER_LEDGER_CORRUPT_STORE: Unsupported order ledger schema in "${filePath}".`);
  }
  return {
    schema: 'agent-os-order-engine-state/v1',
    budgets: parsed.budgets || {},
    orders: parsed.orders || {},
    idempotencyIndex: parsed.idempotencyIndex || {},
  };
}

function isLedgerStateNonEmpty(state: LegacyJsonPersistedState | null): boolean {
  if (!state) return false;
  return (
    Object.keys(state.budgets).length > 0 ||
    Object.keys(state.orders).length > 0 ||
    Object.keys(state.idempotencyIndex).length > 0
  );
}

export type HostedTaskBoundaryDecision = 'stopped' | 'committed';

export interface HostedTaskOriginalRequestTerms {
  budgetId: string;
  agentDid: string;
  serviceSlug: string;
  prompt: string;
  externalEndpointUrl?: string;
  agentName?: string;
  style?: string;
  requestedDelaySeconds?: number;
  requestedScheduledForIso?: string;
}

export interface HostedTaskIntentRecord {
  ownerDid: string;
  intentId: string;
  taskId: string;
  budgetId: string;
  agentDid: string;
  termsDigest: string;
  terms: HostedTaskOriginalRequestTerms;
  orderId?: string;
  createdAt: string;
  updatedAt: string;
}

export function computeHostedTaskTermsDigest(terms: HostedTaskOriginalRequestTerms): string {
  return sha256Hex({
    budgetId: terms.budgetId,
    agentDid: terms.agentDid,
    serviceSlug: terms.serviceSlug,
    prompt: terms.prompt,
    externalEndpointUrl: terms.externalEndpointUrl ?? null,
    agentName: terms.agentName ?? null,
    style: terms.style ?? null,
    requestedDelaySeconds: terms.requestedDelaySeconds ?? 0,
    requestedScheduledForIso: terms.requestedScheduledForIso ?? null,
  });
}

interface OrderLedgerBackend {
  readonly kind: 'sqlite-wal' | 'locked-file';
  runImmediateTx<T>(fn: () => T): T;
  loadBudget(budgetId: string): AuthoritativeBudgetState | null;
  saveBudget(budget: AuthoritativeBudgetState): void;
  loadOrder(orderId: string): AuthoritativeOrderRecord | null;
  saveOrder(order: AuthoritativeOrderRecord): void;
  loadIdempotency(idemKey: string): string | null;
  saveIdempotency(idemKey: string, orderId: string): void;
  listActiveHoldOrdersForBudget(budgetId: string): AuthoritativeOrderRecord[];
  listActiveHoldOrdersForPayer(network: string, payerAddress: string): AuthoritativeOrderRecord[];
  listOpenOrdersForBudget(budgetId: string): AuthoritativeOrderRecord[];
  listOrdersForBudget(budgetId: string, ownerDid?: string): AuthoritativeOrderRecord[];
  listOrdersByStatus(status: AuthoritativeOrderStatus): AuthoritativeOrderRecord[];
  listBudgetIdsForOwner(ownerDid?: string): string[];
  loadHostedTaskBoundary(taskId: string): HostedTaskBoundaryDecision | null;
  saveHostedTaskBoundaryIfAbsent(taskId: string, decision: HostedTaskBoundaryDecision, orderId: string | undefined, recordedAt: string): HostedTaskBoundaryDecision;
  loadHostedTaskIntent(ownerDid: string, intentId: string): HostedTaskIntentRecord | null;
  saveHostedTaskIntent(record: HostedTaskIntentRecord): void;
  findHostedOrderByOwnerIntent(ownerDid: string, intentId: string): AuthoritativeOrderRecord | null;
  close(): void;
}

class SqliteOrderLedgerBackend implements OrderLedgerBackend {
  readonly kind = 'sqlite-wal' as const;
  private closed = false;

  constructor(private readonly db: DatabaseSyncLike, legacyJsonPath?: string) {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS budgets (
        budget_id TEXT PRIMARY KEY,
        owner_did TEXT NOT NULL,
        network TEXT NOT NULL,
        payer_address TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_budgets_owner ON budgets(owner_did);
      CREATE INDEX IF NOT EXISTS idx_budgets_payer ON budgets(network, payer_address);

      CREATE TABLE IF NOT EXISTS orders (
        order_id TEXT PRIMARY KEY,
        budget_id TEXT NOT NULL,
        owner_did TEXT NOT NULL,
        network TEXT NOT NULL,
        payer_address TEXT NOT NULL,
        status TEXT NOT NULL,
        reservation_active INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_orders_budget ON orders(budget_id);
      CREATE INDEX IF NOT EXISTS idx_orders_payer_active ON orders(network, payer_address, reservation_active);

      CREATE TABLE IF NOT EXISTS idempotency_index (
        idem_key TEXT PRIMARY KEY,
        order_id TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hosted_task_boundaries (
        task_id TEXT PRIMARY KEY,
        decision TEXT NOT NULL CHECK (decision IN ('stopped', 'committed')),
        order_id TEXT,
        recorded_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hosted_task_intents (
        owner_did TEXT NOT NULL,
        intent_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        budget_id TEXT NOT NULL,
        agent_did TEXT NOT NULL,
        terms_digest TEXT NOT NULL,
        terms_json TEXT NOT NULL,
        order_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_did, intent_id)
      );
      CREATE INDEX IF NOT EXISTS idx_hosted_task_intents_task ON hosted_task_intents(task_id);
      CREATE INDEX IF NOT EXISTS idx_orders_owner_created ON orders(owner_did, created_at);
    `);
    if (legacyJsonPath && existsSync(legacyJsonPath)) {
      this.migrateLegacyJsonIfEmpty(legacyJsonPath);
    }
  }

  private exportStateSnapshot(): LegacyJsonPersistedState {
    const budgets: Record<string, AuthoritativeBudgetState> = {};
    for (const row of this.db.prepare('SELECT payload_json FROM budgets').all()) {
      if (typeof row.payload_json === 'string') {
        const b = JSON.parse(row.payload_json) as AuthoritativeBudgetState;
        budgets[b.budgetId] = b;
      }
    }
    const orders: Record<string, AuthoritativeOrderRecord> = {};
    for (const row of this.db.prepare('SELECT payload_json FROM orders').all()) {
      if (typeof row.payload_json === 'string') {
        const o = JSON.parse(row.payload_json) as AuthoritativeOrderRecord;
        orders[o.orderId] = o;
      }
    }
    const idempotencyIndex: Record<string, string> = {};
    for (const row of this.db.prepare('SELECT idem_key, order_id FROM idempotency_index').all()) {
      if (typeof row.idem_key === 'string' && typeof row.order_id === 'string') {
        idempotencyIndex[row.idem_key] = row.order_id;
      }
    }
    return {
      schema: 'agent-os-order-engine-state/v1',
      budgets,
      orders,
      idempotencyIndex,
    };
  }

  private migrateLegacyJsonIfEmpty(legacyJsonPath: string): void {
    const jsonState = loadValidatedLockedJsonState(legacyJsonPath);
    if (!isLedgerStateNonEmpty(jsonState) || !jsonState) return;
    const sqliteState = this.exportStateSnapshot();
    if (isLedgerStateNonEmpty(sqliteState)) {
      const jsonDigest = canonicalLedgerStateDigest(jsonState);
      const sqliteDigest = canonicalLedgerStateDigest(sqliteState);
      if (jsonDigest !== sqliteDigest) {
        throw new Error(
          `${ORDER_ENGINE_ERROR_CODES.AMBIGUOUS_DUAL_STORE}: Both SQLite and JSON order ledgers are non-empty and diverged (${legacyJsonPath}). Refusing to start; run "agent-os pay migrate-ledger" to reconcile.`,
        );
      }
      return;
    }
    this.runImmediateTx(() => {
      for (const b of Object.values(jsonState.budgets)) this.saveBudget(b);
      for (const o of Object.values(jsonState.orders)) this.saveOrder(o);
      for (const [k, oid] of Object.entries(jsonState.idempotencyIndex)) {
        this.saveIdempotency(k, oid);
      }
    });
  }

  runImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // already rolled back
      }
      throw err;
    }
  }

  loadBudget(budgetId: string): AuthoritativeBudgetState | null {
    const row = this.db.prepare('SELECT payload_json FROM budgets WHERE budget_id = ?').get(budgetId);
    if (!row || typeof row.payload_json !== 'string') return null;
    return JSON.parse(row.payload_json) as AuthoritativeBudgetState;
  }

  saveBudget(b: AuthoritativeBudgetState): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO budgets(budget_id, owner_did, network, payer_address, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(b.budgetId, b.policy.ownerDid, b.policy.network, b.policy.payerAddress, b.updatedAt, JSON.stringify(b));
  }

  loadOrder(orderId: string): AuthoritativeOrderRecord | null {
    const row = this.db.prepare('SELECT payload_json FROM orders WHERE order_id = ?').get(orderId);
    if (!row || typeof row.payload_json !== 'string') return null;
    return JSON.parse(row.payload_json) as AuthoritativeOrderRecord;
  }

  saveOrder(o: AuthoritativeOrderRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO orders(order_id, budget_id, owner_did, network, payer_address, status, reservation_active, created_at, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        o.orderId,
        o.budgetId,
        o.ownerDid,
        o.quote.network,
        o.payerAddress,
        o.status,
        o.reservationActive ? 1 : 0,
        o.createdAt,
        o.updatedAt,
        JSON.stringify(o),
      );
  }

  loadIdempotency(idemKey: string): string | null {
    const row = this.db.prepare('SELECT order_id FROM idempotency_index WHERE idem_key = ?').get(idemKey);
    return row && typeof row.order_id === 'string' ? row.order_id : null;
  }

  saveIdempotency(idemKey: string, orderId: string): void {
    this.db.prepare('INSERT OR REPLACE INTO idempotency_index(idem_key, order_id) VALUES (?, ?)').run(idemKey, orderId);
  }

  listActiveHoldOrdersForBudget(budgetId: string): AuthoritativeOrderRecord[] {
    return this.db
      .prepare('SELECT payload_json FROM orders WHERE budget_id = ? AND reservation_active = 1')
      .all(budgetId)
      .filter((r) => typeof r.payload_json === 'string')
      .map((r) => JSON.parse(r.payload_json as string) as AuthoritativeOrderRecord);
  }

  listActiveHoldOrdersForPayer(network: string, payerAddress: string): AuthoritativeOrderRecord[] {
    return this.db
      .prepare('SELECT payload_json FROM orders WHERE network = ? AND payer_address = ? AND reservation_active = 1')
      .all(network, payerAddress)
      .filter((r) => typeof r.payload_json === 'string')
      .map((r) => JSON.parse(r.payload_json as string) as AuthoritativeOrderRecord);
  }

  listOpenOrdersForBudget(budgetId: string): AuthoritativeOrderRecord[] {
    return this.db
      .prepare("SELECT payload_json FROM orders WHERE budget_id = ? AND status IN ('approval_pending', 'reserved', 'authorized')")
      .all(budgetId)
      .filter((r) => typeof r.payload_json === 'string')
      .map((r) => JSON.parse(r.payload_json as string) as AuthoritativeOrderRecord);
  }

  listOrdersForBudget(budgetId: string, ownerDid?: string): AuthoritativeOrderRecord[] {
    const rows = ownerDid
      ? this.db.prepare('SELECT payload_json FROM orders WHERE budget_id = ? AND owner_did = ? ORDER BY created_at DESC').all(budgetId, ownerDid)
      : this.db.prepare('SELECT payload_json FROM orders WHERE budget_id = ? ORDER BY created_at DESC').all(budgetId);
    return rows.filter((r) => typeof r.payload_json === 'string').map((r) => JSON.parse(r.payload_json as string) as AuthoritativeOrderRecord);
  }

  listOrdersByStatus(status: AuthoritativeOrderStatus): AuthoritativeOrderRecord[] {
    const rows = this.db.prepare('SELECT payload_json FROM orders WHERE status = ? ORDER BY updated_at ASC').all(status);
    return rows.filter((r) => typeof r.payload_json === 'string').map((r) => JSON.parse(r.payload_json as string) as AuthoritativeOrderRecord);
  }

  listBudgetIdsForOwner(ownerDid?: string): string[] {
    const rows = ownerDid
      ? this.db.prepare('SELECT budget_id FROM budgets WHERE owner_did = ? ORDER BY updated_at DESC').all(ownerDid)
      : this.db.prepare('SELECT budget_id FROM budgets ORDER BY updated_at DESC').all();
    return rows.filter((r) => typeof r.budget_id === 'string').map((r) => r.budget_id as string);
  }

  loadHostedTaskBoundary(taskId: string): HostedTaskBoundaryDecision | null {
    const row = this.db.prepare('SELECT decision FROM hosted_task_boundaries WHERE task_id = ?').get(taskId);
    if (row && (row.decision === 'stopped' || row.decision === 'committed')) {
      return row.decision;
    }
    return null;
  }

  saveHostedTaskBoundaryIfAbsent(
    taskId: string,
    decision: HostedTaskBoundaryDecision,
    orderId: string | undefined,
    recordedAt: string,
  ): HostedTaskBoundaryDecision {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO hosted_task_boundaries(task_id, decision, order_id, recorded_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(taskId, decision, orderId ?? null, recordedAt);
    return this.loadHostedTaskBoundary(taskId) ?? decision;
  }

  loadHostedTaskIntent(ownerDid: string, intentId: string): HostedTaskIntentRecord | null {
    const row = this.db
      .prepare(
        `SELECT owner_did, intent_id, task_id, budget_id, agent_did, terms_digest, terms_json, order_id, created_at, updated_at
         FROM hosted_task_intents WHERE owner_did = ? AND intent_id = ?`,
      )
      .get(ownerDid, intentId);
    if (!row || typeof row.task_id !== 'string' || typeof row.terms_json !== 'string') return null;
    return {
      ownerDid: String(row.owner_did),
      intentId: String(row.intent_id),
      taskId: String(row.task_id),
      budgetId: String(row.budget_id),
      agentDid: String(row.agent_did),
      termsDigest: String(row.terms_digest),
      terms: JSON.parse(row.terms_json) as HostedTaskOriginalRequestTerms,
      orderId: typeof row.order_id === 'string' && row.order_id ? row.order_id : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  saveHostedTaskIntent(record: HostedTaskIntentRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO hosted_task_intents(
           owner_did, intent_id, task_id, budget_id, agent_did, terms_digest, terms_json, order_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.ownerDid,
        record.intentId,
        record.taskId,
        record.budgetId,
        record.agentDid,
        record.termsDigest,
        JSON.stringify(record.terms),
        record.orderId ?? null,
        record.createdAt,
        record.updatedAt,
      );
  }

  findHostedOrderByOwnerIntent(ownerDid: string, intentId: string): AuthoritativeOrderRecord | null {
    const rows = this.db
      .prepare('SELECT payload_json FROM orders WHERE owner_did = ? ORDER BY created_at ASC')
      .all(ownerDid);
    for (const r of rows) {
      if (typeof r.payload_json !== 'string') continue;
      const ord = JSON.parse(r.payload_json) as AuthoritativeOrderRecord;
      if (ord.fundingSource === 'hosted_balance' && ord.intentId === intentId) {
        return ord;
      }
    }
    return null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Node 20-compatible transactional file ledger fallback using OS-level exclusive lockfiles
 * (`O_CREAT | O_EXCL` via `openSync(..., 'wx')`), reload-from-disk inside the lock, and atomic
 * temp-rename writes — preserving multi-instance & multi-process ACID isolation when `node:sqlite`
 * is unavailable (e.g., Node 20.x hosts).
 */
class LockedFileOrderLedgerBackend implements OrderLedgerBackend {
  readonly kind = 'locked-file' as const;
  private readonly filePath?: string;
  private readonly lockPath?: string;
  private inTx = false;
  private state: LegacyJsonPersistedState = {
    schema: 'agent-os-order-engine-state/v1',
    budgets: {},
    orders: {},
    idempotencyIndex: {},
  };

  constructor(persistPath?: string) {
    if (persistPath) {
      const { sqlitePath, lockedFilePath } = resolveOrderEngineStorePaths(persistPath);
      this.filePath = lockedFilePath ?? persistPath;
      this.lockPath = `${this.filePath}.lock`;
      mkdirSync(dirname(this.filePath), { recursive: true });
      this.reloadFromDisk();
      // Fail closed if a non-empty SQLite ledger exists at the same base path while locked-file is empty!
      if (
        sqlitePath !== ':memory:' &&
        sqlitePath !== this.filePath &&
        existsSync(sqlitePath) &&
        statSync(sqlitePath).size > 0 &&
        !isLedgerStateNonEmpty(this.state)
      ) {
        throw new Error(
          `${ORDER_ENGINE_ERROR_CODES.SQLITE_REQUIRES_NODE22}: Existing SQLite ledger "${sqlitePath}" is present while "${this.filePath}" is empty. Refusing to boot an empty fallback store; run on Node 22+ or migrate explicitly.`,
        );
      }
    }
  }

  private reloadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    const raw = readFileSync(this.filePath, 'utf8');
    const parsed = JSON.parse(raw) as LegacyJsonPersistedState;
    if (parsed?.schema === 'agent-os-order-engine-state/v1') {
      this.state = {
        schema: 'agent-os-order-engine-state/v1',
        budgets: parsed.budgets || {},
        orders: parsed.orders || {},
        idempotencyIndex: parsed.idempotencyIndex || {},
        ...(parsed.hostedTaskBoundaries ? { hostedTaskBoundaries: parsed.hostedTaskBoundaries } : {}),
        ...(parsed.hostedTaskIntents ? { hostedTaskIntents: parsed.hostedTaskIntents } : {}),
      };
    }
  }

  private persistAtomically(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  private acquireFileLock(): number | null {
    if (!this.lockPath) return null;
    const deadline = Date.now() + 10_000;
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    while (true) {
      try {
        return openSync(this.lockPath, 'wx', 0o600);
      } catch (err: any) {
        if (err?.code !== 'EEXIST') throw err;
        try {
          const st = statSync(this.lockPath);
          if (Date.now() - st.mtimeMs > 30_000) {
            unlinkSync(this.lockPath);
            continue;
          }
        } catch {
          // lock vanished
        }
        if (Date.now() >= deadline) {
          throw new Error('Timed out acquiring authoritative Spend Control file lock.');
        }
        Atomics.wait(sleepBuf, 0, 0, 10);
      }
    }
  }

  private releaseFileLock(fd: number | null): void {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (this.lockPath) {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // ignore
      }
    }
  }

  private readFreshState(): LegacyJsonPersistedState {
    if (!this.inTx) this.reloadFromDisk();
    return this.state;
  }

  runImmediateTx<T>(fn: () => T): T {
    const fd = this.acquireFileLock();
    const prevSnapshot = structuredClone(this.state);
    this.inTx = true;
    try {
      this.reloadFromDisk();
      const out = fn();
      this.persistAtomically();
      return out;
    } catch (err) {
      this.state = prevSnapshot;
      throw err;
    } finally {
      this.inTx = false;
      this.releaseFileLock(fd);
    }
  }

  loadBudget(budgetId: string): AuthoritativeBudgetState | null {
    const s = this.readFreshState();
    return s.budgets[budgetId] ? structuredClone(s.budgets[budgetId]) : null;
  }

  saveBudget(budget: AuthoritativeBudgetState): void {
    this.state.budgets[budget.budgetId] = structuredClone(budget);
  }

  loadOrder(orderId: string): AuthoritativeOrderRecord | null {
    const s = this.readFreshState();
    return s.orders[orderId] ? structuredClone(s.orders[orderId]) : null;
  }

  saveOrder(order: AuthoritativeOrderRecord): void {
    this.state.orders[order.orderId] = structuredClone(order);
  }

  loadIdempotency(idemKey: string): string | null {
    const s = this.readFreshState();
    return s.idempotencyIndex[idemKey] ?? null;
  }

  saveIdempotency(idemKey: string, orderId: string): void {
    this.state.idempotencyIndex[idemKey] = orderId;
  }

  listActiveHoldOrdersForBudget(budgetId: string): AuthoritativeOrderRecord[] {
    const s = this.readFreshState();
    return Object.values(s.orders)
      .filter((o) => o.budgetId === budgetId && o.reservationActive)
      .map((o) => structuredClone(o));
  }

  listActiveHoldOrdersForPayer(network: string, payerAddress: string): AuthoritativeOrderRecord[] {
    const s = this.readFreshState();
    return Object.values(s.orders)
      .filter((o) => o.quote.network === network && o.payerAddress === payerAddress && o.reservationActive)
      .map((o) => structuredClone(o));
  }

  listOpenOrdersForBudget(budgetId: string): AuthoritativeOrderRecord[] {
    const s = this.readFreshState();
    return Object.values(s.orders)
      .filter((o) => o.budgetId === budgetId && ['approval_pending', 'reserved', 'authorized'].includes(o.status))
      .map((o) => structuredClone(o));
  }

  listOrdersForBudget(budgetId: string, ownerDid?: string): AuthoritativeOrderRecord[] {
    const s = this.readFreshState();
    return Object.values(s.orders)
      .filter((o) => o.budgetId === budgetId && (!ownerDid || o.ownerDid === ownerDid))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((o) => structuredClone(o));
  }

  listOrdersByStatus(status: AuthoritativeOrderStatus): AuthoritativeOrderRecord[] {
    const s = this.readFreshState();
    return Object.values(s.orders)
      .filter((o) => o.status === status)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .map((o) => structuredClone(o));
  }

  listBudgetIdsForOwner(ownerDid?: string): string[] {
    const s = this.readFreshState();
    return Object.values(s.budgets)
      .filter((b) => !ownerDid || b.policy.ownerDid === ownerDid)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((b) => b.budgetId);
  }

  loadHostedTaskBoundary(taskId: string): HostedTaskBoundaryDecision | null {
    const s = this.readFreshState();
    const rec = s.hostedTaskBoundaries?.[taskId];
    return rec && (rec.decision === 'stopped' || rec.decision === 'committed') ? rec.decision : null;
  }

  saveHostedTaskBoundaryIfAbsent(
    taskId: string,
    decision: HostedTaskBoundaryDecision,
    orderId: string | undefined,
    recordedAt: string,
  ): HostedTaskBoundaryDecision {
    if (!this.state.hostedTaskBoundaries) this.state.hostedTaskBoundaries = {};
    const existing = this.state.hostedTaskBoundaries[taskId];
    if (existing && (existing.decision === 'stopped' || existing.decision === 'committed')) {
      return existing.decision;
    }
    this.state.hostedTaskBoundaries[taskId] = { decision, orderId, recordedAt };
    return decision;
  }

  loadHostedTaskIntent(ownerDid: string, intentId: string): HostedTaskIntentRecord | null {
    const s = this.readFreshState();
    const rec = s.hostedTaskIntents?.[`${ownerDid}\0${intentId}`];
    return rec ? structuredClone(rec) : null;
  }

  saveHostedTaskIntent(record: HostedTaskIntentRecord): void {
    if (!this.state.hostedTaskIntents) this.state.hostedTaskIntents = {};
    this.state.hostedTaskIntents[`${record.ownerDid}\0${record.intentId}`] = structuredClone(record);
  }

  findHostedOrderByOwnerIntent(ownerDid: string, intentId: string): AuthoritativeOrderRecord | null {
    const s = this.readFreshState();
    const matches = Object.values(s.orders)
      .filter((o) => o.ownerDid === ownerDid && o.fundingSource === 'hosted_balance' && o.intentId === intentId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return matches[0] ? structuredClone(matches[0]) : null;
  }

  close(): void {
    // No persistent handle held
  }
}

export const ORDER_ENGINE_ERROR_CODES = {
  IDEMPOTENCY_CONFLICT: 'ORDER_IDEMPOTENCY_CONFLICT',
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  INVALID_STATE_TRANSITION: 'ORDER_INVALID_STATE_TRANSITION',
  BUDGET_NOT_REGISTERED: 'ORDER_BUDGET_NOT_REGISTERED',
  APPROVAL_CHALLENGE_INVALID: 'ORDER_APPROVAL_CHALLENGE_INVALID',
  APPROVAL_EXPIRED: 'ORDER_APPROVAL_EXPIRED',
  APPROVAL_ORIGIN_FORBIDDEN: 'ORDER_APPROVAL_ORIGIN_FORBIDDEN',
  APPROVAL_DECISION_INVALID: 'ORDER_APPROVAL_DECISION_INVALID',
  OWNER_EVIDENCE_REQUIRED: 'ORDER_OWNER_EVIDENCE_REQUIRED',
  DELIVERY_AUTH_REQUIRED: 'ORDER_DELIVERY_AUTH_REQUIRED',
  DELIVERY_DIGEST_MISMATCH: 'ORDER_DELIVERY_DIGEST_MISMATCH',
  SETTLEMENT_EVIDENCE_REQUIRED: 'ORDER_SETTLEMENT_EVIDENCE_REQUIRED',
  AMBIGUOUS_DUAL_STORE: 'ORDER_LEDGER_AMBIGUOUS_DUAL_STORE',
  SQLITE_REQUIRES_NODE22: 'ORDER_LEDGER_SQLITE_REQUIRES_NODE22',
  CORRUPT_STORE: 'ORDER_LEDGER_CORRUPT_STORE',
} as const;

export type OrderFundingSource = 'dedicated_payer' | 'hosted_balance';

export interface OrderExecutionContext {
  invokeUrl: string;
  listingRevision?: number;
  disclosureDigest?: string;
  paymentId: string;
  amountDisplay: string;
  input?: Record<string, unknown>;
  inputSummary?: string;
  feePayer?: 'buyer' | 'operator';
}

export type AuthoritativeOrderStatus =
  | 'quoted'
  | 'approval_pending'
  | 'authorized'
  | 'reserved'
  | 'submitted'
  | 'recovery_pending'
  | 'paid_delivery_pending'
  | 'settled'
  | 'delivered'
  | 'refund_pending'
  | 'refunded'
  | 'denied'
  | 'expired'
  | 'failed_before_submit'
  | 'failed_onchain';

export type OrderSettlementKind = 'direct_onchain' | 'x402_v2_exact' | 'hosted_allowance_payable';

export interface OrderApprovalChallenge {
  challengeId: string;
  orderId: string;
  policyId: string;
  policyVersion: number;
  policyDigest: string;
  termsDigest: string;
  nonce: string;
  createdAt: string;
  expiresAt: string;
  consumed: boolean;
}

export interface OrderOwnerApprovalEvidence {
  challengeId: string;
  signerDid: string;
  scheme: 'concordium-ed25519' | 'webauthn-es256';
  signature: string;
  signedAt: string;
  originChannel: 'owner_web_ui' | 'owner_desktop_ui' | 'owner_passkey_ui' | 'voice' | 'chat' | 'model_mcp';
}

export interface OrderSettlementEvidence {
  kind: OrderSettlementKind;
  /** Real finalized chain txHash (required for `direct_onchain` and `x402_v2_exact`; omitted for `hosted_allowance_payable`). */
  txHash?: string;
  /** Internal payable ID for `hosted_allowance_payable` (distinct from on-chain txHash!). */
  internalPaymentId?: string;
  verifiedOnChain: boolean;
  actualPurchaseAtomic: string;
  actualBuyerFeeAtomic: string;
  settledAt: string;
  blockHash?: string;
}

export interface OrderPrivateDeliveryRecord {
  deliveryTokenHash: string;
  artifactSha256: string;
  contentType: string;
  byteLength: number;
  deliveredAt: string;
  retrievalExpiresAt: string;
  publicAgentCardOptIn: boolean;
  publicArtifactUrl?: string;
  sellerDid: string;
  deliveryReceiptDigest: string;
}

export interface AuthoritativeOrderRecord {
  orderId: string;
  budgetId: string;
  idempotencyKey: string;
  requestDigest: string;
  termsDigest: string;
  connectorId: string;
  buyerAgentDid: string;
  ownerDid: string;
  payerAddress: string;
  fundingSource: OrderFundingSource;
  intentId?: string;
  executionContext?: OrderExecutionContext;
  policyId: string;
  policyVersion: number;
  policyDigest: string;
  status: AuthoritativeOrderStatus;
  decisionActor: 'delegated_auto_under_owner_mandate' | 'owner_explicit_approval' | 'denied';
  decisionReason: string;
  quote: SpendOrderQuoteForDecision;
  reservedPurchaseAtomic: string;
  reservedFeeAtomic: string;
  reservedUsdMicros?: string;
  reservationActive: boolean;
  approvalChallenge?: OrderApprovalChallenge;
  ownerApprovalEvidence?: OrderOwnerApprovalEvidence;
  submissionAttempt?: {
    attemptId: string;
    submittedAt: string;
    txHash?: string;
    nonce?: string;
    expiryUnixSec?: number;
  };
  /** Monotonic fencing epoch incremented on every new delivery lease acquisition/takeover. */
  deliveryClaimEpoch?: number;
  /** Deterministic provider-level idempotency key (`prov_<orderId>`) surviving restarts/takeovers. */
  providerIdempotencyKey?: string;
  /** Upstream async provider job ID persisted so takeover runners reconcile instead of double-billing. */
  providerJobId?: string;
  deliveryClaim?: {
    claimId: string;
    claimEpoch: number;
    claimedAt: string;
    renewedAt?: string;
    leaseExpiresAt: string;
    providerJobId?: string;
  };
  settlement?: OrderSettlementEvidence;
  delivery?: OrderPrivateDeliveryRecord;
  refund?: {
    status?: 'pending' | 'completed';
    caseId: string;
    refundedAtomic: string;
    initiatedAt?: string;
    refundedAt: string;
    refundIdempotencyKey?: string;
    refundSettlementRef?: string;
    refundTxHash?: string;
    reason: string;
    ownerDid?: string;
    sellerDid?: string;
    settlementKind?: string;
  };
  recoveryNote?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthoritativeBudgetState {
  budgetId: string;
  policy: SignedSpendControlPolicy;
  frozen: boolean;
  frozenReason?: string;
  revoked: boolean;
  dailyWindowKey: string;
  dailyCommittedAtomic: string;
  dailyCommittedUsdMicros: string;
  totalCommittedAtomic: string;
  totalCommittedFeeAtomic: string;
  /** Counts ONLY distinct committed + active-hold purchases (never tool calls, retries, or polls). */
  distinctCommittedOrders: number;
  createdAt: string;
  updatedAt: string;
}

interface LegacyJsonPersistedState {
  schema: 'agent-os-order-engine-state/v1';
  budgets: Record<string, AuthoritativeBudgetState>;
  orders: Record<string, AuthoritativeOrderRecord>;
  idempotencyIndex: Record<string, string>;
  hostedTaskBoundaries?: Record<string, { decision: HostedTaskBoundaryDecision; orderId?: string; recordedAt: string }>;
  hostedTaskIntents?: Record<string, HostedTaskIntentRecord>;
}

export interface AuthoritativeOrderEngineOptions {
  /** Path to transactional ledger (uses SQLite WAL on Node 22+, or OS lockfile-serialized atomic JSON on Node 20). Omit for `:memory:`. */
  persistPath?: string;
  /** Optional storage backend override (`auto` default: SQLite WAL when `node:sqlite` is available, else `locked-file`). */
  storageBackend?: 'auto' | 'sqlite' | 'locked-file';
  nowMs?: () => number;
  approvalTtlMs?: number;
  /**
   * When true (default in `NODE_ENV === 'production'`), live policy registration and out-of-band
   * approvals FAIL CLOSED unless cryptographic owner verifiers are supplied and return true.
   */
  requireCryptographicVerification?: boolean;
  verifyOwnerPolicySignature?: (policy: SignedSpendControlPolicy) => boolean | Promise<boolean>;
  verifyOwnerApprovalEvidence?: (
    challenge: OrderApprovalChallenge,
    evidence: OrderOwnerApprovalEvidence,
    policy: SignedSpendControlPolicy,
    decision: 'approve' | 'reject',
  ) => boolean | Promise<boolean>;
}

export interface RequestOrderReservationInput {
  budgetId: string;
  idempotencyKey: string;
  requestDigest: string;
  buyerAgentDid: string;
  connectorId: string;
  fundingSource?: OrderFundingSource;
  intentId?: string;
  executionContext?: OrderExecutionContext;
  quote: Omit<SpendOrderQuoteForDecision, 'orderId'>;
  payerAvailableAssetAtomic: bigint | null;
  payerAvailableFeeAtomic: bigint | null;
  /** Order IDs already deducted from `payerAvailable*Atomic` by an external ledger (e.g. `HostedPilotLedger`), preventing double-deduction. */
  alreadyHeldOrderIds?: string[];
  liveBindingNonce?: string;
  livePayerAddress?: string;
  pinnedUsdRate?: PinnedUsdRate | null;
}

export interface RequestOrderReservationResult {
  ok: boolean;
  reusedExisting: boolean;
  code?: string;
  reason: string;
  order?: AuthoritativeOrderRecord;
}

function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function sha256Hex(input: unknown): string {
  const str = typeof input === 'string' ? input : JSON.stringify(input);
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

export function resolveOrderEngineSqlitePath(persistPath?: string): string {
  if (!persistPath) return ':memory:';
  return persistPath.endsWith('.json') ? `${persistPath}.sqlite` : persistPath;
}

export function computeCanonicalOrderTermsDigest(input: {
  budgetId: string;
  buyerAgentDid: string;
  requestDigest: string;
  quote: Omit<SpendOrderQuoteForDecision, 'orderId'>;
}): string {
  return sha256Hex({
    budgetId: input.budgetId,
    buyerAgentDid: input.buyerAgentDid,
    requestDigest: input.requestDigest,
    network: input.quote.network,
    assetId: input.quote.assetId,
    purchaseAtomic: input.quote.purchaseAtomic,
    feeAssetId: input.quote.feeAssetId,
    buyerFeeAtomic: input.quote.buyerFeeAtomic,
    sellerDid: input.quote.sellerDid,
    sellerOrigin: input.quote.sellerOrigin,
    serviceSlug: input.quote.serviceSlug,
    ...(input.quote.serviceListingId ? { serviceListingId: input.quote.serviceListingId } : {}),
    ...(input.quote.serviceTermsDigest ? { serviceTermsDigest: input.quote.serviceTermsDigest } : {}),
    payeeAddress: input.quote.payeeAddress,
    operation: input.quote.operation,
  });
}

export class AuthoritativeOrderEngine {
  private readonly backend: OrderLedgerBackend;
  private readonly nowFn: () => number;
  private readonly approvalTtlMs: number;
  private readonly requireCryptoVerify: boolean;
  private readonly verifyPolicySig?: (policy: SignedSpendControlPolicy) => boolean | Promise<boolean>;
  private readonly verifyApprovalEv?: (
    challenge: OrderApprovalChallenge,
    evidence: OrderOwnerApprovalEvidence,
    policy: SignedSpendControlPolicy,
    decision: 'approve' | 'reject',
  ) => boolean | Promise<boolean>;
  private mutexTail: Promise<void> = Promise.resolve();

  constructor(options: AuthoritativeOrderEngineOptions = {}) {
    this.nowFn = options.nowMs ?? (() => Date.now());
    this.approvalTtlMs = options.approvalTtlMs ?? 5 * 60_000;
    this.requireCryptoVerify = options.requireCryptographicVerification ?? process.env.NODE_ENV === 'production';
    this.verifyPolicySig = options.verifyOwnerPolicySignature;
    this.verifyApprovalEv = options.verifyOwnerApprovalEvidence;

    const mode = options.storageBackend ?? 'auto';
    if (mode !== 'locked-file') {
      const { sqlitePath, lockedFilePath } = resolveOrderEngineStorePaths(options.persistPath);
      if (sqlitePath !== ':memory:') {
        mkdirSync(dirname(sqlitePath), { recursive: true });
      }
      const opened = tryOpenOrderEngineDb(sqlitePath);
      if (opened.available) {
        this.backend = new SqliteOrderLedgerBackend(
          opened.db,
          lockedFilePath && lockedFilePath !== sqlitePath ? lockedFilePath : undefined,
        );
      } else if (mode === 'sqlite') {
        throw new Error('SQLite backend explicitly requested, but node:sqlite is unavailable in this Node runtime.');
      } else {
        this.backend = new LockedFileOrderLedgerBackend(options.persistPath);
      }
    } else {
      this.backend = new LockedFileOrderLedgerBackend(options.persistPath);
    }
  }

  get storageBackendKind(): 'sqlite-wal' | 'locked-file' {
    return this.backend.kind;
  }

  close(): void {
    this.backend.close();
  }

  /** Serializes in-process async calls and wraps every write in an ACID transaction (SQLite BEGIN IMMEDIATE or OS lockfile). */
  private async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.mutexTail;
    this.mutexTail = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async withImmediateTx<T>(fn: () => T): Promise<T> {
    return this.withLock(() => this.backend.runImmediateTx(fn));
  }

  /**
   * Synchronous cross-process serialized authorization boundary (`BEGIN IMMEDIATE` on order-engine SQLite
   * or exclusive OS lockfile) for committing a FIRST hosted internal debit AFTER asynchronous seller
   * readiness work has completed.
   *
   * Canonical lock order across stores (zero network I/O inside any transaction!):
   *   moderation SQLite (`BEGIN IMMEDIATE`) -> order-engine SQLite (`BEGIN IMMEDIATE`) -> hosted ledger SQLite (`runTx`).
   *
   * Re-reads live persisted order & budget state directly from storage and refuses a new internal debit
   * (preserving any uncertain hold for operator reconciliation) whenever:
   *  - Order is missing, not `hosted_balance`, not in `submitted|recovery_pending`, or lacks an active reservation hold.
   *  - Unresolved on-chain / external payout evidence (`submissionAttempt.txHash` or `settlement.txHash`) is present.
   *  - Owner's Spend Control budget is missing, wrong owner/funding source, `frozen`, or `revoked`.
   *  - Policy was replaced (`policyId`, `policyVersion`, `policyDigest`, `payerAddress`, `agentDid`, or live binding changed).
   *  - Explicit owner approval was required (`approvalChallenge`) and is not `'approved'` with recorded evidence.
   *  - Policy expiry (`budget.policy.expiresAt <= now`) or quote expiry (`order.quote.quoteExpiresAt <= now`) has elapsed.
   */
  withSerializedFirstDebitAuthorization<T>(
    orderId: string,
    fn: (
      auth:
        | { ok: true; order: AuthoritativeOrderRecord; budget: AuthoritativeBudgetState }
        | { ok: false; status: number; reconciliationRequired: boolean; code: string; error: string },
    ) => T,
    liveChecks?: { liveBindingNonce?: string; livePayerAddress?: string },
  ): T {
    return this.backend.runImmediateTx(() => {
      const now = this.nowFn();
      const order = this.loadOrderRow(orderId);
      if (!order) {
        return fn({
          ok: false,
          status: 404,
          reconciliationRequired: false,
          code: ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND,
          error: `Order "${orderId}" not found.`,
        });
      }
      if (order.fundingSource !== 'hosted_balance') {
        return fn({
          ok: false,
          status: 409,
          reconciliationRequired: false,
          code: 'FUNDING_SOURCE_MISMATCH',
          error: `Order "${orderId}" is bound to "${order.fundingSource}", not hosted_balance.`,
        });
      }
      if (order.status !== 'submitted' && order.status !== 'recovery_pending') {
        return fn({
          ok: false,
          status: 409,
          reconciliationRequired: false,
          code: 'ORDER_NOT_ELIGIBLE_FOR_DEBIT',
          error: `Order "${order.orderId}" is in status "${order.status}" and cannot create a first hosted debit.`,
        });
      }
      if (!order.reservationActive) {
        return fn({
          ok: false,
          status: 409,
          reconciliationRequired: true,
          code: 'ORDER_HOLD_INACTIVE',
          error: `Order "${order.orderId}" has no active Spend Control reservation hold; refusing first internal debit.`,
        });
      }
      // Unresolved chain / external payout evidence MUST preserve the uncertain hold and route to reconciliation!
      const unresolvedTxHash = String(order.submissionAttempt?.txHash || order.settlement?.txHash || '').trim();
      if (unresolvedTxHash) {
        return fn({
          ok: false,
          status: 202,
          reconciliationRequired: true,
          code: 'UNRESOLVED_CHAIN_EVIDENCE',
          error:
            `Order "${order.orderId}" already recorded transaction evidence (${unresolvedTxHash.slice(0, 12)}…); ` +
            'preserving uncertain hold for reconciliation without creating a new internal debit.',
        });
      }
      // Explicit owner approval requirement must be honored before any first debit!
      if (order.approvalChallenge) {
        if (
          !order.approvalChallenge.consumed ||
          order.decisionActor !== 'owner_explicit_approval' ||
          !order.ownerApprovalEvidence ||
          order.ownerApprovalEvidence.challengeId !== order.approvalChallenge.challengeId
        ) {
          return fn({
            ok: false,
            status: 202,
            reconciliationRequired: true,
            code: 'ORDER_APPROVAL_REQUIRED',
            error: `Order "${order.orderId}" lacks valid owner approval; preserving uncertain hold without creating a new internal debit.`,
          });
        }
      }
      const budget = this.loadBudgetRow(order.budgetId);
      if (!budget || budget.policy.ownerDid !== order.ownerDid) {
        return fn({
          ok: false,
          status: 202,
          reconciliationRequired: true,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_MISSING,
          error: `Spend Control budget "${order.budgetId}" is missing or no longer owned by order owner; preserving uncertain hold without creating a new internal debit.`,
        });
      }
      if ((budget.policy.fundingSource ?? 'dedicated_payer') !== 'hosted_balance') {
        return fn({
          ok: false,
          status: 202,
          reconciliationRequired: true,
          code: 'FUNDING_SOURCE_MISMATCH',
          error: `Spend Control budget "${order.budgetId}" is no longer configured for hosted_balance; preserving uncertain hold without creating a new internal debit.`,
        });
      }
      if (budget.frozen || budget.revoked) {
        return fn({
          ok: false,
          status: 202,
          reconciliationRequired: true,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_FROZEN,
          error: budget.revoked
            ? 'Spend Control policy was revoked before first debit; uncertain hold preserved for reconciliation without creating a seller payable.'
            : 'Spend Control budget was frozen before first debit; uncertain hold preserved for reconciliation without creating a seller payable.',
        });
      }
      if (
        order.policyId !== budget.policy.policyId ||
        order.policyVersion !== budget.policy.version ||
        order.policyDigest !== budget.policy.policyDigest ||
        order.payerAddress !== budget.policy.payerAddress ||
        order.buyerAgentDid !== budget.policy.agentDid
      ) {
        return fn({
          ok: false,
          status: 202,
          reconciliationRequired: true,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_SUPERSEDED,
          error: `Spend Control policy or binding changed (order v${order.policyVersion} vs live v${budget.policy.version}); uncertain hold preserved without creating a new internal debit.`,
        });
      }
      if (liveChecks?.liveBindingNonce !== undefined && liveChecks.liveBindingNonce !== budget.policy.bindingNonce) {
        return fn({
          ok: false,
          status: 202,
          reconciliationRequired: true,
          code: SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH,
          error: 'Finalized binding nonce rotated before first debit; uncertain hold preserved without creating a new internal debit.',
        });
      }
      if (liveChecks?.livePayerAddress !== undefined && liveChecks.livePayerAddress !== budget.policy.payerAddress) {
        return fn({
          ok: false,
          status: 202,
          reconciliationRequired: true,
          code: SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH,
          error: 'Payer address changed before first debit; uncertain hold preserved without creating a new internal debit.',
        });
      }
      if (!Number.isFinite(Date.parse(budget.policy.expiresAt)) || Date.parse(budget.policy.expiresAt) <= now) {
        return fn({
          ok: false,
          status: 202,
          reconciliationRequired: true,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_EXPIRED,
          error: 'Spend Control policy expired before first debit; uncertain hold preserved without creating a new internal debit.',
        });
      }
      if (!Number.isFinite(Date.parse(order.quote.quoteExpiresAt)) || Date.parse(order.quote.quoteExpiresAt) <= now) {
        return fn({
          ok: false,
          status: 202,
          reconciliationRequired: true,
          code: 'QUOTE_EXPIRED',
          error: 'Merchant quote expired before first debit; uncertain hold preserved without creating a new internal debit.',
        });
      }
      if (order.reservedPurchaseAtomic !== order.quote.purchaseAtomic || BigInt(order.reservedPurchaseAtomic || '0') <= 0n) {
        return fn({
          ok: false,
          status: 202,
          reconciliationRequired: true,
          code: 'ORDER_HOLD_MISMATCH',
          error: 'Reserved purchase hold no longer matches quoted amount; uncertain hold preserved without creating a new internal debit.',
        });
      }
      return fn({ ok: true, order: structuredClone(order), budget: structuredClone(budget) });
    });
  }

  private loadBudgetRow(budgetId: string): AuthoritativeBudgetState | null {
    return this.backend.loadBudget(budgetId);
  }

  private saveBudgetRow(b: AuthoritativeBudgetState): void {
    this.backend.saveBudget(b);
  }

  private loadOrderRow(orderId: string): AuthoritativeOrderRecord | null {
    return this.backend.loadOrder(orderId);
  }

  private saveOrderRow(o: AuthoritativeOrderRecord): void {
    this.backend.saveOrder(o);
  }

  private loadIdempotencyOrderId(idemKey: string): string | null {
    return this.backend.loadIdempotency(idemKey);
  }

  private saveIdempotencyOrderId(idemKey: string, orderId: string): void {
    this.backend.saveIdempotency(idemKey, orderId);
  }

  private rollDailyWindowIfNeeded(budget: AuthoritativeBudgetState, nowMs: number): void {
    const today = utcDayKey(nowMs);
    if (budget.dailyWindowKey !== today) {
      budget.dailyWindowKey = today;
      budget.dailyCommittedAtomic = '0';
      budget.dailyCommittedUsdMicros = '0';
      // Open holds remain active and carry across UTC midnight!
    }
  }

  private computeBudgetOpenHolds(budgetId: string): {
    openHoldPurchaseAtomic: bigint;
    openHoldFeeAtomic: bigint;
    openHoldOrderCount: number;
    openHoldUsdMicros: bigint;
  } {
    const orders = this.backend.listActiveHoldOrdersForBudget(budgetId);
    let openHoldPurchaseAtomic = 0n;
    let openHoldFeeAtomic = 0n;
    let openHoldOrderCount = 0;
    let openHoldUsdMicros = 0n;
    for (const order of orders) {
      openHoldPurchaseAtomic += BigInt(order.reservedPurchaseAtomic || '0');
      openHoldFeeAtomic += BigInt(order.reservedFeeAtomic || '0');
      openHoldOrderCount += 1;
      if (order.reservedUsdMicros) openHoldUsdMicros += BigInt(order.reservedUsdMicros);
    }
    return { openHoldPurchaseAtomic, openHoldFeeAtomic, openHoldOrderCount, openHoldUsdMicros };
  }

  /**
   * Computes payer-wide open holds across ALL budgets sharing `(network, payerAddress)`,
   * grouped cleanly by assetId and feeAssetId so multiple agents sharing one dedicated payer
   * can never overspend its available funds — and same-asset fees are ALWAYS deducted!
   */
  private computePayerWideOpenHolds(
    network: string,
    payerAddress: string,
    assetId: string,
    feeAssetId: string,
    scope?: {
      fundingSource?: OrderFundingSource;
      ownerDid?: string;
      alreadyHeldOrderIds?: ReadonlySet<string>;
    },
  ): { sameAssetHeldTotal: bigint; distinctFeeAssetHeldTotal: bigint } {
    const orders = this.backend.listActiveHoldOrdersForPayer(network, payerAddress);
    const isHosted = scope?.fundingSource === 'hosted_balance';
    let sameAssetHeldTotal = 0n;
    let distinctFeeAssetHeldTotal = 0n;
    for (const order of orders) {
      if (isHosted) {
        // Hosted funds are strictly segregated per owner in HostedPilotLedger — NEVER deduct another customer's hold!
        if (order.fundingSource !== 'hosted_balance') continue;
        if (scope?.ownerDid && order.ownerDid !== scope.ownerDid) continue;
        // Skip orders whose holds are already reflected in the owner's `availableAtomic` from HostedPilotLedger!
        if (scope?.alreadyHeldOrderIds?.has(order.orderId)) continue;
      } else {
        // Dedicated wallets share one on-chain account balance; ignore unrelated hosted_balance orders if any share an address in tests.
        if (order.fundingSource === 'hosted_balance') continue;
      }
      if (order.quote.assetId === assetId) {
        sameAssetHeldTotal += BigInt(order.reservedPurchaseAtomic || '0');
      }
      if (assetId !== feeAssetId && order.quote.assetId === feeAssetId) {
        distinctFeeAssetHeldTotal += BigInt(order.reservedPurchaseAtomic || '0');
      }
      if (order.quote.feeAssetId === assetId) {
        sameAssetHeldTotal += BigInt(order.reservedFeeAtomic || '0');
      } else if (order.quote.feeAssetId === feeAssetId) {
        distinctFeeAssetHeldTotal += BigInt(order.reservedFeeAtomic || '0');
      }
    }
    return { sameAssetHeldTotal, distinctFeeAssetHeldTotal };
  }

  /**
   * Registers or updates an owner-signed Spend Control policy for a `budgetId`.
   * Preserves all accrued spend, order counts, and open holds on already-submitted orders,
   * while invalidating superseded `approval_pending` tickets AND un-submitted `reserved`/`authorized` orders.
   */
  async registerOrUpdatePolicy(policy: SignedSpendControlPolicy): Promise<AuthoritativeBudgetState> {
    const preNow = this.nowFn();
    const preVal = validateSpendControlPolicy(policy, { requireSignature: true, nowMs: preNow });
    if (!preVal.valid) {
      throw new Error(`${preVal.errors[0]?.code}: ${preVal.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
    }
    if (this.verifyPolicySig) {
      const ok = await this.verifyPolicySig(policy);
      if (!ok) {
        throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_UNSIGNED}: Owner cryptographic signature verification failed.`);
      }
    } else if (this.requireCryptoVerify) {
      throw new Error(
        `${SPEND_CONTROL_ERROR_CODES.POLICY_UNSIGNED}: Production Spend Control requires a configured owner cryptographic signature verifier.`,
      );
    }

    return this.withImmediateTx(() => {
      const now = this.nowFn();
      const validation = validateSpendControlPolicy(policy, { requireSignature: true, nowMs: now });
      if (!validation.valid) {
        throw new Error(`${validation.errors[0]?.code}: ${validation.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
      }

      const existing = this.loadBudgetRow(policy.budgetId);
      const nowIso = new Date(now).toISOString();
      if (existing) {
        if (existing.revoked) {
          throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_REVOKED}: Revoked budget cannot be reactivated; create a new budget.`);
        }
        if (existing.policy.ownerDid !== policy.ownerDid) {
          throw new Error(`${SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH}: Cannot reassign owner of an existing budgetId.`);
        }
        if (policy.version <= existing.policy.version) {
          throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_SUPERSEDED}: Policy version (${policy.version}) must be strictly greater than current version (${existing.policy.version}).`);
        }
        // Owner-signed funding source / payer transitions on the same budgetId preserve all committed
        // totals, order counts, open holds, and freeze state while invalidating superseded pre-submit holds!
        existing.policy = structuredClone(policy);
        existing.updatedAt = nowIso;
        this.saveBudgetRow(existing);

        // Invalidate pending approvals AND un-submitted reserved/authorized orders bound to superseded policy versions!
        const openOrders = this.backend.listOpenOrdersForBudget(policy.budgetId);
        for (const order of openOrders) {
          if (order.policyVersion < policy.version) {
            order.status = 'expired';
            order.reservationActive = false;
            order.decisionReason = `Invalidated because Spend Control policy updated to version ${policy.version}.`;
            if (order.approvalChallenge) order.approvalChallenge.consumed = true;
            order.updatedAt = nowIso;
            this.saveOrderRow(order);
          }
        }
        return structuredClone(existing);
      }

      const created: AuthoritativeBudgetState = {
        budgetId: policy.budgetId,
        policy: structuredClone(policy),
        frozen: false,
        revoked: false,
        dailyWindowKey: utcDayKey(now),
        dailyCommittedAtomic: '0',
        dailyCommittedUsdMicros: '0',
        totalCommittedAtomic: '0',
        totalCommittedFeeAtomic: '0',
        distinctCommittedOrders: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.saveBudgetRow(created);
      return structuredClone(created);
    });
  }

  async freezeBudget(budgetId: string, reason = 'Frozen by owner'): Promise<AuthoritativeBudgetState> {
    return this.withImmediateTx(() => {
      const b = this.loadBudgetRow(budgetId);
      if (!b) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Unknown budgetId "${budgetId}".`);
      b.frozen = true;
      b.frozenReason = reason;
      b.updatedAt = new Date(this.nowFn()).toISOString();
      this.saveBudgetRow(b);
      return structuredClone(b);
    });
  }

  async unfreezeBudget(budgetId: string): Promise<AuthoritativeBudgetState> {
    return this.withImmediateTx(() => {
      const b = this.loadBudgetRow(budgetId);
      if (!b) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Unknown budgetId "${budgetId}".`);
      if (b.revoked) throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_REVOKED}: Revoked budget cannot be unfrozen.`);
      b.frozen = false;
      b.frozenReason = undefined;
      b.updatedAt = new Date(this.nowFn()).toISOString();
      this.saveBudgetRow(b);
      return structuredClone(b);
    });
  }

  async revokeBudget(budgetId: string): Promise<AuthoritativeBudgetState> {
    return this.withImmediateTx(() => {
      const b = this.loadBudgetRow(budgetId);
      if (!b) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Unknown budgetId "${budgetId}".`);
      b.revoked = true;
      b.frozen = true;
      b.updatedAt = new Date(this.nowFn()).toISOString();
      this.saveBudgetRow(b);
      return structuredClone(b);
    });
  }

  /**
   * Atomically evaluates Spend Control inside SQLite `BEGIN IMMEDIATE` and either reserves funds (`reserved`),
   * creates a 5-min out-of-band approval ticket (`approval_pending`), or denies (`denied`).
   * Concurrent calls from multiple clients, instances, or OS processes serialize cleanly on the same ledger.
   */
  async requestOrderReservation(input: RequestOrderReservationInput): Promise<RequestOrderReservationResult> {
    return this.withImmediateTx(() => {
      const now = this.nowFn();
      const nowIso = new Date(now).toISOString();
      const budget = this.loadBudgetRow(input.budgetId);
      if (!budget) {
        return {
          ok: false,
          reusedExisting: false,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_MISSING,
          reason: 'Spending is off — no signed Spend Control policy registered for this budget.',
        };
      }

      const termsDigest = computeCanonicalOrderTermsDigest({
        budgetId: input.budgetId,
        buyerAgentDid: input.buyerAgentDid,
        requestDigest: input.requestDigest,
        quote: input.quote,
      });

      const idemKey = `${input.budgetId}:${input.idempotencyKey}`;
      const existingOrderId = this.loadIdempotencyOrderId(idemKey);
      if (existingOrderId) {
        const existing = this.loadOrderRow(existingOrderId);
        if (existing) {
          if (existing.termsDigest !== termsDigest) {
            return {
              ok: false,
              reusedExisting: false,
              code: ORDER_ENGINE_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              reason: `Idempotency key "${input.idempotencyKey}" was already used with different order terms.`,
            };
          }
          return {
            ok: existing.status !== 'denied' && existing.status !== 'expired',
            reusedExisting: true,
            code: existing.status === 'approval_pending' ? SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED : undefined,
            reason: `Returned existing order ${existing.orderId} (status: ${existing.status}).`,
            order: structuredClone(existing),
          };
        }
      }

      const preCheckFundingSource: OrderFundingSource =
        input.fundingSource ?? budget.policy.fundingSource ?? 'dedicated_payer';
      if (preCheckFundingSource === 'hosted_balance' && input.intentId?.trim()) {
        const trimmedIntent = input.intentId.trim();
        const intentRec = this.backend.loadHostedTaskIntent(budget.policy.ownerDid, trimmedIntent);
        const existingIntentOrder =
          (intentRec?.orderId ? this.loadOrderRow(intentRec.orderId) : null) ??
          this.backend.findHostedOrderByOwnerIntent(budget.policy.ownerDid, trimmedIntent);
        if (existingIntentOrder) {
          if (existingIntentOrder.budgetId !== budget.budgetId) {
            return {
              ok: false,
              reusedExisting: false,
              code: ORDER_ENGINE_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              reason: `Hosted intent "${trimmedIntent}" was already bound to budget "${existingIntentOrder.budgetId}".`,
            };
          }
          if (existingIntentOrder.termsDigest !== termsDigest && existingIntentOrder.requestDigest !== input.requestDigest) {
            return {
              ok: false,
              reusedExisting: false,
              code: ORDER_ENGINE_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              reason: `Hosted intent "${trimmedIntent}" was already used with different order terms.`,
            };
          }
          if (intentRec && !intentRec.orderId) {
            intentRec.orderId = existingIntentOrder.orderId;
            intentRec.updatedAt = nowIso;
            this.backend.saveHostedTaskIntent(intentRec);
          }
          return {
            ok: existingIntentOrder.status !== 'denied' && existingIntentOrder.status !== 'expired',
            reusedExisting: true,
            code: existingIntentOrder.status === 'approval_pending' ? SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED : undefined,
            reason: `Returned existing hosted order ${existingIntentOrder.orderId} for intent "${trimmedIntent}" (status: ${existingIntentOrder.status}).`,
            order: structuredClone(existingIntentOrder),
          };
        }
      }

      if (input.buyerAgentDid !== budget.policy.agentDid) {
        return {
          ok: false,
          reusedExisting: false,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_INVALID,
          reason: `Caller agent "${input.buyerAgentDid}" does not match policy agent "${budget.policy.agentDid}".`,
        };
      }

      this.rollDailyWindowIfNeeded(budget, now);
      this.saveBudgetRow(budget);
      // Release any expired UNSUBMITTED holds cleanly before computing available budget/holds
      // (NEVER releases submitted or recovery_pending orders!).
      this.expireUnsubmittedOrdersInTx(budget, now);
      const holds = this.computeBudgetOpenHolds(budget.budgetId);
      const effectiveFundingSource: OrderFundingSource =
        input.fundingSource ?? budget.policy.fundingSource ?? 'dedicated_payer';
      const payerHolds = this.computePayerWideOpenHolds(
        budget.policy.network,
        budget.policy.payerAddress,
        budget.policy.asset.assetId,
        budget.policy.feeAsset.assetId,
        {
          fundingSource: effectiveFundingSource,
          ownerDid: budget.policy.ownerDid,
          alreadyHeldOrderIds: input.alreadyHeldOrderIds ? new Set(input.alreadyHeldOrderIds) : undefined,
        },
      );
      const orderId = `ord_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

      const fullQuote: SpendOrderQuoteForDecision = { ...input.quote, orderId };
      const sameFeeAsset = budget.policy.asset.assetId === budget.policy.feeAsset.assetId;
      // Deduct payer-wide open purchase holds AND same-asset fee holds!
      const effectiveAvailableAsset =
        input.payerAvailableAssetAtomic === null
          ? null
          : input.payerAvailableAssetAtomic > payerHolds.sameAssetHeldTotal
            ? input.payerAvailableAssetAtomic - payerHolds.sameAssetHeldTotal
            : 0n;
      const effectiveAvailableFee =
        input.payerAvailableFeeAtomic === null
          ? null
          : sameFeeAsset
            ? effectiveAvailableAsset
            : input.payerAvailableFeeAtomic > payerHolds.distinctFeeAssetHeldTotal
              ? input.payerAvailableFeeAtomic - payerHolds.distinctFeeAssetHeldTotal
              : 0n;

      const decision = evaluateSpendControlDecision({
        policy: budget.policy,
        policyFrozen: budget.frozen,
        policyRevoked: budget.revoked,
        liveBindingNonce: input.liveBindingNonce,
        livePayerAddress: input.livePayerAddress,
        quote: fullQuote,
        usage: {
          dailyWindowKey: budget.dailyWindowKey,
          dailyCommittedAtomic: BigInt(budget.dailyCommittedAtomic),
          openHoldPurchaseAtomic: holds.openHoldPurchaseAtomic +
            (sameFeeAsset && budget.policy.limits.includeSameAssetFeeInCaps ? holds.openHoldFeeAtomic : 0n),
          totalCommittedAtomic: BigInt(budget.totalCommittedAtomic),
          distinctOrderCount: budget.distinctCommittedOrders + holds.openHoldOrderCount,
          dailyCommittedAndHeldUsdMicros: BigInt(budget.dailyCommittedUsdMicros) + holds.openHoldUsdMicros,
          payerAvailableAssetAtomic: effectiveAvailableAsset,
          payerAvailableFeeAtomic: effectiveAvailableFee,
        },
        pinnedUsdRate: input.pinnedUsdRate,
        nowMs: now,
      });

      const resolvedFundingSource: OrderFundingSource = input.fundingSource ?? 'dedicated_payer';
      if (decision.decision === 'deny') {
        const deniedOrder: AuthoritativeOrderRecord = {
          orderId,
          budgetId: budget.budgetId,
          idempotencyKey: input.idempotencyKey,
          requestDigest: input.requestDigest,
          termsDigest,
          connectorId: input.connectorId,
          buyerAgentDid: input.buyerAgentDid,
          ownerDid: budget.policy.ownerDid,
          payerAddress: budget.policy.payerAddress,
          fundingSource: resolvedFundingSource,
          intentId: input.intentId,
          executionContext: input.executionContext ? structuredClone(input.executionContext) : undefined,
          policyId: budget.policy.policyId,
          policyVersion: budget.policy.version,
          policyDigest: budget.policy.policyDigest,
          status: 'denied',
          decisionActor: 'denied',
          decisionReason: decision.reason,
          quote: fullQuote,
          reservedPurchaseAtomic: '0',
          reservedFeeAtomic: '0',
          reservationActive: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        this.saveOrderRow(deniedOrder);
        this.saveIdempotencyOrderId(idemKey, orderId);
        return {
          ok: false,
          reusedExisting: false,
          code: decision.code,
          reason: decision.reason,
          order: structuredClone(deniedOrder),
        };
      }

      if (decision.decision === 'approval_required') {
        const quoteExpMs = Date.parse(fullQuote.quoteExpiresAt);
        const policyExpMs = Date.parse(budget.policy.expiresAt);
        const earliestExpiryMs = Math.min(now + this.approvalTtlMs, quoteExpMs, policyExpMs);
        const challenge: OrderApprovalChallenge = {
          challengeId: `apr_${randomBytes(12).toString('hex')}`,
          orderId,
          policyId: budget.policy.policyId,
          policyVersion: budget.policy.version,
          policyDigest: budget.policy.policyDigest,
          termsDigest,
          nonce: randomBytes(16).toString('hex'),
          createdAt: nowIso,
          expiresAt: new Date(earliestExpiryMs).toISOString(),
          consumed: false,
        };
        const pendingOrder: AuthoritativeOrderRecord = {
          orderId,
          budgetId: budget.budgetId,
          idempotencyKey: input.idempotencyKey,
          requestDigest: input.requestDigest,
          termsDigest,
          connectorId: input.connectorId,
          buyerAgentDid: input.buyerAgentDid,
          ownerDid: budget.policy.ownerDid,
          payerAddress: budget.policy.payerAddress,
          fundingSource: resolvedFundingSource,
          intentId: input.intentId,
          executionContext: input.executionContext ? structuredClone(input.executionContext) : undefined,
          policyId: budget.policy.policyId,
          policyVersion: budget.policy.version,
          policyDigest: budget.policy.policyDigest,
          status: 'approval_pending',
          decisionActor: 'owner_explicit_approval',
          decisionReason: decision.reason,
          quote: fullQuote,
          reservedPurchaseAtomic: '0',
          reservedFeeAtomic: '0',
          reservedUsdMicros: decision.computedUsdMicros,
          reservationActive: false,
          approvalChallenge: challenge,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        this.saveOrderRow(pendingOrder);
        this.saveIdempotencyOrderId(idemKey, orderId);
        this.linkHostedIntentOrderInTx(budget.policy.ownerDid, input.intentId, orderId, nowIso);
        return {
          ok: true,
          reusedExisting: false,
          code: SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED,
          reason: decision.reason,
          order: structuredClone(pendingOrder),
        };
      }

      const reservedOrder: AuthoritativeOrderRecord = {
        orderId,
        budgetId: budget.budgetId,
        idempotencyKey: input.idempotencyKey,
        requestDigest: input.requestDigest,
        termsDigest,
        connectorId: input.connectorId,
        buyerAgentDid: input.buyerAgentDid,
        ownerDid: budget.policy.ownerDid,
        payerAddress: budget.policy.payerAddress,
        fundingSource: resolvedFundingSource,
        intentId: input.intentId,
        executionContext: input.executionContext ? structuredClone(input.executionContext) : undefined,
        policyId: budget.policy.policyId,
        policyVersion: budget.policy.version,
        policyDigest: budget.policy.policyDigest,
        status: 'reserved',
        decisionActor: 'delegated_auto_under_owner_mandate',
        decisionReason: decision.reason,
        quote: fullQuote,
        reservedPurchaseAtomic: fullQuote.purchaseAtomic,
        reservedFeeAtomic: fullQuote.buyerFeeAtomic,
        reservedUsdMicros: decision.computedUsdMicros,
        reservationActive: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.saveOrderRow(reservedOrder);
      this.saveIdempotencyOrderId(idemKey, orderId);
      this.linkHostedIntentOrderInTx(budget.policy.ownerDid, input.intentId, orderId, nowIso);
      return {
        ok: true,
        reusedExisting: false,
        reason: decision.reason,
        order: structuredClone(reservedOrder),
      };
    });
  }

  /**
   * Out-of-band owner approval resolution.
   * Rejects voice/chat/model origins, missing/unverified owner evidence, implicit decisions,
   * expired tickets, frozen budgets, superseded policies, and newly exceeded caps!
   */
  async resolveOwnerApproval(input: {
    orderId: string;
    decision: 'approve' | 'reject';
    evidence: OrderOwnerApprovalEvidence;
    payerAvailableAssetAtomic: bigint | null;
    payerAvailableFeeAtomic: bigint | null;
    alreadyHeldOrderIds?: string[];
    liveBindingNonce?: string;
    livePayerAddress?: string;
    pinnedUsdRate?: PinnedUsdRate | null;
  }): Promise<{ ok: boolean; code?: string; reason: string; order?: AuthoritativeOrderRecord }> {
    if (input.decision !== 'approve' && input.decision !== 'reject') {
      return {
        ok: false,
        code: ORDER_ENGINE_ERROR_CODES.APPROVAL_DECISION_INVALID,
        reason: 'Explicit decision ("approve" or "reject") is required.',
      };
    }
    if (!input.evidence || ['voice', 'chat', 'model_mcp'].includes(input.evidence.originChannel)) {
      return {
        ok: false,
        code: ORDER_ENGINE_ERROR_CODES.APPROVAL_ORIGIN_FORBIDDEN,
        reason: 'Voice, chat, and model MCP channels cannot approve or reject spending tickets.',
      };
    }

    // Run async cryptographic verification BEFORE opening the SQLite write transaction!
    const snapshotOrder = this.loadOrderRow(input.orderId);
    if (!snapshotOrder) {
      return { ok: false, code: ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND, reason: `Order "${input.orderId}" not found.` };
    }
    if (snapshotOrder.status !== 'approval_pending' || !snapshotOrder.approvalChallenge) {
      return {
        ok: false,
        code: ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION,
        reason: `Order "${snapshotOrder.orderId}" is not awaiting approval (status: ${snapshotOrder.status}).`,
        order: structuredClone(snapshotOrder),
      };
    }
    const snapshotBudget = this.loadBudgetRow(snapshotOrder.budgetId);
    if (!snapshotBudget) {
      return { ok: false, code: ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED, reason: 'Budget not found.' };
    }
    if (!input.evidence.signature?.trim() || input.evidence.signerDid !== snapshotBudget.policy.ownerDid) {
      return {
        ok: false,
        code: ORDER_ENGINE_ERROR_CODES.OWNER_EVIDENCE_REQUIRED,
        reason: 'Fresh owner signature from the policy owner is required.',
      };
    }
    if ((input.evidence.scheme as string) === 'demo-preview-only') {
      return {
        ok: false,
        code: ORDER_ENGINE_ERROR_CODES.OWNER_EVIDENCE_REQUIRED,
        reason: 'Demo preview signatures cannot approve or reject live orders.',
      };
    }
    if (this.verifyApprovalEv) {
      const verified = await this.verifyApprovalEv(
        snapshotOrder.approvalChallenge,
        input.evidence,
        snapshotBudget.policy,
        input.decision,
      );
      if (!verified) {
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.OWNER_EVIDENCE_REQUIRED,
          reason: 'Owner approval cryptographic signature verification failed.',
        };
      }
    } else if (this.requireCryptoVerify) {
      return {
        ok: false,
        code: ORDER_ENGINE_ERROR_CODES.OWNER_EVIDENCE_REQUIRED,
        reason: 'Production Spend Control requires a configured owner approval signature verifier.',
      };
    }

    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(input.orderId);
      if (!order) {
        return { ok: false, code: ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND, reason: `Order "${input.orderId}" not found.` };
      }
      if (order.status !== 'approval_pending' || !order.approvalChallenge) {
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION,
          reason: `Order "${order.orderId}" is not awaiting approval (status: ${order.status}).`,
          order: structuredClone(order),
        };
      }
      const budget = this.loadBudgetRow(order.budgetId);
      if (!budget) {
        return { ok: false, code: ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED, reason: 'Budget not found.' };
      }

      const now = this.nowFn();
      const nowIso = new Date(now).toISOString();
      const ch = order.approvalChallenge;
      if (ch.consumed || input.evidence.challengeId !== ch.challengeId) {
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.APPROVAL_CHALLENGE_INVALID,
          reason: 'Approval challenge is invalid or already consumed.',
        };
      }
      if (Date.parse(ch.expiresAt) <= now) {
        ch.consumed = true;
        order.status = 'expired';
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.APPROVAL_EXPIRED,
          reason: 'Approval ticket expired before owner decision.',
          order: structuredClone(order),
        };
      }

      if (input.decision === 'reject') {
        ch.consumed = true;
        order.status = 'denied';
        order.decisionReason = 'Rejected explicitly by owner.';
        order.ownerApprovalEvidence = structuredClone(input.evidence);
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        return { ok: true, reason: 'Order rejected by owner.', order: structuredClone(order) };
      }

      if (budget.policy.version !== ch.policyVersion || budget.policy.policyDigest !== ch.policyDigest) {
        ch.consumed = true;
        order.status = 'expired';
        order.decisionReason = 'Spend Control policy changed while approval was pending; fresh order required.';
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        return {
          ok: false,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_SUPERSEDED,
          reason: order.decisionReason,
          order: structuredClone(order),
        };
      }

      this.rollDailyWindowIfNeeded(budget, now);
      this.saveBudgetRow(budget);
      // Release any expired UNSUBMITTED holds cleanly before computing available budget/holds
      // (NEVER releases submitted or recovery_pending orders!).
      this.expireUnsubmittedOrdersInTx(budget, now);
      const holds = this.computeBudgetOpenHolds(budget.budgetId);
      const payerHolds = this.computePayerWideOpenHolds(
        budget.policy.network,
        budget.policy.payerAddress,
        budget.policy.asset.assetId,
        budget.policy.feeAsset.assetId,
        {
          fundingSource: order.fundingSource,
          ownerDid: order.ownerDid,
          alreadyHeldOrderIds: input.alreadyHeldOrderIds ? new Set(input.alreadyHeldOrderIds) : undefined,
        },
      );
      const sameFeeAsset = budget.policy.asset.assetId === budget.policy.feeAsset.assetId;
      const effectiveAvailableAsset =
        input.payerAvailableAssetAtomic === null
          ? null
          : input.payerAvailableAssetAtomic > payerHolds.sameAssetHeldTotal
            ? input.payerAvailableAssetAtomic - payerHolds.sameAssetHeldTotal
            : 0n;
      const effectiveAvailableFee =
        input.payerAvailableFeeAtomic === null
          ? null
          : sameFeeAsset
            ? effectiveAvailableAsset
            : input.payerAvailableFeeAtomic > payerHolds.distinctFeeAssetHeldTotal
              ? input.payerAvailableFeeAtomic - payerHolds.distinctFeeAssetHeldTotal
              : 0n;

      const recheck = evaluateSpendControlDecision({
        policy: budget.policy,
        policyFrozen: budget.frozen,
        policyRevoked: budget.revoked,
        liveBindingNonce: input.liveBindingNonce,
        livePayerAddress: input.livePayerAddress,
        quote: order.quote,
        usage: {
          dailyWindowKey: budget.dailyWindowKey,
          dailyCommittedAtomic: BigInt(budget.dailyCommittedAtomic),
          openHoldPurchaseAtomic: holds.openHoldPurchaseAtomic +
            (sameFeeAsset && budget.policy.limits.includeSameAssetFeeInCaps ? holds.openHoldFeeAtomic : 0n),
          totalCommittedAtomic: BigInt(budget.totalCommittedAtomic),
          distinctOrderCount: budget.distinctCommittedOrders + holds.openHoldOrderCount,
          dailyCommittedAndHeldUsdMicros: BigInt(budget.dailyCommittedUsdMicros) + holds.openHoldUsdMicros,
          payerAvailableAssetAtomic: effectiveAvailableAsset,
          payerAvailableFeeAtomic: effectiveAvailableFee,
        },
        pinnedUsdRate: input.pinnedUsdRate,
        nowMs: now,
      });

      if (recheck.decision === 'deny') {
        ch.consumed = true;
        order.status = 'denied';
        order.decisionReason = recheck.reason;
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        return { ok: false, code: recheck.code, reason: recheck.reason, order: structuredClone(order) };
      }

      ch.consumed = true;
      order.status = 'reserved';
      order.decisionActor = 'owner_explicit_approval';
      order.decisionReason = 'Approved by owner with fresh cryptographic evidence and reserved atomically.';
      order.ownerApprovalEvidence = structuredClone(input.evidence);
      order.reservedPurchaseAtomic = order.quote.purchaseAtomic;
      order.reservedFeeAtomic = order.quote.buyerFeeAtomic;
      order.reservationActive = true;
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return { ok: true, reason: order.decisionReason, order: structuredClone(order) };
    });
  }

  /**
   * Internal helper executed inside `BEGIN IMMEDIATE` that expires ONLY unsubmitted open orders
   * (`approval_pending`, `reserved`, `authorized`) whose quote or policy has expired.
   * NEVER releases `submitted` or `recovery_pending` orders!
   */
  private expireUnsubmittedOrdersInTx(budget: AuthoritativeBudgetState, now: number): number {
    const nowIso = new Date(now).toISOString();
    const policyExpired = Date.parse(budget.policy.expiresAt) <= now;
    const openOrders = this.backend.listOpenOrdersForBudget(budget.budgetId);
    let released = 0;
    for (const ord of openOrders) {
      if (ord.status !== 'approval_pending' && ord.status !== 'reserved' && ord.status !== 'authorized') continue;
      const quoteExpired = Date.parse(ord.quote.quoteExpiresAt) <= now;
      const approvalExpired = ord.approvalChallenge ? Date.parse(ord.approvalChallenge.expiresAt) <= now : false;
      const policySuperseded =
        ord.policyVersion !== budget.policy.version || ord.policyDigest !== budget.policy.policyDigest;
      if (!policyExpired && !quoteExpired && !approvalExpired && !policySuperseded) continue;
      ord.status = 'expired';
      ord.reservationActive = false;
      if (ord.approvalChallenge) ord.approvalChallenge.consumed = true;
      ord.decisionReason = policySuperseded
        ? `Order bound to policy v${ord.policyVersion} superseded by v${budget.policy.version}.`
        : policyExpired
          ? 'Spend Control policy expired before submission.'
          : quoteExpired
            ? 'Merchant quote expired before submission.'
            : 'Approval ticket expired before owner decision.';
      ord.updatedAt = nowIso;
      this.saveOrderRow(ord);
      released += 1;
    }
    return released;
  }

  /**
   * Explicitly sweeps and commits expiry of unsubmitted expired orders (releasing their purchase hold,
   * fee hold, and order slot atomically). Uncertain `submitted` / `recovery_pending` orders are untouched.
   */
  async releaseExpiredUnsubmittedHolds(budgetId?: string): Promise<number> {
    return this.withImmediateTx(() => {
      const now = this.nowFn();
      const targetBudgets = budgetId ? [budgetId] : this.backend.listBudgetIdsForOwner();
      let totalReleased = 0;
      for (const bid of targetBudgets) {
        const b = this.loadBudgetRow(bid);
        if (b) totalReleased += this.expireUnsubmittedOrdersInTx(b, now);
      }
      return totalReleased;
    });
  }

  /**
   * Signing-boundary re-check & durable submission journaling BEFORE transmitting to the chain.
   * Reloads durable budget & order inside SQLite `BEGIN IMMEDIATE` and refuses submission if
   * frozen, revoked, policy superseded, quote expired, policy expired, or payer binding rotated!
   *
   * IMPORTANT: Expiry state transitions (`expired`, `reservationActive = false`) are COMMITTED first
   * and rejected AFTER transaction commit so purchase/fee/order-slot holds are never rolled back into limbo!
   */
  async markSubmitted(
    orderId: string,
    attempt: { attemptId: string; txHash?: string; nonce?: string; expiryUnixSec?: number },
    liveChecks?: { liveBindingNonce?: string; livePayerAddress?: string },
  ): Promise<AuthoritativeOrderRecord> {
    const outcome = await this.withImmediateTx<
      { ok: true; order: AuthoritativeOrderRecord } | { ok: false; errorMessage: string }
    >(() => {
      const now = this.nowFn();
      const nowIso = new Date(now).toISOString();
      const order = this.loadOrderRow(orderId);
      if (!order) return { ok: false, errorMessage: `${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.` };
      const isSubmittedResume = order.status === 'submitted' || order.status === 'recovery_pending';
      if (order.status !== 'reserved' && order.status !== 'authorized' && !isSubmittedResume) {
        return {
          ok: false,
          errorMessage: `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot submit order in status "${order.status}".`,
        };
      }

      const incomingAttemptId = String(attempt?.attemptId ?? '').trim();
      const incomingNonce = attempt?.nonce !== undefined && attempt?.nonce !== null ? String(attempt.nonce).trim() : undefined;
      const incomingTxHash = attempt?.txHash !== undefined && attempt?.txHash !== null ? String(attempt.txHash).trim() : undefined;
      const incomingExpiryUnixSec =
        typeof attempt?.expiryUnixSec === 'number' && Number.isFinite(attempt.expiryUnixSec) && attempt.expiryUnixSec > 0
          ? Math.floor(attempt.expiryUnixSec)
          : undefined;

      if (isSubmittedResume) {
        const existingAttempt = order.submissionAttempt;
        if (!existingAttempt || !incomingAttemptId || existingAttempt.attemptId !== incomingAttemptId) {
          return {
            ok: false,
            errorMessage: `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot submit order in status "${order.status}" with non-matching attemptId.`,
          };
        }
        if (existingAttempt.nonce && incomingNonce && existingAttempt.nonce !== incomingNonce) {
          return {
            ok: false,
            errorMessage: `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot resume submit for order "${orderId}" with conflicting nonce (${incomingNonce} !== ${existingAttempt.nonce}).`,
          };
        }
        if (existingAttempt.txHash && incomingTxHash && existingAttempt.txHash.toLowerCase() !== incomingTxHash.toLowerCase()) {
          return {
            ok: false,
            errorMessage: `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot resume submit for order "${orderId}" with conflicting txHash.`,
          };
        }
      }

      const budget = this.loadBudgetRow(order.budgetId);
      if (!budget || budget.frozen || budget.revoked) {
        return {
          ok: false,
          errorMessage: `${SPEND_CONTROL_ERROR_CODES.POLICY_FROZEN}: Budget frozen or revoked before submission.`,
        };
      }
      if (liveChecks?.liveBindingNonce !== undefined && liveChecks.liveBindingNonce !== budget.policy.bindingNonce) {
        return {
          ok: false,
          errorMessage: `${SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH}: Finalized on-chain binding nonce rotated before submission.`,
        };
      }
      if (liveChecks?.livePayerAddress !== undefined && liveChecks.livePayerAddress !== budget.policy.payerAddress) {
        return {
          ok: false,
          errorMessage: `${SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH}: Connected payer address changed before submission.`,
        };
      }

      // If this is an idempotent resume of a `/submit` whose txHash was ALREADY persisted, still update
      // optional expiryUnixSec if missing, and return the recorded order cleanly ONLY for reconciliation/broadcast
      // checks (caller MUST check quote/transfer expiry & on-chain status before any first broadcast!).
      if (isSubmittedResume && order.submissionAttempt?.txHash) {
        if (!order.submissionAttempt.expiryUnixSec && incomingExpiryUnixSec) {
          order.submissionAttempt.expiryUnixSec = incomingExpiryUnixSec;
          order.updatedAt = nowIso;
          this.saveOrderRow(order);
        }
        return { ok: true, order: structuredClone(order) };
      }

      if (order.policyVersion !== budget.policy.version || order.policyDigest !== budget.policy.policyDigest) {
        order.status = 'expired';
        order.reservationActive = false;
        order.decisionReason = `Order bound to policy v${order.policyVersion} superseded by v${budget.policy.version}.`;
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        return {
          ok: false,
          errorMessage: `${SPEND_CONTROL_ERROR_CODES.POLICY_SUPERSEDED}: ${order.decisionReason}`,
        };
      }
      if (Date.parse(budget.policy.expiresAt) <= now) {
        order.status = 'expired';
        order.reservationActive = false;
        order.decisionReason = 'Spend Control policy expired before submission.';
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        return {
          ok: false,
          errorMessage: `${SPEND_CONTROL_ERROR_CODES.POLICY_EXPIRED}: ${order.decisionReason}`,
        };
      }
      if (Date.parse(order.quote.quoteExpiresAt) <= now) {
        order.status = 'expired';
        order.reservationActive = false;
        order.decisionReason = 'Merchant quote expired before submission.';
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        return {
          ok: false,
          errorMessage: `${SPEND_CONTROL_ERROR_CODES.POLICY_EXPIRED}: ${order.decisionReason}`,
        };
      }

      order.status = 'submitted';
      order.submissionAttempt = {
        attemptId: incomingAttemptId || order.submissionAttempt?.attemptId || `att_${order.orderId}`,
        submittedAt: order.submissionAttempt?.submittedAt ?? nowIso,
        ...(order.submissionAttempt?.nonce || incomingNonce ? { nonce: order.submissionAttempt?.nonce ?? incomingNonce } : {}),
        ...(order.submissionAttempt?.txHash || incomingTxHash ? { txHash: order.submissionAttempt?.txHash ?? incomingTxHash } : {}),
        ...(order.submissionAttempt?.expiryUnixSec || incomingExpiryUnixSec
          ? { expiryUnixSec: order.submissionAttempt?.expiryUnixSec ?? incomingExpiryUnixSec }
          : {}),
      };
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return { ok: true, order: structuredClone(order) };
    });

    if (!outcome.ok) {
      throw new Error(outcome.errorMessage);
    }
    return outcome.order;
  }

  /**
   * Journals the returned chain transaction hash/nonce immediately on an active `submitted` or
   * `recovery_pending` order so recovery always reconciles against the exact txHash.
   * Idempotent for identical `(orderId, txHash)` retries (including after a dropped HTTP response),
   * while strictly refusing to overwrite an already-recorded different `txHash`.
   */
  async recordSubmittedTxHash(
    orderId: string,
    patch: { txHash: string; nonce?: string; expiryUnixSec?: number },
  ): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      const cleanTxHash = String(patch.txHash ?? '').trim();
      if (!cleanTxHash) {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Non-empty txHash is required.`);
      }
      const cleanNonce = patch.nonce !== undefined && patch.nonce !== null ? String(patch.nonce).trim() : undefined;
      const cleanExpiry =
        typeof patch.expiryUnixSec === 'number' && Number.isFinite(patch.expiryUnixSec) && patch.expiryUnixSec > 0
          ? Math.floor(patch.expiryUnixSec)
          : undefined;

      if (order.status === 'paid_delivery_pending' || order.status === 'settled' || order.status === 'delivered') {
        const recorded = (order.settlement?.txHash || order.submissionAttempt?.txHash || '').trim();
        if (recorded && recorded.toLowerCase() === cleanTxHash.toLowerCase()) {
          return structuredClone(order);
        }
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot journal conflicting txHash in status "${order.status}".`);
      }

      if (order.status !== 'submitted' && order.status !== 'recovery_pending') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot journal txHash in status "${order.status}".`);
      }

      if (order.submissionAttempt?.txHash) {
        if (order.submissionAttempt.txHash.toLowerCase() !== cleanTxHash.toLowerCase()) {
          throw new Error(
            `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Order "${orderId}" already recorded txHash ${order.submissionAttempt.txHash.slice(0, 12)}…; refusing to overwrite with a different txHash.`,
          );
        }
        if (cleanNonce && order.submissionAttempt.nonce && order.submissionAttempt.nonce !== cleanNonce) {
          throw new Error(
            `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Order "${orderId}" already recorded nonce ${order.submissionAttempt.nonce}; refusing conflicting nonce ${cleanNonce}.`,
          );
        }
        let dirty = false;
        if (!order.submissionAttempt.nonce && cleanNonce) {
          order.submissionAttempt.nonce = cleanNonce;
          dirty = true;
        }
        if (!order.submissionAttempt.expiryUnixSec && cleanExpiry) {
          order.submissionAttempt.expiryUnixSec = cleanExpiry;
          dirty = true;
        }
        if (dirty) {
          order.updatedAt = new Date(this.nowFn()).toISOString();
          this.saveOrderRow(order);
        }
        return structuredClone(order);
      }

      if (cleanNonce && order.submissionAttempt?.nonce && order.submissionAttempt.nonce !== cleanNonce) {
        throw new Error(
          `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Order "${orderId}" already recorded nonce ${order.submissionAttempt.nonce}; refusing conflicting nonce ${cleanNonce}.`,
        );
      }

      const nowIso = new Date(this.nowFn()).toISOString();
      order.submissionAttempt = {
        attemptId: order.submissionAttempt?.attemptId ?? `att_${order.orderId}`,
        submittedAt: order.submissionAttempt?.submittedAt ?? nowIso,
        ...order.submissionAttempt,
        txHash: cleanTxHash,
        ...(cleanNonce ? { nonce: cleanNonce } : {}),
        ...(cleanExpiry ? { expiryUnixSec: cleanExpiry } : {}),
      };
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Resolves a `submitted` / `recovery_pending` order whose signed transfer is provably expired and
   * absent on-chain (verified by caller via chain finality + account nonce), releasing the hold cleanly
   * without leaving the order stuck in `submitted` forever or issuing a second payment.
   */
  async resolveExpiredAbsentSubmission(
    orderId: string,
    reason = 'Signed transfer expired provably absent on-chain before inclusion.',
  ): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status === 'expired' || order.status === 'failed_before_submit') {
        return structuredClone(order);
      }
      if (order.status !== 'submitted' && order.status !== 'recovery_pending') {
        throw new Error(
          `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot resolve expired absent submission in status "${order.status}".`,
        );
      }
      const nowIso = new Date(this.nowFn()).toISOString();
      order.status = 'expired';
      order.reservationActive = false;
      order.decisionReason = reason;
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Durable per-order delivery lease inside SQLite `BEGIN IMMEDIATE` with a monotonic fencing epoch
   * (`claimEpoch`) and persisted `providerIdempotencyKey` / `providerJobId` so overlapping runners
   * cannot run conflicting fulfillment calls, double-bill upstream providers, or commit stale results.
   */
  async tryClaimDelivery(
    orderId: string,
    claimId: string,
    leaseMs = 120_000,
  ): Promise<{
    claimed: boolean;
    claimEpoch?: number;
    providerIdempotencyKey?: string;
    providerJobId?: string;
    existingClaimId?: string;
    status?: AuthoritativeOrderStatus;
  }> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) return { claimed: false };
      if (order.status !== 'paid_delivery_pending' && order.status !== 'settled') {
        return { claimed: false, status: order.status };
      }
      const now = this.nowFn();
      const existing = order.deliveryClaim;
      if (existing && existing.claimId !== claimId && Date.parse(existing.leaseExpiresAt) > now) {
        return { claimed: false, existingClaimId: existing.claimId, status: order.status };
      }
      const nowIso = new Date(now).toISOString();
      const isSameActiveClaim =
        Boolean(existing && existing.claimId === claimId && Date.parse(existing.leaseExpiresAt) > now);
      const nextEpoch = isSameActiveClaim
        ? (existing!.claimEpoch || order.deliveryClaimEpoch || 1)
        : (order.deliveryClaimEpoch ?? existing?.claimEpoch ?? 0) + 1;
      order.deliveryClaimEpoch = nextEpoch;
      if (!order.providerIdempotencyKey) {
        order.providerIdempotencyKey = `prov_${order.orderId}`;
      }
      order.deliveryClaim = {
        claimId,
        claimEpoch: nextEpoch,
        claimedAt: isSameActiveClaim ? existing!.claimedAt : nowIso,
        ...(isSameActiveClaim ? { renewedAt: nowIso } : {}),
        leaseExpiresAt: new Date(now + Math.max(50, leaseMs)).toISOString(),
        ...(order.providerJobId ? { providerJobId: order.providerJobId } : {}),
      };
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return {
        claimed: true,
        claimEpoch: nextEpoch,
        providerIdempotencyKey: order.providerIdempotencyKey,
        providerJobId: order.providerJobId,
        status: order.status,
      };
    });
  }

  /**
   * Heartbeat lease renewal for long-running deliveries. Verifies active ownership (`claimId` +
   * monotonic `expectedEpoch` + unexpired lease) inside `BEGIN IMMEDIATE` before extending.
   */
  async renewDeliveryClaim(
    orderId: string,
    claimId: string,
    expectedEpoch: number,
    extendMs = 120_000,
  ): Promise<{
    renewed: boolean;
    claimEpoch?: number;
    leaseExpiresAt?: string;
    status?: AuthoritativeOrderStatus;
  }> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) return { renewed: false };
      if (order.status !== 'paid_delivery_pending' && order.status !== 'settled') {
        return { renewed: false, status: order.status };
      }
      const now = this.nowFn();
      const existing = order.deliveryClaim;
      if (
        !existing ||
        existing.claimId !== claimId ||
        existing.claimEpoch !== expectedEpoch ||
        Date.parse(existing.leaseExpiresAt) <= now
      ) {
        return { renewed: false, status: order.status };
      }
      const nowIso = new Date(now).toISOString();
      const nextExpiry = new Date(now + Math.max(50, extendMs)).toISOString();
      existing.renewedAt = nowIso;
      existing.leaseExpiresAt = nextExpiry;
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return {
        renewed: true,
        claimEpoch: existing.claimEpoch,
        leaseExpiresAt: nextExpiry,
        status: order.status,
      };
    });
  }

  /**
   * Persists an upstream provider job ID under the active delivery fencing epoch so any takeover
   * runner after a crash reconciles the existing upstream job instead of creating a duplicate one.
   */
  async recordDeliveryProviderJob(
    orderId: string,
    claimId: string,
    expectedEpoch: number,
    providerJobId: string,
  ): Promise<{ recorded: boolean; providerJobId?: string }> {
    const cleanJobId = String(providerJobId || '').trim();
    if (!cleanJobId) return { recorded: false };
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) return { recorded: false };
      const now = this.nowFn();
      const existing = order.deliveryClaim;
      if (
        !existing ||
        existing.claimId !== claimId ||
        existing.claimEpoch !== expectedEpoch ||
        Date.parse(existing.leaseExpiresAt) <= now
      ) {
        return { recorded: false };
      }
      order.providerJobId = cleanJobId;
      existing.providerJobId = cleanJobId;
      order.updatedAt = new Date(now).toISOString();
      this.saveOrderRow(order);
      return { recorded: true, providerJobId: cleanJobId };
    });
  }

  async releaseDeliveryClaim(orderId: string, claimId: string): Promise<void> {
    await this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order || order.deliveryClaim?.claimId !== claimId) return;
      order.deliveryClaim = undefined;
      order.updatedAt = new Date(this.nowFn()).toISOString();
      this.saveOrderRow(order);
    });
  }

  /**
   * Keeps the reservation locked when submission finality is unknown (dropped connection / timeout).
   * Preserves any structured `txHash` / `nonce` on `submissionAttempt` so recovery reconciles cleanly.
   */
  async markUncertainRecoveryPending(
    orderId: string,
    recoveryNote: string,
    attemptPatch?: { txHash?: string; nonce?: string },
  ): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'submitted' && order.status !== 'recovery_pending') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Order "${orderId}" cannot enter recovery_pending from "${order.status}".`);
      }
      const nowIso = new Date(this.nowFn()).toISOString();
      order.status = 'recovery_pending';
      order.reservationActive = true;
      order.recoveryNote = recoveryNote;
      if (attemptPatch && (attemptPatch.txHash || attemptPatch.nonce)) {
        order.submissionAttempt = {
          attemptId: order.submissionAttempt?.attemptId ?? `att_${order.orderId}`,
          submittedAt: order.submissionAttempt?.submittedAt ?? nowIso,
          ...order.submissionAttempt,
          ...(attemptPatch.txHash ? { txHash: attemptPatch.txHash } : {}),
          ...(attemptPatch.nonce ? { nonce: attemptPatch.nonce } : {}),
        };
      }
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /** Releases a reservation cleanly ONLY if submission never occurred. */
  async markFailedBeforeSubmit(orderId: string, reason: string): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'reserved' && order.status !== 'authorized') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot release hold after submission (status: ${order.status}).`);
      }
      order.status = 'failed_before_submit';
      order.reservationActive = false;
      order.decisionReason = reason;
      order.updatedAt = new Date(this.nowFn()).toISOString();
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Releases a hosted external-payout reservation (`submitted` / `reserved` / `authorized`) ONCE when
   * the isolated payout worker proves zero transfer was ever signed or broadcast (`!txHash && !nonce`,
   * ledger payout `cancelled`) — freeing BOTH the ledger hold and the Spend Control reservation!
   */
  async releaseUnsentHostedExternalOrder(orderId: string, reason: string): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status === 'failed_before_submit' && !order.reservationActive) {
        return structuredClone(order);
      }
      if ((order.fundingSource ?? 'dedicated_payer') !== 'hosted_balance') {
        throw new Error(
          `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: releaseUnsentHostedExternalOrder applies strictly to hosted_balance orders.`,
        );
      }
      if (order.status !== 'submitted' && order.status !== 'reserved' && order.status !== 'authorized') {
        throw new Error(
          `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot release unsent hosted order in status "${order.status}".`,
        );
      }
      if (order.submissionAttempt?.txHash || order.submissionAttempt?.nonce) {
        throw new Error(
          `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Refusing to release hosted order "${orderId}" because a txHash or nonce was already recorded; reconcile on-chain first.`,
        );
      }
      order.status = 'failed_before_submit';
      order.reservationActive = false;
      order.decisionReason = reason;
      order.updatedAt = new Date(this.nowFn()).toISOString();
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Reconciles a definitively rejected on-chain transaction: releases the purchase hold while
   * recording any actual buyer gas fee consumed by the chain!
   */
  async markFailedOnChain(
    orderId: string,
    evidence: { txHash?: string; actualBuyerFeeAtomic: string; reason: string },
  ): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'submitted' && order.status !== 'recovery_pending') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot mark failed_onchain from "${order.status}".`);
      }
      const budget = this.loadBudgetRow(order.budgetId);
      if (!budget) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Budget not found.`);
      const nowIso = new Date(this.nowFn()).toISOString();
      const feeBurned = BigInt(evidence.actualBuyerFeeAtomic);
      if (!/^\d+$/.test(evidence.actualBuyerFeeAtomic)) throw new Error(ORDER_ENGINE_ERROR_CODES.SETTLEMENT_EVIDENCE_REQUIRED);
      if (budget.policy.limits.includeSameAssetFeeInCaps && order.quote.assetId === order.quote.feeAssetId) {
        this.rollDailyWindowIfNeeded(budget, Date.parse(nowIso));
        budget.dailyCommittedAtomic = (BigInt(budget.dailyCommittedAtomic) + feeBurned).toString();
        budget.totalCommittedAtomic = (BigInt(budget.totalCommittedAtomic) + feeBurned).toString();
      }
      budget.totalCommittedFeeAtomic = (BigInt(budget.totalCommittedFeeAtomic) + feeBurned).toString();
      budget.updatedAt = nowIso;
      this.saveBudgetRow(budget);

      order.status = 'failed_onchain';
      order.reservationActive = false;
      order.decisionReason = evidence.reason;
      order.updatedAt = nowIso;
      if (evidence.txHash && order.submissionAttempt) {
        order.submissionAttempt.txHash = evidence.txHash;
      }
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Commits verified settlement evidence (direct on-chain finality, x402 v2 settlement, or hosted payable).
   * Transitions to `paid_delivery_pending` so payment and delivery remain strictly separate!
   */
  async markSettled(orderId: string, evidence: OrderSettlementEvidence): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status === 'paid_delivery_pending' || order.status === 'settled' || order.status === 'delivered') {
        const prev = order.settlement;
        const sameKind = prev?.kind === evidence.kind;
        const sameRef =
          evidence.kind === 'hosted_allowance_payable'
            ? Boolean(prev?.internalPaymentId && evidence.internalPaymentId && prev.internalPaymentId === evidence.internalPaymentId)
            : Boolean(prev?.txHash && evidence.txHash && prev.txHash.toLowerCase() === evidence.txHash.toLowerCase());
        if (sameKind && sameRef) {
          return structuredClone(order);
        }
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot settle order in status "${order.status}" with conflicting settlement evidence.`);
      }
      if (!['submitted', 'recovery_pending', 'reserved'].includes(order.status)) {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot settle order in status "${order.status}".`);
      }
      if (evidence.kind === 'direct_onchain' || evidence.kind === 'x402_v2_exact') {
        if (!evidence.verifiedOnChain || !evidence.txHash?.trim()) {
          throw new Error(`${ORDER_ENGINE_ERROR_CODES.SETTLEMENT_EVIDENCE_REQUIRED}: On-chain settlement requires verifiedOnChain=true and a real txHash.`);
        }
      } else if (evidence.kind === 'hosted_allowance_payable') {
        if (evidence.verifiedOnChain || !evidence.internalPaymentId?.trim()) {
          throw new Error(`${ORDER_ENGINE_ERROR_CODES.SETTLEMENT_EVIDENCE_REQUIRED}: Hosted allowance settlement must set verifiedOnChain=false and internalPaymentId.`);
        }
      }

      const budget = this.loadBudgetRow(order.budgetId);
      if (!budget) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Budget not found.`);
      const now = this.nowFn();
      this.rollDailyWindowIfNeeded(budget, now);

      if (!/^\d+$/.test(evidence.actualPurchaseAtomic) || !/^\d+$/.test(evidence.actualBuyerFeeAtomic)) {
        throw new Error(ORDER_ENGINE_ERROR_CODES.SETTLEMENT_EVIDENCE_REQUIRED);
      }
      const actualPurchase = BigInt(evidence.actualPurchaseAtomic);
      const actualFee = BigInt(evidence.actualBuyerFeeAtomic);
      const debit = actualPurchase + (budget.policy.limits.includeSameAssetFeeInCaps &&
        order.quote.assetId === order.quote.feeAssetId ? actualFee : 0n);
      budget.dailyCommittedAtomic = (BigInt(budget.dailyCommittedAtomic) + debit).toString();
      budget.totalCommittedAtomic = (BigInt(budget.totalCommittedAtomic) + debit).toString();
      budget.totalCommittedFeeAtomic = (BigInt(budget.totalCommittedFeeAtomic) + actualFee).toString();
      if (order.reservedUsdMicros) {
        budget.dailyCommittedUsdMicros = (BigInt(budget.dailyCommittedUsdMicros) + BigInt(order.reservedUsdMicros)).toString();
      }
      budget.distinctCommittedOrders += 1;
      budget.updatedAt = new Date(now).toISOString();
      this.saveBudgetRow(budget);

      order.settlement = structuredClone(evidence);
      order.reservationActive = false;
      order.status = 'paid_delivery_pending';
      order.updatedAt = budget.updatedAt;
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Records private verified delivery linked to a settled order.
   * Returns a raw one-time/expiring retrieval token (only its SHA-256 hash is stored!).
   */
  async markDelivered(
    orderId: string,
    input: {
      artifactBytes: Buffer | Uint8Array;
      expectedSha256?: string;
      contentType: string;
      sellerDid: string;
      retrievalTtlMs?: number;
      expectedWidth?: number;
      expectedHeight?: number;
      expectedClaimId?: string;
      expectedClaimEpoch?: number;
      preserveExistingToken?: boolean;
    },
  ): Promise<{ order: AuthoritativeOrderRecord; privateRetrievalToken: string }> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (!input.artifactBytes || input.artifactBytes.byteLength === 0) {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.DELIVERY_DIGEST_MISMATCH}: Delivered artifact cannot be empty (0 bytes).`);
      }
      if (String(input.contentType || '').toLowerCase().includes('image/png')) {
        const pngBuf = Buffer.isBuffer(input.artifactBytes)
          ? input.artifactBytes
          : Buffer.from(input.artifactBytes.buffer, input.artifactBytes.byteOffset, input.artifactBytes.byteLength);
        const pngCheck = validatePngImageBytes(pngBuf, {
          expectedWidth: input.expectedWidth,
          expectedHeight: input.expectedHeight,
          maxDimension: 8192,
        });
        if (!pngCheck.valid) {
          throw new Error(
            `${ORDER_ENGINE_ERROR_CODES.DELIVERY_DIGEST_MISMATCH}: Delivered image/png failed full PNG validation (${pngCheck.error || 'corrupt PNG'}).`,
          );
        }
      }
      const computedSha = createHash('sha256').update(input.artifactBytes).digest('hex');
      if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== computedSha) {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.DELIVERY_DIGEST_MISMATCH}: Delivered artifact SHA-256 does not match expected digest.`);
      }
      if (order.status === 'refunded' || order.status === 'refund_pending') {
        throw new Error(
          `ORDER_ALREADY_REFUNDED: Order "${orderId}" is in status "${order.status}" (case ${order.refund?.caseId ?? 'recorded'}); refusing to mark delivered.`,
        );
      }
      if (order.status === 'delivered') {
        if (order.delivery?.artifactSha256 === computedSha && order.delivery?.sellerDid === input.sellerDid) {
          const now = this.nowFn();
          if (input.preserveExistingToken) {
            // Do NOT rotate existing retrieval token simply to sync another runner — keeps alternating dual-runner reads working!
            return { order: structuredClone(order), privateRetrievalToken: '' };
          }
          const rawToken = `dlv_${randomBytes(24).toString('hex')}`;
          order.delivery.deliveryTokenHash = sha256Hex(rawToken);
          order.delivery.retrievalExpiresAt = new Date(now + (input.retrievalTtlMs ?? 24 * 60 * 60_000)).toISOString();
          order.updatedAt = new Date(now).toISOString();
          this.saveOrderRow(order);
          return { order: structuredClone(order), privateRetrievalToken: rawToken };
        }
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Order "${orderId}" is already delivered with a different artifact.`);
      }
      if (order.status !== 'paid_delivery_pending' && order.status !== 'settled') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot mark delivered before settlement (status: ${order.status}).`);
      }
      if (input.expectedClaimId || input.expectedClaimEpoch !== undefined) {
        const nowClaim = this.nowFn();
        if (
          !order.deliveryClaim ||
          (input.expectedClaimId && order.deliveryClaim.claimId !== input.expectedClaimId) ||
          (input.expectedClaimEpoch !== undefined && order.deliveryClaim.claimEpoch !== input.expectedClaimEpoch) ||
          Date.parse(order.deliveryClaim.leaseExpiresAt) <= nowClaim
        ) {
          throw new Error(
            `DELIVERY_CLAIM_LOST: Order "${orderId}" requires an active, unexpired delivery claim matching id="${input.expectedClaimId ?? '*'}" epoch=${String(input.expectedClaimEpoch ?? '*')} (current id="${order.deliveryClaim?.claimId ?? 'none'}" epoch=${String(order.deliveryClaim?.claimEpoch ?? 'none')}).`,
          );
        }
      }
      const now = this.nowFn();
      const nowIso = new Date(now).toISOString();
      const rawToken = `dlv_${randomBytes(24).toString('hex')}`;
      const tokenHash = sha256Hex(rawToken);
      const deliveryReceiptDigest = sha256Hex({
        orderId: order.orderId,
        policyDigest: order.policyDigest,
        termsDigest: order.termsDigest,
        settlementTx: order.settlement?.txHash ?? order.settlement?.internalPaymentId ?? '',
        artifactSha256: computedSha,
        sellerDid: input.sellerDid,
        deliveredAt: nowIso,
      });

      order.delivery = {
        deliveryTokenHash: tokenHash,
        artifactSha256: computedSha,
        contentType: input.contentType,
        byteLength: input.artifactBytes.byteLength,
        deliveredAt: nowIso,
        retrievalExpiresAt: new Date(now + (input.retrievalTtlMs ?? 24 * 60 * 60_000)).toISOString(),
        publicAgentCardOptIn: false,
        sellerDid: input.sellerDid,
        deliveryReceiptDigest,
      };
      order.status = 'delivered';
      order.deliveryClaim = undefined;
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return { order: structuredClone(order), privateRetrievalToken: rawToken };
    });
  }

  /**
   * Phase 1 of two-phase refund evidence (`refund_pending` -> `refunded`):
   * Atomically locks out late `markDelivered()` inside SQLite `BEGIN IMMEDIATE` and persists a
   * durable `refundIdempotencyKey` BEFORE posting the ledger credit or on-chain return.
   */
  async beginRefund(
    orderId: string,
    input: { caseId: string; refundedAtomic: string; reason: string; refundIdempotencyKey?: string },
  ): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status === 'refunded' || order.status === 'refund_pending') {
        return structuredClone(order);
      }
      if (order.status === 'delivered') {
        throw new Error(
          `REFUND_DENIED_ALREADY_DELIVERED: Order "${orderId}" has already been verified delivered and cannot be refunded.`,
        );
      }
      if (order.status !== 'paid_delivery_pending' && order.status !== 'settled') {
        throw new Error(
          `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot begin refund in status "${order.status}".`,
        );
      }
      const nowIso = new Date(this.nowFn()).toISOString();
      order.status = 'refund_pending';
      order.reservationActive = false;
      order.delivery = undefined;
      order.deliveryClaim = undefined;
      order.refund = {
        status: 'pending',
        caseId: input.caseId,
        refundedAtomic: input.refundedAtomic,
        initiatedAt: nowIso,
        refundedAt: '',
        refundIdempotencyKey: input.refundIdempotencyKey?.trim() || `ref_${order.orderId}`,
        reason: input.reason,
        ownerDid: order.ownerDid,
        sellerDid: order.quote.sellerDid,
        settlementKind: order.settlement?.kind,
      };
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Synchronous Phase 2 helper completing `'refund_pending'` -> `'refunded'` once a durable
   * `refundSettlementRef` (internal ledger journal `entryId` or finalized on-chain `refundTxHash`) exists.
   * For external `direct_onchain` orders, requires verified finalized transfer evidence matching the
   * original order's amount, asset, recipient, and network before promoting to terminal `'refunded'`.
   */
  completeRefundSync(
    orderId: string,
    input: {
      caseId?: string;
      refundSettlementRef: string;
      refundTxHash?: string;
      refundedAt?: string;
      verifiedEvidence?: {
        source: 'hosted_ledger_journal' | 'onchain_finalized_tx';
        amountAtomic: string;
        assetId: string;
        network: string;
        recipientAddress?: string;
        ownerDid?: string;
      };
    },
  ): AuthoritativeOrderRecord {
    const cleanRef = String(input.refundSettlementRef || '').trim();
    if (!cleanRef) {
      throw new Error('REFUND_SETTLEMENT_REF_REQUIRED: Completing a refund requires a durable refundSettlementRef.');
    }
    return this.backend.runImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status === 'refunded' && order.refund?.refundSettlementRef) {
        return structuredClone(order);
      }
      if (order.status !== 'refund_pending' && order.status !== 'refunded') {
        throw new Error(
          `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot complete refund in status "${order.status}".`,
        );
      }
      const expectedAtomic = BigInt(
        order.refund?.refundedAtomic || order.settlement?.actualPurchaseAtomic || order.quote.purchaseAtomic,
      );
      const isExternalOnchain = (order.refund?.settlementKind || order.settlement?.kind) === 'direct_onchain';
      if (isExternalOnchain) {
        if (!input.verifiedEvidence || input.verifiedEvidence.source !== 'onchain_finalized_tx') {
          throw new Error(
            'REFUND_EXTERNAL_EVIDENCE_REQUIRED: Completing an external on-chain refund requires verified finalized transfer evidence (amount, asset, recipient, network). Keep support case open until verified.',
          );
        }
      }
      if (input.verifiedEvidence) {
        const ev = input.verifiedEvidence;
        if (BigInt(ev.amountAtomic || '0') < expectedAtomic) {
          throw new Error(
            `REFUND_EVIDENCE_MISMATCH: Refund evidence amount ${ev.amountAtomic} is below order refund amount ${expectedAtomic.toString()}.`,
          );
        }
        if (ev.assetId.trim().toUpperCase() !== order.quote.assetId.trim().toUpperCase()) {
          throw new Error(
            `REFUND_EVIDENCE_MISMATCH: Refund evidence asset "${ev.assetId}" does not match order asset "${order.quote.assetId}".`,
          );
        }
        if (ev.network.trim().toLowerCase() !== order.quote.network.trim().toLowerCase()) {
          throw new Error(
            `REFUND_EVIDENCE_MISMATCH: Refund evidence network "${ev.network}" does not match order network "${order.quote.network}".`,
          );
        }
        if (isExternalOnchain) {
          const evRecip = (ev.recipientAddress || '').trim();
          const budgetPolicyOwnerAddr = this.backend.loadBudget(order.budgetId)?.policy.ownerAccountAddress;
          const didTailAddr = order.ownerDid.includes(':') ? order.ownerDid.split(':').pop() : '';
          const expectedRecips = [budgetPolicyOwnerAddr, order.payerAddress, didTailAddr]
            .map((a) => String(a || '').trim())
            .filter(Boolean);
          if (!evRecip || (expectedRecips.length > 0 && !expectedRecips.includes(evRecip))) {
            throw new Error(
              `REFUND_EVIDENCE_MISMATCH: External refund recipient "${evRecip}" does not match original buyer/payer account.`,
            );
          }
        } else if (ev.ownerDid && ev.ownerDid !== order.ownerDid) {
          throw new Error(
            `REFUND_EVIDENCE_MISMATCH: Hosted refund owner "${ev.ownerDid}" does not match order owner "${order.ownerDid}".`,
          );
        }
      }
      const nowIso = input.refundedAt || new Date(this.nowFn()).toISOString();
      order.status = 'refunded';
      order.reservationActive = false;
      order.delivery = undefined;
      order.deliveryClaim = undefined;
      order.refund = {
        caseId: input.caseId || order.refund?.caseId || `case_${order.orderId}`,
        refundedAtomic: order.refund?.refundedAtomic || order.settlement?.actualPurchaseAtomic || order.quote.purchaseAtomic,
        reason: order.refund?.reason || 'Refund settled',
        ownerDid: order.refund?.ownerDid || order.ownerDid,
        sellerDid: order.refund?.sellerDid || order.quote.sellerDid,
        settlementKind: order.refund?.settlementKind || order.settlement?.kind,
        initiatedAt: order.refund?.initiatedAt || nowIso,
        refundIdempotencyKey: order.refund?.refundIdempotencyKey || `ref_${order.orderId}`,
        ...order.refund,
        status: 'completed',
        refundedAt: nowIso,
        refundSettlementRef: cleanRef,
        ...(input.refundTxHash ? { refundTxHash: input.refundTxHash } : {}),
      };
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  async completeRefund(
    orderId: string,
    input: {
      caseId?: string;
      refundSettlementRef: string;
      refundTxHash?: string;
      refundedAt?: string;
      verifiedEvidence?: {
        source: 'hosted_ledger_journal' | 'onchain_finalized_tx';
        amountAtomic: string;
        assetId: string;
        network: string;
        recipientAddress?: string;
        ownerDid?: string;
      };
    },
  ): Promise<AuthoritativeOrderRecord> {
    return this.withLock(() => this.completeRefundSync(orderId, input));
  }

  /**
   * Single durable terminal refund decision inside SQLite `BEGIN IMMEDIATE`, strictly mutually exclusive
   * with `markDelivered()` so an order can NEVER be both refunded and delivered!
   * Persists the complete recoverable obligation (`caseId`, `ownerDid`, `sellerDid`, `refundedAtomic`, `settlementKind`)
   * plus optional `refundSettlementRef` / `refundIdempotencyKey` so startup & periodic reconciliation
   * can always post the matching ledger credit independently of task JSON.
   */
  async markRefunded(
    orderId: string,
    input: {
      caseId: string;
      refundedAtomic: string;
      reason: string;
      refundIdempotencyKey?: string;
      refundSettlementRef?: string;
      refundTxHash?: string;
      verifiedEvidence?: {
        source: 'hosted_ledger_journal' | 'onchain_finalized_tx';
        amountAtomic: string;
        assetId: string;
        network: string;
        recipientAddress?: string;
        ownerDid?: string;
      };
    },
  ): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status === 'refunded') {
        if (input.refundSettlementRef && order.refund && !order.refund.refundSettlementRef) {
          order.refund.refundSettlementRef = input.refundSettlementRef;
          order.refund.status = 'completed';
          if (input.refundTxHash) order.refund.refundTxHash = input.refundTxHash;
          this.saveOrderRow(order);
        }
        return structuredClone(order);
      }
      if (order.status === 'delivered') {
        throw new Error(
          `REFUND_DENIED_ALREADY_DELIVERED: Order "${orderId}" has already been verified delivered and cannot be refunded.`,
        );
      }
      if (order.status !== 'paid_delivery_pending' && order.status !== 'settled' && order.status !== 'refund_pending') {
        throw new Error(
          `${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot mark order refunded in status "${order.status}".`,
        );
      }
      const nowIso = new Date(this.nowFn()).toISOString();
      const settlementRef = input.refundSettlementRef?.trim() || input.refundTxHash?.trim() || '';
      const isExternalOnchain = order.settlement?.kind === 'direct_onchain';
      let hasVerifiedSettlementEvidence = Boolean(settlementRef);
      if (isExternalOnchain && hasVerifiedSettlementEvidence) {
        // For external on-chain refunds, a non-empty string alone is NOT proof of settlement!
        // Require verified finalized transfer evidence matching order amount/asset/network/recipient;
        // if absent, keep `refund_pending` (support case open) until verified!
        const ev = input.verifiedEvidence;
        if (!ev || ev.source !== 'onchain_finalized_tx') {
          hasVerifiedSettlementEvidence = false;
        } else {
          const expectedAtomic = BigInt(input.refundedAtomic || order.settlement?.actualPurchaseAtomic || order.quote.purchaseAtomic);
          const evRecip = (ev.recipientAddress || '').trim();
          const budgetPolicyOwnerAddr = this.backend.loadBudget(order.budgetId)?.policy.ownerAccountAddress;
          const didTailAddr = order.ownerDid.includes(':') ? order.ownerDid.split(':').pop() : '';
          const expectedRecips = [budgetPolicyOwnerAddr, order.payerAddress, didTailAddr]
            .map((a) => String(a || '').trim())
            .filter(Boolean);
          if (
            BigInt(ev.amountAtomic || '0') < expectedAtomic ||
            ev.assetId.trim().toUpperCase() !== order.quote.assetId.trim().toUpperCase() ||
            ev.network.trim().toLowerCase() !== order.quote.network.trim().toLowerCase() ||
            !evRecip ||
            (expectedRecips.length > 0 && !expectedRecips.includes(evRecip))
          ) {
            throw new Error(
              `REFUND_EVIDENCE_MISMATCH: External refund transfer evidence does not match original order "${orderId}".`,
            );
          }
        }
      }
      // Never promote an order to terminal `refunded` without verified settlement evidence;
      // remain `refund_pending` (support case open) until settlement evidence is confirmed!
      order.status = hasVerifiedSettlementEvidence ? 'refunded' : 'refund_pending';
      order.reservationActive = false;
      order.delivery = undefined;
      order.deliveryClaim = undefined;
      order.refund = {
        status: hasVerifiedSettlementEvidence ? 'completed' : 'pending',
        caseId: input.caseId,
        refundedAtomic: input.refundedAtomic,
        initiatedAt: order.refund?.initiatedAt || nowIso,
        refundedAt: hasVerifiedSettlementEvidence ? nowIso : '',
        refundIdempotencyKey: input.refundIdempotencyKey || order.refund?.refundIdempotencyKey || `ref_${order.orderId}`,
        ...(hasVerifiedSettlementEvidence && settlementRef ? { refundSettlementRef: settlementRef } : {}),
        ...(hasVerifiedSettlementEvidence && input.refundTxHash ? { refundTxHash: input.refundTxHash } : {}),
        reason: input.reason,
        ownerDid: order.ownerDid,
        sellerDid: order.quote.sellerDid,
        settlementKind: order.settlement?.kind,
      };
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /** Lists all orders currently in the given status directly from durable storage (independent of task JSON). */
  listOrdersByStatus(status: AuthoritativeOrderStatus): AuthoritativeOrderRecord[] {
    return this.backend.listOrdersByStatus(status);
  }

  private linkHostedIntentOrderInTx(
    ownerDid: string,
    intentId: string | undefined,
    orderId: string,
    nowIso: string,
  ): void {
    const trimmed = intentId?.trim();
    if (!trimmed) return;
    const existing = this.backend.loadHostedTaskIntent(ownerDid, trimmed);
    if (existing && !existing.orderId) {
      existing.orderId = orderId;
      existing.updatedAt = nowIso;
      this.backend.saveHostedTaskIntent(existing);
    }
  }

  /** Reads the durable SQLite-committed stop-vs-commit boundary decision for a hosted task (zero partial-write window). */
  getHostedTaskBoundary(taskId: string): HostedTaskBoundaryDecision | null {
    return this.backend.loadHostedTaskBoundary(taskId);
  }

  /** Atomically claims `'stopped'` or `'committed'` inside SQLite `BEGIN IMMEDIATE` (first writer wins permanently). */
  tryClaimHostedTaskBoundary(
    taskId: string,
    decision: HostedTaskBoundaryDecision,
    orderId?: string,
  ): HostedTaskBoundaryDecision {
    return this.backend.runImmediateTx(() => {
      const nowIso = new Date(this.nowFn()).toISOString();
      return this.backend.saveHostedTaskBoundaryIfAbsent(taskId, decision, orderId, nowIso);
    });
  }

  /** Reads the durable `(ownerDid, intentId)` identity record from the shared order store. */
  getHostedTaskIntent(ownerDid: string, intentId: string): HostedTaskIntentRecord | null {
    return this.backend.loadHostedTaskIntent(ownerDid, intentId);
  }

  /** Finds any durable hosted order matching `(ownerDid, intentId)` even if task JSON files were wiped. */
  findHostedOrderByOwnerIntent(ownerDid: string, intentId: string): AuthoritativeOrderRecord | null {
    return this.backend.findHostedOrderByOwnerIntent(ownerDid, intentId);
  }

  /**
   * Atomically claims or retrieves the unique `(ownerDid, intentId)` hosted task identity in SQLite `BEGIN IMMEDIATE`.
   * Backfills from existing orders if the task JSON store was partially lost, and rejects any changed budget or
   * original request terms (`INTENT_TERMS_CONFLICT`) so retries NEVER mint a second task or second order!
   */
  claimOrGetHostedTaskIntent(input: {
    ownerDid: string;
    intentId: string;
    candidateTaskId: string;
    terms: HostedTaskOriginalRequestTerms;
    orderId?: string;
    allowOrderBackfillOnly?: boolean;
  }):
    | { ok: true; record: HostedTaskIntentRecord; claimedNew: boolean }
    | { ok: false; code: 'INTENT_TERMS_CONFLICT'; reason: string; existing?: HostedTaskIntentRecord } {
    return this.backend.runImmediateTx(() => {
      const nowIso = new Date(this.nowFn()).toISOString();
      const incomingDigest = computeHostedTaskTermsDigest(input.terms);
      const existing = this.backend.loadHostedTaskIntent(input.ownerDid, input.intentId);
      if (existing) {
        if (existing.budgetId !== input.terms.budgetId || existing.termsDigest !== incomingDigest) {
          return {
            ok: false as const,
            code: 'INTENT_TERMS_CONFLICT' as const,
            existing,
            reason: `INTENT_TERMS_CONFLICT: Intent "${input.intentId}" was already created for owner "${input.ownerDid}" with different request terms or budget.`,
          };
        }
        if (input.orderId && !existing.orderId) {
          existing.orderId = input.orderId;
          existing.updatedAt = nowIso;
          this.backend.saveHostedTaskIntent(existing);
        }
        return { ok: true as const, record: structuredClone(existing), claimedNew: false };
      }

      // Backfill from durable SQLite `orders` if task/intent JSON files were wiped or imported from legacy release!
      const existingOrder = this.backend.findHostedOrderByOwnerIntent(input.ownerDid, input.intentId);
      if (existingOrder) {
        const expectedReqDigest = createHash('sha256')
          .update(
            JSON.stringify({
              serviceSlug: input.terms.serviceSlug,
              prompt: input.terms.prompt,
              agentName: input.terms.agentName,
              style: input.terms.style,
            }),
          )
          .digest('hex');
        if (
          existingOrder.budgetId !== input.terms.budgetId ||
          existingOrder.buyerAgentDid !== input.terms.agentDid ||
          existingOrder.quote.serviceSlug !== input.terms.serviceSlug ||
          existingOrder.requestDigest !== expectedReqDigest
        ) {
          return {
            ok: false as const,
            code: 'INTENT_TERMS_CONFLICT' as const,
            reason: `INTENT_TERMS_CONFLICT: Intent "${input.intentId}" is already bound to existing order "${existingOrder.orderId}" with different terms or budget.`,
          };
        }
        const recoveredTaskId = existingOrder.idempotencyKey.startsWith('htask:')
          ? existingOrder.idempotencyKey.slice('htask:'.length)
          : input.candidateTaskId;
        const backfilled: HostedTaskIntentRecord = {
          ownerDid: input.ownerDid,
          intentId: input.intentId,
          taskId: recoveredTaskId,
          budgetId: existingOrder.budgetId,
          agentDid: existingOrder.buyerAgentDid,
          termsDigest: incomingDigest,
          terms: structuredClone(input.terms),
          orderId: existingOrder.orderId,
          createdAt: existingOrder.createdAt,
          updatedAt: nowIso,
        };
        this.backend.saveHostedTaskIntent(backfilled);
        return { ok: true as const, record: structuredClone(backfilled), claimedNew: false };
      }

      const fresh: HostedTaskIntentRecord = {
        ownerDid: input.ownerDid,
        intentId: input.intentId,
        taskId: input.candidateTaskId,
        budgetId: input.terms.budgetId,
        agentDid: input.terms.agentDid,
        termsDigest: incomingDigest,
        terms: structuredClone(input.terms),
        orderId: input.orderId,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.backend.saveHostedTaskIntent(fresh);
      return { ok: true as const, record: structuredClone(fresh), claimedNew: true };
    });
  }

  /** Verifies an expiring private delivery retrieval token directly against durable SQLite state. */
  verifyPrivateDeliveryToken(orderId: string, rawToken: string): boolean {
    const order = this.loadOrderRow(orderId);
    if (!order?.delivery || !rawToken) return false;
    if (Date.parse(order.delivery.retrievalExpiresAt) <= this.nowFn()) return false;
    return sha256Hex(rawToken) === order.delivery.deliveryTokenHash;
  }

  /** Read-only owner-scoped order inspection directly from SQLite (never stale across processes). */
  getOrderStatus(orderId: string, ownerDid?: string): AuthoritativeOrderRecord | null {
    const order = this.loadOrderRow(orderId);
    if (!order) return null;
    if (ownerDid && order.ownerDid !== ownerDid) return null;
    return structuredClone(order);
  }

  listOrdersForBudget(budgetId: string, ownerDid?: string): AuthoritativeOrderRecord[] {
    return this.backend.listOrdersForBudget(budgetId, ownerDid);
  }

  /** Read-only list of authoritative Spend Control budgets for an owner (newest updated first). */
  listBudgetsForOwner(ownerDid?: string): Array<NonNullable<ReturnType<AuthoritativeOrderEngine['getBudgetSummary']>>> {
    const budgetIds = this.backend.listBudgetIdsForOwner(ownerDid);
    const out: Array<NonNullable<ReturnType<AuthoritativeOrderEngine['getBudgetSummary']>>> = [];
    for (const bid of budgetIds) {
      const summary = this.getBudgetSummary(bid, ownerDid);
      if (summary) out.push(summary);
    }
    return out;
  }

  /** Read-only budget summary including active holds and remaining limits (fresh from SQLite). */
  getBudgetSummary(budgetId: string, ownerDid?: string): {
    budget: AuthoritativeBudgetState;
    openHolds: {
      purchaseAtomic: string;
      feeAtomic: string;
      orderCount: number;
      usdMicros: string;
    };
    remainingDailyAtomic: string;
    remainingTotalAtomic: string | null;
    remainingOrderCount: number | null;
  } | null {
    const b = this.loadBudgetRow(budgetId);
    if (!b) return null;
    if (ownerDid && b.policy.ownerDid !== ownerDid) return null;
    const now = this.nowFn();
    const today = utcDayKey(now);
    const dailyCommitted = b.dailyWindowKey === today ? BigInt(b.dailyCommittedAtomic) : 0n;
    const holds = this.computeBudgetOpenHolds(budgetId);
    const maxDaily = BigInt(b.policy.limits.maxDailyAtomic);
    const heldForCaps = holds.openHoldPurchaseAtomic + (b.policy.limits.includeSameAssetFeeInCaps &&
      b.policy.asset.assetId === b.policy.feeAsset.assetId ? holds.openHoldFeeAtomic : 0n);
    const usedDaily = dailyCommitted + heldForCaps;
    const remDaily = maxDaily > usedDaily ? maxDaily - usedDaily : 0n;

    let remainingTotalAtomic: string | null = null;
    if (b.policy.limits.maxTotalPolicy.mode === 'capped') {
      const maxTotal = BigInt(b.policy.limits.maxTotalPolicy.atomic);
      const usedTotal = BigInt(b.totalCommittedAtomic) + heldForCaps;
      remainingTotalAtomic = (maxTotal > usedTotal ? maxTotal - usedTotal : 0n).toString();
    }

    let remainingOrderCount: number | null = null;
    if (b.policy.limits.maxOrderCountPolicy.mode === 'capped') {
      remainingOrderCount = Math.max(
        0,
        b.policy.limits.maxOrderCountPolicy.count - (b.distinctCommittedOrders + holds.openHoldOrderCount),
      );
    }

    return {
      budget: structuredClone(b),
      openHolds: {
        purchaseAtomic: holds.openHoldPurchaseAtomic.toString(),
        feeAtomic: holds.openHoldFeeAtomic.toString(),
        orderCount: holds.openHoldOrderCount,
        usdMicros: holds.openHoldUsdMicros.toString(),
      },
      remainingDailyAtomic: remDaily.toString(),
      remainingTotalAtomic,
      remainingOrderCount,
    };
  }
}

export interface MigrateOrderEngineLedgerOptions {
  sourcePath: string;
  targetPath: string;
  backupDir?: string;
  dryRun?: boolean;
  overwriteTarget?: boolean;
}

export interface MigrateOrderEngineLedgerReport {
  ok: boolean;
  dryRun: boolean;
  sourceKind: 'locked-file' | 'sqlite-wal';
  targetKind: 'locked-file' | 'sqlite-wal';
  sourcePath: string;
  targetPath: string;
  backupFiles: string[];
  budgetsMigrated: number;
  ordersMigrated: number;
  idempotencyKeysMigrated: number;
  frozenBudgetsVerified: string[];
  activeHoldOrdersVerified: string[];
  stateDigestSha256: string;
}

function readSnapshotFromSourcePath(sourcePath: string): {
  kind: 'locked-file' | 'sqlite-wal';
  state: LegacyJsonPersistedState;
} {
  if (!existsSync(sourcePath)) {
    throw new Error(`Migration source ledger not found: ${sourcePath}`);
  }
  if (sourcePath.endsWith('.json')) {
    const parsed = loadValidatedLockedJsonState(sourcePath);
    if (!parsed) {
      throw new Error(`Migration source JSON ledger is empty: ${sourcePath}`);
    }
    return { kind: 'locked-file', state: parsed };
  }
  const opened = tryOpenOrderEngineDb(sourcePath);
  if (!opened.available) {
    throw new Error(
      `Cannot read SQLite source ledger "${sourcePath}" because node:sqlite is unavailable in this Node runtime (requires Node 22+).`,
    );
  }
  const backend = new SqliteOrderLedgerBackend(opened.db);
  try {
    const budgets: Record<string, AuthoritativeBudgetState> = {};
    const orders: Record<string, AuthoritativeOrderRecord> = {};
    const idempotencyIndex: Record<string, string> = {};
    for (const row of opened.db.prepare('SELECT payload_json FROM budgets').all()) {
      if (typeof row.payload_json === 'string') {
        const b = JSON.parse(row.payload_json) as AuthoritativeBudgetState;
        budgets[b.budgetId] = b;
      }
    }
    for (const row of opened.db.prepare('SELECT payload_json FROM orders').all()) {
      if (typeof row.payload_json === 'string') {
        const o = JSON.parse(row.payload_json) as AuthoritativeOrderRecord;
        orders[o.orderId] = o;
      }
    }
    for (const row of opened.db.prepare('SELECT idem_key, order_id FROM idempotency_index').all()) {
      if (typeof row.idem_key === 'string' && typeof row.order_id === 'string') {
        idempotencyIndex[row.idem_key] = row.order_id;
      }
    }
    return {
      kind: 'sqlite-wal',
      state: {
        schema: 'agent-os-order-engine-state/v1',
        budgets,
        orders,
        idempotencyIndex,
      },
    };
  } finally {
    backend.close();
  }
}

function backupFileIfExists(filePath: string, backupDir: string, stamp: string, backupFiles: string[]): void {
  if (!existsSync(filePath)) return;
  mkdirSync(backupDir, { recursive: true });
  const dest = join(backupDir, `${basename(filePath)}.${stamp}.bak`);
  copyFileSync(filePath, dest);
  backupFiles.push(dest);
}

/**
 * Safe, verified, backup-first ledger migration utility (e.g., Node 20 `.sqlite.json` -> Node 22+ `.sqlite`).
 * Always backs up source + existing target (+ WAL/SHM), writes into a staging copy, verifies every
 * budget, order, freeze flag, active hold, idempotency entry, and SHA-256 state digest, and only then
 * atomically promotes the staging ledger (leaving source untouched for rollback).
 */
export function migrateOrderEngineLedger(options: MigrateOrderEngineLedgerOptions): MigrateOrderEngineLedgerReport {
  const { sourcePath, targetPath, dryRun = false, overwriteTarget = false } = options;
  const { kind: sourceKind, state: sourceState } = readSnapshotFromSourcePath(sourcePath);
  const targetKind: 'locked-file' | 'sqlite-wal' = targetPath.endsWith('.json') ? 'locked-file' : 'sqlite-wal';

  if (existsSync(targetPath) && !overwriteTarget && !dryRun) {
    // Check if target is non-empty
    const existingSnap = readSnapshotFromSourcePath(targetPath).state;
    if (isLedgerStateNonEmpty(existingSnap)) {
      throw new Error(
        `Migration target "${targetPath}" already contains ledger records. Pass overwriteTarget=true after verifying backups.`,
      );
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = options.backupDir ?? join(dirname(targetPath), 'backups');
  const backupFiles: string[] = [];

  if (!dryRun) {
    backupFileIfExists(sourcePath, backupDir, stamp, backupFiles);
    backupFileIfExists(`${sourcePath}-wal`, backupDir, stamp, backupFiles);
    backupFileIfExists(`${sourcePath}-shm`, backupDir, stamp, backupFiles);
    if (existsSync(targetPath)) {
      backupFileIfExists(targetPath, backupDir, stamp, backupFiles);
      backupFileIfExists(`${targetPath}-wal`, backupDir, stamp, backupFiles);
      backupFileIfExists(`${targetPath}-shm`, backupDir, stamp, backupFiles);
    }
  }

  const sourceDigest = canonicalLedgerStateDigest(sourceState);
  const frozenBudgets = Object.values(sourceState.budgets)
    .filter((b) => b.frozen || b.revoked)
    .map((b) => b.budgetId)
    .sort();
  const activeHoldOrders = Object.values(sourceState.orders)
    .filter((o) => o.reservationActive)
    .map((o) => o.orderId)
    .sort();

  const stagingPath = `${targetPath}.staging.${process.pid}.${randomBytes(4).toString('hex')}`;
  mkdirSync(dirname(targetPath), { recursive: true });

  try {
    if (targetKind === 'sqlite-wal') {
      const opened = tryOpenOrderEngineDb(stagingPath);
      if (!opened.available) {
        throw new Error('Cannot migrate to SQLite target because node:sqlite is unavailable in this Node runtime (requires Node 22+).');
      }
      const stagingBackend = new SqliteOrderLedgerBackend(opened.db);
      try {
        stagingBackend.runImmediateTx(() => {
          for (const b of Object.values(sourceState.budgets)) stagingBackend.saveBudget(b);
          for (const o of Object.values(sourceState.orders)) stagingBackend.saveOrder(o);
          for (const [k, oid] of Object.entries(sourceState.idempotencyIndex)) {
            stagingBackend.saveIdempotency(k, oid);
          }
        });
        // Flush WAL into main DB file so the single promoted staging file is self-contained
        opened.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } finally {
        stagingBackend.close();
      }
    } else {
      writeFileSync(stagingPath, JSON.stringify(sourceState, null, 2), { encoding: 'utf8', mode: 0o600 });
    }

    // Independent read-back verification of staging copy before promote
    const verified = readSnapshotFromSourcePath(stagingPath);
    const verifiedDigest = canonicalLedgerStateDigest(verified.state);
    if (verifiedDigest !== sourceDigest) {
      throw new Error(
        `Staging ledger verification failed: digest mismatch (source=${sourceDigest}, staging=${verifiedDigest}). Rollback preserved.`,
      );
    }

    if (!dryRun) {
      // Remove stale WAL/SHM on target before atomic rename
      for (const sidecar of [`${targetPath}-wal`, `${targetPath}-shm`]) {
        if (existsSync(sidecar)) {
          try {
            unlinkSync(sidecar);
          } catch {
            // ignore
          }
        }
      }
      renameSync(stagingPath, targetPath);
      // Clean staging sidecars if SQLite created empty wal/shm
      for (const sidecar of [`${stagingPath}-wal`, `${stagingPath}-shm`]) {
        if (existsSync(sidecar)) {
          try {
            unlinkSync(sidecar);
          } catch {
            // ignore
          }
        }
      }
    } else {
      for (const f of [stagingPath, `${stagingPath}-wal`, `${stagingPath}-shm`]) {
        if (existsSync(f)) {
          try {
            unlinkSync(f);
          } catch {
            // ignore
          }
        }
      }
    }

    return {
      ok: true,
      dryRun,
      sourceKind,
      targetKind,
      sourcePath,
      targetPath,
      backupFiles,
      budgetsMigrated: Object.keys(sourceState.budgets).length,
      ordersMigrated: Object.keys(sourceState.orders).length,
      idempotencyKeysMigrated: Object.keys(sourceState.idempotencyIndex).length,
      frozenBudgetsVerified: frozenBudgets,
      activeHoldOrdersVerified: activeHoldOrders,
      stateDigestSha256: verifiedDigest,
    };
  } catch (err) {
    for (const f of [stagingPath, `${stagingPath}-wal`, `${stagingPath}-shm`]) {
      if (existsSync(f)) {
        try {
          unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
    throw err;
  }
}
