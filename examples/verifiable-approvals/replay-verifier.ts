#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline Decision Receipt Replay Verifier (`examples/verifiable-approvals/replay-verifier.ts`).
 *
 * Demonstrates deterministic terms-digest binding: a receipt signed for a refundable €450
 * quote verifies cleanly against the refundable terms and fails when only `refundable` flips.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  verifyDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');

const refundableQuote = {
  title: 'Confirm €450 stay quote',
  category: 'general',
  mandate_ref: 'mandate:travel-eu-2026',
  terms: { amount: '450', currency: 'EUR', nights: 2, refundable: true },
};

const nonRefundableQuote = {
  ...refundableQuote,
  terms: { ...refundableQuote.terms, refundable: false },
};

const refundableDigest = computeRequestTermsDigest(refundableQuote);
const nonRefundableDigest = computeRequestTermsDigest(nonRefundableQuote);

const payload = buildDecisionReceiptPayload({
  request_id: 'req-replay-001',
  lobby_id: 'local-replay',
  decision: 'approved',
  agent_id: 'travel-agent',
  mandate_ref: refundableQuote.mandate_ref,
  terms_digest: refundableDigest,
  decided_by: 'operator:demo',
  decided_at: '2026-12-07T12:00:00.000Z',
});

const receipt = signDecisionReceiptEd25519(payload, {
  privateKey,
  publicKey,
  signerId: 'operator:demo',
});

const matchingCheck = verifyDecisionReceiptEd25519(receipt, {
  expectedPublicKey: publicKey,
  expectedTermsDigest: refundableDigest,
});
const swappedCheck = verifyDecisionReceiptEd25519(receipt, {
  expectedPublicKey: publicKey,
  expectedTermsDigest: nonRefundableDigest,
});

assert.equal(matchingCheck.valid, true, 'Refundable quote receipt must verify against refundable terms');
assert.equal(swappedCheck.valid, false, 'Refundable quote receipt must fail against non-refundable terms');
assert.equal(swappedCheck.reason, 'TERMS_DIGEST_MISMATCH');

console.log(JSON.stringify({
  ok: true,
  refundable_digest: refundableDigest,
  non_refundable_digest: nonRefundableDigest,
  matching_check: matchingCheck,
  swapped_check: swappedCheck,
}, null, 2));
