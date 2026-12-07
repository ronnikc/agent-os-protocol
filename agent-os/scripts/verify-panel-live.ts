#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 9.4.0 Verification — Live Local Panel Server HTTP Smoke Gate (AO-9E / R9-05).
 *
 * Boots `agent-os-panel-server.ts --no-relay` on an ephemeral port and probes every
 * Phase 6–9 HTTP route live to guarantee zero runtime ReferenceErrors or broken handlers.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

async function getFreePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const addr = s.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function main(): Promise<void> {
  console.log('verify-panel-live — Sprint 9.4.0 Live Local Panel HTTP Smoke Gate\n');

  const port = await getFreePort();
  const repoRoot = resolve(import.meta.dirname ?? __dirname, '../..');
  const tsxCli = join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
  const panelScript = join(repoRoot, 'agent-os/scripts/agent-os-panel-server.ts');

  const child: ChildProcess = spawn(
    process.execPath,
    [tsxCli, panelScript, '--no-relay', '--port', String(port)],
    {
      cwd: repoRoot,
      env: { ...process.env, AGENT_OS_LOBBY_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stderrBuf = '';
  child.stderr?.on('data', (d) => { stderrBuf += d.toString(); });

  try {
    const boundPort = await new Promise<number>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error(`Panel server boot timeout. stderr: ${stderrBuf}`)), 15_000);
      let outBuf = '';
      child.stdout?.on('data', (d) => {
        outBuf += d.toString();
        const match = outBuf.match(/AGENT_OS_READY:(\{[^\r\n]+\})/);
        if (match) {
          clearTimeout(timer);
          const payload = JSON.parse(match[1]) as { panelPort?: number };
          resolveReady(payload.panelPort ?? port);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`Panel server exited early (${code}). stderr: ${stderrBuf}`));
      });
    });

    const base = `http://127.0.0.1:${boundPort}`;

    await check('Panel SPA root serves HTML cleanly', async () => {
      const res = await fetch(`${base}/`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(html.includes('tab-requests'));
    });

    const getRoutes: Array<[string, string]> = [
      ['Workspace Files Explorer (/api/files)', '/api/files'],
      ['Local Apps Hub (/api/apps/local/status)', '/api/apps/local/status'],
      ['Live DAG Gantt (/api/gantt/phases)', '/api/gantt/phases'],
      ['Durable Loop v2 (/api/loop/v2/runs)', '/api/loop/v2/runs'],
      ['Zero-Python RAG KB (/api/kb/v2/documents)', '/api/kb/v2/documents'],
      ['Custom Automations (/api/automations/rules)', '/api/automations/rules'],
      ['Coordination Blackboards (/api/coordination/blackboards)', '/api/coordination/blackboards'],
      ['Coordination Leases (/api/coordination/leases)', '/api/coordination/leases'],
      ['Coordination Handoffs (/api/coordination/handoffs)', '/api/coordination/handoffs'],
      ['Unified Approvals Inbox (/api/approvals/unified)', '/api/approvals/unified'],
      ['Unified Approval Receipts (/api/approvals/unified/receipts)', '/api/approvals/unified/receipts'],
      ['Local Lobby Requests (/api/v1/agent-lobby/lobbies/local/requests)', '/api/v1/agent-lobby/lobbies/local/requests'],
    ];

    for (const [label, route] of getRoutes) {
      await check(`Live GET ${label}`, async () => {
        const res = await fetch(`${base}${route}`);
        assert.equal(res.status, 200, `${route} returned ${res.status}`);
        const json = await res.json();
        assert.ok(json && typeof json === 'object');
      });
    }

    await check('Live POST Coordination Handoff + Unified Approvals Inbox review succeeds end-to-end', async () => {
      const subRes = await fetch(`${base}/api/coordination/handoffs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: 'task-live-smoke',
          fromAgent: 'backend',
          toAgent: 'reviewer',
          summary: 'Modular panel routes ready for review',
          filesChanged: ['agent-os/scripts/panel-routes/approvals-routes.ts'],
        }),
      });
      assert.equal(subRes.status, 200);
      const subJson = (await subRes.json()) as { ok: boolean; handoff: { id: string } };
      assert.equal(subJson.ok, true);

      const decideRes = await fetch(`${base}/api/approvals/unified/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'handoff',
          sourceId: subJson.handoff.id,
          decision: 'approved',
          notes: 'Live smoke review passed',
        }),
      });
      assert.equal(decideRes.status, 200);
      const decideJson = (await decideRes.json()) as { ok: boolean; handoff: { status: string } };
      assert.equal(decideJson.ok, true);
      assert.equal(decideJson.handoff.status, 'approved');

      const receiptsRes = await fetch(`${base}/api/approvals/unified/receipts?source=handoff`);
      assert.equal(receiptsRes.status, 200);
      const receiptsJson = (await receiptsRes.json()) as { receipts: Array<{ sourceId: string; terms_digest: string }> };
      const rec = receiptsJson.receipts.find((r) => r.sourceId === subJson.handoff.id);
      assert.ok(rec && /^[a-f0-9]{64}$/.test(rec.terms_digest));
    });
  } finally {
    child.kill();
  }

  console.log(`\nverify-panel-live: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
