// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// x402 test service and tester list for /concordium-agent-wallet/.
//
// A client asks for the test receipt and gets HTTP 402 with a quote. It pays the quoted amount as a normal
// Concordium transfer and repeats the request with the transaction hash. The service holds no key and stores
// nothing: every answer is read from the chain through Concordium's public wallet proxy.
//
// With ?network=base-sepolia or solana-devnet the price is in test USDC and follows the "exact" scheme of x402: the
// client signs the payment, and a public facilitator checks it, sends it to the chain and pays the network fee.
// Real USDC works the same way with ?network=base. Solana follows as soon as an account to pay to is set below.
// The lists of payments in USDC are read from the chain too.

import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const X402_PATH = '/concordium-agent-wallet/x402';
export const TESTERS_PATH = '/api/agent-wallet-testers.json';
export const SITE_ORIGIN = 'https://agent-os-protocol.com';

export type UsdcNetwork = 'base-sepolia' | 'solana-devnet' | 'base' | 'solana';
interface UsdcShop {
  title: string; facilitator: string; explorer: (transaction: string) => string;
  offer: { scheme: 'exact'; network: string; asset: string; amount: '10000'; payTo: string; maxTimeoutSeconds: number; extra: Record<string, unknown> };
}
/** Where real USDC goes. A network without an account here is not offered. */
const REAL_PAY_TO: { base?: string; solana?: string } = { base: '0x9B99703Ec8AF274074B69C8350E8A397498f6222' };

const TEST_FACILITATOR = 'https://x402.org/facilitator/settle';
// Settles real payments without an account of ours, the first 1000 for free.
const REAL_FACILITATOR = 'https://facilitator.payai.network/settle';
// The facilitator of Coinbase takes over on Base as soon as the server has a key of the Coinbase Developer Platform.
const COINBASE = { host: 'api.cdp.coinbase.com', path: '/platform/v2/x402/settle' };
export interface CoinbaseKey { id: string; secret: string }
/** The key file as Coinbase offers it for download, in the home folder of the user that runs the website. */
export const coinbaseKeyFile = join(homedir(), '.agent-os', 'cdp_api_key.json');
export function readCoinbaseKey(file = coinbaseKeyFile): CoinbaseKey | undefined {
  try {
    const { id, name, privateKey } = JSON.parse(readFileSync(file, 'utf8'));
    return (id ?? name) && privateKey ? { id: id ?? name, secret: privateKey } : undefined;
  } catch {
    return undefined;
  }
}
/** A token for one request, valid for two minutes, in the form that @coinbase/x402 sends. */
export function coinbaseToken({ id, secret }: CoinbaseKey, now: number) {
  const raw = Buffer.from(secret, 'base64');
  if (raw.length !== 64) throw new Error('The Coinbase key has to be of the type Ed25519');
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), raw.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  const time = Math.floor(now / 1000);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const text = `${part({ alg: 'EdDSA', kid: id, typ: 'JWT', nonce: randomBytes(16).toString('hex') })}.${
    part({ sub: id, iss: 'cdp', uris: [`POST ${COINBASE.host}${COINBASE.path}`], iat: time, nbf: time, exp: time + 120 })}`;
  return `${text}.${sign(null, Buffer.from(text), key).toString('base64url')}`;
}
const price = (network: string, asset: string, payTo: string, maxTimeoutSeconds: number, extra: Record<string, unknown>) =>
  ({ scheme: 'exact', network, asset, amount: '10000', payTo, maxTimeoutSeconds, extra }) as const;

