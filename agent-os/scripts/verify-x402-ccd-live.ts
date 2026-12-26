// SPDX-License-Identifier: Apache-2.0
// Deterministic SDK doubles. Never open a chain connection, touch a wallet or submit a payment.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AccountAddress, BlockHash, TransactionHash, TransactionSummaryType, TransactionKindString, TransactionEventTag,
  TransactionStatusEnum, CcdAmount, type BlockItemStatus,
} from '@concordium/web-sdk';
import {
  networks, validateAccounts, verifySummary, tip, receipt, type Accounts, type Network,
  type Reader, type Mode, type Snapshot,
} from './x402-ccd-chain.js';
import { differences, exercise, original } from './x402-ccd-delivery.js';
import { execute } from './x402-ccd-live.js';

const addr = (n: number) => AccountAddress.fromBuffer(new Uint8Array(32).fill(n).buffer).address;
const account = (n: number) => ({ buyer: addr(n), merchant: addr(n + 1), sponsor: addr(n + 2), maxFeeMicroCcd: '10000' });
const at = Date.now() - 30_000;
const hash = (i: number) => i.toString(16).padStart(64, '0');
const block = (i: number) => BlockHash.fromHexString(hash(i));
const modeHash = (m: Mode) => hash(m === 'direct' ? 101 : 102);

function status(a: Accounts, net: Network, mode: Mode, patch = {}): BlockItemStatus {
  const sponsored = mode === 'sponsored';
  return {
    status: TransactionStatusEnum.Finalized,
    outcome: { blockHash: block(sponsored ? 12 : 11), summary: {
      type: TransactionSummaryType.AccountTransaction, transactionType: TransactionKindString.Transfer,
      hash: TransactionHash.fromHexString(modeHash(mode)), sender: AccountAddress.fromBase58(a.buyer),
      cost: sponsored ? 0n : 5000n, transfer: {
        tag: TransactionEventTag.Transferred, to: AccountAddress.fromBase58(a.merchant),
        amount: CcdAmount.fromMicroCcd(BigInt(networks[net].amount)),
      },
      ...(sponsored ? { sponsor: { sponsor: AccountAddress.fromBase58(a.sponsor), cost: CcdAmount.fromMicroCcd(5000n) } } : {}),
      ...patch,
    } },
  } as unknown as BlockItemStatus;
}

function mock(net: Network, a: Accounts) {
  const state = { height: 10, pending: false, uncertain: false, extraDebit: 0n, nonceOffset: 0n };
  const start = 30_000_000n;
  const count = (h: number) => BigInt(Math.min(2, h - 10));
  const nonce = (h: number) => ({ value: 55n + count(h) + state.nonceOffset });
  const node = {
    async getConsensusStatus() {
      return { genesisBlock: BlockHash.fromHexString(networks[net].genesis),
        lastFinalizedBlock: block(state.height), lastFinalizedBlockHeight: BigInt(state.height) };
    },
    async getBlockInfo(h: BlockHash.Type) {
      const n = parseInt(BlockHash.toHexString(h), 16);
      return { blockHash: h, blockHeight: BigInt(n), blockSlotTime: new Date(at + 1000 * n), finalized: true };
    },
    async getNextAccountNonce(w: AccountAddress.Type) {
      return { allFinal: !state.pending, nonce: w.address === a.buyer ? nonce(state.height) : { value: 1n } };
    },
    async getAccountInfo(w: AccountAddress.Type, h: BlockHash.Type) {
      const n = parseInt(BlockHash.toHexString(h), 16);
      const total = count(n) * BigInt(networks[net].amount);
      const balance = w.address === a.buyer ? start - total - (n > 10 ? 5000n : 0n) - state.extraDebit :
        w.address === a.merchant ? start + total : start - (n > 11 ? 5000n : 0n);
      return { accountAddress: w, accountNonce: w.address === a.buyer ? nonce(n) : { value: 1n },
        accountAmount: { microCcdAmount: balance }, accountAvailableBalance: { microCcdAmount: balance } };
    },
    async getBlockItemStatus(tx: TransactionHash.Type) {
      if (state.uncertain) return { status: TransactionStatusEnum.Committed };
      return status(a, net, TransactionHash.toHexString(tx) === modeHash('direct') ? 'direct' : 'sponsored');
    },
  } as unknown as Reader;
  return { node, state };
}

