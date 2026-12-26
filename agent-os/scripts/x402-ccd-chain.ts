// SPDX-License-Identifier: Apache-2.0
// Read-only Concordium observations. There is no signer, payment submission or RPC URL input.
import assert from 'node:assert/strict';
import {
  AccountAddress, BlockHash, TransactionHash, TransactionStatusEnum, TransactionSummaryType,
  TransactionKindString, TransactionEventTag, type BlockItemStatus,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import {
  TESTNET_GENESIS_HEX, MAINNET_GENESIS_HEX, verifyFinalizedTransferSummary,
} from '../../packages/concordium-commerce/dist/index.js';

export const networks = {
  testnet: { host: 'grpc.testnet.concordium.com', genesis: TESTNET_GENESIS_HEX, amount: '5000000' },
  mainnet: { host: 'grpc.mainnet.concordium.software', genesis: MAINNET_GENESIS_HEX, amount: '1000000' },
} as const;
export type Network = keyof typeof networks;
export type Mode = 'direct' | 'sponsored';
export type Accounts = { buyer: string; merchant: string; sponsor: string; maxFeeMicroCcd: string };
export type Reader = Pick<ConcordiumGRPCNodeClient, 'getConsensusStatus' | 'getAccountInfo' |
  'getNextAccountNonce' | 'getBlockInfo' | 'getBlockItemStatus'>;
export const hashPattern = /^[0-9a-f]{64}$/;
const roles = ['buyer', 'merchant', 'sponsor'] as const;

export function reader(net: Network): Reader {
  return new ConcordiumGRPCNodeClient(networks[net].host, 20000, credentials.createSsl(), { timeout: 15_000 });
}

export function validateAccounts(a: Accounts, previous?: Accounts) {
  assert.deepEqual(Object.keys(a).sort(), ['buyer', 'maxFeeMicroCcd', 'merchant', 'sponsor']);
  assert.ok(typeof a.maxFeeMicroCcd === 'string' && /^[1-9][0-9]{0,7}$/.test(a.maxFeeMicroCcd)
    && BigInt(a.maxFeeMicroCcd) <= 10_000_000n, 'Fee ceiling must be 1..10000000 microCCD per transfer');
  const seen = previous ? roles.map(r => AccountAddress.fromBase58(previous[r])) : [];
  for (const r of roles) {
    assert.equal(typeof a[r], 'string');
    const addr = AccountAddress.fromBase58(a[r]);
    assert.equal(addr.address, a[r]);
    assert.ok(!seen.some(other => AccountAddress.isAlias(other, addr)), 'Use distinct accounts across roles and networks');
    seen.push(addr);
  }
}

export async function tip(node: Reader, net: Network) {
  const consensus = await node.getConsensusStatus();
  assert.equal(BlockHash.toHexString(consensus.genesisBlock), networks[net].genesis, 'Unexpected genesis');
  return { hash: BlockHash.toHexString(consensus.lastFinalizedBlock), height: String(consensus.lastFinalizedBlockHeight) };
}

type Block = { hash: string; height: string; time: number };
export type Snapshot = Block & {
  balances: Record<typeof roles[number], string>; available: Record<typeof roles[number], string>; next: string;
};

async function block(node: Reader, hash: string): Promise<Block> {
  const info = await node.getBlockInfo(BlockHash.fromHexString(hash));
  assert.equal(info.finalized, true);
  assert.equal(BlockHash.toHexString(info.blockHash), hash);
  return { hash, height: String(info.blockHeight), time: info.blockSlotTime.getTime() };
}

// Use a single finalized block across accounts. Refuse pending activity before authorizing the next step.
export async function snapshot(node: Reader, net: Network, a: Accounts, historicalHash?: string): Promise<Snapshot> {
  const head = await tip(node, net);
  const at = await block(node, historicalHash ?? head.hash);
  if (!historicalHash) {
    assert.equal(at.height, head.height);
    assert.ok(Math.abs(Date.now() - at.time) < 120_000, 'Stale finalized block');
  }
  const balances = { buyer: '', merchant: '', sponsor: '' };
  const available = { ...balances };
  let next = '';
  await Promise.all(roles.map(async role => {
    const address = AccountAddress.fromBase58(a[role]);
    const info = await node.getAccountInfo(address, BlockHash.fromHexString(at.hash));
    assert.ok(AccountAddress.equals(info.accountAddress, address), 'Use canonical QA addresses');
    if (!historicalHash) {
      const pending = await node.getNextAccountNonce(address);
      assert.ok(pending.allFinal && pending.nonce.value === info.accountNonce.value, 'Pending transactions. Reconcile first');
    }
    balances[role] = String(info.accountAmount.microCcdAmount);
    available[role] = String(info.accountAvailableBalance.microCcdAmount);
    if (role === 'buyer') next = String(info.accountNonce.value);
  }));
  return { ...at, balances, available, next };
}

export function verifySummary(status: BlockItemStatus, net: Network, a: Accounts, mode: Mode, hash: string) {
  assert.match(hash, hashPattern);
  assert.ok(status.status === TransactionStatusEnum.Finalized, 'Not finalized. Never send again');
  const { blockHash, summary: s } = status.outcome;
  assert.ok(s && s.type === TransactionSummaryType.AccountTransaction &&
    s.transactionType === TransactionKindString.Transfer, 'Require a successful simple native transfer without memo');
  assert.equal(TransactionHash.toHexString(s.hash), hash);
  assert.equal(s.transfer.tag, TransactionEventTag.Transferred);
  assert.equal(s.sender.address, a.buyer);
  assert.equal(s.transfer.to.address, a.merchant);
  const amount = networks[net].amount;
  assert.equal(s.transfer.amount.microCcdAmount, BigInt(amount));
  let fee = s.cost;
  if (mode === 'sponsored') {
    assert.ok(s.sponsor && verifyFinalizedTransferSummary(s, {
      payer: a.buyer, sponsor: a.sponsor, recipient: a.merchant, asset: 'CCD', amount,
    }), 'Missing or wrong sponsor');
    fee = s.sponsor.cost.microCcdAmount;
  } else assert.equal(s.sponsor, undefined, 'Unexpected sponsorship');
  assert.ok(fee > 0n && fee <= BigInt(a.maxFeeMicroCcd), 'Fee outside approved cap');
  return { mode, hash, fee: String(fee), blockHash: BlockHash.toHexString(blockHash), eventIndex: 0 as const };
}

export async function receipt(node: Reader, net: Network, a: Accounts, mode: Mode,
  hash: string, before: Snapshot, after: Snapshot) {
  await tip(node, net);
  const result = verifySummary(await node.getBlockItemStatus(TransactionHash.fromHexString(hash)), net, a, mode, hash);
  const settled = await block(node, result.blockHash);
  assert.ok(BigInt(before.height) < BigInt(settled.height) && BigInt(settled.height) <= BigInt(after.height),
    'Payment outside the reserved interval');
  assert.ok(settled.time >= before.time && settled.time <= before.time + 60 * 60 * 1000, 'Payment outside one-hour window');
  const fee = BigInt(result.fee), amount = BigInt(networks[net].amount);
  assert.equal(BigInt(after.next), BigInt(before.next) + 1n, 'Unexpected buyer transaction count');
  const delta = (role: typeof roles[number]) => BigInt(after.balances[role]) - BigInt(before.balances[role]);
  assert.equal(delta('merchant'), amount, 'Merchant balance mismatch');
  assert.equal(delta('buyer'), -amount - (mode === 'direct' ? fee : 0n), 'Buyer balance mismatch');
  assert.equal(delta('sponsor'), mode === 'direct' ? 0n : -fee, 'Sponsor balance mismatch');
  return { ...result, height: settled.height };
}
export type Receipt = Awaited<ReturnType<typeof receipt>>;