/** 0.01 USDC on each network. Only the official contracts of Circle, each under the name that it signs with. */
export function usdcShops(real: { base?: string; solana?: string } = REAL_PAY_TO): Partial<Record<UsdcNetwork, UsdcShop>> {
  return {
    'base-sepolia': {
      title: 'Base Sepolia, test money', facilitator: TEST_FACILITATOR, explorer: t => `https://sepolia.basescan.org/tx/${t}`,
      offer: price('eip155:84532', '0x036CbD53842c5426634e7929541eC2318f3dCF7e', '0x8d1073a0b5cf1e35Fed57eDf40e758e326BD2271', 300, { name: 'USDC', version: '2' }),
    },
    'solana-devnet': {
      title: 'Solana Devnet, test money', facilitator: TEST_FACILITATOR, explorer: t => `https://explorer.solana.com/tx/${t}?cluster=devnet`,
      offer: price('solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', 'FoaqgUeTSLicJyYDGjHgaJi2YgRFTw8PGCfE42zfDeNk', 60,
        { feePayer: 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5', transactionVersions: [0, 1] }),
    },
    ...(real.base ? { base: {
      title: 'Base, real money', facilitator: REAL_FACILITATOR, explorer: (t: string) => `https://basescan.org/tx/${t}`,
      offer: price('eip155:8453', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', real.base, 300, { name: 'USD Coin', version: '2' }),
    } } : {}),
    ...(real.solana ? { solana: {
      title: 'Solana, real money', facilitator: REAL_FACILITATOR, explorer: (t: string) => `https://explorer.solana.com/tx/${t}`,
      offer: price('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', real.solana, 60,
        { feePayer: 'CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww', transactionVersions: [0, 1] }),
    } } : {}),
  };
}
const RECEIPTS_KEPT = 1000;

type NetworkName = 'mainnet' | 'testnet';
interface Network { caip2: string; proxy: string; scan: string; payTo: string }

export const NETWORKS: Record<NetworkName, Network> = {
  mainnet: {
    caip2: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
    proxy: 'https://wallet-proxy.mainnet.concordium.software',
    scan: 'https://ccdscan.io/',
    payTo: '34FABpiTky5AW1t2wk8CgkVDTZxmftSCMjpo8gjJizhuGG5JcJ',
  },
  testnet: {
    caip2: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
    proxy: 'https://wallet-proxy.testnet.concordium.com',
    scan: 'https://testnet.ccdscan.io/',
    payTo: '3S9daBAbLBN3UtvXQHcurkvBbNdFfDJteAKk8ZghUVENBtPfBg',
  },
};

// Quotes are 1.400001 to 1.409999 CCD. The last digits come from the order ID, so a payment matches one quote
// and test payments can be told apart from other transfers to the same account.
const BASE = 1_400_000;
const SPREAD = 9_999;
const LIST_FROM = Date.UTC(2026, 11, 31) / 1000;
const LIST_MAX = 50;
const LIST_TTL_MS = 20_000;
const MAX_CHECKS_PER_MINUTE = 120;
const CLOCK_SKEW_MS = 120_000;

export const amountFor = (orderId: string) =>
  BASE + 1 + (createHash('sha256').update(orderId).digest().readUInt32BE(0) % SPREAD);
export const isTestAmount = (amount: number) => amount > BASE && amount <= BASE + SPREAD;
export const newOrderId = (now = Date.now()) =>
  `aw-${Math.floor(now / 1000).toString(36)}-${randomBytes(6).toString('hex')}`;

function issuedAt(orderId: unknown, now: number): number | undefined {
  const match = typeof orderId === 'string' ? /^aw-([0-9a-z]{6,8})-[0-9a-f]{12}$/.exec(orderId) : null;
  const issued = match ? parseInt(match[1], 36) * 1000 : NaN;
  return issued >= LIST_FROM * 1000 - CLOCK_SKEW_MS && issued <= now + CLOCK_SKEW_MS ? issued : undefined;
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64');
const ccd = (micro: number) => (micro / 1_000_000).toFixed(6);

function readPayment(req: IncomingMessage): Record<string, unknown> | null | undefined {
  const raw = req.headers['payment-signature'] ?? req.headers['x-payment'];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  try {
    const value = JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    if (!value || typeof value !== 'object') return null;
    // x402 v2 clients wrap scheme data in `payload`. A flat object is accepted too.
    return value.payload && typeof value.payload === 'object' ? { ...value, ...value.payload } : value;
  } catch {
    return null;
  }
}

function send(res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}, head = false) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
    ...headers,
  });
  res.end(head ? undefined : text);
}

