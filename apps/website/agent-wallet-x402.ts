// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// x402 test service and tester list for /concordium-agent-wallet/.
//
// A client asks for the test receipt and gets HTTP 402 with a quote. It pays the quoted amount as a normal
// Concordium transfer and repeats the request with the transaction hash. The service holds no key and stores
// nothing: every answer is read from the chain through Concordium's public wallet proxy.
//
// With ?network=base-sepolia the price is in test USDC and follows the "exact" scheme of x402: the client signs
// the payment, and the public facilitator of x402.org checks it, sends it to the chain and pays the gas.

import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const X402_PATH = '/concordium-agent-wallet/x402';
export const TESTERS_PATH = '/api/agent-wallet-testers.json';
export const SITE_ORIGIN = 'https://agent-os-protocol.com';

/** Test money only. The official USDC contract of Circle on Base Sepolia. */
export const USDC_NETWORK = 'base-sepolia';
export const USDC_OFFER = {
  scheme: 'exact', network: 'eip155:84532', asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', amount: '10000',
  payTo: '0x8d1073a0b5cf1e35Fed57eDf40e758e326BD2271', maxTimeoutSeconds: 300, extra: { name: 'USDC', version: '2' },
} as const;
const FACILITATOR = 'https://x402.org/facilitator/settle';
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

interface Tester { account: string; amount: string; time: string; transaction: string; url: string }
export interface TesterList {
  network: NetworkName; payTo: string; payments: number; accounts: number; latest: Tester[]; checkedAt: string;
}

