// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Incremental SQLite FTS5 Citation RAG Store (`@agent-os/knowledge-engine`).
 *
 * Indexes extracted documents with SHA-256 change detection (skipping unchanged files),
 * mandatory `redactSensitiveText()` hygiene, semantic chunking, and BM25 search returning
 * grounded `[title#chunk-n]` citations ready for agent spawn prompts.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { redactSensitiveText, scanAndSanitizeUntrustedInput } from '@agent-os-protocol/protocol-core';
import { chunkMarkdown } from './chunker.js';
import { extractBufferToMarkdown } from './extractors.js';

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

export interface IndexedDocumentRecord {
  docId: string;
  sourcePath: string;
  sha256: string;
  title: string;
  ext: string;
  chunkCount: number;
  updatedAt: string;
}

export interface RagCitationHit {
  chunkId: string;
  docId: string;
  title: string;
  sourcePath: string;
  chunkIndex: number;
  citation: string;
  content: string;
  bm25Rank: number;
}

export interface RagQueryResult {
  query: string;
  hits: RagCitationHit[];
  contextBlock: string;
}

const SUPPORTED_EXTS = new Set(['.md', '.txt', '.html', '.htm', '.csv', '.tsv', '.json', '.yaml', '.yml', '.docx', '.odt', '.pdf']);

