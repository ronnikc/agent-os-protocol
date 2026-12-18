// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier: Unified Governed x402 Commerce Orchestrator (`payGovernedX402` — `AO-27C`).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  attachPqCosignature,
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  createMlDsa65Provider,
  generateMlDsa65KeyPair,
} from '@agent-os-protocol/pq-crypto';
import {
  buildFizzlDeliveryMerkleTree,
  computeDeliveryResponseSha256,
  computeFizzlResourceSha256,
  CONCORDIUM_BUYER_PROOF_INFO_TYPE,
  CONCORDIUM_MAINNET_GENESIS_CAIP2,
  payGovernedX402,
  PayOnceIdempotencyLedger,
  SELLER_BADGE_INVALID_CODE,
  X402_BUYER_REQUIREMENTS_EXTENSION_KEY,
  X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY,
  type FizzlDeliveryRecord,
  type X402PaymentRequiredLike,
} from '@agent-os-protocol/concordium-commerce';

async function run(): Promise<void> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const mlProvider = createMlDsa65Provider();
  const mlKp = generateMlDsa65KeyPair();

  const resourceUrl = 'https://api.nordic-cloud.example/v1/forecast';
  const payTo = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
  const payerAddress = '0x857b06519e91e3a54538791bdbb0e22373e36b66';
  const payableId = 'inv-2026-p27-001';

  const paymentRequired: X402PaymentRequiredLike = {
    x402Version: 2,
    resource: { url: resourceUrl },
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '10000',
        asset: 'USDC',
        payTo,
        maxTimeoutSeconds: 60,
      },
    ],
    extensions: {
      [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: {
        info: {
          facts: ['adult', 'eu-residence'],
          accepted: [
            {
              proof: X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY,
              version: 2,
              binding: 'origin+payer',
              verifier: 'seller',
              networks: ['eip155:8453'],
              issuers: { network: CONCORDIUM_MAINNET_GENESIS_CAIP2 },
            },
          ],
        },
      },
    },
  };

  const termsDigest = computeRequestTermsDigest({
    title: `Governed x402 payment (${payableId})`,
    category: 'payment',
    terms: {
      payableId,
      resourceUrl,
      network: 'eip155:8453',
      payTo,
      asset: 'USDC',
      amount: '10000',
      amountUsd: 10,
    },
  });

  const payload = buildDecisionReceiptPayload({
    request_id: 'req-p27-x402',
    lobby_id: 'lobby-p27',
    decision: 'approved',
    agent_id: 'agent-commerce',
    terms_digest: termsDigest,
    decided_by: 'operator-p27',
    decided_at: '2026-12-12T00:00:00.000Z',
  });
  const classical = signDecisionReceiptEd25519(payload, {
    privateKey,
    publicKey,
    signerId: 'operator-p27',
  });
  const hybridReceipt = await attachPqCosignature(classical, {
    provider: mlProvider,
    privateKey: mlKp.secretKey,
    publicKeyBase64Url: mlKp.publicKeyBase64Url,
  });

  // Build real fizzl-fzdl-v1 Merkle delivery proof
  const responseBody = JSON.stringify({ forecast: 'sunny', c: 18 });
  const txHash = 'a'.repeat(64);
  const key = `x402r:${'1'.repeat(64)}`;
  const record: FizzlDeliveryRecord = {
    v: 1,
    day: '2026-12-12',
    at: '2026-12-12T10:00:00.000Z',
    network: 'eip155:8453',
    tx: txHash,
    fingerprint: key,
    resource_sha256: computeFizzlResourceSha256(resourceUrl),
    status: 200,
    body_sha256: computeDeliveryResponseSha256(responseBody),
    jev: { verdict: 'delivered', p: 0.99, by: 'typesafe-jev', q: 'delivered/v1' },
  };
  const tree = buildFizzlDeliveryMerkleTree([{ key, record }]);
  const proof = tree.getProof(key)!;

  const ledger = new PayOnceIdempotencyLedger();

  // 1. Fail closed on invalid seller badge
  const badSeller = await payGovernedX402({
    resourceUrl,
    payableId,
    paymentRequired,
    chosenNetwork: 'eip155:8453',
    payerAddress,
    amountUsd: 10,
    decisionReceipt: hybridReceipt,
    verifySellerBadge: async () => ({ valid: false, reason: 'CIS-8004 badge revoked' }),
    settlePayment: async () => ({ ok: true, txHash }),
  });
  assert.equal(badSeller.ok, false);
  if (!badSeller.ok) assert.equal(badSeller.code, SELLER_BADGE_INVALID_CODE);

  // The governed path must forward the same local wallet capabilities as direct
  // attachment. These optional inputs never belong in the wire extension.
  {
    const makeOffer = (network: 'mainnet' | 'testnet' | undefined, id: number) => ({
      proof: X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY,
      version: 2,
      binding: 'origin+payer',
      verifier: 'seller',
      networks: ['eip155:8453'],
      issuers: { ...(network ? { network } : {}), identityProviders: [id] },
    });
    const m0 = makeOffer('mainnet', 0);
    const m1 = makeOffer('mainnet', 1);
    const t0 = makeOffer('testnet', 0);
    const any0 = makeOffer(undefined, 0);
    const cases: Array<[string, ReturnType<typeof makeOffer>[], 'mainnet' | 'testnet', boolean]> = [
      ['mainnet first', [m0, t0], 'mainnet', true],
      ['mainnet second', [t0, m0], 'mainnet', true],
      ['issuer zero first', [m0, m1], 'mainnet', true],
      ['issuer zero second', [m1, m0], 'mainnet', true],
      ['issuer unavailable', [m1], 'mainnet', false],
      ['network unavailable', [t0], 'mainnet', false],
      ['testnet wallet, network omitted', [any0], 'testnet', true],
    ];
    const mismatches: string[] = [];
    for (const [label, accepted, proofNetwork, eligible] of cases) {
      const wallet = { proofNetwork, issuerIdentityProviderIndex: 0 };
      const offer = { info: { facts: ['adult', 'eu-residence'], accepted } };
      const seen: string[] = [];
      let settlements = 0;
      const result = await payGovernedX402({
        ...wallet,
        resourceUrl, payableId, payerAddress,
        chosenNetwork: 'eip155:8453', amountUsd: 10,
        paymentRequired: {
          ...paymentRequired,
          extensions: { [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: offer },
        },
        decisionReceipt: hybridReceipt,
        trustedPublicKeys: [publicKey.export({ type: 'spki', format: 'pem' }).toString()],
        requireTrustedSigner: true, requirePostQuantum: true,
        pqProviders: { 'ML-DSA-65': mlProvider }, trustedPqKeyHashes: [mlKp.publicKeySha256],
        trustedLinkableOrigins: [new URL(resourceUrl).origin],
        buyerProofProvider: req => {
          const allowed = req.acceptedEntry.issuers?.identityProviders;
          const id = Array.isArray(allowed) ? allowed[0] : undefined;
          seen.push(req.concordiumNetwork + '/' + String(id));
          if (req.concordiumNetwork !== proofNetwork || id !== 0) return null;
          return {
            type: CONCORDIUM_BUYER_PROOF_INFO_TYPE, version: 2,
            network: req.concordiumNetwork, origin: req.resourceOrigin,
            payer: { network: req.paymentNetwork, address: req.payerAddress.toLowerCase() },
            presentation: {
              presentationContext: req.challenge,
              verifiableCredential: [{ id: 'did:ccd:' + proofNetwork + ':cred:test' }],
            },
          };
        },
        settlePayment: async ({ paymentPayload }) => {
          settlements++;
          assert.deepEqual(paymentPayload.extensions?.[X402_BUYER_REQUIREMENTS_EXTENSION_KEY], offer);
          return { ok: true, txHash };
        },
      });
      if (result.ok !== eligible || settlements !== Number(eligible) ||
          seen.length !== Number(eligible) || (eligible && seen[0] !== proofNetwork + '/0') ||
          (!result.ok && result.stage !== 'buyer_proof')) {
        mismatches.push(label + ' prompts=' + JSON.stringify(seen) + ' mockSettlements=' + settlements);
      }
    }
    assert.deepEqual(mismatches, [], 'governed #4767 wallet capability selection');

    // Governed path must also forward issuerAssurance / supportedProofVersions / canSatisfyBuyerProof
    // without serializing them, and must not prompt or settle when no alternative is satisfiable.
    const highEntry = {
      ...m0,
      minimumLevel: { framework: 'eidas', level: 'high' },
    };
    const substantialEntry = {
      ...m0,
      minimumLevel: { framework: 'eidas', level: 'substantial' },
    };
    const assuranceCases: Array<[string, (typeof highEntry)[], boolean]> = [
      ['governed substantial wallet, high first', [highEntry, substantialEntry], true],
      ['governed substantial wallet, substantial first', [substantialEntry, highEntry], true],
      ['governed substantial wallet, high only', [highEntry], false],
    ];
    for (const [label, accepted, eligible] of assuranceCases) {
      const offer = { info: { facts: ['adult', 'eu-residence'], accepted } };
      let prompts = 0;
      let settlements = 0;
      const result = await payGovernedX402({
        resourceUrl,
        payableId,
        payerAddress,
        chosenNetwork: 'eip155:8453',
        amountUsd: 10,
        paymentRequired: {
          ...paymentRequired,
          extensions: { [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: offer },
        },
        decisionReceipt: hybridReceipt,
        trustedPublicKeys: [publicKey.export({ type: 'spki', format: 'pem' }).toString()],
        requireTrustedSigner: true,
        requirePostQuantum: true,
        pqProviders: { 'ML-DSA-65': mlProvider },
        trustedPqKeyHashes: [mlKp.publicKeySha256],
        trustedLinkableOrigins: [new URL(resourceUrl).origin],
        proofNetwork: 'mainnet',
        issuerIdentityProviderIndex: 0,
        supportedProofVersions: [2],
        issuerAssurance: { framework: 'eidas', level: 'substantial' },
        canSatisfyBuyerProof: (entry) => entry.minimumLevel?.level !== 'high',
        buyerProofProvider: (req) => {
          prompts++;
          return {
            type: CONCORDIUM_BUYER_PROOF_INFO_TYPE,
            version: 2,
            network: req.concordiumNetwork,
            origin: req.resourceOrigin,
            payer: { network: req.paymentNetwork, address: req.payerAddress.toLowerCase() },
            presentation: {
              presentationContext: req.challenge,
              verifiableCredential: [{ id: 'did:ccd:mainnet:cred:substantial' }],
            },
          };
        },
        settlePayment: async ({ paymentPayload }) => {
          settlements++;
          assert.deepEqual(paymentPayload.extensions?.[X402_BUYER_REQUIREMENTS_EXTENSION_KEY], offer);
          return { ok: true, txHash };
        },
      });
      assert.equal(result.ok, eligible, `${label}: expected ok=${eligible}`);
      assert.equal(prompts, Number(eligible), `${label}: expected prompts=${Number(eligible)}`);
      assert.equal(settlements, Number(eligible), `${label}: expected settlements=${Number(eligible)}`);
      if (!result.ok) assert.equal(result.stage, 'buyer_proof', `${label}: expected buyer_proof failure stage`);
    }
  }

  // #4767. A buyer who could not present a proof must be able to retry the same
  // invoice after switching wallets. Once settlement has started, keep the guard.
  {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'aos-4767-retry-'));
    const failures: string[] = [];
    try {
      type Input = Parameters<typeof payGovernedX402>[0];
      const modes = [
        'no-approval', 'no-provider', 'version', 'assurance', 'predicate', 'cancel', 'unavailable', 'settlement-unknown',
      ] as const;
      const runCase = async (mode: (typeof modes)[number]) => {
        const filePath = join(root, mode + '.json');
        const reopen = () => new PayOnceIdempotencyLedger({ filePath });
        let prompts = 0;
        let settlements = 0;
        const offer = { info: { facts: ['adult', 'eu-residence'], accepted: [{
          proof: X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY, version: 2, binding: 'origin+payer',
          verifier: 'seller', networks: ['eip155:8453'], issuers: { network: 'mainnet', identityProviders: [0] },
          minimumLevel: { framework: 'eidas', level: 'substantial' },
        }] } };
        const input: Input = {
          resourceUrl, payableId, payerAddress, chosenNetwork: 'eip155:8453', amountUsd: 10,
          paymentRequired: { ...paymentRequired, extensions: { [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: offer } },
          decisionReceipt: hybridReceipt,
          trustedPublicKeys: [publicKey.export({ type: 'spki', format: 'pem' }).toString()],
          requireTrustedSigner: true, requirePostQuantum: true,
          pqProviders: { 'ML-DSA-65': mlProvider }, trustedPqKeyHashes: [mlKp.publicKeySha256],
          trustedLinkableOrigins: [new URL(resourceUrl).origin],
          proofNetwork: 'mainnet', issuerIdentityProviderIndex: 0,
          supportedProofVersions: [2], issuerAssurance: { framework: 'eidas', level: 'substantial' },
          canSatisfyBuyerProof: () => true,
          buyerProofProvider: (req) => {
            prompts++;
            if (mode === 'cancel' && prompts === 1) return null;
            if (mode === 'unavailable' && prompts === 1) throw new Error('offline test wallet');
            return {
              type: CONCORDIUM_BUYER_PROOF_INFO_TYPE, version: 2,
              network: req.concordiumNetwork, origin: req.resourceOrigin,
              payer: { network: req.paymentNetwork, address: req.payerAddress.toLowerCase() },
              presentation: {
                presentationContext: req.challenge,
                verifiableCredential: [{ id: 'did:ccd:mainnet:cred:retry' }],
              },
            };
          },
          settlePayment: async ({ paymentPayload }) => {
            settlements++;
            assert.deepEqual(paymentPayload.extensions?.[X402_BUYER_REQUIREMENTS_EXTENSION_KEY], offer);
            const wire = JSON.stringify(paymentPayload);
            for (const k of ['issuerAssurance', 'supportedProofVersions', 'canSatisfyBuyerProof']) {
              assert.ok(!wire.includes('"' + k + '"'));
            }
            if (mode === 'settlement-unknown') throw new Error('simulated lost settlement response');
            return { ok: true, txHash };
          },
        };
        const first: Input = { ...input, payOnceLedger: reopen() };
        if (mode === 'no-approval') delete first.decisionReceipt;
        if (mode === 'no-provider') delete first.buyerProofProvider;
        if (mode === 'version') first.supportedProofVersions = [1];
        if (mode === 'assurance') first.issuerAssurance = { framework: 'eidas', level: 'low' };
        if (mode === 'predicate') first.canSatisfyBuyerProof = () => false;
        const uncertain = mode === 'settlement-unknown';
        const result = await payGovernedX402(first).catch((e: unknown) => {
          if (e instanceof Error && ((mode === 'unavailable' && e.message === 'offline test wallet') ||
              (uncertain && e.message === 'simulated lost settlement response'))) return null;
          throw e;
        });
        if (result !== null) {
          const expectedStage = uncertain ? 'settlement' : mode === 'no-approval' ? 'approval_receipt' : 'buyer_proof';
          assert.ok(!result.ok && result.stage === expectedStage);
        }
        const expectedFirstPrompts = ['version', 'assurance', 'predicate', 'no-provider', 'no-approval'].includes(mode) ? 0 : 1;
        assert.equal(prompts, expectedFirstPrompts);
        assert.equal(settlements, Number(uncertain));
        const before = reopen().listRecords().map(r => r.status);
        const retry = await payGovernedX402({ ...input, payOnceLedger: reopen() });
        const after = reopen().listRecords().map(r => r.status);
        if (uncertain) {
          assert.deepEqual(before, ['reserved']);
          assert.ok(!retry.ok && retry.code === 'PAYABLE_ALREADY_PAID');
          assert.equal(settlements, 1);
          return;
        }
        if (before.length || !retry.ok || settlements !== 1 || after.length !== 1 || after[0] !== 'settled') {
          failures.push(mode + ' before=' + before.join() + ' retry=' +
            (retry.ok ? 'ok' : retry.code) + ' settlements=' + settlements);
          return;
        }
        const repeat = await payGovernedX402({ ...input, payOnceLedger: reopen() });
        assert.ok(!repeat.ok && repeat.code === 'PAYABLE_ALREADY_PAID');
        assert.equal(settlements, 1);
      };
      for (const test of modes) {
        await runCase(test);
      }
      assert.deepEqual(failures, [], 'governed same-invoice retry before settlement');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // 2. Full 6-stage pass (Hybrid PQ receipt + Seller Badge + VoP MATCH + Buyer Proof v2 + Fizzl Delivery + Jev)
  const okRes = await payGovernedX402({
    resourceUrl,
    payableId,
    paymentRequired,
    chosenNetwork: 'eip155:8453',
    payerAddress,
    expectedLegalName: 'Nordic Cloud ApS',
    amountUsd: 10,
    decisionReceipt: hybridReceipt,
    trustedPublicKeys: [publicKey.export({ type: 'spki', format: 'pem' }).toString()],
    requireTrustedSigner: true,
    requirePostQuantum: true,
    pqProviders: { 'ML-DSA-65': mlProvider },
    trustedPqKeyHashes: [mlKp.publicKeySha256],
    verifySellerBadge: async () => ({ valid: true }),
    vopProvider: {
      name: 'payonce-mock',
      async checkPayee() {
        return {
          verdict: 'MATCH',
          matchedLegalName: 'Nordic Cloud ApS',
          provider: 'payonce-mock',
          reasons: [],
          checkedAt: new Date().toISOString(),
        };
      },
    },
    payOnceLedger: ledger,
    trustedLinkableOrigins: ['https://api.nordic-cloud.example'],
    buyerProofProvider: (req) => ({
      type: CONCORDIUM_BUYER_PROOF_INFO_TYPE,
      version: 2,
      network: req.concordiumNetwork,
      origin: req.resourceOrigin,
      payer: { network: req.paymentNetwork, address: req.payerAddress.toLowerCase() },
      presentation: {
        presentationContext: req.challenge,
        verifiableCredential: [{ id: 'did:ccd:mainnet:cred:p27' }],
      },
    }),
    settlePayment: async () => ({
      ok: true,
      txHash,
      responseBody,
      deliveryProof: {
        key,
        record,
        leaf: proof.leaf,
        path: proof.path,
        root: tree.root,
        day: '2026-12-12',
        anchor: { tx: 'b'.repeat(64) },
      },
    }),
    requireDeliveryProof: true,
    requireJevDelivered: true,
    expectedDailyAnchorRoot: tree.root,
  });

  assert.equal(okRes.ok, true, `payGovernedX402 failed: ${!okRes.ok ? `${okRes.stage}/${okRes.code}: ${okRes.reason}` : ''}`);
  if (okRes.ok) {
    assert.equal(okRes.proofChain.pqVerified, true);
    assert.equal(okRes.proofChain.sellerBadgeVerified, true);
    assert.equal(okRes.proofChain.buyerProofAttached, true);
    assert.equal(okRes.proofChain.deliveryProofVerified, true);
  }

  // 3. Duplicate invoice blocked fail-closed (`PAYABLE_ALREADY_PAID`)
  const dupRes = await payGovernedX402({
    resourceUrl,
    payableId,
    paymentRequired,
    chosenNetwork: 'eip155:8453',
    payerAddress,
    amountUsd: 10,
    decisionReceipt: hybridReceipt,
    payOnceLedger: ledger,
    settlePayment: async () => ({ ok: true, txHash }),
  });
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) assert.equal(dupRes.code, 'PAYABLE_ALREADY_PAID');

  console.log('\n=== Sprint 27.2.0 — Unified Governed x402 Commerce Pipeline (AO-27C) ===');
  console.log('  [PASS] 6-stage fail-closed orchestrator: 402 + BuyerProof v2 + Seller Badge + VoP + Hybrid ML-DSA-65 + Fizzl Delivery/Jev');
  console.log('  [PASS] Seller badge refusal (SELLER_BADGE_INVALID) & duplicate invoice block (PAYABLE_ALREADY_PAID)\n');
}

run().catch((err) => {
  console.error('[verify-governed-x402-pipeline] FAILED:', err);
  process.exit(1);
});