export function createAgentWalletX402(options: { fetch?: typeof fetch; now?: () => number } = {}) {
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const lists = new Map<NetworkName, { value: TesterList; at: number }>();
  const loading = new Map<NetworkName, Promise<TesterList>>();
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

  async function settle(paymentPayload: unknown, payer: string) {
    let answer;
    try {
      const response = await request(FACILITATOR, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: USDC_OFFER }),
      });
      answer = await response.json() as Record<string, unknown>;
      if (typeof answer?.success !== 'boolean') throw new Error(`facilitator answered ${response.status}`);
    } catch {
      return { status: 503, body: { error: 'facilitator_unavailable', message: 'The payment could not be checked. Repeat the same request with the same signature. Do not sign a new payment.' } };
    }
    if (!answer.success || !/^0x[0-9a-f]{64}$/i.test(String(answer.transaction))) {
      const reason = /^[a-z0-9_]{1,80}$/.test(String(answer.errorReason)) ? answer.errorReason : 'unknown';
      return { status: 402, body: { error: 'payment_refused', reason, message: 'The facilitator did not accept this payment. Look at the payment in the wallet before you pay again.' } };
    }
    return { status: 200, body: {
      receipt: 'Agent OS Wallet test', status: 'paid', network: USDC_NETWORK, payer, payTo: USDC_OFFER.payTo,
      amount: '0.010000 USDC', transaction: answer.transaction, paidAt: new Date(now()).toISOString(),
      explorer: `https://sepolia.basescan.org/tx/${answer.transaction}`,
    } };
  }

  async function handleUsdc(req: IncomingMessage, res: ServerResponse) {
    const head = req.method === 'HEAD';
    const url = `${SITE_ORIGIN}${X402_PATH}?network=${USDC_NETWORK}`;
    const offer = { x402Version: 2, resource: { url, description: 'Agent OS Wallet test receipt (Base Sepolia, test money)', mimeType: 'application/json' }, accepts: [USDC_OFFER] };
    const demand = (error: string, body: object) => send(res, 402, { ...offer, error, ...body }, { 'PAYMENT-REQUIRED': encode({ ...offer, error }) }, head);
    const raw = req.headers['payment-signature'];
    if (raw === undefined) {
      return demand('payment_required', { message: 'Sign the offer with the "exact" scheme of x402. Then repeat the request with the header PAYMENT-SIGNATURE. An agent passes the header PAYMENT-REQUIRED to the tool pay_x402 of its wallet.' });
    }
    let payment: any;
    try { payment = typeof raw === 'string' && raw.length <= 8192 ? JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) : null; } catch { payment = null; }
    const { accepted, payload } = payment ?? {};
    const { authorization: a, signature } = payload ?? {};
    const same = (x: unknown, y: string) => typeof x === 'string' && x.toLowerCase() === y.toLowerCase();
    const valid = payment?.x402Version === 2 && /^0x[0-9a-f]{130}$/i.test(signature) && /^0x[0-9a-f]{64}$/i.test(a?.nonce) && /^0x[0-9a-f]{40}$/i.test(a?.from) &&
      accepted?.scheme === USDC_OFFER.scheme && accepted.network === USDC_OFFER.network && accepted.amount === USDC_OFFER.amount && a.value === USDC_OFFER.amount &&
      same(accepted.asset, USDC_OFFER.asset) && same(accepted.payTo, USDC_OFFER.payTo) && same(a.to, USDC_OFFER.payTo);
    if (!valid) return send(res, 400, { error: 'invalid_payment', message: 'The header PAYMENT-SIGNATURE does not hold a signed payment for this offer.' }, {}, head);
    const key = createHash('sha256').update(raw as string).digest('hex');
    let result = settled.get(key);
    if (!result) {
      if (tooBusy()) return send(res, 503, { error: 'busy', message: 'Repeat the same request in a minute. Do not sign a new payment.' }, { 'Retry-After': '60' }, head);
      result = settle(payment, a.from);
      settled.set(key, result);
      if (settled.size > RECEIPTS_KEPT) settled.delete(settled.keys().next().value!);
    }
    const { status, body } = await result;
    if (status !== 200) settled.delete(key);
    if (status === 402) return demand(String(body.error), body);
    send(res, status, body, status === 200
      ? { 'PAYMENT-RESPONSE': encode({ success: true, transaction: body.transaction, network: USDC_OFFER.network, payer: a.from, amount: USDC_OFFER.amount }) }
      : { 'Retry-After': '10' }, head);
  }

  async function loadTesters(network: NetworkName): Promise<TesterList> {
    const { payTo, scan } = NETWORKS[network];
    const all = await read(network, `/v3/accTransactions/${payTo}?limit=1000&order=descending&includeRewards=none&blockTimeFrom=${LIST_FROM}`);
    const paid = (all.transactions as any[]).filter(({ details, origin }) =>
      /^transfer(WithMemo)?$/.test(details?.type) && details.outcome === 'success' && details.transferDestination === payTo &&
      origin?.type === 'account' && isTestAmount(Number(details.transferAmount)));
    return {
      network, payTo, payments: paid.length, accounts: new Set(paid.map(t => t.origin.address)).size,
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

  async function testers(network: NetworkName): Promise<TesterList> {
    const cached = lists.get(network);
    if (cached && now() - cached.at < LIST_TTL_MS) return cached.value;
    let pending = loading.get(network);
    if (!pending) {
      pending = loadTesters(network).then(value => { lists.set(network, { value, at: now() }); return value; })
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
    const usdc = name === USDC_NETWORK && path === X402_PATH;
    if (!usdc && name !== 'mainnet' && name !== 'testnet') {
      send(res, 400, { error: 'unknown_network', message: 'Use mainnet, testnet or base-sepolia.' });
      return true;
    }
    const work = usdc ? handleUsdc(req, res) : path === X402_PATH
      ? handleX402(req, res, name as NetworkName)
      : testers(name as NetworkName).then(
          value => send(res, 200, value, { 'Cache-Control': 'public, max-age=15' }, req.method === 'HEAD'),
          () => send(res, 503, { error: 'chain_unavailable' }, { 'Retry-After': '30' }, req.method === 'HEAD'));
    work.catch(() => { if (!res.headersSent) send(res, 500, { error: 'internal_error', message: 'Repeat the same request. Do not pay again.' }); else res.end(); });
    return true;
  };
}
