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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildFizzlDeliveryMerkleTree,
  computeDeliveryResponseSha256,
  computeFizzlResourceSha256,
  CONCORDIUM_BUYER_PROOF_INFO_TYPE,
  CONCORDIUM_MAINNET_GENESIS_CAIP2,
  PAID_SERVICE_ERROR_CODES,
  PaidServiceBindingLedger,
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

  // Distinct invoices may share a durable ledger. Ending A's proof prompt must
  // preserve B's completed or uncertain settlement across a cold reopen.
  {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'aos-payonce-overlap-'));
    const failures: string[] = [];
    try {
      type Input = Parameters<typeof payGovernedX402>[0];
      const idB = payableId + '-B';
      const digestB = computeRequestTermsDigest({
        title: 'Governed x402 payment (' + idB + ')', category: 'payment',
        terms: { payableId: idB, resourceUrl, network: 'eip155:8453', payTo,
          asset: 'USDC', amount: '10000', amountUsd: 10 },
      });
      const receiptB = await attachPqCosignature(
        signDecisionReceiptEd25519(buildDecisionReceiptPayload({
          request_id: 'req-p27-x402-B', lobby_id: 'lobby-p27', decision: 'approved',
          agent_id: 'agent-commerce', terms_digest: digestB, decided_by: 'operator-p27',
          decided_at: '2026-12-12T00:00:00.000Z',
        }), { privateKey, publicKey, signerId: 'operator-p27' }),
        { provider: mlProvider, privateKey: mlKp.secretKey, publicKeyBase64Url: mlKp.publicKeyBase64Url },
      );
      const base = {
        resourceUrl, payerAddress, chosenNetwork: 'eip155:8453', amountUsd: 10, paymentRequired,
        trustedPublicKeys: [publicKey.export({ type: 'spki', format: 'pem' }).toString()],
        requireTrustedSigner: true, requirePostQuantum: true,
        pqProviders: { 'ML-DSA-65': mlProvider }, trustedPqKeyHashes: [mlKp.publicKeySha256],
        trustedLinkableOrigins: [new URL(resourceUrl).origin],
      };
      for (const shared of [true, false]) {
        for (const lost of [false, true]) {
          const label = (shared ? 'same-instance' : 'two-instances') + (lost ? '-lost' : '-settled');
          const filePath = join(dir, label + '.json');
          const open = () => new PayOnceIdempotencyLedger({ filePath });
          const ledgerA = open();
          let callsB = 0;
          const b: Input = {
            ...base, payableId: idB, decisionReceipt: receiptB,
            buyerProofProvider: req => ({
              type: CONCORDIUM_BUYER_PROOF_INFO_TYPE, version: 2,
              network: req.concordiumNetwork, origin: req.resourceOrigin,
              payer: { network: req.paymentNetwork, address: req.payerAddress.toLowerCase() },
              presentation: {
                presentationContext: req.challenge,
                verifiableCredential: [{ id: 'did:ccd:mainnet:cred:p27' }],
              },
            }),
            settlePayment: async () => {
              callsB++;
              if (lost && callsB === 1) throw new Error('simulated lost B response');
              return { ok: true, txHash };
            },
          };
          const states = () => open().listRecords().map(r => r.invoiceId + '/' + r.status).sort();
          const expectedB = idB + (lost ? '/reserved' : '/settled');
          // Run B inside the async wallet callback to enforce the order without sleeps.
          const a = await payGovernedX402({
            ...base, payableId, decisionReceipt: hybridReceipt, payOnceLedger: ledgerA,
            buyerProofProvider: async () => {
              assert.deepEqual(states(), [payableId + '/reserved']);
              const resultB = await payGovernedX402({ ...b, payOnceLedger: shared ? ledgerA : open() })
                .catch((e: unknown) => {
                  if (lost && e instanceof Error && e.message === 'simulated lost B response') return null;
                  throw e;
                });
              assert.equal(resultB === null ? 'lost' : resultB.stage, lost ? 'lost' : 'completed');
              assert.equal(callsB, 1);
              assert.deepEqual(states(), [payableId + '/reserved', expectedB].sort());
              return null;
            },
            settlePayment: async () => { throw new Error('cancelled A reached settlement'); },
          });
          assert.ok(!a.ok && a.stage === 'buyer_proof');
          const after = states();
          const again = await payGovernedX402({ ...b, payOnceLedger: open() });
          if (after.length !== 1 || after[0] !== expectedB ||
              again.ok || again.code !== 'PAYABLE_ALREADY_PAID' || callsB !== 1) {
            failures.push(label + ' after=' + JSON.stringify(after) + ' B retry=' +
              (again.ok ? 'ok' : again.code) + ' B settlement calls=' + callsB);
          }
        }
      }
      // Older behavior at the same persistence boundary. Correctness must
      // cover reserve and markSettled too, even if a handle was already open.
      const invoice = { invoiceId: payableId, payTo, network: 'eip155:8453', asset: 'USDC', amount: '10000' };
      {
        const filePath = join(dir, 'warm-reserve.json');
        const warm = new PayOnceIdempotencyLedger({ filePath });
        const other = new PayOnceIdempotencyLedger({ filePath });
        const first = other.reservePayable(invoice);
        assert.ok(first.ok);
        other.markSettled(first.idempotencyKey, txHash, first.reservationToken);
        const duplicate = warm.reservePayable(invoice);
        const saved = new PayOnceIdempotencyLedger({ filePath }).listRecords();
        if (duplicate.ok || duplicate.code !== 'PAYABLE_ALREADY_PAID' ||
            saved.length !== 1 || saved[0]?.status !== 'settled' || saved[0]?.txHash !== txHash) {
          failures.push('warm-reserve failed to preserve existing settlement');
        }
      }
      {
        const filePath = join(dir, 'warm-mark.json');
        const a = new PayOnceIdempotencyLedger({ filePath });
        const first = a.reservePayable(invoice);
        assert.ok(first.ok);
        const b = new PayOnceIdempotencyLedger({ filePath });
        const second = b.reservePayable({ ...invoice, invoiceId: idB });
        assert.ok(second.ok);
        b.markSettled(second.idempotencyKey, 'b'.repeat(64), second.reservationToken);
        a.markSettled(first.idempotencyKey, txHash, first.reservationToken);
        const saved = new PayOnceIdempotencyLedger({ filePath }).listRecords();
        if (saved.length !== 2 || !saved.every(r => r.status === 'settled') ||
            !saved.some(r => r.invoiceId === idB && r.txHash === 'b'.repeat(64)) ||
            !saved.some(r => r.invoiceId === payableId && r.txHash === txHash)) {
          failures.push('warm-mark lost a separate settlement');
        }
      }
      assert.deepEqual(failures, [], 'pay-once overlap and cold retry');

      const { readFileSync, writeFileSync } = await import('node:fs');
      // A duplicate or a stale handle must not control another attempt. In
      // particular, cleanup by key alone must never forget an uncertain send.
      {
        const issues: string[] = [];
        const check = (condition: boolean, label: string) => { if (!condition) issues.push(label); };
        const filePath = join(dir, 'ownership.json');
        const open = () => new PayOnceIdempotencyLedger({ filePath });
        const a = open();
        const b = open();
        const first = a.reservePayable(invoice);
        assert.ok(first.ok);
        const key = first.idempotencyKey;
        const duplicate = b.reservePayable(invoice);
        assert.ok(!duplicate.ok);
        check(!duplicate.existing.reservationToken, 'duplicate includes the owner token');
        check(!b.listRecords()[0]?.reservationToken, 'public listing includes the owner token');
        assert.ok(a.releaseUnsentReservation(key, first.reservationToken));
        const next = b.reservePayable(invoice);
        assert.ok(next.ok);
        check(!a.releaseUnsentReservation(key, first.reservationToken), 'stale token released new attempt');
        check(a.markSettled(key, 'stale', first.reservationToken) === null, 'stale token changed new attempt');
        check(a.markSettled(key, 'unowned') === null, 'key-only settlement accepted');
        check(b.markSettled(key, txHash, next.reservationToken)?.txHash === txHash, 'owner hash lost');
        check(!open().releaseUnsentReservation(key, next.reservationToken), 'settled row released');

        const other = a.reservePayable({ ...invoice, invoiceId: idB });
        assert.ok(other.ok);
        check(!b.releaseUnsentReservation(other.idempotencyKey), 'key-only release accepted before send');
        check(a.releaseUnsentReservation(other.idempotencyKey, other.reservationToken), 'owner cannot release unsent');

        // Simulate a pre-upgrade reserved row. Its sending status is unknown.
        const oldFile = join(dir, 'legacy.json');
        const old = new PayOnceIdempotencyLedger({ filePath: oldFile }).reservePayable(invoice);
        assert.ok(old.ok);
        const legacy = JSON.parse(readFileSync(oldFile, 'utf8'));
        delete legacy.records[key].reservationToken;
        writeFileSync(oldFile, JSON.stringify(legacy));
        const legacyLedger = new PayOnceIdempotencyLedger({ filePath: oldFile });
        check(!legacyLedger.releaseUnsentReservation(key, next.reservationToken), 'legacy reservation released');
        check(!legacyLedger.reservePayable(invoice).ok, 'legacy reservation reclaimed');

        // Use an ordinary signed approval without a buyer-proof requirement.
        const approved = {
          ...base, payableId, decisionReceipt: hybridReceipt,
          paymentRequired: { ...paymentRequired, extensions: {} },
        };
        for (const mode of ['key-only', 'owner-after-send', 'blank-hash'] as const) {
          const path = join(dir, mode + '.json');
          const reopen = () => new PayOnceIdempotencyLedger({ filePath: path });
          let sends = 0;
          let token: string | undefined;
          class TrackingLedger extends PayOnceIdempotencyLedger {
            override reservePayable(value: Parameters<PayOnceIdempotencyLedger['reservePayable']>[0]) {
              const result = super.reservePayable(value);
              if (result.ok) token = result.reservationToken;
              return result;
            }
          }
          const attempt = await payGovernedX402({
            ...approved, payOnceLedger: new TrackingLedger({ filePath: path }),
            settlePayment: async () => {
              sends++;
              if (mode === 'blank-hash') return { ok: true, txHash: '' };
              throw new Error('simulated lost response');
            },
          }).catch((err: unknown) => {
            if (err instanceof Error && err.message === 'simulated lost response') return null;
            throw err;
          });
          assert.equal(sends, 1);
          assert.ok(token);
          if (mode === 'blank-hash') {
            check(attempt !== null && !attempt.ok && attempt.stage === 'settlement', 'blank hash reported success');
          }
          try {
            const peer = reopen();
            const cancelled = mode === 'owner-after-send'
              ? peer.releaseUnsentReservation(key, token)
              : peer.releaseUnsentReservation(key);
            check(!cancelled, mode + ': released after dispatch');
            const retry = await payGovernedX402({
              ...approved, payOnceLedger: reopen(),
              settlePayment: async () => { sends++; return { ok: true, txHash }; },
            });
            check(!retry.ok && retry.code === 'PAYABLE_ALREADY_PAID' && sends === 1, mode + ': repeated send');
            check(reopen().reservePayable({ ...invoice, invoiceId: idB }).ok, mode + ': unrelated invoice stopped');
          } catch (err) {
            if (!(err instanceof Error && err.message.includes('PAY_ONCE_LEDGER_CORRUPT'))) throw err;
            issues.push(mode + ': previously readable ledger became corrupt');
          }
        }

        // A cancellation and a fresh attempt can supersede this call before dispatch.
        // Confirm ownership at the last safe point, then leave the new attempt untouched.
        {
          const path = join(dir, 'superseded.json');
          const peer = new PayOnceIdempotencyLedger({ filePath: path });
          class SupersededLedger extends PayOnceIdempotencyLedger {
            override reservePayable(value: Parameters<PayOnceIdempotencyLedger['reservePayable']>[0]) {
              const held = super.reservePayable(value);
              assert.ok(held.ok);
              assert.ok(peer.releaseUnsentReservation(held.idempotencyKey, held.reservationToken));
              assert.ok(peer.reservePayable(value).ok);
              return held;
            }
          }
          let sends = 0;
          const result = await payGovernedX402({
            ...approved, payOnceLedger: new SupersededLedger({ filePath: path }),
            settlePayment: async () => { sends++; return { ok: true, txHash }; },
          });
          check(!result.ok && sends === 0, 'superseded attempt dispatched');
          check(peer.listRecords()[0]?.status === 'reserved', 'replacement reservation lost');
        }

        const before = readFileSync(filePath, 'utf8');
        try {
          const bad = await payGovernedX402({
            ...base, payableId: '', payOnceLedger: a,
            settlePayment: async () => { throw new Error('invalid payable reached settlement'); },
          });
          check(!bad.ok && bad.stage === 'preflight', 'empty payableId was not rejected at preflight');
        } catch (err) {
          if (!(err instanceof Error && err.message.includes('PAY_ONCE_LEDGER_CORRUPT'))) throw err;
          issues.push('empty payableId corrupted the file');
        }
        check(readFileSync(filePath, 'utf8') === before, 'empty payableId changed committed bytes');
        assert.deepEqual(issues, [], 'PayOnce ownership, uncertain sends and record validity');
      }

      // Separate-process concurrency & fail-closed corruption preservation controls.
      const { spawn, spawnSync } = await import('node:child_process');
      {
        const xprocFile = join(dir, 'xproc-overlap.json');
        const ledgerA = new PayOnceIdempotencyLedger({ filePath: xprocFile });
        const aResv = ledgerA.reservePayable(invoice);
        assert.ok(aResv.ok, 'parent reserves A');
        // Separate child process reserves & settles B against the same ledger file.
        const childSettle = spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
            import assert from 'node:assert/strict';
            import { PayOnceIdempotencyLedger } from './packages/concordium-commerce/dist/payee-verification.js';
            const ledger = new PayOnceIdempotencyLedger({ filePath: process.env.LEDGER_FILE });
            const r = ledger.reservePayable({
              invoiceId: process.env.INV_B,
              payTo: process.env.PAY_TO,
              network: 'eip155:8453',
              asset: 'USDC',
              amount: '10000',
            });
            assert.equal(r.ok, true);
            const settled = ledger.markSettled(r.idempotencyKey, 'c'.repeat(64), r.reservationToken);
            assert.equal(settled?.status, 'settled');
            `,
          ],
          {
            env: { ...process.env, LEDGER_FILE: xprocFile, INV_B: idB, PAY_TO: payTo },
            encoding: 'utf8',
            timeout: 30000,
          },
        );
        if (childSettle.error) throw childSettle.error;
        assert.equal(childSettle.status, 0, childSettle.stderr);
        // Parent cancels A: must remove A and preserve child's settled B.
        assert.equal(ledgerA.releaseUnsentReservation(aResv.idempotencyKey, aResv.reservationToken), true);
        const afterChild = new PayOnceIdempotencyLedger({ filePath: xprocFile }).listRecords();
        assert.equal(afterChild.length, 1);
        assert.equal(afterChild[0]?.invoiceId, idB);
        assert.equal(afterChild[0]?.status, 'settled');
        assert.equal(afterChild[0]?.txHash, 'c'.repeat(64));
      }
      {
        // Four separate processes compete for the SAME invoice: exactly 1 acquires reservation.
        const raceFile = join(dir, 'xproc-race.json');
        const workerCode = `
          import { PayOnceIdempotencyLedger } from './packages/concordium-commerce/dist/payee-verification.js';
          const ledger = new PayOnceIdempotencyLedger({ filePath: process.env.LEDGER_FILE });
          const r = ledger.reservePayable({
            invoiceId: 'inv-race-same',
            payTo: process.env.PAY_TO,
            network: 'eip155:8453',
            asset: 'USDC',
            amount: '10000',
          });
          if (r.ok) {
            ledger.markSettled(r.idempotencyKey, 'd'.repeat(64), r.reservationToken);
            process.stdout.write('WON\\n');
          } else if (r.code === 'PAYABLE_ALREADY_PAID') {
            process.stdout.write('BLOCKED\\n');
          } else {
            process.stderr.write('UNEXPECTED:' + JSON.stringify(r) + '\\n');
            process.exit(2);
          }
        `;
        const outcomes = await Promise.all(
          [0, 1, 2, 3].map(
            () =>
              new Promise<string>((resolveOutcome, rejectOutcome) => {
                const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
                  env: { ...process.env, LEDGER_FILE: raceFile, PAY_TO: payTo },
                  stdio: ['ignore', 'pipe', 'pipe'],
                });
                let stdout = '';
                let stderr = '';
                child.stdout.on('data', (c) => { stdout += String(c); });
                child.stderr.on('data', (c) => { stderr += String(c); });
                child.on('error', rejectOutcome);
                child.on('exit', (code) => {
                  if (code === 0) resolveOutcome(stdout.trim());
                  else rejectOutcome(new Error(`race worker exited ${code}: ${stderr.trim()}`));
                });
              }),
          ),
        );
        assert.equal(outcomes.filter((o) => o === 'WON').length, 1, `expected exactly 1 winner, got ${JSON.stringify(outcomes)}`);
        assert.equal(outcomes.filter((o) => o === 'BLOCKED').length, 3, `expected 3 blocked, got ${JSON.stringify(outcomes)}`);
        const raceSaved = new PayOnceIdempotencyLedger({ filePath: raceFile }).listRecords();
        assert.equal(raceSaved.length, 1);
        assert.equal(raceSaved[0]?.status, 'settled');
        assert.equal(raceSaved[0]?.txHash, 'd'.repeat(64));
      }
      {
        // Corrupt ledger file must fail closed on read/write and preserve original bytes untouched.
        const corruptFile = join(dir, 'corrupt-ledger.json');
        const garbage = '{"schemaVersion":"1.0","records": CORRUPTED';
        writeFileSync(corruptFile, garbage, 'utf8');
        assert.throws(() => new PayOnceIdempotencyLedger({ filePath: corruptFile }), /PAY_ONCE_LEDGER_CORRUPT/);
        assert.equal(readFileSync(corruptFile, 'utf8'), garbage, 'corrupt ledger bytes must be preserved untouched');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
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

  // Sprint 37.7.3 — Pre-charge durable binding, cross-connection 100 vs 60+60 contention, rollover, revision drift & corrupt-store preservation
  {
    const dir = mkdtempSync(join(tmpdir(), 'aos-3773-'));
    try {
      const dbPath = join(dir, 'paid-bindings.sqlite');
      const l1 = new PaidServiceBindingLedger(dbPath);
      const l2 = new PaidServiceBindingLedger(dbPath);
      const baseInput = {
        purchaseId: 'pur_3773_1',
        buyerId: 'buyer-a',
        sellerDid: 'did:ccd:mainnet:seller-1',
        payeeAddress: '4SellerPayTo',
        canonicalInputSha256: 'a'.repeat(64),
        listingRevision: 1,
        serviceRevision: 'jsrev_1',
        priceAsset: 'CCD',
        priceAtomic: '60',
        feeAsset: 'CCD',
        feeAtomic: '5',
        providerFingerprint: 'fp_v1',
        deliveryPolicy: 'private_bearer',
        verifier: 'supplier-quote-comparison/1.0',
        nowIso: '2026-12-21T23:59:50Z',
      };
      const b1 = l1.bindBeforeCharge(baseInput);
      assert.equal(b1.ok && !b1.replay, true);
      // Identical call from second connection returns replay (1 binding, 1 providerIdempotencyKey)
      const b2 = l2.bindBeforeCharge(baseInput);
      assert.equal(b2.ok && b2.replay, true);
      if (b1.ok && b2.ok) assert.equal(b1.record.providerIdempotencyKey, b2.record.providerIdempotencyKey);
      // Changed intent (price or input or fingerprint) conflicts fail-closed
      const changed = l2.bindBeforeCharge({ ...baseInput, priceAtomic: '61' });
      assert.equal(changed.ok, false);
      if (!changed.ok) assert.equal(changed.code, PAID_SERVICE_ERROR_CODES.INTENT_CONFLICT);

      // Retry cannot drift to newer revision
      assert.throws(() => l2.recordDispatch('pur_3773_1', 'early'));
      l1.markSettled('pur_3773_1', 'tx_3773_1');
      assert.throws(() => l2.markSettled('pur_3773_1', 'contradictory'));
      l1.recordDispatch('pur_3773_1', 'job_3773_1');
      l1.markReconciliationRequired('pur_3773_1', 'simulated drop');
      assert.equal(l2.resolveForRetry('pur_3773_1', 2).ok, false);
      assert.equal(l2.resolveForRetry('pur_3773_1', 1, 'jsrev_1').ok, true);

      l1.markDelivered('pur_3773_1', 'a'.repeat(64));
      assert.equal(l2.markSettled('pur_3773_1', 'tx_3773_1').state, 'delivered');
      assert.throws(() => l2.markDelivered('pur_3773_1', 'b'.repeat(64)));
      assert.throws(() => l1.markReconciliationRequired('pur_3773_1', 'late'));

      // 100 units of capacity vs two 60-unit holds across two connections + midnight rollover!
      const r1 = l1.reserveCapacityAtomic({
        reservationId: 'res_1',
        accountKey: 'acct-1',
        asset: 'CCD',
        amountAtomic: '60',
        capacityAtomic: '100',
        utcWindowKey: '2026-12-21',
        role: 'buyer_hold',
      });
      assert.equal(r1.ok, true);
      assert.equal(l2.reserveCapacityAtomic({
        reservationId: 'res_1', accountKey: 'acct-1', asset: 'CCD', amountAtomic: '61',
        capacityAtomic: '100', utcWindowKey: '2026-12-21', role: 'buyer_hold',
      }).code, PAID_SERVICE_ERROR_CODES.INTENT_CONFLICT);
      // Next UTC day (2026-12-22): unresolved `held` from 2026-12-21 MUST still block a second 60-unit hold!
      const r2 = l2.reserveCapacityAtomic({
        reservationId: 'res_2',
        accountKey: 'acct-1',
        asset: 'CCD',
        amountAtomic: '60',
        capacityAtomic: '100',
        utcWindowKey: '2026-12-22',
        role: 'buyer_hold',
      });
      assert.equal(r2.ok, false);
      assert.equal(r2.code, PAID_SERVICE_ERROR_CODES.CAPACITY_EXCEEDED);
      // Separate fee asset & zero cap enforcement
      const rZero = l2.reserveCapacityAtomic({
        reservationId: 'res_zero',
        accountKey: 'owner-zero',
        asset: 'USD_MICROS',
        amountAtomic: '1',
        capacityAtomic: '0',
        utcWindowKey: '2026-12-22',
        role: 'owner_inference_reserve',
      });
      assert.equal(rZero.ok, false);
      assert.equal(rZero.code, PAID_SERVICE_ERROR_CODES.ZERO_CAP);
      l1.close();
      l2.close();

      // Corrupt/unreadable DB fails closed and is NEVER silently reset
      const corruptPath = join(dir, 'corrupt.sqlite');
      writeFileSync(corruptPath, 'NOT_A_VALID_SQLITE_DB');
      assert.throws(
        () => new PaidServiceBindingLedger(corruptPath),
        new RegExp(PAID_SERVICE_ERROR_CODES.STORE_UNAVAILABLE),
      );
      console.log('  [PASS] Sprint 37.7.3 PaidServiceBindingLedger: cross-connection PayOnce, 100 vs 60+60 rollover, zero cap, revision pin & corrupt-store preservation');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('\n=== Sprint 27.2.0 — Unified Governed x402 Commerce Pipeline (AO-27C) ===');
  console.log('  [PASS] 6-stage fail-closed orchestrator: 402 + BuyerProof v2 + Seller Badge + VoP + Hybrid ML-DSA-65 + Fizzl Delivery/Jev');
  console.log('  [PASS] Seller badge refusal (SELLER_BADGE_INVALID) & duplicate invoice block (PAYABLE_ALREADY_PAID)\n');
}

run().catch((err) => {
  console.error('[verify-governed-x402-pipeline] FAILED:', err);
  process.exit(1);
});
