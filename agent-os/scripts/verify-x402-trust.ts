// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  AccountAddress,
  CcdAmount,
  TransactionEventTag,
  TransactionKindString,
  type BlockItemSummary,
} from '@concordium/web-sdk';
import { Cbor, TokenAmount, TokenHolder, TokenId, type TokenInfo } from '@concordium/web-sdk/plt';
import { HEADER, verifier } from '@proof.com/x401-node';
import { CONCORDIUM_TESTNET_CAIP2 } from '@x402/concordium';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import {
  buildSpendStatement,
  createCounterpartyPolicyHook,
  createFacilitatorHttpHandler,
  createSelfHostedFacilitator,
  hashPaymentReceipt,
  inspectX402Endpoint,
  verifyPaymentReceiptOnChain,
  type PaymentReceipt,
} from '@agent-os-protocol/concordium-commerce';

const acct = (fill: number) => AccountAddress.fromBuffer(Buffer.alloc(32, fill));

function makeTokenInfo(tokenId: string, state: Record<string, unknown>, decimals = 6): TokenInfo {
  return {
    id: TokenId.fromString(tokenId),
    state: {
      moduleRef: {} as TokenInfo['state']['moduleRef'],
      decimals,
      totalSupply: TokenAmount.create(1_000_000_000n, decimals),
      moduleState: Cbor.encode(state),
    },
  };
}