/**
 * Where the payments to our shops in USDC are read. `since` is the first block that counts.
 */
type Source = { kind: 'evm'; rpc: string; since: number } | { kind: 'solana'; rpc: string; account: string };
export const SOURCES: Partial<Record<UsdcNetwork, Source>> = {
  base: { kind: 'evm', rpc: 'https://base-rpc.publicnode.com', since: 78_055_000 },
  'base-sepolia': { kind: 'evm', rpc: 'https://base-sepolia-rpc.publicnode.com', since: 79_300_000 },
  'solana-devnet': { kind: 'solana', rpc: 'https://api.devnet.solana.com', account: 'mw8zVTpTUxLU3qPmkPhn6u2YC8nECUkdjuXPkPSMrRp' },
};
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const BLOCKS_AT_ONCE = 49_000;
// A day on Base needs nine reads. After a long break the list catches up over several requests.
const READS_AT_ONCE = 40;
// The newest blocks can still change, so they are read again the next time.
const UNSETTLED = 50;
const MAX_READS = 25;
/** What was read so far, so that a restart of the website does not read the whole chain again. */
export const ledgerFile = join(homedir(), '.agent-os', 'agent-wallet-testers.json');
interface Ledger { next: number; paid: Paid[]; seen: string[] }
interface Paid { id: string; account: string; time: number; transaction: string; block: number }

interface Tester { account: string; amount: string; time: string; transaction: string; url: string }
export interface TesterList {
  network: NetworkName | UsdcNetwork; currency: 'CCD' | 'USDC'; payTo: string; payments: number; accounts: number; latest: Tester[]; checkedAt: string;
}

