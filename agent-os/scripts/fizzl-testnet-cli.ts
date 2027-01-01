// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AccountAddress, BlockHash, buildAccountSigner, TransactionHash, TransactionStatusEnum,
  TransactionKindString, TransactionSummaryType, TransactionEventTag,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { LocalConcordiumVault } from '../../packages/local-wallet/src/vault.js';
import { TESTNET_GENESIS_HEX, verifyFinalizedTransferSummary } from '../../packages/concordium-commerce/src/index.js';
import { check, PilotError, purchase, quote, recipient, recover, sponsor, type Chain } from './fizzl-testnet.js';

export function testnetChain(node: Pick<ConcordiumGRPCNodeClient, 'getConsensusStatus' | 'getBlockInfo' |
  'getAccountInfo' | 'getNextAccountNonce' | 'getBlockItemStatus'>): Chain {
  return {
    async snapshot(payer, publicKey) {
      const head = await node.getConsensusStatus();
      check(BlockHash.toHexString(head.genesisBlock) === TESTNET_GENESIS_HEX, 'Wrong chain');
      const address = AccountAddress.fromBase58(payer);
      const [block, info, next] = await Promise.all([
        node.getBlockInfo(head.lastFinalizedBlock), node.getAccountInfo(address, head.lastFinalizedBlock),
        node.getNextAccountNonce(address),
      ]);
      check(block.finalized && String(block.blockHeight) === String(head.lastFinalizedBlockHeight) &&
        Math.abs(Date.now() - block.blockSlotTime.getTime()) < 120_000, 'Stale finalized block');
      check(info.accountAddress.address === payer && next.allFinal && next.nonce.value === info.accountNonce.value,
        'Require an idle canonical buyer');
      if (publicKey !== undefined) {
        const keys = info.accountCredentials[0]?.value.contents.credentialPublicKeys;
        check(info.accountThreshold === 1 && keys?.threshold === 1 && keys.keys[0]?.verifyKey === publicKey &&
          info.accountAvailableBalance.microCcdAmount >= 1000n, 'Require a funded Testnet buyer with matching key');
      }
      return { nonce: String(info.accountNonce.value), balance: String(info.accountAmount.microCcdAmount),
        height: String(block.blockHeight) };
    },
    async verify(payer, hash, before, after) {
      const status = await node.getBlockItemStatus(TransactionHash.fromHexString(hash));
      check(status?.status === TransactionStatusEnum.Finalized, 'Receipt is not finalized');
      const { blockHash, summary: s } = status.outcome;
      check(s?.type === TransactionSummaryType.AccountTransaction && s.transactionType === TransactionKindString.Transfer &&
        TransactionHash.toHexString(s.hash) === hash && s.transfer.tag === TransactionEventTag.Transferred &&
        verifyFinalizedTransferSummary(s, { payer, sponsor, recipient, asset: 'CCD', amount: '1000' }),
      'Wrong transfer or sponsor');
      const b = await node.getBlockInfo(blockHash);
      check(b.finalized && BigInt(b.blockHeight) > BigInt(before.height) &&
        BigInt(b.blockHeight) <= BigInt(after.height), 'Transfer outside the observation interval');
    },
  };
}

export async function fizzlTestnet(args: string[]) {
  try {
    if (args.length === 1 && args[0] === 'quote') return (await quote(fetch)).terms;
    const run = args.length === 2 && args[0] === 'run' && args[1] === '--approve-1000-microccd';
    check(run || (args.length === 1 && args[0] === 'recover'),
      'Usage: agent-os pay fizzl-testnet quote | run --approve-1000-microccd | recover');
    check(!process.env.CI && !process.stdin.isTTY, 'Use private stdin outside CI');
    const input = JSON.parse(readFileSync(0, 'utf8'));
    check(typeof input.recoveryKeyHex === 'string' && /^[0-9a-f]{64}$/.test(input.recoveryKeyHex),
      'Require a separate random 32-byte recovery key');
    const dir = join(homedir(), '.agent-os', 'fizzl-testnet-4774');
    const ctx = { dir, key: Buffer.from(input.recoveryKeyHex, 'hex'), send: fetch,
      chain: testnetChain(new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000,
        credentials.createSsl(), { timeout: 30_000 })) };
    if (!run) return await recover(ctx);
    const vault = new LocalConcordiumVault({ vaultPath: join(dir, 'buyer.vault.json') });
    check(vault.getStatus().network === 'testnet' && typeof input.passphrase === 'string', 'Testnet QA vault required');
    try {
      const status = vault.unlock(input.passphrase);
      const a = status.accounts.find(a => a.address === status.activeAccountAddress);
      check(a?.status === 'confirmed' && a.network === 'testnet', 'Require a confirmed Testnet account');
      const { hdWallet } = vault.getUnlockedHdWallet('testnet');
      const indices = [a.ipIdentity, a.identityIndex, a.credNumber] as const;
      const pub = hdWallet.getAccountPublicKey(...indices).toString('hex');
      check(pub === a.publicKeyHex, 'Testnet vault key mismatch');
      return await purchase(ctx, a.address, pub, buildAccountSigner(hdWallet.getAccountSigningKey(...indices).toString('hex')));
    } finally { vault.lock(); }
  } catch (err) {
    // Do not let provider, vault or SDK errors echo secrets or response data to the terminal.
    if (err instanceof PilotError) throw err;
    throw new PilotError('Testnet pilot stopped. Check the private journal and reconcile before proceeding');
  }
}
