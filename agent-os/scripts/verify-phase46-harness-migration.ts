#!/usr/bin/env tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.4 (T18) — One-Click Harness Migration (`agent-os migrate`) Verification.
 *
 * Proves:
 * 1. [CI-FIXTURE] Full format scanning across CLAUDE.md, .claude/, .cursor/rules, .cursorrules,
 *    AGENTS.md, .github/copilot-instructions.md, GEMINI.md, MCP JSON manifests, custom skills/
 *    commands/agents + graceful reporting of malformed/unsupported files.
 * 2. [CI-FIXTURE] Strict safety exclusions: NEVER copies API keys, bearer tokens, env secrets, or
 *    session cookies into preview/output/backup; NEVER auto-executes commands or MCP servers
 *    (`enabled: false, autoStart: false, reviewRequired: true`); NEVER transfers third-party
 *    subscriptions (`entitlementsTransferred: false`).
 * 3. [CI-FIXTURE] Explicit human approval gate, preview-drift refusal (`409`), conflict policies
 *    (`fail-on-conflict`, `skip`, `backup-and-overwrite`), idempotent rerun (0 writes), and
 *    transactional backup + rollback restoring exact prior bytes.
 * 4. [NATIVE-CANDIDATE] Real CLI execution (`node bin/agent-os.mjs migrate`) preview, refusal of
 *    `--apply` without `--approve-digest`, apply with approved digest, idempotent rerun & rollback.
 * 5. [CI-FIXTURE] Desktop (`/api/migrate/*`) and Hosted (`/api/v1/agent-lobby/lobbies/:id/migrate/*`)
 *    HTTP routes enforce RBAC, SRE gate, secret stripping, explicit approval & SQLite restart recovery.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  HarnessMigrationError,
  applyHarnessMigration,
  listHarnessMigrationBackups,
  previewHarnessMigration,
  rollbackHarnessMigration,
} from '@agent-os/adapters';
import { SqliteLobbyStore } from '@agent-os/lobby-server';
import { handleHostedMigrateRoutes } from '../../packages/lobby-server/src/routes/migrate-routes.js';
import { handleDesktopMigrateRoutes } from './panel-routes/migrate-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    failed += 1;
  }
}

const SECRET_ANTHROPIC = 'sk-ant-api03-TESTSECRET9876543210ABCDEF';
const SECRET_OPENAI = 'sk-proj-TESTSECRET112233445566778899';
const SECRET_COOKIE = 'session_id=SUPER_SECRET_COOKIE_VAL_999';
const SECRET_GH = 'ghp_1234567890abcdef1234567890abcdef1234';

function seedFixtureWorkspaceSafe(dir: string): void {
  mkdirSync(join(dir, '.vscode'), { recursive: true });
  mkdirSync(join(dir, '.claude', 'commands'), { recursive: true });
  mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
  mkdirSync(join(dir, '.cursor', 'rules'), { recursive: true });
  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'skills'), { recursive: true });

  writeFileSync(
    join(dir, 'CLAUDE.md'),
    `# Claude Project Instructions\nAlways run unit tests.\nANTHROPIC_API_KEY=${SECRET_ANTHROPIC}\nCookie: ${SECRET_COOKIE}\n`,
  );
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents Guide\nKeep PRs atomic.\n');
  writeFileSync(join(dir, 'GEMINI.md'), '# Gemini Guide\nVerify build cleanly.\n');
  writeFileSync(join(dir, '.cursorrules'), 'Prefer TypeScript strict mode.\n');
  writeFileSync(join(dir, '.cursor', 'rules', 'security.mdc'), 'Never disable CSP.\n');
  writeFileSync(join(dir, '.github', 'copilot-instructions.md'), 'Use Apache-2.0 headers.\n');
  writeFileSync(join(dir, '.claude', 'commands', 'release.md'), 'Run release checks manually.\n');
  writeFileSync(join(dir, '.claude', 'agents', 'reviewer.md'), 'Review diffs thoroughly.\n');
  writeFileSync(join(dir, 'skills', 'audit.md'), '# Audit Skill\nInspect logs.\n');
  writeFileSync(
    join(dir, '.claude', 'settings.json'),
    JSON.stringify({
      permissions: { allow: ['Read'] },
      apiKey: SECRET_OPENAI,
      sessionCookie: SECRET_COOKIE,
    }),
  );
  writeFileSync(
    join(dir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github', `--token=${SECRET_GH}`],
          env: { GITHUB_TOKEN: SECRET_GH },
        },
      },
    }),
  );
  writeFileSync(join(dir, '.vscode', 'mcp.json'), '{ malformed json');
  writeFileSync(join(dir, '.cursor', 'rules', 'binary.bin'), Buffer.from([0, 1, 2, 3, 0]));
}

