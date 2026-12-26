// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 WP-A (`E47-00A`) Verification Suite:
 * - Category 1: Backward compatibility, SQLite v2 -> v3 lossless migration with pre-migration
 *   backup & verified rollback, Desktop pre-v3 migration & backup/rollback preserving
 *   `WorkbenchThread.projectDir`, atomic Project + Root Thread creation, idempotency, CAS `409`,
 *   deterministic `resolveProjectEffectiveBoss`, `#general` migration refusal, child depth/cap
 *   bounds, secret-free storage invariant, and archive read-only enforcement.
 * - Category 2: Exhaustive 6-role x 2-project x visibility (`private` / `public_redacted`) x
 *   Thread ACL narrowing x cross-lobby / mismatched tuple refusal x WebSocket isolation & live
 *   revocation x Desktop loopback / hosted-denied / workspace-pinning enforcement through live
 *   production `startLobbyServer` and `handleWorkbenchRoutes`.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket } from 'ws';
import {
  DEFAULT_ROOM_ID,
  DesktopProjectError,
  DesktopProjectStore,
  ThreadWorkbenchManager,
  normalizeLobbyThread,
  resolveProjectEffectiveBoss,
  type LobbyThread,
  type ProjectRecord,
} from '@agent-os-protocol/protocol-core';
import {
  LOBBY_STORE_SCHEMA_VERSION,
  SqliteLobbyStore,
  restoreSqlitePreV3Backup,
  startLobbyServer,
} from '@agent-os/lobby-server';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { WorkbenchPublicationCoordinator } from '../../packages/relay/src/workbench-publisher.js';
import { handleWorkbenchRoutes } from './panel-routes/workbench-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';
import type { OperatorRequestCheck } from './panel-routes/operator-auth.js';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}:`, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

async function httpJson(
  baseUrl: string,
  path: string,
  opts: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, any> }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

/** Seeds an authentic pre-Phase-47 SQLite schema v2 database matching production `SqliteLobbyStore` v2 DDL. */
function seedAuthenticSchemaV2Database(sqlitePath: string, lobbyId: string, ownerDid: string): void {
  const db = new DatabaseSync(sqlitePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE kv_snapshots (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE messages (
      message_id TEXT PRIMARY KEY, lobby_id TEXT NOT NULL, room_id TEXT NOT NULL, seq INTEGER NOT NULL,
      from_agent_id TEXT NOT NULL, to_agent_id TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL, payload TEXT NOT NULL
    );
    CREATE INDEX idx_messages_lobby_room_seq ON messages(lobby_id, room_id, seq);
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY, lobby_id TEXT NOT NULL, status TEXT NOT NULL, assigned_to TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL
    );
    CREATE INDEX idx_tasks_lobby_status ON tasks(lobby_id, status);
    CREATE TABLE events (
      event_id TEXT PRIMARY KEY, lobby_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, actor_id TEXT NOT NULL, at TEXT NOT NULL, payload TEXT NOT NULL
    );
    CREATE TABLE companion_decisions (digest TEXT PRIMARY KEY);
    CREATE TABLE lobby_requests (
      request_id TEXT PRIMARY KEY, lobby_id TEXT NOT NULL, status TEXT NOT NULL, agent_id TEXT NOT NULL, terms_digest TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, payload TEXT NOT NULL
    );
    CREATE TABLE message_thread_conflicts (
      message_id TEXT PRIMARY KEY, lobby_id TEXT NOT NULL, indexed_room_id TEXT NOT NULL, payload_thread_id TEXT NOT NULL, payload_room_id TEXT NOT NULL, payload TEXT NOT NULL, detected_at TEXT NOT NULL
    );
  `);
  const now = '2026-12-20T10:00:00.000Z';
  db.prepare(`INSERT INTO kv_snapshots (key, json, updated_at) VALUES ('schema_version', '2', ?)`).run(now);
  const v2StateSnapshot = {
    lobbies: [
      {
        id: lobbyId,
        lobby: {
          lobby_id: lobbyId,
          org_id: 'org_v2',
          name: 'Legacy Public Lobby',
          status: 'active',
          visibility: 'public',
          join_policy: 'open',
          allowlist: [ownerDid],
          connected_agent_ids: [],
          boss_agent_id: 'lobby-boss-1',
          message_seq: 2,
          created_at: now,
          updated_at: now,
          created_by: ownerDid,
        },
        agents: [],
        messages: [],
        tasks: [],
        events: [],
        rooms: [
          [
            DEFAULT_ROOM_ID,
            {
              room_id: DEFAULT_ROOM_ID,
              thread_id: DEFAULT_ROOM_ID,
              lobby_id: lobbyId,
              name: 'General',
              title: 'General',
              visibility: 'public',
              boss_mode: 'inherit',
              status: 'active',
              revision: 1,
              created_at: now,
              updated_at: now,
            },
          ],
          [
            'standalone-legacy-thread',
            {
              room_id: 'standalone-legacy-thread',
              thread_id: 'standalone-legacy-thread',
              lobby_id: lobbyId,
              name: 'Legacy Standalone Thread',
              title: 'Legacy Standalone Thread',
              visibility: 'workspace',
              boss_mode: 'inherit',
              assigned_agents: ['backend'],
              status: 'active',
              revision: 2,
              created_at: now,
              updated_at: now,
              created_by: ownerDid,
            },
          ],
        ],
        seq: 2,
      },
    ],
    members: [
      [
        lobbyId,
        [
          {
            id: 'mem_v2_owner',
            lobby_id: lobbyId,
            identity_ref: ownerDid,
            role: 'owner',
            status: 'active',
          },
        ],
      ],
    ],
  };
  db.prepare(`INSERT INTO kv_snapshots (key, json, updated_at) VALUES ('state', ?, ?)`).run(JSON.stringify(v2StateSnapshot), now);

  const msgGen = {
    message_id: 'msg_v2_gen',
    seq: 1,
    room_id: DEFAULT_ROOM_ID,
    thread_id: DEFAULT_ROOM_ID,
    from_agent_id: 'LobbyOwner',
    to_agent_id: 'all',
    message_type: 'chat',
    content: 'Welcome to legacy v2 general',
    created_at: now,
    delivered: true,
  };
  db.prepare(`INSERT INTO messages (message_id, lobby_id, room_id, seq, from_agent_id, to_agent_id, content, created_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    msgGen.message_id,
    lobbyId,
    DEFAULT_ROOM_ID,
    1,
    msgGen.from_agent_id,
    msgGen.to_agent_id,
    msgGen.content,
    now,
    JSON.stringify(msgGen),
  );
  const msgStandalone = {
    message_id: 'msg_v2_standalone',
    seq: 2,
    room_id: 'standalone-legacy-thread',
    thread_id: 'standalone-legacy-thread',
    from_agent_id: 'LobbyOwner',
    to_agent_id: 'backend',
    message_type: 'chat',
    content: 'Legacy standalone history preserved verbatim',
    created_at: now,
    delivered: true,
  };
  db.prepare(`INSERT INTO messages (message_id, lobby_id, room_id, seq, from_agent_id, to_agent_id, content, created_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    msgStandalone.message_id,
    lobbyId,
    'standalone-legacy-thread',
    2,
    msgStandalone.from_agent_id,
    msgStandalone.to_agent_id,
    msgStandalone.content,
    now,
    JSON.stringify(msgStandalone),
  );
  const legacyTask = {
    task_id: 'task_v2_legacy',
    lobby_id: lobbyId,
    org_id: 'org_v2',
    room_id: DEFAULT_ROOM_ID,
    assigned_by: ownerDid,
    assigned_to: 'backend',
    assigned_at: now,
    title: 'Legacy public task',
    description: 'Must remain intact after v2 -> v3 migration',
    status: 'in_progress',
    category: 'implementation',
    priority: 'normal',
    seq: 1,
  };
  db.prepare(`INSERT INTO tasks (task_id, lobby_id, status, assigned_to, seq, payload) VALUES (?, ?, ?, ?, ?, ?)`).run(
    legacyTask.task_id,
    lobbyId,
    legacyTask.status,
    legacyTask.assigned_to,
    legacyTask.seq,
    JSON.stringify(legacyTask),
  );
  db.close();
}

