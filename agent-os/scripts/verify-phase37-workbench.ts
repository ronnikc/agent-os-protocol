#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.1.0 (PR 3 of 3) Integrated Verification —
 * Shared Execution Policy, Minimal Child Env, Unified Local MCP/CLI Gateway,
 * Scoped Loopback PTY (with instant kill on grant revocation),
 * Revocable Companion Thread Grants, Hosted Zero-Execution Enforcement,
 * and the Symmetrical Catalog Audit (now pinned at 141×141×31).
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  listMcpGatewayBackups,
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

function rawGet(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolveStatus, rejectStatus) => {
    const req = httpRequest(url, { method: 'GET', headers }, (res) => {
      res.resume();
      resolveStatus(res.statusCode ?? 0);
    });
    req.on('error', rejectStatus);
    req.end();
  });
}

/** Open a WS and resolve with either the HTTP status of a refused upgrade or the close code. */
function wsOutcome(url: string, options: WebSocket.ClientOptions = {}): Promise<{ refusedStatus?: number; closeCode?: number; ws?: WebSocket }> {
  return new Promise((resolveOutcome) => {
    const ws = new WebSocket(url, options);
    ws.once('unexpected-response', (_req, res) => {
      resolveOutcome({ refusedStatus: res.statusCode });
      ws.terminate();
    });
    ws.once('close', (code) => resolveOutcome({ closeCode: code }));
    ws.once('error', () => {
      // close/unexpected-response carry the outcome
    });
  });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

      // Fail-closed on missing or mismatched scope fields.
      const scoped = store.issueGrant({ principal: 'local-op', surface: 'desktop', workspaceDir: ws, threadId: 'thr_9', target: 'pty', actions: ['pty:attach'] });
      assert.equal(store.evaluate({ grantId: scoped.grantId, surface: 'desktop', workspaceDir: ws, target: 'pty', action: 'pty:attach' }).code, 'SCOPE_MISMATCH', 'omitted threadId must not bypass a thread-scoped grant');
      assert.equal(store.evaluate({ grantId: scoped.grantId, surface: 'desktop', workspaceDir: ws, threadId: 'thr_9', action: 'pty:attach' }).code, 'SCOPE_MISMATCH', 'omitted target must not bypass the target check');
      assert.equal(store.evaluate({ grantId: scoped.grantId, surface: 'local', workspaceDir: ws, threadId: 'thr_9', target: 'pty', action: 'pty:attach' }).code, 'SCOPE_MISMATCH', 'surface must match the grant');
      assert.equal(store.evaluate({ grantId: scoped.grantId, surface: 'desktop', workspaceDir: `${ws}-evil`, threadId: 'thr_9', target: 'pty', action: 'pty:attach' }).code, 'SCOPE_MISMATCH');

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

    await check('UnifiedMcpGateway: correct client files, runnable server, refuses unparseable/symlinked targets, atomic apply, manifest restore', async () => {
      const ws = join(scratch, 'ws-mcp');
      const codexHome = join(scratch, 'codex-home');
      const stateDir = join(scratch, 'mcp-state');
      mkdirSync(ws, { recursive: true });
      mkdirSync(codexHome, { recursive: true });
      const originalMcp = '{\n  "customKey": "keep-me",\n  "mcpServers": {\n    "other": { "command": "other-server" }\n  }\n}\n';
      writeFileSync(join(ws, '.mcp.json'), originalMcp, 'utf8');
      const originalToml = 'model = "o4"\n\n[mcp_servers.other]\ncommand = "x"\n';
      writeFileSync(join(codexHome, 'config.toml'), originalToml, 'utf8');
      const locations = { codexHome };
      const server = {
        command: process.execPath,
        args: [TSX_CLI, join(REPO_ROOT, 'packages', 'relay', 'src', 'lobby-mcp-server.ts'), '--stdio', '--lobby-url', 'http://127.0.0.1:9', '--agent-id', 'mcp-client'],
      };

      const clients = listMcpGatewayClients(ws, locations);
      assert.equal(clients.length, 6);
      assert.equal(clients.find((c) => c.id === 'claude')?.configRelPath, '.mcp.json');
      assert.equal(clients.find((c) => c.id === 'vscode')?.configRelPath, '.vscode/mcp.json');
      assert.equal(clients.find((c) => c.id === 'codex')?.scope, 'user');
      assert.equal(clients.find((c) => c.id === 'codex')?.configPath, join(codexHome, 'config.toml'));

      assert.throws(
        () => previewMcpGatewaySync({ workspaceDir: ws, clientIds: ['claude'], server, locations, extraEnv: { OPENAI_API_KEY: 'sk-live-1234567890abcdef' } }),
        (err: unknown) => err instanceof McpGatewayError && err.code === 'CONNECT_SECRET_EXPOSURE_BLOCKED',
      );

      // JSONC / broken config is refused, never replaced with {}.
      mkdirSync(join(ws, '.gemini'), { recursive: true });
      const jsonc = '{\n  // user comment\n  "theme": "dark"\n}\n';
      writeFileSync(join(ws, '.gemini', 'settings.json'), jsonc, 'utf8');
      assert.throws(
        () => previewMcpGatewaySync({ workspaceDir: ws, clientIds: ['gemini'], server, locations }),
        (err: unknown) => err instanceof McpGatewayError && err.code === 'CONFIG_UNPARSEABLE',
      );
      assert.equal(readFileSync(join(ws, '.gemini', 'settings.json'), 'utf8'), jsonc);

      // A symlinked config directory that escapes the workspace is refused.
      const outside = join(scratch, 'outside-cursor');
      mkdirSync(outside, { recursive: true });
      let symlinkCreated = false;
      try {
        symlinkSync(outside, join(ws, '.cursor'), 'dir');
        symlinkCreated = true;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
          console.log('    [note] symlink check skipped on Windows without symlink privilege');
        } else {
          throw err;
        }
      }
      if (symlinkCreated) {
        assert.throws(
          () => previewMcpGatewaySync({ workspaceDir: ws, clientIds: ['cursor'], server, locations }),
          (err: unknown) => err instanceof McpGatewayError && err.code === 'PATH_TRAVERSAL_BLOCKED',
        );
      }

      const ids = ['claude', 'codex', 'opencode'] as const;
      const preview = previewMcpGatewaySync({ workspaceDir: ws, clientIds: [...ids], server, locations });
      assert.equal(existsSync(join(ws, 'opencode.json')), false, 'dry-run must not create files');
      assert.equal(existsSync(stateDir), false, 'dry-run must not create backups');

      const store = new ExecutionPolicyStore();
      const grant = store.issueGrant({ principal: 'local-op', surface: 'desktop', workspaceDir: ws, target: 'mcp-gateway', actions: ['cli-config:apply', 'cli-config:restore'] });
      const applyArgs = { workspaceDir: ws, clientIds: [...ids], server, stateDir, locations, policyStore: store, grantId: grant.grantId, surface: 'desktop' as const };

      assert.throws(
        () => applyMcpGatewaySync({ ...applyArgs, previewDigest: '0'.repeat(64) }),
        (err: unknown) => err instanceof McpGatewayError && err.status === 409 && err.code === 'PREVIEW_DIGEST_MISMATCH',
      );
      assert.throws(
        () => applyMcpGatewaySync({ ...applyArgs, previewDigest: preview.previewDigest, grantId: undefined }),
        (err: unknown) => err instanceof McpGatewayError && err.status === 403,
      );

      const applied = applyMcpGatewaySync({ ...applyArgs, previewDigest: preview.previewDigest });
      assert.deepEqual([...applied.appliedClients].sort(), ['claude', 'codex', 'opencode']);
      const mcp = JSON.parse(readFileSync(join(ws, '.mcp.json'), 'utf8')) as { customKey: string; mcpServers: Record<string, { command: string; args: string[] }> };
      assert.equal(mcp.customKey, 'keep-me');
      assert.ok(mcp.mcpServers.other, 'other servers preserved');
      assert.equal(mcp.mcpServers['agent-os-governance'].command, process.execPath);
      const opencode = JSON.parse(readFileSync(join(ws, 'opencode.json'), 'utf8')) as { mcp: Record<string, { type: string; command: string[] }> };
      assert.equal(opencode.mcp['agent-os-governance'].type, 'local');
      assert.equal(opencode.mcp['agent-os-governance'].command[0], process.execPath);
      const toml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
      assert.ok(toml.startsWith(originalToml.trimEnd()), 'existing TOML preserved byte-for-byte');
      assert.ok(toml.includes('[mcp_servers.agent-os-governance]'));
      assert.ok(toml.includes(`command = ${JSON.stringify(process.execPath)}`));
      assert.equal(readdirSync(ws).some((f) => f.includes('backup') || f.includes('agent-os-tmp')), false, 'no backups or temp files in the workspace');

      // Idempotent: a second preview changes nothing.
      const again = previewMcpGatewaySync({ workspaceDir: ws, clientIds: [...ids], server, locations });
      assert.equal(again.clients.every((c) => !c.changed), true);

      // The registered server really speaks MCP over stdio.
      const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'pipe'] });
      const reply = await new Promise<string>((resolveReply, rejectReply) => {
        let buf = '';
        const timer = setTimeout(() => rejectReply(new Error(`no MCP reply: ${buf}`)), 15_000);
        child.stdout.on('data', (c: Buffer) => {
          buf += c.toString('utf8');
          if (buf.includes('\n')) {
            clearTimeout(timer);
            resolveReply(buf.split('\n')[0]);
          }
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`);
      });
      child.kill();
      const toolsReply = JSON.parse(reply) as { result?: { tools?: Array<{ name: string }> } };
      assert.ok(toolsReply.result?.tools?.some((t) => t.name === 'request_approval'), 'gateway server exposes Agent OS MCP tools');

      // Restore: edited-after-apply is refused unless forced; created files are removed.
      assert.equal(listMcpGatewayBackups(stateDir, ws)[0]?.backupId, applied.backupId);
      writeFileSync(join(ws, 'opencode.json'), '{"edited": true}\n', 'utf8');
      assert.throws(
        () => restoreMcpGatewayBackup({ workspaceDir: ws, backupId: applied.backupId, stateDir, locations, policyStore: store, grantId: grant.grantId, surface: 'desktop' }),
        (err: unknown) => err instanceof McpGatewayError && err.code === 'CONFIG_CHANGED_SINCE_APPLY',
      );
      assert.ok(readFileSync(join(ws, '.mcp.json'), 'utf8').includes('agent-os-governance'), 'refused restore touched nothing');
      const restored = restoreMcpGatewayBackup({ workspaceDir: ws, backupId: applied.backupId, force: true, stateDir, locations, policyStore: store, grantId: grant.grantId, surface: 'desktop' });
      assert.equal(restored.restored.length, 3);
      assert.equal(readFileSync(join(ws, '.mcp.json'), 'utf8'), originalMcp);
      assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), originalToml);
      assert.equal(existsSync(join(ws, 'opencode.json')), false, 'file created by apply is removed on restore');

      // Restore takes a backup id, never a path.
      assert.throws(
        () => restoreMcpGatewayBackup({ workspaceDir: ws, backupId: '../../.env', stateDir, locations, policyStore: store, grantId: grant.grantId, surface: 'desktop' }),
        (err: unknown) => err instanceof McpGatewayError && err.code === 'BACKUP_NOT_FOUND',
      );
    });

    await check('CompanionThreadGrantStore isolates scopes, requires the paired principal, rechecks local authorization, and revokes immediately', () => {
      let localValid = true;
      const cg = new CompanionThreadGrantStore({ localAuthorizer: () => localValid });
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
      const principal = 'did:ccd:testnet:phone';
      assert.equal(cg.verifyScope({ threadId: 'thr_mob', grantId: grant.grantId, pairedPrincipal: principal, scope: 'request_pause_steer', nowMs: 2_000 }).allowed, true);
      assert.equal(cg.verifyScope({ threadId: 'thr_mob', grantId: grant.grantId, scope: 'request_pause_steer', nowMs: 2_000 }).code, 'COMPANION_PRINCIPAL_MISMATCH', 'omitted principal must not bypass the check');
      assert.equal(cg.verifyScope({ threadId: 'thr_mob', grantId: grant.grantId, pairedPrincipal: principal, scope: 'request_pause_steer', requestedAction: 'pty:write', nowMs: 2_000 }).code, 'COMPANION_EXECUTION_FORBIDDEN');
      assert.equal(cg.verifyScope({ threadId: 'thr_mob', grantId: grant.grantId, pairedPrincipal: principal, scope: 'request_pause_steer', requestedAction: 'sign:receipt', nowMs: 2_000 }).code, 'COMPANION_EXECUTION_FORBIDDEN');
      localValid = false;
      assert.equal(cg.verifyScope({ threadId: 'thr_mob', grantId: grant.grantId, pairedPrincipal: principal, scope: 'view_redacted_stream', nowMs: 2_000 }).code, 'COMPANION_GRANT_REVOKED', 'revoked local authorization ends companion access');
      assert.throws(() => cg.createGrant({ threadId: 'thr_mob', pairedPrincipal: principal, scopes: ['view_redacted_stream'], localAuthorizationGrantId: 'exg_dead' }), /COMPANION_SCOPE_DENIED/);
      localValid = true;
      assert.equal(cg.revokeByLocalAuthorization('exg_local'), 1);
      assert.equal(cg.verifyScope({ threadId: 'thr_mob', grantId: grant.grantId, pairedPrincipal: principal, scope: 'view_redacted_stream', nowMs: 2_000 }).code, 'COMPANION_GRANT_REVOKED');
    });

    await check('Live Panel server: guarded upgrades, grant-bound attach, env scrub, tree kill on revoke, idle reap, companion bound to an exec grant', async () => {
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
            AGENT_OS_PTY_IDLE_REAP_MS: '1500',
            FAKE_SECRET_API_KEY: 'should-never-enter-pty-env',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let panelOut = '';
      panelProc.stdout?.on('data', (c: Buffer) => {
        panelOut += c.toString('utf8');
      });
      const baseUrl = await waitForPanelUrl(panelProc);
      const wsBase = baseUrl.replace(/^http/, 'ws');
      // Issuing an execution grant is the operator's call: pair with the printed one-time code first.
      let operatorSession = '';
      for (const deadline = Date.now() + 20_000; !operatorSession && Date.now() < deadline; ) {
        const code = /\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/.exec(panelOut)?.[1];
        if (code) {
          const pr = await fetch(`${baseUrl}/api/workbench/operator/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: baseUrl }, body: JSON.stringify({ code }) });
          const pj = (await pr.json().catch(() => ({}))) as { operatorSession?: string };
          if (pr.status === 200 && typeof pj.operatorSession === 'string') operatorSession = pj.operatorSession;
        }
        if (!operatorSession) await sleep(200);
      }
      assert.ok(operatorSession, 'operator pairs with the printed code');
      const agentGrant = await fetch(`${baseUrl}/api/workbench/execution-grants`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ threadId: 'active-workspace', target: 'pty', actions: ['pty:attach', 'pty:write'] }),
      });
      assert.equal(agentGrant.status, 403, 'an unpaired loopback client cannot issue itself an execution grant');
      assert.equal(((await agentGrant.json()) as { code?: string }).code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');
      const post = (path: string, body: unknown) =>
        fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: baseUrl, 'X-Agent-OS-Operator-Session': operatorSession },
          body: JSON.stringify(body),
        });
      const issuePtyGrant = async () => {
        const res = await post('/api/workbench/execution-grants', {
          principal: 'local-operator',
          surface: 'desktop', // client-asserted surface is ignored
          threadId: 'active-workspace',
          target: 'pty',
          actions: ['pty:attach', 'pty:write'],
        });
        assert.equal(res.status, 201);
        return ((await res.json()) as { grant: { grantId: string; surface: string } }).grant;
      };

      // Grant issuance: server surface, grantable targets only, workspace pinned.
      const grant = await issuePtyGrant();
      assert.equal(grant.surface, 'local', 'grant surface comes from the server, not the request');
      assert.equal((await post('/api/workbench/execution-grants', { target: '*', actions: ['pty:write'] })).status, 400);
      assert.equal((await post('/api/workbench/execution-grants', { target: 'pty', actions: ['cli-config:apply'] })).status, 400);
      assert.equal((await post('/api/workbench/execution-grants', { target: 'pty', actions: ['pty:attach'], workspaceDir: scratch })).status, 403, 'foreign workspace is refused');

      // Cross-origin / rebinding requests are refused on reads and upgrades alike.
      assert.equal(await rawGet(`${baseUrl}/api/workbench/execution-grants`, { Host: 'evil.test:4800' }), 403);
      assert.equal(await rawGet(`${baseUrl}/api/pty/sessions`, { Origin: 'https://evil.test' }), 403);

      const sRes = await post('/api/pty/sessions', { threadId: 'active-workspace', grantId: grant.grantId });
      assert.equal(sRes.status, 201);
      const { session } = (await sRes.json()) as { session: { sessionId: string } };
      const listed = (await (await fetch(`${baseUrl}/api/pty/sessions`)).json()) as { data: Array<Record<string, unknown>> };
      assert.ok(listed.data.length >= 1);
      assert.equal(listed.data.every((s) => !('grantId' in s)), true, 'session list never discloses grant ids');

      const sessionUrl = `${wsBase}/api/pty/${session.sessionId}`;
      assert.equal((await wsOutcome(`${sessionUrl}?grantId=${grant.grantId}`, { origin: 'https://evil.test' })).refusedStatus, 403, 'foreign Origin upgrade refused');
      assert.equal((await wsOutcome(`${sessionUrl}?grantId=${grant.grantId}`, { headers: { Host: 'evil.test' } })).refusedStatus, 403, 'foreign Host upgrade refused');
      assert.equal((await wsOutcome(sessionUrl)).closeCode, 1008, 'attach without a grant is refused');
      const otherGrant = await issuePtyGrant();
      assert.equal((await wsOutcome(`${sessionUrl}?grantId=${otherGrant.grantId}`)).closeCode, 1008, 'attach with a different grant is refused');

      const ws = new WebSocket(`${sessionUrl}?grantId=${grant.grantId}`);
      let output = '';
      const closedPromise = new Promise<number>((resolveClose) => ws.once('close', (code) => resolveClose(code)));
      ws.on('message', (data) => {
        const frame = JSON.parse(String(data)) as { type?: string; data?: string };
        if (frame.type === 'output' && frame.data) output += frame.data;
      });
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error('PTY WS ready timeout')), 5_000);
        ws.on('message', (data) => {
          if ((JSON.parse(String(data)) as { type?: string }).type === 'ready') {
            clearTimeout(timer);
            resolveReady();
          }
        });
        ws.once('error', rejectReady);
      });
      const waitFor = async (needle: string, ms = 5_000) => {
        const until = Date.now() + ms;
        while (!output.includes(needle)) {
          if (Date.now() > until) throw new Error(`timed out waiting for ${needle}; output so far: ${output.slice(-500)}`);
          await sleep(50);
        }
      };

      if (process.platform !== 'win32') {
        ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
        ws.send(JSON.stringify({ type: 'input', data: 'env; echo ENV_DONE\n' }));
        await waitFor('ENV_DONE');
        assert.equal(output.includes('should-never-enter-pty-env'), false, 'secrets never reach the PTY env');
        assert.equal(output.includes('resize'), false, 'control frames are not written to the shell');
        ws.send(JSON.stringify({ type: 'input', data: 'sleep 4242 & echo "BG_PID=$!"\n' }));
        await waitFor('BG_PID=');
        const bgPid = Number(/BG_PID=(\d+)/.exec(output)?.[1]);
        assert.ok(bgPid > 0 && processAlive(bgPid));

        const delRes = await fetch(`${baseUrl}/api/workbench/execution-grants/${grant.grantId}`, { method: 'DELETE' });
        assert.equal(delRes.status, 200);
        assert.equal(await closedPromise, 1008);
        const until = Date.now() + 5_000;
        while (processAlive(bgPid) && Date.now() < until) await sleep(100);
        assert.equal(processAlive(bgPid), false, 'background children die with the session on revoke');
      } else {
        await fetch(`${baseUrl}/api/workbench/execution-grants/${grant.grantId}`, { method: 'DELETE' });
        assert.equal(await closedPromise, 1008);
      }

      // A detached session with no client is reaped after the idle window.
      const reapRes = await post('/api/pty/sessions', { threadId: 'active-workspace', grantId: otherGrant.grantId });
      assert.equal(reapRes.status, 201);
      const reapId = ((await reapRes.json()) as { session: { sessionId: string } }).session.sessionId;
      const reapUntil = Date.now() + 8_000;
      let reaped = false;
      while (Date.now() < reapUntil) {
        const rows = ((await (await fetch(`${baseUrl}/api/pty/sessions`)).json()) as { data: Array<{ sessionId: string; status?: string }> }).data;
        const row = rows.find((r) => r.sessionId === reapId);
        if (!row || row.status !== 'running') {
          reaped = true;
          break;
        }
        await sleep(200);
      }
      assert.ok(reaped, 'idle detached PTY session is reaped');

      // Companion grants must name a live "companion" execution grant for that thread.
      const pr = 'did:ccd:testnet:mob';
      assert.equal(
        (await post('/api/workbench/threads/thr_live/companion-grants', { pairedPrincipal: pr, scopes: ['view_redacted_stream'] })).status,
        400,
        'companion grant without a local authorization is refused',
      );
      assert.equal(
        (await post('/api/workbench/threads/thr_live/companion-grants', { pairedPrincipal: pr, scopes: ['view_redacted_stream'], localAuthorizationGrantId: 'exg_local' })).status,
        403,
        'a made-up local authorization id is refused',
      );
      const exRes = await post('/api/workbench/execution-grants', { threadId: 'thr_live', target: 'companion', actions: ['companion:view', 'companion:steer'] });
      assert.equal(exRes.status, 201);
      const exGrant = ((await exRes.json()) as { grant: { grantId: string } }).grant;
      const cgRes = await post('/api/workbench/threads/thr_live/companion-grants', {
        pairedPrincipal: pr,
        scopes: ['view_redacted_stream', 'request_pause_steer'],
        localAuthorizationGrantId: exGrant.grantId,
      });
      assert.equal(cgRes.status, 201);
      const { grant: cgGrant } = (await cgRes.json()) as { grant: { grantId: string } };
      assert.equal((await post('/api/workbench/threads/thr_live/companion-steer', { grantId: cgGrant.grantId, pairedPrincipal: pr, directive: 'pause' })).status, 200);
      assert.equal((await post('/api/workbench/threads/thr_live/companion-steer', { grantId: cgGrant.grantId, directive: 'pause' })).status, 403, 'steer without the paired principal is refused');
      assert.equal((await post('/api/workbench/threads/thr_live/companion-steer', { grantId: cgGrant.grantId, pairedPrincipal: pr, requestedAction: 'pty:write' })).status, 403);
      assert.equal((await fetch(`${baseUrl}/api/workbench/execution-grants/${exGrant.grantId}`, { method: 'DELETE' })).status, 200);
      assert.equal((await post('/api/workbench/threads/thr_live/companion-steer', { grantId: cgGrant.grantId, pairedPrincipal: pr, directive: 'pause' })).status, 403, 'revoking the local exec grant ends companion access');
    });

    await check('Symmetrical 141×141×31 catalog audit passes with zero drift and zero overlap violations', () => {
      const audit = auditAgentRoster({ rootDir: REPO_ROOT, maxJaccardOverlap: 0.55 });
      assert.equal(audit.ok, true, `Roster violations: ${JSON.stringify(audit.violations)}`);
      // Exact counts: the catalog is a closed, audited set (Sprint 37.4.0 added 2 Feast/Formal roles + 1 preset).
      assert.equal(audit.agentCount, 141, `Expected 141 agents, got ${audit.agentCount}`);
      assert.equal(audit.skillCount, 141, `Expected 141 skills, got ${audit.skillCount}`);
      assert.equal(audit.presetCount, 31, `Expected 31 presets, got ${audit.presetCount}`);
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
