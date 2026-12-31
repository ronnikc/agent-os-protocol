#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 57 / Sprint 57.0.3 (`V9-13`, `E57-04`, Roadmap §7.1–§7.2) Verification Suite:
 * - Opt-in enforcement (`optIn: false` -> 403 BUCKET_SNAPSHOT_OPT_IN_REQUIRED).
 * - Consistent SQLite WAL snapshot export across native v3 AND upgraded v4 stores capturing
 *   committed uncheckpointed WAL writes while scrubbing runtime secrets & `local_only` payloads
 *   BEFORE AES-256-GCM encryption.
 * - Independently provisioned Ed25519 manifest trust (rejecting untrusted/rogue signers,
 *   tampered ciphertext, wrong tenant, partial uploads, stale signed generations, future schema,
 *   and concurrent recovery races).
 * - Retention of prior verified generation on partial-upload crash.
 * - Cold-start restore to an EMPTY host: automatic FTS5 search index rebuild, execution epoch &
 *   `cursor_mac_key` rotation invalidating pre-restore cursors/tokens/invites/leases, zero restored
 *   revoked grants from stale rows, explicit `last_verified_recovery_point` &
 *   `dbRestoreDoesNotReverseExternalActions: true`, and durable `409 RECONCILIATION_REQUIRED`
 *   across restarts until explicitly reconciled by an authorized non-revoked operator.
 */

import assert from 'node:assert/strict';
import { createDecipheriv, createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_ROOM_ID,
  upgradeHostedSqliteToV8,
  type LobbyAgent,
  type LobbySession,
  type ProjectOutboxRecord,
  type ProjectRecord,
} from '@agent-os-protocol/protocol-core';
import {
  BUCKET_SNAPSHOT_FORMAT,
  BucketSnapshotError,
  exportEncryptedBucketSnapshot,
  FilesystemSnapshotBucket,
  restoreEncryptedBucketSnapshot,
  snapshotObjectKeys,
  SqliteLobbyStore,
  startLobbyServer,
  TrustedRecoveryJournal,
  type BucketSnapshotManifest,
} from '../../packages/lobby-server/src/index.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.stack || err.message : String(err)}`);
    failed++;
  }
}

async function reqJson(
  baseUrl: string,
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, json: parsed, text };
}

