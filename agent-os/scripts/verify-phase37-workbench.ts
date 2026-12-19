#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.1.0 (PR 3 of 3) Integrated Verification —
 * Shared Execution Policy, Minimal Child Env, Unified Local MCP/CLI Gateway,
 * Scoped Loopback PTY (with instant kill on grant revocation),
 * Revocable Companion Thread Grants, Hosted Zero-Execution Enforcement,
 * and Symmetrical 135×135×28 Catalog Audit.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';
import {
  CompanionThreadGrantStore,
  ExecutionPolicyStore,
  auditAgentRoster,
  buildMinimalChildEnv,
} from '@agent-os-protocol/protocol-core';
import {
  McpGatewayError,
  applyMcpGatewaySync,
  listMcpGatewayClients,
  previewMcpGatewaySync,
  restoreMcpGatewayBackup,
} from '@agent-os/adapters';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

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

async function waitForPanelUrl(child: ChildProcess, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let buffer = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for panel server. Output:\n${buffer}`)), timeoutMs);
    const scan = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const match = buffer.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${match[1]}`);
      }
    };
    child.stdout?.on('data', scan);
    child.stderr?.on('data', scan);
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Panel server exited early with code ${code}. Output:\n${buffer}`));
    });
  });
}

async function main() {
  console.log('verify-phase37-workbench — Sprint 37.1.0 PR 3 of 3 integrated verification\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p37-pr3-'));
  let panelProc: ChildProcess | null = null;

  try {
    await check('ExecutionPolicyStore enforces surface denial, expiry, scope, revocation, and buildMinimalChildEnv strips secrets', () => {
      const store = new ExecutionPolicyStore();
      const ws = join(scratch, 'ws-policy');
      mkdirSync(ws, { recursive: true });

      assert.throws(() =>
        store.issueGrant({
          principal: 'remote-user',
          surface: 'hosted',
          workspaceDir: ws,
          target: 'pty',
          actions: ['pty:attach'],
        }),
      );
      assert.throws(() =>
        store.issueGrant({
          principal: 'legacy-user',
          surface: 'legacy',
          workspaceDir: ws,
          target: 'pty',
          actions: ['pty:attach'],
        }),
      );

      const grant = store.issueGrant({
        principal: 'local-op',
        surface: 'desktop',
        workspaceDir: ws,
        threadId: 'thr_1',
        target: 'pty',
        actions: ['pty:attach', 'pty:write'],
        ttlMs: 30_000,
        nowMs: 1_000,
      });

      assert.equal(
        store.evaluate({ grantId: grant.grantId, surface: 'desktop', workspaceDir: ws, threadId: 'thr_1', target: 'pty', action: 'pty:attach', nowMs: 2_000 }).allowed,
        true,
      );
      assert.equal(
        store.evaluate({ grantId: grant.grantId, surface: 'hosted', workspaceDir: ws, threadId: 'thr_1', target: 'pty', action: 'pty:attach', nowMs: 2_000 }).code,
        'HOSTED_EXECUTION_FORBIDDEN',
      );
      assert.equal(
        store.evaluate({ grantId: grant.grantId, surface: 'legacy', workspaceDir: ws, threadId: 'thr_1', target: 'pty', action: 'pty:attach', nowMs: 2_000 }).code,
        'LEGACY_SURFACE_FORBIDDEN',
      );
      assert.equal(
        store.evaluate({ grantId: grant.grantId, surface: 'desktop', workspaceDir: ws, threadId: 'thr_other', target: 'pty', action: 'pty:attach', nowMs: 2_000 }).code,
        'SCOPE_MISMATCH',
      );
      assert.equal(
        store.evaluate({ grantId: grant.grantId, surface: 'desktop', workspaceDir: ws, threadId: 'thr_1', target: 'pty', action: 'pty:attach', nowMs: 40_000 }).code,
        'GRANT_EXPIRED',
      );

      let fired = false;
      store.onRevoke((id) => {
        if (id === grant.grantId) fired = true;
      });
      store.revokeGrant(grant.grantId);
      assert.equal(fired, true);
      assert.equal(
        store.evaluate({ grantId: grant.grantId, surface: 'desktop', workspaceDir: ws, threadId: 'thr_1', target: 'pty', action: 'pty:attach', nowMs: 2_000 }).code,
        'GRANT_REVOKED',
      );

      const minEnv = buildMinimalChildEnv({
        PATH: '/usr/bin',
        HOME: '/home/dev',
        OPENAI_API_KEY: 'sk-super-secret-value-123456',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        GITHUB_TOKEN: 'ghp_secretvalue',
        CONCORDIUM_PRIVATE_KEY: 'deadbeef',
      });
      assert.equal(minEnv.PATH, '/usr/bin');
      assert.equal(minEnv.OPENAI_API_KEY, undefined);
      assert.equal(minEnv.ANTHROPIC_API_KEY, undefined);
      assert.equal(minEnv.GITHUB_TOKEN, undefined);
      assert.equal(minEnv.CONCORDIUM_PRIVATE_KEY, undefined);
    });

    await check('UnifiedMcpGateway blocks secrets, rejects previewDigest drift (409), backs up, applies, and restores losslessly', () => {
      const ws = join(scratch, 'ws-mcp');
      mkdirSync(join(ws, '.claude'), { recursive: true });
      const original = '{\n  "customKey": "keep-me"\n}\n';
      writeFileSync(join(ws, '.claude', 'settings.local.json'), original, 'utf8');

      const clients = listMcpGatewayClients(ws);
      assert.equal(clients.length, 5);
      assert.equal(clients.find((c) => c.id === 'claude')?.exists, true);

      // Secret literal blocked fail-closed
      assert.throws(
        () =>
          previewMcpGatewaySync({
            workspaceDir: ws,
            clientIds: ['claude'],
            extraEnv: { OPENAI_API_KEY: 'sk-live-1234567890abcdef' },
          }),
        (err: unknown) => err instanceof McpGatewayError && err.code === 'CONNECT_SECRET_EXPOSURE_BLOCKED',
      );

      const preview = previewMcpGatewaySync({ workspaceDir: ws, clientIds: ['claude', 'opencode'] });
      const store = new ExecutionPolicyStore();
      const grant = store.issueGrant({
        principal: 'local-op',
        surface: 'desktop',
        workspaceDir: ws,
        target: 'mcp-gateway',
        actions: ['cli-config:apply', 'cli-config:restore'],
      });

      // Drift rejected before write
      assert.throws(
        () =>
          applyMcpGatewaySync({
            workspaceDir: ws,
            clientIds: ['claude', 'opencode'],
            previewDigest: '0'.repeat(64),
            policyStore: store,
            grantId: grant.grantId,
            surface: 'desktop',
          }),
        (err: unknown) => err instanceof McpGatewayError && err.status === 409 && err.code === 'PREVIEW_DIGEST_MISMATCH',
      );

      const applied = applyMcpGatewaySync({
        workspaceDir: ws,
        clientIds: ['claude', 'opencode'],
        previewDigest: preview.previewDigest,
        policyStore: store,
        grantId: grant.grantId,
        surface: 'desktop',
      });
      assert.deepEqual(applied.appliedClients.sort(), ['claude', 'opencode']);
      const updated = JSON.parse(readFileSync(join(ws, '.claude', 'settings.local.json'), 'utf8')) as {
        customKey: string;
        mcpServers: Record<string, unknown>;
      };
      assert.equal(updated.customKey, 'keep-me');
      assert.ok('agent-os-governance' in updated.mcpServers);
      assert.ok(existsSync(join(ws, 'opencode.json')));

      const claudeBackup = applied.backups.find((b) => b.clientId === 'claude')?.backupPath;
      assert.ok(claudeBackup);
      restoreMcpGatewayBackup({
        workspaceDir: ws,
        clientId: 'claude',
        backupPath: claudeBackup!,
        policyStore: store,
        grantId: grant.grantId,
        surface: 'desktop',
      });
      assert.equal(readFileSync(join(ws, '.claude', 'settings.local.json'), 'utf8'), original);
    });

    await check('CompanionThreadGrantStore isolates scopes, denies direct execution/PTY/signing, and revokes immediately', () => {
      const cg = new CompanionThreadGrantStore();
      const grant = cg.createGrant({
        threadId: 'thr_mob',
        pairedPrincipal: 'did:ccd:testnet:phone',
        scopes: ['view_redacted_stream', 'request_pause_steer'],
        localAuthorizationGrantId: 'exg_local',
        ttlMs: 30_000,
        nowMs: 1_000,
      });
      assert.equal(grant.allowRemoteExecution, false);
      assert.equal(grant.directPtyAllowed, false);
      assert.equal(grant.directSigningAllowed, false);
      assert.equal(
        cg.verifyScope({ threadId: 'thr_mob', grantId: grant.grantId, pairedPrincipal: 'did:ccd:testnet:phone', scope: 'request_pause_steer', nowMs: 2_000 }).allowed,
        true,
      );
      assert.equal(
        cg.verifyScope({ threadId: 'thr_mob', grantId: grant.grantId, scope: 'request_pause_steer', requestedAction: 'pty:write', nowMs: 2_000 }).code,
        'COMPANION_EXECUTION_FORBIDDEN',
      );
      assert.equal(
        cg.verifyScope({ threadId: 'thr_mob', grantId: grant.grantId, scope: 'request_pause_steer', requestedAction: 'sign:receipt', nowMs: 2_000 }).code,
        'COMPANION_EXECUTION_FORBIDDEN',
      );
      cg.revokeGrant('thr_mob', grant.grantId);
      assert.equal(
        cg.verifyScope({ threadId: 'thr_mob', grantId: grant.grantId, scope: 'view_redacted_stream', nowMs: 2_000 }).code,
        'COMPANION_GRANT_REVOKED',
      );
    });

    await check('Live Panel server enforces scoped PTY WebSocket lifecycle, kill-on-revoke, and companion steer API', async () => {
      const userDataDir = join(scratch, 'panel-data');
      const wsDir = join(scratch, 'panel-ws');
      mkdirSync(userDataDir, { recursive: true });
      mkdirSync(wsDir, { recursive: true });

      panelProc = spawn(
        process.execPath,
        [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            AGENT_OS_USER_DATA_DIR: userDataDir,
            AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir,
            AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT,
            FAKE_SECRET_API_KEY: 'should-never-enter-pty-env',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const baseUrl = await waitForPanelUrl(panelProc);

      // Issue PTY execution grant
      const gRes = await fetch(`${baseUrl}/api/workbench/execution-grants`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          principal: 'local-operator',
          threadId: 'active-workspace',
          target: 'pty',
          actions: ['pty:attach', 'pty:write'],
        }),
      });
      assert.equal(gRes.status, 201);
      const { grant } = (await gRes.json()) as { grant: { grantId: string } };

      // Spawn scoped PTY session
      const sRes = await fetch(`${baseUrl}/api/pty/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadId: 'active-workspace', grantId: grant.grantId }),
      });
      assert.equal(sRes.status, 201);
      const { session } = (await sRes.json()) as { session: { sessionId: string } };

      // Attach WS, verify ready frame and close-on-revoke
      const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/api/pty/${session.sessionId}?grantId=${grant.grantId}`;
      const ws = new WebSocket(wsUrl);
      const closedPromise = new Promise<number>((resolveClose) => {
        ws.once('close', (code) => resolveClose(code));
      });
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error('PTY WS ready timeout')), 5_000);
        ws.on('message', (data) => {
          const frame = JSON.parse(String(data)) as { type?: string };
          if (frame.type === 'ready') {
            clearTimeout(timer);
            resolveReady();
          }
        });
        ws.once('error', rejectReady);
      });

      // Revoking the grant must immediately close the WS (1008)
      const delRes = await fetch(`${baseUrl}/api/workbench/execution-grants/${grant.grantId}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      const closeCode = await closedPromise;
      assert.equal(closeCode, 1008);

      // Companion grant create -> steer -> reject exec -> revoke
      const cgRes = await fetch(`${baseUrl}/api/workbench/threads/thr_live/companion-grants`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pairedPrincipal: 'did:ccd:testnet:mob',
          scopes: ['view_redacted_stream', 'request_pause_steer'],
          localAuthorizationGrantId: 'exg_local',
        }),
      });
      assert.equal(cgRes.status, 201);
      const { grant: cgGrant } = (await cgRes.json()) as { grant: { grantId: string } };

      const steerOk = await fetch(`${baseUrl}/api/workbench/threads/thr_live/companion-steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grantId: cgGrant.grantId, pairedPrincipal: 'did:ccd:testnet:mob', directive: 'pause' }),
      });
      assert.equal(steerOk.status, 200);

      const steerBlocked = await fetch(`${baseUrl}/api/workbench/threads/thr_live/companion-steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grantId: cgGrant.grantId, requestedAction: 'pty:write' }),
      });
      assert.equal(steerBlocked.status, 403);
    });

    await check('Symmetrical 135×135×28 catalog audit passes with zero drift and zero overlap violations', () => {
      const audit = auditAgentRoster({ rootDir: REPO_ROOT, maxJaccardOverlap: 0.55 });
      assert.equal(audit.ok, true, `Roster violations: ${JSON.stringify(audit.violations)}`);
      assert.equal(audit.agentCount, 135, `Expected 135 agents, got ${audit.agentCount}`);
      assert.equal(audit.skillCount, 135, `Expected 135 skills, got ${audit.skillCount}`);
      assert.equal(audit.presetCount, 28, `Expected 28 presets, got ${audit.presetCount}`);
      assert.ok(audit.agents.some((a) => a.slug === 'desktop-workbench-ux-architect'));
      assert.ok(audit.skills.some((s) => s.slug === 'tauri-workbench-ux-and-diff-ergonomics'));
    });
  } finally {
    const procToKill = panelProc as ChildProcess | null;
    if (procToKill && procToKill.exitCode === null && !procToKill.killed) {
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(resolveExit, 3_000);
        procToKill.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
        procToKill.kill();
      });
    }
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Windows handle release delay
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-phase37-workbench: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
