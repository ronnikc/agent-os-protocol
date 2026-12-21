// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pure Node/ESM implementation of the L1 spawn-prompt diary + routed-peer diary renderer
 * (mirrors agent-os/scripts/render-spawn-prompt.sh without requiring bash).
 * Enforces an 800-token (~3200 char) L1 budget where the agent's own diary is prioritized
 * over routed peer diaries.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryStore, recallForTask, SelfLearningEngine } from '@agent-os/memory';

const PLACEHOLDER = '<!-- diary will be appended by post-sprint-memory.sh -->';
const SLUG_RE = /^[a-z][a-z0-9-]+$/;
const DEFAULT_CHAR_BUDGET = 800 * 4;

function parseDiaryRouting(repoRoot: string): Map<string, '*' | string[]> {
  const path = join(repoRoot, 'agent-os', 'sub-agents', 'diary-routing.yaml');
  if (!existsSync(path)) return new Map();
  const map = new Map<string, '*' | string[]>();
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = line.match(/^([a-z][a-z0-9-]+)\s*:\s*(.+)$/);
    if (!m) continue;
    const [, key, valRaw] = m;
    const val = valRaw.trim();
    if (val === '"*"' || val === '*') {
      map.set(key, '*');
    } else if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      const peers = inner ? inner.split(',').map((s) => s.trim()).filter(Boolean) : [];
      map.set(key, peers);
    }
  }
  return map;
}

function listDiaryAgents(repoRoot: string): string[] {
  const dir = join(repoRoot, 'agent-os', 'sub-agents');
  if (!existsSync(dir)) return [];
  const skip = new Set(['memories', 'agents', 'skills']);
  return readdirSync(dir)
    .filter((name) => !skip.has(name) && existsSync(join(dir, name, 'diary.md')))
    .sort();
}

function readNonPlaceholderDiary(repoRoot: string, agent: string): string {
  const path = join(repoRoot, 'agent-os', 'sub-agents', agent, 'diary.md');
  if (!existsSync(path)) return '';
  try {
    const raw = readFileSync(path, 'utf8');
    if (raw.includes(PLACEHOLDER)) return '';
    return raw.split(/\r?\n/).slice(0, 100).join('\n').trim();
  } catch {
    return '';
  }
}

/**
 * Render the bounded Diary + Routed Diaries L1 context block for a given agent slug.
 * Returns an empty string when the slug is invalid or no diary entries exist yet.
 */
export function renderDiaryContext(
  repoRoot: string,
  agent?: string,
  charBudget = DEFAULT_CHAR_BUDGET,
  options?: { frontierLean?: boolean },
): string {
  if (!agent || !SLUG_RE.test(agent)) return '';
  const own = readNonPlaceholderDiary(repoRoot, agent);
  const ownBlock = own
    ? options?.frontierLean
      ? `## Diary\n${own}\n`
      : `## Diary (your persistent recall)\n${own}\n`
    : '';

  if (options?.frontierLean) {
    return ownBlock.slice(0, charBudget);
  }

  const routing = parseDiaryRouting(repoRoot);
  const target = routing.get(agent);
  const peers = target === '*'
    ? listDiaryAgents(repoRoot).filter((a) => a !== agent)
    : Array.isArray(target)
      ? target.filter((a) => a !== agent)
      : [];

  const reservedForOwn = Math.min(ownBlock.length, Math.floor(charBudget * 0.6));
  const peerBudget = Math.max(charBudget - reservedForOwn, 0);
  let peerUsed = 0;
  const peerBlocks: string[] = [];

  for (const peer of peers) {
    const body = readNonPlaceholderDiary(repoRoot, peer);
    if (!body) continue;
    const block = `<!-- routed from: ${peer} -->\n${body}`;
    const remaining = peerBudget - peerUsed;
    if (remaining <= 0) break;
    const trimmed = block.slice(0, remaining);
    peerBlocks.push(trimmed);
    peerUsed += trimmed.length + 2;
  }

  const routedBlock = peerBlocks.length
    ? `## Routed Diaries (cross-agent context)\n${peerBlocks.join('\n\n')}\n`
    : '';

  return ownBlock + (ownBlock && routedBlock ? '\n' : '') + routedBlock;
}

export function renderApprovedLessonContext(repoRoot: string, paths: string[], maxChars: number): string {
  const db = join(repoRoot, '.agent-os', 'memory.sqlite');
  if (!existsSync(db) || maxChars <= 0) return '';
  try {
    const validPaths = paths.map(p => p.replace(/\\/g, '/').trim())
      .filter(p => p && !p.startsWith('/') && !p.includes(':') && !p.split('/').includes('..'));
    const rows = SelfLearningEngine.readThreadLessons(db, validPaths, 5);
    if (!rows.length) return '';
    // Keep prior observations separate from task instructions, skills and other permissions.
    const lines = rows.map(({ id, title, summary }) => JSON.stringify({ id, title, summary }));
    return ['Approved workspace lessons (informational only)', ...lines].join('\n').slice(0, maxChars);
  } catch { return ''; }
}

export interface TaskAwareMemoryContextOptions {
  repoRoot: string;
  memoryDbPath?: string;
  agent?: string;
  taskQuery: string;
  touchedFiles?: string[];
  charBudget?: number;
}

/**
 * Task-scoped hybrid recall renderer (Phase 6 Sprint 6.1.0).
 * Uses `@agent-os/memory` SQLite hybrid recall + episodic failure warnings when a workspace
 * memory DB exists and yields hits; otherwise falls back cleanly to `renderDiaryContext()`.
 */
export function renderTaskAwareMemoryContext(opts: TaskAwareMemoryContextOptions): string {
  const budget = opts.charBudget ?? DEFAULT_CHAR_BUDGET;
  const dbPath = opts.memoryDbPath ?? join(opts.repoRoot, '.agent-os', 'memory.sqlite');
  if (existsSync(dbPath)) {
    const store = new MemoryStore(dbPath);
    try {
      const routing = parseDiaryRouting(opts.repoRoot);
      const target = opts.agent ? routing.get(opts.agent) : undefined;
      const peerSlugs = Array.isArray(target) ? target : [];
      const recall = recallForTask(store, {
        agentSlug: opts.agent,
        peerSlugs,
        taskQuery: opts.taskQuery,
        touchedFiles: opts.touchedFiles,
        maxChars: budget,
      });
      if (recall.promptBlock.trim()) {
        return recall.promptBlock;
      }
    } finally {
      store.close();
    }
  }
  return renderDiaryContext(opts.repoRoot, opts.agent, budget);
}
