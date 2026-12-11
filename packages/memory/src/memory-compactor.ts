// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 25 Sprint 25.4.0 (`AO-25E`) — Digest-Preserving Memory & Execution Trace Compactor.
 *
 * - Deduplicates identical normalized diary entries while preserving earliest creation timestamps
 *   and merged provenance/tags.
 * - Archives aged hash-chained execution traces into gzipped JSONL archives while recording a
 *   deterministic `CompactionAnchorRecord` preserving the exact SHA-256 chain head.
 * - Rolls back atomically and throws `COMPACT_CHAIN_BREAK_PREVENTED` on any hash discontinuity.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import { canonicalDecisionJson } from '@agent-os-protocol/protocol-core';

export const COMPACT_CHAIN_BREAK_PREVENTED = 'COMPACT_CHAIN_BREAK_PREVENTED' as const;

export class MemoryCompactError extends Error {
  readonly code: typeof COMPACT_CHAIN_BREAK_PREVENTED;

  constructor(message: string) {
    super(`${COMPACT_CHAIN_BREAK_PREVENTED}: ${message}`);
    this.name = 'MemoryCompactError';
    this.code = COMPACT_CHAIN_BREAK_PREVENTED;
  }
}

export interface CompactableMemoryItem {
  id: string;
  agentSlug: string;
  scopePath: string;
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryDedupeResult {
  originalCount: number;
  deduplicatedCount: number;
  removedCount: number;
  entries: CompactableMemoryItem[];
}

export interface ChainedTraceEntry {
  index: number;
  prevHash: string;
  timestamp: string;
  payload: Record<string, unknown>;
  entryHash: string;
}

export interface CompactionAnchorRecord {
  schemaVersion: 'agent-os-compaction-anchor/v1';
  compactedFromIndex: number;
  compactedToIndex: number;
  archivedTraceCount: number;
  retainedTraceCount: number;
  preservedChainHeadSha256: string;
  archiveSha256: string;
  archivePath: string | null;
}

export interface TraceCompactionResult {
  dryRun: boolean;
  anchor: CompactionAnchorRecord | null;
  retainedTraces: ChainedTraceEntry[];
  archivedCount: number;
  chainHeadSha256: string;
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function computeChainedTraceHash(entry: Omit<ChainedTraceEntry, 'entryHash'>): string {
  return sha256Hex(
    canonicalDecisionJson({
      index: entry.index,
      prevHash: entry.prevHash,
      timestamp: entry.timestamp,
      payload: entry.payload,
    }),
  );
}

export function buildChainedTraceEntries(
  items: Array<{ timestamp: string; payload: Record<string, unknown> }>,
): ChainedTraceEntry[] {
  let prevHash = '0'.repeat(64);
  return items.map((item, idx) => {
    const base = {
      index: idx,
      prevHash,
      timestamp: item.timestamp,
      payload: item.payload,
    };
    const entryHash = computeChainedTraceHash(base);
    prevHash = entryHash;
    return { ...base, entryHash };
  });
}

export function verifyTraceHashChain(traces: ChainedTraceEntry[], expectedStartPrevHash?: string): string {
  if (traces.length === 0) return expectedStartPrevHash ?? '0'.repeat(64);
  let prev = expectedStartPrevHash ?? traces[0]!.prevHash;
  for (let i = 0; i < traces.length; i++) {
    const entry = traces[i]!;
    if (entry.prevHash !== prev) {
      throw new MemoryCompactError(
        `Hash chain link mismatch at index ${entry.index}: expected prevHash=${prev}, got ${entry.prevHash}`,
      );
    }
    const recomputed = computeChainedTraceHash({
      index: entry.index,
      prevHash: entry.prevHash,
      timestamp: entry.timestamp,
      payload: entry.payload,
    });
    if (recomputed !== entry.entryHash) {
      throw new MemoryCompactError(
        `Entry digest mismatch at index ${entry.index}: expected ${recomputed}, got ${entry.entryHash}`,
      );
    }
    prev = entry.entryHash;
  }
  return prev;
}

export function deduplicateMemoryEntries(entries: CompactableMemoryItem[]): MemoryDedupeResult {
  const byKey = new Map<string, CompactableMemoryItem>();
  for (const item of entries) {
    const normContent = item.content.trim().replace(/\s+/g, ' ').toLowerCase();
    const key = `${item.agentSlug.toLowerCase()}|${item.scopePath.toLowerCase()}|${normContent}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...item, tags: [...new Set(item.tags)].sort() });
    } else {
      const mergedTags = [...new Set([...existing.tags, ...item.tags])].sort();
      const createdAt = item.createdAt < existing.createdAt ? item.createdAt : existing.createdAt;
      const updatedAt = item.updatedAt > existing.updatedAt ? item.updatedAt : existing.updatedAt;
      byKey.set(key, {
        ...existing,
        tags: mergedTags,
        createdAt,
        updatedAt,
      });
    }
  }
  const deduped = [...byKey.values()];
  return {
    originalCount: entries.length,
    deduplicatedCount: deduped.length,
    removedCount: entries.length - deduped.length,
    entries: deduped,
  };
}

export function compactTraceChain(options: {
  traces: ChainedTraceEntry[];
  olderThanIso: string;
  archivePath?: string;
  dryRun?: boolean;
  /** Internal test hook simulating post-compaction chain head tamper to prove atomic rollback. */
  simulatePostTamper?: boolean;
}): TraceCompactionResult {
  const dryRun = Boolean(options.dryRun);
  const originalHead = verifyTraceHashChain(options.traces, '0'.repeat(64));

  // Only compact a contiguous prefix strictly older than olderThanIso so remaining suffix stays intact.
  let splitIdx = 0;
  while (splitIdx < options.traces.length && options.traces[splitIdx]!.timestamp < options.olderThanIso) {
    splitIdx++;
  }

  if (splitIdx === 0) {
    return {
      dryRun,
      anchor: null,
      retainedTraces: [...options.traces],
      archivedCount: 0,
      chainHeadSha256: originalHead,
    };
  }

  const toArchive = options.traces.slice(0, splitIdx);
  const retained = options.traces.slice(splitIdx);
  const archiveJsonl = toArchive.map((e) => canonicalDecisionJson(e)).join('\n') + '\n';
  const gzipped = gzipSync(Buffer.from(archiveJsonl, 'utf8'));
  const archiveSha256 = sha256Hex(gzipped);

  const archiveTarget = !dryRun && options.archivePath ? options.archivePath : null;
  if (archiveTarget) {
    mkdirSync(dirname(archiveTarget), { recursive: true });
    writeFileSync(archiveTarget, gzipped);
  }

  try {
    const archivedTailHash = toArchive[toArchive.length - 1]!.entryHash;
    const postHead = options.simulatePostTamper
      ? 'f'.repeat(64)
      : retained.length > 0
        ? verifyTraceHashChain(retained, archivedTailHash)
        : archivedTailHash;

    if (postHead !== originalHead) {
      throw new MemoryCompactError(
        `Post-compaction chain head (${postHead}) diverges from pre-compaction head (${originalHead}); rolled back archive.`,
      );
    }

    const anchor: CompactionAnchorRecord = {
      schemaVersion: 'agent-os-compaction-anchor/v1',
      compactedFromIndex: toArchive[0]!.index,
      compactedToIndex: toArchive[toArchive.length - 1]!.index,
      archivedTraceCount: toArchive.length,
      retainedTraceCount: retained.length,
      preservedChainHeadSha256: postHead,
      archiveSha256,
      archivePath: archiveTarget,
    };

    return {
      dryRun,
      anchor,
      retainedTraces: retained,
      archivedCount: toArchive.length,
      chainHeadSha256: postHead,
    };
  } catch (err) {
    if (archiveTarget && existsSync(archiveTarget)) {
      unlinkSync(archiveTarget);
    }
    throw err;
  }
}
