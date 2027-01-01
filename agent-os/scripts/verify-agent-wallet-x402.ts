// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Checks the x402 test service and tester list of /concordium-agent-wallet/ against a fake wallet proxy.
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NETWORKS, TESTERS_PATH, X402_PATH, amountFor, createAgentWalletX402, isTestAmount, newOrderId, readCoinbaseKey, usdcShops } from '../../apps/website/agent-wallet-x402.ts';

let clock = Date.UTC(2027, 0, 5, 12);
let offline = false;
let calls = 0;
const chain = new Map<string, any>();
let transfers: any[] = [];
const iso = (ms: number) => new Date(ms).toISOString();
const settlements: any[] = [];
const asked: string[] = [];
let settleAnswer: any;
const proxy = (async (input: any, init: any) => {
  if (String(input).endsWith('/settle')) {
    asked.push(String(input));
    settlements.push(JSON.parse(init.body));
    if (!settleAnswer) throw new Error('offline');
    return new Response(JSON.stringify(settleAnswer));
  }
  calls++;
  if (offline) throw new Error('offline');
  const path = new URL(String(input)).pathname;
  const tail = path.split('/').pop()!;
  const body = path.includes('submissionStatus') ? chain.get(tail) ?? { status: 'absent' }
    : path.includes('blockInfo') ? { blockSlotTime: tail } : { transactions: transfers };
  return new Response(JSON.stringify(body));
}) as typeof fetch;
const handle = createAgentWalletX402({ fetch: proxy, now: () => clock });
const server = createServer((req, res) => { if (!handle(req, res)) res.writeHead(418).end(); });
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const get = async (path: string, payment?: object | string, method = 'GET') => {
  const header = payment === undefined ? {} : { 'PAYMENT-SIGNATURE': typeof payment === 'string' ? payment : JSON.stringify(payment) };
  const res = await fetch(base + path, { headers: header as Record<string, string>, method });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
};
const unwrap = (value: string | null) => JSON.parse(Buffer.from(value!, 'base64').toString());
const { payTo } = NETWORKS.mainnet;
const payer = NETWORKS.testnet.payTo;
const pay = (hash: string, orderId: string, change: object = {}, at = clock) =>
  chain.set(hash, { status: 'finalized', outcome: 'success', to: payTo, sender: payer, amount: String(amountFor(orderId)), blockHashes: [iso(at)], ...change });
let passed = 0;
const check = async (name: string, run: () => Promise<void> | void) => { await run(); passed++; console.log(`✓ ${name}`); };

