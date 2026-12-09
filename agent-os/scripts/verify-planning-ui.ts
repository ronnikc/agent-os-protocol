#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 8.2.0 verification — Multi-Source Gantt Discovery, Task DAG Waves & Scope Conflicts.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeTaskDagWaves, discoverWorkspacePhases } from '@agent-os-protocol/protocol-core';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  console.log('verify-planning-ui — Phase 8 Sprint 8.2.0 Gantt DAG, wave & scope conflict checks\n');
  const root = mkdtempSync(join(tmpdir(), 'agent-os-gantt-dag-'));

  try {
    await check('computeTaskDagWaves partitions topological parallel waves, flags blocked tasks & detects scope conflicts', () => {
      const analysis = computeTaskDagWaves([
        { id: 't1', title: 'Core API', status: 'done', scopePaths: ['packages/core/src'] },
        { id: 't2', title: 'UI Panel', status: 'in_progress', dependsOn: ['t1'], scopePaths: ['apps/web/src'] },
        { id: 't3', title: 'UI Styles', status: 'pending', dependsOn: ['t1'], scopePaths: ['apps/web/src/styles.css'] },
        { id: 't4', title: 'E2E Gate', status: 'pending', dependsOn: ['t2', 't3'] },
      ]);
      assert.equal(analysis.hasCycle, false);
      assert.deepEqual(analysis.waves, [['t1'], ['t2', 't3'], ['t4']]);
      assert.equal(analysis.waveByTaskId.t4, 3);
      assert.deepEqual(analysis.blockedByTaskId.t4, ['t2', 't3']);
      assert.equal(analysis.scopeConflicts.length, 1, 'Expected wave-2 overlap between apps/web/src and apps/web/src/styles.css');
    });

    await check('computeTaskDagWaves detects circular dependency cycles cleanly', () => {
      const cyc = computeTaskDagWaves([
        { id: 'a', title: 'A', dependsOn: ['b'] },
        { id: 'b', title: 'B', dependsOn: ['a'] },
      ]);
      assert.equal(cyc.hasCycle, true);
      assert.deepEqual(cyc.cycleTaskIds.sort(), ['a', 'b']);
    });

    await check('discoverWorkspacePhases auto-discovers docs/phase-* + live tasks DAG waves', () => {
      const phaseDir = join(root, 'docs', 'phase-1');
      mkdirSync(phaseDir, { recursive: true });
      writeFileSync(join(phaseDir, 'README.md'), '# Phase 1 — Foundation\n\n**Status** — Complete\n', 'utf8');
      writeFileSync(join(phaseDir, 'sprint-1.0.0.md'), '# Sprint 1.0.0 — Core\n\n- [x] Build core\n- [x] Ship tests\n', 'utf8');

      const gantt = discoverWorkspacePhases(root, [
        { id: 'live-1', title: 'Implement API', status: 'in_progress' },
        { id: 'live-2', title: 'Write E2E', status: 'pending', dependsOn: ['live-1'] },
      ]);
      assert.equal(gantt.phases.length, 2);
      assert.equal(gantt.phases[0].id, 'live-tasks');
      assert.equal(gantt.phases[1].id, 'phase-1');
      assert.equal(gantt.phases[1].status, 'complete');
      assert.equal(gantt.dagSummary.totalWaves, 2);
      assert.equal(gantt.dagSummary.blockedCount, 1);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`\nverify-planning-ui: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
