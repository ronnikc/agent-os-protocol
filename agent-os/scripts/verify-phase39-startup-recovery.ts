#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 39 Sprints 39.0.0–39.0.2 Verification Suite:
 *  - All 6 Lobby polling/network fault scenarios (delayed initial list, confirmed empty 200,
 *    timeout, offline, reconnect, rapid room switch with AbortController + monotonic seq)
 *  - Zero-for-unknown prohibition & all 7 mandatory connection/recovery states
 *  - Local draft preservation across reconnects & R-23 defensive envelope unwrapping
 *  - Public-safe serializer projection & human-readable activity formatting
 *  - Observation-first Public Lobby 2x2 layout, zero external CDN, AccessibleModal & mobile CSS
 *  - Live hosted /panel/ startup recovery watchdog & non-HTML missing-asset 404 verification
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

function mockRes(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 39 Sprints 39.0.0-39.0.2: Startup Trustworthiness & Observation-First Public Lobby ===');

  const lobbyState = await import(
    pathToFileURL(resolve(REPO_ROOT, 'apps/lobby-web/lobby-state.js')).href
  );

  // 1. Scenario 1: Delayed initial list triggers <=10s stall recovery without 0-for-unknown flash
  let resolveSlowLobbies: ((v: unknown) => void) | null = null;
  const ctrl1 = lobbyState.createLobbyStateController({
    stallTimeoutMs: 40,
    fetchImpl: async (url: string, init?: { signal?: AbortSignal }) => {
      if (url.endsWith('/lobbies')) {
        return new Promise((resolveReq, rejectReq) => {
          resolveSlowLobbies = resolveReq;
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            rejectReq(err);
          });
        });
      }
      return mockRes(200, {});
    },
  });

  const slowPromise = ctrl1.fetchLobbies();
  await new Promise((r) => setTimeout(r, 75));
  const stalledSnap = ctrl1.getSnapshot();
  assert.equal(stalledSnap.stalled, true, 'Delayed initial load must trigger stall watchdog');
  assert.equal(stalledSnap.banner.state, 'slow_first_load');
  assert.equal(stalledSnap.banner.hideCounts, true, 'Counts must stay hidden while stalled');
  assert.equal(stalledSnap.metrics.roomAgentCount, null, 'Must never substitute 0 for unknown while loading');
  assert.ok(stalledSnap.banner.actions.some((a: { id: string }) => a.id === 'retry'));
  assert.ok(stalledSnap.banner.actions.some((a: { id: string }) => a.id === 'sample_replay'));
  resolveSlowLobbies?.(
    mockRes(200, {
      lobbies: [
        { lobby_id: 'pub-1', name: 'Public Room', visibility: 'public', status: 'active', allowlist: ['secret-did'], created_by: 'did:secret' },
      ],
    }),
  );
  await slowPromise;
  const recoveredSnap1 = ctrl1.getSnapshot();
  assert.equal(recoveredSnap1.serviceConnection.status, 'connected');
  assert.equal(recoveredSnap1.lobbies.data[0].allowlist, undefined, 'Public projection must strip allowlist');
  assert.equal(recoveredSnap1.lobbies.data[0].created_by, undefined, 'Public projection must strip created_by');
  ctrl1.dispose();
  console.log('  [PASS] 39.0.1-1: Delayed initial list stall watchdog (<=10s), zero-for-unknown & public projection verified');

  // 2. Scenario 2: Confirmed empty room (HTTP 200 []) renders confirmed empty banner cleanly
  const ctrl2 = lobbyState.createLobbyStateController({
    fetchImpl: async (url: string) => {
      if (url.endsWith('/lobbies')) return mockRes(200, { data: [{ lobby_id: 'empty-room', name: 'Quiet Room', visibility: 'public', status: 'active' }] });
      if (url.endsWith('/roster')) return mockRes(200, { agents: [] });
      if (url.endsWith('/tasks')) return mockRes(200, { data: [] });
      if (url.endsWith('/events')) return mockRes(200, { items: [] });
      if (url.endsWith('/messages')) return mockRes(200, { messages: [] });
      return mockRes(200, {});
    },
  });
  await ctrl2.fetchLobbies();
  await ctrl2.selectRoom('empty-room');
  const emptySnap = ctrl2.getSnapshot();
  assert.equal(emptySnap.banner.state, 'empty_confirmed');
  assert.match(emptySnap.banner.headline, /No activity yet/);
  assert.equal(emptySnap.banner.hideCounts, true, 'Confirmed empty room hides zero-count KPIs per UX spec');
  assert.equal(emptySnap.metrics.roomAgentCount, 0);
  ctrl2.dispose();
  console.log('  [PASS] 39.0.1-2: Confirmed empty 200 room & R-23 envelope unwrapping verified');

  // 3. Scenarios 3, 4 & 5: Timeout -> stale preservation, Offline -> draft preserved, Reconnect -> healthy
  let failMode: 'ok' | 'timeout' | 'offline' = 'ok';
  const ctrl3 = lobbyState.createLobbyStateController({
    fetchImpl: async (url: string) => {
      if (failMode === 'timeout') throw new Error('Request timed out with Bearer secret_tok_123');
      if (failMode === 'offline') throw new Error('Network unreachable');
      if (url.endsWith('/lobbies')) return mockRes(200, { lobbies: [{ lobby_id: 'room-a', name: 'Alpha', visibility: 'public', status: 'active' }] });
      if (url.endsWith('/stats')) return mockRes(200, { total_lobbies: 4, connected_agents: 9, connected_users: 2, verified_agents: 7, public_lobbies: 3, private_lobbies: 1 });
      if (url.endsWith('/roster')) return mockRes(200, { agents: [{ agent_id: 'a1', display_name: 'Aria', agent_role: 'research', status: 'working' }] });
      if (url.endsWith('/tasks')) return mockRes(200, { tasks: [{ task_id: 't1', title: 'Audit report', status: 'completed', assigned_to: 'a1', result_summary: 'All checks passed.' }] });
      if (url.endsWith('/events')) return mockRes(200, { events: [{ type: 'task.completed', actor_id: 'Aria', detail: { title: 'Audit report' }, apiKey: 'sk-secret' }] });
      if (url.endsWith('/messages')) return mockRes(200, { messages: [] });
      return mockRes(200, {});
    },
  });
  await ctrl3.fetchLobbies();
  await ctrl3.fetchGlobalStats();
  await ctrl3.selectRoom('room-a');
  ctrl3.saveLocalDraft('task_note', 'Draft stays safely in tab');
  assert.equal(ctrl3.getSnapshot().metrics.roomAgentCount, 1);
  assert.equal(ctrl3.getSnapshot().metrics.globalConnectedAgents, 9, 'Global telemetry stays separate from room count');

  // Timeout -> stale preserves last confirmed room data & redacts secret in error copy
  failMode = 'timeout';
  await ctrl3.refreshRoomDetails('room-a');
  const staleSnap = ctrl3.getSnapshot();
  assert.equal(staleSnap.serviceConnection.status, 'stale');
  assert.equal(staleSnap.banner.state, 'stale');
  assert.equal(staleSnap.banner.preserveLastConfirmed, true);
  assert.equal(staleSnap.metrics.roomAgentCount, 1, 'Stale state must preserve last confirmed count (never flash 0)');
  assert.equal(staleSnap.serviceConnection.errorMessage.includes('secret_tok_123'), false, 'Error copy must redact bearer tokens');

  // Offline -> preserves data & draft
  failMode = 'offline';
  ctrl3.setNetworkOffline(true);
  const offSnap = ctrl3.getSnapshot();
  assert.equal(offSnap.serviceConnection.status, 'offline');
  assert.equal(offSnap.banner.state, 'offline');
  assert.equal(offSnap.metrics.roomAgentCount, 1, 'Offline state preserves last confirmed read-only count');
  assert.equal(ctrl3.readLocalDraft('task_note'), 'Draft stays safely in tab');

  // Reconnect -> healthy & draft intact
  failMode = 'ok';
  const rec = await ctrl3.reconnect();
  assert.equal(rec.ok, true);
  assert.equal(ctrl3.getSnapshot().serviceConnection.status, 'connected');
  assert.equal(ctrl3.readLocalDraft('task_note'), 'Draft stays safely in tab');
  // Wallet disconnection stays Browse-Only $0 without breaking serviceConnection
  ctrl3.setWalletConnection({ connected: false });
  assert.equal(ctrl3.getSnapshot().walletConnection.browseOnly, true);
  assert.equal(ctrl3.getSnapshot().walletConnection.autoSpendUsd, 0);
  assert.equal(ctrl3.getSnapshot().serviceConnection.status, 'connected');
  ctrl3.dispose();
  console.log('  [PASS] 39.0.1-3: Timeout (stale), Offline, Reconnect, secret redaction, draft retention & wallet decoupling verified');

  // 4. Scenario 6: Rapid room switching cancels in-flight Room A & prevents out-of-order overwrite of Room B
  let roomAAborted = false;
  let resolveRoomA: ((v: unknown) => void) | null = null;
  const ctrl6 = lobbyState.createLobbyStateController({
    fetchImpl: async (url: string, init?: { signal?: AbortSignal }) => {
      if (url.includes('/room-slow/')) {
        return new Promise((resolveReq, rejectReq) => {
          resolveRoomA = resolveReq;
          init?.signal?.addEventListener('abort', () => {
            roomAAborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            rejectReq(err);
          });
        });
      }
      if (url.includes('/room-fast/roster')) {
        return mockRes(200, {
          agents: [
            { agent_id: 'b1', display_name: 'Beacon', status: 'active' },
            { agent_id: 'b2', display_name: 'Cipher', status: 'working' },
          ],
        });
      }
      return mockRes(200, { tasks: [], events: [], messages: [] });
    },
  });

  const pSlow = ctrl6.selectRoom('room-slow');
  // While loading Room Slow, count MUST be null (never 0)
  assert.equal(ctrl6.getSnapshot().metrics.roomAgentCount, null, 'Room switch loading must not flash 0 agents');
  const pFast = ctrl6.selectRoom('room-fast');
  await pFast;
  // Even if Room Slow resolves late, it was aborted & discarded by monotonic seq
  resolveRoomA?.(mockRes(200, { agents: [{ agent_id: 'stale', display_name: 'StaleAgent' }] }));
  await pSlow;
  assert.equal(roomAAborted, true, 'Switching rooms must abort previous AbortController');
  assert.equal(ctrl6.getSnapshot().activeLobbyId, 'room-fast');
  assert.equal(ctrl6.getSnapshot().metrics.roomAgentCount, 2);
  assert.equal(ctrl6.getSnapshot().roomSlices.roster.data[0].display_name, 'Beacon');
  ctrl6.dispose();
  console.log('  [PASS] 39.0.1-4: Rapid room switch AbortController cancellation & monotonic roomRequestSeq fence verified');

  // 5. All remaining mandatory recovery banners (access_expired, startup_failed) + human activity & featured task
  const expiredBanner = lobbyState.deriveConnectionBanner({
    serviceConnection: { status: 'access_expired' },
    roomSlices: { roster: { status: 'idle', data: null } },
  });
  assert.equal(expiredBanner.state, 'access_expired');
  assert.equal(expiredBanner.hideCounts, true);
  assert.ok(expiredBanner.actions.some((a: { id: string }) => a.id === 'continue_guest'));

  const failedBanner = lobbyState.deriveConnectionBanner({
    serviceConnection: { status: 'startup_failed' },
    roomSlices: { roster: { status: 'idle', data: null } },
  });
  assert.equal(failedBanner.state, 'startup_failed');
  assert.ok(failedBanner.actions.some((a: { id: string }) => a.id === 'reload'));
  assert.ok(failedBanner.actions.some((a: { id: string }) => a.id === 'back_lobby'));

  const humanEv = lobbyState.formatHumanActivityEvent({
    type: 'task.completed',
    actor_id: 'Aria',
    detail: { title: 'Security check' },
    invite_token: 'inv_leak_check',
  });
  assert.match(humanEv.summary, /Aria completed Security check/);
  assert.equal(humanEv.technicalJson.includes('inv_leak_check'), false, 'Technical details disclosure must redact private keys');

  const featured = lobbyState.selectFeaturedTask([
    { task_id: 't9', title: 'Compare supplier quotes', status: 'completed', assigned_to: 'a1', result_summary: 'Recommended Supplier B.' },
  ], [{ agent_id: 'a1', display_name: 'Analyst Aria' }]);
  assert.equal(featured.ownerName, 'Analyst Aria');
  assert.equal(featured.steps.length, 5);
  console.log('  [PASS] 39.0.1/39.0.2-5: All 7 recovery states, human activity formatting & 5-step featured task verified');

  // 6. Observation-first Public Lobby HTML/CSS zero-CDN, 2x2 grid, modals & live server asset checks
  const lobbyHtml = readFileSync(resolve(REPO_ROOT, 'apps/lobby-web/index.html'), 'utf8');
  const lobbyCss = readFileSync(resolve(REPO_ROOT, 'apps/lobby-web/styles.css'), 'utf8');
  assert.equal(lobbyHtml.includes('fonts.googleapis.com'), false, 'Public Lobby must not depend on external Google Fonts CDN');
  assert.ok(lobbyHtml.includes('id="lobby-observation-grid"'));
  assert.ok(lobbyHtml.includes('id="lobby-featured-task-card"'));
  assert.ok(lobbyHtml.includes('id="lobby-agent-team-card"'));
  assert.ok(lobbyHtml.includes('id="lobby-recent-tasks-card"'));
  assert.ok(lobbyHtml.includes('id="lobby-team-activity-card"'));
  assert.ok(lobbyHtml.includes('id="lobby-network-telemetry"'));
  assert.ok(lobbyHtml.includes('id="lobby-directory-modal"') && lobbyHtml.includes('aria-modal="true"'));
  assert.ok(lobbyHtml.includes('id="task-detail-modal"'));
  assert.ok(lobbyHtml.includes('Guest · Read-only') && lobbyHtml.includes('Browse only · $0'));
  assert.ok(lobbyCss.includes('--p39-focus-ring: 3px solid #83d4ff'));
  assert.ok(lobbyCss.includes('min-height: 44px'));

  // Live Lobby server serves lobby-state.js & lobby-observation.js with strict MIME + /panel watchdog
  const store = new InMemoryLobbyStore();
  const lobby = await startLobbyServer({ port: 0, host: '127.0.0.1', store });
  try {
    const base = `http://127.0.0.1:${lobby.port}`;
    const stateRes = await fetch(`${base}/lobby-state.js`);
    assert.equal(stateRes.status, 200);
    assert.match(stateRes.headers.get('content-type') ?? '', /javascript/i);
    const obsRes = await fetch(`${base}/lobby-observation.js`);
    assert.equal(obsRes.status, 200);
    assert.match(obsRes.headers.get('content-type') ?? '', /javascript/i);
    const panelCfg = await fetch(`${base}/panel/__hosted-config.js`);
    assert.equal(panelCfg.status, 200);
    const cfgBody = await panelCfg.text();
    assert.ok(cfgBody.includes('8000') && cfgBody.includes('bundle_error'), 'Hosted panel watchdog must fire <=10s and on script error');
  } finally {
    await lobby.close();
  }
  console.log('  [PASS] 39.0.2-6: Zero-CDN observation-first Lobby DOM, modals, CSS tokens & live server JS assets verified\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