async function run() {
  const a = account(1), b = account(4);
  const test = mock('testnet', a), main = mock('mainnet', b);
  await assert.rejects(tip(main.node, 'testnet'), /genesis/);
  assert.throws(() => validateAccounts({ ...a, sponsor: AccountAddress.getAlias(AccountAddress.fromBase58(a.buyer), 22).address }));
  validateAccounts({ ...a, maxFeeMicroCcd: '10000000' });
  assert.throws(() => validateAccounts({ ...a, maxFeeMicroCcd: '10000001' }));
  assert.throws(() => validateAccounts({ ...a, unknown: 'not permitted' } as Accounts));
  assert.throws(() => validateAccounts(a, a));
  const valid = status(a, 'testnet', 'direct');
  const direct = (s: BlockItemStatus) => verifySummary(s, 'testnet', a, 'direct', modeHash('direct'));
  assert.equal(direct(valid).fee, '5000');
  for (const patch of [{ transactionType: 'failed' }, { transactionType: 'transferWithMemo' },
    { cost: 0n }, { cost: 10001n }, { hash: TransactionHash.fromHexString(hash(999)) },
    { sender: AccountAddress.fromBase58(a.sponsor) }, { sponsor: {} }]) {
    assert.throws(() => direct(status(a, 'testnet', 'direct', patch)));
  }
  assert.throws(() => direct({ status: TransactionStatusEnum.Received }));
  assert.throws(() => direct(status(b, 'testnet', 'direct')));
  assert.throws(() => direct(status(a, 'mainnet', 'direct')));
  assert.throws(() => direct(status({ ...a, merchant: b.merchant }, 'testnet', 'direct')));
  for (const bad of [{ sponsor: undefined }, { sponsor: { sponsor: AccountAddress.fromBase58(b.sponsor),
    cost: CcdAmount.fromMicroCcd(5000n) } }]) {
    assert.throws(() => verifySummary(status(a, 'testnet', 'sponsored', bad), 'testnet', a, 'sponsored', modeHash('sponsored')));
  }

  const root = mkdtempSync(join(tmpdir(), 'qa647-'));
  const put = (file: string, value: string) => writeFileSync(join(root, file), value);
  const get = (file: string) => readFileSync(join(root, file), 'utf8');
  const commit = 'c'.repeat(40);
  let mainCalls = 0;
  const ctx = { root, commit, connect: (net: Network) => {
    if (net === 'mainnet') mainCalls++;
    return net === 'testnet' ? test.node : main.node;
  } };
  const prepare = (net: Network) => execute(ctx, 'prepare', net, net === 'mainnet');
  const check = (net: Network) => execute(ctx, 'check', net, false);
  const hold = (net: Network) => execute(ctx, 'hold-sponsored', net, false);
  try {
    put('testnet.json', JSON.stringify(a));
    put('mainnet.json', JSON.stringify(b));
    await assert.rejects(prepare('mainnet'));
    put('.qa647.lock', '{}');
    await assert.rejects(prepare('testnet'));
    unlinkSync(join(root, '.qa647.lock'));
    test.state.pending = true;
    await assert.rejects(prepare('testnet'), /Pending/);
    test.state.pending = false;
    for (const net of ['testnet', 'mainnet'] as const) {
      const { state } = net === 'testnet' ? test : main;
      assert.equal((await prepare(net)).state, 'prepared');
      await assert.rejects(prepare(net), /Existing/);
      assert.equal((await check(net)).state, 'awaiting-direct-receipt');
      await assert.rejects(hold(net), /direct payment first/);
      await assert.rejects(execute({ ...ctx, commit: 'e'.repeat(40) }, 'check', net, false), /checkout/);
      put(net + '/direct.tx', modeHash('direct'));
      state.height = 11;
      state.uncertain = true;
      await assert.rejects(check(net), /finalized/);
      state.uncertain = false;
      put(net + '/direct.tx', hash(999));
      await assert.rejects(check(net), /disagreement/);
      put(net + '/direct.tx', modeHash('direct'));
      state.extraDebit = 1n;
      await assert.rejects(check(net), /balance/);
      state.extraDebit = 0n;
      assert.equal((await check(net)).state, 'awaiting-sponsored-receipt');
      if (net === 'testnet') {
        await assert.rejects(prepare('mainnet'));
        // Sponsor unlock failure after buyer signing. Persist a one-way hold even without RPC.
        const offline = { ...ctx, connect: (): never => { throw Error('Unexpected RPC'); } };
        const stop = await execute(offline, 'hold-sponsored', net, false);
        assert.equal(stop.state, 'sponsored-reconciliation-required');
        assert.deepEqual(await hold(net), stop);
        assert.deepEqual(await execute(offline, 'check', net, false), stop);
        await assert.rejects(prepare('mainnet'), /on hold/);
        const file = net + '/sponsored.hold.json';
        const saved = get(file);
        put(file, JSON.stringify({ ...stop, operationId: 'different' }));
        await assert.rejects(check(net), /disagreement/);
        await assert.rejects(hold(net), /disagreement/);
        put(file, saved);
      }
      state.height = 12;
      put(net + '/sponsored.tx', modeHash('direct'));
      await assert.rejects(check(net), /Duplicate/);
      put(net + '/sponsored.tx', modeHash('sponsored'));
      const result = await check(net);
      assert.equal(result.state, 'passed');
      assert.equal('sponsoredHoldRecorded' in result, net === 'testnet');
      await assert.rejects(hold(net), /already recorded/);
      const file = net + '/report.json';
      const raw = get(file);
      const report = JSON.parse(raw);
      for (const privateValue of [...[a,b].flatMap(v => [v.buyer,v.merchant,v.sponsor]),
        modeHash('direct'),modeHash('sponsored')]) assert.ok(!raw.includes(privateValue));
      assert.equal(report.independent, false);
      assert.equal(report.originalBuyerTransactions, 2);
      assert.deepEqual(report.cases.map((c: {observed: {statuses: number[]}}) => c.observed.statuses),
        [[409,200],[409,200],[503],[503,503],[503,202],[404],[404,200]]);
      assert.deepEqual(report.cases[6].entitlements, ['missing','bound']);
      assert.equal(report.cases[6].replayDigests[0], report.cases[6].originalDigest);
      assert.equal(report.cases[5].entitlements[0], 'foreign');
      assert.equal(report.cases[4].replayDigests.length, 0);
      for (const r of report.cases) console.log('offline', net, r.id, r.observed.statuses.join('/'));
      assert.equal((await check(net)).state, 'passed');
      assert.equal(get(file), raw);
      if (net === 'testnet') {
        await assert.rejects(execute(ctx, 'prepare', 'mainnet', false), /owner approval/);
        put(file, '{"pass":true}');
        await assert.rejects(prepare('mainnet'), /disagreement/);
        put(file, raw);
        assert.equal(mainCalls, 0);
      }
    }

    const anchor: Snapshot = JSON.parse(get('testnet/plan.json')).anchor;
    const after: Snapshot = JSON.parse(get('testnet/direct.after.json'));
    const tx = (before: Snapshot, end: Snapshot) => receipt(test.node, 'testnet', a, 'direct', modeHash('direct'), before, end);
    await assert.rejects(tx(after, after), /interval/);
    await assert.rejects(tx({ ...anchor, time: anchor.time - 3600_000 }, after), /one-hour/);
    await assert.rejects(tx(anchor, { ...after, next: anchor.next }), /count/);
    const plan = JSON.parse(get('testnet/plan.json')).plan;
    const paid = await tx(anchor, after);
    const f = original(plan, paid);
    const other = JSON.parse(get('testnet/sponsored.delivery.json'));
    f.storedResponse.bytesUtf8 += 'edited';
    const cases = await exercise(plan, { direct: f, sponsored: other });
    assert.ok(cases[0].discrepancies.includes('originalBytesReplayed'));
    const expected = plan.expectedOutcomes[0].expected;
    for (const k of ['extraCharges','providerCalls','tokens','refunds']) {
      assert.deepEqual(differences(expected, { ...expected, [k]: 1 }), [k]);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
await run();
console.log('PASS #647 offline controlled SDK + loopback merchant. No Testnet or Mainnet calls.');
