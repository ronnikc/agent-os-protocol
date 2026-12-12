// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier: Hybrid Post-Quantum Concordium Governance & Zero-PII HNDL Guard
 * (Phase 26 — Sprint 26.3.0 / AO-26D).
 *
 * Proves deterministically offline:
 *  1. Real Concordium Account Ed25519 threshold signature (`@concordium/web-sdk`) + real NIST
 *     FIPS-204 `ML-DSA-65` hybrid receipt passes `verifyDecisionReceiptConcordiumHybrid()` with
 *     pinned `expectedPqKeySha256` and emits a compact 53-byte memo (`<= 256` bytes).
 *  2. Classical-only Concordium receipt fails closed with `PQ_DOWNGRADE_REJECTED` when `requirePq: true`.
 *  3. Unpinned PQ key fails closed with `UNTRUSTED_PQ_SIGNER`; tampered PQ sig fails closed with `PQ_COSIGNATURE_INVALID`.
 *  4. Zero-PII HNDL Guard (`assertNoOnChainPii`) throws `ONCHAIN_PII_REJECTED` on raw PII keys/values
 *     while allowing compact SHA-256 commitments (`pqKeySha256`, `evidenceRefHash`).
 *  5. `IdentityEvidenceBridge` Stage 1 CIS-4 draft carries `pqKeySha256` AND Stage 2 `ccd-ext-id-handoff+jwt`
 *     co-signs & verifies cleanly with real `ML-DSA-65` under `agent-os-pq-id-handoff-v1:`.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  AccountAddress,
  buildAccountSigner,
  type AccountInfo,
} from '@concordium/web-sdk';
import {
  attachPqArtifactCosignature,
  buildDecisionReceiptPayload,
  canonicalDecisionReceiptBytes,
  computeDecisionReceiptPayloadDigest,
  computeRequestTermsDigest,
  PQ_COSIGNATURE_DOMAIN_PREFIX,
  PQ_COSIGNATURE_INVALID_CODE,
  PQ_DOWNGRADE_REJECTED_CODE,
  UNTRUSTED_PQ_SIGNER_CODE,
  type HybridDecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  assertNoOnChainPii,
  attachPqCosignatureToHandoffJwt,
  buildCis4Web3IdCredentialDraft,
  buildConcordiumPqCommitment,
  CONCORDIUM_MAX_MEMO_BYTES,
  formatConcordiumPqMemo,
  IdentityEvidenceBridge,
  ONCHAIN_PII_REJECTED_CODE,
  OnChainPiiRejectedError,
  signPersonaWebhookPayload,
  verifyDecisionReceiptConcordiumHybrid,
  verifyHandoffJwtPqCosignature,
} from '@agent-os-protocol/concordium-commerce';
import {
  createMlDsa65Provider,
  generateMlDsa65KeyPair,
} from '@agent-os-protocol/pq-crypto';

