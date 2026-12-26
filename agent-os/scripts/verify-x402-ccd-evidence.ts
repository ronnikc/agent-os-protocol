// SPDX-License-Identifier: Apache-2.0
// Compare the public first-party records with the pinned plan and repeat the local HTTP cases.
// Synthetic transaction IDs stand in for private references. No chain lookup or signing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type Mode, type Network, networks } from './x402-ccd-chain.js';
import { exercise, manifest, original, sha } from './x402-ccd-delivery.js';

const adapter = 'd6fddc2ebd65b60bd242dd3752343a28d8101f9b';
const runs = {
  testnet: {
    id: '0443b6c1-5db5-4995-acdd-ce37e1dfe7ff', direct: '6930803', sponsored: '8784551',
    digest: '36a0c1ce36bff3aa27087ea6ae75cdb0446fff29076e8dcee60131cac2b5eb74',
  },
  mainnet: {
    id: '6ba88340-945f-4d05-9192-c42bc5460c72', direct: '6942084', sponsored: '8799595',
    digest: '8e97ba694986b2dcf17473da6d47e6b562bb1160abf585e6680677671678a0fa',
  },
};

async function review(net: Network) {
  const run = runs[net];
  const file = new URL('../../spec/conformance/evidence/ccd-4774/' + net + '.json', import.meta.url);
  const raw = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(sha(raw), run.digest, 'Reviewed report changed. Inspect privately before publishing.');
  const plan = manifest(net, adapter, run.id);
  const delivery = (mode: Mode) => original(plan, {
    mode, hash: sha('offline/' + net + '/' + mode), eventIndex: 0,
    height: '0', blockHash: '0'.repeat(64), fee: run[mode],
  });
  const cases = await exercise(plan, { direct: delivery('direct'), sponsored: delivery('sponsored') });
  assert.equal(cases.length, 7);
  for (const row of cases) assert.deepEqual(row.discrepancies, [], row.id);
  const receipts = (['direct', 'sponsored'] as const).map(mode => ({
    mode, finality: 'finalized', amountMicroCcd: networks[net].amount,
    feeMicroCcd: run[mode], chargedTo: mode === 'direct' ? 'buyer' : 'sponsor',
    eventIndex: 0, id: plan.orders[mode].paymentIdentifier,
  }));
  // Compare every public field, including entitlement transitions and all replay digests.
  assert.deepEqual(JSON.parse(raw), {
    ...plan, evidence: 'first-party chain receipts + isolated loopback recovery', independent: false,
    scope: 'Two original payments. Recovery counts cover local merchant replies only. No live provider or refund service.',
    receipts, feeCapMicroCcd: '10000000', originalBuyerTransactions: 2,
    recoveryBalancesAndBuyerNonceUnchanged: true, cases, pass: true,
  });
  console.log('PASS', net, 'first-party report, 7/7 local recovery cases. No live receipt lookup.');
}

await review('testnet');
await review('mainnet');
