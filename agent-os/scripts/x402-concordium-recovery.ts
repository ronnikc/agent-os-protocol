// SPDX-License-Identifier: Apache-2.0
// Exercise the production verifiers against local inputs. No RPC or broadcast.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AccountAddress, CcdAmount, TransactionKindString, type BlockItemSummary } from '@concordium/web-sdk';
import {
  buildX402BuyerProofVerifierUnavailable503, classifyX402BuyerProofHttpResponse,
  computeDeliveryResponseSha256, computeFizzlDeliveryLeafHash, verifyFinalizedTransferSummary,
  verifyFizzlDailyAnchorMemo, verifyFizzlDeliveryMerkleProof, verifyX402PaymentOnChain,
  type FizzlDeliveryProofEnvelope,
} from '../../packages/concordium-commerce/dist/index.js';
import {
  replayDeliveryEvidence, transferFor, trustAnchorOnly, type ConcordiumPack, type RecoveryObservation,
} from './x402-recovery-profile.js';

type FizzlRow = { id: string; executionStatus: string; fixture?: string; expected: Record<string, unknown> };
export type FizzlEvidence = { credit: string; github: string; vectors: FizzlRow[] };

export async function verifyCcdTransfers(c: ConcordiumPack) {
  const [direct, sponsored] = c.profiles;
  const transfer = transferFor(c, direct);
  const nowMs = Date.UTC(2026, 11, 19);
  const rail = { chain: 'ccd:testnet', networkName: 'Concordium Testnet', asset: c.asset, amountDisplay: '5',
    amountUsdEstimate: 0, payTo: c.recipient, scheme: 'exact' as const };
  const verify = (e: typeof transfer) => verifyX402PaymentOnChain({
    rail, nowMs, env: { AGENT_OS_CCD_TESTNET_PROXY_URL: 'https://testnet.invalid' },
    payment: { ...rail, network: rail.chain, txHash: direct.txHash, txEventIndex: e.eventIndex, payer: c.payer },
    fetchImpl: async url => {
      if (String(url) === 'https://testnet.invalid/v0/submissionStatus/' + e.txHash)
        return Response.json({ status: e.status, outcome: e.outcome, sender: e.sender, to: e.recipient, amount: e.amountMicroCcd });
      if (String(url).startsWith('https://testnet.invalid/v3/accTransactions/' + c.recipient + '?'))
        return Response.json({ transactions: [{ transactionHash: e.txHash, blockTime: nowMs / 1000 }] });
      return new Response(null, { status: 404 });
    },
  });
  const result = await verify(transfer);
  assert.equal(result.network, rail.chain);
  assert.equal(result.paymentEventKey, rail.chain + ':' + direct.txHash + '#0');
  assert.equal(result.amountAtomic, c.amountMicroCcd);
  assert.equal(result.sender, c.payer);
  assert.equal(result.recipient, c.recipient);
  const failures: Record<string, RegExp> = {
    'ccd-pending-then-finalized': /PAYMENT_NOT_FINALIZED/, 'ccd-finalized-reject': /PAYMENT_NOT_FINALIZED/,
    'ccd-wrong-transaction': /PAYMENT_ONCHAIN_UNVERIFIED/, 'ccd-wrong-event': /PAYMENT_EVENT_INDEX_MISMATCH/,
    'ccd-wrong-recipient': /PAYMENT_RECIPIENT_MISMATCH/, 'ccd-wrong-amount': /PAYMENT_AMOUNT_INSUFFICIENT/,
    'ccd-wrong-sender': /PAYMENT_PAYER_MISMATCH/,
  };
  for (const row of c.controls.filter(r => r.mode === 'direct')) {
    assert.ok(failures[row.id]);
    await assert.rejects(verify({ ...transfer, ...row.change }), failures[row.id], row.id);
  }

  // This SDK summary matcher consumes already-finalized inputs. The adapter
  // checks finality separately before passing a sponsored summary to it.
  const match = (e: typeof transfer) => verifyFinalizedTransferSummary({
    transactionType: TransactionKindString.Transfer,
    sender: AccountAddress.fromBase58(e.sender),
    transfer: { to: AccountAddress.fromBase58(e.recipient), amount: CcdAmount.fromMicroCcd(BigInt(e.amountMicroCcd)) },
    sponsor: { sponsor: AccountAddress.fromBase58(e.feePayer), cost: CcdAmount.fromMicroCcd(BigInt(e.feeMicroCcd)) },
  } as unknown as BlockItemSummary, {
    payer: c.payer, recipient: c.recipient, sponsor: sponsored.feePayer, asset: c.asset, amount: c.amountMicroCcd,
  });
  const summary = transferFor(c, sponsored);
  assert.ok(match(summary));
  for (const row of c.controls.filter(r => r.mode === 'sponsored')) {
    if (row.change.status || row.change.caller) continue;
    assert.equal(match({ ...summary, ...row.change }), false, row.id);
  }
}

