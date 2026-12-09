// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AccountAddress,
  CcdAmount,
  TransactionEventTag,
  TransactionKindString,
  type BlockItemSummary,
} from '@concordium/web-sdk';
import { Cbor, CborMemo, TokenAmount, TokenHolder, TokenId, type TokenInfo } from '@concordium/web-sdk/plt';
import { CONCORDIUM_TESTNET_CAIP2 } from '@x402/concordium';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import {
  checkPayToTokens,
  checkPltAccountEligibility,
  createFacilitatorHttpHandler,
  createSelfHostedFacilitator,
  verifyFinalizedTransferSummary,
  type PltNodeReader,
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

export async function verifyFacilitatorAndPlt(): Promise<void> {
  const sponsor = acct(10);
  const seller = acct(11);
  const sellerAlias = AccountAddress.getAlias(seller, 2);
  const outsiderSeller = acct(12);
  const payer = acct(13);
  const deniedAccount = acct(14);

  // 1. PLT token inspection & eligibility checks
  const tokenMap = new Map<string, TokenInfo>([
    ['EURR', makeTokenInfo('EURR', { name: 'StablR Euro', allowList: true, denyList: true, paused: false }, 6)],
    ['PAUSED', makeTokenInfo('PAUSED', { name: 'Paused Token', paused: true }, 6)],
  ]);

  const accountTokensMap = new Map<string, Array<{ id: TokenId.Type; state: { balance: TokenAmount.Type; moduleState?: Cbor.Type } }>>([
    [
      seller.address,
      [
        {
          id: TokenId.fromString('EURR'),
          state: {
            balance: TokenAmount.create(500_000n, 6),
            moduleState: Cbor.encode({ allowList: true, denyList: false }),
          },
        },
      ],
    ],
    [
      payer.address,
      [
        {
          id: TokenId.fromString('EURR'),
          state: {
            balance: TokenAmount.create(250_000n, 6),
            moduleState: Cbor.encode({ allowList: true, denyList: false }),
          },
        },
      ],
    ],
    [
      deniedAccount.address,
      [
        {
          id: TokenId.fromString('EURR'),
          state: {
            balance: TokenAmount.create(100_000n, 6),
            moduleState: Cbor.encode({ allowList: true, denyList: true }),
          },
        },
      ],
    ],
  ]);

  const mockNode: PltNodeReader = {
    async getTokenInfo(id) {
      const info = tokenMap.get(id.toString());
      if (!info) throw new Error('Token not found');
      return info;
    },
    async getAccountInfo(address) {
      return { accountTokens: accountTokensMap.get(address.address) ?? [] };
    },
    async *getTokenList() {
      for (const key of tokenMap.keys()) {
        yield TokenId.fromString(key);
      }
    },
  };

  assert.equal((await checkPltAccountEligibility(mockNode, 'EURR', seller.address)).eligible, true);
  assert.equal((await checkPltAccountEligibility(mockNode, 'EURR', deniedAccount.address)).reason, 'account_denied');
  assert.equal((await checkPltAccountEligibility(mockNode, 'EURR', outsiderSeller.address)).reason, 'account_not_allowed');
  assert.equal((await checkPltAccountEligibility(mockNode, 'PAUSED', seller.address)).reason, 'token_paused');
  assert.equal((await checkPltAccountEligibility(mockNode, 'UNKNOWN', seller.address)).reason, 'token_not_found');

  const payToMatrix = await checkPayToTokens(mockNode, seller.address);
  assert.equal(payToMatrix.length, 2);
  assert.equal(payToMatrix.find((r) => r.tokenId === 'EURR')?.eligible, true);
  assert.equal(payToMatrix.find((r) => r.tokenId === 'PAUSED')?.reason, 'token_paused');

  // 2. Finalized summary verification for CCD Transfer, TransferWithMemo, and PLT TokenUpdate
  const ccdSummary = {
    transactionType: TransactionKindString.Transfer,
    sender: payer,
    transfer: { to: seller, amount: CcdAmount.fromMicroCcd(1_000_000n) },
    sponsor: { sponsor, cost: CcdAmount.fromMicroCcd(5000n) },
  } as unknown as BlockItemSummary;
  assert.equal(
    verifyFinalizedTransferSummary(ccdSummary, {
      payer: payer.address,
      recipient: seller.address,
      sponsor: sponsor.address,
      asset: 'CCD',
      amount: '1000000',
    }),
    true,
  );
  assert.equal(
    verifyFinalizedTransferSummary(ccdSummary, {
      payer: payer.address,
      recipient: seller.address,
      sponsor: sponsor.address,
      asset: 'CCD',
      amount: '1000000',
      memoHex: 'deadbeef',
    }),
    false,
  );

  const memoHex = 'a1b2c3d4e5f6';
  const ccdMemoSummary = {
    transactionType: TransactionKindString.TransferWithMemo,
    sender: payer,
    transfer: { to: seller, amount: CcdAmount.fromMicroCcd(1_000_000n) },
    memo: { memo: Buffer.from(memoHex, 'hex') },
    sponsor: { sponsor, cost: CcdAmount.fromMicroCcd(6000n) },
  } as unknown as BlockItemSummary;
  assert.equal(
    verifyFinalizedTransferSummary(ccdMemoSummary, {
      payer: payer.address,
      recipient: seller.address,
      sponsor: sponsor.address,
      asset: 'CCD',
      amount: '1000000',
      memoHex,
    }),
    true,
  );

  const pltSummary = {
    transactionType: TransactionKindString.TokenUpdate,
    sender: payer,
    sponsor: { sponsor, cost: CcdAmount.fromMicroCcd(8000n) },
    events: [
      {
        tag: TransactionEventTag.TokenTransfer,
        tokenId: TokenId.fromString('EURR'),
        from: TokenHolder.fromAccountAddress(payer),
        to: TokenHolder.fromAccountAddress(seller),
        amount: TokenAmount.create(50_000n, 6),
        memo: { content: new Uint8Array(Buffer.from(memoHex, 'hex')) } as CborMemo.Type,
      },
    ],
  } as unknown as BlockItemSummary;
  assert.equal(
    verifyFinalizedTransferSummary(pltSummary, {
      payer: payer.address,
      recipient: seller.address,
      sponsor: sponsor.address,
      asset: 'EURR',
      amount: '50000',
      memoHex,
    }),
    true,
  );
  assert.equal(
    verifyFinalizedTransferSummary(pltSummary, {
      payer: payer.address,
      recipient: seller.address,
      sponsor: sponsor.address,
      asset: 'EURR',
      amount: '50001',
    }),
    false,
  );

  // 3. Self-hosted facilitator guardrails, quotas, PLT pre-checks, policyHook & HTTP server
  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-facilitator-'));
  const stateFile = join(tmpDir, 'facilitator-state.json');
  let settleCalls = 0;
  let blockViaPolicy = false;
  let mockPayer = payer.address;

  const facilitator = createSelfHostedFacilitator(
    {
      network: CONCORDIUM_TESTNET_CAIP2,
      sponsorAddress: sponsor.address,
      allowedAssets: ['CCD', 'EURR', 'PAUSED'],
      allowedSellers: [seller.address],
      dailyLimit: 2,
      perSellerDailyLimit: 2,
      maxMemoBytes: 32,
      stateFile,
      async policyHook({ payer: p }) {
        if (blockViaPolicy) return { ok: false, reason: 'policy_denied_test' };
        return { ok: true, extensions: { 'agent-os-policy': { checkedPayer: p } } };
      },
    },
    {
      node: mockNode,
      scheme: {
        getExtra: () => ({ feePayer: sponsor.address }),
        getSigners: () => [sponsor.address],
        async verify() {
          return { isValid: true, payer: mockPayer };
        },
        async settle(_payload, req) {
          settleCalls++;
          return {
            success: true,
            network: req.network,
            payer: mockPayer,
            transaction: String(settleCalls).padStart(64, 'a'),
          };
        },
      },
    },
  );

  const reqBase = (overrides: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
    scheme: 'exact',
    network: CONCORDIUM_TESTNET_CAIP2,
    asset: 'EURR',
    amount: '50000',
    payTo: seller.address,
    maxTimeoutSeconds: 60,
    extra: { feePayer: sponsor.address },
    ...overrides,
  });

  const payloadBase = (
    req: PaymentRequirements,
    txPayload: Record<string, unknown> = { type: 'tokenUpdate', tokenId: 'EURR', operations: '0102' },
  ): PaymentPayload => ({
    x402Version: 2,
    resource: { url: 'https://merchant.example/paid' },
    accepted: req,
    payload: {
      signedTransaction: {
        version: 1,
        header: {
          sender: mockPayer,
          nonce: 1,
          expiry: Math.floor(Date.now() / 1000) + 60,
          numSignatures: 1,
          sponsor: { address: sponsor.address, numSignatures: 1 },
        },
        payload: txPayload,
        signatures: { sender: {}, sponsor: {} },
      },
    },
  });

  // Reject disallowed asset
  const badAssetReq = reqBase({ asset: 'USDR' });
  assert.equal((await facilitator.verify(payloadBase(badAssetReq), badAssetReq)).invalidReason, 'unsupported_asset');

  // Reject disallowed seller
  const badSellerReq = reqBase({ payTo: outsiderSeller.address });
  assert.equal((await facilitator.verify(payloadBase(badSellerReq), badSellerReq)).invalidReason, 'seller_not_allowed');

  // Reject oversized memo (energy cap guardrail)
  const ccdReq = reqBase({ asset: 'CCD' });
  const bigMemoPayload = payloadBase(ccdReq, {
    type: 'transferWithMemo',
    toAddress: seller.address,
    amount: '50000',
    memo: 'aa'.repeat(40),
  });
  assert.equal((await facilitator.verify(bigMemoPayload, ccdReq)).invalidReason, 'memo_exceeds_energy_cap');

  // Reject paused PLT before touching settle
  const pausedReq = reqBase({ asset: 'PAUSED' });
  assert.equal((await facilitator.verify(payloadBase(pausedReq), pausedReq)).invalidReason, 'payto_token_paused');

  // Reject denied PLT payer before touching settle
  mockPayer = deniedAccount.address;
  const eurrReq = reqBase();
  assert.equal((await facilitator.verify(payloadBase(eurrReq), eurrReq)).invalidReason, 'payer_account_denied');
  mockPayer = payer.address;

  // Policy hook rejection
  blockViaPolicy = true;
  assert.equal((await facilitator.verify(payloadBase(eurrReq), eurrReq)).invalidReason, 'policy_denied_test');
  blockViaPolicy = false;

  // HTTP server integration (auth + /health + /supported + /payto + /verify + /settle + daily limit)
  const token = 's'.repeat(32);
  const handler = createFacilitatorHttpHandler(facilitator, { bearerToken: token });
  const server = createServer((req, res) => void handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.status, 'ok');
    assert.deepEqual(health.allowedAssets, ['CCD', 'EURR', 'PAUSED']);

    const supported = await (await fetch(`${base}/supported`)).json();
    assert.equal(supported.kinds[0].extra.feePayer, sponsor.address);
    assert.deepEqual(supported.kinds[0].extra.assets, ['CCD', 'EURR', 'PAUSED']);

    const paytoRes = await (await fetch(`${base}/payto?payTo=${seller.address}`)).json();
    assert.equal(paytoRes.tokens.find((t: { tokenId: string }) => t.tokenId === 'EURR').eligible, true);
    assert.equal(paytoRes.tokens.find((t: { tokenId: string }) => t.tokenId === 'PAUSED').eligible, false);

    // Unauthenticated POST rejected
    const unauth = await fetch(`${base}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payloadBase(eurrReq), paymentRequirements: eurrReq }),
    });
    assert.equal(unauth.status, 401);
    await unauth.body?.cancel();

    // Authenticated POST /verify + /settle succeeds (and includes policy extensions)
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const settle1 = await (
      await fetch(`${base}/settle`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ x402Version: 2, paymentPayload: payloadBase(eurrReq), paymentRequirements: eurrReq }),
      })
    ).json();
    assert.equal(settle1.success, true);
    assert.equal(settle1.extensions['agent-os-policy'].checkedPayer, payer.address);

    // Alias seller settles cleanly as #2
    const aliasCcdReq = reqBase({ asset: 'CCD', payTo: sellerAlias.address });
    const settle2 = await (
      await fetch(`${base}/settle`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          x402Version: 2,
          paymentPayload: payloadBase(aliasCcdReq, { type: 'transfer', toAddress: sellerAlias.address, amount: '50000' }),
          paymentRequirements: aliasCcdReq,
        }),
      })
    ).json();
    assert.equal(settle2.success, true);
    assert.equal(settleCalls, 2);

    // #3 hits daily limit
    const settle3 = await (
      await fetch(`${base}/settle`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ x402Version: 2, paymentPayload: payloadBase(eurrReq), paymentRequirements: eurrReq }),
      })
    ).json();
    assert.equal(settle3.success, false);
    assert.equal(settle3.errorReason, 'facilitator_daily_limit_reached');
    assert.equal(settleCalls, 2);

    const payments = await (await fetch(`${base}/payments`)).json();
    assert.equal(payments.payments.length, 2);
  } finally {
    server.close();
    await once(server, 'close');
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
