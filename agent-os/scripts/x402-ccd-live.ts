// SPDX-License-Identifier: Apache-2.0
// Operator CLI. Only public account metadata and transaction IDs are inputs. No wallet access.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  hashPattern, networks, reader, receipt, snapshot, tip, validateAccounts,
  type Accounts, type Mode, type Network, type Reader, type Snapshot,
} from './x402-ccd-chain.js';
import { exercise, manifest, original, sha, type Original } from './x402-ccd-delivery.js';

type Session = { plan: ReturnType<typeof manifest>; accounts: Accounts; anchor: Snapshot;
  requests: ReturnType<typeof requests> };

// Operator handoff only. These are unsigned parameters, never instructions to a signing endpoint.
function requests(plan: ReturnType<typeof manifest>, a: Accounts) {
  const { network, amountMicroCcd } = plan.orders.direct;
  return {
    direct: { network, type: 'transfer', sender: a.buyer, to: a.merchant, amountMicroCcd },
    sponsored: {
      scheme: 'exact', network, payTo: a.merchant, asset: 'CCD', amount: amountMicroCcd,
      maxTimeoutSeconds: 120, extra: { feePayer: a.sponsor },
    },
  };
}
type Context = { root: string; commit: string; connect: (net: Network) => Reader };
const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';
function read<T>(path: string): T {
  assert.ok(lstatSync(path).isFile() && lstatSync(path).size <= 100_000, 'Expected a small regular file');
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as T;
}
function once(path: string, data: unknown) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, json(data)); fsyncSync(fd); } finally { closeSync(fd); }
}
function pin(path: string, data: unknown, existing = false) {
  if (existing || existsSync(path)) assert.deepEqual(read(path), data, 'Journal disagreement. Reconcile, never resend');
  else once(path, data);
}

