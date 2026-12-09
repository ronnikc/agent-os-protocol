// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Durable SQLite WAL Persistence for Loop Mode (`LoopRunStore`).
 *
 * Persists loop run state, criterion results, budget counters, pending human checkpoints,
 * and every emitted `LoopEvent` so attended or overnight loops survive restarts and
 * resume cleanly after async checkpoint approval.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { LoopSpec } from '@agent-os-protocol/protocol-core';
import type { BudgetUsed, CheckpointAction, CriterionResult, LoopEvent, LoopStatus } from './orchestrator.js';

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

const require = createRequire(import.meta.url);

export interface PersistedLoopRun {
  runId: string;
  spec: LoopSpec;
  status: LoopStatus | 'running';
  iteration: number;
  noProgress: number;
  attended: boolean;
  results: CriterionResult[];
  budgetUsed: BudgetUsed;
  pendingAction?: CheckpointAction;
  approvedActions: CheckpointAction[];
  createdAt: string;
  updatedAt: string;
}

export class LoopRunStore {
  private readonly db: DatabaseSyncLike;
  public readonly dbPath: string;
  private closed = false;

  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath;
    const mod = require('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new mod.DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS loop_runs (
        run_id TEXT PRIMARY KEY,
        spec_json TEXT NOT NULL,
        status TEXT NOT NULL,
        iteration INTEGER NOT NULL DEFAULT 0,
        no_progress INTEGER NOT NULL DEFAULT 0,
        attended INTEGER NOT NULL DEFAULT 1,
        results_json TEXT NOT NULL DEFAULT '[]',
        budget_used_json TEXT NOT NULL DEFAULT '{}',
        pending_action TEXT,
        approved_actions_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS loop_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        type TEXT NOT NULL,
        iteration INTEGER NOT NULL,
        at INTEGER NOT NULL,
        passing INTEGER,
        total INTEGER,
        message TEXT,
        data_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_loop_events_run ON loop_events(run_id, seq);
    `);
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  private rowToRun(row: Record<string, unknown>): PersistedLoopRun {
    return {
      runId: String(row.run_id),
      spec: JSON.parse(String(row.spec_json)) as LoopSpec,
      status: String(row.status) as PersistedLoopRun['status'],
      iteration: Number(row.iteration ?? 0),
      noProgress: Number(row.no_progress ?? 0),
      attended: Number(row.attended ?? 1) === 1,
      results: JSON.parse(String(row.results_json || '[]')) as CriterionResult[],
      budgetUsed: JSON.parse(String(row.budget_used_json || '{"tokens":0,"costUSD":0,"wallClockMin":0}')) as BudgetUsed,
      pendingAction: row.pending_action ? (String(row.pending_action) as CheckpointAction) : undefined,
      approvedActions: JSON.parse(String(row.approved_actions_json || '[]')) as CheckpointAction[],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public saveRun(run: Omit<PersistedLoopRun, 'createdAt' | 'updatedAt'> & { createdAt?: string }): PersistedLoopRun {
    const now = new Date().toISOString();
    const runId = run.runId || `loop_${randomBytes(6).toString('hex')}`;
    const existing = this.getRun(runId);
    const createdAt = existing?.createdAt ?? run.createdAt ?? now;
    this.db
      .prepare(
        `INSERT INTO loop_runs (
           run_id, spec_json, status, iteration, no_progress, attended,
           results_json, budget_used_json, pending_action, approved_actions_json,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           spec_json = excluded.spec_json,
           status = excluded.status,
           iteration = excluded.iteration,
           no_progress = excluded.no_progress,
           attended = excluded.attended,
           results_json = excluded.results_json,
           budget_used_json = excluded.budget_used_json,
           pending_action = excluded.pending_action,
           approved_actions_json = excluded.approved_actions_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        runId,
        JSON.stringify(run.spec),
        run.status,
        run.iteration,
        run.noProgress,
        run.attended ? 1 : 0,
        JSON.stringify(run.results),
        JSON.stringify(run.budgetUsed),
        run.pendingAction ?? null,
        JSON.stringify(run.approvedActions),
        createdAt,
        now,
      );
    return this.getRun(runId)!;
  }

  public getRun(runId: string): PersistedLoopRun | null {
    const row = this.db.prepare('SELECT * FROM loop_runs WHERE run_id = ?').get(runId);
    return row ? this.rowToRun(row) : null;
  }

  public listRuns(limit = 50): PersistedLoopRun[] {
    const rows = this.db
      .prepare('SELECT * FROM loop_runs ORDER BY updated_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(limit, 200)));
    return rows.map((r) => this.rowToRun(r));
  }

  public grantCheckpointApproval(runId: string, action: CheckpointAction): PersistedLoopRun | null {
    const run = this.getRun(runId);
    if (!run) return null;
    const approved = new Set<CheckpointAction>(run.approvedActions);
    approved.add(action);
    return this.saveRun({
      ...run,
      approvedActions: [...approved],
      pendingAction: run.pendingAction === action ? undefined : run.pendingAction,
    });
  }

  public appendEvent(runId: string, event: LoopEvent): void {
    this.db
      .prepare(
        `INSERT INTO loop_events (run_id, type, iteration, at, passing, total, message, data_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        event.type,
        event.iteration,
        event.at,
        event.passing ?? null,
        event.total ?? null,
        event.message ?? null,
        event.data ? JSON.stringify(event.data) : null,
      );
  }

  public listEvents(runId: string, limit = 500): LoopEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM loop_events WHERE run_id = ? ORDER BY seq ASC LIMIT ?')
      .all(runId, limit);
    return rows.map((r) => ({
      type: String(r.type) as LoopEvent['type'],
      iteration: Number(r.iteration),
      at: Number(r.at),
      ...(r.passing != null ? { passing: Number(r.passing) } : {}),
      ...(r.total != null ? { total: Number(r.total) } : {}),
      ...(r.message != null ? { message: String(r.message) } : {}),
      ...(r.data_json ? { data: JSON.parse(String(r.data_json)) as Record<string, unknown> } : {}),
    }));
  }
}
