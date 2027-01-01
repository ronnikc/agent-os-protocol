// SPDX-License-Identifier: Apache-2.0
// A single sponsored purchase for the Fizzl paid-dropped Testnet experiment.
// No URL, network, amount, sponsor, receiver or second authorization can be supplied.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AccountAddress, type AccountSigner } from '@concordium/web-sdk';
import { CONCORDIUM_TESTNET_CAIP2 as network } from '@x402/concordium';
import {
  decodePaymentRequiredHeader, decodePaymentResponseHeader, decodePaymentSignatureHeader, encodePaymentSignatureHeader,
} from '@x402/core/http';
import {
  requestCommerceResource, SpendingLedger, spendingScope, type PaymentSubmission,
} from '../../packages/concordium-commerce/src/index.js';

export const resource = 'https://ccd-facilitator.fizzl.eu/demo/paid-dropped';
export const recipient = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
export const sponsor = '4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6';
const amount = '1000';
const experiment = 'fizzl-sponsored-ccd-dropped-v1';
const binding = Buffer.from(JSON.stringify([experiment, 'GET', resource, network, recipient, sponsor, amount]));
const extension = 'payment-identifier';
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

export class PilotError extends Error {}
export function check(value: unknown, reason: string): asserts value {
  if (!value) throw new PilotError(reason);
}

export type Snapshot = { nonce: string; balance: string; height: string };
export type Chain = {
  snapshot(payer: string, publicKey?: string): Promise<Snapshot>;
  verify(payer: string, transaction: string, before: Snapshot, after: Snapshot): Promise<void>;
};
type Context = {
  dir: string; key: Buffer; chain: Chain; send: typeof fetch; wait?: (ms: number) => Promise<void>;
};
type Ticket = {
  payment: string; payer: string; before: Snapshot; reservation: string; created: number; signatures: number;
};
type First = 'connection_lost' | 502 | 'unobserved';
const options = (timeout: number): RequestInit => ({
  method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeout),
});
export async function quote(send: typeof fetch) {
  const response = await send(resource, options(20_000));
  await response.body?.cancel();
  const header = response.headers.get('PAYMENT-REQUIRED');
  check(response.status === 402 && !response.redirected && header && header.length <= 16_384, 'Expected 402 challenge');
  const q = decodePaymentRequiredHeader(header);
  const ext = q.extensions?.[extension] as { info?: { required?: boolean } } | undefined;
  const a = q.accepts?.[0];
  check(network === 'ccd:4221332d34e1694168c2a0c0b3fd0f27' && q.x402Version === 2 &&
    q.resource?.url === resource && ext?.info?.required === true && Array.isArray(q.accepts) &&
    q.accepts.length === 1 && a?.network === network && a.asset === 'CCD' && a.scheme === 'exact' &&
    a.amount === amount && a.payTo === recipient && a.extra?.feePayer === sponsor &&
    a.maxTimeoutSeconds === 120, 'Unapproved Testnet terms or missing required identifier');
  return { header, terms: { resource, network, recipient, sponsor, asset: 'CCD', amountMicroCcd: amount, requiredIdentifier: true } };
}

