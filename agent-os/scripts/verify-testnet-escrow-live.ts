// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Opt-in Read-Only Fizzl Testnet Facilitator Probe & Offline Escrow Commitment Dry-Run
 * (`npm run verify-testnet-escrow-live`).
 *
 * NOT part of offline `verify-all` (sends a read-only `GET /supported` to `ccd-facilitator.fizzl.eu`).
 * Does NOT submit on-chain transactions or invoke `/settle` — parses live Testnet facilitator
 * metadata and encodes a deterministic 32-byte PLL-ready commitment & `a0e5` transfer memo locally
 * using synthetic sample Concordium addresses.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  encodeEscrowLockParams,
  probeFacilitatorSupported,
  resolveFacilitatorSelection,
} from '@agent-os-protocol/concordium-commerce';

async function run(): Promise<void> {
  const sel = resolveFacilitatorSelection('fizzl-testnet-sponsored');
  assert.equal(sel.ok, true);
  if (!sel.ok || !sel.baseUrl) throw new Error('Expected fizzl-testnet-sponsored preset');

  console.log(`Probing live Fizzl Testnet facilitator: ${sel.supportedUrl}`);
  const probe = await probeFacilitatorSupported(sel.baseUrl, { timeoutMs: 10_000 });
  assert.equal(probe.ok, true, `Live Fizzl Testnet probe failed: ${probe.error}`);
  const CONCORDIUM_TESTNET_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
  const testnetKind = probe.kinds.find(
    (k) => k.network === 'ccd:testnet' || k.network === CONCORDIUM_TESTNET_CAIP2,
  );
  assert.ok(testnetKind, 'Expected Concordium testnet kind in Fizzl Testnet /supported');

  const sampleBuyer = '3kBx2h5Y2veb4hZgAJWPrr8GvQjmryqxTaBpAiMrUDsHWixw2a';
  const sampleSeller = '4fUk1a1rjx5y8p2vK9mN3qR7sT6uW2xY4zA5bC6dE7fG8hJ9kL';
  const sampleArb = '3mNp4qR5sT6uV7wX8yZ9aB1cD2eF3gH4jK5mN6pQ7rS8tU9vWx';

  const lockPayload = encodeEscrowLockParams({
    escrowId: `esc_live_rehearsal_${Date.now()}`,
    network: 'ccd:testnet',
    buyerAddress: sampleBuyer,
    sellerAddress: sampleSeller,
    assetKind: 'CCD',
    amount: '2500000',
    verifierContractSha256: createHash('sha256').update('sample-verifier-contract').digest('hex'),
    buyerDecisionReceiptDigest: createHash('sha256').update('sample-decision-receipt').digest('hex'),
    arbitrators: [sampleArb],
    arbitratorQuorumM: 1,
    expiresAtUnix: Math.floor(Date.now() / 1000) + 3600,
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: 'read-only-probe-and-offline-commitment-dry-run',
        onChainTxSubmitted: false,
        facilitator: sel.baseUrl,
        feePayer: testnetKind.feePayer,
        operator: probe.operator,
        escrowSchemaAction: lockPayload.entrypoint,
        commitmentHex: lockPayload.commitmentHex,
        memoHex: lockPayload.memoHex,
      },
      null,
      2,
    ),
  );
}

run().catch((err) => {
  console.error('FAIL: verify-testnet-escrow-live:', err);
  process.exit(1);
});
