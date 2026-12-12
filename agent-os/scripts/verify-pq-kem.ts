// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier: Hybrid Post-Quantum KEM (`x25519-mlkem768-v1`), Hybrid E2EE Sync,
 * TLS 1.3 `X25519MLKEM768` Ingress Template & `agent-os doctor --pqc` (Phase 26 — AO-26C).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  assertHybridKemNegotiation,
  decryptSyncEnvelopeHybrid,
  encryptSyncEnvelopeHybrid,
  generateHybridKemKeyPair,
  HYBRID_KEM_PROTOCOL,
  KEM_DECAPSULATION_FAILED_CODE,
  KEM_DOWNGRADE_REJECTED_CODE,
  openWithHybridKem,
  sealWithHybridKem,
  SYNC_SCOPE_FORBIDDEN_CODE,
  SyncScopeForbiddenError,
} from '@agent-os-protocol/protocol-core';
import { createMlKem768Provider } from '@agent-os-protocol/pq-crypto';

function run(): void {
  const mlKem = createMlKem768Provider();

  // 1. Direct X25519 + ML-KEM-768 seal/open round-trip
  const alice = generateHybridKemKeyPair(mlKem);
  const bob = generateHybridKemKeyPair(mlKem);
  const secret = 'Workstation Bridge session bootstrap secret (HNDL-protected)';
  const envelope = sealWithHybridKem({
    plaintext: secret,
    recipient: alice.publicBundle,
    mlKem,
    context: 'workstation-bridge-pair',
  });
  assert.equal(envelope.protocol, HYBRID_KEM_PROTOCOL);
  const opened = openWithHybridKem({
    envelope,
    recipientKeyPair: alice,
    mlKem,
    expectedContext: 'workstation-bridge-pair',
  });
  assert.equal(opened.ok, true);
  if (opened.ok) {
    assert.equal(opened.plaintext.toString('utf8'), secret);
  }

  // 2. Tamper & wrong-recipient fail-closed checks
  const wrongKeyRes = openWithHybridKem({
    envelope,
    recipientKeyPair: bob,
    mlKem,
    expectedContext: 'workstation-bridge-pair',
  });
  assert.equal(wrongKeyRes.ok, false);
  if (!wrongKeyRes.ok) assert.equal(wrongKeyRes.code, KEM_DECAPSULATION_FAILED_CODE);

  const tamperedCt = structuredClone(envelope);
  const ctBuf = Buffer.from(tamperedCt.mlKem768CiphertextBase64Url, 'base64url');
  ctBuf[0] ^= 0xff;
  tamperedCt.mlKem768CiphertextBase64Url = ctBuf.toString('base64url');
  const tamperedRes = openWithHybridKem({
    envelope: tamperedCt,
    recipientKeyPair: alice,
    mlKem,
    expectedContext: 'workstation-bridge-pair',
  });
  assert.equal(tamperedRes.ok, false);

  // 3. Protocol downgrade refusal (`KEM_DOWNGRADE_REJECTED`)
  const downgradedNegotiation = assertHybridKemNegotiation('x25519', { requireHybridKem: true });
  assert.equal(downgradedNegotiation.ok, false);
  if (!downgradedNegotiation.ok) {
    assert.equal(downgradedNegotiation.code, KEM_DOWNGRADE_REJECTED_CODE);
  }

  const downgradedEnv = { ...envelope, protocol: 'x25519' as unknown as typeof HYBRID_KEM_PROTOCOL };
  const downgradedOpen = openWithHybridKem({
    envelope: downgradedEnv,
    recipientKeyPair: alice,
    mlKem,
  });
  assert.equal(downgradedOpen.ok, false);
  if (!downgradedOpen.ok) assert.equal(downgradedOpen.code, KEM_DOWNGRADE_REJECTED_CODE);

  // 4. Hybrid E2EE Sync (`x25519-mlkem768-v1`) + zero-knowledge scope guard
  const hybridSync = encryptSyncEnvelopeHybrid({
    ownerDid: 'did:ccd:testnet:cred:sync-pqc-01',
    namespace: 'living-memory',
    version: 1,
    payload: { pinnedDecisions: ['require-ml-dsa-65'] },
    recipient: alice.publicBundle,
    mlKem,
    deviceId: 'workstation-win-1',
  });
  const decryptedSync = decryptSyncEnvelopeHybrid<{ pinnedDecisions: string[] }>({
    hybridBlob: hybridSync,
    recipientKeyPair: alice,
    mlKem,
    expectedOwnerDid: 'did:ccd:testnet:cred:sync-pqc-01',
    expectedNamespace: 'living-memory',
    expectedVersion: 1,
  });
  assert.deepEqual(decryptedSync, { pinnedDecisions: ['require-ml-dsa-65'] });

  assert.throws(
    () =>
      encryptSyncEnvelopeHybrid({
        ownerDid: 'did:ccd:testnet:cred:sync-pqc-01',
        namespace: 'living-memory',
        version: 2,
        payload: { seed_phrase: 'word1 word2 word3' },
        recipient: alice.publicBundle,
        mlKem,
      }),
    (err: unknown) => err instanceof SyncScopeForbiddenError && err.code === SYNC_SCOPE_FORBIDDEN_CODE,
    'Hybrid E2EE sync must still block wallet secrets fail-closed',
  );

  // 5. Enterprise TLS 1.3 X25519MLKEM768 ingress template check
  const tlsPath = resolve(process.cwd(), 'deploy/enterprise/tls-pqc-ingress.conf');
  assert.equal(existsSync(tlsPath), true, 'deploy/enterprise/tls-pqc-ingress.conf must exist');
  const tlsConf = readFileSync(tlsPath, 'utf8');
  assert.ok(tlsConf.includes('X25519MLKEM768'), 'TLS ingress template must configure X25519MLKEM768');

  // 6. `agent-os doctor --pqc --json` live CLI probe
  const cliOut = execFileSync(
    process.execPath,
    [resolve(process.cwd(), 'bin/agent-os.mjs'), 'doctor', '--pqc', '--json'],
    { encoding: 'utf8', cwd: process.cwd() },
  );
  const doctorJson = JSON.parse(cliOut) as { ok: boolean; selfTests: { fips203HybridKemRoundTrip: boolean; fips204MlDsa65SignVerify: boolean } };
  assert.equal(doctorJson.ok, true);
  assert.equal(doctorJson.selfTests.fips203HybridKemRoundTrip, true);
  assert.equal(doctorJson.selfTests.fips204MlDsa65SignVerify, true);

  console.log('\n=== Hybrid Post-Quantum KEM & Transport Verification (AO-26C) ===');
  console.log(`  [PASS] Real X25519 + NIST FIPS-203 ML-KEM-768 (${HYBRID_KEM_PROTOCOL}) round-trip & tamper fail-closed`);
  console.log(`  [PASS] Downgrade refusal (${KEM_DOWNGRADE_REJECTED_CODE}) on handshake & envelope`);
  console.log(`  [PASS] Hybrid E2EE Sync key wrapping + zero-knowledge scope guard (${SYNC_SCOPE_FORBIDDEN_CODE})`);
  console.log(`  [PASS] Enterprise TLS 1.3 X25519MLKEM768 ingress template & agent-os doctor --pqc --json\n`);
}

run();