export function createAgentWalletX402(options: { fetch?: typeof fetch; now?: () => number; realPayTo?: { base?: string; solana?: string }; coinbase?: () => CoinbaseKey | undefined; ledger?: string } = {}) {
  const shops = usdcShops(options.realPayTo);
  const coinbase = options.coinbase ?? readCoinbaseKey;
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const lists = new Map<NetworkName | UsdcNetwork, { value: TesterList; at: number }>();
  const loading = new Map<NetworkName | UsdcNetwork, Promise<TesterList>>();
  let ledgers: Partial<Record<UsdcNetwork, Ledger>> = {};
  try { if (options.ledger) ledgers = JSON.parse(readFileSync(options.ledger, 'utf8')); } catch { /* It is read from the chain again. */ }
  function keep(network: UsdcNetwork, ledger: Ledger) {
    ledgers[network] = ledger;
    if (!options.ledger) return;
    try {
      mkdirSync(dirname(options.ledger), { recursive: true });
      writeFileSync(`${options.ledger}.new`, JSON.stringify(ledgers));
      renameSync(`${options.ledger}.new`, options.ledger);
    } catch { /* The list works without the file. */ }
  }
  let minute = 0;
  let checks = 0;

  function tooBusy() {
    const current = Math.floor(now() / 60_000);
    if (current !== minute) { minute = current; checks = 0; }
    return ++checks > MAX_CHECKS_PER_MINUTE;
  }

  async function read(network: NetworkName, path: string): Promise<any> {
    const response = await request(NETWORKS[network].proxy + path, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`wallet proxy answered ${response.status}`);
    return response.json();
  }

  function quote(network: NetworkName, orderId: string) {
    const { caip2, payTo } = NETWORKS[network];
    const amount = String(amountFor(orderId));
    const url = SITE_ORIGIN + X402_PATH + (network === 'testnet' ? '?network=testnet' : '');
    return {
      x402Version: 2,
      resource: { url, description: `Concordium Agent Wallet test receipt (${network})`, mimeType: 'application/json' },
      accepts: [{
        scheme: 'x402-concordium', network: caip2, asset: 'CCD', amount, payTo, maxTimeoutSeconds: 600,
        extra: { orderId, networkName: network, decimals: 6, amountDisplay: `${ccd(Number(amount))} CCD`, proof: 'transaction-hash' },
      }],
    };
  }

  function demand(res: ServerResponse, network: NetworkName, orderId: string, error: string, message: string, head: boolean, retry = false) {
    const body = quote(network, orderId);
    send(res, 402, { ...body, error, message }, {
      'PAYMENT-REQUIRED': encode({ ...body, error }), ...(retry ? { 'Retry-After': '5' } : {}),
    }, head);
  }

  async function handleX402(req: IncomingMessage, res: ServerResponse, network: NetworkName) {
    const head = req.method === 'HEAD';
    const payment = readPayment(req);
    if (payment === undefined) {
      return demand(res, network, newOrderId(now()), 'payment_required',
        'Pay the exact amount in micro CCD to payTo. Then repeat the request with the header PAYMENT-SIGNATURE: {"orderId":"…","txHash":"…"}. Plain JSON and base64 both work.', head);
    }
    const { orderId, txHash } = payment ?? {};
    const issued = issuedAt(orderId, now());
    if (issued === undefined || typeof txHash !== 'string' || !/^[0-9a-f]{64}$/i.test(txHash)) {
      return send(res, 400, { error: 'invalid_payment', message: 'The payment header needs orderId from the quote and txHash, the 64 character transaction hash.' }, {}, head);
    }
    const order = orderId as string;
    if (tooBusy()) {
      return send(res, 503, { error: 'busy', message: 'Try the same request again in a minute. Do not pay again.' }, { 'Retry-After': '60' }, head);
    }
    const { payTo, caip2, scan } = NETWORKS[network];
    const transaction = txHash.toLowerCase();
    let status;
    let paidAt;
    try {
      status = await read(network, `/v0/submissionStatus/${transaction}`);
      if (status.status === 'finalized') paidAt = Date.parse((await read(network, `/v0/blockInfo/${status.blockHashes[0]}`)).blockSlotTime);
    } catch {
      return send(res, 503, { error: 'chain_unavailable', message: 'The chain could not be read. Repeat the same request. Do not pay again.' }, { 'Retry-After': '10' }, head);
    }
    if (status.status !== 'finalized') {
      return demand(res, network, order, 'payment_not_final', `The transaction is not finalized on ${network} yet. Repeat the same request. Do not pay again.`, head, true);
    }
    const amount = amountFor(order);
    if (status.outcome !== 'success' || status.to !== payTo || status.amount !== String(amount) || !(paidAt! >= issued - CLOCK_SKEW_MS)) {
      return send(res, 422, { error: 'payment_mismatch', message: 'This transaction does not pay this quote. Recipient, amount and order must match.' }, {}, head);
    }
    lists.delete(network);
    send(res, 200, {
      receipt: 'Concordium Agent Wallet test', status: 'paid', network, orderId: order, payer: status.sender, payTo,
      amount: `${ccd(amount)} CCD`, transaction, paidAt: new Date(paidAt!).toISOString(),
      explorer: `${scan}transactions?dcount=1&dentity=transaction&dhash=${transaction}`,
      testers: `${SITE_ORIGIN}/concordium-agent-wallet/#testers`,
    }, { 'PAYMENT-RESPONSE': encode({ success: true, transaction, network: caip2, payer: status.sender }) }, head);
  }

  /** One answer per signed payment, so that a repeated request gets the same receipt and is not settled twice. */
  const settled = new Map<string, Promise<{ status: number; body: Record<string, unknown> }>>();

  async function settle(network: UsdcNetwork, { offer, facilitator, explorer }: UsdcShop, paymentPayload: unknown) {
    let answer;
    try {
      const own = network === 'base' ? coinbase() : undefined;
      const response = await request(own ? `https://${COINBASE.host}${COINBASE.path}` : facilitator, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(own ? { authorization: `Bearer ${coinbaseToken(own, now())}` } : {}) }, signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: offer }),
      });
      answer = await response.json() as Record<string, unknown>;
      if (typeof answer?.success !== 'boolean') throw new Error(`facilitator answered ${response.status}`);
    } catch {
      return { status: 503, body: { error: 'facilitator_unavailable', message: 'The payment could not be checked. Repeat the same request with the same signature. Do not sign a new payment.' } };
    }
    const transaction = String(answer.transaction);
    if (!answer.success || !(offer.network.startsWith('solana:') ? /^[1-9A-HJ-NP-Za-km-z]{64,88}$/ : /^0x[0-9a-f]{64}$/i).test(transaction)) {
      const reason = /^[a-z0-9_]{1,80}$/.test(String(answer.errorReason)) ? answer.errorReason : 'unknown';
      return { status: 402, body: { error: 'payment_refused', reason, message: 'The facilitator did not accept this payment. Look at the payment in the wallet before you pay again.' } };
    }
    return { status: 200, body: {
      receipt: 'Agent OS Wallet test', status: 'paid', network, payer: /^(0x[0-9a-f]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/i.test(String(answer.payer)) ? answer.payer : null,
      payTo: offer.payTo, amount: '0.010000 USDC', transaction, paidAt: new Date(now()).toISOString(), explorer: explorer(transaction),
      testers: `${SITE_ORIGIN}/agent-os-wallet/#testers`,
    } };
  }

  async function handleUsdc(req: IncomingMessage, res: ServerResponse, network: UsdcNetwork, shop: UsdcShop) {
    const head = req.method === 'HEAD';
    const url = `${SITE_ORIGIN}${X402_PATH}?network=${network}`;
    const wanted = shop.offer;
    const offer = { x402Version: 2, resource: { url, description: `Agent OS Wallet test receipt (${shop.title})`, mimeType: 'application/json' }, accepts: [wanted] };
    const demand = (error: string, body: object) => send(res, 402, { ...offer, error, ...body }, { 'PAYMENT-REQUIRED': encode({ ...offer, error }) }, head);
    const raw = req.headers['payment-signature'];
    if (raw === undefined) {
      return demand('payment_required', { message: 'Sign the offer with the "exact" scheme of x402. Then repeat the request with the header PAYMENT-SIGNATURE. An agent passes the header PAYMENT-REQUIRED to the tool pay_x402 of its wallet.' });
    }
    let payment: any;
    try { payment = typeof raw === 'string' && raw.length <= 8192 ? JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) : null; } catch { payment = null; }
    const { accepted, payload } = payment ?? {};
    const solana = wanted.network.startsWith('solana:');
    // Capital letters count on Solana.
    const same = (x: unknown, y: string) => typeof x === 'string' && (solana ? x === y : x.toLowerCase() === y.toLowerCase());
    const { authorization: a, signature } = payload ?? {};
    // The facilitator reads the transaction of Solana and checks it against the offer.
    const signed = solana
      ? typeof payload?.transaction === 'string' && /^[A-Za-z0-9+/]{200,1644}={0,2}$/.test(payload.transaction)
      : /^0x[0-9a-f]{130}$/i.test(signature) && /^0x[0-9a-f]{64}$/i.test(a?.nonce) && /^0x[0-9a-f]{40}$/i.test(a?.from) && a.value === wanted.amount && same(a.to, wanted.payTo);
    const valid = payment?.x402Version === 2 && signed && accepted?.scheme === wanted.scheme && accepted.network === wanted.network &&
      accepted.amount === wanted.amount && same(accepted.asset, wanted.asset) && same(accepted.payTo, wanted.payTo);
    if (!valid) return send(res, 400, { error: 'invalid_payment', message: 'The header PAYMENT-SIGNATURE does not hold a signed payment for this offer.' }, {}, head);
    const key = createHash('sha256').update(JSON.stringify([network, payload])).digest('hex');
    let result = settled.get(key);
    if (!result) {
      if (tooBusy()) return send(res, 503, { error: 'busy', message: 'Repeat the same request in a minute. Do not sign a new payment.' }, { 'Retry-After': '60' }, head);
      result = settle(network, shop, payment);
      settled.set(key, result);
      if (settled.size > RECEIPTS_KEPT) settled.delete(settled.keys().next().value!);
    }
    const { status, body } = await result;
    if (status !== 200) settled.delete(key);
    if (status === 402) return demand(String(body.error), body);
    send(res, status, body, status === 200
      ? { 'PAYMENT-RESPONSE': encode({ success: true, transaction: body.transaction, network: wanted.network, payer: body.payer, amount: wanted.amount }) }
      : { 'Retry-After': '10' }, head);
  }

  async function loadTesters(network: NetworkName): Promise<TesterList> {
    const { payTo, scan } = NETWORKS[network];
    const all = await read(network, `/v3/accTransactions/${payTo}?limit=1000&order=descending&includeRewards=none&blockTimeFrom=${LIST_FROM}`);
    const paid = (all.transactions as any[]).filter(({ details, origin }) =>
      /^transfer(WithMemo)?$/.test(details?.type) && details.outcome === 'success' && details.transferDestination === payTo &&
      origin?.type === 'account' && isTestAmount(Number(details.transferAmount)));
    return {
      network, currency: 'CCD', payTo, payments: paid.length, accounts: new Set(paid.map(t => t.origin.address)).size,
      latest: paid.slice(0, LIST_MAX).map(t => ({
        account: `${t.origin.address.slice(0, 5)}…${t.origin.address.slice(-5)}`,
        amount: ccd(Number(t.details.transferAmount)),
        time: new Date(t.blockTime * 1000).toISOString(),
        transaction: t.transactionHash,
        url: `${scan}transactions?dcount=1&dentity=transaction&dhash=${t.transactionHash}`,
      })),
      checkedAt: new Date(now()).toISOString(),
    };
  }

  async function rpc(url: string, method: string, params: unknown[]): Promise<any> {
    const response = await request(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const { result, error } = await response.json() as { result?: unknown; error?: { message?: string } };
    if (error || result === undefined) throw new Error(`${method}: ${error?.message ?? response.status}`);
    return result;
  }

  /** Payments of exactly the price of the shop. Other money on the same account is nobody's business. */
  async function loadUsdcTesters(network: UsdcNetwork, source: Source, { offer, explorer }: UsdcShop): Promise<TesterList> {
    const known = ledgers[network] ?? { next: source.kind === 'evm' ? source.since : 0, paid: [], seen: [] };
    if (source.kind === 'evm') {
      const head = Number(await rpc(source.rpc, 'eth_blockNumber', []));
      if (!Number.isSafeInteger(head)) throw new Error('unreadable block number');
      for (let from = known.next, reads = 0; from <= head && reads < READS_AT_ONCE; from += BLOCKS_AT_ONCE, reads++) {
        const to = Math.min(from + BLOCKS_AT_ONCE - 1, head);
        const logs = await rpc(source.rpc, 'eth_getLogs', [{
          address: offer.asset, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`,
          topics: [TRANSFER, null, `0x${offer.payTo.slice(2).toLowerCase().padStart(64, '0')}`],
        }]) as { topics: string[]; data: string; blockNumber: string; blockTimestamp: string; transactionHash: string; logIndex: string }[];
        known.paid = [
          ...known.paid.filter(({ block }) => block < from),
          ...logs.filter(({ data }) => /^0x[0-9a-f]{64}$/i.test(data) && BigInt(data) === BigInt(offer.amount)).map(l => ({
            id: `${l.transactionHash}:${Number(l.logIndex)}`, account: `0x${l.topics[1].slice(-40)}`, transaction: l.transactionHash,
            block: Number(l.blockNumber), time: Number(l.blockTimestamp) * 1000,
          })),
        ];
        // What was read stays read, also if the next part fails.
        known.next = Math.max(known.next, Math.min(to + 1, head - UNSETTLED));
        keep(network, known);
      }
    } else {
      const all = await rpc(source.rpc, 'getSignaturesForAddress', [source.account, { limit: 1000, commitment: 'finalized' }]) as { signature: string; err: unknown }[];
      for (const { signature } of all.filter(e => !e.err && !known.seen.includes(e.signature)).slice(0, MAX_READS)) {
        const found = await rpc(source.rpc, 'getTransaction', [signature, { commitment: 'finalized', encoding: 'base64', maxSupportedTransactionVersion: 0 }]);
        const change = new Map<string, bigint>();
        for (const [list, sign] of [[found.meta.preTokenBalances, -1n], [found.meta.postTokenBalances, 1n]] as const)
          for (const b of list) if (b.mint === offer.asset && b.owner) change.set(b.owner, (change.get(b.owner) ?? 0n) + sign * BigInt(b.uiTokenAmount.amount));
        const payer = [...change].find(([, c]) => c === -BigInt(offer.amount))?.[0];
        if (payer && change.get(offer.payTo) === BigInt(offer.amount)) known.paid.push({ id: signature, account: payer, time: found.blockTime * 1000, transaction: signature, block: found.slot });
        known.seen.push(signature);
        keep(network, known);
      }
    }
    const paid = [...known.paid].sort((a, b) => b.time - a.time || b.block - a.block);
    return {
      network, currency: 'USDC', payTo: offer.payTo, payments: paid.length, accounts: new Set(paid.map(p => p.account)).size,
      latest: paid.slice(0, LIST_MAX).map(p => ({
        account: `${p.account.slice(0, 6)}…${p.account.slice(-4)}`, amount: '0.01', time: new Date(p.time).toISOString(), transaction: p.transaction, url: explorer(p.transaction),
      })),
      checkedAt: new Date(now()).toISOString(),
    };
  }

  function loadList(network: NetworkName | UsdcNetwork): Promise<TesterList> {
    if (network === 'mainnet' || network === 'testnet') return loadTesters(network);
    return loadUsdcTesters(network, SOURCES[network]!, shops[network]!);
  }

  async function testers(network: NetworkName | UsdcNetwork): Promise<TesterList> {
    const cached = lists.get(network);
    if (cached && now() - cached.at < LIST_TTL_MS) return cached.value;
    let pending = loading.get(network);
    if (!pending) {
      pending = loadList(network).then(value => { lists.set(network, { value, at: now() }); return value; })
        .finally(() => loading.delete(network));
      loading.set(network, pending);
    }
    return pending.catch(error => { if (cached) return cached.value; throw error; });
  }

  /** Returns true when the request was for one of the two routes. */
  return function handle(req: IncomingMessage, res: ServerResponse): boolean {
    const url = new URL(req.url ?? '/', SITE_ORIGIN);
    const path = url.pathname.replace(/\/$/, '');
    if (path !== X402_PATH && path !== TESTERS_PATH) return false;
    if (req.method === 'OPTIONS') {
      send(res, 204, {}, { 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'PAYMENT-SIGNATURE, X-PAYMENT' }, true);
      return true;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD, OPTIONS' });
      return true;
    }
    const name = url.searchParams.get('network') ?? 'mainnet';
    const usdc = Object.hasOwn(shops, name) && (path === X402_PATH || SOURCES[name as UsdcNetwork]) ? shops[name as UsdcNetwork] : undefined;
    if (!usdc && name !== 'mainnet' && name !== 'testnet') {
      send(res, 400, { error: 'unknown_network', message: `Use mainnet, testnet, ${Object.keys(shops).join(', ')}.` });
      return true;
    }
    const work = usdc && path === X402_PATH ? handleUsdc(req, res, name as UsdcNetwork, usdc) : path === X402_PATH
      ? handleX402(req, res, name as NetworkName)
      : testers(name as NetworkName | UsdcNetwork).then(
          value => send(res, 200, value, { 'Cache-Control': 'public, max-age=15' }, req.method === 'HEAD'),
          () => send(res, 503, { error: 'chain_unavailable' }, { 'Retry-After': '30' }, req.method === 'HEAD'));
    work.catch(() => { if (!res.headersSent) send(res, 500, { error: 'internal_error', message: 'Repeat the same request. Do not pay again.' }); else res.end(); });
    return true;
  };
}