function save(ctx: Context, name: string, value: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', ctx.key, iv);
  cipher.setAAD(Buffer.concat([binding, Buffer.from(name)]));
  const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  const fd = openSync(join(ctx.dir, name), 'wx', 0o600);
  try {
    writeFileSync(fd, Buffer.concat([iv, cipher.getAuthTag(), data]));
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function load(ctx: Context, name: string) {
  const data = readFileSync(join(ctx.dir, name));
  const cipher = createDecipheriv('aes-256-gcm', ctx.key, data.subarray(0, 12));
  cipher.setAAD(Buffer.concat([binding, Buffer.from(name)]));
  cipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString());
}

function ledger(ctx: Context) {
  mkdirSync(ctx.dir, { recursive: true, mode: 0o700 });
  const dir = lstatSync(ctx.dir);
  check(dir.isDirectory() && (process.platform === 'win32' || (dir.mode & 0o077) === 0), 'Use a private QA directory');
  return new SpendingLedger(join(ctx.dir, 'ledger.json'));
}

function paid(ctx: Context, payment: string) {
  return ctx.send(resource, { ...options(90_000), headers: { 'PAYMENT-SIGNATURE': payment } });
}

export async function purchase(ctx: Context, payer: string, publicKey: string, signer: AccountSigner) {
  const accountAddress = AccountAddress.fromBase58(payer);
  check(![recipient, sponsor].some(a => AccountAddress.isAlias(accountAddress, AccountAddress.fromBase58(a))),
    'Use a dedicated Testnet buyer');
  const { header } = await quote(ctx.send);
  const before = await ctx.chain.snapshot(payer, publicKey);
  const book = ledger(ctx);
  const id = 'pay_' + randomUUID();
  let reservation = '';
  let submission: Readonly<PaymentSubmission> | undefined;
  let signatures = 0;
  let dispatched = false;
  let lost = false;
  const result = await requestCommerceResource({
    resource, network, payer, recipient, sponsor, asset: 'CCD', maxAmount: BigInt(amount),
  }, {
    async authorize() {
      // Reserve before the first signer call. A crash leaves the order held, even across UTC days.
      save(ctx, 'reserved', { id });
      reservation = book.reserve(spendingScope(network, payer, 'CCD'), experiment, 1000n, 1000n);
      return { accountAddress, signer: {
        getSignatureCount: () => signer.getSignatureCount(),
        sign(bytes) {
          check(++signatures === 1 && signer.getSignatureCount() === 1n, 'Only one buyer signature allowed');
          return signer.sign(bytes);
        },
      } };
    },
    recordSubmission(s) {
      check(s.nonce === before.nonce, 'Buyer nonce changed');
      book.recordSubmission(reservation, s);
      submission = s;
    },
    // The expected first response is lost. Only the finalized-chain path below can confirm the ledger.
    async verifySettlement() { return false; },
  }, async (url, init) => {
    check(String(url) === resource && init?.method === 'GET', 'Unexpected commerce request');
    const raw = new Headers(init.headers).get('PAYMENT-SIGNATURE');
    if (!raw) return new Response(null, { status: 402, headers: { 'PAYMENT-REQUIRED': header } });
    check(!dispatched && submission && signatures === 1, 'Unexpected payment dispatch');
    const signed = decodePaymentSignatureHeader(raw);
    const payment = encodePaymentSignatureHeader({
      ...signed, extensions: { [extension]: { info: { required: true, id } } },
    });
    const ticket: Ticket = { payment, payer, before, reservation, created: Date.now(), signatures };
    save(ctx, 'ticket', ticket);
    dispatched = true;
    try { return await paid(ctx, payment); }
    catch (error) { lost = true; throw error; }
  });
  check(dispatched, 'Stopped before dispatch. Reconcile the reservation');
  const status = result.response?.status;
  await result.response?.body?.cancel();
  if (!lost && status !== 502) {
    save(ctx, 'stop', { status });
    throw new PilotError('Unexpected initial HTTP ' + status + '. Reconcile without signing again');
  }
  save(ctx, 'first', lost ? 'connection_lost' : 502);
  return recover(ctx);
}

async function readBody(res: Response) {
  const chunks: Buffer[] = [];
  let size = 0;
  if (!res.body) return Buffer.alloc(0);
  for await (const bytes of res.body) {
    size += bytes.length;
    check(size <= 65_536, 'Oversize answer');
    chunks.push(Buffer.from(bytes));
  }
  return Buffer.concat(chunks);
}

async function answer(ctx: Context, ticket: Ticket) {
  const res = await paid(ctx, ticket.payment);
  if (res.status !== 200) {
    const retry = res.headers.get('retry-after');
    let busy = false;
    if (res.status === 409) {
      try { busy = JSON.parse((await readBody(res)).toString()).error === 'operation_in_flight'; }
      catch { /* Unknown conflicts are terminal. */ }
    } else await res.body?.cancel();
    if (busy && retry && /^[1-9][0-9]{0,3}$/.test(retry)) {
      save(ctx, 'busy-' + randomUUID(), Date.now() + Number(retry) * 1000);
      throw new PilotError('HTTP 409. Wait ' + retry + ' seconds before manual recovery');
    }
    if (res.status === 409) save(ctx, 'stop', { status: 409 });
    throw new PilotError('Recovery HTTP ' + res.status + '. Hold the reservation');
  }
  const receipt = res.headers.get('PAYMENT-RESPONSE');
  check(receipt && receipt.length <= 16_384, 'Missing settlement receipt');
  const r = decodePaymentResponseHeader(receipt);
  check(r.success === true && r.network === network && r.payer === ticket.payer &&
    typeof r.transaction === 'string' && /^[0-9a-f]{64}$/.test(r.transaction), 'Receipt mismatch');
  const body = await readBody(res);
  const data = JSON.parse(body.toString());
  check(data.paid === true && data.recovered === true && data.payer === ticket.payer &&
    data.transaction === r.transaction, 'Recovered answer mismatch');
  return { body, receipt, transaction: r.transaction };
}

export async function recover(ctx: Context) {
  const book = ledger(ctx);
  check(!existsSync(join(ctx.dir, 'stop')), 'Terminal response. Reconcile without replay');
  const ticket: Ticket = load(ctx, 'ticket');
  const first: First = existsSync(join(ctx.dir, 'first')) ? load(ctx, 'first') : 'unobserved';
  for (const f of readdirSync(ctx.dir).filter(n => n.startsWith('busy-'))) {
    check(Date.now() >= load(ctx, f), 'Respect Retry-After');
  }
  const fresh = () => check(Date.now() >= ticket.created && Date.now() - ticket.created < 3_600_000, 'Recovery window expired');
  fresh();
  await (ctx.wait ?? delay)(2100);
  const observe = async () => {
    const s = await ctx.chain.snapshot(ticket.payer);
    check(BigInt(s.nonce) === BigInt(ticket.before.nonce) + 1n &&
      BigInt(ticket.before.balance) - BigInt(s.balance) === 1000n, 'Await one finalized debit. Use recover only');
    return s;
  };
  // If a transport failure happened before submission, never turn recovery into a first spend.
  await observe();
  fresh();
  const a = await answer(ctx, ticket);
  const evidence = { receipt: a.receipt, hash: digest(a.body) };
  if (!existsSync(join(ctx.dir, 'answer'))) save(ctx, 'answer', evidence);
  const prior = load(ctx, 'answer');
  check(prior.receipt === a.receipt && prior.hash === evidence.hash, 'Changed answer across recovery');
  fresh();
  const b = await answer(ctx, ticket);
  check(a.receipt === b.receipt && a.body.equals(b.body), 'Changed receipt or answer');
  await ctx.chain.verify(ticket.payer, a.transaction, ticket.before, await observe());
  book.confirm(ticket.reservation, a.transaction);
  return {
    adapter: 'agent-os-fizzl-testnet/1', challenge: 402, requiredIdentifier: true, firstPaidResponse: first,
    recoveryStatus: 200, repeatStatus: 200, samePaymentHeader: true, sameReceipt: true, sameRecoveredBytes: true,
    signatureCount: ticket.signatures, finalizedBuyerTransfers: 1, buyerDebitMicroCcd: amount, sponsorPaidFee: true,
    answerSha256: evidence.hash,
  };
}
