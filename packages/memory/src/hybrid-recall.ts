// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Task-Scoped Hybrid Recall Engine (`@agent-os/memory`).
 *
 * Replaces static top-100-line diary slicing with ranked retrieval combining:
 *  - FTS5 BM25 search + sparse TF-IDF cosine similarity
 *  - Pinned memory boost
 *  - Touched-file & dependency-graph blast-radius boost
 *  - Agent ownership & routed peer boost
 *  - Exponential recency decay weighted by confidence
 *  - Proactive episodic failure warnings ("Never Repeat That Mistake")
 *  - Active temporal facts strictly within a character/token budget
 */

import { dirname } from 'node:path';
import type { BlastRadiusResult } from './dependency-graph.js';
import type { FailureEpisode, MemoryEntry, MemoryStore, TemporalFact } from './sqlite-memory-store.js';

export interface HybridRecallRequest {
  agentSlug?: string;
  peerSlugs?: string[];
  taskQuery: string;
  touchedFiles?: string[];
  maxChars?: number;
  maxMemories?: number;
  maxEpisodes?: number;
  maxFacts?: number;
  now?: Date;
}

export interface ScoredMemory {
  entry: MemoryEntry;
  score: number;
  reasons: string[];
}

export interface HybridRecallResult {
  promptBlock: string;
  memories: ScoredMemory[];
  episodes: FailureEpisode[];
  facts: TemporalFact[];
  blastRadius: BlastRadiusResult;
  totalChars: number;
}

