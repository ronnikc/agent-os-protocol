#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 6.0.0 verification — Pure-Node Living Memory & Knowledge Graph (`@agent-os/memory`).
 *
 * Verifies SQLite WAL + FTS5 search, mandatory secret redaction, pin/forget semantics,
 * temporal facts + automatic contradiction detection/resolution, JSONL round-trip,
 * episodic failure deduplication, and zero-bash/zero-jq dependency graph + blast radius.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDependencyGraph, computeBlastRadius, MemoryStore, recallForTask } from '@agent-os/memory';
import { renderTaskAwareMemoryContext } from '../../packages/relay/src/spawn-prompt-context.js';

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failures.push(name);
  }
}

async function main() {
  console.log('verify-memory-v3 — Phase 6 Sprint 6.0.0 @agent-os/memory checks\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-s600-'));
  const dbPath = join(scratch, '.agent-os', 'memory.sqlite');
  let store: MemoryStore | null = null;

  try {
    store = new MemoryStore(dbPath);

    await check('MemoryStore persists entries in SQLite WAL + FTS5 search and redacts secrets', () => {
      const secret = 'sk-proj-superSecretMemoryLeak1234567890abcdef';
      const m1 = store!.addMemory({
        kind: 'note',
        agentSlug: 'backend',
        scopePath: 'packages/lobby-server/src/coordinator.ts',
        title: 'Floor control invariant',
        content: `Never allow non-boss broadcasts. Avoid leaking ${secret} in logs.`,
        pinned: true,
      });
      assert.equal(m1.content.includes(secret), false, 'secret must be redacted before persisting');

      store!.addMemory({
        kind: 'diary',
        agentSlug: 'frontend',
        scopePath: 'agent-os-panel/tabs/loop.js',
        title: 'Loop UI checkpoint badge',
        content: 'Display pending checkpoint action clearly before approval.',
      });

      const hits = store!.searchMemories('broadcasts floor control');
      assert.ok(hits.length >= 1, 'FTS5 search must return floor control memory');
      assert.equal(hits[0].id, m1.id);
      assert.equal(hits[0].pinned, true);
    });

    await check('Pin and forget controls exclude forgotten memories from search & listing', () => {
      const m = store!.addMemory({
        title: 'Temporary debug scratchpad',
        content: 'Ephemeral diagnostic clue alpha-99',
        agentSlug: 'test',
      });
      assert.equal(store!.searchMemories('alpha-99').length, 1);

      store!.forgetMemory(m.id, true);
      assert.equal(store!.searchMemories('alpha-99').length, 0, 'forgotten memory must not appear in search');
      assert.equal(store!.listMemories().some((e) => e.id === m.id), false);

      store!.forgetMemory(m.id, false);
      store!.pinMemory(m.id, true);
      assert.equal(store!.getMemory(m.id)?.pinned, true);
    });

    await check('Temporal facts detect active contradictions and resolve them cleanly', () => {
      const f1 = store!.appendFact({
        subject: 'desktop-app',
        predicate: 'shell_framework',
        object: 'electron',
        validFrom: '2026-01-01',
        sprint: '5.0.0',
      });
      assert.equal(f1.contradictions.length, 0);

      const f2 = store!.appendFact({
        subject: 'desktop-app',
        predicate: 'shell_framework',
        object: 'tauri-v2',
        validFrom: '2026-12-05',
        sprint: '5.2.0',
      });
      assert.equal(f2.contradictions.length, 1, 'conflicting active fact must be detected');
      assert.equal(f2.fact.contradictsId, f1.fact.id);

      const conflicts = store!.listContradictions();
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0].existing.object, 'electron');
      assert.equal(conflicts[0].conflicting.object, 'tauri-v2');

      const resolved = store!.resolveContradiction(f2.fact.id, f1.fact.id, '2026-12-04');
      assert.equal(resolved, true);
      assert.equal(store!.listContradictions().length, 0);

      // Historical query on 2026-06-01 still sees electron, active query sees tauri-v2 only
      const historic = store!.queryFacts({ subject: 'desktop-app', asOf: '2026-06-01' });
      assert.equal(historic.length, 1);
      assert.equal(historic[0].object, 'electron');

      const active = store!.queryFacts({ subject: 'desktop-app', activeOnly: true });
      assert.equal(active.length, 1);
      assert.equal(active[0].object, 'tauri-v2');
    });

    await check('Temporal facts round-trip cleanly with facts.jsonl', () => {
      const jsonlPath = join(scratch, 'facts-export.jsonl');
      const count = store!.exportFactsJsonl(jsonlPath);
      assert.ok(count >= 2);

      const store2 = new MemoryStore(':memory:');
      try {
        const res = store2.importFactsJsonl(jsonlPath);
        assert.equal(res.imported, count);
        assert.equal(store2.queryFacts({ subject: 'desktop-app', activeOnly: true })[0].object, 'tauri-v2');
      } finally {
        store2.close();
      }
    });

    await check('Failure episodes deduplicate, increment occurrences, and match touched file scopes', () => {
      const ep1 = store!.recordFailureEpisode({
        agentSlug: 'backend',
        taskId: 'task-101',
        scopePaths: ['packages/local-sandbox/src/snapshot-workspace.ts'],
        errorSignature: 'assertInsideRoot accepted leading slash /etc/passwd',
        rootCause: 'leading slashes were stripped instead of rejected',
        fixSummary: 'reject normalized.startsWith("/") and Windows drive prefixes',
        outcome: 'resolved',
      });
      assert.equal(ep1.occurrences, 1);

      const ep2 = store!.recordFailureEpisode({
        agentSlug: 'backend',
        taskId: 'task-102',
        scopePaths: ['packages/local-sandbox/src/snapshot-workspace.ts'],
        errorSignature: 'assertInsideRoot accepted leading slash /etc/passwd',
        outcome: 'resolved',
      });
      assert.equal(ep2.id, ep1.id);
      assert.equal(ep2.occurrences, 2);

      const matches = store!.findFailureEpisodes({
        scopePaths: ['packages/local-sandbox/src/snapshot-workspace.ts'],
      });
      assert.equal(matches.length, 1);
      assert.ok(matches[0].fixSummary.includes('startsWith'));
    });

    await check('Pure-Node dependency graph builds without bash/jq and computes 2-hop blast radius', () => {
      const fakeRepo = join(scratch, 'fake-repo');
      mkdirSync(join(fakeRepo, 'src', 'core'), { recursive: true });
      mkdirSync(join(fakeRepo, 'src', 'api'), { recursive: true });
      mkdirSync(join(fakeRepo, 'src', 'ui'), { recursive: true });
      mkdirSync(join(fakeRepo, 'docs'), { recursive: true });

      writeFileSync(join(fakeRepo, 'src', 'core', 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
      writeFileSync(join(fakeRepo, 'src', 'api', 'calc.ts'), "import { add } from '../core/math.js';\nexport const run = () => add(1, 2);\n");
      writeFileSync(join(fakeRepo, 'src', 'ui', 'view.ts'), "import { run } from '../api/calc.js';\nexport const render = () => run();\n");
      writeFileSync(join(fakeRepo, 'docs', 'guide.md'), 'See [calc](../src/api/calc.ts) for details.\n');

      const graphPath = join(fakeRepo, 'agent-os', 'graph.json');
      const snap = buildDependencyGraph(fakeRepo, { writeJsonPath: graphPath });
      assert.ok(existsSync(graphPath), 'graph.json must be written');
      assert.equal(snap.nodeCount, 4);
      assert.ok(snap.edgeCount >= 3, `expected >=3 edges, got ${snap.edgeCount}`);

      const parsed = JSON.parse(readFileSync(graphPath, 'utf8')) as { edgeCount: number };
      assert.equal(parsed.edgeCount, snap.edgeCount);

      store!.replaceGraphEdges(snap.edges);
      const radius = store!.computeBlastRadius(['src/core/math.ts'], 2);
      const impactedFiles = radius.impacted.map((i) => i.file);
      assert.ok(impactedFiles.includes('src/api/calc.ts'), '1-hop dependent missing');
      assert.ok(impactedFiles.includes('src/ui/view.ts'), '2-hop dependent missing');
      assert.ok(impactedFiles.includes('docs/guide.md'), '2-hop doc reference missing');

      const pureRadius = computeBlastRadius(snap.edges, ['src/core/math.ts'], 1);
      assert.deepEqual(pureRadius.impacted.map((i) => i.file), ['src/api/calc.ts']);

      const stats = store!.getStats();
      assert.ok(stats.memories >= 2 && stats.facts >= 2 && stats.episodes >= 1 && stats.graphEdges >= 3);
    });

    await check('Task-scoped hybrid recall outranks unrelated entries, surfaces failure warnings, and obeys maxChars', () => {
      store!.addMemory({
        agentSlug: 'backend',
        scopePath: 'src/api/calc.ts',
        title: 'Calc API input validation',
        content: 'Always validate numeric bounds in calc API before forwarding to math core.',
        confidence: 0.95,
      });
      store!.addMemory({
        agentSlug: 'seo',
        scopePath: 'docs/marketing/landing.md',
        title: 'Hero headline spacing',
        content: 'Keep landing page H1 under 60 characters for SEO readability.',
        confidence: 0.9,
      });
      store!.recordFailureEpisode({
        agentSlug: 'backend',
        scopePaths: ['src/core/math.ts'],
        errorSignature: 'Division by zero in math core add/div helper',
        fixSummary: 'Guard denominator === 0 before dividing',
        outcome: 'resolved',
      });

      const recall = recallForTask(store!, {
        agentSlug: 'backend',
        taskQuery: 'fix calc API numeric validation bug',
        touchedFiles: ['src/core/math.ts'],
        maxChars: 900,
      });
      assert.ok(recall.totalChars <= 900, `recall exceeded maxChars: ${recall.totalChars}`);
      assert.ok(recall.promptBlock.includes('## Warnings from Past Failures'), 'missing failure warning section');
      assert.ok(recall.promptBlock.includes('Guard denominator === 0'), 'missing episodic fix hint');
      assert.ok(recall.memories.length >= 1);
      // Calc API memory (blast radius + query match) must outrank unrelated SEO memory
      const calcIdx = recall.memories.findIndex((m) => m.entry.scopePath === 'src/api/calc.ts');
      const seoIdx = recall.memories.findIndex((m) => m.entry.scopePath === 'docs/marketing/landing.md');
      assert.ok(calcIdx >= 0, 'calc API memory must be recalled');
      assert.ok(seoIdx === -1 || calcIdx < seoIdx, 'task-relevant blast-radius memory must outrank unrelated SEO note');
    });

    await check('renderTaskAwareMemoryContext uses SQLite hybrid recall when DB exists and falls back cleanly', () => {
      const ctx = renderTaskAwareMemoryContext({
        repoRoot: scratch,
        memoryDbPath: dbPath,
        agent: 'backend',
        taskQuery: 'calc API validation',
        touchedFiles: ['src/core/math.ts'],
        charBudget: 1200,
      });
      assert.ok(ctx.includes('Warnings from Past Failures'), 'spawn context should include SQLite failure warnings');
      assert.ok(ctx.includes('Calc API input validation'), 'spawn context should include hybrid memory recall');
      assert.ok(ctx.length <= 1200);

      // Missing DB falls back cleanly without throwing
      const fallback = renderTaskAwareMemoryContext({
        repoRoot: scratch,
        memoryDbPath: join(scratch, 'does-not-exist.sqlite'),
        agent: 'backend',
        taskQuery: 'anything',
      });
      assert.equal(typeof fallback, 'string');
    });
  } finally {
    store?.close();
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best-effort cleanup */
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-memory-v3: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