function sanitizeFts(query: string): string {
  const tokens = (query || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 12);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

export class KnowledgeRagStore {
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
      CREATE TABLE IF NOT EXISTS kb_documents (
        doc_id TEXT PRIMARY KEY,
        source_path TEXT NOT NULL UNIQUE,
        sha256 TEXT NOT NULL,
        title TEXT NOT NULL,
        ext TEXT NOT NULL,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kb_chunks (
        chunk_id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        citation TEXT NOT NULL,
        content TEXT NOT NULL,
        word_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc ON kb_chunks(doc_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
        chunk_id UNINDEXED,
        title,
        citation,
        content
      );
    `);
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  private rowToDoc(r: Record<string, unknown>): IndexedDocumentRecord {
    return {
      docId: String(r.doc_id),
      sourcePath: String(r.source_path),
      sha256: String(r.sha256),
      title: String(r.title),
      ext: String(r.ext),
      chunkCount: Number(r.chunk_count ?? 0),
      updatedAt: String(r.updated_at),
    };
  }

  public ingestBuffer(input: {
    sourcePath: string;
    title?: string;
    buffer: Buffer;
    chunkSize?: number;
    transformMarkdown?: (md: string, sourcePath: string) => string;
  }): { document: IndexedDocumentRecord; skipped: boolean } {
    const normPath = input.sourcePath.replace(/\\/g, '/').trim();
    const sha256 = createHash('sha256').update(input.buffer).digest('hex');
    const existing = this.db.prepare('SELECT * FROM kb_documents WHERE source_path = ?').get(normPath);
    if (existing && String(existing.sha256) === sha256) {
      return { document: this.rowToDoc(existing), skipped: true };
    }

    const docId = existing
      ? String(existing.doc_id)
      : `doc_${createHash('sha256').update(normPath).digest('hex').slice(0, 14)}`;
    const title = (input.title || basename(normPath)).trim();
    const ext = extname(normPath).toLowerCase() || '.txt';

    let md = extractBufferToMarkdown(input.buffer, normPath);
    if (input.transformMarkdown) {
      md = input.transformMarkdown(md, normPath);
    }
    const fw = scanAndSanitizeUntrustedInput(md, { source: normPath, mode: 'sanitize' });
    md = redactSensitiveText(fw.sanitizedText).text;

    const chunks = chunkMarkdown(md, input.chunkSize ?? 900);
    const now = new Date().toISOString();

    // Clear previous chunks & FTS entries for this document
    const oldChunks = this.db.prepare('SELECT chunk_id FROM kb_chunks WHERE doc_id = ?').all(docId);
    for (const oc of oldChunks) {
      this.db.prepare('DELETE FROM kb_chunks_fts WHERE chunk_id = ?').run(oc.chunk_id);
    }
    this.db.prepare('DELETE FROM kb_chunks WHERE doc_id = ?').run(docId);

    this.db
      .prepare(
        `INSERT INTO kb_documents (doc_id, source_path, sha256, title, ext, chunk_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_id) DO UPDATE SET
           sha256 = excluded.sha256,
           title = excluded.title,
           ext = excluded.ext,
           chunk_count = excluded.chunk_count,
           updated_at = excluded.updated_at`,
      )
      .run(docId, normPath, sha256, title, ext, chunks.length, now);

    const insChunk = this.db.prepare(
      'INSERT INTO kb_chunks (chunk_id, doc_id, chunk_index, citation, content, word_count) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insFts = this.db.prepare(
      'INSERT INTO kb_chunks_fts (chunk_id, title, citation, content) VALUES (?, ?, ?, ?)',
    );

    for (const ch of chunks) {
      const chunkId = `${docId}_c${ch.index}`;
      const citation = `[${title}#chunk-${ch.index + 1}]`;
      insChunk.run(chunkId, docId, ch.index, citation, ch.text, ch.wordCount);
      insFts.run(chunkId, title, citation, ch.text);
    }

    const saved = this.db.prepare('SELECT * FROM kb_documents WHERE doc_id = ?').get(docId)!;
    return { document: this.rowToDoc(saved), skipped: false };
  }

  public ingestFile(filePath: string, opts: { relativeTo?: string; transformMarkdown?: (md: string, sourcePath: string) => string } = {}) {
    const abs = resolve(filePath);
    const rel = opts.relativeTo ? relative(resolve(opts.relativeTo), abs).split(sep).join('/') : abs.split(sep).join('/');
    const buf = readFileSync(abs);
    return this.ingestBuffer({ sourcePath: rel, title: basename(abs), buffer: buf, transformMarkdown: opts.transformMarkdown });
  }

  public ingestDirectory(
    dirPath: string,
    opts: { transformMarkdown?: (md: string, sourcePath: string) => string } = {},
  ): { indexed: number; skipped: number; errors: string[] } {
    const absDir = resolve(dirPath);
    let indexed = 0;
    let skipped = 0;
    const errors: string[] = [];

    function walk(current: string, visit: (f: string) => void): void {
      if (!existsSync(current)) return;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
          walk(join(current, entry.name), visit);
        } else if (entry.isFile() && SUPPORTED_EXTS.has(extname(entry.name).toLowerCase())) {
          visit(join(current, entry.name));
        }
      }
    }

    walk(absDir, (fullPath) => {
      try {
        if (statSync(fullPath).size === 0) return;
        const res = this.ingestFile(fullPath, { relativeTo: absDir, transformMarkdown: opts.transformMarkdown });
        if (res.skipped) skipped++;
        else indexed++;
      } catch (err) {
        errors.push(`${fullPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    return { indexed, skipped, errors };
  }

  public listDocuments(): IndexedDocumentRecord[] {
    const rows = this.db.prepare('SELECT * FROM kb_documents ORDER BY updated_at DESC').all();
    return rows.map((r) => this.rowToDoc(r));
  }

  public queryWithCitations(query: string, opts: { limit?: number; maxChars?: number } = {}): RagQueryResult {
    const limit = Math.max(1, Math.min(opts.limit ?? 6, 30));
    const maxChars = Math.max(300, opts.maxChars ?? 3000);
    const fts = sanitizeFts(query);
    let hits: RagCitationHit[] = [];

    if (fts) {
      const rows = this.db
        .prepare(
          `SELECT c.chunk_id, c.doc_id, d.title, d.source_path, c.chunk_index, c.citation, c.content, bm25(kb_chunks_fts) AS rank
           FROM kb_chunks_fts
           JOIN kb_chunks c ON c.chunk_id = kb_chunks_fts.chunk_id
           JOIN kb_documents d ON d.doc_id = c.doc_id
           WHERE kb_chunks_fts MATCH ?
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(fts, limit);
      hits = rows.map((r) => ({
        chunkId: String(r.chunk_id),
        docId: String(r.doc_id),
        title: String(r.title),
        sourcePath: String(r.source_path),
        chunkIndex: Number(r.chunk_index),
        citation: String(r.citation),
        content: String(r.content),
        bm25Rank: Number(r.rank ?? 0),
      }));
    }

    let contextBlock = '';
    if (hits.length > 0) {
      const lines = ['## Grounded Knowledge Citations'];
      let used = lines[0].length + 2;
      for (const h of hits) {
        const snippet = `- ${h.citation} (${h.sourcePath}): ${h.content.replace(/\s+/g, ' ').slice(0, 420)}`;
        if (used + snippet.length + 1 > maxChars) break;
        lines.push(snippet);
        used += snippet.length + 1;
      }
      contextBlock = lines.join('\n');
    }

    return { query, hits, contextBlock };
  }
}
