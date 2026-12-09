// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 10.2.0 (`AO-10C`) Verification — Fail-Closed Signed Execution for Loops & Sandbox
 * + Durable SQLite WAL Local Lobby Store & JSON Migration.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
  type LobbyRequest,
} from '@agent-os-protocol/protocol-core';
import {
  InMemoryLobbyStore,
  SqliteLobbyStore,
  computeLoopCheckpointTermsDigest,
  computeSandboxApplyTermsDigest,
  createResilientLocalLobbyStore,
  migrateJsonLobbyToSqlite,
  verifySignedExecutionGate,
} from '@agent-os/lobby-server';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('failed to allocate free port')));
        return;
      }
      const port = addr.port;
      srv.close(() => resolvePort(port));
    });
  });
}

async function startPanelWithSignedApprovals(port: number) {
  const repoRoot = resolve(process.cwd());
  const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const scriptPath = join(repoRoot, 'agent-os', 'scripts', 'agent-os-panel-server.ts');

  const child = spawn(process.execPath, [tsxCli, scriptPath, '--no-relay', '--port', String(port)], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AGENT_OS_LOBBY_URL: '',
      AGENT_OS_REQUIRE_SIGNED_APPROVALS: '1',
      AGENT_OS_MULTIPLEX_AGENTS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8');
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    const timeout = setTimeout(() => {
      child.kill();
      rejectReady(new Error(`Panel server timed out waiting for AGENT_OS_READY. stderr: ${stderrBuf}`));
    }, 25_000);

    let buf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      for (const line of buf.split('\n')) {
        if (line.includes('AGENT_OS_READY:')) {
          clearTimeout(timeout);
          resolveReady();
          return;
        }
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timeout);
      rejectReady(new Error(`Panel server exited prematurely with code ${code}. stderr: ${stderrBuf}`));
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 250));
      if (!child.killed) child.kill('SIGKILL');
    },
  };
}