async function run(): Promise<void> {
  // 1. Construct a real Concordium Ed25519 AccountInfo + real AccountTransactionSignature
  const edKp = crypto.generateKeyPairSync('ed25519');
  const rawPriv = edKp.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const rawPub = edKp.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const accountAddress = AccountAddress.fromBuffer(Buffer.alloc(32, 0x26));
  const signer = buildAccountSigner(rawPriv);
  const accountInfo = {
    accountAddress,
    accountThreshold: 1,
    accountCredentials: {
      0: {
        v: 0,
        value: {
          contents: {
            credentialPublicKeys: {
              threshold: 1,
              keys: {
                0: { schemeId: 'Ed25519', verifyKey: rawPub },
              },
            },
          },
        },
      },
    },
  } as unknown as Pick<AccountInfo, 'accountAddress' | 'accountThreshold' | 'accountCredentials'>;

  const termsDigest = computeRequestTermsDigest({
    title: 'Concordium Hybrid PQ Escrow Settlement',
    category: 'payment',
    terms: { network: 'ccd:testnet', amountMicroCcd: '10000000' },
  });
  const payload = buildDecisionReceiptPayload({
    request_id: 'req-ccd-pq-01',
    lobby_id: 'lobby-ccd-pq',
    decision: 'approved',
    agent_id: 'agent-ccd-treasury',
    terms_digest: termsDigest,
    decided_by: accountAddress.address,
    decided_at: '2026-12-12T00:00:00.000Z',
  });
  const payloadDigest = computeDecisionReceiptPayloadDigest(payload);
  const sigMap = await signer.sign(Uint8Array.from(canonicalDecisionReceiptBytes(payload)).buffer);

  const classicalCcdReceipt: HybridDecisionReceipt = {
    payload,
    payload_digest: payloadDigest,
    signer: {
      scheme: 'concordium-account',
      id: accountAddress.address,
      public_key: rawPub,
    },
    signature: JSON.stringify(sigMap),
    metadata: { account_signature: sigMap },
  };

  // Attach real NIST FIPS-204 ML-DSA-65 co-signature
  const mlProvider = createMlDsa65Provider();
  const mlKp = generateMlDsa65KeyPair();
  const pqEnvelope = await attachPqArtifactCosignature(payloadDigest, PQ_COSIGNATURE_DOMAIN_PREFIX, {
    provider: mlProvider,
    privateKey: mlKp.secretKey,
    publicKeyBase64Url: mlKp.publicKeyBase64Url,
  });
  const hybridCcdReceipt: HybridDecisionReceipt = {
    ...classicalCcdReceipt,
    pq_cosignature: pqEnvelope as HybridDecisionReceipt['pq_cosignature'],
  };

  const hybridRes = await verifyDecisionReceiptConcordiumHybrid(hybridCcdReceipt, accountInfo, {
    expectedTermsDigest: termsDigest,
    expectedAccountAddress: accountAddress.address,
    expectedPqKeySha256: mlKp.publicKeySha256,
    pqProvider: mlProvider,
    requirePq: true,
    productionMode: true,
  });
  assert.equal(hybridRes.valid, true, `Concordium hybrid verification failed: ${hybridRes.reason}`);
  assert.equal(hybridRes.classicalValid, true);
  assert.equal(hybridRes.pqVerified, true);
  assert.equal(hybridRes.concordiumAccountScheme, 'ed25519');
  assert.ok(hybridRes.compactMemo && Buffer.byteLength(hybridRes.compactMemo, 'utf8') <= CONCORDIUM_MAX_MEMO_BYTES);

  // Compact memo commitment check
  const commitment = buildConcordiumPqCommitment({
    concordiumAccountAddress: accountAddress.address,
    classicalPayloadDigest: payloadDigest,
    pqAlgorithm: 'ML-DSA-65',
    pqKeySha256: mlKp.publicKeySha256,
  });
  assert.equal(commitment.memoText, formatConcordiumPqMemo(payloadDigest, mlKp.publicKeySha256));
  assert.ok(Buffer.byteLength(commitment.memoText, 'utf8') === 53);

  // 2. Fail-closed checks: downgrade, untrusted PQ key, tampered PQ sig
  const downgraded = await verifyDecisionReceiptConcordiumHybrid(classicalCcdReceipt, accountInfo, {
    expectedTermsDigest: termsDigest,
    pqProvider: mlProvider,
    requirePq: true,
  });
  assert.equal(downgraded.valid, false);
  assert.equal(downgraded.code, PQ_DOWNGRADE_REJECTED_CODE);

  const untrusted = await verifyDecisionReceiptConcordiumHybrid(hybridCcdReceipt, accountInfo, {
    expectedTermsDigest: termsDigest,
    expectedPqKeySha256: '0'.repeat(64),
    pqProvider: mlProvider,
    requirePq: true,
  });
  assert.equal(untrusted.valid, false);
  assert.equal(untrusted.code, UNTRUSTED_PQ_SIGNER_CODE);

  const tampered = structuredClone(hybridCcdReceipt);
  const badSig = Buffer.from(tampered.pq_cosignature!.signatureBase64Url, 'base64url');
  badSig[0] ^= 0xff;
  tampered.pq_cosignature!.signatureBase64Url = badSig.toString('base64url');
  const badRes = await verifyDecisionReceiptConcordiumHybrid(tampered, accountInfo, {
    expectedTermsDigest: termsDigest,
    pqProvider: mlProvider,
    requirePq: true,
  });
  assert.equal(badRes.valid, false);
  assert.equal(badRes.code, PQ_COSIGNATURE_INVALID_CODE);

  // 3. Zero-PII On-Chain HNDL Guard
  assertNoOnChainPii(commitment);
  assert.throws(
    () => assertNoOnChainPii({ memo: commitment.memoText, firstName: 'Alice' }),
    (err: unknown) => err instanceof OnChainPiiRejectedError && err.code === ONCHAIN_PII_REJECTED_CODE,
  );
  assert.throws(
    () => assertNoOnChainPii({ note: 'contact alice@example.com for KYC' }),
    (err: unknown) => err instanceof OnChainPiiRejectedError && err.code === ONCHAIN_PII_REJECTED_CODE,
  );

  // 4. IdentityEvidenceBridge CIS-4 pqKeySha256 + Stage 2 handoff JWT ML-DSA-65 co-signature
  const webhookSecret = 'whsec_test_pqc_bridge_secret';
  const bridge = new IdentityEvidenceBridge({
    expectedGenesisHash: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
    personaWebhookSecret: webhookSecret,
  });
  const challenge = bridge.createChallenge({
    profile: 'persona-kyc',
    idObjectRequestHash: 'a'.repeat(64),
    intendedSignerPublicKey: rawPub,
    relyingPartyOrigin: 'https://agent-os-protocol.com',
  });
  assert.equal(challenge.ok, true);
  if (!challenge.ok) throw new Error('challenge failed');

  const personaPayload = JSON.stringify({
    data: {
      id: 'inq_pqc_001',
      attributes: {
        status: 'approved',
        fields: {
          'name-first': { value: 'Soren' },
          'name-last': { value: 'Kierkegaard' },
          birthdate: { value: '1988-05-05' },
          'address-country-code': { value: 'DK' },
        },
      },
    },
  });
  const personaSig = signPersonaWebhookPayload(personaPayload, webhookSecret);
  const handoff = bridge.verifyAndIssueHandoff({
    challengeId: challenge.challengeId,
    subjectAccountAddress: accountAddress.address,
    personaPayload,
    personaSignature: personaSig,
  });
  assert.equal(handoff.ok, true);
  if (!handoff.ok) throw new Error('handoff failed');

  const cis4PqDraft = buildCis4Web3IdCredentialDraft(handoff.protectedIdpAttributes, {
    profile: 'persona-kyc',
    subjectAccountAddress: accountAddress.address,
    pqKeySha256: mlKp.publicKeySha256,
  });
  assert.equal(cis4PqDraft.attributes.pqKeySha256, mlKp.publicKeySha256);

  const handoffPqSig = await attachPqCosignatureToHandoffJwt(handoff.handoffJwt, {
    provider: mlProvider,
    privateKey: mlKp.secretKey,
    publicKeyBase64Url: mlKp.publicKeyBase64Url,
  });
  const handoffPqCheck = await verifyHandoffJwtPqCosignature(handoff.handoffJwt, handoffPqSig, {
    pqProvider: mlProvider,
    trustedPqKeyHashes: [mlKp.publicKeySha256],
    requirePq: true,
    productionMode: true,
  });
  assert.equal(handoffPqCheck.valid, true);
  assert.equal(handoffPqCheck.pqVerified, true);

  console.log('\n=== Concordium Hybrid Post-Quantum Governance Verification (AO-26D) ===');
  console.log(`  [PASS] Concordium Account Ed25519 + NIST FIPS-204 ML-DSA-65 hybrid receipt verified (memo=${commitment.memoText}, 53B <= 256B)`);
  console.log(`  [PASS] Fail-closed Concordium PQ guards (${PQ_DOWNGRADE_REJECTED_CODE}, ${UNTRUSTED_PQ_SIGNER_CODE}, ${PQ_COSIGNATURE_INVALID_CODE})`);
  console.log(`  [PASS] Zero-PII On-Chain HNDL Guard (${ONCHAIN_PII_REJECTED_CODE}) blocked raw PII & allowed hash commitments`);
  console.log(`  [PASS] IdentityEvidenceBridge CIS-4 pqKeySha256 + Stage 2 handoff JWT ML-DSA-65 co-signature verified\n`);
}

run().catch((err) => {
  console.error('[verify-concordium-pq] FAILED:', err);
  process.exit(1);
});