function tokenize(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function sparseCosine(queryTokens: string[], docText: string): number {
  if (queryTokens.length === 0) return 0;
  const docTokens = tokenize(docText);
  if (docTokens.length === 0) return 0;
  const qMap = new Map<string, number>();
  for (const t of queryTokens) qMap.set(t, (qMap.get(t) ?? 0) + 1);
  const dMap = new Map<string, number>();
  for (const t of docTokens) dMap.set(t, (dMap.get(t) ?? 0) + 1);

  let dot = 0;
  let qNormSq = 0;
  let dNormSq = 0;
  for (const [term, w] of qMap) {
    qNormSq += w * w;
    const dw = dMap.get(term);
    if (dw) dot += w * dw;
  }
  for (const w of dMap.values()) dNormSq += w * w;
  if (qNormSq === 0 || dNormSq === 0) return 0;
  return dot / (Math.sqrt(qNormSq) * Math.sqrt(dNormSq));
}

function recencyMultiplier(isoDate: string, nowMs: number): number {
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return 0.7;
  const ageDays = Math.max(0, (nowMs - parsed) / (1000 * 60 * 60 * 24));
  return 1 / (1 + ageDays / 30);
}

/**
 * Retrieve and render bounded task-scoped recall from a `MemoryStore`.
 */
export function recallForTask(store: MemoryStore, req: HybridRecallRequest): HybridRecallResult {
  const maxChars = Math.max(400, req.maxChars ?? 3200);
  const maxMemories = req.maxMemories ?? 8;
  const maxEpisodes = req.maxEpisodes ?? 4;
  const maxFacts = req.maxFacts ?? 6;
  const nowMs = (req.now ?? new Date()).getTime();
  const touched = (req.touchedFiles ?? []).map((f) => f.replace(/\\/g, '/').replace(/^\.\//, ''));
  const touchedSet = new Set(touched);
  const peerSet = new Set(req.peerSlugs ?? []);
  const queryTokens = tokenize(req.taskQuery);

  // 1. Dependency-graph blast radius
  const blastRadius = touched.length > 0
    ? store.computeBlastRadius(touched, 1)
    : { seedFiles: [], impacted: [], allFiles: [] };
  const radiusSet = new Set(blastRadius.impacted.map((i) => i.file));

  // 2. Gather deduplicated non-forgotten candidates (FTS5 hits + recent/pinned pool)
  const candidateMap = new Map<string, { entry: MemoryEntry; bm25Boost: number }>();
  const ftsHits = store.searchMemories(req.taskQuery, { limit: 40 });
  ftsHits.forEach((hit, idx) => {
    // Earlier BM25 results get stronger boost (1.5 down to 0.3)
    const bm25Boost = Math.max(0.3, 1.5 - idx * 0.08);
    candidateMap.set(hit.id, { entry: hit, bm25Boost });
  });
  for (const m of store.listMemories({ limit: 60 })) {
    if (!candidateMap.has(m.id)) {
      candidateMap.set(m.id, { entry: m, bm25Boost: 0 });
    }
  }

  // 3. Score candidates
  const scored: ScoredMemory[] = [];
  for (const { entry, bm25Boost } of candidateMap.values()) {
    if (entry.forgotten) continue;
    // Failure episodes are rendered in their own dedicated warning section
    if (entry.kind === 'episode') continue;

    let score = 0;
    const reasons: string[] = [];

    if (bm25Boost > 0) {
      score += bm25Boost;
      reasons.push('fts5');
    }
    const sim = sparseCosine(queryTokens, `${entry.title} ${entry.content} ${entry.scopePath}`);
    if (sim > 0) {
      score += sim * 2.5;
      reasons.push(`sim:${sim.toFixed(2)}`);
    }
    if (entry.pinned) {
      score += 2.0;
      reasons.push('pinned');
    }
    if (entry.scopePath && touchedSet.has(entry.scopePath)) {
      score += 1.5;
      reasons.push('touched-file');
    } else if (entry.scopePath && radiusSet.has(entry.scopePath)) {
      score += 0.9;
      reasons.push('blast-radius');
    } else if (entry.scopePath && touched.some((t) => dirname(t) === dirname(entry.scopePath))) {
      score += 0.5;
      reasons.push('sibling-dir');
    }
    if (req.agentSlug && entry.agentSlug === req.agentSlug) {
      score += 0.8;
      reasons.push('own-agent');
    } else if (entry.agentSlug && peerSet.has(entry.agentSlug)) {
      score += 0.4;
      reasons.push('routed-peer');
    }

    const decay = recencyMultiplier(entry.updatedAt || entry.createdAt, nowMs);
    score = score * (0.55 + 0.45 * decay) * (0.5 + 0.5 * entry.confidence);

    if (score > 0.05 || entry.pinned) {
      scored.push({ entry, score, reasons });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const topMemories = scored.slice(0, maxMemories);

  // 4. Proactive Failure Episodes ("Warnings from Past Failures")
  const episodes = store.findFailureEpisodes({
    scopePaths: blastRadius.allFiles.length ? blastRadius.allFiles : touched,
    agentSlug: req.agentSlug,
    query: req.taskQuery,
    limit: maxEpisodes,
  });

  // 5. Relevant active Temporal Facts
  const activeFacts = store.queryFacts({ activeOnly: true });
  const rankedFacts = activeFacts
    .map((fact) => {
      const blob = `${fact.subject} ${fact.predicate} ${fact.object} ${fact.sourceFile}`.toLowerCase();
      let s = 0;
      for (const tok of queryTokens) {
        if (blob.includes(tok)) s += 1;
      }
      if (touched.some((t) => fact.sourceFile && t.includes(fact.sourceFile))) s += 2;
      return { fact, s };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, maxFacts)
    .map((x) => x.fact);

  // 6. Render bounded prompt block (warnings prioritized first, then facts, then ranked memories)
  const sections: string[] = [];
  let remaining = maxChars;

  const appendSection = (header: string, lines: string[]) => {
    if (lines.length === 0 || remaining <= header.length + 12) return;
    let buf = `${header}\n`;
    for (const line of lines) {
      const candidate = `${line}\n`;
      if (buf.length + candidate.length > remaining) {
        const room = remaining - buf.length - 4;
        if (room > 24) buf += `${line.slice(0, room)}...\n`;
        break;
      }
      buf += candidate;
    }
    sections.push(buf.trimEnd());
    remaining -= buf.length + 2;
  };

  if (episodes.length > 0) {
    appendSection(
      '## Warnings from Past Failures',
      episodes.map((ep) => {
        const fix = ep.fixSummary ? ` — Fix: ${ep.fixSummary}` : '';
        const scope = ep.scopePaths.length ? ` [${ep.scopePaths.slice(0, 2).join(', ')}]` : '';
        return `- (${ep.outcome}, ×${ep.occurrences})${scope} ${ep.errorSignature}${fix}`;
      }),
    );
  }

  if (rankedFacts.length > 0) {
    appendSection(
      '## Active Facts',
      rankedFacts.map((f) => `- ${f.subject} · ${f.predicate} = ${f.object}${f.contradictsId ? ' [CONFLICT]' : ''}`),
    );
  }

  if (topMemories.length > 0) {
    appendSection(
      '## Task-Scoped Memory Recall',
      topMemories.map(({ entry, reasons }) => {
        const tag = entry.pinned ? '[PINNED] ' : '';
        const scope = entry.scopePath ? ` (${entry.scopePath})` : '';
        const meta = reasons.length ? ` {${reasons.slice(0, 3).join(',')}}` : '';
        return `- ${tag}**${entry.title}**${scope}${meta}: ${entry.content.replace(/\s+/g, ' ').slice(0, 260)}`;
      }),
    );
  }

  const promptBlock = sections.join('\n\n').slice(0, maxChars);
  return {
    promptBlock,
    memories: topMemories,
    episodes,
    facts: rankedFacts,
    blastRadius,
    totalChars: promptBlock.length,
  };
}

/** A generic candidate for {@link rankByHybridRelevance} (beacons, notes, snippets…). */
export interface HybridRankCandidate<T> {
  item: T;
  /** Text the sparse TF-IDF cosine similarity is computed against. */
  text: string;
  /** ISO timestamp used for the same exponential recency decay as `recallForTask`. */
  timestamp?: string;
  pinned?: boolean;
}

export interface HybridRankedItem<T> {
  item: T;
  score: number;
  reasons: string[];
}

/**
 * Rank arbitrary candidates with the same hybrid scoring `recallForTask` applies to memories
 * (sparse cosine similarity × 2.5, pinned boost, recency decay). Used by consumers that hold
 * their own candidate pool (e.g. the Watercooler insight bus) and must not re-implement scoring.
 *
 * - With a non-empty query, candidates without any lexical relevance are dropped (`minScore`).
 * - With an empty query every candidate is kept and ordered by recency.
 * - Ties are broken by recency, then by input order, so results are deterministic.
 */
export function rankByHybridRelevance<T>(
  candidates: readonly HybridRankCandidate<T>[],
  query: string,
  options: { now?: Date; minScore?: number } = {},
): HybridRankedItem<T>[] {
  const nowMs = (options.now ?? new Date()).getTime();
  const queryTokens = tokenize(query);
  const minScore = options.minScore ?? 0.05;
  const ranked: Array<HybridRankedItem<T> & { recency: number; index: number }> = [];
  candidates.forEach((candidate, index) => {
    const recency = candidate.timestamp ? recencyMultiplier(candidate.timestamp, nowMs) : 0.7;
    const reasons: string[] = [];
    let score: number;
    if (queryTokens.length === 0) {
      score = recency;
      reasons.push('recency');
    } else {
      const sim = sparseCosine(queryTokens, candidate.text);
      score = 0;
      if (sim > 0) {
        score += sim * 2.5;
        reasons.push(`sim:${sim.toFixed(2)}`);
      }
      if (candidate.pinned && score > 0) {
        score += 2.0;
        reasons.push('pinned');
      }
      score *= 0.55 + 0.45 * recency;
      if (score <= minScore) return;
    }
    ranked.push({ item: candidate.item, score, reasons, recency, index });
  });
  ranked.sort((a, b) => b.score - a.score || b.recency - a.recency || a.index - b.index);
  return ranked.map(({ item, score, reasons }) => ({ item, score, reasons }));
}