async function main(): Promise<void> {
  console.log('verify-signed-execution — Sprint 10.2.0 Fail-Closed Loops/Sandbox & SQLite WAL\n');

  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-sprint-10-2-'));
  const edPair = generateKeyPairSync('ed25519');
  const esPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });

  try {
    await test('1. SqliteLobbyStore WAL mode persists LobbyRequest + DecisionReceipt across close/reopen', async () => {
      const dbPath = join(tmpDir, 'wal-lobby.sqlite');
      const store1 = new SqliteLobbyStore(dbPath);
      assert.equal(store1.journalMode().toLowerCase(), 'wal');

      const termsDigest = computeRequestTermsDigest({
        category: 'general',
        title: 'Deploy v1.8.0',
        terms: { region: 'eu-west-1', rollback: true },
      });
      const payload = buildDecisionReceiptPayload({
        request_id: 'req-wal-1',
        lobby_id: 'local',
        agent_id: 'release-engineer',
        decision: 'approved',
        terms_digest: termsDigest,
        decided_by: 'operator:ronni',
        decided_at: '2026-12-07T12:00:00.000Z',
      });
      const receipt = signDecisionReceiptEd25519(payload, {
        signerId: 'operator:ronni',
        privateKey: edPair.privateKey,
        publicKey: edPair.publicKey,
      });

      const reqItem: LobbyRequest = {
        request_id: 'req-wal-1',
        agent_id: 'release-engineer',
        agent_display_name: 'Release Engineer',
        category: 'general',
        title: 'Deploy v1.8.0',
        description: 'Production release',
        status: 'pending',
        terms: { region: 'eu-west-1', rollback: true },
        terms_digest: termsDigest,
        context: { lobby_id: 'local' },
        created_at: '2026-12-07T11:59:00.000Z',
        updated_at: '2026-12-07T11:59:00.000Z',
      };

      await store1.createLobbyRequest(reqItem);
      await store1.updateLobbyRequest('local', 'req-wal-1', {
        status: 'approved',
        decision_receipt: receipt,
      });
      store1.close();

      const store2 = new SqliteLobbyStore(dbPath);
      try {
        const reloaded = await store2.getLobbyRequest('local', 'req-wal-1');
        assert.ok(reloaded);
        assert.equal(reloaded.status, 'approved');
        assert.equal(reloaded.decision_receipt?.payload_digest, receipt.payload_digest);
        const queried = store2.queryLobbyRequests('local', { status: 'approved' });
        assert.equal(queried.length, 1);
        assert.equal(queried[0].request_id, 'req-wal-1');
      } finally {
        store2.close();
      }
    });

    await test('2. migrateJsonLobbyToSqlite & createResilientLocalLobbyStore migrate legacy JSON losslessly', async () => {
      const legacyJsonPath = join(tmpDir, 'legacy-lobby.json');
      const sqlitePath = join(tmpDir, 'migrated-lobby.sqlite');

      const jsonStore = new InMemoryLobbyStore(legacyJsonPath);
      await jsonStore.createLobbyRequest({
        request_id: 'req-legacy-1',
        agent_id: 'backend-engineer',
        agent_display_name: 'Backend Engineer',
        category: 'general',
        title: 'Legacy Request',
        description: 'Created before SQLite WAL',
        status: 'pending',
        terms_digest: 'a'.repeat(64),
        context: { lobby_id: 'local-legacy' },
        created_at: '2026-12-07T10:00:00.000Z',
        updated_at: '2026-12-07T10:00:00.000Z',
      });
      jsonStore.flushPendingWrites();

      const migration = migrateJsonLobbyToSqlite(legacyJsonPath, sqlitePath);
      assert.equal(migration.migrated, true);
      assert.equal(migration.requestCount, 1);

      const handle = createResilientLocalLobbyStore({ sqlitePath, legacyJsonPath });
      assert.equal(handle.backend, 'sqlite');
      try {
        const found = await handle.store.getLobbyRequest('local-legacy', 'req-legacy-1');
        assert.ok(found);
        assert.equal(found.title, 'Legacy Request');
      } finally {
        if ('close' in handle.store && typeof (handle.store as SqliteLobbyStore).close === 'function') {
          (handle.store as SqliteLobbyStore).close();
        }
      }
    });

    await test('3. verifySignedExecutionGate enforces fail-closed 403/409/400 and accepts Ed25519 & ES256 receipts', () => {
      const digest = computeLoopCheckpointTermsDigest({
        runId: 'run-1',
        action: 'commit',
        goal: 'Ship Phase 10',
      });

      // Default mode (flag off): passes without receipt
      const offRes = verifySignedExecutionGate({
        actionKind: 'loop_checkpoint',
        sourceId: 'run-1',
        expectedTermsDigest: digest,
        requireSigned: false,
      });
      assert.equal(offRes.ok, true);

      // Strict mode: missing receipt -> 403
      const missingRes = verifySignedExecutionGate({
        actionKind: 'loop_checkpoint',
        sourceId: 'run-1',
        expectedTermsDigest: digest,
        requireSigned: true,
      });
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.status, 403);

      // Valid ES256 receipt -> passes
      const esReceipt = signDecisionReceiptEs256(
        buildDecisionReceiptPayload({
          request_id: 'loop:run-1',
          lobby_id: 'local',
          agent_id: 'loop-driver',
          decision: 'approved',
          terms_digest: digest,
          decided_by: 'passkey:ronni',
          decided_at: '2026-12-07T12:00:00.000Z',
        }),
        {
          signerId: 'passkey:ronni',
          privateKey: esPair.privateKey,
          publicKey: esPair.publicKey,
        },
      );
      const okRes = verifySignedExecutionGate({
        actionKind: 'loop_checkpoint',
        sourceId: 'run-1',
        expectedTermsDigest: digest,
        receipt: esReceipt,
        requireSigned: true,
      });
      assert.equal(okRes.ok, true);

      // Mismatched terms_digest -> 409
      const mismatchRes = verifySignedExecutionGate({
        actionKind: 'loop_checkpoint',
        sourceId: 'run-1',
        expectedTermsDigest: 'f'.repeat(64),
        receipt: esReceipt,
        requireSigned: true,
      });
      assert.equal(mismatchRes.ok, false);
      assert.equal(mismatchRes.status, 409);

      // Tampered signature -> 400
      const tampered = { ...esReceipt, signature: 'AAAA' };
      const badSigRes = verifySignedExecutionGate({
        actionKind: 'loop_checkpoint',
        sourceId: 'run-1',
        expectedTermsDigest: digest,
        receipt: tampered,
        requireSigned: true,
      });
      assert.equal(badSigRes.ok, false);
      assert.equal(badSigRes.status, 400);
    });

    await test('4. Live Local Panel with AGENT_OS_REQUIRE_SIGNED_APPROVALS=1 gates Loop checkpoint & Sandbox apply fail-closed', async () => {
      const port = await getFreePort();
      const panel = await startPanelWithSignedApprovals(port);
      const sandboxWorkspace = mkdtempSync(join(tmpdir(), 'agent-os-sbx-ws-'));
      writeFileSync(join(sandboxWorkspace, 'hello.txt'), 'original\n', 'utf8');

      try {
        // 4a: Durable Loop v2 checkpoint approval
        const createLoopRes = await fetch(`${panel.baseUrl}/api/loop/v2/runs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            goal: 'Verify signed checkpoint',
            maxIterations: 3,
            checkpoints: ['commit'],
          }),
        });
        assert.equal(createLoopRes.status, 200);
        const loopBody = (await createLoopRes.json()) as { run: { runId: string; spec: { goal: string } } };
        const runId = loopBody.run.runId;

        // Unsigned approve MUST fail closed with 403
        const unsignedLoopRes = await fetch(`${panel.baseUrl}/api/loop/v2/runs/${encodeURIComponent(runId)}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'commit' }),
        });
        assert.equal(unsignedLoopRes.status, 403);
        const unsignedLoopJson = (await unsignedLoopRes.json()) as { terms_digest: string };
        assert.match(unsignedLoopJson.terms_digest, /^[a-f0-9]{64}$/);

        // Sign the exact expected checkpoint digest -> 200
        const expectedLoopDigest = computeLoopCheckpointTermsDigest({
          runId,
          action: 'commit',
          goal: loopBody.run.spec.goal,
        });
        assert.equal(unsignedLoopJson.terms_digest, expectedLoopDigest);

        const loopReceipt = signDecisionReceiptEd25519(
          buildDecisionReceiptPayload({
            request_id: `loop:${runId}`,
            lobby_id: 'local',
            agent_id: 'loop-driver',
            decision: 'approved',
            terms_digest: expectedLoopDigest,
            decided_by: 'operator:ronni',
            decided_at: new Date().toISOString(),
          }),
          {
            signerId: 'operator:ronni',
            privateKey: edPair.privateKey,
            publicKey: edPair.publicKey,
          },
        );

        const signedLoopRes = await fetch(`${panel.baseUrl}/api/loop/v2/runs/${encodeURIComponent(runId)}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'commit', decision_receipt: loopReceipt }),
        });
        assert.equal(signedLoopRes.status, 200);
        const signedLoopJson = (await signedLoopRes.json()) as { ok: boolean; run: { approvedActions: string[] } };
        assert.equal(signedLoopJson.ok, true);
        assert.ok(signedLoopJson.run.approvedActions.includes('commit'));

        // 4b: Local Sandbox apply fail-closed
        const uniqueTaskId = `sbx-signed-${Date.now()}`;
        const createSbxRes = await fetch(`${panel.baseUrl}/api/sandbox/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: uniqueTaskId,
            workspaceDir: sandboxWorkspace,
          }),
        });
        assert.equal(createSbxRes.status, 200);
        const sbxBody = (await createSbxRes.json()) as { taskId: string; sandboxWorkDir: string };

        // Mutate file inside sandbox only
        writeFileSync(join(sbxBody.sandboxWorkDir, 'hello.txt'), 'mutated-by-agent\n', 'utf8');

        // Unsigned apply MUST fail closed with 403 and NOT mutate host workspace!
        const unsignedSbxRes = await fetch(
          `${panel.baseUrl}/api/sandbox/${encodeURIComponent(sbxBody.taskId)}/apply`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          },
        );
        assert.equal(unsignedSbxRes.status, 403);
        assert.equal(readFileSync(join(sandboxWorkspace, 'hello.txt'), 'utf8'), 'original\n');

        const sbxExpectedDigest = computeSandboxApplyTermsDigest({
          taskId: sbxBody.taskId,
          changedFiles: ['hello.txt'],
        });

        // Stale / wrong file list digest MUST fail closed with 409!
        const wrongDigestReceipt = signDecisionReceiptEd25519(
          buildDecisionReceiptPayload({
            request_id: `sandbox:${sbxBody.taskId}`,
            lobby_id: 'local',
            agent_id: 'sandbox',
            decision: 'approved',
            terms_digest: computeSandboxApplyTermsDigest({
              taskId: sbxBody.taskId,
              changedFiles: ['other.txt'],
            }),
            decided_by: 'operator:ronni',
            decided_at: new Date().toISOString(),
          }),
          {
            signerId: 'operator:ronni',
            privateKey: edPair.privateKey,
            publicKey: edPair.publicKey,
          },
        );
        const staleSbxRes = await fetch(
          `${panel.baseUrl}/api/sandbox/${encodeURIComponent(sbxBody.taskId)}/apply`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision_receipt: wrongDigestReceipt }),
          },
        );
        assert.equal(staleSbxRes.status, 409);
        assert.equal(readFileSync(join(sandboxWorkspace, 'hello.txt'), 'utf8'), 'original\n');

        // Matching signed receipt -> 200 and applies cleanly to host workspace!
        const validSbxReceipt = signDecisionReceiptEd25519(
          buildDecisionReceiptPayload({
            request_id: `sandbox:${sbxBody.taskId}`,
            lobby_id: 'local',
            agent_id: 'sandbox',
            decision: 'approved',
            terms_digest: sbxExpectedDigest,
            decided_by: 'operator:ronni',
            decided_at: new Date().toISOString(),
          }),
          {
            signerId: 'operator:ronni',
            privateKey: edPair.privateKey,
            publicKey: edPair.publicKey,
          },
        );
        const okSbxRes = await fetch(
          `${panel.baseUrl}/api/sandbox/${encodeURIComponent(sbxBody.taskId)}/apply`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision_receipt: validSbxReceipt }),
          },
        );
        assert.equal(okSbxRes.status, 200);
        assert.equal(readFileSync(join(sandboxWorkspace, 'hello.txt'), 'utf8'), 'mutated-by-agent\n');
        await fetch(`${panel.baseUrl}/api/sandbox/${encodeURIComponent(sbxBody.taskId)}`, { method: 'DELETE' });
      } finally {
        await panel.stop();
        rmSync(sandboxWorkspace, { recursive: true, force: true });
      }
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nverify-signed-execution: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