async function runRestoreLifecycleSuite(schemaMode: 'v3' | 'v4'): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `agent-os-p57-s3-${schemaMode}-`));
  const srcDbPath = join(root, 'source', `lobby-${schemaMode}.sqlite`);
  const stagingDir = join(root, 'staging');
  const bucketDir = join(root, 'private-bucket');
  const journalPath = join(root, 'external-journal', 'recovery-journal.json');
  const emptyHostDbPath = join(root, 'empty-host', `restored-${schemaMode}.sqlite`);

  mkdirSync(join(root, 'source'), { recursive: true });
  mkdirSync(stagingDir, { recursive: true });

  const tenantId = `tenant-p57-${schemaMode}`;
  const lobbyId = `lobby-snap-${schemaMode}`;
  const ownerDid = `did:ccd:snap-owner-${schemaMode}`;
  const bobDid = `did:ccd:snap-bob-${schemaMode}`;

  const encKey = randomBytes(32);
  const { publicKey: trustedPubObj, privateKey: trustedPrivObj } = generateKeyPairSync('ed25519');
  const trustedPubPem = trustedPubObj.export({ type: 'spki', format: 'pem' }).toString();
  const trustedPrivPem = trustedPrivObj.export({ type: 'pkcs8', format: 'pem' }).toString();
  const signerKeyId = 'snap-signer-v1';

  const { privateKey: roguePrivObj } = generateKeyPairSync('ed25519');
  const roguePrivPem = roguePrivObj.export({ type: 'pkcs8', format: 'pem' }).toString();

  const bucket = new FilesystemSnapshotBucket(bucketDir);
  const journal = new TrustedRecoveryJournal(journalPath, tenantId, lobbyId);

  const ownerToken = issueSessionToken(ownerDid, lobbyId);

  let preRestoreAgentToken = '';
  let preRestoreCursor = '';
  let cloudProjectId = '';
  let cloudRootThreadId = '';

  try {
    // 1. Seed source SQLite store (native v3 or upgraded v4) with cloud data, WAL write, secrets, and local_only project
    {
      const seed = new SqliteLobbyStore(srcDbPath);
      try {
        const now = new Date().toISOString();
        const lobby: LobbySession = {
          lobby_id: lobbyId,
          org_id: tenantId,
          name: `Snapshot Lobby (${schemaMode})`,
          visibility: 'private',
          join_policy: 'allowlisted',
          created_by: ownerDid,
          created_at: now,
          updated_at: now,
          status: 'active',
          message_seq: 0,
          connected_agent_ids: [],
          allowlist: [ownerDid, bobDid],
        };
        await seed.createLobby(lobby);
        await seed.addMember({ id: 'm-owner', lobby_id: lobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });
        await seed.addMember({ id: 'm-bob', lobby_id: lobbyId, identity_ref: bobDid, role: 'admin', status: 'active' });

        await seed.addAgent(lobbyId, {
          agent_id: 'agent-snap-1',
          display_name: 'Snap Agent',
          runtime: 'api',
          role: 'worker',
          agent_role: 'backend',
          participant_type: 'agent',
          status: 'idle',
          current_work: null,
          owned_by_human_id: ownerDid,
          registered_at: now,
          last_seen: now,
        } as unknown as LobbyAgent);

        // Add sensitive provider key & integration secret that MUST NEVER appear in snapshot plaintext
        await seed.putProviderKey({
          id: 'pk-secret-1',
          lobby_id: lobbyId,
          agent_ref: null,
          provider: 'openai',
          encrypted_key: 'SUPER_SECRET_PROVIDER_SEAL_9911',
          encryption_key_id: 'k1',
          key_hint: 'sk-...9911',
          created_by_identity_ref: ownerDid,
          created_at: now,
          updated_at: now,
        });
        await seed.addSecret({
          id: 'sec-1',
          integration_id: 'int-1',
          secret_type: 'access_token',
          encrypted_value: 'SUPER_SECRET_OAUTH_VALUE_7722',
          encryption_key_id: 'k1',
          rotated_at: now,
        });

        // Add a local_only project whose payload MUST BE STRIPPED before encryption!
        const localOnlyProj: ProjectRecord & { local_only: boolean } = {
          schemaVersion: 'phase47.project.v1',
          project_id: 'proj-local-only',
          lobby_id: lobbyId,
          name: 'Local Only Secret Project',
          goal: 'LOCAL_ONLY_NEVER_UPLOAD_8842',
          visibility: 'private',
          status: 'active',
          owner_id: ownerDid,
          root_thread_id: 'thread-local-only',
          governing_policy_ref: 'policy-default',
          context_index_ref: 'ctx-local-only',
          limits: { maxActiveWorkers: 2, maxChildThreads: 8, maxChildThreadDepth: 2, maxConcurrentWorktrees: 2 },
          credential_profile_refs: [],
          selected_roster_ids: ['agent-snap-1'],
          boss_agent_id: null,
          members: [{ principalId: ownerDid, role: 'project_manager', lobbyRoleSnapshot: 'owner', status: 'active', addedAt: now, addedBy: ownerDid }],
          revision: 1,
          created_at: now,
          updated_at: now,
          local_only: true,
        };
        await seed.createProjectAtomic(localOnlyProj, {
          room_id: 'thread-local-only',
          thread_id: 'thread-local-only',
          lobby_id: lobbyId,
          name: 'Local Only Thread',
          title: 'Local Only Thread',
          visibility: 'workspace',
          assigned_agents: ['agent-snap-1'],
          boss_mode: 'inherit',
          status: 'active',
          revision: 1,
          created_at: now,
          updated_at: now,
          created_by: ownerDid,
          project_id: 'proj-local-only',
          thread_role: 'project_root',
          thread_depth: 0,
        });
        const lseq = await seed.nextSeq(lobbyId);
        await seed.appendMessage(lobbyId, {
          message_id: 'msg-local-only-1',
          seq: lseq,
          from_agent_id: ownerDid,
          to_agent_id: 'all',
          message_type: 'chat',
          content: 'LOCAL_ONLY_NEVER_UPLOAD_8842 confidential local weights',
          created_at: now,
          delivered: false,
          room_id: 'thread-local-only',
          thread_id: 'thread-local-only',
        });

        await seed.appendEvent({
          lobby_id: lobbyId, seq: await seed.nextSeq(lobbyId), event_id: 'event-local-only',
          type: 'message_sent', actor_id: ownerDid, at: now,
          detail: { thread_id: 'thread-local-only', content: 'LOCAL_EVENT_NEVER_UPLOAD_3381' },
        });

        // Add normal cloud project + in-flight outbox work unit that MUST be fenced on restore
        cloudProjectId = 'proj-cloud-sync';
        cloudRootThreadId = 'thread-cloud-root';
        const cloudProj: ProjectRecord = {
          schemaVersion: 'phase47.project.v1',
          project_id: cloudProjectId,
          lobby_id: lobbyId,
          name: 'Cloud Synced Project',
          goal: 'Survive ephemeral container restart',
          visibility: 'private',
          status: 'active',
          owner_id: ownerDid,
          root_thread_id: cloudRootThreadId,
          governing_policy_ref: 'policy-default',
          context_index_ref: 'ctx-cloud-sync',
          limits: { maxActiveWorkers: 2, maxChildThreads: 8, maxChildThreadDepth: 2, maxConcurrentWorktrees: 2 },
          credential_profile_refs: [],
          selected_roster_ids: ['agent-snap-1'],
          boss_agent_id: null,
          members: [
            { principalId: ownerDid, role: 'project_manager', lobbyRoleSnapshot: 'owner', status: 'active', addedAt: now, addedBy: ownerDid },
            { principalId: bobDid, role: 'contributor', lobbyRoleSnapshot: 'admin', status: 'active', addedAt: now, addedBy: ownerDid },
          ],
          revision: 1,
          created_at: now,
          updated_at: now,
        };
        await seed.createProjectAtomic(cloudProj, {
          room_id: cloudRootThreadId,
          thread_id: cloudRootThreadId,
          lobby_id: lobbyId,
          name: 'Cloud Root Thread',
          title: 'Cloud Root Thread',
          visibility: 'workspace',
          assigned_agents: ['agent-snap-1'],
          boss_mode: 'inherit',
          status: 'active',
          revision: 1,
          created_at: now,
          updated_at: now,
          created_by: ownerDid,
          project_id: cloudProjectId,
          thread_role: 'project_root',
          thread_depth: 0,
        });
        await seed.createProjectOutboxAtomic({
          operation_id: 'op-inflight-1',
          attempt_id: 'att-inflight-1',
          idempotency_key: 'idem-op-1',
          lobby_id: lobbyId,
          project_id: cloudProjectId,
          task_id: 'task-1',
          work_unit_id: 'wu-1',
          child_thread_id: cloudRootThreadId,
          status: 'active',
          assignment_revision: 1,
          lease_token: 'pre-restore-lease-secret',
          local_only: false,
          billing_mode: 'free_local',
          estimated_cost_usd: 0,
          depends_on: [],
          dependency_digests: {},
          created_at: now,
          updated_at: now,
        } as unknown as ProjectOutboxRecord);
      } finally {
        seed.close();
      }
    }

    if (schemaMode === 'v4') {
      const up = upgradeHostedSqliteToV8(srcDbPath, { sourceVersion: '7.7.0' });
      assert.equal(up.rolledBack, false);
    }

    // Boot live server on source DB to mint a real pre-restore agent token, opaque cursor, and committed WAL message
    const srcStore = new SqliteLobbyStore(srcDbPath);
    assert.equal(srcStore.getStoredSchemaVersion(), schemaMode === 'v4' ? 4 : 3);
    const srcSrv = await startLobbyServer({ port: 0, store: srcStore, autoDefaultLobby: false });
    const srcBase = `http://127.0.0.1:${srcSrv.port}`;
    try {
      const disabled = await reqJson(srcBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/snapshots/status`, { token: ownerToken });
      assert.equal(disabled.json.opt_in_enabled, false);
      const own = await reqJson(srcBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/ownership`, { token: ownerToken });
      assert.equal(own.status, 200);
      const mint = await reqJson(srcBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-snap-1/tokens`, {
        token: ownerToken,
        body: { label: 'pre-restore-tok' },
      });
      assert.equal(mint.status, 201);
      preRestoreAgentToken = mint.json.token;

      // Post message into cloud thread (committed WAL write!)
      const msgRes = await reqJson(srcBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${cloudRootThreadId}/messages`, {
        token: ownerToken,
        body: { content: 'Persistent cloud record searchable-cloud-omega-9021 ready for snapshot.' },
      });
      assert.equal(msgRes.status, 201);

      const pollRes = await reqJson(srcBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?wait_ms=0`, {
        token: preRestoreAgentToken,
      });
      assert.equal(pollRes.status, 200);
      preRestoreCursor = pollRes.json.next_cursor;

      // 2. Opt-in gate: optIn: false MUST fail closed (403 BUCKET_SNAPSHOT_OPT_IN_REQUIRED)!
      await assert.rejects(
        () =>
          exportEncryptedBucketSnapshot({
            optIn: false,
            sourceDbPath: srcDbPath,
            stagingDir,
            bucket,
            journal,
            tenantId,
            lobbyId,
            encryptionKey: encKey,
            signingPrivateKeyPem: trustedPrivPem,
            signerKeyId,
          }),
        (err: any) => err instanceof BucketSnapshotError && err.code === 'BUCKET_SNAPSHOT_OPT_IN_REQUIRED' && err.status === 403,
      );

      // 3. Export generation 1 WHILE server has SQLite WAL open (tests consistent WAL capture + secret/local_only scrub!)
      const wrongScope = { optIn: true, sourceDbPath: srcDbPath, stagingDir, bucket,
        journal: new TrustedRecoveryJournal(join(root, 'unrelated-journal.json'), 'another-org', lobbyId),
        tenantId: 'another-org', lobbyId, encryptionKey: encKey, signingPrivateKeyPem: trustedPrivPem, signerKeyId };
      await assert.rejects(exportEncryptedBucketSnapshot(wrongScope),
        (err: any) => err.code === 'BUCKET_SNAPSHOT_TENANT_MISMATCH', 'A bucket label cannot change the source organization');
      const gen1 = await exportEncryptedBucketSnapshot({
        optIn: true,
        sourceDbPath: srcDbPath,
        stagingDir,
        bucket,
        journal,
        tenantId,
        lobbyId,
        encryptionKey: encKey,
        signingPrivateKeyPem: trustedPrivPem,
        signerKeyId,
        periodicRpoSeconds: 180,
      });
      assert.equal(gen1.manifest.generation, 1);
      assert.equal(gen1.manifest.schema_version, schemaMode === 'v4' ? 4 : 3);
      assert.equal(gen1.manifest.dbRestoreDoesNotReverseExternalActions, true);

      // Verify ciphertext does NOT leak plaintext and decrypted plaintext strips secrets & local_only payloads!
      const encBytes = (await bucket.getObject(gen1.keys.ciphertextKey))!;
      assert.equal(encBytes.includes(Buffer.from('searchable-cloud-omega-9021')), false, 'ciphertext must be encrypted');
      const dec = createDecipheriv('aes-256-gcm', encKey, Buffer.from(gen1.manifest.iv_b64, 'base64'));
      dec.setAAD(
        Buffer.from(
          `${BUCKET_SNAPSHOT_FORMAT}|${tenantId}|${lobbyId}|1|${gen1.manifest.schema_version}|${gen1.manifest.plaintext_sha256}`,
          'utf8',
        ),
      );
      dec.setAuthTag(Buffer.from(gen1.manifest.auth_tag_b64, 'base64'));
      const plainBytes = Buffer.concat([dec.update(encBytes), dec.final()]);
      assert.equal(plainBytes.includes(Buffer.from('searchable-cloud-omega-9021')), true, 'cloud message must survive WAL snapshot');
      assert.equal(plainBytes.includes(Buffer.from('LOCAL_ONLY_NEVER_UPLOAD_8842')), false, 'local_only payload MUST be stripped before encryption');
      assert.equal(plainBytes.includes(Buffer.from('SUPER_SECRET_PROVIDER_SEAL_9911')), false, 'provider keys MUST be stripped');
      assert.equal(plainBytes.includes(Buffer.from('SUPER_SECRET_OAUTH_VALUE_7722')), false, 'integration secrets MUST be stripped');
      for (const excluded of ['LOCAL_EVENT_NEVER_UPLOAD_3381', 'pre-restore-lease-secret']) {
        assert.equal(plainBytes.includes(Buffer.from(excluded)), false, `Snapshot must exclude ${excluded}`);
      }
      assert.equal(plainBytes.includes(Buffer.from('pre-restore-tok')), false, 'cursor tokens MUST be stripped');
      assert.equal(plainBytes.includes(Buffer.from('cursor_mac_key')), false, 'cursor_mac_key MUST be stripped');

      // 4. Partial upload crash leaves previous verified generation 1 intact!
      await assert.rejects(
        () =>
          exportEncryptedBucketSnapshot({
            optIn: true,
            sourceDbPath: srcDbPath,
            stagingDir,
            bucket,
            journal,
            tenantId,
            lobbyId,
            encryptionKey: encKey,
            signingPrivateKeyPem: trustedPrivPem,
            signerKeyId,
            injectFault: 'partial_upload_before_manifest',
          }),
        (err: any) => err instanceof BucketSnapshotError && err.code === 'INJECTED_PARTIAL_UPLOAD',
      );
      const latestAfterCrash = JSON.parse((await bucket.getObject(gen1.keys.latestKey))!.toString('utf8'));
      assert.equal(latestAfterCrash.generation, 1, 'latest pointer must remain on verified generation 1 after partial upload crash');

      // Cleanly publish gen 2 and gen 3 -> retains prior verified generation [3, 2]
      const gen2 = await exportEncryptedBucketSnapshot({
        optIn: true,
        sourceDbPath: srcDbPath,
        stagingDir,
        bucket,
        journal,
        tenantId,
        lobbyId,
        encryptionKey: encKey,
        signingPrivateKeyPem: trustedPrivPem,
        signerKeyId,
        periodicRpoSeconds: 180,
      });
      assert.equal(gen2.manifest.generation, 2);

      const gen3 = await exportEncryptedBucketSnapshot({
        optIn: true,
        sourceDbPath: srcDbPath,
        stagingDir,
        bucket,
        journal,
        tenantId,
        lobbyId,
        encryptionKey: encKey,
        signingPrivateKeyPem: trustedPrivPem,
        signerKeyId,
        periodicRpoSeconds: 180,
        retainGenerations: 2,
      });
      assert.equal(gen3.manifest.generation, 3);
      assert.deepEqual(gen3.retainedGenerations, [3, 2], 'must retain previous verified generation atomically');
    } finally {
      await srcSrv.close();
    }

    // 5. Negative restore gates BEFORE performing valid restore
    const trustedKeys = { [signerKeyId]: trustedPubPem };

    await assert.rejects(restoreEncryptedBucketSnapshot({
      targetDbPath: emptyHostDbPath, stagingDir, bucket, expectedTenantId: tenantId, expectedLobbyId: lobbyId,
      journal: new TrustedRecoveryJournal(join(root, 'missing-floor.json'), tenantId, lobbyId),
      encryptionKey: encKey, trustedPublicKeysById: trustedKeys,
    }), (err: any) => err.code === 'BUCKET_SNAPSHOT_JOURNAL_REQUIRED', 'Cannot trust rollback history from the bucket alone');

    // 5a. Stale but VALIDLY signed snapshot (gen 2 < external journal floor 3) -> 409 BUCKET_SNAPSHOT_STALE_GENERATION!
    await assert.rejects(
      () =>
        restoreEncryptedBucketSnapshot({
          targetDbPath: emptyHostDbPath,
          stagingDir,
          bucket,
          journal,
          expectedTenantId: tenantId,
          expectedLobbyId: lobbyId,
          encryptionKey: encKey,
          trustedPublicKeysById: trustedKeys,
          requestedGeneration: 2,
        }),
      (err: any) => err instanceof BucketSnapshotError && err.code === 'BUCKET_SNAPSHOT_STALE_GENERATION' && err.status === 409,
    );

    // 5b. Wrong tenant -> 403 BUCKET_SNAPSHOT_TENANT_MISMATCH
    await assert.rejects(
      () =>
        restoreEncryptedBucketSnapshot({
          targetDbPath: emptyHostDbPath,
          stagingDir,
          bucket,
          journal: new TrustedRecoveryJournal(join(root, 'wrong-journal.json'), 'other-tenant', lobbyId),
          expectedTenantId: 'other-tenant',
          expectedLobbyId: lobbyId,
          encryptionKey: encKey,
          trustedPublicKeysById: trustedKeys,
          requestedGeneration: 3,
        }),
      (err: any) => err instanceof BucketSnapshotError && (err.code === 'BUCKET_SNAPSHOT_TENANT_MISMATCH' || err.code === 'BUCKET_SNAPSHOT_INCOMPLETE_OR_CORRUPT'),
    );

    // Copy gen 3 under wrong tenant path to force explicit tenant claim mismatch inside verified signed manifest
    const gen3Keys = snapshotObjectKeys(tenantId, lobbyId, 3);
    const wrongKeys = snapshotObjectKeys('wrong-tenant', lobbyId, 3);
    await bucket.putObject(wrongKeys.manifestKey, (await bucket.getObject(gen3Keys.manifestKey))!);
    await bucket.putObject(wrongKeys.ciphertextKey, (await bucket.getObject(gen3Keys.ciphertextKey))!);
    await assert.rejects(
      () =>
        restoreEncryptedBucketSnapshot({
          targetDbPath: emptyHostDbPath,
          stagingDir,
          bucket,
          journal: new TrustedRecoveryJournal(join(root, 'wrong-journal2.json'), 'wrong-tenant', lobbyId),
          expectedTenantId: 'wrong-tenant',
          expectedLobbyId: lobbyId,
          encryptionKey: encKey,
          trustedPublicKeysById: trustedKeys,
          requestedGeneration: 3,
        }),
      (err: any) => err instanceof BucketSnapshotError && err.code === 'BUCKET_SNAPSHOT_TENANT_MISMATCH' && err.status === 403,
    );

    // 5c. Untrusted / rogue manifest signer -> 403 BUCKET_SNAPSHOT_UNTRUSTED_SIGNER & SIGNATURE_INVALID
    await assert.rejects(
      () =>
        restoreEncryptedBucketSnapshot({
          targetDbPath: emptyHostDbPath,
          stagingDir,
          bucket,
          journal,
          expectedTenantId: tenantId,
          expectedLobbyId: lobbyId,
          encryptionKey: encKey,
          trustedPublicKeysById: { 'other-key': trustedPubPem },
          requestedGeneration: 3,
        }),
      (err: any) => err instanceof BucketSnapshotError && err.code === 'BUCKET_SNAPSHOT_UNTRUSTED_SIGNER' && err.status === 403,
    );

    // Rogue-signed tampered manifest (future schema_version=99) + trusted-signed future schema check
    const origManifest = JSON.parse((await bucket.getObject(gen3Keys.manifestKey))!.toString('utf8')) as BucketSnapshotManifest;
    const rogueKeys = snapshotObjectKeys(tenantId, lobbyId, 98);
    const { signature_b64: _drop, ...unsigned3 } = origManifest;
    const rogueUnsigned = { ...unsigned3, generation: 98 };
    const rogueSig = cryptoSign(
      null,
      Buffer.from(
        JSON.stringify(Object.fromEntries(Object.entries(rogueUnsigned).sort(([a], [b]) => a.localeCompare(b)))),
        'utf8',
      ),
      roguePrivPem,
    ).toString('base64');
    await bucket.putObject(rogueKeys.manifestKey, Buffer.from(JSON.stringify({ ...rogueUnsigned, signature_b64: rogueSig }), 'utf8'));
    await bucket.putObject(rogueKeys.ciphertextKey, (await bucket.getObject(gen3Keys.ciphertextKey))!);
    await assert.rejects(
      () =>
        restoreEncryptedBucketSnapshot({
          targetDbPath: emptyHostDbPath,
          stagingDir,
          bucket,
          journal,
          expectedTenantId: tenantId,
          expectedLobbyId: lobbyId,
          encryptionKey: encKey,
          trustedPublicKeysById: trustedKeys,
          requestedGeneration: 98,
        }),
      (err: any) => err instanceof BucketSnapshotError && err.code === 'BUCKET_SNAPSHOT_SIGNATURE_INVALID' && err.status === 403,
    );

    // Validly signed future schema_version = 99 -> 409 BUCKET_SNAPSHOT_FUTURE_SCHEMA
    const futureKeys = snapshotObjectKeys(tenantId, lobbyId, 99);
    const futureUnsigned = { ...unsigned3, generation: 99, schema_version: 99 };
    const futureSig = cryptoSign(
      null,
      Buffer.from(
        JSON.stringify(Object.fromEntries(Object.entries(futureUnsigned).sort(([a], [b]) => a.localeCompare(b)))),
        'utf8',
      ),
      trustedPrivPem,
    ).toString('base64');
    await bucket.putObject(futureKeys.manifestKey, Buffer.from(JSON.stringify({ ...futureUnsigned, signature_b64: futureSig }), 'utf8'));
    await bucket.putObject(futureKeys.ciphertextKey, (await bucket.getObject(gen3Keys.ciphertextKey))!);
    await assert.rejects(
      () =>
        restoreEncryptedBucketSnapshot({
          targetDbPath: emptyHostDbPath,
          stagingDir,
          bucket,
          journal,
          expectedTenantId: tenantId,
          expectedLobbyId: lobbyId,
          encryptionKey: encKey,
          trustedPublicKeysById: trustedKeys,
          requestedGeneration: 99,
        }),
      (err: any) => err instanceof BucketSnapshotError && err.code === 'BUCKET_SNAPSHOT_FUTURE_SCHEMA' && err.status === 409,
    );

    // 5d. Partial upload (manifest without ciphertext) -> 409 BUCKET_SNAPSHOT_INCOMPLETE_OR_CORRUPT
    const partialKeys = snapshotObjectKeys(tenantId, lobbyId, 100);
    await bucket.putObject(partialKeys.manifestKey, (await bucket.getObject(gen3Keys.manifestKey))!);
    await assert.rejects(
      () =>
        restoreEncryptedBucketSnapshot({
          targetDbPath: emptyHostDbPath,
          stagingDir,
          bucket,
          journal,
          expectedTenantId: tenantId,
          expectedLobbyId: lobbyId,
          encryptionKey: encKey,
          trustedPublicKeysById: trustedKeys,
          requestedGeneration: 100,
        }),
      (err: any) => err instanceof BucketSnapshotError && err.code === 'BUCKET_SNAPSHOT_INCOMPLETE_OR_CORRUPT' && err.status === 409,
    );

    // 5e. Tampered ciphertext bit-flip -> 409 BUCKET_SNAPSHOT_DIGEST_MISMATCH
    const tamperedKeys = snapshotObjectKeys(tenantId, lobbyId, 101);
    const badCipher = Buffer.from((await bucket.getObject(gen3Keys.ciphertextKey))!);
    badCipher[0] = (badCipher[0]! ^ 0xff) & 0xff;
    const tamUnsigned = { ...unsigned3, generation: 101 };
    const tamSig = cryptoSign(
      null,
      Buffer.from(
        JSON.stringify(Object.fromEntries(Object.entries(tamUnsigned).sort(([a], [b]) => a.localeCompare(b)))),
        'utf8',
      ),
      trustedPrivPem,
    ).toString('base64');
    await bucket.putObject(tamperedKeys.manifestKey, Buffer.from(JSON.stringify({ ...tamUnsigned, signature_b64: tamSig }), 'utf8'));
    await bucket.putObject(tamperedKeys.ciphertextKey, badCipher);
    await assert.rejects(
      () =>
        restoreEncryptedBucketSnapshot({
          targetDbPath: emptyHostDbPath,
          stagingDir,
          bucket,
          journal,
          expectedTenantId: tenantId,
          expectedLobbyId: lobbyId,
          encryptionKey: encKey,
          trustedPublicKeysById: trustedKeys,
          requestedGeneration: 101,
        }),
      (err: any) => err instanceof BucketSnapshotError && err.code === 'BUCKET_SNAPSHOT_DIGEST_MISMATCH' && err.status === 409,
    );

    // Wrong AES decryption key -> 403 BUCKET_SNAPSHOT_DECRYPT_FAILED
    await assert.rejects(
      () =>
        restoreEncryptedBucketSnapshot({
          targetDbPath: emptyHostDbPath,
          stagingDir,
          bucket,
          journal,
          expectedTenantId: tenantId,
          expectedLobbyId: lobbyId,
          encryptionKey: randomBytes(32),
          trustedPublicKeysById: trustedKeys,
          requestedGeneration: 3,
        }),
      (err: any) => err instanceof BucketSnapshotError && err.code === 'BUCKET_SNAPSHOT_DECRYPT_FAILED' && err.status === 403,
    );

    // 6. Record Section 7.2 post-snapshot events in external TrustedRecoveryJournal BEFORE restoring to EMPTY host!
    const afterSnapIso = new Date(Date.parse(origManifest.created_at) + 5_000).toISOString();
    journal.recordRevokedPrincipal(bobDid, 'post_snapshot_operator_revocation', afterSnapIso);
    journal.recordExternalOperation({
      operationId: 'ext-charge-lost-ack-1',
      kind: 'external_charge',
      externalRef: 'tx:ccd:0xdeadbeef1234',
      status: 'committed',
      committedAt: afterSnapIso,
      requestId: 'req-lost-ack-1',
    });
    journal.recordExternalOperation({
      operationId: 'ext-provider-timeout-1',
      kind: 'provider_call',
      externalRef: 'provider:req:ambiguous-99',
      status: 'ambiguous_timeout',
      committedAt: afterSnapIso,
    });

    // 7. Two simultaneous recovery attempts (Promise.all): EXACTLY 1 succeeds and 1 fails 409 CONCURRENT_RECOVERY!
    assert.equal(existsSync(emptyHostDbPath), false, 'target host DB must start completely empty');
    const [rA, rB] = await Promise.allSettled([
      restoreEncryptedBucketSnapshot({
        targetDbPath: emptyHostDbPath,
        stagingDir,
        bucket,
        journal,
        expectedTenantId: tenantId,
        expectedLobbyId: lobbyId,
        encryptionKey: encKey,
        trustedPublicKeysById: trustedKeys,
        holdLockMs: 120,
      }),
      new Promise<never | Awaited<ReturnType<typeof restoreEncryptedBucketSnapshot>>>((resolve, reject) => {
        setTimeout(() => {
          restoreEncryptedBucketSnapshot({
            targetDbPath: emptyHostDbPath,
            stagingDir,
            bucket,
            journal,
            expectedTenantId: tenantId,
            expectedLobbyId: lobbyId,
            encryptionKey: encKey,
            trustedPublicKeysById: trustedKeys,
          }).then(resolve, reject);
        }, 30);
      }),
    ]);
    const fulfilled = [rA, rB].filter((x) => x.status === 'fulfilled') as Array<PromiseFulfilledResult<any>>;
    const rejected = [rA, rB].filter((x) => x.status === 'rejected') as Array<PromiseRejectedResult>;
    assert.equal(fulfilled.length, 1, 'exactly 1 simultaneous recovery attempt must succeed');
    assert.equal(rejected.length, 1, 'second simultaneous recovery attempt must fail closed');
    assert.equal((rejected[0]!.reason as BucketSnapshotError).code, 'BUCKET_SNAPSHOT_CONCURRENT_RECOVERY');

    const restored = fulfilled[0]!.value;
    assert.equal(restored.dbRestoreDoesNotReverseExternalActions, true);
    assert.ok(restored.rebuiltSearchRows >= 1, 'FTS5 search index must rebuild on cold-start restore');
    assert.ok(restored.fencedOutboxCount >= 1, 'in-flight outbox operations must be fenced');
    assert.equal(restored.revalidatedRevokedPrincipals.includes(bobDid), true, 'post-snapshot revocation must be reapplied');

    const priorOwnerToken = ownerToken;
    const sessionEpoch = restored.reconciliationState.execution_epoch;
    const freshOwnerToken = issueSessionToken(ownerDid, lobbyId, { sessionEpoch });
    const freshBobToken = issueSessionToken(bobDid, lobbyId, { sessionEpoch });
    const restoreAgain = () => restoreEncryptedBucketSnapshot({
      targetDbPath: emptyHostDbPath, stagingDir, bucket, journal, expectedTenantId: tenantId, expectedLobbyId: lobbyId,
      encryptionKey: encKey, trustedPublicKeysById: trustedKeys,
    });
    await assert.rejects(restoreAgain(), (err: any) => err.code === 'BUCKET_SNAPSHOT_TARGET_NOT_EMPTY',
      'A second restore cannot overwrite the current host');
    assert.equal(journal.read().execution_epoch, sessionEpoch);

    // 8. Boot live server on restored empty-host DB and verify EVERY §7.2 runtime invariant + restart persistence!
    const verifyRestoredServer = async (expectReconciled: boolean) => {
      const rStore = new SqliteLobbyStore(emptyHostDbPath);
      assert.equal(rStore.getStoredSchemaVersion(), schemaMode === 'v4' ? 4 : 3);
      const rSrv = await startLobbyServer({ port: 0, store: rStore, autoDefaultLobby: false });
      const rBase = `http://127.0.0.1:${rSrv.port}`;
      try {
        const staleSession = await reqJson(rBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/snapshots/status`,
          { token: priorOwnerToken });
        assert.equal(staleSession.status, 401, 'An owner session issued before restore must be invalidated across restarts');
        // Rebuilt FTS5 search finds cloud message immediately & zero local_only data exists!
        const searchOk = await reqJson(
          rBase,
          `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/search?q=searchable-cloud-omega-9021`,
          { token: freshOwnerToken },
        );
        assert.equal(searchOk.status, 200);
        assert.equal(searchOk.json.total, 1, 'rebuilt FTS index must find restored cloud message');
        const searchLocal = await reqJson(
          rBase,
          `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/search?q=LOCAL_ONLY_NEVER_UPLOAD_8842`,
          { token: freshOwnerToken },
        );
        assert.equal(searchLocal.json.total, 0, 'local_only payload must NOT exist on restored host');

        // Pre-restore agent token & cursor MUST be invalidated!
        const oldPoll = await reqJson(
          rBase,
          `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?cursor=${encodeURIComponent(preRestoreCursor)}`,
          { token: preRestoreAgentToken },
        );
        assert.equal(oldPoll.status, 401, 'pre-restore agent token must be invalidated on cold-start restore');

        // Revoked operator (Bob) was NEVER restored from stale membership rows!
        const bobSearch = await reqJson(
          rBase,
          `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/search?q=searchable-cloud-omega-9021`,
          { token: freshBobToken },
        );
        assert.equal(bobSearch.status, 403, 'revoked operator must NOT regain access from stale snapshot rows');
        const bobReconcile = await reqJson(
          rBase,
          `/api/v1/agent-lobby/lobbies/${lobbyId}/snapshots/reconcile`,
          { token: freshBobToken, body: { resolution: 'Unauthorized reconcile' } },
        );
        assert.equal(bobReconcile.status, 403, 'revoked operator must be refused reconciliation');

        // Snapshot status disclosure exposes last_verified_recovery_point & dbRestoreDoesNotReverseExternalActions
        const snapStatus = await reqJson(rBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/snapshots/status`, {
          token: freshOwnerToken,
        });
        assert.equal(snapStatus.status, 200);
        assert.equal(snapStatus.json.dbRestoreDoesNotReverseExternalActions, true);
        assert.equal(snapStatus.json.last_verified_recovery_point.generation, 3);
        assert.equal(snapStatus.json.reconciliation_required, !expectReconciled);

        if (!expectReconciled) {
          // Unresolved items MUST include post_snapshot_commit, ambiguous_timeout, in_flight_outbox, restored_authority
          const kinds = new Set<string>(snapStatus.json.unresolved_items.map((i: any) => i.kind));
          assert.ok(kinds.has('post_snapshot_commit'));
          assert.ok(kinds.has('ambiguous_timeout'));
          assert.ok(kinds.has('in_flight_outbox'));
          assert.ok(kinds.has('restored_authority'));

          const blockedPost = await reqJson(rBase,
            `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${cloudRootThreadId}/messages`,
            { token: freshOwnerToken, body: { content: 'No work while reconciliation is pending' } });
          assert.equal(blockedPost.status, 409);
          assert.equal(blockedPost.json.code, 'RECONCILIATION_REQUIRED');

          // Restored authority (minting new tokens) and project dispatch MUST be fenced with 409 RECONCILIATION_REQUIRED!
          const mintBlocked = await reqJson(
            rBase,
            `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-snap-1/tokens`,
            { token: freshOwnerToken, body: { label: 'should-block' } },
          );
          assert.equal(mintBlocked.status, 409);
          assert.equal(mintBlocked.json.code, 'RECONCILIATION_REQUIRED');
          assert.equal(mintBlocked.json.dbRestoreDoesNotReverseExternalActions, true);

          const dispatchBlocked = await reqJson(
            rBase,
            `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${cloudProjectId}/dispatch`,
            {
              token: freshOwnerToken,
              body: {
                idempotency_key: 'disp-blocked-1',
                node: { work_unit_id: 'wu-new', title: 'Should block', assigned_agent_id: 'agent-snap-1', depends_on: [] },
              },
            },
          );
          assert.equal(dispatchBlocked.status, 409);
          assert.equal(dispatchBlocked.json.code, 'RECONCILIATION_REQUIRED');
        } else {
          // After explicit reconciliation, minting fresh token works cleanly!
          const mintOk = await reqJson(
            rBase,
            `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-snap-1/tokens`,
            { token: freshOwnerToken, body: { label: 'post-reconcile-tok' } },
          );
          assert.equal(mintOk.status, 201);
        }
      } finally {
        await rSrv.close();
      }
    };

    // Pass 1: immediately after restore -> fenced 409
    await verifyRestoredServer(false);
    // Pass 2: AFTER full server restart -> STILL fenced 409 until explicitly reconciled!
    await verifyRestoredServer(false);

    // Explicitly reconcile as authorized active lobby owner -> unblocks cleanly!
    const rStore3 = new SqliteLobbyStore(emptyHostDbPath);
    const rSrv3 = await startLobbyServer({ port: 0, store: rStore3, autoDefaultLobby: false });
    try {
      const doReconcile = await reqJson(
        `http://127.0.0.1:${rSrv3.port}`,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/snapshots/reconcile`,
        {
          token: freshOwnerToken,
          body: { resolution: 'Verified external charge tx:ccd:0xdeadbeef1234 and provider timeout out-of-band; zero retries.' },
        },
      );
      assert.equal(doReconcile.status, 200);
      assert.equal(doReconcile.json.reconciliation_required, false);
      assert.equal(doReconcile.json.remaining_unresolved, 0);
      journal.markReconciled();
    } finally {
      await rSrv3.close();
    }

    // Pass 3: after reconciliation + restart -> operations succeed cleanly!
    await verifyRestoredServer(true);

    const scheduleJournal = new TrustedRecoveryJournal(join(root, 'scheduled.json'), tenantId, lobbyId);
    const periodic = await startLobbyServer({
      port: 0, store: new SqliteLobbyStore(srcDbPath), autoDefaultLobby: false,
      bucketSnapshot: { optIn: true, stagingDir, tenantId, lobbyId, journal: scheduleJournal,
        bucket: new FilesystemSnapshotBucket(join(root, 'periodic')), encryptionKey: encKey,
        signingPrivateKeyPem: trustedPrivPem, signerKeyId, periodicRpoSeconds: 10 },
    });
    try {
      const scheduledBase = `http://127.0.0.1:${periodic.port}`;
      const expected = schemaMode === 'v4' ? 2 : 1;
      const deadline = Date.now() + 20_000;
      while (scheduleJournal.read().highest_published_generation < expected && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const status = await reqJson(scheduledBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/snapshots/status`, { token: ownerToken });
      assert.equal(status.json.opt_in_enabled, true);
      assert.equal(status.json.periodic_rpo_seconds, 10);
      assert.equal(status.json.last_error_code, null);
      assert.ok(status.json.last_successful_snapshot.generation >= expected);
      assert.equal(status.json.last_successful_snapshot.generation, scheduleJournal.read().highest_published_generation);
    } finally {
      await periodic.close();
    }
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch {
      // best-effort temp cleanup
    }
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 57 (Sprint 57.0.3) — Periodic Encrypted Bucket Snapshots & Cold-Start Restore ===');
  await check('SQLite WAL v3: opt-in export, secret/local_only scrub, anti-rollback/tamper/race gates, empty-host restore & §7.2 fencing', () =>
    runRestoreLifecycleSuite('v3'),
  );
  await check('SQLite WAL v4: opt-in export, secret/local_only scrub, anti-rollback/tamper/race gates, empty-host restore & §7.2 fencing', () =>
    runRestoreLifecycleSuite('v4'),
  );
  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('FATAL verify-phase57-bucket-snapshot:', err);
  process.exit(1);
});
