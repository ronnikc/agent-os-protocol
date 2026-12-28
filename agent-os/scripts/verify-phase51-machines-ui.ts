#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprint 51.0.3 / P22) — Unified Machines & Environments UI, Desktop/Hosted Routes,
 * 6-Role RBAC & Real Headless Chrome CDP (390px & 1440px) Verification Gate.
 */

import { generateKeyPairSync } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';
import { PairedLinuxNodeWorkerServer } from '@agent-os/local-sandbox';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const PINNED_IMAGE = 'ghcr.io/ronnikc/agent-os-runner@sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

function killProcTree(proc: ChildProcess | null | undefined): void {
  if (!proc?.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-proc.pid, 'SIGKILL');
    }
  } catch {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function findChrome(): string {
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('Headless Chrome/Chromium binary not found on this host.');
}

async function waitForPanel(proc: ChildProcess): Promise<{ baseUrl: string; pairUrl: string }> {
  return new Promise((res, rej) => {
    let out = '';
    let baseUrl = '';
    let pairUrl = '';
    const timer = setTimeout(() => rej(new Error(`Panel startup timeout:\n${out.slice(-1500)}`)), 45_000);
    const onData = (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const mp = out.match(/http:\/\/127\.0\.0\.1:\d+\/workbench\/pair#code=[A-Za-z0-9_-]+/);
      if (mp) pairUrl = mp[0];
      const mb = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (mb) baseUrl = `http://127.0.0.1:${mb[1]}`;
      if (baseUrl && pairUrl) {
        clearTimeout(timer);
        res({ baseUrl, pairUrl });
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
  });
}

async function main(): Promise<void> {
  console.log('\n=== Phase 51 (Sprint 51.0.3) — Unified Machines & Environments UI, RBAC & CDP 390px/1440px ===');
  const root = mkdtempSync(join(tmpdir(), 'aos-phase51-ui-'));
  const wsDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const nodePoolDir = join(root, 'node-pool');
  mkdirSync(join(wsDir, 'src'), { recursive: true });
  mkdirSync(join(dataDir, 'workbench'), { recursive: true });
  mkdirSync(nodePoolDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(wsDir, 'src', 'service.ts'), 'export const ping = () => "pong";\n', 'utf8');

  const worker = new PairedLinuxNodeWorkerServer({
    nodeId: 'linux-ci-node-1',
    displayName: 'Spare Linux Build Box',
    poolDir: nodePoolDir,
    operatorPublicKeyPem: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    pinnedRunnerImages: [PINNED_IMAGE],
    transport: 'wireguard_mesh',
  });

  // ── CASE 1: Hosted 6-role RBAC on /api/v1/agent-lobby/lobbies/:lobbyId/machines-environments* ──
  const dbPath = join(root, 'hosted-p51.sqlite');
  const lobbyStore = new SqliteLobbyStore(dbPath);
  const lobbyId = 'lobby-p51-machines';
  const ownerDid = 'did:ccd:testnet:4OwnerP51111111111111111111111111111111111111';
  const viewerDid = 'did:ccd:testnet:4ViewerP5111111111111111111111111111111111111';
  const lobbyNow = new Date().toISOString();
  await lobbyStore.createLobby({
    lobby_id: lobbyId,
    org_id: 'org_p51',
    name: 'Phase 51 Machines Lobby',
    created_at: lobbyNow,
    updated_at: lobbyNow,
    created_by: ownerDid,
    connected_agent_ids: [],
    message_seq: 0,
    status: 'active',
    visibility: 'private',
  });
  await lobbyStore.addMember({ id: 'm1', lobby_id: lobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });
  await lobbyStore.addMember({ id: 'm2', lobby_id: lobbyId, identity_ref: viewerDid, role: 'contributor', status: 'active' });

  const limited = [
    { id: 'guest', role: 'viewer', status: 'active' },
    { id: 'invited', role: 'operator', status: 'invited' },
    { id: 'revoked', role: 'contributor', status: 'revoked' },
  ] as const;
  for (const item of limited) {
    await lobbyStore.addMember({ id: item.id, lobby_id: lobbyId,
      identity_ref: viewerDid + item.id, role: item.role, status: item.status } as Parameters<typeof lobbyStore.addMember>[0]);
  }
  const lobbySrv = await startLobbyServer({ store: lobbyStore, port: 0 });
  let panelProc: ChildProcess | null = null;
  let chromeProc: ChildProcess | null = null;
  try {
    const { endpoint: workerEndpoint } = await worker.start('127.0.0.1', 0);
    const lobbyBase = `http://127.0.0.1:${lobbySrv.port}`;
    const ownerToken = issueSessionToken(ownerDid, lobbyId);
    const viewerToken = issueSessionToken(viewerDid, lobbyId);

    // Unauthenticated on private lobby -> 401
    const anonGet = await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/machines-environments`);
    assert.equal(anonGet.status, 401);
    for (const item of limited) {
      const token = issueSessionToken(viewerDid + item.id, lobbyId);
      for (const suffix of ['', '/pair-challenge']) {
        const result = await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/machines-environments${suffix}`, {
          method: suffix ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token },
        });
        assert.ok([401, 403].includes(result.status), item.id + ' must be refused');
      }
    }

    // Owner starts pairing challenge and completes pairing
    const chRes = await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/machines-environments/pair-challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ transport: 'wireguard_mesh', displayNameHint: 'Spare Linux Build Box' }),
    });
    assert.equal(chRes.status, 201);
    const ch = ((await chRes.json()) as any).challenge;

    const completeRes = await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/machines-environments/pair-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        challengeId: ch.challengeId,
        nodeId: worker.nodeId,
        displayName: worker.displayName,
        platform: 'linux',
        endpoint: workerEndpoint,
        publicKeyPem: worker.publicKeyPem,
        pinnedRunnerImages: worker.pinnedRunnerImages,
        resourceCeilings: worker.resourceCeilings,
        signatureBase64: worker.signChallenge(ch),
      }),
    });
    assert.equal(completeRes.status, 201);

    // Viewer GET receives redacted view (no endpoint/key, canManageNodes=false)
    const viewerGet = await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/machines-environments`, {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    assert.equal(viewerGet.status, 200);
    const viewerBody = (await viewerGet.json()) as any;
    assert.equal(viewerBody.canManageNodes, false);
    assert.equal(viewerBody.pairedNodes[0].redacted, true);
    assert.equal(viewerBody.pairedNodes[0].endpoint, undefined);
    assert.ok(!/publicKeyPem|keyFingerprintSha256|leaseToken|ownerId|pinnedRunnerImages":/.test(JSON.stringify(viewerBody)));

    // Viewer attempting to revoke -> 403 FORBIDDEN
    const viewerRevoke = await fetch(
      `${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/machines-environments/nodes/${encodeURIComponent(worker.nodeId)}/revoke`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerToken}` }, body: JSON.stringify({}) },
    );
    assert.equal(viewerRevoke.status, 403);

    // Owner revoking -> 200
    const ownerRevoke = await fetch(
      `${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/machines-environments/nodes/${encodeURIComponent(worker.nodeId)}/revoke`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` }, body: JSON.stringify({ reason: 'rbac_test' }) },
    );
    assert.equal(ownerRevoke.status, 200);
    console.log('  PASS 1 [CI-FIXTURE] Hosted Machines & Environments 6-role RBAC (401 anon, redacted viewer, 403 viewer revoke, 200 owner)');

    // ── CASE 2: Hosted Projects Panel view contains strict-CSP Machines & Environments card ──
    const hostedProjectsJs = readFileSync(join(REPO_ROOT, 'apps', 'lobby-web', 'panel', 'hosted-projects-view.js'), 'utf8');
    assert.ok(hostedProjectsJs.includes('data-phase51-hosted-machines'), 'Hosted Projects view must include Machines & Environments section');
    assert.ok(hostedProjectsJs.includes('WORK_UNIT_FENCED') && hostedProjectsJs.includes('local_only'));
    assert.equal(/\sonclick\s*=|\sonchange\s*=/i.test(hostedProjectsJs), false, 'Hosted Projects view must keep strict CSP (zero inline handlers)');
    console.log('  PASS 2 [CI-FIXTURE] Hosted Panel Projects view embeds strict-CSP Machines & Environments boundary card');

    // ── CASE 3 & 4: Real Desktop Panel + Headless Chrome CDP (390px & 1440px) ──
    panelProc = spawn(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, AGENT_OS_USER_DATA_DIR: dataDir, AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir, AGENT_OS_NO_OPEN: '1' },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const { baseUrl, pairUrl } = await waitForPanel(panelProc);

    // Unpaired access to /api/workbench/machines-environments MUST fail closed (403)
    const unauthDesktop = await fetch(`${baseUrl}/api/workbench/machines-environments`);
    assert.equal(unauthDesktop.status, 403);
    assert.equal((await fetch(baseUrl + '/api/workbench/machines-environments/nodes/example/submit-result',
      { method: 'POST', body: '{}' })).status, 403);

    const chromeProfile = join(root, 'chrome-prof');
    mkdirSync(chromeProfile, { recursive: true });
    let chromeStderr = '';
    chromeProc = spawn(
      findChrome(),
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0',
        `--user-data-dir=${chromeProfile}`,
        'about:blank',
      ],
      { detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    chromeProc.stderr?.on('data', (d: Buffer) => { chromeStderr += d.toString('utf8'); });

    let wsUrl = '';
    for (let i = 0; i < 150; i++) {
      try {
        const cdpPort = Number(readFileSync(join(chromeProfile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
        const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        let targets = (await listRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        let page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (!page) {
          const putRes = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' });
          if (putRes.ok) page = (await putRes.json()) as any;
        }
        if (page?.webSocketDebuggerUrl) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(wsUrl, `Chrome CDP did not start:\n${chromeStderr.slice(-1000)}`);

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
    let seq = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    const consoleErrors: string[] = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(JSON.stringify(msg.params?.exceptionDetails ?? msg.params));
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        consoleErrors.push(String(msg.params.entry.text ?? 'log error'));
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });
    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((res, rej) => {
        const id = seq++;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Log.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // Pair operator session in Chrome
    await cdp('Page.navigate', { url: pairUrl });
    let operatorToken = '';
    for (let i = 0; i < 80; i++) {
      const r = await cdp('Runtime.evaluate', {
        expression: `(() => {
          const raw = localStorage.getItem('agent-os:operator-session:v1') || '';
          if (!raw) return '';
          try { const p = JSON.parse(raw); return p.token || p.sessionToken || raw; } catch { return raw; }
        })()`,
        returnByValue: true,
      });
      if (typeof r?.result?.value === 'string' && r.result.value.length > 0) {
        operatorToken = r.result.value;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(operatorToken, 'Operator browser pairing must succeed');

    // Pair a real node via Desktop API using operator session & verify local_only refusal on offload-policy
    const opHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      Referer: `${baseUrl}/workbench/`,
      'Sec-Fetch-Site': 'same-origin',
      'X-Agent-OS-Operator-Session': operatorToken,
    };
    const dChRes = await fetch(`${baseUrl}/api/workbench/machines-environments/pair-challenge`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ transport: 'direct_lan', displayNameHint: 'Spare Linux Build Box' }),
    });
    assert.equal(dChRes.status, 201);
    const dCh = ((await dChRes.json()) as any).challenge;

    const dCompleteRes = await fetch(`${baseUrl}/api/workbench/machines-environments/pair-complete`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({
        challengeId: dCh.challengeId,
        nodeId: worker.nodeId,
        displayName: worker.displayName,
        platform: 'linux',
        endpoint: workerEndpoint,
        publicKeyPem: worker.publicKeyPem,
        pinnedRunnerImages: worker.pinnedRunnerImages,
        resourceCeilings: worker.resourceCeilings,
        signatureBase64: worker.signChallenge({ ...dCh, transport: 'direct_lan' }),
      }),
    });
    assert.equal(dCompleteRes.status, 201);

    const localOnlyPolicyRes = await fetch(`${baseUrl}/api/workbench/machines-environments/offload-policy`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ projectId: 'proj-local', localOnly: true, nodeId: worker.nodeId, runnerImage: PINNED_IMAGE }),
    });
    assert.equal(localOnlyPolicyRes.status, 403);
    assert.equal(((await localOnlyPolicyRes.json()) as any).code, 'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED');
    const spoof = await fetch(baseUrl + '/api/workbench/machines-environments/offload-policy', {
      method: 'POST', headers: opHeaders, body: JSON.stringify({
        projectId: 'proj-local', operationId: 'forged', localOnly: false, nodeId: worker.nodeId, runnerImage: PINNED_IMAGE,
      }),
    });
    assert.equal(spoof.status, 403);
    const state = await (await fetch(baseUrl + '/api/workbench/machines-environments', { headers: opHeaders })).text();
    assert.ok(!/leaseToken|lease_token|PRIVATE KEY/.test(state));
    assert.match(state, /BEGIN PUBLIC KEY/);
    console.log('  PASS 3 [CI-FIXTURE] Desktop Machines & Environments operator auth, Ed25519 pairing & local_only 403 refusal verified');

    // Open Settings workspace in headless Chrome at 1440px, inspect Machines & Environments, trigger pairing challenge, index sync & 1-click revoke, then check 390px overflow!
    await cdp('Page.navigate', { url: `${baseUrl}/workbench/?tab=settings` });
    for (let i = 0; i < 80; i++) {
      const r = await cdp('Runtime.evaluate', {
        expression: `Boolean(document.querySelector('[data-testid="machines-environments-view"]') && document.querySelector('[data-testid="p51-node-linux-ci-node-1"]'))`,
        returnByValue: true,
      });
      if (r?.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    const desktopViewText = (await cdp('Runtime.evaluate', {
      expression: `String(document.querySelector('[data-testid="machines-environments-view"]')?.textContent || '')`,
      returnByValue: true,
    }))?.result?.value as string;
    assert.ok(desktopViewText.includes('Spare Linux Build Box'), 'Paired node must render in Machines & Environments');
    assert.ok(desktopViewText.includes('0 credentials') && desktopViewText.includes('local_only'), 'Boundary disclosures must render');

    // Click Start 60s Ed25519 Pairing Challenge & Run Index Sync & Revoke Node
    await cdp('Runtime.evaluate', { expression: `document.querySelector('[data-testid="p51-start-pairing-btn"]')?.click()` });
    for (let i = 0; i < 40; i++) {
      const r = await cdp('Runtime.evaluate', { expression: `Boolean(document.querySelector('[data-testid="p51-active-challenge"]'))`, returnByValue: true });
      if (r?.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(
      (await cdp('Runtime.evaluate', { expression: `Boolean(document.querySelector('[data-testid="p51-active-challenge"]'))`, returnByValue: true }))?.result?.value,
      true,
      'Guided 60s pairing challenge card must render',
    );

    await cdp('Runtime.evaluate', { expression: `document.querySelector('[data-testid="p51-run-index-btn"]')?.click()` });
    for (let i = 0; i < 60; i++) {
      const r = await cdp('Runtime.evaluate', { expression: `Boolean(document.querySelector('[data-testid="p51-index-stats"]'))`, returnByValue: true });
      if (r?.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(
      (await cdp('Runtime.evaluate', { expression: `Boolean(document.querySelector('[data-testid="p51-index-stats"]'))`, returnByValue: true }))?.result?.value,
      true,
      'Incremental index stats must render after click',
    );

    // Click Revoke Node
    await cdp('Runtime.evaluate', { expression: `document.querySelector('[data-testid="p51-revoke-node-btn"]')?.click()` });
    for (let i = 0; i < 50; i++) {
      const r = await cdp('Runtime.evaluate', {
        expression: `String(document.querySelector('[data-testid="p51-node-linux-ci-node-1"]')?.textContent || '').includes('revoked')`,
        returnByValue: true,
      });
      if (r?.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(
      (await cdp('Runtime.evaluate', {
        expression: `String(document.querySelector('[data-testid="p51-node-linux-ci-node-1"]')?.textContent || '').includes('revoked')`,
        returnByValue: true,
      }))?.result?.value,
      true,
      'Revoke Node button must mark node revoked in UI',
    );

    // Verify 0 horizontal overflow at 1440px AND 390px
    const overflow1440 = (await cdp('Runtime.evaluate', {
      expression: `document.documentElement.scrollWidth - document.documentElement.clientWidth`,
      returnByValue: true,
    }))?.result?.value as number;
    assert.ok(overflow1440 <= 2, `1440px horizontal overflow detected: ${overflow1440}px`);

    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await new Promise((r) => setTimeout(r, 250));
    const overflow390 = (await cdp('Runtime.evaluate', {
      expression: `document.documentElement.scrollWidth - document.documentElement.clientWidth`,
      returnByValue: true,
    }))?.result?.value as number;
    assert.ok(overflow390 <= 2, `390px horizontal overflow detected: ${overflow390}px`);
    assert.equal(consoleErrors.length, 0, `Unexpected CSP/console errors: ${consoleErrors.join('; ')}`);

    console.log(
      `  PASS 4 [CANDIDATE-BROWSER] Real headless Chrome CDP at 390px (overflow=${overflow390}px) & 1440px (overflow=${overflow1440}px), 0 CSP/console errors, pairing/index/revoke UI verified`,
    );
    ws.close();
    console.log('\nALL 4/4 PHASE 51 (SPRINT 51.0.3) UNIFIED MACHINES & ENVIRONMENTS UI & RBAC CHECKS PASSED.');
  } finally {
    killProcTree(chromeProc);
    killProcTree(panelProc);
    await worker.stop();
    await lobbySrv.close();
    try { lobbyStore.close(); } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
