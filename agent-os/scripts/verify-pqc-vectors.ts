// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier (and deterministic generator with `--generate`):
 * Open Protocol v1.2 Hybrid Post-Quantum Conformance Suite (Phase 26 — Sprint 26.0.0 / AO-26A).
 *
 * Proves:
 *  1. All 3 Draft 2020-12 JSON Schemas under `spec/v1.2/schemas/` load & validate cleanly.
 *  2. All 11 positive & negative NIST FIPS-203/204/205 vectors in
 *     `spec/v1.2/vectors/conformance-vectors-v1.2.json` pass with real `@agent-os-protocol/pq-crypto`
 *     providers (`ML-DSA-65`, `SLH-DSA-SHA2-128s`, `ML-KEM-768`) in `productionMode: true`.
 *  3. Policy Simulator enforces `POLICY_CANNOT_DOWNGRADE_PQ` monotonically.
 *  4. `AgentOsGovernanceBridge` enforces `requirePostQuantum: true`, `trustedPqKeyHashes`,
 *     `PQ_DOWNGRADE_REJECTED`, `UNTRUSTED_PQ_SIGNER`, and `PQ_VERIFIER_UNAVAILABLE`.
 */

import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  attachPqArtifactCosignature,
  attachPqCosignature,
  buildDecisionReceiptPayload,
  computePqPublicKeyDigest,
  computeRequestTermsDigest,
  createDeterministicReferencePqProvider,
  generateHybridKemKeyPair,
  PolicySimulationError,
  PQ_AUDIT_DOMAIN_PREFIX,
  PQ_DELEGATION_DOMAIN_PREFIX,
  PQ_DOWNGRADE_REJECTED_CODE,
  PQ_VERIFIER_UNAVAILABLE_CODE,
  sealWithHybridKem,
  signDecisionReceiptEd25519,
  simulatePolicyImpact,
  UNTRUSTED_PQ_SIGNER_CODE,
  type SimulationPolicySet,
} from '@agent-os-protocol/protocol-core';
import {
  createMlDsa65Provider,
  createMlKem768Provider,
  createSlhDsaSha2_128sProvider,
  generateMlDsa65KeyPair,
  generateSlhDsaSha2_128sKeyPair,
} from '@agent-os-protocol/pq-crypto';
import { runProtocolV12AdditiveSuite } from '@agent-os-protocol/conformance';
import { AgentOsGovernanceBridge } from '@agent-os-protocol/governance-bridge';

