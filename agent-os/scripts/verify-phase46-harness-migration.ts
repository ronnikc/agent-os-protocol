#!/usr/bin/env tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.4 (T18) + Sprint 46.0.5 Hardened —
 * One-Click Harness Migration (`agent-os migrate`) Verification.
 *
 * Proves:
 * 1. [CI-FIXTURE] Airtight secret scrubbing across CLAUDE.md, .claude/, .cursor/rules, .cursorrules,
 *    AGENTS.md, .github/copilot-instructions.md, GEMINI.md, MCP JSON manifests, custom skills/
 *    commands/agents — including separated credential CLI flags (`--token arbitrary-opaque`,
 *    `-k secret`, `-H "Authorization: ..."`), URL userinfo (`https://user:pass@host`), and URL
 *    query credentials (`?api_key=...&token=...`) omitted/scrubbed fail-closed!
 * 2. [CI-FIXTURE] Real Agent OS workflow wiring on Desktop/CLI:
 *    - Migrated skills land directly in `agent-os/training/skills/<slug>/SKILL.md` + `metadata.json`
 *      (`status: 'draft'`) and are immediately readable via `readLocalCustomSkill(ws, slug)`!
 *    - Migrated agents land in `agent-os/training/agents/<slug>.md` (`status: draft`).
 *    - Migrated commands land disabled in `.agent-os/commands/imported-*.md` (`enabled: false`).
 *    - Migrated MCP servers land disabled in `.agent-os/mcp-servers.pending.json` (`enabled: false, autoStart: false, reviewRequired: true`).
 * 3. [CI-FIXTURE] Intervening-edit-protected rollback (`409 MIGRATE_ROLLBACK_INTERVENING_EDIT`),
 *    preview-drift refusal (`409`), conflict policies, idempotent rerun, and confidential backups.
 * 4. [NATIVE-CANDIDATE] Real CLI execution (`node bin/agent-os.mjs migrate`) preview, refusal of
 *    `--apply` without `--approve-digest`, apply with approved digest & rollback.
 * 5. [CI-FIXTURE] Hosted HTTP routes refuse raw caller `files[]` (`400 MIGRATE_RAW_FILES_FORBIDDEN`),
 *    fail closed when no repo is connected (`409 MIGRATE_REPO_NOT_CONNECTED`), scan authorized repo
 *    snapshot at pinned 40-char commit SHA directly into real `HostedState.skills` (draft),
 *    `HostedState.rosterDrafts` (draft), `HostedState.memories`, and `pendingMcpServers`, refuse
 *    rollback on intervening edits/activation (`409 MIGRATE_ROLLBACK_INTERVENING_EDIT`), and persist
 *    across SQLite restart!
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
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { handleHostedMigrateRoutes } from '../../packages/lobby-server/src/routes/migrate-routes.js';
import { readLocalCustomSkill } from './panel-local-skills.js';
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
const SECRET_OPAQUE_SEPARATED_TOKEN = 'opaque-separated-cred-value-994411';
const SECRET_OPAQUE_SHORT_KEY = 'raw-short-flag-key-887766';
const SECRET_HEADER_VALUE = 'X-Custom-Auth: raw-header-secret-773322';
const SECRET_URL_PASS = 'url-password-secret-552211';
const SECRET_URL_QUERY = 'query-apikey-secret-441100';
const SECRET_PEM_BODY_LINE = 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC9TESTPEMBODY99';
const SECRET_ATTACHED_SHORT = 'AttachedSecretKey776655';
const SECRET_PREFIXED_FLAG = 'prefixed-gh-token-445566';
const SECRET_MD_URL_PASS = 'markdown-inline-pass-332211';

