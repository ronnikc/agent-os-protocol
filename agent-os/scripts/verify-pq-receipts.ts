// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier: Optional Hybrid Post-Quantum Co-Signed Receipts (Phase 22 — Sprint 22.4.0 / AO-22E).
 *
 * Proves deterministically offline:
 *  1. Classical-only Ed25519 DecisionReceipts remain 100% backward compatible (and fail closed if `requirePq: true`).
 *  2. Hybrid ML-DSA-65 (FIPS-204) & SLH-DSA-SHA2-128s (FIPS-205) co-signed receipts verify cleanly end-to-end.
 *  3. Tampered classical signature, tampered PQ signature (`PQ_COSIGNATURE_INVALID`),
 *     transplanted PQ digest (`PQ_DIGEST_BINDING_MISMATCH`), and missing PQ provider
 *     (`PQ_PROVIDER_REQUIRED`) all fail closed.
 *  4. Browser Auditor Portal verifies hybrid PQ digest binding & surfaces `pqCosignature` badge,
 *     and rejects digest-mismatched PQ envelopes (`PQ_DIGEST_BINDING_MISMATCH`).
 *  5. Signed `pq-receipts` capability pack installs & lists cleanly as the 6th modular pack.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  attachPqCosignature,
  buildDecisionReceiptPayload,
  computePqCosignatureSigningBytes,
  computeRequestTermsDigest,
  createNativeMlDsa65Provider,
  detectNativeNodeMlDsaSupport,
  PQ_COSIGNATURE_DOMAIN_PREFIX,
  PQ_COSIGNATURE_INVALID_CODE,
  PQ_DIGEST_BINDING_MISMATCH_CODE,
  PQ_DOWNGRADE_REJECTED_CODE,
  PQ_PROVIDER_REQUIRED_CODE,
  signDecisionReceiptEd25519,
  UNTRUSTED_PQ_SIGNER_CODE,
  verifyHybridDecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  createMlDsa65Provider,
  createSlhDsaSha2_128sProvider,
  generateMlDsa65KeyPair,
  generateSlhDsaSha2_128sKeyPair,
} from '@agent-os-protocol/pq-crypto';
// @ts-expect-error Pure browser ESM module without ambient .d.ts
import { verifyAnyAuditArtifactWebCrypto } from '../../apps/auditor-portal/verifier.mjs';
import {
  BUILTIN_CAPABILITY_PACKS,
  CapabilityPackRegistry,
  signCapabilityPack,
} from './capability-packs-cli.js';

interface VerifyCheck {
  name: string;
  passed: boolean;
  detail: string;
}