try {
  await check('a request without payment gets a 402 quote to the published account', async () => {
    const r = await get(X402_PATH);
    const [offer] = r.body.accepts;
    assert.equal(r.status, 402);
    assert.equal(offer.payTo, '34FABpiTky5AW1t2wk8CgkVDTZxmftSCMjpo8gjJizhuGG5JcJ');
    assert.equal(offer.network, 'ccd:9dd9ca4d19e9393877d2c44b70f89acb');
    assert.equal(offer.amount, String(amountFor(offer.extra.orderId)));
    assert.deepEqual(unwrap(r.headers.get('payment-required')).accepts, r.body.accepts);
  });
  await check('every quote is between 1.400001 and 1.409999 CCD and fits the wallet order field', () => {
    for (let i = 0; i < 5000; i++) {
      const id = newOrderId(clock);
      assert.ok(isTestAmount(amountFor(id)) && amountFor(id) >= 1_400_001 && amountFor(id) <= 1_409_999);
      assert.ok(/^[A-Za-z0-9._-]{1,64}$/.test(id));
    }
    assert.ok(!isTestAmount(1_400_000) && !isTestAmount(1_410_000));
  });
  const orderId = newOrderId(clock);
  const hash = 'ab'.repeat(32);
  await check('a transaction that is not final is asked for again, with the same quote', async () => {
    const r = await get(X402_PATH, { orderId, txHash: hash });
    assert.equal(r.status, 402);
    assert.equal(r.body.error, 'payment_not_final');
    assert.equal(r.body.accepts[0].extra.orderId, orderId);
    assert.equal(r.headers.get('retry-after'), '5');
  });
  pay(hash, orderId);
  await check('a finalized payment gets a receipt, as JSON, base64 and x402 v2 payload, also when repeated', async () => {
    const proof = { orderId, txHash: hash };
    for (const header of [proof, Buffer.from(JSON.stringify(proof)).toString('base64'), { x402Version: 2, payload: proof }, proof]) {
      const r = await get(X402_PATH, header);
      assert.equal(r.status, 200);
      assert.equal(r.body.payer, payer);
      assert.equal(unwrap(r.headers.get('payment-response')).transaction, hash);
    }
  });
  await check('another quote, recipient, amount, a rejected or an older transaction gets no receipt', async () => {
    const wrong = async (id: string, change: object, at?: number) => {
      pay('cd'.repeat(32), orderId, change, at);
      assert.equal((await get(X402_PATH, { orderId: id, txHash: 'cd'.repeat(32) })).status, 422);
    };
    let other = newOrderId(clock);
    while (amountFor(other) === amountFor(orderId)) other = newOrderId(clock);
    await wrong(other, {});
    await wrong(orderId, { to: payer });
    await wrong(orderId, { amount: '1' });
    await wrong(orderId, { outcome: 'reject' });
    await wrong(orderId, {}, clock - 3_600_000);
  });
  await check('malformed payment headers are refused without a chain lookup', async () => {
    const before = calls;
    for (const bad of ['', 'x', '{', '[]', 'null', { orderId }, { orderId, txHash: '../v0/global' }, { orderId: 'aw-zzzzzzzz-000000000000', txHash: hash }, { orderId: ['a'], txHash: hash }, 'A'.repeat(5000)]) {
      assert.equal((await get(X402_PATH, bad)).status, 400, String(bad));
    }
    assert.equal(calls, before);
  });
  await check('an unreachable chain says to repeat the request and not to pay again', async () => {
    offline = true;
    const r = await get(X402_PATH, { orderId, txHash: hash });
    offline = false;
    assert.equal(r.status, 503);
    assert.match(r.body.message, /Do not pay again/);
  });
  const row = (transferAmount: number, address = payer, change: object = {}) => ({
    blockTime: clock / 1000, transactionHash: hash, origin: { type: 'account', address },
    details: { type: 'transfer', outcome: 'success', transferDestination: payTo, transferAmount: String(transferAmount), ...change },
  });
  await check('the tester list holds only successful test payments and counts each account once', async () => {
    transfers = [row(1_400_123), row(1_409_999), row(1_402_000, 'x'.repeat(50)), row(500_000_000), row(1_400_000), row(1_405_000, payer, { outcome: 'reject' }),
      row(1_405_000, payer, { transferDestination: payer }), { ...row(1_405_000), origin: { type: 'self' } }];
    clock += 60_000;
    const r = await get(TESTERS_PATH);
    assert.equal(r.body.payments, 3);
    assert.equal(r.body.accounts, 2);
    assert.equal(r.body.latest[0].account, '3S9da…tPfBg');
  });
  await check('the list is cached and survives an unreachable chain', async () => {
    const before = calls;
    await get(TESTERS_PATH);
    assert.equal(calls, before);
    clock += 60_000;
    offline = true;
    assert.equal((await get(TESTERS_PATH)).body.payments, 3);
    offline = false;
  });
  await check('other methods, networks and paths are handled', async () => {
    assert.equal((await get(X402_PATH, undefined, 'POST')).status, 405);
    assert.equal((await get(`${X402_PATH}?network=stagenet`)).status, 400);
    assert.equal((await get(`${X402_PATH}?network=testnet`)).body.accepts[0].payTo, NETWORKS.testnet.payTo);
    assert.equal((await get(X402_PATH, undefined, 'HEAD')).status, 402);
    assert.equal((await fetch(base + '/concordium-agent-wallet/')).status, 418);
  });
  const USDC_OFFER = usdcShops()['base-sepolia']!.offer;
  const usdcPath = `${X402_PATH}?network=base-sepolia`;
  const from = `0x${'11'.repeat(20)}`;
  const signed = (change: (p: any) => void = () => {}) => {
    const p: any = { x402Version: 2, accepted: structuredClone(USDC_OFFER), payload: { signature: `0x${'22'.repeat(65)}`, authorization: { from, to: USDC_OFFER.payTo, value: USDC_OFFER.amount, validAfter: '0', validBefore: '1', nonce: `0x${'33'.repeat(32)}` } } };
    change(p);
    return Buffer.from(JSON.stringify(p)).toString('base64');
  };
  await check('the USDC offer is for 0.01 test USDC on Base Sepolia only', async () => {
    const r = await get(usdcPath);
    assert.equal(r.status, 402);
    const [offer] = unwrap(r.headers.get('payment-required')).accepts;
    assert.deepEqual([offer.network, offer.asset, offer.amount, offer.scheme], ['eip155:84532', '0x036CbD53842c5426634e7929541eC2318f3dCF7e', '10000', 'exact']);
  });
  await check('a payment for another offer never reaches the facilitator', async () => {
    for (const bad of ['', 'x', 'bnVsbA==', signed(p => { p.accepted.amount = '1'; }), signed(p => { p.payload.authorization.value = '1'; }), signed(p => { p.payload.authorization.to = from; }),
      signed(p => { p.accepted.network = 'eip155:8453'; }), signed(p => { p.accepted.asset = from; }), signed(p => { p.payload.signature = '0x'; }), signed(p => { delete p.payload; }), signed(p => { p.x402Version = 1; })]) {
      assert.equal((await get(usdcPath, bad)).status, 400, bad);
    }
    assert.equal(settlements.length, 0);
  });
  await check('a lost answer says to repeat with the same signature, and a refusal gives no receipt', async () => {
    const lost = await get(usdcPath, signed());
    assert.equal(lost.status, 503);
    assert.match(lost.body.message, /Do not sign a new payment/);
    settleAnswer = { success: false, errorReason: 'insufficient_funds', transaction: '' };
    const refused = await get(usdcPath, signed());
    assert.equal(refused.status, 402);
    assert.equal(refused.body.reason, 'insufficient_funds');
    assert.ok(refused.headers.get('payment-required') && !refused.headers.get('payment-response'));
  });
  await check('a settled payment gets one receipt, also when asked twice at once or later', async () => {
    const before = settlements.length;
    settleAnswer = { success: true, transaction: `0x${'44'.repeat(32)}`, network: 'eip155:84532', payer: from };
    const answers = [...await Promise.all([get(usdcPath, signed()), get(usdcPath, signed())]), await get(usdcPath, signed())];
    for (const r of answers) {
      assert.equal(r.status, 200);
      assert.equal(unwrap(r.headers.get('payment-response')).transaction, settleAnswer.transaction);
    }
    assert.equal(settlements.length, before + 1);
    assert.deepEqual(settlements.at(-1).paymentRequirements, USDC_OFFER);
  });
  await check('Solana Devnet has an offer of its own, and the facilitator judges the transaction', async () => {
    const path = `${X402_PATH}?network=solana-devnet`;
    const [offer] = (await get(path)).body.accepts;
    assert.deepEqual([offer.network, offer.asset, offer.amount], ['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', '10000']);
    assert.ok(offer.extra.feePayer);
    const payment = (change: (p: any) => void = () => {}) => {
      const p: any = { x402Version: 2, accepted: structuredClone(offer), payload: { transaction: 'A'.repeat(400) } };
      change(p);
      return Buffer.from(JSON.stringify(p)).toString('base64');
    };
    const before = settlements.length;
    for (const bad of [signed(), payment(p => { p.accepted.payTo = p.accepted.payTo.toLowerCase(); }), payment(p => { p.accepted.amount = '1'; }), payment(p => { p.payload.transaction = 'x y'; }), payment(p => { delete p.payload; })]) {
      assert.equal((await get(path, bad)).status, 400);
    }
    assert.equal((await get(usdcPath, payment())).status, 400);
    assert.equal(settlements.length, before);
    const payer = 'ApeG5MxqtV4mnVUojSCB7Y3QakgkeP22ZZ2bovXvoTcm';
    settleAnswer = { success: true, transaction: '5'.repeat(88), network: offer.network, payer };
    const paid = await get(path, payment());
    assert.deepEqual([paid.status, paid.body.payer, paid.body.explorer], [200, payer, `https://explorer.solana.com/tx/${'5'.repeat(88)}?cluster=devnet`]);
    // The same signed payment in other packing is the same payment.
    assert.equal((await get(path, payment(p => { p.note = 'x'; }))).status, 200);
    assert.equal(settlements.length, before + 1);
    // An answer that is no transaction gives no receipt.
    settleAnswer = { success: true, transaction: '<b>', payer };
    assert.equal((await get(path, payment(p => { p.payload.transaction = 'B'.repeat(400); }))).status, 402);
  });
  await check('real USDC is offered only where an account to pay to is set', async () => {
    for (const name of ['solana', 'constructor']) assert.equal((await get(`${X402_PATH}?network=${name}`)).status, 400, name);
    const [real] = (await get(`${X402_PATH}?network=base`)).body.accepts;
    assert.deepEqual([real.network, real.payTo, real.amount], ['eip155:8453', '0x9B99703Ec8AF274074B69C8350E8A397498f6222', '10000']);
    const shops = usdcShops({ base: USDC_OFFER.payTo, solana: 'FoaqgUeTSLicJyYDGjHgaJi2YgRFTw8PGCfE42zfDeNk' });
    assert.deepEqual([shops.base!.offer.asset, shops.base!.offer.extra.name], ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'USD Coin']);
    assert.equal(shops.solana!.offer.asset, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    for (const name of ['base', 'solana'] as const) assert.match(shops[name]!.title, /real money/);
    for (const name of ['base-sepolia', 'solana-devnet'] as const) assert.match(shops[name]!.title, /test money/);
    assert.deepEqual([...new Set(asked)], ['https://x402.org/facilitator/settle']);
  });
  await check('real USDC on Base settles without an account, or through Coinbase with a key of the server', async () => {
    const payTo = `0x${'77'.repeat(20)}`;
    const offer = usdcShops({ base: payTo }).base!.offer;
    const payment = Buffer.from(JSON.stringify({ x402Version: 2, accepted: offer, payload: { signature: `0x${'22'.repeat(65)}`, authorization: { from, to: payTo, value: offer.amount, validAfter: '0', validBefore: '1', nonce: `0x${'55'.repeat(32)}` } } })).toString('base64');
    const pair = generateKeyPairSync('ed25519');
    const { d, x } = pair.privateKey.export({ format: 'jwk' });
    const secret = Buffer.concat([Buffer.from(d!, 'base64url'), Buffer.from(x!, 'base64url')]).toString('base64');
    const folder = mkdtempSync(join(tmpdir(), 'cdp-'));
    const file = join(folder, 'cdp_api_key.json');
    assert.equal(readCoinbaseKey(file), undefined);
    writeFileSync(file, JSON.stringify({ id: 'key-1', privateKey: secret }));
    const fromFile = readCoinbaseKey(file);
    rmSync(folder, { recursive: true });
    assert.deepEqual(fromFile, { id: 'key-1', secret });
    for (const coinbase of [undefined, fromFile]) {
      const calls: { url: string; token?: string; body: any }[] = [];
      const shop = createAgentWalletX402({ realPayTo: { base: payTo }, coinbase: () => coinbase, now: () => clock, fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, token: (init.headers as Record<string, string>).authorization, body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ success: true, transaction: `0x${'66'.repeat(32)}`, payer: from }));
      }) as unknown as typeof fetch });
      const own = createServer((req, res) => void shop(req, res));
      await new Promise<void>(done => own.listen(0, '127.0.0.1', done));
      const r = await fetch(`http://127.0.0.1:${(own.address() as AddressInfo).port}${X402_PATH}?network=base`, { headers: { 'PAYMENT-SIGNATURE': payment } });
      own.close();
      assert.deepEqual([r.status, (await r.json() as any).explorer, calls.length], [200, `https://basescan.org/tx/0x${'66'.repeat(32)}`, 1]);
      assert.equal(calls[0]!.body.paymentRequirements.payTo, payTo);
      if (!coinbase) {
        assert.deepEqual([calls[0]!.url, calls[0]!.token], ['https://facilitator.payai.network/settle', undefined]);
        continue;
      }
      assert.equal(calls[0]!.url, 'https://api.cdp.coinbase.com/platform/v2/x402/settle');
      const [head, claims, signature] = calls[0]!.token!.replace('Bearer ', '').split('.');
      assert.ok(verify(null, Buffer.from(`${head}.${claims}`), pair.publicKey, Buffer.from(signature!, 'base64url')));
      const c = JSON.parse(Buffer.from(claims!, 'base64url').toString());
      assert.deepEqual([c.sub, c.iss, c.uris, c.exp - c.nbf], ['key-1', 'cdp', ['POST api.cdp.coinbase.com/platform/v2/x402/settle'], 120]);
    }
  });
  await check('the list of USDC payments counts the price only, survives a restart, and reads no block twice', async () => {
    const shop = usdcShops().base!.offer;
    const word = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
    let head = 78_055_000 + 60_000;
    const row = (block: number, amount: number, sender: string, hash: string) => ({ topics: ['', word(sender), word(shop.payTo)], data: `0x${amount.toString(16).padStart(64, '0')}`, blockNumber: `0x${block.toString(16)}`, blockTimestamp: '0x6b378883', transactionHash: `0x${hash.repeat(64)}`, logIndex: '0x0' });
    const rows = [row(78_055_100, 10_000, from, 'a'), row(78_055_200, 14_054_870, from, 'b'), row(head - 5, 10_000, shop.asset, 'c')];
    const reads: number[][] = [];
    let down = false;
    const fetcher = (async (_: string, init: RequestInit) => {
      const { method, params } = JSON.parse(String(init.body));
      if (down) throw new Error('offline');
      if (method === 'eth_blockNumber') return new Response(JSON.stringify({ result: `0x${head.toString(16)}` }));
      assert.deepEqual([params[0].address, params[0].topics[2]], [shop.asset, word(shop.payTo)]);
      const [first, last] = [Number(params[0].fromBlock), Number(params[0].toBlock)];
      reads.push([first, last]);
      return new Response(JSON.stringify({ result: rows.filter(r => Number(r.blockNumber) >= first && Number(r.blockNumber) <= last) }));
    }) as unknown as typeof fetch;
    const folder = mkdtempSync(join(tmpdir(), 'testers-'));
    const open = async () => {
      const own = createServer((req, res) => void createAgentWalletX402({ fetch: fetcher, now: () => clock, ledger: join(folder, 'deep', 'list.json') })(req, res));
      await new Promise<void>(done => own.listen(0, '127.0.0.1', done));
      const r = await fetch(`http://127.0.0.1:${(own.address() as AddressInfo).port}${TESTERS_PATH}?network=base`);
      own.close();
      return { status: r.status, body: await r.json() as any };
    };
    const first = await open();
    assert.deepEqual([first.body.payments, first.body.accounts, first.body.currency, first.body.latest[1].account], [2, 2, 'USDC', '0x1111…1111']);
    assert.equal(first.body.latest[1].url, `https://basescan.org/tx/0x${'a'.repeat(64)}`);
    assert.deepEqual(reads, [[78_055_000, 78_103_999], [78_104_000, head]]);
    // The newest block was replaced, and the website restarted.
    reads.length = 0;
    rows.pop();
    head += 100;
    assert.equal((await open()).body.payments, 1);
    assert.deepEqual(reads, [[head - 150, head]]);
    down = true;
    assert.equal((await open()).status, 503);
    rmSync(folder, { recursive: true });
  });
  await check('chain lookups are limited per minute', async () => {
    clock += 60_000;
    let last = 0;
    for (let i = 0; i < 121; i++) last = (await get(X402_PATH, { orderId, txHash: hash })).status;
    assert.equal(last, 503);
  });
  console.log(`Agent Wallet x402 service: ${passed}/19 checks passed`);
} finally {
  server.close();
}
