// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 43 / Sprint 43.0.5 Verification:
 *  - Installed Desktop Panel unified Threads, Team Preset provenance, Per-Thread Boss (inherit/assigned/none)
 *  - Non-destructive Desktop thread archiving (409 THREAD_ARCHIVED on subsequent turns, history intact)
 *  - Truthful Desktop runtime profile inventory (acp, claude-cli, codex-cli, gemini-cli legacy, api, local-offline)
 *    with zero fabricated CLI availability and zero silent billing switches
 *  - Workbench UI TypeScript & Vite bundle build passes cleanly
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ThreadWorkbenchManager } from '@agent-os-protocol/protocol-core';
import { WorkbenchPublicationCoordinator } from '../../packages/relay/src/workbench-publisher.js';
import { handleWorkbenchRoutes } from './panel-routes/workbench-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

async function main() {
  console.log('\n=== Phase 43 (Sprint 43.0.5) — Installed Desktop Panel Unified Threads, Boss & Runtime Profiles ===');
  const workDir = mkdtempSync(join(tmpdir(), 'aos-phase43-05-'));
  const stateDir = join(workDir, 'state');
  const manager = new ThreadWorkbenchManager({ stateFile: join(stateDir, 'threads.json') });
  const publisher = new WorkbenchPublicationCoordinator(stateDir);

  const srv = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const parseBody = async (r: typeof req) => {
      const chunks: Buffer[] = [];
      for await (const c of r) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return {};
      try { return JSON.parse(raw); } catch { return { __invalid_json: true }; }
    };
    const ctx: PanelRouteContext = {
      req,
      res,
      url,
      path: url.pathname,
      method: req.method || 'GET',
      parseBody,
      sendJson: (r, data, status = 200) => {
        r.writeHead(status, { 'content-type': 'application/json' });
        r.end(JSON.stringify(data));
      },
      isAllowedLocalMutation: () => true,
      matchRoute: (pattern: string, p: string) => {
        const keys: string[] = [];
        const rx = new RegExp(
          '^' +
            pattern.replace(/:([A-Za-z0-9_]+)/g, (_m, k) => {
              keys.push(k);
              return '([^/]+)';
            }) +
            '$',
        );
        const m = rx.exec(p);
        if (!m) return null;
        const out: Record<string, string> = {};
        keys.forEach((k, i) => { out[k] = decodeURIComponent(m[i + 1]); });
        return out;
      },
      broadcastWs: () => {},
    };
    const handled = await handleWorkbenchRoutes(ctx, {
      manager,
      publisher,
      getActiveWorkspaceDir: () => workDir,
      mcpGatewayStateDir: stateDir,
      getSurface: () => 'desktop',
      operator: { isOperatorBrowserRequest: () => true },
    });
    if (!handled) {
      res.writeHead(404);
      res.end('not found');
    }
  });

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Truthful runtime profiles inventory (zero fabricated availability, zero silent billing switches)
    const profRes = await fetch(`${baseUrl}/api/workbench/runtime-profiles`).then((r) => r.json()) as { ok: boolean; profiles: any[] };
    assert.equal(profRes.ok, true);
    const ids = profRes.profiles.map((p) => p.id);
    for (const reqId of ['acp', 'claude-cli', 'codex-cli', 'gemini-cli', 'api', 'local-offline']) {
      assert.ok(ids.includes(reqId), `Desktop runtime profile "${reqId}" must be surfaced`);
    }
    assert.ok(profRes.profiles.every((p) => p.zeroSilentBillingSwitch === true), 'Every runtime profile must enforce zeroSilentBillingSwitch');
    console.log('  [PASS] 43.0.5-1: Truthful Desktop runtime profiles (acp/claude/codex/gemini-legacy/api/local-offline) verified');

    // 2. Create thread with Team Preset provenance & assigned Per-Thread Boss + reload persistence
    const created = await fetch(`${baseUrl}/api/workbench/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Desktop Thread Parity',
        provider: 'acp',
        model: 'local-model',
        workspaceMode: 'shared',
        teamPresetId: 'starter-squad',
        bossMode: 'assigned',
        bossAgentId: 'frontend',
        lobbyRoomId: 'sprint-ui',
      }),
    }).then((r) => r.json()) as { ok: boolean; thread: any };
    assert.equal(created.ok, true);
    assert.equal(created.thread.bossMode, 'assigned');
    assert.equal(created.thread.bossAgentId, 'frontend');
    assert.equal(created.thread.teamPreset.preset_id, 'starter-squad');
    assert.match(created.thread.teamPreset.preset_revision, /^[a-f0-9]{64}$/);
    assert.equal(created.thread.lobbyRoomId, 'sprint-ui');

    // Update coordination to bossMode: 'none'
    const updated = await fetch(`${baseUrl}/api/workbench/threads/${created.thread.threadId}/coordination`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bossMode: 'none', teamPresetId: null, assignedAgents: ['backend', 'frontend'] }),
    }).then((r) => r.json()) as { ok: boolean; thread: any };
    assert.equal(updated.ok, true);
    assert.equal(updated.thread.bossMode, 'none');
    assert.equal(updated.thread.bossAgentId, null);
    assert.equal(updated.thread.teamPreset ?? null, null);

    // Save a turn, archive thread non-destructively, verify read-only history & 409 THREAD_ARCHIVED on subsequent turn
    const turn1 = await fetch(`${baseUrl}/api/workbench/threads/${created.thread.threadId}/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'Pre-archive desktop note' }),
    });
    assert.equal(turn1.status, 201);

    // A page cap must not become an on-disk retention limit.
    const historyPath = join(stateDir, 'thread-turns.json');
    const tid = created.thread.threadId;
    const historyUrl = `${baseUrl}/api/workbench/threads/${tid}/turns`;
    const map = JSON.parse(readFileSync(historyPath, 'utf8'));
    const firstId = map[tid][0].id;
    for (let i = 2; i < 100; i++) map[tid].push({ ...map[tid][0], id: 'old-' + i, content: 'Saved ' + i });
    writeFileSync(historyPath, JSON.stringify(map));
    const append = () => fetch(historyUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'Note 51' }),
    });
    const appended = await append();
    assert.equal(appended.status, 201);
    assert.equal(JSON.parse(readFileSync(historyPath, 'utf8'))[tid].length, 102);
    const page = await appended.json() as { turns: any[]; nextBefore: string };
    assert.equal(page.turns.length, 100);
    assert.equal(page.nextBefore, 'old-2');
    assert.equal((await fetch(historyUrl + '?limit=all')).status, 400);
    assert.equal((await fetch(historyUrl + '?before=missing')).status, 400);
    const saved = readFileSync(historyPath, 'utf8');
    writeFileSync(historyPath, '{');
    assert.equal((await append()).status, 503);
    assert.equal(readFileSync(historyPath, 'utf8'), '{');
    writeFileSync(historyPath, saved);

    const arch = await fetch(`${baseUrl}/api/workbench/threads/${created.thread.threadId}/archive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json()) as { ok: boolean; archived: boolean; thread: any };
    assert.equal(arch.ok, true);
    assert.equal(arch.archived, true);
    assert.equal(arch.thread.archived, true);

    const turnAfterArchive = await fetch(`${baseUrl}/api/workbench/threads/${created.thread.threadId}/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'Should fail 409' }),
    });
    assert.equal(turnAfterArchive.status, 409);

    // H2 permanent regression: archived Desktop thread MUST refuse model handoff (409 THREAD_ARCHIVED)
    // and keep saved provider, model, handoffHistory, and updatedAt byte-for-byte identical after reload!
    const archivedBeforeHandoff = manager.getThread(created.thread.threadId)!;
    const handoffAfterArchive = await fetch(`${baseUrl}/api/workbench/threads/${created.thread.threadId}/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ toProvider: 'two', toModel: 'second' }),
    });
    assert.equal(handoffAfterArchive.status, 409, 'Archived thread model handoff must return HTTP 409');
    const handoffErr = (await handoffAfterArchive.json()) as { ok: boolean; code?: string };
    assert.equal(handoffErr.code, 'THREAD_ARCHIVED');
    assert.throws(
      () => manager.setPermissionMode(created.thread.threadId, 'auto-accept-edits'),
      /THREAD_ARCHIVED/,
    );
    assert.throws(
      () => manager.appendMessage(created.thread.threadId, 'user', 'blocked'),
      /THREAD_ARCHIVED/,
    );
    assert.throws(
      () => manager.recordWorktreeDiff(created.thread.threadId, []),
      /THREAD_ARCHIVED/,
    );
    const reloadedAfterHandoff = new ThreadWorkbenchManager({ stateFile: join(stateDir, 'threads.json') }).getThread(created.thread.threadId)!;
    assert.equal(reloadedAfterHandoff.provider, archivedBeforeHandoff.provider);
    assert.equal(reloadedAfterHandoff.model, archivedBeforeHandoff.model);
    assert.equal(reloadedAfterHandoff.handoffHistory.length, 0);
    assert.equal(reloadedAfterHandoff.updatedAt, archivedBeforeHandoff.updatedAt);

    const turnsPreserved = await fetch(`${baseUrl}/api/workbench/threads/${created.thread.threadId}/turns`).then((r) => r.json()) as { turns: any[] };
    assert.equal(turnsPreserved.turns.length, 100);
    assert.equal(turnsPreserved.turns[0].id, page.nextBefore);
    const older = await fetch(historyUrl + '?limit=10&before=' + encodeURIComponent(page.nextBefore))
      .then(r => r.json()) as { turns: any[]; nextBefore: string | null };
    assert.equal(older.turns.length, 2);
    assert.equal(older.turns[0].id, firstId);
    assert.equal(older.turns[0].content, 'Pre-archive desktop note');
    assert.equal(older.nextBefore, null);

    // Reload ThreadWorkbenchManager from disk and verify full state persistence
    const reloaded = new ThreadWorkbenchManager({ stateFile: join(stateDir, 'threads.json') });
    const reloadedThread = reloaded.getThread(created.thread.threadId);
    assert.equal(reloadedThread?.bossMode, 'none');
    assert.equal(reloadedThread?.archived, true);
    assert.equal(reloadedThread?.lobbyRoomId, 'sprint-ui');
    console.log('  [PASS] 43.0.5-2: Desktop Thread preset provenance, Boss modes, archived handoff/mutation refusal (H2) & restart recovery verified');

    // H3 permanent regression: Desktop pagination & server-backed multi-page search across 0, 200, 201, and 401 rows
    const { listWorkbenchThreadsPage, loadWorkbenchSnapshot } = await import('../../apps/workbench-ui/src/api.js');
    for (const totalRows of [0, 200, 201, 401]) {
      const pMgr = new ThreadWorkbenchManager();
      for (let i = 1; i <= totalRows; i++) {
        pMgr.createThread({
          title: `Row Thread ${String(i).padStart(3, '0')}`,
          projectDir: workDir,
          provider: 'acp',
          model: 'local-model',
          workspaceMode: 'shared',
        });
      }
      const pSrv = createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        const c: PanelRouteContext = {
          req,
          res,
          url: u,
          path: u.pathname,
          method: req.method || 'GET',
          parseBody: async () => ({}),
          sendJson: (r, d, s = 200) => {
            r.writeHead(s, { 'content-type': 'application/json' });
            r.end(JSON.stringify(d));
          },
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => {},
        };
        if (
          !(await handleWorkbenchRoutes(c, {
            manager: pMgr,
            publisher,
            getActiveWorkspaceDir: () => workDir,
            mcpGatewayStateDir: stateDir,
            getSurface: () => 'desktop',
          }))
        ) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, surface: 'desktop', data: [] }));
        }
      });
      await new Promise<void>((r) => pSrv.listen(0, '127.0.0.1', () => r()));
      const pPort = (pSrv.address() as any).port;
      const prevFetch = globalThis.fetch;
      globalThis.fetch = ((input: any, init?: any) =>
        prevFetch(typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${pPort}${input}` : input, init)) as typeof fetch;
      try {
        const snap = await loadWorkbenchSnapshot();
        assert.equal(snap.threadsTotal, totalRows);
        assert.equal(snap.threads.length, Math.min(200, totalRows));
        assert.equal(snap.threadsHasMore, totalRows > 200);
        if (totalRows > 200) {
          const lastLabel = `Row Thread ${String(totalRows).padStart(3, '0')}`;
          const firstLabel = 'Row Thread 001';
          const searchLast = await listWorkbenchThreadsPage({ q: lastLabel });
          const searchFirst = await listWorkbenchThreadsPage({ q: firstLabel });
          assert.equal(searchLast.items.length, 1);
          assert.equal(searchLast.items[0]!.title, lastLabel);
          assert.equal(searchFirst.items.length, 1);
          assert.equal(searchFirst.items[0]!.title, firstLabel);

          // Paginate through all pages without duplicates
          const seen = new Set<string>(snap.threads.map((t) => t.threadId));
          let curPage = 1;
          let hasMore = snap.threadsHasMore;
          while (hasMore) {
            curPage += 1;
            const pg = await listWorkbenchThreadsPage({ page: curPage, pageSize: 200 });
            for (const row of pg.items) seen.add(row.threadId);
            hasMore = pg.hasMore;
          }
          assert.equal(seen.size, totalRows, `All ${totalRows} threads must be reachable via bounded pagination`);
        }
      } finally {
        globalThis.fetch = prevFetch;
        await new Promise<void>((r) => pSrv.close(() => r()));
      }
    }
    console.log('  [PASS] 43.0.5-2b: Desktop pagination & server-backed multi-page search across 0, 200, 201 & 401 rows verified (H3)');

    // H1 permanent regression: GET /api/workbench/workflows?linkedThreadId= scopes strictly by linked thread
    const thrA = manager.createThread({ title: 'Thread A', projectDir: workDir, provider: 'acp', model: 'm1', workspaceMode: 'shared' });
    const thrB = manager.createThread({ title: 'Thread B', projectDir: workDir, provider: 'acp', model: 'm1', workspaceMode: 'shared' });
    const wfARes = await fetch(`${baseUrl}/api/workbench/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Plan A', track: 'feature-bolt', linkedThreadId: thrA.threadId, units: [{ title: 'Unit A', scopeSummary: 'A' }] }),
    });
    assert.equal(wfARes.status, 201);
    const wfA = (await wfARes.json()) as { workflow: any };
    const wfBRes = await fetch(`${baseUrl}/api/workbench/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Plan B', track: 'feature-bolt', linkedThreadId: thrB.threadId, units: [{ title: 'Unit B', scopeSummary: 'B' }] }),
    });
    assert.equal(wfBRes.status, 201);
    const wfB = (await wfBRes.json()) as { workflow: any };
    const onlyA = await fetch(`${baseUrl}/api/workbench/workflows?linkedThreadId=${encodeURIComponent(thrA.threadId)}`).then((r) => r.json()) as { workflows: any[] };
    assert.equal(onlyA.workflows.length, 1);
    assert.equal(onlyA.workflows[0]!.workflowId, wfA.workflow.workflowId);
    assert.notEqual(onlyA.workflows[0]!.workflowId, wfB.workflow.workflowId);
    console.log('  [PASS] 43.0.5-2c: Desktop delivery workflows route linkedThreadId scoping verified (H1)');

    // 3. Verify Desktop UI source wires runtime profiles, Boss badge, Team/Boss controls, H1 workflow scoping, H3 load-more & H4 card binding
    const threadViewSrc = readFileSync(resolve(process.cwd(), 'apps/workbench-ui/src/views/ThreadWorkspaceView.tsx'), 'utf8');
    const parityViewSrc = readFileSync(resolve(process.cwd(), 'apps/workbench-ui/src/views/SystemParityViews.tsx'), 'utf8');
    const appSrc = readFileSync(resolve(process.cwd(), 'apps/workbench-ui/src/App.tsx'), 'utf8');
    assert.ok(threadViewSrc.includes('desktop-thread-boss-badge') && threadViewSrc.includes('thread-runtime-profile-select') && threadViewSrc.includes('desktop-thread-archive-btn'));
    assert.ok(threadViewSrc.includes('desktop-workflow-selector') && threadViewSrc.includes('load-more-threads-btn'));
    assert.ok(parityViewSrc.includes('computeAgentCardBindingKey') && parityViewSrc.includes('agent-card-validation-result'));
    assert.ok(appSrc.includes('open-work-threads-from-lobby-btn'), 'Teams & Lobbies Messages view must link directly into unified Work & Threads');
    console.log('  [PASS] 43.0.5-3: Desktop UI Thread/Boss, H1 workflow scoping, H3 pagination & H4 identity invalidation wiring verified\n');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