async function generateVectors(): Promise<void> {
  const edSeed = createHash('sha256').update('agent-os-v12-ed25519-operator-seed').digest();
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const edPriv = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, edSeed]),
    format: 'der',
    type: 'pkcs8',
  });
  const edPub = createPublicKey(edPriv);

  const mlSeed = new Uint8Array(createHash('sha256').update('agent-os-v12-mldsa65-seed').digest());
  const mlKp = generateMlDsa65KeyPair(mlSeed);
  const mlOtherSeed = new Uint8Array(createHash('sha256').update('agent-os-v12-mldsa65-untrusted').digest());
  const mlOtherKp = generateMlDsa65KeyPair(mlOtherSeed);

  const slhSeed = new Uint8Array(
    Buffer.concat([
      createHash('sha256').update('agent-os-v12-slhdsa-seed-a').digest(),
      createHash('sha256').update('agent-os-v12-slhdsa-seed-b').digest().subarray(0, 16),
    ]),
  );
  const slhKp = generateSlhDsaSha2_128sKeyPair(slhSeed);

  const mlProvider = createMlDsa65Provider();
  const slhProvider = createSlhDsaSha2_128sProvider();
  const mlKemProvider = createMlKem768Provider();

  const termsDigest = computeRequestTermsDigest({
    title: 'Authorize Open Protocol v1.2 Quantum-Safe Settlement',
    category: 'payment',
    terms: {
      network: 'ccd:testnet',
      asset: 'CCD',
      amountMicroCcd: '25000000',
      payTo: '3kBx2h5Y2veb4hZgAJWPrr8GvQSpLAM5WhUXymWLSAJW3i5c3z',
    },
  });

  const payload = buildDecisionReceiptPayload({
    request_id: 'req-v12-pqc-001',
    lobby_id: 'lobby-v12-pqc-001',
    decision: 'approved',
    agent_id: 'agent-treasury-v12',
    terms_digest: termsDigest,
    decided_by: 'did:ccd:testnet:cred:operator-pqc-01',
    decided_at: '2026-12-12T00:00:00.000Z',
  });

  const classicalReceipt = signDecisionReceiptEd25519(payload, {
    privateKey: edPriv,
    publicKey: edPub,
    signerId: 'did:ccd:testnet:cred:operator-pqc-01',
  });

  const hybridMlReceipt = await attachPqCosignature(classicalReceipt, {
    provider: mlProvider,
    privateKey: mlKp.secretKey,
    publicKeyBase64Url: mlKp.publicKeyBase64Url,
    signedAt: '2026-12-12T00:00:01.000Z',
  });

  const auditDigest = createHash('sha256').update('agent-os-v12-audit-bundle-golden').digest('hex');
  const slhAuditEnvelope = await attachPqArtifactCosignature(auditDigest, PQ_AUDIT_DOMAIN_PREFIX, {
    provider: slhProvider,
    privateKey: slhKp.secretKey,
    publicKeyBase64Url: slhKp.publicKeyBase64Url,
    signedAt: '2026-12-12T00:00:02.000Z',
  });

  const delegationDigest = createHash('sha256').update('agent-os-v12-delegation-link-golden').digest('hex');
  const mlDelegationEnvelope = await attachPqArtifactCosignature(
    delegationDigest,
    PQ_DELEGATION_DOMAIN_PREFIX,
    {
      provider: mlProvider,
      privateKey: mlKp.secretKey,
      publicKeyBase64Url: mlKp.publicKeyBase64Url,
      signedAt: '2026-12-12T00:00:03.000Z',
    },
  );

  const tamperedMlReceipt = structuredClone(hybridMlReceipt);
  const sigBytes = Buffer.from(tamperedMlReceipt.pq_cosignature!.signatureBase64Url, 'base64url');
  sigBytes[0] ^= 0x01;
  tamperedMlReceipt.pq_cosignature!.signatureBase64Url = sigBytes.toString('base64url');

  const mismatchedDigestReceipt = structuredClone(hybridMlReceipt);
  mismatchedDigestReceipt.pq_cosignature!.classicalPayloadDigest = 'f'.repeat(64);

  const untrustedPqReceipt = await attachPqCosignature(classicalReceipt, {
    provider: mlProvider,
    privateKey: mlOtherKp.secretKey,
    publicKeyBase64Url: mlOtherKp.publicKeyBase64Url,
    signedAt: '2026-12-12T00:00:04.000Z',
  });

  const replayedEnvelope = structuredClone(mlDelegationEnvelope);
  replayedEnvelope.domainPrefix = PQ_AUDIT_DOMAIN_PREFIX;

  const kemKp = generateHybridKemKeyPair(mlKemProvider);
  const kemEnvelope = sealWithHybridKem({
    plaintext: 'Open Protocol v1.2 HNDL-resistant secret payload',
    recipient: kemKp.publicBundle,
    mlKem: mlKemProvider,
    context: 'workstation-bridge-sync-v1.2',
  });

  const downgradedKemEnvelope = {
    ...kemEnvelope,
    protocol: 'x25519-only',
  };

  const pqKeySha256 = computePqPublicKeyDigest(mlKp.publicKey);
  const concordiumCommitment = {
    schema: 'agent-os-concordium-pq-commitment/v1.2',
    concordiumAccountAddress: '3kBx2h5Y2veb4hZgAJWPrr8GvQSpLAM5WhUXymWLSAJW3i5c3z',
    classicalPayloadDigest: classicalReceipt.payload_digest,
    pqAlgorithm: 'ML-DSA-65',
    pqNistFips: 'FIPS-204',
    pqKeySha256,
    memoText: `agent-os:pq-receipt:${classicalReceipt.payload_digest.slice(0, 16)}:${pqKeySha256.slice(0, 16)}`,
  };

  const doc = {
    schema: 'agent-os-conformance-vectors/v1.2',
    specVersion: '1.2.0',
    nistStandards: ['FIPS-203 (ML-KEM-768)', 'FIPS-204 (ML-DSA-65)', 'FIPS-205 (SLH-DSA-SHA2-128s)'],
    vectors: [
      {
        id: 'v12-pos-hybrid-receipt-mldsa65',
        kind: 'hybrid-decision-receipt',
        description: 'Valid classical Ed25519 + real NIST FIPS-204 ML-DSA-65 Hybrid DecisionReceipt with pinned PQ key hash',
        expectValid: true,
        input: {
          receipt: hybridMlReceipt,
          expectedTermsDigest: termsDigest,
          requirePq: true,
          trustedPqKeyHashes: [pqKeySha256],
        },
      },
      {
        id: 'v12-pos-audit-seal-slhdsa',
        kind: 'pq-artifact-cosignature',
        description: 'Valid real NIST FIPS-205 SLH-DSA-SHA2-128s stateless hash-based archival audit seal',
        expectValid: true,
        input: {
          artifactDigest: auditDigest,
          domainPrefix: PQ_AUDIT_DOMAIN_PREFIX,
          envelope: slhAuditEnvelope,
          requirePq: true,
          trustedPqKeyHashes: [slhKp.publicKeySha256],
        },
      },
      {
        id: 'v12-pos-delegation-mldsa65',
        kind: 'pq-artifact-cosignature',
        description: 'Valid real NIST FIPS-204 ML-DSA-65 domain-separated DelegationChain co-signature',
        expectValid: true,
        input: {
          artifactDigest: delegationDigest,
          domainPrefix: PQ_DELEGATION_DOMAIN_PREFIX,
          envelope: mlDelegationEnvelope,
          requirePq: true,
          trustedPqKeyHashes: [pqKeySha256],
        },
      },
      {
        id: 'v12-neg-tampered-mldsa65-sig',
        kind: 'hybrid-decision-receipt',
        description: 'Rejects 1-bit tampered ML-DSA-65 signature fail-closed',
        expectValid: false,
        expectedErrorCode: 'PQ_COSIGNATURE_INVALID',
        input: {
          receipt: tamperedMlReceipt,
          expectedTermsDigest: termsDigest,
          requirePq: true,
          trustedPqKeyHashes: [pqKeySha256],
        },
      },
      {
        id: 'v12-neg-digest-binding-mismatch',
        kind: 'hybrid-decision-receipt',
        description: 'Rejects transplanted pq_cosignature with mismatched classicalPayloadDigest',
        expectValid: false,
        expectedErrorCode: 'PQ_DIGEST_BINDING_MISMATCH',
        input: {
          receipt: mismatchedDigestReceipt,
          expectedTermsDigest: termsDigest,
          requirePq: true,
        },
      },
      {
        id: 'v12-neg-untrusted-pq-signer',
        kind: 'hybrid-decision-receipt',
        description: 'Rejects valid ML-DSA-65 signature signed by an unpinned PQ key',
        expectValid: false,
        expectedErrorCode: 'UNTRUSTED_PQ_SIGNER',
        input: {
          receipt: untrustedPqReceipt,
          expectedTermsDigest: termsDigest,
          requirePq: true,
          trustedPqKeyHashes: [pqKeySha256],
        },
      },
      {
        id: 'v12-neg-pq-downgrade-stripped',
        kind: 'hybrid-decision-receipt',
        description: 'Rejects classical-only receipt when requirePq=true (anti-downgrade)',
        expectValid: false,
        expectedErrorCode: 'PQ_DOWNGRADE_REJECTED',
        input: {
          receipt: classicalReceipt,
          expectedTermsDigest: termsDigest,
          requirePq: true,
        },
      },
      {
        id: 'v12-neg-domain-replay',
        kind: 'pq-artifact-cosignature',
        description: 'Rejects cross-domain replay of delegation ML-DSA-65 signature under audit prefix',
        expectValid: false,
        expectedErrorCode: 'PQ_COSIGNATURE_INVALID',
        input: {
          artifactDigest: delegationDigest,
          domainPrefix: PQ_AUDIT_DOMAIN_PREFIX,
          envelope: replayedEnvelope,
          requirePq: true,
        },
      },
      {
        id: 'v12-pos-hybrid-kem-envelope',
        kind: 'hybrid-kem-envelope',
        description: 'Valid real X25519 + NIST FIPS-203 ML-KEM-768 encrypted envelope matching Draft 2020-12 schema',
        expectValid: true,
        input: {
          envelope: kemEnvelope,
        },
      },
      {
        id: 'v12-neg-kem-downgrade',
        kind: 'hybrid-kem-envelope',
        description: 'Rejects classical-only downgraded KEM envelope with KEM_DOWNGRADE_REJECTED',
        expectValid: false,
        expectedErrorCode: 'KEM_DOWNGRADE_REJECTED',
        input: {
          envelope: downgradedKemEnvelope,
        },
      },
      {
        id: 'v12-pos-concordium-pq-commitment',
        kind: 'concordium-pq-commitment',
        description: 'Valid compact Concordium on-chain PQ memo commitment (53 bytes <= 256-byte cap)',
        expectValid: true,
        input: {
          commitment: concordiumCommitment,
        },
      },
    ],
  };

  const outPath = resolve(process.cwd(), 'spec/v1.2/vectors/conformance-vectors-v1.2.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  console.log(`Generated ${doc.vectors.length} real FIPS-203/204/205 vectors -> ${outPath}`);
}

