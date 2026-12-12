// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 29.1.0 Verification Gate (`AO-29B`):
 * Cryptographic `AgentPassport` (`agent-os-passport/v2`) — Always-Hybrid Ed25519 + ML-DSA-65.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  AGENT_PASSPORT_SCHEMA,
  PASSPORT_EXPIRED_CODE,
  PASSPORT_PII_FORBIDDEN_CODE,
  PASSPORT_REVOKED_CODE,
  PASSPORT_UNTRUSTED_ISSUER_CODE,
  PQ_COSIGNATURE_INVALID_CODE,
  PQ_DOWNGRADE_REJECTED_CODE,
  issueAgentPassport,
  verifyAgentPassport,
} from '@agent-os-protocol/protocol-core';
import { createMlDsa65Provider, generateMlDsa65KeyPair } from '@agent-os-protocol/pq-crypto';

async function main() {
  console.log('\n=== Sprint 29.1.0 — Cryptographic AgentPassport v2 Verification (AO-29B) ===');

  const ed = generateKeyPairSync('ed25519');
  const pqKp = generateMlDsa65KeyPair();
  const mlProvider = createMlDsa65Provider();

  const passport = await issueAgentPassport({
    payload: {
      schema: AGENT_PASSPORT_SCHEMA,
      passportId: 'pass_v4_treasury_01',
      agentDid: 'did:ccd:agent-treasury-01',
      displayName: 'Treasury Specialist Agent',
      rootHumanAnchor: 'did:ccd:4UC8o4m8AgTxt5VBFbc2XeWR9dkRsf5n2p3r8u5k2s9m1w8v3x',
      rootHumanAnchorKind: 'concordium-cis4-zkp',
      issuerDid: 'did:ccd:agent-os-authority',
      delegationCeiling: {
        allowedActions: ['x402:pay', 'rfq:bid'],
        allowedOrigins: ['https://checkout.fizzl.eu'],
        maxDailySpendUsd: 500,
        maxDelegationDepth: 2,
      },
      trackRecord: {
        attestationsMerkleRoot: 'a'.repeat(64),
        verifiedTaskCount: 120,
        refusalCount: 4,
        zeroIncidentStreak: 120,
        deliveryScorePct: 99.6,
      },
      revocationPointer: 'https://agent-os-protocol.com/verify',
      issuedAt: '2026-12-12T00:00:00Z',
      expiresAt: '2027-12-12T00:00:00Z',
    },
    issuerPrivateKey: ed.privateKey,
    issuerPublicKey: ed.publicKey,
    pq: {
      provider: mlProvider,
      privateKey: pqKp.secretKey,
      publicKeyBase64Url: pqKp.publicKeyBase64Url,
    },
  });

  // 1. Valid Hybrid Ed25519 + NIST FIPS-204 ML-DSA-65 passport
  const ok = await verifyAgentPassport(passport, {
    trustedIssuerPublicKeyPems: [passport.issuerPublicKeyPem],
    trustedPqKeyHashes: [pqKp.publicKeySha256],
    pqProvider: mlProvider,
    requirePq: true,
    nowIso: '2026-12-12T12:00:00Z',
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.pqVerified, true);

  // 2. Fail-closed checks: expired, revoked, untrusted issuer, tampered PQ, PQ downgrade, raw PII
  const expired = await verifyAgentPassport(passport, {
    trustedIssuerPublicKeyPems: [passport.issuerPublicKeyPem],
    pqProvider: mlProvider,
    nowIso: '2028-01-01T00:00:00Z',
  });
  assert.equal(expired.valid, false);
  assert.equal(expired.code, PASSPORT_EXPIRED_CODE);

  const revoked = await verifyAgentPassport(passport, {
    trustedIssuerPublicKeyPems: [passport.issuerPublicKeyPem],
    pqProvider: mlProvider,
    revokedPassportIds: ['pass_v4_treasury_01'],
    nowIso: '2026-12-12T12:00:00Z',
  });
  assert.equal(revoked.valid, false);
  assert.equal(revoked.code, PASSPORT_REVOKED_CODE);

  const untrusted = await verifyAgentPassport(passport, {
    trustedIssuerPublicKeyPems: ['-----BEGIN PUBLIC KEY-----\nWRONG\n-----END PUBLIC KEY-----'],
    pqProvider: mlProvider,
    nowIso: '2026-12-12T12:00:00Z',
  });
  assert.equal(untrusted.valid, false);
  assert.equal(untrusted.code, PASSPORT_UNTRUSTED_ISSUER_CODE);

  const tamperedPq = structuredClone(passport);
  const sigBytes = Buffer.from(tamperedPq.pqCosignature!.signatureBase64Url, 'base64url');
  sigBytes[0] ^= 0xff;
  tamperedPq.pqCosignature!.signatureBase64Url = sigBytes.toString('base64url');
  const badPq = await verifyAgentPassport(tamperedPq, {
    trustedIssuerPublicKeyPems: [passport.issuerPublicKeyPem],
    pqProvider: mlProvider,
    requirePq: true,
    nowIso: '2026-12-12T12:00:00Z',
  });
  assert.equal(badPq.valid, false);
  assert.equal(badPq.code, PQ_COSIGNATURE_INVALID_CODE);

  const strippedPq = structuredClone(passport);
  delete strippedPq.pqCosignature;
  const downgrade = await verifyAgentPassport(strippedPq, {
    trustedIssuerPublicKeyPems: [passport.issuerPublicKeyPem],
    requirePq: true,
    nowIso: '2026-12-12T12:00:00Z',
  });
  assert.equal(downgrade.valid, false);
  assert.equal(downgrade.code, PQ_DOWNGRADE_REJECTED_CODE);

  await assert.rejects(
    () =>
      issueAgentPassport({
        payload: {
          ...passport.payload,
          displayName: 'given_name: Alice',
        },
        issuerPrivateKey: ed.privateKey,
        issuerPublicKey: ed.publicKey,
      }),
    (err: { code?: string }) => err.code === PASSPORT_PII_FORBIDDEN_CODE,
  );
  console.log('  [PASS] Hybrid ML-DSA-65 AgentPassport v2 issuance, verification & all 6 fail-closed guards verified');
}

main().catch((err) => {
  console.error('[verify-agent-passport] FAILED:', err);
  process.exit(1);
});
