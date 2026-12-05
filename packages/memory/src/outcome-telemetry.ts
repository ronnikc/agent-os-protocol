// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Outcome Telemetry & Scorecard Engine (`@agent-os/memory`).
 *
 * Records real execution outcomes (`pass`, `retry_pass`, `fail`, `human_undo`) per agent,
 * skill, runtime, and model in SQLite WAL, computing rolling scorecards that drive
 * Skill Studio refinement decisions and SmartDispatcher routing.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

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

export type OutcomeStatus = 'pass' | 'retry_pass' | 'fail' | 'human_undo';

export interface OutcomeRecordInput {
  taskId?: string;
  agentSlug: string;
  runtime?: string;
  model?: string;
  skillRefs?: string[];
  status: OutcomeStatus;
  retries?: number;
  tokensUsed?: number;
  costUsd?: number;
  durationMs?: number;
}

export interface OutcomeRecord {
  id: string;
  taskId: string;
  agentSlug: string;
  runtime: string;
  model: string;
  skillRefs: string[];
  status: OutcomeStatus;
  retries: number;
  tokensUsed: number;
  costUsd: number;
  durationMs: number;
  createdAt: string;
}

export interface PerformanceScorecard {
  key: string;
  runs: number;
  firstPassCount: number;
  retryPassCount: number;
  failCount: number;
  humanUndoCount: number;
  firstPassRate: number;
  retryRate: number;
  humanUndoRate: number;
  avgTokens: number;
  costPerSuccess: number;
}

export interface ModelPairingRecommendation {
  agentSlug: string;
  runtime: string;
  model: string;
  runs: number;
  firstPassRate: number;
  costPerSuccess: number;
  score: number;
}

function roundPct(num: number, den: number): number {
  if (den <= 0) return 0;
  return Math.round((num / den) * 1000) / 10;
}

function buildScorecard(key: string, rows: OutcomeRecord[]): PerformanceScorecard {
  const runs = rows.length;
  let firstPassCount = 0;
  let retryPassCount = 0;
  let failCount = 0;
  let humanUndoCount = 0;
  let totalTokens = 0;
  let totalCost = 0;

  for (const r of rows) {
    if (r.status === 'pass') firstPassCount++;
    else if (r.status === 'retry_pass') retryPassCount++;
    else if (r.status === 'fail') failCount++;
    else if (r.status === 'human_undo') humanUndoCount++;
    totalTokens += r.tokensUsed;
    totalCost += r.costUsd;
  }

  const successes = firstPassCount + retryPassCount;
  return {
    key,
    runs,
    firstPassCount,
    retryPassCount,
    failCount,
    humanUndoCount,
    firstPassRate: roundPct(firstPassCount, runs),
    retryRate: roundPct(retryPassCount, runs),
    humanUndoRate: roundPct(humanUndoCount, runs),
    avgTokens: runs > 0 ? Math.round(totalTokens / runs) : 0,
    costPerSuccess: successes > 0 ? Math.round((totalCost / successes) * 100000) / 100000 : 0,
  };
}

