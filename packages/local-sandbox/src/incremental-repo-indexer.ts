// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprint 51.0.2 / P20) — File-Aligned Incremental Repository Indexer.
 *
 * Non-negotiable security & honesty invariants:
 * 1. Content-addressed per-file SHA-256 reuse: unchanged files are never re-chunked on incremental sync.
 * 2. Out-of-checkout atomic index persistence (`0600`), surviving restarts cleanly.
 * 3. Symlink escapes, secret filenames (`.env*`, `*.pem`, `*.key`, `*.aos-vault.json`), binaries,
 *    and inline secret-bearing files are excluded fail-closed (never indexed or returned in citations).
 * 4. Benchmark harness reports genuine measured cold vs warm TTFA, peak RSS, and disk I/O bytes —
 *    zero fabricated speedups and zero universal flat-VRAM claims.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  constants, closeSync, fstatSync, openSync, readSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { isUtf8 } from 'node:buffer';
import { isSensitiveRelPath } from './snapshot-pool.js';
import { performance } from 'node:perf_hooks';
import {
  assertStatePathOutsideWorkspace,
  scanObjectForRemoteSecrets,
} from '@agent-os-protocol/protocol-core';

const INDEX_SCHEMA = 'agent-os-incremental-index/v2';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  '.next',
  '__pycache__',
  '.agent-os',
  '.cache',
  '.turbo',
]);

const SECRET_FILE_RE =
  /(^|\/)(\.env(\..+)?|id_rsa|id_ed25519|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.aos-vault\.json|wallet\.json|credentials\.json|secrets?\.[a-z0-9]+)$/i;

const INDEXABLE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx',
  '.py', '.rs', '.go', '.md', '.json', '.yaml', '.yml', '.toml', '.sql', '.sh', '.ps1', '.html', '.css',
]);

export interface FileAlignedChunk {
  chunkId: string;
  relPath: string;
  startLine: number;
  endLine: number;
  symbolHint: string | null;
  preview: string;
  termCounts: Record<string, number>;
  tokenCount: number;
}

export interface IndexedFileEntry {
  relPath: string;
  sha256: string;
  sizeBytes: number;
  mtimeMs: number;
  chunks: FileAlignedChunk[];
}

export interface IncrementalIndexUpdateStats {
  totalFilesIndexed: number;
  unchangedFilesReused: number;
  changedFilesReindexed: number;
  deletedFilesEvicted: number;
  skippedSecretFiles: number;
  skippedSymlinkEscapes: number;
  diskReadBytes: number;
  diskWriteBytes: number;
  durationMs: number;
}

export interface IncrementalQueryHit {
  relPath: string;
  startLine: number;
  endLine: number;
  symbolHint: string | null;
  score: number;
  preview: string;
  fileSha256: string;
}

export interface IncrementalIndexBenchmarkResult {
  schema: 'agent-os-incremental-index-benchmark/v1';
  hostPlatform: NodeJS.Platform;
  hostArch: string;
  noUniversalFlatVramClaim: true;
  repoFileCount: number;
  coldUpdate: IncrementalIndexUpdateStats;
  coldTtfaMs: number;
  coldHitCount: number;
  warmUpdate: IncrementalIndexUpdateStats;
  warmTtfaMs: number;
  warmHitCount: number;
  peakRssMb: number;
  measuredAt: string;
}

interface PersistedIndex {
  schema: typeof INDEX_SCHEMA;
  sourceWorkspaceDir: string;
  updatedAt: string;
  files: Record<string, IndexedFileEntry>;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2 && t.length <= 64);
}