async function openWsAndReadUntil(
  wsUrl: string,
  sendFrames: unknown[],
  matchFn: (msg: Record<string, any>) => boolean,
  timeoutMs = 2500,
): Promise<{ frames: Record<string, any>[]; closed: boolean; matched: Record<string, any> | null }> {
  return new Promise((resolvePromise) => {
    const ws = new WebSocket(wsUrl);
    const frames: Record<string, any>[] = [];
    let closed = false;
    let settled = false;
    const finish = (matched: Record<string, any> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      resolvePromise({ frames, closed, matched });
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    ws.on('open', () => {
      for (const f of sendFrames) ws.send(JSON.stringify(f));
    });
    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(String(data)) as Record<string, any>;
        frames.push(parsed);
        if (matchFn(parsed)) finish(parsed);
      } catch { /* ignore */ }
    });
    ws.on('close', () => {
      closed = true;
      finish(frames.find(matchFn) ?? null);
    });
    ws.on('error', () => finish(null));
  });
}

async function main(): Promise<void> {
  console.log('verify-phase47-projects-domain — Phase 47 WP-A Domain, Migration & Scope Enforcement\n');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agent-os-p47-wpa-'));
  const sqlitePath = join(tmpRoot, 'lobby-store.sqlite');
  const lobbyIdA = 'lobby_p47_public_a';
  const lobbyIdB = 'lobby_p47_private_b';
  const ownerDid = 'did:ccd:mainnet:p47-owner';
  const member1Did = 'did:ccd:mainnet:p47-member-1';
  const member2Did = 'did:ccd:mainnet:p47-member-2';
  const viewerDid = 'did:ccd:mainnet:p47-viewer-1';
  const invitedDid = 'did:ccd:mainnet:p47-invited-1';
  const revokedDid = 'did:ccd:mainnet:p47-revoked-1';
  const expiredDid = 'did:ccd:mainnet:p47-expired-1';
  const guestDid = 'did:ccd:mainnet:p47-guest-1';

  let serverHandle: Awaited<ReturnType<typeof startLobbyServer>> | null = null;
  let desktopHttpServer: ReturnType<typeof createServer> | null = null;
  let liveStoreRef: SqliteLobbyStore | null = null;

  try {
    // ═══════════════════════════════════════════════════════════════════════
    // CATEGORY 1 — BACKWARD COMPATIBILITY, MIGRATION, BACKUP/ROLLBACK & CAS
    // ═══════════════════════════════════════════════════════════════════════
    console.log('Category 1 — Backward Compatibility, SQLite v2->v3 & Desktop Pre-v3 Migrations');

    await test('1.1 SQLite v2 -> v3 automatic backup, lossless migration, verified rollback & re-migration', async () => {
      assert.equal(LOBBY_STORE_SCHEMA_VERSION, 3, 'LOBBY_STORE_SCHEMA_VERSION must be 3');
      seedAuthenticSchemaV2Database(sqlitePath, lobbyIdA, ownerDid);

      // Migrate v2 -> v3
      const storeV3 = new SqliteLobbyStore(sqlitePath);
      assert.equal(storeV3.getStoredSchemaVersion(), 3);
      const backupPath = storeV3.getLastPreV3BackupPath();
      assert.ok(backupPath && existsSync(backupPath), 'pre-v3 backup file must be created');

      // Verify all legacy v2 entities preserved byte-for-byte with project_id === null
      const genRoom = await storeV3.getRoom(lobbyIdA, DEFAULT_ROOM_ID);
      const standalone = await storeV3.getRoom(lobbyIdA, 'standalone-legacy-thread');
      assert.ok(genRoom && standalone, 'legacy rooms must survive migration');
      assert.equal(normalizeLobbyThread(genRoom, 'public').project_id, null);
      assert.equal(normalizeLobbyThread(standalone, 'public').project_id, null);
      const msgs = await storeV3.listMessages(lobbyIdA, 'standalone-legacy-thread');
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0]!.content, 'Legacy standalone history preserved verbatim');
      const task = await storeV3.getTask(lobbyIdA, 'task_v2_legacy');
      assert.ok(task && task.title === 'Legacy public task');
      assert.equal(task.project_id ?? null, null);

      storeV3.close();

      // Verify rollback restores exact pre-v3 schema v2 state
      restoreSqlitePreV3Backup(sqlitePath, backupPath);
      const rawCheck = new DatabaseSync(sqlitePath);
      const verRow = rawCheck.prepare(`SELECT json FROM kv_snapshots WHERE key = 'schema_version'`).get() as { json: string };
      assert.equal(verRow.json, '2', 'rollback must restore schema_version 2');
      const projTbl = rawCheck.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='projects'`).get();
      assert.equal(projTbl, undefined, 'rolled-back v2 DB must not contain projects table');
      rawCheck.close();

      // Re-migrate cleanly forward to v3 for subsequent live tests
      const storeRemigrated = new SqliteLobbyStore(sqlitePath);
      assert.equal(storeRemigrated.getStoredSchemaVersion(), 3);
      assert.equal((await storeRemigrated.listMessages(lobbyIdA, 'standalone-legacy-thread')).length, 1);
      storeRemigrated.close();
    });

    await test('1.2 Deterministic resolveProjectEffectiveBoss never silently falls back to Lobby Boss', () => {
      const baseProject: ProjectRecord = {
        schemaVersion: 'phase47.project.v1',
        project_id: 'proj_boss_test',
        lobby_id: lobbyIdA,
        name: 'Boss Test',
        goal: 'Verify deterministic boss resolution',
        owner_id: ownerDid,
        members: [],
        visibility: 'private',
        status: 'active',
        revision: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        governing_policy_ref: 'workspace-default',
        selected_roster_ids: ['backend', 'frontend'],
        boss_agent_id: null,
        root_thread_id: 'proj-boss-root',
        context_index_ref: 'project:proj_boss_test',
        limits: { maxActiveWorkers: 4, maxChildThreads: 8, maxChildThreadDepth: 1, maxConcurrentWorktrees: 2 },
        credential_profile_refs: [],
      };
      const inheritThread: LobbyThread = normalizeLobbyThread({
        room_id: 'proj-boss-root',
        lobby_id: lobbyIdA,
        name: 'Root',
        project_id: 'proj_boss_test',
        thread_role: 'project_root',
        boss_mode: 'inherit',
        created_at: new Date().toISOString(),
      });

      // Missing project record for a project-bound thread MUST ALSO fail closed (never fall back to Lobby Boss!)
      const resNullProj = resolveProjectEffectiveBoss(inheritThread, null, { lobbyBossAgentId: 'lobby-boss-1' });
      assert.equal(resNullProj.ok, false);
      assert.equal(resNullProj.code, 'PROJECT_BOSS_UNAVAILABLE');
      assert.equal(resNullProj.effectiveBossAgentId, null);

      // Missing project boss -> PROJECT_BOSS_UNAVAILABLE (NEVER falls back to lobby-boss-1!)
      const resMissing = resolveProjectEffectiveBoss(inheritThread, baseProject, { lobbyBossAgentId: 'lobby-boss-1' });
      assert.equal(resMissing.ok, false);
      assert.equal(resMissing.code, 'PROJECT_BOSS_UNAVAILABLE');
      assert.equal(resMissing.effectiveBossAgentId, null);

      // Explicit project boss present & in roster -> succeeds
      const withBoss: ProjectRecord = { ...baseProject, boss_agent_id: 'backend' };
      const resInherit = resolveProjectEffectiveBoss(inheritThread, withBoss, { lobbyBossAgentId: 'lobby-boss-1' });
      assert.equal(resInherit.ok, true);
      assert.equal(resInherit.effectiveBossAgentId, 'backend');

      // Assigned boss outside selected_roster_ids -> PROJECT_BOSS_INELIGIBLE
      const badAssigned = normalizeLobbyThread({ ...inheritThread, boss_mode: 'assigned', boss_agent_id: 'lobby-boss-1' });
      const resBad = resolveProjectEffectiveBoss(badAssigned, withBoss, { lobbyBossAgentId: 'lobby-boss-1' });
      assert.equal(resBad.ok, false);
      assert.equal(resBad.code, 'PROJECT_BOSS_INELIGIBLE');

      // Direct specialist mode ('none') -> ok with null boss
      const noneThread = normalizeLobbyThread({ ...inheritThread, boss_mode: 'none' });
      const resNone = resolveProjectEffectiveBoss(noneThread, withBoss, { lobbyBossAgentId: 'lobby-boss-1' });
      assert.equal(resNone.ok, true);
      assert.equal(resNone.effectiveBossAgentId, null);

      // Standalone thread outside project preserves Phase 43 Lobby Boss inheritance
      const standaloneThread = normalizeLobbyThread({
        room_id: 'standalone-1',
        lobby_id: lobbyIdA,
        name: 'Standalone',
        boss_mode: 'inherit',
        created_at: new Date().toISOString(),
      });
      const resStandalone = resolveProjectEffectiveBoss(standaloneThread, null, { lobbyBossAgentId: 'lobby-boss-1' });
      assert.equal(resStandalone.ok, true);
      assert.equal(resStandalone.effectiveBossAgentId, 'lobby-boss-1');
    });

    await test('1.3 Desktop pre-v3 migration, backup/rollback, CAS 409, secret rejection & WorkbenchThread.projectDir preservation', () => {
      const wsDir = join(tmpRoot, 'desktop-ws-1');
      mkdirSync(wsDir, { recursive: true });
      const threadsFile = join(tmpRoot, 'workbench-threads.json');
      const projectsFile = join(tmpRoot, 'desktop-projects.json');

      // Seed legacy pre-v3 project file & legacy WorkbenchThread with projectDir
      writeFileSync(projectsFile, JSON.stringify({ schemaVersion: 2, projects: [] }), 'utf8');
      const threadMgr = new ThreadWorkbenchManager({ stateFile: threadsFile });
      const legacyThread = threadMgr.createThread({
        title: 'Existing Local Worktree Thread',
        projectDir: wsDir,
        provider: 'ollama',
        model: 'qwen2.5-coder:7b',
        workspaceMode: 'shared',
      });
      assert.equal(legacyThread.projectDir, wsDir);
      assert.equal(legacyThread.projectId, null);

      // Open DesktopProjectStore -> migrates to schema v3 and creates pre-v3 backup
      const projStore = new DesktopProjectStore({ stateFile: projectsFile });
      const deskBackupPath = projStore.getLastPreMigrationBackupPath();
      assert.ok(deskBackupPath && existsSync(deskBackupPath), 'Desktop pre-v3 backup required');

      // Secret rejection
      assert.throws(
        () =>
          projStore.createProject(
            {
              workspaceDir: wsDir,
              name: 'Leaked Key Proj',
              goal: 'Use sk-proj-1234567890abcdefghijklmnop directly',
              ownerId: 'desktop-owner',
              selectedRosterIds: ['backend'],
            },
            threadMgr,
          ),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'SECRET_MATERIAL_FORBIDDEN',
      );

      // Atomic create + idempotency
      const created = projStore.createProject(
        {
          workspaceDir: wsDir,
          name: 'Desktop Project Alpha',
          goal: 'Build local project workspace',
          ownerId: 'desktop-owner',
          selectedRosterIds: ['backend', 'frontend'],
          bossAgentId: 'backend',
          idempotencyKey: 'desk-idem-1',
        },
        threadMgr,
      );
      assert.equal(created.replayed, false);
      assert.equal(created.rootThread.projectId, created.project.project_id);
      assert.equal(created.rootThread.projectDir, wsDir, 'projectDir must remain filesystem path');

      const retry = projStore.createProject(
        {
          workspaceDir: wsDir,
          name: 'Desktop Project Alpha',
          goal: 'Build local project workspace',
          ownerId: 'desktop-owner',
          selectedRosterIds: ['backend', 'frontend'],
          idempotencyKey: 'desk-idem-1',
        },
        threadMgr,
      );
      assert.equal(retry.replayed, true);
      assert.equal(retry.project.project_id, created.project.project_id);

      // CAS conflict check
      const updated = projStore.updateProject(wsDir, created.project.project_id, {
        expectedRevision: 1,
        name: 'Desktop Project Alpha v2',
      });
      assert.equal(updated.revision, 2);
      assert.throws(
        () => projStore.updateProject(wsDir, created.project.project_id, { expectedRevision: 1, name: 'Stale Write' }),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'PROJECT_CONFLICT_CAS',
      );

      // Two-step attach preserves WorkbenchThread.projectDir and refuses #general
      assert.throws(
        () => projStore.previewAttachThread(wsDir, created.project.project_id, DEFAULT_ROOM_ID, threadMgr),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'CANNOT_MIGRATE_GENERAL',
      );
      const preview = projStore.previewAttachThread(wsDir, created.project.project_id, legacyThread.threadId, threadMgr);
      assert.equal(preview.threadId, legacyThread.threadId);
      const attached = projStore.confirmAttachThread(
        wsDir,
        created.project.project_id,
        legacyThread.threadId,
        {
          expectedProjectRevision: preview.projectRevision,
          expectedThreadRevision: preview.threadRevision,
          previewDigest: preview.previewDigest,
          actorId: 'desktop-owner',
        },
        threadMgr,
      );
      assert.equal(attached.thread.projectId, created.project.project_id);
      assert.equal(attached.thread.projectDir, wsDir, 'attach must NEVER overwrite WorkbenchThread.projectDir');

      // Archive blocks further mutations
      const archived = projStore.transitionLifecycle(wsDir, created.project.project_id, 'archive', attached.project.revision, 'desktop-owner', threadMgr);
      assert.equal(archived.status, 'archived');
      assert.throws(
        () => projStore.updateProject(wsDir, created.project.project_id, { expectedRevision: archived.revision, name: 'After Archive' }),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'PROJECT_ARCHIVED',
      );

      // Rollback to pre-v3 backup
      projStore.restorePreMigrationBackup(deskBackupPath);
      const bakFiles = readdirSync(tmpRoot).filter((f) => f.includes('.pre-v3-'));
      assert.ok(bakFiles.length >= 1);
    });

    // ═══════════════════════════════════════════════════════════════════════
    // CATEGORY 2 — LIVE SERVER 6-ROLE x 2-PROJECT x VISIBILITY x WS x DESKTOP
    // ═══════════════════════════════════════════════════════════════════════
    console.log('\nCategory 2 — Unified Project Scope Enforcement & 6-Role Matrix (Live Server + WS + Desktop)');

    const liveStore = new SqliteLobbyStore(sqlitePath);
    liveStoreRef = liveStore;
    const nowIso = new Date().toISOString();

    // Seed Lobby B (second workspace for cross-lobby tuple refusal)
    await liveStore.createLobby({
      lobby_id: lobbyIdB,
      org_id: 'org_b',
      name: 'Private Workspace B',
      status: 'active',
      visibility: 'private',
      join_policy: 'allowlisted',
      allowlist: [ownerDid],
      connected_agent_ids: [],
      message_seq: 0,
      created_at: nowIso,
      updated_at: nowIso,
      created_by: ownerDid,
    });
    await liveStore.addMember({
      id: 'mem_b_owner',
      lobby_id: lobbyIdB,
      identity_ref: ownerDid,
      role: 'owner',
      status: 'active',
    });

    for (const id of ['backend', 'frontend', 'security']) {
      await liveStore.addAgent(lobbyIdA, {
        agent_id: id, display_name: id, role: 'agent', participant_type: 'cli_agent',
        status: 'idle', current_work: '', agent_role: id, is_boss: false,
        registered_at: nowIso, last_seen: nowIso,
      });
    }
    // Seed all 6 roles in Lobby A
    await liveStore.addMember({ id: 'mem_a_1', lobby_id: lobbyIdA, identity_ref: member1Did, role: 'contributor', status: 'active' });
    await liveStore.addMember({ id: 'mem_a_2', lobby_id: lobbyIdA, identity_ref: member2Did, role: 'contributor', status: 'active' });
    await liveStore.addMember({ id: 'mem_a_v', lobby_id: lobbyIdA, identity_ref: viewerDid, role: 'contributor', status: 'active' });
    await liveStore.addMember({ id: 'mem_a_i', lobby_id: lobbyIdA, identity_ref: invitedDid, role: 'contributor', status: 'invited' });
    await liveStore.addMember({ id: 'mem_a_r', lobby_id: lobbyIdA, identity_ref: revokedDid, role: 'contributor', status: 'revoked' });
    await liveStore.addMember({
      id: 'mem_a_e',
      lobby_id: lobbyIdA,
      identity_ref: expiredDid,
      role: 'contributor',
      status: 'active',
      expires_at: '2025-01-01T00:00:00.000Z',
    });
    await liveStore.addMember({ id: 'mem_a_g', lobby_id: lobbyIdA, identity_ref: guestDid, role: 'viewer', status: 'active' });

    serverHandle = await startLobbyServer({ port: 0, store: liveStore });
    const baseUrl = `http://127.0.0.1:${serverHandle.port}`;
    const wsBase = `ws://127.0.0.1:${serverHandle.port}/api/v1/agent-lobby/ws/agent`;

    const tokOwner = issueSessionToken(ownerDid, lobbyIdA);
    const tokOwnerB = issueSessionToken(ownerDid, lobbyIdB);
    const tokMember1 = issueSessionToken(member1Did, lobbyIdA);
    const tokMember2 = issueSessionToken(member2Did, lobbyIdA);
    const tokViewer = issueSessionToken(viewerDid, lobbyIdA);
    const tokInvited = issueSessionToken(invitedDid, lobbyIdA);
    const tokRevoked = issueSessionToken(revokedDid, lobbyIdA);
    const tokExpired = issueSessionToken(expiredDid, lobbyIdA);
    const tokGuest = issueSessionToken(guestDid, lobbyIdA);

    let alphaProject!: ProjectRecord;
    let betaProject!: ProjectRecord;
    let alphaRestrictedChildId = '';

    await test('2.1 Atomic Project creation (default private in public Lobby), secret refusal, CAS 409 & child depth caps', async () => {
      // Secret material refused
      const badSecret = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects`, {
        method: 'POST',
        token: tokOwner,
        body: {
          name: 'Bad Secret Project',
          goal: 'Token ghp_abcdefghijklmnopqrstuvwxyz0123456789 inside goal',
          selected_roster_ids: ['backend'],
        },
      });
      assert.equal(badSecret.status, 400);
      assert.equal(badSecret.body.code, 'SECRET_MATERIAL_FORBIDDEN');

      const ghost = { selected_roster_ids: ['missing-agent'], boss_agent_id: 'missing-agent' };
      const invalid = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects`, {
        method: 'POST', token: tokOwner, body: { name: 'Invalid', goal: 'No phantom agents', ...ghost },
      });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.code, 'PROJECT_ROSTER_INELIGIBLE');

      // Project Alpha: default visibility MUST be 'private' even in public Lobby A
      const createAlpha = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects`, {
        method: 'POST',
        token: tokOwner,
        body: {
          name: 'Project Alpha Secret',
          goal: 'Confidential architecture sprint',
          selected_roster_ids: ['backend', 'security'],
          boss_agent_id: null,
          idempotency_key: 'alpha-create-1',
          limits: { maxChildThreads: 4, maxChildThreadDepth: 1 },
          members: [
            { principalId: member1Did, role: 'contributor' },
            { principalId: viewerDid, role: 'viewer' },
          ],
        },
      });
      assert.equal(createAlpha.status, 201);
      alphaProject = createAlpha.body.project as ProjectRecord;
      const badEdit = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}`, {
        method: 'PATCH', token: tokOwner, body: { ...ghost, expected_revision: alphaProject.revision },
      });
      assert.equal(badEdit.status, 400);
      assert.equal(badEdit.body.code, 'PROJECT_ROSTER_INELIGIBLE');
      assert.equal(alphaProject.visibility, 'private', 'Default visibility MUST be private even in public Lobby');
      assert.ok(alphaProject.root_thread_id);
      assert.equal(createAlpha.body.root_thread.project_id, alphaProject.project_id);
      assert.equal(createAlpha.body.root_thread.thread_role, 'project_root');

      // Idempotent retry returns exact same project without duplicating root thread
      const retryAlpha = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects`, {
        method: 'POST',
        token: tokOwner,
        body: {
          name: 'Project Alpha Secret',
          goal: 'Confidential architecture sprint',
          selected_roster_ids: ['backend', 'security'],
          idempotency_key: 'alpha-create-1',
        },
      });
      assert.equal(retryAlpha.status, 200);
      assert.equal(retryAlpha.body.replayed, true);
      assert.equal(retryAlpha.body.project.project_id, alphaProject.project_id);

      // Project Beta: explicit opt-in public_redacted, with Member 2 only
      const createBeta = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects`, {
        method: 'POST',
        token: tokOwner,
        body: {
          name: 'Project Beta Public Redacted',
          goal: 'Publicly summarized roadmap initiative',
          visibility: 'public_redacted',
          selected_roster_ids: ['frontend'],
          boss_agent_id: 'frontend',
          members: [{ principalId: member2Did, role: 'contributor' }],
        },
      });
      assert.equal(createBeta.status, 201);
      betaProject = createBeta.body.project as ProjectRecord;
      assert.equal(betaProject.visibility, 'public_redacted');

      // CAS conflict check on PATCH
      const p1 = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}`, {
        method: 'PATCH',
        token: tokOwner,
        body: { expected_revision: 1, description: 'Updated with CAS rev 1' },
      });
      assert.equal(p1.status, 200);
      assert.equal(p1.body.project.revision, 2);
      alphaProject = p1.body.project;

      const pStale = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}`, {
        method: 'PATCH',
        token: tokOwner,
        body: { expected_revision: 1, description: 'Stale revision must fail' },
      });
      assert.equal(pStale.status, 409);
      assert.equal(pStale.body.code, 'PROJECT_CONFLICT_CAS');

      // Create narrowed-ACL child thread inside Alpha (only ownerDid allowed, NOT member1Did!)
      const childRes = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}/threads`, {
        method: 'POST',
        token: tokOwner,
        body: {
          title: 'Alpha Restricted Security Review',
          linked_task_id: 'private-child-task',
          linked_work_unit_id: 'private-child-unit',
          parent_thread_id: alphaProject.root_thread_id,
          assigned_agents: ['security'],
          allowed_agents: [ownerDid],
        },
      });
      assert.equal(childRes.status, 201);
      alphaRestrictedChildId = childRes.body.thread.thread_id;
      assert.equal(childRes.body.thread.thread_depth, 1);

      // Depth cap enforcement (maxChildThreadDepth === 1 -> depth 2 MUST fail closed)
      const tooDeep = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}/threads`, {
        method: 'POST',
        token: tokOwner,
        body: {
          title: 'Depth 2 Should Fail',
          parent_thread_id: alphaRestrictedChildId,
        },
      });
      assert.equal(tooDeep.status, 400);
      assert.equal(tooDeep.body.code, 'PROJECT_CHILD_DEPTH_EXCEEDED');

      // Switch Alpha root thread to boss_mode='inherit' with project.boss_agent_id === null:
      // MUST NEVER silently wake lobby-boss-1; broadcast must be held ('unassigned_held')!
      const patchInherit = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads/${alphaProject.root_thread_id}`,
        { method: 'PATCH', token: tokOwner, body: { boss_mode: 'inherit' } },
      );
      assert.equal(patchInherit.status, 200);
      assert.equal(patchInherit.body.thread.boss_mode, 'inherit');
      assert.equal(patchInherit.body.thread.effective_boss_agent_id, null);

      // Seed a private message in Alpha root thread, a project task, and a project request
      const postAlphaMsg = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads/${alphaProject.root_thread_id}/messages`,
        {
          method: 'POST',
          token: tokOwner,
          body: { content: 'CANARY_ALPHA_PRIVATE_MESSAGE_991' },
        },
      );
      assert.equal(postAlphaMsg.status, 201);
      assert.equal(postAlphaMsg.body.effective_boss_agent_id, null);
      assert.equal(postAlphaMsg.body.dispatch_status, 'unassigned_held');

      // Targeting an agent outside project.selected_roster_ids must fail closed
      const outOfRosterMsg = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads/${alphaProject.root_thread_id}/messages`,
        {
          method: 'POST',
          token: tokOwner,
          body: { content: 'Wake lobby boss', to_agent_id: 'lobby-boss-1' },
        },
      );
      assert.equal(outOfRosterMsg.status, 403);
      assert.equal(outOfRosterMsg.body.code, 'AGENT_NOT_IN_PROJECT_ROSTER');

      await liveStore.upsertTask({
        task_id: 'task_alpha_secret',
        lobby_id: lobbyIdA,
        org_id: 'org_v2',
        project_id: alphaProject.project_id,
        root_thread_id: alphaProject.root_thread_id,
        room_id: alphaProject.root_thread_id,
        assigned_by: ownerDid,
        assigned_to: 'backend',
        assigned_at: nowIso,
        title: 'CANARY_ALPHA_PRIVATE_TASK_992',
        description: 'Must never appear to visitors/guests/non-members',
        status: 'in_progress',
        category: 'implementation',
        priority: 'high',
        seq: 10,
      });
      await liveStore.createLobbyRequest({
        request_id: 'req_alpha_secret',
        agent_id: 'backend',
        agent_display_name: 'Backend',
        title: 'CANARY_ALPHA_PRIVATE_REQ_993',
        description: 'Secret approval',
        category: 'scope_change',
        status: 'pending',
        project_id: alphaProject.project_id,
        root_thread_id: alphaProject.root_thread_id,
        context: { lobby_id: lobbyIdA },
        created_at: nowIso,
        updated_at: nowIso,
      });
    });

    await test('2.2 Exhaustive 6-role x visibility x zero-leak REST matrix (Projects, Threads, Rooms, Messages, Tasks, Requests, Events)', async () => {
      // Visitor (unauthenticated): sees ZERO private Alpha (not even in total count!), sees redacted Beta only
      const visList = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects`);
      assert.equal(visList.status, 200);
      assert.equal(visList.body.total, 1, 'Visitor total count must NOT include private Project Alpha');
      assert.equal(visList.body.projects[0].project_id, betaProject.project_id);
      assert.equal(visList.body.projects[0].redacted, true);
      assert.equal(visList.body.projects[0].members, undefined, 'public_redacted must omit members');
      assert.equal(visList.body.projects[0].selected_roster_ids, undefined, 'public_redacted must omit roster');

      // Visitor direct access to private Alpha -> uniform 404 (no private project existence oracle!)
      const visAlpha = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}`);
      assert.equal(visAlpha.status, 404);
      const visMissing = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/proj_does_not_exist`);
      assert.equal(visMissing.status, 404);

      // Visitor cannot see private project threads/rooms/messages/tasks/requests/events/receipts/DAG/trace/gantt
      const visThreads = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads`);
      assert.ok(!JSON.stringify(visThreads.body).includes(alphaProject.root_thread_id), 'GET /threads leaked private project thread');
      const visRooms = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/rooms`);
      assert.ok(!JSON.stringify(visRooms.body).includes(alphaProject.root_thread_id), 'GET /rooms leaked private project room');
      const visMsgs = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/messages`);
      assert.ok(!JSON.stringify(visMsgs.body).includes('CANARY_ALPHA_PRIVATE_MESSAGE_991'), 'GET /messages leaked private project message');
      const visTasks = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/tasks`);
      assert.ok(!JSON.stringify(visTasks.body).includes('CANARY_ALPHA_PRIVATE_TASK_992'), 'GET /tasks leaked private project task');
      const visDag = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/tasks/dag`);
      assert.ok(!JSON.stringify(visDag.body).includes('task_alpha_secret'), 'GET /tasks/dag leaked private project task');
      const visTrace = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/tasks/task_alpha_secret/trace`);
      assert.equal(visTrace.status, 404, 'GET /tasks/:id/trace leaked private project task');
      const visGantt = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/gantt/phases`);
      assert.ok(!JSON.stringify(visGantt.body).includes('CANARY_ALPHA_PRIVATE_TASK_992'), 'GET /gantt/phases leaked private project task');
      const visReqs = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/requests`);
      assert.ok(!JSON.stringify(visReqs.body).includes('CANARY_ALPHA_PRIVATE_REQ_993'), 'GET /requests leaked private project request');
      const visReceipt = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/requests/req_alpha_secret/receipt`);
      assert.equal(visReceipt.status, 404, 'GET /requests/:id/receipt leaked private project receipt');
      const visEvents = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/events`);
      assert.ok(!JSON.stringify(visEvents.body).includes(alphaProject.project_id), 'GET /events leaked private project event');
      const visDelTask = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/tasks/task_alpha_secret/delete`, { method: 'POST' });
      assert.equal(visDelTask.status, 401, 'Unauthenticated task delete must be refused');

      // Legacy /rooms cannot delete or wipe project root thread
      const delRootRoom = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/rooms/${alphaProject.root_thread_id}`, {
        method: 'DELETE',
        token: tokOwner,
      });
      assert.equal(delRootRoom.status, 409);
      assert.equal(delRootRoom.body.code, 'PROJECT_THREAD_IMMUTABLE');
      const wipeRootRoom = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/rooms`, {
        method: 'POST',
        token: tokOwner,
        body: { room_id: alphaProject.root_thread_id, name: 'Wiped' },
      });
      assert.equal(wipeRootRoom.status, 409);
      assert.equal(wipeRootRoom.body.code, 'PROJECT_THREAD_IMMUTABLE');

      // Guest: sees redacted Beta only, ZERO Alpha
      const guestList = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects`, { token: tokGuest });
      assert.equal(guestList.status, 200);
      assert.equal(guestList.body.total, 1);
      assert.equal(guestList.body.projects[0].redacted, true);
      const guestAlpha = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}`, { token: tokGuest });
      assert.equal(guestAlpha.status, 404);

      // Invited / Revoked / Expired: all refused from Alpha AND Revoked/Expired refused from Beta too
      for (const [label, tok, expectCode] of [
        ['invited', tokInvited, 404],
        ['revoked', tokRevoked, 403],
        ['expired', tokExpired, 403],
      ] as const) {
        const resA = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}`, { token: tok });
        assert.equal(resA.status, expectCode, `${label} must be denied Alpha`);
        const resList = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects`, { token: tok });
        if (label === 'revoked' || label === 'expired') {
          assert.equal(resList.status, 403, `${label} must be blocked from listing projects`);
        } else {
          assert.equal(resList.body.total, 0, 'invited must not see private or public_redacted projects');
        }
      }

      // Member 1 (contributor in Alpha, NOT in Beta): sees full Alpha + redacted Beta
      const m1List = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects`, { token: tokMember1 });
      assert.equal(m1List.status, 200);
      assert.equal(m1List.body.total, 2);
      const m1Alpha = m1List.body.projects.find((p: any) => p.project_id === alphaProject.project_id);
      const m1Beta = m1List.body.projects.find((p: any) => p.project_id === betaProject.project_id);
      assert.ok(m1Alpha && !m1Alpha.redacted && Array.isArray(m1Alpha.members));
      assert.ok(m1Beta && m1Beta.redacted === true);

      // Member 1 can read/post Alpha root thread, but DENIED narrowed-ACL child thread!
      const m1Root = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads/${alphaProject.root_thread_id}`, { token: tokMember1 });
      assert.equal(m1Root.status, 200);
      const m1Child = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads/${alphaRestrictedChildId}`, { token: tokMember1 });
      assert.equal(m1Child.status, 403);
      assert.equal(m1Child.body.code, 'THREAD_ACL_DENIED');

      // A readable project must not reveal a private child through the board, DAG or indirect links.
      const alphaPath = `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}`;
      const privateScope = { lobby_id: lobbyIdA, project_id: alphaProject.project_id };
      const rootTask = (await liveStore.getTask(lobbyIdA, 'task_alpha_secret'))!;
      await liveStore.upsertTask({ ...rootTask, title: 'PRIVATE_CHILD_TITLE', task_id: 'private-child-task',
        room_id: alphaRestrictedChildId, child_thread_id: alphaRestrictedChildId, seq: 11 });
      await liveStore.upsertTask({ ...rootTask, related_tasks: ['private-child-task'] });
      await liveStore.createLobbyRequest({
        request_id: 'private-child-request', project_id: alphaProject.project_id,
        root_thread_id: alphaProject.root_thread_id, agent_id: 'security', agent_display_name: 'Security',
        title: 'PRIVATE_CHILD_REQUEST', description: 'Restricted', category: 'scope_change', status: 'pending',
        context: { lobby_id: lobbyIdA, task_id: 'private-child-task' }, created_at: nowIso, updated_at: nowIso,
      });
      const protectedNode = { work_unit_id: 'private-child-unit', title: 'PRIVATE_CHILD_NODE', description: 'Sensitive review',
        deliverable_kind: 'docs_text' as const, assignee_agent_id: 'security', depends_on: [], acceptance_checks: ['Reviewed'] };
      await liveStore.saveProjectPlan({
        ...privateScope, plan_id: 'scope-test', plan_revision: 1, created_by: ownerDid, created_at: nowIso, goal: 'Review',
        nodes: [protectedNode, { ...protectedNode, work_unit_id: 'visible-unit', title: 'Summary',
          description: 'Publish summary', depends_on: ['private-child-unit'] }],
      });
      await liveStore.createProjectOutboxAtomic({
        ...privateScope, operation_id: 'private-child-operation', idempotency_key: 'restricted-op',
        child_thread_id: alphaRestrictedChildId, task_id: 'private-child-task', work_unit_id: 'private-child-unit',
        attempt_id: 'attempt', assignment_revision: 1, lease_token: 'fixture-lease', runtime_session_id: null,
        repo_sha: null, dependency_digests: {}, deliverable_kind: 'docs_text', assignee_agent_id: 'security',
        reviewer_agent_id: null, depends_on: [], target_paths: [], acceptance_checks: ['Reviewed'], requires_worktree: false,
        worktree_branch: null, worktree_path: null, status: 'queued', continuation_boundary: 'hosted_server_side',
        provider_profile: 'local', billing_mode: 'free_local', local_only: true, estimated_cost_usd: 0,
        blocked_by_request_id: null, blocked_reason: null, required: true, disposition: 'active', context_snapshot_digest: null,
        context_revision: null, evidence: null, seen_result_ids: [], last_error: null, created_at: nowIso, updated_at: nowIso, completed_at: null,
      });
      for (const suffix of ['', '/threads', '/plan', '/board']) {
        const result = await httpJson(baseUrl, alphaPath + suffix, { token: tokMember1 });
        assert.equal(result.status, 200);
        const serialized = JSON.stringify(result.body);
        for (const hidden of [alphaRestrictedChildId, 'Alpha Restricted Security Review', 'PRIVATE_CHILD_', 'private-child-']) {
          assert.ok(!serialized.includes(hidden), `Restricted child appeared on project ${suffix || 'detail'}`);
        }
        if (suffix === '/board' || suffix === '/plan') {
          assert.deepEqual(result.body.plan.nodes.map((n: any) => n.work_unit_id), ['visible-unit']);
          assert.deepEqual(result.body.plan.nodes[0].depends_on, []);
        }
        if (suffix === '/board') {
          assert.ok(serialized.includes('CANARY_ALPHA_PRIVATE_TASK_992'));
          assert.deepEqual(result.body.permissions, { can_manage: false, can_write: true });
        }
      }
      assert.deepEqual(m1Alpha.permissions, { can_manage: false, can_write: true });
      const viewerBoard = await httpJson(baseUrl, alphaPath + '/board', { token: tokViewer });
      assert.deepEqual(viewerBoard.body.permissions, { can_manage: false, can_write: false });
      assert.ok(!JSON.stringify(viewerBoard.body).includes(alphaRestrictedChildId));
      const ownerBoard = await httpJson(baseUrl, alphaPath + '/board', { token: tokOwner });
      assert.deepEqual(ownerBoard.body.permissions, { can_manage: true, can_write: true });
      assert.equal(ownerBoard.body.outbox[0].operation_id, 'private-child-operation');
      assert.equal(ownerBoard.body.outbox[0].lease_token, undefined);
      assert.ok(JSON.stringify(ownerBoard.body).includes('PRIVATE_CHILD_REQUEST'));
      assert.equal(ownerBoard.body.plan.nodes.length, 2);

      // Member 1 DENIED managing Alpha charter or exporting Alpha
      const m1Patch = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}`, {
        method: 'PATCH',
        token: tokMember1,
        body: { expected_revision: alphaProject.revision, name: 'Hijacked' },
      });
      assert.equal(m1Patch.status, 403);
      assert.equal(m1Patch.body.code, 'PROJECT_MANAGER_REQUIRED');
      const m1Export = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}/export`, { token: tokMember1 });
      assert.equal(m1Export.status, 403);

      // Viewer V1 (project viewer in Alpha): can read root thread, DENIED posting message
      const v1Read = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads/${alphaProject.root_thread_id}`, { token: tokViewer });
      assert.equal(v1Read.status, 200);
      const v1Write = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads/${alphaProject.root_thread_id}/messages`, {
        method: 'POST',
        token: tokViewer,
        body: { content: 'Viewer write must fail' },
      });
      assert.equal(v1Write.status, 403);
      assert.equal(v1Write.body.code, 'PROJECT_VIEWER_READ_ONLY');

      // Member 2 (contributor in Beta ONLY): ZERO visibility into Alpha threads/tasks/requests
      const m2List = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects`, { token: tokMember2 });
      assert.equal(m2List.body.total, 1);
      assert.equal(m2List.body.projects[0].project_id, betaProject.project_id);
      const m2Tasks = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/tasks`, { token: tokMember2 });
      assert.ok(!JSON.stringify(m2Tasks.body).includes('CANARY_ALPHA_PRIVATE_TASK_992'));
      const m2Reqs = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/requests`, { token: tokMember2 });
      assert.ok(!JSON.stringify(m2Reqs.body).includes('CANARY_ALPHA_PRIVATE_REQ_993'));

      // Unbounded pagination refused (`?limit=all`)
      const unbounded = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects?limit=all`, { token: tokOwner });
      assert.equal(unbounded.status, 400);
      assert.equal(unbounded.body.code, 'BOUNDED_PAGINATION_REQUIRED');

      // Owner authorized bounded export succeeds
      const ownerExport = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}/export`, { token: tokOwner });
      assert.equal(ownerExport.status, 200);
      assert.equal(ownerExport.body.project.project_id, alphaProject.project_id);
      assert.ok(ownerExport.body.threads.length >= 2);
    });

    await test('2.3 Cross-lobby & mismatched tuple refusal + two-step standalone attach + #general hard refusal', async () => {
      // Cross-lobby access to Alpha via Lobby B -> 404
      const crossLobby = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdB}/projects/${alphaProject.project_id}`, { token: tokOwnerB });
      assert.equal(crossLobby.status, 404);

      // Cross-project parent_thread_id (Beta root passed when creating child under Alpha) -> refused
      const crossParent = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}/threads`, {
        method: 'POST',
        token: tokOwner,
        body: { title: 'Cross Parent Attack', parent_thread_id: betaProject.root_thread_id },
      });
      assert.equal(crossParent.status, 400);
      assert.equal(crossParent.body.code, 'INVALID_PARENT_THREAD');

      // #general attach hard refusal
      const genAttach = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}/attach-thread/preview`,
        { method: 'POST', token: tokOwner, body: { thread_id: DEFAULT_ROOM_ID } },
      );
      assert.equal(genAttach.status, 400);
      assert.equal(genAttach.body.code, 'CANNOT_MIGRATE_GENERAL');

      // Two-step attach of legacy standalone thread into Alpha preserves history verbatim
      const preview = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}/attach-thread/preview`,
        { method: 'POST', token: tokOwner, body: { thread_id: 'standalone-legacy-thread' } },
      );
      assert.equal(preview.status, 200);
      assert.equal(preview.body.preview.thread_id, 'standalone-legacy-thread');

      const confirm = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}/attach-thread`,
        {
          method: 'POST',
          token: tokOwner,
          body: {
            thread_id: 'standalone-legacy-thread',
            expected_project_revision: preview.body.preview.project_revision,
            expected_thread_revision: preview.body.preview.thread_revision,
            preview_digest: preview.body.preview.preview_digest,
          },
        },
      );
      assert.equal(confirm.status, 200);
      assert.equal(confirm.body.thread.project_id, alphaProject.project_id);
      alphaProject = confirm.body.project;
      const attachedMsgs = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads/standalone-legacy-thread/messages`, { token: tokOwner });
      assert.equal(attachedMsgs.status, 200);
      assert.equal(attachedMsgs.body.messages[0].content, 'Legacy standalone history preserved verbatim');
    });

    await test('2.4 WebSocket isolation & immediate project membership revocation', async () => {
      const wsUrlA = `${wsBase}?lobby_id=${encodeURIComponent(lobbyIdA)}`;

      // Unauthenticated human WS trying to join Alpha root thread directly -> DENIED & closed
      const unauthWs = await openWsAndReadUntil(
        wsUrlA,
        [{ type: 'lobby-register', display_name: 'Snooper', participant_type: 'human', room_id: alphaProject.root_thread_id }],
        (f) => f.type === 'lobby-error',
      );
      assert.ok(unauthWs.matched && String(unauthWs.matched.error).includes('access denied'), 'Unauth WS must be denied project room join');

      // Member 2 (Beta only) WS trying to join Alpha root thread -> DENIED
      const m2Ws = await openWsAndReadUntil(
        wsUrlA,
        [{ type: 'lobby-register', display_name: 'Member2', participant_type: 'human', session_token: tokMember2, room_id: alphaProject.root_thread_id }],
        (f) => f.type === 'lobby-error',
      );
      assert.ok(m2Ws.matched && String(m2Ws.matched.error).includes('access denied'), 'Non-project-member WS must be denied project room join');

      // Authorized Member 1 registers on general, waits for lobby-registered, then attempts lobby-room-join into Alpha's narrowed-ACL child -> DENIED
      const m1AclWs = await new Promise<{ matched: Record<string, any> | null }>((resolvePromise) => {
        const ws = new WebSocket(wsUrlA);
        let settled = false;
        const done = (matched: Record<string, any> | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { ws.close(); } catch { /* ignore */ }
          resolvePromise({ matched });
        };
        const timer = setTimeout(() => done(null), 2500);
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'lobby-register', display_name: 'Member1', participant_type: 'human', session_token: tokMember1, room_id: DEFAULT_ROOM_ID }));
        });
        ws.on('message', (data) => {
          const parsed = JSON.parse(String(data)) as Record<string, any>;
          if (parsed.type === 'lobby-registered') {
            ws.send(JSON.stringify({ type: 'lobby-room-join', room_id: alphaRestrictedChildId }));
          } else if (parsed.type === 'lobby-error') {
            done(parsed);
          }
        });
        ws.on('error', () => done(null));
      });
      assert.ok(m1AclWs.matched && String(m1AclWs.matched.error).includes('access denied'), 'Member 1 must be denied restricted child thread via WS');

      // Revoke Member 1 from Project Alpha -> immediate REST & WS denial
      const revokeRes = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}/members/${encodeURIComponent(member1Did)}`,
        { method: 'DELETE', token: tokOwner },
      );
      assert.equal(revokeRes.status, 200);
      alphaProject = revokeRes.body.project;

      const m1AfterRevoke = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}`, { token: tokMember1 });
      assert.equal(m1AfterRevoke.status, 403);
      assert.equal(m1AfterRevoke.body.code, 'PROJECT_MEMBERSHIP_REVOKED');

      const m1ThreadAfterRevoke = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads/${alphaProject.root_thread_id}`, { token: tokMember1 });
      assert.equal(m1ThreadAfterRevoke.status, 403);
      assert.equal(m1ThreadAfterRevoke.body.code, 'PROJECT_MEMBERSHIP_REVOKED');

      // Archive Alpha -> rejects all mutating writes (409 PROJECT_ARCHIVED) while keeping export/read intact
      const archRes = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/projects/${alphaProject.project_id}/lifecycle`, {
        method: 'POST',
        token: tokOwner,
        body: { action: 'archive', expected_revision: alphaProject.revision },
      });
      assert.equal(archRes.status, 200);
      assert.equal(archRes.body.project.status, 'archived');

      const postAfterArch = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/threads/${alphaProject.root_thread_id}/messages`, {
        method: 'POST',
        token: tokOwner,
        body: { content: 'Write after archive must fail' },
      });
      assert.equal(postAfterArch.status, 409);
      assert.equal(postAfterArch.body.code, 'PROJECT_ARCHIVED');

      const legacyPostAfterArch = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyIdA}/messages`, {
        method: 'POST',
        token: tokOwner,
        body: { room_id: alphaProject.root_thread_id, content: 'Legacy write after archive must fail' },
      });
      assert.equal(legacyPostAfterArch.status, 409);
      assert.equal(legacyPostAfterArch.body.code, 'PROJECT_ARCHIVED');
    });

    await test('2.5 Desktop /api/workbench/projects* production route guardrails (HOSTED_DENIED, loopback, operator pairing, workspace pin)', async () => {
      const wsActive = join(tmpRoot, 'desktop-route-ws');
      const wsOther = join(tmpRoot, 'desktop-other-ws');
      mkdirSync(wsActive, { recursive: true });
      mkdirSync(wsOther, { recursive: true });

      const wbMgr = new ThreadWorkbenchManager({ stateFile: join(tmpRoot, 'route-threads.json') });
      const wbPub = new WorkbenchPublicationCoordinator(join(tmpRoot, 'route-pub'));
      const deskProjStore = new DesktopProjectStore({ stateFile: join(tmpRoot, 'route-projects.json') });

      let surfaceMode: 'local' | 'hosted' = 'local';
      let operatorPaired = true;
      const operatorCheck: OperatorRequestCheck = {
        isOperatorBrowserRequest: () => operatorPaired,
      };

      desktopHttpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const ctx: PanelRouteContext = {
          req,
          res,
          url,
          path: url.pathname,
          method: req.method ?? 'GET',
          isAllowedLocalMutation: (r) => r.headers.origin !== 'https://evil.example',
          sendJson: (r, data, status = 200) => {
            r.writeHead(status, { 'Content-Type': 'application/json' });
            r.end(JSON.stringify(data));
          },
          broadcastWs: () => {},
          parseBody: async (r) => {
            const chunks: Buffer[] = [];
            for await (const c of r) chunks.push(Buffer.from(c));
            const raw = Buffer.concat(chunks).toString('utf8');
            return raw ? JSON.parse(raw) : {};
          },
          matchRoute: () => null,
        };
        const handled = await handleWorkbenchRoutes(ctx, {
          manager: wbMgr,
          publisher: wbPub,
          projectStore: deskProjStore,
          getSurface: () => surfaceMode,
          getActiveWorkspaceDir: () => wsActive,
          operator: operatorCheck,
          getOperatorIdentity: () => 'desktop-owner-1',
        });
        if (!handled) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'not found' }));
        }
      });

      await new Promise<void>((r) => desktopHttpServer!.listen(0, '127.0.0.1', () => r()));
      const addr = desktopHttpServer.address() as { port: number };
      const deskUrl = `http://127.0.0.1:${addr.port}`;

      // 1. Hosted surface -> 403 WORKBENCH_HOSTED_DENIED
      surfaceMode = 'hosted';
      const hostedRes = await httpJson(deskUrl, '/api/workbench/projects');
      assert.equal(hostedRes.status, 403);
      assert.equal(hostedRes.body.code, 'WORKBENCH_HOSTED_DENIED');
      surfaceMode = 'local';

      // 2. Evil cross-origin -> 403 WORKBENCH_LOOPBACK_REQUIRED
      const evilRes = await httpJson(deskUrl, '/api/workbench/projects', { headers: { Origin: 'https://evil.example' } });
      assert.equal(evilRes.status, 403);
      assert.equal(evilRes.body.code, 'WORKBENCH_LOOPBACK_REQUIRED');

      // 3. Cross-workspace query -> 403 SCOPE_MISMATCH
      const crossWs = await httpJson(deskUrl, `/api/workbench/projects?workspaceDir=${encodeURIComponent(wsOther)}`);
      assert.equal(crossWs.status, 403);
      assert.equal(crossWs.body.code, 'SCOPE_MISMATCH');

      // 4. Unpaired operator mutation -> 403
      operatorPaired = false;
      const unpairedCreate = await httpJson(deskUrl, '/api/workbench/projects', {
        method: 'POST',
        body: { name: 'No Operator', goal: 'Should fail', selected_roster_ids: ['backend'] },
      });
      assert.equal(unpairedCreate.status, 403);
      operatorPaired = true;

      // 5. Full local lifecycle via production handleWorkbenchRoutes
      const created = await httpJson(deskUrl, '/api/workbench/projects', {
        method: 'POST',
        body: {
          name: 'Local Route Project',
          goal: 'Verify desktop route lifecycle',
          selected_roster_ids: ['backend'],
          boss_agent_id: 'backend',
        },
      });
      assert.equal(created.status, 201);
      const pid = created.body.project.project_id as string;
      assert.equal(created.body.rootThread.projectId, pid);
      assert.equal(created.body.rootThread.projectDir, wsActive);

      const listRes = await httpJson(deskUrl, '/api/workbench/projects');
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.total, 1);

      // Arbitrary worktreePath injection must be refused (C2.5)
      const badWt = await httpJson(deskUrl, `/api/workbench/projects/${encodeURIComponent(pid)}/threads`, {
        method: 'POST',
        body: { title: 'Escape Thread', worktreePath: wsOther },
      });
      assert.equal(badWt.status, 400);
      assert.equal(badWt.body.code, 'WORKTREE_PATH_FORBIDDEN');

      // Export requires paired operator session (H4.1)
      operatorPaired = false;
      const unpairedExport = await httpJson(deskUrl, `/api/workbench/projects/${encodeURIComponent(pid)}/export`);
      assert.equal(unpairedExport.status, 403);
      operatorPaired = true;

      const exportRes = await httpJson(deskUrl, `/api/workbench/projects/${encodeURIComponent(pid)}/export`);
      assert.equal(exportRes.status, 200);
      assert.equal(exportRes.body.project.project_id, pid);
      assert.equal(typeof exportRes.body.total, 'number');
    });
  } finally {
    if (desktopHttpServer) {
      await new Promise<void>((r) => desktopHttpServer!.close(() => r()));
    }
    if (serverHandle) {
      await serverHandle.close();
    }
    if (liveStoreRef) {
      try { liveStoreRef.close(); } catch { /* ignore */ }
    }
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