export async function verifyX402TrustSuite(): Promise<void> {
  const sponsor = acct(30);
  const sellerValid = acct(31);
  const sellerExpired = acct(32);
  const payer = acct(33);
  const payerAlias = AccountAddress.getAlias(payer, 3);

  const mockNode = {
    async getTokenInfo(id: TokenId.Type) {
      if (id.toString() === 'EURR') {
        return makeTokenInfo('EURR', { name: 'StablR Euro', allowList: true, paused: false }, 6);
      }
      if (id.toString() === 'PAUSED') {
        return makeTokenInfo('PAUSED', { name: 'Paused Coin', paused: true }, 6);
      }
      throw new Error('not found');
    },
    async getAccountInfo(address: AccountAddress.Type) {
      const isExpired = AccountAddress.equals(address, sellerExpired);
      return {
        accountCredentials: {
          0: {
            value: {
              contents: {
                ipIdentity: 2,
                policy: { validTo: isExpired ? '202001' : '209912' },
              },
            },
          },
        },
        accountTokens: AccountAddress.equals(address, sellerValid)
          ? [
              {
                id: TokenId.fromString('EURR'),
                state: {
                  balance: TokenAmount.create(100_000n, 6),
                  moduleState: Cbor.encode({ allowList: true, denyList: false }),
                },
              },
            ]
          : [],
      } as unknown as Awaited<ReturnType<import('@concordium/web-sdk').ConcordiumGRPCClient['getAccountInfo']>>;
    },
  };

  // 1. Memo-hash receipt determinism & on-chain verification
  const receipt: PaymentReceipt = {
    version: 1,
    resource: 'https://merchant.example/api/task/42',
    payTo: sellerValid.address,
    asset: 'EURR',
    amount: '25000',
    network: CONCORDIUM_TESTNET_CAIP2,
    taskId: 'task-42',
    issuedAt: '2026-12-04T12:00:00.000Z',
    nonce: 'nonce-abc-123',
  };
  const receiptHash = hashPaymentReceipt(receipt);
  assert.match(receiptHash, /^[0-9a-f]{64}$/);
  assert.equal(
    receiptHash,
    hashPaymentReceipt({ ...receipt }),
    'receipt hash must be deterministic',
  );

  const pltReceiptSummary = {
    transactionType: TransactionKindString.TokenUpdate,
    sender: payer,
    sponsor: { sponsor, cost: CcdAmount.fromMicroCcd(5000n) },
    events: [
      {
        tag: TransactionEventTag.TokenTransfer,
        tokenId: TokenId.fromString('EURR'),
        from: TokenHolder.fromAccountAddress(payer),
        to: TokenHolder.fromAccountAddress(sellerValid),
        amount: TokenAmount.create(25_000n, 6),
        memo: { content: new Uint8Array(Buffer.from(receiptHash, 'hex')) },
      },
    ],
  } as unknown as BlockItemSummary;

  const okReceipt = verifyPaymentReceiptOnChain(receipt, payer.address, sponsor.address, pltReceiptSummary);
  assert.equal(okReceipt.valid, true);
  assert.equal(okReceipt.receiptHash, receiptHash);

  const tamperedReceipt = verifyPaymentReceiptOnChain(
    { ...receipt, amount: '25001' },
    payer.address,
    sponsor.address,
    pltReceiptSummary,
  );
  assert.equal(tamperedReceipt.valid, false);

  // 2. Chain-derived spend statement aggregation (including alias grouping + payee identity)
  const statement = await buildSpendStatement(
    payer.address,
    [
      {
        timestamp: '2026-12-04T10:00:00.000Z',
        txHash: '1'.repeat(64),
        network: CONCORDIUM_TESTNET_CAIP2,
        asset: 'CCD',
        amount: '1000000',
        payer: payer.address,
        payTo: sellerValid.address,
      },
      {
        timestamp: '2026-12-04T11:00:00.000Z',
        txHash: '2'.repeat(64),
        network: CONCORDIUM_TESTNET_CAIP2,
        asset: 'EURR',
        amount: '25000',
        payer: payerAlias.address,
        payTo: sellerValid.address,
      },
      {
        timestamp: '2026-12-04T12:00:00.000Z',
        txHash: '3'.repeat(64),
        network: CONCORDIUM_TESTNET_CAIP2,
        asset: 'CCD',
        amount: '999999',
        payer: sellerExpired.address, // different payer — must be excluded
        payTo: sellerValid.address,
      },
    ],
    {
      resolvePayeeIdentity: async (payTo) => ({ status: 'verified-agent', payTo, agentDid: 'did:ccd:testnet:agent-1' }),
    },
  );
  assert.equal(statement.paymentCount, 2);
  assert.equal(statement.totalsByAsset.CCD, '1000000');
  assert.equal(statement.totalsByAsset.EURR, '25000');
  assert.equal(statement.payees.length, 1);
  assert.equal(statement.payees[0].identity?.status, 'verified-agent');

  // 3. Counterparty policy hook (seller verified-agent + seller /.well-known/concordium-proof.json + buyerProof)
  const mockWellKnownFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u.endsWith('/.well-known/concordium-proof.json')) {
      return new Response(
        JSON.stringify({
          version: 1,
          payTo: sellerValid.address,
          origin: 'https://seller.example',
          predicates: ['adult', 'eu'],
          presentation: { type: 'VerifiablePresentation', mock: true },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const makePolicyFacilitator = (sellerPolicy: 'report' | 'identity' | 'verified-agent' | 'proof') =>
    createSelfHostedFacilitator(
      {
        network: CONCORDIUM_TESTNET_CAIP2,
        sponsorAddress: sponsor.address,
        allowedAssets: ['CCD', 'EURR'],
        policyHook: createCounterpartyPolicyHook({
          sellerPolicy,
          node: mockNode,
          fetchFn: mockWellKnownFetch,
          resolveAgentRegistration: async (payTo) =>
            payTo === sellerValid.address
              ? { active: true, did: 'did:ccd:testnet:seller-1', walletAddress: sellerValid.address }
              : null,
          verifySellerZkProof: async (p) => ({ valid: p.predicates.includes('eu'), predicates: p.predicates }),
          verifyBuyerZkProof: async (p, reqPreds) => ({
            valid: reqPreds.every((pred) => p.predicates.includes(pred)),
            predicates: p.predicates,
          }),
        }),
      },
      {
        node: mockNode,
        scheme: {
          getExtra: () => ({ feePayer: sponsor.address }),
          getSigners: () => [sponsor.address],
          async verify() {
            return { isValid: true, payer: payer.address };
          },
          async settle(_p, req) {
            return { success: true, network: req.network, payer: payer.address, transaction: 'f'.repeat(64) };
          },
        },
      },
    );

  const reqWithBuyerProof: PaymentRequirements = {
    scheme: 'exact',
    network: CONCORDIUM_TESTNET_CAIP2,
    asset: 'CCD',
    amount: '10000',
    payTo: sellerValid.address,
    maxTimeoutSeconds: 60,
    extra: { feePayer: sponsor.address, buyerProof: ['adult', 'eu'] },
  };
  const basePayload = (withBuyerProof?: { payer: string; predicates: string[] }): PaymentPayload => ({
    x402Version: 2,
    resource: { url: 'https://seller.example/paid' },
    accepted: reqWithBuyerProof,
    payload: {
      signedTransaction: {
        version: 1,
        header: {
          sender: payer.address,
          nonce: 1,
          expiry: Math.floor(Date.now() / 1000) + 60,
          numSignatures: 1,
          sponsor: { address: sponsor.address, numSignatures: 1 },
        },
        payload: { type: 'transfer', toAddress: sellerValid.address, amount: '10000' },
        signatures: { sender: {}, sponsor: {} },
      },
    },
    ...(withBuyerProof
      ? {
          extensions: {
            'concordium-buyer-proof': {
              payer: withBuyerProof.payer,
              predicates: withBuyerProof.predicates,
              presentation: { mock: true },
            },
          },
        }
      : {}),
  });

  // Seller expired blocked under 'identity'
  const idFac = makePolicyFacilitator('identity');
  const expiredReq: PaymentRequirements = {
    ...reqWithBuyerProof,
    payTo: sellerExpired.address,
    extra: { feePayer: sponsor.address },
  };
  assert.equal((await idFac.verify(basePayload(), expiredReq)).invalidReason, 'seller_credential_expired');

  // Seller verified-agent + buyerProof enforcement
  const agentFac = makePolicyFacilitator('verified-agent');
  assert.equal((await agentFac.verify(basePayload(), reqWithBuyerProof)).invalidReason, 'buyer_proof_required');
  assert.equal(
    (await agentFac.verify(basePayload({ payer: payer.address, predicates: ['adult'] }), reqWithBuyerProof)).invalidReason,
    'buyer_proof_invalid',
  );
  const validBuyerCheck = await agentFac.verify(
    basePayload({ payer: payer.address, predicates: ['adult', 'eu'] }),
    reqWithBuyerProof,
  );
  assert.equal(validBuyerCheck.isValid, true);
  assert.equal((validBuyerCheck.extensions?.['concordium-identity'] as { status: string }).status, 'verified-agent');
  assert.equal((validBuyerCheck.extensions?.['concordium-buyer-proof'] as { verified: boolean }).verified, true);

  // Seller proof mode checks /.well-known/concordium-proof.json
  const proofFac = makePolicyFacilitator('proof');
  const proofOk = await proofFac.verify(
    basePayload({ payer: payer.address, predicates: ['adult', 'eu'] }),
    reqWithBuyerProof,
  );
  assert.equal(proofOk.isValid, true);

  // 4. Facilitator HTTP routes GET /statement & POST /receipt + inspectX402Endpoint preflight
  const reportFac = makePolicyFacilitator('report');
  const facHandler = createFacilitatorHttpHandler(reportFac, {
    resolvePayeeIdentity: async (payTo) => ({ status: 'identity-backed', payTo }),
    fetchTransactionSummary: async (txHash) => (txHash === 'f'.repeat(64) ? pltReceiptSummary : undefined),
  });
  const facServer = createServer((req, res) => void facHandler(req, res));
  facServer.listen(0, '127.0.0.1');
  await once(facServer, 'listening');
  const facAddr = facServer.address();
  assert.ok(facAddr && typeof facAddr !== 'string');
  const facBase = `http://127.0.0.1:${facAddr.port}`;

  try {
    // Settle one tx so /statement has data
    const plainReq: PaymentRequirements = {
      ...reqWithBuyerProof,
      extra: { feePayer: sponsor.address },
    };
    const settled = await (
      await fetch(`${facBase}/settle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x402Version: 2, paymentPayload: basePayload(), paymentRequirements: plainReq }),
      })
    ).json();
    assert.equal(settled.success, true);

    const stmtRes = await (await fetch(`${facBase}/statement?account=${payerAlias.address}`)).json();
    assert.equal(stmtRes.paymentCount, 1);
    assert.equal(stmtRes.totalsByAsset.CCD, '10000');
    assert.equal(stmtRes.payees[0].identity.status, 'identity-backed');

    const receiptVerifyRes = await (
      await fetch(`${facBase}/receipt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ receipt, payer: payer.address, tx: 'f'.repeat(64) }),
      })
    ).json();
    assert.equal(receiptVerifyRes.valid, true);
    assert.equal(receiptVerifyRes.receiptHash, receiptHash);

    // 5. inspectX402Endpoint preflight (good EURR quote, paused PLT quote, and x401 gate)
    const resourceUrl = 'https://seller.example/paid-eurr';
    const goodQuote: PaymentRequirements = {
      scheme: 'exact',
      network: CONCORDIUM_TESTNET_CAIP2,
      asset: 'EURR',
      amount: '25000',
      payTo: sellerValid.address,
      maxTimeoutSeconds: 60,
      extra: { feePayer: sponsor.address, buyerProof: ['adult'] },
    };
    const preflightOk = await inspectX402Endpoint(resourceUrl, {
      facilitatorUrl: facBase,
      allowLoopbackHttp: true,
      node: mockNode,
      resolveAgentRegistration: async () => ({ active: true, did: 'did:ccd:testnet:seller-1', walletAddress: sellerValid.address }),
      fetchFn: async (input, init) => {
        const u = String(input);
        if (u.startsWith(facBase)) return fetch(input, init);
        return new Response(null, {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
              x402Version: 2,
              resource: { url: resourceUrl },
              accepts: [goodQuote],
            }),
          },
        });
      },
    });
    assert.equal(preflightOk.safeToPay, true);
    assert.equal(preflightOk.quotes[0].facilitatorVerified, true);
    assert.equal(preflightOk.quotes[0].pltEligibility?.eligible, true);
    assert.equal(preflightOk.quotes[0].sellerIdentity?.status, 'verified-agent');
    assert.deepEqual(preflightOk.quotes[0].buyerProofRequired, ['adult']);

    // Paused PLT token makes preflight unsafe to pay
    const pausedQuote: PaymentRequirements = { ...goodQuote, asset: 'PAUSED' };
    const preflightPaused = await inspectX402Endpoint(resourceUrl, {
      node: mockNode,
      fetchFn: async () =>
        new Response(null, {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
              x402Version: 2,
              resource: { url: resourceUrl },
              accepts: [pausedQuote],
            }),
          },
        }),
    });
    assert.equal(preflightPaused.safeToPay, false);
    assert.ok(preflightPaused.quotes[0].issues.some((i) => i.includes('token_paused')));

    // x401 detection
    const challenge = verifier.buildPayload({
      credentialRequirements: {
        digital: {
          requests: [
            {
              protocol: 'openid4vp-v1-unsigned',
              data: { response_type: 'vp_token', response_mode: 'dc_api', nonce: 'n1', dcql_query: { credentials: [{ id: 'a', format: 'dc+sd-jwt' }] } },
            },
          ],
        },
      },
    });
    const preflightX401 = await inspectX402Endpoint(resourceUrl, {
      fetchFn: async () =>
        new Response(null, {
          status: 401,
          headers: { [HEADER.PROOF_REQUEST]: verifier.encodePayload(challenge) },
        }),
    });
    assert.equal(preflightX401.x401Required, true);
    assert.equal(preflightX401.safeToPay, false);
  } finally {
    facServer.close();
    await once(facServer, 'close');
  }
}
