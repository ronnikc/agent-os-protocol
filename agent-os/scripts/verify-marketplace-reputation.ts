// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 16.1.0 (`AO-16B`) Verification Gate — Federated Marketplace Revocation,
 * Proof-Backed Anti-Sybil Reputation & Pluggable x402 Facilitator Registry
 * (incl. opt-in Fizzl Mainnet/Testnet sponsored presets & `/transactions.json` reconciliation).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import {
  buildDecisionReceiptPayload,
  computeProofBackedReputation,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  signMarketplaceManifest,
  verifyMarketplacePackageWithRevocation,
  type VerifiedReputationProof,
} from '@agent-os-protocol/protocol-core';
import {
  BUILTIN_FACILITATOR_PRESETS,
  evaluateFacilitatorCapFallback,
  probeFacilitatorSupported,
  reconcileFacilitatorTransactions,
  resolveFacilitatorSelection,
  validateFacilitatorUrl,
} from '@agent-os-protocol/concordium-commerce';

const SAFE_VERIFIER_JSON = JSON.stringify({
  id: 'reputation-check-verifier',
  kind: 'json-schema',
  description: 'Safe verifier for Marketplace reputation test',
  targetPath: 'report.json',
  requiredKeys: ['passed'],
  required: true,
});

async function run(): Promise<void> {
  const pubKey1 = generateKeyPairSync('ed25519');
  const pubKey2 = generateKeyPairSync('ed25519');
  const buyer1 = generateKeyPairSync('ed25519');
  const buyer2 = generateKeyPairSync('ed25519');
  const nowIso = new Date().toISOString();

  // Check 1: Publisher & package-digest revocation + key-rotation fail-closed
  const signed = signMarketplaceManifest({
    packageId: 'pkg-reputation-verifier',
    kind: 'verifier',
    title: 'Reputation Test Verifier',
    description: 'Verifies build reports cleanly.',
    version: '1.0.0',
    publisherDid: 'did:ccd:mainnet:publisher-verified',
    artifactContent: SAFE_VERIFIER_JSON,
    requestedPermissions: ['read_workspace'],
    privateKey: pubKey1.privateKey,
    publicKey: pubKey1.publicKey,
    scheme: 'ed25519',
  });

  const okRes = verifyMarketplacePackageWithRevocation(signed.manifest, SAFE_VERIFIER_JSON);
  assert.equal(okRes.valid, true);

  const revokedDidRes = verifyMarketplacePackageWithRevocation(signed.manifest, SAFE_VERIFIER_JSON, {
    revokedPublisherDids: ['did:ccd:mainnet:publisher-verified'],
    revokedArtifactSha256s: [],
  });
  assert.equal(revokedDidRes.valid, false);
  assert.equal(revokedDidRes.code, 'PUBLISHER_REVOKED');

  const revokedDigestRes = verifyMarketplacePackageWithRevocation(signed.manifest, SAFE_VERIFIER_JSON, {
    revokedPublisherDids: [],
    revokedArtifactSha256s: [signed.manifest.artifactSha256],
  });
  assert.equal(revokedDigestRes.valid, false);
  assert.equal(revokedDigestRes.code, 'PACKAGE_DIGEST_REVOKED');

  const rotatedKeyRes = verifyMarketplacePackageWithRevocation(signed.manifest, SAFE_VERIFIER_JSON, {
    revokedPublisherDids: [],
    revokedArtifactSha256s: [],
    activePublisherKeys: {
      'did:ccd:mainnet:publisher-verified': pubKey2.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    },
  });
  assert.equal(rotatedKeyRes.valid, false);
  assert.equal(rotatedKeyRes.code, 'PUBLISHER_KEY_ROTATED_MISMATCH');
  console.log('  [PASS] Check 1: Publisher DID revocation, digest revocation & key-rotation fail closed');

  // Check 2: Proof-backed anti-Sybil reputation rejects forged & duplicate-buyer reviews
  const makeBuyerProof = (
    proofId: string,
    buyerDid: string,
    escrowId: string,
    kp: ReturnType<typeof generateKeyPairSync>,
    passed: boolean,
  ): VerifiedReputationProof => {
    const receipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: escrowId,
        lobby_id: 'org-rep',
        decision: 'approved',
        agent_id: 'pkg-reputation-verifier',
        terms_digest: computeRequestTermsDigest({
          title: 'Unlock verifier pack',
          category: 'general',
          terms: { escrowId, packageId: 'pkg-reputation-verifier' },
        }),
        decided_by: buyerDid,
        decided_at: nowIso,
      }),
      { privateKey: kp.privateKey, publicKey: kp.publicKey, signerId: buyerDid },
    );
    return {
      proofId,
      packageId: 'pkg-reputation-verifier',
      artifactSha256: signed.manifest.artifactSha256,
      buyerDid,
      escrowId,
      escrowState: passed ? 'released' : 'refunded',
      verdict: {
        verdictId: `verd_${proofId}`,
        taskId: escrowId,
        verifierId: 'reputation-check-verifier',
        kind: 'json-schema',
        passed,
        artifactSha256: signed.manifest.artifactSha256,
        summary: passed ? 'Passed' : 'Failed',
        executedAt: nowIso,
        durationMs: 12,
      },
      buyerDecisionReceipt: receipt,
      recordedAt: nowIso,
    };
  };

  const valid1 = makeBuyerProof('p1', 'did:ccd:buyer-1', 'esc_1', buyer1, true);
  const sybilDup = makeBuyerProof('p2', 'did:ccd:buyer-1', 'esc_2', buyer1, true);
  const valid2 = makeBuyerProof('p3', 'did:ccd:buyer-2', 'esc_3', buyer2, true);
  const forged = makeBuyerProof('p4', 'did:ccd:buyer-forged', 'esc_4', buyer2, true);
  forged.buyerDecisionReceipt = {
    ...forged.buyerDecisionReceipt,
    payload: { ...forged.buyerDecisionReceipt.payload, terms_digest: '0'.repeat(64) },
  };

  const rep = await computeProofBackedReputation('pkg-reputation-verifier', [
    valid1,
    sybilDup,
    valid2,
    forged,
  ]);
  assert.equal(rep.verifiedBuyerCount, 2, 'Only 2 unique authentic buyers should count');
  assert.equal(rep.passedVerdicts, 2);
  assert.equal(rep.passRate, 1);
  assert.equal(rep.trustScore, 75, 'Bayesian smoothed score for 2/2 is round(3/4 * 100) = 75');
  assert.equal(rep.rejectedProofs.length, 2);
  assert.ok(rep.rejectedProofs.some((r) => r.reason === 'DUPLICATE_BUYER_SYBIL_BLOCKED'));
  assert.ok(rep.rejectedProofs.some((r) => r.reason.startsWith('INVALID_BUYER_RECEIPT')));
  console.log('  [PASS] Check 2: Proof-backed reputation counts distinct verified buyers & blocks Sybil/forged proofs');

  // Check 3: Pluggable x402 Facilitator Registry presets & SSRF guard
  assert.equal(BUILTIN_FACILITATOR_PRESETS[0].id, 'self-hosted');
  const defaultSel = resolveFacilitatorSelection();
  assert.equal(defaultSel.ok, true);
  if (defaultSel.ok) {
    assert.equal(defaultSel.presetId, 'self-hosted');
    assert.equal(defaultSel.optInRequired, false);
  }

  const fizzlMain = resolveFacilitatorSelection('fizzl-mainnet-sponsored');
  assert.equal(fizzlMain.ok, true);
  if (fizzlMain.ok) {
    assert.equal(fizzlMain.baseUrl, 'https://checkout.fizzl.eu');
    assert.equal(fizzlMain.supportedUrl, 'https://checkout.fizzl.eu/supported');
    assert.equal(fizzlMain.trustTier, 'community-opt-in');
    assert.equal(fizzlMain.optInRequired, true);
    assert.equal(fizzlMain.sponsoredFees, true);
  }

  const fizzlTest = resolveFacilitatorSelection('fizzl-testnet-sponsored');
  assert.equal(fizzlTest.ok, true);
  if (fizzlTest.ok) {
    assert.equal(fizzlTest.baseUrl, 'https://ccd-facilitator.fizzl.eu');
    assert.equal(fizzlTest.network, 'ccd:testnet');
  }

  assert.equal(validateFacilitatorUrl('https://169.254.169.254/supported').ok, false);
  assert.equal(validateFacilitatorUrl('https://10.0.0.5/supported').ok, false);
  assert.equal(validateFacilitatorUrl('http://checkout.fizzl.eu/supported').ok, false);
  assert.equal(validateFacilitatorUrl('https://checkout.fizzl.eu').ok, true);
  console.log('  [PASS] Check 3: FacilitatorRegistry defaults to self-hosted, exposes Fizzl opt-in presets & blocks SSRF');

  // Check 4: Live mock `/supported` (exact Fizzl operator schema) + `/transactions.json` reconciliation + cap fallback
  const memoDigest = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const mockServer = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/supported') {
      res.end(
        JSON.stringify({
          kinds: [
            {
              scheme: 'exact',
              network: 'ccd:mainnet',
              extra: { feePayer: '3kBx2h5Y2veb4hZgAJWPrr8GvQjmryqxTaBpAiMrUDsHWixw2', assets: ['CCD', 'EURR'] },
            },
          ],
          operator: {
            name: 'Fizzl',
            contact: 'frits@fizzl.eu',
            termsUrl: 'https://checkout.fizzl.eu/terms',
            transactionsUrl: 'https://checkout.fizzl.eu/transactions',
            transactionsJsonUrl: 'https://checkout.fizzl.eu/transactions.json',
            sponsorshipCaps: {
              daily: 25,
              perBuyerDaily: 10,
              perSellerDailyFree: 3,
              feesUrl: 'https://checkout.fizzl.eu/fees',
            },
          },
        }),
      );
      return;
    }
    if (req.url === '/transactions.json') {
      res.end(
        JSON.stringify({
          transactions: [
            {
              txHash: '0xdeadbeef1234',
              memo: `agent-os:receipt:${memoDigest}`,
              payTo: '4abcSellerAccount',
              payeeIdentityProvider: 'Concordium IdP 0',
              asset: 'EURR',
              amount: '5000000',
              network: 'ccd:mainnet',
            },
          ],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await new Promise<void>((resolveListen) => mockServer.listen(0, '127.0.0.1', resolveListen));
  const port = (mockServer.address() as { port: number }).port;
  const mockOrigin = `http://127.0.0.1:${port}`;

  try {
    const probe = await probeFacilitatorSupported(mockOrigin, { allowLoopback: true });
    assert.equal(probe.ok, true);
    assert.equal(probe.kinds.length, 1);
    assert.equal(probe.kinds[0].network, 'ccd:mainnet');
    assert.equal(probe.operator?.name, 'Fizzl');
    assert.equal(probe.operator?.sponsorshipCaps?.daily, 25);
    assert.equal(probe.operator?.sponsorshipCaps?.perSellerDailyFree, 3);
    assert.equal(probe.operator?.sponsorshipCaps?.feesUrl, 'https://checkout.fizzl.eu/fees');

    const reconciled = await reconcileFacilitatorTransactions(
      `${mockOrigin}/transactions.json`,
      { memoDigest, payTo: '4abcSellerAccount' },
      { allowLoopback: true },
    );
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.matched, true);
    assert.equal(reconciled.record?.txHash, '0xdeadbeef1234');
    assert.equal(reconciled.record?.payeeIdentityProvider, 'Concordium IdP 0');

    const sellerCapFallback = evaluateFacilitatorCapFallback({
      httpStatus: 429,
      errorText: 'Free daily seller sponsorship cap reached; prepay required',
      presetId: 'fizzl-mainnet-sponsored',
      operator: probe.operator,
    });
    assert.equal(sellerCapFallback.capReached, true);
    assert.equal(sellerCapFallback.recommendedFallback, 'seller-prepaid-fees');
    assert.equal(sellerCapFallback.feesUrl, 'https://checkout.fizzl.eu/fees');

    const dailyCapFallback = evaluateFacilitatorCapFallback({
      httpStatus: 429,
      errorText: 'Daily sponsorship cap reached',
      presetId: 'fizzl-mainnet-sponsored',
      operator: probe.operator,
    });
    assert.equal(dailyCapFallback.capReached, true);
    assert.equal(dailyCapFallback.recommendedFallback, 'self-hosted');
    console.log('  [PASS] Check 4: /supported operator metadata, /transactions.json memo reconciliation & cap fallback verified');
  } finally {
    await new Promise<void>((resolveClose) => mockServer.close(() => resolveClose()));
  }

  console.log('\nPASS: verify-marketplace-reputation (4/4 checks passed)');
}

run().catch((err) => {
  console.error('FAIL: verify-marketplace-reputation:', err);
  process.exit(1);
});