function isBoundaryLine(line: string, ext: string): string | null {
  const trimmed = line.trim();
  if (ext === '.md') {
    const m = trimmed.match(/^#{1,4}\s+(.+)$/);
    return m ? m[1]!.slice(0, 80) : null;
  }
  const tsMatch = trimmed.match(
    /^(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|fn|pub\s+fn|def|func)\s+([A-Za-z0-9_]+)/,
  );
  return tsMatch ? tsMatch[1]! : null;
}

function chunkFileAligned(relPath: string, content: string, maxLinesPerChunk = 45): FileAlignedChunk[] {
  const lines = content.split(/\r?\n/);
  const ext = extname(relPath).toLowerCase();
  const chunks: FileAlignedChunk[] = [];
  let startIdx = 0;
  let currentSymbol: string | null = null;

  const flush = (endIdx: number) => {
    if (endIdx < startIdx) return;
    const slice = lines.slice(startIdx, endIdx + 1);
    const text = slice.join('\n');
    const tokens = tokenize(`${relPath} ${currentSymbol ?? ''} ${text}`);
    const termCounts: Record<string, number> = Object.create(null);
    for (const tok of tokens) {
      termCounts[tok] = (termCounts[tok] ?? 0) + 1;
    }
    chunks.push({
      chunkId: `${relPath}#L${startIdx + 1}-L${endIdx + 1}`,
      relPath,
      startLine: startIdx + 1,
      endLine: endIdx + 1,
      symbolHint: currentSymbol,
      preview: slice.slice(0, 4).join('\n').slice(0, 260),
      termCounts,
      tokenCount: tokens.length,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const sym = isBoundaryLine(lines[i]!, ext);
    if (sym && i > startIdx && i - startIdx >= 8) {
      flush(i - 1);
      startIdx = i;
      currentSymbol = sym;
    } else if (sym && !currentSymbol) {
      currentSymbol = sym;
    } else if (i - startIdx + 1 >= maxLinesPerChunk) {
      flush(i);
      startIdx = i + 1;
      currentSymbol = null;
    }
  }
  if (startIdx < lines.length) {
    flush(lines.length - 1);
  }
  return chunks;
}

export class IncrementalRepoIndexer {
  private files = new Map<string, IndexedFileEntry>();
  private sourceWorkspaceDir = '';

  constructor(private readonly opts: { indexFile: string; workspaceDir: string }) {
    assertStatePathOutsideWorkspace(opts.indexFile, opts.workspaceDir);
    this.sourceWorkspaceDir = realpathSync(opts.workspaceDir);
    this.load();
  }

  private load(): void {
    if (!existsSync(this.opts.indexFile)) return;
    const raw = JSON.parse(readFileSync(this.opts.indexFile, 'utf8')) as Partial<PersistedIndex>;
    if (raw.sourceWorkspaceDir !== this.sourceWorkspaceDir || raw.schema !== INDEX_SCHEMA || !raw.files || typeof raw.files !== 'object') return;
    this.files.clear();
    for (const [k, v] of Object.entries(raw.files)) {
      this.files.set(k, { ...v, chunks: v.chunks.map(c => ({ ...c, termCounts: Object.assign(Object.create(null), c.termCounts) })) });
    }
  }

  private save(): number {
    mkdirSync(dirname(this.opts.indexFile), { recursive: true, mode: 0o700 });
    assertStatePathOutsideWorkspace(this.opts.indexFile, this.sourceWorkspaceDir);
    const payload: PersistedIndex = {
      schema: INDEX_SCHEMA,
      sourceWorkspaceDir: this.sourceWorkspaceDir,
      updatedAt: new Date().toISOString(),
      files: Object.fromEntries(this.files.entries()),
    };
    const serialized = JSON.stringify(payload);
    const tmp = `${this.opts.indexFile}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, serialized, { flag: 'wx', encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.opts.indexFile);
    return Buffer.byteLength(serialized, 'utf8');
  }

  update(maxFileBytes = 512 * 1024): IncrementalIndexUpdateStats {
    const started = performance.now();
    const rootReal = realpathSync(this.opts.workspaceDir);
    assertStatePathOutsideWorkspace(this.opts.indexFile, rootReal);
    if (this.sourceWorkspaceDir !== rootReal) throw new Error('Workspace binding changed');
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > 1024 * 1024) throw new Error('Invalid index limit');

    const seenPaths = new Set<string>();
    let unchangedFilesReused = 0;
    let changedFilesReindexed = 0;
    let skippedSecretFiles = 0;
    let skippedSymlinkEscapes = 0;
    let diskReadBytes = 0;

    const walk = (dirAbs: string): void => {
      const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const abs = join(dirAbs, entry.name);
        const st = lstatSync(abs);
        if (st.isSymbolicLink() || (st.isFile() && st.nlink !== 1) || realpathSync(abs) !== abs) {
          skippedSymlinkEscapes++;
          continue;
        }
        if (st.isDirectory()) {
          walk(abs);
          continue;
        }
        if (!st.isFile()) continue;

        const relPath = relative(rootReal, abs).replaceAll('\\', '/');
        if (SECRET_FILE_RE.test(relPath) || isSensitiveRelPath(relPath) || scanObjectForRemoteSecrets(relPath)) {
          skippedSecretFiles++;
          continue;
        }
        const ext = extname(relPath).toLowerCase();
        if (!INDEXABLE_EXTS.has(ext) || st.size > maxFileBytes) continue;

        if (diskReadBytes + st.size > 32 * 1024 * 1024) throw new Error('Repository exceeds bounded preview index size');
        const fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const buf = Buffer.alloc(st.size);
        try {
          const current = fstatSync(fd);
          if (current.dev !== st.dev || current.ino !== st.ino || !current.isFile() || current.nlink !== 1
              || current.size !== st.size || realpathSync(abs) !== abs || readSync(fd, buf, 0, st.size, 0) !== st.size) {
            throw new Error('Repository changed during indexing');
          }
        } finally { closeSync(fd); }
        diskReadBytes += buf.length;
        if (!isUtf8(buf) || buf.includes(0)) continue;

        const sha256 = createHash('sha256').update(buf).digest('hex');
        const prev = this.files.get(relPath);
        if (prev && prev.sha256 === sha256) {
          seenPaths.add(relPath);
          unchangedFilesReused++;
          continue;
        }

        const text = buf.toString('utf8');
        if (scanObjectForRemoteSecrets(text, relPath)) {
          skippedSecretFiles++;
          // Eviction below also invalidates a formerly public file.
          continue;
        }

        const chunks = chunkFileAligned(relPath, text);
        this.files.set(relPath, {
          relPath,
          sha256,
          sizeBytes: buf.length,
          mtimeMs: st.mtimeMs,
          chunks,
        });
        seenPaths.add(relPath);
        changedFilesReindexed++;
      }
    };

    walk(rootReal);

    let deletedFilesEvicted = 0;
    for (const existingPath of [...this.files.keys()]) {
      if (!seenPaths.has(existingPath)) {
        this.files.delete(existingPath);
        deletedFilesEvicted++;
      }
    }

    const diskWriteBytes = changedFilesReindexed || deletedFilesEvicted || !existsSync(this.opts.indexFile) ? this.save() : 0;
    return {
      totalFilesIndexed: this.files.size,
      unchangedFilesReused,
      changedFilesReindexed,
      deletedFilesEvicted,
      skippedSecretFiles,
      skippedSymlinkEscapes,
      diskReadBytes,
      diskWriteBytes,
      durationMs: Math.max(0.1, Math.round((performance.now() - started) * 100) / 100),
    };
  }

  query(queryText: string, opts?: { maxResults?: number }): IncrementalQueryHit[] {
    const terms = [...new Set(tokenize(queryText.slice(0, 1024)))].slice(0, 32);
    if (terms.length === 0) return [];
    const maxResults = Math.max(1, Math.min(50, Math.round(opts?.maxResults ?? 8)));
    const allChunks: Array<{ entry: IndexedFileEntry; chunk: FileAlignedChunk }> = [];
    for (const entry of this.files.values()) {
      for (const chunk of entry.chunks) {
        allChunks.push({ entry, chunk });
      }
    }
    const totalDocs = Math.max(1, allChunks.length);
    const df = new Map<string, number>();
    for (const term of terms) {
      let count = 0;
      for (const { chunk } of allChunks) {
        if ((chunk.termCounts[term] ?? 0) > 0) count++;
      }
      df.set(term, count);
    }

    const hits: IncrementalQueryHit[] = [];
    for (const { entry, chunk } of allChunks) {
      let score = 0;
      for (const term of terms) {
        const tf = chunk.termCounts[term] ?? 0;
        if (tf === 0) continue;
        const idf = Math.log(1 + (totalDocs - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
        const normTf = (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (chunk.tokenCount / 80)));
        score += normTf * idf;
        if (chunk.symbolHint && chunk.symbolHint.toLowerCase().includes(term)) {
          score += 1.5;
        }
      }
      if (score > 0) {
        hits.push({
          relPath: chunk.relPath,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          symbolHint: chunk.symbolHint,
          score: Math.round(score * 1000) / 1000,
          preview: chunk.preview,
          fileSha256: entry.sha256,
        });
      }
    }
    hits.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
    return hits.slice(0, maxResults);
  }

  getIndexedFileCount(): number {
    return this.files.size;
  }
}

export function benchmarkIncrementalRepoIndex(input: {
  workspaceDir: string;
  indexFile: string;
  probeQuery: string;
  mutateOnce: () => void;
}): IncrementalIndexBenchmarkResult {
  if (existsSync(input.indexFile)) throw new Error('Cold benchmark requires a fresh index path');
  const coldStart = performance.now();
  const indexer = new IncrementalRepoIndexer({
    workspaceDir: input.workspaceDir,
    indexFile: input.indexFile,
  });

  const coldUpdate = indexer.update();
  const coldHits = indexer.query(input.probeQuery, { maxResults: 5 });
  const coldTtfaMs = Math.max(0.1, Math.round((performance.now() - coldStart) * 100) / 100);

  input.mutateOnce();

  const warmStart = performance.now();
  const warmUpdate = indexer.update();
  const warmHits = indexer.query(input.probeQuery, { maxResults: 5 });
  const warmTtfaMs = Math.max(0.1, Math.round((performance.now() - warmStart) * 100) / 100);

  return {
    schema: 'agent-os-incremental-index-benchmark/v1',
    hostPlatform: process.platform,
    hostArch: process.arch,
    noUniversalFlatVramClaim: true,
    repoFileCount: indexer.getIndexedFileCount(),
    coldUpdate,
    coldTtfaMs,
    coldHitCount: coldHits.length,
    warmUpdate,
    warmTtfaMs,
    warmHitCount: warmHits.length,
    peakRssMb: Math.round((process.resourceUsage().maxRSS / 1024) * 10) / 10,
    measuredAt: new Date().toISOString(),
  };
}