async function run(): Promise<void> {
  const checks: VerifyCheck[] = [];
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const termsDigest = computeRequestTermsDigest({
    title: 'Archive Q4 compliance bundle',
    category: 'compliance',
    terms: { archive: 'q4-2026', retentionYears: 10 },
  });
  const payload = buildDecisionReceiptPayload({
    request_id: 'req-pq-001',
    lobby_id: 'lobby-pq-001',
    decision: 'approved',
    agent_id: 'agent-auditor',
    terms_digest: termsDigest,
    decided_by: 'did:ccd:mainnet:cred:auditor-1',
    decided_at: '2026-12-10T00:00:00.000Z',
  });
  const classicalReceipt = signDecisionReceiptEd25519(payload, {
    privateKey,
    publicKey,
    signerId: 'did:ccd:mainnet:cred:auditor-1',
  });

  // 1. Classical-only backward compatibility + requirePq fail-closed
  const compatRes = await verifyHybridDecisionReceipt(classicalReceipt, { expectedTermsDigest: termsDigest });
  assert.equal(compatRes.valid, true, 'classical-only receipt must remain 100% valid by default');
  assert.equal(compatRes.classicalValid, true);
  assert.equal(compatRes.hasPqCosignature, false);
  assert.equal(compatRes.pqVerified, false);

  const strictMissing = await verifyHybridDecisionReceipt(classicalReceipt, { requirePq: true });
  assert.equal(strictMissing.valid, false, 'requirePq: true must reject classical-only receipt');
  assert.equal(strictMissing.code, PQ_DOWNGRADE_REJECTED_CODE);
  checks.push({
    name: 'Classical-only receipt backward compatible & fails closed under requirePq=true',
    passed: true,
    detail: `compatValid=${compatRes.valid}, requirePqBlocked=${strictMissing.code}, nativeOpenSslMlDsa=${detectNativeNodeMlDsaSupport()}`,
  });

  // 2. Hybrid real NIST FIPS-204 ML-DSA-65 & FIPS-205 SLH-DSA-SHA2-128s sign + verify
  const mlProvider = createMlDsa65Provider();
  const mlKp = generateMlDsa65KeyPair();
  const hybridMl = await attachPqCosignature(classicalReceipt, {
    provider: mlProvider,
    privateKey: mlKp.secretKey,
    publicKeyBase64Url: mlKp.publicKeyBase64Url,
    signedAt: '2026-12-10T00:00:01.000Z',
  });
  assert.equal(hybridMl.pq_cosignature?.domainPrefix, PQ_COSIGNATURE_DOMAIN_PREFIX);
  assert.equal(hybridMl.pq_cosignature?.nistFips, 'FIPS-204');
  assert.equal(
    computePqCosignatureSigningBytes(classicalReceipt.payload_digest).toString('utf8'),
    `${PQ_COSIGNATURE_DOMAIN_PREFIX}${classicalReceipt.payload_digest}`,
  );
  const verifiedMl = await verifyHybridDecisionReceipt(hybridMl, {
    expectedTermsDigest: termsDigest,
    trustedPublicKeys: [publicKey],
    requireTrustedSigner: true,
    trustedPqKeyHashes: [mlKp.publicKeySha256],
    pqProvider: mlProvider,
    requirePq: true,
    productionMode: true,
  });
  assert.equal(verifiedMl.valid, true, `ML-DSA-65 hybrid verification failed: ${verifiedMl.reason}`);
  assert.equal(verifiedMl.pqVerified, true);
  assert.equal(verifiedMl.pqAlgorithm, 'ML-DSA-65');

  const untrustedPinRes = await verifyHybridDecisionReceipt(hybridMl, {
    expectedTermsDigest: termsDigest,
    trustedPqKeyHashes: ['0'.repeat(64)],
    pqProvider: mlProvider,
    requirePq: true,
  });
  assert.equal(untrustedPinRes.valid, false);
  assert.equal(untrustedPinRes.code, UNTRUSTED_PQ_SIGNER_CODE);

  const slhProvider = createSlhDsaSha2_128sProvider();
  const slhKp = generateSlhDsaSha2_128sKeyPair();
  const hybridSlh = await attachPqCosignature(classicalReceipt, {
    provider: slhProvider,
    privateKey: slhKp.secretKey,
    publicKeyBase64Url: slhKp.publicKeyBase64Url,
    signedAt: '2026-12-10T00:00:02.000Z',
  });
  const verifiedSlh = await verifyHybridDecisionReceipt(hybridSlh, {
    expectedTermsDigest: termsDigest,
    trustedPqKeyHashes: [slhKp.publicKeySha256],
    pqProvider: slhProvider,
    requirePq: true,
    productionMode: true,
  });
  assert.equal(verifiedSlh.valid, true, `SLH-DSA hybrid verification failed: ${verifiedSlh.reason}`);
  assert.equal(verifiedSlh.pqNistFips, 'FIPS-205');

  let nativeFips204Detail = 'native-openssl=unavailable';
  if (detectNativeNodeMlDsaSupport()) {
    const nativeProvider = createNativeMlDsa65Provider();
    const nativeKp = (generateKeyPairSync as unknown as (alg: string) => { publicKey: import('node:crypto').KeyObject; privateKey: import('node:crypto').KeyObject })('ml-dsa-65');
    const spkiDer = nativeKp.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const nativeHybrid = await attachPqCosignature(classicalReceipt, {
      provider: nativeProvider,
      privateKey: nativeKp.privateKey,
      publicKeyBase64Url: spkiDer.toString('base64url'),
      signedAt: '2026-12-10T00:00:03.000Z',
    });
    const nativeVerified = await verifyHybridDecisionReceipt(nativeHybrid, {
      expectedTermsDigest: termsDigest,
      pqProvider: nativeProvider,
      requirePq: true,
    });
    assert.equal(nativeVerified.valid, true, `Native OpenSSL ML-DSA-65 failed: ${nativeVerified.reason}`);
    const tamperedNative = structuredClone(nativeHybrid);
    const sigBuf = Buffer.from(tamperedNative.pq_cosignature!.signatureBase64Url, 'base64url');
    sigBuf[0] ^= 0xff;
    tamperedNative.pq_cosignature!.signatureBase64Url = sigBuf.toString('base64url');
    const tamperedNativeRes = await verifyHybridDecisionReceipt(tamperedNative, {
      pqProvider: nativeProvider,
      requirePq: true,
    });
    assert.equal(tamperedNativeRes.valid, false, 'tampered native ML-DSA-65 must fail closed');
    assert.equal(tamperedNativeRes.code, PQ_COSIGNATURE_INVALID_CODE);
    nativeFips204Detail = `native-openssl-ml-dsa-65=VERIFIED(sigBytes=${sigBuf.length})`;
  }
  checks.push({
    name: 'Hybrid ML-DSA-65 (FIPS-204) & SLH-DSA-SHA2-128s (FIPS-205) co-signed receipts verify',
    passed: true,
    detail: `mlDsa=${verifiedMl.valid}(${verifiedMl.pqNistFips}), slhDsa=${verifiedSlh.valid}(${verifiedSlh.pqNistFips}), ${nativeFips204Detail}`,
  });

  // 3. Tamper & provider-missing fail-closed tests
  const noProviderRes = await verifyHybridDecisionReceipt(hybridMl);
  assert.equal(noProviderRes.valid, false);
  assert.equal(noProviderRes.code, PQ_PROVIDER_REQUIRED_CODE);

  const tamperedPqSig = structuredClone(hybridMl);
  const rawPqSig = Buffer.from(tamperedPqSig.pq_cosignature!.signatureBase64Url, 'base64url');
  rawPqSig[0] ^= 0xff;
  tamperedPqSig.pq_cosignature!.signatureBase64Url = rawPqSig.toString('base64url');
  const badPqRes = await verifyHybridDecisionReceipt(tamperedPqSig, { pqProvider: mlProvider });
  assert.equal(badPqRes.valid, false);
  assert.equal(badPqRes.code, PQ_COSIGNATURE_INVALID_CODE);

  const transplantedPq = structuredClone(hybridMl);
  transplantedPq.pq_cosignature!.classicalPayloadDigest = '0'.repeat(64);
  const digestMismatchRes = await verifyHybridDecisionReceipt(transplantedPq, { pqProvider: mlProvider });
  assert.equal(digestMismatchRes.valid, false);
  assert.equal(digestMismatchRes.code, PQ_DIGEST_BINDING_MISMATCH_CODE);

  const tamperedClassical = structuredClone(hybridMl);
  const rawClassicalSig = Buffer.from(tamperedClassical.signature, 'base64url');
  rawClassicalSig[0] ^= 0xff;
  tamperedClassical.signature = rawClassicalSig.toString('base64url');
  const badClassicalRes = await verifyHybridDecisionReceipt(tamperedClassical, { pqProvider: mlProvider });
  assert.equal(badClassicalRes.valid, false);
  assert.equal(badClassicalRes.code, 'CLASSICAL_RECEIPT_INVALID');
  checks.push({
    name: 'Fail-closed tamper & missing-provider defenses verified',
    passed: true,
    detail: `missingProvider=${noProviderRes.code}, tamperedPq=${badPqRes.code}, digestMismatch=${digestMismatchRes.code}, tamperedClassical=${badClassicalRes.code}`,
  });

  // 4. Browser Auditor Portal WebCrypto checks + spec presence
  const portalValid = await verifyAnyAuditArtifactWebCrypto(hybridMl);
  assert.equal(portalValid.valid, true, `Auditor Portal rejected valid hybrid receipt: ${portalValid.errors.join(', ')}`);
  assert.equal(portalValid.summary.pqCosignature, 'hybrid-bound:ML-DSA-65(FIPS-204)');

  const portalTampered = await verifyAnyAuditArtifactWebCrypto(transplantedPq);
  assert.equal(portalTampered.valid, false);
  assert.ok(portalTampered.errors.includes(PQ_DIGEST_BINDING_MISMATCH_CODE));

  const specPath = join(process.cwd(), 'spec/v1/pq-hybrid-extension.md');
  assert.equal(existsSync(specPath), true, 'spec/v1/pq-hybrid-extension.md must exist');
  assert.ok(readFileSync(specPath, 'utf8').includes('agent-os-pq-cosig-v1:'));
  checks.push({
    name: 'Auditor Portal WebCrypto verifies PQ digest binding & spec/v1/pq-hybrid-extension.md published',
    passed: true,
    detail: `badge=${portalValid.summary.pqCosignature}, tamperedRejected=${portalTampered.errors.join(',')}`,
  });

  // 5. Signed `pq-receipts` capability pack installs & verifies cleanly
  const tempDir = mkdtempSync(join(tmpdir(), 'agent-os-pq-pack-'));
  try {
    assert.ok(BUILTIN_CAPABILITY_PACKS['pq-receipts'], 'pq-receipts must be registered in BUILTIN_CAPABILITY_PACKS');
    const registry = new CapabilityPackRegistry(join(tempDir, 'packs.json'));
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const signedPack = signCapabilityPack({
      packId: 'pq-receipts',
      publisherDid: 'did:ccd:publisher-official',
      privateKey,
      publicKey,
    });
    const installed = registry.installPack(signedPack, { expectedPublicKeyPem: pubPem });
    assert.equal(installed.ok, true);
    assert.equal(installed.record?.packId, 'pq-receipts');
    checks.push({
      name: 'Signed `pq-receipts` capability pack installs & verifies cleanly',
      passed: true,
      detail: `packId=${installed.record?.packId}, sha=${installed.record?.artifactSha256.slice(0, 12)}`,
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  console.log('\n=== Hybrid Post-Quantum Co-Signed Receipts Verification (Sprint 22.4.0) ===');
  for (const check of checks) {
    console.log(`  [${check.passed ? 'PASS' : 'FAIL'}] ${check.name} — ${check.detail}`);
  }
  console.log(`\nPASSED: ${checks.filter((c) => c.passed).length}/${checks.length}\n`);
}

run().catch((err) => {
  console.error('[verify-pq-receipts] FAILED:', err);
  process.exit(1);
});
