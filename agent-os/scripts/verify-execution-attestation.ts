// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier: Cryptographic `ExecutionAttestation` (Open Protocol v1.2 — `AO-27D`).
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  attachPqCosignatureToAttestation,
  ATTESTATION_SECRET_LEAK_REJECTED_CODE,
  buildExecutionAttestationPayload,
  computeExecutionMerkleRoot,
  PQ_DOWNGRADE_REJECTED_CODE,
  signExecutionAttestationEd25519,
  UNTRUSTED_PQ_SIGNER_CODE,
  verifyExecutionAttestation,
} from '@agent-os-protocol/protocol-core';
import {
  createMlDsa65Provider,
  generateMlDsa65KeyPair,
} from '@agent-os-protocol/pq-crypto';
// @ts-expect-error Browser ESM module without ambient .d.ts
import { verifyAnyAuditArtifactWebCrypto } from '../../apps/auditor-portal/verifier.mjs';

async function run(): Promise<void> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const mlProvider = createMlDsa65Provider();
  const mlKp = generateMlDsa65KeyPair();

  const promptSha256 = createHash('sha256').update('Implement hybrid PQ attestation').digest('hex');
  const receiptDigest = createHash('sha256').update('approved-receipt-digest').digest('hex');
  const toolCallsRoot = computeExecutionMerkleRoot([
    { tool: 'read_file', pathHash: createHash('sha256').update('src/app.ts').digest('hex') },
    { tool: 'edit_file', pathHash: createHash('sha256').update('src/app.ts').digest('hex') },
  ]);
  const fileDiffsRoot = computeExecutionMerkleRoot([
    { file: 'src/app.ts', diffSha256: createHash('sha256').update('+safe').digest('hex') },
  ]);

  const payload = buildExecutionAttestationPayload({
    attestation_id: 'att-p27-001',
    task_id: 'task-p27-001',
    agent_id: 'backend-architect',
    lobby_id: 'lobby-p27',
    started_at: '2026-12-12T10:00:00.000Z',
    completed_at: '2026-12-12T10:01:30.000Z',
    intent: {
      promptSha256,
      decisionReceiptDigest: receiptDigest,
    },
    runtime: {
      provider: 'gemini',
      modelId: 'gemini-4-pro',
      harnessProfile: 'structured',
      skillDigests: [createHash('sha256').update('skill:security').digest('hex')],
    },
    execution: {
      toolCallsMerkleRoot: toolCallsRoot,
      fileDiffsMerkleRoot: fileDiffsRoot,
      toolCallCount: 2,
      refusedCount: 0,
      totalCostUsd: 0.04,
    },
    verification: {
      verdictSha256: createHash('sha256').update('verdict:pass').digest('hex'),
      passed: true,
    },
  });

  const signed = signExecutionAttestationEd25519(payload, {
    privateKey,
    publicKey,
    signerId: 'runtime-p27',
  });
  const hybrid = await attachPqCosignatureToAttestation(signed, {
    provider: mlProvider,
    privateKey: mlKp.secretKey,
    publicKeyBase64Url: mlKp.publicKeyBase64Url,
  });

  // 1. Hybrid Ed25519 + NIST FIPS-204 ML-DSA-65 verifies cleanly
  const ok = await verifyExecutionAttestation(hybrid, {
    expectedDecisionReceiptDigest: receiptDigest,
    trustedPublicKeys: [publicKey],
    requirePq: true,
    pqProvider: mlProvider,
    trustedPqKeyHashes: [mlKp.publicKeySha256],
    productionMode: true,
  });
  assert.equal(ok.valid, true, `Attestation failed: ${ok.reason}`);
  assert.equal(ok.pqVerified, true);

  // 2. Fail-closed checks: downgrade, untrusted PQ key, secret leak
  const downgrade = await verifyExecutionAttestation(signed, {
    trustedPublicKeys: [publicKey],
    requirePq: true,
    pqProvider: mlProvider,
  });
  assert.equal(downgrade.valid, false);
  assert.equal(downgrade.code, PQ_DOWNGRADE_REJECTED_CODE);

  const untrustedPq = await verifyExecutionAttestation(hybrid, {
    trustedPublicKeys: [publicKey],
    requirePq: true,
    pqProvider: mlProvider,
    trustedPqKeyHashes: ['0'.repeat(64)],
  });
  assert.equal(untrustedPq.valid, false);
  assert.equal(untrustedPq.code, UNTRUSTED_PQ_SIGNER_CODE);

  assert.throws(
    () =>
      buildExecutionAttestationPayload({
        ...payload,
        task_id: 'leaked-sk-1234567890abcdefghij',
      }),
    new RegExp(ATTESTATION_SECRET_LEAK_REJECTED_CODE),
  );

  // 3. Browser Auditor Portal verifies BOTH Ed25519 AND real NIST FIPS-204 ML-DSA-65 signature!
  const browserOk = await verifyAnyAuditArtifactWebCrypto(hybrid);
  assert.equal(browserOk.valid, true, `Browser Auditor Portal rejected valid hybrid attestation: ${browserOk.errors.join(', ')}`);
  assert.equal(browserOk.summary.pqCryptoVerified, true);

  const tamperedPq = structuredClone(hybrid);
  const sigBytes = Buffer.from(tamperedPq.pq_cosignature!.signatureBase64Url, 'base64url');
  sigBytes[0] ^= 0x01;
  tamperedPq.pq_cosignature!.signatureBase64Url = sigBytes.toString('base64url');
  const browserTampered = await verifyAnyAuditArtifactWebCrypto(tamperedPq);
  assert.equal(browserTampered.valid, false);
  assert.ok(browserTampered.errors.includes('PQ_COSIGNATURE_INVALID'));

  console.log('\n=== Sprint 27.3.0 — Cryptographic ExecutionAttestation Verification (AO-27D) ===');
  console.log('  [PASS] Hybrid Ed25519 + real FIPS-204 ML-DSA-65 ExecutionAttestation verified with Merkle roots');
  console.log('  [PASS] Anti-downgrade (PQ_DOWNGRADE_REJECTED), PQ pinning (UNTRUSTED_PQ_SIGNER), zero-secret guard');
  console.log('  [PASS] Browser Auditor Portal verified real FIPS-204 ML-DSA-65 signature & rejected 1-bit tamper\n');
}

run().catch((err) => {
  console.error('[verify-execution-attestation] FAILED:', err);
  process.exit(1);
});
