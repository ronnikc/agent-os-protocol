#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * verify-phase8-e2e — End-to-End Integration Gate for Phase 8 (Sprints 8.0.0–8.5.0)
 *
 * Verifies every Phase 8 pillar working together:
 *  1. Hardened Workspace Files Explorer & secret-file denylist (AO-8A / R8-01)
 *  2. Local-First Apps Hub, MCP Server Manager & Jog CI referral/scaffold/converter (AO-8B / R8-02, R8-03)
 *  3. Multi-Source Gantt Phase Discovery (live repo docs/phase-*) & DAG Wave/Conflict Engine (AO-8C)
 *  4. Native Panel UI wiring across all upgraded tabs (AO-8D)
 *  5. Unified Human-in-the-Loop Approvals Inbox across all 6 gates (AO-8E / R8-04)
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  JOG_CI_REFERRAL_URL,
  LocalMcpRegistry,
  applyLocalWorkspaceScaffold,
  buildUnifiedApprovalsInbox,
  computeTaskDagWaves,
  convertWorkflowToJogRunner,
  discoverWorkspacePhases,
  discoverWorkspaceWorkflows,
  resolveWorkspaceSafePath,
  searchWorkspaceFiles,
} from '@agent-os-protocol/protocol-core';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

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
  console.log('verify-phase8-e2e — Full Phase 8 Integrated Pipeline Verification\n');
  const tmpWs = mkdtempSync(join(tmpdir(), 'agent-os-p8-e2e-'));

  try {
    await check('1. Hardened Workspace Files Explorer blocks escapes & secrets while searching safe files (R8-01)', () => {
      mkdirSync(join(tmpWs, 'src'), { recursive: true });
      writeFileSync(join(tmpWs, 'src', 'service.ts'), 'export const appMode = "phase8-e2e";\n', 'utf8');
      writeFileSync(join(tmpWs, '.env.production'), 'API_KEY=sk-top-secret-1234567890abcdef\n', 'utf8');
      writeFileSync(join(tmpWs, 'server.key'), '-----BEGIN PRIVATE KEY-----\n', 'utf8');

      assert.equal(resolveWorkspaceSafePath(tmpWs, '../outside.txt').ok, false);
      assert.equal(resolveWorkspaceSafePath(tmpWs, '.env.production').ok, false);
      assert.equal(resolveWorkspaceSafePath(tmpWs, 'server.key').ok, false);
      assert.equal(resolveWorkspaceSafePath(tmpWs, 'src/service.ts').ok, true);

      const safeHit = searchWorkspaceFiles(tmpWs, 'phase8-e2e');
      assert.ok(safeHit.matches.some((m) => m.path === 'src/service.ts'));
      const secretHit = searchWorkspaceFiles(tmpWs, 'sk-top-secret');
      assert.equal(secretHit.matches.length, 0);
    });

    await check('2. Jog CI workflow scaffold/converter (with referral link) & Local MCP Registry security (R8-02, R8-03)', () => {
      assert.equal(JOG_CI_REFERRAL_URL, 'https://usejog.com/join/ronnikc');
      const ci = applyLocalWorkspaceScaffold(tmpWs, 'github-ci');
      assert.equal(ci.ok, true);
      const ciYaml = readFileSync(join(tmpWs, '.github', 'workflows', 'ci.yml'), 'utf8');
      const conv = convertWorkflowToJogRunner(ciYaml, 'jog-max-4vcpu');
      assert.equal(conv.changed, true);
      assert.ok(conv.updatedYaml.includes('runs-on: jog-max-4vcpu'));

      const jogScaffold = applyLocalWorkspaceScaffold(tmpWs, 'jog-ci', { runnerTier: 'jog-max' });
      assert.equal(jogScaffold.ok, true);
      assert.equal(applyLocalWorkspaceScaffold(tmpWs, 'jog-ci').filesSkipped.length, 1);

      const workflows = discoverWorkspaceWorkflows(tmpWs);
      assert.ok(workflows.some((w) => w.path === '.github/workflows/jog-ci.yml' && w.usesJog));

      const mcp = new LocalMcpRegistry();
      assert.equal(
        mcp.upsertServer({
          id: 'leak-test',
          name: 'Leak Test',
          transport: 'stdio',
          command: 'npx',
          args: ['--key', 'sk-ant-1234567890abcdef1234567890'],
          enabled: true,
        }).ok,
        false,
      );
      const ideCfg = mcp.exportIdeConfig('cursor') as { mcpServers: Record<string, unknown> };
      assert.ok(ideCfg.mcpServers['agent-os-lobby']);
    });

    await check('3. Multi-source Gantt discovers live repo docs/phase-* & computes DAG waves and scope conflicts', () => {
      const repoGantt = discoverWorkspacePhases(REPO_ROOT, [
        { id: 't1', title: 'Setup API', status: 'done', scopePaths: ['packages/a'] },
        { id: 't2', title: 'Build UI', status: 'pending', dependsOn: ['t1'], scopePaths: ['apps/panel/tabs'] },
        { id: 't3', title: 'Style UI', status: 'pending', dependsOn: ['t1'], scopePaths: ['apps/panel/tabs/apps.js'] },
      ]);
      assert.ok(repoGantt.phases.some((p) => p.id === 'phase-7'));
      assert.ok(repoGantt.phases.some((p) => p.id === 'phase-8'));
      assert.equal(repoGantt.dagSummary.totalWaves, 2);
      assert.equal(repoGantt.dagSummary.scopeConflictsCount, 1);

      const dag = computeTaskDagWaves([
        { id: 'x', title: 'X', dependsOn: ['y'] },
        { id: 'y', title: 'Y', dependsOn: ['x'] },
      ]);
      assert.equal(dag.hasCycle, true);
    });

    await check('4. Native Panel tabs wire Files, Local Apps + Jog CI, DAG Gantt, Loop v2, RAG KB, Automations & UI Assist v2', () => {
      const readTab = (f: string) => readFileSync(join(REPO_ROOT, 'agent-os-panel', 'tabs', f), 'utf8');
      assert.ok(readTab('files.js').includes('/api/files/search'));
      assert.ok(readTab('apps.js').includes('https://usejog.com/join/ronnikc'));
      assert.ok(readTab('gantt.js').includes('/api/loops/v2/runs'));
      assert.ok(readTab('tasks.js').includes('/api/coordination/dispatch'));
      assert.ok(readTab('loop.js').includes('/api/loop/v2/runs'));
      assert.ok(readTab('kb.js').includes('/api/kb/v2/query'));
      assert.ok(readTab('scheduled.js').includes('/api/automations/rules'));
      assert.ok(readTab('uiassist.js').includes('ui-assist-widget.js'));
      assert.ok(readTab('requests.js').includes('/api/approvals/unified'));
      assert.ok(readTab('messages.js').includes('Firewall sanitized'));
    });

    await check('5. Unified Approvals Inbox consolidates all 6 human gates with accurate counts', () => {
      const inbox = buildUnifiedApprovalsInbox({
        lobbyRequests: [{ request_id: 'r1', title: 'Approve PR merge', status: 'pending' }],
        loopRuns: [{ runId: 'l1', status: 'awaiting_checkpoint', pendingAction: 'commit', spec: { goal: 'Ship tests' } }],
        skillProposals: [{ id: 's1', skillSlug: 'security', status: 'pending_review', rationale: 'Harden CSRF' }],
        handoffs: [{ handoffId: 'h1', fromAgent: 'backend', toAgent: 'code-review', status: 'pending_review' }],
        sandboxDiffs: [{ taskId: 'sb1', changedFiles: ['README.md'] }],
        finopsAlerts: [{ id: 'f1', title: 'Spend > 85%', summary: '$22/$25' }],
      });
      assert.equal(inbox.totalPending, 6);
      assert.equal(inbox.countsBySource.loop, 1);
      assert.equal(inbox.countsBySource.skill, 1);
      assert.equal(inbox.countsBySource.handoff, 1);
    });
  } finally {
    rmSync(tmpWs, { recursive: true, force: true });
  }

  console.log(`\nverify-phase8-e2e: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
