#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 5.0.0 verification — Three-directory runtime separation, multi-workspace registry,
 * per-launch localhost session token & Origin CSRF guard, dynamic port fallback,
 * and compiled Node 22 sidecar execution (zero tsx at runtime).
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DESKTOP_SESSION_COOKIE,
  WorkspaceRegistry,
  detectWorkspaceKind,
  generateSessionToken,
  isAllowedLoopbackOrigin,
  resolveRuntimePaths,
  verifyDesktopSessionRequest,
} from '@agent-os-protocol/protocol-core';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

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

async function waitForReadyLine(child: ChildProcess, timeoutMs = 15_000): Promise<Record<string, unknown>> {
  return new Promise((resolveReady, rejectReady) => {
    let buffer = '';
    const timer = setTimeout(() => rejectReady(new Error(`Timed out waiting for AGENT_OS_READY. Output:\n${buffer}`)), timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (const line of buffer.split(/\r?\n/)) {
        if (line.startsWith('AGENT_OS_READY:')) {
          clearTimeout(timer);
          try {
            resolveReady(JSON.parse(line.slice('AGENT_OS_READY:'.length)));
          } catch (e) {
            rejectReady(e);
          }
          return;
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => { buffer += chunk.toString('utf8'); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Sidecar exited early with code ${code}. Output:\n${buffer}`));
    });
  });
}

async function main() {
  console.log('verify-desktop-runtime — Phase 5 Sprint 5.0.0 runtime decoupling & sidecar checks\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-s500-'));
  let sidecar: ChildProcess | null = null;
  let blockerServer: ReturnType<typeof createNetServer> | null = null;

  try {
    await check('resolveRuntimePaths separates APP_RESOURCES_DIR, USER_DATA_DIR, and ACTIVE_WORKSPACE_DIR', () => {
      const dev = resolveRuntimePaths({ defaultRepoRoot: REPO_ROOT, env: {}, desktopMode: false });
      assert.equal(dev.mode, 'dev');
      assert.equal(dev.appResourcesDir, REPO_ROOT);
      assert.equal(dev.userDataDir, join(REPO_ROOT, 'agent-os'));

      const deskWin = resolveRuntimePaths({
        defaultRepoRoot: REPO_ROOT,
        env: { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' },
        desktopMode: true,
        osPlatform: 'win32',
      });
      assert.equal(deskWin.mode, 'desktop');
      assert.ok(deskWin.userDataDir.endsWith('AgentOS'));
      assert.notEqual(deskWin.userDataDir, deskWin.appResourcesDir);

      const deskMac = resolveRuntimePaths({
        defaultRepoRoot: REPO_ROOT,
        env: {},
        desktopMode: true,
        osPlatform: 'darwin',
        homeDir: '/Users/demo',
      });
      assert.ok(deskMac.userDataDir.includes('Application Support'));
    });

    const gitFixture = join(scratch, 'demo-git-repo');
    const folderFixture = join(scratch, 'demo-docs-folder');
    const userDataDir = join(scratch, 'user-data');
    mkdirSync(join(gitFixture, '.git'), { recursive: true });
    mkdirSync(folderFixture, { recursive: true });
    writeFileSync(join(folderFixture, 'notes.md'), '# Non-Git Notes\n', 'utf8');

    await check('WorkspaceRegistry detects Git vs non-Git folders and persists switches atomically', () => {
      assert.equal(detectWorkspaceKind(gitFixture), 'git');
      assert.equal(detectWorkspaceKind(folderFixture), 'folder');

      const regFile = join(userDataDir, 'workspaces.json');
      const reg = new WorkspaceRegistry(regFile, gitFixture);
      const initial = reg.getActive();
      assert.ok(initial && initial.kind === 'git');

      const added = reg.addOrSelect(folderFixture, 'Client Docs');
      assert.equal(added.kind, 'folder');
      assert.equal(added.name, 'Client Docs');
      assert.equal(reg.getActive()?.path, resolve(folderFixture));

      assert.equal(reg.selectById(initial.id)?.path, resolve(gitFixture));
      assert.equal(reg.remove(added.id), true);
      assert.equal(reg.read().workspaces.length, 1);
    });

    await check('DesktopSecurityGuard enforces 256-bit token and blocks foreign/cross-site origins', () => {
      const token = generateSessionToken();
      assert.equal(token.length, 64);
      assert.equal(isAllowedLoopbackOrigin('tauri://localhost', '127.0.0.1:4800'), true);
      assert.equal(isAllowedLoopbackOrigin('http://127.0.0.1:4800', '127.0.0.1:4800'), true);
      assert.equal(isAllowedLoopbackOrigin('https://evil.example', '127.0.0.1:4800'), false);

      const missing = verifyDesktopSessionRequest({ expectedToken: token, host: '127.0.0.1:4800' });
      assert.equal(missing.ok, false);
      assert.equal(missing.status, 401);

      const crossSite = verifyDesktopSessionRequest({
        expectedToken: token,
        host: '127.0.0.1:4800',
        origin: 'https://evil.example',
        authorization: `Bearer ${token}`,
      });
      assert.equal(crossSite.ok, false);
      assert.equal(crossSite.status, 403);

      const validCookie = verifyDesktopSessionRequest({
        expectedToken: token,
        host: '127.0.0.1:4800',
        origin: 'tauri://localhost',
        cookieHeader: `${DESKTOP_SESSION_COOKIE}=${token}`,
      });
      assert.equal(validCookie.ok, true);
    });

    await check('build-desktop-sidecar.mjs compiles standalone sidecar runnable with plain node (no tsx)', () => {
      execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'build-desktop-sidecar.mjs')], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
      const entry = join(REPO_ROOT, 'dist', 'sidecar', 'agent-os-panel-server.mjs');
      assert.ok(existsSync(entry), 'compiled sidecar entrypoint missing');
      assert.ok(existsSync(join(REPO_ROOT, 'dist', 'sidecar', 'aesirx-cmp-mcp.mjs')), 'compiled cmp-mcp sidecar missing');
    });

    // Occupy a port first to prove dynamic port fallback works in desktop mode
    const busyPort = await new Promise<number>((resolvePort, rejectPort) => {
      const srv = createNetServer();
      blockerServer = srv;
      srv.on('error', rejectPort);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        resolvePort(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const sidecarEntry = join(REPO_ROOT, 'dist', 'sidecar', 'agent-os-panel-server.mjs');
    const sidecarUserData = join(scratch, 'sidecar-user-data');
    sidecar = spawn(
      process.execPath,
      [sidecarEntry, '--desktop', '--no-relay', '--port', String(busyPort), '--watch-parent'],
      {
        cwd: scratch,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          AGENT_OS_DESKTOP_MODE: '1',
          AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT,
          AGENT_OS_USER_DATA_DIR: sidecarUserData,
          AGENT_OS_ACTIVE_WORKSPACE_DIR: folderFixture,
        },
      },
    );

    const ready = await waitForReadyLine(sidecar);
    const actualPort = Number(ready.panelPort);
    const sessionToken = String(ready.token ?? '');

    await check('Compiled sidecar falls back dynamically when requested port is occupied and emits handshake', () => {
      assert.equal(ready.ready, true);
      assert.equal(ready.mode, 'desktop');
      assert.ok(actualPort > 0 && actualPort !== busyPort, `expected fallback port != ${busyPort}, got ${actualPort}`);
      assert.equal(sessionToken.length, 64);
    });

    const baseUrl = `http://127.0.0.1:${actualPort}`;

    await check('Desktop sidecar rejects unauthenticated /api/workspaces (401) and foreign Origin (403)', async () => {
      const unauth = await fetch(`${baseUrl}/api/workspaces`);
      assert.equal(unauth.status, 401);

      const evil = await fetch(`${baseUrl}/api/workspaces`, {
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          Origin: 'https://evil.example',
        },
      });
      assert.equal(evil.status, 403);
    });

    await check('Desktop sidecar authenticates, switches workspaces, and isolates all writes inside USER_DATA_DIR', async () => {
      const healthRes = await fetch(`${baseUrl}/api/desktop/health`, {
        headers: { Authorization: `Bearer ${sessionToken}`, Origin: 'tauri://localhost' },
      });
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json() as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal(health.mode, 'desktop');
      assert.equal(health.activeWorkspaceKind, 'folder');
      assert.equal(health.userDataDir, resolve(sidecarUserData));

      const switchRes = await fetch(`${baseUrl}/api/workspaces`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionToken}`,
          Origin: 'tauri://localhost',
        },
        body: JSON.stringify({ path: gitFixture, name: 'Test Git Repo' }),
      });
      assert.equal(switchRes.status, 200);
      const switched = await switchRes.json() as { ok: boolean; workspace: { kind: string; name: string } };
      assert.equal(switched.ok, true);
      assert.equal(switched.workspace.kind, 'git');
      assert.ok(existsSync(join(sidecarUserData, 'workspaces.json')), 'workspaces.json written to USER_DATA_DIR');
    });

    await check('Sprint 37.4.0 R4-E: compiled desktop sidecar exports a GRPO notebook with the bundled worker verifier block', async () => {
      assert.ok(existsSync(join(REPO_ROOT, 'dist', 'sidecar', 'forge-worker', 'forge_worker.py')), 'sidecar build copies the Forge worker');
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}`, Origin: 'tauri://localhost' };
      const exportRes = await fetch(`${baseUrl}/api/forge/notebook`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ target: 'colab', baseModel: 'Qwen/Qwen3-0.6B', recipe: 'grpo-lora' }),
      });
      const exported = await exportRes.json() as { ok?: boolean; code?: string; error?: string; downloadPath?: string };
      assert.equal(exportRes.status, 201, `GRPO export from the bundled sidecar: ${JSON.stringify(exported)}`);
      const nbRes = await fetch(`${baseUrl}${exported.downloadPath}`, { headers });
      assert.equal(nbRes.status, 200);
      const nb = await nbRes.text();
      assert.ok(nb.includes('def verify_exact_answer') && nb.includes('forge-portable-verifiers'), 'notebook embeds the worker verifier block');
    });

    await check('Desktop sidecar exits cleanly when parent stdin closes (--watch-parent)', async () => {
      const exitCode = await new Promise<number | null>((resolveExit) => {
        const timer = setTimeout(() => {
          sidecar?.kill();
          resolveExit(-1);
        }, 5000);
        sidecar!.once('exit', (code) => {
          clearTimeout(timer);
          resolveExit(code);
        });
        sidecar!.stdin?.end();
      });
      sidecar = null;
      assert.equal(exitCode, 0, `expected clean exit code 0, got ${exitCode}`);
    });

    await check('Sprint 12.4.0: Rust sidecar launcher resolves bundled Node 22 before system PATH', () => {
      const sidecarRs = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'src', 'sidecar.rs'), 'utf8');
      for (const token of [
        'pub fn resolve_node_binary(',
        'bundled-exe-dir',
        'bundled-resource-dir',
        'env-override',
        'system-path',
        'AGENT_OS_NODE_RUNTIME_SOURCE',
        'agent-os-node',
      ]) {
        assert.ok(sidecarRs.includes(token), `sidecar.rs missing ${token}`);
      }
      const libRs = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');
      assert.ok(libRs.includes('resolve_node_binary('), 'lib.rs must call resolve_node_binary');
      assert.ok(libRs.includes('get_node_runtime_info'), 'lib.rs must expose get_node_runtime_info');
    });
  } finally {
    if (sidecar) { try { sidecar.kill(); } catch { /* ignore */ } }
    if (blockerServer) { try { blockerServer.close(); } catch { /* ignore */ } }
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-desktop-runtime: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
