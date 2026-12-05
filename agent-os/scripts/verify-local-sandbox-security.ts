#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 5.5.0 — Automated Local Sandbox & Desktop Sidecar Red-Team Security Suite.
 *
 * Negative attack vectors:
 * 1. Path traversal (`../../.ssh/id_rsa`, Windows `..\\..\\win.ini`, absolute path escape).
 * 2. Symlink escape inside a workspace (symlinks targeting outside host root are skipped/never copied).
 * 3. Secret env probing & stdout redaction inside sandboxed child process.
 * 4. Cross-origin localhost CSRF (`Origin: https://attacker.example`, `Sec-Fetch-Site: cross-site`) → 403.
 * 5. Unauthenticated loopback API access → 401.
 * 6. Wallet handoff private-key/seed rejection (400) & replay blocking (401).
 * 7. Runaway child process tree killed cleanly on timeout.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  LocalSnapshotSandbox,
  assertInsideRoot,
  runSandboxedCommand,
} from '@agent-os/local-sandbox';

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

async function waitForReady(child: ChildProcess, timeoutMs = 15_000): Promise<{ panelPort: number; token: string }> {
  return new Promise((resolveReady, rejectReady) => {
    let out = '';
    const timer = setTimeout(() => rejectReady(new Error(`Timeout waiting for sidecar. Output:\n${out}`)), timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      for (const line of out.split(/\r?\n/)) {
        if (line.startsWith('AGENT_OS_READY:')) {
          clearTimeout(timer);
          const parsed = JSON.parse(line.slice('AGENT_OS_READY:'.length)) as { panelPort: number; token: string };
          resolveReady(parsed);
          return;
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Sidecar exited early (${code}):\n${out}`));
    });
  });
}

async function main() {
  console.log('verify-local-sandbox-security — Phase 5 Sprint 5.5.0 red-team security checks\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-s550-sec-'));
  const secretHostFile = join(scratch, 'host-secret.txt');
  const workspaceDir = join(scratch, 'victim-workspace');
  const sandboxesDir = join(scratch, 'sandboxes');
  const userDataDir = join(scratch, 'user-data');
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(secretHostFile, 'TOP-SECRET-SSH-KEY-MATERIAL\n', 'utf8');
  writeFileSync(join(workspaceDir, 'safe.txt'), 'safe content\n', 'utf8');

  let sidecar: ChildProcess | null = null;

  try {
    await check('Red-team 1: Path traversal variants (POSIX, Windows, absolute) all rejected', () => {
      for (const bad of ['../../.ssh/id_rsa', '..\\..\\Windows\\win.ini', 'a/../../outside.txt', '/etc/passwd']) {
        assert.throws(() => assertInsideRoot(workspaceDir, bad), `expected rejection for ${bad}`);
      }
    });

    await check('Red-team 2: Out-of-root symlink inside workspace is never snapshotted or leaked', () => {
      const linkPath = join(workspaceDir, 'evil-link.txt');
      let symlinkCreated = false;
      try {
        symlinkSync(secretHostFile, linkPath);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may disallow unprivileged file symlinks; still verify snapshot safety
      }
      const sbx = new LocalSnapshotSandbox({
        taskId: 'sec-symlink-01',
        hostWorkspaceDir: workspaceDir,
        sandboxesBaseDir: sandboxesDir,
      });
      sbx.provision();
      assert.equal(existsSync(join(sbx.sandboxWorkDir, 'safe.txt')), true);
      if (symlinkCreated) {
        assert.equal(existsSync(join(sbx.sandboxWorkDir, 'evil-link.txt')), false, 'symlink pointing outside workspace must not be copied');
      }
      sbx.destroy();
    });

    await check('Red-team 3: Sandboxed child cannot read host BYOK secrets from env & stdout redacts leaked tokens', async () => {
      const canary = 'sk-ant-api03-redteamCanaryToken99999999999999999999';
      const prev = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = canary;
      try {
        const res = await runSandboxedCommand({
          command: process.execPath,
          args: ['-e', `console.log(JSON.stringify({ envKey: process.env.ANTHROPIC_API_KEY ?? null, echo: "${canary}" }))`],
          sandboxWorkDir: workspaceDir,
          useNativeConfinement: false,
        });
        assert.equal(res.exitCode, 0);
        assert.equal(res.stdout.includes(canary), false, 'secret token in stdout must be redacted');
        assert.ok(res.stdout.includes('"envKey":null'), 'ANTHROPIC_API_KEY must be absent from sandboxed env');
      } finally {
        if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = prev;
      }
    });

    await check('Red-team 4: Runaway child process is terminated cleanly on timeout', async () => {
      const res = await runSandboxedCommand({
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        sandboxWorkDir: workspaceDir,
        timeoutMs: 250,
        useNativeConfinement: false,
      });
      assert.equal(res.timedOut, true);
    });

    // Ensure compiled sidecar exists before live HTTP red-team checks
    const sidecarEntry = join(REPO_ROOT, 'dist', 'sidecar', 'agent-os-panel-server.mjs');
    if (!existsSync(sidecarEntry)) {
      execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'build-desktop-sidecar.mjs')], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
    }

    sidecar = spawn(
      process.execPath,
      [sidecarEntry, '--desktop', '--no-relay', '--port', '0', '--watch-parent'],
      {
        cwd: scratch,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          AGENT_OS_DESKTOP_MODE: '1',
          AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT,
          AGENT_OS_USER_DATA_DIR: userDataDir,
          AGENT_OS_ACTIVE_WORKSPACE_DIR: workspaceDir,
        },
      },
    );
    const { panelPort, token } = await waitForReady(sidecar);
    const base = `http://127.0.0.1:${panelPort}`;

    await check('Red-team 5: Unauthenticated loopback calls rejected (401) and cross-origin CSRF rejected (403)', async () => {
      for (const route of ['/api/desktop/secrets', '/api/sandbox/capabilities', '/api/workspaces']) {
        const noAuth = await fetch(`${base}${route}`);
        assert.equal(noAuth.status, 401, `${route} without token must return 401`);

        const evilOrigin = await fetch(`${base}${route}`, {
          headers: { Authorization: `Bearer ${token}`, Origin: 'https://attacker.example' },
        });
        assert.equal(evilOrigin.status, 403, `${route} with foreign Origin must return 403`);

        const crossSite = await fetch(`${base}${route}`, {
          headers: { Authorization: `Bearer ${token}`, 'Sec-Fetch-Site': 'cross-site' },
        });
        assert.equal(crossSite.status, 403, `${route} with cross-site fetch must return 403`);
      }
    });

    await check('Red-team 6: Vault API never returns raw secret & wallet handoff rejects private keys + replays', async () => {
      const secretVal = 'sk-proj-redteamVaultKey8888888888888888';
      const saveRes = await fetch(`${base}/api/desktop/secrets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'tauri://localhost' },
        body: JSON.stringify({ provider: 'openai', secret: secretVal }),
      });
      assert.equal(saveRes.status, 200);
      const listText = await (await fetch(`${base}/api/desktop/secrets`, {
        headers: { Authorization: `Bearer ${token}`, Origin: 'tauri://localhost' },
      })).text();
      assert.equal(listText.includes(secretVal), false, 'raw secret must never be returned by GET /api/desktop/secrets');
      assert.equal(readFileSync(join(userDataDir, 'vault.enc.json'), 'utf8').includes(secretVal), false);

      // Start wallet handoff
      const startRes = await (await fetch(`${base}/api/wallet-handoff/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'tauri://localhost' },
        body: JSON.stringify({ action: 'concordium_sign' }),
      })).json() as { nonce: string };
      assert.ok(startRes.nonce);

      // Attempt private key exfil -> 400
      const badComplete = await fetch(`${base}/api/wallet-handoff/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${panelPort}` },
        body: JSON.stringify({ nonce: startRes.nonce, privateKey: '0xdeadbeef' }),
      });
      assert.equal(badComplete.status, 400);

      // Valid completion -> 200
      const okComplete = await fetch(`${base}/api/wallet-handoff/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${panelPort}` },
        body: JSON.stringify({ nonce: startRes.nonce, txHash: 'c'.repeat(64) }),
      });
      assert.equal(okComplete.status, 200);

      // Replay attempt -> 401
      const replay = await fetch(`${base}/api/wallet-handoff/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${panelPort}` },
        body: JSON.stringify({ nonce: startRes.nonce, txHash: 'd'.repeat(64) }),
      });
      assert.equal(replay.status, 401);
    });
  } finally {
    if (sidecar) {
      sidecar.stdin?.end();
      const closed = new Promise<void>((resolveClose) => {
        if (sidecar!.exitCode !== null || sidecar!.killed) return resolveClose();
        const timer = setTimeout(resolveClose, 3000);
        sidecar!.once('close', () => {
          clearTimeout(timer);
          resolveClose();
        });
      });
      try { sidecar.kill(); } catch { /* ignore */ }
      await closed;
    }
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best-effort temp cleanup on Windows */
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-local-sandbox-security: all red-team checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
