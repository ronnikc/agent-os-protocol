// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Cross-Platform Living Memory Store powered by Node 22 built-in `node:sqlite` (WAL + FTS5).
 *
 * Stores:
 *  - `memory_entries` (+ FTS5 BM25 full-text index)
 *  - `temporal_facts` (with automatic contradiction detection & JSONL import/export)
 *  - `failure_episodes` (deduplicated "never repeat that mistake" records)
 *  - `graph_edges` (static code/doc dependency graph)
 *
 * Security invariant: every persisted text field passes through `redactSensitiveText()` so
 * API keys, tokens, and private keys are never written to SQLite in plaintext.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';
import { computeBlastRadius, type BlastRadiusResult, type GraphEdge, type GraphEdgeKind } from './dependency-graph.js';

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

function openDatabaseSync(dbPath: string): DatabaseSyncLike {
  const mod = require('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new mod.DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

export type MemoryKind = 'diary' | 'fact' | 'episode' | 'note';

export interface MemoryEntry {
  id: string;
  kind: MemoryKind;
  agentSlug: string;
  scopePath: string;
  title: string;
  content: string;
  confidence: number;
  pinned: boolean;
  forgotten: boolean;
  sourceRef: string;
  createdAt: string;
  updatedAt: string;
}

export interface AddMemoryInput {
  id?: string;
  kind?: MemoryKind;
  agentSlug?: string;
  scopePath?: string;
  title: string;
  content: string;
  confidence?: number;
  pinned?: boolean;
  sourceRef?: string;
}

export interface TemporalFact {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  validFrom: string | null;
  validTo: string | null;
  confidence: number;
  sourceFile: string;
  sprint: string;
  extractedAt: string;
  contradictsId: string | null;
}

export interface AppendFactInput {
  id?: string;
  subject: string;
  predicate: string;
  object: string;
  validFrom?: string | null;
  validTo?: string | null;
  confidence?: number;
  sourceFile?: string;
  sprint?: string;
  extractedAt?: string;
}

export interface ContradictionPair {
  subject: string;
  predicate: string;
  existing: TemporalFact;
  conflicting: TemporalFact;
}

export type EpisodeOutcome = 'resolved' | 'unresolved' | 'human_undo';

export interface FailureEpisode {
  id: string;
  agentSlug: string;
  taskId: string;
  scopePaths: string[];
  errorSignature: string;
  rootCause: string;
  fixSummary: string;
  outcome: EpisodeOutcome;
  occurrences: number;
  createdAt: string;
  lastSeenAt: string;
}

export interface RecordFailureEpisodeInput {
  agentSlug: string;
  taskId?: string;
  scopePaths?: string[];
  errorSignature: string;
  rootCause?: string;
  fixSummary?: string;
  outcome?: EpisodeOutcome;
}

function cleanText(value: string | undefined | null): string {
  return redactSensitiveText(String(value ?? '')).text;
}

function deterministicFactId(subject: string, predicate: string, object: string, validFrom?: string | null): string {
  const key = `${subject}|${predicate}|${object}|${validFrom || ''}`;
  return 'f_' + createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function sanitizeFtsQuery(raw: string): string {
  const tokens = (raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 12);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

export class MemoryStore {
  private readonly db: DatabaseSyncLike;
  public readonly dbPath: string;
  private closed = false;

  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath;
    this.db = openDatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_entries (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'note',
        agent_slug TEXT NOT NULL DEFAULT '',
        scope_path TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.8,
        pinned INTEGER NOT NULL DEFAULT 0,
        forgotten INTEGER NOT NULL DEFAULT 0,
        source_ref TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_entries_fts USING fts5(
        entry_id UNINDEXED,
        title,
        content,
        scope_path,
        agent_slug
      );

      CREATE TABLE IF NOT EXISTS temporal_facts (
        id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        predicate TEXT NOT NULL,
        object TEXT NOT NULL,
        valid_from TEXT,
        valid_to TEXT,
        confidence REAL NOT NULL DEFAULT 0.9,
        source_file TEXT NOT NULL DEFAULT '',
        sprint TEXT NOT NULL DEFAULT '',
        extracted_at TEXT NOT NULL,
        contradicts_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_facts_sp ON temporal_facts(subject, predicate);

      CREATE TABLE IF NOT EXISTS failure_episodes (
        id TEXT PRIMARY KEY,
        agent_slug TEXT NOT NULL,
        task_id TEXT NOT NULL DEFAULT '',
        scope_paths_json TEXT NOT NULL DEFAULT '[]',
        error_signature TEXT NOT NULL,
        root_cause TEXT NOT NULL DEFAULT '',
        fix_summary TEXT NOT NULL DEFAULT '',
        outcome TEXT NOT NULL DEFAULT 'unresolved',
        occurrences INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_episodes_agent ON failure_episodes(agent_slug);

      CREATE TABLE IF NOT EXISTS graph_edges (
        source_file TEXT NOT NULL,
        target_file TEXT NOT NULL,
        edge_kind TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source_file, target_file, edge_kind)
      );
      CREATE INDEX IF NOT EXISTS idx_graph_target ON graph_edges(target_file);
    `);
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  // ── Memory Entries + FTS5 ────────────────────────────────────────────────

  private rowToMemory(row: Record<string, unknown>): MemoryEntry {
    return {
      id: String(row.id),
      kind: (row.kind as MemoryKind) || 'note',
      agentSlug: String(row.agent_slug ?? ''),
      scopePath: String(row.scope_path ?? ''),
      title: String(row.title ?? ''),
      content: String(row.content ?? ''),
      confidence: Number(row.confidence ?? 0.8),
      pinned: Number(row.pinned ?? 0) === 1,
      forgotten: Number(row.forgotten ?? 0) === 1,
      sourceRef: String(row.source_ref ?? ''),
      createdAt: String(row.created_at ?? ''),
      updatedAt: String(row.updated_at ?? ''),
    };
  }

  public addMemory(input: AddMemoryInput): MemoryEntry {
    const now = new Date().toISOString();
    const id = input.id || `mem_${randomBytes(8).toString('hex')}`;
    const kind: MemoryKind = input.kind ?? 'note';
    const agentSlug = (input.agentSlug ?? '').trim();
    const scopePath = (input.scopePath ?? '').replace(/\\/g, '/').trim();
    const title = cleanText(input.title).trim();
    const content = cleanText(input.content).trim();
    const confidence = Math.max(0, Math.min(1, input.confidence ?? 0.8));
    const pinned = input.pinned ? 1 : 0;
    const sourceRef = cleanText(input.sourceRef ?? '').trim();

    this.db
      .prepare(
        `INSERT INTO memory_entries (id, kind, agent_slug, scope_path, title, content, confidence, pinned, forgotten, source_ref, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           agent_slug = excluded.agent_slug,
           scope_path = excluded.scope_path,
           title = excluded.title,
           content = excluded.content,
           confidence = excluded.confidence,
           pinned = excluded.pinned,
           source_ref = excluded.source_ref,
           updated_at = excluded.updated_at`,
      )
      .run(id, kind, agentSlug, scopePath, title, content, confidence, pinned, sourceRef, now, now);

    this.db.prepare('DELETE FROM memory_entries_fts WHERE entry_id = ?').run(id);
    this.db
      .prepare('INSERT INTO memory_entries_fts (entry_id, title, content, scope_path, agent_slug) VALUES (?, ?, ?, ?, ?)')
      .run(id, title, content, scopePath, agentSlug);

    return this.getMemory(id)!;
  }

  public getMemory(id: string): MemoryEntry | null {
    const row = this.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id);
    return row ? this.rowToMemory(row) : null;
  }

  public pinMemory(id: string, pinned = true): MemoryEntry | null {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE memory_entries SET pinned = ?, updated_at = ? WHERE id = ?').run(pinned ? 1 : 0, now, id);
    return this.getMemory(id);
  }

  public forgetMemory(id: string, forgotten = true): MemoryEntry | null {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE memory_entries SET forgotten = ?, updated_at = ? WHERE id = ?')
      .run(forgotten ? 1 : 0, now, id);
    return this.getMemory(id);
  }

  public listMemories(opts: {
    agentSlug?: string;
    kind?: MemoryKind;
    includeForgotten?: boolean;
    pinnedOnly?: boolean;
    limit?: number;
  } = {}): MemoryEntry[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!opts.includeForgotten) clauses.push('forgotten = 0');
    if (opts.pinnedOnly) clauses.push('pinned = 1');
    if (opts.agentSlug) {
      clauses.push('agent_slug = ?');
      params.push(opts.agentSlug);
    }
    if (opts.kind) {
      clauses.push('kind = ?');
      params.push(opts.kind);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM memory_entries ${where} ORDER BY pinned DESC, updated_at DESC LIMIT ?`)
      .all(...params);
    return rows.map((r) => this.rowToMemory(r));
  }

  public searchMemories(
    query: string,
    opts: { agentSlug?: string; includeForgotten?: boolean; limit?: number } = {},
  ): Array<MemoryEntry & { bm25Rank: number }> {
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 200));
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) {
      return this.listMemories({
        agentSlug: opts.agentSlug,
        includeForgotten: opts.includeForgotten,
        limit,
      }).map((m) => ({ ...m, bm25Rank: 0 }));
    }

    const clauses = ['memory_entries_fts MATCH ?'];
    const params: unknown[] = [ftsQuery];
    if (!opts.includeForgotten) clauses.push('m.forgotten = 0');
    if (opts.agentSlug) {
      clauses.push('(m.agent_slug = ? OR m.agent_slug = \'\')');
      params.push(opts.agentSlug);
    }
    params.push(limit);

    try {
      const rows = this.db
        .prepare(
          `SELECT m.*, bm25(memory_entries_fts) AS bm25_rank
           FROM memory_entries_fts
           JOIN memory_entries m ON m.id = memory_entries_fts.entry_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY m.pinned DESC, bm25_rank ASC
           LIMIT ?`,
        )
        .all(...params);
      return rows.map((r) => ({ ...this.rowToMemory(r), bm25Rank: Number(r.bm25_rank ?? 0) }));
    } catch {
      const like = `%${query.trim()}%`;
      const rows = this.db
        .prepare(
          `SELECT * FROM memory_entries
           WHERE forgotten = 0 AND (title LIKE ? OR content LIKE ? OR scope_path LIKE ?)
           ORDER BY pinned DESC, updated_at DESC
           LIMIT ?`,
        )
        .all(like, like, like, limit);
      return rows.map((r) => ({ ...this.rowToMemory(r), bm25Rank: 0 }));
    }
  }

  // ── Temporal Facts + Contradiction Detection ─────────────────────────────

  private rowToFact(row: Record<string, unknown>): TemporalFact {
    return {
      id: String(row.id),
      subject: String(row.subject),
      predicate: String(row.predicate),
      object: String(row.object),
      validFrom: row.valid_from ? String(row.valid_from) : null,
      validTo: row.valid_to ? String(row.valid_to) : null,
      confidence: Number(row.confidence ?? 0.9),
      sourceFile: String(row.source_file ?? ''),
      sprint: String(row.sprint ?? ''),
      extractedAt: String(row.extracted_at ?? ''),
      contradictsId: row.contradicts_id ? String(row.contradicts_id) : null,
    };
  }

  public appendFact(input: AppendFactInput): { fact: TemporalFact; contradictions: TemporalFact[] } {
    const subject = cleanText(input.subject).trim();
    const predicate = cleanText(input.predicate).trim();
    const object = cleanText(input.object).trim();
    const validFrom = input.validFrom ?? null;
    const validTo = input.validTo ?? null;
    const id = input.id || deterministicFactId(subject, predicate, object, validFrom);
    const extractedAt = input.extractedAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const confidence = Math.max(0, Math.min(1, input.confidence ?? 0.9));
    const sourceFile = cleanText(input.sourceFile ?? '').trim();
    const sprint = cleanText(input.sprint ?? '').trim();

    let contradictions: TemporalFact[] = [];
    let contradictsId: string | null = null;
    if (!validTo) {
      const rows = this.db
        .prepare(
          `SELECT * FROM temporal_facts
           WHERE subject = ? AND predicate = ? AND object != ? AND id != ?
             AND (valid_to IS NULL OR valid_to = '')`,
        )
        .all(subject, predicate, object, id);
      contradictions = rows.map((r) => this.rowToFact(r));
      if (contradictions.length > 0) {
        contradictsId = contradictions[0].id;
      }
    }

    this.db
      .prepare(
        `INSERT INTO temporal_facts (id, subject, predicate, object, valid_from, valid_to, confidence, source_file, sprint, extracted_at, contradicts_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           valid_to = excluded.valid_to,
           confidence = excluded.confidence,
           source_file = excluded.source_file,
           sprint = excluded.sprint,
           extracted_at = excluded.extracted_at,
           contradicts_id = COALESCE(excluded.contradicts_id, temporal_facts.contradicts_id)`,
      )
      .run(id, subject, predicate, object, validFrom, validTo, confidence, sourceFile, sprint, extractedAt, contradictsId);

    const saved = this.db.prepare('SELECT * FROM temporal_facts WHERE id = ?').get(id)!;
    return { fact: this.rowToFact(saved), contradictions };
  }

  public queryFacts(filter: {
    subject?: string;
    predicate?: string;
    object?: string;
    asOf?: string;
    activeOnly?: boolean;
  } = {}): TemporalFact[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.subject) {
      clauses.push('subject = ?');
      params.push(filter.subject);
    }
    if (filter.predicate) {
      clauses.push('predicate = ?');
      params.push(filter.predicate);
    }
    if (filter.object) {
      clauses.push('object = ?');
      params.push(filter.object);
    }
    if (filter.activeOnly) {
      clauses.push("(valid_to IS NULL OR valid_to = '')");
    }
    if (filter.asOf) {
      clauses.push("(valid_from IS NULL OR valid_from = '' OR valid_from <= ?)");
      params.push(filter.asOf);
      clauses.push("(valid_to IS NULL OR valid_to = '' OR valid_to >= ?)");
      params.push(filter.asOf);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM temporal_facts ${where} ORDER BY extracted_at DESC`).all(...params);
    return rows.map((r) => this.rowToFact(r));
  }

  public listContradictions(): ContradictionPair[] {
    const active = this.queryFacts({ activeOnly: true });
    const byKey = new Map<string, TemporalFact[]>();
    for (const f of active) {
      const k = `${f.subject}\0${f.predicate}`;
      const list = byKey.get(k) ?? [];
      list.push(f);
      byKey.set(k, list);
    }
    const pairs: ContradictionPair[] = [];
    for (const facts of byKey.values()) {
      if (facts.length < 2) continue;
      // Sort oldest first so existing = older, conflicting = newer
      const sorted = [...facts].sort((a, b) => a.extractedAt.localeCompare(b.extractedAt));
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].object !== sorted[0].object) {
          pairs.push({
            subject: sorted[0].subject,
            predicate: sorted[0].predicate,
            existing: sorted[0],
            conflicting: sorted[i],
          });
        }
      }
    }
    return pairs;
  }

  public resolveContradiction(keepId: string, supersedeId: string, asOfDate?: string): boolean {
    const closeDate = asOfDate || new Date().toISOString().slice(0, 10);
    const keep = this.db.prepare('SELECT id FROM temporal_facts WHERE id = ?').get(keepId);
    const old = this.db.prepare('SELECT id FROM temporal_facts WHERE id = ?').get(supersedeId);
    if (!keep || !old) return false;
    this.db.prepare('UPDATE temporal_facts SET valid_to = ? WHERE id = ?').run(closeDate, supersedeId);
    this.db.prepare('UPDATE temporal_facts SET contradicts_id = NULL WHERE id = ?').run(keepId);
    return true;
  }

  public importFactsJsonl(jsonlPath: string): { imported: number; contradictions: number } {
    if (!existsSync(jsonlPath)) return { imported: 0, contradictions: 0 };
    const lines = readFileSync(jsonlPath, 'utf8').split(/\r?\n/);
    let imported = 0;
    let contradictions = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const raw = JSON.parse(line) as Record<string, unknown>;
        if (!raw.subject || !raw.predicate || !raw.object) continue;
        const res = this.appendFact({
          id: raw.id ? String(raw.id) : undefined,
          subject: String(raw.subject),
          predicate: String(raw.predicate),
          object: String(raw.object),
          validFrom: raw.valid_from ? String(raw.valid_from) : null,
          validTo: raw.valid_to ? String(raw.valid_to) : null,
          sourceFile: raw.source_file ? String(raw.source_file) : '',
          sprint: raw.sprint ? String(raw.sprint) : '',
          extractedAt: raw.extracted_at ? String(raw.extracted_at) : undefined,
        });
        imported++;
        contradictions += res.contradictions.length;
      } catch {
        /* skip malformed line */
      }
    }
    return { imported, contradictions };
  }

  public exportFactsJsonl(jsonlPath: string): number {
    const facts = this.queryFacts();
    mkdirSync(dirname(jsonlPath), { recursive: true });
    const lines = facts.map((f) =>
      JSON.stringify({
        id: f.id,
        subject: f.subject,
        predicate: f.predicate,
        object: f.object,
        valid_from: f.validFrom,
        valid_to: f.validTo,
        source_file: f.sourceFile,
        sprint: f.sprint,
        extracted_at: f.extractedAt,
      }),
    );
    writeFileSync(jsonlPath, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
    return facts.length;
  }

  // ── Episodic Failure Memory ──────────────────────────────────────────────

  private rowToEpisode(row: Record<string, unknown>): FailureEpisode {
    let scopePaths: string[] = [];
    try {
      scopePaths = JSON.parse(String(row.scope_paths_json || '[]')) as string[];
    } catch {
      scopePaths = [];
    }
    return {
      id: String(row.id),
      agentSlug: String(row.agent_slug),
      taskId: String(row.task_id ?? ''),
      scopePaths,
      errorSignature: String(row.error_signature),
      rootCause: String(row.root_cause ?? ''),
      fixSummary: String(row.fix_summary ?? ''),
      outcome: (row.outcome as EpisodeOutcome) || 'unresolved',
      occurrences: Number(row.occurrences ?? 1),
      createdAt: String(row.created_at ?? ''),
      lastSeenAt: String(row.last_seen_at ?? ''),
    };
  }

  public recordFailureEpisode(input: RecordFailureEpisodeInput): FailureEpisode {
    const now = new Date().toISOString();
    const agentSlug = input.agentSlug.trim();
    const taskId = (input.taskId ?? '').trim();
    const scopePaths = [...new Set((input.scopePaths ?? []).map((p) => p.replace(/\\/g, '/').trim()).filter(Boolean))].sort();
    const errorSignature = cleanText(input.errorSignature).trim().slice(0, 300);
    const rootCause = cleanText(input.rootCause ?? '').trim();
    const fixSummary = cleanText(input.fixSummary ?? '').trim();
    const outcome: EpisodeOutcome = input.outcome ?? (fixSummary ? 'resolved' : 'unresolved');

    const dedupKey = createHash('sha256')
      .update(`${agentSlug}|${errorSignature}|${scopePaths.join(',')}`)
      .digest('hex')
      .slice(0, 16);
    const id = `ep_${dedupKey}`;

    const existing = this.db.prepare('SELECT * FROM failure_episodes WHERE id = ?').get(id);
    if (existing) {
      const nextOcc = Number(existing.occurrences ?? 1) + 1;
      this.db
        .prepare(
          `UPDATE failure_episodes
           SET occurrences = ?,
               root_cause = CASE WHEN ? != '' THEN ? ELSE root_cause END,
               fix_summary = CASE WHEN ? != '' THEN ? ELSE fix_summary END,
               outcome = ?,
               last_seen_at = ?
           WHERE id = ?`,
        )
        .run(nextOcc, rootCause, rootCause, fixSummary, fixSummary, outcome, now, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO failure_episodes (id, agent_slug, task_id, scope_paths_json, error_signature, root_cause, fix_summary, outcome, occurrences, created_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(id, agentSlug, taskId, JSON.stringify(scopePaths), errorSignature, rootCause, fixSummary, outcome, now, now);
    }

    // Also index in memory_entries so FTS5 search finds episodes directly
    this.addMemory({
      id: `mem_${id}`,
      kind: 'episode',
      agentSlug,
      scopePath: scopePaths[0] ?? '',
      title: `Failure episode (${outcome}): ${errorSignature.slice(0, 80)}`,
      content: [
        `Error: ${errorSignature}`,
        rootCause ? `Root cause: ${rootCause}` : '',
        fixSummary ? `Fix: ${fixSummary}` : '',
        scopePaths.length ? `Files: ${scopePaths.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      confidence: outcome === 'resolved' ? 0.95 : 0.85,
      sourceRef: taskId || id,
    });

    const row = this.db.prepare('SELECT * FROM failure_episodes WHERE id = ?').get(id)!;
    return this.rowToEpisode(row);
  }

  public findFailureEpisodes(opts: {
    scopePaths?: string[];
    agentSlug?: string;
    query?: string;
    limit?: number;
  } = {}): FailureEpisode[] {
    const rows = this.db
      .prepare('SELECT * FROM failure_episodes ORDER BY occurrences DESC, last_seen_at DESC LIMIT 200')
      .all();
    const all = rows.map((r) => this.rowToEpisode(r));
    const wantedPaths = new Set((opts.scopePaths ?? []).map((p) => p.replace(/\\/g, '/')));
    const queryTokens = (opts.query ?? '')
      .toLowerCase()
      .split(/[^a-z0-9_-]+/)
      .filter((t) => t.length >= 3);

    const scored = all
      .map((ep) => {
        let score = 0;
        if (opts.agentSlug && ep.agentSlug === opts.agentSlug) score += 2;
        for (const p of ep.scopePaths) {
          if (wantedPaths.has(p)) score += 5;
          else if ([...wantedPaths].some((w) => w.startsWith(dirname(p) + '/') || p.startsWith(dirname(w) + '/'))) {
            score += 2;
          }
        }
        if (queryTokens.length > 0) {
          const blob = `${ep.errorSignature} ${ep.rootCause} ${ep.fixSummary}`.toLowerCase();
          for (const t of queryTokens) {
            if (blob.includes(t)) score += 1.5;
          }
        }
        if (ep.outcome === 'human_undo') score += 2;
        score += Math.min(ep.occurrences, 5) * 0.4;
        return { ep, score };
      })
      .filter((x) => {
        if (!opts.scopePaths?.length && !opts.agentSlug && !opts.query) return true;
        return x.score > 0;
      })
      .sort((a, b) => b.score - a.score);

    return scored.slice(0, opts.limit ?? 10).map((x) => x.ep);
  }

  // ── Dependency Graph Persistence ─────────────────────────────────────────

  public replaceGraphEdges(edges: GraphEdge[]): number {
    this.db.exec('DELETE FROM graph_edges;');
    const stmt = this.db.prepare(
      'INSERT OR REPLACE INTO graph_edges (source_file, target_file, edge_kind, updated_at) VALUES (?, ?, ?, ?)',
    );
    for (const e of edges) {
      stmt.run(e.sourceFile, e.targetFile, e.edgeKind, e.updatedAt);
    }
    return edges.length;
  }

  public listGraphEdges(): GraphEdge[] {
    const rows = this.db.prepare('SELECT * FROM graph_edges ORDER BY source_file, target_file').all();
    return rows.map((r) => ({
      sourceFile: String(r.source_file),
      targetFile: String(r.target_file),
      edgeKind: String(r.edge_kind) as GraphEdgeKind,
      updatedAt: String(r.updated_at),
    }));
  }

  public computeBlastRadius(changedFiles: string[], maxHops = 2): BlastRadiusResult {
    return computeBlastRadius(this.listGraphEdges(), changedFiles, maxHops);
  }

  public getStats(): {
    memories: number;
    pinnedMemories: number;
    facts: number;
    contradictions: number;
    episodes: number;
    graphEdges: number;
  } {
    const count = (sql: string) => Number((this.db.prepare(sql).get() as Record<string, unknown> | undefined)?.c ?? 0);
    return {
      memories: count('SELECT COUNT(*) AS c FROM memory_entries WHERE forgotten = 0'),
      pinnedMemories: count('SELECT COUNT(*) AS c FROM memory_entries WHERE forgotten = 0 AND pinned = 1'),
      facts: count('SELECT COUNT(*) AS c FROM temporal_facts'),
      contradictions: this.listContradictions().length,
      episodes: count('SELECT COUNT(*) AS c FROM failure_episodes'),
      graphEdges: count('SELECT COUNT(*) AS c FROM graph_edges'),
    };
  }
}