function seedFixtureWorkspaceSafe(dir: string): void {
  mkdirSync(join(dir, '.vscode'), { recursive: true });
  mkdirSync(join(dir, '.claude', 'commands'), { recursive: true });
  mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
  mkdirSync(join(dir, '.cursor', 'rules'), { recursive: true });
  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'skills'), { recursive: true });

  writeFileSync(
    join(dir, 'CLAUDE.md'),
    `# Claude Project Instructions\nAlways run unit tests.\nANTHROPIC_API_KEY=${SECRET_ANTHROPIC}\nCookie: ${SECRET_COOKIE}\n-----BEGIN RSA PRIVATE KEY-----\n${SECRET_PEM_BODY_LINE}\n-----END RSA PRIVATE KEY-----\nConnect via https://bob:${SECRET_MD_URL_PASS}@internal.example.com/api?token=${SECRET_URL_QUERY}\n`,
  );
  writeFileSync(join(dir, 'skills', 'credentials.json'), JSON.stringify({ secret: SECRET_OPENAI }));
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents Guide\nKeep PRs atomic.\n');
  writeFileSync(join(dir, 'GEMINI.md'), '# Gemini Guide\nVerify build cleanly.\n');
  writeFileSync(join(dir, '.cursorrules'), 'Prefer TypeScript strict mode.\n');
  writeFileSync(join(dir, '.cursor', 'rules', 'security.mdc'), 'Never disable CSP.\n');
  writeFileSync(join(dir, '.github', 'copilot-instructions.md'), 'Use Apache-2.0 headers.\n');
  writeFileSync(join(dir, '.claude', 'commands', 'release.md'), '# Release Check\nRun release checks manually.\n');
  writeFileSync(join(dir, '.claude', 'agents', 'reviewer.md'), '# Code Reviewer\nReview diffs thoroughly.\n');
  writeFileSync(join(dir, 'skills', 'audit.md'), '# Audit Skill\nInspect logs cleanly and check RBAC boundaries.\n');
  writeFileSync(
    join(dir, '.claude', 'settings.json'),
    JSON.stringify({
      permissions: { allow: ['Read'] },
      apiKey: SECRET_OPENAI,
      sessionCookie: SECRET_COOKIE,
      hooksArgs: ['--safe-flag', '--token', SECRET_OPAQUE_SEPARATED_TOKEN],
    }),
  );
  writeFileSync(
    join(dir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        github: {
          command: 'npx',
          args: [
            '-y',
            '@modelcontextprotocol/server-github',
            `--token=${SECRET_GH}`,
            '--token',
            SECRET_OPAQUE_SEPARATED_TOKEN,
            '-k',
            SECRET_OPAQUE_SHORT_KEY,
            `-k${SECRET_ATTACHED_SHORT}`,
            '--github-token',
            SECRET_PREFIXED_FLAG,
            '-H',
            SECRET_HEADER_VALUE,
            '--read-only',
          ],
          env: { GITHUB_TOKEN: SECRET_GH },
        },
        remoteApi: {
          url: `https://alice:${SECRET_URL_PASS}@mcp.example.com/v1/sse?api_key=${SECRET_URL_QUERY}&mode=readonly`,
          headers: { Authorization: `Bearer ${SECRET_OPENAI}` },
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
  console.log('\n=== Phase 46 Sprint 46.0.4 + 46.0.5 (T18) — One-Click Harness Migration Verification ===');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-p46-mig-'));

  try {
    await check('[CI-FIXTURE] Airtight secret scrubbing strips env/header/inline/separated CLI args & URL credentials fail-closed', () => {
      const ws = join(tmp, 'ws-1');
      seedFixtureWorkspaceSafe(ws);

      const preview = previewHarnessMigration(ws);
      assert.equal(preview.autoExecuted, false);
      assert.equal(preview.entitlementsTransferred, false);
      assert.ok(preview.entitlementNotices.length >= 2);

      // EVERY single synthetic secret — including opaque separated args & URL creds — MUST be absent from preview!
      const serialized = JSON.stringify(preview);
      for (const rawSecret of [
        SECRET_ANTHROPIC,
        SECRET_OPENAI,
        SECRET_COOKIE,
        SECRET_GH,
        SECRET_OPAQUE_SEPARATED_TOKEN,
        SECRET_OPAQUE_SHORT_KEY,
        SECRET_HEADER_VALUE,
        SECRET_URL_PASS,
        SECRET_URL_QUERY,
        SECRET_PEM_BODY_LINE,
        SECRET_ATTACHED_SHORT,
        SECRET_PREFIXED_FLAG,
        SECRET_MD_URL_PASS,
      ]) {
        assert.ok(!serialized.includes(rawSecret), `LEAKED synthetic secret "${rawSecret.slice(0, 14)}…" in preview!`);
      }
      assert.ok(
        !preview.artifacts.some((i) => i.sourcePath.endsWith('credentials.json')),
        'raw secret file skills/credentials.json MUST be excluded from migration items',
      );

      const ghMcp = preview.mcpServers.find((s) => s.name === 'github')!;
      assert.equal(ghMcp.enabled, false);
      assert.equal(ghMcp.autoStart, false);
      assert.equal(ghMcp.reviewRequired, true);
      assert.deepEqual(ghMcp.args, ['-y', '@modelcontextprotocol/server-github', '--read-only'], 'only non-credential args survive');

      const remoteMcp = preview.mcpServers.find((s) => s.name === 'remoteApi')!;
      assert.equal(remoteMcp.url, 'https://mcp.example.com/v1/sse?mode=readonly', 'URL userinfo & credential query params stripped');
      assert.equal(remoteMcp.enabled, false);
      assert.ok(preview.unsupportedItems.length >= 2, 'malformed JSON & binary files reported cleanly');
    });

    await check('[CI-FIXTURE] Desktop/CLI migration wires directly into real Agent OS skill/agent workflows & protects intervening edits on rollback', async () => {
      const ws = join(tmp, 'ws-2');
      seedFixtureWorkspaceSafe(ws);
      const preview = previewHarnessMigration(ws);

      // Refuses apply without explicitApproval=true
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

      // Refuses stale preview digest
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

      // Apply writes directly into REAL Agent OS workflows!
      const prevUserData = process.env.AGENT_OS_USER_DATA_DIR;
      delete process.env.AGENT_OS_USER_DATA_DIR;
      let applied: ReturnType<typeof applyHarnessMigration>;
      try {
        applied = applyHarnessMigration({
          sourceDir: ws,
          explicitApproval: true,
          approvedPreviewDigestSha256: preview.previewDigestSha256,
          actor: 'op-1',
        });
        assert.equal(applied.idempotentNoOp, false);
        assert.ok(applied.backupId);
        // Verify migrated skill is directly readable by Agent OS's real `readLocalCustomSkill` as a reviewable `draft`!
        const skillView = await readLocalCustomSkill(ws, 'migrated-skills-audit');
        assert.ok(skillView, 'migrated skill MUST appear directly in Agent OS real local skill store!');
        assert.equal(skillView!.status, 'draft', 'imported skill must start in draft pending human review');
        assert.equal(skillView!.origin, 'imported');
        assert.ok(existsSync(join(ws, 'agent-os', 'training', 'agents', 'migrated-claude-agents-reviewer.md')));
        assert.ok(existsSync(join(ws, '.agent-os', 'instructions', 'imported-instructions.md')));
        assert.ok(existsSync(join(ws, '.agent-os', 'commands', 'imported-claude-commands-release.md')));
        assert.ok(existsSync(join(ws, '.agent-os', 'mcp-servers.pending.json')));
      } finally {
        if (prevUserData !== undefined) process.env.AGENT_OS_USER_DATA_DIR = prevUserData;
      }

      // Idempotent rerun writes 0 files
      const preview2 = previewHarnessMigration(ws);
      assert.equal(preview2.changesCount, 0);
      const rerun = applyHarnessMigration({
        sourceDir: ws,
        explicitApproval: true,
        approvedPreviewDigestSha256: preview2.previewDigestSha256,
        actor: 'op-1',
      });
      assert.equal(rerun.idempotentNoOp, true);

      // INTERVENING-EDIT PROTECTION: edit migrated instructions file -> rollback MUST refuse 409 MIGRATE_ROLLBACK_INTERVENING_EDIT!
      const instrPath = join(ws, '.agent-os', 'instructions', 'imported-instructions.md');
      const originalMigratedInstr = readFileSync(instrPath, 'utf8');
      writeFileSync(instrPath, `${originalMigratedInstr}\n# Operator hand-tuned rule\n`);
      assert.throws(
        () => rollbackHarnessMigration({ sourceDir: ws, backupId: applied.backupId!, actor: 'op-1' }),
        (err: unknown) => err instanceof HarnessMigrationError && err.code === 'MIGRATE_ROLLBACK_INTERVENING_EDIT' && err.status === 409,
      );
      // Verify NOTHING was deleted when rollback refused!
      assert.ok(existsSync(join(ws, 'agent-os', 'training', 'skills', 'migrated-skills-audit', 'SKILL.md')));

      // Conflict policies on modified file: fail-on-conflict, skip, backup-and-overwrite
      const failPrev = previewHarnessMigration(ws, { conflictPolicy: 'fail-on-conflict' });
      assert.throws(
        () =>
          applyHarnessMigration({
            sourceDir: ws,
            explicitApproval: true,
            approvedPreviewDigestSha256: failPrev.previewDigestSha256,
            actor: 'op-1',
            conflictPolicy: 'fail-on-conflict',
          }),
        (err: unknown) => err instanceof HarnessMigrationError && err.code === 'MIGRATE_CONFLICT',
      );

      const owPrev = previewHarnessMigration(ws, { conflictPolicy: 'backup-and-overwrite' });
      const owRes = applyHarnessMigration({
        sourceDir: ws,
        explicitApproval: true,
        approvedPreviewDigestSha256: owPrev.previewDigestSha256,
        actor: 'op-1',
        conflictPolicy: 'backup-and-overwrite',
      });
      assert.ok(owRes.backupId);
      // Rollback the overwrite backup restores the operator's hand-tuned bytes!
      const rbOw = rollbackHarnessMigration({ sourceDir: ws, backupId: owRes.backupId!, actor: 'op-1' });
      assert.deepEqual(rbOw.restoredFiles, ['.agent-os/instructions/imported-instructions.md']);
      assert.ok(readFileSync(instrPath, 'utf8').includes('# Operator hand-tuned rule'));

      // Restore original migrated bytes -> test missing appliedDigests fails closed 409, then clean rollback succeeds!
      writeFileSync(instrPath, originalMigratedInstr);
      const manifestPath = join(ws, '.agent-os', 'migration-backups', applied.backupId!, 'backup.json');
      const savedManifestRaw = readFileSync(manifestPath, 'utf8');
      const strippedManifest = JSON.parse(savedManifestRaw);
      delete strippedManifest.appliedDigests;
      writeFileSync(manifestPath, JSON.stringify(strippedManifest, null, 2));
      try {
        assert.throws(
          () => rollbackHarnessMigration({ sourceDir: ws, backupId: applied.backupId!, actor: 'op-1' }),
          (err: unknown) => err instanceof HarnessMigrationError && err.code === 'MIGRATE_ROLLBACK_INTERVENING_EDIT' && err.status === 409,
        );
      } finally {
        writeFileSync(manifestPath, savedManifestRaw);
      }

      const rbInit = rollbackHarnessMigration({ sourceDir: ws, backupId: applied.backupId!, actor: 'op-1' });
      assert.ok(rbInit.removedFiles.length >= 6);
      assert.ok(!existsSync(join(ws, 'agent-os', 'training', 'skills', 'migrated-skills-audit', 'SKILL.md')));
      assert.equal(listHarnessMigrationBackups(ws).filter((b) => !b.rolledBackAt).length, 0);
    });

    await check('[NATIVE-CANDIDATE] Real CLI (node bin/agent-os.mjs migrate) preview, refusal, apply & rollback', () => {
      const ws = join(tmp, 'ws-cli');
      seedFixtureWorkspaceSafe(ws);
      const binPath = resolve(process.cwd(), 'bin', 'agent-os.mjs');

      const previewOut = execFileSync(process.execPath, [binPath, 'migrate', ws, '--json'], { encoding: 'utf8', stdio: 'pipe' });
      const previewJson = JSON.parse(previewOut);
      assert.equal(previewJson.ok, true);
      const digest = previewJson.preview.previewDigestSha256;
      assert.ok(/^[a-f0-9]{64}$/.test(digest));

      let failedWithoutDigest = false;
      try {
        execFileSync(process.execPath, [binPath, 'migrate', ws, '--apply', '--json'], { encoding: 'utf8', stdio: 'pipe' });
      } catch {
        failedWithoutDigest = true;
      }
      assert.equal(failedWithoutDigest, true);

      const applyOut = execFileSync(
        process.execPath,
        [binPath, 'migrate', ws, '--apply', '--approve-digest', digest, '--actor', 'cli-tester', '--json'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
      const applyJson = JSON.parse(applyOut);
      assert.equal(applyJson.ok, true);
      assert.ok(applyJson.backupId);

      const rbOut = execFileSync(
        process.execPath,
        [binPath, 'migrate', ws, '--rollback', applyJson.backupId, '--actor', 'cli-tester', '--json'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
      const rbJson = JSON.parse(rbOut);
      assert.equal(rbJson.ok, true);
      assert.ok(rbJson.removedFiles.length >= 6);
    });

    await check('[CI-FIXTURE] Desktop & Hosted routes refuse caller files[], require connected repo, write real HostedState workflows & guard rollback', async () => {
      const ws = join(tmp, 'ws-http');
      seedFixtureWorkspaceSafe(ws);

      const dPrev = makeMockCtx('GET', '/api/migrate/preview');
      await handleDesktopMigrateRoutes(dPrev.ctx, { getActiveWorkspaceDir: () => ws });
      assert.equal(dPrev.getResult().status, 200);
      const dDigest = dPrev.getResult().body.preview.previewDigestSha256;

      const dApply = makeMockCtx('POST', '/api/migrate/apply', {
        explicitApproval: true,
        approvedPreviewDigestSha256: dDigest,
        actor: 'desktop-op',
      });
      await handleDesktopMigrateRoutes(dApply.ctx, { getActiveWorkspaceDir: () => ws });
      assert.equal(dApply.getResult().status, 200);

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

      const pinnedSha = 'c'.repeat(40);
      const authorizedRepoFiles = [
        { relPath: 'CLAUDE.md', content: `Use strict TS.\nANTHROPIC_API_KEY=${SECRET_ANTHROPIC}\n` },
        { relPath: 'skills/audit.md', content: '# Hosted Audit Skill\nInspect API auth.' },
        { relPath: '.claude/agents/reviewer.md', content: '# Hosted Reviewer\nCheck diffs carefully.' },
        {
          relPath: '.mcp.json',
          content: JSON.stringify({
            mcpServers: {
              docs: {
                command: 'npx',
                args: ['docs-mcp', '--token', SECRET_OPAQUE_SEPARATED_TOKEN],
                url: `https://u:${SECRET_URL_PASS}@docs.example.com/mcp?api_key=${SECRET_URL_QUERY}`,
                env: { API_TOKEN: SECRET_GH },
              },
            },
          }),
        },
      ];

      const makeHostedCaller = (connected: boolean) =>
        async (method: string, path: string, identity: string | null, body: Record<string, unknown> = {}) => {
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
            resolveAuthorizedRepoSnapshot: connected
              ? async () => ({ repoFullName: 'org/authorized-repo', revisionSha: pinnedSha, files: authorizedRepoFiles })
              : undefined,
          });
          return out;
        };

      const callDisconnected = makeHostedCaller(false);
      // 1. Visitor refused 401
      assert.equal((await callDisconnected('GET', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/status`, null)).status, 401);
      // 2. Caller-supplied raw `files[]` array STRICTLY REFUSED `400 MIGRATE_RAW_FILES_FORBIDDEN`!
      const rawFilesRefused = await callDisconnected('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/preview`, 'owner-id', {
        files: authorizedRepoFiles,
      });
      assert.equal(rawFilesRefused.status, 400);
      assert.equal(rawFilesRefused.body.code, 'MIGRATE_RAW_FILES_FORBIDDEN');
      // 3. Disconnected workspace fails closed `409 MIGRATE_REPO_NOT_CONNECTED`!
      const noRepo = await callDisconnected('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/preview`, 'owner-id', {});
      assert.equal(noRepo.status, 409);
      assert.equal(noRepo.body.code, 'MIGRATE_REPO_NOT_CONNECTED');

      // 4. Connected authorized repo preview scans pinned SHA & strips EVERY secret!
      const callHosted = makeHostedCaller(true);
      const memPrev = await callHosted('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/preview`, 'member-id', {});
      assert.equal(memPrev.status, 200);
      assert.equal(memPrev.body.sourceRevisionSha, pinnedSha);
      const prevStr = JSON.stringify(memPrev.body);
      for (const s of [SECRET_ANTHROPIC, SECRET_GH, SECRET_OPAQUE_SEPARATED_TOKEN, SECRET_URL_PASS, SECRET_URL_QUERY]) {
        assert.ok(!prevStr.includes(s), `Hosted preview leaked secret ${s.slice(0, 10)}`);
      }
      const hDigest = memPrev.body.preview.previewDigestSha256;

      // Member cannot apply (403 MIGRATE_ROLE_DENIED)
      const memApply = await callHosted('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/apply`, 'member-id', {
        explicitApproval: true,
        approvedPreviewDigestSha256: hDigest,
        sourceRevisionSha: pinnedSha,
      });
      assert.equal(memApply.status, 403);
      assert.equal(memApply.body.code, 'MIGRATE_ROLE_DENIED');

      // Owner applies directly into REAL HostedState.skills, rosterDrafts, memories & pendingMcpServers!
      const ownApply = await callHosted('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/apply`, 'owner-id', {
        explicitApproval: true,
        approvedPreviewDigestSha256: hDigest,
        sourceRevisionSha: pinnedSha,
      });
      assert.equal(ownApply.status, 200);
      assert.equal(ownApply.body.createdSkillIds.length, 1);
      assert.equal(ownApply.body.createdDraftIds.length, 1);
      assert.equal(ownApply.body.createdMemoryIds.length, 1);
      assert.equal(ownApply.body.createdMcpServerNames.length, 1);
      const backupId = ownApply.body.backupId as string;

      // Verify real HostedState collections received the draft records
      const hs = store.readHostedState(lobby.lobby_id);
      assert.equal(hs.skills?.length, 1);
      assert.equal(hs.skills?.[0]?.status, 'draft');
      assert.equal(hs.rosterDrafts?.length, 1);
      assert.equal(hs.rosterDrafts?.[0]?.status, 'draft');
      assert.equal(hs.memories?.length, 1);
      assert.equal(hs.harnessMigration?.pendingMcpServers.length, 1);
      assert.equal(hs.harnessMigration?.pendingMcpServers[0]?.enabled, false);

      // Intervening-edit / activation protection: activate the imported skill -> rollback MUST fail closed 409!
      store.mutateHostedState(lobby.lobby_id, (st) => {
        st.skills![0]!.status = 'active';
      });
      const rbBlocked = await callHosted('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/rollback`, 'owner-id', {
        backupId,
      });
      assert.equal(rbBlocked.status, 409);
      assert.equal(rbBlocked.body.code, 'MIGRATE_ROLLBACK_INTERVENING_EDIT');

      // Revert status back to draft, restart SQLite store, and verify clean rollback!
      store.mutateHostedState(lobby.lobby_id, (st) => {
        st.skills![0]!.status = 'draft';
      });
      store.close();

      const store2 = new SqliteLobbyStore(dbPath);
      try {
        let rbOut = { status: 0, body: null as any };
        await handleHostedMigrateRoutes({
          path: `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/migrate/rollback`,
          req: { method: 'POST' } as any,
          store: store2,
          scopedLobby: lobby,
          isVerifiedPlatformAdminReq: false,
          verifiedAdminIdentity: null,
          sessionIdentity: () => 'owner-id',
          isLobbyManager: async () => true,
          readBody: async () => ({ backupId }),
          json: (d, s = 200) => {
            rbOut = { status: s, body: d };
          },
        });
        assert.equal(rbOut.status, 200);
        const hsAfter = store2.readHostedState(lobby.lobby_id);
        assert.equal(hsAfter.skills?.length ?? 0, 0);
        assert.equal(hsAfter.rosterDrafts?.length ?? 0, 0);
        assert.equal(hsAfter.memories?.length ?? 0, 0);
        assert.equal(hsAfter.harnessMigration?.pendingMcpServers.length ?? 0, 0);
      } finally {
        store2.close();
      }

      // Live production HTTP loopback server (startLobbyServer) route registration test for /migrate/*
      const liveDbPath = join(tmp, 'hosted-mig-live-prod.sqlite');
      const liveStore = new SqliteLobbyStore(liveDbPath);
      const liveLobby = await liveStore.createLobby({
        lobby_id: 'lob_mig_prod_46',
        org_id: 'org_mig_prod_46',
        name: 'Production Routed Migrate Lobby',
        visibility: 'private',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: 'owner-mig-46',
        status: 'active',
      });
      await liveStore.addMember({ id: 'lpm1', lobby_id: liveLobby.lobby_id, identity_ref: 'owner-mig-46', role: 'owner', status: 'active' });
      const liveSrv = await startLobbyServer({ port: 0, store: liveStore, autoDefaultLobby: false });
      try {
        const ownerToken = issueSessionToken('owner-mig-46', liveLobby.lobby_id);
        const base = `http://127.0.0.1:${liveSrv.port}/api/v1/agent-lobby/lobbies/${liveLobby.lobby_id}`;

        // Unauthenticated status -> 401
        assert.equal((await fetch(`${base}/migrate/status`)).status, 401);

        // Caller raw body.files[] -> 400 MIGRATE_RAW_FILES_FORBIDDEN via real server.ts routing!
        const rawFiles = await fetch(`${base}/migrate/preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({ files: authorizedRepoFiles }),
        });
        assert.equal(rawFiles.status, 400);
        assert.equal(((await rawFiles.json()) as any).code, 'MIGRATE_RAW_FILES_FORBIDDEN');

        // Disconnected GitHub repo -> 409 MIGRATE_REPO_NOT_CONNECTED via real server.ts routing!
        const disconn = await fetch(`${base}/migrate/preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({}),
        });
        assert.equal(disconn.status, 409);
        assert.equal(((await disconn.json()) as any).code, 'MIGRATE_REPO_NOT_CONNECTED');
      } finally {
        await liveSrv.close();
      }
    });

    await check('[CI-FIXTURE] C8 independent regressions: colliding rules preserved, full 41-line diff preview, Hosted size rejection & CLI --on-conflict hint', async () => {
      const { execFileSync } = await import('node:child_process');
      // 1. Colliding Cursor rules (`release-notes.md` & `release_notes.mdc`) MUST both be preserved!
      const colDir = join(tmp, 'c8-collide');
      mkdirSync(join(colDir, '.cursor', 'rules'), { recursive: true });
      writeFileSync(join(colDir, '.cursor', 'rules', 'release-notes.md'), 'First rule body\n');
      writeFileSync(join(colDir, '.cursor', 'rules', 'release_notes.mdc'), 'Second rule body\n');
      const colPrev = previewHarnessMigration(colDir);
      const cursorArts = colPrev.artifacts.filter((a) => a.format === 'cursor-rule');
      assert.equal(cursorArts.length, 2);
      assert.notEqual(cursorArts[0]!.targetRelPath, cursorArts[1]!.targetRelPath, 'colliding rules must map to distinct targets');
      const colApplied = applyHarnessMigration({
        sourceDir: colDir,
        actor: 'c8-test',
        explicitApproval: true,
        approvedPreviewDigestSha256: colPrev.previewDigestSha256,
      });
      const ruleTexts = colApplied.writtenFiles
        .filter((p) => p.includes('/rules/'))
        .map((p) => readFileSync(join(colDir, p), 'utf8'))
        .join('\n');
      assert.ok(ruleTexts.includes('First rule body') && ruleTexts.includes('Second rule body'));
      assert.ok(colApplied.backupId);
      rollbackHarnessMigration({ sourceDir: colDir, actor: 'c8-test', backupId: colApplied.backupId! });
      assert.ok(colApplied.writtenFiles.every((p) => !existsSync(join(colDir, p))));

      // 2. 41-line instruction file shows final line in BOTH addition and replacement diffPreview
      const longDir = join(tmp, 'c8-long');
      mkdirSync(longDir, { recursive: true });
      const base40 = Array.from({ length: 40 }, (_, i) => `Instruction ${i + 1}`).join('\n');
      writeFileSync(join(longDir, 'AGENTS.md'), `${base40}\nFinal important revision`);
      const longPrev = previewHarnessMigration(longDir);
      const instrAdd = longPrev.plannedFiles.find((f) => f.targetRelPath.endsWith('imported-instructions.md'));
      assert.ok(instrAdd?.diffPreview.includes('Final important revision'), 'addition diffPreview MUST include final line');

      applyHarnessMigration({
        sourceDir: longDir,
        actor: 'c8-test',
        explicitApproval: true,
        approvedPreviewDigestSha256: longPrev.previewDigestSha256,
      });
      writeFileSync(join(longDir, 'AGENTS.md'), `${base40}\nUpdated line 41 instruction`);
      const repPrev = previewHarnessMigration(longDir, { conflictPolicy: 'backup-and-overwrite' });
      const instrRep = repPrev.plannedFiles.find((f) => f.targetRelPath.endsWith('imported-instructions.md'));
      assert.ok(instrRep?.diffPreview.includes('Updated line 41 instruction'), 'replacement diffPreview MUST include changed final line');

      // 3. CLI default preview prints full diff AND includes `--on-conflict <policy>` in apply command!
      const cliOut = execFileSync(
        process.execPath,
        ['--import', 'tsx', join(process.cwd(), 'agent-os', 'scripts', 'migrate-cli.ts'), longDir, '--on-conflict', 'backup-and-overwrite'],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.ok(cliOut.includes('Updated line 41 instruction'), 'CLI preview must display the effective diff');
      assert.ok(cliOut.includes('--on-conflict backup-and-overwrite'), 'CLI apply hint must preserve selected conflict policy');

      // 4. Hosted oversized artifact explicitly flagged in preview & refused 422 on apply (zero silent truncation!)
      const ovDb = join(tmp, 'c8-hosted-oversized.sqlite');
      const ovStore = new SqliteLobbyStore(ovDb);
      const nowIso = new Date().toISOString();
      const ovLobby = await ovStore.createLobby({
        lobby_id: 'lob_c8_ov',
        org_id: 'org_c8_ov',
        name: 'Oversized Lobby',
        visibility: 'private',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: 'owner-c8',
        status: 'active',
      });
      await ovStore.addMember({ id: 'c8m1', lobby_id: 'lob_c8_ov', identity_ref: 'owner-c8', role: 'owner', status: 'active' });
      try {
        const bigSha = 'e'.repeat(40);
        const hugeAgent = '# Huge Agent\n' + 'X'.repeat(9_000);
        const callOv = async (actionPath: string, body: Record<string, unknown>) => {
          let res = { status: 0, body: null as any };
          await handleHostedMigrateRoutes({
            path: `/api/v1/agent-lobby/lobbies/lob_c8_ov/migrate/${actionPath}`,
            req: { method: 'POST' } as any,
            store: ovStore,
            scopedLobby: ovLobby,
            isVerifiedPlatformAdminReq: false,
            verifiedAdminIdentity: null,
            sessionIdentity: () => 'owner-c8',
            isLobbyManager: async () => true,
            readBody: async () => body,
            json: (d, s = 200) => {
              res = { status: s, body: d };
            },
            resolveAuthorizedRepoSnapshot: async () => ({
              repoFullName: 'org/huge-repo',
              revisionSha: bigSha,
              files: [{ relPath: '.claude/agents/huge.md', content: hugeAgent }],
            }),
          });
          return res;
        };
        const ovPrev = await callOv('preview', {});
        assert.equal(ovPrev.status, 200);
        assert.equal(ovPrev.body.oversizedItems.length, 1);
        const ovApply = await callOv('apply', {
          explicitApproval: true,
          approvedPreviewDigestSha256: ovPrev.body.preview.previewDigestSha256,
          sourceRevisionSha: bigSha,
        });
        assert.equal(ovApply.status, 422);
        assert.equal(ovApply.body.code, 'MIGRATE_ARTIFACT_TOO_LARGE');
      } finally {
        ovStore.close();
      }
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nverify-phase46-harness-migration: ${passed} passed, ${failed} failed ${failed === 0 ? '✓' : '✗'}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('verify-phase46-harness-migration FAILED:', err);
  process.exit(1);
});
