// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 19.2.0 Verification — Zero-Knowledge E2EE Multi-Device Sync (`AO-19C`).
 *
 * Verifies:
 *   1. Device A -> ciphertext-only Lobby Server -> Device B round-trip across ALL 4
 *      allowed namespaces (`living-memory`, `custom-skills`, `agent-presets`, `finops-policies`).
 *   2. Server blindness: stored blobs contain ZERO plaintext tokens/strings from synced payloads;
 *      raw plaintext PUT attempts are rejected with `400 CIPHERTEXT_ONLY_REQUIRED`.
 *   3. AAD `{ ownerDid, namespace, version }` and ciphertext/authTag tamper rejection (fail-closed).
 *   4. Optimistic Concurrency Control (`409 OCC_VERSION_CONFLICT`) on stale writes + clean
 *      version increment on retry.
 *   5. Fail-closed `SYNC_SCOPE_FORBIDDEN` blocking workspace source trees, `.env`, `*.vault.json`,
 *      `*.ccd-wallet`, `*.agent-os-recovery.json`, API keys, PEM private keys, and raw national ID PII
 *      (both client-side pre-encryption AND server-side namespace allowlist).
 */

import assert from 'node:assert/strict';
import {
  ALLOWED_SYNC_NAMESPACES,
  checkSyncScope,
  decryptSyncEnvelope,
  deriveSyncEncryptionKey,
  E2eeSyncClient,
  encryptSyncEnvelope,
  OCC_VERSION_CONFLICT_CODE,
  SYNC_SCOPE_FORBIDDEN_CODE,
  SyncScopeForbiddenError,
  type E2eeSyncCiphertextBlob,
} from '@agent-os-protocol/protocol-core';
import {
  E2eeSyncBlobStore,
  InMemoryLobbyStore,
  startLobbyServer,
} from '@agent-os/lobby-server';

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Sprint 19.2.0 — Zero-Knowledge E2EE Multi-Device Sync Verification\n');

  const ownerDid = 'did:ccd:mainnet:cred:sync-owner-19c';
  const passkeyPrfSecret = 'passkey-prf-output-32-byte-secret-material-device-ab';
  const recoverySalt = 'recovery-salt-user-19c-unique';

  const syncStore = new E2eeSyncBlobStore();
  const lobby = await startLobbyServer({
    port: 0,
    store: new InMemoryLobbyStore(),
    syncBlobStore: syncStore,
  });
  const baseUrl = `http://127.0.0.1:${lobby.port}`;

  try {
    // 1. Device A -> Ciphertext-Only Server -> Device B across all 4 allowed namespaces
    await check('1. Device A -> ciphertext server -> Device B round-trip across all 4 namespaces', async () => {
      const deviceA = new E2eeSyncClient({
        baseUrl,
        ownerDid,
        rootSecret: passkeyPrfSecret,
        salt: recoverySalt,
        deviceId: 'laptop-device-a',
      });
      const deviceB = new E2eeSyncClient({
        baseUrl,
        ownerDid,
        rootSecret: passkeyPrfSecret,
        salt: recoverySalt,
        deviceId: 'desktop-device-b',
      });

      const fixtures: Record<(typeof ALLOWED_SYNC_NAMESPACES)[number], Record<string, unknown>> = {
        'living-memory': {
          entries: [{ id: 'mem-1', topic: 'architecture-preferences', note: 'SENTINEL_MEMORY_ALPHA_42' }],
        },
        'custom-skills': {
          skills: [{ slug: 'my-triage-skill', version: '1.1.0', summary: 'SENTINEL_SKILL_BETA_77' }],
        },
        'agent-presets': {
          presets: [{ id: 'preset-eu-finops', agents: ['security-auditor', 'finops-guard'], tag: 'SENTINEL_PRESET_GAMMA_99' }],
        },
        'finops-policies': {
          policies: [{ workspace: 'default', dailyBudgetUsd: 25, maxSingleCallUsd: 2.5, marker: 'SENTINEL_FINOPS_DELTA_11' }],
        },
      };

      for (const ns of ALLOWED_SYNC_NAMESPACES) {
        const pushed = await deviceA.pushNamespace(ns, fixtures[ns], 0);
        assert.equal(pushed.ok, true, `push for ${ns} must succeed`);
        if (pushed.ok) {
          assert.equal(pushed.blob.version, 1);
          assert.equal(pushed.blob.algorithm, 'AES-256-GCM');
          assert.equal(pushed.blob.kdf, 'HKDF-SHA256');
        }

        const pulled = await deviceB.pullNamespace<Record<string, unknown>>(ns);
        assert.equal(pulled.ok, true, `pull for ${ns} on Device B must succeed`);
        if (pulled.ok) {
          assert.equal(pulled.version, 1);
          assert.deepEqual(pulled.payload, fixtures[ns]);
        }
      }

      // List synced namespaces via GET /api/v1/sync
      const listResp = await fetch(`${baseUrl}/api/v1/sync`, {
        headers: { 'X-Agent-OS-Owner-Did': ownerDid },
      });
      assert.equal(listResp.status, 200);
      const listBody = (await listResp.json()) as { namespaces: Array<{ namespace: string; version: number }> };
      assert.equal(listBody.namespaces.length, 4);
    });

    // 2. Server blindness & plaintext PUT rejection
    await check('2. Server blindness (zero plaintext stored) & raw plaintext PUT rejected (400)', async () => {
      const serializedServerDb = JSON.stringify(syncStore.rawDump());
      for (const sentinel of [
        'SENTINEL_MEMORY_ALPHA_42',
        'SENTINEL_SKILL_BETA_77',
        'SENTINEL_PRESET_GAMMA_99',
        'SENTINEL_FINOPS_DELTA_11',
        'architecture-preferences',
        'my-triage-skill',
      ]) {
        assert.equal(
          serializedServerDb.includes(sentinel),
          false,
          `server store must NEVER contain plaintext '${sentinel}'`,
        );
      }

      const plaintextAttempt = await fetch(`${baseUrl}/api/v1/sync/living-memory`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Agent-OS-Owner-Did': ownerDid,
        },
        body: JSON.stringify({
          expectedVersion: 1,
          payload: { leaked: 'plaintext' },
          blob: { version: 2, nonceB64: 'AAAAAAAAAAAAAAAA', ciphertextB64: 'AAAA', authTagB64: 'AAAAAAAAAAAAAAAAAAAAAA==' },
        }),
      });
      assert.equal(plaintextAttempt.status, 400);
      const errJson = (await plaintextAttempt.json()) as { code: string };
      assert.equal(errJson.code, 'CIPHERTEXT_ONLY_REQUIRED');
    });

    // 3. AAD & ciphertext tamper rejection
    await check('3. AAD { ownerDid, namespace, version } & ciphertext/authTag tamper rejected', () => {
      const key = deriveSyncEncryptionKey({
        rootSecret: passkeyPrfSecret,
        salt: recoverySalt,
        ownerDid,
        namespace: 'finops-policies',
      });
      const blob = encryptSyncEnvelope({
        ownerDid,
        namespace: 'finops-policies',
        version: 3,
        payload: { dailyBudgetUsd: 50 },
        key,
      });

      // Valid decryption works
      const dec = decryptSyncEnvelope<{ dailyBudgetUsd: number }>({
        blob,
        key,
        expectedOwnerDid: ownerDid,
        expectedNamespace: 'finops-policies',
        expectedVersion: 3,
      });
      assert.equal(dec.dailyBudgetUsd, 50);

      // Tamper ciphertext byte -> must fail GCM authentication
      const tamperedCipher = Buffer.from(blob.ciphertextB64, 'base64');
      tamperedCipher[0] ^= 0xff;
      assert.throws(() =>
        decryptSyncEnvelope({
          blob: { ...blob, ciphertextB64: tamperedCipher.toString('base64') },
          key,
        }),
      );

      // Tamper AAD version (replay as v4) -> must fail GCM authentication
      const replayedBlob: E2eeSyncCiphertextBlob = { ...blob, version: 4 };
      assert.throws(() => decryptSyncEnvelope({ blob: replayedBlob, key }));

      // Tamper AAD ownerDid -> must fail GCM authentication
      assert.throws(() =>
        decryptSyncEnvelope({
          blob: { ...blob, ownerDid: 'did:ccd:mainnet:cred:attacker' },
          key,
        }),
      );

      // Wrong derived key (wrong secret) -> must fail
      const wrongKey = deriveSyncEncryptionKey({
        rootSecret: 'wrong-passkey-prf-secret-material-000000',
        salt: recoverySalt,
        ownerDid,
        namespace: 'finops-policies',
      });
      assert.throws(() => decryptSyncEnvelope({ blob, key: wrongKey }));
    });

    // 4. Optimistic Concurrency Control (`409 OCC_VERSION_CONFLICT`)
    await check('4. Optimistic Concurrency Control returns 409 OCC_VERSION_CONFLICT on stale writes', async () => {
      const deviceA = new E2eeSyncClient({
        baseUrl,
        ownerDid,
        rootSecret: passkeyPrfSecret,
        salt: recoverySalt,
        deviceId: 'device-a',
      });
      const deviceB = new E2eeSyncClient({
        baseUrl,
        ownerDid,
        rootSecret: passkeyPrfSecret,
        salt: recoverySalt,
        deviceId: 'device-b',
      });

      // Device A advances living-memory from v1 -> v2
      const v2 = await deviceA.pushNamespace('living-memory', { entries: [{ id: 'mem-2', note: 'v2' }] }, 1);
      assert.equal(v2.ok, true);

      // Stale Device B still thinks version is 1 -> must get 409 OCC_VERSION_CONFLICT
      const conflict = await deviceB.pushNamespace('living-memory', { entries: [{ id: 'mem-stale', note: 'conflict' }] }, 1);
      assert.equal(conflict.ok, false);
      if (!conflict.ok) {
        assert.equal(conflict.status, 409);
        assert.equal(conflict.code, OCC_VERSION_CONFLICT_CODE);
        assert.equal(conflict.currentVersion, 2);
      }

      // Device B pulls v2, merges, and retries with expectedVersion=2 -> succeeds at v3
      const pulledV2 = await deviceB.pullNamespace<{ entries: Array<{ id: string }> }>('living-memory');
      assert.equal(pulledV2.ok, true);
      if (pulledV2.ok) {
        assert.equal(pulledV2.version, 2);
        const v3 = await deviceB.pushNamespace(
          'living-memory',
          { entries: [...pulledV2.payload.entries, { id: 'mem-3', note: 'merged' }] },
          pulledV2.version,
        );
        assert.equal(v3.ok, true);
        if (v3.ok) assert.equal(v3.blob.version, 3);
      }
    });

    // 5. Fail-closed `SYNC_SCOPE_FORBIDDEN` across client guard & server route
    await check('5. Fail-closed SYNC_SCOPE_FORBIDDEN blocks source code, vaults, keys & PII', async () => {
      const key = deriveSyncEncryptionKey({
        rootSecret: passkeyPrfSecret,
        salt: recoverySalt,
        ownerDid,
        namespace: 'living-memory',
      });

      // Forbidden namespace client-side
      assert.throws(
        () =>
          encryptSyncEnvelope({
            ownerDid,
            namespace: 'workspace-source',
            version: 1,
            payload: { note: 'nope' },
            key,
          }),
        (err: unknown) => err instanceof SyncScopeForbiddenError && err.code === SYNC_SCOPE_FORBIDDEN_CODE,
      );

      // Forbidden namespace server-side -> 403 SYNC_SCOPE_FORBIDDEN
      const forbiddenServerNs = await fetch(`${baseUrl}/api/v1/sync/wallet-keys`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Agent-OS-Owner-Did': ownerDid },
        body: JSON.stringify({ expectedVersion: 0, blob: { version: 1, nonceB64: 'AAAA', ciphertextB64: 'AAAA', authTagB64: 'AAAA' } }),
      });
      assert.equal(forbiddenServerNs.status, 403);
      const forbiddenJson = (await forbiddenServerNs.json()) as { code: string };
      assert.equal(forbiddenJson.code, SYNC_SCOPE_FORBIDDEN_CODE);

      // Forbidden payloads rejected BEFORE encryption
      const forbiddenPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
        { label: 'workspace source tree', payload: { workspaceFiles: ['src/index.ts'] } },
        { label: 'source file path', payload: { path: 'packages/protocol-core/src/index.ts' } },
        { label: '.env file', payload: { path: '.env.local' } },
        { label: 'vault json', payload: { file: 'device.vault.json' } },
        { label: 'ccd wallet', payload: { export: 'my.ccd-wallet' } },
        { label: 'recovery bundle', payload: { backup: 'backup.agent-os-recovery.json' } },
        { label: 'OpenAI API key', payload: { note: 'sk-proj-1234567890abcdefghijklmno' } },
        { label: 'PEM private key', payload: { note: '-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----' } },
        { label: 'raw national ID PII', payload: { profile: { nationalId: '123456-7890' } } },
      ];

      for (const item of forbiddenPayloads) {
        const res = checkSyncScope('living-memory', item.payload);
        assert.equal(res.allowed, false, `must reject ${item.label}`);
        assert.equal(res.code, SYNC_SCOPE_FORBIDDEN_CODE, `must return SYNC_SCOPE_FORBIDDEN for ${item.label}`);
        assert.throws(
          () =>
            encryptSyncEnvelope({
              ownerDid,
              namespace: 'living-memory',
              version: 1,
              payload: item.payload,
              key,
            }),
          (err: unknown) => err instanceof SyncScopeForbiddenError && err.code === SYNC_SCOPE_FORBIDDEN_CODE,
        );
      }
    });
  } finally {
    lobby.httpServer.closeAllConnections?.();
    await lobby.close();
  }

  console.log(`\nALL ${passed}/${passed} SPRINT 19.2.0 ZERO-KNOWLEDGE E2EE SYNC CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('verify-e2ee-sync failed:', err);
  process.exit(1);
});