async function run(): Promise<void> {
  if (process.argv.includes('--generate')) {
    await generateVectors();
  }

  const mlProvider = createMlDsa65Provider();
  const slhProvider = createSlhDsaSha2_128sProvider();

  // 1. Run Open Protocol v1.2 conformance suite against real FIPS-204/205 providers in productionMode
  const report = await runProtocolV12AdditiveSuite({
    specV12Dir: resolve(process.cwd(), 'spec/v1.2'),
    pqProviders: {
      'ML-DSA-65': mlProvider,
      'SLH-DSA-SHA2-128s': slhProvider,
    },
    productionMode: true,
  });

  for (const r of report.results) {
    assert.equal(r.passed, true, `v1.2 vector ${r.id} failed: ${r.errors.join(' | ')}`);
  }
  assert.equal(report.ok, true);
  assert.equal(report.totalVectors, 11);

  // 2. Policy Simulator monotonic PQ invariant (`POLICY_CANNOT_DOWNGRADE_PQ`)
  const baselinePqPolicy: SimulationPolicySet = {
    version: 1,
    name: 'baseline-pqc',
    defaultEffect: 'deny',
    requirePostQuantum: true,
    rules: [
      { id: 'r-pay', effect: 'allow', actions: ['pay-x402'], requireHumanReceipt: true, requirePostQuantum: true },
    ],
  };
  const downgradedCandidate: SimulationPolicySet = {
    ...baselinePqPolicy,
    name: 'downgraded-classical',
    requirePostQuantum: false,
  };
  assert.throws(
    () =>
      simulatePolicyImpact({
        baselinePolicy: baselinePqPolicy,
        candidatePolicy: downgradedCandidate,
      }),
    (err: unknown) => err instanceof PolicySimulationError && err.code === 'POLICY_CANNOT_DOWNGRADE_PQ',
    'PolicySimulator must throw POLICY_CANNOT_DOWNGRADE_PQ when candidate removes requirePostQuantum',
  );

  // 3. GovernanceBridge hybrid PQC enforcement (requirePostQuantum + trustedPqKeyHashes + pqProductionMode)
  const edSeed = createHash('sha256').update('agent-os-bridge-pqc-test').digest();
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const edPriv = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, edSeed]), format: 'der', type: 'pkcs8' });
  const edPub = createPublicKey(edPriv);
  const mlKp = generateMlDsa65KeyPair();
  const untrustedMlKp = generateMlDsa65KeyPair();

  const reqTerms = { env: 'production', release: 'v3.7.0' };
  const termsDigest = computeRequestTermsDigest({
    title: 'Deploy quantum-safe relay',
    category: 'deploy',
    terms: reqTerms,
  });
  const payload = buildDecisionReceiptPayload({
    request_id: 'req-bridge-pqc-1',
    lobby_id: 'lobby-pqc-1',
    decision: 'approved',
    agent_id: 'agent-pqc-bridge',
    terms_digest: termsDigest,
    decided_by: 'operator-pqc',
    decided_at: '2026-12-12T00:00:00.000Z',
  });
  const classical = signDecisionReceiptEd25519(payload, { privateKey: edPriv, publicKey: edPub, signerId: 'operator-pqc' });
  const hybridGood = await attachPqCosignature(classical, {
    provider: mlProvider,
    privateKey: mlKp.secretKey,
    publicKeyBase64Url: mlKp.publicKeyBase64Url,
  });
  const hybridUntrusted = await attachPqCosignature(classical, {
    provider: mlProvider,
    privateKey: untrustedMlKp.secretKey,
    publicKeyBase64Url: untrustedMlKp.publicKeyBase64Url,
  });

  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-pqc',
    lobbyId: 'lobby-pqc-1',
    agentId: 'agent-pqc-bridge',
    trustedPublicKeys: [edPub],
    requirePostQuantum: true,
    pqProvider: mlProvider,
    trustedPqKeyHashes: [mlKp.publicKeySha256],
    pqProductionMode: true,
  });

  const okRes = await bridge.requireApproval({
    title: 'Deploy quantum-safe relay',
    category: 'deploy',
    terms: reqTerms,
    decisionReceipt: hybridGood,
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) assert.equal(okRes.pqVerified, true);

  const downgradeRes = await bridge.requireApproval({
    title: 'Deploy quantum-safe relay',
    category: 'deploy',
    terms: reqTerms,
    decisionReceipt: classical,
  });
  assert.equal(downgradeRes.ok, false);
  if (!downgradeRes.ok) assert.equal(downgradeRes.code, PQ_DOWNGRADE_REJECTED_CODE);

  const untrustedRes = await bridge.requireApproval({
    title: 'Deploy quantum-safe relay',
    category: 'deploy',
    terms: reqTerms,
    decisionReceipt: hybridUntrusted,
  });
  assert.equal(untrustedRes.ok, false);
  if (!untrustedRes.ok) assert.equal(untrustedRes.code, UNTRUSTED_PQ_SIGNER_CODE);

  // Production mode must reject deprecated reference HMAC provider
  const refProvider = createDeterministicReferencePqProvider('ML-DSA-65');
  const refKp = refProvider.generateKeyPair('ref-only');
  const refHybrid = await attachPqCosignature(classical, {
    provider: refProvider.provider,
    privateKey: refKp.privateKey,
    publicKeyBase64Url: refKp.publicKeyBase64Url,
  });
  const prodBridge = new AgentOsGovernanceBridge({
    organizationId: 'org-pqc',
    lobbyId: 'lobby-pqc-1',
    agentId: 'agent-pqc-bridge',
    trustedPublicKeys: [edPub],
    requirePostQuantum: true,
    pqProvider: refProvider.provider,
    pqProductionMode: true,
  });
  const refBlocked = await prodBridge.requireApproval({
    title: 'Deploy quantum-safe relay',
    category: 'deploy',
    terms: reqTerms,
    decisionReceipt: refHybrid,
  });
  assert.equal(refBlocked.ok, false);
  if (!refBlocked.ok) assert.equal(refBlocked.code, PQ_VERIFIER_UNAVAILABLE_CODE);

  console.log('\n=== Open Protocol v1.2 Hybrid PQC Conformance Verification (AO-26A / AO-26B) ===');
  console.log(`  [PASS] Open Protocol v1.2 schemas (${report.schemasValidated.join(', ')}) & ${report.passed}/${report.totalVectors} real NIST FIPS-203/204/205 vectors`);
  console.log(`  [PASS] PolicySimulator monotonic PQ guard (POLICY_CANNOT_DOWNGRADE_PQ)`);
  console.log(`  [PASS] GovernanceBridge hybrid PQC gate (ML-DSA-65 + pinned PQ key hash + PQ_DOWNGRADE_REJECTED + UNTRUSTED_PQ_SIGNER + PQ_VERIFIER_UNAVAILABLE)`);
  console.log(`  [INFO] Report SHA-256: ${report.reportSha256}\n`);
}

run().catch((err) => {
  console.error('[verify-pqc-vectors] FAILED:', err);
  process.exit(1);
});
