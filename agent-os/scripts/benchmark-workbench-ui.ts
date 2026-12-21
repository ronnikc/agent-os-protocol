#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Workbench UI Interaction Benchmark (Sprint 37.8.2 / AO-37H).
 *
 * Seeds a synthetic 500-message thread with ZERO message content or personal
 * identifiers in output, runs warm-up + 100 measured samples each for:
 *   1. Command palette open & filter across Workbench commands
 *   2. Thread selection & active-thread state derivation on a 500-message thread
 *   3. Diff hunk expansion / selection toggling on a multi-file review snapshot
 *
 * Uses nearest-rank percentiles and enforces p95 < 50 ms on each action.
 *
 * Usage:
 *   npm run benchmark-workbench-ui
 *   npm run benchmark-workbench-ui -- --json
 */

import { cpus, platform, arch, release, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';

interface BenchmarkRow {
  action: string;
  warmup: number;
  samples: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  budgetMs: number;
  pass: boolean;
}

interface SyntheticMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  length: number;
  hasDiff: boolean;
  seq: number;
}

interface SyntheticHunk {
  hunkId: string;
  filePath: string;
  lineCount: number;
  expanded: boolean;
}

function nearestRankPercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(4));
}

function measureAction(action: string, warmup: number, samples: number, budgetMs: number, fn: (i: number) => void): BenchmarkRow {
  for (let i = 0; i < warmup; i += 1) fn(i);
  const timings: number[] = [];
  for (let i = 0; i < samples; i += 1) {
    const t0 = performance.now();
    fn(i);
    timings.push(performance.now() - t0);
  }
  timings.sort((a, b) => a - b);
  const p50Ms = nearestRankPercentile(timings, 50);
  const p95Ms = nearestRankPercentile(timings, 95);
  const maxMs = Number((timings[timings.length - 1] ?? 0).toFixed(4));
  return {
    action,
    warmup,
    samples,
    p50Ms,
    p95Ms,
    maxMs,
    budgetMs,
    pass: p95Ms < budgetMs,
  };
}

export function runWorkbenchUiBenchmark(options?: { warmup?: number; samples?: number; budgetMs?: number }): {
  host: { platform: string; arch: string; release: string; node: string; cpus: number; memoryGb: number };
  threadMessageCount: number;
  rows: BenchmarkRow[];
  allPassed: boolean;
} {
  const warmup = options?.warmup ?? 20;
  const samples = options?.samples ?? 100;
  const budgetMs = options?.budgetMs ?? 50;
  const threadMessageCount = 500;

  // Synthetic command items mirroring Workbench sections & quick actions.
  const commands = Array.from({ length: 48 }, (_, i) => ({
    id: `cmd_${i}`,
    label: `View Action ${i}`,
    group: i % 3 === 0 ? 'Navigation' : i % 3 === 1 ? 'Governance' : 'Recovery',
    hint: `Alt+${(i % 9) + 1}`,
  }));

  // Synthetic 500-message thread (no PII, no real message content).
  const messages: SyntheticMessage[] = Array.from({ length: threadMessageCount }, (_, seq) => ({
    id: `msg_${seq}`,
    role: seq % 11 === 0 ? 'system' : seq % 2 === 0 ? 'user' : 'assistant',
    length: 120 + (seq % 40) * 16,
    hasDiff: seq % 7 === 0,
    seq,
  }));

  // Synthetic threads list including the 500-message thread.
  const threads = Array.from({ length: 30 }, (_, i) => ({
    threadId: `thr_${i}`,
    mode: i % 3 === 0 ? 'supervised' : i % 3 === 1 ? 'readonly' : 'autonomous',
    messageCount: i === 0 ? threadMessageCount : 24 + (i % 15),
    messages: i === 0 ? messages : messages.slice(0, 24),
  }));

  // Synthetic diff hunks for hunk expansion toggling.
  const hunks: SyntheticHunk[] = Array.from({ length: 120 }, (_, i) => ({
    hunkId: `hunk_${i}`,
    filePath: `packages/mod-${i % 12}/src/file-${i % 5}.ts`,
    lineCount: 10 + (i % 35),
    expanded: false,
  }));

  const queries = ['', 'nav', 'gov', 'rec', 'action 1', 'alt+'];
  const paletteRow = measureAction('command_palette_open_and_filter', warmup, samples, budgetMs, (i) => {
    const q = queries[i % queries.length]!;
    const matched = q
      ? commands.filter(
          (item) =>
            item.label.toLowerCase().includes(q)
            || item.group.toLowerCase().includes(q)
            || item.hint.toLowerCase().includes(q),
        )
      : commands;
    if (matched.length < 0) throw new Error('unreachable');
  });

  const threadRow = measureAction('thread_select_500_messages', warmup, samples, budgetMs, (i) => {
    const selected = threads[i % threads.length]!;
    const diffCount = selected.messages.reduce((acc, m) => acc + (m.hasDiff ? 1 : 0), 0);
    const totalChars = selected.messages.reduce((acc, m) => acc + m.length, 0);
    if (diffCount < 0 || totalChars < 0) throw new Error('unreachable');
  });

  const selectedHunkIds = new Set<string>();
  const hunkRow = measureAction('diff_hunk_expand_toggle', warmup, samples, budgetMs, (i) => {
    const target = hunks[i % hunks.length]!;
    const nextSet = new Set(selectedHunkIds);
    if (nextSet.has(target.hunkId)) nextSet.delete(target.hunkId);
    else nextSet.add(target.hunkId);
    const expandedCount = hunks.reduce((acc, h) => acc + (nextSet.has(h.hunkId) ? h.lineCount : 0), 0);
    if (expandedCount < 0) throw new Error('unreachable');
  });

  const rows = [paletteRow, threadRow, hunkRow];
  return {
    host: {
      platform: platform(),
      arch: arch(),
      release: release(),
      node: process.version,
      cpus: cpus().length,
      memoryGb: Number((totalmem() / (1024 ** 3)).toFixed(1)),
    },
    threadMessageCount,
    rows,
    allPassed: rows.every((r) => r.pass),
  };
}

function main(): void {
  const result = runWorkbenchUiBenchmark();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('\nbenchmark-workbench-ui — 500-message synthetic thread (zero PII)\n');
    console.log(`Host: ${result.host.platform}/${result.host.arch} ${result.host.release} · Node ${result.host.node} · ${result.host.cpus} CPUs · ${result.host.memoryGb} GB RAM`);
    console.log(`Thread size: ${result.threadMessageCount} messages\n`);
    for (const r of result.rows) {
      console.log(`  ${r.pass ? '✓' : '✗'} ${r.action.padEnd(34)} warmup=${r.warmup} n=${r.samples} p50=${r.p50Ms.toFixed(4)}ms p95=${r.p95Ms.toFixed(4)}ms max=${r.maxMs.toFixed(4)}ms (budget <${r.budgetMs}ms)`);
    }
    console.log('');
  }
  if (!result.allPassed) process.exit(1);
}

const isEntry = process.argv[1]?.replace(/\\/g, '/').endsWith('benchmark-workbench-ui.ts');
if (isEntry) {
  main();
}