function makeMockCtx(method: string, path: string, body: Record<string, unknown> = {}): {
  ctx: PanelRouteContext;
  getResult: () => { status: number; body: any };
} {
  let result = { status: 0, body: null as any };
  const url = new URL(`http://127.0.0.1:4190${path}`);
  const ctx: PanelRouteContext = {
    req: { method, url: path, headers: { host: '127.0.0.1:4190' } } as any,
    res: { headersSent: false } as any,
    url,
    path: url.pathname,
    method,
    parseBody: async () => body,
    sendJson: (_res, data, status = 200) => {
      result = { status, body: data };
    },
    broadcastWs: () => {},
    isAllowedLocalMutation: () => true,
    matchRoute: () => null,
  };
  return { ctx, getResult: () => result };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 46 Sprint 46.0.4 (T18) — One-Click Harness Migration Verification ===');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-p46-mig-'));

  try {
    await check('[CI-FIXTURE] Scans all documented formats, strips every secret/cookie, disables MCP & reports malformed items', () => {
      const ws = join(tmp, 'ws-1');
      seedFixtureWorkspaceSafe(ws);

      const preview = previewHarnessMigration(ws);
      assert.equal(preview.autoExecuted, false);
      assert.equal(preview.entitlementsTransferred, false);
      assert.ok(preview.entitlementNotices.length >= 2);

      for (const fmt of [
        'claude-md',
        'agents-md',
        'gemini-md',
        'cursorrules',
        'cursor-rule',
        'copilot-instructions',
        'claude-settings',
        'claude-command',
        'claude-agent',
        'custom-skill',
        'mcp-manifest',
      ]) {
        assert.ok(preview.detectedFormats.includes(fmt as any), `expected format ${fmt}`);
      }

      // Every single secret MUST be absent from the entire serialized preview!
      const serialized = JSON.stringify(preview);
      for (const rawSecret of [SECRET_ANTHROPIC, SECRET_OPENAI, SECRET_COOKIE, SECRET_GH]) {
        assert.ok(!serialized.includes(rawSecret), `leaked raw secret ${rawSecret.slice(0, 10)} in preview!`);
      }
      assert.ok(preview.excludedSecrets.length >= 4, 'recorded excluded secret notices');
      assert.ok(preview.unsupportedItems.length >= 2, 'reported malformed JSON & binary files cleanly');

      // Every imported MCP server starts disabled & pending review
      assert.equal(preview.mcpServers.length, 1);
      assert.equal(preview.mcpServers[0]!.enabled, false);
      assert.equal(preview.mcpServers[0]!.autoStart, false);
      assert.equal(preview.mcpServers[0]!.reviewRequired, true);
      assert.deepEqual(preview.mcpServers[0]!.requiredEnvVarNames, ['GITHUB_TOKEN']);
    });

    await check('[CI-FIXTURE] Approval gate, drift refusal, conflict policies, idempotent rerun & transactional rollback', () => {
      const ws = join(tmp, 'ws-2');
      seedFixtureWorkspaceSafe(ws);
      const preview = previewHarnessMigration(ws);

      // 1. Refuses apply without explicitApproval=true
      assert.throws(
        () =>
          applyHarnessMigration({
            sourceDir: ws,
            explicitApproval: false,
            approvedPreviewDigestSha256: preview.previewDigestSha256,
            actor: 'op-1',
          }),
        (err: unknown) => err instanceof HarnessMigrationError && err.code === 'MIGRATE_APPROVAL_REQUIRED',
      );
      assert.ok(!existsSync(join(ws, '.agent-os', 'migrated')), 'zero writes on refused approval');

      // 2. Refuses stale digest
      assert.throws(
        () =>
          applyHarnessMigration({
            sourceDir: ws,
            explicitApproval: true,
            approvedPreviewDigestSha256: '0'.repeat(64),
            actor: 'op-1',
          }),
        (err: unknown) => err instanceof HarnessMigrationError && err.code === 'MIGRATE_PREVIEW_DRIFT',
      );

      // 3. Apply succeeds with backup & zero leaked secrets on disk
      const applied = applyHarnessMigration({
        sourceDir: ws,
        explicitApproval: true,
        approvedPreviewDigestSha256: preview.previewDigestSha256,
        actor: 'op-1',
      });
      assert.equal(applied.idempotentNoOp, false);
      assert.ok(applied.backupId);
      assert.ok(applied.writtenFiles.length >= 5);
      const instructionsOnDisk = readFileSync(join(ws, '.agent-os', 'migrated', 'instructions.md'), 'utf8');
      assert.ok(!instructionsOnDisk.includes(SECRET_ANTHROPIC));
      assert.ok(!instructionsOnDisk.includes(SECRET_COOKIE));

      // 4. Idempotent rerun writes 0 files
      const preview2 = previewHarnessMigration(ws);
      assert.equal(preview2.changesCount, 0);
      const rerun = applyHarnessMigration({
        sourceDir: ws,
        explicitApproval: true,
        approvedPreviewDigestSha256: preview2.previewDigestSha256,
        actor: 'op-1',
      });
      assert.equal(rerun.idempotentNoOp, true);
      assert.equal(rerun.writtenFiles.length, 0);

      // 5. Conflict handling: modify target file locally, then test fail-on-conflict, skip, and backup-and-overwrite
      const instrPath = join(ws, '.agent-os', 'migrated', 'instructions.md');
      writeFileSync(instrPath, '# Operator custom edits\n');

      const failPreview = previewHarnessMigration(ws, { conflictPolicy: 'fail-on-conflict' });
      assert.equal(failPreview.conflictCount, 1);
      assert.throws(
        () =>
          applyHarnessMigration({
            sourceDir: ws,
            explicitApproval: true,
            approvedPreviewDigestSha256: failPreview.previewDigestSha256,
            actor: 'op-1',
            conflictPolicy: 'fail-on-conflict',
          }),
        (err: unknown) => err instanceof HarnessMigrationError && err.code === 'MIGRATE_CONFLICT',
      );

      const skipPreview = previewHarnessMigration(ws, { conflictPolicy: 'skip' });
      const skippedRes = applyHarnessMigration({
        sourceDir: ws,
        explicitApproval: true,
        approvedPreviewDigestSha256: skipPreview.previewDigestSha256,
        actor: 'op-1',
        conflictPolicy: 'skip',
      });
      assert.equal(skippedRes.idempotentNoOp, true);
      assert.equal(readFileSync(instrPath, 'utf8'), '# Operator custom edits\n');

      const owPreview = previewHarnessMigration(ws, { conflictPolicy: 'backup-and-overwrite' });
      const owRes = applyHarnessMigration({
        sourceDir: ws,
        explicitApproval: true,
        approvedPreviewDigestSha256: owPreview.previewDigestSha256,
        actor: 'op-1',
        conflictPolicy: 'backup-and-overwrite',
      });
      assert.ok(owRes.backupId);
      assert.ok(readFileSync(instrPath, 'utf8').includes('# Migrated Agent Instructions'));

      // 6. Rollback overwrite backup restores exact custom bytes; double rollback refused
      const rb = rollbackHarnessMigration({ sourceDir: ws, backupId: owRes.backupId!, actor: 'op-1' });
      assert.deepEqual(rb.restoredFiles, ['.agent-os/migrated/instructions.md']);
      assert.equal(readFileSync(instrPath, 'utf8'), '# Operator custom edits\n');

      assert.throws(
        () => rollbackHarnessMigration({ sourceDir: ws, backupId: owRes.backupId!, actor: 'op-1' }),
        (err: unknown) => err instanceof HarnessMigrationError && err.code === 'MIGRATE_ALREADY_ROLLED_BACK',
      );

      // 7. Rollback initial migration removes newly created files
      const rbInit = rollbackHarnessMigration({ sourceDir: ws, backupId: applied.backupId!, actor: 'op-1' });
      assert.ok(rbInit.removedFiles.length >= 5);
      assert.equal(listHarnessMigrationBackups(ws).filter((b) => !b.rolledBackAt).length, 0);
    });

    await check('[NATIVE-CANDIDATE] Real CLI (node bin/agent-os.mjs migrate) preview, refusal, apply & rollback', () => {
      const ws = join(tmp, 'ws-cli');
      seedFixtureWorkspaceSafe(ws);
      const binPath = resolve(process.cwd(), 'bin', 'agent-os.mjs');

      // Preview
      const previewOut = execFileSync(process.execPath, [binPath, 'migrate', ws, '--json'], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
      const previewJson = JSON.parse(previewOut);
      assert.equal(previewJson.ok, true);
      const digest = previewJson.preview.previewDigestSha256;
      assert.ok(/^[a-f0-9]{64}$/.test(digest));

      // --apply without --approve-digest fails closed (exit code 1)
      let failedWithoutDigest = false;
      try {
        execFileSync(process.execPath, [binPath, 'migrate', ws, '--apply', '--json'], { encoding: 'utf8', stdio: 'pipe' });
      } catch {
        failedWithoutDigest = true;
      }
      assert.equal(failedWithoutDigest, true);

      // --apply with --approve-digest succeeds
      const applyOut = execFileSync(
        process.execPath,
        [binPath, 'migrate', ws, '--apply', '--approve-digest', digest, '--actor', 'cli-tester', '--json'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
      const applyJson = JSON.parse(applyOut);
      assert.equal(applyJson.ok, true);
      assert.equal(applyJson.autoExecuted, false);
      assert.equal(applyJson.entitlementsTransferred, false);
      assert.ok(applyJson.backupId);

      // --rollback restores cleanly
      const rbOut = execFileSync(
        process.execPath,
        [binPath, 'migrate', ws, '--rollback', applyJson.backupId, '--actor', 'cli-tester', '--json'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
      const rbJson = JSON.parse(rbOut);
      assert.equal(rbJson.ok, true);
      assert.ok(rbJson.removedFiles.length >= 5);
    });

    await check('[CI-FIXTURE] Desktop & Hosted HTTP migration routes enforce RBAC, SRE gate, approval & SQLite restart recovery', async () => {
      const ws = join(tmp, 'ws-http');
      seedFixtureWorkspaceSafe(ws);

      // Desktop preview -> SRE blocked apply -> allowed apply -> rollback
      const dPrev = makeMockCtx('GET', '/api/migrate/preview');
      await handleDesktopMigrateRoutes(dPrev.ctx, { getActiveWorkspaceDir: () => ws });
      assert.equal(dPrev.getResult().status, 200);
      const dDigest = dPrev.getResult().body.preview.previewDigestSha256;

      const dSreBlocked = makeMockCtx('POST', '/api/migrate/apply', {
        explicitApproval: true,
        approvedPreviewDigestSha256: dDigest,
      });
      await handleDesktopMigrateRoutes(dSreBlocked.ctx, {
        getActiveWorkspaceDir: () => ws,
        enforceSreGate: () => ({ allowed: false, status: 403, code: 'SRE_CAPABILITY_BLOCKED', reason: 'Read-only ratchet' }),
      });
      assert.equal(dSreBlocked.getResult().status, 403);

      const dApply = makeMockCtx('POST', '/api/migrate/apply', {
        explicitApproval: true,
        approvedPreviewDigestSha256: dDigest,
        actor: 'desktop-op',
      });
      await handleDesktopMigrateRoutes(dApply.ctx, { getActiveWorkspaceDir: () => ws });
      assert.equal(dApply.getResult().status, 200);
      const dBak = dApply.getResult().body.backupId;

      const dRb = makeMockCtx('POST', '/api/migrate/rollback', { backupId: dBak, actor: 'desktop-op' });
      await handleDesktopMigrateRoutes(dRb.ctx, { getActiveWorkspaceDir: () => ws });
      assert.equal(dRb.getResult().status, 200);

      // Hosted routes with real SQLite LobbyStore
      const dbPath = join(tmp, 'hosted-mig.sqlite');
      const store = new SqliteLobbyStore(dbPath);
      const nowIso = new Date().toISOString();
      const lobby = await store.createLobby({
        lobby_id: 'lob_mig_1',
        org_id: 'org_mig_1',
        name: 'Migration Lobby',
        visibility: 'private',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: 'owner-id',
        status: 'active',
      });
      await store.addMember({ id: 'hm1', lobby_id: lobby.lobby_id, identity_ref: 'owner-id', role: 'owner', status: 'active' });
      await store.addMember({ id: 'hm2', lobby_id: lobby.lobby_id, identity_ref: 'member-id', role: 'contributor', status: 'active' });

      const repoFiles = [
        { relPath: 'CLAUDE.md', content: `Use strict TS.\nANTHROPIC_API_KEY=${SECRET_ANTHROPIC}\n` },
        { relPath: '.mcp.json', content: JSON.stringify({ mcpServers: { docs: { command: 'npx', args: ['docs-mcp'], env: { API_TOKEN: SECRET_GH } } } }) },
      ];

      const callHosted = async (
        method: string,
        path: string,
        identity: string | null,
        body: Record<string, unknown> = {},
      ): Promise<{ status: number; body: any }> => {
        let out = { status: 0, body: null as any };
        await handleHostedMigrateRoutes({
          path,
          req: { method } as any,
          store,
          scopedLobby: lobby,
          isVerifiedPlatformAdminReq: false,
          verifiedAdminIdentity: null,
          sessionIdentity: () => identity,
          isLobbyManager: async (_s, _l, id) => id === 'owner-id',
          readBody: async () => body,
          json: (data, status = 200) => {
            out = { status, body: data };
          },
        });
        return out;
      };

      // Visitor refused 401
      const vis = await callHosted('GET', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/status`, null);
      assert.equal(vis.status, 401);

      // Member can preview, cannot apply (403 MIGRATE_ROLE_DENIED)
      const memPrev = await callHosted('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/preview`, 'member-id', {
        repoLabel: 'org/repo',
        files: repoFiles,
      });
      assert.equal(memPrev.status, 200);
      assert.ok(!JSON.stringify(memPrev.body).includes(SECRET_ANTHROPIC));
      assert.ok(!JSON.stringify(memPrev.body).includes(SECRET_GH));
      const hDigest = memPrev.body.preview.previewDigestSha256;

      const memApply = await callHosted('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/apply`, 'member-id', {
        explicitApproval: true,
        approvedPreviewDigestSha256: hDigest,
        repoLabel: 'org/repo',
        files: repoFiles,
      });
      assert.equal(memApply.status, 403);
      assert.equal(memApply.body.code, 'MIGRATE_ROLE_DENIED');

      // Owner applies -> persists across SQLite restart -> rollback restores empty state
      const ownApply = await callHosted('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/apply`, 'owner-id', {
        explicitApproval: true,
        approvedPreviewDigestSha256: hDigest,
        repoLabel: 'org/repo',
        files: repoFiles,
      });
      assert.equal(ownApply.status, 200);
      assert.ok(ownApply.body.backupId);
      store.close();

      // Restart SQLite store
      const store2 = new SqliteLobbyStore(dbPath);
      const hsAfterRestart = store2.readHostedState(lobby.lobby_id);
      assert.ok(Object.keys(hsAfterRestart.harnessMigration?.files ?? {}).length >= 3);
      assert.ok(!JSON.stringify(hsAfterRestart).includes(SECRET_ANTHROPIC));
      assert.ok(!JSON.stringify(hsAfterRestart).includes(SECRET_GH));

      let rbOut = { status: 0, body: null as any };
      await handleHostedMigrateRoutes({
        path: `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/rollback`,
        req: { method: 'POST' } as any,
        store: store2,
        scopedLobby: lobby,
        isVerifiedPlatformAdminReq: false,
        verifiedAdminIdentity: null,
        sessionIdentity: () => 'owner-id',
        isLobbyManager: async (_s, _l, id) => id === 'owner-id',
        readBody: async () => ({ backupId: ownApply.body.backupId }),
        json: (data, status = 200) => {
          rbOut = { status, body: data };
        },
      });
      assert.equal(rbOut.status, 200);
      assert.equal(Object.keys(store2.readHostedState(lobby.lobby_id).harnessMigration?.files ?? {}).length, 0);
      store2.close();
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nverify-phase46-harness-migration: ${passed} passed, ${failed} failed${failed === 0 ? ' ✓' : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