function load(ctx: Context, net: Network) {
  const dir = join(ctx.root, net);
  assert.ok(lstatSync(dir).isDirectory());
  const session = read<Session>(join(dir, 'plan.json'));
  const { plan, accounts } = session;
  validateAccounts(accounts);
  assert.match(plan.runId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(plan, manifest(net, ctx.commit, plan.runId), 'Use the original reviewed checkout');
  assert.deepEqual(accounts, read(join(ctx.root, net + '.json')), 'Account scope changed');
  assert.deepEqual(session.requests, requests(plan, accounts), 'Unsigned terms changed');
  return session;
}

// A partially signed order must never look like an untouched order on restart.
// This local marker records an operator stop. It makes no assertion about network absence.
function sponsoredHold(session: Session) {
  return {
    state: 'sponsored-reconciliation-required' as const,
    operationId: session.plan.orders.sponsored.operationId,
    planDigest: sha(json(session)),
    action: 'Keep the original signing journal. Reconcile only the original attempt. Never re-sign or resend.',
  };
}

async function verify(ctx: Context, net: Network, historical: boolean) {
  const dir = join(ctx.root, net);
  const session = load(ctx, net);
  const { plan, accounts, anchor } = session;
  const marker = join(dir, 'sponsored.hold.json');
  const held = existsSync(marker);
  if (held) {
    const stop = sponsoredHold(session);
    pin(marker, stop, true);
    if (!existsSync(join(dir, 'sponsored.tx'))) {
      assert.ok(!historical, 'Sponsored order on hold. No Mainnet preparation');
      return stop;
    }
    // A recovered receipt still has to pass all the usual chain and delivery checks.
  }
  const node = ctx.connect(net);
  const frozen = async (s: Snapshot) => {
    const actual = await snapshot(node, net, accounts, s.hash);
    assert.deepEqual(actual, s, 'Finalized checkpoint changed');
    return actual;
  };
  let before = await frozen(anchor);
  const records = [];
  const saved = {} as Record<Mode, Original>;
  const hashes = new Set<string>();
  for (const mode of ['direct', 'sponsored'] as const) {
    const txFile = join(dir, mode + '.tx');
    const lockFile = join(dir, mode + '.bound.json');
    const checkpoint = join(dir, mode + '.after.json');
    const delivery = join(dir, mode + '.delivery.json');
    if (!existsSync(txFile)) {
      assert.ok(!historical && !existsSync(lockFile) && !existsSync(checkpoint) && !existsSync(delivery)
        && !existsSync(join(dir, 'report.json')), 'Restore missing evidence');
      assert.ok(mode !== 'direct' || !existsSync(join(dir, 'sponsored.tx')), 'Direct receipt required first');
      // Absence of a local hash is never proof of non-payment.
      const current = await snapshot(node, net, accounts);
      assert.deepEqual(current.balances, before.balances, 'Activity since checkpoint. Reconcile the original transaction');
      assert.equal(current.next, before.next, 'Buyer nonce changed. Reconcile the original transaction');
      assert.ok(current.time < before.time + 3600_000, 'Window closed. Reconcile the original transaction');
      return { state: 'awaiting-' + mode + '-receipt', deadlineUtc: new Date(before.time + 3600_000).toISOString(),
        action: 'Reconcile wallet history before any action. Never resubmit.' };
    }
    assert.ok(lstatSync(txFile).isFile() && lstatSync(txFile).size < 128);
    const hash = readFileSync(txFile, 'utf8').trim();
    assert.match(hash, hashPattern);
    assert.ok(!hashes.has(hash), 'Duplicate transaction');
    hashes.add(hash);
    // Remember the first ID even if finality fails or the network times out.
    pin(lockFile, { hash, planDigest: sha(json({ plan, accounts, anchor })) }, historical);
    const fresh = !existsSync(checkpoint);
    assert.ok(!historical || !fresh);
    if (fresh && mode === 'direct') assert.ok(!existsSync(join(dir, 'sponsored.tx')), 'Observe direct before sponsoring');
    const after = fresh ? await snapshot(node, net, accounts) : await frozen(read<Snapshot>(checkpoint));
    const tx = await receipt(node, net, accounts, mode, hash, before, after);
    // Store one original response per payment before running any recovery branch.
    // Re-open the durable state rather than handing a new response to a retry.
    const bound = original(plan, tx);
    pin(delivery, bound, historical || !fresh);
    saved[mode] = read<Original>(delivery);
    if (fresh) once(checkpoint, after);
    records.push({ mode, finality: 'finalized', amountMicroCcd: networks[net].amount,
      feeMicroCcd: tx.fee, chargedTo: mode === 'direct' ? 'buyer' : 'sponsor',
      eventIndex: tx.eventIndex, id: plan.orders[mode].paymentIdentifier });
    before = after;
  }

  const cases = await exercise(plan, saved);
  const close = join(dir, 'closing.json');
  const end = historical || existsSync(close) ? await frozen(read<Snapshot>(close)) : await snapshot(node, net, accounts);
  assert.ok(BigInt(end.height) >= BigInt(before.height));
  const unchanged = end.next === before.next &&
    (['buyer', 'merchant', 'sponsor'] as const).every(r => end.balances[r] === before.balances[r]);
  const pass = unchanged && cases.length === 7 && cases.every(row => row.discrepancies.length === 0);
  const report = {
    ...plan, evidence: 'first-party chain receipts + isolated loopback recovery', independent: false,
    scope: 'Two original payments. Recovery counts cover local merchant replies only. No live provider or refund service.',
    receipts: records, feeCapMicroCcd: accounts.maxFeeMicroCcd, originalBuyerTransactions: Number(BigInt(before.next) - BigInt(anchor.next)),
    recoveryBalancesAndBuyerNonceUnchanged: unchanged, cases, pass,
  };
  pin(close, end, historical);
  pin(join(dir, 'report.json'), report, historical);
  assert.ok(pass, 'Discrepancy in report.json. Stop and investigate');
  return { state: 'passed', network: net, cases: cases.length, report: net + '/report.json',
    ...(held ? { sponsoredHoldRecorded: true } : {}) };
}

export async function execute(ctx: Context, action: 'prepare' | 'check' | 'hold-sponsored', net: Network, approved: boolean) {
  const dir = join(ctx.root, net);
  const lock = join(ctx.root, '.qa647.lock');
  once(lock, { pid: process.pid });
  try {
    if (action === 'check') return await verify(ctx, net, false);
    if (action === 'hold-sponsored') {
      const stop = sponsoredHold(load(ctx, net));
      assert.ok(existsSync(join(dir, 'direct.after.json')), 'Verify direct payment first');
      assert.ok(!existsSync(join(dir, 'sponsored.tx')) && !existsSync(join(dir, 'report.json')),
        'Receipt already recorded. Reconcile with check');
      pin(join(dir, 'sponsored.hold.json'), stop);
      return stop;
    }
    assert.ok(!existsSync(dir), 'Existing run. Use check. Do not start another purchase');
    const accounts = read<Accounts>(join(ctx.root, net + '.json'));
    validateAccounts(accounts);
    if (net === 'mainnet') {
      assert.ok(approved, 'Require separate owner approval for two Mainnet transfers and both fee caps');
      validateAccounts(accounts, load(ctx, 'testnet').accounts);
      // Re-verify both Testnet receipts against the pinned Testnet node, balances and seven case results.
      await verify(ctx, 'testnet', true);
    }
    const plan = manifest(net, ctx.commit, randomUUID());
    const anchor = await snapshot(ctx.connect(net), net, accounts);
    const maxFee = BigInt(accounts.maxFeeMicroCcd);
    const buyerTotal = 2n * BigInt(networks[net].amount) + maxFee;
    assert.ok(BigInt(anchor.available.buyer) >= buyerTotal && BigInt(anchor.available.sponsor) >= maxFee,
      'Fund QA accounts before preparation');
    mkdirSync(dir, { mode: 0o700 });
    once(join(dir, 'plan.json'), { plan, accounts, anchor, requests: requests(plan, accounts) });
    return { state: 'prepared', network: net, orders: plan.orders,
      directDeadlineUtc: new Date(anchor.time + 3600_000).toISOString(), maximumBuyerMicroCcd: String(buyerTotal),
      maximumSponsorMicroCcd: String(maxFee), next: 'Review local plan. Only direct first. Do not retry a payment.' };
  } finally { unlinkSync(lock); }
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === 'probe-testnet') {
    const head = await tip(reader('testnet'), 'testnet');
    return { network: 'testnet', genesis: networks.testnet.genesis, finalizedHeight: head.height };
  }
  const [action, net, folder, opt] = args;
  assert.ok(action === 'prepare' || action === 'check' || action === 'hold-sponsored');
  assert.ok(net === 'testnet' || net === 'mainnet');
  const paid = net === 'mainnet' && action === 'prepare';
  assert.ok(paid ? args.length === 4 && opt === '--owner-approved-2x1-ccd-plus-capped-fees' : args.length === 3);
  assert.ok(isAbsolute(folder));
  const root = realpathSync(folder);
  const git = (...a: string[]) => execFileSync('git', a, { encoding: 'utf8' }).trim();
  const repo = realpathSync(git('rev-parse', '--show-toplevel'));
  assert.equal(realpathSync(process.cwd()), repo);
  assert.equal(realpathSync(fileURLToPath(new URL('../../', import.meta.url))), repo);
  const rel = relative(repo, root);
  assert.ok(isAbsolute(rel) || rel.startsWith('..' + sep), 'Keep private run state outside the checkout');
  assert.ok(lstatSync(root).isDirectory());
  if (process.platform !== 'win32') assert.equal(lstatSync(root).mode & 0o077, 0, 'Use a private 0700 directory');
  assert.equal(git('status', '--porcelain'), '', 'Use a clean checkout');
  const commit = git('rev-parse', 'HEAD');
  assert.match(commit, /^[0-9a-f]{40}$/);
  return execute({ root, commit, connect: reader }, action, net, paid);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    // Never serialize SDK errors, identifiers, local paths or caller-provided content.
    const message = error instanceof assert.AssertionError && !error.generatedMessage
      ? error.message.split('\n')[0] : 'Check arguments, local journal, account scope, node availability and finality.';
    console.error('STOP. ' + message + ' Reconcile locally. Do not repeat a payment.');
    process.exitCode = 1;
  });
}
