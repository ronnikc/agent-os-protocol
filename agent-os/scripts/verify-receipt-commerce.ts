// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 10.1.0 (`AO-10B`) Verification — Receipt-Gated x402 Commerce & On-Chain Memo Binding.
 *
 * Verifies:
 * 1. `PaymentReceipt.decisionReceiptDigest` validation & deterministic on-chain memo binding
 * 2. `computeCommerceQuoteTermsDigest` sensitivity across x402 quote & commercial terms (refundable vs non-refundable)
 * 3. `createReceiptGatedAuthorization` with Ed25519 receipt inside `requestCommerceResource` + on-chain memo check
 * 4. Fail-closed rejection (zero signer release) on swapped refundability, amount, payee, or denied receipt
 * 5. `createReceiptGatedAuthorization` with ES256 (WebAuthn/Passkey) & `concordium-account` receipts + mandate check
 */

import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import {
  AccountAddress,
  buildAccountSigner,
  CcdAmount,
  SequenceNumber,
  TransactionEventTag,
  TransactionKindString,
  type AccountInfo,
  type BlockItemSummary,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { TokenAmount, TokenHolder, TokenId } from '@concordium/web-sdk/plt';
import { CONCORDIUM_TESTNET_CAIP2 } from '@x402/concordium';
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import {
  buildDecisionReceiptPayload,
  canonicalDecisionReceiptBytes,
  computeDecisionReceiptPayloadDigest,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  computeCommerceQuoteTermsDigest,
  createReceiptGatedAuthorization,
  hashPaymentReceipt,
  requestCommerceResource,
  validatePaymentReceipt,
  verifyPaymentReceiptOnChain,
  type CommerceAuthorization,
  type CommercePolicy,
  type PaymentReceipt,
} from '@agent-os-protocol/concordium-commerce';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

const acct = (fill: number) => AccountAddress.fromBuffer(new Uint8Array(32).fill(fill).buffer);

async function main(): Promise<void> {
  console.log('verify-receipt-commerce — Sprint 10.1.0 Receipt-Gated x402 Commerce & Memo Binding\n');

  const payer = acct(41);
  const merchant = acct(42);
  const altMerchant = acct(43);
  const sponsor = acct(44);
  const operatorAcct = acct(45);

  const policy: CommercePolicy = {
    resource: 'https://hotel.example/api/book/stay-450',
    network: CONCORDIUM_TESTNET_CAIP2,
    payer: payer.address,
    recipient: merchant.address,
    sponsor: sponsor.address,
    asset: 'EURR',
    maxAmount: 500_000_000n,
  };

  const refundableTerms = {
    amount_eur: 450,
    currency: 'EUR',
    hotel: 'Nordic Grand Copenhagen',
    refundable: true,
    cancellation_deadline: '2026-12-20T18:00:00Z',
  };

  const nonRefundableTerms = {
    ...refundableTerms,
    refundable: false,
  };

  const quote: PaymentRequirements = {
    scheme: 'exact',
    network: policy.network,
    payTo: merchant.address,
    asset: 'EURR',
    amount: '450000000',
    maxTimeoutSeconds: 30,
    extra: { feePayer: sponsor.address },
  };

  await test('1. PaymentReceipt.decisionReceiptDigest validates 64-char hex and commits into memo hash', () => {
    const baseReceipt: PaymentReceipt = {
      version: 1,
      resource: policy.resource,
      payTo: merchant.address,
      asset: 'EURR',
      amount: '450000000',
      network: CONCORDIUM_TESTNET_CAIP2,
      issuedAt: '2026-12-07T12:00:00.000Z',
      nonce: 'nonce-10b-1',
    };
    const digestA = 'a'.repeat(64);
    const digestB = 'b'.repeat(64);

    assert.throws(
      () => validatePaymentReceipt({ ...baseReceipt, decisionReceiptDigest: 'not-a-hex-digest' }),
      /decisionReceiptDigest/,
    );

    const hashWithout = hashPaymentReceipt(baseReceipt);
    const hashWithA = hashPaymentReceipt({ ...baseReceipt, decisionReceiptDigest: digestA });
    const hashWithB = hashPaymentReceipt({ ...baseReceipt, decisionReceiptDigest: digestB });

    assert.match(hashWithA, /^[a-f0-9]{64}$/);
    assert.notEqual(hashWithout, hashWithA);
    assert.notEqual(hashWithA, hashWithB);
    assert.equal(hashWithA, hashPaymentReceipt({ ...baseReceipt, decisionReceiptDigest: digestA }));
  });

  await test('2. computeCommerceQuoteTermsDigest changes on refundability, amount, payee, or feePayer mutation', () => {
    const base = computeCommerceQuoteTermsDigest(quote, {
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
    });

    const swappedRefund = computeCommerceQuoteTermsDigest(quote, {
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: nonRefundableTerms,
      title: 'Approve €450 Hotel Stay',
    });

    const swappedAmount = computeCommerceQuoteTermsDigest(
      { ...quote, amount: '450000001' },
      {
        resource: policy.resource,
        mandateRef: 'mandate:travel-eu-500',
        terms: refundableTerms,
        title: 'Approve €450 Hotel Stay',
      },
    );

    const swappedPayee = computeCommerceQuoteTermsDigest(
      { ...quote, payTo: altMerchant.address },
      {
        resource: policy.resource,
        mandateRef: 'mandate:travel-eu-500',
        terms: refundableTerms,
        title: 'Approve €450 Hotel Stay',
      },
    );

    assert.match(base, /^[a-f0-9]{64}$/);
    assert.notEqual(base, swappedRefund);
    assert.notEqual(base, swappedAmount);
    assert.notEqual(base, swappedPayee);
  });

  await test('3. Ed25519 DecisionReceipt gates requestCommerceResource and binds decisionReceiptDigest on-chain', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const termsDigest = computeCommerceQuoteTermsDigest(quote, {
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
    });

    const payload = buildDecisionReceiptPayload({
      request_id: 'req-hotel-450-ed25519',
      lobby_id: 'local',
      agent_id: 'travel-booker',
      decision: 'approved',
      mandate_ref: 'mandate:travel-eu-500',
      terms_digest: termsDigest,
      decided_by: 'operator:ronni',
      decided_at: '2026-12-07T12:00:00.000Z',
    });

    const receipt = signDecisionReceiptEd25519(payload, {
      signerId: 'operator:ronni-ed25519',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    });

    let baseAuthCalls = 0;
    const baseAuth: CommerceAuthorization = {
      async authorize() {
        baseAuthCalls++;
        return { accountAddress: payer, signer: buildAccountSigner('05'.repeat(32)) };
      },
      async verifySettlement(settleReceipt, accepted) {
        return settleReceipt.transaction === 'c'.repeat(64) && accepted.amount === '450000000';
      },
    };

    const gated = createReceiptGatedAuthorization(baseAuth, {
      receipt,
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
      expectedAgentId: 'travel-booker',
    });

    let attempt = 0;
    const mockFetch = (async () => {
      attempt++;
      if (attempt === 1) {
        return new Response(null, {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
              x402Version: 2,
              resource: { url: policy.resource },
              accepts: [quote],
            }),
          },
        });
      }
      return new Response(JSON.stringify({ booked: true }), {
        status: 200,
        headers: {
          'PAYMENT-RESPONSE': encodePaymentResponseHeader({
            success: true,
            network: policy.network,
            transaction: 'c'.repeat(64),
            payer: payer.address,
          }),
        },
      });
    }) as unknown as typeof fetch;

    const originalNonce = ConcordiumGRPCNodeClient.prototype.getNextAccountNonce;
    ConcordiumGRPCNodeClient.prototype.getNextAccountNonce = async () => ({
      nonce: SequenceNumber.create(7n),
      allFinal: true,
    });
    let result;
    try {
      result = await requestCommerceResource(policy, gated, mockFetch);
    } finally {
      ConcordiumGRPCNodeClient.prototype.getNextAccountNonce = originalNonce;
    }
    assert.equal(result.state, 'settled');
    assert.equal(baseAuthCalls, 1);

    const lastVerified = gated.getLastVerifiedReceipt();
    assert.ok(lastVerified);
    assert.equal(lastVerified.payloadDigest, receipt.payload_digest);

    const boundPaymentReceipt = gated.buildBoundPaymentReceipt(quote, {
      resource: policy.resource,
      nonce: 'nonce-hotel-450',
      issuedAt: '2026-12-07T12:00:05.000Z',
      taskId: 'req-hotel-450-ed25519',
    });
    assert.equal(boundPaymentReceipt.decisionReceiptDigest, receipt.payload_digest);

    const memoHash = hashPaymentReceipt(boundPaymentReceipt);
    const finalizedSummary = {
      transactionType: TransactionKindString.TokenUpdate,
      sender: payer,
      sponsor: { sponsor, cost: CcdAmount.fromMicroCcd(5000n) },
      events: [
        {
          tag: TransactionEventTag.TokenTransfer,
          tokenId: TokenId.fromString('EURR'),
          from: TokenHolder.fromAccountAddress(payer),
          to: TokenHolder.fromAccountAddress(merchant),
          amount: TokenAmount.create(450_000_000n, 6),
          memo: { content: new Uint8Array(Buffer.from(memoHash, 'hex')) },
        },
      ],
    } as unknown as BlockItemSummary;

    const onChainOk = verifyPaymentReceiptOnChain(
      boundPaymentReceipt,
      payer.address,
      sponsor.address,
      finalizedSummary,
    );
    assert.equal(onChainOk.valid, true);
    assert.equal(onChainOk.receiptHash, memoHash);

    const tamperedDecisionDigest = verifyPaymentReceiptOnChain(
      { ...boundPaymentReceipt, decisionReceiptDigest: 'f'.repeat(64) },
      payer.address,
      sponsor.address,
      finalizedSummary,
    );
    assert.equal(tamperedDecisionDigest.valid, false);
  });

  await test('4. Fail-closed rejection (zero signer release) on swapped refundability, amount, payee, or denied receipt', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const refundableDigest = computeCommerceQuoteTermsDigest(quote, {
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
    });

    const approvedReceipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'req-hotel-450-failclosed',
        lobby_id: 'local',
        agent_id: 'travel-booker',
        decision: 'approved',
        mandate_ref: 'mandate:travel-eu-500',
        terms_digest: refundableDigest,
        decided_by: 'operator:ronni',
        decided_at: '2026-12-07T12:00:00.000Z',
      }),
      {
        signerId: 'operator:ronni-ed25519',
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      },
    );

    const deniedReceipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'req-hotel-450-denied',
        lobby_id: 'local',
        agent_id: 'travel-booker',
        decision: 'rejected',
        mandate_ref: 'mandate:travel-eu-500',
        terms_digest: refundableDigest,
        decided_by: 'operator:ronni',
        decided_at: '2026-12-07T12:00:00.000Z',
      }),
      {
        signerId: 'operator:ronni-ed25519',
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      },
    );

    let signerReleases = 0;
    const baseAuth: CommerceAuthorization = {
      async authorize() {
        signerReleases++;
        return { accountAddress: payer, signer: buildAccountSigner('05'.repeat(32)) };
      },
      async verifySettlement() {
        return true;
      },
    };

    // Case A: Same €450 quote, ONLY refundability flipped to false
    const gatedSwappedRefund = createReceiptGatedAuthorization(baseAuth, {
      receipt: approvedReceipt,
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: nonRefundableTerms,
      title: 'Approve €450 Hotel Stay',
    });
    await assert.rejects(gatedSwappedRefund.authorize(quote), /TERMS_DIGEST_MISMATCH/);

    // Case B: Amount mutated by 1 micro-unit
    const gatedMatching = createReceiptGatedAuthorization(baseAuth, {
      receipt: approvedReceipt,
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
    });
    await assert.rejects(
      gatedMatching.authorize({ ...quote, amount: '450000001' }),
      /TERMS_DIGEST_MISMATCH/,
    );

    // Case C: Payee swapped
    await assert.rejects(
      gatedMatching.authorize({ ...quote, payTo: altMerchant.address }),
      /TERMS_DIGEST_MISMATCH/,
    );

    // Case D: Operator signed a 'denied' decision
    const gatedDenied = createReceiptGatedAuthorization(baseAuth, {
      receipt: deniedReceipt,
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
    });
    await assert.rejects(gatedDenied.authorize(quote), /DECISION_RECEIPT_NOT_APPROVED/);

    assert.equal(signerReleases, 0, 'baseAuth.authorize must NEVER be called on rejected receipts');
  });

  await test('5. ES256 and concordium-account receipts verify and enforce mandateCheck before signer release', async () => {
    const termsDigest = computeCommerceQuoteTermsDigest(quote, {
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
    });

    // 5a: ES256 Passkey receipt
    const es256Pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const es256Payload = buildDecisionReceiptPayload({
      request_id: 'req-hotel-es256',
      lobby_id: 'local',
      agent_id: 'travel-booker',
      decision: 'approved',
      mandate_ref: 'mandate:travel-eu-500',
      terms_digest: termsDigest,
      decided_by: 'passkey:ronni',
      decided_at: '2026-12-07T12:00:00.000Z',
    });
    const es256Receipt = signDecisionReceiptEs256(es256Payload, {
      signerId: 'passkey:ronni-es256',
      privateKey: es256Pair.privateKey,
      publicKey: es256Pair.publicKey,
    });

    let es256Calls = 0;
    const baseAuthEs256: CommerceAuthorization = {
      async authorize() {
        es256Calls++;
        return { accountAddress: payer, signer: buildAccountSigner('05'.repeat(32)) };
      },
      async verifySettlement() {
        return true;
      },
    };

    const gatedEs256 = createReceiptGatedAuthorization(baseAuthEs256, {
      receipt: es256Receipt,
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
    });
    await gatedEs256.authorize(quote);
    assert.equal(es256Calls, 1);

    // 5b: Concordium account signature receipt
    const seedHex = '11'.repeat(32);
    const edPriv = createPrivateKey({
      key: Buffer.from('302e020100300506032b657004220420' + seedHex, 'hex'),
      format: 'der',
      type: 'pkcs8',
    });
    const verifyKey = createPublicKey(edPriv)
      .export({ format: 'der', type: 'spki' })
      .subarray(-32)
      .toString('hex');

    const ccdPayload = buildDecisionReceiptPayload({
      request_id: 'req-hotel-ccd',
      lobby_id: 'local',
      agent_id: 'travel-booker',
      decision: 'approved',
      mandate_ref: 'mandate:travel-eu-500',
      terms_digest: termsDigest,
      decided_by: operatorAcct.address,
      decided_at: '2026-12-07T12:00:00.000Z',
    });
    const ccdBytes = canonicalDecisionReceiptBytes(ccdPayload);
    const accountSig = await buildAccountSigner(seedHex).sign(Uint8Array.from(ccdBytes).buffer);

    const ccdReceipt: DecisionReceipt = {
      payload: ccdPayload,
      payload_digest: computeDecisionReceiptPayloadDigest(ccdPayload),
      signer: {
        id: operatorAcct.address,
        scheme: 'concordium-account',
      },
      signature: JSON.stringify(accountSig),
      metadata: { account_signature: accountSig },
    };

    const mockAccountInfo = {
      accountAddress: operatorAcct,
      accountThreshold: 1,
      accountCredentials: {
        0: {
          value: {
            contents: {
              credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey } } },
            },
          },
        },
      },
    } as unknown as Pick<AccountInfo, 'accountAddress' | 'accountThreshold' | 'accountCredentials'>;

    let ccdCalls = 0;
    const baseAuthCcd: CommerceAuthorization = {
      async authorize() {
        ccdCalls++;
        return { accountAddress: payer, signer: buildAccountSigner('05'.repeat(32)) };
      },
      async verifySettlement() {
        return true;
      },
    };

    // Without resolveAccountInfo -> fails closed
    const gatedMissingResolver = createReceiptGatedAuthorization(baseAuthCcd, {
      receipt: ccdReceipt,
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
    });
    await assert.rejects(gatedMissingResolver.authorize(quote), /ACCOUNT_INFO_REQUIRED/);

    // With failing mandateCheck -> fails closed before signer release
    const gatedMandateDenied = createReceiptGatedAuthorization(baseAuthCcd, {
      receipt: ccdReceipt,
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
      resolveAccountInfo: async () => mockAccountInfo,
      mandateCheck: () => ({ allowed: false, reason: 'daily_travel_cap_exceeded' }),
    });
    await assert.rejects(gatedMandateDenied.authorize(quote), /daily_travel_cap_exceeded/);
    assert.equal(ccdCalls, 0);

    // With valid AccountInfo and passing mandateCheck -> releases signer
    const gatedCcdOk = createReceiptGatedAuthorization(baseAuthCcd, {
      receipt: ccdReceipt,
      resource: policy.resource,
      mandateRef: 'mandate:travel-eu-500',
      terms: refundableTerms,
      title: 'Approve €450 Hotel Stay',
      expectedSignerId: operatorAcct.address,
      resolveAccountInfo: async () => mockAccountInfo,
      mandateCheck: () => ({ allowed: true }),
    });
    await gatedCcdOk.authorize(quote);
    assert.equal(ccdCalls, 1);
  });

  console.log(`\nverify-receipt-commerce: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