export class OutcomeTelemetryStore {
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
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS outcome_telemetry (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL DEFAULT '',
        agent_slug TEXT NOT NULL,
        runtime TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        skill_refs_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        retries INTEGER NOT NULL DEFAULT 0,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outcome_agent ON outcome_telemetry(agent_slug);
    `);
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  private rowToRecord(r: Record<string, unknown>): OutcomeRecord {
    let skillRefs: string[] = [];
    try {
      skillRefs = JSON.parse(String(r.skill_refs_json || '[]')) as string[];
    } catch {
      skillRefs = [];
    }
    return {
      id: String(r.id),
      taskId: String(r.task_id ?? ''),
      agentSlug: String(r.agent_slug),
      runtime: String(r.runtime ?? ''),
      model: String(r.model ?? ''),
      skillRefs,
      status: String(r.status) as OutcomeStatus,
      retries: Number(r.retries ?? 0),
      tokensUsed: Number(r.tokens_used ?? 0),
      costUsd: Number(r.cost_usd ?? 0),
      durationMs: Number(r.duration_ms ?? 0),
      createdAt: String(r.created_at),
    };
  }

  public recordOutcome(input: OutcomeRecordInput): OutcomeRecord {
    const id = `out_${randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const skillRefs = [...new Set((input.skillRefs ?? []).map((s) => s.trim()).filter(Boolean))];
    this.db
      .prepare(
        `INSERT INTO outcome_telemetry
         (id, task_id, agent_slug, runtime, model, skill_refs_json, status, retries, tokens_used, cost_usd, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        (input.taskId ?? '').trim(),
        input.agentSlug.trim(),
        (input.runtime ?? '').trim(),
        (input.model ?? '').trim(),
        JSON.stringify(skillRefs),
        input.status,
        Math.max(0, Math.floor(input.retries ?? 0)),
        Math.max(0, Math.floor(input.tokensUsed ?? 0)),
        Math.max(0, input.costUsd ?? 0),
        Math.max(0, Math.floor(input.durationMs ?? 0)),
        now,
      );
    const row = this.db.prepare('SELECT * FROM outcome_telemetry WHERE id = ?').get(id)!;
    return this.rowToRecord(row);
  }

  public listOutcomes(limit = 500): OutcomeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM outcome_telemetry ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(limit, 5000)));
    return rows.map((r) => this.rowToRecord(r));
  }

  public getAgentScorecards(): PerformanceScorecard[] {
    const byAgent = new Map<string, OutcomeRecord[]>();
    for (const r of this.listOutcomes(5000)) {
      const list = byAgent.get(r.agentSlug) ?? [];
      list.push(r);
      byAgent.set(r.agentSlug, list);
    }
    return [...byAgent.entries()]
      .map(([agent, rows]) => buildScorecard(agent, rows))
      .sort((a, b) => b.runs - a.runs || b.firstPassRate - a.firstPassRate);
  }

  public getSkillScorecards(): PerformanceScorecard[] {
    const bySkill = new Map<string, OutcomeRecord[]>();
    for (const r of this.listOutcomes(5000)) {
      for (const skill of r.skillRefs) {
        const list = bySkill.get(skill) ?? [];
        list.push(r);
        bySkill.set(skill, list);
      }
    }
    return [...bySkill.entries()]
      .map(([skill, rows]) => buildScorecard(skill, rows))
      .sort((a, b) => b.runs - a.runs || b.firstPassRate - a.firstPassRate);
  }

  public getBestModelForRole(agentSlug: string): ModelPairingRecommendation[] {
    const all = this.listOutcomes(5000).filter((r) => r.agentSlug === agentSlug && (r.runtime || r.model));
    const byPair = new Map<string, OutcomeRecord[]>();
    for (const r of all) {
      const k = `${r.runtime}|${r.model}`;
      const list = byPair.get(k) ?? [];
      list.push(r);
      byPair.set(k, list);
    }
    const recs: ModelPairingRecommendation[] = [];
    for (const [k, rows] of byPair.entries()) {
      const [runtime, model] = k.split('|');
      const card = buildScorecard(k, rows);
      const reliability = (card.firstPassCount + 0.5 * card.retryPassCount) / Math.max(1, card.runs);
      const undoPenalty = card.humanUndoCount / Math.max(1, card.runs);
      const costFactor = 1 / (1 + card.costPerSuccess * 20);
      const score = Math.round((reliability * 0.7 + costFactor * 0.3 - undoPenalty * 0.5) * 1000) / 1000;
      recs.push({
        agentSlug,
        runtime,
        model,
        runs: card.runs,
        firstPassRate: card.firstPassRate,
        costPerSuccess: card.costPerSuccess,
        score,
      });
    }
    return recs.sort((a, b) => b.score - a.score || b.runs - a.runs);
  }
}
