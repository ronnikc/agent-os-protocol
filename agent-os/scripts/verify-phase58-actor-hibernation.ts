// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 58 / Sprint 58.0.1 (`V9-14`, `E58-02`) — Signed, Encrypted, Secret-Scrubbed
 * Actor Hibernation Bundles Verification Suite.
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACTOR_HIBERNATION_SCHEMA_VERSION,
  ActorHibernationError,
  ActorHibernationManager,
  ActorHibernationStore,
  createActorHibernationBundle,
  normalizeAndValidateRelativePath,
  validateHibernationBundleEnvelope,
  verifyAndRestoreActorHibernationBundle,
  verifyRestoredWorkspaceIntegrity,
  type ActorHibernationBundleEnvelope,
} from '../../packages/protocol-core/dist/index.js';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error('       ', err);
    failed += 1;
  }
}

function assertThrowsCode(fn: () => unknown, expectedCode: string, expectedStatus?: number): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof ActorHibernationError, `Expected ActorHibernationError(${expectedCode}), got ${String(caught)}`);
  assert.equal(caught.code, expectedCode, `Expected code ${expectedCode}, got ${caught.code}: ${caught.message}`);
  if (expectedStatus !== undefined) {
    assert.equal(caught.status, expectedStatus, `Expected HTTP status ${expectedStatus}, got ${caught.status}`);
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 58 (Sprint 58.0.1 / V9-14) — Signed Encrypted Actor Hibernation Bundles ===');

  const tmpRoot = mkdtempSync(join(tmpdir(), 'aos-phase58-s1-'));
  const checkoutDir = join(tmpRoot, 'checkout');
  const storeDir = join(tmpRoot, 'private-hibernation-store');
  mkdirSync(checkoutDir, { recursive: true });

  const signerA = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const rogueSigner = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const trustedKeys: Record<string, string> = { 'hib-key-v1': signerA.publicKey };
  const encKey = randomBytes(32);
  const wrongKey = randomBytes(32);
  const policyDigest = sha('policy:phase58:v1');
  const contextDigest = sha('context:actor-alpha:v1');

  try {
    await check('1. Closed schema + round-trip hibernate & cross-worker restore with exact byte/row/deletion verification', () => {
      const ws1 = join(tmpRoot, 'ws-worker-1');
      mkdirSync(join(ws1, 'src'), { recursive: true });
      writeFileSync(join(ws1, 'src', 'ledger.csv'), 'id,item,cents\n1,alpha,1000\n2,beta,2500\n', 'utf8');
      writeFileSync(join(ws1, 'src', 'notes.md'), '# Actor A Checkpoint\nLine two verified.\n', 'utf8');
      writeFileSync(join(ws1, '.env.example'), 'PUBLIC_MODE=browse_only\n', 'utf8');

      const mgr = new ActorHibernationManager({ storeDir, forbiddenCheckoutDirs: [checkoutDir] });
      const { bundle, retainedGenerations } = mgr.hibernateActor({
        tenantId: 'tenant-acme',
        projectId: 'proj-fleet',
        actorId: 'actor-alpha',
        baseRevision: 'rev-100',
        sourceLeaseEpoch: 3,
        assignmentRevision: 7,
        policyDigest,
        localOnly: false,
        destinationEligibility: {
          allowedTransports: ['local_desktop', 'wireguard_mesh'],
          allowedNodeIds: ['worker-1', 'worker-4'],
          requiredPolicyDigest: policyDigest,
        },
        threadCursor: 'cur_v1_opaque_0042',
        pinnedContextDigest: contextDigest,
        workspaceDir: ws1,
        deletions: ['src/deprecated.txt'],
        pendingGate: {
          gateId: 'gate-1',
          kind: 'human_approval',
          requestId: 'req-42',
          revisionDigest: sha('rev-42'),
          summary: 'Awaiting human approval for draft PR',
          blockedSince: '2026-12-31T12:00:00.000Z',
        },
        unresolvedExternalAttempts: [
          {
            attemptId: 'ext-att-1',
            operationId: 'op-9',
            kind: 'github_draft_pr',
            status: 'ambiguous_timeout',
            startedAt: '2026-12-31T11:59:00.000Z',
          },
        ],
        metadata: { workerOrigin: 'worker-1', step: 4 },
        encryptionKey: encKey,
        signerKeyId: 'hib-key-v1',
        signerPrivateKeyPem: signerA.privateKey,
      });

      assert.equal(bundle.schemaVersion, ACTOR_HIBERNATION_SCHEMA_VERSION);
      assert.equal(bundle.checkpointGeneration, 1);
      assert.deepEqual(retainedGenerations, [1]);
      assert.equal(bundle.secretScanPassed, true);
      assert.equal(bundle.credentialsExcluded, true);
      // Plaintext must NOT be readable inside encrypted ciphertext
      assert.equal(bundle.encryption.ciphertextBase64.includes('Actor A Checkpoint'), false);

      // Reject unknown envelope field (closed schema)
      assertThrowsCode(
        () => validateHibernationBundleEnvelope({ ...(bundle as unknown as Record<string, unknown>), extraSneakyField: true }),
        'HIBERNATION_INVALID_INPUT',
        400,
      );

      // Seed worker-4 with a stale deleted file to verify deletions[] removes it cleanly!
      const ws4 = join(tmpRoot, 'ws-worker-4');
      mkdirSync(join(ws4, 'src'), { recursive: true });
      writeFileSync(join(ws4, 'src', 'deprecated.txt'), 'old file to delete', 'utf8');

      const restored = mgr.resumeActor({
        targetWorkspaceDir: ws4,
        expectedTenantId: 'tenant-acme',
        expectedProjectId: 'proj-fleet',
        expectedActorId: 'actor-alpha',
        expectedBaseRevision: 'rev-100',
        expectedPolicyDigest: policyDigest,
        destinationNodeId: 'worker-4',
        destinationTransport: 'wireguard_mesh',
        trustedPublicKeysById: trustedKeys,
        encryptionKey: encKey,
      });

      assert.equal(restored.restoredFileCount, 3);
      assert.equal(restored.threadCursor, 'cur_v1_opaque_0042');
      assert.equal(restored.pendingGate?.requestId, 'req-42');
      assert.equal(restored.unresolvedExternalAttempts.length, 1);
      assert.equal(existsSync(join(ws4, 'src', 'deprecated.txt')), false, 'deletions[] must be applied cleanly');
      assert.equal(readFileSync(join(ws4, 'src', 'ledger.csv'), 'utf8'), 'id,item,cents\n1,alpha,1000\n2,beta,2500\n');

      // Replay of the already-consumed bundle MUST fail closed!
      assertThrowsCode(
        () =>
          mgr.resumeActor({
            bundle,
            targetWorkspaceDir: join(tmpRoot, 'ws-replay'),
            expectedTenantId: 'tenant-acme',
            expectedProjectId: 'proj-fleet',
            expectedActorId: 'actor-alpha',
            expectedBaseRevision: 'rev-100',
            expectedPolicyDigest: policyDigest,
            destinationNodeId: 'worker-4',
            destinationTransport: 'wireguard_mesh',
            trustedPublicKeysById: trustedKeys,
            encryptionKey: encKey,
          }),
        'HIBERNATION_REPLAY_DETECTED',
        409,
      );
    });

    await check('2. Swapped/altered restored file fails closed (409 SNAPSHOT_ARTIFACT_MISMATCH) even with identical counts & totals', () => {
      const ws = join(tmpRoot, 'ws-swap-src');
      mkdirSync(join(ws, 'data'), { recursive: true });
      // Two rows summing to 3500 with identical lengths ("1,alpha,1000" + "2,beta_,2500")
      writeFileSync(join(ws, 'data', 'totals.csv'), 'id,name,cents\n1,alpha,1000\n2,beta_,2500\n', 'utf8');
      writeFileSync(join(ws, 'data', 'summary.txt'), 'total_rows=2\ntotal_cents=3500\n', 'utf8');

      const bundle = createActorHibernationBundle({
        tenantId: 't1',
        projectId: 'p1',
        actorId: 'a-swap',
        checkpointGeneration: 1,
        baseRevision: 'rev-swap',
        sourceLeaseEpoch: 1,
        assignmentRevision: 1,
        policyDigest,
        localOnly: false,
        destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
        threadCursor: 'cur-swap',
        pinnedContextDigest: contextDigest,
        workspaceDir: ws,
        encryptionKey: encKey,
        signerKeyId: 'hib-key-v1',
        signerPrivateKeyPem: signerA.privateKey,
      });

      const target = join(tmpRoot, 'ws-swap-dst');
      const restored = verifyAndRestoreActorHibernationBundle({
        bundle,
        targetWorkspaceDir: target,
        expectedTenantId: 't1',
        expectedProjectId: 'p1',
        expectedActorId: 'a-swap',
        expectedBaseRevision: 'rev-swap',
        expectedPolicyDigest: policyDigest,
        destinationNodeId: 'n1',
        destinationTransport: 'local_desktop',
        trustedPublicKeysById: trustedKeys,
        encryptionKey: encKey,
      });

      // Now swap values between rows preserving IDENTICAL file count (2), byte length, line count (3), and aggregate sum (3500)!
      writeFileSync(join(target, 'data', 'totals.csv'), 'id,name,cents\n1,alpha,2500\n2,beta_,1000\n', 'utf8');
      assertThrowsCode(
        () => verifyRestoredWorkspaceIntegrity(target, restored.manifest, restored.deletions),
        'SNAPSHOT_ARTIFACT_MISMATCH',
        409,
      );

      // Restore valid file, then inject an extra unexpected file -> MUST fail closed!
      writeFileSync(join(target, 'data', 'totals.csv'), 'id,name,cents\n1,alpha,1000\n2,beta_,2500\n', 'utf8');
      writeFileSync(join(target, 'data', 'rogue.txt'), 'extra', 'utf8');
      assertThrowsCode(
        () => verifyRestoredWorkspaceIntegrity(target, restored.manifest, restored.deletions),
        'SNAPSHOT_ARTIFACT_MISMATCH',
        409,
      );

      // Remove extra file, then delete an expected file -> MUST fail closed!
      rmSync(join(target, 'data', 'rogue.txt'));
      rmSync(join(target, 'data', 'summary.txt'));
      assertThrowsCode(
        () => verifyRestoredWorkspaceIntegrity(target, restored.manifest, restored.deletions),
        'SNAPSHOT_ARTIFACT_MISMATCH',
        409,
      );
    });

    await check('3. Secret files, embedded tokens/keys, forbidden authority fields & live handles refuse fail-closed (403)', () => {
      // 3a. .env file refused
      const wsEnv = join(tmpRoot, 'ws-secret-env');
      mkdirSync(wsEnv, { recursive: true });
      writeFileSync(join(wsEnv, '.env'), 'DATABASE_URL=postgres://user:pass@host/db\n', 'utf8');
      assertThrowsCode(
        () =>
          createActorHibernationBundle({
            tenantId: 't1', projectId: 'p1', actorId: 'a-sec', checkpointGeneration: 1, baseRevision: 'r1',
            sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
            destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
            threadCursor: 'cur-1', pinnedContextDigest: contextDigest, workspaceDir: wsEnv,
            encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
          }),
        'HIBERNATION_SECRET_FORBIDDEN',
        403,
      );

      // 3b. Embedded OpenAI / GitHub / private key secret inside normal .ts file refused
      const wsTok = join(tmpRoot, 'ws-secret-tok');
      mkdirSync(wsTok, { recursive: true });
      writeFileSync(join(wsTok, 'app.ts'), 'export const leak = "sk-proj-1234567890abcdefghijklmnop";\n', 'utf8');
      assertThrowsCode(
        () =>
          createActorHibernationBundle({
            tenantId: 't1', projectId: 'p1', actorId: 'a-sec', checkpointGeneration: 1, baseRevision: 'r1',
            sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
            destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
            threadCursor: 'cur-1', pinnedContextDigest: contextDigest, workspaceDir: wsTok,
            encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
          }),
        'HIBERNATION_SECRET_FORBIDDEN',
        403,
      );

      // 3c. Forbidden authority key (leaseToken / walletGrant / processHandle) in metadata refused
      const wsClean = join(tmpRoot, 'ws-clean-meta');
      mkdirSync(wsClean, { recursive: true });
      writeFileSync(join(wsClean, 'ok.txt'), 'clean content\n', 'utf8');
      for (const badMeta of [
        { leaseToken: 'secret-lease' },
        { walletGrant: 'grant-123' },
        { processHandle: new Date() },
      ]) {
        assertThrowsCode(
          () =>
            createActorHibernationBundle({
              tenantId: 't1', projectId: 'p1', actorId: 'a-sec', checkpointGeneration: 1, baseRevision: 'r1',
              sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
              destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
              threadCursor: 'cur-1', pinnedContextDigest: contextDigest, workspaceDir: wsClean,
              metadata: badMeta,
              encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
            }),
          'HIBERNATION_SECRET_FORBIDDEN',
          403,
        );
      }
    });

    await check('4. Unsafe paths, .git, hardlinks, symlinks, case-insensitive collisions & oversized bundles fail closed', () => {
      for (const badPath of ['../escape.txt', '/etc/passwd', 'C:\\Windows\\win.ini', 'a/b\\c', '.git/config', 'sub/CON.txt', 'trailing. ', 'ads:stream']) {
        assertThrowsCode(() => normalizeAndValidateRelativePath(badPath), 'HIBERNATION_UNSAFE_ENTRY', 403);
      }

      // Hardlink refusal
      const wsHard = join(tmpRoot, 'ws-hardlink');
      mkdirSync(wsHard, { recursive: true });
      writeFileSync(join(wsHard, 'orig.txt'), 'hello\n', 'utf8');
      linkSync(join(wsHard, 'orig.txt'), join(wsHard, 'linked.txt'));
      assertThrowsCode(
        () =>
          createActorHibernationBundle({
            tenantId: 't1', projectId: 'p1', actorId: 'a-link', checkpointGeneration: 1, baseRevision: 'r1',
            sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
            destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
            threadCursor: 'cur-1', pinnedContextDigest: contextDigest, workspaceDir: wsHard,
            encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
          }),
        'HIBERNATION_LINK_FORBIDDEN',
        403,
      );

      // Symlink refusal (when OS permits symlink creation)
      const wsSym = join(tmpRoot, 'ws-symlink');
      mkdirSync(wsSym, { recursive: true });
      writeFileSync(join(tmpRoot, 'outside.txt'), 'outside', 'utf8');
      let symCreated = false;
      try {
        symlinkSync(join(tmpRoot, 'outside.txt'), join(wsSym, 'escape.txt'));
        symCreated = true;
      } catch {
        // Windows without Developer Mode may forbid creating symlinks
      }
      if (symCreated) {
        assertThrowsCode(
          () =>
            createActorHibernationBundle({
              tenantId: 't1', projectId: 'p1', actorId: 'a-sym', checkpointGeneration: 1, baseRevision: 'r1',
              sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
              destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
              threadCursor: 'cur-1', pinnedContextDigest: contextDigest, workspaceDir: wsSym,
              encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
            }),
          'HIBERNATION_LINK_FORBIDDEN',
          403,
        );
      }

      // Case-insensitive collision in deletions
      const wsCol = join(tmpRoot, 'ws-col');
      mkdirSync(wsCol, { recursive: true });
      writeFileSync(join(wsCol, 'ok.txt'), 'ok', 'utf8');
      assertThrowsCode(
        () =>
          createActorHibernationBundle({
            tenantId: 't1', projectId: 'p1', actorId: 'a-col', checkpointGeneration: 1, baseRevision: 'r1',
            sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
            destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
            threadCursor: 'cur-1', pinnedContextDigest: contextDigest, workspaceDir: wsCol,
            deletions: ['src/App.ts', 'src/app.ts'],
            encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
          }),
        'HIBERNATION_PATH_COLLISION',
        403,
      );

      // Oversized bundle cap (413)
      const wsBig = join(tmpRoot, 'ws-big');
      mkdirSync(wsBig, { recursive: true });
      writeFileSync(join(wsBig, 'big.txt'), 'x'.repeat(2048), 'utf8');
      assertThrowsCode(
        () =>
          createActorHibernationBundle({
            tenantId: 't1', projectId: 'p1', actorId: 'a-big', checkpointGeneration: 1, baseRevision: 'r1',
            sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
            destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
            threadCursor: 'cur-1', pinnedContextDigest: contextDigest, workspaceDir: wsBig,
            limits: { maxSingleFileBytes: 1024 },
            encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
          }),
        'HIBERNATION_BUNDLE_TOO_LARGE',
        413,
      );
    });

    await check('5. local_only pinning, untrusted signer, tampered ciphertext/AAD, wrong AES key, stale revision & scope mismatch', () => {
      const ws = join(tmpRoot, 'ws-sec-gates');
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, 'work.txt'), 'sensitive local work\n', 'utf8');

      // local_only bundle cannot declare non-local transport at creation time (0 bytes packaged)
      assertThrowsCode(
        () =>
          createActorHibernationBundle({
            tenantId: 't1', projectId: 'p1', actorId: 'a-local', checkpointGeneration: 1, baseRevision: 'r1',
            sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
            destinationEligibility: { allowedTransports: ['local_desktop', 'direct_lan'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
            threadCursor: 'cur-1', pinnedContextDigest: contextDigest, workspaceDir: ws,
            encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
          }),
        'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
        403,
      );

      // Valid local_only bundle refuses restore onto wireguard_mesh with 0 files created
      const localBundle = createActorHibernationBundle({
        tenantId: 't1', projectId: 'p1', actorId: 'a-local', checkpointGeneration: 1, baseRevision: 'r1',
        sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
        destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['local-1'], requiredPolicyDigest: policyDigest },
        threadCursor: 'cur-1', pinnedContextDigest: contextDigest, workspaceDir: ws,
        encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
      });
      const remoteDst = join(tmpRoot, 'ws-remote-blocked');
      assertThrowsCode(
        () =>
          verifyAndRestoreActorHibernationBundle({
            bundle: localBundle,
            targetWorkspaceDir: remoteDst,
            expectedTenantId: 't1',
            expectedProjectId: 'p1',
            expectedActorId: 'a-local',
            expectedBaseRevision: 'r1',
            expectedPolicyDigest: policyDigest,
            destinationNodeId: 'remote-wg-1',
            destinationTransport: 'wireguard_mesh',
            trustedPublicKeysById: trustedKeys,
            encryptionKey: encKey,
          }),
        'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
        403,
      );
      assert.equal(existsSync(remoteDst), false, '0 bytes/dirs may be materialized on local_only refusal');

      // Unknown/rogue signer fails closed
      const rogueBundle = createActorHibernationBundle({
        tenantId: 't1', projectId: 'p1', actorId: 'a-local', checkpointGeneration: 1, baseRevision: 'r1',
        sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
        destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['local-1'], requiredPolicyDigest: policyDigest },
        threadCursor: 'cur-1', pinnedContextDigest: contextDigest, workspaceDir: ws,
        encryptionKey: encKey, signerKeyId: 'rogue-key', signerPrivateKeyPem: rogueSigner.privateKey,
      });
      assertThrowsCode(
        () =>
          verifyAndRestoreActorHibernationBundle({
            bundle: rogueBundle,
            targetWorkspaceDir: join(tmpRoot, 'ws-rogue'),
            expectedTenantId: 't1', expectedProjectId: 'p1', expectedActorId: 'a-local',
            expectedBaseRevision: 'r1', expectedPolicyDigest: policyDigest,
            destinationNodeId: 'local-1', destinationTransport: 'local_desktop',
            trustedPublicKeysById: trustedKeys, encryptionKey: encKey,
          }),
        'HIBERNATION_UNTRUSTED_SIGNER',
        403,
      );

      // Tampered ciphertext fails closed
      const tampered: ActorHibernationBundleEnvelope = structuredClone(localBundle);
      const ct = Buffer.from(tampered.encryption.ciphertextBase64, 'base64');
      ct[0] = ct[0]! ^ 0xff;
      tampered.encryption.ciphertextBase64 = ct.toString('base64');
      assertThrowsCode(
        () =>
          verifyAndRestoreActorHibernationBundle({
            bundle: tampered,
            targetWorkspaceDir: join(tmpRoot, 'ws-tampered'),
            expectedTenantId: 't1', expectedProjectId: 'p1', expectedActorId: 'a-local',
            expectedBaseRevision: 'r1', expectedPolicyDigest: policyDigest,
            destinationNodeId: 'local-1', destinationTransport: 'local_desktop',
            trustedPublicKeysById: trustedKeys, encryptionKey: encKey,
          }),
        'HIBERNATION_TAMPERED',
        409,
      );

      // Wrong AES key fails closed
      assertThrowsCode(
        () =>
          verifyAndRestoreActorHibernationBundle({
            bundle: localBundle,
            targetWorkspaceDir: join(tmpRoot, 'ws-wrongkey'),
            expectedTenantId: 't1', expectedProjectId: 'p1', expectedActorId: 'a-local',
            expectedBaseRevision: 'r1', expectedPolicyDigest: policyDigest,
            destinationNodeId: 'local-1', destinationTransport: 'local_desktop',
            trustedPublicKeysById: trustedKeys, encryptionKey: wrongKey,
          }),
        'HIBERNATION_TAMPERED',
        409,
      );

      // Stale baseRevision fails closed
      assertThrowsCode(
        () =>
          verifyAndRestoreActorHibernationBundle({
            bundle: localBundle,
            targetWorkspaceDir: join(tmpRoot, 'ws-stale'),
            expectedTenantId: 't1', expectedProjectId: 'p1', expectedActorId: 'a-local',
            expectedBaseRevision: 'r2-newer', expectedPolicyDigest: policyDigest,
            destinationNodeId: 'local-1', destinationTransport: 'local_desktop',
            trustedPublicKeysById: trustedKeys, encryptionKey: encKey,
          }),
        'HIBERNATION_STALE_INPUT',
        409,
      );

      // Cross-tenant scope mismatch fails closed
      assertThrowsCode(
        () =>
          verifyAndRestoreActorHibernationBundle({
            bundle: localBundle,
            targetWorkspaceDir: join(tmpRoot, 'ws-tenant'),
            expectedTenantId: 'tenant-other', expectedProjectId: 'p1', expectedActorId: 'a-local',
            expectedBaseRevision: 'r1', expectedPolicyDigest: policyDigest,
            destinationNodeId: 'local-1', destinationTransport: 'local_desktop',
            trustedPublicKeysById: trustedKeys, encryptionKey: encKey,
          }),
        'HIBERNATION_SCOPE_MISMATCH',
        403,
      );
    });

    await check('6. Out-of-checkout storage guard + mid-checkpoint crash & ENOSPC preserve previous verified generation', () => {
      // Storage inside workspace checkout MUST fail closed!
      assertThrowsCode(
        () => new ActorHibernationStore({ storeDir: join(checkoutDir, 'hib-inside'), forbiddenCheckoutDirs: [checkoutDir] }),
        'HIBERNATION_STORAGE_UNSAFE_PATH',
        403,
      );
      assertThrowsCode(
        () => new ActorHibernationStore({ storeDir: join(tmpRoot, '.git', 'hib'), forbiddenCheckoutDirs: [checkoutDir] }),
        'HIBERNATION_STORAGE_UNSAFE_PATH',
        403,
      );

      const crashStoreDir = join(tmpRoot, 'crash-safe-store');
      const mgr = new ActorHibernationManager({ storeDir: crashStoreDir, forbiddenCheckoutDirs: [checkoutDir] });
      const ws = join(tmpRoot, 'ws-crash');
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, 'state.txt'), 'generation-1-good\n', 'utf8');

      // Generation 1 succeeds
      const g1 = mgr.hibernateActor({
        tenantId: 't1', projectId: 'p1', actorId: 'a-crash', baseRevision: 'r1',
        sourceLeaseEpoch: 1, assignmentRevision: 1, policyDigest, localOnly: true,
        destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
        threadCursor: 'cur-g1', pinnedContextDigest: contextDigest, workspaceDir: ws,
        encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
      });
      assert.equal(g1.bundle.checkpointGeneration, 1);

      const separated = new ActorHibernationStore({ storeDir: join(tmpRoot, 'scoped') });
      separated.markBundleConsumed('one::two', 'three', 'four', 'consumed', 2);
      assert.equal(separated.getHighestGeneration('one', 'two::three', 'four'), 0, 'Scope components must stay distinct');
      assertThrowsCode(() => separated.markBundleConsumed('one::two', 'three', 'four', 'other', 2),
        'HIBERNATION_REPLAY_DETECTED', 409);

      // Generation 2 crashes mid-write -> generation 1 MUST remain latest & intact!
      writeFileSync(join(ws, 'state.txt'), 'generation-2-partial\n', 'utf8');
      assert.throws(() =>
        mgr.hibernateActor({
          tenantId: 't1', projectId: 'p1', actorId: 'a-crash', baseRevision: 'r1',
          sourceLeaseEpoch: 2, assignmentRevision: 2, policyDigest, localOnly: true,
          destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
          threadCursor: 'cur-g2', pinnedContextDigest: contextDigest, workspaceDir: ws,
          encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
          faultInject: 'mid_write_crash',
        }),
      );

      // Generation 2 full-disk ENOSPC -> fails with 507 HIBERNATION_DISK_FULL, generation 1 STILL intact!
      assertThrowsCode(
        () =>
          mgr.hibernateActor({
            tenantId: 't1', projectId: 'p1', actorId: 'a-crash', baseRevision: 'r1',
            sourceLeaseEpoch: 2, assignmentRevision: 2, policyDigest, localOnly: true,
            destinationEligibility: { allowedTransports: ['local_desktop'], allowedNodeIds: ['n1'], requiredPolicyDigest: policyDigest },
            threadCursor: 'cur-g2', pinnedContextDigest: contextDigest, workspaceDir: ws,
            encryptionKey: encKey, signerKeyId: 'hib-key-v1', signerPrivateKeyPem: signerA.privateKey,
            faultInject: 'enospc',
          }),
        'HIBERNATION_DISK_FULL',
        507,
      );

      const latest = mgr.store.loadLatestBundle('t1', 'p1', 'a-crash');
      assert.ok(latest, 'previous verified generation must survive crash/ENOSPC');
      assert.equal(latest.checkpointGeneration, 1);
      assert.equal(latest.bundleId, g1.bundle.bundleId);

      // Resuming from surviving generation 1 succeeds cleanly with exact gen-1 bytes!
      const dst = join(tmpRoot, 'ws-crash-restored');
      const restored = mgr.resumeActor({
        targetWorkspaceDir: dst,
        expectedTenantId: 't1', expectedProjectId: 'p1', expectedActorId: 'a-crash',
        expectedBaseRevision: 'r1', expectedPolicyDigest: policyDigest,
        destinationNodeId: 'n1', destinationTransport: 'local_desktop',
        trustedPublicKeysById: trustedKeys, encryptionKey: encKey,
      });
      assert.equal(restored.checkpointGeneration, 1);
      assert.equal(readFileSync(join(dst, 'state.txt'), 'utf8'), 'generation-1-good\n');
    });
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('verify-phase58-actor-hibernation FAILED:', err);
  process.exit(1);
});