// The FZTI verifier pins the original public key, verifies ML-DSA-65 and
// recomputes the commitment. It runs once, outside the fixture mutation loop.
export async function verifyFizzlAnchor() {
  await import('./verify-fizzl-pq-anchor.js');
}

export function verifyFizzlCases(f: FizzlEvidence, c: ConcordiumPack) {
  assert.equal(f.credit, 'Fizzl (fizzl.eu)');
  assert.equal(f.github, '@Fizzl13');
  assert.deepEqual(f.vectors.map(v => v.id), [
    'fizzl-fzti-v4-trust-only', 'fizzl-fzdl-v1-delivery-recovery', 'fizzl-4767-verifier-unavailable',
  ]);
  for (const row of f.vectors) assert.equal(row.executionStatus, 'executable-ts');
  const [trust, delivery, outage] = f.vectors;
  assert.equal(trust.fixture, 'spec/v1.2/vectors/fizzl-fzti-v4-2026-12-19.json');
  assert.equal(delivery.fixture, 'spec/v1.2/vectors/fizzl-live-delivery-replay.json');
  const { registerData } = JSON.parse(readFileSync(trust.fixture, 'utf8'));
  const memo = Buffer.from(registerData.dataHex, 'hex').subarray(2).toString('utf8');
  const { day, root } = JSON.parse(memo);
  const asDelivery = verifyFizzlDailyAnchorMemo(memo, day, root);
  assert.equal(asDelivery.ok, false);
  assert.deepEqual(trust.expected, { trustAnchorVerified: true, deliveryProven: asDelivery.ok,
    ...trustAnchorOnly(c, registerData.tx) });

  const { envelope: e, responseBody, expectedTx, dailyAnchorMemoJson } = JSON.parse(
    readFileSync(delivery.fixture, 'utf8')) as { envelope: FizzlDeliveryProofEnvelope; responseBody: string;
      expectedTx: string; dailyAnchorMemoJson: string };
  assert.equal(e.record.network, 'ccd:9dd9ca4d19e9393877d2c44b70f89acb');
  assert.equal(e.record.tx, expectedTx);
  assert.equal(expectedTx, 'tx3');
  assert.equal(e.record.status, 200);
  assert.equal(e.record.day, e.day);
  assert.equal(e.key, e.record.fingerprint);
  assert.equal(computeFizzlDeliveryLeafHash(e.key, e.record), e.leaf);
  assert.ok(verifyFizzlDeliveryMerkleProof({ leafHash: e.leaf, path: e.path, expectedRoot: e.root }));
  assert.ok(verifyFizzlDailyAnchorMemo(dailyAnchorMemoJson, e.day, e.root).ok);
  assert.equal(verifyFizzlDeliveryMerkleProof({ leafHash: e.leaf, path: e.path, expectedRoot: root }), false);
  assert.equal(computeDeliveryResponseSha256(responseBody), e.record.body_sha256);
  const { deliveryProofVerified, bodySha256, ...cases } = delivery.expected;
  assert.equal(deliveryProofVerified, true);
  assert.equal(bodySha256, e.record.body_sha256);
  replayDeliveryEvidence(e.record.network, expectedTx, responseBody, cases as Record<string, RecoveryObservation>);

  // A pre-payment #4767 verifier outage differs from unresolved settlement.
  const unavailable = buildX402BuyerProofVerifierUnavailable503(30);
  const classify = (body: object) => classifyX402BuyerProofHttpResponse({
    httpStatus: unavailable.status, responseBodyText: JSON.stringify(body),
    retryAfterHeader: unavailable.headers['retry-after'],
  });
  const decision = classify(unavailable.body);
  assert.equal(decision?.kind, 'buyer_proof_verifier_unavailable');
  assert.deepEqual(outage.expected, { status: unavailable.status, error: decision?.kind,
    action: decision?.action, retryAfterSeconds: decision?.retryAfterSeconds, preserveProof: decision?.preserveProof });
  assert.notEqual(classify({ error: 'payment_unresolved', retry: 'same_payment' })?.kind, decision?.kind);
}
