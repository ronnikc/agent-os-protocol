// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 18.4.0 (`AO-18E`) Verification Gate — Production SQLite WAL Lobby Store,
 * Atomic Lossless Migration from `lobby-store-db.json`, `/health` Telemetry &
 * Unified `agent-os doctor --full`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  InMemoryLobbyStore,
  LOBBY_STORE_SCHEMA_VERSION,
  resolveHostedLobbyStore,
  SqliteLobbyStore,
  startLobbyServer,
} from '@agent-os/lobby-server';
import {
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}:`, err instanceof Error ? err.message : String(err));
  }
}

async function main(): Promise<void> {
  console.log('verify-lobby-sqlite-migration — Phase 18 Sprint 18.4.0 SQLite WAL Lobby & Doctor Gate\n');

  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-lobby-sqlite-'));
  const legacyJsonPath = join(tmpDir, 'lobby-store-db.json');
  const sqlitePath = join(tmpDir, 'lobby-store.sqlite');

  try {
    const nowIso = new Date().toISOString();
    const lobbyId = 'lobby_mig_prod_1';
    const orgId = 'org_mig_prod';

    // Seed a realistic legacy JSON lobby-store-db.json with lobbies, sealed provider key, tasks,
    // signed LobbyRequest, KB entry, integration, message, and nicknames
    const legacyStore = new InMemoryLobbyStore(legacyJsonPath);
    await legacyStore.createLobby({
      lobby_id: lobbyId,
      org_id: orgId,
      name: 'Production Swarm Lobby',
      status: 'active',
      visibility: 'private',
      join_policy: 'allowlisted',
      allowlist: ['did:ccd:mainnet:owner-1'],
      connected_agent_ids: [],
      message_seq: 0,
      created_at: nowIso,
      updated_at: nowIso,
      created_by: 'did:ccd:mainnet:owner-1',
    });
    await legacyStore.setAgentNickname(lobbyId, 'backend-dev', 'Viktor');
    await legacyStore.putProviderKey({
      id: 'pk_mig_1',
      lobby_id: lobbyId,
      agent_ref: null,
      provider: 'anthropic',
      encrypted_key: 'k1.opaque-ciphertext-fixture.iv.tag',
      encryption_key_id: 'k1',
      key_hint: 'sk-ant-...1234',
      created_by_identity_ref: 'did:ccd:mainnet:owner-1',
      created_at: nowIso,
      updated_at: nowIso,
    });
    await legacyStore.addIntegration({
      id: 'int_mig_1',
      lobby_id: lobbyId,
      provider: 'github',
      status: 'active',
      scopes: ['repo:read'],
      installed_by_identity_ref: 'did:ccd:mainnet:owner-1',
      repo_full_name: 'ronnikc/agent-os-protocol',
      branch: 'main',
      created_at: nowIso,
      updated_at: nowIso,
    });
    await legacyStore.upsertKnowledgeBase({
      id: 'kb_mig_1',
      lobby_id: lobbyId,
      repository_url: 'https://github.com/ronnikc/agent-os-protocol',
      branch: 'main',
      kb_root_path: 'docs',
      last_synced_at: nowIso,
    });
    await legacyStore.upsertTask({
      task_id: 'task_mig_1',
      lobby_id: lobbyId,
      org_id: orgId,
      assigned_by: 'boss',
      assigned_to: 'backend-dev',
      assigned_at: nowIso,
      title: 'Verify SQLite WAL migration',
      description: 'Ensure zero data loss',
      status: 'in_progress',
      category: 'implementation',
      priority: 'high',
      seq: 1,
    });
    await legacyStore.appendMessage(lobbyId, {
      message_id: 'msg_mig_1',
      room_id: 'general',
      from_agent_id: 'boss',
      to_agent_id: 'all',
      message_type: 'chat',
      content: 'Switching hosted lobby to SQLite WAL',
      created_at: nowIso,
      delivered: true,
      seq: 1,
    });

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const termsDigest = computeRequestTermsDigest({
      title: 'Approve DB cutover',
      category: 'commit_approval',
      terms: { target: 'sqlite-wal' },
    });
    const receipt = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: 'req_mig_1',
        lobby_id: lobbyId,
        agent_id: 'devops-engineer',
        decision: 'approved',
        decided_by: 'did:ccd:mainnet:owner-1',
        terms_digest: termsDigest,
        decided_at: nowIso,
      },
      { privateKey, publicKey, signerId: 'did:ccd:mainnet:owner-1' },
    );

    await legacyStore.createLobbyRequest({
      request_id: 'req_mig_1',
      agent_id: 'devops-engineer',
      agent_display_name: 'DevOps Engineer',
      title: 'Approve DB cutover',
      description: 'Migrate hosted JSON to SQLite WAL',
      category: 'commit_approval',
      status: 'approved',
      context: { lobby_id: lobbyId, terms_digest: termsDigest },
      decision_receipt: receipt,
      created_at: nowIso,
      updated_at: nowIso,
    });
    legacyStore.flushPendingWrites();
    assert.ok(existsSync(legacyJsonPath), 'legacy JSON fixture must be written to disk');

    await test('Companion confirmations survive SQLite restart and concurrent writers', async () => {
      const db = join(tmpDir, 'confirmations.sqlite');
      const one = new SqliteLobbyStore(db);
      const original = await one.createLobbyRequest({
        request_id: 'phone', agent_id: 'test', agent_display_name: 'Test', title: 'Verify',
        description: 'Confirm from phone', category: 'general', context: { lobby_id: lobbyId },
        status: 'pending', created_at: nowIso, updated_at: nowIso,
      });
      const two = new SqliteLobbyStore(db);
      try {
        const second = await two.getLobbyRequest(lobbyId, 'phone');
        assert.ok(second);
        assert.equal(one.recordCompanionDecision(original, termsDigest), 'recorded');
        assert.equal(two.recordCompanionDecision(second, termsDigest), 'duplicate');
        await one.updateLobbyRequest(lobbyId, 'phone', { status: 'approved' });
        assert.equal(two.recordCompanionDecision(second, receipt.payload_digest), 'stale');
      } finally {
        two.close();
        one.close();
      }
      const restored = new SqliteLobbyStore(db);
      try {
        assert.deepEqual(restored.getSnapshot().companionDecisions, [termsDigest]);
      } finally {
        restored.close();
      }
    });

    await test('1. Atomic one-time migration imports 100% of legacy JSON entities into SQLite WAL & preserves .migrated.bak', async () => {
      const resolved = resolveHostedLobbyStore({
        backend: 'sqlite',
        storeFile: legacyJsonPath,
        sqlitePath,
        legacyJsonPath,
      });
      try {
        assert.equal(resolved.storeBackend, 'sqlite');
        assert.equal(resolved.storeSchemaVersion, LOBBY_STORE_SCHEMA_VERSION);
        assert.equal(resolved.migratedFromJson, true);
        assert.equal(resolved.journalMode, 'wal');
        assert.ok(resolved.backupJsonPath && existsSync(resolved.backupJsonPath), '.migrated.bak must be preserved');
        assert.ok(existsSync(legacyJsonPath), 'original JSON file must remain intact');
        assert.equal(resolved.migrationCounts?.lobbyCount, 1);
        assert.equal(resolved.migrationCounts?.taskCount, 1);
        assert.equal(resolved.migrationCounts?.requestCount, 1);
        assert.equal(resolved.migrationCounts?.messageCount, 1);
        assert.equal(resolved.migrationCounts?.kbCount, 1);
        assert.equal(resolved.migrationCounts?.providerKeyCount, 1);
        assert.equal(resolved.migrationCounts?.integrationCount, 1);
        assert.equal(resolved.migrationCounts?.nicknameCount, 1);

        // Verify every entity reads back identically from SqliteLobbyStore
        const lobbies = await resolved.store.listLobbies();
        assert.equal(lobbies.length, 1);
        assert.equal(lobbies[0].name, 'Production Swarm Lobby');
        const nicks = await resolved.store.getAgentNicknames(lobbyId);
        assert.equal(nicks['backend-dev'], 'Viktor');
        const pk = await resolved.store.getProviderKey(lobbyId, 'anthropic');
        assert.equal(pk?.encrypted_key, 'k1.opaque-ciphertext-fixture.iv.tag');
        const integ = await resolved.store.getIntegration(lobbyId, 'github');
        assert.equal(integ?.repo_full_name, 'ronnikc/agent-os-protocol');
        const kb = await resolved.store.getKnowledgeBase(lobbyId);
        assert.equal(kb?.kb_root_path, 'docs');
        const tasks = await resolved.store.listTasks(lobbyId);
        assert.equal(tasks.length, 1);
        const reqs = await resolved.store.listLobbyRequests(lobbyId);
        assert.equal(reqs.length, 1);
        assert.equal(reqs[0].decision_receipt?.payload_digest, receipt.payload_digest);
      } finally {
        if (resolved.store instanceof SqliteLobbyStore) resolved.store.close();
      }
    });

    await test('2. Second boot is idempotent (migratedFromJson=false, zero duplicates) & survives close/reopen writes', async () => {
      const boot2 = resolveHostedLobbyStore({
        backend: 'sqlite',
        storeFile: legacyJsonPath,
        sqlitePath,
        legacyJsonPath,
      });
      try {
        assert.equal(boot2.migratedFromJson, false, 'second boot must skip migration idempotently');
        assert.equal((await boot2.store.listTasks(lobbyId)).length, 1);
        await boot2.store.upsertTask({
          task_id: 'task_post_mig_2',
          lobby_id: lobbyId,
          org_id: orgId,
          assigned_by: 'boss',
          assigned_to: 'qa-engineer',
          assigned_at: nowIso,
          title: 'Post-migration task',
          description: 'Must survive restart',
          status: 'pending',
          category: 'testing',
          priority: 'normal',
          seq: 2,
        });
      } finally {
        if (boot2.store instanceof SqliteLobbyStore) boot2.store.close();
      }

      const boot3 = resolveHostedLobbyStore({
        backend: 'sqlite',
        storeFile: legacyJsonPath,
        sqlitePath,
        legacyJsonPath,
      });
      try {
        const tasks = await boot3.store.listTasks(lobbyId);
        assert.equal(tasks.length, 2, 'post-migration SQLite WAL task must survive restart');
      } finally {
        if (boot3.store instanceof SqliteLobbyStore) boot3.store.close();
      }
    });

    await test('3. Live LobbyServer /health exposes SQLite WAL telemetry with zero secrets & ecosystem defaults to sqlite', async () => {
      const ecoRaw = readFileSync(join(REPO_ROOT, 'deploy', 'ecosystem.config.cjs'), 'utf8');
      assert.match(ecoRaw, /AGENT_OS_LOBBY_STORE_BACKEND.*'sqlite'/);

      const sqliteStore = new SqliteLobbyStore(sqlitePath);
      const running = await startLobbyServer({ port: 0, store: sqliteStore });
      try {
        const res = await fetch(`http://127.0.0.1:${running.port}/health`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          lobbies: number;
          storeBackend: string;
          storeSchemaVersion: number;
          migratedFromJson: boolean;
          journalMode?: string;
        };
        assert.equal(body.ok, true);
        assert.ok(body.lobbies >= 1, 'migrated lobby must be present on /health');
        assert.equal(body.storeBackend, 'sqlite');
        assert.equal(body.storeSchemaVersion, LOBBY_STORE_SCHEMA_VERSION);
        assert.equal(body.journalMode, 'wal');
        assert.ok(!JSON.stringify(body).includes('opaque-ciphertext-fixture'), '/health must never leak sealed keys');
      } finally {
        await running.close();
      }
    });

    await test('4. Unified `agent-os doctor --full --json --no-local-probe` reports complete stack health offline', () => {
      const out = execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'bin', 'agent-os.mjs'), 'doctor', '--full', '--json', '--no-local-probe'],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
        },
      );
      const report = JSON.parse(out) as {
        node: string;
        sqlite: boolean;
        fullStack?: {
          node: { version: string };
          osSandbox: { activeTier: string; nativeBackend: string };
          browserCdp: { binary: { available: boolean } };
          localLlmAndByok: { providersEnvPresent: Record<string, boolean> };
          lobbyStore: { configuredBackend: string; walSupported: boolean };
          mcpProxy: { cliReady: boolean };
          sbom: { generatorReady: boolean };
          networkProbes: { skipped: boolean };
        };
      };
      assert.ok(report.fullStack, 'expected fullStack section in doctor --full output');
      assert.equal(report.sqlite, true);
      assert.equal(report.fullStack.lobbyStore.walSupported, true);
      assert.equal(report.fullStack.mcpProxy.cliReady, true);
      assert.equal(report.fullStack.sbom.generatorReady, true);
      assert.equal(report.fullStack.networkProbes.skipped, true);
    });

    await test('5. Graceful Node 20 fallback keeps hosted Lobby online in JSON mode when node:sqlite is unavailable', async () => {
      const degraded = resolveHostedLobbyStore({
        backend: 'sqlite',
        storeFile: legacyJsonPath,
        sqlitePath: join(tmpDir, 'never-created.sqlite'),
        legacyJsonPath,
        sqliteAvailableOverride: false,
      });
      assert.equal(degraded.storeBackend, 'json');
      assert.equal(degraded.migratedFromJson, false);
      assert.equal(degraded.fallbackReason, 'node_sqlite_unavailable');
      assert.equal((await degraded.store.listLobbies()).length, 1);
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nverify-lobby-sqlite-migration: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
