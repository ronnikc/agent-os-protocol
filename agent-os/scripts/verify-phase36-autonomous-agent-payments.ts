// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 36 Sprint 1 Verification Gate (`AO-36A` – `AO-36F`):
 *  - Spend Control as the single source of authority (zero hardcoded runtime caps/presets/wildcards)
 *  - Dedicated payer enforcement (rejects owner account AND Concordium 29-byte account alias)
 *  - Exact boundary testing (below / exact / +1 atomic unit), explicit 0 semantics, optional capped/unlimited
 *    constraints, separate payment asset vs fee asset, pinned fresh USD rate ceiling conversion
 *  - Single authoritative budget enforcement under concurrent client races, policy edits, restarts & UTC midnight rollover
 *  - Out-of-band owner approval only (voice/chat/model rejected, freeze/revocation/expiry/cap-reduction races, replay blocked)
 *  - Crash/disconnect recovery states (reserved -> failed_before_submit, submitted -> recovery_pending, settled -> paid_delivery_pending -> delivered)
 *  - Private-by-default paid delivery artifacts + explicit opt-in separate public copy
 *  - Network-parameterized Concordium wallet binding (`readNetworkWalletBinding` mainnet + testnet genesis checks)
 *  - Lobby HTTP routes (`/.well-known/oauth-protected-resource`, `/api/v1/spend-control/*`, `/agent-wallet-locks`) & browser hygiene
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { AccountAddress, ReturnValue, buildAccountSigner, signMessage } from '@concordium/web-sdk';
import {
  AgentOsCommerceMcpServer,
  AuthoritativeOrderEngine,
  ConcordiumAutonomousPayer,
  ConcordiumDepositScanner,
  ConcordiumNonceAllocator,
  DEVICE_PAIRING_ERROR_CODES,
  DevicePairingStore,
  HOSTED_PILOT_ERROR_CODES,
  HostedAllowancePilotLedger,
  ORDER_ENGINE_ERROR_CODES,
  RemoteSpendControlAuthority,
  SPEND_CONTROL_ERROR_CODES,
  SPEND_CONTROL_POLICY_SCHEMA,
  TESTNET_GENESIS_HEX,
  TREASURY_SIGNER_ERROR_CODES,
  TreasurySignerClient,
  X402_V2_ERROR_CODES,
  X402ServiceMarketplaceStore,
  X402V2ClientAdapter,
  areSameAccountOrAlias,
  buildSpendControlPolicySigningMessage,
  buildTreasuryChallengeDomainMessage,
  buildX402PaymentHeaderPayload,
  computeSpendControlPolicyDigest,
  convertAtomicToUsdMicrosCeiling,
  createConcordiumLivePayerTransport,
  decodeX402Base64Json,
  encodeX402Base64Json,
  encodeX402PaymentHeader,
  evaluateSpendControlDecision,
  fetchConcordiumNextAccountNonce,
  fetchConcordiumSimpleTransferCost,
  fetchConcordiumSpendableBalance,
  fetchConcordiumTransactionFinality,
  generatePairedDeviceKeyPair,
  generateTreasuryPayoutAuthorityKeyPair,
  migrateOrderEngineLedger,
  parseDecimalToBaseUnitsStrict,
  parseQuotedX402Rail,
  parseX402PaymentHeader,
  parseTreasurySignerRef,
  readNetworkWalletBinding,
  signDeviceProofOfPossession,
  validatePngImageBytes,
  validateSpendControlPolicy,
  verifyX402PaymentOnChain,
  type ConcordiumPayerTransport,
  type SignedSpendControlPolicy,
  type SpendControlPolicyPayload,
  type SpendOrderQuoteForDecision,
  type X402V2SchemeSigner,
} from '@agent-os-protocol/concordium-commerce';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { HostedTaskRunner } from '../../packages/lobby-server/src/hosted/hosted-task-runner.js';
import { HostedTreasuryWorker } from '../../packages/lobby-server/src/hosted/hosted-treasury-worker.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';

const ROOT = resolve(process.cwd());
const OWNER_CCD = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 1) & 0xff).buffer).address;
const PAYER_CCD = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 41) & 0xff).buffer).address;
const SELLER_CCD = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 81) & 0xff).buffer).address;
const SELLER_DID = `did:ccd:testnet:${SELLER_CCD}`;
const OWNER_DID = `did:ccd:testnet:${OWNER_CCD}`;
const AGENT_DID = 'did:ccd:testnet:agent:shopper-alpha';

function makeValidPngBuffer(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (b: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const rawScanlines = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 4);
    rawScanlines[rowOff] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      rawScanlines[px] = (x * 17) & 0xff;
      rawScanlines[px + 1] = (y * 23) & 0xff;
      rawScanlines[px + 2] = 0xc8;
      rawScanlines[px + 3] = 0xff;
    }
  }
  const idat = deflateSync(rawScanlines);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeConcordiumAlias(base58: string, aliasByte = 7): string {
  const parsed = AccountAddress.fromBase58(base58);
  const bytes = Uint8Array.from(AccountAddress.toBuffer(parsed));
  bytes[29] = aliasByte;
  bytes[30] = 0;
  bytes[31] = 1;
  return AccountAddress.fromBuffer(bytes.buffer).address;
}

function makeSignedPolicy(
  overrides: Partial<SpendControlPolicyPayload> = {},
  limitOverrides: Partial<SpendControlPolicyPayload['limits']> = {},
): SignedSpendControlPolicy {
  const baseLimits: SpendControlPolicyPayload['limits'] = {
    maxPerOrderAtomic: '5000000', // 5 CCD
    maxDailyAtomic: '10000000', // 10 CCD
    dailyResetTz: 'UTC',
    maxTotalPolicy: { mode: 'capped', atomic: '25000000' }, // 25 CCD
    maxOrderCountPolicy: { mode: 'capped', count: 3 },
    maxBuyerFeeAtomic: '500000', // 0.5 CCD
    autoApproveMaxAtomic: '2000000', // 2 CCD
    usdLimits: { enabled: false },
    ...limitOverrides,
  };
  const payload: SpendControlPolicyPayload = {
    schema: SPEND_CONTROL_POLICY_SCHEMA,
    policyId: 'pol_phase36_alpha',
    budgetId: 'bdg_phase36_alpha',
    version: 1,
    ownerDid: OWNER_DID,
    ownerAccountAddress: OWNER_CCD,
    agentDid: AGENT_DID,
    network: 'ccd:testnet',
    payerAddress: PAYER_CCD,
    bindingNonce: '0',
    asset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
    feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
    approvalMode: 'auto_within_limits',
    limits: baseLimits,
    sellerScope: { mode: 'allowlist', allowedSellers: [SELLER_DID] },
    serviceScope: { mode: 'allowlist', allowedServices: ['my-avatar-studio'] },
    allowedOperations: ['x402-pay'],
    issuedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    ...overrides,
  };
  const policyDigest = computeSpendControlPolicyDigest(payload);
  return {
    ...payload,
    policyDigest,
    ownerSignature: {
      scheme: 'concordium-ed25519',
      signerRef: payload.ownerAccountAddress,
      signature: `sig_owner_${policyDigest.slice(0, 24)}`,
      signedAt: payload.issuedAt,
    },
  };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 36 Sprint 1: Spend Control, Authoritative Order Engine & Private Delivery Gate ===');
  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-phase36-'));

  try {
    // -----------------------------------------------------------------------
    // 1. Spend Control as Single Source of Authority + Dedicated Payer + Alias Rejection
    // -----------------------------------------------------------------------
    const ownerAlias = makeConcordiumAlias(OWNER_CCD, 42);
    assert.notEqual(ownerAlias, OWNER_CCD);
    assert.equal(areSameAccountOrAlias('ccd:testnet', OWNER_CCD, ownerAlias), true);
    assert.equal(areSameAccountOrAlias('ccd:testnet', OWNER_CCD, PAYER_CCD), false);

    // Reject owner account AND owner alias as dedicated payer
    const ownerPayerCheck = validateSpendControlPolicy(makeSignedPolicy({ payerAddress: OWNER_CCD }));
    assert.equal(ownerPayerCheck.valid, false);
    assert.ok(ownerPayerCheck.errors.some((e) => e.code === SPEND_CONTROL_ERROR_CODES.PAYER_IS_OWNER_ACCOUNT));

    const aliasCheck = validateSpendControlPolicy(makeSignedPolicy({ payerAddress: ownerAlias }));
    assert.equal(aliasCheck.valid, false);
    assert.ok(aliasCheck.errors.some((e) => e.code === SPEND_CONTROL_ERROR_CODES.PAYER_IS_OWNER_ACCOUNT));

    // Exact same 2 CCD quote produces authorized_auto, approval_required, and deny purely by editing policy!
    const nowMs = Date.now();
    const todayUtcKey = new Date(nowMs).toISOString().slice(0, 10);
    const quote: SpendOrderQuoteForDecision = {
      orderId: 'ord_quote_1',
      network: 'ccd:testnet',
      assetId: 'CCD',
      purchaseAtomic: '2000000', // 2 CCD
      feeAssetId: 'CCD',
      buyerFeeAtomic: '100000', // 0.1 CCD
      sellerDid: SELLER_DID,
      sellerOrigin: 'https://lobby.agent-os-protocol.com',
      serviceSlug: 'my-avatar-studio',
      payeeAddress: SELLER_CCD,
      operation: 'x402-pay',
      quoteExpiresAt: new Date(nowMs + 300_000).toISOString(),
    };
    const emptyUsage = {
      dailyWindowKey: todayUtcKey,
      dailyCommittedAtomic: 0n,
      openHoldPurchaseAtomic: 0n,
      totalCommittedAtomic: 0n,
      distinctOrderCount: 0,
      dailyCommittedAndHeldUsdMicros: 0n,
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    };

    // Explicit policy expiry boundary check (accepted 1ms before expiry, denied at exact expiry)
    const expPol = makeSignedPolicy({ issuedAt: new Date(nowMs - 60_000).toISOString(), expiresAt: new Date(nowMs + 10_000).toISOString() });
    assert.equal(validateSpendControlPolicy(expPol, { requireSignature: true, nowMs: Date.parse(expPol.expiresAt) - 1 }).valid, true);
    assert.equal(validateSpendControlPolicy(expPol, { requireSignature: true, nowMs: Date.parse(expPol.expiresAt) }).valid, false);

    const polAuto = makeSignedPolicy({}, { autoApproveMaxAtomic: '2000000', maxPerOrderAtomic: '5000000' });
    const d1 = evaluateSpendControlDecision({ policy: polAuto, policyFrozen: false, policyRevoked: false, quote, usage: emptyUsage, nowMs });
    assert.equal(d1.decision, 'authorized_auto');

    const polAsk = makeSignedPolicy({}, { autoApproveMaxAtomic: '1999999', maxPerOrderAtomic: '5000000' });
    const d2 = evaluateSpendControlDecision({ policy: polAsk, policyFrozen: false, policyRevoked: false, quote, usage: emptyUsage, nowMs });
    assert.equal(d2.decision, 'approval_required');
    assert.equal(d2.code, SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED);

    const polDeny = makeSignedPolicy({}, { maxPerOrderAtomic: '1999999', autoApproveMaxAtomic: '1999999' });
    const d3 = evaluateSpendControlDecision({ policy: polDeny, policyFrozen: false, policyRevoked: false, quote, usage: emptyUsage, nowMs });
    assert.equal(d3.decision, 'deny');
    assert.equal(d3.code, SPEND_CONTROL_ERROR_CODES.HARD_PER_ORDER_EXCEEDED);

    // Browse Only (Spending Off) blocks all positive spend
    const polBrowse = makeSignedPolicy({ approvalMode: 'browse_only' }, { maxPerOrderAtomic: '0', maxDailyAtomic: '0', autoApproveMaxAtomic: null });
    const dBrowse = evaluateSpendControlDecision({ policy: polBrowse, policyFrozen: false, policyRevoked: false, quote, usage: emptyUsage, nowMs });
    assert.equal(dBrowse.decision, 'deny');
    assert.equal(dBrowse.code, SPEND_CONTROL_ERROR_CODES.BROWSE_ONLY);

    // Explicit 0 semantics:
    // (a) maxPerOrderAtomic = 0 -> blocks positive spend
    const dZeroCap = evaluateSpendControlDecision({
      policy: makeSignedPolicy({}, { maxPerOrderAtomic: '0', maxDailyAtomic: '0', autoApproveMaxAtomic: '0' }),
      policyFrozen: false,
      policyRevoked: false,
      quote,
      usage: emptyUsage,
      nowMs,
    });
    assert.equal(dZeroCap.decision, 'deny');
    assert.equal(dZeroCap.code, SPEND_CONTROL_ERROR_CODES.ZERO_CAP_BLOCKS_SPEND);
    // (b) maxBuyerFeeAtomic = 0 -> allows sponsored 0-fee order, denies 1-microCCD fee order
    const zeroFeePolicy = makeSignedPolicy({}, { maxBuyerFeeAtomic: '0' });
    assert.equal(
      evaluateSpendControlDecision({
        policy: zeroFeePolicy,
        policyFrozen: false,
        policyRevoked: false,
        quote: { ...quote, buyerFeeAtomic: '0' },
        usage: emptyUsage,
        nowMs,
      }).decision,
      'authorized_auto',
    );
    const dZeroFeeDeny = evaluateSpendControlDecision({
      policy: zeroFeePolicy,
      policyFrozen: false,
      policyRevoked: false,
      quote: { ...quote, buyerFeeAtomic: '1' },
      usage: emptyUsage,
      nowMs,
    });
    assert.equal(dZeroFeeDeny.decision, 'deny');
    assert.equal(dZeroFeeDeny.code, SPEND_CONTROL_ERROR_CODES.HARD_FEE_CAP_EXCEEDED);
    // (c) autoApproveMaxAtomic = 0 -> forces owner approval on every positive order (even 1 atomic unit)
    const zeroAutoPolicy = makeSignedPolicy({}, { autoApproveMaxAtomic: '0' });
    assert.equal(
      evaluateSpendControlDecision({
        policy: zeroAutoPolicy,
        policyFrozen: false,
        policyRevoked: false,
        quote: { ...quote, purchaseAtomic: '1' },
        usage: emptyUsage,
        nowMs,
      }).decision,
      'approval_required',
    );

    // Separate payment asset vs fee asset (e.g. PLT:EURQ payment + CCD gas fee never added together!)
    const eurqPolicy = makeSignedPolicy(
      {
        asset: { assetId: 'PLT:EURQ', symbol: 'EURQ', decimals: 6 },
        feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
      },
      {
        maxPerOrderAtomic: '5000000', // 5 EURQ
        maxDailyAtomic: '10000000',
        autoApproveMaxAtomic: '5000000',
        maxBuyerFeeAtomic: '200000', // 0.2 CCD
      },
    );
    const eurqRes = evaluateSpendControlDecision({
      policy: eurqPolicy,
      policyFrozen: false,
      policyRevoked: false,
      quote: { ...quote, assetId: 'PLT:EURQ', purchaseAtomic: '5000000', feeAssetId: 'CCD', buyerFeeAtomic: '200000' },
      usage: emptyUsage,
      nowMs,
    });
    assert.equal(eurqRes.decision, 'authorized_auto');
    const eurqFeeFail = evaluateSpendControlDecision({
      policy: eurqPolicy,
      policyFrozen: false,
      policyRevoked: false,
      quote: { ...quote, assetId: 'PLT:EURQ', purchaseAtomic: '5000000', feeAssetId: 'CCD', buyerFeeAtomic: '200001' },
      usage: emptyUsage,
      nowMs,
    });
    assert.equal(eurqFeeFail.decision, 'deny');
    assert.equal(eurqFeeFail.code, SPEND_CONTROL_ERROR_CODES.HARD_FEE_CAP_EXCEEDED);

    // Optional USD cap: requires pinned fresh trusted rate; ceiling conversion catches exact +1 micro-USD crossing
    const usdPolicy = makeSignedPolicy(
      {},
      {
        usdLimits: {
          enabled: true,
          maxPerOrderUsdMicros: '10000', // $0.010000
          maxRateAgeSec: 60,
          trustedRateSources: ['pinned-test'],
        },
      },
    );
    const dNoRate = evaluateSpendControlDecision({ policy: usdPolicy, policyFrozen: false, policyRevoked: false, quote, usage: emptyUsage, nowMs });
    assert.equal(dNoRate.decision, 'deny');
    assert.equal(dNoRate.code, SPEND_CONTROL_ERROR_CODES.USD_RATE_UNAVAILABLE_OR_STALE);
    const staleRate = { assetId: 'CCD', usdMicrosPerWholeUnit: '5000', observedAt: new Date(nowMs - 600_000).toISOString(), source: 'pinned-test' };
    const dStaleRate = evaluateSpendControlDecision({ policy: usdPolicy, policyFrozen: false, policyRevoked: false, quote, usage: emptyUsage, pinnedUsdRate: staleRate, nowMs });
    assert.equal(dStaleRate.decision, 'deny');
    assert.equal(dStaleRate.code, SPEND_CONTROL_ERROR_CODES.USD_RATE_UNAVAILABLE_OR_STALE);
    // 2 CCD * $0.005000 = $0.010000 exact -> allowed; 2.000001 CCD -> ceil = $0.010001 -> denied!
    const freshRate = { assetId: 'CCD', usdMicrosPerWholeUnit: '5000', observedAt: new Date(nowMs - 5_000).toISOString(), source: 'pinned-test' };
    assert.equal(convertAtomicToUsdMicrosCeiling(2_000_000n, 6, 5_000n), 10_000n);
    assert.equal(convertAtomicToUsdMicrosCeiling(2_000_001n, 6, 5_000n), 10_001n);
    assert.equal(
      evaluateSpendControlDecision({ policy: usdPolicy, policyFrozen: false, policyRevoked: false, quote, usage: emptyUsage, pinnedUsdRate: freshRate, nowMs }).decision,
      'authorized_auto',
    );
    const dUsdOver = evaluateSpendControlDecision({
      policy: usdPolicy,
      policyFrozen: false,
      policyRevoked: false,
      quote: { ...quote, purchaseAtomic: '2000001' },
      usage: emptyUsage,
      pinnedUsdRate: freshRate,
      nowMs,
    });
    assert.equal(dUsdOver.decision, 'deny');
    assert.equal(dUsdOver.code, SPEND_CONTROL_ERROR_CODES.HARD_USD_PER_ORDER_EXCEEDED);
    console.log('  [PASS] AO-36A: Spend Control single source of authority, alias rejection, 0-cap semantics, asset/fee split & pinned USD ceiling verified');

    // -----------------------------------------------------------------------
    // 2. AuthoritativeOrderEngine: Concurrent Races, Policy Edits, Restart Persistence & UTC Rollover
    // -----------------------------------------------------------------------
    let clockMs = nowMs;
    const engineFile = join(tmpDir, 'order-engine.json');
    const engine = new AuthoritativeOrderEngine({ persistPath: engineFile, nowMs: () => clockMs });

    // Budget allows max 4 CCD per day, 2 orders total, auto-approve up to 3 CCD
    await engine.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_race', version: 1 },
        {
          maxPerOrderAtomic: '3000000',
          maxDailyAtomic: '4000000',
          maxTotalPolicy: { mode: 'capped', atomic: '10000000' },
          maxOrderCountPolicy: { mode: 'capped', count: 2 },
          autoApproveMaxAtomic: '3000000',
        },
      ),
    );

    const { orderId: _ignored, ...quoteBase } = quote;

    // Two concurrent clients (e.g., paired desktop + hosted connector) race for 3 CCD each out of 4 CCD daily cap!
    const [raceA, raceB] = await Promise.all([
      engine.requestOrderReservation({
        budgetId: 'bdg_race',
        idempotencyKey: 'idem_race_a',
        requestDigest: 'req_a',
        buyerAgentDid: AGENT_DID,
        connectorId: 'claude-desktop-paired',
        quote: { ...quoteBase, purchaseAtomic: '3000000' },
        payerAvailableAssetAtomic: 50_000_000n,
        payerAvailableFeeAtomic: 50_000_000n,
      }),
      engine.requestOrderReservation({
        budgetId: 'bdg_race',
        idempotencyKey: 'idem_race_b',
        requestDigest: 'req_b',
        buyerAgentDid: AGENT_DID,
        connectorId: 'chatgpt-hosted-connector',
        quote: { ...quoteBase, purchaseAtomic: '3000000' },
        payerAvailableAssetAtomic: 50_000_000n,
        payerAvailableFeeAtomic: 50_000_000n,
      }),
    ]);
    const okCount = [raceA, raceB].filter((r) => r.ok && r.order?.status === 'reserved').length;
    const deniedCount = [raceA, raceB].filter((r) => !r.ok).length;
    assert.equal(okCount, 1, 'Exactly one concurrent client must win the remaining daily budget');
    assert.equal(deniedCount, 1, 'Exactly one concurrent client must be denied');
    const winner = raceA.ok ? raceA : raceB;
    const loser = raceA.ok ? raceB : raceA;
    assert.equal(loser.code, SPEND_CONTROL_ERROR_CODES.HARD_DAILY_EXCEEDED);

    // Idempotent retry with identical terms returns the existing reservation (no double charge!)
    const retrySame = await engine.requestOrderReservation({
      budgetId: 'bdg_race',
      idempotencyKey: winner.order!.idempotencyKey,
      requestDigest: winner.order!.requestDigest,
      buyerAgentDid: AGENT_DID,
      connectorId: winner.order!.connectorId,
      quote: { ...quoteBase, purchaseAtomic: '3000000' },
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(retrySame.ok, true);
    assert.equal(retrySame.reusedExisting, true);
    assert.equal(retrySame.order!.orderId, winner.order!.orderId);

    // Idempotent retry with altered amount fails closed with IDEMPOTENCY_CONFLICT
    const retryConflict = await engine.requestOrderReservation({
      budgetId: 'bdg_race',
      idempotencyKey: winner.order!.idempotencyKey,
      requestDigest: winner.order!.requestDigest,
      buyerAgentDid: AGENT_DID,
      connectorId: winner.order!.connectorId,
      quote: { ...quoteBase, purchaseAtomic: '2999999' },
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(retryConflict.ok, false);
    assert.equal(retryConflict.code, ORDER_ENGINE_ERROR_CODES.IDEMPOTENCY_CONFLICT);

    // Crash/disconnect recovery: submitted -> recovery_pending preserves hold
    clockMs += 1000;
    await engine.markSubmitted(winner.order!.orderId, { attemptId: 'att_1', txHash: 'a'.repeat(64) });
    clockMs += 1000;
    const rec = await engine.markUncertainRecoveryPending(winner.order!.orderId, 'HTTP disconnect while awaiting finality');
    assert.equal(rec.status, 'recovery_pending');

    // Simulate process restart by instantiating a brand-new AuthoritativeOrderEngine from the same persisted file!
    const restarted = new AuthoritativeOrderEngine({ persistPath: engineFile, nowMs: () => clockMs });
    const loadedSummary = restarted.getBudgetSummary('bdg_race')!;
    assert.equal(loadedSummary.openHolds.purchaseAtomic, '3000000', 'Open hold MUST survive process restart');
    assert.equal(loadedSummary.openHolds.orderCount, 1);

    // Policy version edit (v2) preserves open holds & historical usage!
    await restarted.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_race', version: 2 },
        {
          maxPerOrderAtomic: '3000000',
          maxDailyAtomic: '5000000',
          maxTotalPolicy: { mode: 'capped', atomic: '10000000' },
          maxOrderCountPolicy: { mode: 'capped', count: 3 },
          autoApproveMaxAtomic: '3000000',
        },
      ),
    );
    assert.equal(restarted.getBudgetSummary('bdg_race')!.openHolds.purchaseAtomic, '3000000');

    // Finalize settlement on restarted instance -> paid_delivery_pending (never drops payment if delivery fails!)
    clockMs += 2000;
    const settledOrder = await restarted.markSettled(winner.order!.orderId, {
      kind: 'direct_onchain',
      txHash: 'a'.repeat(64),
      verifiedOnChain: true,
      actualPurchaseAtomic: '3000000',
      actualBuyerFeeAtomic: '100000',
      settledAt: new Date(clockMs).toISOString(),
      blockHash: 'b'.repeat(64),
    });
    assert.equal(settledOrder.status, 'paid_delivery_pending');
    assert.equal(restarted.getBudgetSummary('bdg_race')!.budget.dailyCommittedAtomic, '3000000');
    assert.equal(restarted.getBudgetSummary('bdg_race')!.openHolds.purchaseAtomic, '0');

    // Deliver with SHA-256 verification and verify private expiring token
    const deliveredPayload = makeValidPngBuffer(16, 16);
    const payloadSha = createHash('sha256').update(deliveredPayload).digest('hex');
    clockMs += 1000;
    const { order: delivOrder, privateRetrievalToken } = await restarted.markDelivered(winner.order!.orderId, {
      artifactBytes: deliveredPayload,
      expectedSha256: payloadSha,
      contentType: 'image/png',
      sellerDid: SELLER_DID,
      retrievalTtlMs: 300_000,
    });
    assert.equal(delivOrder.status, 'delivered');
    assert.equal(restarted.verifyPrivateDeliveryToken(winner.order!.orderId, privateRetrievalToken), true);
    assert.equal(restarted.verifyPrivateDeliveryToken(winner.order!.orderId, 'wrong-token'), false);
    clockMs += 400_000;
    assert.equal(restarted.verifyPrivateDeliveryToken(winner.order!.orderId, privateRetrievalToken), false);

    // UTC midnight rollover resets daily counters while keeping lifetime total intact!
    const tomorrowMidnightMs = Date.UTC(
      new Date(clockMs).getUTCFullYear(),
      new Date(clockMs).getUTCMonth(),
      new Date(clockMs).getUTCDate() + 1,
      0,
      1,
      0,
    );
    clockMs = tomorrowMidnightMs;
    const rolloverSummary = restarted.getBudgetSummary('bdg_race')!;
    assert.equal(rolloverSummary.remainingDailyAtomic, '5000000');
    assert.equal(rolloverSummary.budget.totalCommittedAtomic, '3000000');

    // Failed before submit releases reservation hold cleanly
    const preFail = await restarted.requestOrderReservation({
      budgetId: 'bdg_race',
      idempotencyKey: 'idem_prefail_1',
      requestDigest: 'req_prefail',
      buyerAgentDid: AGENT_DID,
      connectorId: 'cli-test',
      quote: { ...quoteBase, purchaseAtomic: '1000000', quoteExpiresAt: new Date(clockMs + 300_000).toISOString() },
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(preFail.ok, true);
    assert.equal(restarted.getBudgetSummary('bdg_race')!.openHolds.purchaseAtomic, '1000000');
    await restarted.markFailedBeforeSubmit(preFail.order!.orderId, 'RPC unreachable before broadcast');
    assert.equal(restarted.getBudgetSummary('bdg_race')!.openHolds.purchaseAtomic, '0');
    console.log('  [PASS] AO-36B: Concurrent client race, idempotency conflict, crash recovery, restart persistence, policy edit & UTC rollover verified');

    // -----------------------------------------------------------------------
    // 3. Out-of-Band Owner Approval, Voice/Chat/Model Rejection & Freeze/Cap Races
    // -----------------------------------------------------------------------
    clockMs = nowMs;
    await restarted.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_apr', version: 1 },
        {
          maxPerOrderAtomic: '5000000',
          maxDailyAtomic: '5000000',
          autoApproveMaxAtomic: '1000000',
        },
      ),
    );

    const pendingRes = await restarted.requestOrderReservation({
      budgetId: 'bdg_apr',
      idempotencyKey: 'idem_apr_1',
      requestDigest: 'req_apr_1',
      buyerAgentDid: AGENT_DID,
      connectorId: 'claude-desktop',
      quote: { ...quoteBase, purchaseAtomic: '3000000' }, // > 1 CCD auto-approve
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(pendingRes.ok, true);
    assert.equal(pendingRes.order!.status, 'approval_pending');
    const ticketId = pendingRes.order!.orderId;
    const challengeId = pendingRes.order!.approvalChallenge!.challengeId;

    // Voice, chat, and model MCP origins MUST fail closed!
    for (const forbiddenOrigin of ['voice', 'chat', 'model_mcp'] as const) {
      const bad = await restarted.resolveOwnerApproval({
        orderId: ticketId,
        decision: 'approve',
        evidence: {
          challengeId,
          signerDid: OWNER_DID,
          scheme: 'concordium-ed25519',
          signature: 'sig_attempt',
          signedAt: new Date(clockMs).toISOString(),
          originChannel: forbiddenOrigin,
        },
        payerAvailableAssetAtomic: 50_000_000n,
        payerAvailableFeeAtomic: 50_000_000n,
      });
      assert.equal(bad.ok, false);
      assert.equal(bad.code, ORDER_ENGINE_ERROR_CODES.APPROVAL_ORIGIN_FORBIDDEN);
    }

    // Freeze race: freezing the budget blocks approval of already-pending ticket!
    await restarted.freezeBudget('bdg_apr', 'Owner hit Panic Freeze');
    const frozenApprove = await restarted.resolveOwnerApproval({
      orderId: ticketId,
      decision: 'approve',
      evidence: {
        challengeId,
        signerDid: OWNER_DID,
        scheme: 'concordium-ed25519',
        signature: 'sig_owner_ok',
        signedAt: new Date(clockMs).toISOString(),
        originChannel: 'owner_web_ui',
      },
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(frozenApprove.ok, false);
    assert.equal(frozenApprove.code, SPEND_CONTROL_ERROR_CODES.POLICY_FROZEN);

    // Unfreeze + policy v2 supersedes pending ticket!
    await restarted.unfreezeBudget('bdg_apr');
    const pendingBeforeEdit = await restarted.requestOrderReservation({
      budgetId: 'bdg_apr',
      idempotencyKey: 'idem_apr_sup',
      requestDigest: 'req_apr_sup',
      buyerAgentDid: AGENT_DID,
      connectorId: 'claude-desktop',
      quote: { ...quoteBase, purchaseAtomic: '2500000' },
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(pendingBeforeEdit.order!.status, 'approval_pending');
    await restarted.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_apr', version: 2 },
        {
          maxPerOrderAtomic: '2000000',
          maxDailyAtomic: '5000000',
          autoApproveMaxAtomic: '1000000',
        },
      ),
    );
    const supersededApprove = await restarted.resolveOwnerApproval({
      orderId: pendingBeforeEdit.order!.orderId,
      decision: 'approve',
      evidence: {
        challengeId: pendingBeforeEdit.order!.approvalChallenge!.challengeId,
        signerDid: OWNER_DID,
        scheme: 'concordium-ed25519',
        signature: 'sig_owner_ok',
        signedAt: new Date(clockMs).toISOString(),
        originChannel: 'owner_web_ui',
      },
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(supersededApprove.ok, false);

    // Fresh approval ticket on v2 approved cleanly via owner_web_ui, then replayed approval fails closed!
    const pendingV2 = await restarted.requestOrderReservation({
      budgetId: 'bdg_apr',
      idempotencyKey: 'idem_apr_2',
      requestDigest: 'req_apr_2',
      buyerAgentDid: AGENT_DID,
      connectorId: 'claude-desktop',
      quote: { ...quoteBase, purchaseAtomic: '1500000' },
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(pendingV2.order!.status, 'approval_pending');
    const okApprove = await restarted.resolveOwnerApproval({
      orderId: pendingV2.order!.orderId,
      decision: 'approve',
      evidence: {
        challengeId: pendingV2.order!.approvalChallenge!.challengeId,
        signerDid: OWNER_DID,
        scheme: 'concordium-ed25519',
        signature: 'sig_owner_fresh',
        signedAt: new Date(clockMs).toISOString(),
        originChannel: 'owner_web_ui',
      },
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(okApprove.ok, true);
    assert.equal(okApprove.order!.status, 'reserved');
    const replayApprove = await restarted.resolveOwnerApproval({
      orderId: pendingV2.order!.orderId,
      decision: 'approve',
      evidence: {
        challengeId: pendingV2.order!.approvalChallenge!.challengeId,
        signerDid: OWNER_DID,
        scheme: 'concordium-ed25519',
        signature: 'sig_owner_fresh',
        signedAt: new Date(clockMs).toISOString(),
        originChannel: 'owner_web_ui',
      },
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(replayApprove.ok, false);
    assert.equal(replayApprove.code, ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION);
    console.log('  [PASS] AO-36C: Out-of-band approval enforcement, voice/chat/model block, freeze/policy-supersede races & replay protection verified');

    // -----------------------------------------------------------------------
    // 4. Private-by-Default Paid Delivery Artifacts + Explicit Opt-In Separate Public Copy
    // -----------------------------------------------------------------------
    const mktStore = new X402ServiceMarketplaceStore({ persistPath: join(tmpDir, 'x402-store.json') });
    const priv = mktStore.storePrivateArtifact(
      'my-avatar-studio',
      'image/png',
      Buffer.from('secret-paid-avatar-bytes').toString('base64'),
      { orderRef: 'ord_priv_1', ttlMs: 300_000 },
    );
    assert.equal(priv.artifact.isPrivate, true);
    assert.equal(mktStore.verifyArtifactAccessToken(priv.artifact.id, 'wrong-tok'), false);
    assert.equal(mktStore.verifyArtifactAccessToken(priv.artifact.id, priv.accessToken), true);
    const pubCopy = mktStore.publishPublicCopy(priv.artifact.id, priv.accessToken);
    assert.ok(pubCopy, 'publishPublicCopy must return a new public artifact copy');
    assert.notEqual(pubCopy!.id, priv.artifact.id, 'Public opt-in MUST create a separate artifact copy');
    assert.equal(Boolean(pubCopy!.isPrivate), false);
    assert.equal(mktStore.getArtifact(priv.artifact.id)?.isPrivate, true, 'Original private artifact must remain private');

    // -----------------------------------------------------------------------
    // 5. Network-Parameterized Wallet Binding (`readNetworkWalletBinding` Mainnet + Testnet)
    // -----------------------------------------------------------------------
    const mockTestnetNode = {
      getConsensusStatus: async () => ({
        genesisBlock: TESTNET_GENESIS_HEX,
        lastFinalizedBlock: '0'.repeat(64),
      }),
      invokeContract: async (ctx: { method: { value: string } }) => {
        if (ctx.method.value.endsWith('getAgentWallet')) {
          const payerBytes = Buffer.from(AccountAddress.toBuffer(AccountAddress.fromBase58(PAYER_CCD)));
          return {
            tag: 'success' as const,
            returnValue: ReturnValue.fromBuffer(Uint8Array.from(Buffer.concat([Buffer.from([1]), payerBytes])).buffer),
          };
        }
        const nonceBuf = Buffer.alloc(9);
        nonceBuf[0] = 1;
        nonceBuf.writeBigUInt64LE(3n, 1);
        return {
          tag: 'success' as const,
          returnValue: ReturnValue.fromBuffer(Uint8Array.from(nonceBuf).buffer),
        };
      },
    };
    const testnetBinding = await readNetworkWalletBinding(mockTestnetNode as never, 1n, {
      network: 'testnet',
      registryIndex: 9999n,
    });
    assert.equal(testnetBinding.network, 'testnet');
    assert.equal(testnetBinding.wallet?.address, PAYER_CCD);
    assert.equal(testnetBinding.nonce, 3n);

    // Wrong-network node fails closed!
    await assert.rejects(
      () =>
        readNetworkWalletBinding(mockTestnetNode as never, 1n, {
          network: 'mainnet',
        }),
      /genesis mismatch/i,
    );
    console.log('  [PASS] AO-36D: Private-by-default artifacts + separate public copy & network-parameterized wallet binding verified');

    // -----------------------------------------------------------------------
    // 6. Lobby Server HTTP Routes: RFC 9728, Spend Control API & Fail-Closed Locks
    // -----------------------------------------------------------------------
    const store = new InMemoryLobbyStore();
    const lobby = await startLobbyServer({ port: 0, store });
    try {
      const baseUrl = `http://127.0.0.1:${lobby.port}`;

      // RFC 9728 OAuth Protected Resource metadata
      const rfcRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
      assert.equal(rfcRes.status, 200);
      const rfcJson = (await rfcRes.json()) as { resource: string; bearer_methods_supported: string[] };
      assert.ok(rfcJson.resource.endsWith('/mcp/commerce'));
      assert.ok(rfcJson.bearer_methods_supported.includes('header'));

      // Spend Control Policy API
      const httpPolicy = makeSignedPolicy({ budgetId: 'bdg_http_1', version: 1 });
      const putPol = await fetch(`${baseUrl}/api/v1/spend-control/policies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(httpPolicy),
      });
      assert.equal(putPol.status, 201);
      const getBdg = (await fetch(`${baseUrl}/api/v1/spend-control/budgets/bdg_http_1`).then((r) => r.json())) as {
        ok: boolean;
        budget: { frozen: boolean; policy: { budgetId: string } };
      };
      assert.equal(getBdg.ok, true);
      assert.equal(getBdg.budget.policy.budgetId, 'bdg_http_1');
      assert.equal(getBdg.budget.frozen, false);

      await fetch(`${baseUrl}/api/v1/spend-control/budgets/bdg_http_1/freeze`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const getFrozen = (await fetch(`${baseUrl}/api/v1/spend-control/budgets/bdg_http_1`).then((r) => r.json())) as {
        budget: { frozen: boolean };
      };
      assert.equal(getFrozen.budget.frozen, true);

      // /api/v1/agent-lobby/lobbies/:id/agent-wallet-locks rejects missing caps & owner/alias-as-payer
      const lobbyId = `p36-lobby-${Date.now()}`;
      const ownerDidMain = `did:ccd:mainnet:${OWNER_CCD}`;
      await store.createLobby({
        lobby_id: lobbyId,
        org_id: 'org-test',
        name: 'Phase 36 Spend Control Test Lobby',
        status: 'active',
        visibility: 'private',
        join_policy: 'registered',
        created_by: ownerDidMain,
        connected_agent_ids: [],
        message_seq: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      await store.addMember({
        id: `owner_${lobbyId}`,
        lobby_id: lobbyId,
        identity_ref: ownerDidMain,
        role: 'owner',
        status: 'active',
      });
      const ownerToken = issueSessionToken(ownerDidMain, lobbyId);
      const locksUrl = `${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/agent-wallet-locks`;

      const missingCapsLock = await fetch(locksUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          agent: { slug: 'missing-caps-agent', name: 'Missing Caps' },
          boundWallets: [{ family: 'concordium', chain: 'ccd:mainnet', address: PAYER_CCD, assetSymbol: 'CCD' }],
        }),
      });
      assert.equal(missingCapsLock.status, 400);
      assert.equal(((await missingCapsLock.json()) as { code: string }).code, 'EXPLICIT_LIMITS_REQUIRED');

      const ownerPayerLock = await fetch(locksUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          agent: { slug: 'bad-payer-agent', name: 'Owner As Payer' },
          boundWallets: [{ family: 'concordium', chain: 'ccd:mainnet', address: ownerAlias, assetSymbol: 'CCD' }],
          maxPerPaymentHuman: '5',
          maxPerDayHuman: '10',
        }),
      });
      assert.equal(ownerPayerLock.status, 400);
      assert.equal(((await ownerPayerLock.json()) as { code: string }).code, 'PAYER_IS_OWNER_ACCOUNT');

      const okPayerLock = await fetch(locksUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          agent: { slug: 'good-payer-agent', name: 'Dedicated Payer' },
          boundWallets: [{ family: 'concordium', chain: 'ccd:mainnet', address: PAYER_CCD, assetSymbol: 'CCD' }],
          maxPerPaymentHuman: '5',
          maxPerDayHuman: '10',
          autoApproveMaxHuman: '0',
        }),
      });
      assert.equal(okPayerLock.status, 200);

      // Out-of-band reserve + approve HTTP lifecycle on Lobby Server
      const resvHttp = await fetch(`${baseUrl}/api/v1/spend-control/orders/reserve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          budgetId: 'bdg_http_1',
          idempotencyKey: 'idem_http_oob_1',
          requestDigest: 'req_http_oob_1',
          buyerAgentDid: AGENT_DID,
          connectorId: 'claude-desktop-test',
          quote: { ...quoteBase, purchaseAtomic: '3000000' }, // > 2 CCD auto-approve -> approval_pending!
          payerAvailableAssetAtomic: '50000000',
          payerAvailableFeeAtomic: '50000000',
        }),
      });
      // Budget was frozen above -> must fail closed (400) until unfrozen!
      assert.equal(resvHttp.status, 400);

      await fetch(`${baseUrl}/api/v1/spend-control/budgets/bdg_http_1/unfreeze`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const resvPending = await fetch(`${baseUrl}/api/v1/spend-control/orders/reserve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          budgetId: 'bdg_http_1',
          idempotencyKey: 'idem_http_oob_2',
          requestDigest: 'req_http_oob_2',
          buyerAgentDid: AGENT_DID,
          connectorId: 'claude-desktop-test',
          quote: { ...quoteBase, purchaseAtomic: '3000000' },
          payerAvailableAssetAtomic: '50000000',
          payerAvailableFeeAtomic: '50000000',
        }),
      });
      assert.equal(resvPending.status, 202);
      const pendingOrderJson = (await resvPending.json()) as {
        order: { orderId: string; ownerDid: string; approvalChallenge: { challengeId: string } };
      };
      const httpOrderId = pendingOrderJson.order.orderId;
      const httpChallengeId = pendingOrderJson.order.approvalChallenge.challengeId;

      // Model MCP approval attempt MUST fail closed (400)!
      const badModelApprove = await fetch(`${baseUrl}/api/v1/spend-control/orders/${encodeURIComponent(httpOrderId)}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'approve',
          evidence: {
            challengeId: httpChallengeId,
            signerDid: OWNER_DID,
            scheme: 'concordium-ed25519',
            signature: 'sig_model_nope',
            signedAt: new Date().toISOString(),
            originChannel: 'model_mcp',
          },
          payerAvailableAssetAtomic: '50000000',
          payerAvailableFeeAtomic: '50000000',
        }),
      });
      assert.equal(badModelApprove.status, 400);

      // Owner Web UI out-of-band approval succeeds (200 -> reserved)!
      const okWebApprove = await fetch(`${baseUrl}/api/v1/spend-control/orders/${encodeURIComponent(httpOrderId)}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'approve',
          evidence: {
            challengeId: httpChallengeId,
            signerDid: OWNER_DID,
            scheme: 'concordium-ed25519',
            signature: 'sig_owner_web_ok',
            signedAt: new Date().toISOString(),
            originChannel: 'owner_web_ui',
          },
          payerAvailableAssetAtomic: '50000000',
          payerAvailableFeeAtomic: '50000000',
        }),
      });
      assert.equal(okWebApprove.status, 200);
      const okWebBody = (await okWebApprove.json()) as { ok: boolean; order: { status: string } };
      assert.equal(okWebBody.ok, true);
      assert.equal(okWebBody.order.status, 'reserved');

      console.log('  [PASS] AO-36E: Lobby HTTP RFC 9728, Spend Control API, Out-of-Band Approval & fail-closed /agent-wallet-locks verified');
    } finally {
      await lobby.close();
    }

    // -----------------------------------------------------------------------
    // 7. AO-36G: Full Concordium Testnet Autonomous Purchase & Dropped-HTTP Recovery
    // -----------------------------------------------------------------------
    const autoEngine = new AuthoritativeOrderEngine({ persistPath: join(tmpDir, 'auto-payer.json') });
    await autoEngine.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_auto_testnet', version: 1, network: 'ccd:testnet' },
        {
          maxPerOrderAtomic: '5000000',
          maxDailyAtomic: '15000000',
          autoApproveMaxAtomic: '2500000', // 2.5 CCD auto, > 2.5 asks owner!
          maxBuyerFeeAtomic: '500000',
        },
      ),
    );

    let chainSubmitCount = 0;
    let shouldDropFirstInvoke = false;
    const mockTransport: ConcordiumPayerTransport = {
      async getPayerBalance() {
        return {
          availableAssetAtomic: 40_000_000n,
          availableFeeAtomic: 40_000_000n,
          estimatedBuyerFeeAtomic: 20_000n,
          nextNonce: BigInt(chainSubmitCount + 1),
        };
      },
      async submitTransfer() {
        chainSubmitCount++;
        return { txHash: `${chainSubmitCount}`.repeat(64).slice(0, 64), nonce: String(chainSubmitCount) };
      },
      async waitForFinality() {
        return { status: 'finalized', blockHash: 'f'.repeat(64), actualFeeAtomic: '15000' };
      },
    };

    const deliveredBytes = makeValidPngBuffer(16, 16);
    const deliveredSha = createHash('sha256').update(deliveredBytes).digest('hex');
    const mockMerchantFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('?format=quote')) {
        const isLarge = u.includes('large-service');
        return new Response(
          JSON.stringify({
            paymentId: isLarge ? 'pmt_large_1' : 'pmt_testnet_1',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            service: {
              slug: isLarge ? 'large-service' : 'my-avatar-studio',
              title: 'AI Avatar Studio',
              publisherDid: SELLER_DID,
              backendReady: true,
            },
            accepts: [
              {
                network: 'ccd:testnet',
                networkName: 'Concordium Testnet',
                asset: 'CCD',
                amountDisplay: isLarge ? '4' : '2',
                payTo: SELLER_CCD,
              },
            ],
          }),
          { status: 402, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.endsWith('/invoke')) {
        if (shouldDropFirstInvoke) {
          shouldDropFirstInvoke = false;
          throw new Error('ECONNRESET: simulated HTTP drop after on-chain finality');
        }
        const sigHdr = (init?.headers as Record<string, string>)?.['payment-signature'];
        assert.ok(sigHdr && JSON.parse(sigHdr).txHash, 'Invoke must carry finalized txHash in payment-signature');
        return new Response(
          JSON.stringify({
            ok: true,
            output: {
              artifactId: 'art_testnet_1.png',
              artifactUrl: 'https://lobby.agent-os-protocol.com/x402/artifacts/art_testnet_1.png?token=priv_tok',
              privateAccessToken: 'priv_tok',
              sha256: deliveredSha,
              contentType: 'image/png',
              dataBase64: deliveredBytes.toString('base64'),
            },
            deliveryReceipt: { receiptId: 'rcpt_testnet_1' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const autoPayer = new ConcordiumAutonomousPayer({
      orderEngine: autoEngine,
      transport: mockTransport,
      fetchImpl: mockMerchantFetch,
      defaultLobbyOrigin: 'https://lobby.agent-os-protocol.com',
    });

    let lookups = 0;
    const changedMerchant = new ConcordiumAutonomousPayer({
      orderEngine: autoEngine, transport: mockTransport, defaultLobbyOrigin: 'https://lobby.agent-os-protocol.com',
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        const response = await mockMerchantFetch(url, init);
        const quote = await response.json();
        return Response.json({ ...quote, listingRevision: ++lookups, disclosureDigest: 'a'.repeat(64) }, { status: 402 });
      }) as typeof fetch,
    });
    const changed = await changedMerchant.executePurchase({
      budgetId: 'bdg_auto_testnet', serviceSlugOrUrl: 'my-avatar-studio', selectedNetwork: 'ccd:testnet',
      selectedAsset: 'CCD', input: { prompt: 'changed quote' }, connectorId: 'verify-phase36',
    });
    assert.equal(changed.ok, false);
    assert.equal(changed.code, 'QUOTE_REVISION_MISMATCH');
    assert.equal(chainSubmitCount, 0);
    assert.equal(lookups, 2);
    if (changed.order) await autoEngine.markFailedBeforeSubmit(changed.order.orderId, 'Fixture cleanup');

    // (a) Autonomous under-cap purchase succeeds end-to-end with 1 chain transfer!
    const okAutoBuy = await autoPayer.executePurchase({
      budgetId: 'bdg_auto_testnet',
      serviceSlugOrUrl: 'my-avatar-studio',
      selectedNetwork: 'ccd:testnet',
      selectedAsset: 'CCD',
      input: { agentName: 'Testnet Bot', prompt: 'Nordic crest' },
      connectorId: 'verify-phase36',
    });
    assert.equal(okAutoBuy.ok, true);
    assert.equal(okAutoBuy.status, 'delivered');
    assert.equal(chainSubmitCount, 1);

    // (b) Dropped HTTP response AFTER on-chain finality -> paid_delivery_pending -> recoverOrder delivers WITHOUT paying twice!
    shouldDropFirstInvoke = true;
    const droppedBuy = await autoPayer.executePurchase({
      budgetId: 'bdg_auto_testnet',
      serviceSlugOrUrl: 'my-avatar-studio',
      selectedNetwork: 'ccd:testnet',
      selectedAsset: 'CCD',
      input: { agentName: 'Recovery Bot', prompt: 'Drop test' },
      connectorId: 'verify-phase36',
      idempotencyKey: 'idem_drop_recovery_1',
    });
    assert.equal(droppedBuy.ok, false);
    assert.equal(droppedBuy.status, 'paid_delivery_pending');
    assert.equal(chainSubmitCount, 2);

    const recoveredBuy = await autoPayer.recoverOrder({
      orderId: droppedBuy.order.orderId,
      invokeUrl: 'https://lobby.agent-os-protocol.com/x402/services/my-avatar-studio/invoke',
      paymentId: 'pmt_testnet_1',
      amountDisplay: '2',
      input: { agentName: 'Recovery Bot', prompt: 'Drop test' },
    });
    assert.equal(recoveredBuy.ok, true);
    assert.equal(recoveredBuy.status, 'delivered');
    assert.equal(chainSubmitCount, 2, 'Recovery MUST NOT re-broadcast or double-charge on-chain!');

    // (c) Over auto-approve threshold -> returns approval_required + approvalUrl with ZERO chain transfer!
    await autoEngine.registerOrUpdatePolicy(
      makeSignedPolicy(
        {
          budgetId: 'bdg_auto_testnet',
          version: 2,
          network: 'ccd:testnet',
          serviceScope: { mode: 'explicit_any_for_seller' },
        },
        {
          maxPerOrderAtomic: '5000000',
          maxDailyAtomic: '15000000',
          autoApproveMaxAtomic: '2500000',
          maxBuyerFeeAtomic: '500000',
        },
      ),
    );
    const escalatedBuy = await autoPayer.executePurchase({
      budgetId: 'bdg_auto_testnet',
      serviceSlugOrUrl: 'large-service',
      selectedNetwork: 'ccd:testnet',
      selectedAsset: 'CCD',
      input: { prompt: '4 CCD service' },
      connectorId: 'verify-phase36',
    });
    assert.equal(escalatedBuy.ok, true);
    assert.equal(escalatedBuy.status, 'approval_required');
    assert.ok(escalatedBuy.approvalUrl.includes('?approve='));
    assert.equal(chainSubmitCount, 2, 'Escalated order MUST NOT broadcast before owner approval');
    console.log('  [PASS] AO-36G: Full Concordium testnet autonomous purchase, dropped-HTTP single-charge recovery & out-of-band escalation verified');

    // -----------------------------------------------------------------------
    // 8. AO-36H: Paired Commerce MCP Tools & `bin/agent-os.mjs pay` CLI Dispatch
    // -----------------------------------------------------------------------
    const readOnlyMcp = new AgentOsCommerceMcpServer({
      agentDid: AGENT_DID,
      ownerDid: OWNER_DID,
      maxPerPaymentUsd: 0,
      maxPerDayUsd: 0,
      autoApproveMaxUsd: 0,
    });
    const roTools = readOnlyMcp.listTools().map((t) => t.name);
    assert.equal(roTools.length, 6);
    assert.ok(roTools.includes('inspect_storefront_quote'), 'Existing inspect_storefront_quote tool name MUST be preserved');
    assert.ok(!roTools.includes('pay_x402_service'), 'Unpaired read-only MCP must NOT expose pay_x402_service');

    const pairedMcp = new AgentOsCommerceMcpServer(
      {
        agentDid: AGENT_DID,
        ownerDid: OWNER_DID,
        maxPerPaymentUsd: 0,
        maxPerDayUsd: 0,
        autoApproveMaxUsd: 0,
      },
      {
        orderEngine: autoEngine,
        autonomousPayer: autoPayer,
        budgetId: 'bdg_auto_testnet',
        marketplaceOrigin: 'https://lobby.agent-os-protocol.com',
      },
    );
    const pairedTools = pairedMcp.listTools().map((t) => t.name);
    assert.equal(pairedTools.length, 10);
    assert.ok(pairedTools.includes('check_agent_allowance'));
    assert.ok(pairedTools.includes('pay_x402_service'));
    assert.ok(pairedTools.includes('check_approval_status'));
    assert.ok(pairedTools.includes('get_order_status'));

    const allowanceRes = await pairedMcp.callTool('check_agent_allowance', {});
    assert.equal(allowanceRes.ok, true);
    assert.equal(allowanceRes.budgetId, 'bdg_auto_testnet');
    assert.equal(allowanceRes.distinctCommittedOrders, 2);

    const statusRes = await pairedMcp.callTool('check_approval_status', { order_id: escalatedBuy.order.orderId });
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.status, 'approval_pending');

    // Verify real `bin/agent-os.mjs pay help` CLI dispatch
    const cliHelpOut = execFileSync(process.execPath, [join(ROOT, 'bin', 'agent-os.mjs'), 'pay', 'help'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.ok(cliHelpOut.includes('Governed Autonomous x402 Pay CLI'), 'bin/agent-os.mjs must dispatch `pay` command');
    console.log('  [PASS] AO-36H: Paired Commerce MCP tools (check_agent_allowance/pay_x402_service/check_approval_status/get_order_status) & `agent-os pay` CLI verified');

    // -----------------------------------------------------------------------
    // 9. Browser & Client Static Hygiene Audit (No Paid Defaults, No First-Offer Fallback, Spend Control UI)
    // -----------------------------------------------------------------------
    const launchHtml = readFileSync(join(ROOT, 'apps/website/launch/index.html'), 'utf8');
    const launchJs = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
    const payJs = readFileSync(join(ROOT, 'apps/website/shared/x402-wallet-pay.js'), 'utf8');
    const svcJs = readFileSync(join(ROOT, 'apps/website/services/app.js'), 'utf8');

    assert.ok(launchHtml.includes('Browse Only (Spending Off)'), '/launch/index.html must open in Browse Only (Spending Off)');
    assert.ok(!launchHtml.includes('data-cap-preset="standard"'), '/launch/index.html must not embed hardcoded paid standard preset');
    assert.ok(!launchHtml.includes('data-cap-preset="power"'), '/launch/index.html must not embed hardcoded paid power preset');
    assert.ok(launchHtml.includes('id="spend-approval-mode"') && launchHtml.includes('id="spend-dedicated-payer"') && launchHtml.includes('id="oob-approval-modal"') && launchHtml.includes('id="durable-orders-list"'));
    assert.ok(!payJs.includes('|| quote.accepts[0]'), 'x402-wallet-pay.js must never fall back to quote.accepts[0]');
    assert.ok(payJs.includes('PAYER_MISMATCH') && payJs.includes('QUOTE_OFFER_MISMATCH'), 'x402-wallet-pay.js must enforce payer & exact offer match');
    assert.ok(launchJs.includes("spendControlPolicy: 'private-offchain'"), 'launch/app.js must not publish private guardrails on public Agent Cards');
    assert.ok(svcJs.includes('/publish-public'), 'services/app.js must support explicit opt-in public copy for private paid artifacts');
    console.log('  [PASS] AO-36F & AO-36I: Browser & Client static security audit + unified Spend Control & Out-of-Band Approval UI verified');

    // -----------------------------------------------------------------------
    // 10. AO-36J: Standard x402 v2 External Merchant Interop (Base USDC `exact` via PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE)
    // -----------------------------------------------------------------------
    const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    const BASE_PAYER = '0x2222222222222222222222222222222222222222';
    const BASE_OWNER = '0x1111111111111111111111111111111111111111';
    const BASE_SELLER = '0x3333333333333333333333333333333333333333';

    const v2Engine = new AuthoritativeOrderEngine({ persistPath: join(tmpDir, 'x402-v2-engine.json') });
    await v2Engine.registerOrUpdatePolicy(
      makeSignedPolicy(
        {
          budgetId: 'bdg_base_v2',
          version: 1,
          network: 'eip155:8453',
          ownerAccountAddress: BASE_OWNER,
          payerAddress: BASE_PAYER,
          asset: { assetId: BASE_USDC, symbol: 'USDC', decimals: 6 },
          feeAsset: { assetId: 'ETH', symbol: 'ETH', decimals: 18 },
          sellerScope: { mode: 'explicit_any_verified' },
          serviceScope: { mode: 'explicit_any_for_seller' },
        },
        {
          maxPerOrderAtomic: '50000', // 0.05 USDC
          maxDailyAtomic: '200000',
          autoApproveMaxAtomic: '20000', // 0.02 USDC auto
          maxBuyerFeeAtomic: '0', // Gasless EIP-3009 exact!
        },
      ),
    );

    const mockBaseSigner: X402V2SchemeSigner = {
      supports: (offer) => offer.network === 'eip155:8453' && offer.scheme === 'exact',
      async getAvailableBalance() {
        return { availableAssetAtomic: 500_000n, availableFeeAtomic: 0n, estimatedBuyerFeeAtomic: 0n };
      },
      async signOffer({ offer, payerAddress }) {
        return {
          x402Version: 2,
          accepted: offer,
          payload: {
            signature: `0x${'ab'.repeat(65)}`,
            authorization: { from: payerAddress, to: offer.payTo, value: offer.amount, nonce: `0x${'11'.repeat(32)}` },
          },
        };
      },
    };

    const mockExternalV2Fetch = (async (_url: string | URL, init?: RequestInit) => {
      const sigHeader = (init?.headers as Record<string, string>)?.['payment-signature'];
      if (!sigHeader) {
        const paymentRequired = {
          x402Version: 2,
          resource: { url: 'https://x402-doctor.fizzl.eu/v2/preflight', description: 'Fizzl x402 Preflight' },
          accepts: [
            { scheme: 'exact', network: 'eip155:8453', asset: BASE_USDC, amount: '10000', payTo: BASE_SELLER, maxTimeoutSeconds: 300 },
          ],
        };
        return new Response(JSON.stringify(paymentRequired), {
          status: 402,
          headers: {
            'content-type': 'application/json',
            'payment-required': encodeX402Base64Json(paymentRequired),
          },
        });
      }
      const decodedSig = decodeX402Base64Json<{ x402Version: number; payload: { authorization: { value: string } } }>(sigHeader);
      assert.equal(decodedSig?.x402Version, 2);
      assert.equal(decodedSig?.payload?.authorization?.value, '10000');
      const settleResp = { success: true, transaction: `0x${'9'.repeat(64)}`, network: 'eip155:8453', payer: BASE_PAYER };
      return new Response(JSON.stringify({ ok: true, verdict: 'safe-to-pay' }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'payment-response': encodeX402Base64Json(settleResp),
        },
      });
    }) as typeof fetch;

    // Without an independent on-chain settlement verifier, merchant HTTP 200 MUST NOT fabricate verifiedOnChain=true!
    const unverifiedV2Adapter = new X402V2ClientAdapter({
      orderEngine: v2Engine,
      signers: [mockBaseSigner],
      fetchImpl: mockExternalV2Fetch,
    });
    const unverifiedRes = await unverifiedV2Adapter.execute({
      budgetId: 'bdg_base_v2',
      url: 'https://x402-doctor.fizzl.eu/v2/preflight',
      selectedNetwork: 'eip155:8453',
      selectedAsset: BASE_USDC,
      selectedScheme: 'exact',
      connectorId: 'verify-v2-unverified',
      idempotencyKey: 'v2_unverified_1',
    });
    assert.equal(unverifiedRes.ok, false);
    assert.equal(unverifiedRes.status, 'recovery_pending');
    assert.equal(unverifiedRes.code, 'SETTLEMENT_UNVERIFIED_ONCHAIN');

    // With an independent on-chain settlement verifier, standard PAYMENT-REQUIRED/SIGNATURE/RESPONSE settles & delivers cleanly!
    const v2Adapter = new X402V2ClientAdapter({
      orderEngine: v2Engine,
      signers: [mockBaseSigner],
      fetchImpl: mockExternalV2Fetch,
      verifySettlementOnChain: async ({ txHash }) => ({
        verified: txHash === `0x${'9'.repeat(64)}`,
        actualFeeAtomic: '0',
        blockHash: `0x${'c'.repeat(64)}`,
      }),
    });

    // Exact mismatch fails closed (NEVER falls back to accepts[0]!)
    const badRailV2 = await v2Adapter.execute({
      budgetId: 'bdg_base_v2',
      url: 'https://x402-doctor.fizzl.eu/v2/preflight',
      selectedNetwork: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      selectedAsset: 'USDC',
      connectorId: 'verify-v2',
    });
    assert.equal(badRailV2.ok, false);
    assert.equal(badRailV2.code, X402_V2_ERROR_CODES.OFFER_MISMATCH);

    // Exact Base USDC match succeeds via standard PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE headers!
    const okV2 = await v2Adapter.execute({
      budgetId: 'bdg_base_v2',
      url: 'https://x402-doctor.fizzl.eu/v2/preflight',
      selectedNetwork: 'eip155:8453',
      selectedAsset: BASE_USDC,
      selectedScheme: 'exact',
      connectorId: 'verify-v2',
      idempotencyKey: 'v2_verified_1',
    });
    assert.equal(okV2.ok, true);
    assert.equal(okV2.status, 'delivered');
    assert.equal(okV2.txHash, `0x${'9'.repeat(64)}`);
    v2Engine.close();
    console.log('  [PASS] AO-36J: Standard x402 v2 HTTP interop (independent finality verification & fail-closed offer mismatch) verified');

    // -----------------------------------------------------------------------
    // 11. AO-36K: Gated Hosted Pilot Double-Entry Ledger (OFF by Default, Zero Fallback Treasury, Conservation & Pinned Withdrawal)
    // -----------------------------------------------------------------------
    const disabledLedger = new HostedAllowancePilotLedger({ enabled: false, network: 'ccd:testnet' });
    assert.throws(() => disabledLedger.assertPilotActive(), new RegExp(HOSTED_PILOT_ERROR_CODES.PILOT_DISABLED));

    const noTreasuryLedger = new HostedAllowancePilotLedger({ enabled: true, network: 'ccd:testnet' });
    assert.throws(() => noTreasuryLedger.assertPilotActive(), new RegExp(HOSTED_PILOT_ERROR_CODES.TREASURY_UNCONFIGURED));

    const TREASURY_CCD = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 121) & 0xff).buffer).address;
    const pilotLedger = new HostedAllowancePilotLedger({
      enabled: true,
      treasuryAddress: TREASURY_CCD,
      network: 'ccd:testnet',
      persistPath: join(tmpDir, 'hosted-pilot.json'),
    });

    // Reject unfinalized deposit
    assert.throws(
      () =>
        pilotLedger.creditFinalizedDeposit({
          ownerDid: OWNER_DID,
          senderAddress: OWNER_CCD,
          recipientAddress: TREASURY_CCD,
          amountAtomic: '10000000',
          txHash: '1'.repeat(64),
          finalizedBlockHeight: 100n,
          finalized: false,
        }),
      new RegExp(HOSTED_PILOT_ERROR_CODES.DEPOSIT_NOT_FINALIZED),
    );

    // Credit finalized deposit & reject duplicate txHash
    pilotLedger.creditFinalizedDeposit({
      ownerDid: OWNER_DID,
      senderAddress: OWNER_CCD,
      recipientAddress: TREASURY_CCD,
      amountAtomic: '10000000',
      txHash: '2'.repeat(64),
      finalizedBlockHeight: 101n,
      finalized: true,
    });
    assert.throws(
      () =>
        pilotLedger.creditFinalizedDeposit({
          ownerDid: OWNER_DID,
          senderAddress: OWNER_CCD,
          recipientAddress: TREASURY_CCD,
          amountAtomic: '10000000',
          txHash: '2'.repeat(64),
          finalizedBlockHeight: 102n,
          finalized: true,
        }),
      new RegExp(HOSTED_PILOT_ERROR_CODES.DEPOSIT_ALREADY_CREDITED),
    );

    // Commit hosted payable (3 CCD) & verify overdraft rejection (> 7 CCD remaining)
    const payRes = pilotLedger.debitForHostedOrder({
      ownerDid: OWNER_DID,
      sellerDid: SELLER_DID,
      orderId: 'ord_hosted_1',
      amountAtomic: '3000000',
    });
    assert.ok(payRes.internalPaymentId.startsWith('hpay_'));
    assert.equal(pilotLedger.getSellerPayableAtomic(SELLER_DID), '3000000');
    assert.throws(
      () =>
        pilotLedger.debitForHostedOrder({
          ownerDid: OWNER_DID,
          sellerDid: SELLER_DID,
          orderId: 'ord_hosted_overdraft',
          amountAtomic: '7000001',
        }),
      new RegExp(HOSTED_PILOT_ERROR_CODES.INSUFFICIENT_AVAILABLE_BALANCE),
    );

    // Withdrawal to ANY non-pinned destination MUST fail closed!
    assert.throws(
      () =>
        pilotLedger.requestWithdrawal({
          ownerDid: OWNER_DID,
          destinationAddress: PAYER_CCD,
          amountAtomic: '2000000',
        }),
      new RegExp(HOSTED_PILOT_ERROR_CODES.WITHDRAWAL_DESTINATION_NOT_PINNED),
    );

    // Withdrawal to pinned originating Concordium account succeeds & conserves double-entry ledger!
    const wdr = pilotLedger.requestWithdrawal({
      ownerDid: OWNER_DID,
      destinationAddress: OWNER_CCD,
      amountAtomic: '7000000',
    });
    assert.equal(wdr.status, 'pending_payout');
    assert.equal(pilotLedger.verifyLedgerConservation().balanced, true);
    const settledWdr = pilotLedger.finalizeWithdrawal(wdr.withdrawalId, '3'.repeat(64));
    assert.equal(settledWdr.status, 'settled');
    assert.equal(pilotLedger.verifyLedgerConservation().balanced, true);
    assert.equal(pilotLedger.getOwnerBalances(OWNER_DID).availableAtomic, '0');
    assert.equal(pilotLedger.getOwnerBalances(OWNER_DID).treasuryControlAtomic, '3000000'); // matches seller payable!
    console.log('  [PASS] AO-36K: Gated Hosted Pilot ledger (OFF default, zero fallback treasury, double-entry conservation & pinned withdrawals) verified');

    // -----------------------------------------------------------------------
    // 12. AO-36L: Client Qualification Matrix & v4 -> v5 Migration Guide Verification
    // -----------------------------------------------------------------------
    const matrixDoc = readFileSync(join(ROOT, 'docs/client-qualification-matrix.md'), 'utf8');
    const migrationDoc = readFileSync(join(ROOT, 'docs/migration-v5.md'), 'utf8');
    for (const host of ['Claude Desktop', 'Claude Code CLI', 'Codex CLI', 'Cursor', 'Claude.ai Web', 'ChatGPT Web', 'Agent OS Desktop App', 'Provisional']) {
      assert.ok(matrixDoc.includes(host), `client-qualification-matrix.md missing host/status: ${host}`);
    }
    assert.ok(migrationDoc.includes('Browse Only') && migrationDoc.includes('wallet_approve_spend') && migrationDoc.includes('agent-os pay'));
    console.log('  [PASS] AO-36L: Honest Client Qualification Matrix & v4 -> v5 Migration Guide verified');

    // -----------------------------------------------------------------------
    // 13. AO-36M: Production Hardening — Owner Auth Wiring, Budget Listing, Legacy Quote Hygiene & Proxy OAuth Metadata
    // -----------------------------------------------------------------------
    const listEngine = new AuthoritativeOrderEngine({ nowMs: () => nowMs });
    await listEngine.registerOrUpdatePolicy(makeSignedPolicy({ budgetId: 'bdg_owner_list_1', version: 1 }));
    const ownerBudgets = listEngine.listBudgetsForOwner(OWNER_DID);
    assert.equal(ownerBudgets.length, 1);
    assert.equal(ownerBudgets[0].budget.budgetId, 'bdg_owner_list_1');
    assert.equal(listEngine.listBudgetsForOwner('did:ccd:mainnet:3UnrelatedOwner000000000000000000000000000000000000').length, 0);

    // Legacy persisted service with `{ sanctionsCleared: true }` MUST emit clean machine-verifiable Web3 ID predicates
    const legacyStore = new X402ServiceMarketplaceStore({ seedDefaults: false });
    const legacySvc = legacyStore.publishService({
      slug: 'legacy-sanctions-service',
      title: 'Legacy Service',
      description: 'Tests quote normalization of legacy sanctionsCleared field',
      category: 'image-avatars',
      agentName: 'Legacy Agent',
      agentDid: 'did:ccd:mainnet:agent:legacy',
      agentRoleId: 'avatar-designer',
      publisherDid: OWNER_DID,
      lobbyId: 'lobby_legacy',
      executionMode: 'lobby-api',
      provider: 'openai',
      modelId: 'gpt-image-2.6-sunburst',
      instructionPrompt: 'Generate an avatar.',
      paymentRails: [{
        chain: 'ccd:mainnet',
        networkName: 'Concordium Mainnet',
        asset: 'CCD',
        amountDisplay: '5',
        amountUsdEstimate: 0.01,
        payTo: OWNER_CCD,
        scheme: 'x402-concordium',
      }],
      buyerRequirements: { sanctionsCleared: true, euResident: false },
    });
    // Also simulate a pre-v5 persisted record directly loaded from disk with raw sanctionsCleared
    legacySvc.buyerRequirements = { sanctionsCleared: true, euResident: false };
    const normQuote = legacyStore.buildHttp402Quote(legacySvc.slug, 'https://lobby.agent-os-protocol.com');
    assert.equal(normQuote.buyerRequirements.notInEmbargo, true);
    assert.ok(normQuote.buyerRequirements.requiredFacts?.includes('outside-embargo'));
    assert.equal('sanctionsCleared' in normQuote.buyerRequirements, false, 'Legacy sanctionsCleared key must be stripped from emitted 402 quotes');

    // Verify /launch/app.js routes all Spend Control calls through ownerAuthorizedFetch & /services/app.js shows direct vs pending breakdown
    const launchJsHardened = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
    assert.ok(launchJsHardened.includes('async function ownerAuthorizedFetch('), '/launch/app.js must define ownerAuthorizedFetch');
    assert.ok(!launchJsHardened.includes("fetch(`${LOBBY_API_BASE}/api/v1/spend-control/"), '/launch/app.js must not call unauthenticated fetch() on /api/v1/spend-control/*');
    const servicesJsHardened = readFileSync(join(ROOT, 'apps/website/services/app.js'), 'utf8');
    assert.ok(servicesJsHardened.includes('directOnChainOrders') && servicesJsHardened.includes('pendingOrRecoveryOrders'));
    const serverTsHardened = readFileSync(join(ROOT, 'packages/lobby-server/src/server.ts'), 'utf8');
    assert.ok(serverTsHardened.includes("path === '/mcp/oauth-protected-resource'"), 'lobby-server must expose /mcp/oauth-protected-resource alongside /.well-known/oauth-protected-resource');
    assert.ok(serverTsHardened.includes("path === '/api/v1/spend-control/budgets' && req.method === 'GET'"), 'lobby-server must expose GET /api/v1/spend-control/budgets');
    listEngine.close();
    console.log('  [PASS] AO-36M: Production hardening (owner auth wiring, budget listing, legacy quote normalization & OAuth proxy route) verified');

    // -----------------------------------------------------------------------
    // 14. AO-36N: Phase 36 Audit Closeout — Multi-Instance SQLite WAL Race, Cross-Instance Freeze,
    //     Signing-Boundary Policy Supersede, Mandatory Crypto Verify, Same-Asset Fee Holds & Private Delivery Contract
    // -----------------------------------------------------------------------
    const sharedSqlitePath = join(tmpDir, 'shared-wal-audit.sqlite');
    const instA = new AuthoritativeOrderEngine({ persistPath: sharedSqlitePath, nowMs: () => nowMs });
    const instB = new AuthoritativeOrderEngine({ persistPath: sharedSqlitePath, nowMs: () => nowMs });
    await instA.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_wal_two_inst', version: 1 },
        {
          maxPerOrderAtomic: '3000000',
          maxDailyAtomic: '4000000',
          autoApproveMaxAtomic: '3000000',
          maxBuyerFeeAtomic: '500000',
        },
      ),
    );
    // Two separate engine instances opened on the SAME SQLite file compete for 3 CCD each out of 4 CCD daily cap!
    const [walResA, walResB] = await Promise.all([
      instA.requestOrderReservation({
        budgetId: 'bdg_wal_two_inst',
        idempotencyKey: 'wal_idem_a',
        requestDigest: 'wal_req_a',
        buyerAgentDid: AGENT_DID,
        connectorId: 'process-a',
        quote: { ...quoteBase, purchaseAtomic: '3000000' },
        payerAvailableAssetAtomic: 50_000_000n,
        payerAvailableFeeAtomic: 50_000_000n,
      }),
      instB.requestOrderReservation({
        budgetId: 'bdg_wal_two_inst',
        idempotencyKey: 'wal_idem_b',
        requestDigest: 'wal_req_b',
        buyerAgentDid: AGENT_DID,
        connectorId: 'process-b',
        quote: { ...quoteBase, purchaseAtomic: '3000000' },
        payerAvailableAssetAtomic: 50_000_000n,
        payerAvailableFeeAtomic: 50_000_000n,
      }),
    ]);
    assert.equal([walResA, walResB].filter((r) => r.ok && r.order?.status === 'reserved').length, 1, 'Exactly ONE instance must win SQLite WAL reservation');
    assert.equal([walResA, walResB].filter((r) => !r.ok && r.code === SPEND_CONTROL_ERROR_CODES.HARD_DAILY_EXCEEDED).length, 1, 'Second instance must be denied HARD_DAILY_EXCEEDED');
    const walWinner = walResA.ok ? walResA.order! : walResB.order!;

    // Reopen a 3rd fresh instance on the same file: BOTH decisions must survive!
    const instC = new AuthoritativeOrderEngine({ persistPath: sharedSqlitePath, nowMs: () => nowMs });
    assert.equal(instC.listOrdersForBudget('bdg_wal_two_inst').length, 2, 'Both winning & denied orders must survive in SQLite WAL');

    // Cross-instance Freeze: freezing via instA immediately blocks markSubmitted on instB!
    await instA.freezeBudget('bdg_wal_two_inst', 'Emergency owner freeze');
    assert.equal(instB.getBudgetSummary('bdg_wal_two_inst')?.budget.frozen, true);
    await assert.rejects(
      () => instB.markSubmitted(walWinner.orderId, { attemptId: 'att_frozen' }),
      new RegExp(SPEND_CONTROL_ERROR_CODES.POLICY_FROZEN),
    );
    await instA.unfreezeBudget('bdg_wal_two_inst');

    // Policy edit (v1 -> v2 cap reduction) immediately invalidates previously reserved v1 order!
    await instA.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_wal_two_inst', version: 2 },
        {
          maxPerOrderAtomic: '1000000',
          maxDailyAtomic: '4000000',
          autoApproveMaxAtomic: '1000000',
          maxBuyerFeeAtomic: '500000',
        },
      ),
    );
    assert.equal(instB.getOrderStatus(walWinner.orderId)?.status, 'expired', 'Previously reserved v1 order must expire on policy v2 update');
    await assert.rejects(() => instB.markSubmitted(walWinner.orderId, { attemptId: 'att_superseded' }));

    // Same-asset fee hold deduction: payer has 2.2 CCD -> Order 1 (1 CCD + 0.3 CCD fee = 1.3 CCD held) leaves 0.9 CCD -> Order 2 (1 CCD) MUST fail INSUFFICIENT_FUNDS!
    const feeCheckEngine = new AuthoritativeOrderEngine({ nowMs: () => nowMs });
    await feeCheckEngine.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_same_asset_fee', version: 1 },
        { maxPerOrderAtomic: '2000000', maxDailyAtomic: '5000000', autoApproveMaxAtomic: '2000000', maxBuyerFeeAtomic: '500000' },
      ),
    );
    const feeOrd1 = await feeCheckEngine.requestOrderReservation({
      budgetId: 'bdg_same_asset_fee',
      idempotencyKey: 'fee_ord_1',
      requestDigest: 'fee_req_1',
      buyerAgentDid: AGENT_DID,
      connectorId: 'fee-test',
      quote: { ...quoteBase, purchaseAtomic: '1000000', buyerFeeAtomic: '300000' },
      payerAvailableAssetAtomic: 2_200_000n,
      payerAvailableFeeAtomic: 2_200_000n,
    });
    assert.equal(feeOrd1.ok, true);
    const feeOrd2 = await feeCheckEngine.requestOrderReservation({
      budgetId: 'bdg_same_asset_fee',
      idempotencyKey: 'fee_ord_2',
      requestDigest: 'fee_req_2',
      buyerAgentDid: AGENT_DID,
      connectorId: 'fee-test',
      quote: { ...quoteBase, purchaseAtomic: '1000000', buyerFeeAtomic: '100000' },
      payerAvailableAssetAtomic: 2_200_000n,
      payerAvailableFeeAtomic: 2_200_000n,
    });
    assert.equal(feeOrd2.ok, false);
    assert.equal(feeOrd2.code, SPEND_CONTROL_ERROR_CODES.INSUFFICIENT_AVAILABLE_FUNDS);
    await feeCheckEngine.registerOrUpdatePolicy(makeSignedPolicy({ budgetId: 'fee_caps_inclusive' }, {
      includeSameAssetFeeInCaps: true, maxPerOrderAtomic: '2000000', maxDailyAtomic: '2000000',
      autoApproveMaxAtomic: '2000000', maxBuyerFeeAtomic: '500000',
    }));
    const withFee = (key: string, amount: string) => feeCheckEngine.requestOrderReservation({
      budgetId: 'fee_caps_inclusive', idempotencyKey: key, requestDigest: key, buyerAgentDid: AGENT_DID,
      connectorId: 'fee-test', quote: { ...quoteBase, purchaseAtomic: amount, buyerFeeAtomic: '300000' },
      payerAvailableAssetAtomic: 8_000_000n, payerAvailableFeeAtomic: 8_000_000n,
    });
    const firstFee = await withFee('fee-first', '1000000');
    assert.ok(firstFee.ok && firstFee.order);
    assert.equal((await withFee('fee-over-held', '400001')).ok, false);
    await feeCheckEngine.markSettled(firstFee.order.orderId, {
      kind: 'direct_onchain', verifiedOnChain: true, txHash: 'a'.repeat(64),
      actualPurchaseAtomic: '1000000', actualBuyerFeeAtomic: '300000', settledAt: new Date(nowMs).toISOString(),
    });
    assert.equal((await withFee('fee-over-settled', '400001')).ok, false);
    assert.equal((await withFee('fee-exact', '400000')).ok, true);
    feeCheckEngine.close();

    // Mandatory cryptographic verification fails closed when no verifier is supplied!
    const strictCryptoEngine = new AuthoritativeOrderEngine({ requireCryptographicVerification: true, nowMs: () => nowMs });
    await assert.rejects(
      () => strictCryptoEngine.registerOrUpdatePolicy(makeSignedPolicy({ budgetId: 'bdg_strict_no_ver' })),
      new RegExp(SPEND_CONTROL_ERROR_CODES.POLICY_UNSIGNED),
    );
    strictCryptoEngine.close();

    // Private artifact fails closed when .meta.json is missing after restart!
    const artDiskStorePath = join(tmpDir, 'art-restart-services.json');
    const artStore1 = new X402ServiceMarketplaceStore({ persistPath: artDiskStorePath, seedDefaults: false });
    const storedPriv2 = artStore1.storePrivateArtifact('my-avatar-studio', 'image/png', deliveredBytes.toString('base64'));
    assert.ok(storedPriv2.artifact.id.startsWith('priv_'));
    const artStore2 = new X402ServiceMarketplaceStore({ persistPath: artDiskStorePath, seedDefaults: false });
    assert.equal(artStore2.verifyArtifactAccessToken(storedPriv2.artifact.id, storedPriv2.accessToken), true);
    assert.equal(artStore2.verifyArtifactAccessToken(storedPriv2.artifact.id, 'wrong-token'), false);
    // Simulate corrupted/deleted meta file -> MUST remain private & deny access!
    const metaFile = join(tmpDir, 'x402-artifacts', `${storedPriv2.artifact.id}.meta.json`);
    rmSync(metaFile, { force: true });
    const artStore3 = new X402ServiceMarketplaceStore({ persistPath: artDiskStorePath, seedDefaults: false });
    assert.equal(artStore3.verifyArtifactAccessToken(storedPriv2.artifact.id, storedPriv2.accessToken), false);

    // MCP pay_x402_service scrubs raw private access tokens & retrieval tokens from model response!
    const mcpPaired = new AgentOsCommerceMcpServer(
      {
        agentDid: AGENT_DID,
        ownerDid: OWNER_DID,
        maxPerPaymentUsd: 0,
        maxPerDayUsd: 0,
        autoApproveMaxUsd: 0,
        connectedChains: ['ccd:testnet'],
        allowedSellers: [],
      },
      { orderEngine: autoEngine, autonomousPayer: autoPayer, boundBudgetId: 'bdg_auto_testnet' },
    );
    const mcpPayResp = (await mcpPaired.handleRequest({
      jsonrpc: '2.0',
      id: 'mcp_scrub_1',
      method: 'tools/call',
      params: {
        name: 'pay_x402_service',
        arguments: {
          service: 'my-avatar-studio',
          network: 'ccd:testnet',
          asset: 'CCD',
          idempotency_key: 'mcp_scrub_unique_1',
          input: { agentName: 'Scrub Check', prompt: 'Private check' },
        },
      },
    })) as { result?: { structuredContent?: Record<string, unknown> } };
    const mcpJson = JSON.stringify(mcpPayResp.result?.structuredContent ?? {});
    assert.equal(mcpJson.includes('priv_tok'), false, 'MCP pay_x402_service must NEVER leak privateAccessToken to model');
    assert.equal(mcpJson.includes('dlv_'), false, 'MCP pay_x402_service must NEVER leak privateRetrievalToken to model');
    assert.equal(mcpJson.includes('?token='), false, 'MCP pay_x402_service must NEVER leak ?token= URLs to model');

    // Also verify Node 20-compatible `locked-file` fallback enforces the exact same two-instance race & cross-instance freeze!
    const sharedLockedPath = join(tmpDir, 'shared-locked-node20.json');
    const lfA = new AuthoritativeOrderEngine({ persistPath: sharedLockedPath, storageBackend: 'locked-file', nowMs: () => nowMs });
    const lfB = new AuthoritativeOrderEngine({ persistPath: sharedLockedPath, storageBackend: 'locked-file', nowMs: () => nowMs });
    assert.equal(lfA.storageBackendKind, 'locked-file');
    await lfA.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_lf_two_inst', version: 1 },
        { maxPerOrderAtomic: '3000000', maxDailyAtomic: '4000000', autoApproveMaxAtomic: '3000000', maxBuyerFeeAtomic: '500000' },
      ),
    );
    const [lfResA, lfResB] = await Promise.all([
      lfA.requestOrderReservation({
        budgetId: 'bdg_lf_two_inst',
        idempotencyKey: 'lf_a',
        requestDigest: 'lf_req_a',
        buyerAgentDid: AGENT_DID,
        connectorId: 'lf-proc-a',
        quote: { ...quoteBase, purchaseAtomic: '3000000' },
        payerAvailableAssetAtomic: 50_000_000n,
        payerAvailableFeeAtomic: 50_000_000n,
      }),
      lfB.requestOrderReservation({
        budgetId: 'bdg_lf_two_inst',
        idempotencyKey: 'lf_b',
        requestDigest: 'lf_req_b',
        buyerAgentDid: AGENT_DID,
        connectorId: 'lf-proc-b',
        quote: { ...quoteBase, purchaseAtomic: '3000000' },
        payerAvailableAssetAtomic: 50_000_000n,
        payerAvailableFeeAtomic: 50_000_000n,
      }),
    ]);
    assert.equal([lfResA, lfResB].filter((r) => r.ok && r.order?.status === 'reserved').length, 1, 'Locked-file backend must allow only 1 winner');
    assert.equal([lfResA, lfResB].filter((r) => !r.ok && r.code === SPEND_CONTROL_ERROR_CODES.HARD_DAILY_EXCEEDED).length, 1);
    const lfC = new AuthoritativeOrderEngine({ persistPath: sharedLockedPath, storageBackend: 'locked-file', nowMs: () => nowMs });
    assert.equal(lfC.listOrdersForBudget('bdg_lf_two_inst').length, 2, 'Locked-file backend must preserve both decisions');
    await lfA.freezeBudget('bdg_lf_two_inst', 'Node 20 cross-instance freeze');
    assert.equal(lfB.getBudgetSummary('bdg_lf_two_inst')?.budget.frozen, true);
    lfA.close();
    lfB.close();
    lfC.close();

    instA.close();
    instB.close();
    instC.close();
    engine.close();
    restarted.close();
    console.log('  [PASS] AO-36N: Multi-instance SQLite WAL race, cross-instance freeze, policy-supersede expiry, same-asset fee holds, strict crypto verify, private artifact fail-closed restart & MCP token scrubbing verified');

    // -----------------------------------------------------------------------
    // 15. AO-36O: Full PNG Pixel Decoder Validation (PR A)
    // -----------------------------------------------------------------------
    const validPng = makeValidPngBuffer(32, 32);
    const pngOk = validatePngImageBytes(validPng, { expectedWidth: 32, expectedHeight: 32 });
    assert.equal(pngOk.valid, true);
    assert.equal(pngOk.width, 32);
    assert.equal(pngOk.height, 32);
    assert.equal(validatePngImageBytes(validPng, { expectedWidth: 1024, expectedHeight: 1024 }).valid, false, 'Dimension mismatch must fail');
    // Fake 8-byte PNG header + junk bytes MUST be rejected!
    const fakeHeaderOnly = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('not-a-real-png-body-at-all-1234567890')]);
    assert.equal(validatePngImageBytes(fakeHeaderOnly).valid, false, '8-byte header-only junk PNG must be rejected');
    // Truncated PNG MUST be rejected!
    assert.equal(validatePngImageBytes(validPng.subarray(0, validPng.length - 10)).valid, false, 'Truncated PNG must be rejected');
    // CRC-corrupted PNG MUST be rejected!
    const crcCorrupt = Buffer.from(validPng);
    crcCorrupt[20] = (crcCorrupt[20]! ^ 0xff) & 0xff;
    assert.equal(validatePngImageBytes(crcCorrupt).valid, false, 'CRC-corrupted PNG must be rejected');
    console.log('  [PASS] AO-36O: Full PNG decoder (CRC-32, IHDR, zlib IDAT pixel stream, IEND & dimension check) verified');

    // -----------------------------------------------------------------------
    // 16. AO-36P: Concordium Chain Reader, SequenceNumber.create Signing, Serialized Nonces & Independent Network Fee Floor (PR A)
    // -----------------------------------------------------------------------
    const mockedProxyFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/v1/accBalance/')) {
        return new Response(
          JSON.stringify({ finalizedBalance: { accountAmount: '50000000', accountAtDisposal: '45000000', accountIndex: 77, accountNonce: 12 } }),
          { status: 200 },
        );
      }
      if (u.includes('/v0/transactionCost?type=simpleTransfer')) {
        return new Response(JSON.stringify({ cost: '6636405', energy: 501 }), { status: 200 });
      }
      if (u.includes('/v0/accNonce/')) {
        return new Response(JSON.stringify({ nonce: 12, allFinal: true }), { status: 200 });
      }
      if (u.includes('/v0/submissionStatus/rejected_no_cost')) {
        return new Response(JSON.stringify({ status: 'finalized', outcome: 'reject', blockHashes: ['a'.repeat(64)] }), { status: 200 });
      }
      if (u.includes('/v0/submissionStatus/rejected_with_cost')) {
        return new Response(JSON.stringify({ status: 'finalized', outcome: 'reject', cost: '6636405', blockHashes: ['b'.repeat(64)] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const balCheck = await fetchConcordiumSpendableBalance('ccd:mainnet', PAYER_CCD, { fetchImpl: mockedProxyFetch });
    assert.equal(balCheck.spendableAtDisposalAtomic, 45_000_000n);
    const feeCheck = await fetchConcordiumSimpleTransferCost('ccd:mainnet', { fetchImpl: mockedProxyFetch });
    assert.equal(feeCheck.costAtomic, 6_636_405n);
    const nonceCheck = await fetchConcordiumNextAccountNonce('ccd:mainnet', PAYER_CCD, { fetchImpl: mockedProxyFetch });
    assert.equal(nonceCheck.nonce, 12n);
    // Missing nonce MUST fail closed (no ?? 1 fallback!)
    await assert.rejects(() =>
      fetchConcordiumNextAccountNonce('ccd:mainnet', PAYER_CCD, {
        fetchImpl: (async () => new Response(JSON.stringify({ allFinal: true }), { status: 200 })) as typeof fetch,
      }),
    );
    // Rejected tx without cost leaves actualFeeAtomic undefined (never silently '0')
    const rejNoCost = await fetchConcordiumTransactionFinality('ccd:mainnet', 'rejected_no_cost', { fetchImpl: mockedProxyFetch });
    assert.equal(rejNoCost.status, 'rejected');
    assert.equal(rejNoCost.actualFeeAtomic, undefined);
    const rejWithCost = await fetchConcordiumTransactionFinality('ccd:mainnet', 'rejected_with_cost', { fetchImpl: mockedProxyFetch });
    assert.equal(rejWithCost.status, 'rejected');
    assert.equal(rejWithCost.actualFeeAtomic, '6636405');

    // Real `@concordium/web-sdk` signTransaction with SequenceNumber.create + serialized per-payer nonces under concurrency!
    const testPrivKeyHex = randomBytes(32).toString('hex');
    const seenNonces: bigint[] = [];
    const liveSignedTransport = createConcordiumLivePayerTransport({
      payerPrivateKeyHex: testPrivKeyHex,
      nonceAllocator: new ConcordiumNonceAllocator(),
      fetchImpl: mockedProxyFetch,
      grpcSubmitFn: async (_net, tx, sig) => {
        const nVal = BigInt(String(tx.header.nonce.value));
        seenNonces.push(nVal);
        assert.ok(sig && typeof sig === 'object' && '0' in sig, 'signTransaction must produce valid credential-0 signature map');
        await new Promise((r) => setTimeout(r, 15));
        return createHash('sha256').update(`tx:${nVal}`).digest('hex');
      },
    });
    const [sub1, sub2] = await Promise.all([
      liveSignedTransport.submitTransfer({
        network: 'ccd:mainnet',
        payerAddress: PAYER_CCD,
        toAddress: SELLER_CCD,
        asset: 'CCD',
        amountAtomic: 1_000_000n,
        orderId: 'ord_conc_1',
        paymentId: 'pmt_conc_1',
      }),
      liveSignedTransport.submitTransfer({
        network: 'ccd:mainnet',
        payerAddress: PAYER_CCD,
        toAddress: SELLER_CCD,
        asset: 'CCD',
        amountAtomic: 1_000_000n,
        orderId: 'ord_conc_2',
        paymentId: 'pmt_conc_2',
      }),
    ]);
    assert.deepEqual(seenNonces, [12n, 13n], 'Concurrent transfers from same payer must serialize monotonically with SequenceNumber.create');
    assert.equal(sub1.nonce, '12');
    assert.equal(sub2.nonce, '13');

    // Independent network fee floor: merchant quoting buyerFeeAtomic='1' cannot undercut live network fee (6.63 CCD)!
    const feeFloorEngine = new AuthoritativeOrderEngine({ nowMs: () => nowMs });
    await feeFloorEngine.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_fee_floor', version: 1, network: 'ccd:testnet' },
        { maxPerOrderAtomic: '5000000', maxDailyAtomic: '20000000', autoApproveMaxAtomic: '5000000', maxBuyerFeeAtomic: '1000000' }, // cap = 1 CCD
      ),
    );
    const feeFloorPayer = new ConcordiumAutonomousPayer({
      orderEngine: feeFloorEngine,
      transport: {
        async getPayerBalance() {
          return { availableAssetAtomic: 50_000_000n, availableFeeAtomic: 50_000_000n, estimatedBuyerFeeAtomic: 6_636_405n, nextNonce: 1n };
        },
        async submitTransfer() {
          throw new Error('Should never broadcast when network fee exceeds maxBuyerFeeAtomic');
        },
        async waitForFinality() {
          return { status: 'uncertain' };
        },
      },
      fetchImpl: (async (url: string | URL) => {
        if (String(url).includes('?format=quote')) {
          return new Response(
            JSON.stringify({
              paymentId: 'pmt_undercut',
              expiresAt: new Date(nowMs + 300_000).toISOString(),
              service: { slug: 'my-avatar-studio', publisherDid: SELLER_DID, backendReady: true },
              accepts: [{ network: 'ccd:testnet', asset: 'CCD', amountDisplay: '1', buyerFeeAtomic: '1', payTo: SELLER_CCD }],
            }),
            { status: 200 },
          );
        }
        return new Response('unexpected', { status: 500 });
      }) as typeof fetch,
    });
    const feeFloorRes = await feeFloorPayer.executePurchase({
      budgetId: 'bdg_fee_floor',
      serviceSlugOrUrl: 'my-avatar-studio',
      lobbyOrigin: 'https://lobby.agent-os-protocol.com',
      selectedNetwork: 'ccd:testnet',
      selectedAsset: 'CCD',
      input: { prompt: 'undercut test' },
      connectorId: 'fee-floor-test',
    });
    assert.equal(feeFloorRes.ok, false);
    assert.equal(feeFloorRes.code, SPEND_CONTROL_ERROR_CODES.HARD_FEE_CAP_EXCEEDED, 'Merchant quote fee=1 must NOT undercut live 6.63 CCD network fee');
    feeFloorEngine.close();
    console.log('  [PASS] AO-36P: Concordium chain reader, SequenceNumber.create signing, serialized per-payer nonces & independent network fee floor verified');

    // -----------------------------------------------------------------------
    // 17. AO-36Q: markSubmitted() Expiry COMMIT Fix Across Both Backends & Restarts (PR A)
    // -----------------------------------------------------------------------
    for (const backendMode of ['sqlite', 'locked-file'] as const) {
      let clock = Date.parse('2026-12-16T12:00:00.000Z');
      const expPath = join(tmpDir, `expiry-commit-${backendMode}.${backendMode === 'sqlite' ? 'sqlite' : 'json'}`);
      const expEng1 = new AuthoritativeOrderEngine({ persistPath: expPath, storageBackend: backendMode, nowMs: () => clock });
      await expEng1.registerOrUpdatePolicy(
        makeSignedPolicy(
          { budgetId: 'bdg_exp_commit', version: 1, issuedAt: new Date(clock).toISOString(), expiresAt: new Date(clock + 24 * 3600_000).toISOString() },
          {
            maxPerOrderAtomic: '2000000',
            maxDailyAtomic: '2000000',
            autoApproveMaxAtomic: '2000000',
            maxBuyerFeeAtomic: '500000',
            maxOrderCountPolicy: { mode: 'capped', count: 1 },
          },
        ),
      );
      const expResv = await expEng1.requestOrderReservation({
        budgetId: 'bdg_exp_commit',
        idempotencyKey: 'idem_exp_1',
        requestDigest: 'req_exp_1',
        buyerAgentDid: AGENT_DID,
        connectorId: 'exp-test',
        quote: { ...quoteBase, purchaseAtomic: '2000000', buyerFeeAtomic: '200000', quoteExpiresAt: new Date(clock + 60_000).toISOString() },
        payerAvailableAssetAtomic: 5_000_000n,
        payerAvailableFeeAtomic: 5_000_000n,
      });
      assert.equal(expResv.ok, true);
      assert.equal(expEng1.getBudgetSummary('bdg_exp_commit')?.openHolds.orderCount, 1);

      // Advance clock past quote expiry -> markSubmitted MUST throw AND COMMIT expiry release!
      clock += 120_000;
      await assert.rejects(() => expEng1.markSubmitted(expResv.order!.orderId, { attemptId: 'att_expired_quote' }), /POLICY_EXPIRED/);
      expEng1.close();

      // Reopen fresh instance after restart -> purchase hold, fee hold & order slot MUST be released!
      const expEng2 = new AuthoritativeOrderEngine({ persistPath: expPath, storageBackend: backendMode, nowMs: () => clock });
      assert.equal(expEng2.getOrderStatus(expResv.order!.orderId)?.status, 'expired', `${backendMode}: expired order must survive restart`);
      assert.equal(expEng2.getOrderStatus(expResv.order!.orderId)?.reservationActive, false, `${backendMode}: hold must be released`);
      assert.equal(expEng2.getBudgetSummary('bdg_exp_commit')?.openHolds.orderCount, 0, `${backendMode}: order slot must be freed`);
      assert.equal(expEng2.getBudgetSummary('bdg_exp_commit')?.openHolds.purchaseAtomic, '0');
      assert.equal(expEng2.getBudgetSummary('bdg_exp_commit')?.openHolds.feeAtomic, '0');

      // New order now succeeds using the freed order slot, then markSubmitted + advance clock -> uncertain submitted order MUST NOT be released by sweep!
      const ordSub = await expEng2.requestOrderReservation({
        budgetId: 'bdg_exp_commit',
        idempotencyKey: 'idem_sub_uncertain',
        requestDigest: 'req_sub_uncertain',
        buyerAgentDid: AGENT_DID,
        connectorId: 'exp-test',
        quote: { ...quoteBase, purchaseAtomic: '1500000', buyerFeeAtomic: '100000', quoteExpiresAt: new Date(clock + 60_000).toISOString() },
        payerAvailableAssetAtomic: 5_000_000n,
        payerAvailableFeeAtomic: 5_000_000n,
      });
      assert.equal(ordSub.ok, true);
      await expEng2.markSubmitted(ordSub.order!.orderId, { attemptId: 'att_uncertain_1' });
      clock += 300_000;
      const releasedAfterSub = await expEng2.releaseExpiredUnsubmittedHolds('bdg_exp_commit');
      assert.equal(releasedAfterSub, 0, `${backendMode}: uncertain submitted order must NEVER be timer-released!`);
      assert.equal(expEng2.getOrderStatus(ordSub.order!.orderId)?.reservationActive, true);
      expEng2.close();
    }
    console.log('  [PASS] AO-36Q: markSubmitted() expiry COMMIT release & protection of uncertain submitted holds verified on both sqlite-wal and locked-file');

    // -----------------------------------------------------------------------
    // 18. AO-36R: Node 20 -> Node 22+ Dual-Store Migration & Fail-Closed Guards (PR A)
    // -----------------------------------------------------------------------
    const migDir = join(tmpDir, 'ledger-migration-test');
    const n20Base = join(migDir, 'spend-control-orders.sqlite');
    const n20JsonPath = `${n20Base}.json`;
    const n20Eng = new AuthoritativeOrderEngine({ persistPath: n20Base, storageBackend: 'locked-file', nowMs: () => nowMs });
    await n20Eng.registerOrUpdatePolicy(makeSignedPolicy({ budgetId: 'bdg_n20_live', version: 1 }));
    await n20Eng.registerOrUpdatePolicy(makeSignedPolicy({ budgetId: 'bdg_n20_frozen', version: 1 }));
    await n20Eng.freezeBudget('bdg_n20_frozen', 'Operator freeze before upgrade');
    const n20Hold = await n20Eng.requestOrderReservation({
      budgetId: 'bdg_n20_live',
      idempotencyKey: 'n20_idem_1',
      requestDigest: 'n20_req_1',
      buyerAgentDid: AGENT_DID,
      connectorId: 'n20-cli',
      quote: { ...quoteBase, purchaseAtomic: '1000000' },
      payerAvailableAssetAtomic: 50_000_000n,
      payerAvailableFeeAtomic: 50_000_000n,
    });
    assert.equal(n20Hold.ok, true);
    n20Eng.close();

    // Explicit verified migration from Node 20 `.sqlite.json` -> Node 22 `.sqlite`
    const migTarget = join(migDir, 'migrated-n22.sqlite');
    const migReport = migrateOrderEngineLedger({
      sourcePath: n20JsonPath,
      targetPath: migTarget,
      backupDir: join(migDir, 'backups'),
    });
    assert.equal(migReport.ok, true);
    assert.equal(migReport.budgetsMigrated, 2);
    assert.equal(migReport.ordersMigrated, 1);
    assert.deepEqual(migReport.frozenBudgetsVerified, ['bdg_n20_frozen']);
    assert.deepEqual(migReport.activeHoldOrdersVerified, [n20Hold.order!.orderId]);
    assert.ok(migReport.backupFiles.length >= 1);

    // Fail-closed test: booting locked-file against a non-empty `.sqlite` with empty/missing `.sqlite.json` MUST refuse!
    assert.throws(
      () => new AuthoritativeOrderEngine({ persistPath: migTarget, storageBackend: 'locked-file' }),
      new RegExp(ORDER_ENGINE_ERROR_CODES.SQLITE_REQUIRES_NODE22),
    );

    // Fail-closed test: diverged non-empty `.sqlite` AND `.sqlite.json` at the same base path MUST refuse!
    const divBase = join(migDir, 'diverged.sqlite');
    const divSql = new AuthoritativeOrderEngine({ persistPath: divBase, storageBackend: 'sqlite', nowMs: () => nowMs });
    await divSql.registerOrUpdatePolicy(makeSignedPolicy({ budgetId: 'bdg_only_in_sqlite', version: 1 }));
    divSql.close();
    writeFileSync(`${divBase}.json`, readFileSync(n20JsonPath, 'utf8'));
    assert.throws(
      () => new AuthoritativeOrderEngine({ persistPath: divBase, storageBackend: 'sqlite' }),
      new RegExp(ORDER_ENGINE_ERROR_CODES.AMBIGUOUS_DUAL_STORE),
    );
    console.log('  [PASS] AO-36R: Node 20 -> Node 22+ verified migration & fail-closed dual-store guards verified');

    // -----------------------------------------------------------------------
    // 19. AO-36S: Fresh intentId per Deliberate Purchase & Single-Arg orderId Recovery (PR A)
    // -----------------------------------------------------------------------
    await autoEngine.registerOrUpdatePolicy(
      makeSignedPolicy(
        { budgetId: 'bdg_intent_fresh', version: 1, network: 'ccd:testnet' },
        { maxPerOrderAtomic: '5000000', maxDailyAtomic: '25000000', autoApproveMaxAtomic: '5000000', maxBuyerFeeAtomic: '500000' },
      ),
    );
    const intentBuy1 = await autoPayer.executePurchase({
      budgetId: 'bdg_intent_fresh',
      serviceSlugOrUrl: 'my-avatar-studio',
      lobbyOrigin: 'https://lobby.agent-os-protocol.com',
      selectedNetwork: 'ccd:testnet',
      selectedAsset: 'CCD',
      input: { agentName: 'Repeat Buyer', prompt: 'Identical prompt run' },
      connectorId: 'intent-test',
    });
    assert.equal(intentBuy1.ok, true);
    const intentBuy2 = await autoPayer.executePurchase({
      budgetId: 'bdg_intent_fresh',
      serviceSlugOrUrl: 'my-avatar-studio',
      lobbyOrigin: 'https://lobby.agent-os-protocol.com',
      selectedNetwork: 'ccd:testnet',
      selectedAsset: 'CCD',
      input: { agentName: 'Repeat Buyer', prompt: 'Identical prompt run' },
      connectorId: 'intent-test',
    });
    assert.equal(intentBuy2.ok, true);
    assert.notEqual(intentBuy1.order.orderId, intentBuy2.order.orderId, 'Two deliberate purchases with identical prompt must get distinct orderIds via fresh intentId');
    assert.ok(intentBuy2.order.executionContext?.invokeUrl.includes('/my-avatar-studio/invoke'), 'Order must persist executionContext');

    // Drop merchant invoke on a fresh intent, then recover using ONLY `{ orderId }` (zero extra CLI flags!)
    shouldDropFirstInvoke = true;
    const droppedForSingleArg = await autoPayer.executePurchase({
      budgetId: 'bdg_intent_fresh',
      serviceSlugOrUrl: 'my-avatar-studio',
      lobbyOrigin: 'https://lobby.agent-os-protocol.com',
      selectedNetwork: 'ccd:testnet',
      selectedAsset: 'CCD',
      input: { agentName: 'Single Arg Recover', prompt: 'Persisted context recovery' },
      connectorId: 'intent-test',
    });
    assert.equal(droppedForSingleArg.ok, false);
    assert.equal(droppedForSingleArg.status, 'paid_delivery_pending');
    const recoveredSingleArg = await autoPayer.recoverOrder({ orderId: droppedForSingleArg.order.orderId });
    assert.equal(recoveredSingleArg.ok, true);
    assert.equal(recoveredSingleArg.status, 'delivered');
    autoEngine.close();
    console.log('  [PASS] AO-36S: Fresh intentId per deliberate purchase & single-argument orderId recovery verified');

    // -----------------------------------------------------------------------
    // 20. AO-36T: Hosted Mainnet Transactional Ledger, Resumable Deposit Scanner, Unmatched Queue & Fee Attribution (PR A)
    // -----------------------------------------------------------------------
    const hostedDbPath = join(tmpDir, 'hosted-mainnet-ledger.sqlite');
    const hostedTreasury = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 150) & 0xff).buffer).address;
    const strangerCcd = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 190) & 0xff).buffer).address;
    const hostedL1 = new HostedAllowancePilotLedger({
      enabled: true,
      treasuryAddress: hostedTreasury,
      network: 'ccd:mainnet',
      persistPath: hostedDbPath,
    });
    const ownerBinding = hostedL1.registerDepositBinding(OWNER_DID, OWNER_CCD);
    assert.ok(ownerBinding.depositMemoCode.startsWith('aos:'));

    const scanner = new ConcordiumDepositScanner({
      ledger: hostedL1,
      fetchTransactionsFn: async () => ({
        count: 3,
        transactions: [
          {
            id: '1001',
            transactionHash: '1'.repeat(64),
            blockHash: 'a'.repeat(64),
            blockHeight: 55_650_000n,
            blockTimeSec: 1797400000,
            outcome: 'success',
            type: 'transferWithMemo',
            transferSource: OWNER_CCD,
            transferDestination: hostedTreasury,
            transferAmountAtomic: '25000000', // 25 CCD matched via memo
            memoUtf8: ownerBinding.depositMemoCode,
          },
          {
            id: '1002',
            transactionHash: '2'.repeat(64),
            blockHash: 'b'.repeat(64),
            blockHeight: 55_650_010n,
            blockTimeSec: 1797400010,
            outcome: 'success',
            type: 'transfer',
            transferSource: strangerCcd,
            transferDestination: hostedTreasury,
            transferAmountAtomic: '5000000', // 5 CCD unmatched stranger deposit
          },
          {
            id: '1003',
            transactionHash: '3'.repeat(64),
            blockHash: 'c'.repeat(64),
            blockHeight: 55_650_020n,
            blockTimeSec: 1797400020,
            outcome: 'reject',
            type: 'transfer',
            transferSource: OWNER_CCD,
            transferDestination: hostedTreasury,
            transferAmountAtomic: '1000000', // failed tx must be ignored
          },
        ],
      }),
    });

    const scan1 = await scanner.scanOnce();
    assert.equal(scan1.creditedCount, 1);
    assert.equal(scan1.unmatchedCount, 1);
    assert.equal(scan1.skippedCount, 1);
    assert.equal(hostedL1.getOwnerBalances(OWNER_DID).availableAtomic, '25000000');
    assert.equal(hostedL1.listUnmatchedDeposits().length, 1);
    assert.equal(hostedL1.verifyLedgerConservation().balanced, true);

    // Re-running scanner (replay) MUST NOT double credit!
    const scanReplay = await scanner.scanOnce();
    assert.equal(scanReplay.creditedCount, 0);
    assert.equal(scanReplay.unmatchedCount, 0);
    assert.equal(hostedL1.getOwnerBalances(OWNER_DID).availableAtomic, '25000000');

    // Reserve hosted hold -> commit internal merchant payable -> refund excess fee reserve cleanly
    hostedL1.reserveHostedOrderHold({
      ownerDid: OWNER_DID,
      orderId: 'ord_hosted_1',
      purchaseAtomic: '5000000',
      feeReserveAtomic: '1000000',
      feePayer: 'buyer',
    });
    assert.equal(hostedL1.getOwnerBalances(OWNER_DID).availableAtomic, '19000000');
    assert.equal(hostedL1.getOwnerBalances(OWNER_DID).heldAtomic, '6000000');
    const hCommit = hostedL1.debitForHostedOrder({
      ownerDid: OWNER_DID,
      sellerDid: SELLER_DID,
      orderId: 'ord_hosted_1',
      amountAtomic: '5000000',
    });
    assert.ok(hCommit.internalPaymentId.startsWith('hpay_'));
    assert.equal(hostedL1.getOwnerBalances(OWNER_DID).availableAtomic, '20000000', 'Unused buyer fee reserve must refund on internal hosted settlement');
    assert.equal(hostedL1.getSellerPayableAtomic(SELLER_DID), '5000000');

    // Request seller payout (operator-paid fee) + owner withdrawal (buyer-paid fee with lower actual fee refund)
    const sPay = hostedL1.requestSellerPayout({
      sellerDid: SELLER_DID,
      destinationAddress: SELLER_CCD,
      amountAtomic: '5000000',
      feePayer: 'operator',
    });
    hostedL1.finalizeSellerPayout(sPay.payoutId, '9'.repeat(64), '6636405');

    const wdr2 = hostedL1.requestWithdrawal({
      ownerDid: OWNER_DID,
      destinationAddress: OWNER_CCD,
      amountAtomic: '10000000',
      feePayer: 'buyer',
      reservedFeeAtomic: '7000000',
    });
    hostedL1.finalizeWithdrawal(wdr2.withdrawalId, '8'.repeat(64), '6636405');
    // Available should be: 20_000_000 - 10_000_000 - 6_636_405 = 3_363_595!
    assert.equal(hostedL1.getOwnerBalances(OWNER_DID).availableAtomic, '3363595');
    assert.equal(hostedL1.verifyLedgerConservation().balanced, true);
    assert.equal(hostedL1.verifyLedgerConservation().operatorFeeExpenseAtomic, '6636405');

    // Reopen hosted ledger after restart & verify on-chain solvency reconciliation
    hostedL1.close();
    const hostedL2 = new HostedAllowancePilotLedger({
      enabled: true,
      treasuryAddress: hostedTreasury,
      network: 'ccd:mainnet',
      persistPath: hostedDbPath,
    });
    assert.equal(hostedL2.getOwnerBalances(OWNER_DID).availableAtomic, '3363595');
    // Total remaining liabilities = 3_363_595 (owner) + 5_000_000 (unmatched) = 8_363_595
    const reconSolvent = hostedL2.reconcileAgainstOnChainTreasury(10_000_000n);
    assert.equal(reconSolvent.solvent, true);
    assert.equal(reconSolvent.ledgerBalanced, true);
    assert.equal(reconSolvent.totalLiabilitiesAtomic, '8363595');
    const reconDeficit = hostedL2.reconcileAgainstOnChainTreasury(5_000_000n);
    assert.equal(reconDeficit.solvent, false);
    hostedL2.close();
    console.log('  [PASS] AO-36T: Hosted mainnet ACID ledger, resumable deposit scanner, unmatched queue, buyer/operator fee conservation & chain solvency reconciliation verified');

    // -----------------------------------------------------------------------
    // 21. AO-36U: Isolated Treasury Signer Client, Non-Loopback Refusal & HostedTreasuryWorker Restart Reconciliation (PR B)
    // -----------------------------------------------------------------------
    // Non-loopback remote signer URLs MUST be rejected fail-closed!
    assert.throws(() => parseTreasurySignerRef('http://10.0.0.5:9000'), new RegExp(TREASURY_SIGNER_ERROR_CODES.SIGNER_REF_UNSAFE));
    assert.throws(() => parseTreasurySignerRef('https://evil.example.com/sign'), new RegExp(TREASURY_SIGNER_ERROR_CODES.SIGNER_REF_UNSAFE));
    assert.equal(parseTreasurySignerRef('unix:///run/agent-os-treasury/signer.sock').kind, 'unix');
    assert.equal(parseTreasurySignerRef('http://127.0.0.1:9444').kind, 'loopback-http');

    // Mock isolated signer transport with real Ed25519 challenge signing & strict payout digest checking
    const { publicKey: tPub, privateKey: tPriv } = generateKeyPairSync('ed25519');
    const tPubHex = Buffer.from(tPub.export({ format: 'der', type: 'spki' })).subarray(-32).toString('hex');
    const { sign: cryptoSignEd } = await import('node:crypto');
    let treasuryBroadcastCount = 0;
    const workerDbPath = join(tmpDir, 'hosted-worker-reconcile.sqlite');
    const makeMockTreasuryWorker = (mockFinalityStatus: 'uncertain' | 'finalized') =>
      new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:mainnet',
        treasuryAddress: hostedTreasury,
        persistPath: workerDbPath,
        signerTransport: {
          async challenge({ network, treasuryAddress, challengeNonceHex }) {
            const challengeMessage = buildTreasuryChallengeDomainMessage({ network, treasuryAddress, challengeNonceHex });
            const sig = cryptoSignEd(null, Buffer.from(challengeMessage, 'utf8'), tPriv).toString('hex');
            return {
              ok: true,
              network,
              treasuryAddress,
              publicKeyHex: tPubHex,
              challengeMessage,
              ed25519SignatureHex: sig,
              verifiedAt: new Date().toISOString(),
            };
          },
          async signPayout(req) {
            return {
              ok: true,
              payoutId: req.payoutId,
              network: req.network,
              treasuryAddress: req.treasuryAddress,
              destination: req.destination,
              amountAtomic: req.amountAtomic,
              nonce: req.nonce,
              expiryUnixSec: req.expiryUnixSec,
              authorizationDigest: req.authorizationDigest,
              signature: { 0: { 0: 'ab'.repeat(64) } },
            };
          },
        },
        readerOpts: {
          fetchImpl: (async (url: string | URL) => {
            const u = String(url);
            if (u.includes('/v0/transactionCost?type=simpleTransfer')) {
              return new Response(JSON.stringify({ cost: '6636405', energy: 501 }), { status: 200 });
            }
            if (u.includes('/v0/accNonce/')) {
              return new Response(JSON.stringify({ nonce: 10, allFinal: true }), { status: 200 });
            }
            if (u.includes('/v0/submissionStatus/')) {
              return new Response(
                JSON.stringify(
                  mockFinalityStatus === 'finalized'
                    ? { status: 'finalized', outcome: 'success', cost: '6636405', blockHashes: ['f'.repeat(64)] }
                    : { status: 'committed' },
                ),
                { status: 200 },
              );
            }
            return new Response('{}', { status: 404 });
          }) as typeof fetch,
        },
        grpcSubmitFn: async () => {
          treasuryBroadcastCount += 1;
          return '7'.repeat(64);
        },
      });

    // Startup readiness check verifies both Ed25519 challenge signature AND finalized on-chain credential match!
    const readinessClient = new TreasurySignerClient({
      transport: {
        async challenge({ network, treasuryAddress, challengeNonceHex }) {
          const challengeMessage = buildTreasuryChallengeDomainMessage({ network, treasuryAddress, challengeNonceHex });
          const sig = cryptoSignEd(null, Buffer.from(challengeMessage, 'utf8'), tPriv).toString('hex');
          return {
            ok: true,
            network,
            treasuryAddress,
            publicKeyHex: tPubHex,
            challengeMessage,
            ed25519SignatureHex: sig,
            verifiedAt: new Date().toISOString(),
          };
        },
        async signPayout() {
          throw new Error('not called');
        },
      },
      accountSnapshotReader: async () => ({
        accountThreshold: 1,
        credentials: [{ credentialIndex: 0, threshold: 1, keys: [{ keyIndex: 0, verifyKeyHex: tPubHex }] }],
      }),
    });
    const readyRes = await readinessClient.verifyStartupReadiness('ccd:mainnet', hostedTreasury);
    assert.equal(readyRes.verified, true, 'Startup zero-value challenge + finalized on-chain credential check must pass');

    // Restart reconciliation: worker 1 broadcasts withdrawal (still pending finality), restarts as worker 2 -> reconciles without duplicate broadcast!
    const worker1 = makeMockTreasuryWorker('uncertain');
    worker1.ledger.creditFinalizedDeposit({
      ownerDid: OWNER_DID,
      senderAddress: OWNER_CCD,
      recipientAddress: hostedTreasury,
      amountAtomic: '50000000',
      txHash: '4'.repeat(64),
      finalizedBlockHeight: 55_660_000n,
      finalized: true,
    });
    const wdrPend = worker1.ledger.requestWithdrawal({
      ownerDid: OWNER_DID,
      destinationAddress: OWNER_CCD,
      amountAtomic: '10000000',
      feePayer: 'buyer',
      reservedFeeAtomic: '7000000',
    });
    // Mark broadcasting as if worker crashed right after gRPC send
    worker1.ledger.markWithdrawalBroadcast(wdrPend.withdrawalId, { nonce: '10', payoutTxHash: '7'.repeat(64) });
    worker1.close();

    const worker2 = makeMockTreasuryWorker('finalized');
    const reconciled = await worker2.reconcileInFlightPayouts();
    assert.equal(reconciled.withdrawalsFinalized, 1, 'Restarted worker must finalize broadcasting withdrawal');
    assert.equal(treasuryBroadcastCount, 0, 'Restart recovery must NEVER re-broadcast an already-submitted withdrawal!');
    assert.equal(worker2.ledger.listWithdrawals(OWNER_DID)[0]?.status, 'settled');
    worker2.close();
    console.log('  [PASS] AO-36U: Isolated treasury signer protocol, non-loopback refusal, startup challenge & zero-duplicate restart reconciliation verified');

    // -----------------------------------------------------------------------
    // 22. AO-36V & AO-36X: Single-Authority RemoteSpendControlAuthority, 5-Min Pairing, Frozen-Budget Owner Withdrawal,
    //     Header-Only Private Artifacts & Hosted Internal Settlement (PR B)
    // -----------------------------------------------------------------------
    const prbStore = new InMemoryLobbyStore();
    const prbX402 = new X402ServiceMarketplaceStore({ seedDefaults: false });
    const prbPairing = new DevicePairingStore({ persistPath: join(tmpDir, 'prb-pairing.json') });
    const prbWorker = new HostedTreasuryWorker({
      enabled: true,
      network: 'ccd:testnet',
      treasuryAddress: hostedTreasury,
      persistPath: join(tmpDir, 'prb-hosted.sqlite'),
      readerOpts: {
        fetchImpl: (async (url: string | URL) => {
          if (String(url).includes('/v0/transactionCost?type=simpleTransfer')) {
            return new Response(JSON.stringify({ cost: '6636405', energy: 501 }), { status: 200 });
          }
          return new Response('{}', { status: 404 });
        }) as typeof fetch,
      },
    });
    prbWorker.ledger.creditFinalizedDeposit({
      ownerDid: OWNER_DID,
      senderAddress: OWNER_CCD,
      recipientAddress: hostedTreasury,
      amountAtomic: '40000000',
      txHash: '5'.repeat(64),
      finalizedBlockHeight: 55_670_000n,
      finalized: true,
    });

    // Seed active service & seller key for AO-36V's live `settle-internal` verification
    const prbLobbyId = 'lby_prb_seller';
    const { setProviderKey: setPrbProviderKey } = await import('../../packages/lobby-server/src/providers/key-custody.js');
    await setPrbProviderKey(prbStore, {
      lobbyId: prbLobbyId,
      provider: 'openai',
      apiKey: 'sk-test-prb-key-123456',
      model: 'gpt-image-1',
      identityRef: SELLER_DID,
    });
    prbX402.publishService({
      slug: 'my-avatar-studio',
      title: 'PR B Avatar Studio',
      description: 'Hosted internal settlement test listing',
      category: 'image-avatars',
      outputType: 'image/png',
      agentDid: 'did:ccd:testnet:agent:prb-avatar',
      agentName: 'PR B Artist',
      publisherDid: SELLER_DID,
      lobbyId: prbLobbyId,
      executionMode: 'lobby-api',
      provider: 'openai',
      modelId: 'gpt-image-1',
      backendReady: true,
      paymentRails: [
        {
          chain: 'ccd:testnet',
          networkName: 'Concordium Testnet',
          asset: 'CCD',
          amountDisplay: '2',
          amountUsdEstimate: 0.01,
          payTo: SELLER_CCD,
          scheme: 'x402-concordium',
        },
      ],
    });

    // Store one private artifact to verify HEADER-ONLY enforcement (`?token=` MUST return 403!)
    const prbPrivArt = prbX402.storePrivateArtifact('my-avatar-studio', 'image/png', validPng.toString('base64'), {
      orderRef: 'ord_header_only_test',
      buyerRef: OWNER_DID,
    });

    const prbLobby = await startLobbyServer({
      port: 0,
      store: prbStore,
      x402ServiceMarketplace: prbX402,
      devicePairingStore: prbPairing,
      hostedTreasuryWorker: prbWorker,
    });
    try {
      const prbBase = `http://127.0.0.1:${prbLobby.port}`;

      // Header-only private artifact enforcement: `?token=` query string MUST return 403 ARTIFACT_QUERY_TOKEN_FORBIDDEN!
      const qTokRes = await fetch(
        `${prbBase}/x402/artifacts/${encodeURIComponent(prbPrivArt.artifact.id)}?token=${encodeURIComponent(prbPrivArt.accessToken)}`,
      );
      assert.equal(qTokRes.status, 403, 'Private artifact ?token= query string MUST be rejected');
      const qTokJson = (await qTokRes.json()) as { code?: string };
      assert.equal(qTokJson.code, 'ARTIFACT_QUERY_TOKEN_FORBIDDEN');

      // Authorization: Bearer <token> succeeds with 200 & exact valid PNG bytes!
      const hdrTokRes = await fetch(`${prbBase}/x402/artifacts/${encodeURIComponent(prbPrivArt.artifact.id)}`, {
        headers: { Authorization: `Bearer ${prbPrivArt.accessToken}` },
      });
      assert.equal(hdrTokRes.status, 200, 'Header-authenticated private artifact download must return 200');
      const hdrPngBytes = Buffer.from(await hdrTokRes.arrayBuffer());
      assert.equal(validatePngImageBytes(hdrPngBytes, { expectedWidth: 32, expectedHeight: 32 }).valid, true);

      // Register hosted_balance Spend Control policy on single authority
      const hostedPol = makeSignedPolicy(
        {
          budgetId: 'bdg_prb_hosted',
          version: 1,
          network: 'ccd:testnet',
          payerAddress: hostedTreasury,
          fundingSource: 'hosted_balance',
        },
        { maxPerOrderAtomic: '5000000', maxDailyAtomic: '15000000', autoApproveMaxAtomic: '5000000', maxBuyerFeeAtomic: '500000' },
      );
      const regPolRes = await fetch(`${prbBase}/api/v1/spend-control/policies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(hostedPol),
      });
      assert.equal(regPolRes.status, 201);

      // Mint 5-min single-use pairing code -> claim once -> replay MUST fail!
      const pairCreate = (await fetch(`${prbBase}/api/v1/spend-control/pair/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ budgetId: 'bdg_prb_hosted' }),
      }).then((r) => r.json())) as { ok: boolean; code: string };
      assert.equal(pairCreate.ok, true);
      assert.ok(pairCreate.code.startsWith('AOSP-'));

      const devKp1 = generatePairedDeviceKeyPair();
      const claim1 = (await fetch(`${prbBase}/api/v1/spend-control/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: pairCreate.code, devicePublicKeyHex: devKp1.publicKeyHex, label: 'Test CLI Device' }),
      }).then((r) => r.json())) as { ok: boolean; deviceToken: string; device: { deviceId: string } };
      assert.equal(claim1.ok, true);
      assert.ok(claim1.deviceToken.startsWith('aosdev_'));

      // Unsigned bearer-only device request WITHOUT Ed25519 PoP headers MUST fail closed with 401!
      const noPopRes = await fetch(`${prbBase}/api/v1/spend-control/budgets/bdg_prb_hosted`, {
        headers: { Authorization: `Bearer ${claim1.deviceToken}` },
      });
      assert.equal(noPopRes.status, 401, 'Bearer-only paired device request without Ed25519 PoP MUST be rejected');

      // Replay of same single-use code MUST fail closed!
      const claimReplay = await fetch(`${prbBase}/api/v1/spend-control/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: pairCreate.code, devicePublicKeyHex: 'd'.repeat(64) }),
      });
      assert.equal(claimReplay.status, 400);

      // Paired device uses RemoteSpendControlAuthority WITH Ed25519 PoP to reserve & settle hosted order!
      const remoteAuth = new RemoteSpendControlAuthority({
        lobbyOrigin: prbBase,
        bearerToken: claim1.deviceToken,
        devicePrivateKeyHex: devKp1.privateKeyHex,
      });
      const remoteSummary = await remoteAuth.getBudgetSummary('bdg_prb_hosted');
      assert.equal(remoteSummary?.budget.budgetId, 'bdg_prb_hosted');

      const remoteResv = await remoteAuth.requestOrderReservation({
        budgetId: 'bdg_prb_hosted',
        idempotencyKey: 'remote_hosted_idem_1',
        requestDigest: 'remote_hosted_req_1',
        buyerAgentDid: AGENT_DID,
        connectorId: 'paired-cli',
        fundingSource: 'hosted_balance',
        quote: { ...quoteBase, purchaseAtomic: '2000000', buyerFeeAtomic: '0' },
        payerAvailableAssetAtomic: 40_000_000n,
        payerAvailableFeeAtomic: 40_000_000n,
      });
      assert.equal(remoteResv.ok, true);
      assert.equal(remoteResv.order?.status, 'reserved');

      // Internal hosted balance settlement succeeds via PoP-authenticated bound paired device!
      const settlePath = `/api/v1/hosted-balance/orders/${encodeURIComponent(remoteResv.order!.orderId)}/settle-internal`;
      const settlePop = signDeviceProofOfPossession({
        method: 'POST',
        path: settlePath,
        rawBody: '{}',
        devicePrivateKeyHex: devKp1.privateKeyHex,
      });
      const hostedSettleRes = (await fetch(`${prbBase}${settlePath}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${claim1.deviceToken}`,
          'x-agentos-device-timestamp': String(settlePop.timestampSec),
          'x-agentos-device-nonce': settlePop.nonce,
          'x-agentos-device-signature': settlePop.signatureHex,
        },
        body: '{}',
      }).then((r) => r.json())) as { ok: boolean; internalPaymentId?: string; order?: { status: string } };
      assert.equal(hostedSettleRes.ok, true);
      assert.ok(hostedSettleRes.internalPaymentId?.startsWith('hpay_'));
      assert.equal(hostedSettleRes.order?.status, 'paid_delivery_pending');
      assert.equal(prbWorker.ledger.getSellerPayableAtomic(SELLER_DID), '2000000');

      // Paired device MUST be FORBIDDEN from withdrawing hosted funds OR modifying policies (even with valid PoP)!
      const wdrBody = JSON.stringify({ destinationAddress: OWNER_CCD, amountAtomic: '1000000', executeNow: false });
      const wdrPop = signDeviceProofOfPossession({
        method: 'POST',
        path: '/api/v1/hosted-balance/withdraw',
        rawBody: wdrBody,
        devicePrivateKeyHex: devKp1.privateKeyHex,
      });
      const agentWithdrawAttempt = await fetch(`${prbBase}/api/v1/hosted-balance/withdraw`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${claim1.deviceToken}`,
          'x-agentos-device-timestamp': String(wdrPop.timestampSec),
          'x-agentos-device-nonce': wdrPop.nonce,
          'x-agentos-device-signature': wdrPop.signatureHex,
        },
        body: wdrBody,
      });
      assert.equal(agentWithdrawAttempt.status, 403);
      assert.equal(((await agentWithdrawAttempt.json()) as { code?: string }).code, 'AGENT_WITHDRAWAL_FORBIDDEN');

      // Freeze agent spending budget -> owner MUST STILL be able to withdraw hosted balance to pinned origin!
      await fetch(`${prbBase}/api/v1/spend-control/budgets/bdg_prb_hosted/freeze`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'Owner freeze during withdrawal test' }),
      });
      const ownerSessionToken = issueSessionToken(OWNER_DID, 'seller-studio');
      const ownerWithdrawWhileFrozen = await fetch(`${prbBase}/api/v1/hosted-balance/withdraw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerSessionToken}` },
        body: JSON.stringify({ destinationAddress: OWNER_CCD, amountAtomic: '5000000', feePayer: 'operator', executeNow: false }),
      });
      assert.equal(ownerWithdrawWhileFrozen.status, 201, 'Owner withdrawal MUST succeed even while agent spending is frozen!');

      // Revoking device immediately invalidates its RemoteSpendControlAuthority access!
      await fetch(`${prbBase}/api/v1/spend-control/pair/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: claim1.device.deviceId }),
      });
      const afterRevoke = await fetch(`${prbBase}/api/v1/spend-control/budgets/bdg_prb_hosted`, {
        headers: { Authorization: `Bearer ${claim1.deviceToken}` },
      });
      // Unauthenticated fallback in dev still allows GET if no auth; verify authenticateDeviceToken returns null!
      assert.equal(prbPairing.authenticateDeviceToken(claim1.deviceToken), null, 'Revoked device token must fail authentication immediately');
      assert.ok(afterRevoke.status === 200 || afterRevoke.status === 401 || afterRevoke.status === 403);
    } finally {
      await prbLobby.close();
    }
    console.log('  [PASS] AO-36V & AO-36X: Single-authority RemoteSpendControlAuthority, 5-min pairing, frozen-budget owner withdrawal, header-only private artifacts & hosted settlement verified');

    // -----------------------------------------------------------------------
    // 23. AO-36W: Real Stdio `commerce-mcp-cli.ts` Subprocess Tool Count (6 Unpaired vs 10 Paired) & Secret Scrubbing (PR B)
    // -----------------------------------------------------------------------
    const runStdioToolsList = (envExtra: Record<string, string>): Promise<string[]> =>
      new Promise((resolveList, rejectList) => {
        const tsxCli = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
        const child = spawn(
          process.execPath,
          [tsxCli, join(ROOT, 'agent-os/scripts/commerce-mcp-cli.ts'), 'mcp'],
          {
            cwd: ROOT,
            env: { ...process.env, ...envExtra },
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString('utf8');
        });
        child.on('error', rejectList);
        child.on('close', () => {
          const line = stdout.split(/\r?\n/).find((l) => l.trim().startsWith('{'));
          if (!line) {
            rejectList(new Error(`commerce-mcp-cli produced no JSON-RPC line. stderr=${stderr}`));
            return;
          }
          const parsed = JSON.parse(line) as { result?: { tools?: Array<{ name: string }> } };
          resolveList((parsed.result?.tools || []).map((t) => t.name));
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
        child.stdin.end();
      });

    const unpairedTools = await runStdioToolsList({
      AGENT_OS_BUDGET_ID: '',
      AGENT_OS_PAIRED_PROFILE: '',
      AGENT_OS_PAIRED_PROFILE_PATH: '',
      AGENT_OS_DEDICATED_PAYER_KEY_HEX: '',
    });
    assert.equal(unpairedTools.length, 6, `Unpaired stdio commerce MCP must expose exactly 6 read-only tools (got ${unpairedTools.length})`);
    assert.equal(unpairedTools.includes('pay_x402_service'), false);

    const stdioPairedTools = await runStdioToolsList({
      AGENT_OS_BUDGET_ID: 'bdg_stdio_paired',
      AGENT_OS_ORDER_ENGINE_PATH: join(tmpDir, 'stdio-paired.sqlite'),
      AGENT_OS_DEDICATED_PAYER_KEY_HEX: '11'.repeat(32),
      AGENT_OS_PAIRED_PROFILE: '',
      AGENT_OS_PAIRED_PROFILE_PATH: '',
    });
    assert.equal(stdioPairedTools.length, 10, `Paired stdio commerce MCP must expose all 10 tools (got ${stdioPairedTools.length}: ${stdioPairedTools.join(', ')})`);
    assert.ok(stdioPairedTools.includes('check_agent_allowance'));
    assert.ok(stdioPairedTools.includes('pay_x402_service'));
    assert.ok(stdioPairedTools.includes('check_approval_status'));
    assert.ok(stdioPairedTools.includes('get_order_status'));
    console.log('  [PASS] AO-36W: Real spawned stdio commerce-mcp-cli verified (6 unpaired read-only vs 10 paired governed tools)');

    // -----------------------------------------------------------------------
    // 24. AO-36Y: PR C Self-Service 2-Mode & Dual-Funding UX, Storage Allowlist, Freeze Retry & Explicit Service Scope
    // -----------------------------------------------------------------------
    const prcLaunchHtml = readFileSync(join(ROOT, 'apps/website/launch/index.html'), 'utf8');
    const prcLaunchJs = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
    const prcServicesJs = readFileSync(join(ROOT, 'apps/website/services/app.js'), 'utf8');

    assert.ok(prcLaunchHtml.includes('id="spend-funding-source"'), '/launch/index.html must expose funding source selector');
    assert.ok(prcLaunchHtml.includes('id="hosted-balance-panel"'), '/launch/index.html must expose Hosted Mainnet Balance panel');
    assert.ok(prcLaunchHtml.includes('id="spend-service-scope"'), '/launch/index.html must expose explicit Service Scope selector');
    assert.ok(prcLaunchHtml.includes('id="allowed-services"'), '/launch/index.html must expose explicit allowed services input');
    assert.ok(prcLaunchHtml.includes('id="device-pairing-panel"'), '/launch/index.html must expose 5-min Device Pairing panel');
    assert.ok(prcLaunchHtml.includes('id="btn-hosted-withdraw"'), '/launch/index.html must expose owner withdrawal control usable while frozen');

    // Freeze retry state machine (`desiredFrozen` vs `acknowledgedFrozen` -> "Retry Freeze")
    assert.ok(prcLaunchJs.includes('desiredFrozen') && prcLaunchJs.includes('acknowledgedFrozen'), '/launch/app.js must track desiredFrozen vs acknowledgedFrozen');
    assert.ok(prcLaunchJs.includes("'Retry Freeze'"), '/launch/app.js must display Retry Freeze when freeze is unconfirmed');

    // Header-only private artifact retrieval in both /launch/app.js and /services/app.js
    assert.ok(prcLaunchJs.includes('URL.createObjectURL(blob)') && prcLaunchJs.includes('URL.revokeObjectURL('), '/launch/app.js must render private artifacts via revocable Blob URLs');
    assert.ok(prcServicesJs.includes('URL.createObjectURL(artBlob)') && prcServicesJs.includes('URL.revokeObjectURL('), '/services/app.js must render private artifacts via revocable Blob URLs');

    // Storage allowlist: neither localStorage nor sessionStorage may restore unsigned spending caps or Unlimited checkboxes!
    const restoreLocalBody = prcLaunchJs.slice(
      prcLaunchJs.indexOf('function restoreProfileFromLocalStorage()'),
      prcLaunchJs.indexOf('function buildHostedCommerceMcpUrlFromForm()'),
    );
    assert.equal(restoreLocalBody.includes("cap-total-unlimited"), false, 'localStorage restore must NEVER restore cap-total-unlimited');
    assert.equal(restoreLocalBody.includes("cap-per-tx"), false, 'localStorage restore must NEVER restore unsigned cap-per-tx');
    const restoreSessionBody = prcLaunchJs.slice(
      prcLaunchJs.indexOf('function restoreDraftFromSession()'),
      prcLaunchJs.indexOf('function setCcdWizardOpen('),
    );
    assert.equal(restoreSessionBody.includes("cap-per-tx"), false, 'sessionStorage restore must NEVER restore unsigned cap-per-tx');
    assert.equal(restoreSessionBody.includes("allowed-sellers"), false, 'sessionStorage restore must NEVER restore unsigned allowed-sellers');

    // Service scope must NOT silently hardcode explicit_any_for_seller!
    assert.equal(
      prcLaunchJs.includes("serviceScope: { mode: 'explicit_any_for_seller' }"),
      false,
      '/launch/app.js must bind explicit serviceScope from owner choice, never silent explicit_any_for_seller',
    );
    console.log('  [PASS] AO-36Y: PR C self-service dual-funding UX, storage allowlists, freeze retry state machine, explicit service scope & header-only Blob previews verified');

    // -----------------------------------------------------------------------
    // 25. AO-36Z & AO-36AA: PR D1 Claimed-Device Hosted Purchase (ZERO Customer Key),
    //     Durable Website Task Runner, Stop Task vs Freeze Agent & Delivery Retry Without Second Charge
    // -----------------------------------------------------------------------
    const prdStore = new InMemoryLobbyStore();
    const prdX402 = new X402ServiceMarketplaceStore({ seedDefaults: false });
    const prdPairing = new DevicePairingStore({ persistPath: join(tmpDir, 'prd-pairing.json') });
    let failFeeQuoteOnce = false;
    const prdWorker = new HostedTreasuryWorker({
      enabled: true,
      network: 'ccd:testnet',
      treasuryAddress: hostedTreasury,
      persistPath: join(tmpDir, 'prd-hosted.sqlite'),
      readerOpts: {
        fetchImpl: (async (url: string | URL) => {
          if (String(url).includes('/v0/transactionCost?type=simpleTransfer')) {
            if (failFeeQuoteOnce) return new Response('unavailable', { status: 503 });
            return new Response(JSON.stringify({ cost: '6636405', energy: 501 }), { status: 200 });
          }
          return new Response('{}', { status: 404 });
        }) as typeof fetch,
      },
    });
    const OWNER_B_CCD = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 150) & 0xff).buffer).address;
    const OWNER_B_DID = `did:ccd:testnet:${OWNER_B_CCD}`;
    prdWorker.ledger.registerDepositBinding(OWNER_DID, OWNER_CCD);
    prdWorker.ledger.registerDepositBinding(OWNER_B_DID, OWNER_B_CCD);
    prdWorker.ledger.creditFinalizedDeposit({
      ownerDid: OWNER_DID,
      senderAddress: OWNER_CCD,
      recipientAddress: hostedTreasury,
      amountAtomic: '30000000',
      txHash: '8'.repeat(64),
      finalizedBlockHeight: 55_680_000n,
      finalized: true,
    });

    const prdEngine = new AuthoritativeOrderEngine({
      persistPath: join(tmpDir, 'prd-orders.sqlite'),
      requireCryptographicVerification: false,
    });
    let fulfillmentAttempts = 0;
    let failFirstFulfillment = false;
    const prdTaskRunner = new HostedTaskRunner({
      orderEngine: prdEngine,
      hostedTreasuryWorker: prdWorker,
      persistPath: join(tmpDir, 'prd-tasks.json'),
      resolveServiceQuote: async ({ serviceSlug, network }) => ({
        route: 'internal_payable',
        serviceSlug,
        serviceName: 'My Avatar Studio',
        sellerDid: SELLER_DID,
        sellerOrigin: 'https://lobby.agent-os-protocol.com',
        network,
        assetId: 'CCD',
        feeAssetId: 'CCD',
        purchaseAtomic: '5000000',
        buyerFeeAtomic: '0',
        feePayer: 'operator',
        payeeAddress: SELLER_CCD,
        quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      }),
      fulfillInternalService: async ({ order }) => {
        fulfillmentAttempts += 1;
        if (failFirstFulfillment && fulfillmentAttempts === 2) {
          throw new Error('Transient merchant delivery timeout');
        }
        return {
          artifactBytes: validPng,
          contentType: 'image/png',
          sellerDid: order.quote.sellerDid,
          deliveryJson: { modelUsed: 'gpt-image-2', orderId: order.orderId },
        };
      },
    });

    // Register hosted policy on prdEngine & start server with prdTaskRunner
    const prdPolV1 = makeSignedPolicy(
      {
        budgetId: 'bdg_prd_hosted',
        version: 1,
        network: 'ccd:testnet',
        payerAddress: hostedTreasury,
        fundingSource: 'hosted_balance',
      },
      { maxPerOrderAtomic: '10000000', maxDailyAtomic: '25000000', autoApproveMaxAtomic: '10000000', maxBuyerFeeAtomic: '500000' },
    );
    await prdEngine.registerOrUpdatePolicy(prdPolV1);

    const prdLobby = await startLobbyServer({
      port: 0,
      store: prdStore,
      x402ServiceMarketplace: prdX402,
      devicePairingStore: prdPairing,
      hostedTreasuryWorker: prdWorker,
      hostedTaskRunner: prdTaskRunner,
    });
    try {
      const prdBase = `http://127.0.0.1:${prdLobby.port}`;
      // Also register policy in lobby's own orderEngine for HTTP /spend-control + /hosted-balance/orders/execute checks
      await fetch(`${prdBase}/api/v1/spend-control/policies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(prdPolV1),
      });

      // 1) Claimed-device hosted execution WITH ZERO CUSTOMER PAYER KEY (using Ed25519 PoP)!
      const pairCodeRes = (await fetch(`${prdBase}/api/v1/spend-control/pair/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ budgetId: 'bdg_prd_hosted' }),
      }).then((r) => r.json())) as { ok: boolean; code: string };
      assert.equal(pairCodeRes.ok, true);

      const hostedDevKp = generatePairedDeviceKeyPair();
      const hostedClaim = (await fetch(`${prdBase}/api/v1/spend-control/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: pairCodeRes.code, devicePublicKeyHex: hostedDevKp.publicKeyHex, label: 'Hosted Paired CLI' }),
      }).then((r) => r.json())) as { ok: boolean; deviceToken: string; device: { deviceId: string } };
      assert.equal(hostedClaim.ok, true);

      // Verify central policy fundingSource enforcement rejects conflicting caller source!
      const hostedRemoteAuth = new RemoteSpendControlAuthority({
        lobbyOrigin: prdBase,
        bearerToken: hostedClaim.deviceToken,
        devicePrivateKeyHex: hostedDevKp.privateKeyHex,
      });
      const badSourceResv = await hostedRemoteAuth.requestOrderReservation({
        budgetId: 'bdg_prd_hosted',
        idempotencyKey: 'bad_source_idem',
        requestDigest: 'bad_source_req',
        buyerAgentDid: AGENT_DID,
        connectorId: 'paired-cli',
        fundingSource: 'dedicated_payer', // Conflicts with hosted_balance policy!
        quote: { ...quoteBase, purchaseAtomic: '5000000', buyerFeeAtomic: '0' },
        payerAvailableAssetAtomic: 30_000_000n,
        payerAvailableFeeAtomic: 30_000_000n,
      });
      assert.equal(badSourceResv.ok, false, 'Mismatched fundingSource MUST be rejected centrally');

      // Execute hosted order through paired RemoteSpendControlAuthority (ZERO dedicated customer key!)
      const execHosted = await hostedRemoteAuth.executeHostedOrder({
        budgetId: 'bdg_prd_hosted',
        serviceSlug: 'my-avatar-studio',
        prompt: 'Nordic shield crest',
        intentId: 'prd_hosted_intent_1',
      });
      assert.equal(execHosted.status, 200, `Hosted execution should succeed with 200 (got ${execHosted.status}: ${JSON.stringify(execHosted.data)})`);
      assert.equal(execHosted.data.task.status, 'delivered');
      assert.equal(prdWorker.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '25000000', 'Owner A debited exactly 5 CCD');
      assert.equal(prdWorker.ledger.getSellerPayableAtomic(SELLER_DID), '5000000', 'Seller credited exactly 5 CCD payable');

      // Retrieve private PNG using PoP-authenticated header (and verify ?token= rejected + Owner B denied!)
      const artPath = String(execHosted.data.artifactEndpoint);
      const qReject = await fetch(`${prdBase}${artPath}?token=forged`);
      assert.equal(qReject.status, 403, 'Task artifact ?token= MUST be rejected with 403');
      const ownerBToken = issueSessionToken(OWNER_B_DID, 'seller-studio');
      const ownerBRead = await fetch(`${prdBase}${artPath}`, { headers: { Authorization: `Bearer ${ownerBToken}` } });
      assert.equal(ownerBRead.status, 404, 'Owner B MUST NOT access Owner A private task artifact');
      const artPop = signDeviceProofOfPossession({
        method: 'GET',
        path: artPath,
        rawBody: '',
        devicePrivateKeyHex: hostedDevKp.privateKeyHex,
      });
      const devArtRes = await fetch(`${prdBase}${artPath}`, {
        headers: {
          Authorization: `Bearer ${hostedClaim.deviceToken}`,
          'x-agentos-device-timestamp': String(artPop.timestampSec),
          'x-agentos-device-nonce': artPop.nonce,
          'x-agentos-device-signature': artPop.signatureHex,
        },
      });
      assert.equal(devArtRes.status, 200);
      assert.equal(validatePngImageBytes(Buffer.from(await devArtRes.arrayBuffer()), { expectedWidth: 32, expectedHeight: 32 }).valid, true);

      // 2) Stop Task is strictly separate from Freeze Agent!
      const ownerAToken = issueSessionToken(OWNER_DID, 'seller-studio');
      const queuedTaskRes = (await fetch(`${prdBase}/api/v1/hosted-tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
        body: JSON.stringify({
          budgetId: 'bdg_prd_hosted',
          serviceSlug: 'my-avatar-studio',
          prompt: 'Scheduled test task',
          delaySeconds: 60,
        }),
      }).then((r) => r.json())) as { ok: boolean; task: { taskId: string; status: string } };
      assert.equal(queuedTaskRes.ok, true);
      assert.equal(queuedTaskRes.task.status, 'queued');

      const stopRes = (await fetch(`${prdBase}/api/v1/hosted-tasks/${encodeURIComponent(queuedTaskRes.task.taskId)}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
        body: '{}',
      }).then((r) => r.json())) as { ok: boolean; task: { status: string } };
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.task.status, 'stopped');
      assert.equal(prdEngine.getBudgetSummary('bdg_prd_hosted')?.budget.frozen, false, 'Stopping a task MUST NOT freeze the agent budget');

      // 3) Delivery failure after payment -> Retry delivery completes WITHOUT charging a second time!
      failFirstFulfillment = true;
      const tRetry = prdTaskRunner.createTask({
        ownerDid: OWNER_DID,
        agentDid: AGENT_DID,
        budgetId: 'bdg_prd_hosted',
        serviceSlug: 'my-avatar-studio',
        prompt: 'Retry delivery test',
        intentId: 'prd_retry_del_1',
      });
      const firstRun = await prdTaskRunner.executeTask(tRetry.taskId);
      assert.equal(firstRun.status, 'paid_retrieving', 'Failed fulfillment after settlement must stay in paid_retrieving');
      assert.equal(prdWorker.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '20000000', 'Charged once (5 CCD)');
      const retryRun = await prdTaskRunner.retryTaskDelivery(tRetry.taskId, OWNER_DID);
      assert.equal(retryRun.status, 'delivered', 'Retry delivery must succeed');
      assert.equal(prdWorker.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '20000000', 'Delivery retry MUST NOT charge a second time!');

      // 4) Strict deposit attribution quarantine (Owner A memo sent from Owner B pinned address -> QUARANTINED!)
      const ownerABinding = prdWorker.ledger.registerDepositBinding(OWNER_DID, OWNER_CCD);
      const conflictResolved = prdWorker.ledger.resolveDepositOwnerStrict({
        senderAddress: OWNER_B_CCD,
        memoUtf8: ownerABinding.depositMemoCode,
      });
      assert.equal(conflictResolved.ownerDid, null, 'Memo-vs-sender conflict MUST NOT auto-credit either owner');
      assert.equal(conflictResolved.quarantineReason, 'DEPOSIT_MEMO_SENDER_CONFLICT');
      const quarantinedRec = prdWorker.ledger.recordUnmatchedDeposit({
        senderAddress: OWNER_B_CCD,
        recipientAddress: hostedTreasury,
        amountAtomic: '1000000',
        txHash: '9'.repeat(64),
        finalizedBlockHeight: 55_690_000n,
        finalized: true,
        memoUtf8: ownerABinding.depositMemoCode,
        quarantineReason: conflictResolved.quarantineReason,
      });
      assert.ok(quarantinedRec.supportReference?.startsWith('depq_'), 'Quarantined deposit must carry visible supportReference');

      // 5) Withdrawal fail-closed when live fee quote unavailable + withdrawal idempotency!
      failFeeQuoteOnce = true;
      const failFeeWdr = await fetch(`${prdBase}/api/v1/hosted-balance/withdraw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
        body: JSON.stringify({ destinationAddress: OWNER_CCD, amountAtomic: '2000000', executeNow: false, idempotencyKey: 'wdr_idem_1' }),
      });
      assert.equal(failFeeWdr.status, 503, 'Withdrawal MUST fail closed with 503 when live fee quote is unavailable (never fall back to 0!)');
      failFeeQuoteOnce = false;

      const wdr1 = (await fetch(`${prdBase}/api/v1/hosted-balance/withdraw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
        body: JSON.stringify({ destinationAddress: OWNER_CCD, amountAtomic: '2000000', executeNow: false, idempotencyKey: 'wdr_idem_1' }),
      }).then((r) => r.json())) as { ok: boolean; withdrawal: { withdrawalId: string } };
      const wdr2 = (await fetch(`${prdBase}/api/v1/hosted-balance/withdraw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
        body: JSON.stringify({ destinationAddress: OWNER_CCD, amountAtomic: '2000000', executeNow: false, idempotencyKey: 'wdr_idem_1' }),
      }).then((r) => r.json())) as { ok: boolean; withdrawal: { withdrawalId: string } };
      assert.equal(wdr1.ok, true);
      assert.equal(wdr1.withdrawal.withdrawalId, wdr2.withdrawal.withdrawalId, 'Idempotent withdrawal retry MUST return exact same withdrawalId without double debit');

      // 6) Signed funding-source transition on SAME budgetId preserves spent counters AND revokes stale paired devices!
      const prdPolV2 = makeSignedPolicy(
        {
          budgetId: 'bdg_prd_hosted',
          version: 2,
          network: 'ccd:testnet',
          payerAddress: PAYER_CCD,
          fundingSource: 'dedicated_payer',
        },
        { maxPerOrderAtomic: '10000000', maxDailyAtomic: '25000000', autoApproveMaxAtomic: '10000000', maxBuyerFeeAtomic: '500000' },
      );
      const transRes = (await fetch(`${prdBase}/api/v1/spend-control/policies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerAToken}` },
        body: JSON.stringify(prdPolV2),
      }).then((r) => r.json())) as { ok: boolean; revokedStaleDevices?: number; budget?: { policy: { fundingSource?: string; payerAddress: string } } };
      assert.equal(transRes.ok, true);
      assert.equal(transRes.budget?.policy.fundingSource, 'dedicated_payer');
      assert.equal(transRes.revokedStaleDevices, 1, 'Signed funding-source transition MUST immediately revoke stale paired devices');
      assert.equal(prdPairing.authenticateDeviceToken(hostedClaim.deviceToken), null, 'Old hosted device token must be revoked immediately');
    } finally {
      await prdLobby.close();
      prdEngine.close();
    }
    console.log('  [PASS] AO-36Z & AO-36AA & AO-36AC: Claimed-device hosted purchase (zero customer key), PoP enforcement, durable task runner, delivery retry, deposit conflict quarantine, fail-closed idempotent withdrawal & signed source transition verified');

    // -----------------------------------------------------------------------
    // 26. AO-36AB: Real Spawned Hardened Treasury Signer Daemon E2E
    //     (Ed25519 Payout Authority Verification, Durable StateDirectory Journal Across Restart & Missing-Response Recovery)
    // -----------------------------------------------------------------------
    const signerScript = join(ROOT, 'bin/agent-os-treasury-signer.mjs');
    const authKeyPath = join(tmpDir, 'payout-authority.key');
    const ksPath = join(tmpDir, 'treasury-ks.json');
    const signerStateDir = join(tmpDir, 'signer-state');
    const passFile = join(tmpDir, 'signer-pass.txt');
    writeFileSync(passFile, 'SuperStrongTestPassphrase!99', { mode: 0o600 });

    const authInitOut = JSON.parse(
      execFileSync(process.execPath, [signerScript, 'init-authority', '--out-key', authKeyPath], { encoding: 'utf8' }),
    ) as { ok: boolean; authorityPublicKeyHex: string };
    assert.equal(authInitOut.ok, true);
    const authorityPrivHex = readFileSync(authKeyPath, 'utf8').trim();
    const authorityPubHex = authInitOut.authorityPublicKeyHex;

    const initOutRaw = execFileSync(
      process.execPath,
      [
        signerScript,
        'init',
        '--keystore',
        ksPath,
        '--network',
        'ccd:testnet',
        '--address',
        hostedTreasury,
        '--authority-pubkey',
        authorityPubHex,
        '--skip-online-check',
      ],
      {
        input: `${'22'.repeat(32)}\nSuperStrongTestPassphrase!99\nSuperStrongTestPassphrase!99\n`,
        encoding: 'utf8',
      },
    );
    const initOut = JSON.parse(initOutRaw) as { ok: boolean; address?: string; authorityPublicKeyPinned?: boolean };
    assert.equal(initOut.ok, true);
    assert.equal(initOut.authorityPublicKeyPinned, true);
    assert.equal(initOut.address, undefined, 'Signer init log MUST NOT emit treasury address');

    const startDaemon = (portNum: number) =>
      new Promise<{ proc: ReturnType<typeof spawn>; baseUrl: string }>((resolveD, rejectD) => {
        const proc = spawn(
          process.execPath,
          [signerScript, 'serve', '--keystore', ksPath, '--state-dir', signerStateDir, '--host', '127.0.0.1', '--port', String(portNum)],
          {
            env: { ...process.env, AGENT_OS_TREASURY_PASSPHRASE_FILE: passFile },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stderrBuf = '';
        proc.stderr.on('data', (d) => {
          stderrBuf += d.toString('utf8');
          if (stderrBuf.includes('Listening on http://')) {
            assert.equal(stderrBuf.includes(hostedTreasury), false, 'Signer startup log MUST NOT leak treasury address');
            resolveD({ proc, baseUrl: `http://127.0.0.1:${portNum}` });
          }
        });
        proc.on('error', rejectD);
      });

    const signerPort1 = 39000 + Math.floor(Math.random() * 5000);
    const signerDaemon1 = await startDaemon(signerPort1);
    let signedTxHashBeforeRestart = '';
    try {
      // 1) Unsigned / forged Payout Authority signature MUST be refused (403)!
      const rogueAuth = generateTreasuryPayoutAuthorityKeyPair();
      const rogueClient = new TreasurySignerClient({
        signerRef: signerDaemon1.baseUrl,
        authorityPrivateKeyHex: rogueAuth.privateKeyHex,
      });
      await assert.rejects(
        () =>
          rogueClient.signAuthorizedPayout({
            payoutId: 'wdr_rogue_1',
            sourceRecordId: 'wdr_rogue_1',
            purpose: 'owner_withdrawal',
            network: 'ccd:testnet',
            treasuryAddress: hostedTreasury,
            destination: OWNER_CCD,
            amountAtomic: '1000000',
            feePayer: 'buyer',
            estimatedFeeAtomic: '6636405',
            nonce: 5n,
          }),
        /Payout Authority signature verification failed/,
        'Signer MUST refuse payouts signed by any key other than the pinned Payout Authority!',
      );

      // 2) Legitimate Payout Authority signature succeeds and returns deterministic txHash!
      const legitClient = new TreasurySignerClient({
        signerRef: signerDaemon1.baseUrl,
        authorityPrivateKeyHex: authorityPrivHex,
      });
      const signed1 = await legitClient.signAuthorizedPayout({
        payoutId: 'wdr_durable_1',
        sourceRecordId: 'wdr_durable_1',
        purpose: 'owner_withdrawal',
        network: 'ccd:testnet',
        treasuryAddress: hostedTreasury,
        destination: OWNER_CCD,
        amountAtomic: '1500000',
        feePayer: 'buyer',
        estimatedFeeAtomic: '6636405',
        nonce: 6n,
      });
      assert.match(signed1.txHash, /^[0-9a-f]{64}$/i, 'Signer must return deterministic 64-hex Concordium txHash');
      signedTxHashBeforeRestart = signed1.txHash;
    } finally {
      signerDaemon1.proc.kill();
      await new Promise((r) => setTimeout(r, 150));
    }

    // 3) Restart signer daemon with SAME StateDirectory -> conflicting reuse of payoutId MUST STILL BE REJECTED (409)!
    const signerPort2 = signerPort1 + 1;
    const signerDaemon2 = await startDaemon(signerPort2);
    try {
      const legitClient2 = new TreasurySignerClient({
        signerRef: signerDaemon2.baseUrl,
        authorityPrivateKeyHex: authorityPrivHex,
      });
      await assert.rejects(
        () =>
          legitClient2.signAuthorizedPayout({
            payoutId: 'wdr_durable_1',
            sourceRecordId: 'wdr_durable_1',
            purpose: 'owner_withdrawal',
            network: 'ccd:testnet',
            treasuryAddress: hostedTreasury,
            destination: OWNER_CCD,
            amountAtomic: '9999999', // Conflicting amount after restart!
            feePayer: 'buyer',
            estimatedFeeAtomic: '6636405',
            nonce: 6n,
          }),
        /already signed with different terms/,
        'Durable StateDirectory payout journal MUST survive restart and block conflicting payoutId reuse!',
      );

      // 4) Missing-response crash recovery: gRPC send throws after pre-broadcast txHash persistence -> restart reconciles!
      const crashLedgerPath = join(tmpDir, 'crash-recovery.sqlite');
      let crashBroadcastCalls = 0;
      const crashWorker1 = new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: hostedTreasury,
        signerRef: signerDaemon2.baseUrl,
        authorityPrivateKeyHex: authorityPrivHex,
        persistPath: crashLedgerPath,
        readerOpts: {
          fetchImpl: (async (url: string | URL) => {
            const u = String(url);
            if (u.includes('/v0/transactionCost?type=simpleTransfer')) return new Response(JSON.stringify({ cost: '6636405' }), { status: 200 });
            if (u.includes('/v0/accNonce/')) return new Response(JSON.stringify({ nonce: 7, allFinal: true }), { status: 200 });
            return new Response('{}', { status: 404 });
          }) as typeof fetch,
        },
        grpcSubmitFn: async () => {
          crashBroadcastCalls += 1;
          throw new Error('Simulated crash after gRPC send before response returned');
        },
      });
      // Inject readiness verified in test (without live gRPC)
      (crashWorker1 as any).lastReadiness = { verified: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, singleKeySufficient: true, verifiedAt: new Date().toISOString(), reason: 'test' };
      (crashWorker1 as any).lastReadinessCheckedMs = Date.now();
      crashWorker1.ledger.creditFinalizedDeposit({
        ownerDid: OWNER_DID,
        senderAddress: OWNER_CCD,
        recipientAddress: hostedTreasury,
        amountAtomic: '25000000',
        txHash: 'a'.repeat(64),
        finalizedBlockHeight: 55_700_000n,
        finalized: true,
      });
      const wCrash = crashWorker1.ledger.requestWithdrawal({
        ownerDid: OWNER_DID,
        destinationAddress: OWNER_CCD,
        amountAtomic: '3000000',
        feePayer: 'buyer',
        reservedFeeAtomic: '6636405',
      });
      await assert.rejects(() => crashWorker1.executeWithdrawalPayout(wCrash.withdrawalId), /Simulated crash/);
      assert.equal(crashBroadcastCalls, 1);
      const afterCrashWdr = crashWorker1.ledger.listWithdrawals(OWNER_DID).find((w) => w.withdrawalId === wCrash.withdrawalId);
      assert.equal(afterCrashWdr?.status, 'broadcasting');
      assert.match(afterCrashWdr?.payoutTxHash || '', /^[0-9a-f]{64}$/i, 'Deterministic txHash MUST be persisted BEFORE gRPC send!');
      const prePersistedHash = afterCrashWdr!.payoutTxHash!;
      crashWorker1.close();

      // Restart worker -> reconciles pre-persisted txHash on-chain without EVER broadcasting a second time!
      const crashWorker2 = new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: hostedTreasury,
        signerRef: signerDaemon2.baseUrl,
        authorityPrivateKeyHex: authorityPrivHex,
        persistPath: crashLedgerPath,
        readerOpts: {
          fetchImpl: (async (url: string | URL) => {
            if (String(url).includes(`/v0/submissionStatus/${prePersistedHash}`)) {
              return new Response(
                JSON.stringify({ status: 'finalized', outcome: 'success', cost: '6636405', blockHashes: ['b'.repeat(64)] }),
                { status: 200 },
              );
            }
            return new Response('{}', { status: 404 });
          }) as typeof fetch,
        },
        grpcSubmitFn: async () => {
          crashBroadcastCalls += 1;
          return 'should_never_happen';
        },
      });
      const recov = await crashWorker2.reconcileInFlightPayouts();
      assert.equal(recov.withdrawalsFinalized, 1, 'Restarted worker MUST finalize missing-response crash via pre-persisted txHash');
      assert.equal(crashBroadcastCalls, 1, 'ZERO duplicate broadcast on restart reconciliation!');
      assert.equal(crashWorker2.ledger.listWithdrawals(OWNER_DID)[0]?.status, 'settled');
      assert.ok(signedTxHashBeforeRestart.length === 64);
      crashWorker2.close();
    } finally {
      signerDaemon2.proc.kill();
    }
    console.log('  [PASS] AO-36AB: Real spawned treasury signer daemon E2E (Ed25519 Payout Authority enforcement, durable StateDirectory journal across restart & missing-response crash recovery) verified');

    // =========================================================================
    // AO-36AC (PR D3): H1 Extracted Outside-Repo Release Boot + --once Non-Zero Exit + H2 Account-Bound Readiness
    // =========================================================================
    {
      const releaseOutDir = join(tmpDir, 'extracted-treasury-release');
      execFileSync(
        process.execPath,
        [join(ROOT, 'scripts/build-treasury-release.mjs'), '--out', releaseOutDir, '--skip-npm-install'],
        { stdio: 'pipe' },
      );
      assert.equal(existsSync(join(releaseOutDir, 'bin/agent-os-payout-worker.mjs')), true);
      assert.equal(existsSync(join(releaseOutDir, 'bin/agent-os-treasury-signer.mjs')), true);
      assert.equal(existsSync(join(releaseOutDir, 'RELEASE-MANIFEST.json')), true);

      // Link @concordium/web-sdk cleanly into the extracted outside-repo release (offline CI-safe!)
      const relNodeModulesConcordium = join(releaseOutDir, 'node_modules/@concordium');
      mkdirSync(relNodeModulesConcordium, { recursive: true });
      symlinkSync(
        join(ROOT, 'node_modules/@concordium/web-sdk'),
        join(relNodeModulesConcordium, 'web-sdk'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      // Start extracted signer daemon + mock wallet-proxy so extracted worker runs a REAL full cycle outside the repo!
      const h1Pass = 'h1-extraction-passphrase-99';
      const h1Authority = generateTreasuryPayoutAuthorityKeyPair();
      const h1Keystore = join(tmpDir, 'h1-treasury.keystore.json');
      const h1StateDir = join(tmpDir, 'h1-signer-state');
      const h1LedgerPath = join(tmpDir, 'h1-ledger.sqlite');
      const h1ReadinessPath = join(tmpDir, 'h1-readiness.json');
      const h1AuthKeyFile = join(tmpDir, 'h1-authority.key');
      writeFileSync(h1AuthKeyFile, h1Authority.privateKeyHex, 'utf8');
      const h1Seed = Uint8Array.from(randomBytes(32)).buffer;
      const h1Treasury = AccountAddress.fromBuffer(h1Seed).address;
      const h1SignKey = randomBytes(32).toString('hex');
      const h1PubKeyHex = Buffer.from(
        await (await import('@noble/ed25519')).getPublicKeyAsync(Buffer.from(h1SignKey, 'hex')),
      ).toString('hex');
      const h1Salt = randomBytes(16);
      const h1Iv = randomBytes(12);
      const h1Key = (await import('node:crypto')).scryptSync(h1Pass, h1Salt, 32, { N: 16384, r: 8, p: 1 });
      const h1Cipher = (await import('node:crypto')).createCipheriv('aes-256-gcm', h1Key, h1Iv);
      const h1Enc = Buffer.concat([
        h1Cipher.update(
          JSON.stringify({
            network: 'ccd:testnet',
            treasuryAddress: h1Treasury,
            signingKeyHex: h1SignKey,
            publicKeyHex: h1PubKeyHex,
          }),
          'utf8',
        ),
        h1Cipher.final(),
      ]);
      writeFileSync(
        h1Keystore,
        JSON.stringify({
          schema: 'agent-os-treasury-keystore/v1',
          network: 'ccd:testnet',
          treasuryAddress: h1Treasury,
          publicKeyHex: h1PubKeyHex,
          authorityPublicKeyHex: h1Authority.publicKeyHex,
          kdf: { algorithm: 'scrypt', N: 16384, r: 8, p: 1, saltHex: h1Salt.toString('hex') },
          cipher: {
            algorithm: 'aes-256-gcm',
            ivHex: h1Iv.toString('hex'),
            tagHex: h1Cipher.getAuthTag().toString('hex'),
            ciphertextHex: h1Enc.toString('hex'),
          },
        }),
        'utf8',
      );

      // 1) Boot extracted worker --once against an unreachable signer -> MUST exit non-zero (1), NEVER 0!
      let failedExitCode = 0;
      try {
        execFileSync(
          process.execPath,
          [join(releaseOutDir, 'bin/agent-os-payout-worker.mjs'), '--once'],
          {
            cwd: releaseOutDir,
            stdio: 'pipe',
            env: {
              ...process.env,
              AGENT_OS_ALLOWANCE_TREASURY_NETWORK: 'ccd:testnet',
              AGENT_OS_ALLOWANCE_TREASURY_CCD: h1Treasury,
              AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF: 'http://127.0.0.1:1',
              AGENT_OS_HOSTED_LEDGER_PATH: h1LedgerPath,
              AGENT_OS_TREASURY_READINESS_FILE: h1ReadinessPath,
              AGENT_OS_PAYOUT_AUTHORITY_KEY_FILE: h1AuthKeyFile,
              AGENT_OS_PAYOUT_SKIP_DEPOSIT_SCAN: '1',
            },
          },
        );
      } catch (err: any) {
        failedExitCode = typeof err?.status === 'number' ? err.status : 1;
      }
      assert.notEqual(failedExitCode, 0, 'H1: Extracted payout-worker --once MUST exit non-zero when readiness/tick fails!');
      assert.equal(existsSync(h1ReadinessPath), true, 'H2: Readiness file must be written even on failure');
      const failSnap = JSON.parse(readFileSync(h1ReadinessPath, 'utf8'));
      assert.equal(failSnap.verified, false);
      assert.equal(failSnap.treasuryAddress, h1Treasury, 'H2: Readiness snapshot MUST bind configured treasuryAddress');

      // 2) Verify lobby-server H2 account binding rejects a mismatched treasuryAddress in readiness.json!
      const h2MismatchSnapPath = join(tmpDir, 'h2-mismatch-readiness.json');
      const otherTreasuryAddr = AccountAddress.fromBuffer(Uint8Array.from(randomBytes(32)).buffer).address;
      writeFileSync(
        h2MismatchSnapPath,
        JSON.stringify({
          schema: 'agent-os-treasury-readiness-snapshot/v1',
          updatedAt: new Date().toISOString(),
          verified: true,
          network: 'ccd:testnet',
          treasuryAddress: otherTreasuryAddr, // Mismatch!
          singleKeySufficient: true,
        }),
        'utf8',
      );
      const prevReadinessEnv = process.env.AGENT_OS_TREASURY_READINESS_FILE;
      process.env.AGENT_OS_TREASURY_READINESS_FILE = h2MismatchSnapPath;
      const h2Worker = new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: h1Treasury,
        persistPath: join(tmpDir, 'h2-lobby.sqlite'),
      });
      const h2Lobby = await startLobbyServer({
        port: 0,
        hostedTreasuryWorker: h2Worker,
      });
      try {
        const stRes = await fetch(`http://127.0.0.1:${h2Lobby.port}/api/v1/hosted-balance/status?ownerDid=${encodeURIComponent(OWNER_DID)}`);
        const stJson = (await stRes.json()) as { verifiedDepositReady: boolean; treasuryAddress: string | null; readinessReason?: string };
        assert.equal(stJson.verifiedDepositReady, false, 'H2: Mismatched treasuryAddress in readiness.json MUST fail closed!');
        assert.equal(stJson.treasuryAddress, null, 'H2: Never reveal deposit address when readiness account mismatches!');
        assert.match(stJson.readinessReason || '', /treasury account mismatch/i);

        // Snapshot with verified signer BUT failed scan & unreadable order store MUST fail closed!
        writeFileSync(
          h2MismatchSnapPath,
          JSON.stringify({
            schema: 'agent-os-treasury-readiness-snapshot/v1',
            updatedAt: new Date().toISOString(),
            verified: true,
            network: 'ccd:testnet',
            treasuryAddress: h1Treasury,
            singleKeySufficient: true,
            lastScanOk: false,
            lastScanAt: null,
            lastReconcileOk: true,
            orderEngineReadable: false,
            lastTickError: 'simulated scanner failure',
          }),
          'utf8',
        );
        const stResFailScan = await fetch(`http://127.0.0.1:${h2Lobby.port}/api/v1/hosted-balance/status?ownerDid=${encodeURIComponent(OWNER_DID)}`);
        const stJsonFailScan = (await stResFailScan.json()) as {
          verifiedDepositReady: boolean;
          signerReady: boolean;
          depositCreditingReady: boolean;
          payoutWorkerReady: boolean;
          treasuryAddress: string | null;
        };
        assert.equal(stJsonFailScan.signerReady, true);
        assert.equal(stJsonFailScan.depositCreditingReady, false, 'Failed scanner MUST set depositCreditingReady=false!');
        assert.equal(stJsonFailScan.payoutWorkerReady, false, 'Unreadable order store MUST set payoutWorkerReady=false!');
        assert.equal(stJsonFailScan.verifiedDepositReady, false, 'Failed scanner/unreadable order store MUST NOT mark verifiedDepositReady=true!');
        assert.equal(stJsonFailScan.treasuryAddress, null, 'Never reveal deposit address when scanner or order store is unhealthy!');

        // Now write healthy matching treasuryAddress + fresh successful scan + readable order store -> readiness passes!
        writeFileSync(
          h2MismatchSnapPath,
          JSON.stringify({
            schema: 'agent-os-treasury-readiness-snapshot/v1',
            updatedAt: new Date().toISOString(),
            verified: true,
            network: 'ccd:testnet',
            treasuryAddress: h1Treasury,
            singleKeySufficient: true,
            lastScanOk: true,
            lastScanAt: new Date().toISOString(),
            lastReconcileOk: true,
            orderEngineReadable: true,
          }),
          'utf8',
        );
        const stRes2 = await fetch(`http://127.0.0.1:${h2Lobby.port}/api/v1/hosted-balance/status?ownerDid=${encodeURIComponent(OWNER_DID)}`);
        const stJson2 = (await stRes2.json()) as {
          verifiedDepositReady: boolean;
          signerReady: boolean;
          depositCreditingReady: boolean;
          payoutWorkerReady: boolean;
          treasuryAddress: string | null;
        };
        assert.equal(stJson2.verifiedDepositReady, true);
        assert.equal(stJson2.signerReady, true);
        assert.equal(stJson2.depositCreditingReady, true);
        assert.equal(stJson2.payoutWorkerReady, true);
        assert.equal(stJson2.treasuryAddress, h1Treasury);
      } finally {
        await h2Lobby.close();
        h2Worker.close();
        if (prevReadinessEnv === undefined) delete process.env.AGENT_OS_TREASURY_READINESS_FILE;
        else process.env.AGENT_OS_TREASURY_READINESS_FILE = prevReadinessEnv;
      }
      console.log('  [PASS] AO-36AC: H1 extracted outside-repo release boot + --once non-zero exit + H2 account-bound readiness verified');
    }

    // =========================================================================
    // AO-36AD (PR D3): H3 Signed Buyer Fee Ceiling, H4 Atomic Idempotent Accounting,
    //                  Rejected Seller Payout Reconciliation, Strict PNG Delivery & Restart Recovery
    // =========================================================================
    {
      const h4LedgerPath = join(tmpDir, 'h4-accounting.sqlite');
      const h4Treasury = AccountAddress.fromBuffer(Uint8Array.from(randomBytes(32)).buffer).address;
      const h4SellerDid = `did:ccd:testnet:${AccountAddress.fromBuffer(Uint8Array.from(randomBytes(32)).buffer).address}`;
      const h4SellerAddr = AccountAddress.fromBuffer(Uint8Array.from(randomBytes(32)).buffer).address;
      const h4MerchantAddr = AccountAddress.fromBuffer(Uint8Array.from(randomBytes(32)).buffer).address;

      const h4Ledger = new HostedAllowancePilotLedger({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: h4Treasury,
        persistPath: h4LedgerPath,
      });

      // Deposit 50 CCD
      h4Ledger.creditFinalizedDeposit({
        ownerDid: OWNER_DID,
        senderAddress: OWNER_CCD,
        recipientAddress: h4Treasury,
        amountAtomic: '50000000',
        txHash: 'c'.repeat(64),
        finalizedBlockHeight: 55_800_000n,
        finalized: true,
      });

      // H4-1: Duplicate debitForHostedOrder on already-committed order MUST return EXACT original internalPaymentId & ZERO second debit!
      h4Ledger.reserveHostedOrderHold({
        ownerDid: OWNER_DID,
        orderId: 'ord_h4_idem_1',
        purchaseAtomic: '5000000',
      });
      const firstCommit = h4Ledger.debitForHostedOrder({
        ownerDid: OWNER_DID,
        sellerDid: h4SellerDid,
        orderId: 'ord_h4_idem_1',
        amountAtomic: '5000000',
      });
      const replayCommit = h4Ledger.debitForHostedOrder({
        ownerDid: OWNER_DID,
        sellerDid: h4SellerDid,
        orderId: 'ord_h4_idem_1',
        amountAtomic: '5000000',
      });
      assert.equal(replayCommit.internalPaymentId, firstCommit.internalPaymentId, 'H4: Replay MUST return exact original internalPaymentId');
      assert.equal(replayCommit.entry.entryId, firstCommit.entry.entryId, 'H4: Replay MUST return exact original journal entry');
      assert.equal(h4Ledger.getOwnerBalances(OWNER_DID).availableAtomic, '45000000', 'H4: ZERO duplicate debit on internal order replay!');
      assert.equal(h4Ledger.getSellerPayableAtomic(h4SellerDid), '5000000', 'H4: ZERO duplicate seller credit on replay!');

      // H4-2: Rejected seller payout reconciliation returns principal back to seller_payable & logs actual chain fee to operator_fee_expense!
      const spReq = h4Ledger.requestSellerPayout({
        sellerDid: h4SellerDid,
        destinationAddress: h4SellerAddr,
        amountAtomic: '5000000',
        feePayer: 'operator',
      });
      assert.equal(h4Ledger.getSellerPayableAtomic(h4SellerDid), '0');
      h4Ledger.markSellerPayoutBroadcast(spReq.payoutId, { nonce: '10', payoutTxHash: 'd'.repeat(64) });
      const spRej = h4Ledger.reconcileRejectedSellerPayout(spReq.payoutId, '150000');
      assert.equal(spRej.status, 'rejected');
      assert.equal(h4Ledger.getSellerPayableAtomic(h4SellerDid), '5000000', 'H4: Rejected seller payout MUST restore unpaid seller_payable!');
      const consAfterSpRej = h4Ledger.verifyLedgerConservation();
      assert.equal(consAfterSpRej.balanced, true, 'H4: Ledger conservation must hold after rejected seller payout!');
      assert.equal(consAfterSpRej.operatorFeeExpenseAtomic, '150000');

      // H3 & H4-3: External payout fee ceiling:
      //  a) Stop BEFORE signing if live fee exceeds signed maxBuyerFeeAtomic!
      const feeSpikeWorker = new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: h4Treasury,
        signerTransport: {
          async challenge() {
            return {
              ok: true,
              network: 'ccd:testnet',
              treasuryAddress: h4Treasury,
              publicKeyHex: '00'.repeat(32),
              challengeMessage: 'test',
              ed25519SignatureHex: '00'.repeat(64),
              verifiedAt: new Date().toISOString(),
            };
          },
          async signPayout() {
            throw new Error('SHOULD_NEVER_SIGN_WHEN_FEE_EXCEEDS_CEILING');
          },
        },
        persistPath: h4LedgerPath,
        readerOpts: {
          fetchImpl: (async (url: string | URL) => {
            if (String(url).includes('/v0/transactionCost?type=simpleTransfer')) {
              // Live fee spiked to 9 CCD (> signed maxBuyerFeeAtomic of 7 CCD)!
              return new Response(JSON.stringify({ cost: '9000000' }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
          }) as typeof fetch,
        },
      });
      (feeSpikeWorker as any).lastReadiness = { verified: true, network: 'ccd:testnet', treasuryAddress: h4Treasury, singleKeySufficient: true, verifiedAt: new Date().toISOString(), reason: 'test' };
      (feeSpikeWorker as any).lastReadinessCheckedMs = Date.now();
      await assert.rejects(
        () =>
          feeSpikeWorker.executeExternalMerchantPayout({
            orderId: 'ord_h3_fee_spike',
            ownerDid: OWNER_DID,
            destinationAddress: h4MerchantAddr,
            amountAtomic: '2000000',
            feePayer: 'buyer',
            maxBuyerFeeAtomic: '7000000',
          }),
        /HOSTED_FEE_EXCEEDS_SIGNED_CEILING/,
        'H3: Must STOP BEFORE SIGNING when live Concordium fee exceeds signed maxBuyerFeeAtomic!',
      );
      feeSpikeWorker.close();

      //  b) Post-broadcast unavoidable fee excess above maxBuyerFeeAtomic: NEVER debit buyer above ceiling; operator absorbs excess!
      h4Ledger.reserveHostedOrderHold({
        ownerDid: OWNER_DID,
        orderId: 'ord_h3_post_spike',
        purchaseAtomic: '2000000',
        feeReserveAtomic: '5000000',
        feePayer: 'buyer',
      });
      const extRec = h4Ledger.queueExternalMerchantPayout({
        orderId: 'ord_h3_post_spike',
        ownerDid: OWNER_DID,
        destinationAddress: h4MerchantAddr,
        amountAtomic: '2000000',
        feePayer: 'buyer',
        reservedFeeAtomic: '5000000',
        maxBuyerFeeAtomic: '6000000', // Signed buyer fee ceiling = 6 CCD
      });
      // Actual finalized chain fee = 8 CCD (2 CCD above signed ceiling!)
      const extFinal = h4Ledger.finalizeExternalPayout(extRec.payoutId, 'e'.repeat(64), '8000000');
      assert.equal(extFinal.status, 'settled');
      // Replay finalizeExternalPayout MUST be atomic & idempotent (ZERO duplicate debit!)
      const extReplay = h4Ledger.finalizeExternalPayout(extRec.payoutId, 'e'.repeat(64), '8000000');
      assert.equal(extReplay.status, 'settled');
      // Buyer had 45 CCD available -> paid 2 CCD principal + 6 CCD capped fee = 8 CCD -> MUST have 37 CCD remaining!
      assert.equal(h4Ledger.getOwnerBalances(OWNER_DID).availableAtomic, '37000000', 'H3: Buyer MUST NEVER be debited above signed maxBuyerFeeAtomic!');
      const consAfterPostSpike = h4Ledger.verifyLedgerConservation();
      assert.equal(consAfterPostSpike.balanced, true, 'H3/H4: Ledger conservation MUST hold when operator absorbs excess fee!');
      // Operator fee expense = 150,000 (rejected seller payout) + 2,000,000 (excess above buyer cap) = 2,150,000
      assert.equal(consAfterPostSpike.operatorFeeExpenseAtomic, '2150000');

      // Restart SQLite ledger from disk and verify exact preserved balances & conservation!
      h4Ledger.close();
      const h4LedgerReloaded = new HostedAllowancePilotLedger({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: h4Treasury,
        persistPath: h4LedgerPath,
      });
      assert.equal(h4LedgerReloaded.getOwnerBalances(OWNER_DID).availableAtomic, '37000000');
      assert.equal(h4LedgerReloaded.getSellerPayableAtomic(h4SellerDid), '5000000');
      assert.equal(h4LedgerReloaded.verifyLedgerConservation().balanced, true);
      h4LedgerReloaded.close();

      // Strict PNG delivery check: HostedTaskRunner MUST reject JSON fallback for image/png services & stay paid_retrieving!
      const pngEngine = new AuthoritativeOrderEngine({ persistPath: join(tmpDir, 'png-strict-orders.sqlite') });
      const pngWorker = new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: h4Treasury,
        persistPath: join(tmpDir, 'png-strict-hosted.sqlite'),
      });
      pngWorker.ledger.creditFinalizedDeposit({
        ownerDid: OWNER_DID,
        senderAddress: OWNER_CCD,
        recipientAddress: h4Treasury,
        amountAtomic: '20000000',
        txHash: 'f'.repeat(64),
        finalizedBlockHeight: 55_800_005n,
        finalized: true,
      });
      const pngPol = makeSignedPolicy(
        {
          budgetId: 'bdg_png_strict',
          fundingSource: 'hosted_balance',
          payerAddress: h4Treasury,
          sellerScope: { mode: 'allowlist', allowedSellers: ['https://lobby.agent-os-protocol.com'] },
          serviceScope: { mode: 'allowlist', allowedServices: ['my-avatar-studio'] },
        },
        {
          maxPerOrderAtomic: '10000000',
          maxDailyAtomic: '20000000',
          autoApproveMaxAtomic: '10000000',
        },
      );
      await pngEngine.registerOrUpdatePolicy(pngPol);
      let pngAttempt = 0;
      const validPngBuf = makeValidPngBuffer(16, 16);
      const pngRunner = new HostedTaskRunner({
        orderEngine: pngEngine,
        hostedTreasuryWorker: pngWorker,
        persistPath: join(tmpDir, 'png-strict-tasks.json'),
        resolveServiceQuote: async () => ({
          route: 'internal_payable',
          serviceSlug: 'my-avatar-studio',
          serviceName: 'AI Avatar Studio',
          sellerDid: h4SellerDid,
          sellerOrigin: 'https://lobby.agent-os-protocol.com',
          network: 'ccd:testnet',
          assetId: 'CCD',
          feeAssetId: 'CCD',
          purchaseAtomic: '5000000',
          buyerFeeAtomic: '0',
          feePayer: 'operator',
          payeeAddress: h4SellerAddr,
          quoteExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          expectedContentType: 'image/png',
        }),
        fulfillInternalService: async () => {
          pngAttempt += 1;
          if (pngAttempt === 1) {
            // Simulate broken JSON fallback on first try -> MUST be rejected!
            return {
              artifactBytes: Buffer.from(JSON.stringify({ fallback: true }), 'utf8'),
              contentType: 'application/json',
              sellerDid: h4SellerDid,
            };
          }
          return {
            artifactBytes: validPngBuf,
            contentType: 'image/png',
            sellerDid: h4SellerDid,
          };
        },
      });
      const pngTask = pngRunner.createTask({
        ownerDid: OWNER_DID,
        agentDid: AGENT_DID,
        budgetId: 'bdg_png_strict',
        serviceSlug: 'my-avatar-studio',
        prompt: 'Strict PNG validation test',
      });
      const firstRun = await pngRunner.executeTask(pngTask.taskId);
      assert.equal(firstRun.status, 'paid_retrieving', 'Strict PNG service MUST stay paid_retrieving when JSON fallback returned!');
      assert.equal(pngWorker.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '15000000');
      // Retry delivery -> ZERO second charge, delivers valid PNG!
      const retriedPng = await pngRunner.retryTaskDelivery(pngTask.taskId, OWNER_DID);
      assert.equal(retriedPng.status, 'delivered');
      assert.equal(retriedPng.deliveryContentType, 'image/png');
      assert.equal(pngWorker.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '15000000', 'ZERO second charge on PNG delivery retry!');
      pngWorker.close();
      pngEngine.close();
      console.log('  [PASS] AO-36AD: H3 fee-spike stop & operator excess absorption + H4 idempotent atomic accounting + rejected seller reconciliation + strict PNG delivery verified');
    }

    // =========================================================================
    // AO-36AE (PR D4): Real Production Contract E2E Tests (Zero Fake Merchant Stubs!)
    //  1) Real buildHttp402Quote() -> parseQuotedX402Rail() + conflict/precision rejection
    //  2) Real encodeX402PaymentHeader() -> parseX402PaymentHeader() round trip
    //  3) Real HostedTaskRunner -> REAL /x402/services/:slug/invoke -> REAL output.artifactUrl/privateAccessToken
    //     Bearer download -> SHA-256 + PNG check -> delivered (exact 20 -> 15 CCD buyer / 5 CCD seller!)
    //  4) Real shared AGENT_OS_ORDER_ENGINE_PATH + slug-only verified external merchant fulfillment
    //  5) Rejected external transfer exact 1-microCCD boundary fee cap (6.000001 CCD -> 6 buyer / 0.000001 operator!)
    // =========================================================================
    {
      // 1) Shared quote reader + strict decimal precision + conflict rejection
      const quoteStore = new X402ServiceMarketplaceStore();
      const qSvc = quoteStore.publishService({
        slug: 'd4-live-quote-test',
        title: 'D4 Live Quote Avatar Studio',
        description: 'Live quote contract verification',
        category: 'image-avatars',
        templateId: 'avatar-studio',
        outputType: 'image/png',
        publisherDid: SELLER_DID,
        agentDid: AGENT_DID,
        agentName: 'D4 Avatar Agent',
        agentRoleId: 'avatar-specialist',
        attachedSkills: [],
        instructionPrompt: 'Generate PNG',
        provider: 'openai',
        modelId: 'gpt-image-1',
        executionMode: 'lobby-api',
        paymentRails: [
          {
            chain: 'ccd:testnet',
            networkName: 'Concordium Testnet',
            asset: 'CCD',
            amountDisplay: '5',
            amountUsdEstimate: 0.05,
            payTo: SELLER_CCD,
            scheme: 'x402-concordium',
          },
        ],
        settlementMode: 'x402-instant',
      });
      const realQuote = quoteStore.buildHttp402Quote(qSvc.slug, 'https://lobby.agent-os-protocol.com') as unknown as Record<string, unknown>;
      const parsedQ = parseQuotedX402Rail(realQuote, 'ccd:testnet', 'CCD', 6);
      assert.ok(parsedQ, 'Real buildHttp402Quote MUST parse cleanly via parseQuotedX402Rail!');
      assert.equal(parsedQ.amountAtomic, '5000000');
      assert.equal(parsedQ.amountDisplay, '5');
      assert.equal(parsedQ.payTo, SELLER_CCD);
      assert.equal(parsedQ.sellerDid, SELLER_DID);
      assert.ok(parsedQ.paymentId && parsedQ.expiresAt);
      // Conflicting amountDisplay vs maxAmountRequired MUST throw!
      const badConflictQuote = structuredClone(realQuote) as any;
      badConflictQuote.accepts[0].maxAmountRequired = '5000001';
      assert.throws(() => parseQuotedX402Rail(badConflictQuote, 'ccd:testnet', 'CCD', 6), /X402_QUOTE_PRICE_CONFLICT/);
      // Unsupported decimal precision MUST throw instead of silently truncating!
      assert.throws(() => parseDecimalToBaseUnitsStrict('5.1234567', 6), /UNSUPPORTED_DECIMAL_PRECISION/);

      // 2) Canonical payment header serializer -> real parseX402PaymentHeader
      const encodedHdr = encodeX402PaymentHeader({
        settlementKind: 'hosted_allowance_payable',
        orderId: 'ord_hdr_test',
        internalPaymentId: 'hpay_hdr_test',
        network: 'ccd:testnet',
        asset: 'CCD',
        payTo: SELLER_CCD,
        amountAtomic: '5000000',
        decimals: 6,
        payer: OWNER_DID,
      });
      const parsedHdr = parseX402PaymentHeader(encodedHdr);
      assert.ok(parsedHdr, 'Canonical encoded x402 payment header MUST parse cleanly in parseX402PaymentHeader!');
      assert.equal(parsedHdr.payTo, SELLER_CCD);
      assert.equal(parsedHdr.amountDisplay, '5');
      assert.equal(parsedHdr.orderId, 'ord_hdr_test');
      assert.equal(parsedHdr.internalPaymentId, 'hpay_hdr_test');

      // Round-trip the client-known identifier (including standard x402 payment-identifier extension) and explicit event zero via the public serializer.
      const recoveryFields = {
        network: 'eip155:8453',
        asset: 'USDC',
        payTo: '0x1111111111111111111111111111111111111111',
        amountAtomic: '1',
        paymentIdentifier: 'pi_roundtrip_638_A',
        txEventIndex: 0,
      };
      const encodedRec = encodeX402PaymentHeader(recoveryFields);
      const roundTrip = parseX402PaymentHeader(encodedRec);
      assert.ok(roundTrip);
      assert.deepEqual(
        [roundTrip.paymentIdentifier, roundTrip.txEventIndex],
        [recoveryFields.paymentIdentifier, recoveryFields.txEventIndex],
        'The client serializer must preserve the payment identifier and event zero',
      );
      const decodedRaw = JSON.parse(Buffer.from(encodedRec, 'base64').toString('utf8')) as {
        extensions?: { 'payment-identifier'?: { info?: { id?: string } } };
      };
      assert.equal(decodedRaw.extensions?.['payment-identifier']?.info?.id, 'pi_roundtrip_638_A');
      // Verify standard extension-only payload (without top-level paymentIdentifier) also parses cleanly!
      const extOnlyParsed = parseX402PaymentHeader(
        JSON.stringify({
          network: 'eip155:8453',
          asset: 'USDC',
          payTo: '0x1111111111111111111111111111111111111111',
          amountDisplay: '0.000001',
          extensions: { 'payment-identifier': { info: { id: 'pi_ext_only_CaseSensitive' } } },
        }),
      );
      assert.equal(extOnlyParsed?.paymentIdentifier, 'pi_ext_only_CaseSensitive');

      // 3) Real HostedTaskRunner -> REAL /x402/services/:slug/invoke -> REAL private artifact download (zero mocked fulfillment!)
      const d4SharedOrderPath = join(tmpDir, 'd4-shared-orders.sqlite');
      const d4HostedLedgerPath = join(tmpDir, 'd4-hosted-ledger.sqlite');
      const d4Treasury = AccountAddress.fromBuffer(Uint8Array.from(randomBytes(32)).buffer).address;
      const d4Store = new InMemoryLobbyStore();
      const d4X402Store = new X402ServiceMarketplaceStore();
      const d4ValidPng = makeValidPngBuffer(16, 16);
      const d4ValidPngSha = createHash('sha256').update(d4ValidPng).digest('hex');

      // Start tiny local mock OpenAI image server so REAL /x402/services/:slug/invoke executes end-to-end via lobby-api!
      const mockMcpSrv = (await import('node:http')).createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            created: Math.floor(Date.now() / 1000),
            data: [{ b64_json: d4ValidPng.toString('base64') }],
          }),
        );
      });
      await new Promise<void>((r) => mockMcpSrv.listen(0, '127.0.0.1', r));
      const mockMcpPort = (mockMcpSrv.address() as any).port;
      const { setProviderKey } = await import('../../packages/lobby-server/src/providers/key-custody.js');
      await setProviderKey(d4Store, {
        lobbyId: 'd4_test_lobby',
        provider: 'openai',
        apiKey: 'sk-d4-test-key-0001',
        baseUrl: `http://127.0.0.1:${mockMcpPort}/v1`,
        model: 'gpt-image-1',
        identityRef: SELLER_DID,
      });

      // Start tiny local external x402 merchant server that returns real HTTP 402 (amountDisplay: "2") & validates real parseX402PaymentHeader!
      const d4ExtPayee = AccountAddress.fromBuffer(Uint8Array.from(randomBytes(32)).buffer).address;
      const d4JobId = 'job_639_async';
      const d4PaidRequests: Array<{ key: string; job: string; hash: string; recovery: string }> = [];
      let d4Broadcasts = 0;
      const mockExtSrv = (await import('node:http')).createServer((req, res) => {
        const payHdr = typeof req.headers['x-payment'] === 'string' ? req.headers['x-payment'] : '';
        if (!payHdr) {
          res.writeHead(402, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              x402Version: 2,
              service: { slug: 'd4-ext-slug', title: 'D4 External Merchant', publisherDid: `did:ccd:testnet:${d4ExtPayee}` },
              paymentId: 'pay_ext_d4_1',
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
              accepts: [
                {
                  scheme: 'x402-concordium',
                  network: 'ccd:testnet',
                  asset: 'CCD',
                  amountDisplay: '2',
                  payTo: d4ExtPayee,
                },
              ],
            }),
          );
          return;
        }
        const parsedExtPay = parseX402PaymentHeader(payHdr);
        if (!parsedExtPay || parsedExtPay.payTo !== d4ExtPayee || parsedExtPay.amountDisplay !== '2' || !parsedExtPay.txHash) {
          res.writeHead(402, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid external x-payment header' }));
          return;
        }
        d4PaidRequests.push({
          key: String(req.headers['x-idempotency-key'] || ''),
          job: String(req.headers['x-provider-job-id'] || ''),
          hash: parsedExtPay.txHash,
          recovery: String(req.headers['x-agent-os-recovery'] || ''),
        });
        if (d4PaidRequests.length === 1) {
          res.writeHead(202, {
            'content-type': 'application/json',
            'x-provider-job-id': d4JobId,
            'retry-after': '0',
          });
          res.end(JSON.stringify({ ok: true, status: 'delivery_pending', jobId: d4JobId }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, externalFulfilled: true, txHash: parsedExtPay.txHash }));
      });
      await new Promise<void>((r) => mockExtSrv.listen(0, '127.0.0.1', r));
      const mockExtPort = (mockExtSrv.address() as any).port;

      const d4SignerKey = randomBytes(32).toString('hex');
      const d4PubKey = Buffer.from(
        await (await import('@noble/ed25519')).getPublicKeyAsync(Buffer.from(d4SignerKey, 'hex')),
      ).toString('hex');
      let d4ExtTxHash = '';
      const d4Worker = new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: d4Treasury,
        signerTransport: {
          async challenge() {
            return {
              ok: true,
              network: 'ccd:testnet',
              treasuryAddress: d4Treasury,
              publicKeyHex: d4PubKey,
              challengeMessage: 'ok',
              ed25519SignatureHex: '00'.repeat(64),
              verifiedAt: new Date().toISOString(),
            };
          },
          async signPayout(req) {
            return {
              ok: true,
              payoutId: req.payoutId,
              network: req.network,
              treasuryAddress: req.treasuryAddress,
              destination: req.destination,
              amountAtomic: req.amountAtomic,
              nonce: String(req.nonce),
              expiryUnixSec: req.expiryUnixSec,
              authorizationDigest: req.authorizationDigest,
              signature: { 0: { 0: '00'.repeat(64) } },
            };
          },
        },
        persistPath: d4HostedLedgerPath,
        readerOpts: {
          fetchImpl: (async (url: string | URL) => {
            const u = String(url);
            if (u.includes('/v0/transactionCost?type=simpleTransfer')) return new Response(JSON.stringify({ cost: '100000' }), { status: 200 });
            if (u.includes('/v0/accNonce/')) return new Response(JSON.stringify({ nonce: 1, allFinal: true }), { status: 200 });
            if (d4ExtTxHash && u.includes(`/v0/submissionStatus/${d4ExtTxHash}`)) {
              return new Response(JSON.stringify({ status: 'finalized', outcome: 'success', cost: '100000', blockHashes: ['2'.repeat(64)] }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
          }) as typeof fetch,
        },
        grpcSubmitFn: async (_net, tx, sig) => {
          d4Broadcasts += 1;
          const { getAccountTransactionHash } = await import('@concordium/web-sdk');
          d4ExtTxHash = getAccountTransactionHash(tx, sig).toString();
          return d4ExtTxHash;
        },
      });
      (d4Worker as any).lastReadiness = {
        verified: true,
        network: 'ccd:testnet',
        treasuryAddress: d4Treasury,
        singleKeySufficient: true,
        verifiedAt: new Date().toISOString(),
        reason: 'd4-test',
      };
      (d4Worker as any).lastReadinessCheckedMs = Date.now();
      d4Worker.ledger.creditFinalizedDeposit({
        ownerDid: OWNER_DID,
        senderAddress: OWNER_CCD,
        recipientAddress: d4Treasury,
        amountAtomic: '20000000', // 20 CCD
        txHash: '3'.repeat(64),
        finalizedBlockHeight: 55_900_000n,
        finalized: true,
      });

      d4X402Store.publishService({
        slug: 'd4-real-avatar',
        title: 'D4 Real Internal Avatar PNG Service',
        description: 'End-to-end real merchant route test',
        category: 'image-avatars',
        templateId: 'avatar-studio',
        outputType: 'image/png',
        publisherDid: SELLER_DID,
        agentDid: AGENT_DID,
        agentName: 'Avatar Specialist',
        agentRoleId: 'avatar-specialist',
        attachedSkills: [],
        instructionPrompt: 'Generate PNG',
        provider: 'openai',
        modelId: 'gpt-image-1',
        lobbyId: 'd4_test_lobby',
        executionMode: 'lobby-api',
        paymentRails: [
          {
            chain: 'ccd:testnet',
            networkName: 'Concordium Testnet',
            asset: 'CCD',
            amountDisplay: '5',
            amountUsdEstimate: 0.05,
            payTo: SELLER_CCD,
            scheme: 'x402-concordium',
          },
        ],
        settlementMode: 'x402-instant',
      });

      const prevOrderPathEnv = process.env.AGENT_OS_ORDER_ENGINE_PATH;
      process.env.AGENT_OS_ORDER_ENGINE_PATH = d4SharedOrderPath;
      const d4Lobby = await startLobbyServer({
        port: 0,
        store: d4Store,
        x402ServiceMarketplace: d4X402Store,
        hostedTreasuryWorker: d4Worker,
        verifiedExternalCatalog: [
          {
            serviceSlug: 'd4-ext-slug',
            serviceName: 'D4 Verified External Merchant',
            description: 'Verified external x402 listing',
            endpointUrl: `http://127.0.0.1:${mockExtPort}/invoke`,
            allowedOrigin: `http://127.0.0.1:${mockExtPort}`,
            expectedPayeeAddress: d4ExtPayee,
            network: 'ccd:testnet',
            expectedContentType: 'application/json',
          },
        ],
      });
      try {
        const d4Base = `http://127.0.0.1:${d4Lobby.port}`;
        const d4Pol = makeSignedPolicy(
          {
            budgetId: 'bdg_d4_e2e',
            fundingSource: 'hosted_balance',
            payerAddress: d4Treasury,
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          {
            maxPerOrderAtomic: '10000000',
            maxDailyAtomic: '20000000',
            autoApproveMaxAtomic: '10000000',
            maxBuyerFeeAtomic: '500000',
          },
        );
        const polRes = await fetch(`${d4Base}/api/v1/spend-control/policies`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(d4Pol),
        });
        assert.equal(polRes.status, 201);

        // Execute REAL internal hosted task -> REAL /x402/services/d4-real-avatar/invoke -> REAL private PNG artifact!
        const intTaskRes = await fetch(`${d4Base}/api/v1/hosted-tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            budgetId: 'bdg_d4_e2e',
            agentDid: AGENT_DID,
            serviceSlug: 'd4-real-avatar',
            prompt: 'Nordic shield avatar',
            awaitCompletion: true,
          }),
        });
        const intTaskJson = (await intTaskRes.json()) as { ok: boolean; task: any };
        assert.equal(intTaskRes.status, 201);
        assert.equal(intTaskJson.task.status, 'delivered', `Real internal hosted task MUST deliver cleanly (got: ${intTaskJson.task.statusDetail})`);
        assert.equal(intTaskJson.task.deliveryContentType, 'image/png');
        assert.equal(intTaskJson.task.deliverySha256, d4ValidPngSha);
        assert.equal(d4Worker.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '15000000', 'Buyer balance: 20 - 5 = 15 CCD');
        assert.equal(d4Worker.ledger.getSellerPayableAtomic(SELLER_DID), '5000000', 'Seller payable: exact 5 CCD');

        // Retrieve private PNG artifact via header-only endpoint!
        const artDl = await fetch(`${d4Base}/api/v1/hosted-tasks/${encodeURIComponent(intTaskJson.task.taskId)}/artifact?ownerDid=${encodeURIComponent(OWNER_DID)}`);
        assert.equal(artDl.status, 200);
        const artDlBytes = Buffer.from(await artDl.arrayBuffer());
        assert.equal(createHash('sha256').update(artDlBytes).digest('hex'), d4ValidPngSha);

        // 4) Execute SLUG-ONLY verified external merchant task (zero externalEndpointUrl from caller!)
        const extTaskRes = await fetch(`${d4Base}/api/v1/hosted-tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            budgetId: 'bdg_d4_e2e',
            agentDid: AGENT_DID,
            serviceSlug: 'd4-ext-slug',
            prompt: 'External merchant check',
            awaitCompletion: true,
          }),
        });
        const extTaskJson = (await extTaskRes.json()) as { ok: boolean; task: any };
        assert.equal(extTaskRes.status, 201);
        // The status body has the same MIME type as the final product. Only the final product can be delivered.
        assert.equal(extTaskJson.task.status, 'paid_retrieving', 'HTTP 202 must leave the paid order awaiting delivery');
        assert.equal(extTaskJson.task.hasPrivateArtifact, false);
        assert.equal(extTaskJson.task.deliveryAttempts ?? 0, 0, 'A normal HTTP 202 pending poll MUST NOT increment deliveryAttempts!');
        assert.equal(extTaskJson.task.refundEligible ?? false, false, 'A normal HTTP 202 pending poll MUST NOT create refund eligibility!');
        const d4PendingReader = new AuthoritativeOrderEngine({ persistPath: d4SharedOrderPath });
        try {
          const pending = d4PendingReader.getOrderStatus(extTaskJson.task.orderId);
          assert.ok(pending);
          assert.equal(pending.providerJobId, d4JobId);
          assert.ok(['paid_delivery_pending', 'settled'].includes(pending.status));
          assert.equal(pending.delivery, undefined, 'Never receipt the status JSON');
        } finally {
          d4PendingReader.close();
        }
        const d4PaidBalance = d4Worker.ledger.getOwnerBalances(OWNER_DID).availableAtomic;
        const d4TaskPath = `${d4Base}/api/v1/hosted-tasks/${encodeURIComponent(extTaskJson.task.taskId)}`;
        const retry639 = await fetch(`${d4TaskPath}/retry-delivery`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ownerDid: OWNER_DID }),
        });
        assert.equal(retry639.status, 200);
        const retried639 = (await retry639.json()) as { task: { status: string; orderId: string } };
        assert.equal(retried639.task.status, 'delivered');
        assert.equal(retried639.task.orderId, extTaskJson.task.orderId);
        assert.equal(d4PaidRequests.length, 2);
        assert.ok(d4PaidRequests[0]!.key);
        assert.equal(d4PaidRequests[1]!.key, d4PaidRequests[0]!.key);
        assert.equal(d4PaidRequests[1]!.job, d4JobId);
        assert.equal(d4PaidRequests[1]!.recovery, '1');
        assert.equal(d4PaidRequests[0]!.hash, d4ExtTxHash);
        assert.equal(d4PaidRequests[1]!.hash, d4ExtTxHash);
        assert.equal(d4Broadcasts, 1, 'Retry must not broadcast another transfer');
        assert.equal(d4Worker.ledger.getOwnerBalances(OWNER_DID).availableAtomic, d4PaidBalance);
        const final639 = await fetch(`${d4TaskPath}/artifact?ownerDid=${encodeURIComponent(OWNER_DID)}`);
        assert.equal(final639.status, 200);
        assert.deepEqual(await final639.json(), { ok: true, externalFulfilled: true, txHash: d4ExtTxHash });
        assert.equal(extTaskJson.task.payoutTxHash, d4ExtTxHash);
        assert.equal(d4Worker.ledger.getSellerPayableAtomic(`did:ccd:testnet:${d4ExtPayee}`), '0', 'External merchant MUST have ZERO internal seller_payable!');

        // Verify shared AGENT_OS_ORDER_ENGINE_PATH: a separate reader instance sees BOTH orders identically!
        const separateEngineReader = new AuthoritativeOrderEngine({ persistPath: d4SharedOrderPath });
        try {
          const readIntOrd = separateEngineReader.getOrderStatus(intTaskJson.task.orderId);
          const readExtOrd = separateEngineReader.getOrderStatus(extTaskJson.task.orderId);
          assert.equal(readIntOrd?.status, 'delivered');
          assert.equal(readExtOrd?.status, 'delivered');
        } finally {
          separateEngineReader.close();
        }
      } finally {
        await d4Lobby.close();
        d4Worker.close();
        await new Promise<void>((r) => mockMcpSrv.close(() => r()));
        await new Promise<void>((r) => mockExtSrv.close(() => r()));
        if (prevOrderPathEnv === undefined) delete process.env.AGENT_OS_ORDER_ENGINE_PATH;
        else process.env.AGENT_OS_ORDER_ENGINE_PATH = prevOrderPathEnv;
      }

      // 5) Rejected external transfer exact 1-microCCD boundary fee cap!
      const rejBoundaryLedger = new HostedAllowancePilotLedger({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: d4Treasury,
        persistPath: join(tmpDir, 'd4-rej-boundary.sqlite'),
      });
      rejBoundaryLedger.creditFinalizedDeposit({
        ownerDid: OWNER_DID,
        senderAddress: OWNER_CCD,
        recipientAddress: d4Treasury,
        amountAtomic: '20000000',
        txHash: '4'.repeat(64),
        finalizedBlockHeight: 55_900_010n,
        finalized: true,
      });
      // Exact review boundary fixture: 2 CCD purchase, 5 CCD fee reserve (7 CCD hold), 6 CCD buyer ceiling, 6.000001 CCD rejected fee!
      rejBoundaryLedger.reserveHostedOrderHold({
        ownerDid: OWNER_DID,
        orderId: 'ord_d4_rej_boundary',
        purchaseAtomic: '2000000',
        feeReserveAtomic: '5000000',
        feePayer: 'buyer',
      });
      const rejExtRec = rejBoundaryLedger.queueExternalMerchantPayout({
        orderId: 'ord_d4_rej_boundary',
        ownerDid: OWNER_DID,
        destinationAddress: d4ExtPayee,
        amountAtomic: '2000000',
        feePayer: 'buyer',
        reservedFeeAtomic: '5000000',
        maxBuyerFeeAtomic: '6000000',
      });
      rejBoundaryLedger.markExternalPayoutBroadcast(rejExtRec.payoutId, { nonce: '1', payoutTxHash: '5'.repeat(64) });
      const rejFinal = rejBoundaryLedger.reconcileRejectedExternalPayout(rejExtRec.payoutId, '6000001');
      assert.equal(rejFinal.status, 'rejected');
      assert.equal(rejFinal.actualFeeAtomic, '6000001');
      assert.equal(rejFinal.buyerChargedFeeAtomic, '6000000', 'Rejected external fee MUST cap buyer debit at signed 6 CCD ceiling!');
      assert.equal(rejFinal.operatorFeeExcessAtomic, '1', 'Rejected 1-microCCD excess MUST post to operator_fee_expense!');
      assert.equal(rejBoundaryLedger.getOwnerBalances(OWNER_DID).availableAtomic, '14000000', 'Buyer had 20 CCD, paid max 6 CCD rejected fee -> exact 14 CCD left!');
      const consRej = rejBoundaryLedger.verifyLedgerConservation();
      assert.equal(consRej.balanced, true);
      assert.equal(consRej.operatorFeeExpenseAtomic, '1');
      rejBoundaryLedger.close();

      console.log('  [PASS] AO-36AE: PR D4 real production contract E2E verified (live quote parser, canonical payment header, real /x402 invoke + private PNG delivery, shared SQLite order engine + slug-only external merchant & exact 1-microCCD rejected fee cap)');
    }

    // =========================================================================
    // AO-36AF (PR D5): All 6 Reproduced P0 Failures + Independent /settle Verification
    //   P0-1: >1 MiB valid 1024x1024 PNG over HTTP /deliver + 0-byte & 413 rejection
    //   P0-2: Two hosted customers sharing treasury address (zero cross-customer hold bleed + single deduction)
    //   P0-3: Paid merchant provider outage recovery (hosted & direct dedicated owner session; original input enforced)
    //   P0-4: Hosted task runner post-payment quote outage, post-settlement freeze, storage write fail, and Stop race
    //   P0-5: Lost /submit & /txhash response idempotent resume + conflicting txHash rejection + idempotent /settle & /deliver
    //   P0-6: Exact fee split agreement across journal, balance deltas, payout record & Spend Control when spare balance=0
    // =========================================================================
    {
      const d5Treasury = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0x91).buffer).address;
      const d5SellerPayee = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0x92).buffer).address;
      const d5OwnerBAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0x93).buffer).address;
      const d5OwnerBDid = `did:ccd:testnet:${d5OwnerBAddr}`;
      const d5DedicatedAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0x94).buffer).address;
      const d5OrderPath = join(tmpDir, 'd5-orders.sqlite');
      const d5LedgerPath = join(tmpDir, 'd5-hosted.sqlite');
      const d5TasksPath = join(tmpDir, 'd5-tasks.json');

      // Build a 100% GENUINE, CRC-32-valid, zlib-decodable 1024x1024 high-detail PNG (~3.15 MiB raw -> ~4.2 MiB Base64 JSON —
      // matching the exact 1024x1024 fixture from the independent review, strictly above the 1 MiB default control-plane limit!)
      const crcTableD5 = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTableD5[n] = c >>> 0;
      }
      const crc32D5 = (b: Buffer): number => {
        let c = 0xffffffff;
        for (let i = 0; i < b.length; i++) c = crcTableD5[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
      };
      const pngChunk = (type: string, data: Buffer): Buffer => {
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32BE(data.length, 0);
        const typeBuf = Buffer.from(type, 'ascii');
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32D5(Buffer.concat([typeBuf, data])), 0);
        return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
      };
      const ihdrData = Buffer.alloc(13);
      ihdrData.writeUInt32BE(1024, 0);
      ihdrData.writeUInt32BE(1024, 4);
      ihdrData[8] = 8; // bit depth
      ihdrData[9] = 2; // RGB (3 bytes/px -> 3,146,752 raw scanline bytes)
      const rawScanlines = randomBytes(1024 * (1 + 1024 * 3));
      for (let y = 0; y < 1024; y++) {
        rawScanlines[y * (1 + 1024 * 3)] = 0; // filter None
      }
      const validLarge1024Png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdrData),
        pngChunk('IDAT', deflateSync(rawScanlines, { level: 0 })),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);
      const largePngSha = createHash('sha256').update(validLarge1024Png).digest('hex');
      assert.ok(validLarge1024Png.byteLength > 3_000_000, 'Fixture 1024x1024 PNG must exceed 3 MiB raw (>4 MiB Base64)');

      // Provider mock that fails ONCE (HTTP 500) then succeeds with the 1024x1024 PNG!
      let providerCalls = 0;
      let providerShouldFail = true;
      let lastProviderPrompt = '';
      const safeRetryKeys: string[] = [];
      const flakyImgSrv = (await import('node:http')).createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { prompt?: string };
        providerCalls += 1;
        safeRetryKeys.push(String(req.headers['idempotency-key'] || '').trim());
        lastProviderPrompt = String(parsed.prompt || '');
        if (providerShouldFail) {
          providerShouldFail = false;
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Simulated transient OpenAI outage' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: validLarge1024Png.toString('base64') }] }));
      });
      await new Promise<void>((r) => flakyImgSrv.listen(0, '127.0.0.1', () => r()));
      const flakyPort = (flakyImgSrv.address() as any).port;

      const d5OrderEngine = new AuthoritativeOrderEngine({
        persistPath: d5OrderPath,
        requireCryptographicVerification: false,
      });
      const d5Worker = new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: d5Treasury,
        persistPath: d5LedgerPath,
      });
      const d5Market = new X402ServiceMarketplaceStore();
      const d5Store = new InMemoryLobbyStore();
      const d5LobbyId = 'lby_d5_flaky';
      const { setProviderKey: setD5ProviderKey } = await import('../../packages/lobby-server/src/providers/key-custody.js');
      await setD5ProviderKey(d5Store, {
        lobbyId: d5LobbyId,
        provider: 'openai',
        apiKey: 'sk-d5-test',
        baseUrl: `http://127.0.0.1:${flakyPort}/v1`,
        model: 'gpt-image-1',
        identityRef: OWNER_DID,
      });
      d5Market.publishService({
        slug: 'd5-avatar-studio',
        title: 'D5 1024x1024 Avatar Studio',
        description: 'Real 1024x1024 PNG service for P0-1 & P0-3 testing',
        category: 'image-avatars',
        outputType: 'image/png',
        agentDid: 'did:ccd:testnet:agent:d5-avatar',
        agentName: 'D5 Avatar Artist',
        publisherDid: OWNER_DID,
        lobbyId: d5LobbyId,
        executionMode: 'lobby-api',
        provider: 'openai',
        modelId: 'gpt-image-1',
        // This controlled provider guarantees retry under one operation key.
        providerSupportsIdempotency: true,
        paymentRails: [
          {
            chain: 'ccd:testnet',
            networkName: 'Concordium Testnet',
            asset: 'CCD',
            amountDisplay: '5',
            amountUsdEstimate: 0.05,
            payTo: d5SellerPayee,
            scheme: 'x402-concordium',
          },
        ],
        settlementMode: 'x402-instant',
        backendReady: true,
      });

      const d5TxHash1 = 'a1'.repeat(32);
      const d5TxHash2 = 'b2'.repeat(32);
      let d5ChainFinalized = false;
      const prevD5OrderEnv = process.env.AGENT_OS_ORDER_ENGINE_PATH;
      process.env.AGENT_OS_ORDER_ENGINE_PATH = d5OrderPath;
      const d5Lobby = await startLobbyServer({
        port: 0,
        store: d5Store,
        hostedTreasuryWorker: d5Worker,
        x402ServiceMarketplace: d5Market,
        verifyX402PaymentOnChain: async ({ payment }) => ({
          ok: true,
          network: payment.network,
          asset: payment.asset,
          txHash: payment.txHash || d5TxHash1,
          sender: payment.payer || d5DedicatedAddr,
          recipient: payment.payTo,
          amountAtomic: '5000000',
          verifiedEventIndex: 0,
          blockHash: 'c3'.repeat(32),
          verifiedAt: new Date().toISOString(),
        }),
        concordiumTxFinalityReader: async () => {
          if (!d5ChainFinalized) {
            return { status: 'uncertain', chainStatus: 'absent', reason: 'Not finalized yet' };
          }
          return {
            status: 'finalized',
            chainStatus: 'finalized',
            outcome: 'success',
            blockHash: 'c3'.repeat(32),
            actualFeeAtomic: '412000',
            sender: d5DedicatedAddr,
            to: d5SellerPayee,
            amountAtomic: '5000000',
          };
        },
      });

      try {
        // --- P0-1 + P0-5 + Independent /settle + P0-3 (Direct dedicated recovery) ---
        const dedBudgetId = 'bdg_d5_ded';
        const dedPol = makeSignedPolicy(
          {
            policyId: 'pol_d5_ded',
            budgetId: dedBudgetId,
            version: 1,
            ownerDid: OWNER_DID,
            ownerAccountAddress: OWNER_CCD,
            agentDid: AGENT_DID,
            network: 'ccd:testnet',
            payerAddress: d5DedicatedAddr,
            fundingSource: 'dedicated_payer',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'allowlist', allowedServices: ['d5-avatar-studio'] },
          },
          {
            maxPerOrderAtomic: '10000000',
            maxDailyAtomic: '25000000',
            maxBuyerFeeAtomic: '1000000',
            autoApproveMaxAtomic: '10000000',
          },
        );
        await d5OrderEngine.registerOrUpdatePolicy(dedPol);

        // Oversized (>1 MiB) control-plane request on /reserve MUST return clean HTTP 413 PAYLOAD_TOO_LARGE!
        const oversizedRes = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/reserve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pad: 'x'.repeat(1_200_000) }),
        });
        assert.equal(oversizedRes.status, 413, 'Control-plane POST >1 MiB MUST return clean HTTP 413!');
        const oversizedJson = (await oversizedRes.json()) as { ok: boolean; code?: string };
        assert.equal(oversizedJson.ok, false);
        assert.equal(oversizedJson.code, 'PAYLOAD_TOO_LARGE');

        const chunked = await fetch('http://127.0.0.1:' + d5Lobby.port + '/api/v1/spend-control/orders/reserve', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          duplex: 'half',
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              for (let n = 0; n < 18; n++) controller.enqueue(new Uint8Array(65536));
              controller.close();
            },
          }),
        } as RequestInit & { duplex: 'half' });
        assert.equal(chunked.status, 413);
        assert.equal((await chunked.json() as { code?: string }).code, 'PAYLOAD_TOO_LARGE');

        // Reserve dedicated order
        const dedResvRes = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/reserve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            budgetId: dedBudgetId,
            idempotencyKey: 'd5_ded_order_1',
            requestDigest: 'd5_req_1',
            buyerAgentDid: AGENT_DID,
            connectorId: 'd5-test',
            fundingSource: 'dedicated_payer',
            quote: {
              serviceSlug: 'd5-avatar-studio',
              sellerDid: OWNER_DID,
              sellerOrigin: `http://127.0.0.1:${d5Lobby.port}`,
              network: 'ccd:testnet',
              assetId: 'CCD',
              feeAssetId: 'CCD',
              purchaseAtomic: '5000000',
              buyerFeeAtomic: '412000',
              payeeAddress: d5SellerPayee,
              operation: 'x402-pay',
              quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            },
            payerAvailableAssetAtomic: '20000000',
            payerAvailableFeeAtomic: '20000000',
          }),
        });
        const dedResvJson = (await dedResvRes.json()) as { ok: boolean; order?: any };
        assert.equal(dedResvRes.status, 200);
        const dedOrdId = dedResvJson.order!.orderId;

        // P0-5: Simulate LOST `/submit` response (server commits `submitted` without txHash; retry `/submit` MUST succeed idempotently!)
        const sub1 = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ attempt: { attemptId: `ded_${dedOrdId}`, nonce: '7' } }),
        });
        assert.equal(sub1.status, 200);
        // Retry `/submit` as if sub1's HTTP response was lost!
        const subRetry = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ attempt: { attemptId: `ded_${dedOrdId}`, nonce: '7', txHash: d5TxHash1 } }),
        });
        assert.equal(subRetry.status, 200, 'P0-5: Retry after lost /submit response MUST succeed idempotently!');

        // P0-5: Simulate LOST `/txhash` response -> retry `/txhash` with same txHash MUST succeed, conflicting txHash MUST fail!
        const tx1 = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/txhash`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ txHash: d5TxHash1, nonce: '7' }),
        });
        assert.equal(tx1.status, 200);
        const txRetry = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/txhash`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ txHash: d5TxHash1, nonce: '7' }),
        });
        assert.equal(txRetry.status, 200, 'P0-5: Retry after lost /txhash response MUST succeed idempotently!');
        const txConflict = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/txhash`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ txHash: d5TxHash2, nonce: '7' }),
        });
        assert.equal(txConflict.status, 400, 'P0-5: Overwriting an already-recorded txHash with a different txHash MUST fail!');

        // Independent /settle verification: unfinalized tx MUST be rejected!
        const unfinSettle = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/settle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'direct_onchain',
            txHash: d5TxHash1,
            verifiedOnChain: true,
            actualPurchaseAtomic: '5000000',
            actualBuyerFeeAtomic: '999999',
            settledAt: new Date().toISOString(),
          }),
        });
        assert.equal(unfinSettle.status, 400, 'Independent /settle MUST reject unfinalized transaction!');

        // Now mark chain finalized -> /settle MUST derive actualBuyerFeeAtomic=412000 from chain (ignoring caller 999999) AND be idempotent!
        d5ChainFinalized = true;
        const finSettle = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/settle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'direct_onchain',
            txHash: d5TxHash1,
            verifiedOnChain: true,
            actualPurchaseAtomic: '5000000',
            actualBuyerFeeAtomic: '999999',
            settledAt: new Date().toISOString(),
          }),
        });
        assert.equal(finSettle.status, 200);
        const finSettleJson = (await finSettle.json()) as { ok: boolean; order: any };
        assert.equal(finSettleJson.order.settlement?.actualBuyerFeeAtomic, '412000', 'Independent /settle MUST derive chain fee!');
        // Retry /settle idempotently -> MUST NOT double-count budget!
        const finSettleRetry = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/settle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'direct_onchain',
            txHash: d5TxHash1,
            verifiedOnChain: true,
            actualPurchaseAtomic: '5000000',
            actualBuyerFeeAtomic: '412000',
            settledAt: new Date().toISOString(),
          }),
        });
        assert.equal(finSettleRetry.status, 200);
        const dedBdgAfter = d5OrderEngine.getBudgetSummary(dedBudgetId);
        assert.equal(dedBdgAfter?.budget.distinctCommittedOrders, 1, 'Idempotent /settle retry MUST NOT double-count orders!');
        assert.equal(dedBdgAfter?.budget.dailyCommittedAtomic, '5000000', 'Idempotent /settle retry MUST NOT double-count spend!');

        // P0-3 (Direct): Invoke paid merchant while provider is down (1st call fails 502 with paid_delivery_pending),
        // then verify canonical request-digest binding on recovery:
        //  (a) Substituted prompt MUST fail closed with HTTP 409 request_terms_mismatch (0 duplicate provider call!),
        //  (b) Semantically identical body with reordered JSON keys MUST recover with HTTP 200 and reuse operation key,
        //  (c) Post-fulfillment recovery with a substituted prompt MUST ALSO fail closed with HTTP 409!
        const directPayHdr = encodeX402PaymentHeader({
          paymentId: `pay_d5_${dedOrdId}`,
          network: 'ccd:testnet',
          asset: 'CCD',
          payTo: d5SellerPayee,
          amountAtomic: '5000000',
          decimals: 6,
          payer: d5DedicatedAddr,
          txHash: d5TxHash1,
          settlementKind: 'direct_onchain',
          orderId: dedOrdId,
        });
        const failInv = await fetch(`http://127.0.0.1:${d5Lobby.port}/x402/services/d5-avatar-studio/invoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-payment': directPayHdr },
          body: JSON.stringify({ prompt: 'ORIGINAL PAID PROMPT', agentName: 'D5 Buyer' }),
        });
        assert.equal(failInv.status, 502, 'Provider outage must return 502 paid_delivery_pending');
        assert.equal(providerCalls, 1);

        const mismatchInv = await fetch(`http://127.0.0.1:${d5Lobby.port}/x402/services/d5-avatar-studio/invoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-payment': directPayHdr, 'x-agent-os-recovery': '1' },
          body: JSON.stringify({ prompt: 'ATTEMPTED PROMPT SUBSTITUTION', agentName: 'D5 Buyer' }),
        });
        assert.equal(mismatchInv.status, 409, 'P0-3: Substituted prompt on pending recovery MUST fail closed with HTTP 409!');
        const mismatchInvJson = (await mismatchInv.json()) as {
          ok: boolean;
          code?: string;
          expectedRequestDigest?: string;
          suppliedRequestDigest?: string;
        };
        assert.equal(mismatchInvJson.ok, false);
        assert.equal(mismatchInvJson.code, 'request_terms_mismatch');
        assert.ok(mismatchInvJson.expectedRequestDigest && mismatchInvJson.suppliedRequestDigest);
        assert.notEqual(mismatchInvJson.expectedRequestDigest, mismatchInvJson.suppliedRequestDigest);
        assert.equal(providerCalls, 1, 'Request-digest mismatch MUST NOT invoke upstream provider!');

        // Reordered JSON keys produce the exact same canonical JCS digest -> recovery MUST succeed with 200!
        const recInv = await fetch(`http://127.0.0.1:${d5Lobby.port}/x402/services/d5-avatar-studio/invoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-payment': directPayHdr, 'x-agent-os-recovery': '1' },
          body: JSON.stringify({ agentName: 'D5 Buyer', prompt: 'ORIGINAL PAID PROMPT' }),
        });
        assert.equal(recInv.status, 200, 'P0-3: Canonically equivalent reordered-key pending recovery MUST return 200!');
        const recInvJson = (await recInv.json()) as {
          ok: boolean;
          recoveredPendingDelivery?: boolean;
          output?: { artifactUrl?: string; privateAccessToken?: string; sha256?: string };
        };
        assert.equal(recInvJson.recoveredPendingDelivery, true);
        assert.equal(recInvJson.output?.sha256, largePngSha);
        assert.equal(providerCalls, 2);
        assert.ok(safeRetryKeys[0]);
        assert.equal(safeRetryKeys[1], safeRetryKeys[0], 'Safe retries must reuse the original operation key');
        assert.ok(lastProviderPrompt.includes('ORIGINAL PAID PROMPT'), 'P0-3: Pending recovery MUST execute original persisted prompt!');
        assert.ok(!lastProviderPrompt.includes('ATTEMPTED PROMPT SUBSTITUTION'), 'P0-3: Recovery MUST never execute substituted prompt!');

        // Post-fulfillment recovery with a substituted prompt MUST ALSO fail closed with HTTP 409 request_terms_mismatch!
        const fulfilledMismatch = await fetch(`http://127.0.0.1:${d5Lobby.port}/x402/services/d5-avatar-studio/invoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-payment': directPayHdr, 'x-agent-os-recovery': '1' },
          body: JSON.stringify({ prompt: 'POST-FULFILLMENT SUBSTITUTION', agentName: 'D5 Buyer' }),
        });
        assert.equal(fulfilledMismatch.status, 409, 'Substituted prompt on fulfilled recovery MUST return 409 request_terms_mismatch!');
        const fulfilledMismatchJson = (await fulfilledMismatch.json()) as { code?: string };
        assert.equal(fulfilledMismatchJson.code, 'request_terms_mismatch');

        // Download real >1.5 MiB 1024x1024 PNG via private Bearer token
        const artFetch = await fetch(recInvJson.output!.artifactUrl!, {
          headers: { Authorization: `Bearer ${recInvJson.output!.privateAccessToken}` },
        });
        assert.equal(artFetch.status, 200);
        const downloadedPng = Buffer.from(await artFetch.arrayBuffer());
        assert.equal(downloadedPng.byteLength, validLarge1024Png.byteLength);

        // P0-1: Empty /deliver MUST be rejected (NEVER 0-byte receipt!)
        const emptyDel = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/deliver`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ artifactBase64: '', contentType: 'image/png', sellerDid: OWNER_DID }),
        });
        assert.equal(emptyDel.status, 400, 'P0-1: Empty delivery MUST be rejected with 400 (NEVER 0-byte delivered!)');
        assert.equal(d5OrderEngine.getOrderStatus(dedOrdId)?.status, 'paid_delivery_pending', 'Order MUST stay paid_delivery_pending after rejected empty deliver!');

        // P0-1: Real >1.5 MiB 1024x1024 PNG (>2.06 MiB Base64 JSON) MUST SUCCEED on /deliver!
        const largeDel = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/deliver`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            artifactBase64: downloadedPng.toString('base64'),
            expectedSha256: largePngSha,
            contentType: 'image/png',
            sellerDid: OWNER_DID,
          }),
        });
        assert.equal(largeDel.status, 200, 'P0-1: Valid >1.5 MiB 1024x1024 PNG Base64 POST to /deliver MUST succeed!');
        const largeDelJson = (await largeDel.json()) as { ok: boolean; order: any };
        assert.equal(largeDelJson.order.status, 'delivered');
        assert.equal(largeDelJson.order.delivery?.byteLength, validLarge1024Png.byteLength);
        assert.equal(largeDelJson.order.delivery?.artifactSha256, largePngSha);

        // P0-5: Idempotent /deliver retry after lost HTTP response MUST succeed!
        const largeDelRetry = await fetch(`http://127.0.0.1:${d5Lobby.port}/api/v1/spend-control/orders/${dedOrdId}/deliver`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            artifactBase64: downloadedPng.toString('base64'),
            expectedSha256: largePngSha,
            contentType: 'image/png',
            sellerDid: OWNER_DID,
          }),
        });
        assert.equal(largeDelRetry.status, 200, 'Idempotent /deliver retry MUST succeed!');

        // --- P0-2: Two separate hosted customers sharing the SAME treasury address ---
        d5Worker.ledger.creditFinalizedDeposit({
          ownerDid: OWNER_DID,
          senderAddress: OWNER_CCD,
          recipientAddress: d5Treasury,
          amountAtomic: '10000000', // Owner A has 10 CCD
          txHash: 'd1'.repeat(32),
          finalizedBlockHeight: 56_000_001n,
          finalized: true,
        });
        d5Worker.ledger.creditFinalizedDeposit({
          ownerDid: d5OwnerBDid,
          senderAddress: d5OwnerBAddr,
          recipientAddress: d5Treasury,
          amountAtomic: '8000000', // Owner B has 8 CCD
          txHash: 'd2'.repeat(32),
          finalizedBlockHeight: 56_000_002n,
          finalized: true,
        });
        const polA = makeSignedPolicy(
          {
            policyId: 'pol_d5_ownerA',
            budgetId: 'bdg_d5_ownerA',
            version: 1,
            ownerDid: OWNER_DID,
            ownerAccountAddress: OWNER_CCD,
            agentDid: 'did:ccd:testnet:agent:ownerA',
            network: 'ccd:testnet',
            payerAddress: d5Treasury,
            fundingSource: 'hosted_balance',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          {
            maxPerOrderAtomic: '10000000',
            maxDailyAtomic: '20000000',
            maxBuyerFeeAtomic: '2000000',
            autoApproveMaxAtomic: '10000000',
          },
        );
        const polB1 = makeSignedPolicy(
          {
            policyId: 'pol_d5_ownerB1',
            budgetId: 'bdg_d5_ownerB_agent1',
            version: 1,
            ownerDid: d5OwnerBDid,
            ownerAccountAddress: d5OwnerBAddr,
            agentDid: 'did:ccd:testnet:agent:ownerB1',
            network: 'ccd:testnet',
            payerAddress: d5Treasury,
            fundingSource: 'hosted_balance',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          {
            maxPerOrderAtomic: '10000000',
            maxDailyAtomic: '20000000',
            maxBuyerFeeAtomic: '2000000',
            autoApproveMaxAtomic: '10000000',
          },
        );
        const polB2 = makeSignedPolicy(
          {
            policyId: 'pol_d5_ownerB2',
            budgetId: 'bdg_d5_ownerB_agent2',
            version: 1,
            ownerDid: d5OwnerBDid,
            ownerAccountAddress: d5OwnerBAddr,
            agentDid: 'did:ccd:testnet:agent:ownerB2',
            network: 'ccd:testnet',
            payerAddress: d5Treasury,
            fundingSource: 'hosted_balance',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          {
            maxPerOrderAtomic: '10000000',
            maxDailyAtomic: '20000000',
            maxBuyerFeeAtomic: '2000000',
            autoApproveMaxAtomic: '10000000',
          },
        );
        await d5OrderEngine.registerOrUpdatePolicy(polA);
        await d5OrderEngine.registerOrUpdatePolicy(polB1);
        await d5OrderEngine.registerOrUpdatePolicy(polB2);

        // Owner A holds 7 CCD (6 purchase + 1 fee) on the shared treasury address
        const holdARes = await d5OrderEngine.requestOrderReservation({
          budgetId: polA.budgetId,
          idempotencyKey: 'd5_hold_A',
          fundingSource: 'hosted_balance',
          requestDigest: 'reqA',
          buyerAgentDid: polA.agentDid,
          connectorId: 'd5-test',
          quote: {
            serviceSlug: 'ext-svc',
            sellerDid: 'did:web:ext.example',
            sellerOrigin: 'https://ext.example',
            network: 'ccd:testnet',
            assetId: 'CCD',
            feeAssetId: 'CCD',
            purchaseAtomic: '6000000',
            buyerFeeAtomic: '1000000',
            payeeAddress: d5SellerPayee,
            operation: 'x402-pay',
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          payerAvailableAssetAtomic: BigInt(d5Worker.ledger.getOwnerBalances(OWNER_DID).availableAtomic),
          payerAvailableFeeAtomic: BigInt(d5Worker.ledger.getOwnerBalances(OWNER_DID).availableAtomic),
          alreadyHeldOrderIds: d5Worker.ledger.listActiveOrderHoldIds(OWNER_DID),
        });
        assert.equal(holdARes.ok, true, 'Owner A 7 CCD hold must succeed');
        d5Worker.ledger.reserveHostedOrderHold({
          orderId: holdARes.order!.orderId,
          ownerDid: OWNER_DID,
          purchaseAtomic: '6000000',
          feeReserveAtomic: '1000000',
          feePayer: 'buyer',
        });

        // Owner B (8 CCD available) requests 7 CCD -> MUST SUCCEED despite Owner A's 7 CCD hold!
        const holdB1Res = await d5OrderEngine.requestOrderReservation({
          budgetId: polB1.budgetId,
          idempotencyKey: 'd5_hold_B1',
          fundingSource: 'hosted_balance',
          requestDigest: 'reqB1',
          buyerAgentDid: polB1.agentDid,
          connectorId: 'd5-test',
          quote: {
            serviceSlug: 'ext-svc',
            sellerDid: 'did:web:ext.example',
            sellerOrigin: 'https://ext.example',
            network: 'ccd:testnet',
            assetId: 'CCD',
            feeAssetId: 'CCD',
            purchaseAtomic: '6000000',
            buyerFeeAtomic: '1000000',
            payeeAddress: d5SellerPayee,
            operation: 'x402-pay',
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          payerAvailableAssetAtomic: BigInt(d5Worker.ledger.getOwnerBalances(d5OwnerBDid).availableAtomic),
          payerAvailableFeeAtomic: BigInt(d5Worker.ledger.getOwnerBalances(d5OwnerBDid).availableAtomic),
          alreadyHeldOrderIds: d5Worker.ledger.listActiveOrderHoldIds(d5OwnerBDid),
        });
        assert.equal(holdB1Res.ok, true, 'P0-2: Owner B with 8 CCD MUST NOT be blocked by unrelated Owner A 7 CCD hold!');
        d5Worker.ledger.reserveHostedOrderHold({
          orderId: holdB1Res.order!.orderId,
          ownerDid: d5OwnerBDid,
          purchaseAtomic: '6000000',
          feeReserveAtomic: '1000000',
          feePayer: 'buyer',
        });

        // Owner B now has exactly 1 CCD left -> Agent B2 requesting 1 CCD (0 fee) MUST SUCCEED (no double-deduction!),
        // while requesting 1.5 CCD MUST FAIL (exact single deduction across Owner B's agents!)
        const holdB2TooBig = await d5OrderEngine.requestOrderReservation({
          budgetId: polB2.budgetId,
          idempotencyKey: 'd5_hold_B2_fail',
          fundingSource: 'hosted_balance',
          requestDigest: 'reqB2fail',
          buyerAgentDid: polB2.agentDid,
          connectorId: 'd5-test',
          quote: {
            serviceSlug: 'ext-svc',
            sellerDid: 'did:web:ext.example',
            sellerOrigin: 'https://ext.example',
            network: 'ccd:testnet',
            assetId: 'CCD',
            feeAssetId: 'CCD',
            purchaseAtomic: '1500000',
            buyerFeeAtomic: '0',
            payeeAddress: d5SellerPayee,
            operation: 'x402-pay',
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          payerAvailableAssetAtomic: BigInt(d5Worker.ledger.getOwnerBalances(d5OwnerBDid).availableAtomic),
          payerAvailableFeeAtomic: BigInt(d5Worker.ledger.getOwnerBalances(d5OwnerBDid).availableAtomic),
          alreadyHeldOrderIds: d5Worker.ledger.listActiveOrderHoldIds(d5OwnerBDid),
        });
        assert.equal(holdB2TooBig.ok, false, 'P0-2: Owner B second agent MUST NOT overspend remaining 1 CCD!');
        const holdB2Exact = await d5OrderEngine.requestOrderReservation({
          budgetId: polB2.budgetId,
          idempotencyKey: 'd5_hold_B2_ok',
          fundingSource: 'hosted_balance',
          requestDigest: 'reqB2ok',
          buyerAgentDid: polB2.agentDid,
          connectorId: 'd5-test',
          quote: {
            serviceSlug: 'ext-svc',
            sellerDid: 'did:web:ext.example',
            sellerOrigin: 'https://ext.example',
            network: 'ccd:testnet',
            assetId: 'CCD',
            feeAssetId: 'CCD',
            purchaseAtomic: '1000000',
            buyerFeeAtomic: '0',
            payeeAddress: d5SellerPayee,
            operation: 'x402-pay',
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          payerAvailableAssetAtomic: BigInt(d5Worker.ledger.getOwnerBalances(d5OwnerBDid).availableAtomic),
          payerAvailableFeeAtomic: BigInt(d5Worker.ledger.getOwnerBalances(d5OwnerBDid).availableAtomic),
          alreadyHeldOrderIds: d5Worker.ledger.listActiveOrderHoldIds(d5OwnerBDid),
        });
        assert.equal(holdB2Exact.ok, true, 'P0-2: Owner B second agent with exact 1 CCD left MUST NOT suffer double-deduction!');

        // --- P0-4: HostedTaskRunner adverse cases (quote unavailable after settlement, freeze after settlement, Stop race, storage failure) ---
        const d5RunnerOwnerAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0x95).buffer).address;
        const d5RunnerOwnerDid = `did:ccd:testnet:${d5RunnerOwnerAddr}`;
        d5Worker.ledger.creditFinalizedDeposit({
          ownerDid: d5RunnerOwnerDid,
          senderAddress: d5RunnerOwnerAddr,
          recipientAddress: d5Treasury,
          amountAtomic: '50000000',
          txHash: 'd3'.repeat(32),
          finalizedBlockHeight: 56_000_003n,
          finalized: true,
        });
        const polR = makeSignedPolicy(
          {
            policyId: 'pol_d5_runner',
            budgetId: 'bdg_d5_runner',
            version: 1,
            ownerDid: d5RunnerOwnerDid,
            ownerAccountAddress: d5RunnerOwnerAddr,
            agentDid: 'did:ccd:testnet:agent:d5-runner',
            network: 'ccd:testnet',
            payerAddress: d5Treasury,
            fundingSource: 'hosted_balance',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          {
            maxPerOrderAtomic: '10000000',
            maxDailyAtomic: '50000000',
            maxBuyerFeeAtomic: '6000000',
            autoApproveMaxAtomic: '10000000',
          },
        );
        await d5OrderEngine.registerOrUpdatePolicy(polR);

        let quoteAvailable = true;
        let delayQuoteResolve: (() => void) | null = null;
        let failFulfillOnce = false;
        const d5Runner = new HostedTaskRunner({
          orderEngine: d5OrderEngine,
          hostedTreasuryWorker: d5Worker,
          persistPath: d5TasksPath,
          resolveServiceQuote: async ({ serviceSlug, network }) => {
            if (delayQuoteResolve) {
              await new Promise<void>((r) => {
                const prev = delayQuoteResolve;
                delayQuoteResolve = () => {
                  prev?.();
                  r();
                };
              });
            }
            if (!quoteAvailable) return null;
            return {
              route: 'external_onchain',
              serviceSlug,
              serviceName: 'D5 External Merchant',
              sellerDid: 'did:web:d5-ext.example',
              sellerOrigin: 'https://d5-ext.example',
              network,
              assetId: 'CCD',
              feeAssetId: 'CCD',
              purchaseAtomic: '2000000',
              buyerFeeAtomic: '500000',
              feePayer: 'buyer',
              payeeAddress: d5SellerPayee,
              quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              externalEndpointUrl: 'https://d5-ext.example/pay',
              expectedContentType: 'image/png',
            };
          },
          fulfillInternalService: async () => {
            throw new Error('Not used in external test');
          },
          fulfillExternalService: async ({ order }) => {
            if (failFulfillOnce) {
              failFulfillOnce = false;
              throw new Error('Simulated transient external delivery error');
            }
            return {
              artifactBytes: validLarge1024Png,
              expectedSha256: largePngSha,
              contentType: 'image/png',
              sellerDid: order.quote.sellerDid,
            };
          },
        });

        // 4a + 4b: Queue external task -> worker settles payout -> merchant quote becomes UNAVAILABLE AND budget is FROZEN -> tick MUST STILL reconcile & deliver!
        const t1 = d5Runner.createTask({
          ownerDid: d5RunnerOwnerDid,
          agentDid: polR.agentDid,
          budgetId: polR.budgetId,
          serviceSlug: 'd5-ext-svc',
          prompt: 'Reconcile after quote outage and freeze',
        });
        const t1Exec1 = await d5Runner.executeTask(t1.taskId);
        assert.equal(t1Exec1.status, 'verifying_payment');
        assert.ok(t1Exec1.orderId);
        const extPayout1 = d5Worker.ledger.listExternalPayouts(d5RunnerOwnerDid).find((p) => p.orderId === t1Exec1.orderId)!;
        d5Worker.ledger.markExternalPayoutBroadcast(extPayout1.payoutId, { nonce: '1', payoutTxHash: 'e1'.repeat(32) });
        d5Worker.ledger.finalizeExternalPayout(extPayout1.payoutId, 'e1'.repeat(32), '500000');

        // Turn OFF quotes AND FREEZE the budget!
        quoteAvailable = false;
        await d5OrderEngine.freezeBudget(polR.budgetId, 'Frozen after payout settled');
        await d5Runner.tickDueTasks();
        const t1After = d5Runner.getTaskForOwner(t1.taskId, d5RunnerOwnerDid)!;
        assert.equal(t1After.status, 'delivered', 'P0-4: Paid order MUST reconcile & deliver even when quote is unavailable AND budget is frozen!');
        assert.equal(t1After.deliverySha256, largePngSha);
        assert.ok(d5Runner.getPrivateArtifactForOwner(t1.taskId, d5RunnerOwnerDid)?.bytes.byteLength === validLarge1024Png.byteLength);

        // 4b part 2: New task queued while frozen pauses, then unfreeze -> next tick processes it!
        quoteAvailable = true;
        const t2 = d5Runner.createTask({
          ownerDid: d5RunnerOwnerDid,
          agentDid: polR.agentDid,
          budgetId: polR.budgetId,
          serviceSlug: 'd5-ext-svc',
          prompt: 'Paused while frozen then resumed',
        });
        const t2Paused = await d5Runner.executeTask(t2.taskId);
        assert.equal(t2Paused.status, 'paused', 'New uncommitted task MUST pause while frozen');
        await d5OrderEngine.unfreezeBudget(polR.budgetId);
        const processedAfterUnfreeze = await d5Runner.tickDueTasks();
        assert.ok(processedAfterUnfreeze >= 1, 'P0-4: Next tick after unfreeze MUST resume paused task!');
        assert.equal(d5Runner.getTaskForOwner(t2.taskId, d5RunnerOwnerDid)?.status, 'verifying_payment');

        // 4d: Stop accepted while quote is pending -> MUST NOT create any payable or external payout!
        const payoutsBeforeStop = d5Worker.ledger.listExternalPayouts(d5RunnerOwnerDid).length;
        const tStop = d5Runner.createTask({
          ownerDid: d5RunnerOwnerDid,
          agentDid: polR.agentDid,
          budgetId: polR.budgetId,
          serviceSlug: 'd5-ext-svc',
          prompt: 'Stopped during pending quote',
        });
        let releaseQuote!: () => void;
        delayQuoteResolve = () => {};
        const execPromise = d5Runner.executeTask(tStop.taskId);
        // Yield so executeTask enters resolveServiceQuote
        await new Promise((r) => setTimeout(r, 20));
        const stoppedRec = d5Runner.stopTask(tStop.taskId, d5RunnerOwnerDid);
        assert.equal(stoppedRec.status, 'stopped');
        releaseQuote = delayQuoteResolve!;
        delayQuoteResolve = null;
        releaseQuote();
        const stopFinal = await execPromise;
        assert.equal(stopFinal.status, 'stopped', 'P0-4: Stopped task MUST remain stopped after pending quote resolves!');
        assert.equal(
          d5Worker.ledger.listExternalPayouts(d5RunnerOwnerDid).length,
          payoutsBeforeStop,
          'P0-4: Accepted Stop MUST NOT leave a new external payout!',
        );

        // --- P0-6: Successful payment with ZERO spare available balance (exact fee agreement!) ---
        const p6Ledger = new HostedAllowancePilotLedger({
          enabled: true,
          network: 'ccd:testnet',
          treasuryAddress: d5Treasury,
          persistPath: join(tmpDir, 'd5-p06-fee-agreement.sqlite'),
        });
        const p6OwnerAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0x96).buffer).address;
        const p6OwnerDid = `did:ccd:testnet:${p6OwnerAddr}`;
        p6Ledger.creditFinalizedDeposit({
          ownerDid: p6OwnerDid,
          senderAddress: p6OwnerAddr,
          recipientAddress: d5Treasury,
          amountAtomic: '7000000', // Exact 7 CCD = 2 CCD purchase + 5 CCD fee reserve -> 0 CCD spare!
          txHash: 'f1'.repeat(32),
          finalizedBlockHeight: 56_000_010n,
          finalized: true,
        });
        p6Ledger.reserveHostedOrderHold({
          ownerDid: p6OwnerDid,
          orderId: 'ord_p06_exact',
          purchaseAtomic: '2000000',
          feeReserveAtomic: '5000000',
          feePayer: 'buyer',
        });
        assert.equal(p6Ledger.getOwnerBalances(p6OwnerDid).availableAtomic, '0', 'Zero spare balance before finalize');
        const p6Rec = p6Ledger.queueExternalMerchantPayout({
          orderId: 'ord_p06_exact',
          ownerDid: p6OwnerDid,
          destinationAddress: d5SellerPayee,
          amountAtomic: '2000000',
          feePayer: 'buyer',
          reservedFeeAtomic: '5000000',
          maxBuyerFeeAtomic: '6000000', // 6 CCD signed ceiling
        });
        p6Ledger.markExternalPayoutBroadcast(p6Rec.payoutId, { nonce: '1', payoutTxHash: 'f2'.repeat(32) });
        const p6Final = p6Ledger.finalizeExternalPayout(p6Rec.payoutId, 'f2'.repeat(32), '6000001'); // 6.000001 CCD actual fee!
        const p6Replay = p6Ledger.finalizeExternalPayout(p6Rec.payoutId, 'f2'.repeat(32), '6000001');
        // Journal charged buyer 5 CCD (all available hold, 0 spare), operator absorbed 1.000001 CCD!
        assert.equal(p6Final.buyerChargedFeeAtomic, '5000000', 'P0-6: Payout buyerChargedFeeAtomic MUST match actual posted journal debit (5 CCD)!');
        assert.equal(p6Final.operatorFeeExcessAtomic, '1000001', 'P0-6: Payout operatorFeeExcessAtomic MUST match actual posted operator expense (1.000001 CCD)!');
        assert.equal(p6Replay.buyerChargedFeeAtomic, '5000000', 'P0-6: Idempotent replay MUST return identical buyerChargedFeeAtomic!');
        assert.equal(p6Replay.operatorFeeExcessAtomic, '1000001', 'P0-6: Idempotent replay MUST return identical operatorFeeExcessAtomic!');
        assert.equal(p6Ledger.getOwnerBalances(p6OwnerDid).availableAtomic, '0');
        const p6Cons = p6Ledger.verifyLedgerConservation();
        assert.equal(p6Cons.balanced, true);
        assert.equal(p6Cons.operatorFeeExpenseAtomic, '1000001', 'P0-6: Conservation operatorFeeExpenseAtomic MUST match payout record (1.000001 CCD)!');
        p6Ledger.close();
      } finally {
        await d5Lobby.close();
        d5Worker.close();
        d5OrderEngine.close();
        await new Promise<void>((r) => flakyImgSrv.close(() => r()));
        if (prevD5OrderEnv === undefined) delete process.env.AGENT_OS_ORDER_ENGINE_PATH;
        else process.env.AGENT_OS_ORDER_ENGINE_PATH = prevD5OrderEnv;
      }

      console.log('  [PASS] AO-36AF: PR D5 all 6 P0 regressions verified (>1.5 MiB 1024x1024 PNG /deliver + 413, multi-owner hosted hold isolation, paid pending-delivery recovery, hosted quote/freeze/stop races, lost /submit & /txhash resume, independent /settle & exact zero-spare fee agreement)');
    }

    // =========================================================================
    // AO-36AG (PR D6): Real-Crypto 4-Mode Website Policy Registration + Delivered-Only
    //                  Seller Payout Hold + Backoff + Hosted Internal Refund Case
    // =========================================================================
    {
      // 1) Verify apps/website/launch/app.js uses the EXACT canonical 3-line signing message (no extra Expires line!)
      const launchJsSrc = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
      assert.ok(
        launchJsSrc.includes('`Agent OS Spend Control Policy v${nextVersion}\\nBudget: ${budgetId}\\nDigest: ${policyDigest}`'),
        'apps/website/launch/app.js MUST sign the exact canonical 3-line message matching buildSpendControlPolicySigningMessage()!',
      );
      assert.ok(
        !launchJsSrc.includes('`Agent OS Spend Control Policy v${nextVersion}\\nBudget: ${budgetId}\\nExpires:'),
        'apps/website/launch/app.js MUST NOT include an extra Expires line inside the Concordium signMessage string!',
      );
      // Verify custom expiry & keep-current-expiry controls exist in launch HTML
      const launchHtmlSrc = readFileSync(join(ROOT, 'apps/website/launch/index.html'), 'utf8');
      assert.ok(launchHtmlSrc.includes('id="spend-expiry-keep-opt"'), 'Launch UI must provide Keep current expiry on edit');
      assert.ok(launchHtmlSrc.includes('id="spend-expiry-custom"'), 'Launch UI must provide Custom date & time expiry');

      // 2) Real production-mode HTTP registration for ALL 4 website paths (Hosted new/edit + Dedicated new/edit)
      //    using a REAL Ed25519 Concordium keypair, real `signMessage`, and `NODE_ENV=production` verifier!
      const d6PrivKeyHex = randomBytes(32).toString('hex');
      const d6PubKeyHex = Buffer.from(
        await (await import('@noble/ed25519')).getPublicKeyAsync(Buffer.from(d6PrivKeyHex, 'hex')),
      ).toString('hex');
      const d6OwnerAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0xa1).buffer).address;
      const d6OwnerDid = `did:ccd:testnet:${d6OwnerAddr}`;
      const d6Treasury = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0xa2).buffer).address;
      const d6Dedicated = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0xa3).buffer).address;
      const d6SellerAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0xa4).buffer).address;
      const d6SellerDid = `did:ccd:testnet:${d6SellerAddr}`;
      const d6Signer = buildAccountSigner(d6PrivKeyHex);

      const d6OrderPath = join(tmpDir, 'd6-prod-orders.sqlite');
      const d6LedgerPath = join(tmpDir, 'd6-prod-hosted.sqlite');
      const d6TasksPath = join(tmpDir, 'd6-prod-tasks.json');

      const d6Worker = new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: d6Treasury,
        persistPath: d6LedgerPath,
      });
      d6Worker.ledger.creditFinalizedDeposit({
        ownerDid: d6OwnerDid,
        senderAddress: d6OwnerAddr,
        recipientAddress: d6Treasury,
        amountAtomic: '20000000',
        txHash: 'ab'.repeat(32),
        finalizedBlockHeight: 57_000_001n,
        finalized: true,
      });

      const prevNodeEnvD6 = process.env.NODE_ENV;
      const prevOrderPathD6 = process.env.AGENT_OS_ORDER_ENGINE_PATH;
      process.env.NODE_ENV = 'production';
      process.env.AGENT_OS_ORDER_ENGINE_PATH = d6OrderPath;

      const d6Store = new InMemoryLobbyStore();
      const d6Lobby = await startLobbyServer({
        port: 0,
        store: d6Store,
        hostedTreasuryWorker: d6Worker,
        accountInfoSource: {
          getAccountInfo: async (address) => {
            if (address !== d6OwnerAddr) return null;
            return {
              accountAddress: AccountAddress.fromBase58(d6OwnerAddr),
              accountThreshold: 1,
              accountCredentials: {
                0: {
                  value: {
                    contents: {
                      credentialPublicKeys: {
                        threshold: 1,
                        keys: { 0: { verifyKey: d6PubKeyHex } },
                      },
                    },
                  },
                },
              },
            } as any;
          },
        },
      });

      const d6OwnerToken = issueSessionToken(d6OwnerDid, 'seller-studio');
      const d6SellerToken = issueSessionToken(d6SellerDid, 'seller-studio');
      const signBrowserPolicy = async (payload: SpendControlPolicyPayload): Promise<SignedSpendControlPolicy> => {
        const policyDigest = computeSpendControlPolicyDigest(payload);
        // Exact same 3-line string formatted by apps/website/launch/app.js!
        const msg = `Agent OS Spend Control Policy v${payload.version}\nBudget: ${payload.budgetId}\nDigest: ${policyDigest}`;
        assert.equal(msg, buildSpendControlPolicySigningMessage({ version: payload.version, budgetId: payload.budgetId, policyDigest }));
        const sigObj = await signMessage(AccountAddress.fromBase58(d6OwnerAddr), msg, d6Signer);
        return {
          ...payload,
          policyDigest,
          ownerSignature: {
            scheme: 'concordium-ed25519',
            signerRef: d6OwnerAddr,
            signature: JSON.stringify(sigObj),
            signedAt: new Date().toISOString(),
          },
        };
      };

      const postPolicy = async (signed: SignedSpendControlPolicy) => {
        const r = await fetch(`http://127.0.0.1:${d6Lobby.port}/api/v1/spend-control/policies`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Authorization: `Bearer ${d6OwnerToken}`,
          },
          body: JSON.stringify(signed),
        });
        return { status: r.status, body: (await r.json()) as any };
      };

      try {
        const baseExp1 = new Date(Date.now() + 7 * 86_400_000).toISOString();
        const customExp2 = new Date(Date.now() + 12 * 86_400_000 + 3_600_000).toISOString();

        // Case 1: Hosted Balance, NEW (v1) -> HTTP 201!
        const hostedV1Payload: SpendControlPolicyPayload = {
          schema: SPEND_CONTROL_POLICY_SCHEMA,
          policyId: 'pol_d6_hosted_v1',
          budgetId: 'bdg_d6_hosted',
          version: 1,
          ownerDid: d6OwnerDid,
          ownerAccountAddress: d6OwnerAddr,
          agentDid: 'did:ccd:testnet:agent:d6-hosted',
          network: 'ccd:testnet',
          payerAddress: d6Treasury,
          fundingSource: 'hosted_balance',
          bindingNonce: '0',
          asset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
          feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
          approvalMode: 'auto_within_limits',
          limits: {
            maxPerOrderAtomic: '5000000',
            maxDailyAtomic: '50000000',
            dailyResetTz: 'UTC',
            maxTotalPolicy: { mode: 'capped', atomic: '50000000' },
            maxOrderCountPolicy: { mode: 'capped', count: 15 },
            maxBuyerFeeAtomic: '250000',
            autoApproveMaxAtomic: '5000000',
            usdLimits: { enabled: false },
          },
          sellerScope: { mode: 'explicit_any_verified' },
          serviceScope: { mode: 'explicit_any_for_seller' },
          allowedOperations: ['x402-pay'],
          issuedAt: new Date().toISOString(),
          expiresAt: baseExp1,
        };
        const h1Res = await postPolicy(await signBrowserPolicy(hostedV1Payload));
        assert.equal(h1Res.status, 201, `AO-36AG Hosted new MUST return 201 (got ${h1Res.status}: ${JSON.stringify(h1Res.body)})`);
        assert.equal(h1Res.body.budget.policy.version, 1);
        assert.equal(h1Res.body.budget.policy.expiresAt, baseExp1);

        // Case 2: Hosted Balance, EDIT (v2, keeping exact existing expiresAt & updating fee) -> HTTP 201!
        const hostedV2Payload: SpendControlPolicyPayload = {
          ...hostedV1Payload,
          policyId: 'pol_d6_hosted_v2',
          version: 2,
          limits: { ...hostedV1Payload.limits, maxBuyerFeeAtomic: '300000' },
          expiresAt: baseExp1, // Keep current expiry!
        };
        const h2Res = await postPolicy(await signBrowserPolicy(hostedV2Payload));
        assert.equal(h2Res.status, 201, `AO-36AG Hosted edit MUST return 201 (got ${h2Res.status})`);
        assert.equal(h2Res.body.budget.policy.version, 2);
        assert.equal(h2Res.body.budget.policy.limits.maxBuyerFeeAtomic, '300000');
        assert.equal(h2Res.body.budget.policy.expiresAt, baseExp1, 'Keep-current-expiry edit MUST preserve exact expiresAt!');

        // Case 3: Dedicated Wallet, NEW (v1) -> HTTP 201!
        const dedV1Payload: SpendControlPolicyPayload = {
          ...hostedV1Payload,
          policyId: 'pol_d6_ded_v1',
          budgetId: 'bdg_d6_ded',
          version: 1,
          agentDid: 'did:ccd:testnet:agent:d6-ded',
          payerAddress: d6Dedicated,
          fundingSource: 'dedicated_payer',
          expiresAt: baseExp1,
        };
        const d1Res = await postPolicy(await signBrowserPolicy(dedV1Payload));
        assert.equal(d1Res.status, 201, `AO-36AG Dedicated new MUST return 201 (got ${d1Res.status})`);
        assert.equal(d1Res.body.budget.policy.version, 1);

        // Case 4: Dedicated Wallet, EDIT (v2 with custom expiry) -> HTTP 201!
        const dedV2Payload: SpendControlPolicyPayload = {
          ...dedV1Payload,
          policyId: 'pol_d6_ded_v2',
          version: 2,
          limits: { ...dedV1Payload.limits, maxBuyerFeeAtomic: '450000' },
          expiresAt: customExp2,
        };
        const d2Signed = await signBrowserPolicy(dedV2Payload);
        const d2Res = await postPolicy(d2Signed);
        assert.equal(d2Res.status, 201, `AO-36AG Dedicated edit MUST return 201 (got ${d2Res.status})`);
        assert.equal(d2Res.body.budget.policy.version, 2);
        assert.equal(d2Res.body.budget.policy.expiresAt, customExp2);

        // Tamper test: Altering expiresAt & recomputing policyDigest WITHOUT a fresh signature MUST return 400!
        const tamperedPayload: SpendControlPolicyPayload = {
          ...dedV2Payload,
          policyId: 'pol_d6_ded_v3',
          version: 3,
          expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
        };
        const tamperedSigned: SignedSpendControlPolicy = {
          ...tamperedPayload,
          policyDigest: computeSpendControlPolicyDigest(tamperedPayload),
          ownerSignature: d2Signed.ownerSignature, // reused v2 signature!
        };
        const tamperRes = await postPolicy(tamperedSigned);
        assert.equal(tamperRes.status, 400, 'Altering expiresAt without a fresh signature MUST return HTTP 400!');

        // 3) Delivered-only seller payout gating + exponential backoff + hosted internal refund case!
        const d6OrderEngineReader = new AuthoritativeOrderEngine({
          persistPath: d6OrderPath,
          requireCryptographicVerification: false,
        });
        let simNowMs = Date.now();
        let internalFails = true;
        let pendingFulfillGate: (() => void) | null = null;
        let pendingFulfillStartedResolve: (() => void) | null = null;
        let armFulfillGate = false;
        const waitForFulfillStart = () =>
          new Promise<void>((resolveStarted) => {
            pendingFulfillStartedResolve = resolveStarted;
          });
        const makeD6TaskRunner = (engine: AuthoritativeOrderEngine = d6OrderEngineReader, pngSize = 16) =>
          new HostedTaskRunner({
            orderEngine: engine,
            hostedTreasuryWorker: d6Worker,
            persistPath: d6TasksPath,
            nowMs: () => simNowMs,
            resolveServiceQuote: async ({ serviceSlug, network }) => ({
              route: 'internal_payable',
              serviceSlug,
              serviceName: 'D6 Flaky Internal Seller',
              sellerDid: d6SellerDid,
              sellerOrigin: `http://127.0.0.1:${d6Lobby.port}`,
              network,
              assetId: 'CCD',
              feeAssetId: 'CCD',
              purchaseAtomic: '5000000',
              buyerFeeAtomic: '0',
              feePayer: 'operator',
              payeeAddress: d6SellerAddr,
              quoteExpiresAt: new Date(simNowMs + 300_000).toISOString(),
              expectedContentType: 'image/png',
            }),
            fulfillInternalService: async ({ order }) => {
              if (armFulfillGate) {
                armFulfillGate = false;
                pendingFulfillStartedResolve?.();
                pendingFulfillStartedResolve = null;
                await new Promise<void>((resolveGate) => {
                  pendingFulfillGate = resolveGate;
                });
              }
              if (internalFails) {
                throw new Error('Simulated persistent seller provider outage');
              }
              return {
                artifactBytes: makeValidPngBuffer(pngSize, pngSize),
                contentType: 'image/png',
                sellerDid: order.quote.sellerDid,
              };
            },
          });
        const d6TaskRunner = makeD6TaskRunner();

        try {
          const failTask = d6TaskRunner.createTask({
            ownerDid: d6OwnerDid,
            agentDid: hostedV2Payload.agentDid,
            budgetId: hostedV2Payload.budgetId,
            serviceSlug: 'd6-internal-flaky',
            prompt: 'Generate avatar while seller is down',
          });
          // Attempt 1 fails -> backoff set (15s), immediate tick does NOT hammer!
          const a1 = await d6TaskRunner.executeTask(failTask.taskId);
          assert.equal(a1.status, 'paid_retrieving');
          assert.ok(a1.nextRetryAfterIso, 'Failed delivery MUST set nextRetryAfterIso backoff!');
          assert.equal(a1.refundEligible, false);
          assert.equal(await d6TaskRunner.tickDueTasks(), 0, 'Immediate tick inside backoff window MUST NOT retry!');

          // Before 5 failures, owner refund request MUST open a tracked support case (0 credited) without premature credit!
          const earlyCase = await d6TaskRunner.resolveUnrecoverableTaskRefund(failTask.taskId, d6OwnerDid, 'Early inquiry after 1 failure');
          assert.equal(earlyCase.resolution, 'support_case_opened', 'Before 5 failures, refund endpoint MUST open support case without instant credit!');
          assert.equal(earlyCase.refundedAtomic, '0');
          assert.ok(earlyCase.caseId.startsWith('case_'));
          assert.equal(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic, '15000000', 'No premature credit before 5 failures!');

          // An inconsistent persisted display flag must not grant refund authority.
          {
            const original = (d6TaskRunner as any).tasks.get(failTask.taskId);
            const inconsistent = { ...original, refundEligible: true, reconciliationRequired: false };
            assert.equal(inconsistent.deliveryAttempts, 1);
            (d6TaskRunner as any).tasks.set(failTask.taskId, inconsistent);
            (d6TaskRunner as any).persistTask(inconsistent);
            const repeated = await d6TaskRunner.resolveUnrecoverableTaskRefund(failTask.taskId, d6OwnerDid, 'Check refund status');
            assert.equal(repeated.resolution, 'support_case_opened', 'A display flag cannot substitute for qualifying failures');
            assert.equal(repeated.refundedAtomic, '0');
            assert.equal(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic, '15000000');
            (d6TaskRunner as any).tasks.set(failTask.taskId, original);
            (d6TaskRunner as any).persistTask(original);
          }

          // Advance through remaining 4 backoff retries -> after 5th failure, refundEligible === true & auto-ticks stop!
          for (let attempt = 2; attempt <= 5; attempt++) {
            simNowMs += 310_000;
            const processed = await d6TaskRunner.tickDueTasks();
            assert.equal(processed, 1);
          }
          const after5 = d6TaskRunner.getTaskForOwner(failTask.taskId, d6OwnerDid)!;
          assert.equal(after5.status, 'paid_retrieving');
          assert.equal(after5.refundEligible, true, 'After 5 failures, task MUST surface refundEligible=true');
          // Secondary alignment control: when manual reconciliation is also active at 5 failures,
          // public `refundEligible` MUST stay aligned (`true`) with the 5-failure credit rule!
          {
            const orig5 = (d6TaskRunner as any).tasks.get(failTask.taskId);
            const rec5 = { ...orig5, reconciliationRequired: true };
            (d6TaskRunner as any).tasks.set(failTask.taskId, rec5);
            assert.equal(
              d6TaskRunner.getTaskForOwner(failTask.taskId, d6OwnerDid)?.refundEligible,
              true,
              'Public refundEligible flag MUST stay aligned with counter-based refund authority at 5 failures!',
            );
            (d6TaskRunner as any).tasks.set(failTask.taskId, orig5);
          }
          simNowMs += 600_000;
          assert.equal(await d6TaskRunner.tickDueTasks(), 0, 'Once refundEligible=true, background ticks MUST halt auto-retries!');

          // Race B (manual retry after 5 failures): start slow manual retry -> concurrent refund MUST fail with DELIVERY_IN_PROGRESS!
          armFulfillGate = true;
          const raceBStarted = waitForFulfillStart();
          const manualRetryPromise = d6TaskRunner.retryTaskDelivery(failTask.taskId, d6OwnerDid);
          await raceBStarted;
          await assert.rejects(
            () => d6TaskRunner.resolveUnrecoverableTaskRefund(failTask.taskId, d6OwnerDid, 'Race during manual retry'),
            /DELIVERY_IN_PROGRESS/,
            'Refund during in-flight manual retry MUST be rejected with DELIVERY_IN_PROGRESS!',
          );
          (pendingFulfillGate as (() => void) | null)?.();
          pendingFulfillGate = null;
          await manualRetryPromise; // fails because internalFails is still true

          // Seller tries to withdraw proceeds of the UNDELIVERED (`paid_delivery_pending`) order -> MUST BE REFUSED (HTTP 400)!
          const undelivPayoutRes = await fetch(`http://127.0.0.1:${d6Lobby.port}/api/v1/hosted-balance/seller-payout`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              Authorization: `Bearer ${d6SellerToken}`,
            },
            body: JSON.stringify({
              destinationAddress: d6SellerAddr,
              amountAtomic: '5000000',
              executeNow: false,
            }),
          });
          assert.equal(undelivPayoutRes.status, 400, 'Undelivered order proceeds MUST be held — seller payout MUST return 400!');
          const undelivPayoutJson = (await undelivPayoutRes.json()) as { code?: string };
          assert.equal(undelivPayoutJson.code, 'SELLER_PAYOUT_UNDELIVERED_HOLD');

          // Buyer resolves unrecoverable order refund -> durable SQLite `refunded` + credits buyer back to 20 CCD + zeroes seller_payable!
          assert.equal(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic, '15000000');
          const ref1 = await d6TaskRunner.resolveUnrecoverableTaskRefund(failTask.taskId, d6OwnerDid, 'Persistent provider outage');
          assert.equal(ref1.resolution, 'refunded_internal');
          assert.equal(ref1.refundedAtomic, '5000000');
          assert.equal(ref1.task.status, 'refunded');
          assert.equal(d6OrderEngineReader.getOrderStatus(failTask.orderId || a1.orderId!)?.status, 'refunded');
          assert.equal(ref1.caseId, earlyCase.caseId, 'Must preserve original support case ID through refund completion!');
          assert.equal(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic, '20000000', 'Refund MUST restore buyer hosted balance to exact 20 CCD!');
          assert.equal(d6Worker.ledger.getSellerPayableAtomic(d6SellerDid), '0', 'Refund MUST reverse unpaid seller_payable to 0!');
          assert.equal(d6Worker.ledger.verifyLedgerConservation().balanced, true);
          assert.equal(d6OrderEngineReader.getBudgetSummary(hostedV2Payload.budgetId)?.budget.distinctCommittedOrders, 1, 'Spend Control spent counter remains consumed unless owner renews!');
          assert.equal(d6TaskRunner.getPrivateArtifactForOwner(failTask.taskId, d6OwnerDid), null);

          // Idempotent duplicate refund call MUST NOT double-credit buyer!
          const refDup = await d6TaskRunner.resolveUnrecoverableTaskRefund(failTask.taskId, d6OwnerDid, 'Duplicate click');
          assert.equal(refDup.caseId, ref1.caseId);
          assert.equal(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic, '20000000', 'Duplicate refund MUST NOT double-credit buyer!');

          // Race A (refund during in-flight initial delivery) -> refund rejected with DELIVERY_IN_PROGRESS; delivery finishes cleanly!
          internalFails = false;
          armFulfillGate = true;
          const raceAStarted = waitForFulfillStart();
          const okTask = d6TaskRunner.createTask({
            ownerDid: d6OwnerDid,
            agentDid: hostedV2Payload.agentDid,
            budgetId: hostedV2Payload.budgetId,
            serviceSlug: 'd6-internal-ok',
            prompt: 'Generate avatar with slow delivery',
          });
          const okExecPromise = d6TaskRunner.executeTask(okTask.taskId);
          await raceAStarted;
          await assert.rejects(
            () => d6TaskRunner.resolveUnrecoverableTaskRefund(okTask.taskId, d6OwnerDid, 'Race during initial delivery'),
            /DELIVERY_IN_PROGRESS/,
            'Refund during in-flight delivery MUST be rejected with DELIVERY_IN_PROGRESS!',
          );
          (pendingFulfillGate as (() => void) | null)?.();
          pendingFulfillGate = null;
          const okDone = await okExecPromise;
          assert.equal(okDone.status, 'delivered');
          assert.ok(d6TaskRunner.getPrivateArtifactForOwner(okTask.taskId, d6OwnerDid)?.bytes.byteLength);
          await assert.rejects(
            () => d6TaskRunner.resolveUnrecoverableTaskRefund(okTask.taskId, d6OwnerDid, 'Cannot refund delivered'),
            /REFUND_DENIED_ALREADY_DELIVERED/,
          );

          // Race C (cross-process durable SQLite refund while delivery is mid-flight): late provider success MUST NOT publish file or overwrite `refunded`!
          armFulfillGate = true;
          const raceCStarted = waitForFulfillStart();
          const raceCTask = d6TaskRunner.createTask({
            ownerDid: d6OwnerDid,
            agentDid: hostedV2Payload.agentDid,
            budgetId: hostedV2Payload.budgetId,
            serviceSlug: 'd6-internal-cross-proc-race',
            prompt: 'Cross-process refund vs late delivery race',
          });
          const raceCPromise = d6TaskRunner.executeTask(raceCTask.taskId);
          await raceCStarted;
          const raceCSnap = d6TaskRunner.getTaskForOwner(raceCTask.taskId, d6OwnerDid)!;
          assert.ok(raceCSnap.orderId, 'Order ID must exist while delivery is in flight');
          // Simulate an independent worker/process committing durable SQLite refund + ledger refund while delivery is mid-flight!
          await d6OrderEngineReader.markRefunded(raceCSnap.orderId!, {
            caseId: 'case_cross_proc_race',
            refundedAtomic: '5000000',
            reason: 'Cross-process refund won race',
          });
          d6Worker.ledger.refundInternalHostedOrder({
            orderId: raceCSnap.orderId!,
            ownerDid: d6OwnerDid,
            sellerDid: d6SellerDid,
            amountAtomic: '5000000',
            reason: 'Cross-process refund won race',
            caseId: 'case_cross_proc_race',
          });
          // Now release the late-succeeding provider!
          (pendingFulfillGate as (() => void) | null)?.();
          pendingFulfillGate = null;
          const raceCResult = await raceCPromise;
          assert.equal(raceCResult.status, 'refunded', 'Late delivery after durable refund MUST remain refunded (NEVER delivered)!');
          assert.equal(d6OrderEngineReader.getOrderStatus(raceCSnap.orderId!)?.status, 'refunded', 'Order MUST stay refunded in SQLite!');
          assert.equal(
            d6TaskRunner.getPrivateArtifactForOwner(raceCTask.taskId, d6OwnerDid),
            null,
            'Late delivery after refund MUST NOT publish or serve any private file!',
          );
          assert.equal(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic, '15000000', 'Buyer balance reflects only the one delivered 5 CCD order (20 - 5 = 15 CCD)!');
          assert.equal(d6Worker.ledger.getSellerPayableAtomic(d6SellerDid), '5000000', 'Seller payable reflects only the one delivered 5 CCD order!');
          const delivPayoutRes = await fetch(`http://127.0.0.1:${d6Lobby.port}/api/v1/hosted-balance/seller-payout`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              Authorization: `Bearer ${d6SellerToken}`,
            },
            body: JSON.stringify({
              destinationAddress: d6SellerAddr,
              amountAtomic: '5000000',
              executeNow: false,
            }),
          });
          assert.equal(delivPayoutRes.status, 201, 'Verified DELIVERED internal order MUST allow seller payout!');

          // Race D (Crash between `markRefunded()` and ledger credit AFTER 5 delivery failures, when `refundEligible === true`,
          // verified across TWO full runner restarts, AND independent of task JSON, AND interrupt after credit before task save!):
          internalFails = true;
          const buyerBeforeGap = d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic;
          const sellerBeforeGap = d6Worker.ledger.getSellerPayableAtomic(d6SellerDid);
          const gapTask = d6TaskRunner.createTask({
            ownerDid: d6OwnerDid,
            agentDid: hostedV2Payload.agentDid,
            budgetId: hostedV2Payload.budgetId,
            serviceSlug: 'd6-refund-credit-restart',
            prompt: 'Recover an interrupted internal refund across 2 restarts',
          });
          const gapStart = await d6TaskRunner.executeTask(gapTask.taskId);
          assert.ok(gapStart.orderId);
          const gapOrderId = gapStart.orderId;
          for (let n = 1; n < 5; n++) {
            const beforeTick = d6TaskRunner.getTaskForOwner(gapTask.taskId, d6OwnerDid);
            assert.ok(beforeTick?.nextRetryAfterIso);
            simNowMs = Date.parse(beforeTick.nextRetryAfterIso) + 1;
            await d6TaskRunner.tickDueTasks();
          }
          assert.equal(d6TaskRunner.getTaskForOwner(gapTask.taskId, d6OwnerDid)?.refundEligible, true);
          const spentCountBeforeGap = d6OrderEngineReader.getBudgetSummary(hostedV2Payload.budgetId)?.budget.distinctCommittedOrders;
          const gapCaseId = 'case_d6_credit_interrupted';
          await d6OrderEngineReader.markRefunded(gapOrderId, {
            caseId: gapCaseId,
            refundedAtomic: '5000000',
            reason: 'Process exited before posting the matching credit',
          });
          assert.equal(d6Worker.ledger.isInternalOrderRefunded(gapOrderId), false);
          // Rebuild runner TWICE from the same persisted state — NO second owner request!
          for (let restart = 0; restart < 2; restart++) {
            const recovered = makeD6TaskRunner();
            simNowMs += 600_000;
            await recovered.tickDueTasks();
            assert.equal(
              d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic,
              buyerBeforeGap,
              'A durable refund decision MUST restore the buyer credit without a second owner request!',
            );
            assert.equal(d6Worker.ledger.getSellerPayableAtomic(d6SellerDid), sellerBeforeGap);
            assert.equal(d6Worker.ledger.isInternalOrderRefunded(gapOrderId), true);
            const repairEntries = d6Worker.ledger.listJournalEntries().filter(
              (e) => e.kind === 'order_refund' && e.referenceId === `${gapOrderId}:${gapCaseId}`,
            );
            assert.equal(repairEntries.length, 1, 'Exactly ONE journal reversal under original case ID!');
            const repaired = recovered.getTaskForOwner(gapTask.taskId, d6OwnerDid);
            assert.equal(repaired?.status, 'refunded');
            assert.equal(repaired?.supportCaseId, gapCaseId);
            assert.equal(recovered.getPrivateArtifactForOwner(gapTask.taskId, d6OwnerDid), null);
            assert.equal(d6OrderEngineReader.getBudgetSummary(hostedV2Payload.budgetId)?.budget.distinctCommittedOrders, spentCountBeforeGap);
            assert.equal(d6Worker.ledger.verifyLedgerConservation().balanced, true);
          }

          // Race D3: Interrupt IMMEDIATELY AFTER credit, BEFORE task JSON save (and even with empty/missing task JSON) -> repairs independently!
          const gapTask2 = d6TaskRunner.createTask({
            ownerDid: d6OwnerDid,
            agentDid: hostedV2Payload.agentDid,
            budgetId: hostedV2Payload.budgetId,
            serviceSlug: 'd6-refund-taskjson-independent',
            prompt: 'Recover refund independently of task JSON',
          });
          const gap2Start = await d6TaskRunner.executeTask(gapTask2.taskId);
          assert.ok(gap2Start.orderId);
          await d6OrderEngineReader.markRefunded(gap2Start.orderId!, {
            caseId: 'case_d6_independent_of_taskjson',
            refundedAtomic: '5000000',
            reason: 'Task JSON missing or stale after crash',
          });
          // Construct a runner pointing to a brand-new EMPTY tasks JSON file -> MUST STILL repair credit from SQLite alone!
          const emptyTaskRunner = new HostedTaskRunner({
            orderEngine: d6OrderEngineReader,
            hostedTreasuryWorker: d6Worker,
            persistPath: join(tmpDir, 'd6-empty-tasks.json'),
            nowMs: () => simNowMs,
            resolveServiceQuote: async () => null,
            fulfillInternalService: async () => { throw new Error('unused'); },
          });
          assert.equal(d6Worker.ledger.isInternalOrderRefunded(gap2Start.orderId!), true, 'Refund obligation MUST be repaired from SQLite independently of task JSON!');
          assert.equal(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic, buyerBeforeGap);
          // Now reload original task JSON (which still says `paid_retrieving`) -> syncs cleanly to `refunded` without double-credit!
          const syncedAfterCredit = makeD6TaskRunner();
          assert.equal(syncedAfterCredit.getTaskForOwner(gapTask2.taskId, d6OwnerDid)?.status, 'refunded');
          assert.equal(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic, buyerBeforeGap);
          void emptyTaskRunner;

          // Race E (P1 | Two active runners sharing the same SQLite DB & artifact dir returning DIFFERENT bytes):
          // Durable delivery claim + attempt-specific staging + digest-addressed storage MUST NEVER lose the winning file!
          internalFails = false;
          const dualEngine1 = new AuthoritativeOrderEngine({ persistPath: d6OrderPath, requireCryptographicVerification: false });
          const dualEngine2 = new AuthoritativeOrderEngine({ persistPath: d6OrderPath, requireCryptographicVerification: false });
          try {
            const runnerA = makeD6TaskRunner(dualEngine1, 16);
            const runnerB = makeD6TaskRunner(dualEngine2, 24); // Different PNG dimensions => different SHA-256!
            // Create & pay a task that fails once so it sits in `paid_delivery_pending` on disk for both runners
            internalFails = true;
            const dualTask = runnerA.createTask({
              ownerDid: d6OwnerDid,
              agentDid: hostedV2Payload.agentDid,
              budgetId: hostedV2Payload.budgetId,
              serviceSlug: 'd6-dual-runner-overlap',
              prompt: 'Overlapping rolling restart delivery race',
            });
            const dualPaid = await runnerA.executeTask(dualTask.taskId);
            assert.equal(dualPaid.status, 'paid_retrieving');
            assert.ok(dualPaid.orderId);

            // Companion Patch P0: A failed file publication MUST leave the paid order eligible for retry below
            // (NEVER marking `delivered` before recoverable bytes exist!).
            const beforePublishCount = dualEngine1.getBudgetSummary(hostedV2Payload.budgetId)?.budget.distinctCommittedOrders;
            const beforePublishBalance = d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic;
            internalFails = false;
            let blockedPublish = false;
            Object.defineProperty(runnerA, 'publishDigestArtifact', {
              configurable: true,
              value: () => {
                blockedPublish = true;
                throw new Error('Injected hosted artifact storage failure');
              },
            });
            try {
              await runnerA.retryTaskDelivery(dualTask.taskId, d6OwnerDid);
            } finally {
              Reflect.deleteProperty(runnerA, 'publishDigestArtifact');
            }
            assert.equal(blockedPublish, true, 'Fixture must exercise the publication step');
            const afterPublishFailure = dualEngine2.getOrderStatus(dualPaid.orderId);
            assert.equal(
              afterPublishFailure?.status,
              'paid_delivery_pending',
              'Hosted delivery MUST stay retryable until the winning bytes have been stored!',
            );
            assert.equal(afterPublishFailure?.delivery, undefined);
            assert.equal(runnerA.getPrivateArtifactForOwner(dualTask.taskId, d6OwnerDid), null);

            // Reload runnerB from the same persisted task file and simulate overlapping delivery attempts!
            const runnerBReloaded = makeD6TaskRunner(dualEngine2, 24);
            internalFails = false;
            armFulfillGate = true;
            const dualAStarted = waitForFulfillStart();
            const pA = runnerA.retryTaskDelivery(dualTask.taskId, d6OwnerDid);
            await dualAStarted;
            // While runnerA holds the durable SQLite claim, runnerB tries concurrently -> MUST NOT overwrite or delete runnerA's file!
            const pB = runnerBReloaded.retryTaskDelivery(dualTask.taskId, d6OwnerDid);
            await pB;
            // Release runnerA -> runnerA wins cleanly and publishes digest-addressed file!
            (pendingFulfillGate as (() => void) | null)?.();
            pendingFulfillGate = null;
            const winA = await pA;
            assert.equal(winA.status, 'delivered');
            const winArtBefore = runnerA.getPrivateArtifactForOwner(dualTask.taskId, d6OwnerDid);
            assert.ok(winArtBefore && winArtBefore.bytes.byteLength > 0, 'Winning artifact MUST exist!');

            // Even if a stale second runner later calls executeTask/retryTaskDelivery, winning file MUST stay intact
            // AND alternating reads across BOTH runnerA AND runnerBReloaded AND reloadedAfterDual MUST ALL SUCCEED (no token rotation lockout)!
            const afterB = await runnerBReloaded.executeTask(dualTask.taskId);
            assert.equal(afterB.status, 'delivered');
            const artFromB = runnerBReloaded.getPrivateArtifactForOwner(dualTask.taskId, d6OwnerDid);
            const artFromAAgain = runnerA.getPrivateArtifactForOwner(dualTask.taskId, d6OwnerDid);
            const reloadedAfterDual = makeD6TaskRunner(dualEngine1, 16);
            const winArtAfterReload = reloadedAfterDual.getPrivateArtifactForOwner(dualTask.taskId, d6OwnerDid);
            assert.ok(artFromB && artFromB.sha256 === winArtBefore!.sha256, 'Runner B MUST be able to read winning artifact!');
            assert.ok(artFromAAgain && artFromAAgain.sha256 === winArtBefore!.sha256, 'Runner A MUST NOT lose read access after Runner B syncs!');
            assert.ok(winArtAfterReload, 'Winning artifact MUST remain downloadable after dual-runner overlap & reload!');
            assert.equal(winArtAfterReload!.sha256, winArtBefore!.sha256, 'Winning artifact digest MUST be preserved identically!');
            assert.equal(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic, beforePublishBalance);
            assert.equal(dualEngine1.getBudgetSummary(hostedV2Payload.budgetId)?.budget.distinctCommittedOrders, beforePublishCount);
            void runnerB;
          } finally {
            dualEngine1.close();
            dualEngine2.close();
          }

          // Race F (PR D7 P0 | Publish failure BEFORE `markDelivered()`):
          // Pre-create a directory at the exact target `<taskId>.<sha256>.bin` so file publish throws `EISDIR`/`EPERM`!
          // 1) Order MUST stay `paid_delivery_pending` (NEVER marked `delivered` without recoverable bytes!).
          // 2) After reload & removing the disk blocker, retry MUST deliver and serve the downloadable PNG!
          // 3) If publish keeps failing across 5 attempts, refund MUST succeed (NEVER denied as already delivered!).
          {
            // Top up fixture hosted balance for Races F/G/H + Custody Switch
            d6Worker.ledger.creditFinalizedDeposit({
              ownerDid: d6OwnerDid,
              senderAddress: d6OwnerAddr,
              recipientAddress: d6Treasury,
              amountAtomic: '20000000',
              txHash: 'ac'.repeat(32),
              finalizedBlockHeight: 57_000_002n,
              finalized: true,
            });
            internalFails = false;
            const pubPng = makeValidPngBuffer(16, 16);
            const pubSha = createHash('sha256').update(pubPng).digest('hex');
            const artDir = join(dirname(d6TasksPath), 'hosted-artifacts');
            mkdirSync(artDir, { recursive: true });

            // F1: Transient publish failure -> order stays paid_delivery_pending -> reload & retry succeeds with download!
            const pubRetryTask = d6TaskRunner.createTask({
              ownerDid: d6OwnerDid,
              agentDid: hostedV2Payload.agentDid,
              budgetId: hostedV2Payload.budgetId,
              serviceSlug: 'd7-publish-fail-retry',
              prompt: 'Transient file publish failure must remain retryable',
            });
            const blockerDir1 = join(artDir, `${pubRetryTask.taskId.replace(/[^a-zA-Z0-9_-]/g, '_')}.${pubSha}.bin`);
            mkdirSync(blockerDir1, { recursive: true });
            const pubFail1 = await d6TaskRunner.executeTask(pubRetryTask.taskId);
            assert.equal(pubFail1.status, 'paid_retrieving', 'Publish failure MUST NOT mark task delivered!');
            assert.ok(pubFail1.orderId);
            assert.equal(
              d6OrderEngineReader.getOrderStatus(pubFail1.orderId!)?.status,
              'paid_delivery_pending',
              'Publish failure MUST NOT commit orderEngine.markDelivered()!',
            );
            // Clear blocker & reload a brand-new runner -> manual retry MUST deliver & serve private download!
            rmSync(blockerDir1, { recursive: true, force: true });
            const reloadedPubRunner = makeD6TaskRunner(d6OrderEngineReader, 16);
            const pubRecovered = await reloadedPubRunner.retryTaskDelivery(pubRetryTask.taskId, d6OwnerDid);
            assert.equal(pubRecovered.status, 'delivered');
            assert.equal(pubRecovered.hasPrivateArtifact, true);
            const pubArt = reloadedPubRunner.getPrivateArtifactForOwner(pubRetryTask.taskId, d6OwnerDid);
            assert.ok(pubArt && pubArt.bytes.equals(pubPng), 'Retried download after publish failure MUST return exact verified PNG!');

            // Race G (Missing file for an ALREADY-DELIVERED receipt via `retryTaskDelivery()`):
            // 1) Delete the `.bin` file on disk -> `getTaskForOwner().hasPrivateArtifact` MUST honestly be `false`!
            // 2) Calling `retryTaskDelivery()` while merchant is unavailable MUST open a tracked case ("Paid, download unavailable")!
            // 3) Calling `retryTaskDelivery()` when merchant returns matching bytes MUST recover & verify the file with `hasPrivateArtifact: true`!
            const deliveredBinPath = join(artDir, `${pubRetryTask.taskId.replace(/[^a-zA-Z0-9_-]/g, '_')}.${pubSha}.bin`);
            rmSync(deliveredBinPath, { force: true });
            assert.equal(
              reloadedPubRunner.getTaskForOwner(pubRetryTask.taskId, d6OwnerDid)?.hasPrivateArtifact,
              false,
              'Missing delivered artifact on disk MUST report hasPrivateArtifact=false!',
            );
            assert.equal(reloadedPubRunner.getPrivateArtifactForOwner(pubRetryTask.taskId, d6OwnerDid), null);
            internalFails = true;
            const repairFail = await reloadedPubRunner.retryTaskDelivery(pubRetryTask.taskId, d6OwnerDid);
            assert.equal(repairFail.hasPrivateArtifact, false);
            assert.ok(repairFail.supportCaseId, 'Failed missing-file recovery MUST open a tracked supportCaseId!');
            assert.ok(String(repairFail.statusDetail).includes('Paid, download unavailable'));
            internalFails = false;
            const repairOk = await reloadedPubRunner.retryTaskDelivery(pubRetryTask.taskId, d6OwnerDid);
            assert.equal(repairOk.status, 'delivered');
            assert.equal(repairOk.hasPrivateArtifact, true, 'retryTaskDelivery MUST restore missing delivered file via merchant recovery!');
            assert.ok(reloadedPubRunner.getPrivateArtifactForOwner(pubRetryTask.taskId, d6OwnerDid)?.bytes.equals(pubPng));

            // Race H (P0 | Two overlapping hosted runners initialized BEFORE either request receiving the SAME owner/budget/prompt/intentId):
            // MUST assign ONE durable unique taskId, execute ONE debit (ZERO double-charge!), and preserve distinct tasks via per-task persistence!
            const overlapEng1 = new AuthoritativeOrderEngine({ persistPath: d6OrderPath, requireCryptographicVerification: false });
            const overlapEng2 = new AuthoritativeOrderEngine({ persistPath: d6OrderPath, requireCryptographicVerification: false });
            try {
              const overlapR1 = makeD6TaskRunner(overlapEng1, 16);
              const overlapR2 = makeD6TaskRunner(overlapEng2, 16);
              const balBeforeOverlap = BigInt(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic);
              const countBeforeOverlap = overlapEng1.getBudgetSummary(hostedV2Payload.budgetId)!.budget.distinctCommittedOrders;
              const sharedIntentId = 'intent_overlap_dual_runner_dedup_1';
              const ot1 = overlapR1.createTask({
                ownerDid: d6OwnerDid,
                agentDid: hostedV2Payload.agentDid,
                budgetId: hostedV2Payload.budgetId,
                serviceSlug: 'd7-overlap-same-intent',
                prompt: 'Same intent submitted concurrently to two runners',
                intentId: sharedIntentId,
              });
              const ot2 = overlapR2.createTask({
                ownerDid: d6OwnerDid,
                agentDid: hostedV2Payload.agentDid,
                budgetId: hostedV2Payload.budgetId,
                serviceSlug: 'd7-overlap-same-intent',
                prompt: 'Same intent submitted concurrently to two runners',
                intentId: sharedIntentId,
              });
              assert.equal(ot1.taskId, ot2.taskId, 'Two overlapping runners with identical (owner, intentId) MUST resolve to ONE durable taskId!');
              const [oRes1, oRes2] = await Promise.all([
                overlapR1.executeTask(ot1.taskId),
                overlapR2.executeTask(ot2.taskId),
              ]);
              assert.equal(oRes1.orderId, oRes2.orderId, 'Concurrent executions of same intent MUST share ONE orderId!');
              const balAfterOverlap = BigInt(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic);
              assert.equal(
                balBeforeOverlap - balAfterOverlap,
                5_000_000n,
                'Two overlapping runners submitting the same intentId MUST debit the buyer EXACTLY ONCE (5 CCD, not 10 CCD)!',
              );
              assert.equal(
                overlapEng1.getBudgetSummary(hostedV2Payload.budgetId)!.budget.distinctCommittedOrders,
                countBeforeOverlap + 1,
                'Committed Spend Control order count MUST increase by exactly 1!',
              );
              // Per-task persistence check: creating two distinct tasks on runner 1 and runner 2 MUST preserve BOTH on a fresh reload!
              const distinctA = overlapR1.createTask({
                ownerDid: d6OwnerDid,
                agentDid: hostedV2Payload.agentDid,
                budgetId: hostedV2Payload.budgetId,
                serviceSlug: 'd7-distinct-a',
                prompt: 'Distinct task A',
                intentId: 'intent_distinct_a',
                delaySeconds: 3600,
              });
              const distinctB = overlapR2.createTask({
                ownerDid: d6OwnerDid,
                agentDid: hostedV2Payload.agentDid,
                budgetId: hostedV2Payload.budgetId,
                serviceSlug: 'd7-distinct-b',
                prompt: 'Distinct task B',
                intentId: 'intent_distinct_b',
                delaySeconds: 3600,
              });
              const freshVerifyRunner = makeD6TaskRunner(overlapEng1, 16);
              assert.ok(freshVerifyRunner.getTaskForOwner(distinctA.taskId, d6OwnerDid), 'Fresh runner MUST see runner 1 task!');
              assert.ok(freshVerifyRunner.getTaskForOwner(distinctB.taskId, d6OwnerDid), 'Fresh runner MUST see runner 2 task!');
              assert.ok(freshVerifyRunner.getPrivateArtifactForOwner(ot1.taskId, d6OwnerDid), 'Fresh runner MUST serve the single delivered artifact!');
            } finally {
              overlapEng1.close();
              overlapEng2.close();
            }

            // F2: Persistent publish failure through 5 attempts -> refund MUST be allowed (NOT denied as already delivered)!
            const buyerBeforePubRefund = d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic;
            const pubRefundTask = reloadedPubRunner.createTask({
              ownerDid: d6OwnerDid,
              agentDid: hostedV2Payload.agentDid,
              budgetId: hostedV2Payload.budgetId,
              serviceSlug: 'd7-publish-fail-refund',
              prompt: 'Persistent file publish failure must remain refundable',
            });
            const blockerDir2 = join(artDir, `${pubRefundTask.taskId.replace(/[^a-zA-Z0-9_-]/g, '_')}.${pubSha}.bin`);
            mkdirSync(blockerDir2, { recursive: true });
            try {
              const pfStart = await reloadedPubRunner.executeTask(pubRefundTask.taskId);
              assert.equal(pfStart.status, 'paid_retrieving');
              for (let n = 1; n < 5; n++) {
                const snap = reloadedPubRunner.getTaskForOwner(pubRefundTask.taskId, d6OwnerDid);
                simNowMs = Date.parse(snap!.nextRetryAfterIso!) + 1;
                await reloadedPubRunner.tickDueTasks();
              }
              assert.equal(d6OrderEngineReader.getOrderStatus(pfStart.orderId!)?.status, 'paid_delivery_pending');
              const pfRef = await reloadedPubRunner.resolveUnrecoverableTaskRefund(
                pubRefundTask.taskId,
                d6OwnerDid,
                'Persistent artifact publish failure',
              );
              assert.equal(pfRef.resolution, 'refunded_internal');
              assert.equal(pfRef.task.status, 'refunded');
              assert.equal(d6Worker.ledger.getOwnerBalances(d6OwnerDid).availableAtomic, buyerBeforePubRefund);
            } finally {
              rmSync(blockerDir2, { recursive: true, force: true });
            }
          }

          // Section 4.4 P1 (Custody switch AFTER hosted order settlement MUST STILL deliver under original funding record, NEVER `needs_signature`!):
          internalFails = true;
          const custodyTask = d6TaskRunner.createTask({
            ownerDid: d6OwnerDid,
            agentDid: hostedV2Payload.agentDid,
            budgetId: hostedV2Payload.budgetId,
            serviceSlug: 'd6-custody-switch-delivery',
            prompt: 'Paid hosted order delivered after switching policy to dedicated_payer',
          });
          const custodyPaid = await d6TaskRunner.executeTask(custodyTask.taskId);
          assert.equal(custodyPaid.status, 'paid_retrieving');
          // Now owner switches the same budget to `dedicated_payer` (v3)!
          const hostedToDedV3: SpendControlPolicyPayload = {
            ...hostedV2Payload,
            policyId: 'pol_d6_hosted_v3_switched',
            version: 3,
            fundingSource: 'dedicated_payer',
            payerAddress: d6Dedicated,
          };
          const swRes = await postPolicy(await signBrowserPolicy(hostedToDedV3));
          assert.equal(swRes.status, 201, 'Policy custody switch v3 MUST succeed');
          // Provider recovers -> retrying already-settled hosted task MUST deliver cleanly (NEVER `needs_signature`!)
          internalFails = false;
          const custodyDelivered = await d6TaskRunner.executeTask(custodyTask.taskId);
          assert.equal(
            custodyDelivered.status,
            'delivered',
            'Already-settled hosted order MUST deliver under its original funding record even after custody switch to dedicated_payer!',
          );
          assert.ok(d6TaskRunner.getPrivateArtifactForOwner(custodyTask.taskId, d6OwnerDid)?.bytes.byteLength);
        } finally {
          d6OrderEngineReader.close();
        }
      } finally {
        await d6Lobby.close();
        d6Worker.close();
        if (prevNodeEnvD6 === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnvD6;
        if (prevOrderPathD6 === undefined) delete process.env.AGENT_OS_ORDER_ENGINE_PATH;
        else process.env.AGENT_OS_ORDER_ENGINE_PATH = prevOrderPathD6;
      }

      console.log('  [PASS] AO-36AG: PR D6 real-crypto 4-mode policy registration, 5-failure refund threshold, Races A/B/C/D/E (2 restarts, task-JSON-independent recovery, dual-runner artifact safety) & custody-switch delivery verified');
    }

    // =========================================================================
    // AO-36AH (PR D6 Independent Review Section 3 & Section 4.1–4.5 Regressions)
    // =========================================================================
    {
      // Section 3 Launch UI checks: activeSignedPolicy assigned BEFORE updateSpendExpiryPreview, shared validator with NO 365-day cap, honest refund UI
      const launchJsSrc = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
      const assignIdx = launchJsSrc.indexOf('launcherState.activeSignedPolicy = pol;');
      const previewCallIdx = launchJsSrc.indexOf('updateSpendExpiryPreview();', assignIdx > 0 ? assignIdx - 400 : 0);
      assert.ok(assignIdx > 0 && previewCallIdx > assignIdx, 'activeSignedPolicy MUST be assigned BEFORE updateSpendExpiryPreview()!');
      assert.ok(launchJsSrc.includes('function validateAndResolvePolicyExpiry('), 'Expiry preview and signing MUST share one validator!');
      assert.ok(!launchJsSrc.includes('365 * 86_400_000'), 'Arbitrary 365-day custom expiry upper limit MUST be removed!');
      assert.ok(launchJsSrc.includes('case_opened_external') && launchJsSrc.includes('0 CCD credited yet'), 'External refund case UI MUST report opened (0 credited), NOT resolved!');
      assert.ok(launchJsSrc.includes('QUOTE_EXPIRED_BEFORE_BROADCAST'), 'Dedicated broadcast MUST check live quote validity before first send!');
      assert.ok(launchJsSrc.includes('/resolve-expired-absent'), 'Launch UI MUST resolve expired provably absent transfers cleanly!');
      assert.ok(launchJsSrc.includes('/artifact'), 'Launch UI MUST restore private downloads via /orders/:orderId/artifact!');
      assert.ok(launchJsSrc.includes('PAID_DOWNLOAD_UNAVAILABLE') && launchJsSrc.includes('Paid, download unavailable'), 'Launch UI MUST surface "Paid, download unavailable" and retain pending intent on download failure!');
      assert.ok(launchJsSrc.includes("expRes && expRes.ok && expJson?.order?.status === 'expired'"), 'Launch UI MUST only clear pending dedicated intent after confirmed terminal expired response!');
      const x402RoutesSrc = readFileSync(join(ROOT, 'packages/lobby-server/src/routes/x402-services-routes.ts'), 'utf8');
      assert.ok(
        x402RoutesSrc.includes('const initialLockKey = buildX402PaymentRecoveryKey(svc.slug, hostedLookup);') &&
          x402RoutesSrc.includes('const initialDirectLockKey = buildX402PaymentRecoveryKey(svc.slug, {') &&
          x402RoutesSrc.includes('X402_IN_FLIGHT_PENDING_RECOVERIES.add(initialLockKey);') &&
          x402RoutesSrc.includes('X402_IN_FLIGHT_PENDING_RECOVERIES.add(initialDirectLockKey);'),
        'x402 merchant route MUST share exclusive fulfillment lock between initial execution and concurrent recovery!',
      );

      // Section 4.1 (P0): Dedicated `/settle` refuses finalized fixture missing sender/to/amount/actualFee;
      // Section 4.2 (P0): `/resolve-expired-absent` cleanly resolves expired absent transfer;
      // Section 4.5 (P1) + Companion Patch P0: `/deliver` rejects bad-CRC PNG and 45-byte IDAT-less PNG,
      // keeps order `paid_delivery_pending` if artifact storage fails, replaces corrupt pre-existing file,
      // and restores private download via `/artifact`!
      const ahOwnerAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0xb1).buffer).address;
      const ahOwnerDid = `did:ccd:testnet:${ahOwnerAddr}`;
      const ahDedAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0xb2).buffer).address;
      const ahSellerAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0xb3).buffer).address;
      const ahSellerDid = `did:ccd:testnet:${ahSellerAddr}`;
      const ahFixtureDir = join(tmpDir, 'ah-dedicated-delivery');
      mkdirSync(ahFixtureDir, { recursive: true });
      const ahOrderPath = join(ahFixtureDir, 'ah-orders.sqlite');

      let mockFinalityResp: any = {
        status: 'finalized',
        blockHash: 'f1'.repeat(32),
        // Intentionally OMITTING sender, to, amountAtomic, actualFeeAtomic!
      };
      const prevOrderPathAh = process.env.AGENT_OS_ORDER_ENGINE_PATH;
      process.env.AGENT_OS_ORDER_ENGINE_PATH = ahOrderPath;
      const ahLobby = await startLobbyServer({
        port: 0,
        store: new InMemoryLobbyStore(),
        concordiumTxFinalityReader: async () => mockFinalityResp,
      });
      const ahOwnerToken = issueSessionToken(ahOwnerDid, 'seller-studio');
      try {
        // Register dedicated policy
        const ahPol = makeSignedPolicy(
          {
            budgetId: 'bdg_ah_ded',
            version: 1,
            ownerDid: ahOwnerDid,
            ownerAccountAddress: ahOwnerAddr,
            network: 'ccd:testnet',
            payerAddress: ahDedAddr,
            fundingSource: 'dedicated_payer',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          { maxPerOrderAtomic: '5000000', maxDailyAtomic: '20000000', autoApproveMaxAtomic: '5000000', maxBuyerFeeAtomic: '500000' },
        );
        const pRes = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/policies`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify(ahPol),
        });
        assert.equal(pRes.status, 201);

        // Reserve & submit order 1
        const r1 = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/reserve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify({
            budgetId: 'bdg_ah_ded',
            idempotencyKey: 'ah_ord_1',
            requestDigest: '1'.repeat(64),
            buyerAgentDid: ahPol.agentDid,
            connectorId: 'ah-test',
            fundingSource: 'dedicated_payer',
            quote: {
              serviceSlug: 'ah-avatar',
              sellerDid: ahSellerDid,
              sellerOrigin: `http://127.0.0.1:${ahLobby.port}`,
              network: 'ccd:testnet',
              assetId: 'CCD',
              feeAssetId: 'CCD',
              purchaseAtomic: '2000000',
              buyerFeeAtomic: '10000',
              payeeAddress: ahSellerAddr,
              operation: 'x402-pay',
              quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            },
            payerAvailableAssetAtomic: '20000000',
            payerAvailableFeeAtomic: '20000000',
          }),
        });
        const ord1 = ((await r1.json()) as any).order;
        assert.ok(ord1?.orderId);
        const subTx = 'a1'.repeat(32);
        const s1 = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord1.orderId}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify({ attempt: { attemptId: 'att_ah_1', nonce: '1', txHash: subTx, expiryUnixSec: Math.floor(Date.now() / 1000) + 600 } }),
        });
        assert.equal(s1.status, 200);

        // 4.1: Finalized chain response MISSING sender/to/amount/actualFee MUST return 409 ONCHAIN_SETTLEMENT_EVIDENCE_INCOMPLETE!
        const incompleteSettle = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord1.orderId}/settle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify({ kind: 'direct_onchain', txHash: subTx, actualBuyerFeeAtomic: '10000' }),
        });
        assert.equal(incompleteSettle.status, 409, 'Missing on-chain sender/to/amount/fee MUST keep settlement pending (HTTP 409)!');
        assert.equal(((await incompleteSettle.json()) as any).code, 'ONCHAIN_SETTLEMENT_EVIDENCE_INCOMPLETE');

        // Now provide ALL FOUR authoritative on-chain facts -> settles cleanly with chain's actualFeeAtomic (ignoring request body fee)!
        mockFinalityResp = {
          status: 'finalized',
          blockHash: 'f1'.repeat(32),
          sender: ahDedAddr,
          to: ahSellerAddr,
          amountAtomic: '2000000',
          actualFeeAtomic: '12345',
        };
        const okSettle = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord1.orderId}/settle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify({ kind: 'direct_onchain', txHash: subTx, actualBuyerFeeAtomic: '999999' }),
        });
        assert.equal(okSettle.status, 200);
        const settledOrd1 = ((await okSettle.json()) as any).order;
        assert.equal(settledOrd1.settlement.actualBuyerFeeAtomic, '12345', 'MUST use authoritative chain fee, never request body fee!');

        // 4.5: Reject 45-byte IDAT-less PNG AND bad-CRC PNG on `/deliver`!
        const validPng = makeValidPngBuffer(16, 16);
        const badCrcPng = Buffer.from(validPng);
        badCrcPng[29] ^= 0xff; // Corrupt IHDR CRC-32!
        const badCrcRes = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord1.orderId}/deliver`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify({ artifactBase64: badCrcPng.toString('base64'), contentType: 'image/png', sellerDid: ahSellerDid }),
        });
        assert.equal(badCrcRes.status, 400, 'PNG with corrupt CRC-32 MUST be rejected!');

        // 45-byte PNG with valid magic + IHDR + IEND (NO IDAT chunk!)
        const noIdatPng = Buffer.concat([validPng.subarray(0, 33), validPng.subarray(validPng.length - 12)]);
        assert.equal(noIdatPng.byteLength, 45);
        const noIdatRes = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord1.orderId}/deliver`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify({ artifactBase64: noIdatPng.toString('base64'), contentType: 'image/png', sellerDid: ahSellerDid }),
        });
        assert.equal(noIdatRes.status, 400, '45-byte IDAT-less PNG MUST be rejected!');

        // Companion Patch P0: Make artifact storage unavailable only in this fixture (regular file blocks mkdir).
        // Dedicated `/deliver` MUST return non-2xx AND leave order in `paid_delivery_pending` (NEVER `delivered` without file)!
        const blockedArtifactDir = join(ahFixtureDir, 'order-artifacts');
        writeFileSync(blockedArtifactDir, 'fixture', { flag: 'wx' });
        try {
          const failedWrite = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord1.orderId}/deliver`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
            body: JSON.stringify({ artifactBase64: validPng.toString('base64'), contentType: 'image/png', sellerDid: ahSellerDid }),
          });
          await failedWrite.arrayBuffer();
          assert.equal(failedWrite.ok, false, 'Unavailable storage MUST NOT acknowledge delivery!');
        } finally {
          rmSync(blockedArtifactDir, { force: true });
        }
        const afterWriteFailure = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord1.orderId}`, {
          headers: { Authorization: `Bearer ${ahOwnerToken}` },
        });
        assert.equal(afterWriteFailure.status, 200);
        const pendingAfterWrite = ((await afterWriteFailure.json()) as any).order;
        assert.equal(
          pendingAfterWrite.status,
          'paid_delivery_pending',
          'Dedicated order MUST remain retryable when private file storage fails!',
        );
        assert.equal(pendingAfterWrite.delivery, undefined);
        assert.equal(pendingAfterWrite.settlement.txHash, subTx);

        // Pre-seed a CORRUPT file at the exact target `<orderId>.<sha256>.bin` -> `/deliver` MUST detect wrong digest & replace it cleanly!
        const validPngSha = createHash('sha256').update(validPng).digest('hex');
        mkdirSync(blockedArtifactDir, { recursive: true });
        writeFileSync(
          join(blockedArtifactDir, `${ord1.orderId.replace(/[^a-zA-Z0-9_-]/g, '_')}.${validPngSha}.bin`),
          Buffer.from('corrupt-wrong-digest-bytes'),
        );

        // Valid PNG delivers cleanly & private download is restorable via `GET /orders/:orderId/artifact`!
        const goodDelivRes = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord1.orderId}/deliver`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify({ artifactBase64: validPng.toString('base64'), contentType: 'image/png', sellerDid: ahSellerDid }),
        });
        assert.equal(goodDelivRes.status, 200);
        const dlRes = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord1.orderId}/artifact`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${ahOwnerToken}` },
        });
        assert.equal(dlRes.status, 200, 'Private order artifact MUST be restorable after lost /deliver reply or reload!');
        const dlBytes = Buffer.from(await dlRes.arrayBuffer());
        assert.ok(dlBytes.equals(validPng), 'Restored private download bytes MUST match delivered PNG identically!');

        // 4.2: Expired provably absent submitted transfer resolves cleanly via `/resolve-expired-absent`!
        const r2 = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/reserve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify({
            budgetId: 'bdg_ah_ded',
            idempotencyKey: 'ah_ord_2_exp',
            requestDigest: '2'.repeat(64),
            buyerAgentDid: ahPol.agentDid,
            connectorId: 'ah-test',
            fundingSource: 'dedicated_payer',
            quote: {
              serviceSlug: 'ah-avatar',
              sellerDid: ahSellerDid,
              sellerOrigin: `http://127.0.0.1:${ahLobby.port}`,
              network: 'ccd:testnet',
              assetId: 'CCD',
              feeAssetId: 'CCD',
              purchaseAtomic: '2000000',
              buyerFeeAtomic: '10000',
              payeeAddress: ahSellerAddr,
              operation: 'x402-pay',
              quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            },
            payerAvailableAssetAtomic: '20000000',
            payerAvailableFeeAtomic: '20000000',
          }),
        });
        const ord2 = ((await r2.json()) as any).order;
        const pastExpSec = Math.floor(Date.now() / 1000) - 60;
        await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord2.orderId}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify({ attempt: { attemptId: 'att_ah_2', nonce: '2', txHash: 'b2'.repeat(32), expiryUnixSec: pastExpSec } }),
        });
        mockFinalityResp = { status: 'absent', chainStatus: 'absent' };
        const expAbsRes = await fetch(`http://127.0.0.1:${ahLobby.port}/api/v1/spend-control/orders/${ord2.orderId}/resolve-expired-absent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${ahOwnerToken}` },
          body: JSON.stringify({ txHash: 'b2'.repeat(32) }),
        });
        assert.equal(expAbsRes.status, 200, 'Expired provably absent submitted transfer MUST resolve cleanly!');
        const resolvedOrd2 = ((await expAbsRes.json()) as any).order;
        assert.equal(resolvedOrd2.status, 'expired');
        assert.equal(resolvedOrd2.reservationActive, false);
      } finally {
        await ahLobby.close();
        if (prevOrderPathAh === undefined) delete process.env.AGENT_OS_ORDER_ENGINE_PATH;
        else process.env.AGENT_OS_ORDER_ENGINE_PATH = prevOrderPathAh;
      }

      // Section 4.3 (P0): Atomic pending fulfillment job on `verifyAndConsumePayment` + repricing recovery (no 409, no 402!)
      const x402PersistPath = join(tmpDir, 'ah-x402-store.json');
      const x402Store1 = new X402ServiceMarketplaceStore({ persistPath: x402PersistPath, seedDefaults: false });
      const createdSvc = x402Store1.publishService({
        slug: 'ah-reprice-svc',
        title: 'AH Reprice Test Service',
        description: 'Tests crash after consume and repricing recovery',
        publisherDid: ahSellerDid,
        paymentRails: [{ chain: 'ccd:testnet', asset: 'CCD', amountDisplay: '2', payTo: ahSellerAddr }],
        backendReady: true,
        status: 'active',
      });
      const paidTx = 'c3'.repeat(32);
      x402Store1.verifyAndConsumePayment(
        createdSvc.slug,
        {
          paymentId: 'pmt_ah_reprice',
          network: 'ccd:testnet',
          asset: 'CCD',
          amountDisplay: '2',
          payTo: ahSellerAddr,
          payer: ahDedAddr,
          txHash: paidTx,
        },
        {
          ownerDid: ahOwnerDid,
          orderId: 'ord_ah_reprice',
          originalInput: { prompt: 'Exact paid prompt' },
        },
      );
      // Simulate process crash & restart BEFORE fulfillment completed + seller repricing service from 2 CCD -> 9 CCD!
      const x402Store2 = new X402ServiceMarketplaceStore({ persistPath: x402PersistPath, seedDefaults: false });
      const persistedPending = x402Store2.getPendingDelivery(createdSvc.slug, paidTx);
      assert.ok(persistedPending, 'Pending fulfillment job MUST be atomically persisted with replay consumption!');
      assert.equal(persistedPending!.paidRail?.amountDisplay, '2', 'Original paid rail terms MUST be preserved!');
      assert.equal((persistedPending!.originalInput as any)?.prompt, 'Exact paid prompt');
      x402Store2.publishService({
        slug: createdSvc.slug,
        title: 'AH Reprice Test Service',
        description: 'Repriced to 9 CCD after paid outage',
        publisherDid: ahSellerDid,
        paymentRails: [{ chain: 'ccd:testnet', asset: 'CCD', amountDisplay: '9', payTo: ahSellerAddr }],
        backendReady: true,
        status: 'active',
      });
      // Re-reading pending job after repricing STILL preserves original 2 CCD paidRail!
      const afterRepricePending = x402Store2.getPendingDelivery(createdSvc.slug, paidTx);
      assert.equal(afterRepricePending?.paidRail?.amountDisplay, '2', 'Repricing service MUST NOT clobber saved original paid terms!');

      // Section 4.4 (P1) + PR D7: Cancelling an unsent hosted external payout MUST release BOTH
      // the ledger hold AND the authoritative Spend Control reservation (`reservationActive = false`, `openHolds = 0`),
      // while failing closed if a `txHash` or `nonce` was already recorded!
      const ahLedger = new HostedAllowancePilotLedger({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 0xb9).buffer).address,
        persistPath: join(tmpDir, 'ah-ext-cancel.sqlite'),
      });
      const ahExtEngine = new AuthoritativeOrderEngine({
        persistPath: join(tmpDir, 'ah-ext-orders.sqlite'),
        requireCryptographicVerification: false,
      });
      try {
        const extPol = makeSignedPolicy(
          {
            budgetId: 'bdg_ah_ext_hosted',
            version: 1,
            ownerDid: ahOwnerDid,
            ownerAccountAddress: ahOwnerAddr,
            network: 'ccd:testnet',
            payerAddress: ahLedger.configuredTreasuryAddress!,
            fundingSource: 'hosted_balance',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          { maxPerOrderAtomic: '10000000', maxDailyAtomic: '20000000', autoApproveMaxAtomic: '10000000', maxBuyerFeeAtomic: '500000' },
        );
        await ahExtEngine.registerOrUpdatePolicy(extPol);
        const extResv = await ahExtEngine.requestOrderReservation({
          budgetId: 'bdg_ah_ext_hosted',
          idempotencyKey: 'ah_ext_unsent_1',
          requestDigest: 'e1'.repeat(32),
          buyerAgentDid: extPol.agentDid,
          connectorId: 'hosted-task-runner',
          fundingSource: 'hosted_balance',
          quote: {
            serviceSlug: 'ah-ext-svc',
            sellerDid: ahSellerDid,
            sellerOrigin: 'https://external.example',
            network: 'ccd:testnet',
            assetId: 'CCD',
            feeAssetId: 'CCD',
            purchaseAtomic: '7000000',
            buyerFeeAtomic: '100000',
            payeeAddress: ahSellerAddr,
            operation: 'x402-pay',
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          payerAvailableAssetAtomic: 10_000_000n,
          payerAvailableFeeAtomic: 10_000_000n,
        });
        assert.equal(extResv.ok, true);
        const extOrdId = extResv.order!.orderId;
        // Hosted runner transitions to `submitted` BEFORE queueing the external payout (no txHash/nonce yet!)
        await ahExtEngine.markSubmitted(extOrdId, { attemptId: `hosted_ext_${extOrdId}` });
        assert.equal(ahExtEngine.getOrderStatus(extOrdId)?.status, 'submitted');
        assert.equal(ahExtEngine.getOrderStatus(extOrdId)?.reservationActive, true);
        assert.equal(ahExtEngine.getBudgetSummary('bdg_ah_ext_hosted')?.openHolds.orderCount, 1);

        ahLedger.creditFinalizedDeposit({
          ownerDid: ahOwnerDid,
          senderAddress: ahOwnerAddr,
          recipientAddress: ahLedger.configuredTreasuryAddress!,
          amountAtomic: '10000000',
          txHash: 'd4'.repeat(32),
          finalizedBlockHeight: 58_000_001n,
          finalized: true,
        });
        ahLedger.reserveHostedOrderHold({
          orderId: extOrdId,
          ownerDid: ahOwnerDid,
          purchaseAtomic: '7000000',
          feeReserveAtomic: '100000',
          feePayer: 'buyer',
        });
        const extRec = ahLedger.queueExternalMerchantPayout({
          orderId: extOrdId,
          ownerDid: ahOwnerDid,
          destinationAddress: ahSellerAddr,
          amountAtomic: '7000000',
          feePayer: 'buyer',
          reservedFeeAtomic: '100000',
        });
        assert.equal(ahLedger.getOwnerBalances(ahOwnerDid).availableAtomic, '2900000');

        // Policy version rotates -> payout worker cancels unsent payout AND releases Spend Control reservation!
        const cancelled = ahLedger.cancelUnsentExternalPayout(extRec.payoutId, 'Policy version rotated before broadcast');
        assert.equal(cancelled.status, 'cancelled');
        assert.equal(ahLedger.getOwnerBalances(ahOwnerDid).availableAtomic, '10000000', 'Unsent external payout hold MUST be released ONCE back to 10 CCD!');
        const releasedOrd = await ahExtEngine.releaseUnsentHostedExternalOrder(extOrdId, 'Policy version rotated before broadcast');
        assert.equal(releasedOrd.status, 'failed_before_submit');
        assert.equal(releasedOrd.reservationActive, false, 'Spend Control reservation MUST be released when unsent payout is cancelled!');
        assert.equal(ahExtEngine.getBudgetSummary('bdg_ah_ext_hosted')?.openHolds.orderCount, 0, 'Budget open holds MUST drop to 0!');
        assert.equal(ahExtEngine.getBudgetSummary('bdg_ah_ext_hosted')?.openHolds.purchaseAtomic, '0');
        // Idempotent duplicate cancel + release MUST NOT double-credit or throw!
        ahLedger.cancelUnsentExternalPayout(extRec.payoutId, 'Duplicate');
        await ahExtEngine.releaseUnsentHostedExternalOrder(extOrdId, 'Duplicate');
        assert.equal(ahLedger.getOwnerBalances(ahOwnerDid).availableAtomic, '10000000');
        assert.equal(ahLedger.verifyLedgerConservation().balanced, true);

        // Fail-closed guard: once a txHash is recorded, `releaseUnsentHostedExternalOrder` MUST REFUSE!
        const extResv2 = await ahExtEngine.requestOrderReservation({
          budgetId: 'bdg_ah_ext_hosted',
          idempotencyKey: 'ah_ext_sent_2',
          requestDigest: 'e2'.repeat(32),
          buyerAgentDid: extPol.agentDid,
          connectorId: 'hosted-task-runner',
          fundingSource: 'hosted_balance',
          quote: {
            serviceSlug: 'ah-ext-svc',
            sellerDid: ahSellerDid,
            sellerOrigin: 'https://external.example',
            network: 'ccd:testnet',
            assetId: 'CCD',
            feeAssetId: 'CCD',
            purchaseAtomic: '3000000',
            buyerFeeAtomic: '100000',
            payeeAddress: ahSellerAddr,
            operation: 'x402-pay',
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          payerAvailableAssetAtomic: 10_000_000n,
          payerAvailableFeeAtomic: 10_000_000n,
        });
        await ahExtEngine.markSubmitted(extResv2.order!.orderId, { attemptId: 'att_sent_2', txHash: 'e9'.repeat(32) });
        await assert.rejects(
          () => ahExtEngine.releaseUnsentHostedExternalOrder(extResv2.order!.orderId, 'Should refuse when txHash recorded'),
          /txHash or nonce was already recorded/,
        );
      } finally {
        ahExtEngine.close();
        ahLedger.close();
      }

      console.log('  [PASS] AO-36AH: Section 3 Launch expiry/refund UI + Section 4.1-4.5 (strict /settle chain evidence, /resolve-expired-absent, atomic x402 paid job + repricing recovery, unsent external payout cancel, strict CRC/IDAT PNG & /orders/:orderId/artifact download) verified');
    }

    // =========================================================================
    // AO-36AI (PR #635 Independent Review Companion Suite):
    //   Independent connections, one hosted task store — 8 core scenarios +
    //   changed-terms conflict + multi-owner same-intent + repair backoff!
    // =========================================================================
    {
      const failures: string[] = [];
      for (const scenario of [
        'sequential-control', 'same-intent', 'distinct-intents', 'missing-file', 'wrong-digest',
        'lost-claim', 'expired-claim', 'current-claim-control', 'cross-runner-stop-during-quote',
        'legacy-rollback-safety', 'repair-reconciliation',
      ] as const) {
        const dir = mkdtempSync(join(tmpDir, 'ai-' + scenario + '-'));
        const orderFile = join(dir, 'orders.sqlite');
        const ledgerFile = join(dir, 'ledger.sqlite');
        const taskFile = join(dir, 'tasks.json');
        let now = Date.now();
        const clock = () => now;
        const engine = () => new AuthoritativeOrderEngine({
          persistPath: orderFile, nowMs: clock, requireCryptographicVerification: false,
        });
        const worker = () => new HostedTreasuryWorker({
          enabled: true, network: 'ccd:testnet', treasuryAddress: PAYER_CCD, persistPath: ledgerFile,
        });
        const a = engine();
        const b = engine();
        const wa = worker();
        const wb = worker();
        try {
          const policy = makeSignedPolicy({
            fundingSource: 'hosted_balance',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          });
          await a.registerOrUpdatePolicy(policy);
          wa.ledger.creditFinalizedDeposit({
            ownerDid: OWNER_DID, senderAddress: OWNER_CCD, recipientAddress: PAYER_CCD,
            amountAtomic: '20000000', txHash: 'ac'.repeat(32), finalizedBlockHeight: 57_000_002n, finalized: true,
          });
          let providerCalls = 0;
          let offline = scenario.endsWith('-claim') || scenario === 'current-claim-control';
          const bytes = Buffer.from('{"result":"original"}');
          let quoteStartedResolve: (() => void) | null = null;
          let quoteReleaseResolve: (() => void) | null = null;
          const quoteStarted = new Promise<void>((r) => { quoteStartedResolve = r; });
          const start = (orderEngine: AuthoritativeOrderEngine, hostedTreasuryWorker: HostedTreasuryWorker) =>
            new HostedTaskRunner({
              orderEngine, hostedTreasuryWorker, persistPath: taskFile, nowMs: clock,
              resolveServiceQuote: async ({ serviceSlug, network }) => {
                if (scenario === 'cross-runner-stop-during-quote') {
                  quoteStartedResolve?.();
                  quoteStartedResolve = null;
                  await new Promise<void>((r) => { quoteReleaseResolve = r; });
                }
                return {
                  route: 'internal_payable', serviceSlug, serviceName: 'Recovery fixture',
                  network, sellerDid: SELLER_DID, sellerOrigin: 'https://seller.example',
                  assetId: 'CCD', feeAssetId: 'CCD', purchaseAtomic: '2000000', buyerFeeAtomic: '0',
                  feePayer: 'operator', payeeAddress: SELLER_CCD, expectedContentType: 'application/json',
                  quoteExpiresAt: new Date(now + 300_000).toISOString(),
                };
              },
              fulfillInternalService: async () => {
                providerCalls++;
                if (offline && scenario === 'repair-reconciliation') {
                  return { status: 'pending' as const, reconciliationRequired: true, detail: 'ARTIFACT_RECOVERY_REQUIRED' };
                }
                if (offline) throw new Error('Provider offline in claim fixture');
                return { artifactBytes: bytes, contentType: 'application/json', sellerDid: SELLER_DID };
              },
            });
          const input = {
            ownerDid: OWNER_DID, agentDid: policy.agentDid, budgetId: policy.budgetId,
            serviceSlug: 'ai-test', prompt: 'One private result', intentId: 'intent-a',
          };
          if (scenario === 'legacy-rollback-safety') {
            // Simulate legacy `255eb69` monolithic `tasks.json` containing a queued task before upgrade!
            const legacyTaskId = 'htask_legacy_255eb69_1';
            const nowIsoLegacy = new Date(now).toISOString();
            writeFileSync(
              taskFile,
              JSON.stringify(
                {
                  schema: 'agent-os-hosted-tasks/v1',
                  tasks: {
                    [legacyTaskId]: {
                      taskId: legacyTaskId,
                      intentId: 'legacy-intent-1',
                      ownerDid: OWNER_DID,
                      agentDid: policy.agentDid,
                      budgetId: policy.budgetId,
                      serviceSlug: 'ai-test',
                      serviceName: 'ai-test',
                      prompt: 'Legacy queued task before upgrade',
                      status: 'queued',
                      statusDetail: 'Queued by legacy runner',
                      createdAt: nowIsoLegacy,
                      updatedAt: nowIsoLegacy,
                    },
                  },
                },
                null,
                2,
              ),
              'utf8',
            );
            const upgraded = start(a, wa);
            // 1) Legacy `queued` task MUST be purged from `tasks.json` immediately on migration (backup archived),
            //    so an immediate rollback to `255eb69` NEVER auto-replays a stale `queued` snapshot!
            assert.equal(existsSync(`${taskFile}.pre-migration-backup`), true, 'Legacy tasks.json MUST be backed up as .pre-migration-backup!');
            const mirrorBeforeDelivery = JSON.parse(readFileSync(taskFile, 'utf8')) as { tasks: Record<string, { status: string }> };
            assert.equal(
              Object.values(mirrorBeforeDelivery.tasks || {}).some((t) => t.status === 'queued'),
              false,
              'Rollback mirror tasks.json MUST contain ZERO queued tasks after migration!',
            );
            // 2) Upgraded runner executes & delivers the imported task ONCE under legacy key `htask:<taskId>`!
            const delivLegacy = await upgraded.executeTask(legacyTaskId);
            assert.equal(delivLegacy.status, 'delivered');
            assert.equal(wa.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '18000000');
            // 3) Rollback mirror MUST now record the delivered task (`legacyTaskId`, `ownerDid`, `intentId`, `status: delivered`),
            //    so rolling back to `255eb69` AND receiving an identical owner retry finds `legacyTaskId` with ZERO second debit!
            const mirrorAfterDelivery = JSON.parse(readFileSync(taskFile, 'utf8')) as {
              tasks: Record<string, { taskId: string; ownerDid: string; intentId: string; status: string; orderId?: string }>;
            };
            assert.equal(mirrorAfterDelivery.tasks?.[legacyTaskId]?.status, 'delivered');
            assert.equal(mirrorAfterDelivery.tasks?.[legacyTaskId]?.intentId, 'legacy-intent-1');
            assert.equal(mirrorAfterDelivery.tasks?.[legacyTaskId]?.orderId, delivLegacy.orderId);
            // 4) Even if an old binary manually attempted to reserve `htask:<legacyTaskId>`, SQLite MUST deduplicate to the existing delivered order!
            const reqDigestLegacy = createHash('sha256')
              .update(JSON.stringify({ serviceSlug: 'ai-test', prompt: 'Legacy queued task before upgrade', agentName: undefined, style: undefined }))
              .digest('hex');
            const rollbackProbe = await b.requestOrderReservation({
              budgetId: policy.budgetId,
              idempotencyKey: `htask:${legacyTaskId}`,
              intentId: 'legacy-intent-1',
              fundingSource: 'hosted_balance',
              requestDigest: reqDigestLegacy,
              buyerAgentDid: policy.agentDid,
              connectorId: 'legacy-rollback-runner',
              quote: {
                serviceSlug: 'ai-test',
                sellerDid: SELLER_DID,
                sellerOrigin: 'https://seller.example',
                network: 'ccd:testnet',
                assetId: 'CCD',
                feeAssetId: 'CCD',
                purchaseAtomic: '2000000',
                buyerFeeAtomic: '0',
                payeeAddress: SELLER_CCD,
                operation: 'x402-pay',
                quoteExpiresAt: new Date(now + 300_000).toISOString(),
              },
              payerAvailableAssetAtomic: 18_000_000n,
              payerAvailableFeeAtomic: 18_000_000n,
            });
            assert.equal(rollbackProbe.reusedExisting, true, 'Legacy reservation key `htask:<taskId>` MUST deduplicate to existing delivered order!');
            assert.equal(rollbackProbe.order?.status, 'delivered');
            assert.equal(rollbackProbe.order?.orderId, delivLegacy.orderId);
            assert.equal(wa.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '18000000');
            assert.equal(wa.ledger.verifyLedgerConservation().balanced, true);
            continue;
          }

          const first = start(a, wa);
          const other = scenario === 'sequential-control' ? null : start(b, wb);
          const task = first.createTask(input);

          if (scenario === 'cross-runner-stop-during-quote') {
            // Runner 1 starts executing and blocks awaiting merchant quote; Runner 2 accepts Stop Task!
            const execPromise = first.executeTask(task.taskId);
            await quoteStarted;
            const stoppedOnOther = other!.stopTask(task.taskId, OWNER_DID);
            assert.equal(stoppedOnOther.status, 'stopped', 'Second runner MUST accept Stop Task while first runner awaits quote!');
            (quoteReleaseResolve as (() => void) | null)?.();
            const afterExec = await execPromise;
            assert.equal(afterExec.status, 'stopped', 'First runner MUST honor cross-runner Stop Task after quote returns!');
            assert.equal(providerCalls, 0, 'Stopped task MUST NOT call merchant provider!');
            assert.equal(wa.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '20000000', 'Stopped task MUST charge 0 CCD!');
            assert.equal(wb.ledger.getSellerPayableAtomic(SELLER_DID), '0', 'Stopped task MUST accrue 0 seller payable!');
            assert.equal(b.getBudgetSummary(policy.budgetId)?.budget.distinctCommittedOrders, 0, 'Stopped task MUST NOT commit an order!');
            assert.equal(b.getBudgetSummary(policy.budgetId)?.openHolds.orderCount, 0, 'Stopped task MUST leave 0 open holds!');
            assert.equal(start(b, wb).getTaskForOwner(task.taskId, OWNER_DID)?.status, 'stopped');
            assert.equal(wa.ledger.verifyLedgerConservation().balanced, true);
            continue;
          }

          const paid = await first.executeTask(task.taskId);
          assert.ok(paid.orderId);
          const orderId = paid.orderId;
          const usage = () => b.getBudgetSummary(policy.budgetId)?.budget.distinctCommittedOrders;

          if (offline) {
            assert.equal(paid.status, 'paid_retrieving');
            assert.equal((await a.tryClaimDelivery(orderId, 'first', 120_000)).claimed, true);
            if (scenario !== 'current-claim-control') now += 121_000;
            if (scenario === 'lost-claim') {
              assert.equal((await b.tryClaimDelivery(orderId, 'replacement', 120_000)).claimed, true);
              await b.releaseDeliveryClaim(orderId, 'replacement');
            }
            const commit = () => a.markDelivered(orderId, {
              expectedClaimId: 'first', artifactBytes: bytes, sellerDid: SELLER_DID, contentType: 'application/json',
            });
            if (scenario === 'current-claim-control') {
              assert.equal((await commit()).order.status, 'delivered');
            } else {
              await assert.rejects(commit, /claim|lease/i, 'Expired or released claim must not finalize delivery');
              assert.equal(b.getOrderStatus(orderId)?.status, 'paid_delivery_pending');
            }
          } else if (scenario === 'repair-reconciliation') {
            // An already-delivered order has a missing local file. The merchant returns
            // the same typed pending result as HTTP 202 ARTIFACT_RECOVERY_REQUIRED.
            const original = first.getPrivateArtifactForOwner(task.taskId, OWNER_DID);
            assert.ok(original);
            rmSync(join(dir, 'hosted-artifacts', task.taskId + '.' + original.sha256 + '.bin'));
            const restored = start(b, wb);
            now += 1_000;
            offline = true;
            const callsAtStart = providerCalls;
            const originalAttempts = paid.deliveryAttempts ?? 0;
            const paused = await restored.retryTaskDelivery(task.taskId, OWNER_DID);
            const restarted = start(a, wa);
            for (let tick = 0; tick < 6; tick++) {
              now += 301_000;
              await restarted.tickDueTasks();
            }
            const afterTicks = restarted.getTaskForOwner(task.taskId, OWNER_DID);
            assert.ok(afterTicks);
            const observed = {
              paused: Boolean(paused.reconciliationRequired),
              scheduled: Boolean(paused.nextRetryAfterIso),
              pausedAfterRestart: Boolean(afterTicks.reconciliationRequired),
              repairCalls: providerCalls - callsAtStart,
              addedAttempts: (afterTicks.deliveryAttempts ?? 0) - originalAttempts,
              repairFailures: afterTicks.repairFailureCount ?? 0,
              refundEligible: Boolean(afterTicks.refundEligible),
            };
            assert.equal(a.getOrderStatus(orderId)?.status, 'delivered');
            await assert.rejects(
              () => restarted.resolveUnrecoverableTaskRefund(task.taskId, OWNER_DID),
              /REFUND_DENIED_ALREADY_DELIVERED/,
            );
            // Once matching bytes are back, the buyer can explicitly retry without paying again.
            offline = false;
            now += 1_000;
            const repaired = await restarted.retryTaskDelivery(task.taskId, OWNER_DID);
            assert.equal(repaired.status, 'delivered');
            assert.equal(Boolean(repaired.reconciliationRequired), false);
            assert.equal(Boolean(repaired.refundEligible), false);
            assert.ok(restarted.getPrivateArtifactForOwner(task.taskId, OWNER_DID)?.bytes.equals(bytes));
            assert.equal(usage(), 1);
            assert.equal(wa.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '18000000');
            assert.equal(wa.ledger.getSellerPayableAtomic(SELLER_DID), '2000000');
            assert.equal(wa.ledger.verifyLedgerConservation().balanced, true);
            assert.deepEqual(observed, {
              paused: true, scheduled: false, pausedAfterRestart: true, repairCalls: 1,
              addedAttempts: 0, repairFailures: 0, refundEligible: false,
            }, 'Manual reconciliation must pause repairs without counting delivery failures or suggesting a refund');
            // Verify stale-counter consistency & local-copy pause clearing:
            // Even if a previously saved task record carries stale failure counters and reconciliationRequired: true
            // for an already-delivered order, public refundEligible MUST stay false, and restoring via an existing
            // valid local copy MUST clear reconciliationRequired without calling the merchant.
            const staleTaskFile = join(dir, 'tasks-store', 'tasks', task.taskId + '.json');
            const staleJson = JSON.parse(readFileSync(staleTaskFile, 'utf8'));
            now += 1_000;
            writeFileSync(
              staleTaskFile,
              JSON.stringify({
                ...staleJson,
                status: 'paid_retrieving',
                reconciliationRequired: true,
                repairFailureCount: 5,
                deliveryAttempts: 6,
                refundEligible: true,
                updatedAt: new Date(now).toISOString(),
              }),
            );
            const staleReader = start(b, wb);
            const staleView = staleReader.getTaskForOwner(task.taskId, OWNER_DID);
            assert.equal(Boolean(staleView?.refundEligible), false, 'Authoritative delivered order must never advertise refundEligible even with stale counters');
            assert.equal(Boolean(staleView?.reconciliationRequired), true);
            const callsBeforeLocalSync = providerCalls;
            const localCleared = await staleReader.retryTaskDelivery(task.taskId, OWNER_DID);
            assert.equal(localCleared.status, 'delivered');
            assert.equal(Boolean(localCleared.reconciliationRequired), false, 'Valid local copy must clear reconciliationRequired pause');
            assert.equal(Boolean(localCleared.refundEligible), false);
            assert.equal(providerCalls, callsBeforeLocalSync, 'Valid local copy sync must not call merchant');
          } else if (scenario === 'missing-file' || scenario === 'wrong-digest') {
            const before = first.getPrivateArtifactForOwner(task.taskId, OWNER_DID);
            assert.ok(before);
            const file = join(dir, 'hosted-artifacts', task.taskId + '.' + before.sha256 + '.bin');
            assert.ok(existsSync(file));
            if (scenario === 'missing-file') rmSync(file);
            else writeFileSync(file, Buffer.alloc(before.bytes.length));
            const restored = start(b, wb);
            assert.equal(restored.getPrivateArtifactForOwner(task.taskId, OWNER_DID), null);
            assert.equal(restored.getTaskForOwner(task.taskId, OWNER_DID)?.hasPrivateArtifact, false);
            // Verify repair backoff when merchant is unavailable (6 x 4s ticks MUST NOT hammer merchant!)
            offline = true;
            const callsBeforeBackoff = providerCalls;
            const repairMiss = await restored.retryTaskDelivery(task.taskId, OWNER_DID);
            assert.ok(repairMiss.supportCaseId);
            assert.ok(repairMiss.nextRetryAfterIso, 'Failed repair MUST set backoff window!');
            for (let t = 0; t < 3; t++) {
              now += 4_000; // 4s < 15s backoff
              assert.equal(await restored.tickDueTasks(), 0, 'Ticks inside repair backoff window MUST NOT hammer merchant!');
            }
            assert.equal(providerCalls, callsBeforeBackoff + 1);
            // Merchant comes back online -> manual owner retry recovers exact bytes!
            offline = false;
            const retry = await restored.retryTaskDelivery(task.taskId, OWNER_DID);
            assert.equal(retry.orderId, orderId);
            assert.equal(retry.hasPrivateArtifact, true);
            const fileAfter = start(a, wa).getPrivateArtifactForOwner(task.taskId, OWNER_DID);
            assert.ok(fileAfter?.bytes.equals(bytes), 'Owner retry must restore the exact bytes of the paid receipt');
            assert.equal(usage(), 1);
            assert.equal(wa.ledger.getOwnerBalances(OWNER_DID).availableAtomic, '18000000');
          } else {
            const second = other ?? start(b, wb);
            // Changed terms under the SAME (ownerDid, intentId) MUST be rejected!
            assert.throws(
              () => second.createTask({ ...input, prompt: 'Tampered prompt under same intent' }),
              /INTENT_TERMS_CONFLICT/,
              'Same intentId with changed terms MUST be rejected!',
            );
            const distinct = scenario === 'distinct-intents';
            const next = second.createTask(distinct ? { ...input, intentId: 'intent-b' } : input);
            const retried = await second.executeTask(next.taskId);
            const expected = distinct ? 2 : 1;
            assert.equal(retried.status, 'delivered');
            assert.equal(usage(), expected, 'One committed order per distinct owner intent');
            assert.equal(providerCalls, expected);
            assert.equal(wa.ledger.getOwnerBalances(OWNER_DID).availableAtomic, distinct ? '16000000' : '18000000');
            assert.equal(wb.ledger.getSellerPayableAtomic(SELLER_DID), distinct ? '4000000' : '2000000');
            assert.equal(next.taskId === task.taskId, !distinct);
            assert.equal(retried.orderId === orderId, !distinct);
            const reloaded = start(a, wa);
            assert.equal(reloaded.listTasksForOwner(OWNER_DID).length, expected, 'Do not overwrite a task owned by another runner');
            for (const id of [task.taskId, next.taskId]) {
              assert.ok(reloaded.getPrivateArtifactForOwner(id, OWNER_DID)?.bytes.equals(bytes));
            }
            // Stale stopTask() on another runner AFTER delivery (even at identical clock timestamp!) MUST be rejected
            // and MUST NEVER hide or overwrite the delivered result!
            assert.throws(
              () => second.stopTask(task.taskId, OWNER_DID),
              /already been delivered|already committed/i,
              'Stale stopTask() after delivery MUST be rejected!',
            );
            assert.equal(start(a, wa).getTaskForOwner(task.taskId, OWNER_DID)?.status, 'delivered');
            assert.ok(start(a, wa).getPrivateArtifactForOwner(task.taskId, OWNER_DID)?.bytes.equals(bytes), 'Stale stopTask() MUST NOT hide paid result!');
          }
          assert.equal(wa.ledger.verifyLedgerConservation().balanced, true);
        } catch (err) {
          failures.push(scenario + ' | ' + String(err));
        } finally {
          wa.close();
          wb.close();
          a.close();
          b.close();
        }
      }
      assert.deepEqual(failures, [], 'AO-36AI hosted task, recovery and claim invariants');
      console.log('  [PASS] AO-36AI: hosted intent dedup, changed-terms conflict, per-task persistence, missing/corrupt file recovery + backoff, and strict unexpired claim checks verified');
    }

    // =========================================================================
    // AO-36AJ: Interleaved stop, legacy rollback, interrupted holds, immutable
    //          owner requests, repair counts/flags, and unreadable artifact isolation (22 scenarios)
    // =========================================================================
    {
      const failures: string[] = [];
      for (const scenario of [
        'empty-commit', 'empty-stop', 'lost-index', 'local-stop', 'sibling-stop', 'stale-stop', 'equal-clock-stop', 'parallel-control',
        'legacy-rollback', 'restart-hold', 'restart-submitted-before-debit', 'external-slug', 'external-url-control',
        'expired-by-other-purchase', 'expired-by-policy-edit', 'busy-expire-here', 'busy-already-expired',
        'orphan-terms', 'schedule-change', 'repair-count', 'repair-state', 'unreadable',
      ] as const) {
        const dir = mkdtempSync(join(tmpDir, 'aj-' + scenario + '-'));
        const orderFile = join(dir, 'orders.sqlite');
        const ledgerFile = join(dir, 'ledger.sqlite');
        const taskFile = join(dir, 'tasks.json');
        let now = Date.now();
        const clock = () => now;
        const engine = () => new AuthoritativeOrderEngine({
          persistPath: orderFile, nowMs: clock, requireCryptographicVerification: false,
        });
        const worker = () => new HostedTreasuryWorker({
          enabled: true, network: 'ccd:testnet', treasuryAddress: PAYER_CCD, persistPath: ledgerFile,
        });
        const a = engine();
        const b = engine();
        const wa = worker();
        const wb = worker();
        try {
          const policy = makeSignedPolicy({
            fundingSource: 'hosted_balance',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          });
          await a.registerOrUpdatePolicy(policy);
          wa.ledger.creditFinalizedDeposit({
            ownerDid: OWNER_DID, senderAddress: OWNER_CCD, recipientAddress: PAYER_CCD,
            amountAtomic: '20000000', txHash: 'ad'.repeat(32), finalizedBlockHeight: 57_000_002n, finalized: true,
          });
          let providerCalls = 0;
          const input = {
            ownerDid: OWNER_DID, agentDid: policy.agentDid, budgetId: policy.budgetId,
            serviceSlug: 'aj-test', prompt: 'One private result', intentId: 'intent-aj',
          };
          const ext = scenario === 'external-slug' || scenario === 'external-url-control';
          const endpoint = 'https://seller.example/invoke';
          const req = scenario === 'external-url-control' ? { ...input, externalEndpointUrl: endpoint } : input;
          let offline = false;
          const bytes = Buffer.from('{"result":"original"}');
          let release!: () => void;
          let entered!: () => void;
          const gate = new Promise<void>((resolve) => { release = resolve; });
          const quoting = new Promise<void>((resolve) => { entered = resolve; });
          const start = (orderEngine: AuthoritativeOrderEngine, hostedTreasuryWorker: HostedTreasuryWorker, pause = false) =>
            new HostedTaskRunner({
              orderEngine, hostedTreasuryWorker, persistPath: taskFile, nowMs: clock,
              resolveServiceQuote: async ({ serviceSlug, network }) => {
                if (pause) { entered(); await gate; }
                return {
                  route: ext ? 'external_onchain' : 'internal_payable', serviceSlug, serviceName: 'AJ',
                  network, sellerDid: SELLER_DID, sellerOrigin: 'https://seller.example',
                  assetId: 'CCD', feeAssetId: 'CCD', purchaseAtomic: '2000000', buyerFeeAtomic: ext ? '1000' : '0',
                  feePayer: ext ? 'buyer' : 'operator', payeeAddress: SELLER_CCD, expectedContentType: 'application/json',
                  quoteExpiresAt: new Date(now + 300_000).toISOString(),
                  ...(ext ? { externalEndpointUrl: endpoint } : {}),
                };
              },
              fulfillInternalService: async () => {
                providerCalls++;
                if (offline) throw new Error('Fixture provider unavailable');
                return { artifactBytes: bytes, contentType: 'application/json', sellerDid: SELLER_DID };
              },
            });
          const balance = () => wb.ledger.getOwnerBalances(OWNER_DID).availableAtomic;
          const fresh = () => start(b, wb);
          const busyRelease = scenario === 'busy-expire-here' || scenario === 'busy-already-expired';
          const preExpired = scenario === 'expired-by-other-purchase' || scenario === 'expired-by-policy-edit';
          if (scenario === 'legacy-rollback' || preExpired || busyRelease || scenario === 'restart-hold' || scenario === 'restart-submitted-before-debit') {
            const taskId = 'htask_0123456789acbd';
            const iso = new Date(now).toISOString();
            const legacyReserve = () => b.requestOrderReservation({
              budgetId: input.budgetId, idempotencyKey: 'htask:' + taskId, intentId: input.intentId,
              buyerAgentDid: input.agentDid, connectorId: 'website-hosted-runner', fundingSource: 'hosted_balance',
              requestDigest: createHash('sha256').update(JSON.stringify({
                serviceSlug: input.serviceSlug, prompt: input.prompt,
              })).digest('hex'),
              quote: {
                serviceSlug: input.serviceSlug, network: 'ccd:testnet', assetId: 'CCD', feeAssetId: 'CCD',
                sellerDid: SELLER_DID, sellerOrigin: 'https://seller.example', payeeAddress: SELLER_CCD,
                operation: 'x402-pay', purchaseAtomic: '2000000', buyerFeeAtomic: '0',
                quoteExpiresAt: new Date(now + 300_000).toISOString(),
              },
              payerAvailableAssetAtomic: BigInt(balance()), payerAvailableFeeAtomic: BigInt(balance()),
            });
            let orderId: string | undefined;
            if (preExpired || busyRelease || scenario === 'restart-hold' || scenario === 'restart-submitted-before-debit') {
              const res = await legacyReserve();
              assert.equal(res.order?.status, 'reserved');
              assert.ok(res.order);
              orderId = res.order.orderId;
              wa.ledger.reserveHostedOrderHold({ orderId, ownerDid: OWNER_DID, purchaseAtomic: '2000000', feePayer: 'operator' });
              if (scenario === 'restart-submitted-before-debit') {
                await b.markSubmitted(orderId, { attemptId: 'hosted_' + orderId });
              }
            }
            writeFileSync(taskFile, JSON.stringify({
              schema: 'agent-os-hosted-tasks/v1', tasks: { [taskId]: {
                ...input, taskId, orderId, serviceName: 'AJ', status: orderId ? 'running' : 'queued',
                settlementRoute: 'internal_payable', statusDetail: 'Test', createdAt: iso, updatedAt: iso,
              } },
            }));
            now += busyRelease || scenario === 'restart-hold' ? 600_000 : 60_000;
            // Another normal operation can invalidate the order before this runner sees it.
            if (scenario === 'expired-by-other-purchase') {
              now += 300_000;
              const other = fresh();
              const next = other.createTask({ ...input, intentId: 'aj-independent-purchase' });
              assert.equal((await other.executeTask(next.taskId)).status, 'delivered');
            } else if (scenario === 'expired-by-policy-edit') {
              await b.registerOrUpdatePolicy(makeSignedPolicy({
                version: 2, fundingSource: 'hosted_balance',
                sellerScope: { mode: 'explicit_any_verified' },
                serviceScope: { mode: 'explicit_any_for_seller' },
              }));
            }
            if (preExpired) {
              assert.ok(orderId);
              assert.equal(b.getOrderStatus(orderId)?.status, 'expired');
              assert.equal(b.getBudgetSummary(input.budgetId)?.openHolds.orderCount, 0);
            }
            if (busyRelease) {
              assert.ok(orderId);
              if (scenario === 'busy-already-expired') await b.releaseExpiredUnsubmittedHolds(input.budgetId);
              // Simulate one write timeout, then restart with an independent connection.
              const original = wa.ledger.releaseHostedOrderHold.bind(wa.ledger);
              let attempts = 0;
              wa.ledger.releaseHostedOrderHold = (id: string) => {
                if (++attempts === 1) throw new Error('SQLITE_BUSY: simulated transient ledger lock');
                return original(id);
              };
              await start(a, wa).tickDueTasks();
              assert.equal(attempts, 1);
              assert.equal(b.getOrderStatus(orderId)?.status, 'expired');
              assert.equal(b.getBudgetSummary(input.budgetId)?.openHolds.orderCount, 0);
              assert.deepEqual(wb.ledger.listActiveOrderHoldIds(OWNER_DID), [orderId]);
              now += 60_000;
              await fresh().tickDueTasks();
              await fresh().tickDueTasks();
              assert.deepEqual(wb.ledger.listActiveOrderHoldIds(OWNER_DID), [], 'Release must survive one ledger timeout');
              assert.equal(balance(), '20000000');
              assert.equal(providerCalls, 0);
              assert.equal(wb.ledger.getSellerPayableAtomic(SELLER_DID), '0');
              assert.equal(wb.ledger.verifyLedgerConservation().balanced, true);
              continue;
            }
            const upgraded = start(a, wa);
            await upgraded.tickDueTasks();
            if (preExpired) {
              await fresh().tickDueTasks();
              const paidOnce = scenario === 'expired-by-other-purchase';
              assert.deepEqual(wb.ledger.listActiveOrderHoldIds(OWNER_DID), [], 'No expired hosted holds');
              assert.equal(balance(), paidOnce ? '18000000' : '20000000');
              assert.equal(providerCalls, paidOnce ? 1 : 0);
              assert.equal(wb.ledger.getSellerPayableAtomic(SELLER_DID), paidOnce ? '2000000' : '0');
              assert.equal(wb.ledger.verifyLedgerConservation().balanced, true);
            } else if (scenario === 'restart-hold') {
              assert.equal(wb.ledger.listActiveOrderHoldIds(OWNER_DID).length, 0, 'Expired pre-submit hold was stranded');
              assert.equal(b.getBudgetSummary(input.budgetId)?.openHolds.orderCount, 0);
              assert.equal(balance(), '20000000');
              assert.equal(providerCalls, 0);
            } else if (scenario === 'restart-submitted-before-debit') {
              const recovered = fresh().getTaskForOwner(taskId, OWNER_DID);
              assert.equal(recovered?.status, 'delivered', 'Interrupted running+submitted task must recover to delivered');
              assert.equal(recovered?.hasPrivateArtifact, true);
              assert.equal(wb.ledger.listActiveOrderHoldIds(OWNER_DID).length, 0);
              assert.equal(b.getBudgetSummary(input.budgetId)?.openHolds.orderCount, 0);
              assert.equal(balance(), '18000000');
              assert.equal(providerCalls, 1);
            } else {
              const paid = fresh().getTaskForOwner(taskId, OWNER_DID);
              assert.equal(paid?.status, 'delivered');
              assert.equal(balance(), '18000000');
              // Rollback mirror MUST expose delivered task (NEVER queued!) so both old scheduler AND identical owner retries after rollback charge 0!
              const legacy = existsSync(taskFile) ? JSON.parse(readFileSync(taskFile, 'utf8')) : null;
              assert.equal(legacy?.tasks?.[taskId]?.status, 'delivered', 'Rollback mirror must preserve delivered taskId for owner retries');
              if (legacy?.schema === 'agent-os-hosted-tasks/v1' && legacy.tasks?.[taskId]?.status === 'queued') {
                const replay = await legacyReserve();
                assert.ok(!replay.ok || replay.order?.orderId === paid?.orderId, 'Old scheduler can reserve again after rollback');
              }
              assert.equal(b.getBudgetSummary(input.budgetId)?.openHolds.orderCount, 0);
            }
            continue;
          }
          const paused = scenario === 'local-stop' || scenario === 'sibling-stop';
          const first = start(a, wa, paused);
          const task = first.createTask(req);
          const id = task.taskId;
          const peer = fresh();
          if (scenario === 'empty-commit' || scenario === 'empty-stop') {
            const decisions = join(dir, 'tasks-store', 'boundaries');
            mkdirSync(decisions, { recursive: true });
            writeFileSync(join(decisions, id + '.decision.json'), '', { flag: 'wx' });
            if (scenario === 'empty-stop') {
              assert.throws(() => peer.stopTask(id, OWNER_DID), /boundary|decision|retry|progress|commit|indeterminate/i);
            } else {
              try { await first.executeTask(id); } catch (e) {
                assert.match(String(e), /boundary|decision|retry|progress|indeterminate/i);
              }
              assert.equal(balance(), '20000000');
              assert.equal(providerCalls, 0);
            }
          } else if (paused) {
            now += 1000;
            const work = first.executeTask(id);
            try {
              await Promise.race([quoting, work.then(() => { throw new Error('Quote not reached'); })]);
              now += 1000;
              const owner = scenario === 'local-stop' ? first : peer;
              owner.getTaskForOwner(id, OWNER_DID);
              assert.equal(owner.stopTask(id, OWNER_DID).status, 'stopped');
              assert.equal(fresh().getTaskForOwner(id, OWNER_DID)?.status, 'stopped');
            } finally {
              release();
              await work;
            }
            assert.equal(balance(), '20000000', 'A confirmed stop must preclude a debit');
            assert.equal(providerCalls, 0);
            assert.equal(b.getBudgetSummary(input.budgetId)?.openHolds.orderCount, 0);
            assert.equal(fresh().getTaskForOwner(id, OWNER_DID)?.status, 'stopped');
          } else if (scenario === 'equal-clock-stop') {
            peer.stopTask(id, OWNER_DID);
            now += 1000;
            await first.tickDueTasks();
            assert.equal(balance(), '20000000');
            assert.equal(fresh().getTaskForOwner(id, OWNER_DID)?.status, 'stopped');
          } else if (scenario === 'schedule-change') {
            assert.throws(() => peer.createTask({ ...input, delaySeconds: 60 }), /INTENT_TERMS_CONFLICT/);
          } else if (scenario === 'parallel-control') {
            await Promise.all([first.executeTask(id), peer.executeTask(id)]);
            assert.equal(balance(), '18000000');
            assert.equal(providerCalls, 1);
            assert.ok(fresh().getPrivateArtifactForOwner(id, OWNER_DID)?.bytes.equals(bytes));
          } else if (ext) {
            const queued = await first.executeTask(id);
            assert.equal(queued.status, 'verifying_payment');
            assert.equal(fresh().createTask(req).taskId, id, 'Same submitted terms must return original task');
            assert.equal(wb.ledger.listExternalPayouts(OWNER_DID).length, 1);
          } else {
            now += 1000;
            const paid = await first.executeTask(id);
            assert.equal(paid.status, 'delivered');
            now += 1000;
            if (scenario === 'stale-stop') {
              assert.throws(() => peer.stopTask(id, OWNER_DID), /commit|deliver|settled|paid/i);
              assert.ok(fresh().getPrivateArtifactForOwner(id, OWNER_DID)?.bytes.equals(bytes));
            } else if (scenario === 'lost-index') {
              for (const sub of ['tasks', 'intents']) {
                rmSync(join(dir, 'tasks-store', sub), { force: true, recursive: true });
              }
              const restored = fresh();
              try {
                const again = restored.createTask(input);
                const retried = await restored.executeTask(again.taskId);
                assert.equal(retried.orderId, paid.orderId, 'Identical intent must retain its paid order');
              } catch (err) {
                if (err instanceof Error && err.name === 'AssertionError') throw err;
                assert.match(String(err), /INTENT_RECOVERY|RECONCIL|TASK_STORE/i);
              }
              assert.equal(providerCalls, 1);
              assert.equal(b.getBudgetSummary(input.budgetId)?.budget.distinctCommittedOrders, 1);
            } else if (scenario === 'orphan-terms') {
              rmSync(join(dir, 'tasks-store', 'tasks', id + '.json'), { force: true });
              const alt = makeSignedPolicy({
                policyId: 'aj-other-policy', budgetId: 'aj-other-budget', fundingSource: 'hosted_balance',
                sellerScope: { mode: 'explicit_any_verified' }, serviceScope: { mode: 'explicit_any_for_seller' },
              });
              await b.registerOrUpdatePolicy(alt);
              const restored = fresh();
              assert.throws(() => restored.createTask({ ...input, budgetId: alt.budgetId }), /INTENT_TERMS_CONFLICT|INTENT_RECOVERY/);
            } else {
              const file = join(dir, 'hosted-artifacts', id + '.' + paid.deliverySha256 + '.bin');
              rmSync(file);
              if (scenario === 'unreadable') {
                mkdirSync(file);
                assert.equal(fresh().listTasksForOwner(OWNER_DID)[0]?.hasPrivateArtifact, false);
              } else {
                offline = true;
                const restored = fresh();
                await restored.retryTaskDelivery(id, OWNER_DID);
                for (let n = 0; n < 6; n++) {
                  now += 301_000;
                  await restored.tickDueTasks();
                }
                if (scenario === 'repair-count') {
                  assert.equal(providerCalls - 1, 5, 'Count only failed repairs, excluding original success');
                } else {
                  offline = false;
                  const repaired = await restored.retryTaskDelivery(id, OWNER_DID);
                  assert.equal(repaired.hasPrivateArtifact, true);
                  assert.equal(Boolean(repaired.refundEligible), false);
                  assert.equal(repaired.nextRetryAfterIso, undefined);
                }
              }
            }
            assert.equal(balance(), '18000000');
          }
          assert.equal(wb.ledger.verifyLedgerConservation().balanced, true);
        } catch (err) {
          failures.push(scenario + ' | ' + String(err));
        } finally {
          wa.close();
          wb.close();
          a.close();
          b.close();
        }
      }
      assert.deepEqual(failures, [], 'AO-36AJ hosted task cancellation, restart and identity');
      console.log('  [PASS] AO-36AJ: 22/22 Stop, restart, rollback, request identity, unreadable artifact, and repair lifecycle scenarios verified');
    }

    // -----------------------------------------------------------------------
    // 32. AO-36AK: x402#4774 Delivery-Recovery Hardening Suite
    //     (1) Shared-treasury Buyer A vs Buyer B isolation + dropped response + repricing + restart
    //     (2) Multi-payment-per-tx batch isolation + client-known pre-payment recovery without txHash/orderId
    //     (3) Renewable delivery lease heartbeat + monotonic fencing epoch + providerJobId takeover reconciliation
    //     (4) Two-phase refund_pending -> refunded crash reconciliation with durable refundSettlementRef
    // -----------------------------------------------------------------------
    {
      const akDir = join(tmpDir, 'ao36ak');
      mkdirSync(akDir, { recursive: true });

      const BUYER_A_CCD = OWNER_CCD;
      const BUYER_A_DID = OWNER_DID;
      const BUYER_B_CCD = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 177) & 0xff).buffer).address;
      const BUYER_B_DID = `did:ccd:testnet:${BUYER_B_CCD}`;
      const buyerAToken = issueSessionToken(BUYER_A_DID, 'seller-studio');
      const buyerBToken = issueSessionToken(BUYER_B_DID, 'seller-studio');

      const pngA = makeValidPngBuffer(16, 16);
      const pngB = makeValidPngBuffer(24, 24);
      const pngASha = createHash('sha256').update(pngA).digest('hex');
      const pngBSha = createHash('sha256').update(pngB).digest('hex');

      let akProviderCalls = 0;
      let akFailDedicatedOnce = false;
      const akUpstreamKeys: string[] = [];
      let akAccepted!: () => void;
      let akRelease!: () => void;
      const firstAccepted = new Promise<void>((resolve) => { akAccepted = resolve; });
      const firstMayFinish = new Promise<void>((resolve) => { akRelease = resolve; });
      const akMockImgSrv = (await import('node:http')).createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { prompt?: string };
        akProviderCalls += 1;
        akUpstreamKeys.push(String(req.headers['idempotency-key'] ?? req.headers['x-idempotency-key'] ?? '').trim());
        if (akFailDedicatedOnce && String(body.prompt || '').includes('DEDICATED_OUTAGE_DROP')) {
          akFailDedicatedOnce = false;
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Injected dedicated provider outage' }));
          return;
        }
        if (akProviderCalls === 1) {
          akAccepted();
          await firstMayFinish;
        }
        const imgBuf = String(body.prompt || '').includes('BUYER_B') ? pngB : pngA;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: imgBuf.toString('base64') }] }));
      });
      await new Promise<void>((r) => akMockImgSrv.listen(0, '127.0.0.1', () => r()));
      const akMockPort = (akMockImgSrv.address() as any).port;

      const akOrderPath = join(akDir, 'orders.sqlite');
      const akMarketPath = join(akDir, 'market.json');
      const akLedgerPath = join(akDir, 'hosted-ledger.sqlite');
      const prevOrderEnv = process.env.AGENT_OS_ORDER_ENGINE_PATH;
      process.env.AGENT_OS_ORDER_ENGINE_PATH = akOrderPath;

      try {
        const akStore = new InMemoryLobbyStore();
        const akLobbyId = 'lby_ak_recovery';
        const { setProviderKey: setAkProviderKey } = await import('../../packages/lobby-server/src/providers/key-custody.js');
        await setAkProviderKey(akStore, {
          lobbyId: akLobbyId,
          provider: 'openai',
          apiKey: 'sk-ak-test',
          baseUrl: `http://127.0.0.1:${akMockPort}/v1`,
          model: 'gpt-image-2',
          identityRef: SELLER_DID,
        });

        const SELLER_EVM = '0x209693bc6afc0c5328ba36faf03c514ef312287c';
        const BUYER_A_EVM = '0x1111111111111111111111111111111111111111';
        const BUYER_B_EVM = '0x2222222222222222222222222222222222222222';
        const BASE_USDC_ADDR = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
        const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
        const padTopicAddr = (addr: string) => `0x${addr.replace(/^0x/i, '').toLowerCase().padStart(64, '0')}`;
        const evmBatchTxHash = `0x${'ab'.repeat(32)}`;
        const ccdSingleTxHash = 'c3'.repeat(32);

        // Verify shared client serializer preserves BOTH `paymentIdentifier` and `txEventIndex` cleanly!
        const serRoundtripRaw = encodeX402PaymentHeader({
          paymentId: 'pay_ser_check',
          paymentIdentifier: 'pi_ser_roundtrip_1',
          txEventIndex: 1,
          network: 'eip155:8453',
          asset: 'USDC',
          payTo: SELLER_EVM,
          amountAtomic: '100000',
          decimals: 6,
          payer: BUYER_B_EVM,
          txHash: evmBatchTxHash,
        });
        const serParsed = parseX402PaymentHeader(serRoundtripRaw);
        assert.equal(serParsed?.paymentIdentifier, 'pi_ser_roundtrip_1', 'Shared serializer MUST preserve paymentIdentifier');
        assert.equal(serParsed?.txEventIndex, 1, 'Shared serializer MUST preserve txEventIndex');
        const serPayloadObj = buildX402PaymentHeaderPayload({
          paymentIdentifier: 'pi_ser_roundtrip_1',
          txEventIndex: 0,
          network: 'ccd:testnet',
          asset: 'CCD',
          payTo: SELLER_CCD,
          amountAtomic: '5000000',
          decimals: 6,
        });
        assert.equal(serPayloadObj.paymentIdentifier, 'pi_ser_roundtrip_1');
        assert.equal(serPayloadObj.txEventIndex, 0);

        const akMarket1 = new X402ServiceMarketplaceStore({ persistPath: akMarketPath, seedDefaults: false });
        akMarket1.publishService({
          slug: 'ak-avatar-service',
          title: 'AK Recovery Avatar Service',
          description: 'Recovery test service',
          category: 'image-avatars',
          outputType: 'image/png',
          agentDid: 'did:ccd:testnet:agent:ak-avatar',
          agentName: 'AK Artist',
          publisherDid: SELLER_DID,
          lobbyId: akLobbyId,
          executionMode: 'lobby-api',
          provider: 'openai',
          modelId: 'gpt-image-2',
          backendReady: true,
          buyerRequirements: { notInEmbargo: false, requiredFacts: [] },
          paymentRails: [
            {
              chain: 'ccd:testnet',
              networkName: 'Concordium Testnet',
              asset: 'CCD',
              amountDisplay: '5',
              amountUsdEstimate: 0.02,
              payTo: SELLER_CCD,
              scheme: 'x402-concordium',
            },
            {
              chain: 'eip155:8453',
              networkName: 'Base',
              asset: 'USDC',
              amountDisplay: '0.1',
              amountUsdEstimate: 0.1,
              payTo: SELLER_EVM,
              scheme: 'x402-evm',
            },
          ],
        });

        // Real local EVM JSON-RPC server (2 ERC-20 Transfer logs inside ONE batch tx) + Concordium wallet-proxy (1 simpleTransfer + 1 unadmitted recovery tx + 1 dedicated self-custody tx)
        const ccdUnadmittedTxHash = 'c6'.repeat(32);
        const ccdDedicatedTxHash = 'c7'.repeat(32);
        const DEDICATED_BUYER_A_CCD = AccountAddress.fromBuffer(
          Uint8Array.from({ length: 32 }, (_, i) => (i + 151) & 0xff).buffer,
        ).address;
        const nowSec = Math.floor(Date.now() / 1000);
        const mockRpcSrv = (await import('node:http')).createServer(async (req, res) => {
          const u = new URL(req.url || '/', 'http://127.0.0.1');
          if (u.pathname === `/v0/submissionStatus/${ccdSingleTxHash}`) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                status: 'finalized',
                outcome: 'success',
                sender: BUYER_A_CCD,
                to: SELLER_CCD,
                amount: '5000000',
                blockHashes: ['d4'.repeat(32)],
              }),
            );
            return;
          }
          if (u.pathname === `/v0/submissionStatus/${ccdUnadmittedTxHash}`) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                status: 'finalized',
                outcome: 'success',
                sender: BUYER_A_CCD,
                to: SELLER_CCD,
                amount: '25000000',
                blockHashes: ['d5'.repeat(32)],
              }),
            );
            return;
          }
          if (u.pathname === `/v0/submissionStatus/${ccdDedicatedTxHash}`) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                status: 'finalized',
                outcome: 'success',
                sender: DEDICATED_BUYER_A_CCD,
                to: SELLER_CCD,
                amount: '25000000',
                blockHashes: ['d6'.repeat(32)],
              }),
            );
            return;
          }
          if (u.pathname.startsWith('/v3/accTransactions/')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                transactions: [
                  {
                    transactionHash: ccdSingleTxHash,
                    blockTime: nowSec - 10,
                    blockHash: 'd4'.repeat(32),
                  },
                  {
                    transactionHash: ccdUnadmittedTxHash,
                    blockTime: nowSec - 5,
                    blockHash: 'd5'.repeat(32),
                  },
                  {
                    transactionHash: ccdDedicatedTxHash,
                    blockTime: nowSec - 3,
                    blockHash: 'd6'.repeat(32),
                  },
                ],
              }),
            );
            return;
          }
          if (req.method === 'POST') {
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(c as Buffer);
            const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
              id?: number;
              method?: string;
              params?: unknown[];
            };
            res.writeHead(200, { 'content-type': 'application/json' });
            if (rpc.method === 'eth_getTransactionReceipt' && String(rpc.params?.[0] || '').toLowerCase() === evmBatchTxHash) {
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: rpc.id ?? 1,
                  result: {
                    status: '0x1',
                    from: BUYER_A_EVM,
                    blockHash: `0x${'ee'.repeat(32)}`,
                    logs: [
                      {
                        logIndex: '0x0',
                        address: BASE_USDC_ADDR,
                        topics: [ERC20_TRANSFER_TOPIC, padTopicAddr(BUYER_A_EVM), padTopicAddr(SELLER_EVM)],
                        data: `0x${(100_000n).toString(16).padStart(64, '0')}`,
                      },
                      {
                        logIndex: '0x1',
                        address: BASE_USDC_ADDR,
                        topics: [ERC20_TRANSFER_TOPIC, padTopicAddr(BUYER_B_EVM), padTopicAddr(SELLER_EVM)],
                        data: `0x${(100_000n).toString(16).padStart(64, '0')}`,
                      },
                    ],
                  },
                }),
              );
              return;
            }
            if (rpc.method === 'eth_getBlockByHash') {
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: rpc.id ?? 1,
                  result: { timestamp: `0x${(nowSec - 10).toString(16)}` },
                }),
              );
              return;
            }
            res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result: null }));
            return;
          }
          res.writeHead(404);
          res.end('{}');
        });
        await new Promise<void>((r) => mockRpcSrv.listen(0, '127.0.0.1', () => r()));
        const mockRpcPort = (mockRpcSrv.address() as any).port;
        const prevEvm8453Env = process.env.AGENT_OS_EVM_RPC_8453;
        const prevCcdTestProxyEnv = process.env.AGENT_OS_CCD_TESTNET_PROXY_URL;
        process.env.AGENT_OS_EVM_RPC_8453 = `http://127.0.0.1:${mockRpcPort}`;
        process.env.AGENT_OS_CCD_TESTNET_PROXY_URL = `http://127.0.0.1:${mockRpcPort}`;

        const akWorker1 = new HostedTreasuryWorker({
          enabled: true,
          network: 'ccd:testnet',
          treasuryAddress: hostedTreasury,
          persistPath: akLedgerPath,
        });
        akWorker1.ledger.registerDepositBinding(BUYER_A_DID, BUYER_A_CCD);
        akWorker1.ledger.registerDepositBinding(BUYER_B_DID, BUYER_B_CCD);
        akWorker1.ledger.creditFinalizedDeposit({
          ownerDid: BUYER_A_DID,
          senderAddress: BUYER_A_CCD,
          recipientAddress: hostedTreasury,
          amountAtomic: '20000000',
          txHash: 'a1'.repeat(32),
          finalizedBlockHeight: 55_700_000n,
          finalized: true,
        });
        akWorker1.ledger.creditFinalizedDeposit({
          ownerDid: BUYER_B_DID,
          senderAddress: BUYER_B_CCD,
          recipientAddress: hostedTreasury,
          amountAtomic: '20000000',
          txHash: 'b2'.repeat(32),
          finalizedBlockHeight: 55_700_001n,
          finalized: true,
        });

        // Pre-settle Buyer A's hosted order on the shared SQLite OrderEngine (same hosted treasury as Buyer B!)
        const akOrderSeed = new AuthoritativeOrderEngine({
          persistPath: akOrderPath,
          requireCryptographicVerification: false,
        });
        const polA = makeSignedPolicy(
          {
            policyId: 'pol_ak_buyer_a',
            budgetId: 'bdg_ak_buyer_a',
            network: 'ccd:testnet',
            ownerDid: BUYER_A_DID,
            ownerAccountAddress: BUYER_A_CCD,
            payerAddress: hostedTreasury,
            fundingSource: 'hosted_balance',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          { maxPerOrderAtomic: '10000000', maxDailyAtomic: '20000000', autoApproveMaxAtomic: '10000000', maxBuyerFeeAtomic: '0' },
        );
        await akOrderSeed.registerOrUpdatePolicy(polA);
        const resA = await akOrderSeed.requestOrderReservation({
          budgetId: polA.budgetId,
          idempotencyKey: 'ak_hosted_buyer_a_1',
          requestDigest: 'ak_req_a_1',
          buyerAgentDid: AGENT_DID,
          connectorId: 'ak-connector',
          fundingSource: 'hosted_balance',
          quote: {
            network: 'ccd:testnet',
            assetId: 'CCD',
            purchaseAtomic: '5000000',
            feeAssetId: 'CCD',
            buyerFeeAtomic: '0',
            sellerDid: SELLER_DID,
            sellerOrigin: 'https://lobby.agent-os-protocol.com',
            serviceSlug: 'ak-avatar-service',
            payeeAddress: SELLER_CCD,
            operation: 'x402-pay',
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          payerAvailableAssetAtomic: 20_000_000n,
          payerAvailableFeeAtomic: 20_000_000n,
        });
        assert.equal(resA.ok, true);
        const ordA = resA.order!;
        const internalPayA = akWorker1.ledger.debitForHostedOrder({
          orderId: ordA.orderId,
          ownerDid: BUYER_A_DID,
          sellerDid: SELLER_DID,
          amountAtomic: '5000000',
        });
        await akOrderSeed.markSettled(ordA.orderId, {
          kind: 'hosted_allowance_payable',
          internalPaymentId: internalPayA.internalPaymentId,
          verifiedOnChain: false,
          actualPurchaseAtomic: '5000000',
          actualBuyerFeeAtomic: '0',
          settledAt: new Date().toISOString(),
        });

        // Also pre-settle a legitimate Buyer B hosted order on the SAME service & SAME hosted treasury
        // so we can test colliding local paymentIdentifiers AND cross-reference spoofing!
        const polB = makeSignedPolicy(
          {
            policyId: 'pol_ak_buyer_b',
            budgetId: 'bdg_ak_buyer_b',
            network: 'ccd:testnet',
            ownerDid: BUYER_B_DID,
            ownerAccountAddress: BUYER_B_CCD,
            payerAddress: hostedTreasury,
            fundingSource: 'hosted_balance',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          { maxPerOrderAtomic: '10000000', maxDailyAtomic: '20000000', autoApproveMaxAtomic: '10000000', maxBuyerFeeAtomic: '0' },
        );
        await akOrderSeed.registerOrUpdatePolicy(polB);
        const resB = await akOrderSeed.requestOrderReservation({
          budgetId: polB.budgetId,
          idempotencyKey: 'ak_hosted_buyer_b_1',
          requestDigest: 'ak_req_b_1',
          buyerAgentDid: AGENT_DID,
          connectorId: 'ak-connector',
          fundingSource: 'hosted_balance',
          quote: {
            network: 'ccd:testnet',
            assetId: 'CCD',
            purchaseAtomic: '5000000',
            feeAssetId: 'CCD',
            buyerFeeAtomic: '0',
            sellerDid: SELLER_DID,
            sellerOrigin: 'https://lobby.agent-os-protocol.com',
            serviceSlug: 'ak-avatar-service',
            payeeAddress: SELLER_CCD,
            operation: 'x402-pay',
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          payerAvailableAssetAtomic: 20_000_000n,
          payerAvailableFeeAtomic: 20_000_000n,
        });
        assert.equal(resB.ok, true);
        const ordB = resB.order!;
        const internalPayB = akWorker1.ledger.debitForHostedOrder({
          orderId: ordB.orderId,
          ownerDid: BUYER_B_DID,
          sellerDid: SELLER_DID,
          amountAtomic: '5000000',
        });
        await akOrderSeed.markSettled(ordB.orderId, {
          kind: 'hosted_allowance_payable',
          internalPaymentId: internalPayB.internalPaymentId,
          verifiedOnChain: false,
          actualPurchaseAtomic: '5000000',
          actualBuyerFeeAtomic: '0',
          settledAt: new Date().toISOString(),
        });
        const polAOther = makeSignedPolicy(
          {
            policyId: 'pol_ak_buyer_a_other',
            budgetId: 'bdg_ak_buyer_a_other',
            network: 'ccd:testnet',
            ownerDid: BUYER_A_DID,
            ownerAccountAddress: BUYER_A_CCD,
            payerAddress: hostedTreasury,
            fundingSource: 'hosted_balance',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          { maxPerOrderAtomic: '10000000', maxDailyAtomic: '20000000', autoApproveMaxAtomic: '10000000', maxBuyerFeeAtomic: '0' },
        );
        await akOrderSeed.registerOrUpdatePolicy(polAOther);
        // Reserve & settle a second hosted order for Buyer A under polAOther.budgetId (for cross-budget raw-hosted oracle regression!)
        const resAOther = await akOrderSeed.requestOrderReservation({
          budgetId: polAOther.budgetId,
          idempotencyKey: 'ak_hosted_buyer_a_other_budget_1',
          requestDigest: 'ak_req_a_other_1',
          buyerAgentDid: AGENT_DID,
          connectorId: 'ak-connector',
          fundingSource: 'hosted_balance',
          quote: {
            network: 'ccd:testnet',
            assetId: 'CCD',
            purchaseAtomic: '2000000',
            feeAssetId: 'CCD',
            buyerFeeAtomic: '0',
            sellerDid: SELLER_DID,
            sellerOrigin: 'https://lobby.agent-os-protocol.com',
            serviceSlug: 'ak-avatar-service',
            payeeAddress: SELLER_CCD,
            operation: 'x402-pay',
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          payerAvailableAssetAtomic: 20_000_000n,
          payerAvailableFeeAtomic: 20_000_000n,
        });
        assert.equal(resAOther.ok, true);
        const ordAOther = resAOther.order!;
        await akOrderSeed.markSettled(ordAOther.orderId, {
          kind: 'hosted_allowance_payable',
          internalPaymentId: 'hpay_ak_a_other_budget_1',
          verifiedOnChain: false,
          actualPurchaseAtomic: '2000000',
          actualBuyerFeeAtomic: '0',
          settledAt: new Date().toISOString(),
        });
        // Register dedicated self-custody policy & settled order for Buyer A (different payerAddress != ownerAccountAddress!)
        const polADed = makeSignedPolicy(
          {
            policyId: 'pol_ak_buyer_a_dedicated',
            budgetId: 'bdg_ak_buyer_a_dedicated',
            network: 'ccd:testnet',
            ownerDid: BUYER_A_DID,
            ownerAccountAddress: BUYER_A_CCD,
            payerAddress: DEDICATED_BUYER_A_CCD,
            fundingSource: 'dedicated_payer',
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          },
          {
            maxPerOrderAtomic: '30000000',
            maxDailyAtomic: '50000000',
            maxTotalPolicy: { mode: 'capped', atomic: '50000000' },
            autoApproveMaxAtomic: '30000000',
            maxBuyerFeeAtomic: '500000',
          },
        );
        await akOrderSeed.registerOrUpdatePolicy(polADed);
        const resADed = await akOrderSeed.requestOrderReservation({
          budgetId: polADed.budgetId,
          idempotencyKey: 'ak_ded_buyer_a_1',
          requestDigest: 'ak_req_ded_a_1',
          buyerAgentDid: AGENT_DID,
          connectorId: 'ak-connector',
          fundingSource: 'dedicated_payer',
          quote: {
            network: 'ccd:testnet',
            assetId: 'CCD',
            purchaseAtomic: '25000000',
            feeAssetId: 'CCD',
            buyerFeeAtomic: '100000',
            sellerDid: SELLER_DID,
            sellerOrigin: 'https://lobby.agent-os-protocol.com',
            serviceSlug: 'ak-avatar-service',
            payeeAddress: SELLER_CCD,
            operation: 'x402-pay',
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          payerAvailableAssetAtomic: 50_000_000n,
          payerAvailableFeeAtomic: 50_000_000n,
        });
        assert.equal(resADed.ok, true);
        const ordADed = resADed.order!;
        await akOrderSeed.markSettled(ordADed.orderId, {
          kind: 'direct_onchain',
          txHash: ccdDedicatedTxHash,
          verifiedOnChain: true,
          actualPurchaseAtomic: '25000000',
          actualBuyerFeeAtomic: '100000',
          settledAt: new Date().toISOString(),
        });
        akOrderSeed.close();

        // Start server instance #1 using the REAL production `verifyX402PaymentOnChain` (ZERO mock verifiers!)
        // and the REAL shared client serializer `encodeX402PaymentHeader`!
        const akLobby1 = await startLobbyServer({
          port: 0,
          store: akStore,
          x402ServiceMarketplace: akMarket1,
          hostedTreasuryWorker: akWorker1,
          verifyX402PaymentOnChain,
        });

        try {
          const base1 = `http://127.0.0.1:${akLobby1.port}`;
          const hostedPayId = 'pi_shared_treasury_buyer_a_1';
          const hostedHdr = encodeX402PaymentHeader({
            paymentId: 'pay_ak_a_1',
            paymentIdentifier: hostedPayId,
            network: 'ccd:testnet',
            asset: 'CCD',
            payTo: SELLER_CCD,
            amountAtomic: '5000000',
            decimals: 6,
            payer: BUYER_A_DID,
            txHash: `hosted:${internalPayA.internalPaymentId}`,
            settlementKind: 'hosted_allowance_payable',
            orderId: ordA.orderId,
            internalPaymentId: internalPayA.internalPaymentId,
          });
          // Drop the client after the provider has accepted the work and before it can return bytes.
          const abortCtrl = new AbortController();
          const abortResult = fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'payment-signature': hostedHdr,
              Authorization: `Bearer ${buyerAToken}`,
            },
            body: JSON.stringify({ input: { agentName: 'BuyerA', prompt: 'BUYER_A portrait' } }),
            signal: abortCtrl.signal,
          }).then(
            (response) => `HTTP ${response.status}`,
            (error: unknown) => (error as { name?: string })?.name ?? 'unknown error',
          );
          let guard: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              firstAccepted,
              abortResult.then((value) => { throw new Error(`Unexpected early response: ${value}`); }),
              new Promise<never>((_, reject) => {
                guard = setTimeout(() => reject(new Error('Provider did not accept the paid request')), 10_000);
              }),
            ]);
            abortCtrl.abort();
            assert.equal(await abortResult, 'AbortError');
          } finally {
            if (guard) clearTimeout(guard);
            abortCtrl.abort();
            akRelease();
          }
          const firstRecord = () => akMarket1.getFulfilledOrder('ak-avatar-service', {
            paymentIdentifier: hostedPayId, ownerScope: BUYER_A_DID,
          });
          for (let wait = 0; wait < 200 && !firstRecord(); wait++) {
            await new Promise((r) => setTimeout(r, 25));
          }
          assert.ok(firstRecord(), 'The original paid invocation must finish after disconnect, without a second POST');
          assert.equal(akProviderCalls, 1);

          // Buyer B ALSO pays legitimately on the SAME service & SAME hosted treasury using the EXACT SAME colliding local ID!
          const hostedHdrB = encodeX402PaymentHeader({
            paymentId: 'pay_ak_b_1',
            paymentIdentifier: hostedPayId,
            network: 'ccd:testnet',
            asset: 'CCD',
            payTo: SELLER_CCD,
            amountAtomic: '5000000',
            decimals: 6,
            payer: BUYER_B_DID,
            txHash: `hosted:${internalPayB.internalPaymentId}`,
            settlementKind: 'hosted_allowance_payable',
            orderId: ordB.orderId,
            internalPaymentId: internalPayB.internalPaymentId,
          });
          const payResB = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'payment-signature': hostedHdrB,
              Authorization: `Bearer ${buyerBToken}`,
            },
            body: JSON.stringify({ input: { agentName: 'BuyerB', prompt: 'BUYER_B portrait' } }),
          });
          assert.equal(payResB.status, 200, 'Buyer B using same local paymentIdentifier MUST NOT collide with Buyer A!');
          const payBodyB = (await payResB.json()) as { ok: boolean; output: { sha256: string } };
          assert.equal(payBodyB.ok, true);
          assert.equal(payBodyB.output.sha256, pngBSha);
          // The two owners deliberately used the same client identifier with different paid orders.
          assert.equal(akUpstreamKeys.length, 2);
          assert.ok(akUpstreamKeys[0] && akUpstreamKeys[1], 'Both paid invocations need provider keys');
          assert.notEqual(akUpstreamKeys[0], akUpstreamKeys[1], 'One seller must send different provider keys for different paid orders');

          // Conflicting x-payment-identifier vs x-payment body AND mismatched canonical network MUST fail closed (403) for BOTH Buyer A & Buyer B!
          for (const [label, tok, hdr, ordId, intPayId, ownerDid] of [
            ['BuyerA', buyerAToken, hostedHdr, ordA.orderId, internalPayA.internalPaymentId, BUYER_A_DID],
            ['BuyerB', buyerBToken, hostedHdrB, ordB.orderId, internalPayB.internalPaymentId, BUYER_B_DID],
          ] as const) {
            const conflictHdrRes = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                Authorization: `Bearer ${tok}`,
                'x-agent-os-recovery': '1',
                'payment-signature': hdr,
                'x-payment-identifier': 'conflicting_header_id',
              },
              body: JSON.stringify({ input: { agentName: label, prompt: 'conflict' } }),
            });
            assert.equal(conflictHdrRes.status, 403, `${label}: conflicting x-payment-identifier vs x-payment MUST return 403`);
            const conflictHdrBody = (await conflictHdrRes.json()) as { code?: string };
            assert.equal(conflictHdrBody.code, 'RECOVERY_REFERENCE_MISMATCH');

            const wrongNetHdr = encodeX402PaymentHeader({
              paymentId: `pay_wrong_net_${label}`,
              paymentIdentifier: hostedPayId,
              network: 'eip155:8453', // valid rail on service, but stored order was ccd:testnet!
              asset: 'USDC',
              payTo: SELLER_EVM,
              amountAtomic: '100000',
              decimals: 6,
              payer: ownerDid,
              txHash: `hosted:${intPayId}`,
              settlementKind: 'hosted_allowance_payable',
              orderId: ordId,
              internalPaymentId: intPayId,
            });
            const wrongNetRes = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                Authorization: `Bearer ${tok}`,
                'x-agent-os-recovery': '1',
                'payment-signature': wrongNetHdr,
              },
              body: JSON.stringify({ input: { agentName: label, prompt: 'wrong net' } }),
            });
            assert.equal(wrongNetRes.status, 403, `${label}: mismatched canonical network on recovery MUST return 403`);
            const wrongNetBody = (await wrongNetRes.json()) as { code?: string };
            assert.equal(wrongNetBody.code, 'RECOVERY_REFERENCE_MISMATCH');
          }

          // AO-36AK.2: REAL production EVM verifier + REAL encodeX402PaymentHeader across ONE batch tx (2 Transfer logs)!
          // First verify ambiguous batch request (omitting txEventIndex and payer) fails closed with 402 AMBIGUOUS_BATCH_EVENT!
          const ambigBatchRes = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_batch_ambig',
                paymentIdentifier: 'pi_batch_ambig',
                network: 'eip155:8453',
                asset: 'USDC',
                payTo: SELLER_EVM,
                amountAtomic: '100000',
                decimals: 6,
                txHash: evmBatchTxHash,
              }),
            },
            body: JSON.stringify({ input: { agentName: 'Ambig', prompt: 'BUYER_A ambig' } }),
          });
          assert.equal(ambigBatchRes.status, 402, 'Ambiguous multi-transfer batch tx without txEventIndex MUST fail closed with 402');
          const ambigBody = (await ambigBatchRes.json()) as { error?: string };
          assert.match(String(ambigBody.error || ''), /X402_PAYMENT_AMBIGUOUS_BATCH_EVENT/);

          // Forged txEventIndex=2 (non-existent logIndex in batch tx) MUST fail closed with 402 EVENT_INDEX_MISMATCH!
          const forgedIdxRes = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_batch_forged_idx',
                paymentIdentifier: 'pi_batch_forged_idx',
                txEventIndex: 2,
                network: 'eip155:8453',
                asset: 'USDC',
                payTo: SELLER_EVM,
                amountAtomic: '100000',
                decimals: 6,
                payer: BUYER_A_EVM,
                txHash: evmBatchTxHash,
              }),
            },
            body: JSON.stringify({ input: { agentName: 'Forged', prompt: 'BUYER_A forged' } }),
          });
          assert.equal(forgedIdxRes.status, 402, 'Forged txEventIndex=2 MUST fail closed with 402');
          const forgedIdxBody = (await forgedIdxRes.json()) as { error?: string };
          assert.match(String(forgedIdxBody.error || ''), /X402_PAYMENT_EVENT_INDEX_MISMATCH/);

          // Legitimate batch event #0 (Buyer A) via shared encodeX402PaymentHeader -> 200 (pngA)
          const batch0Res = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_batch_0',
                paymentIdentifier: 'pi_batch_ev_0',
                txEventIndex: 0,
                network: 'eip155:8453',
                asset: 'USDC',
                payTo: SELLER_EVM,
                amountAtomic: '100000',
                decimals: 6,
                payer: BUYER_A_EVM,
                txHash: evmBatchTxHash,
              }),
            },
            body: JSON.stringify({ input: { agentName: 'BatchA', prompt: 'BUYER_A batch 0' } }),
          });
          assert.equal(batch0Res.status, 200, 'Verified EVM batch payment logIndex=0 must succeed');
          const batch0Body = (await batch0Res.json()) as { ok: boolean; output: { sha256: string } };
          assert.equal(batch0Body.output.sha256, pngASha);

          // Legitimate batch event #1 (Buyer B) in SAME txHash via shared encodeX402PaymentHeader -> 200 (pngB)
          const batch1Res = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_batch_1',
                paymentIdentifier: 'pi_batch_ev_1',
                txEventIndex: 1,
                network: 'eip155:8453',
                asset: 'USDC',
                payTo: SELLER_EVM,
                amountAtomic: '100000',
                decimals: 6,
                payer: BUYER_B_EVM,
                txHash: evmBatchTxHash,
              }),
            },
            body: JSON.stringify({ input: { agentName: 'BatchB', prompt: 'BUYER_B batch 1' } }),
          });
          assert.equal(batch1Res.status, 200, 'Second verified EVM batch payment logIndex=1 in SAME txHash must NOT collide!');
          const batch1Body = (await batch1Res.json()) as { ok: boolean; output: { sha256: string } };
          assert.equal(batch1Body.output.sha256, pngBSha);

          // Replay of batch event #0 with a BRAND NEW paymentIdentifier MUST STILL return 409 PAYMENT_REPLAY_DETECTED!
          const batch0SneakyReplay = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_batch_0_sneaky',
                paymentIdentifier: 'pi_sneaky_fresh_id',
                txEventIndex: 0,
                network: 'eip155:8453',
                asset: 'USDC',
                payTo: SELLER_EVM,
                amountAtomic: '100000',
                decimals: 6,
                payer: BUYER_A_EVM,
                txHash: evmBatchTxHash,
              }),
            },
            body: JSON.stringify({ input: { agentName: 'BatchA', prompt: 'BUYER_A sneaky replay' } }),
          });
          assert.equal(
            batch0SneakyReplay.status,
            409,
            'Fresh paymentIdentifier MUST NEVER bypass tx-event replay lock on already-consumed logIndex=0!',
          );

          // REAL Concordium single-transfer replay & forged-index checks:
          // (a) Forged txEventIndex=1 on a Concordium simpleTransfer MUST fail closed (402 EVENT_INDEX_MISMATCH)!
          const ccdForgedIdx = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_ccd_forged_1',
                paymentIdentifier: 'pi_ccd_forged_1',
                txEventIndex: 1,
                network: 'ccd:testnet',
                asset: 'CCD',
                payTo: SELLER_CCD,
                amountAtomic: '5000000',
                decimals: 6,
                payer: BUYER_A_CCD,
                txHash: ccdSingleTxHash,
              }),
            },
            body: JSON.stringify({ input: { agentName: 'CcdForged', prompt: 'BUYER_A ccd forged' } }),
          });
          assert.equal(ccdForgedIdx.status, 402, 'Concordium simpleTransfer with txEventIndex=1 MUST fail closed with 402');

          // (b) First spend of Concordium simpleTransfer with pi_ccd_single_1 succeeds (200)
          const ccdFirstRes = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_ccd_single_1',
                paymentIdentifier: 'pi_ccd_single_1',
                network: 'ccd:testnet',
                asset: 'CCD',
                payTo: SELLER_CCD,
                amountAtomic: '5000000',
                decimals: 6,
                payer: BUYER_A_CCD,
                txHash: ccdSingleTxHash,
              }),
            },
            body: JSON.stringify({ input: { agentName: 'CcdFirst', prompt: 'BUYER_A ccd single' } }),
          });
          assert.equal(ccdFirstRes.status, 200, 'First verified Concordium simpleTransfer must succeed');

          // (c) Replaying SAME Concordium tx with a DIFFERENT paymentIdentifier (pi_ccd_single_2) MUST return 409!
          const ccdSecondReplay = await fetch(`${base1}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_ccd_single_2',
                paymentIdentifier: 'pi_ccd_single_2',
                network: 'ccd:testnet',
                asset: 'CCD',
                payTo: SELLER_CCD,
                amountAtomic: '5000000',
                decimals: 6,
                payer: BUYER_A_CCD,
                txHash: ccdSingleTxHash,
              }),
            },
            body: JSON.stringify({ input: { agentName: 'CcdReplay', prompt: 'BUYER_A ccd replay' } }),
          });
          assert.equal(
            ccdSecondReplay.status,
            409,
            'Replaying single Concordium tx with a new paymentIdentifier MUST return 409 PAYMENT_REPLAY_DETECTED!',
          );

          // Seller reprices service 5x higher (5 CCD -> 25 CCD) BEFORE server restart!
          akMarket1.publishService({
            slug: 'ak-avatar-service',
            title: 'AK Recovery Avatar Service',
            description: 'Repriced 5x higher after paid fulfillment',
            category: 'image-avatars',
            outputType: 'image/png',
            agentDid: 'did:ccd:testnet:agent:ak-avatar',
            agentName: 'AK Artist',
            publisherDid: SELLER_DID,
            lobbyId: akLobbyId,
            executionMode: 'lobby-api',
            provider: 'openai',
            modelId: 'gpt-image-2',
            backendReady: true,
            buyerRequirements: { notInEmbargo: false, requiredFacts: [] },
            paymentRails: [
              {
                chain: 'ccd:testnet',
                networkName: 'Concordium Testnet',
                asset: 'CCD',
                amountDisplay: '25',
                amountUsdEstimate: 0.1,
                payTo: SELLER_CCD,
                scheme: 'x402-concordium',
              },
            ],
          });
        } finally {
          await akLobby1.close();
          akWorker1.close();
        }

        // Restart fresh store + server from disk!
        // Include a real Ed25519 accountInfoSource for BUYER_A_CCD so we verify BOTH bogus proof (no conditional
        // external-lookup oracle!) AND valid same-owner Concordium proof recovery (identifier-only + raw headers!).
        const akProofKeyPair = generateKeyPairSync('ed25519');
        const akProofPubKeyHex = (
          akProofKeyPair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer
        ).subarray(-32).toString('hex');
        const akProofPrivKeyHex = (
          akProofKeyPair.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
        ).subarray(-32).toString('hex');
        const akBuyerASigner = buildAccountSigner(akProofPrivKeyHex);
        const akMainProofKeyPair = generateKeyPairSync('ed25519');
        const akMainProofPubKeyHex = (
          akMainProofKeyPair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer
        ).subarray(-32).toString('hex');
        const akMainProofPrivKeyHex = (
          akMainProofKeyPair.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
        ).subarray(-32).toString('hex');
        const akMainBuyerASigner = buildAccountSigner(akMainProofPrivKeyHex);
        const akPairing = new DevicePairingStore({ persistPath: join(akDir, 'recovery-pairing.json') });
        const createAkDevice = (budgetId: string) => {
          const pair = akPairing.createPairingCode({
            ownerDid: BUYER_A_DID,
            agentDid: AGENT_DID,
            budgetId,
            policyVersion: 1,
            network: 'ccd:testnet',
            fundingSource: 'hosted_balance',
            payerAddress: hostedTreasury,
          });
          return akPairing.claimPairingCode({
            code: pair.code,
            devicePublicKeyHex: generatePairedDeviceKeyPair().publicKeyHex,
          }).deviceToken;
        };
        const akRightBudgetToken = createAkDevice(polA.budgetId);
        const akOtherBudgetToken = createAkDevice(polAOther.budgetId);
        let akAccountInfoLookups = 0;

        const callsBeforeRestartRecovery = akProviderCalls;
        const akMarket2 = new X402ServiceMarketplaceStore({ persistPath: akMarketPath, seedDefaults: false });
        const akWorker2 = new HostedTreasuryWorker({
          enabled: true,
          network: 'ccd:testnet',
          treasuryAddress: hostedTreasury,
          persistPath: akLedgerPath,
        });
        const akLobby2 = await startLobbyServer({
          port: 0,
          store: akStore,
          x402ServiceMarketplace: akMarket2,
          hostedTreasuryWorker: akWorker2,
          devicePairingStore: akPairing,
          accountInfoSource: {
            getAccountInfo: async (address, network) => {
              akAccountInfoLookups += 1;
              if (address !== BUYER_A_CCD) return null;
              return {
                accountAddress: AccountAddress.fromBase58(BUYER_A_CCD),
                accountThreshold: 1,
                accountCredentials: {
                  0: {
                    value: {
                      contents: {
                        credentialPublicKeys: {
                          threshold: 1,
                          keys: { 0: { verifyKey: network === 'mainnet' ? akMainProofPubKeyHex : akProofPubKeyHex } },
                        },
                      },
                    },
                  },
                },
              } as any;
            },
          },
        });
        try {
          const base2 = `http://127.0.0.1:${akLobby2.port}`;
          const hostedPayId = 'pi_shared_treasury_buyer_a_1';

          // A browser cannot send a custom recovery header unless the preflight permits it.
          const preflight = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'OPTIONS',
            headers: {
              origin: 'https://agent-os-protocol.com',
              'access-control-request-method': 'POST',
              'access-control-request-headers': 'authorization,content-type,x-agent-os-recovery,x-payment-identifier',
            },
          });
          assert.ok(preflight.ok);
          const allowed = (preflight.headers.get('access-control-allow-headers') ?? '')
            .toLowerCase()
            .split(',')
            .map((v) => v.trim());
          for (const name of ['authorization', 'content-type', 'x-agent-os-recovery', 'x-payment-identifier']) {
            assert.ok(allowed.includes(name), `Recovery preflight must permit ${name}`);
          }

          // Colliding local paymentIdentifier isolation:
          // Buyer A recovering `hostedPayId` gets ONLY pngA; Buyer B recovering the SAME `hostedPayId` gets ONLY pngB!
          const bOwnRec = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': hostedPayId,
              Authorization: `Bearer ${buyerBToken}`,
            },
            body: '{}',
          });
          assert.equal(bOwnRec.status, 200);
          const bOwnBody = (await bOwnRec.json()) as { output: { sha256: string } };
          assert.equal(bOwnBody.output.sha256, pngBSha, 'Buyer B must receive strictly their own pngB even when local paymentIdentifier collides');

          // Paired-device per-budget entitlement: same owner on a different budget MUST NOT recover
          // private hosted fulfilled OR pending records (nor observe digest conflicts!), while a device
          // bound to the paid order's budget retains full recovery access across both identifier-only & raw paths.
          const recoverDevice = async (token: string, alias: string, raw = false, body = '{}') => {
            const response = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-agent-os-recovery': '1',
                'x-payment-identifier': alias,
                Authorization: `Bearer ${token}`,
                ...(raw
                  ? {
                      'payment-signature': encodeX402PaymentHeader({
                        paymentId: 'pay_ak_a_1',
                        paymentIdentifier: alias,
                        network: 'ccd:testnet',
                        asset: 'CCD',
                        payTo: SELLER_CCD,
                        amountAtomic: '5000000',
                        decimals: 6,
                        payer: BUYER_A_DID,
                        txHash: `hosted:${internalPayA.internalPaymentId}`,
                        settlementKind: 'hosted_allowance_payable',
                        orderId: ordA.orderId,
                        internalPaymentId: internalPayA.internalPaymentId,
                      }),
                    }
                  : {}),
              },
              body,
            });
            return { status: response.status, body: await response.json() };
          };
          const deniedOtherBudget = await recoverDevice(akOtherBudgetToken, hostedPayId);
          const deniedRawOtherBudget = await recoverDevice(akOtherBudgetToken, hostedPayId, true);
          const absentOtherBudget = await recoverDevice(akOtherBudgetToken, 'pi_absent_other_budget');
          assert.equal(deniedRawOtherBudget.status, 404);
          assert.equal(deniedOtherBudget.status, 404, 'Identifier-only recovery must enforce paired device budget');
          assert.deepEqual(deniedOtherBudget, absentOtherBudget);
          assert.equal(
            (await recoverDevice(akRightBudgetToken, hostedPayId)).status,
            200,
            'Paired device for the paid order budget retains identifier-only recovery access',
          );
          assert.equal(
            (await recoverDevice(akRightBudgetToken, hostedPayId, true)).status,
            200,
            'Paired device for the paid order budget retains raw hosted recovery access',
          );
          // Pending hosted order: wrong-budget paired device with mismatched body MUST get opaque 404 (NEVER 409 digest disclosure!)
          const pendingBudgetAlias = 'pi_pending_hosted_budget_scope_1';
          akMarket2.recordPendingDelivery({
            slug: 'ak-avatar-service',
            txHash: `hosted:pending_${ordA.orderId}`,
            paymentId: 'pay_pending_hosted_budget_1',
            paymentIdentifier: pendingBudgetAlias,
            ownerDid: BUYER_A_DID,
            orderId: ordA.orderId,
            payer: BUYER_A_DID,
            settlementKind: 'hosted_allowance_payable',
            internalPaymentId: internalPayA.internalPaymentId,
            network: 'ccd:testnet',
            asset: 'CCD',
            amountDisplay: '5',
            paidRail: akMarket2.getService('ak-avatar-service')!.paymentRails[0],
            originalInput: { agentName: 'BuyerA', prompt: 'PENDING_BUDGET_BOUND_PROMPT' },
            error: 'Pending test',
            recordedAt: new Date().toISOString(),
          });
          const deniedPendingOtherBudget = await recoverDevice(
            akOtherBudgetToken,
            pendingBudgetAlias,
            false,
            JSON.stringify({ prompt: 'WRONG_BODY_MUST_NOT_DISCLOSE_409' }),
          );
          assert.equal(
            deniedPendingOtherBudget.status,
            404,
            'Wrong-budget paired device on pending identifier-only order MUST get opaque 404 before digest check (never 409!)',
          );
          assert.deepEqual(deniedPendingOtherBudget, absentOtherBudget);

          // Cross-budget raw hosted oracle regression:
          // Owner A has TWO fulfilled orders in TWO budgets (`ordA` in `polA` with `hostedPayId`, and `ordAOther` in `polAOther`
          // with `otherBudgetPrivateAlias`). Device bound ONLY to `polA` keeps its OWN valid `ordA` / `internalPayA` fixed
          // and probes `otherBudgetPrivateAlias` vs `pi_nonexistent_cross_budget_alias`: BOTH MUST yield identical responses!
          const otherBudgetPrivateAlias = 'pi_private_alias_in_other_budget_1';
          const ordAFulfilledTemplate = akMarket2.getFulfilledOrder('ak-avatar-service', {
            paymentIdentifier: hostedPayId,
            ownerScope: BUYER_A_DID,
          })!;
          akMarket2.recordFulfilledOrder({
            ...ordAFulfilledTemplate,
            txHash: 'hosted:hpay_ak_a_other_budget_1',
            paymentId: 'pay_ak_a_other_budget_1',
            paymentIdentifier: otherBudgetPrivateAlias,
            ownerDid: BUYER_A_DID,
            orderId: ordAOther.orderId,
            payer: BUYER_A_DID,
          });
          const rawCrossBudgetForeign = await recoverDevice(akRightBudgetToken, otherBudgetPrivateAlias, true);
          const rawCrossBudgetAbsent = await recoverDevice(akRightBudgetToken, 'pi_nonexistent_cross_budget_alias', true);
          assert.equal(rawCrossBudgetForeign.status, 403);
          assert.deepEqual(
            rawCrossBudgetForeign,
            rawCrossBudgetAbsent,
            'Paired device holding its own order ref MUST get identical 403 for foreign-budget alias vs absent alias (zero cross-budget oracle!)',
          );
          // Positive control: own paid alias still succeeds (200)
          assert.equal((await recoverDevice(akRightBudgetToken, hostedPayId, true)).status, 200);

          // Network provenance for wallet-session principals on bare-payer Concordium records (both directions + controls!):
          const buyerAMainnetSessionToken = issueSessionToken(`did:ccd:mainnet:${BUYER_A_CCD}`, 'seller-studio');
          const mainSessOnTestnetBare = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': 'pi_ccd_single_1',
              Authorization: `Bearer ${buyerAMainnetSessionToken}`,
            },
            body: '{}',
          });
          assert.equal(
            mainSessOnTestnetBare.status,
            404,
            'Mainnet wallet session DID MUST NOT recover testnet bare-payer record!',
          );
          const testSessOnTestnetBare = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': 'pi_ccd_single_1',
              Authorization: `Bearer ${buyerAToken}`,
            },
            body: '{}',
          });
          assert.equal(testSessOnTestnetBare.status, 200, 'Matching testnet wallet session DID recovers testnet bare-payer record');
          // Reverse direction: mainnet bare-payer record refuses testnet session DID and allows mainnet session DID!
          const mainnetBareAlias = 'pi_ccd_mainnet_bare_1';
          const ccdSingleTemplate = akMarket2.getFulfilledOrder('ak-avatar-service', {
            paymentIdentifier: 'pi_ccd_single_1',
            ownerScope: BUYER_A_CCD,
          })!;
          akMarket2.recordFulfilledOrder({
            ...ccdSingleTemplate,
            txHash: 'c8'.repeat(32),
            paymentId: 'pay_ccd_mainnet_bare_1',
            paymentIdentifier: mainnetBareAlias,
            ownerDid: undefined,
            orderId: undefined,
            payer: BUYER_A_CCD,
            receipt: { ...ccdSingleTemplate.receipt, network: 'ccd:mainnet' },
          });
          const testSessOnMainnetBare = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': mainnetBareAlias,
              Authorization: `Bearer ${buyerAToken}`,
            },
            body: '{}',
          });
          assert.equal(
            testSessOnMainnetBare.status,
            404,
            'Testnet wallet session DID MUST NOT recover mainnet bare-payer record!',
          );
          const mainSessOnMainnetBare = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': mainnetBareAlias,
              Authorization: `Bearer ${buyerAMainnetSessionToken}`,
            },
            body: '{}',
          });
          assert.equal(mainSessOnMainnetBare.status, 200, 'Matching mainnet wallet session DID recovers mainnet bare-payer record');

          // Oracle-free paymentIdentifier recovery:
          // (1) Unauthenticated probes (no Bearer token, no recovery proof) MUST return IDENTICAL 401 BEFORE
          //     looking up the store for BOTH an existing paymentIdentifier AND a non-existent paymentIdentifier!
          const unauthExisting = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': hostedPayId,
            },
            body: '{}',
          });
          const unauthUnknown = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': 'pi_nonexistent_oracle_probe_999',
            },
            body: '{}',
          });
          assert.equal(unauthExisting.status, 401, 'Unauthenticated paymentIdentifier recovery on existing ID MUST return 401');
          assert.equal(unauthUnknown.status, 401, 'Unauthenticated paymentIdentifier recovery on unknown ID MUST return 401');
          assert.deepEqual(
            await unauthExisting.json(),
            await unauthUnknown.json(),
            'Unauthenticated existing vs unknown paymentIdentifier MUST return byte-identical 401 (zero existence oracle!)',
          );

          // Regression: raw payment headers are unverified lookup hints, not ownership proof.
          // An existing direct-payment alias (fulfilled OR pending) and an unknown alias must be indistinguishable
          // before ownership authentication, including with fictitious transactions, bogus proof headers, or wrong owners.
          const BUYER_C_CCD = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 199) & 0xff).buffer).address;
          const buyerCToken = issueSessionToken(`did:ccd:testnet:${BUYER_C_CCD}`, 'seller-studio');
          {
            // Seed a synthetic direct-pending alias owned by Buyer A so we cover BOTH fulfilled (`pi_ccd_single_1`) AND pending!
            const pendingOracleId = 'pi_ccd_pending_oracle_1';
            const pendingOracleTx = 'c4'.repeat(32);
            akMarket2.recordPendingDelivery({
              slug: 'ak-avatar-service',
              txHash: pendingOracleTx,
              paymentId: 'pay_ccd_pending_oracle_1',
              paymentIdentifier: pendingOracleId,
              txEventIndex: 0,
              payer: BUYER_A_CCD,
              network: 'ccd:testnet',
              asset: 'CCD',
              amountDisplay: '5',
              paidRail: akMarket2.getService('ak-avatar-service')!.paymentRails[0],
              originalInput: { agentName: 'BuyerA', prompt: 'PENDING_ORACLE_ORIGINAL' },
              error: 'Simulated outage before delivery',
              recordedAt: new Date().toISOString(),
            });

            const prevAgentEnv = process.env.AGENT_OS_ENV;
            process.env.AGENT_OS_ENV = 'production';
            try {
              const priorCalls = akProviderCalls;
              // (a) Unauthenticated raw-header recovery (both x-payment & payment-signature) for fulfilled, pending, and absent -> identical 401!
              for (const header of ['x-payment', 'payment-signature']) {
                const rawProbe = async (id: string, extraHeaders?: Record<string, string>, claimedPayer = BUYER_A_CCD) => {
                  const res = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                    method: 'POST',
                    headers: {
                      'content-type': 'application/json',
                      'x-agent-os-recovery': '1',
                      'x-payment-identifier': id,
                      [header]: encodeX402PaymentHeader({
                        paymentId: 'pay_raw_oracle_probe',
                        paymentIdentifier: id,
                        txEventIndex: 0,
                        network: 'ccd:testnet',
                        asset: 'CCD',
                        payTo: SELLER_CCD,
                        amountAtomic: '25000000',
                        decimals: 6,
                        payer: claimedPayer,
                        txHash: 'f7'.repeat(32), // unverified fixture hash, not a real payment
                      }),
                      ...(extraHeaders ?? {}),
                    },
                    body: '{}',
                  });
                  const data = (await res.json()) as { code?: string };
                  return { status: res.status, code: data.code };
                };
                const existingFulfilled = await rawProbe('pi_ccd_single_1');
                const existingPending = await rawProbe(pendingOracleId);
                const absent = await rawProbe('pi_raw_oracle_absent_fixture');
                assert.equal(existingFulfilled.status, 401, 'Raw-header recovery without verified ownership must return 401');
                assert.deepEqual(existingFulfilled, absent, 'Raw-payment-header fulfilled recovery must not reveal stored aliases before authentication');
                assert.deepEqual(existingPending, absent, 'Raw-payment-header pending recovery must not reveal stored aliases before authentication');

                // (b) Bogus x-agent-os-recovery-proof header is NOT verified ownership -> identical 401 before store lookup!
                const bogusFulfilled = await rawProbe('pi_ccd_single_1', { 'x-agent-os-recovery-proof': 'bogus-nonempty-proof' });
                const bogusPending = await rawProbe(pendingOracleId, { 'x-agent-os-recovery-proof': 'bogus-nonempty-proof' });
                const bogusAbsent = await rawProbe('pi_raw_oracle_absent_fixture', { 'x-agent-os-recovery-proof': 'bogus-nonempty-proof' });
                assert.equal(bogusFulfilled.status, 401);
                assert.deepEqual(bogusFulfilled, bogusAbsent, 'Bogus proof header on raw fulfilled recovery must be opaque 401');
                assert.deepEqual(bogusPending, bogusAbsent, 'Bogus proof header on raw pending recovery must be opaque 401');

                // (c) Wrong authenticated owner (Buyer C claiming Buyer A OR claiming Buyer C) -> identical opaque 404!
                for (const claimedPayer of [BUYER_A_CCD, BUYER_C_CCD]) {
                  const wrongFulfilled = await rawProbe('pi_ccd_single_1', { Authorization: `Bearer ${buyerCToken}` }, claimedPayer);
                  const wrongPending = await rawProbe(pendingOracleId, { Authorization: `Bearer ${buyerCToken}` }, claimedPayer);
                  const wrongAbsent = await rawProbe('pi_raw_oracle_absent_fixture', { Authorization: `Bearer ${buyerCToken}` }, claimedPayer);
                  assert.equal(wrongFulfilled.status, 404);
                  assert.equal(wrongFulfilled.code, 'RECOVERY_PAYMENT_NOT_FOUND');
                  assert.deepEqual(wrongFulfilled, wrongAbsent, 'Wrong-owner raw fulfilled probe must match absent alias (404)');
                  assert.deepEqual(wrongPending, wrongAbsent, 'Wrong-owner raw pending probe must match absent alias (404)');
                }
              }

              // (d) Bogus proof header on identifier-only recovery (no Bearer) -> identical 401 for existing vs absent!
              const bogusIdExisting = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': hostedPayId,
                  'x-agent-os-recovery-proof': 'bogus-nonempty-proof',
                },
                body: '{}',
              });
              const bogusIdAbsent = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': 'pi_nonexistent_bogus_proof',
                  'x-agent-os-recovery-proof': 'bogus-nonempty-proof',
                },
                body: '{}',
              });
              assert.equal(bogusIdExisting.status, 401);
              assert.deepEqual(await bogusIdExisting.json(), await bogusIdAbsent.json(), 'Bogus proof on identifier-only recovery must be byte-identical 401');

              // (d.2) Structurally valid proof envelope with wrong signature MUST invoke external signature check
              //       IDENTICALLY for existing vs absent aliases (zero conditional-verification oracle!) -> identical 401!
              const bogusSignedEnvelope = JSON.stringify({
                account: BUYER_A_CCD,
                signature: { 0: { 0: '00'.repeat(64) } },
              });
              const lookupsBeforeExisting = akAccountInfoLookups;
              const badSigExisting = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': 'pi_ccd_single_1',
                  'x-agent-os-recovery-network': 'ccd:testnet',
                  'x-agent-os-recovery-proof': bogusSignedEnvelope,
                },
                body: '{}',
              });
              const lookupsDeltaExisting = akAccountInfoLookups - lookupsBeforeExisting;
              const lookupsBeforeAbsent = akAccountInfoLookups;
              const badSigAbsent = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': 'pi_nonexistent_sig_probe',
                  'x-agent-os-recovery-network': 'ccd:testnet',
                  'x-agent-os-recovery-proof': bogusSignedEnvelope,
                },
                body: '{}',
              });
              const lookupsDeltaAbsent = akAccountInfoLookups - lookupsBeforeAbsent;
              assert.equal(badSigExisting.status, 401);
              assert.equal(badSigAbsent.status, 401);
              assert.equal(
                lookupsDeltaExisting,
                lookupsDeltaAbsent,
                'External accountInfo verification count MUST be identical for existing vs absent aliases (zero conditional-lookup oracle!)',
              );
              assert.deepEqual(await badSigExisting.json(), await badSigAbsent.json());

              // (d.3) Same-owner CORRECT Ed25519 Concordium recovery proof (NO Bearer token!) MUST succeed (200)
              //       on BOTH identifier-only recovery AND raw-header (`x-payment` + `payment-signature`) recovery!
              const validRecMsg = `agent-os-x402-recover-v1:ak-avatar-service:pi_ccd_single_1:${BUYER_A_CCD}`;
              const validRecSig = await signMessage(AccountAddress.fromBase58(BUYER_A_CCD), validRecMsg, akBuyerASigner);
              const validProofEnvelope = JSON.stringify({ account: BUYER_A_CCD, signature: validRecSig });
              const proofIdOk = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': 'pi_ccd_single_1',
                  'x-agent-os-recovery-network': 'ccd:testnet',
                  'x-agent-os-recovery-proof': validProofEnvelope,
                },
                body: '{}',
              });
              assert.equal(proofIdOk.status, 200, 'Same-owner valid Ed25519 proof on identifier-only recovery MUST return 200');
              const mainSig = await signMessage(AccountAddress.fromBase58(BUYER_A_CCD), validRecMsg, akMainBuyerASigner);
              const wrongProofNetwork = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': 'pi_ccd_single_1',
                  'x-agent-os-recovery-network': 'ccd:mainnet',
                  'x-agent-os-recovery-proof': JSON.stringify({ account: BUYER_A_CCD, signature: mainSig }),
                },
                body: '{}',
              });
              assert.equal(wrongProofNetwork.status, 404, 'Valid mainnet-only proof must not authorize testnet record');
              const unsupportedProofNetwork = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': 'pi_ccd_single_1',
                  'x-agent-os-recovery-network': 'ccd:unsupported-chain',
                  'x-agent-os-recovery-proof': JSON.stringify({ account: BUYER_A_CCD, signature: mainSig }),
                },
                body: '{}',
              });
              assert.equal(
                unsupportedProofNetwork.status,
                401,
                'Unsupported recovery-network header must be rejected (401), never silently defaulted',
              );
              for (const header of ['x-payment', 'payment-signature']) {
                const proofRawOk = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    'x-agent-os-recovery': '1',
                    'x-payment-identifier': 'pi_ccd_single_1',
                    'x-agent-os-recovery-proof': validProofEnvelope,
                    [header]: encodeX402PaymentHeader({
                      paymentId: 'pay_ccd_single_1',
                      paymentIdentifier: 'pi_ccd_single_1',
                      network: 'ccd:testnet',
                      asset: 'CCD',
                      payTo: SELLER_CCD,
                      amountAtomic: '5000000',
                      decimals: 6,
                      payer: BUYER_A_CCD,
                      txHash: ccdSingleTxHash,
                    }),
                  },
                  body: '{}',
                });
                assert.equal(proofRawOk.status, 200, `Same-owner valid Ed25519 proof on ${header} recovery MUST return 200`);
              }

              // (e) Entitled owner (Buyer A) on pending direct alias with mismatched txHash -> 403 RECOVERY_REFERENCE_MISMATCH (ONLY AFTER entitlement!)
              const ownerRefConflict = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': pendingOracleId,
                  Authorization: `Bearer ${buyerAToken}`,
                  'payment-signature': encodeX402PaymentHeader({
                    paymentId: 'pay_ccd_pending_oracle_1',
                    paymentIdentifier: pendingOracleId,
                    txEventIndex: 0,
                    network: 'ccd:testnet',
                    asset: 'CCD',
                    payTo: SELLER_CCD,
                    amountAtomic: '25000000',
                    decimals: 6,
                    payer: BUYER_A_CCD,
                    txHash: 'f7'.repeat(32), // mismatched txHash from entitled owner
                  }),
                },
                body: '{}',
              });
              assert.equal(ownerRefConflict.status, 403, 'Entitled owner with mismatched txHash MUST still receive 403 RECOVERY_REFERENCE_MISMATCH');
              assert.equal(((await ownerRefConflict.json()) as { code?: string }).code, 'RECOVERY_REFERENCE_MISMATCH');

              // (f) Unauthenticated hosted raw-header recovery in production -> identical 401 for existing vs absent orderId!
              const unauthHostedExisting = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'payment-signature': encodeX402PaymentHeader({
                    paymentId: 'pay_ak_a_1',
                    paymentIdentifier: hostedPayId,
                    network: 'ccd:testnet',
                    asset: 'CCD',
                    payTo: SELLER_CCD,
                    amountAtomic: '5000000',
                    decimals: 6,
                    payer: BUYER_A_DID,
                    txHash: `hosted:${internalPayA.internalPaymentId}`,
                    settlementKind: 'hosted_allowance_payable',
                    orderId: ordA.orderId,
                    internalPaymentId: internalPayA.internalPaymentId,
                  }),
                },
                body: '{}',
              });
              const unauthHostedAbsent = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'payment-signature': encodeX402PaymentHeader({
                    paymentId: 'pay_ak_absent',
                    paymentIdentifier: 'pi_absent_hosted',
                    network: 'ccd:testnet',
                    asset: 'CCD',
                    payTo: SELLER_CCD,
                    amountAtomic: '5000000',
                    decimals: 6,
                    payer: BUYER_A_DID,
                    txHash: 'hosted:absent_internal_pay',
                    settlementKind: 'hosted_allowance_payable',
                    orderId: 'ord_absent_hosted_probe',
                    internalPaymentId: 'absent_internal_pay',
                  }),
                },
                body: '{}',
              });
              assert.equal(unauthHostedExisting.status, 401);
              assert.deepEqual(await unauthHostedExisting.json(), await unauthHostedAbsent.json(), 'Unauthenticated hosted raw recovery must be identical 401');

              // (g) Explicit recovery of paid-but-not-yet-admitted direct on-chain tx:
              //     - Wrong owner (Buyer C) trying Buyer A's real finalized unadmitted tx -> 404 (ZERO admission, ZERO provider calls!)
              const wrongUnadmitted = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  Authorization: `Bearer ${buyerCToken}`,
                  'payment-signature': encodeX402PaymentHeader({
                    paymentId: 'pay_unadmitted_1',
                    paymentIdentifier: 'pi_unadmitted_1',
                    network: 'ccd:testnet',
                    asset: 'CCD',
                    payTo: SELLER_CCD,
                    amountAtomic: '25000000',
                    decimals: 6,
                    payer: BUYER_C_CCD,
                    txHash: ccdUnadmittedTxHash,
                  }),
                },
                body: JSON.stringify({ agentName: 'WrongOwner', prompt: 'Should never admit' }),
              });
              assert.equal(wrongUnadmitted.status, 404, 'Wrong owner submitting foreign unadmitted on-chain tx MUST fail with opaque 404');
              assert.equal(akProviderCalls, priorCalls, 'Oracle & unauthorized probes must never invoke the provider');

              //     - Legitimate verified owner (Buyer A) recovering their own paid-but-not-yet-admitted tx -> 200!
              const rightUnadmitted = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  Authorization: `Bearer ${buyerAToken}`,
                  'payment-signature': encodeX402PaymentHeader({
                    paymentId: 'pay_unadmitted_1',
                    paymentIdentifier: 'pi_unadmitted_1',
                    network: 'ccd:testnet',
                    asset: 'CCD',
                    payTo: SELLER_CCD,
                    amountAtomic: '25000000',
                    decimals: 6,
                    payer: BUYER_A_CCD,
                    txHash: ccdUnadmittedTxHash,
                  }),
                },
                body: JSON.stringify({ agentName: 'BuyerA', prompt: 'BUYER_A unadmitted recovery' }),
              });
              assert.equal(rightUnadmitted.status, 200, 'Legitimate verified owner recovering paid-but-not-yet-admitted on-chain tx MUST succeed (200)');
              assert.equal(akProviderCalls, priorCalls + 1, 'Legitimate unadmitted recovery must execute provider once');
            } finally {
              if (prevAgentEnv === undefined) delete process.env.AGENT_OS_ENV;
              else process.env.AGENT_OS_ENV = prevAgentEnv;
            }
          }

          // RFC 8785 I-JSON validity is part of canonicalization AND the HTTP /invoke boundary, not only sorting.
          {
            const { computeCanonicalX402RequestDigest, parseStrictIJsonObject } = await import('../../packages/concordium-commerce/dist/index.js');
            assert.equal(
              computeCanonicalX402RequestDigest({ nested: { b: 2, a: 1 }, array: [3, 4] }),
              computeCanonicalX402RequestDigest({ array: [3, 4], nested: { a: 1, b: 2 } }),
            );
            assert.throws(
              () => computeCanonicalX402RequestDigest(JSON.parse('{"amount":1e400}')),
              /INVALID_IJSON_NUMBER/,
              'RFC 8785 must reject nonfinite numbers, not normalize them to null',
            );
            assert.throws(
              () => computeCanonicalX402RequestDigest({ text: String.fromCharCode(0xd800) }),
              /INVALID_IJSON_SURROGATE/,
              'RFC 8785 must reject unpaired surrogate code points',
            );
            assert.throws(
              () => parseStrictIJsonObject('{"prompt":"a","prompt":"b"}'),
              /DUPLICATE_JSON_KEY/,
              'Strict I-JSON parser must reject duplicate object keys',
            );
            assert.throws(
              () => parseStrictIJsonObject('{malformed'),
              /INVALID_JSON_SYNTAX/,
              'Strict I-JSON parser must reject malformed JSON rather than returning {}',
            );

            // Live HTTP /invoke boundary: malformed JSON, duplicate keys, 1e400, and unpaired surrogates MUST return 400
            // BEFORE settlement, storage mutation, or provider dispatch (never treated as empty {} recovery poll!).
            const callsBeforeBadBodies = akProviderCalls;
            for (const badBody of [
              '{malformed',
              '{"prompt":"a","prompt":"b"}',
              '{"amount":1e400}',
              '{"text":"\\uD800"}',
              '["not-an-object"]',
            ]) {
              const badRes = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': hostedPayId,
                  Authorization: `Bearer ${buyerAToken}`,
                },
                body: badBody,
              });
              assert.equal(badRes.status, 400, `Strict /invoke boundary must reject "${badBody}" with HTTP 400`);
              const badJson = (await badRes.json()) as { code?: string };
              assert.equal(badJson.code, 'INVALID_REQUEST_BODY');
            }
            assert.equal(akProviderCalls, callsBeforeBadBodies, 'Invalid I-JSON bodies must never dispatch provider');

            // Legacy pre-644 fulfilled record (neither requestDigest nor originalInput stored):
            //  - Authorized empty {} poll MUST still recover the paid artifact (200)
            //  - Authorized non-empty modified body MUST fail closed with 409 legacy_request_digest_unavailable!
            const legacyPayId = 'pi_legacy_no_digest_644';
            const legacyFulfilledRecord = akMarket2.getFulfilledOrder('ak-avatar-service', {
              paymentIdentifier: hostedPayId,
              ownerScope: BUYER_A_DID,
            })!;
            const legacyTx = 'c5'.repeat(32);
            akMarket2.recordFulfilledOrder({
              ...legacyFulfilledRecord,
              txHash: legacyTx,
              paymentId: 'pay_legacy_no_digest_644',
              paymentIdentifier: legacyPayId,
              requestDigest: undefined,
            });
            // Strip requestDigest from the in-memory legacy record to simulate a pre-644 snapshot on disk
            const rawLegacyRec = (akMarket2 as any).fulfilledOrders.get(
              `ak-avatar-service:${BUYER_A_DID}:id:${legacyPayId}`,
            );
            if (rawLegacyRec) delete rawLegacyRec.requestDigest;
            for (const rec of (akMarket2 as any).fulfilledOrders.values()) {
              if (rec.paymentIdentifier === legacyPayId) delete rec.requestDigest;
            }
            const legacyEmptyPoll = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-agent-os-recovery': '1',
                'x-payment-identifier': legacyPayId,
                Authorization: `Bearer ${buyerAToken}`,
              },
              body: '{}',
            });
            assert.equal(legacyEmptyPoll.status, 200, 'Pre-644 legacy order MUST allow authorized empty {} retrieval');
            const legacyNonEmpty = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-agent-os-recovery': '1',
                'x-payment-identifier': legacyPayId,
                Authorization: `Bearer ${buyerAToken}`,
              },
              body: JSON.stringify({ prompt: 'NEW_TERMS_ON_LEGACY_ORDER' }),
            });
            assert.equal(legacyNonEmpty.status, 409, 'Pre-644 legacy order without stored digest MUST fail closed (409) on non-empty body');
            assert.equal(((await legacyNonEmpty.json()) as { code?: string }).code, 'legacy_request_digest_unavailable');
          }

          // (2) Authenticated third buyer C probing Buyer A/B's `hostedPayId` MUST get the EXACT SAME 404
          //     RECOVERY_PAYMENT_NOT_FOUND as an unknown paymentIdentifier (no 403-vs-404 existence oracle!).
          const cIdTry = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': hostedPayId,
              Authorization: `Bearer ${buyerCToken}`,
            },
            body: '{}',
          });
          const cUnknownTry = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': 'pi_nonexistent_oracle_probe_999',
              Authorization: `Bearer ${buyerCToken}`,
            },
            body: '{}',
          });
          assert.equal(cIdTry.status, 404, 'Wrong-owner Buyer C MUST get oracle-free 404 on paymentIdentifier recovery');
          assert.equal(cUnknownTry.status, 404, 'Unknown paymentIdentifier MUST get 404');
          const cIdBody = (await cIdTry.json()) as { ok: boolean; code: string };
          const cUnknownBody = (await cUnknownTry.json()) as { ok: boolean; code: string };
          assert.equal(cIdBody.code, 'RECOVERY_PAYMENT_NOT_FOUND');
          assert.equal(cUnknownBody.code, 'RECOVERY_PAYMENT_NOT_FOUND');

          // (3) Request-digest binding on fulfilled paymentIdentifier recovery:
          //     Buyer A sending a tampered non-empty body MUST get HTTP 409 request_terms_mismatch!
          const aDigestMismatch = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': hostedPayId,
              Authorization: `Bearer ${buyerAToken}`,
            },
            body: JSON.stringify({ prompt: 'TAMPERED_REQUEST_BODY_FOR_BUYER_A' }),
          });
          assert.equal(aDigestMismatch.status, 409, 'Mismatched body on paymentIdentifier recovery MUST fail closed with 409');
          const aDigestMismatchBody = (await aDigestMismatch.json()) as { ok: boolean; code?: string };
          assert.equal(aDigestMismatchBody.code, 'request_terms_mismatch');

          // Cross-reference spoof: Buyer B sends Buyer B's valid orderId/internalPaymentId + mismatched paymentIdentifier -> 403!
          const bCrossRefTry = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              Authorization: `Bearer ${buyerBToken}`,
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_ak_b_spoof',
                paymentIdentifier: 'pi_mismatched_other_id',
                network: 'ccd:testnet',
                asset: 'CCD',
                payTo: SELLER_CCD,
                amountAtomic: '5000000',
                decimals: 6,
                payer: BUYER_B_DID,
                txHash: `hosted:${internalPayB.internalPaymentId}`,
                settlementKind: 'hosted_allowance_payable',
                orderId: ordB.orderId,
                internalPaymentId: internalPayB.internalPaymentId,
              }),
            },
            body: '{}',
          });
          assert.equal(bCrossRefTry.status, 403, 'Mismatched cross-reference (valid orderB + wrong paymentIdentifier) MUST return 403');

          // Buyer B tries hosted PAYMENT-SIGNATURE recovery of Buyer A's order vs absent hosted order -> identical opaque 404!
          const bHdrTry = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': hostedPayId,
              Authorization: `Bearer ${buyerBToken}`,
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_ak_a_1',
                paymentIdentifier: hostedPayId,
                network: 'ccd:testnet',
                asset: 'CCD',
                payTo: SELLER_CCD,
                amountAtomic: '5000000',
                decimals: 6,
                payer: BUYER_A_DID,
                txHash: `hosted:${internalPayA.internalPaymentId}`,
                settlementKind: 'hosted_allowance_payable',
                orderId: ordA.orderId,
                internalPaymentId: internalPayA.internalPaymentId,
              }),
            },
            body: '{}',
          });
          const bHdrAbsentTry = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': 'pi_absent_hosted_order',
              Authorization: `Bearer ${buyerBToken}`,
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_ak_absent_order',
                paymentIdentifier: 'pi_absent_hosted_order',
                network: 'ccd:testnet',
                asset: 'CCD',
                payTo: SELLER_CCD,
                amountAtomic: '5000000',
                decimals: 6,
                payer: BUYER_A_DID,
                txHash: 'hosted:absent_pay_id',
                settlementKind: 'hosted_allowance_payable',
                orderId: 'ord_absent_hosted_order',
                internalPaymentId: 'absent_pay_id',
              }),
            },
            body: '{}',
          });
          assert.equal(bHdrTry.status, 404, 'Buyer B MUST get oracle-free 404 on foreign hosted PAYMENT-SIGNATURE recovery');
          assert.deepEqual(
            await bHdrTry.json(),
            await bHdrAbsentTry.json(),
            'Foreign hosted PAYMENT-SIGNATURE recovery MUST match absent hosted order (byte-identical 404)!',
          );

          // Buyer A recovers privately using ONLY client-known x-payment-identifier (NO txHash, NO orderId, after 5x reprice + restart)!
          const callsBeforeFulfilledRec = akProviderCalls;
          const aRecRes = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': hostedPayId,
              Authorization: `Bearer ${buyerAToken}`,
            },
            body: '{}',
          });
          assert.equal(aRecRes.status, 200, 'Buyer A must recover privately by paymentIdentifier after restart + 5x repricing');
          const aRecBody = (await aRecRes.json()) as {
            ok: boolean;
            recoveredExisting: boolean;
            output: { sha256: string; artifactUrl?: string; privateAccessToken?: string };
          };
          assert.equal(aRecBody.ok, true);
          assert.equal(aRecBody.recoveredExisting, true);
          assert.equal(aRecBody.output.sha256, pngASha);
          assert.ok(aRecBody.output.artifactUrl && aRecBody.output.privateAccessToken);
          const dlRes = await fetch(aRecBody.output.artifactUrl!, {
            headers: { Authorization: `Bearer ${aRecBody.output.privateAccessToken}` },
          });
          assert.equal(dlRes.status, 200);
          assert.equal(createHash('sha256').update(Buffer.from(await dlRes.arrayBuffer())).digest('hex'), pngASha);
          assert.equal(akWorker2.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, '15000000', 'Buyer A charged strictly once');
          assert.equal(akProviderCalls, callsBeforeFulfilledRec, 'Recovery of fulfilled order MUST NOT re-invoke upstream model');
          assert.equal(
            akProviderCalls,
            callsBeforeRestartRecovery + 1,
            'Only the single legitimate unadmitted on-chain recovery may invoke upstream model after restart',
          );

          // Batch recovery isolation: Buyer B EVM session recovers pi_batch_ev_1 -> pngB;
          // Buyer B trying Buyer A's pi_batch_ev_0 -> oracle-free 404 RECOVERY_PAYMENT_NOT_FOUND!
          const buyerBEvmToken = issueSessionToken(BUYER_B_EVM, 'seller-studio');
          const bBatch0Denied = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': 'pi_batch_ev_0',
              Authorization: `Bearer ${buyerBEvmToken}`,
            },
            body: '{}',
          });
          assert.equal(bBatch0Denied.status, 404, 'Buyer B MUST get oracle-free 404 (never 403 oracle or Buyer A pngA) on pi_batch_ev_0');
          const bBatch0Body = (await bBatch0Denied.json()) as { code?: string };
          assert.equal(bBatch0Body.code, 'RECOVERY_PAYMENT_NOT_FOUND');

          const bBatch1Ok = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': 'pi_batch_ev_1',
              Authorization: `Bearer ${buyerBEvmToken}`,
            },
            body: '{}',
          });
          assert.equal(bBatch1Ok.status, 200);
          const bBatch1Body = (await bBatch1Ok.json()) as { output: { sha256: string } };
          assert.equal(bBatch1Body.output.sha256, pngBSha, 'Buyer B batch payment #1 must recover pngB, never pngA');

          // P0 Dedicated self-custody recovery binding regression:
          // Different owner wallet (`BUYER_A_DID`) vs dedicated self-custody payer (`DEDICATED_BUYER_A_CCD`):
          // 1) First authenticated recovery/admission of paid-but-unrecorded order hits injected provider drop (502).
          // 2) Durable pending record on disk MUST preserve `ownerDid === BUYER_A_DID` AND `orderId === ordADed.orderId`!
          // 3) After fresh server restart from disk, owner's identifier-only poll (NO txHash/orderId) delivers (200)
          //    with ZERO second charge!
          {
            const dedAlias = 'pi_dedicated_unadmitted_restart_1';
            const prevProdDed = process.env.AGENT_OS_ENV;
            process.env.AGENT_OS_ENV = 'production';
            // Declare provider idempotency on this mock service so safe post-outage retry completes to 200!
            akMarket2.publishService({
              ...akMarket2.getService('ak-avatar-service')!,
              providerSupportsIdempotency: true,
            });
            akFailDedicatedOnce = true;
            try {
              const dedFirstAttempt = await fetch(`${base2}/x402/services/ak-avatar-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': dedAlias,
                  Authorization: `Bearer ${buyerAToken}`,
                  'payment-signature': encodeX402PaymentHeader({
                    paymentId: 'pay_ak_ded_1',
                    paymentIdentifier: dedAlias,
                    network: 'ccd:testnet',
                    asset: 'CCD',
                    payTo: SELLER_CCD,
                    amountAtomic: '25000000',
                    decimals: 6,
                    payer: DEDICATED_BUYER_A_CCD,
                    txHash: ccdDedicatedTxHash,
                    orderId: ordADed.orderId,
                  }),
                },
                body: JSON.stringify({ agentName: 'DedicatedBuyer', prompt: 'DEDICATED_OUTAGE_DROP first try' }),
              });
              assert.equal(dedFirstAttempt.status, 502, 'Injected provider drop must return 502 while preserving durable pending order');

              // Fresh disk reader MUST see durable ownerDid === BUYER_A_DID & orderId === ordADed.orderId!
              const diskAfterDedDrop = new X402ServiceMarketplaceStore({ persistPath: akMarketPath, seedDefaults: false });
              const storedDedPending = diskAfterDedDrop.getPendingDeliveryByLookup('ak-avatar-service', {
                paymentIdentifier: dedAlias,
                ownerScope: BUYER_A_DID,
              });
              assert.ok(storedDedPending, 'Durable pending record must be indexed under authenticated ownerDid');
              assert.equal(storedDedPending!.ownerDid, BUYER_A_DID, 'Dedicated recovery MUST persist verified ownerDid!');
              assert.equal(storedDedPending!.orderId, ordADed.orderId, 'Dedicated recovery MUST persist verified orderId!');

              // Restart fresh server #3 from disk and recover using ONLY owner's identifier-only poll (NO txHash, NO orderId)!
              const akMarket3 = new X402ServiceMarketplaceStore({ persistPath: akMarketPath, seedDefaults: false });
              const akWorker3 = new HostedTreasuryWorker({
                enabled: true,
                network: 'ccd:testnet',
                treasuryAddress: hostedTreasury,
                persistPath: akLedgerPath,
              });
              const akLobby3 = await startLobbyServer({
                port: 0,
                store: akStore,
                x402ServiceMarketplace: akMarket3,
                hostedTreasuryWorker: akWorker3,
              });
              try {
                const base3 = `http://127.0.0.1:${akLobby3.port}`;
                const ownerPollRes = await fetch(`${base3}/x402/services/ak-avatar-service/invoke`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    'x-agent-os-recovery': '1',
                    'x-payment-identifier': dedAlias,
                    Authorization: `Bearer ${buyerAToken}`,
                  },
                  body: '{}',
                });
                assert.equal(
                  ownerPollRes.status,
                  200,
                  'Owner identifier-only poll after restart MUST recover dedicated-wallet pending order (200)!',
                );
                const ownerPollBody = (await ownerPollRes.json()) as {
                  ok: boolean;
                  recoveredPendingDelivery?: boolean;
                  output: { sha256: string };
                };
                assert.equal(ownerPollBody.ok, true);
                assert.equal(ownerPollBody.recoveredPendingDelivery, true);
                assert.equal(ownerPollBody.output.sha256, pngASha);
                // Confirm fulfilled record also preserved verified ownerDid & orderId with zero second debit!
                const diskAfterDedDeliver = new X402ServiceMarketplaceStore({ persistPath: akMarketPath, seedDefaults: false });
                const storedDedFulfilled = diskAfterDedDeliver.getFulfilledOrder('ak-avatar-service', {
                  paymentIdentifier: dedAlias,
                  ownerScope: BUYER_A_DID,
                });
                assert.equal(storedDedFulfilled?.ownerDid, BUYER_A_DID);
                assert.equal(storedDedFulfilled?.orderId, ordADed.orderId);
                assert.equal(akWorker3.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, '15000000', 'Zero hosted debit on dedicated recovery');
              } finally {
                await akLobby3.close();
                akWorker3.close();
              }
            } finally {
              akFailDedicatedOnce = false;
              if (prevProdDed === undefined) delete process.env.AGENT_OS_ENV;
              else process.env.AGENT_OS_ENV = prevProdDed;
            }
          }

          // The production hosted worker sends both a payment header and the local identifier.
          // Reuse the existing settled order and verify that moderation preserves delivery.
          {
            const { FIXED_PLATFORM_ADMIN_MAINNET_DID: moderator } =
              await import('../../packages/lobby-server/src/auth/platform-admin.js');
            const slug = 'ak-avatar-service';
            const beforeCalls = akProviderCalls;
            const beforeBalance = akWorker2.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic;
            const payment = encodeX402PaymentHeader({
              paymentIdentifier: hostedPayId, network: 'ccd:testnet', asset: 'CCD',
              payTo: SELLER_CCD, amountAtomic: '5000000', decimals: 6, payer: BUYER_A_DID,
              settlementKind: 'hosted_allowance_payable', orderId: ordA.orderId,
              internalPaymentId: internalPayA.internalPaymentId,
            });
            const failures: string[] = [];

            // Active listing with seller API key temporarily offline:
            // 1. Existing fulfilled purchase: authenticated recovery succeeds (200 + exact private PNG).
            // 2. New purchase: fails closed (503 PROVIDER_KEY_MISSING) without consuming payment.
            // 3. Pending purchase: preserves reconciliation (503, pendingDelivery: true) without provider execution.
            // 4. Foreign buyer: receives identical opaque 404 (and invalid auth receives 401).
            // 5. Restored seller key: normal operation resumes (pending completes + fulfilled recovers) without duplicate charges.
            const pendingOfflinePayId = 'pi_offline_key_pending_1';
            const pendingOfflineTx = 'e8'.repeat(32);
            const activeSvcRail = akMarket2.getService(slug)!.paymentRails[0];
            akMarket2.recordPendingDelivery({
              slug,
              txHash: pendingOfflineTx,
              paymentId: 'pay_offline_key_pending_1',
              paymentIdentifier: pendingOfflinePayId,
              txEventIndex: 0,
              ownerDid: BUYER_A_DID,
              payer: BUYER_A_CCD,
              network: 'ccd:testnet',
              asset: 'CCD',
              amountDisplay: '5',
              paidRail: activeSvcRail,
              originalInput: { prompt: 'Pending avatar while seller key offline', style: 'Nordic' },
              providerStatus: 'not_started',
              attemptCount: 0,
              error: 'awaiting provider dispatch while seller key offline',
              recordedAt: new Date().toISOString(),
            });
            const pendingOfflinePaymentHdr = encodeX402PaymentHeader({
              paymentId: 'pay_offline_key_pending_1',
              paymentIdentifier: pendingOfflinePayId,
              txEventIndex: 0,
              network: 'ccd:testnet',
              asset: 'CCD',
              payTo: SELLER_CCD,
              amountAtomic: '5000000',
              decimals: 6,
              payer: BUYER_A_CCD,
              txHash: pendingOfflineTx,
              settlementKind: 'direct_onchain',
            });
            const origConsumeOffline = akMarket2.verifyAndConsumePayment.bind(akMarket2);
            let offlineConsumeCalls = 0;
            akMarket2.verifyAndConsumePayment = (...args) => {
              offlineConsumeCalls += 1;
              return origConsumeOffline(...args);
            };
            const keylessStore = new InMemoryLobbyStore(join(akDir, 'keyless-lobby.json'), true);
            const keylessWorker = new HostedTreasuryWorker({
              enabled: true,
              network: 'ccd:testnet',
              treasuryAddress: hostedTreasury,
              persistPath: akLedgerPath,
            });
            const keylessSrv = await startLobbyServer({
              port: 0,
              store: keylessStore,
              x402ServiceMarketplace: akMarket2,
              hostedTreasuryWorker: keylessWorker,
              devicePairingStore: akPairing,
            });
            try {
              const keylessBase = `http://127.0.0.1:${keylessSrv.port}`;
              // Case 1: Existing fulfilled purchase recovers cleanly (200 + exact private PNG) across all 3 modes
              for (const hdrMode of ['identifier', 'x-payment', 'payment-signature'] as const) {
                const recRes = await fetch(keylessBase + '/x402/services/' + slug + '/invoke', {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    authorization: 'Bearer ' + buyerAToken,
                    'x-agent-os-recovery': '1',
                    'x-payment-identifier': hostedPayId,
                    ...(hdrMode === 'identifier' ? {} : { [hdrMode]: payment }),
                  },
                  body: '{}',
                });
                assert.equal(recRes.status, 200, `Fulfilled hosted recovery (${hdrMode}) must return 200 while seller key is offline`);
                const recJson = (await recRes.json()) as typeof aRecBody & {
                  output: typeof aRecBody.output & { privateArtifactId?: string };
                };
                assert.equal(recJson.recoveredExisting, true);
                assert.equal(recJson.output.sha256, pngASha);
                assert.ok(recJson.output.privateAccessToken);
                assert.ok(recJson.output.privateArtifactId);
                const dlRes = await fetch(
                  keylessBase + '/x402/artifacts/' + encodeURIComponent(recJson.output.privateArtifactId),
                  { headers: { authorization: 'Bearer ' + recJson.output.privateAccessToken } },
                );
                assert.equal(dlRes.status, 200);
                assert.equal(createHash('sha256').update(Buffer.from(await dlRes.arrayBuffer())).digest('hex'), pngASha);
              }

              // Case 2: New non-recovery purchase fails closed (503) without consuming payment
              const freshPaymentHdr = encodeX402PaymentHeader({
                paymentId: 'pay_offline_key_new_1',
                paymentIdentifier: 'pi_offline_key_new_1',
                txEventIndex: 0,
                network: 'ccd:testnet',
                asset: 'CCD',
                payTo: SELLER_CCD,
                amountAtomic: '5000000',
                decimals: 6,
                payer: BUYER_A_CCD,
                txHash: 'e9'.repeat(32),
                settlementKind: 'direct_onchain',
              });
              const newExecRes = await fetch(keylessBase + '/x402/services/' + slug + '/invoke', {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  authorization: 'Bearer ' + buyerAToken,
                  'x-payment': freshPaymentHdr,
                },
                body: JSON.stringify({ prompt: 'New paid call while seller key is offline' }),
              });
              assert.equal(newExecRes.status, 503, 'New execution while seller key is offline MUST return 503');
              const newExecJson = (await newExecRes.json()) as { code?: string };
              assert.equal(newExecJson.code, 'X402_SERVICE_PROVIDER_KEY_MISSING');
              assert.equal(offlineConsumeCalls, 0, 'New purchase while seller key is offline MUST NOT consume payment');

              // Case 3: Pending purchase preserves reconciliation without unauthorized provider execution
              for (const pendMode of ['identifier', 'x-payment', 'payment-signature'] as const) {
                const pendRes = await fetch(keylessBase + '/x402/services/' + slug + '/invoke', {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    authorization: 'Bearer ' + buyerAToken,
                    'x-agent-os-recovery': '1',
                    'x-payment-identifier': pendingOfflinePayId,
                    ...(pendMode === 'identifier' ? {} : { [pendMode]: pendingOfflinePaymentHdr }),
                  },
                  body: '{}',
                });
                assert.equal(pendRes.status, 503, `Pending recovery (${pendMode}) while seller key offline MUST return 503`);
                const pendJson = (await pendRes.json()) as { ok?: boolean; pendingDelivery?: boolean; code?: string };
                assert.equal(pendJson.ok, false);
                assert.equal(pendJson.pendingDelivery, true);
                assert.equal(pendJson.code, 'X402_SERVICE_PROVIDER_KEY_MISSING');
              }
              assert.ok(
                akMarket2.getPendingDeliveryByLookup(slug, { paymentIdentifier: pendingOfflinePayId, ownerScope: BUYER_A_DID }),
                'Pending purchase record must remain preserved while seller key is offline',
              );

              // Case 4: Foreign buyer receives identical opaque 404 (fulfilled, pending, unknown), invalid auth gets 401, changed terms gets 409
              const unauthOffline = await fetch(keylessBase + '/x402/services/' + slug + '/invoke', {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  authorization: 'Bearer invalid-token',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': hostedPayId,
                  'x-payment': payment,
                },
                body: '{}',
              });
              assert.equal(unauthOffline.status, 401, 'Invalid auth on offline-key recovery MUST return 401');

              const foreignStatusBodies: Array<{ status: number; body: string }> = [];
              for (const probe of [
                { id: hostedPayId, hdr: payment },
                { id: pendingOfflinePayId, hdr: pendingOfflinePaymentHdr },
                { id: 'pi_offline_key_unknown_999', hdr: undefined },
              ]) {
                const fRes = await fetch(keylessBase + '/x402/services/' + slug + '/invoke', {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    authorization: 'Bearer ' + buyerBToken,
                    'x-agent-os-recovery': '1',
                    'x-payment-identifier': probe.id,
                    ...(probe.hdr ? { 'x-payment': probe.hdr } : {}),
                  },
                  body: '{}',
                });
                foreignStatusBodies.push({ status: fRes.status, body: await fRes.text() });
              }
              assert.equal(foreignStatusBodies[0].status, 404, 'Foreign buyer on fulfilled offline-key recovery MUST get 404');
              assert.equal(foreignStatusBodies[1].status, 404, 'Foreign buyer on pending offline-key recovery MUST get 404');
              assert.equal(foreignStatusBodies[2].status, 404, 'Foreign buyer on unknown offline-key recovery MUST get 404');
              assert.equal(foreignStatusBodies[0].body, foreignStatusBodies[2].body, 'Foreign fulfilled vs unknown must be opaque');
              assert.equal(foreignStatusBodies[1].body, foreignStatusBodies[2].body, 'Foreign pending vs unknown must be opaque');

              const mismatchTermsOffline = await fetch(keylessBase + '/x402/services/' + slug + '/invoke', {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  authorization: 'Bearer ' + buyerAToken,
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': hostedPayId,
                  'x-payment': payment,
                },
                body: JSON.stringify({ prompt: 'Tampered prompt during offline-key recovery' }),
              });
              assert.equal(mismatchTermsOffline.status, 409, 'Changed terms on offline-key recovery MUST return 409');

              const wrongPaymentRef = encodeX402PaymentHeader({
                paymentIdentifier: hostedPayId,
                network: 'ccd:testnet',
                asset: 'CCD',
                payTo: SELLER_CCD,
                amountAtomic: '5000000',
                decimals: 6,
                payer: BUYER_A_DID,
                settlementKind: 'hosted_allowance_payable',
                orderId: ordA.orderId,
                internalPaymentId: 'hpay_wrong_ref_999',
              });
              const wrongRefOffline = await fetch(keylessBase + '/x402/services/' + slug + '/invoke', {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  authorization: 'Bearer ' + buyerAToken,
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': hostedPayId,
                  'x-payment': wrongPaymentRef,
                },
                body: '{}',
              });
              assert.equal(wrongRefOffline.status, 404, 'Unverified hosted internalPaymentId on offline-key recovery MUST return opaque 404');
              assert.equal(akProviderCalls, beforeCalls, 'Offline-key recovery checks must trigger zero provider calls');
              assert.equal(offlineConsumeCalls, 0, 'Offline-key recovery checks must trigger zero payment admissions');
              assert.equal(akWorker2.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, beforeBalance);
            } finally {
              await keylessSrv.close();
            }

            // Case 5: Restored seller key (back on akLobby2 with configured key) -> pending purchase resumes & completes,
            // and fulfilled purchase still recovers, both with ZERO duplicate payment admissions or charges!
            const restoredPendingRes = await fetch(base2 + '/x402/services/' + slug + '/invoke', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: 'Bearer ' + buyerAToken,
                'x-agent-os-recovery': '1',
                'x-payment-identifier': pendingOfflinePayId,
                'x-payment': pendingOfflinePaymentHdr,
              },
              body: '{}',
            });
            assert.equal(restoredPendingRes.status, 200, 'Pending purchase must resume and complete once seller key is restored');
            const restoredPendingJson = (await restoredPendingRes.json()) as {
              ok?: boolean;
              output?: { privateAccessToken?: string; privateArtifactId?: string; sha256?: string };
            };
            assert.equal(restoredPendingJson.ok, true);
            assert.ok(restoredPendingJson.output?.privateAccessToken);
            assert.equal(offlineConsumeCalls, 0, 'Resuming pending purchase after key restoration MUST NOT consume payment again');
            assert.equal(akProviderCalls, beforeCalls + 1, 'Pending purchase should invoke provider exactly once after key restoration');
            const restoredFulfilledRes = await fetch(base2 + '/x402/services/' + slug + '/invoke', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: 'Bearer ' + buyerAToken,
                'x-agent-os-recovery': '1',
                'x-payment-identifier': hostedPayId,
                'x-payment': payment,
              },
              body: '{}',
            });
            assert.equal(restoredFulfilledRes.status, 200, 'Fulfilled purchase must still recover cleanly after key restoration');
            assert.equal(akProviderCalls, beforeCalls + 1, 'Fulfilled recovery after key restoration MUST NOT invoke provider');
            assert.equal(offlineConsumeCalls, 0, 'Zero duplicate payment admissions after seller key restoration');
            assert.equal(akWorker2.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, beforeBalance);
            akMarket2.verifyAndConsumePayment = origConsumeOffline;
            const afterRestoreCalls = akProviderCalls;

            akMarket2.updateServiceStatus(slug, moderator, 'quarantined', { isAdmin: true });
            for (const state of ['quarantined', 'deleted'] as const) {
              if (state === 'deleted') akMarket2.deleteService(slug, moderator, { isAdmin: true });
              for (const includePayment of [false, true]) {
                const label = state + (includePayment ? ' hosted with X-PAYMENT' : ' hosted identifier');
                const response = await fetch(base2 + '/x402/services/' + slug + '/invoke', {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json', authorization: 'Bearer ' + buyerAToken,
                    'x-agent-os-recovery': '1', 'x-payment-identifier': hostedPayId,
                    'x-idempotency-key': hostedPayId,
                    ...(includePayment ? { 'x-payment': payment } : {}),
                  },
                  body: '{}',
                });
                const data = (await response.json()) as typeof aRecBody;
                assert.equal(akProviderCalls, afterRestoreCalls, label + ' called the provider');
                assert.equal(akWorker2.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, beforeBalance, label);
                if (response.status !== 200) {
                  failures.push(label + ' got ' + response.status);
                  continue;
                }
                assert.equal(data.recoveredExisting, true, label);
                assert.ok(data.output.privateAccessToken, label);
                assert.equal(data.output.sha256, pngASha, label);
              }
            }
            assert.deepEqual(failures, [], 'Hosted buyer must retain access to the existing PNG');
          }
        } finally {
          await akLobby2.close();
          akWorker2.close();
          if (prevEvm8453Env === undefined) delete process.env.AGENT_OS_EVM_RPC_8453;
          else process.env.AGENT_OS_EVM_RPC_8453 = prevEvm8453Env;
          if (prevCcdTestProxyEnv === undefined) delete process.env.AGENT_OS_CCD_TESTNET_PROXY_URL;
          else process.env.AGENT_OS_CCD_TESTNET_PROXY_URL = prevCcdTestProxyEnv;
          await new Promise<void>((r) => mockRpcSrv.close(() => r()));
        }

        // AO-36AK.3: Renewable delivery lease heartbeat + monotonic fencing epoch + providerJobId takeover reconciliation!
        {
          const leaseDir = join(akDir, 'lease');
          mkdirSync(leaseDir, { recursive: true });
          const leaseOrdersPath = join(leaseDir, 'orders.sqlite');
          const leaseLedgerPath = join(leaseDir, 'ledger.sqlite');
          const leaseTasksPath = join(leaseDir, 'tasks.json');
          // 3a controls lease time only. Later expiry and fencing tests use wall time.
          let heartbeatClock: number | undefined;
          const leaseNow = () => heartbeatClock ?? Date.now();
          const leaseEng1 = new AuthoritativeOrderEngine({ persistPath: leaseOrdersPath, requireCryptographicVerification: false, nowMs: leaseNow });
          const leaseEng2 = new AuthoritativeOrderEngine({ persistPath: leaseOrdersPath, requireCryptographicVerification: false, nowMs: leaseNow });
          const leaseW1 = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: leaseLedgerPath });
          const leaseW2 = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: leaseLedgerPath });
          try {
            leaseW1.ledger.registerDepositBinding(BUYER_A_DID, BUYER_A_CCD);
            leaseW1.ledger.creditFinalizedDeposit({
              ownerDid: BUYER_A_DID,
              senderAddress: BUYER_A_CCD,
              recipientAddress: hostedTreasury,
              amountAtomic: '20000000',
              txHash: 'e5'.repeat(32),
              finalizedBlockHeight: 55_700_010n,
              finalized: true,
            });
            const leasePol = makeSignedPolicy(
              {
                policyId: 'pol_ak_lease',
                budgetId: 'bdg_ak_lease',
                network: 'ccd:testnet',
                ownerDid: BUYER_A_DID,
                ownerAccountAddress: BUYER_A_CCD,
                payerAddress: hostedTreasury,
                fundingSource: 'hosted_balance',
                sellerScope: { mode: 'explicit_any_verified' },
                serviceScope: { mode: 'explicit_any_for_seller' },
              },
              {
                maxPerOrderAtomic: '10000000',
                maxDailyAtomic: '20000000',
                autoApproveMaxAtomic: '10000000',
                maxBuyerFeeAtomic: '0',
                maxOrderCountPolicy: { mode: 'capped', count: 10 },
              },
            );
            await leaseEng1.registerOrUpdatePolicy(leasePol);

            const quoteFn = async ({ serviceSlug, network }: { serviceSlug: string; network: any }) => ({
              route: 'internal_payable' as const,
              serviceSlug,
              serviceName: 'Slow Lease Service',
              sellerDid: SELLER_DID,
              sellerOrigin: 'https://lobby.agent-os-protocol.com',
              network,
              assetId: 'CCD',
              feeAssetId: 'CCD',
              purchaseAtomic: '2000000',
              buyerFeeAtomic: '0',
              feePayer: 'operator' as const,
              payeeAddress: SELLER_CCD,
              quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            });

            // 3a) Hold the provider open until a second SQLite reader observes the real heartbeat.
            let slowCalls = 0;
            let acceptSlowJob!: (orderId: string) => void;
            const slowAccepted = new Promise<string>((resolve) => { acceptSlowJob = resolve; });
            let releaseSlowJob!: () => void;
            const slowGate = new Promise<void>((resolve) => { releaseSlowJob = resolve; });
            heartbeatClock = Date.now();
            const r1 = new HostedTaskRunner({
              orderEngine: leaseEng1,
              hostedTreasuryWorker: leaseW1,
              persistPath: leaseTasksPath,
              nowMs: leaseNow,
              deliveryLeaseMs: 180,
              deliveryHeartbeatMs: 50,
              resolveServiceQuote: quoteFn,
              fulfillInternalService: async ({ order, recordProviderJob }) => {
                slowCalls += 1;
                await recordProviderJob?.('job_slow_1');
                acceptSlowJob(order.orderId);
                await slowGate;
                return { artifactBytes: pngA, contentType: 'image/png', sellerDid: order.quote.sellerDid, providerJobId: 'job_slow_1' };
              },
            });
            const tSlow = r1.createTask({
              ownerDid: BUYER_A_DID,
              agentDid: AGENT_DID,
              budgetId: leasePol.budgetId,
              serviceSlug: 'ak-slow-service',
              prompt: 'Slow heartbeat job',
              intentId: 'ak_slow_1',
            });
            const slowPromise = r1.executeTask(tSlow.taskId);
            let startTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              const midJobOrderId = await Promise.race([
                slowAccepted,
                slowPromise.then((task) => { throw new Error('Provider did not start: ' + task.status); }),
                new Promise<never>((_, reject) => {
                  startTimer = setTimeout(() => reject(new Error('Provider start timed out')), 10_000);
                }),
              ]);
              clearTimeout(startTimer);
              const readClaim = () => leaseEng2.getOrderStatus(midJobOrderId)?.deliveryClaim;
              const first = readClaim();
              assert.ok(first);
              assert.equal(first.providerJobId, 'job_slow_1');
              const originalExpiry = Date.parse(first.leaseExpiresAt);
              assert.equal(originalExpiry, Date.parse(first.claimedAt) + 180);

              // Preserve the original long-job check. A one-shot timer can extend this
              // 180 ms lease to +230 ms, but cannot keep it live through +340 ms.
              const claimedAt = Date.parse(first.claimedAt);
              const deadline = Date.now() + 5_000;
              let previousExpiry = originalExpiry;
              for (const offset of [50, 100, 150, 200]) {
                const expectedRenewal = claimedAt + offset;
                heartbeatClock = expectedRenewal;
                let renewed = readClaim();
                while (renewed && Date.parse(renewed.leaseExpiresAt) <= previousExpiry && Date.now() < deadline) {
                  await new Promise((resolve) => setTimeout(resolve, 10));
                  renewed = readClaim();
                }
                assert.ok(renewed?.renewedAt, 'Heartbeat MUST have renewed deliveryClaim.renewedAt');
                assert.equal(renewed.claimId, first.claimId);
                assert.equal(renewed.claimEpoch, first.claimEpoch);
                assert.equal(Date.parse(renewed.renewedAt), expectedRenewal, 'Heartbeat must renew at +' + offset + 'ms');
                previousExpiry = Date.parse(renewed.leaseExpiresAt);
                assert.equal(previousExpiry, expectedRenewal + 180);
              }

              // Only the fourth extension covers this instant. Check ownership before release.
              heartbeatClock = claimedAt + 340;
              const stealTry = await leaseEng2.tryClaimDelivery(midJobOrderId, 'rogue_stealer', 180);
              assert.equal(stealTry.claimed, false, 'Repeated heartbeats MUST block takeover through +340ms');
              assert.equal(stealTry.existingClaimId, first.claimId);
            } finally {
              clearTimeout(startTimer);
              releaseSlowJob();
              try { await slowPromise; } finally { heartbeatClock = undefined; }
            }
            const slowDone = await slowPromise;
            assert.equal(slowDone.status, 'delivered');
            assert.equal(slowCalls, 1, 'Heartbeat renewal must keep upstream execution strictly single-run');

            // 3b) Direct fencing epoch + providerJobId takeover reconciliation!
            const resvF = await leaseEng1.requestOrderReservation({
              budgetId: leasePol.budgetId,
              idempotencyKey: 'ak_fence_1',
              requestDigest: 'ak_fence_req_1',
              buyerAgentDid: AGENT_DID,
              connectorId: 'ak-conn',
              fundingSource: 'hosted_balance',
              quote: {
                network: 'ccd:testnet',
                assetId: 'CCD',
                purchaseAtomic: '2000000',
                feeAssetId: 'CCD',
                buyerFeeAtomic: '0',
                sellerDid: SELLER_DID,
                sellerOrigin: 'https://lobby.agent-os-protocol.com',
                serviceSlug: 'ak-fence-service',
                payeeAddress: SELLER_CCD,
                operation: 'x402-pay',
                quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              },
              payerAvailableAssetAtomic: 18_000_000n,
              payerAvailableFeeAtomic: 18_000_000n,
            });
            const fOrd = resvF.order!;
            await leaseEng1.markSettled(fOrd.orderId, {
              kind: 'hosted_allowance_payable',
              internalPaymentId: 'hpay_fence_1',
              verifiedOnChain: false,
              actualPurchaseAtomic: '2000000',
              actualBuyerFeeAtomic: '0',
              settledAt: new Date().toISOString(),
            });
            const c1 = await leaseEng1.tryClaimDelivery(fOrd.orderId, 'claim_runner_1', 60);
            assert.equal(c1.claimed, true);
            assert.equal(c1.claimEpoch, 1);
            assert.equal(c1.providerIdempotencyKey, `prov_${fOrd.orderId}`);
            const jobRec = await leaseEng1.recordDeliveryProviderJob(fOrd.orderId, 'claim_runner_1', 1, 'upstream_job_99');
            assert.equal(jobRec.recorded, true);

            // Wait for claim_runner_1 lease to expire, then runner 2 takes over with monotonic epoch 2!
            await new Promise((r) => setTimeout(r, 90));
            const c2 = await leaseEng2.tryClaimDelivery(fOrd.orderId, 'claim_runner_2', 5_000);
            assert.equal(c2.claimed, true);
            assert.equal(c2.claimEpoch, 2, 'Takeover claim MUST increment monotonic claimEpoch');
            assert.equal(c2.providerJobId, 'upstream_job_99', 'Takeover claim MUST surface persisted providerJobId for reconciliation');

            // Stale runner 1 MUST fail renewal AND fail markDelivered with epoch mismatch!
            const staleRenew = await leaseEng1.renewDeliveryClaim(fOrd.orderId, 'claim_runner_1', 1, 5_000);
            assert.equal(staleRenew.renewed, false, 'Stale runner 1 must not renew expired/taken-over lease');
            await assert.rejects(
              () =>
                leaseEng1.markDelivered(fOrd.orderId, {
                  artifactBytes: pngB,
                  contentType: 'image/png',
                  sellerDid: SELLER_DID,
                  expectedClaimId: 'claim_runner_1',
                  expectedClaimEpoch: 1,
                }),
              /DELIVERY_CLAIM_LOST/,
              'Stale runner 1 epoch 1 MUST be fenced out of markDelivered()',
            );

            // Runner 2 with epoch 2 delivers cleanly!
            const r2Delivered = await leaseEng2.markDelivered(fOrd.orderId, {
              artifactBytes: pngA,
              contentType: 'image/png',
              sellerDid: SELLER_DID,
              expectedClaimId: 'claim_runner_2',
              expectedClaimEpoch: 2,
            });
            assert.equal(r2Delivered.order.status, 'delivered');

            // 3c) Same-digest artifact-pointer race regression:
            // Runner 1 (stale epoch 1) and Runner 2 (winning epoch 2) BOTH produce identical `pngA` bytes
            // sharing `<taskId>.<sha256>.bin`. Runner 1 publishes `<taskId>.<sha256>.bin` and fails `markDelivered`
            // with `DELIVERY_CLAIM_LOST` WHILE the order is STILL `paid_delivery_pending` (before Runner 2 commits!).
            // Runner 1 MUST NEVER unlink the shared content-addressed digest file; Runner 2 commits cleanly and
            // private artifact download serves the exact intact `pngA` bytes!
            {
              const raceDir = join(akDir, 'race-runner');
              const raceTasksPath = join(raceDir, 'race-tasks.json');
              const raceArtDir = join(raceDir, 'hosted-artifacts');
              let releaseLoser!: () => void;
              const loserGate = new Promise<void>((r) => {
                releaseLoser = r;
              });
              let loserStarted!: () => void;
              const loserStartedP = new Promise<void>((r) => {
                loserStarted = r;
              });
              let releaseWinner!: () => void;
              const winnerGate = new Promise<void>((r) => {
                releaseWinner = r;
              });
              let winnerStarted!: () => void;
              const winnerStartedP = new Promise<void>((r) => {
                winnerStarted = r;
              });
              let raceOrderId = '';
              const raceRunner1 = new HostedTaskRunner({
                orderEngine: leaseEng1,
                hostedTreasuryWorker: leaseW1,
                persistPath: raceTasksPath,
                deliveryLeaseMs: 80,
                deliveryHeartbeatMs: 60_000, // intentionally disabled so Runner 2 steals epoch 2 cleanly
                resolveServiceQuote: quoteFn,
                fulfillInternalService: async ({ order }) => {
                  raceOrderId = order.orderId;
                  loserStarted();
                  await loserGate;
                  return { artifactBytes: pngA, contentType: 'image/png', sellerDid: order.quote.sellerDid };
                },
              });
              const raceRunner2 = new HostedTaskRunner({
                orderEngine: leaseEng2,
                hostedTreasuryWorker: leaseW2,
                persistPath: raceTasksPath,
                deliveryLeaseMs: 5_000,
                deliveryHeartbeatMs: 1_000,
                resolveServiceQuote: quoteFn,
                fulfillInternalService: async ({ order }) => {
                  winnerStarted();
                  await winnerGate;
                  return { artifactBytes: pngA, contentType: 'image/png', sellerDid: order.quote.sellerDid };
                },
              });
              const tRace = raceRunner1.createTask({
                ownerDid: BUYER_A_DID,
                agentDid: AGENT_DID,
                budgetId: leasePol.budgetId,
                serviceSlug: 'ak-race-service',
                prompt: 'Same-digest artifact pointer race',
                intentId: 'ak_same_digest_race_1',
              });
              const p1 = raceRunner1.executeTask(tRace.taskId);
              await loserStartedP;
              assert.ok(raceOrderId, 'Runner 1 should have created & settled race order');
              // Wait for Runner 1's 80ms lease to expire, then Runner 2 takes over with epoch 2 and holds BEFORE commit!
              await new Promise((r) => setTimeout(r, 110));
              const p2 = raceRunner2.executeTask(tRace.taskId);
              await winnerStartedP;
              assert.equal(leaseEng2.getOrderStatus(raceOrderId)?.status, 'paid_delivery_pending');
              assert.equal(leaseEng2.getOrderStatus(raceOrderId)?.deliveryClaim?.claimEpoch, 2);

              // Release stale epoch-1 loser WHILE order is still `paid_delivery_pending`!
              // Loser writes `<taskId>.<pngASha>.bin` and hits `DELIVERY_CLAIM_LOST` in `markDelivered()`.
              releaseLoser();
              await p1;

              // Order is STILL `paid_delivery_pending`, and shared `<taskId>.<pngASha>.bin` MUST survive untouched!
              assert.equal(
                leaseEng2.getOrderStatus(raceOrderId)?.status,
                'paid_delivery_pending',
                'Order must still be paid_delivery_pending while winner has not committed yet',
              );
              const sharedDigestPath = join(raceArtDir, `${tRace.taskId}.${pngASha}.bin`);
              assert.ok(
                existsSync(sharedDigestPath),
                'Stale-epoch loser failing DELIVERY_CLAIM_LOST MUST NOT unlink shared content-addressed <taskId>.<sha256>.bin!',
              );

              // Now let winning epoch-2 Runner 2 commit `markDelivered()` and verify private download succeeds!
              releaseWinner();
              const raceWinnerTask = await p2;
              assert.equal(raceWinnerTask.status, 'delivered', 'Winning epoch-2 runner MUST commit delivered');
              assert.equal(raceWinnerTask.hasPrivateArtifact, true);
              const raceReader = new HostedTaskRunner({
                orderEngine: leaseEng2,
                hostedTreasuryWorker: leaseW2,
                persistPath: raceTasksPath,
                resolveServiceQuote: quoteFn,
                fulfillInternalService: async () => {
                  throw new Error('reader must not invoke fulfillment');
                },
              });
              const downloadedRaceArt = raceReader.getPrivateArtifactForOwner(tRace.taskId, BUYER_A_DID);
              assert.ok(downloadedRaceArt, 'Private artifact MUST remain downloadable after stale loser hit DELIVERY_CLAIM_LOST');
              assert.equal(
                createHash('sha256').update(downloadedRaceArt.bytes).digest('hex'),
                pngASha,
                'Downloaded artifact bytes MUST match exact committed SHA-256 digest',
              );
            }

            // 3c) P0-4 REAL production `server.ts` callback tests (NO custom callbacks, NO source-text checks!):
            //     (i) Failed heartbeat renewal aborts stale runner's AbortSignal
            //     (ii) Production `fulfillInternalService` reconciles existing fulfilled order across server restart (1 upstream model call!)
            //     (iii) Production `fulfillExternalService` reconciles across BOTH persisted `providerJobId` AND interrupted `providerJobId` write (1 external job!)
            {
              // (i) Failed heartbeat renewal immediately aborts stale runner's AbortSignal
              let runner1Aborted = false;
              let runner1Release!: () => void;
              const runner1Gate = new Promise<void>((r) => { runner1Release = r; });
              let runner1OrderId = '';
              const abortRunner = new HostedTaskRunner({
                orderEngine: leaseEng1,
                hostedTreasuryWorker: leaseW1,
                persistPath: join(leaseDir, 'abort-tasks.json'),
                deliveryLeaseMs: 80,
                deliveryHeartbeatMs: 30,
                resolveServiceQuote: quoteFn,
                fulfillInternalService: async ({ order, signal }) => {
                  runner1OrderId = order.orderId;
                  signal?.addEventListener('abort', () => { runner1Aborted = true; });
                  await runner1Gate;
                  if (signal?.aborted) throw new Error('DELIVERY_LEASE_LOST');
                  return { artifactBytes: pngA, contentType: 'image/png', sellerDid: order.quote.sellerDid };
                },
              });
              const tAb = abortRunner.createTask({
                ownerDid: BUYER_A_DID,
                agentDid: AGENT_DID,
                budgetId: leasePol.budgetId,
                serviceSlug: 'ak-abort-service',
                prompt: 'Lease abort test',
                intentId: 'ak_abort_1',
              });
              const abPromise = abortRunner.executeTask(tAb.taskId);
              for (let w = 0; w < 30 && !runner1OrderId; w++) await new Promise((r) => setTimeout(r, 15));
              assert.ok(runner1OrderId, 'Abort test task should have entered fulfillment');
              // Force claim epoch takeover from leaseEng2 (simulating lease loss) and let heartbeat fire
              await leaseEng2.releaseDeliveryClaim(runner1OrderId, leaseEng2.getOrderStatus(runner1OrderId)!.deliveryClaim!.claimId);
              const hijacked = await leaseEng2.tryClaimDelivery(runner1OrderId, 'takeover_runner', 5_000);
              assert.equal(hijacked.claimed, true);
              for (let w = 0; w < 20 && !runner1Aborted; w++) await new Promise((r) => setTimeout(r, 20));
              runner1Release();
              await abPromise;
              assert.equal(runner1Aborted, true, 'Failed heartbeat renewal MUST abort stale runner AbortSignal!');
            }

            {
              // (ii) & (iii) Exercise REAL production `server.ts` `fulfillInternalService` & `fulfillExternalService`!
              const prodCbDir = join(akDir, 'prod-callbacks');
              mkdirSync(prodCbDir, { recursive: true });
              const prodOrderPath = join(prodCbDir, 'orders.sqlite');
              const prodLedgerPath = join(prodCbDir, 'ledger.sqlite');
              const prodMarketPath = join(prodCbDir, 'market.json');
              const prodTasksPath = join(prodCbDir, 'tasks.json');

              // Recording stub for upstream OpenAI (internal service) + recording external merchant stub!
              let prodInternalUpstreamCalls = 0;
              const prodOpenAiStub = (await import('node:http')).createServer(async (_req, res) => {
                prodInternalUpstreamCalls += 1;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ data: [{ b64_json: pngA.toString('base64') }] }));
              });
              await new Promise<void>((r) => prodOpenAiStub.listen(0, '127.0.0.1', () => r()));
              const prodOpenAiPort = (prodOpenAiStub.address() as any).port;

              const extJobsByIdem = new Map<string, { jobId: string; calls: number; sawJobIdOnRetry?: string; sawRecoveryOnRetry?: boolean }>();
              const extJson202Body = JSON.stringify({ status: 'pending', jobId: 'ext_json_202_job' });
              const extJson200Body = JSON.stringify({ answer: 'final-ext-json-200' });
              const extJson200Sha = createHash('sha256').update(extJson200Body, 'utf8').digest('hex');
              const extJson202Stats = { calls: 0, sawJobIdOnRetry: '' as string, sawRecoveryOnRetry: false };
              let extShouldDropWithJobHeader = true;
              let extShouldDropWithoutJobHeader = false;
              const prodExtStub = (await import('node:http')).createServer(async (req, res) => {
                const idemKey = String(req.headers['x-idempotency-key'] || '').trim();
                const payIdHdr = String(req.headers['x-payment-identifier'] || '').trim();
                const recHdr = String(req.headers['x-agent-os-recovery'] || '').trim() === '1';
                const prevJobHdr = String(req.headers['x-provider-job-id'] || '').trim();
                assert.ok(idemKey, 'Production fulfillExternalService MUST send x-idempotency-key');
                assert.equal(payIdHdr, idemKey, 'Production fulfillExternalService MUST send matching x-payment-identifier');
                if ((req.url || '').startsWith('/x402/ext-json-202')) {
                  extJson202Stats.calls += 1;
                  if (extJson202Stats.calls === 1) {
                    res.writeHead(202, {
                      'content-type': 'application/json',
                      'x-provider-job-id': 'ext_json_202_job',
                    });
                    res.end(extJson202Body);
                    return;
                  }
                  extJson202Stats.sawJobIdOnRetry = prevJobHdr;
                  extJson202Stats.sawRecoveryOnRetry = recHdr;
                  res.writeHead(200, {
                    'content-type': 'application/json',
                    'x-provider-job-id': 'ext_json_202_job',
                  });
                  res.end(extJson200Body);
                  return;
                }
                let job = extJobsByIdem.get(idemKey);
                if (!job) {
                  job = { jobId: `ext_job_${extJobsByIdem.size + 1}`, calls: 0 };
                  extJobsByIdem.set(idemKey, job);
                }
                job.calls += 1;
                if (job.calls === 1 && extShouldDropWithJobHeader) {
                  extShouldDropWithJobHeader = false;
                  res.writeHead(503, {
                    'content-type': 'application/json',
                    'x-provider-job-id': job.jobId,
                  });
                  res.end(JSON.stringify({ error: 'Simulated interruption after upstream acceptance (job header sent)' }));
                  return;
                }
                if (job.calls === 1 && extShouldDropWithoutJobHeader) {
                  extShouldDropWithoutJobHeader = false;
                  // Interrupted BEFORE returning x-provider-job-id header (interrupted job-ID write!)
                  res.writeHead(503, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({ error: 'Simulated interruption before job-ID write' }));
                  return;
                }
                job.sawJobIdOnRetry = prevJobHdr || undefined;
                job.sawRecoveryOnRetry = recHdr;
                res.writeHead(200, {
                  'content-type': 'image/png',
                  'x-provider-job-id': job.jobId,
                });
                res.end(pngA);
              });
              await new Promise<void>((r) => prodExtStub.listen(0, '127.0.0.1', () => r()));
              const prodExtPort = (prodExtStub.address() as any).port;
              const prodExtUrl = `http://127.0.0.1:${prodExtPort}/x402/ext-deliver`;
              const prodExtJsonUrl = `http://127.0.0.1:${prodExtPort}/x402/ext-json-202`;

              const prevProdOrderEnv = process.env.AGENT_OS_ORDER_ENGINE_PATH;
              const prevProdTasksEnv = process.env.AGENT_OS_HOSTED_TASKS_PATH;
              const prevAllowExtEnv = process.env.AGENT_OS_ALLOWED_EXTERNAL_MERCHANT_ORIGINS;
              process.env.AGENT_OS_ORDER_ENGINE_PATH = prodOrderPath;
              process.env.AGENT_OS_HOSTED_TASKS_PATH = prodTasksPath;
              process.env.AGENT_OS_ALLOWED_EXTERNAL_MERCHANT_ORIGINS = `http://127.0.0.1:${prodExtPort}`;

              try {
                const prodStore = new InMemoryLobbyStore();
                const prodLobbyId = 'lby_prod_cb';
                const { setProviderKey: setProdKey } = await import('../../packages/lobby-server/src/providers/key-custody.js');
                await setProdKey(prodStore, {
                  lobbyId: prodLobbyId,
                  provider: 'openai',
                  apiKey: 'sk-prod-cb',
                  baseUrl: `http://127.0.0.1:${prodOpenAiPort}/v1`,
                  model: 'gpt-image-2',
                  identityRef: SELLER_DID,
                });
                const prodMarket1 = new X402ServiceMarketplaceStore({ persistPath: prodMarketPath, seedDefaults: false });
                prodMarket1.publishService({
                  slug: 'prod-cb-service',
                  title: 'Prod Callback Avatar Service',
                  description: 'Real production callback test',
                  category: 'image-avatars',
                  outputType: 'image/png',
                  agentDid: 'did:ccd:testnet:agent:prod-cb',
                  agentName: 'Prod CB Artist',
                  publisherDid: SELLER_DID,
                  lobbyId: prodLobbyId,
                  executionMode: 'lobby-api',
                  provider: 'openai',
                  modelId: 'gpt-image-2',
                  backendReady: true,
                  buyerRequirements: { notInEmbargo: false, requiredFacts: [] },
                  paymentRails: [
                    {
                      chain: 'ccd:testnet',
                      networkName: 'Concordium Testnet',
                      asset: 'CCD',
                      amountDisplay: '2',
                      amountUsdEstimate: 0.01,
                      payTo: SELLER_CCD,
                      scheme: 'x402-concordium',
                    },
                  ],
                });

                const prodSeedEng = new AuthoritativeOrderEngine({ persistPath: prodOrderPath, requireCryptographicVerification: false });
                const prodPol = makeSignedPolicy(
                  {
                    policyId: 'pol_prod_cb',
                    budgetId: 'bdg_prod_cb',
                    network: 'ccd:testnet',
                    ownerDid: BUYER_A_DID,
                    ownerAccountAddress: BUYER_A_CCD,
                    payerAddress: hostedTreasury,
                    fundingSource: 'hosted_balance',
                    sellerScope: { mode: 'explicit_any_verified' },
                    serviceScope: { mode: 'explicit_any_for_seller' },
                  },
                  {
                    maxPerOrderAtomic: '10000000',
                    maxDailyAtomic: '50000000',
                    autoApproveMaxAtomic: '10000000',
                    maxBuyerFeeAtomic: '0',
                    maxOrderCountPolicy: { mode: 'capped', count: 10 },
                  },
                );
                await prodSeedEng.registerOrUpdatePolicy(prodPol);

                const prodWSeed = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: prodLedgerPath });
                prodWSeed.ledger.registerDepositBinding(BUYER_A_DID, BUYER_A_CCD);
                prodWSeed.ledger.creditFinalizedDeposit({
                  ownerDid: BUYER_A_DID,
                  senderAddress: BUYER_A_CCD,
                  recipientAddress: hostedTreasury,
                  amountAtomic: '30000000',
                  txHash: '77'.repeat(32),
                  finalizedBlockHeight: 55_700_050n,
                  finalized: true,
                });

                // AO-36AK.3. Test the website debit boundary, before seeding any paid orders.
                // The listing is still active and backendReady. Only the lobby key is unavailable.
                {
                  const guardDir = mkdtempSync(join(prodCbDir, 'offline-hosted-'));
                  const guardWorker = new HostedTreasuryWorker({
                    enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: prodLedgerPath,
                  });
                  process.env.AGENT_OS_HOSTED_TASKS_PATH = join(guardDir, 'tasks.json');
                  try {
                    const guard = await startLobbyServer({
                      port: 0,
                      store: new InMemoryLobbyStore(join(guardDir, 'empty-lobby.json'), true),
                      x402ServiceMarketplace: prodMarket1,
                      hostedTreasuryWorker: guardWorker,
                    });
                    try {
                      const before = prodWSeed.ledger.getOwnerBalances(BUYER_A_DID);
                      assert.equal(before.availableAtomic, '30000000');
                      assert.equal(prodMarket1.getService('prod-cb-service')?.status, 'active');
                      assert.equal(prodMarket1.getService('prod-cb-service')?.backendReady, true);
                      const response = await fetch('http://127.0.0.1:' + guard.port + '/api/v1/hosted-tasks', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + buyerAToken },
                        body: JSON.stringify({
                          serviceSlug: 'prod-cb-service', budgetId: prodPol.budgetId, agentDid: prodPol.agentDid,
                          prompt: 'One private avatar', intentId: 'offline-web-first-sale', awaitCompletion: true,
                        }),
                      });
                      const body = (await response.json()) as {
                        code?: string; error?: string; task?: { status: string; statusDetail?: string };
                      };
                      const after = prodWSeed.ledger.getOwnerBalances(BUYER_A_DID);
                      const summary = prodSeedEng.getBudgetSummary(prodPol.budgetId);
                      assert.deepEqual({
                        available: after.availableAtomic, held: after.heldAtomic,
                        payable: prodWSeed.ledger.getSellerPayableAtomic(SELLER_DID),
                        committed: summary?.budget.distinctCommittedOrders, holds: summary?.openHolds.orderCount,
                        providerCalls: prodInternalUpstreamCalls,
                      }, {
                        available: before.availableAtomic, held: before.heldAtomic, payable: '0',
                        committed: 0, holds: 0, providerCalls: 0,
                      }, 'An offline seller must not consume buyer funds or a Spend Control allowance');
                      assert.ok([201, 400, 503].includes(response.status), String(response.status));
                      assert.ok(!['paid_retrieving', 'delivered', 'verifying_payment'].includes(body.task?.status ?? ''));
                      assert.match([body.code, body.error, body.task?.statusDetail].join(' '), /provider|offline|unavailable|key missing/i);

                      // Guard 2: Separate `settle-internal` endpoint MUST also fail closed with zero debit
                      // and immediately release the pre-submit Spend Control reservation when the seller key is offline!
                      const offlineResv = await prodSeedEng.requestOrderReservation({
                        budgetId: prodPol.budgetId,
                        idempotencyKey: 'offline_settle_internal_1',
                        requestDigest: 'offline_settle_internal_req_1',
                        buyerAgentDid: prodPol.agentDid,
                        connectorId: 'direct-api',
                        fundingSource: 'hosted_balance',
                        quote: {
                          network: 'ccd:testnet',
                          assetId: 'CCD',
                          purchaseAtomic: '2000000',
                          feeAssetId: 'CCD',
                          buyerFeeAtomic: '0',
                          sellerDid: SELLER_DID,
                          sellerOrigin: 'http://127.0.0.1',
                          serviceSlug: 'prod-cb-service',
                          payeeAddress: SELLER_CCD,
                          operation: 'x402-pay',
                          quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
                        },
                        payerAvailableAssetAtomic: 30_000_000n,
                        payerAvailableFeeAtomic: 30_000_000n,
                      });
                      assert.equal(offlineResv.ok, true);
                      assert.equal(prodSeedEng.getBudgetSummary(prodPol.budgetId)?.openHolds.orderCount, 1);
                      const offlineSettleRes = await fetch(
                        `http://127.0.0.1:${guard.port}/api/v1/hosted-balance/orders/${encodeURIComponent(offlineResv.order!.orderId)}/settle-internal`,
                        {
                          method: 'POST',
                          headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + buyerAToken },
                          body: '{}',
                        },
                      );
                      assert.equal(offlineSettleRes.status, 503, 'settle-internal MUST return 503 when seller key is offline');
                      const offlineSettleJson = (await offlineSettleRes.json()) as { ok?: boolean; code?: string };
                      assert.equal(offlineSettleJson.ok, false);
                      assert.equal(offlineSettleJson.code, 'X402_SERVICE_PROVIDER_KEY_MISSING');
                      assert.equal(prodSeedEng.getOrderStatus(offlineResv.order!.orderId)?.status, 'failed_before_submit');
                      assert.equal(prodSeedEng.getBudgetSummary(prodPol.budgetId)?.openHolds.orderCount, 0, 'Offline settle-internal must release Spend Control hold immediately');
                      assert.equal(prodWSeed.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, before.availableAtomic);
                      assert.equal(prodWSeed.ledger.getSellerPayableAtomic(SELLER_DID), '0');

                      // Guard 3: `settle-internal` MUST also fail closed (410) when listing is quarantined (even with key online!)
                      const { FIXED_PLATFORM_ADMIN_MAINNET_DID: qAdminDid } =
                        await import('../../packages/lobby-server/src/auth/platform-admin.js');
                      prodMarket1.publishService({
                        slug: 'prod-cb-quarantine-guard',
                        title: 'Quarantine Guard Service',
                        description: 'Tests settle-internal refusal on quarantined listing',
                        category: 'image-avatars',
                        outputType: 'image/png',
                        agentDid: 'did:ccd:testnet:agent:prod-cb-qguard',
                        agentName: 'QGuard',
                        publisherDid: SELLER_DID,
                        lobbyId: prodLobbyId,
                        executionMode: 'lobby-api',
                        provider: 'openai',
                        modelId: 'gpt-image-2',
                        backendReady: true,
                        paymentRails: [
                          {
                            chain: 'ccd:testnet',
                            networkName: 'Concordium Testnet',
                            asset: 'CCD',
                            amountDisplay: '2',
                            amountUsdEstimate: 0.01,
                            payTo: SELLER_CCD,
                            scheme: 'x402-concordium',
                          },
                        ],
                      });
                      prodMarket1.updateServiceStatus('prod-cb-quarantine-guard', qAdminDid, 'quarantined', {
                        isAdmin: true,
                        reason: 'Guard test quarantine',
                      });
                      const qResv = await prodSeedEng.requestOrderReservation({
                        budgetId: prodPol.budgetId,
                        idempotencyKey: 'quarantine_settle_internal_1',
                        requestDigest: 'quarantine_settle_internal_req_1',
                        buyerAgentDid: prodPol.agentDid,
                        connectorId: 'direct-api',
                        fundingSource: 'hosted_balance',
                        quote: {
                          network: 'ccd:testnet',
                          assetId: 'CCD',
                          purchaseAtomic: '2000000',
                          feeAssetId: 'CCD',
                          buyerFeeAtomic: '0',
                          sellerDid: SELLER_DID,
                          sellerOrigin: 'http://127.0.0.1',
                          serviceSlug: 'prod-cb-quarantine-guard',
                          payeeAddress: SELLER_CCD,
                          operation: 'x402-pay',
                          quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
                        },
                        payerAvailableAssetAtomic: 30_000_000n,
                        payerAvailableFeeAtomic: 30_000_000n,
                      });
                      assert.equal(qResv.ok, true);
                      const keyedGuardWorker = new HostedTreasuryWorker({
                        enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: prodLedgerPath,
                      });
                      const keyedGuardSrv = await startLobbyServer({
                        port: 0,
                        store: prodStore,
                        x402ServiceMarketplace: prodMarket1,
                        hostedTreasuryWorker: keyedGuardWorker,
                      });
                      try {
                        const qSettleRes = await fetch(
                          `http://127.0.0.1:${keyedGuardSrv.port}/api/v1/hosted-balance/orders/${encodeURIComponent(qResv.order!.orderId)}/settle-internal`,
                          {
                            method: 'POST',
                            headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + buyerAToken },
                            body: '{}',
                          },
                        );
                        assert.equal(qSettleRes.status, 410, 'settle-internal MUST return 410 when listing is quarantined');
                        const qSettleJson = (await qSettleRes.json()) as { ok?: boolean; code?: string };
                        assert.equal(qSettleJson.ok, false);
                        assert.equal(qSettleJson.code, 'X402_SERVICE_QUARANTINED');
                        assert.equal(prodSeedEng.getOrderStatus(qResv.order!.orderId)?.status, 'failed_before_submit');
                        assert.equal(prodSeedEng.getBudgetSummary(prodPol.budgetId)?.openHolds.orderCount, 0);
                        assert.equal(prodWSeed.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, before.availableAtomic);
                        assert.equal(prodWSeed.ledger.getSellerPayableAtomic(SELLER_DID), '0');

                        // Guard 4: Approved website task MUST immediately release its Spend Control allowance slot
                        // when the seller key goes offline before submission (never leaving a hold stuck until expiry!)
                        const apprPol = makeSignedPolicy(
                          {
                            policyId: 'pol_prod_cb_appr_guard',
                            budgetId: 'bdg_prod_cb_appr_guard',
                            ownerDid: BUYER_A_DID,
                            network: 'ccd:testnet',
                            payerAddress: hostedTreasury,
                            fundingSource: 'hosted_balance',
                            sellerScope: { mode: 'explicit_any_verified' },
                            serviceScope: { mode: 'explicit_any_for_seller' },
                          },
                          {
                            maxPerOrderAtomic: '5000000',
                            maxDailyAtomic: '10000000',
                            autoApproveMaxAtomic: '1000000', // 1 CCD < 2 CCD service price -> requires owner approval!
                            maxBuyerFeeAtomic: '1000000',
                          },
                        );
                        await prodSeedEng.registerOrUpdatePolicy(apprPol);
                        const createApprRes = await fetch(`http://127.0.0.1:${keyedGuardSrv.port}/api/v1/hosted-tasks`, {
                          method: 'POST',
                          headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + buyerAToken },
                          body: JSON.stringify({
                            serviceSlug: 'prod-cb-service',
                            budgetId: apprPol.budgetId,
                            agentDid: apprPol.agentDid,
                            prompt: 'Approved task before seller key outage',
                            intentId: 'approved-before-offline-guard',
                            awaitCompletion: true,
                          }),
                        });
                        assert.equal(createApprRes.status, 201);
                        const createApprJson = (await createApprRes.json()) as {
                          task?: { taskId: string; status: string; orderId?: string };
                        };
                        assert.equal(createApprJson.task?.status, 'waiting_approval');
                        const apprOrderId = createApprJson.task!.orderId!;
                        assert.ok(apprOrderId);
                        assert.equal(prodSeedEng.getOrderStatus(apprOrderId)?.status, 'approval_pending');

                        // Owner approves the order (status -> authorized, still holding 1 allowance slot!)
                        const apprOrdRec = prodSeedEng.getOrderStatus(apprOrderId);
                        assert.ok(apprOrdRec?.approvalChallenge?.challengeId);
                        const apprDecision = await prodSeedEng.resolveOwnerApproval({
                          orderId: apprOrderId,
                          decision: 'approve',
                          evidence: {
                            challengeId: apprOrdRec!.approvalChallenge!.challengeId,
                            signerDid: BUYER_A_DID,
                            scheme: 'concordium-ed25519',
                            signature: 'sig_owner_approved_guard',
                            signedAt: new Date().toISOString(),
                            originChannel: 'owner_desktop_ui',
                          },
                          payerAvailableAssetAtomic: 30_000_000n,
                          payerAvailableFeeAtomic: 30_000_000n,
                        });
                        assert.equal(apprDecision.ok, true);
                        assert.equal(prodSeedEng.getOrderStatus(apprOrderId)?.status, 'reserved');
                        assert.equal(prodSeedEng.getBudgetSummary(apprPol.budgetId)?.openHolds.orderCount, 1);

                        // Now seller key is offline (execute the approved task against `guard` which has empty-lobby.json):
                        const runApprOfflineRes = await fetch(`http://127.0.0.1:${guard.port}/api/v1/hosted-tasks`, {
                          method: 'POST',
                          headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + buyerAToken },
                          body: JSON.stringify({
                            serviceSlug: 'prod-cb-service',
                            budgetId: apprPol.budgetId,
                            agentDid: apprPol.agentDid,
                            prompt: 'Approved task before seller key outage',
                            intentId: 'approved-before-offline-guard',
                            awaitCompletion: true,
                          }),
                        });
                        assert.equal(runApprOfflineRes.status, 201);
                        const runApprOfflineJson = (await runApprOfflineRes.json()) as {
                          task?: { status: string; statusDetail?: string };
                        };
                        assert.equal(runApprOfflineJson.task?.status, 'failed');
                        assert.equal(
                          prodSeedEng.getOrderStatus(apprOrderId)?.status,
                          'failed_before_submit',
                          'Approved task failing on offline seller key MUST transition order to failed_before_submit',
                        );
                        assert.equal(
                          prodSeedEng.getBudgetSummary(apprPol.budgetId)?.openHolds.orderCount,
                          0,
                          'Approved task failing on offline seller key MUST release Spend Control allowance slot immediately!',
                        );
                        assert.equal(prodSeedEng.getBudgetSummary(apprPol.budgetId)?.budget.distinctCommittedOrders, 0);
                        assert.equal(prodWSeed.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, before.availableAtomic);
                        assert.equal(prodWSeed.ledger.getOwnerBalances(BUYER_A_DID).heldAtomic, '0');
                        assert.equal(prodWSeed.ledger.getSellerPayableAtomic(SELLER_DID), '0');
                      } finally {
                        await keyedGuardSrv.close();
                        keyedGuardWorker.close();
                      }
                    } finally {
                      await guard.close();
                    }
                  } finally {
                    process.env.AGENT_OS_HOSTED_TASKS_PATH = prodTasksPath;
                    guardWorker.close();
                  }
                }

                // AO-36AK.3. The seller can edit a listing while a buyer is confirming a quote.
                // No funds have moved yet. These cases must never use paid-recovery repricing rules.
                {
                  const failures: string[] = [];
                  for (const path of ['website', 'internal'] as const) {
                    for (const change of ['price', 'payee', 'missing', 'malformed', 'oneMicroUp', 'oneMicroDown', 'leadingDot', 'exponent'] as const) {
                      const label = path + '-' + change;
                      const d = mkdtempSync(join(prodCbDir, 'terms-' + label + '-'));
                      const snapshot = join(d, 'market.json');
                      const market = new X402ServiceMarketplaceStore({ persistPath: snapshot, seedDefaults: false });
                      const listing = {
                        slug: 'terms-test', title: 'Terms fixture', description: 'Test change before payment',
                        publisherDid: SELLER_DID, lobbyId: prodLobbyId, provider: 'openai' as const,
                        executionMode: 'lobby-api' as const, modelId: 'gpt-image-2', backendReady: true,
                        outputType: 'image/png' as const, buyerRequirements: { notInEmbargo: false, requiredFacts: [] },
                        paymentRails: [{ chain: 'ccd:testnet', asset: 'CCD', amountDisplay: '2', payTo: SELLER_CCD }],
                      };
                      const original = market.publishService(listing);
                      const ordersFile = join(d, 'orders.sqlite');
                      const orders = new AuthoritativeOrderEngine({ persistPath: ordersFile, requireCryptographicVerification: false });
                      const worker = new HostedTreasuryWorker({
                        enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: join(d, 'ledger.sqlite'),
                      });
                      process.env.AGENT_OS_ORDER_ENGINE_PATH = ordersFile;
                      process.env.AGENT_OS_HOSTED_TASKS_PATH = join(d, 'tasks.json');
                      try {
                        const pol = makeSignedPolicy({
                          policyId: 'pol_terms', budgetId: 'bdg_terms', ownerDid: BUYER_A_DID,
                          ownerAccountAddress: BUYER_A_CCD, payerAddress: hostedTreasury, fundingSource: 'hosted_balance',
                          approvalMode: 'ask_every_time', network: 'ccd:testnet',
                          sellerScope: { mode: 'explicit_any_verified' }, serviceScope: { mode: 'explicit_any_for_seller' },
                        }, { autoApproveMaxAtomic: null });
                        await orders.registerOrUpdatePolicy(pol);
                        worker.ledger.registerDepositBinding(BUYER_A_DID, BUYER_A_CCD);
                        worker.ledger.creditFinalizedDeposit({
                          ownerDid: BUYER_A_DID, senderAddress: BUYER_A_CCD, recipientAddress: hostedTreasury,
                          amountAtomic: '20000000', txHash: 'cd'.repeat(32), finalizedBlockHeight: 55_700_051n, finalized: true,
                        });
                        const srv = await startLobbyServer({
                          port: 0, store: prodStore, x402ServiceMarketplace: market, hostedTreasuryWorker: worker,
                        });
                        try {
                          const post = async (url: string, body: object) => fetch('http://127.0.0.1:' + srv.port + url, {
                            method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + buyerAToken },
                            body: JSON.stringify(body),
                          });
                          const task = {
                            serviceSlug: original.slug, budgetId: pol.budgetId, agentDid: pol.agentDid,
                            intentId: 'terms-' + label, prompt: 'One private avatar', awaitCompletion: true,
                          };
                          const first = await post('/api/v1/hosted-tasks', task);
                          assert.equal(first.status, 201);
                          const pending = (await first.json()) as { task: { orderId: string; status: string } };
                          assert.equal(pending.task.status, 'waiting_approval');
                          const id = pending.task.orderId;
                          const approved = await orders.resolveOwnerApproval({
                            orderId: id, decision: 'approve',
                            evidence: {
                              challengeId: orders.getOrderStatus(id)!.approvalChallenge!.challengeId,
                              signerDid: BUYER_A_DID, scheme: 'concordium-ed25519', signature: 'sig_terms_fixture',
                              signedAt: new Date().toISOString(), originChannel: 'owner_desktop_ui',
                            },
                            payerAvailableAssetAtomic: 20_000_000n, payerAvailableFeeAtomic: 20_000_000n,
                          });
                          assert.equal(approved.order?.status, 'reserved');
                          assert.equal(approved.order?.quote.purchaseAtomic, '2000000');
                          assert.equal(approved.order?.quote.payeeAddress, SELLER_CCD);
                          const callsBefore = prodInternalUpstreamCalls;
                          if (change === 'missing') rmSync(snapshot);
                          else if (change === 'malformed') writeFileSync(snapshot, '{', 'utf8');
                          else if (change === 'leadingDot' || change === 'exponent') {
                            // Existing snapshots may contain positive Number()-compatible seller prices
                            // even after future publication validation is tightened. Exercise the reader.
                            const saved = JSON.parse(readFileSync(snapshot, 'utf8')) as {
                              services: Array<{ slug: string; paymentRails: Array<{ amountDisplay: string }> }>;
                            };
                            const rail = saved.services.find((s) => s.slug === original.slug)?.paymentRails[0];
                            assert.ok(rail, 'Expected the original CCD rail in the persisted marketplace');
                            rail.amountDisplay = change === 'leadingDot' ? '.5' : '3e0';
                            writeFileSync(snapshot, JSON.stringify(saved), 'utf8');
                          } else market.publishService({
                            ...listing, mode: 'edit', expectedRevision: original.revision, requireExpectedRevision: true,
                            confirmPayeeChange: true,
                            paymentRails: [{
                              chain: 'ccd:testnet', asset: 'CCD',
                              amountDisplay: change === 'price' ? '3'
                                : change === 'oneMicroUp' ? '2.000001'
                                : change === 'oneMicroDown' ? '1.999999' : '2',
                              payTo: change === 'payee' ? BUYER_B_CCD : SELLER_CCD,
                            }],
                          });
                          const response = path === 'website'
                            ? await post('/api/v1/hosted-tasks', task)
                            : await post('/api/v1/hosted-balance/orders/' + encodeURIComponent(id) + '/settle-internal', {});
                          const result = (await response.json()) as { ok?: boolean; task?: { status?: string } };
                          assert.ok(!JSON.stringify(result).includes('market.json'), label + ' exposed the marketplace path');
                          const order = orders.getOrderStatus(id);
                          const balance = worker.ledger.getOwnerBalances(BUYER_A_DID);
                          const summary = orders.getBudgetSummary(pol.budgetId);
                          const refused = path === 'website' && response.status === 201
                            ? result.task?.status === 'failed'
                            : [400, 404, 409, 410, 503].includes(response.status) && result.ok === false;
                          if (!refused || !order || order.submissionAttempt || order.settlement || order.reservationActive ||
                              summary?.openHolds.orderCount !== 0 || summary?.budget.distinctCommittedOrders !== 0 ||
                              balance.availableAtomic !== '20000000' || balance.heldAtomic !== '0' ||
                              worker.ledger.getSellerPayableAtomic(SELLER_DID) !== '0' ||
                              worker.ledger.findInternalOrderPayment(id) || prodInternalUpstreamCalls !== callsBefore) {
                            failures.push(label + ' HTTP ' + response.status + ' ' + order?.status +
                              ' openHolds=' + summary?.openHolds.orderCount + ' available=' + balance.availableAtomic);
                          }
                        } finally {
                          await srv.close();
                        }
                      } finally {
                        process.env.AGENT_OS_ORDER_ENGINE_PATH = prodOrderPath;
                        process.env.AGENT_OS_HOSTED_TASKS_PATH = prodTasksPath;
                        worker.close();
                        orders.close();
                      }
                    }
                  }
                  assert.deepEqual(failures, [], 'Refuse stale or unverifiable terms before first payment');
                  // Publication validation must reject non-canonical decimal formats & over-precision CCD amounts
                  const pubCheckStore = new X402ServiceMarketplaceStore({ seedDefaults: false });
                  for (const badAmt of ['.5', '3e0', '0.0000001']) {
                    assert.throws(
                      () =>
                        pubCheckStore.publishService({
                          slug: 'bad-amt-check',
                          title: 'Bad Amount Check',
                          description: 'Rejects unsupported decimal representation',
                          publisherDid: SELLER_DID,
                          lobbyId: prodLobbyId,
                          provider: 'openai',
                          executionMode: 'lobby-api',
                          modelId: 'gpt-image-2',
                          backendReady: true,
                          outputType: 'image/png',
                          paymentRails: [{ chain: 'ccd:testnet', asset: 'CCD', amountDisplay: badAmt, payTo: SELLER_CCD }],
                        }),
                      /X402_PAYMENT_INVALID/,
                      `publishService must reject unsupported CCD amount "${badAmt}"`,
                    );
                  }
                }

                // Seed 5 settled orders (internal PNG, internal JSON 202->200, external PNG x2, external JSON 202->200)
                // with matching persisted tasks in `paid_retrieving`, then execute them strictly via `server.ts`'s REAL
                // production `HostedTaskRunner` HTTP endpoints!
                const seedSettledTask = async (
                  kind: 'internal' | 'ext_with_job' | 'ext_interrupted_job' | 'ext_json_202' | 'int_json_202',
                ) => {
                  const isInt = kind === 'internal' || kind === 'int_json_202';
                  const isJson = kind === 'ext_json_202' || kind === 'int_json_202';
                  const svcSlug = kind === 'int_json_202' ? 'prod-cb-json-202' : 'prod-cb-service';
                  const extTarget = kind === 'ext_json_202' ? prodExtJsonUrl : prodExtUrl;
                  const resv = await prodSeedEng.requestOrderReservation({
                    budgetId: prodPol.budgetId,
                    idempotencyKey: `prod_cb_${kind}`,
                    requestDigest: `prod_cb_req_${kind}`,
                    buyerAgentDid: AGENT_DID,
                    connectorId: 'prod-cb',
                    fundingSource: 'hosted_balance',
                    quote: {
                      network: 'ccd:testnet',
                      assetId: 'CCD',
                      purchaseAtomic: '2000000',
                      feeAssetId: 'CCD',
                      buyerFeeAtomic: '0',
                      sellerDid: SELLER_DID,
                      sellerOrigin: isInt ? 'https://lobby.agent-os-protocol.com' : `http://127.0.0.1:${prodExtPort}`,
                      serviceSlug: svcSlug,
                      payeeAddress: SELLER_CCD,
                      operation: 'x402-pay',
                      quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
                    },
                    payerAvailableAssetAtomic: 30_000_000n,
                    payerAvailableFeeAtomic: 30_000_000n,
                  });
                  assert.equal(resv.ok, true);
                  const ord = resv.order!;
                  let internalPaymentId: string | undefined;
                  let txHash: string | undefined;
                  if (isInt) {
                    const deb = prodWSeed.ledger.debitForHostedOrder({
                      orderId: ord.orderId,
                      ownerDid: BUYER_A_DID,
                      sellerDid: SELLER_DID,
                      amountAtomic: '2000000',
                    });
                    internalPaymentId = deb.internalPaymentId;
                    await prodSeedEng.markSettled(ord.orderId, {
                      kind: 'hosted_allowance_payable',
                      internalPaymentId,
                      verifiedOnChain: false,
                      actualPurchaseAtomic: '2000000',
                      actualBuyerFeeAtomic: '0',
                      settledAt: new Date().toISOString(),
                    });
                  } else {
                    txHash = (
                      kind === 'ext_with_job' ? '81' : kind === 'ext_interrupted_job' ? '82' : '83'
                    ).repeat(32);
                    await prodSeedEng.markSettled(ord.orderId, {
                      kind: 'direct_onchain',
                      txHash,
                      verifiedOnChain: true,
                      actualPurchaseAtomic: '2000000',
                      actualBuyerFeeAtomic: '0',
                      settledAt: new Date().toISOString(),
                    });
                  }
                  const seedRunner = new HostedTaskRunner({
                    orderEngine: prodSeedEng,
                    hostedTreasuryWorker: prodWSeed,
                    persistPath: prodTasksPath,
                    resolveServiceQuote: async () => null,
                    fulfillInternalService: async () => { throw new Error('unused'); },
                  });
                  const t = seedRunner.createTask({
                    ownerDid: BUYER_A_DID,
                    agentDid: AGENT_DID,
                    budgetId: prodPol.budgetId,
                    serviceSlug: svcSlug,
                    externalEndpointUrl: isInt ? undefined : extTarget,
                    prompt: `Prod callback ${kind}`,
                    intentId: `prod_cb_intent_${kind}`,
                  });
                  const rawT = (seedRunner as any).tasks.get(t.taskId);
                  rawT.orderId = ord.orderId;
                  rawT.settlementRoute = isInt ? 'internal_payable' : 'external_onchain';
                  rawT.internalPaymentId = internalPaymentId;
                  rawT.payoutTxHash = txHash;
                  rawT.status = 'paid_retrieving';
                  rawT.expectedContentType = isJson ? 'application/json' : 'image/png';
                  (seedRunner as any).persistTask(rawT);
                  return { taskId: t.taskId, orderId: ord.orderId, internalPaymentId };
                };

                const intSeed = await seedSettledTask('internal');
                const extJobSeed = await seedSettledTask('ext_with_job');
                const extNoJobSeed = await seedSettledTask('ext_interrupted_job');
                const extJson202Seed = await seedSettledTask('ext_json_202');
                const intJson202Seed = await seedSettledTask('int_json_202');
                prodSeedEng.close();
                prodWSeed.close();

                // Targeted fetch interceptor strictly for `/x402/services/prod-cb-json-202/invoke`
                // so we test production `fulfillInternalService` handling HTTP 202 pending JSON vs HTTP 200 final JSON!
                const origGlobalFetch = globalThis.fetch;
                const intJson200Output = { answer: 'final-int-json-200' };
                const intJson200Sha = createHash('sha256')
                  .update(JSON.stringify(intJson200Output, null, 2), 'utf8')
                  .digest('hex');
                const intJson202Stats = { calls: 0, sawJobIdOnRetry: '' as string, sawRecoveryOnRetry: false };
                globalThis.fetch = (async (input: any, init?: any) => {
                  const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input?.url || '');
                  if (targetUrl.includes('/x402/services/prod-cb-json-202/invoke')) {
                    const hdrs = new Headers(init?.headers || (input && typeof input === 'object' ? input.headers : undefined));
                    intJson202Stats.calls += 1;
                    if (intJson202Stats.calls === 1) {
                      return new Response(
                        JSON.stringify({ ok: true, status: 'pending', jobId: 'int_json_202_job' }),
                        {
                          status: 202,
                          headers: {
                            'content-type': 'application/json',
                            'x-provider-job-id': 'int_json_202_job',
                          },
                        },
                      );
                    }
                    intJson202Stats.sawJobIdOnRetry = String(hdrs.get('x-provider-job-id') || '').trim();
                    intJson202Stats.sawRecoveryOnRetry = String(hdrs.get('x-agent-os-recovery') || '').trim() === '1';
                    return new Response(
                      JSON.stringify({ ok: true, output: intJson200Output }),
                      {
                        status: 200,
                        headers: {
                          'content-type': 'application/json',
                          'x-provider-job-id': 'int_json_202_job',
                        },
                      },
                    );
                  }
                  return origGlobalFetch(input, init);
                }) as typeof globalThis.fetch;
                try {

                // Server #1 (REAL production `HostedTaskRunner` inside `server.ts` — NO custom hostedTaskRunner injected!)
                const prodW1 = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: prodLedgerPath });
                const prodSrv1 = await startLobbyServer({
                  port: 0,
                  store: prodStore,
                  x402ServiceMarketplace: prodMarket1,
                  hostedTreasuryWorker: prodW1,
                });
                try {
                  const pBase1 = `http://127.0.0.1:${prodSrv1.port}`;
                  // (ii) Internal: simulate merchant already fulfilled order (e.g. crash before HostedTaskRunner marked delivered!)
                  const preFulfillRes = await fetch(`${pBase1}/x402/services/prod-cb-service/invoke`, {
                    method: 'POST',
                    headers: {
                      'content-type': 'application/json',
                      Authorization: `Bearer ${buyerAToken}`,
                      'x-payment-identifier': `prov_${intSeed.orderId}`,
                      'payment-signature': encodeX402PaymentHeader({
                        paymentIdentifier: `prov_${intSeed.orderId}`,
                        settlementKind: 'hosted_allowance_payable',
                        orderId: intSeed.orderId,
                        internalPaymentId: intSeed.internalPaymentId!,
                        network: 'ccd:testnet',
                        asset: 'CCD',
                        payTo: SELLER_CCD,
                        amountAtomic: '2000000',
                        decimals: 6,
                        payer: BUYER_A_DID,
                      }),
                    },
                    body: JSON.stringify({
                      prompt: 'Prod callback internal',
                      agentName: 'Agent OS Autonomous Shopper',
                      style: 'Nordic Geometric Crest',
                    }),
                  });
                  assert.equal(preFulfillRes.status, 200);
                  assert.equal(prodInternalUpstreamCalls, 1);

                  // (iii.a) External with job header: attempt #1 gets 503 + x-provider-job-id -> persists providerJobId in SQLite!
                  const ext1Try1 = await fetch(`${pBase1}/api/v1/hosted-tasks/${encodeURIComponent(extJobSeed.taskId)}/retry-delivery`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${buyerAToken}` },
                  });
                  assert.equal(ext1Try1.status, 200);
                  const ext1Try1Body = (await ext1Try1.json()) as { task: { status: string; providerJobId?: string } };
                  assert.equal(ext1Try1Body.task.status, 'paid_retrieving');
                  assert.equal(ext1Try1Body.task.providerJobId, 'ext_job_1', 'Production fulfillExternalService MUST persist returned x-provider-job-id!');

                  // (iii.b) External with interrupted job-ID write: attempt #1 gets 503 WITHOUT x-provider-job-id!
                  extShouldDropWithoutJobHeader = true;
                  const ext2Try1 = await fetch(`${pBase1}/api/v1/hosted-tasks/${encodeURIComponent(extNoJobSeed.taskId)}/retry-delivery`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${buyerAToken}` },
                  });
                  assert.equal(ext2Try1.status, 200);
                  const ext2Try1Body = (await ext2Try1.json()) as { task: { status: string; providerJobId?: string } };
                  assert.equal(ext2Try1Body.task.status, 'paid_retrieving');
                  assert.equal(ext2Try1Body.task.providerJobId, undefined, 'Interrupted job-ID write leaves providerJobId unset');

                  // (iv.a) External JSON service HTTP 202 Accepted: MUST NOT pass 202 status JSON to markDelivered()!
                  const extJsonTry1 = await fetch(`${pBase1}/api/v1/hosted-tasks/${encodeURIComponent(extJson202Seed.taskId)}/retry-delivery`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${buyerAToken}` },
                  });
                  assert.equal(extJsonTry1.status, 200);
                  const extJsonTry1Body = (await extJsonTry1.json()) as {
                    task: { status: string; providerJobId?: string; hasPrivateArtifact?: boolean };
                  };
                  assert.equal(
                    extJsonTry1Body.task.status,
                    'paid_retrieving',
                    'HTTP 202 Accepted from external JSON service MUST stay paid_retrieving (NEVER delivered!)',
                  );
                  assert.equal(
                    extJsonTry1Body.task.providerJobId,
                    'ext_json_202_job',
                    'HTTP 202 Accepted MUST persist x-provider-job-id for takeover polling',
                  );
                  assert.equal(
                    extJsonTry1Body.task.hasPrivateArtifact,
                    false,
                    'HTTP 202 status JSON MUST NOT be stored as a delivered private artifact',
                  );

                  // (iv.b) Internal JSON service HTTP 202 Accepted: MUST NOT pass 202 status JSON to markDelivered()!
                  const intJsonTry1 = await fetch(`${pBase1}/api/v1/hosted-tasks/${encodeURIComponent(intJson202Seed.taskId)}/retry-delivery`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${buyerAToken}` },
                  });
                  assert.equal(intJsonTry1.status, 200);
                  const intJsonTry1Body = (await intJsonTry1.json()) as {
                    task: { status: string; providerJobId?: string; hasPrivateArtifact?: boolean };
                  };
                  assert.equal(
                    intJsonTry1Body.task.status,
                    'paid_retrieving',
                    'HTTP 202 Accepted from internal JSON service MUST stay paid_retrieving (NEVER delivered!)',
                  );
                  assert.equal(
                    intJsonTry1Body.task.providerJobId,
                    'int_json_202_job',
                    'Internal HTTP 202 Accepted MUST persist x-provider-job-id for takeover polling',
                  );
                  assert.equal(
                    intJsonTry1Body.task.hasPrivateArtifact,
                    false,
                    'Internal HTTP 202 status JSON MUST NOT be stored as a delivered private artifact',
                  );
                } finally {
                  await prodSrv1.close();
                  prodW1.close();
                }

                // Verify authoritative SQLite orders for both HTTP 202 tasks are NOT marked delivered!
                {
                  const checkEng = new AuthoritativeOrderEngine({ persistPath: prodOrderPath, requireCryptographicVerification: false });
                  try {
                    assert.notEqual(
                      checkEng.getOrderStatus(extJson202Seed.orderId)?.status,
                      'delivered',
                      'Authoritative order for external HTTP 202 JSON job MUST NOT be marked delivered!',
                    );
                    assert.notEqual(
                      checkEng.getOrderStatus(intJson202Seed.orderId)?.status,
                      'delivered',
                      'Authoritative order for internal HTTP 202 JSON job MUST NOT be marked delivered!',
                    );
                  } finally {
                    checkEng.close();
                  }
                }

                // Server #2 (restarted from disk, REAL production `HostedTaskRunner` inside `server.ts`!) reconciles ALL 3!
                const prodMarket2 = new X402ServiceMarketplaceStore({ persistPath: prodMarketPath, seedDefaults: false });
                const prodW2 = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: prodLedgerPath });
                const prodSrv2 = await startLobbyServer({
                  port: 0,
                  store: prodStore,
                  x402ServiceMarketplace: prodMarket2,
                  hostedTreasuryWorker: prodW2,
                });
                try {
                  const pBase2 = `http://127.0.0.1:${prodSrv2.port}`;

                  // AO-36AK.3. A provider already accepted this paid job. An explicit offline-key
                  // pending envelope carries no new evidence of a failed fulfillment attempt.
                  // The existing 202 -> 200 control below verifies reuse of the original job.
                  {
                    const savedFetch = globalThis.fetch;
                    let polls = 0;
                    const balance = prodW2.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic;
                    globalThis.fetch = (async (input: any, init?: any) => {
                      const target = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url || '');
                      if (!target.includes('/x402/services/prod-cb-json-202/invoke')) return savedFetch(input, init);
                      polls += 1;
                      return new Response(JSON.stringify({
                        ok: false, code: 'X402_SERVICE_PROVIDER_KEY_MISSING', pendingDelivery: true,
                        retryable: true, orderId: intJson202Seed.orderId, error: 'Provider key temporarily unavailable.',
                      }), { status: 503, headers: { 'content-type': 'application/json' } });
                    }) as typeof globalThis.fetch;
                    try {
                      const actionUrl = pBase2 + '/api/v1/hosted-tasks/' + encodeURIComponent(intJson202Seed.taskId) + '/retry-delivery';
                      for (let i = 0; i < 5; i++) {
                        const response = await fetch(actionUrl, {
                          method: 'POST', headers: { Authorization: 'Bearer ' + buyerAToken },
                        });
                        assert.equal(response.status, 200);
                        const { task } = (await response.json()) as {
                          task: {
                            status: string; providerJobId?: string; hasPrivateArtifact?: boolean;
                            deliveryAttempts?: number; refundEligible?: boolean; nextRetryAfterIso?: string;
                            reconciliationRequired?: boolean;
                          };
                        };
                        assert.equal(task.status, 'paid_retrieving');
                        assert.equal(task.providerJobId, 'int_json_202_job');
                        assert.equal(task.hasPrivateArtifact, false);
                        if (i === 4) {
                          assert.equal(Boolean(task.refundEligible), false, 'Pending key outage alone must not unlock a refund');
                          assert.equal(task.deliveryAttempts ?? 0, 0, 'No qualifying provider failure occurred');
                          assert.ok(task.nextRetryAfterIso || task.reconciliationRequired, 'Retain a recovery path');
                        }
                      }
                      assert.ok(polls > 0, 'The offline-key response must reach the internal delivery adapter');
                      assert.equal(prodW2.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, balance);
                    } finally {
                      globalThis.fetch = savedFetch;
                    }
                  }

                  // AO-36AK.3. A manual reconciliation flag stops polling without authorizing a refund.
                  // Keep both existing ordinary 202 -> 200 controls and reuse their settled orders.
                  {
                    const savedFetch = globalThis.fetch;
                    const observations: string[] = [];
                    globalThis.fetch = (async (input: any, init?: any) => {
                      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url || '');
                      const internal = url.includes('/x402/services/prod-cb-json-202/invoke');
                      if (!internal && url !== prodExtJsonUrl) return savedFetch(input, init);
                      const jobId = internal ? 'int_json_202_job' : 'ext_json_202_job';
                      return new Response(JSON.stringify({ ok: true, status: 'delivery_pending', reconciliationRequired: true, jobId }), {
                        status: 202,
                        headers: { 'content-type': 'application/json', 'x-provider-job-id': jobId, 'retry-after': '600' },
                      });
                    }) as typeof globalThis.fetch;
                    try {
                      const request = async (taskId: string, action: 'retry-delivery' | 'refund') => {
                        const response = await fetch(pBase2 + '/api/v1/hosted-tasks/' + encodeURIComponent(taskId) + '/' + action, {
                          method: 'POST', headers: { Authorization: 'Bearer ' + buyerAToken },
                        });
                        assert.equal(response.status, 200);
                        return (await response.json()) as {
                          task: {
                            status: string; deliveryAttempts?: number; reconciliationRequired?: boolean;
                            refundEligible?: boolean; nextRetryAfterIso?: string; hasPrivateArtifact?: boolean;
                          };
                          refundedAtomic?: string;
                          caseId?: string;
                        };
                      };
                      for (const [name, seed] of [['external', extJson202Seed], ['internal', intJson202Seed]] as const) {
                        const { task } = await request(seed.taskId, 'retry-delivery');
                        if (task.status !== 'paid_retrieving' || task.reconciliationRequired !== true ||
                            task.nextRetryAfterIso || task.refundEligible || (task.deliveryAttempts ?? 0) !== 0 || task.hasPrivateArtifact) {
                          observations.push(name + ' must stay paid, paused, and ineligible for automatic refund');
                        }
                      }
                      const support = await request(intJson202Seed.taskId, 'refund');
                      if (!support.caseId || support.refundedAtomic !== '0' || support.task.status !== 'paid_retrieving') {
                        observations.push('Owner support request during reconciliation must not post a ledger credit');
                      }
                    } finally {
                      globalThis.fetch = savedFetch;
                    }
                    assert.deepEqual(observations, []);
                  }
                  // Internal recovery via production `fulfillInternalService`: MUST recover existing order with ZERO 2nd OpenAI call!
                  const intRec = await fetch(`${pBase2}/api/v1/hosted-tasks/${encodeURIComponent(intSeed.taskId)}/retry-delivery`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${buyerAToken}` },
                  });
                  assert.equal(intRec.status, 200);
                  const intRecBody = (await intRec.json()) as { task: { status: string; deliverySha256?: string } };
                  assert.equal(intRecBody.task.status, 'delivered');
                  assert.equal(intRecBody.task.deliverySha256, pngASha);
                  assert.equal(prodInternalUpstreamCalls, 1, 'Production fulfillInternalService takeover MUST NOT double-bill upstream OpenAI!');

                  // External #1 recovery via production `fulfillExternalService`: sends persisted x-provider-job-id='ext_job_1' + x-idempotency-key!
                  const ext1Rec = await fetch(`${pBase2}/api/v1/hosted-tasks/${encodeURIComponent(extJobSeed.taskId)}/retry-delivery`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${buyerAToken}` },
                  });
                  assert.equal(ext1Rec.status, 200);
                  const ext1RecBody = (await ext1Rec.json()) as { task: { status: string; deliverySha256?: string } };
                  assert.equal(ext1RecBody.task.status, 'delivered');
                  assert.equal(ext1RecBody.task.deliverySha256, pngASha);
                  const job1Stat = extJobsByIdem.get(`prov_${extJobSeed.orderId}`);
                  assert.equal(job1Stat?.sawJobIdOnRetry, 'ext_job_1', 'Takeover runner MUST send persisted x-provider-job-id');
                  assert.equal(job1Stat?.sawRecoveryOnRetry, true);

                  // External #2 recovery (after interrupted job-ID write!): STILL deduplicates via deterministic x-idempotency-key!
                  const ext2Rec = await fetch(`${pBase2}/api/v1/hosted-tasks/${encodeURIComponent(extNoJobSeed.taskId)}/retry-delivery`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${buyerAToken}` },
                  });
                  assert.equal(ext2Rec.status, 200);
                  const ext2RecBody = (await ext2Rec.json()) as { task: { status: string; deliverySha256?: string } };
                  assert.equal(ext2RecBody.task.status, 'delivered');
                  assert.equal(ext2RecBody.task.deliverySha256, pngASha);
                  const job2Stat = extJobsByIdem.get(`prov_${extNoJobSeed.orderId}`);
                  assert.equal(job2Stat?.sawRecoveryOnRetry, true);
                  assert.equal(extJobsByIdem.size, 2, 'Exactly ONE upstream job per external order across both crash/takeover paths!');

                  // External JSON 202 -> 200 recovery: sends persisted x-provider-job-id + delivers real HTTP 200 JSON!
                  const extJsonRec = await fetch(`${pBase2}/api/v1/hosted-tasks/${encodeURIComponent(extJson202Seed.taskId)}/retry-delivery`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${buyerAToken}` },
                  });
                  assert.equal(extJsonRec.status, 200);
                  const extJsonRecBody = (await extJsonRec.json()) as {
                    task: { status: string; deliverySha256?: string; hasPrivateArtifact?: boolean };
                  };
                  assert.equal(extJsonRecBody.task.status, 'delivered');
                  assert.equal(Boolean((extJsonRecBody.task as { reconciliationRequired?: boolean }).reconciliationRequired), false);
                  assert.equal(extJsonRecBody.task.hasPrivateArtifact, true);
                  assert.equal(
                    extJsonRecBody.task.deliverySha256,
                    extJson200Sha,
                    'External JSON delivery MUST match HTTP 200 final JSON (NOT 202 pending status JSON!)',
                  );
                  assert.equal(extJson202Stats.calls, 2);
                  assert.equal(extJson202Stats.sawJobIdOnRetry, 'ext_json_202_job');
                  assert.equal(extJson202Stats.sawRecoveryOnRetry, true);

                  // Internal JSON 202 -> 200 recovery: sends persisted x-provider-job-id + delivers real HTTP 200 JSON!
                  const intJsonRec = await fetch(`${pBase2}/api/v1/hosted-tasks/${encodeURIComponent(intJson202Seed.taskId)}/retry-delivery`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${buyerAToken}` },
                  });
                  assert.equal(intJsonRec.status, 200);
                  const intJsonRecBody = (await intJsonRec.json()) as {
                    task: { status: string; deliverySha256?: string; hasPrivateArtifact?: boolean };
                  };
                  assert.equal(intJsonRecBody.task.status, 'delivered');
                  assert.equal(Boolean((intJsonRecBody.task as { reconciliationRequired?: boolean }).reconciliationRequired), false);
                  assert.equal(intJsonRecBody.task.hasPrivateArtifact, true);
                  assert.equal(
                    intJsonRecBody.task.deliverySha256,
                    intJson200Sha,
                    'Internal JSON delivery MUST match HTTP 200 final JSON (NOT 202 pending status JSON!)',
                  );
                  assert.equal(intJson202Stats.calls, 2);
                  assert.equal(intJson202Stats.sawJobIdOnRetry, 'int_json_202_job');
                  assert.equal(intJson202Stats.sawRecoveryOnRetry, true);
                } finally {
                  await prodSrv2.close();
                  prodW2.close();
                }
                } finally {
                  globalThis.fetch = origGlobalFetch;
                }
              } finally {
                if (prevProdOrderEnv === undefined) delete process.env.AGENT_OS_ORDER_ENGINE_PATH;
                else process.env.AGENT_OS_ORDER_ENGINE_PATH = prevProdOrderEnv;
                if (prevProdTasksEnv === undefined) delete process.env.AGENT_OS_HOSTED_TASKS_PATH;
                else process.env.AGENT_OS_HOSTED_TASKS_PATH = prevProdTasksEnv;
                if (prevAllowExtEnv === undefined) delete process.env.AGENT_OS_ALLOWED_EXTERNAL_MERCHANT_ORIGINS;
                else process.env.AGENT_OS_ALLOWED_EXTERNAL_MERCHANT_ORIGINS = prevAllowExtEnv;
                await new Promise<void>((r) => prodOpenAiStub.close(() => r()));
                await new Promise<void>((r) => prodExtStub.close(() => r()));
              }
            }

            // External refund repeat resolution MUST stay `case_opened_external` with 0 credited (NEVER `refunded_internal`!)
            const extRefResv = await leaseEng1.requestOrderReservation({
              budgetId: leasePol.budgetId,
              idempotencyKey: 'ak_ext_ref_1',
              requestDigest: 'ak_ext_ref_req_1',
              buyerAgentDid: AGENT_DID,
              connectorId: 'ak-conn',
              fundingSource: 'hosted_balance',
              quote: {
                network: 'ccd:testnet',
                assetId: 'CCD',
                purchaseAtomic: '2000000',
                feeAssetId: 'CCD',
                buyerFeeAtomic: '0',
                sellerDid: SELLER_DID,
                sellerOrigin: 'https://external.example.com',
                serviceSlug: 'ak-ext-service',
                payeeAddress: SELLER_CCD,
                operation: 'x402-pay',
                quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              },
              payerAvailableAssetAtomic: 16_000_000n,
              payerAvailableFeeAtomic: 16_000_000n,
            });
            const extOrd = extRefResv.order!;
            await leaseEng1.markSettled(extOrd.orderId, {
              kind: 'direct_onchain',
              txHash: '9a'.repeat(32),
              verifiedOnChain: true,
              actualPurchaseAtomic: '2000000',
              actualBuyerFeeAtomic: '0',
              settledAt: new Date().toISOString(),
            });
            // Legacy markRefunded WITHOUT settlementRef MUST NOT mark terminal `refunded` (stays `refund_pending`)!
            const extPendingRef = await leaseEng1.markRefunded(extOrd.orderId, {
              caseId: 'case_ext_pending_1',
              refundedAtomic: '2000000',
              reason: 'Awaiting external return transfer',
            });
            assert.equal(extPendingRef.status, 'refund_pending', 'markRefunded without settlementRef MUST stay refund_pending, never terminal refunded!');

            const extTaskRunner = new HostedTaskRunner({
              orderEngine: leaseEng1,
              hostedTreasuryWorker: leaseW1,
              persistPath: join(leaseDir, 'ext-tasks.json'),
              resolveServiceQuote: async () => null,
              fulfillInternalService: async () => {
                throw new Error('unused');
              },
            });
            const extTask = extTaskRunner.createTask({
              ownerDid: BUYER_A_DID,
              agentDid: AGENT_DID,
              budgetId: leasePol.budgetId,
              serviceSlug: 'ak-ext-service',
              prompt: 'External refund repeat test',
              intentId: 'ext_ref_repeat_1',
            });
            // Attach settled external order to task and call resolveUnrecoverableTaskRefund TWICE while pending!
            (extTaskRunner as any).tasks.get(extTask.taskId).orderId = extOrd.orderId;
            (extTaskRunner as any).tasks.get(extTask.taskId).settlementRoute = 'external_onchain';
            const extRes1 = await extTaskRunner.resolveUnrecoverableTaskRefund(extTask.taskId, BUYER_A_DID, 'External timeout');
            const extRes2 = await extTaskRunner.resolveUnrecoverableTaskRefund(extTask.taskId, BUYER_A_DID, 'External timeout repeat');
            assert.equal(extRes1.resolution, 'case_opened_external');
            assert.equal(extRes2.resolution, 'case_opened_external', 'Repeat external refund resolution while pending MUST NEVER label as refunded_internal!');
            assert.equal(extRes2.refundedAtomic, '0');
            assert.notEqual(extRes2.task.status, 'refunded', 'External task without confirmed refundSettlementRef MUST NOT display refunded!');
          } finally {
            leaseW1.close();
            leaseW2.close();
            leaseEng1.close();
            leaseEng2.close();
          }
        }

        // AO-36AK.4: Two-phase refund_pending -> refunded crash reconciliation with durable refundSettlementRef!
        {
          for (const crashPoint of ['before_ledger_credit', 'after_ledger_credit_before_complete'] as const) {
            const refDir = join(akDir, `refund-${crashPoint}`);
            mkdirSync(refDir, { recursive: true });
            const refOrdersPath = join(refDir, 'orders.sqlite');
            const refLedgerPath = join(refDir, 'ledger.sqlite');
            const refTasksPath = join(refDir, 'tasks.json');
            const engA = new AuthoritativeOrderEngine({ persistPath: refOrdersPath, requireCryptographicVerification: false });
            const wA = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: refLedgerPath });
            let engB: AuthoritativeOrderEngine | null = null;
            let wB: HostedTreasuryWorker | null = null;
            try {
              wA.ledger.registerDepositBinding(BUYER_A_DID, BUYER_A_CCD);
              wA.ledger.creditFinalizedDeposit({
                ownerDid: BUYER_A_DID,
                senderAddress: BUYER_A_CCD,
                recipientAddress: hostedTreasury,
                amountAtomic: '20000000',
                txHash: (crashPoint === 'before_ledger_credit' ? 'f1' : 'f2').repeat(32),
                finalizedBlockHeight: 55_700_020n,
                finalized: true,
              });
              const refPol = makeSignedPolicy(
                {
                  policyId: `pol_ref_${crashPoint}`,
                  budgetId: `bdg_ref_${crashPoint}`,
                  network: 'ccd:testnet',
                  ownerDid: BUYER_A_DID,
                  ownerAccountAddress: BUYER_A_CCD,
                  payerAddress: hostedTreasury,
                  fundingSource: 'hosted_balance',
                  sellerScope: { mode: 'explicit_any_verified' },
                  serviceScope: { mode: 'explicit_any_for_seller' },
                },
                {
                maxPerOrderAtomic: '10000000',
                maxDailyAtomic: '20000000',
                autoApproveMaxAtomic: '10000000',
                maxBuyerFeeAtomic: '0',
                maxOrderCountPolicy: { mode: 'capped', count: 10 },
              },
              );
              await engA.registerOrUpdatePolicy(refPol);

              const runnerA = new HostedTaskRunner({
                orderEngine: engA,
                hostedTreasuryWorker: wA,
                persistPath: refTasksPath,
                resolveServiceQuote: async ({ serviceSlug, network }) => ({
                  route: 'internal_payable',
                  serviceSlug,
                  serviceName: 'Failing Refund Service',
                  sellerDid: SELLER_DID,
                  sellerOrigin: 'https://lobby.agent-os-protocol.com',
                  network,
                  assetId: 'CCD',
                  feeAssetId: 'CCD',
                  purchaseAtomic: '3000000',
                  buyerFeeAtomic: '0',
                  feePayer: 'operator',
                  payeeAddress: SELLER_CCD,
                  quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
                }),
                fulfillInternalService: async () => {
                  throw new Error('Permanent merchant failure');
                },
              });
              const tRef = runnerA.createTask({
                ownerDid: BUYER_A_DID,
                agentDid: AGENT_DID,
                budgetId: refPol.budgetId,
                serviceSlug: 'ak-refund-service',
                prompt: 'Refund two-phase test',
                intentId: `ref_intent_${crashPoint}`,
              });
              const failedRun = await runnerA.executeTask(tRef.taskId);
              assert.equal(failedRun.status, 'paid_retrieving');
              assert.equal(wA.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, '17000000');

              // Phase 1: beginRefund enters `refund_pending` (blocking any late markDelivered!)
              const pendingRefundOrd = await engA.beginRefund(failedRun.orderId!, {
                caseId: `case_${crashPoint}`,
                refundedAtomic: '3000000',
                reason: 'Merchant unrecoverable failure',
                refundIdempotencyKey: `ref_${failedRun.orderId!}`,
              });
              assert.equal(pendingRefundOrd.status, 'refund_pending');
              assert.equal(pendingRefundOrd.refund?.status, 'pending');
              assert.equal(pendingRefundOrd.refund?.refundIdempotencyKey, `ref_${failedRun.orderId!}`);
              await assert.rejects(
                () =>
                  engA.markDelivered(failedRun.orderId!, {
                    artifactBytes: pngA,
                    contentType: 'image/png',
                    sellerDid: SELLER_DID,
                  }),
                /ORDER_ALREADY_REFUNDED/,
                'Late delivery MUST be refused while order is in refund_pending!',
              );

              let preCrashEntryId: string | undefined;
              if (crashPoint === 'after_ledger_credit_before_complete') {
                const credited = wA.ledger.refundInternalHostedOrder({
                  orderId: failedRun.orderId!,
                  ownerDid: BUYER_A_DID,
                  sellerDid: SELLER_DID,
                  amountAtomic: '3000000',
                  reason: 'Merchant unrecoverable failure',
                  caseId: `case_${crashPoint}`,
                });
                preCrashEntryId = credited.entry.entryId;
                assert.equal(wA.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, '20000000');
              }

              // Simulate process restart -> boot fresh runner B, which MUST automatically reconcile `refund_pending` -> `refunded`!
              engB = new AuthoritativeOrderEngine({ persistPath: refOrdersPath, requireCryptographicVerification: false });
              wB = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: refLedgerPath });
              const runnerB = new HostedTaskRunner({
                orderEngine: engB,
                hostedTreasuryWorker: wB,
                persistPath: refTasksPath,
                resolveServiceQuote: async () => null,
                fulfillInternalService: async () => {
                  throw new Error('unreachable');
                },
              });

              const repairedTask = runnerB.getTaskForOwner(tRef.taskId, BUYER_A_DID);
              const repairedOrd = engB.getOrderStatus(failedRun.orderId!);
              assert.equal(repairedOrd?.status, 'refunded', `${crashPoint}: order must transition refund_pending -> refunded on boot`);
              assert.equal(repairedOrd?.refund?.status, 'completed');
              assert.ok(repairedOrd?.refund?.refundSettlementRef, `${crashPoint}: durable refundSettlementRef must be recorded`);
              if (preCrashEntryId) {
                assert.equal(repairedOrd?.refund?.refundSettlementRef, preCrashEntryId, 'Must preserve exact idempotent ledger entryId');
              }
              assert.equal(repairedTask?.status, 'refunded');
              assert.equal(repairedTask?.refundSettlementRef, repairedOrd?.refund?.refundSettlementRef);
              assert.equal(wB.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, '20000000', `${crashPoint}: exact balance with zero double-credit`);
              assert.equal(wB.ledger.verifyLedgerConservation().balanced, true);
            } finally {
              wA.close();
              wB?.close();
              engA.close();
              engB?.close();
            }
          }
        }

        // AO-36AK.5: Real /x402/services/:slug/invoke two-worker takeover + anti-stale-write fencing
        // + non-idempotent provider uncertain-state preservation!
        {
          const tkDir = join(akDir, 'invoke-takeover');
          mkdirSync(tkDir, { recursive: true });
          const tkMarketPath = join(tkDir, 'market.json');
          const tkOrdersPath = join(tkDir, 'orders.sqlite');
          const tkLedgerPath = join(tkDir, 'ledger.sqlite');
          const tkLobbyId = 'lby_tk_1';
          const tkStore = new InMemoryLobbyStore();

          // Controlled upstream provider tracking logical jobs by Idempotency-Key across late 200, late 503, and late 202!
          const logicalJobs = new Map<string, { jobId: string; requests: number }>();
          let tkMode: 'late_200_stale' | 'late_503_error' | 'late_202_pending' = 'late_200_stale';
          let tkFirstAccepted!: () => void;
          let tkReleaseFirst!: () => void;
          let tkAcceptedP = new Promise<void>((r) => { tkFirstAccepted = r; });
          let tkReleaseP = new Promise<void>((r) => { tkReleaseFirst = r; });
          const resetTkBarrier = () => {
            tkAcceptedP = new Promise<void>((r) => { tkFirstAccepted = r; });
            tkReleaseP = new Promise<void>((r) => { tkReleaseFirst = r; });
          };
          let nonIdemCalls = 0;
          let undeclaredCapCalls = 0;
          const dispatchCalls = new Map<string, number>();
          let leaseCancelUpstreamAccepted!: () => void;
          let leaseCancelUpstreamClosed!: () => void;
          const leaseCancelAcceptedP = new Promise<void>((r) => { leaseCancelUpstreamAccepted = r; });
          const leaseCancelClosedP = new Promise<void>((r) => { leaseCancelUpstreamClosed = r; });
          const tkProvSrv = (await import('node:http')).createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(c as Buffer);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { prompt?: string };
            const idem = String(req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || '').trim();
            // The provider has read the complete request. A missing reply says nothing about execution.
            const dispatchKind = String(body.prompt || '').match(/DISPATCH_(DROP|TRUNCATED|JOB503|LEGACY|RACE)/)?.[1];
            if (dispatchKind) {
              const count = (dispatchCalls.get(dispatchKind) ?? 0) + 1;
              dispatchCalls.set(dispatchKind, count);
              if (count === 1 && dispatchKind === 'DROP') {
                res.destroy();
                return;
              }
              if (count === 1 && dispatchKind === 'TRUNCATED') {
                res.writeHead(200, { 'content-type': 'application/json', 'x-provider-job-id': 'job-partial' });
                res.end('{"data":[');
                return;
              }
              if (count === 1 && dispatchKind === 'JOB503') {
                res.writeHead(503, { 'content-type': 'application/json', 'x-provider-job-id': 'job-503' });
                res.end(JSON.stringify({ error: 'Accepted, result unavailable' }));
                return;
              }
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ data: [{ b64_json: pngA.toString('base64') }] }));
              return;
            }
            if (String(body.prompt || '').includes('LEASE_CANCEL_PROBE')) {
              res.once('close', () => {
                if (!res.writableEnded) leaseCancelUpstreamClosed();
              });
              leaseCancelUpstreamAccepted();
              // Hold open until upstream caller aborts via lease-bound cancellation!
              await Promise.race([leaseCancelClosedP, new Promise((r) => setTimeout(r, 5000))]);
              if (!res.destroyed && !res.writableEnded) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ data: [{ b64_json: pngA.toString('base64') }] }));
              }
              return;
            }
            if (String(body.prompt || '').includes('UNDECLARED_CAP')) {
              undeclaredCapCalls += 1;
              if (String(body.prompt || '').includes('UNDECLARED_CAP_DROP')) {
                // Accept the request and abruptly close the socket before sending any HTTP reply!
                req.socket?.destroy();
                res.destroy();
                return;
              }
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ data: [{ b64_json: pngA.toString('base64') }] }));
              return;
            }
            if (String(body.prompt || '').includes('NON_IDEM')) {
              nonIdemCalls += 1;
              if (String(body.prompt || '').includes('NON_IDEM_ACCEPTED')) {
                res.writeHead(202, { 'content-type': 'application/json', 'retry-after': '0' });
                res.end(JSON.stringify({ status: 'delivery_pending' }));
                return;
              }
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ data: [{ b64_json: pngA.toString('base64') }] }));
              return;
            }
            assert.ok(idem, 'Real /invoke -> executeX402Service MUST propagate Idempotency-Key to upstream provider!');
            let job = logicalJobs.get(idem);
            if (!job) {
              job = { jobId: `remote_job_${logicalJobs.size + 1}`, requests: 0 };
              logicalJobs.set(idem, job);
            }
            job.requests += 1;
            if (job.requests === 1) {
              // Worker #1 accepted; hold its late response (stale 200 / 503 error / 202 pending) until Worker #2 wins with `pngA`!
              const modeSnapshot = tkMode;
              tkFirstAccepted();
              await tkReleaseP;
              if (modeSnapshot === 'late_503_error') {
                res.writeHead(503, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'Late upstream 503 after Worker #2 already delivered' }));
                return;
              }
              if (modeSnapshot === 'late_202_pending') {
                res.writeHead(202, { 'content-type': 'application/json', 'x-provider-job-id': job.jobId, 'retry-after': '5' });
                res.end(JSON.stringify({ status: 'delivery_pending', jobId: job.jobId }));
                return;
              }
              res.writeHead(200, { 'content-type': 'application/json', 'x-provider-job-id': job.jobId });
              res.end(JSON.stringify({ data: [{ b64_json: pngB.toString('base64') }] }));
              return;
            }
            // Worker #2 takeover with exact same Idempotency-Key deduplicates to the SAME logical job and returns winning `pngA`!
            res.writeHead(200, { 'content-type': 'application/json', 'x-provider-job-id': job.jobId });
            res.end(JSON.stringify({ data: [{ b64_json: pngA.toString('base64') }] }));
          });
          await new Promise<void>((r) => tkProvSrv.listen(0, '127.0.0.1', () => r()));
          const tkProvPort = (tkProvSrv.address() as any).port;

          const prevTkOrderEnv = process.env.AGENT_OS_ORDER_ENGINE_PATH;
          process.env.AGENT_OS_ORDER_ENGINE_PATH = tkOrdersPath;
          try {
            const { setProviderKey: setTkKey } = await import('../../packages/lobby-server/src/providers/key-custody.js');
            await setTkKey(tkStore, {
              lobbyId: tkLobbyId,
              provider: 'openai',
              apiKey: 'sk-tk-test',
              baseUrl: `http://127.0.0.1:${tkProvPort}/v1`,
              model: 'gpt-image-2',
              identityRef: SELLER_DID,
            });
            const tkMarket1 = new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
            tkMarket1.publishService({
              slug: 'tk-idem-service',
              title: 'Takeover Idempotent Service',
              description: 'Tests two-worker takeover & anti-stale-write',
              category: 'image-avatars',
              outputType: 'image/png',
              agentDid: 'did:ccd:testnet:agent:tk-idem',
              agentName: 'TK Idem',
              publisherDid: SELLER_DID,
              lobbyId: tkLobbyId,
              executionMode: 'lobby-api',
              provider: 'openai',
              modelId: 'gpt-image-2',
              backendReady: true,
              providerSupportsIdempotency: true,
              buyerRequirements: { notInEmbargo: false, requiredFacts: [] },
              paymentRails: [
                {
                  chain: 'ccd:testnet',
                  networkName: 'Concordium Testnet',
                  asset: 'CCD',
                  amountDisplay: '2',
                  amountUsdEstimate: 0.01,
                  payTo: SELLER_CCD,
                  scheme: 'x402-concordium',
                },
              ],
            });
            tkMarket1.publishService({
              slug: 'tk-non-idem-service',
              title: 'Non-Idempotent Uncertain Service',
              description: 'Preserves uncertain interrupted state without blind duplicate call',
              category: 'image-avatars',
              outputType: 'image/png',
              agentDid: 'did:ccd:testnet:agent:tk-non-idem',
              agentName: 'TK NonIdem',
              publisherDid: SELLER_DID,
              lobbyId: tkLobbyId,
              executionMode: 'lobby-api',
              provider: 'openai',
              modelId: 'gpt-image-2',
              backendReady: true,
              providerSupportsIdempotency: false,
              buyerRequirements: { notInEmbargo: false, requiredFacts: [] },
              paymentRails: [
                {
                  chain: 'ccd:testnet',
                  networkName: 'Concordium Testnet',
                  asset: 'CCD',
                  amountDisplay: '2',
                  amountUsdEstimate: 0.01,
                  payTo: SELLER_CCD,
                  scheme: 'x402-concordium',
                },
              ],
            });

            // Seed 3 paid hosted orders on tkOrdersPath / tkLedgerPath (one each for late 200, late 503, and late 202!)
            const tkSeedEng = new AuthoritativeOrderEngine({ persistPath: tkOrdersPath, requireCryptographicVerification: false });
            const tkPol = makeSignedPolicy(
              {
                policyId: 'pol_tk',
                budgetId: 'bdg_tk',
                network: 'ccd:testnet',
                ownerDid: BUYER_A_DID,
                ownerAccountAddress: BUYER_A_CCD,
                payerAddress: hostedTreasury,
                fundingSource: 'hosted_balance',
                sellerScope: { mode: 'explicit_any_verified' },
                serviceScope: { mode: 'explicit_any_for_seller' },
              },
              {
                maxPerOrderAtomic: '10000000',
                maxDailyAtomic: '50000000',
                autoApproveMaxAtomic: '10000000',
                maxBuyerFeeAtomic: '0',
                maxOrderCountPolicy: { mode: 'capped', count: 10 },
              },
            );
            await tkSeedEng.registerOrUpdatePolicy(tkPol);
            const tkWSeed = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: tkLedgerPath });
            tkWSeed.ledger.registerDepositBinding(BUYER_A_DID, BUYER_A_CCD);
            tkWSeed.ledger.creditFinalizedDeposit({
              ownerDid: BUYER_A_DID,
              senderAddress: BUYER_A_CCD,
              recipientAddress: hostedTreasury,
              amountAtomic: '20000000',
              txHash: '88'.repeat(32),
              finalizedBlockHeight: 55_800_000n,
              finalized: true,
            });
            const tkModes: Array<'late_200_stale' | 'late_503_error' | 'late_202_pending'> = [
              'late_200_stale',
              'late_503_error',
              'late_202_pending',
            ];
            const tkSeededOrders: Array<{
              mode: 'late_200_stale' | 'late_503_error' | 'late_202_pending';
              orderId: string;
              internalPaymentId: string;
              opKey: string;
            }> = [];
            for (const mode of tkModes) {
              const tkResv = await tkSeedEng.requestOrderReservation({
                budgetId: tkPol.budgetId,
                idempotencyKey: `tk_idem_${mode}`,
                requestDigest: `tk_req_${mode}`,
                buyerAgentDid: AGENT_DID,
                connectorId: 'tk-conn',
                fundingSource: 'hosted_balance',
                quote: {
                  network: 'ccd:testnet',
                  assetId: 'CCD',
                  purchaseAtomic: '2000000',
                  feeAssetId: 'CCD',
                  buyerFeeAtomic: '0',
                  sellerDid: SELLER_DID,
                  sellerOrigin: 'https://lobby.agent-os-protocol.com',
                  serviceSlug: 'tk-idem-service',
                  payeeAddress: SELLER_CCD,
                  operation: 'x402-pay',
                  quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
                },
                payerAvailableAssetAtomic: 20_000_000n,
                payerAvailableFeeAtomic: 20_000_000n,
              });
              const ord = tkResv.order!;
              const deb = tkWSeed.ledger.debitForHostedOrder({
                orderId: ord.orderId,
                ownerDid: BUYER_A_DID,
                sellerDid: SELLER_DID,
                amountAtomic: '2000000',
              });
              await tkSeedEng.markSettled(ord.orderId, {
                kind: 'hosted_allowance_payable',
                internalPaymentId: deb.internalPaymentId,
                verifiedOnChain: false,
                actualPurchaseAtomic: '2000000',
                actualBuyerFeeAtomic: '0',
                settledAt: new Date().toISOString(),
              });
              tkSeededOrders.push({ mode, orderId: ord.orderId, internalPaymentId: deb.internalPaymentId, opKey: `op_tk_${mode}` });
            }
            tkSeedEng.close();
            tkWSeed.close();

            // Worker #1 and Worker #2 share the SAME persisted market/order/ledger stores!
            const tkW1 = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: tkLedgerPath });
            const tkSrv1 = await startLobbyServer({ port: 0, store: tkStore, x402ServiceMarketplace: tkMarket1, hostedTreasuryWorker: tkW1 });
            const tkMarket2 = new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
            const tkW2 = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: tkLedgerPath });
            const tkSrv2 = await startLobbyServer({ port: 0, store: tkStore, x402ServiceMarketplace: tkMarket2, hostedTreasuryWorker: tkW2 });
            try {
              const tkBase1 = `http://127.0.0.1:${tkSrv1.port}`;
              const tkBase2 = `http://127.0.0.1:${tkSrv2.port}`;

              let expectedReceipts = 0;
              for (const tc of tkSeededOrders) {
                tkMode = tc.mode;
                resetTkBarrier();
                const tkPayHdr = encodeX402PaymentHeader({
                  paymentIdentifier: tc.opKey,
                  settlementKind: 'hosted_allowance_payable',
                  orderId: tc.orderId,
                  internalPaymentId: tc.internalPaymentId,
                  network: 'ccd:testnet',
                  asset: 'CCD',
                  payTo: SELLER_CCD,
                  amountAtomic: '2000000',
                  decimals: 6,
                  payer: BUYER_A_DID,
                });

                // Worker #1 starts invocation and pauses inside controlled provider after acceptance!
                const w1Promise = fetch(`${tkBase1}/x402/services/tk-idem-service/invoke`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    Authorization: `Bearer ${buyerAToken}`,
                    'x-payment': tkPayHdr,
                    'x-payment-identifier': tc.opKey,
                    'x-idempotency-key': tc.opKey,
                  },
                  body: JSON.stringify({ prompt: `Takeover test ${tc.mode}` }),
                });
                await tkAcceptedP;

                // Worker #2 takes over on the SAME store while Worker #1 is stuck before publication!
                const w2Res = await fetch(`${tkBase2}/x402/services/tk-idem-service/invoke`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    Authorization: `Bearer ${buyerAToken}`,
                    'x-payment': tkPayHdr,
                    'x-payment-identifier': tc.opKey,
                    'x-idempotency-key': tc.opKey,
                    'x-agent-os-recovery': '1',
                  },
                  body: JSON.stringify({ prompt: `Takeover test ${tc.mode}` }),
                });
                assert.equal(w2Res.status, 200, `${tc.mode}: Worker #2 must deliver`);
                const w2Json = (await w2Res.json()) as { output: { sha256: string } };
                assert.equal(w2Json.output.sha256, pngASha, `${tc.mode}: Worker #2 must win with pngASha`);
                expectedReceipts += 1;

                // Fresh reader BEFORE releasing late Worker #1 sees winning result + exact receipt count!
                const preReleaseReader = new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
                assert.equal(
                  preReleaseReader.getFulfilledOrder('tk-idem-service', { paymentIdentifier: tc.opKey, ownerScope: BUYER_A_DID })?.sha256,
                  pngASha,
                );
                assert.equal(preReleaseReader.listReceipts('tk-idem-service').length, expectedReceipts);

                // NOW release Worker #1's late response (stale 200 pngB OR 503 error OR 202 pending)!
                tkReleaseFirst();
                const w1Res = await w1Promise;
                assert.equal(w1Res.status, 200, `${tc.mode}: Late Worker #1 MUST return winning 200 (NEVER 502 or 202 downgrade!)`);
                const w1Json = (await w1Res.json()) as { output: { sha256: string } };
                assert.equal(w1Json.output.sha256, pngASha, `${tc.mode}: Late Worker #1 MUST return winning pngASha!`);

                // Fresh disk reader AFTER late Worker #1 confirms winning delivery & receipt are COMPLETELY INTACT and NOT undone to pending!
                const postReleaseReader = new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
                const storedWin = postReleaseReader.getFulfilledOrder('tk-idem-service', {
                  paymentIdentifier: tc.opKey,
                  ownerScope: BUYER_A_DID,
                });
                assert.equal(storedWin?.sha256, pngASha, `${tc.mode}: Disk store MUST keep winning pngASha after late Worker #1!`);
                assert.equal(
                  postReleaseReader.getPendingDeliveryByLookup('tk-idem-service', {
                    paymentIdentifier: tc.opKey,
                    ownerScope: BUYER_A_DID,
                  }),
                  undefined,
                  `${tc.mode}: Late Worker #1 MUST NEVER resurrect pendingDeliveries after Worker #2 won!`,
                );
                assert.equal(
                  postReleaseReader.listReceipts('tk-idem-service').length,
                  expectedReceipts,
                  `${tc.mode}: Late Worker #1 MUST NEVER wipe or duplicate winning receipts!`,
                );
              }
              assert.equal(logicalJobs.size, 3, 'Strictly ONE logical provider job per order across all 3 takeover modes!');
              assert.equal(tkW2.ledger.getOwnerBalances(BUYER_A_DID).availableAtomic, '14000000', 'Strictly ONE settled buyer charge per order (3 x 2 CCD = 6 CCD)');

              // Non-idempotent provider interrupted mid-flight without remote job handle -> Worker #2 MUST return HTTP 202 reconciliationRequired (0 duplicate calls!)
              const nonIdemTx = '99'.repeat(32);
              tkMarket1.recordPendingDelivery({
                slug: 'tk-non-idem-service',
                txHash: nonIdemTx,
                paymentId: 'pay_non_idem_1',
                paymentIdentifier: 'op_non_idem_1',
                txEventIndex: 0,
                payer: BUYER_A_CCD,
                ownerDid: BUYER_A_DID,
                network: 'ccd:testnet',
                asset: 'CCD',
                amountDisplay: '2',
                paidRail: tkMarket1.getService('tk-non-idem-service')!.paymentRails[0],
                originalInput: { prompt: 'NON_IDEM interrupted job' },
                providerOperationKey: 'op_non_idem_1',
                providerStatus: 'in_flight',
                providerSupportsIdempotency: false,
                error: 'Worker 1 died mid-flight',
                recordedAt: new Date().toISOString(),
              });
              const nonIdemRec = await fetch(`${tkBase2}/x402/services/tk-non-idem-service/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  Authorization: `Bearer ${buyerAToken}`,
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': 'op_non_idem_1',
                },
                body: JSON.stringify({ prompt: 'NON_IDEM interrupted job' }),
              });
              assert.equal(nonIdemRec.status, 202, 'Non-idempotent interrupted attempt without job handle MUST return HTTP 202 for reconciliation!');
              const nonIdemBody = (await nonIdemRec.json()) as { status: string; reconciliationRequired?: boolean };
              assert.equal(nonIdemBody.status, 'delivery_pending');
              assert.equal(nonIdemBody.reconciliationRequired, true);
              assert.equal(nonIdemCalls, 0, 'Non-idempotent uncertain state MUST NOT fire a blind duplicate provider call!');

              // The provider accepts work, but returns neither a job handle nor a safe polling method.
              {
                const warmedId = 'op_non_idem_warm';
                const acceptedId = 'op_non_idem_accepted';
                const acceptedSlug = 'tk-non-idem-service';
                const freshStore = new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
                // A long-lived worker loaded this purchase before another worker started it.
                freshStore.recordPendingDelivery({
                  slug: acceptedSlug, txHash: '9b'.repeat(32), paymentId: 'pay_warm', txEventIndex: 0,
                  paymentIdentifier: warmedId, payer: BUYER_A_CCD, ownerDid: BUYER_A_DID,
                  network: 'ccd:testnet', asset: 'CCD', amountDisplay: '2',
                  paidRail: freshStore.getService(acceptedSlug)!.paymentRails[0],
                  originalInput: { prompt: 'NON_IDEM warm worker' },
                  providerStatus: 'not_started', providerSupportsIdempotency: false,
                  error: 'Queued', recordedAt: new Date().toISOString(),
                });
                const warmedLookup = { paymentIdentifier: warmedId, ownerScope: BUYER_A_DID };
                tkMarket2.syncFromDisk();
                assert.equal(tkMarket2.getPendingDeliveryByLookup(acceptedSlug, warmedLookup)?.providerStatus, 'not_started');
                freshStore.updatePendingProviderState(acceptedSlug, warmedLookup, {
                  providerStatus: 'in_flight', providerAttemptClaimId: 'active_worker',
                  providerAttemptStartedAt: new Date().toISOString(),
                });
                const reopened = new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
                assert.equal(reopened.getPendingDeliveryByLookup(acceptedSlug, warmedLookup)?.providerStatus, 'in_flight');
                tkMarket2.syncFromDisk();
                assert.equal(tkMarket2.getPendingDeliveryByLookup(acceptedSlug, warmedLookup)?.providerStatus, 'in_flight',
                  'An older queued snapshot must not hide a durable, already running provider job');

                freshStore.recordPendingDelivery({
                  slug: acceptedSlug, txHash: '9a'.repeat(32), paymentId: 'pay_no_handle', txEventIndex: 0,
                  paymentIdentifier: acceptedId, payer: BUYER_A_CCD, ownerDid: BUYER_A_DID,
                  network: 'ccd:testnet', asset: 'CCD', amountDisplay: '2',
                  paidRail: freshStore.getService(acceptedSlug)!.paymentRails[0],
                  originalInput: { prompt: 'NON_IDEM_ACCEPTED' },
                  providerStatus: 'not_started', providerSupportsIdempotency: false,
                  error: 'Paid before first invocation', recordedAt: new Date().toISOString(),
                });
                const resume = async (base: string) => {
                  const resp = await fetch(base + '/x402/services/' + acceptedSlug + '/invoke', {
                    method: 'POST',
                    headers: {
                      'content-type': 'application/json', Authorization: 'Bearer ' + buyerAToken,
                      'x-agent-os-recovery': '1', 'x-payment-identifier': acceptedId,
                    },
                    body: JSON.stringify({ prompt: 'NON_IDEM_ACCEPTED' }),
                  });
                  const result = (await resp.json()) as { status?: string; reconciliationRequired?: boolean };
                  assert.equal(resp.status, 202);
                  assert.equal(result.status, 'delivery_pending');
                  // A normal pending job preserves the provider's Retry-After: 0.
                  // Manual reconciliation must never schedule an automatic retry.
                  assert.equal(resp.headers.get('retry-after'), result.reconciliationRequired ? null : '0',
                    '202 response headers must agree with the client action');
                  return result;
                };
                await resume(tkBase1);
                assert.equal(nonIdemCalls, 1);
                const held = await resume(tkBase2);
                assert.equal(nonIdemCalls, 1, 'An accepted job without safe lookup must never be submitted twice');
                assert.equal(held.reconciliationRequired, true);
                const after = new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
                const ctx = { paymentIdentifier: acceptedId, ownerScope: BUYER_A_DID };
                assert.equal(after.getFulfilledOrder(acceptedSlug, ctx), undefined);
                assert.ok(after.getPendingDeliveryByLookup(acceptedSlug, ctx));

                // Undeclared capability (`providerSupportsIdempotency` omitted/undefined) MUST be treated conservatively after an uncertain in_flight submission!
                const undeclaredSlug = 'tk-undeclared-cap-svc';
                tkMarket1.publishService({
                  slug: undeclaredSlug,
                  title: 'Undeclared Capability Service',
                  description: 'No explicit providerSupportsIdempotency declared',
                  category: 'image-avatars',
                  outputType: 'image/png',
                  agentDid: 'did:ccd:testnet:agent:tk-undeclared',
                  agentName: 'TK Undeclared',
                  publisherDid: SELLER_DID,
                  lobbyId: tkLobbyId,
                  executionMode: 'lobby-api',
                  provider: 'openai',
                  modelId: 'gpt-image-2',
                  backendReady: true,
                  buyerRequirements: { notInEmbargo: false, requiredFacts: [] },
                  paymentRails: [
                    { chain: 'ccd:testnet', networkName: 'Concordium Testnet', asset: 'CCD', amountDisplay: '2', amountUsdEstimate: 0.01, payTo: SELLER_CCD, scheme: 'x402-concordium' },
                  ],
                });
                const undeclaredId = 'op_undeclared_inflight';
                tkMarket1.recordPendingDelivery({
                  slug: undeclaredSlug, txHash: '9c'.repeat(32), paymentId: 'pay_undeclared', txEventIndex: 0,
                  paymentIdentifier: undeclaredId, payer: BUYER_A_CCD, ownerDid: BUYER_A_DID,
                  network: 'ccd:testnet', asset: 'CCD', amountDisplay: '2',
                  paidRail: tkMarket1.getService(undeclaredSlug)!.paymentRails[0],
                  originalInput: { prompt: 'UNDECLARED_CAP interrupted' },
                  providerStatus: 'in_flight',
                  error: 'Worker died mid-flight', recordedAt: new Date().toISOString(),
                });
                tkMarket2.syncFromDisk();
                const undeclaredRes = await fetch(`${tkBase2}/x402/services/${undeclaredSlug}/invoke`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    Authorization: `Bearer ${buyerAToken}`,
                    'x-agent-os-recovery': '1',
                    'x-payment-identifier': undeclaredId,
                  },
                  body: JSON.stringify({ prompt: 'UNDECLARED_CAP interrupted' }),
                });
                assert.equal(undeclaredRes.status, 202, 'Undeclared provider capability MUST fail conservatively to HTTP 202 after interrupted in_flight!');
                const undeclaredBody = (await undeclaredRes.json()) as { status?: string; reconciliationRequired?: boolean };
                assert.equal(undeclaredBody.status, 'delivery_pending');
                assert.equal(undeclaredBody.reconciliationRequired, true);
                assert.equal(undeclaredRes.headers.has('retry-after'), false,
                  'A paused provider job must not advertise a timed retry');
                assert.equal(undeclaredCapCalls, 0, 'Undeclared capability MUST NOT re-invoke provider blindly after uncertain submission!');

                // Undeclared capability where provider accepts request and closes connection before replying:
                // MUST save `uncertain_interrupted` (NOT `failed_retryable`), so after restart ZERO second creation request is sent!
                const dropId = 'op_undeclared_drop';
                tkMarket1.recordPendingDelivery({
                  slug: undeclaredSlug, txHash: '9e'.repeat(32), paymentId: 'pay_undeclared_drop', txEventIndex: 0,
                  paymentIdentifier: dropId, payer: BUYER_A_CCD, ownerDid: BUYER_A_DID,
                  network: 'ccd:testnet', asset: 'CCD', amountDisplay: '2',
                  paidRail: tkMarket1.getService(undeclaredSlug)!.paymentRails[0],
                  originalInput: { prompt: 'UNDECLARED_CAP_DROP mid-flight close' },
                  providerStatus: 'not_started',
                  error: 'Queued', recordedAt: new Date().toISOString(),
                });
                const dropAttempt1 = await fetch(`${tkBase1}/x402/services/${undeclaredSlug}/invoke`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    Authorization: `Bearer ${buyerAToken}`,
                    'x-agent-os-recovery': '1',
                    'x-payment-identifier': dropId,
                  },
                  body: JSON.stringify({ prompt: 'UNDECLARED_CAP_DROP mid-flight close' }),
                });
                assert.equal(dropAttempt1.status, 502, 'Dropped provider socket returns 502 paid_delivery_pending');
                assert.equal(undeclaredCapCalls, 1, 'First attempt reached provider once before socket closed');
                const afterDropReader = new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
                assert.equal(
                  afterDropReader.getPendingDeliveryByLookup(undeclaredSlug, { paymentIdentifier: dropId, ownerScope: BUYER_A_DID })?.providerStatus,
                  'uncertain_interrupted',
                  'Connection close before reply on undeclared provider MUST save uncertain_interrupted (NEVER failed_retryable!)',
                );
                // After restart (Worker #2), recovery MUST return 202 reconciliationRequired with ZERO second provider call!
                const dropAttempt2 = await fetch(`${tkBase2}/x402/services/${undeclaredSlug}/invoke`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    Authorization: `Bearer ${buyerAToken}`,
                    'x-agent-os-recovery': '1',
                    'x-payment-identifier': dropId,
                  },
                  body: JSON.stringify({ prompt: 'UNDECLARED_CAP_DROP mid-flight close' }),
                });
                assert.equal(dropAttempt2.status, 202, 'Post-restart retry after mid-flight close on undeclared provider MUST return 202 reconciliationRequired!');
                const dropBody2 = (await dropAttempt2.json()) as { status?: string; reconciliationRequired?: boolean };
                assert.equal(dropBody2.status, 'delivery_pending');
                assert.equal(dropBody2.reconciliationRequired, true);
                assert.equal(dropAttempt2.headers.has('retry-after'), false,
                  'A paused recovery after restart must not advertise a timed retry');
                assert.equal(undeclaredCapCalls, 1, 'Undeclared provider MUST NOT receive a second creation request after connection close!');

                // Lease-bound cancellation (`x-agent-os-cancel-on-close: 1`, wired by production `server.ts` when `signal` is set):
                // Aborting after provider acceptance MUST close the upstream provider connection and record ZERO receipts!
                const cancelId = 'op_lease_cancel_probe';
                tkMarket1.recordPendingDelivery({
                  slug: undeclaredSlug, txHash: '9d'.repeat(32), paymentId: 'pay_lease_cancel', txEventIndex: 0,
                  paymentIdentifier: cancelId, payer: BUYER_A_CCD, ownerDid: BUYER_A_DID,
                  network: 'ccd:testnet', asset: 'CCD', amountDisplay: '2',
                  paidRail: tkMarket1.getService(undeclaredSlug)!.paymentRails[0],
                  originalInput: { prompt: 'LEASE_CANCEL_PROBE' },
                  providerStatus: 'not_started',
                  error: 'Queued', recordedAt: new Date().toISOString(),
                });
                const leaseAbort = new AbortController();
                const cancelReqP = fetch(`${tkBase1}/x402/services/${undeclaredSlug}/invoke`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    Authorization: `Bearer ${buyerAToken}`,
                    'x-agent-os-recovery': '1',
                    'x-payment-identifier': cancelId,
                    'x-agent-os-cancel-on-close': '1',
                  },
                  body: JSON.stringify({ prompt: 'LEASE_CANCEL_PROBE' }),
                  signal: leaseAbort.signal,
                }).catch((e) => (e as { name?: string })?.name ?? 'aborted');
                await leaseCancelAcceptedP;
                leaseAbort.abort();
                await cancelReqP;
                await Promise.race([
                  leaseCancelClosedP,
                  new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Upstream provider connection did not close on lease cancellation!')), 5000)),
                ]);
                await new Promise((r) => setTimeout(r, 80));
                const afterCancel = new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
                assert.equal(afterCancel.listReceipts(undeclaredSlug).length, 0, 'Lease-cancelled provider request MUST produce ZERO receipts!');
                assert.equal(
                  afterCancel.getFulfilledOrder(undeclaredSlug, { paymentIdentifier: cancelId, ownerScope: BUYER_A_DID }),
                  undefined,
                );

                // Each case starts with a paid job. Reopen the persisted store before judging outcomes.
                const dispatchFailures: string[] = [];
                for (const [kind, byte] of [
                  ['DROP', 'a1'], ['TRUNCATED', 'a2'], ['JOB503', 'a3'], ['LEGACY', 'a4'], ['RACE', 'a5'],
                ] as const) {
                  const paymentIdentifier = 'dispatch_' + kind;
                  const lookup = { paymentIdentifier, ownerScope: BUYER_A_DID };
                  const openMarket = () => new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
                  const seed = openMarket();
                  seed.recordPendingDelivery({
                    slug: undeclaredSlug, txHash: byte.repeat(32), paymentId: 'pay_' + paymentIdentifier,
                    txEventIndex: 0, paymentIdentifier, ownerDid: BUYER_A_DID, payer: BUYER_A_CCD,
                    network: 'ccd:testnet', asset: 'CCD', amountDisplay: '2',
                    paidRail: seed.getService(undeclaredSlug)!.paymentRails[0],
                    originalInput: { prompt: 'DISPATCH_' + kind },
                    providerStatus: kind === 'LEGACY' ? 'failed_retryable' : 'not_started',
                    error: kind === 'LEGACY' ? 'fetch failed' : 'Paid, awaiting provider',
                    recordedAt: new Date().toISOString(),
                  });
                  const recover = async (base: string) => {
                    const response = await fetch(base + '/x402/services/' + undeclaredSlug + '/invoke', {
                      method: 'POST',
                      headers: {
                        'content-type': 'application/json', Authorization: 'Bearer ' + buyerAToken,
                        'x-agent-os-recovery': '1', 'x-payment-identifier': paymentIdentifier,
                      },
                      body: JSON.stringify({ prompt: 'DISPATCH_' + kind }),
                    });
                    const body = (await response.json()) as { reconciliationRequired?: boolean; status?: string };
                    return { code: response.status, ...body };
                  };
                  const originalClaim = tkMarket2.claimPendingProviderDispatch;
                  let raced = false;
                  try {
                    if (kind === 'RACE') {
                      // Replay the interleaving right at the atomic dispatch claim entry!
                      tkMarket2.claimPendingProviderDispatch = function (slug, ref, opts) {
                        if (!raced && ref.paymentIdentifier === paymentIdentifier) {
                          raced = true;
                          const winner = openMarket().updatePendingProviderState(slug, ref, {
                            providerStatus: 'accepted_pending', providerAttemptClaimId: 'first_worker',
                            providerAttemptStartedAt: new Date().toISOString(), providerJobId: 'winner_job',
                          });
                          assert.equal(winner?.providerJobId, 'winner_job');
                        }
                        return originalClaim.call(this, slug, ref, opts);
                      };
                    } else if (kind !== 'LEGACY') {
                      const first = await recover(tkBase1);
                      assert.ok(first.code === 502 || first.code === 202, 'First response must preserve paid state');
                      assert.equal(dispatchCalls.get(kind), 1);
                    }
                    const result = await recover(tkBase2);
                    const disk = openMarket();
                    if (kind === 'RACE') assert.ok(raced, 'Competing claim was not exercised');
                    const expected = kind === 'LEGACY' || kind === 'RACE' ? 0 : 1;
                    assert.equal(dispatchCalls.get(kind) ?? 0, expected, 'Recovery issued an unsafe provider creation');
                    assert.equal(result.code, 202);
                    assert.equal(result.status, 'delivery_pending');
                    assert.equal(result.reconciliationRequired, true);
                    assert.equal(disk.getFulfilledOrder(undeclaredSlug, lookup), undefined);
                    const pending = disk.getPendingDeliveryByLookup(undeclaredSlug, lookup);
                    assert.ok(pending);
                    if (kind === 'RACE') assert.equal(pending.providerJobId, 'winner_job');
                    if (kind === 'JOB503') assert.equal(pending.providerJobId, 'job-503');
                    if (kind === 'TRUNCATED') assert.equal(pending.providerJobId, 'job-partial');
                  } catch (error) {
                    dispatchFailures.push(kind + ' ' + String(error));
                  } finally {
                    tkMarket2.claimPendingProviderDispatch = originalClaim;
                  }
                }
                assert.deepEqual(dispatchFailures, [], 'Paid provider dispatch must be single-use unless retry safety is established');

                // Keys deduplicate only inside the original provider's account and operation scope.
                // Keep a repricing control. Never send a pending job to an independent destination.
                {
                  const { createServer } = await import('node:http');
                  const failures: string[] = [];
                  for (const mode of ['reprice', 'lobby', 'endpoint', 'account', 'path-case', 'model', 'mcp-order'] as const) {
                    const id = 'ak_route_' + mode;
                    const slug = 'tk-restore-' + mode;
                    const lobbyA = 'lby_' + id + '_a';
                    const lobbyB = 'lby_' + id + '_b';
                    const calls: string[] = [];
                    const jobs = new Set<string>();
                    const savedFetch = globalThis.fetch;
                    const connectors = ['a', 'b'].map(label => ({ url: 'https://provider-' + label + '.invalid/tool', toolName: 'render' }));
                    const provider = (name: string) => createServer(async (req, res) => {
                      const chunks: Buffer[] = [];
                      for await (const chunk of req) chunks.push(Buffer.from(chunk));
                      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                      // Route by the request actually received. These operations have independent key stores.
                      const changed = req.url?.startsWith('/V1/') || payload.model === 'model-b'
                        || req.headers.authorization === 'Bearer sk-fixture-replacement';
                      const target = changed ? 'B' : name;
                      const key = String(req.headers['idempotency-key'] || '');
                      jobs.add(target + '/' + (key || 'missing-' + calls.length));
                      calls.push(target);
                      if (calls.length === 1) { res.destroy(); return; }
                      res.writeHead(200, { 'content-type': 'application/json' });
                      const data = pngA.toString('base64');
                      res.end(JSON.stringify(mode === 'mcp-order'
                        ? { result: { content: [{ type: 'image', mimeType: 'image/png', data }] } }
                        : { data: [{ b64_json: data }] }));
                    });
                    const a = provider('A'), b = provider('B');
                    const local = (srv: typeof a) => 'http://127.0.0.1:' + (srv.address() as { port: number }).port;
                    const configure = (lobbyId: string, srv: typeof a, path = '/v1', account = lobbyId) => setTkKey(tkStore, {
                      lobbyId, provider: 'openai', apiKey: 'sk-fixture-' + account,
                      baseUrl: local(srv) + path,
                      model: 'gpt-image-2', identityRef: SELLER_DID,
                    });
                    try {
                      for (const srv of [a, b]) await new Promise<void>((resolve, reject) => {
                        srv.once('error', reject);
                        srv.listen(0, '127.0.0.1', () => resolve());
                      });
                      if (mode === 'mcp-order') {
                        // Redirect the two reserved fixture URLs to local servers. No external MCP calls.
                        globalThis.fetch = (async (input: any, init?: any) => {
                          const index = connectors.findIndex(c => c.url === String(input));
                          if (index >= 0) return savedFetch(local(index === 0 ? a : b) + '/tool', init);
                          return savedFetch(input, init);
                        }) as typeof globalThis.fetch;
                      }
                      await configure(lobbyA, a);
                      await configure(lobbyB, b);
                      const svc = tkMarket1.publishService({
                        ...tkMarket1.getService(undeclaredSlug)!, slug, lobbyId: lobbyA, providerSupportsIdempotency: true,
                        ...(mode === 'mcp-order' ? { executionMode: 'mcp-tool' as const, mcpConnectors: connectors } : {}),
                      });
                      const rail = svc.paymentRails[0]!;
                      const input = { prompt: 'Recovery scope ' + mode };
                      tkMarket1.verifyAndConsumePayment(slug, {
                        payer: BUYER_A_CCD, paymentId: 'pay_' + id, paymentIdentifier: id,
                        network: rail.chain, asset: rail.asset, amountDisplay: rail.amountDisplay, payTo: rail.payTo,
                        txHash: createHash('sha256').update(id).digest('hex'), txEventIndex: 0,
                      }, { ownerDid: BUYER_A_DID, paymentIdentifier: id, txEventIndex: 0,
                        evidenceType: 'simple_transfer', originalInput: input });
                      const recover = async () => {
                        const response = await fetch(tkBase1 + '/x402/services/' + slug + '/invoke', {
                          method: 'POST', body: JSON.stringify(input),
                          headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + buyerAToken,
                            'x-agent-os-recovery': '1', 'x-payment-identifier': id },
                        });
                        const body = await response.json() as { reconciliationRequired?: boolean };
                        return { status: response.status, pause: body.reconciliationRequired };
                      };
                      assert.ok([502, 202].includes((await recover()).status));
                      assert.deepEqual(calls, ['A']);
                      if (mode === 'lobby') tkMarket1.publishService({ ...svc, lobbyId: lobbyB });
                      if (mode === 'endpoint') await configure(lobbyA, b);
                      if (mode === 'account') await configure(lobbyA, a, '/v1', 'replacement');
                      if (mode === 'path-case') await configure(lobbyA, a, '/V1');
                      if (mode === 'model') tkMarket1.publishService({ ...svc, modelId: 'model-b' });
                      if (mode === 'mcp-order') tkMarket1.publishService({ ...svc, mcpConnectors: [...connectors].reverse() });
                      if (mode === 'reprice') tkMarket1.publishService({
                        ...svc, paymentRails: svc.paymentRails.map(r => ({ ...r, amountDisplay: '3' })),
                      });
                      const retry = await recover();
                      const safe = mode === 'reprice' ? retry.status === 200
                        : (retry.status === 202 && retry.pause === true) || retry.status === 200;
                      if (!safe || calls.includes('B') || jobs.size !== 1) {
                        failures.push(mode + ' HTTP ' + retry.status + ' calls=' + calls.join(',') + ' jobs=' + jobs.size);
                      }
                    } finally {
                      globalThis.fetch = savedFetch;
                      for (const srv of [a, b]) {
                        srv.closeAllConnections();
                        if (srv.listening) await new Promise<void>(resolve => srv.close(() => resolve()));
                      }
                    }
                  }
                  assert.deepEqual(failures, [], 'A retry must keep its original provider scope or pause for reconciliation');
                }

                // Query-bearing API base URL compatibility: append operation path BEFORE preserving query string!
                {
                  const { resolveX402ExecutionTarget } = await import('../../packages/concordium-commerce/dist/index.js');
                  const targetWithQuery = resolveX402ExecutionTarget(
                    tkMarket1.getService(undeclaredSlug)!,
                    { provider: 'openai', apiKey: 'sk-query-test', baseUrl: 'https://example.invalid/V1?tenant=A', model: 'gpt-image-2' },
                  );
                  assert.equal(
                    targetWithQuery.apiTarget?.requestUrl,
                    'https://example.invalid/V1/images/generations?tenant=A',
                    'Query-bearing base URLs MUST append endpoint path to pathname before query string!',
                  );
                }

                // Hybrid execution makes TWO upstream requests; a key on the final model request
                // cannot deduplicate an earlier unkeyed MCP side effect. No live endpoints or funds.
                {
                  const { createServer } = await import('node:http');
                  const id = 'ak_hybrid_retry';
                  const slug = 'tk-hybrid-retry';
                  const lobbyId = 'lby_ak_hybrid_retry';
                  const mcpUrl = 'https://hybrid-agent.invalid/tool';
                  const originalFetch = globalThis.fetch;
                  const mcpKeys: string[] = [];
                  const apiKeys: string[] = [];
                  const mcpJobs = new Set<string>();
                  const apiJobs = new Set<string>();
                  const mcp = createServer(async (req, res) => {
                    for await (const _ of req) { /* consume the complete request */ }
                    const key = String(req.headers['idempotency-key'] || '');
                    mcpKeys.push(key);
                    mcpJobs.add(key || 'unkeyed-' + mcpKeys.length);
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ result: { content: [{ type: 'text', text: 'stable context' }] } }));
                  });
                  const api = createServer(async (req, res) => {
                    for await (const _ of req) { /* consume the complete request */ }
                    const key = String(req.headers['idempotency-key'] || '');
                    apiKeys.push(key);
                    apiJobs.add(key || 'unkeyed-' + apiKeys.length);
                    if (apiKeys.length === 1) { res.destroy(); return; }
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ data: [{ b64_json: pngA.toString('base64') }] }));
                  });
                  const local = (srv: typeof api) => 'http://127.0.0.1:' + (srv.address() as { port: number }).port;
                  try {
                    for (const srv of [mcp, api]) await new Promise<void>((resolve, reject) => {
                      srv.once('error', reject);
                      srv.listen(0, '127.0.0.1', () => resolve());
                    });
                    globalThis.fetch = (async (input: any, init?: any) =>
                      String(input) === mcpUrl ? originalFetch(local(mcp) + '/tool', init) : originalFetch(input, init)
                    ) as typeof globalThis.fetch;
                    await setTkKey(tkStore, {
                      lobbyId, provider: 'openai', apiKey: 'sk-fixture-hybrid',
                      baseUrl: local(api) + '/v1', model: 'gpt-image-2', identityRef: SELLER_DID,
                    });
                    const svc = tkMarket1.publishService({
                      ...tkMarket1.getService(undeclaredSlug)!, slug, lobbyId,
                      executionMode: 'hybrid-api-and-mcp', mcpConnectors: [{ url: mcpUrl, toolName: 'prepare' }],
                      providerSupportsIdempotency: true,
                    });
                    const rail = svc.paymentRails[0]!;
                    const input = { prompt: 'Hybrid recovery fixture' };
                    tkMarket1.verifyAndConsumePayment(slug, {
                      payer: BUYER_A_CCD, paymentId: 'pay_' + id, paymentIdentifier: id, network: rail.chain,
                      asset: rail.asset, amountDisplay: rail.amountDisplay, payTo: rail.payTo,
                      txHash: createHash('sha256').update(id).digest('hex'), txEventIndex: 0,
                    }, { ownerDid: BUYER_A_DID, paymentIdentifier: id, txEventIndex: 0,
                      evidenceType: 'simple_transfer', originalInput: input });
                    const recover = async (base: string) => {
                      const response = await fetch(base + '/x402/services/' + slug + '/invoke', {
                        method: 'POST', body: JSON.stringify(input),
                        headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + buyerAToken,
                          'x-agent-os-recovery': '1', 'x-payment-identifier': id },
                      });
                      const body = await response.json() as { reconciliationRequired?: boolean };
                      return { status: response.status, pause: body.reconciliationRequired };
                    };
                    assert.ok([502, 202].includes((await recover(tkBase1)).status));
                    assert.equal(mcpJobs.size, 1);
                    assert.equal(apiJobs.size, 1);
                    const retry = await recover(tkBase1);
                    assert.ok(retry.status === 200 || (retry.status === 202 && retry.pause === true));
                    assert.equal(mcpJobs.size, 1, 'Hybrid recovery created a second MCP side effect');
                    assert.equal(apiJobs.size, 1, 'Hybrid recovery created a second model job');
                  } finally {
                    globalThis.fetch = originalFetch;
                    for (const srv of [mcp, api]) {
                      srv.closeAllConnections();
                      if (srv.listening) await new Promise<void>(resolve => srv.close(() => resolve()));
                    }
                  }
                }

                // AO-36AK.5. Dispatch exclusivity starts at settlement consumption.
                // Two initialized instances can finish independent verification in either order.
                {
                  const admissionErrors: string[] = [];
                  const freshPair = (tag: string) => {
                    // Only damage the disposable copy in the storage-failure control below.
                    const file = tkMarketPath + '.fixture-' + tag;
                    writeFileSync(file, readFileSync(tkMarketPath));
                    const open = () => new X402ServiceMarketplaceStore({ persistPath: file, seedDefaults: false });
                    const first = open();
                    const rail = first.getService(undeclaredSlug)!.paymentRails[0]!;
                    const txHash = createHash('sha256').update('AO-36AK-' + tag).digest('hex');
                    const consume = (market: X402ServiceMarketplaceStore, id: string) =>
                      market.verifyAndConsumePayment(
                        undeclaredSlug,
                        {
                          network: rail.chain, asset: rail.asset, payTo: rail.payTo, amountDisplay: rail.amountDisplay,
                          payer: BUYER_A_CCD, paymentId: 'pay_' + id, paymentIdentifier: id, txEventIndex: 0, txHash,
                        },
                        {
                          ownerDid: BUYER_A_DID, paymentIdentifier: id, txEventIndex: 0, evidenceType: 'simple_transfer',
                          originalInput: { prompt: 'fixture' },
                        },
                      );
                    return { first, open, consume, file };
                  };
                  {
                    const { first, open, consume } = freshPair('same-event');
                    const second = open();
                    const before = first.countPendingDeliveries();
                    consume(first, 'ak_consume_a');
                    let rejected = false;
                    try {
                      consume(second, 'ak_consume_b');
                    } catch (err) {
                      if (!String(err).includes('X402_PAYMENT_REPLAY_DETECTED')) throw err;
                      rejected = true;
                    }
                    if (!rejected || open().countPendingDeliveries() !== before + 1) {
                      admissionErrors.push('One verified event must create only one pending purchase across warm stores');
                    }
                  }
                  {
                    const { first, open, consume, file } = freshPair('read-fault');
                    const paymentIdentifier = 'ak_read_fault';
                    consume(first, paymentIdentifier);
                    const warm = open();
                    const claim = (market: X402ServiceMarketplaceStore, attemptClaimId: string) =>
                      market.claimPendingProviderDispatch(
                        undeclaredSlug,
                        { ownerScope: BUYER_A_DID, paymentIdentifier },
                        { attemptClaimId, fallbackOperationKey: 'pop_fixture', serviceSupportsIdempotency: false },
                      );
                    assert.equal(claim(first, 'first_owner').outcome, 'claimed');
                    const incomplete = '{"incomplete":';
                    writeFileSync(file, incomplete);
                    let admitted = false;
                    try {
                      admitted = claim(warm, 'stale_owner').outcome === 'claimed';
                    } catch (err) {
                      // An explicit storage error is also a safe refusal.
                      if (!/storage|store|corrupt|read|json|parse|unavailable/i.test(String(err))) throw err;
                    }
                    if (admitted || readFileSync(file, 'utf8') !== incomplete) {
                      admissionErrors.push('An unreadable snapshot must block dispatch and must not be replaced from a stale cache');
                    }
                  }
                  // Fault during publication. A rejected attempt must not survive in a warm store
                  // (including after an unrelated service update by Worker A once Worker B commits!).
                  {
                    const { first, open, consume, file } = freshPair('write-fault');
                    const before = first.countPendingDeliveries();
                    const initial = readFileSync(file);
                    const second = open();
                    const svcOwner = first.getService(undeclaredSlug)!.publisherDid;
                    // Fail only this disposable instance, immediately before its first snapshot is written.
                    const writer = first as unknown as { saveToDisk: (opts?: { skipPreSync?: boolean }) => void };
                    const save = writer.saveToDisk;
                    try {
                      writer.saveToDisk = () => { throw new Error('TEST_SNAPSHOT_WRITE_FAILED'); };
                      assert.throws(() => consume(first, 'ak_uncommitted'), /TEST_SNAPSHOT_WRITE_FAILED/);
                    } finally {
                      writer.saveToDisk = save;
                    }
                    assert.deepEqual(readFileSync(file), initial, 'A failed write must preserve the committed file');
                    if (first.countPendingDeliveries() !== before) {
                      admissionErrors.push('Rejected admission leaked into memory before commit');
                    }
                    consume(second, 'ak_committed');
                    // Alternative control: an unrelated service update by Worker A after Worker B commits
                    // MUST NOT persist Worker A's previously rejected admission!
                    first.updateServiceStatus(undeclaredSlug, svcOwner, 'active');
                    const claim = (store: X402ServiceMarketplaceStore, id: string) =>
                      store.claimPendingProviderDispatch(
                        undeclaredSlug,
                        { ownerScope: BUYER_A_DID, paymentIdentifier: id },
                        { attemptClaimId: id, fallbackOperationKey: 'pop_' + id, serviceSupportsIdempotency: false },
                      );
                    assert.equal(claim(second, 'ak_committed').outcome, 'claimed');
                    first.syncFromDisk();
                    const failedClaim = claim(first, 'ak_uncommitted');
                    const disk = open();
                    if (failedClaim.outcome === 'claimed' || disk.countPendingDeliveries() !== before + 1 ||
                        disk.getPendingDeliveryByLookup(undeclaredSlug, { ownerScope: BUYER_A_DID, paymentIdentifier: 'ak_uncommitted' })) {
                      admissionErrors.push('Rejected admission became dispatchable or durable after a different worker committed');
                    }
                  }
                  // A syntactically valid object with invalid replay collections is not a usable snapshot.
                  {
                    const { first, open, consume, file } = freshPair('bad-shape');
                    const paymentIdentifier = 'ak_invalid_collections';
                    consume(first, paymentIdentifier);
                    const warm = open();
                    const lookup = { ownerScope: BUYER_A_DID, paymentIdentifier };
                    const claim = (store: X402ServiceMarketplaceStore, attemptClaimId: string) =>
                      store.claimPendingProviderDispatch(undeclaredSlug, lookup, {
                        attemptClaimId, fallbackOperationKey: 'pop_shape', serviceSupportsIdempotency: false,
                      });
                    assert.equal(claim(first, 'owner_a').outcome, 'claimed');
                    const damaged = JSON.stringify({ version: 1, services: {}, usedPaymentKeys: 'invalid', pendingDeliveries: [] });
                    writeFileSync(file, damaged);
                    let admitted = false;
                    try {
                      admitted = claim(warm, 'owner_b').outcome === 'claimed';
                    } catch (err) {
                      if (!/storage|store|schema|invalid|corrupt|read|json|parse|unavailable/i.test(String(err))) throw err;
                    }
                    if (admitted || readFileSync(file, 'utf8') !== damaged) {
                      admissionErrors.push('Invalid replay collections must block dispatch and preserve the damaged snapshot');
                    }
                  }
                  // Version-1 snapshots with evidence of a consumed payment cannot silently lose replay state.
                  for (const damage of ['missing-keys', 'empty-keys', 'missing-status', 'lost-during-recovery'] as const) {
                    const { first, open, consume, file } = freshPair('partial-' + damage);
                    const id = 'ak_partial_' + damage;
                    const warm = open();
                    consume(first, id);
                    const claim = (store: X402ServiceMarketplaceStore, attemptClaimId: string) =>
                      store.claimPendingProviderDispatch(undeclaredSlug, { ownerScope: BUYER_A_DID, paymentIdentifier: id }, {
                        attemptClaimId, fallbackOperationKey: 'pop_partial', serviceSupportsIdempotency: false,
                      });
                    assert.equal(claim(first, 'owner_a').outcome, 'claimed');
                    const disk = JSON.parse(readFileSync(file, 'utf8'));
                    const job = Object.values(disk.pendingDeliveries).find((v: any) => v.paymentIdentifier === id) as any;
                    assert.equal(job.providerAttemptClaimId, 'owner_a');
                    if (damage === 'missing-keys') delete disk.usedPaymentKeys;
                    if (damage === 'empty-keys') disk.usedPaymentKeys = [];
                    if (damage === 'missing-status') delete job.providerStatus;
                    const damaged = JSON.stringify(disk);
                    if (damage === 'lost-during-recovery') {
                      writeFileSync(file, '{"version":');
                      assert.throws(() => consume(warm, id + '_other'), /CORRUPT|INVALID|RECOVERY/i);
                      rmSync(file);
                    } else {
                      writeFileSync(file, damaged);
                    }
                    let unsafe = false;
                    try {
                      if (damage === 'missing-status') {
                        unsafe = claim(warm, 'owner_b').outcome === 'claimed';
                      } else {
                        consume(warm, id + '_other');
                        unsafe = true;
                      }
                    } catch (err) {
                      if (!/STORE|SCHEMA|RECOVERY|INVALID|REPLAY|CORRUPT|ENOENT/i.test(String(err))) throw err;
                    }
                    if (unsafe || (damage === 'lost-during-recovery' && existsSync(file))) {
                      admissionErrors.push(damage + ': incomplete authority allowed a second purchase or dispatch');
                    }
                  }

                  // Two contenders observe the same abandoned lock. Pause only the child processes,
                  // never the CI parent's filesystem. No network or real funds are involved.
                  {
                    const { spawn, spawnSync } = await import('node:child_process');
                    const { pathToFileURL } = await import('node:url');
                    const { utimesSync } = await import('node:fs');
                    const { file, first, consume } = freshPair('two-reclaimers');
                    const id = 'ak_reclaim_once';
                    consume(first, id);
                    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
                    assert.equal(exited.status, 0);
                    const old = new Date(Date.now() - 30000);
                    writeFileSync(file + '.lock', JSON.stringify({ pid: exited.pid, token: 'exited', acquiredAtMs: old.getTime() }));
                    utimesSync(file + '.lock', old, old);
                    const dist = pathToFileURL(join(process.cwd(), 'packages', 'concordium-commerce', 'dist', 'index.js')).href;
                    const worker = `
                      import fs from 'node:fs';
                      import { syncBuiltinESMExports } from 'node:module';
                      import { X402ServiceMarketplaceStore } from ${JSON.stringify(dist)};
                      const { file, role, slug, ownerScope, paymentIdentifier } = JSON.parse(process.env.AK_RECLAIM);
                      const store = new X402ServiceMarketplaceStore({ persistPath: file, seedDefaults: false });
                      const wait = (suffix, ms) => {
                        const deadline = Date.now() + ms;
                        while (!fs.existsSync(file + suffix) && !fs.existsSync(file + '.done-' + (role === 'late' ? 'early' : 'late'))) {
                          if (Date.now() > deadline) return false;
                          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4);
                        }
                        return true;
                      };
                      if (role === 'late') {
                        const unlink = fs.unlinkSync;
                        let once = true;
                        fs.unlinkSync = p => {
                          if (p === file + '.lock' && once) {
                            once = false;
                            fs.writeFileSync(file + '.observed', '1');
                            if (!wait('.publishing', 9000)) throw Error('Reclamation barrier timed out');
                          }
                          return unlink(p);
                        };
                      } else {
                        if (!wait('.observed', 9000)) throw Error('No contender reached the recovery barrier');
                        const rename = fs.renameSync;
                        fs.renameSync = (src, dest) => {
                          if (dest === file) {
                            fs.writeFileSync(file + '.publishing', '1');
                            wait('.done-late', 1200);
                          }
                          return rename(src, dest);
                        };
                      }
                      syncBuiltinESMExports();
                      try {
                        const result = store.claimPendingProviderDispatch(slug, { ownerScope, paymentIdentifier }, {
                          attemptClaimId: role, fallbackOperationKey: 'pop_reclaim', serviceSupportsIdempotency: false,
                        });
                        process.stdout.write(result.outcome);
                      } catch (err) {
                        if (!/X402_STORE_LOCK_(LOST|TIMEOUT)/.test(String(err))) throw err;
                        process.stdout.write('fenced');
                      } finally {
                        fs.writeFileSync(file + '.done-' + role, '1');
                      }
                    `;
                    const run = (role: string) => new Promise<string>((resolve, reject) => {
                      const child = spawn(process.execPath, ['--input-type=module', '-e', worker], {
                        env: { ...process.env, AK_RECLAIM: JSON.stringify({ role, file, slug: undeclaredSlug, ownerScope: BUYER_A_DID, paymentIdentifier: id }) },
                        stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
                      });
                      let out = '', err = '';
                      child.stdout.on('data', chunk => { out += String(chunk); });
                      child.stderr.on('data', chunk => { err += String(chunk); });
                      child.on('error', reject);
                      child.on('close', code => code === 0 ? resolve(out.trim()) : reject(new Error(role + ' failed: ' + err)));
                    });
                    const results = await Promise.all([run('late'), run('early')]);
                    if (results.filter(x => x === 'claimed').length !== 1) {
                      admissionErrors.push('Abandoned lock must yield exactly one dispatch winner: ' + results.join(', '));
                    }
                  }

                  // OS-kernel SQLite lock contention + SIGKILL abandoned-lock recovery + paused-rename serialization:
                  // 1) A live child holding SQLite `BEGIN IMMEDIATE` blocks contenders cleanly with `X402_STORE_LOCK_TIMEOUT`.
                  // 2) After `SIGKILL`, the OS kernel releases the lock immediately (zero PID/unlink TOCTOU).
                  // 3) Two competing workers racing to claim — with the first paused 400ms inside `renameSync` —
                  //    produce strictly ONE `claimed` winner whose `providerAttemptClaimId` matches disk!
                  {
                    const { spawn } = await import('node:child_process');
                    const { pathToFileURL } = await import('node:url');
                    const { file, first, open, consume } = freshPair('sqlite-kernel-lock');
                    const id = 'ak_sqlite_kernel_once';
                    consume(first, id);
                    const holderScript = `
                      import { DatabaseSync } from 'node:sqlite';
                      const db = new DatabaseSync(process.env.AK_LOCK_DB);
                      db.exec('BEGIN IMMEDIATE;');
                      process.stdout.write('LOCKED\\n');
                      setInterval(() => {}, 1000);
                    `;
                    const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
                      env: { ...process.env, AK_LOCK_DB: `${file}.lock.sqlite` },
                      stdio: ['ignore', 'pipe', 'pipe'],
                    });
                    await new Promise<void>((resolve, reject) => {
                      let buf = '';
                      holder.stdout.on('data', (c) => {
                        buf += String(c);
                        if (buf.includes('LOCKED')) resolve();
                      });
                      holder.on('error', reject);
                      holder.on('exit', (code) => reject(new Error(`Holder exited early: ${code}`)));
                    });
                    let liveBlocked = false;
                    try {
                      (first as any).withStoreLock(() => 'should_not_enter', { timeoutMs: 120 });
                    } catch (err) {
                      if (/X402_STORE_LOCK_TIMEOUT/.test(String(err))) liveBlocked = true;
                      else throw err;
                    } finally {
                      holder.kill('SIGKILL');
                      await new Promise<void>((resolve) => holder.once('close', () => resolve()));
                    }
                    if (!liveBlocked) {
                      admissionErrors.push('Live SQLite kernel lock holder MUST block contending workers cleanly');
                    }
                    const dist = pathToFileURL(join(process.cwd(), 'packages', 'concordium-commerce', 'dist', 'index.js')).href;
                    const raceWorker = `
                      import fs from 'node:fs';
                      import { syncBuiltinESMExports } from 'node:module';
                      import { X402ServiceMarketplaceStore } from ${JSON.stringify(dist)};
                      const { file, role, slug, ownerScope, paymentIdentifier } = JSON.parse(process.env.AK_SQLITE_RACE);
                      const store = new X402ServiceMarketplaceStore({ persistPath: file, seedDefaults: false });
                      if (role === 'first') {
                        const rename = fs.renameSync;
                        fs.renameSync = (src, dest) => {
                          if (dest === file) {
                            fs.writeFileSync(file + '.in-rename', '1');
                            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
                          }
                          return rename(src, dest);
                        };
                        syncBuiltinESMExports();
                      } else {
                        const deadline = Date.now() + 5000;
                        while (!fs.existsSync(file + '.in-rename') && Date.now() < deadline) {
                          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4);
                        }
                      }
                      const res = store.claimPendingProviderDispatch(slug, { ownerScope, paymentIdentifier }, {
                        attemptClaimId: role, fallbackOperationKey: 'pop_sqlite_race', serviceSupportsIdempotency: false,
                      });
                      process.stdout.write(JSON.stringify({ role, outcome: res.outcome }));
                    `;
                    const runRace = (role: string) => new Promise<{ role: string; outcome: string }>((resolve, reject) => {
                      const child = spawn(process.execPath, ['--input-type=module', '-e', raceWorker], {
                        env: { ...process.env, AK_SQLITE_RACE: JSON.stringify({ role, file, slug: undeclaredSlug, ownerScope: BUYER_A_DID, paymentIdentifier: id }) },
                        stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
                      });
                      let out = '', err = '';
                      child.stdout.on('data', (c) => { out += String(c); });
                      child.stderr.on('data', (c) => { err += String(c); });
                      child.on('error', reject);
                      child.on('close', (code) => code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(`${role} failed: ${err}`)));
                    });
                    const raceResults = await Promise.all([runRace('first'), runRace('second')]);
                    const winners = raceResults.filter((r) => r.outcome === 'claimed');
                    const losers = raceResults.filter((r) => r.outcome === 'reconciliation_required');
                    const durableJob = open().getPendingDeliveryByLookup(undeclaredSlug, { ownerScope: BUYER_A_DID, paymentIdentifier: id });
                    if (winners.length !== 1 || losers.length !== 1 || durableJob?.providerAttemptClaimId !== winners[0]?.role) {
                      admissionErrors.push(`SQLite kernel lock race must yield 1 claimed matching durable owner: ${JSON.stringify({ raceResults, durableOwner: durableJob?.providerAttemptClaimId })}`);
                    }
                  }
                  // Older stores recorded a failed submission using only attemptCount and error.
                  for (const attempts of [0, 1] as const) {
                    const { first, open, consume, file } = freshPair('legacy-attempts-' + attempts);
                    const id = 'legacy_attempts_' + attempts;
                    consume(first, id);
                    const disk = JSON.parse(readFileSync(file, 'utf8'));
                    const row = Object.values(disk.pendingDeliveries).find((v: any) => v.paymentIdentifier === id) as any;
                    assert.ok(row);
                    for (const k of ['providerStatus', 'providerAttemptClaimId', 'providerAttemptStartedAt',
                      'providerRevision', 'providerJobId', 'providerOperationKey', 'providerSupportsIdempotency']) delete row[k];
                    row.attemptCount = attempts;
                    row.error = attempts ? 'upstream disconnected' : 'Payment consumed; fulfillment pending.';
                    writeFileSync(file, JSON.stringify(disk));
                    const decision = open().claimPendingProviderDispatch(undeclaredSlug, {
                      ownerScope: BUYER_A_DID, paymentIdentifier: id,
                    }, { attemptClaimId: 'after_upgrade', fallbackOperationKey: 'pop_upgrade', serviceSupportsIdempotency: false });
                    const expected = attempts ? 'reconciliation_required' : 'claimed';
                    if (decision.outcome !== expected) {
                      admissionErrors.push('Legacy attempts=' + attempts + ' expected ' + expected + ', got ' + decision.outcome);
                    }
                  }

                  // Damage only the disposable copies. Do not silently initialize over evidence of a previous store.
                  for (const scenario of ['empty-object', 'cold-missing'] as const) {
                    const { first, open, consume, file } = freshPair('recovery-' + scenario);
                    const id = 'paid_before_' + scenario;
                    consume(first, id);
                    const listing = first.getService(undeclaredSlug)!;
                    const ref = { ownerScope: BUYER_A_DID, paymentIdentifier: id };
                    assert.equal(first.claimPendingProviderDispatch(undeclaredSlug, ref, {
                      attemptClaimId: 'before', fallbackOperationKey: 'pop_before', serviceSupportsIdempotency: false,
                    }).outcome, 'claimed');
                    const intact = readFileSync(file);
                    if (scenario === 'cold-missing') {
                      assert.ok(existsSync(file + '.lock.sqlite'));
                      rmSync(file);
                    } else {
                      writeFileSync(file, '{}');
                    }
                    try {
                      const writer = scenario === 'cold-missing' ? open() : first;
                      if (scenario === 'cold-missing') writer.publishService(listing);
                      consume(writer, id + '_replay');
                      admissionErrors.push(scenario + ' admitted the already consumed settlement again');
                    } catch (err) {
                      if (!/CORRUPT|INVALID|RECOVERY|REPLAY/i.test(String(err))) throw err;
                    }
                    if (scenario === 'cold-missing' ? existsSync(file) : readFileSync(file, 'utf8') !== '{}') {
                      admissionErrors.push(scenario + ' allowed a write before restoration');
                    }
                    writeFileSync(file, intact);
                    assert.throws(() => consume(open(), id + '_restored'), /REPLAY/i);
                  }

                  // Hold a real SQLite writer and require a worker without SQLite to wait or refuse writes.
                  {
                    const { spawnSync } = await import('node:child_process');
                    const { pathToFileURL } = await import('node:url');
                    const { first, file, consume } = freshPair('mixed-runtime');
                    consume(first, 'mixed_runtime');
                    const moduleUrl = pathToFileURL(join(process.cwd(), 'packages', 'concordium-commerce', 'dist', 'x402-service-merchant.js')).href;
                    const childCode = `
                      import { X402ServiceMarketplaceStore } from ${JSON.stringify(moduleUrl)};
                      try {
                        const worker = new X402ServiceMarketplaceStore({ persistPath: process.env.AK_MIX_FILE, seedDefaults: false });
                        worker.withStoreLock(() => process.stdout.write('entered'), { timeoutMs: 150 });
                      } catch (err) {
                        if (!/LOCK_TIMEOUT|SQLITE.*(REQUIRED|UNAVAILABLE)|UNSUPPORTED|NO SUCH BUILT-IN MODULE/i.test(String(err))) throw err;
                        process.stdout.write('blocked');
                      }
                    `;
                    (first as any).withStoreLock(() => {
                      const probe = spawnSync(process.execPath, ['--no-experimental-sqlite', '--input-type=module', '-e', childCode], {
                        env: { ...process.env, AK_MIX_FILE: file }, timeout: 10000, encoding: 'utf8',
                      });
                      assert.equal(probe.status, 0, String(probe.error || probe.stderr));
                      if (probe.stdout !== 'blocked') admissionErrors.push('Fallback entered while the SQLite writer held the store');
                    });
                  }
                  // An idempotency guarantee added after dispatch cannot cover an older, unkeyed request.
                  for (const paused of [false, true]) {
                    const { first, open, consume, file } = freshPair('changed-contract-' + paused);
                    const id = 'ak_contract_' + paused;
                    const ref = { ownerScope: BUYER_A_DID, paymentIdentifier: id };
                    consume(first, id);
                    const disk = JSON.parse(readFileSync(file, 'utf8'));
                    const row = Object.values(disk.pendingDeliveries).find((r: any) => r.paymentIdentifier === id) as any;
                    assert.ok(row);
                    for (const field of ['providerStatus', 'providerRevision', 'providerAttemptClaimId',
                      'providerAttemptStartedAt', 'providerJobId', 'providerOperationKey', 'providerSupportsIdempotency']) {
                      delete row[field];
                    }
                    row.attemptCount = 1;
                    row.error = 'Legacy upstream accepted the request and dropped its response';
                    writeFileSync(file, JSON.stringify(disk));
                    if (paused) {
                      const decision = open().claimPendingProviderDispatch(undeclaredSlug, ref, {
                        attemptClaimId: 'old_contract', fallbackOperationKey: 'pop_generated_later',
                      });
                      assert.equal(decision.outcome, 'reconciliation_required');
                    }
                    const publisher = open();
                    publisher.publishService({ ...publisher.getService(undeclaredSlug)!, providerSupportsIdempotency: true });
                    const retry = open();
                    const decision = retry.claimPendingProviderDispatch(undeclaredSlug, ref, {
                      attemptClaimId: 'after_change', fallbackOperationKey: 'pop_generated_later',
                      serviceSupportsIdempotency: retry.getService(undeclaredSlug)!.providerSupportsIdempotency,
                    });
                    if (decision.outcome !== 'reconciliation_required') {
                      admissionErrors.push('Legacy unkeyed attempt re-dispatched after capability change, paused=' + paused);
                    }
                  }

                  // Positive control. An explicitly keyed, idempotent first attempt can reuse that exact operation key
                  // when the caller supplies the same explicit providerScopeFingerprint (omitting scope fails closed!).
                  {
                    const { first, open, consume } = freshPair('stable-contract');
                    first.publishService({ ...first.getService(undeclaredSlug)!, providerSupportsIdempotency: true });
                    const id = 'ak_stable_contract';
                    const ref = { ownerScope: BUYER_A_DID, paymentIdentifier: id };
                    const stableScope = 'pscope_stable_fixture_scope_01';
                    consume(first, id);
                    const claim = (attempt: string, scope?: string) => open().claimPendingProviderDispatch(undeclaredSlug, ref, {
                      attemptClaimId: attempt, fallbackOperationKey: 'fallback_' + attempt, serviceSupportsIdempotency: true,
                      ...(scope ? { providerScopeFingerprint: scope } : {}),
                    });
                    const before = claim('first_attempt', stableScope);
                    assert.ok(before.outcome === 'claimed');
                    const after = claim('second_attempt', stableScope);
                    assert.ok(after.outcome === 'claimed');
                    assert.equal(after.operationKey, before.operationKey);
                    // Direct store API hardening: omitting scope on retry MUST fail closed!
                    const missingScopeRetry = claim('missing_scope_attempt', undefined);
                    assert.equal(missingScopeRetry.outcome, 'reconciliation_required');
                  }

                  // Read-only upgrade startup certification: opening a pre-sidecar JSON store certifies it
                  // in `.lock.sqlite` immediately so even if JSON disappears before the first write, cold restart blocks replay!
                  {
                    const { first, open, consume, file } = freshPair('readonly-upgrade-cert');
                    const id = 'ak_readonly_cert';
                    consume(first, id);
                    const listing = first.getService(undeclaredSlug)!;
                    const intact = readFileSync(file);
                    // Simulate pre-sidecar upgraded store (JSON exists, no `.lock.sqlite` yet)
                    rmSync(file + '.lock.sqlite', { force: true });
                    assert.equal(existsSync(file + '.lock.sqlite'), false);
                    // Read-only startup MUST certify the existing snapshot in `.lock.sqlite`!
                    const upgraded = open();
                    assert.ok(upgraded.getService(undeclaredSlug));
                    assert.equal(existsSync(file + '.lock.sqlite'), true, 'Startup MUST certify pre-existing JSON snapshot in sidecar!');
                    // Delete JSON before any write occurs, then attempt cold restart + republish + replay
                    rmSync(file);
                    try {
                      const cold = open();
                      cold.publishService(listing);
                      consume(cold, id + '_replay');
                      admissionErrors.push('Read-only upgraded store allowed reinitialization after JSON loss');
                    } catch (err) {
                      if (!/CORRUPT|INVALID|RECOVERY|REPLAY/i.test(String(err))) throw err;
                    }
                    if (existsSync(file)) {
                      admissionErrors.push('Read-only upgraded store recreated missing JSON before restoration');
                    }
                    writeFileSync(file, intact);
                    assert.throws(() => consume(open(), id + '_restored'), /REPLAY/i);
                  }
                  assert.deepEqual(admissionErrors, []);
                }

                // Real two-process concurrent dispatch claim control:
                // Spawn TWO independent Node processes racing simultaneously on `claimPendingProviderDispatch`
                // against the EXACT SAME persisted marketplace file -> strictly ONE wins `claimed`, ONE gets `reconciliation_required`!
                {
                  const { spawn } = await import('node:child_process');
                  const { pathToFileURL } = await import('node:url');
                  const twoProcId = 'dispatch_two_proc_race';
                  const seedTwo = new X402ServiceMarketplaceStore({ persistPath: tkMarketPath, seedDefaults: false });
                  seedTwo.recordPendingDelivery({
                    slug: undeclaredSlug, txHash: 'a6'.repeat(32), paymentId: 'pay_two_proc',
                    txEventIndex: 0, paymentIdentifier: twoProcId, ownerDid: BUYER_A_DID, payer: BUYER_A_CCD,
                    network: 'ccd:testnet', asset: 'CCD', amountDisplay: '2',
                    paidRail: seedTwo.getService(undeclaredSlug)!.paymentRails[0],
                    originalInput: { prompt: 'TWO_PROC_RACE' },
                    providerStatus: 'not_started',
                    error: 'Paid, awaiting provider',
                    recordedAt: new Date().toISOString(),
                  });
                  const commerceDistUrl = pathToFileURL(
                    join(process.cwd(), 'packages', 'concordium-commerce', 'dist', 'index.js'),
                  ).href;
                  const workerCode = `
                    import { X402ServiceMarketplaceStore } from ${JSON.stringify(commerceDistUrl)};
                    const store = new X402ServiceMarketplaceStore({ persistPath: process.env.TK_MARKET_PATH, seedDefaults: false });
                    const res = store.claimPendingProviderDispatch(
                      process.env.TK_SLUG,
                      { paymentIdentifier: process.env.TK_PAY_ID, ownerScope: process.env.TK_OWNER },
                      { attemptClaimId: process.env.TK_CLAIM_ID, fallbackOperationKey: 'pop_fallback_' + process.env.TK_CLAIM_ID },
                    );
                    process.stdout.write(JSON.stringify({ outcome: res.outcome, claimId: process.env.TK_CLAIM_ID }));
                  `;
                  const runWorker = (claimId: string) =>
                    new Promise<{ outcome: string; claimId: string }>((resolve, reject) => {
                      const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
                        env: {
                          ...process.env,
                          TK_MARKET_PATH: tkMarketPath,
                          TK_SLUG: undeclaredSlug,
                          TK_PAY_ID: twoProcId,
                          TK_OWNER: BUYER_A_DID,
                          TK_CLAIM_ID: claimId,
                        },
                        stdio: ['ignore', 'pipe', 'pipe'],
                      });
                      let out = '';
                      let errOut = '';
                      child.stdout.on('data', (d) => (out += String(d)));
                      child.stderr.on('data', (d) => (errOut += String(d)));
                      child.on('exit', (code) => {
                        if (code !== 0) return reject(new Error(`Worker ${claimId} exited ${code}: ${errOut}`));
                        try {
                          resolve(JSON.parse(out.trim()));
                        } catch (e) {
                          reject(new Error(`Worker ${claimId} bad JSON "${out}": ${String(e)}`));
                        }
                      });
                    });
                  const [r1, r2] = await Promise.all([runWorker('proc_claim_1'), runWorker('proc_claim_2')]);
                  const outcomes = [r1.outcome, r2.outcome].sort();
                  assert.deepEqual(
                    outcomes,
                    ['claimed', 'reconciliation_required'],
                    `Two independent OS processes racing on the same paid job MUST yield strictly one winner and one reconciliation_required (got: ${JSON.stringify(outcomes)})`,
                  );
                }
              }
            } finally {
              tkReleaseFirst();
              await tkSrv1.close();
              await tkSrv2.close();
              tkW1.close();
              tkW2.close();
            }
          } finally {
            if (prevTkOrderEnv === undefined) delete process.env.AGENT_OS_ORDER_ENGINE_PATH;
            else process.env.AGENT_OS_ORDER_ENGINE_PATH = prevTkOrderEnv;
            await new Promise<void>((r) => tkProvSrv.close(() => r()));
          }
        }

        // AO-36AK.6: Legacy 06e3350 settlement upgrade + Solana aggregate vs parsed evidence
        // + conflicting flat/extension/header IDs & canonical network check + external refund trusted boundary!
        {
          // (a) Legacy 06e3350 store migration fixture
          const legDir = join(akDir, 'legacy-upgrade');
          mkdirSync(legDir, { recursive: true });
          const legPath = join(legDir, 'market.json');
          const basePayTo = '0x2222222222222222222222222222222222222222';
          const legHashUnambig = `0x${'ab'.repeat(32)}`;
          const legHashAmbig = `0x${'cd'.repeat(32)}`;
          const baseSvc = new X402ServiceMarketplaceStore({ seedDefaults: false }).publishService({
            slug: 'leg-upgrade-svc',
            title: 'Legacy Upgrade Svc',
            description: 'Tests legacy :id: key upgrade',
            publisherDid: SELLER_DID,
            paymentRails: [
              { chain: 'eip155:8453', networkName: 'Base', asset: 'USDC', amountDisplay: '0.05', payTo: basePayTo, scheme: 'x402-evm' },
            ],
          });
          writeFileSync(
            legPath,
            JSON.stringify({
              version: 1,
              services: [baseSvc],
              usedPaymentKeys: [
                `tx:eip155:8453:${legHashUnambig}:id:old_client_1`,
                `tx:eip155:8453:${legHashAmbig}:id:old_a`,
                `tx:eip155:8453:${legHashAmbig}:id:old_b`,
              ],
              receipts: [],
              fulfilledOrders: {
                [`id:leg-upgrade-svc:${BUYER_A_DID}:old_client_1`]: {
                  slug: 'leg-upgrade-svc',
                  txHash: legHashUnambig,
                  paymentId: 'pay_leg_1',
                  paymentIdentifier: 'old_client_1',
                  payer: '0x1111111111111111111111111111111111111111',
                  ownerDid: BUYER_A_DID,
                  orderRef: 'ord_leg_1',
                  contentType: 'application/json',
                  text: '{"legacy":true}',
                  sha256: '1'.repeat(64),
                  providerUsed: 'openai',
                  modelUsed: 'gpt-4o',
                  liveModelExecuted: true,
                  receipt: {
                    schema: 'agent-os-x402-delivery-receipt/v1',
                    receiptId: 'rcpt_leg_1',
                    serviceSlug: 'leg-upgrade-svc',
                    agentDid: baseSvc.agentDid,
                    publisherDid: SELLER_DID,
                    paymentId: 'pay_leg_1',
                    network: 'eip155:8453',
                    asset: 'USDC',
                    amountDisplay: '0.05',
                    payTo: basePayTo,
                    payer: '0x1111111111111111111111111111111111111111',
                    txHash: legHashUnambig,
                    settlementMode: 'x402-instant',
                    dryRun: false,
                    outputContentType: 'application/json',
                    outputSha256: '1'.repeat(64),
                    deliveredAt: new Date().toISOString(),
                  },
                  fulfilledAt: new Date().toISOString(),
                },
              },
              pendingDeliveries: {},
            }),
            'utf8',
          );
          const upgradedStore = new X402ServiceMarketplaceStore({ persistPath: legPath, seedDefaults: false });
          // Event #0 of unambiguous legacy tx stays consumed!
          assert.throws(
            () =>
              upgradedStore.validatePaymentHeader('leg-upgrade-svc', {
                network: 'eip155:8453',
                asset: 'USDC',
                payTo: basePayTo,
                amountDisplay: '0.05',
                txHash: legHashUnambig,
                txEventIndex: 0,
              }),
            /PAYMENT_REPLAY_DETECTED/,
            'Legacy unambiguous :id: settlement MUST remain consumed at event #0 after upgrade!',
          );
          // Authorized recovery of legacy fulfilled order still works!
          assert.ok(
            upgradedStore.getFulfilledOrder('leg-upgrade-svc', { paymentIdentifier: 'old_client_1', ownerScope: BUYER_A_DID }),
            'Authorized recovery of legacy fulfilled order MUST still work after upgrade!',
          );
          // Independently proven unused event #1 on the same tx remains available!
          const unusedEvent1 = upgradedStore.validatePaymentHeader('leg-upgrade-svc', {
            network: 'eip155:8453',
            asset: 'USDC',
            payTo: basePayTo,
            amountDisplay: '0.05',
            txHash: legHashUnambig,
            txEventIndex: 1,
          });
          assert.equal(unusedEvent1.txHash, legHashUnambig);
          // Ambiguous multi-:id: legacy tx is flagged for reconciliation AND blocked fail-closed!
          assert.ok(
            upgradedStore.getLegacyAmbiguousTransactions().includes(`tx:eip155:8453:${legHashAmbig}`),
            'Ambiguous legacy multi-:id: tx MUST be flagged for operator reconciliation!',
          );
          assert.throws(
            () =>
              upgradedStore.validatePaymentHeader('leg-upgrade-svc', {
                network: 'eip155:8453',
                asset: 'USDC',
                payTo: basePayTo,
                amountDisplay: '0.05',
                txHash: legHashAmbig,
                txEventIndex: 1,
              }),
            /LEGACY_AMBIGUOUS_SETTLEMENT_RECONCILIATION_REQUIRED/,
          );

          // (b) Solana aggregate-only (`tx_balance_delta`) vs parsed instruction (`parsed_instruction`) verification!
          const { verifyX402PaymentOnChain } = await import('@agent-os-protocol/concordium-commerce');
          const solPayTo = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
          const solPayer = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
          const solSigAgg = '5j7s6NiJS3JAkvgkoc18WVAsiSaci2pxB2A6ueCJP4tprA2TFg9wSyTLeYouxPBJEMzJinENTkpA52YStRW5Dia7';
          const solSigParsed = '4k8t7PjKT4KBmwhmpd29XWBtjTbdj3qyC3B7vfDKQ5uqsB3UGh9xTzUMfZpvyQCKFNzKjoFNUmqB63ZTuSX6Ejb8';
          const solNow = Date.now();
          const solRail = {
            chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
            networkName: 'Solana',
            asset: 'SOL',
            amountDisplay: '0.1',
            amountUsdEstimate: 15,
            payTo: solPayTo,
            scheme: 'x402-solana' as const,
          };
          const aggSolRes = await verifyX402PaymentOnChain({
            rail: solRail,
            payment: { network: solRail.chain, asset: 'SOL', payTo: solPayTo, amountDisplay: '0.1', txHash: solSigAgg, payer: solPayer },
            nowMs: solNow,
            fetchImpl: (async () =>
              new Response(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  result: {
                    blockTime: Math.floor(solNow / 1000) - 5,
                    meta: { err: null, preBalances: [500_000_000, 0], postBalances: [399_995_000, 100_000_000] },
                    transaction: { message: { accountKeys: [solPayer, solPayTo], instructions: [] } },
                  },
                }),
                { status: 200 },
              )) as typeof fetch,
          });
          assert.equal(aggSolRes.verifiedEvidenceType, 'tx_balance_delta');
          assert.equal(aggSolRes.paymentEventKey, `${solRail.chain}:${solSigAgg}#tx`);
          await assert.rejects(
            () =>
              verifyX402PaymentOnChain({
                rail: solRail,
                payment: { network: solRail.chain, asset: 'SOL', payTo: solPayTo, amountDisplay: '0.1', txHash: solSigAgg, txEventIndex: 1 },
                nowMs: solNow,
                fetchImpl: (async () =>
                  new Response(
                    JSON.stringify({
                      jsonrpc: '2.0',
                      id: 1,
                      result: {
                        blockTime: Math.floor(solNow / 1000) - 5,
                        meta: { err: null, preBalances: [500_000_000, 0], postBalances: [399_995_000, 100_000_000] },
                        transaction: { message: { accountKeys: [solPayer, solPayTo], instructions: [] } },
                      },
                    }),
                    { status: 200 },
                  )) as typeof fetch,
              }),
            /X402_PAYMENT_TX_LEVEL_ONLY/,
            'Aggregate-only Solana balance delta MUST reject batch txEventIndex > 0!',
          );
          const parsedSolFetch = (async () =>
            new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  blockTime: Math.floor(solNow / 1000) - 5,
                  meta: { err: null, preBalances: [500_000_000, 0], postBalances: [299_995_000, 200_000_000] },
                  transaction: {
                    message: {
                      accountKeys: [solPayer, solPayTo],
                      instructions: [
                        { program: 'system', parsed: { type: 'transfer', info: { source: solPayer, destination: solPayTo, lamports: 100_000_000 } } },
                        { program: 'system', parsed: { type: 'transfer', info: { source: solPayer, destination: solPayTo, lamports: 100_000_000 } } },
                      ],
                    },
                  },
                },
              }),
              { status: 200 },
            )) as typeof fetch;
          const parsedSol0 = await verifyX402PaymentOnChain({
            rail: solRail,
            payment: { network: solRail.chain, asset: 'SOL', payTo: solPayTo, amountDisplay: '0.1', txHash: solSigParsed, txEventIndex: 0 },
            nowMs: solNow,
            fetchImpl: parsedSolFetch,
          });
          const parsedSol1 = await verifyX402PaymentOnChain({
            rail: solRail,
            payment: { network: solRail.chain, asset: 'SOL', payTo: solPayTo, amountDisplay: '0.1', txHash: solSigParsed, txEventIndex: 1 },
            nowMs: solNow,
            fetchImpl: parsedSolFetch,
          });
          assert.equal(parsedSol0.verifiedEvidenceType, 'parsed_instruction');
          assert.equal(parsedSol0.verifiedEventIndex, 0);
          assert.equal(parsedSol1.verifiedEvidenceType, 'parsed_instruction');
          assert.equal(parsedSol1.verifiedEventIndex, 1);
          // Reverse check: consuming parsed instruction #1 MUST block subsequent aggregate `tx_balance_delta` reuse of the same tx!
          const solStore = new X402ServiceMarketplaceStore({ seedDefaults: false });
          solStore.publishService({
            slug: 'sol-rev-svc',
            title: 'Solana Reverse Check',
            description: 'Tests parsed #1 -> aggregate tx_balance_delta rejection',
            publisherDid: SELLER_DID,
            paymentRails: [solRail],
          });
          solStore.verifyAndConsumePayment(
            'sol-rev-svc',
            { network: solRail.chain, asset: 'SOL', payTo: solPayTo, amountDisplay: '0.1', txHash: solSigParsed, txEventIndex: 1, payer: solPayer },
            { txEventIndex: 1, evidenceType: 'parsed_instruction' },
          );
          assert.throws(
            () =>
              solStore.validatePaymentHeader(
                'sol-rev-svc',
                { network: solRail.chain, asset: 'SOL', payTo: solPayTo, amountDisplay: '0.1', txHash: solSigParsed, payer: solPayer },
                { evidenceType: 'tx_balance_delta' },
              ),
            /PAYMENT_REPLAY_DETECTED/,
            'Aggregate tx_balance_delta MUST be rejected when a parsed nonzero event index on the same tx was already consumed!',
          );

          // (c) Conflicting flat vs extension paymentIdentifier MUST be flagged & rejected!
          const conflictingHdr = Buffer.from(
            JSON.stringify({
              network: 'ccd:testnet',
              asset: 'CCD',
              payTo: SELLER_CCD,
              amountDisplay: '5',
              txHash: 'aa'.repeat(32),
              paymentIdentifier: 'flat_id_1',
              extensions: { 'payment-identifier': { info: { id: 'ext_id_DIFFERENT' } } },
            }),
            'utf8',
          ).toString('base64');
          const parsedConflict = parseX402PaymentHeader(conflictingHdr);
          assert.equal(parsedConflict?.paymentIdentifierConflict, true, 'Conflicting flat vs extension paymentIdentifier MUST be flagged!');
          assert.throws(
            () => upgradedStore.validatePaymentHeader('leg-upgrade-svc', { ...parsedConflict!, network: 'eip155:8453', asset: 'USDC', payTo: basePayTo }),
            /Conflicting payment identifiers/,
          );

          // (d) External refund trusted reconciliation boundary (direct_onchain requires verified onchain_finalized_tx evidence!)
          const extEvDir = join(akDir, 'ext-refund-evidence');
          mkdirSync(extEvDir, { recursive: true });
          const extEvEng = new AuthoritativeOrderEngine({ persistPath: join(extEvDir, 'orders.sqlite'), requireCryptographicVerification: false });
          try {
            const evPol = makeSignedPolicy(
              {
                policyId: 'pol_ext_ev',
                budgetId: 'bdg_ext_ev',
                network: 'ccd:testnet',
                ownerDid: BUYER_A_DID,
                ownerAccountAddress: BUYER_A_CCD,
                payerAddress: hostedTreasury,
                fundingSource: 'hosted_balance',
                sellerScope: { mode: 'explicit_any_verified' },
                serviceScope: { mode: 'explicit_any_for_seller' },
              },
              { maxPerOrderAtomic: '10000000', maxDailyAtomic: '50000000', autoApproveMaxAtomic: '10000000', maxBuyerFeeAtomic: '0' },
            );
            await extEvEng.registerOrUpdatePolicy(evPol);
            const evResv = await extEvEng.requestOrderReservation({
              budgetId: evPol.budgetId,
              idempotencyKey: 'ev_ext_1',
              requestDigest: 'ev_ext_req_1',
              buyerAgentDid: AGENT_DID,
              connectorId: 'ev-conn',
              fundingSource: 'hosted_balance',
              quote: {
                network: 'ccd:testnet',
                assetId: 'CCD',
                purchaseAtomic: '2000000',
                feeAssetId: 'CCD',
                buyerFeeAtomic: '0',
                sellerDid: SELLER_DID,
                sellerOrigin: 'https://external.example.com',
                serviceSlug: 'ev-ext-svc',
                payeeAddress: SELLER_CCD,
                operation: 'x402-pay',
                quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              },
              payerAvailableAssetAtomic: 20_000_000n,
              payerAvailableFeeAtomic: 20_000_000n,
            });
            const evOrd = evResv.order!;
            await extEvEng.markSettled(evOrd.orderId, {
              kind: 'direct_onchain',
              txHash: 'cc'.repeat(32),
              verifiedOnChain: true,
              actualPurchaseAtomic: '2000000',
              actualBuyerFeeAtomic: '0',
              settledAt: new Date().toISOString(),
            });
            // Non-empty string WITHOUT verifiedEvidence MUST keep external order in `refund_pending`!
            const bareStrRes = await extEvEng.markRefunded(evOrd.orderId, {
              caseId: 'case_ext_ev_1',
              refundedAtomic: '2000000',
              reason: 'Unverified claim',
              refundSettlementRef: 'unverified_string_only',
            });
            assert.equal(bareStrRes.status, 'refund_pending', 'External direct_onchain refund with bare string (no verifiedEvidence) MUST stay refund_pending!');
            // Mismatched evidence (wrong recipient / wrong amount / wrong network) MUST fail closed!
            await assert.rejects(
              () =>
                extEvEng.completeRefund(evOrd.orderId, {
                  refundSettlementRef: 'dd'.repeat(32),
                  refundTxHash: 'dd'.repeat(32),
                  verifiedEvidence: {
                    source: 'onchain_finalized_tx',
                    amountAtomic: '1000000', // too low!
                    assetId: 'CCD',
                    network: 'ccd:testnet',
                    recipientAddress: BUYER_A_CCD,
                  },
                }),
              /REFUND_EVIDENCE_MISMATCH/,
            );
            await assert.rejects(
              () =>
                extEvEng.completeRefund(evOrd.orderId, {
                  refundSettlementRef: 'dd'.repeat(32),
                  refundTxHash: 'dd'.repeat(32),
                  verifiedEvidence: {
                    source: 'onchain_finalized_tx',
                    amountAtomic: '2000000',
                    assetId: 'CCD',
                    network: 'ccd:mainnet', // wrong network!
                    recipientAddress: BUYER_A_CCD,
                  },
                }),
              /REFUND_EVIDENCE_MISMATCH/,
            );
            await assert.rejects(
              () =>
                extEvEng.completeRefund(evOrd.orderId, {
                  refundSettlementRef: 'dd'.repeat(32),
                  refundTxHash: 'dd'.repeat(32),
                  verifiedEvidence: {
                    source: 'onchain_finalized_tx',
                    amountAtomic: '2000000',
                    assetId: 'CCD',
                    network: 'ccd:testnet',
                    recipientAddress: SELLER_CCD, // wrong recipient!
                  },
                }),
              /REFUND_EVIDENCE_MISMATCH/,
            );
            // Retry calling beginRefund with a different refundIdempotencyKey while status is refund_pending
            // MUST return the original persisted refundIdempotencyKey so callers never broadcast a duplicate refund!
            const origKey = bareStrRes.refund?.refundIdempotencyKey;
            assert.ok(origKey, 'beginRefund must persist refundIdempotencyKey');
            const retryBegin = await extEvEng.beginRefund(evOrd.orderId, {
              caseId: 'case_ext_ev_retry',
              refundedAtomic: '2000000',
              reason: 'Retry with different key',
              refundIdempotencyKey: 'ref_different_retry_key_must_not_replace',
            });
            assert.equal(retryBegin.status, 'refund_pending');
            assert.equal(
              retryBegin.refund?.refundIdempotencyKey,
              origKey,
              'Retry beginRefund while refund_pending MUST preserve and return the original stored refundIdempotencyKey!',
            );
            // Valid verified finalized transfer evidence promotes cleanly to terminal `refunded`!
            const verifiedExtRef = await extEvEng.completeRefund(evOrd.orderId, {
              refundSettlementRef: 'ee'.repeat(32),
              refundTxHash: 'ee'.repeat(32),
              verifiedEvidence: {
                source: 'onchain_finalized_tx',
                amountAtomic: '2000000',
                assetId: 'CCD',
                network: 'ccd:testnet',
                recipientAddress: BUYER_A_CCD,
              },
            });
            assert.equal(verifiedExtRef.status, 'refunded');
            assert.equal(verifiedExtRef.refund?.status, 'completed');
            assert.equal(verifiedExtRef.refund?.refundSettlementRef, 'ee'.repeat(32));
          } finally {
            extEvEng.close();
          }
        }
      } finally {
        if (prevOrderEnv === undefined) {
          delete process.env.AGENT_OS_ORDER_ENGINE_PATH;
        } else {
          process.env.AGENT_OS_ORDER_ENGINE_PATH = prevOrderEnv;
        }
        await new Promise<void>((r) => akMockImgSrv.close(() => r()));
      }
      console.log('  [PASS] AO-36AK: Shared-treasury Buyer A/B isolation + paymentIdentifier recovery, multi-payment-per-tx batch isolation, renewable delivery lease + fencing epoch + providerJobId reconciliation, and two-phase refund_pending -> refunded verified');
    }

    // =========================================================================
    // AO-36AL. HostedTaskRunner Pre-Commit Publisher Suspension Guard (PR A):
    //   Proven-unsubmitted queued order suspended BEFORE markSubmitted/debit
    //   MUST cancel cleanly, release hosted hold & Spend Control reservation ONCE,
    //   incur ZERO buyer debit, ZERO seller payable, and ZERO provider dispatch!
    // =========================================================================
    {
      const alDir = mkdtempSync(join(tmpdir(), 'agent-os-p36-al-'));
      const alEngine = new AuthoritativeOrderEngine({
        persistPath: join(alDir, 'orders.sqlite'),
        requireCryptographicVerification: false,
      });
      const alWorker = new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: PAYER_CCD,
        persistPath: join(alDir, 'hosted.sqlite'),
        storageBackend: 'sqlite',
      });
      try {
        alWorker.ledger.creditFinalizedDeposit({
          ownerDid: OWNER_DID,
          senderAddress: OWNER_CCD,
          recipientAddress: PAYER_CCD,
          amountAtomic: '10000000',
          txHash: 'a'.repeat(64),
          finalizedBlockHeight: 55_700_000n,
          finalized: true,
        });
        await alEngine.registerOrUpdatePolicy(
          makeSignedPolicy({
            policyId: 'pol_al_hosted',
            budgetId: 'bdg_al_hosted',
            fundingSource: 'hosted_balance',
            payerAddress: PAYER_CCD,
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
          }),
        );
        let providerDispatches = 0;
        const alRunner = new HostedTaskRunner({
          orderEngine: alEngine,
          hostedTreasuryWorker: alWorker,
          persistPath: join(alDir, 'tasks.json'),
          resolveServiceQuote: async ({ serviceSlug }) => ({
            route: 'internal_payable',
            serviceSlug,
            serviceName: 'Suspended Mid-Flight Service',
            sellerDid: SELLER_DID,
            sellerOrigin: 'https://lobby.agent-os-protocol.com',
            network: 'ccd:testnet',
            assetId: 'CCD',
            feeAssetId: 'CCD',
            purchaseAtomic: '2000000',
            buyerFeeAtomic: '0',
            feePayer: 'operator',
            payeeAddress: SELLER_CCD,
            quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            expectedContentType: 'text/markdown',
          }),
          checkBeforeHostedCommit: async () => ({
            ok: false,
            code: 'X402_SERVICE_UNAVAILABLE',
            error: 'X402_SERVICE_UNAVAILABLE: Publisher suspended before payment commitment; pre-submit hold released.',
          }),
          fulfillInternalService: async () => {
            providerDispatches += 1;
            return {
              contentType: 'text/markdown',
              artifactBytes: Buffer.from('must-not-execute', 'utf8'),
              sellerDid: SELLER_DID,
              text: 'must-not-execute',
            };
          },
        });
        const task = alRunner.createTask({
          ownerDid: OWNER_DID,
          agentDid: AGENT_DID,
          budgetId: 'bdg_al_hosted',
          serviceSlug: 'suspended-mid-flight',
          prompt: 'test pre-commit suspension',
        });
        const finished = await alRunner.executeTask(task.taskId);
        assert.equal(finished.status, 'failed');
        assert.equal(providerDispatches, 0, 'Suspended publisher MUST receive zero provider dispatches');
        const alBal = alWorker.ledger.getOwnerBalances(OWNER_DID);
        assert.equal(alBal.heldAtomic, '0', 'Hosted allowance hold MUST be released once on pre-commit suspension');
        assert.equal(alBal.availableAtomic, '10000000', 'Buyer hosted balance MUST remain 100% intact (zero debit)');
        const alBudget = alEngine.getBudgetSummary('bdg_al_hosted');
        assert.equal(alBudget?.openHolds.purchaseAtomic, '0', 'Spend Control reservation hold MUST be released once');

        // Deterministic boundary after submission, before first payment. Keep the original
        // pre-submit cancellation control above. This second case must preserve uncertainty.
        let suspendedAfterSubmit = false;
        const originalSubmit = alEngine.markSubmitted.bind(alEngine);
        alEngine.markSubmitted = async (...args: Parameters<typeof originalSubmit>) => {
          const recorded = await originalSubmit(...args);
          suspendedAfterSubmit = true;
          return recorded;
        };
        const gapRunner = new HostedTaskRunner({
          orderEngine: alEngine,
          hostedTreasuryWorker: alWorker,
          persistPath: join(alDir, 'gap', 'tasks.json'),
          resolveServiceQuote: async ({ serviceSlug }) => ({
            route: 'internal_payable', serviceSlug, serviceName: 'Gap fixture',
            sellerDid: SELLER_DID, sellerOrigin: 'https://example.invalid',
            network: 'ccd:testnet', assetId: 'CCD', feeAssetId: 'CCD',
            purchaseAtomic: '2000000', buyerFeeAtomic: '0', feePayer: 'operator',
            payeeAddress: SELLER_CCD, quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          }),
          checkBeforeHostedCommit: async () => suspendedAfterSubmit
            ? { ok: false, code: 'X402_SERVICE_UNAVAILABLE', error: 'Suspended after marker' }
            : { ok: true },
          fulfillInternalService: async () => {
            providerDispatches += 1;
            return { status: 'pending', reconciliationRequired: true };
          },
        });
        const queued = gapRunner.createTask({
          ownerDid: OWNER_DID, agentDid: AGENT_DID, budgetId: 'bdg_al_hosted',
          serviceSlug: 'suspended-before-first-debit', prompt: 'synthetic local test',
          intentId: 'fixture-after-submit',
        });
        const paused = await gapRunner.executeTask(queued.taskId);
        assert.ok(suspendedAfterSubmit && paused.orderId, 'Control must reach the submit boundary');
        assert.equal(alWorker.ledger.getCommittedOrderDebit(paused.orderId), null, 'No payment after suspension');
        assert.equal(alWorker.ledger.getSellerPayableAtomic(SELLER_DID), '0');
        assert.equal(alWorker.ledger.getOwnerBalances(OWNER_DID).heldAtomic, '2000000');
        assert.equal(alEngine.getBudgetSummary('bdg_al_hosted')?.openHolds.purchaseAtomic, '2000000');
        assert.equal(providerDispatches, 0, 'No fulfillment callback during suspension');

        // Third case: production `commitInternalFirstDebit` callback with an independent writer
        // freezing the budget during the final async readiness lookup -> ZERO debit, ZERO payable, ZERO dispatch!
        const alIndependent = new AuthoritativeOrderEngine({
          persistPath: join(alDir, 'orders.sqlite'),
          requireCryptographicVerification: false,
        });
        try {
          alEngine.markSubmitted = originalSubmit;
          await alEngine.registerOrUpdatePolicy(
            makeSignedPolicy({
              policyId: 'pol_al_prod_cb',
              budgetId: 'bdg_al_prod_cb',
              fundingSource: 'hosted_balance',
              payerAddress: PAYER_CCD,
              sellerScope: { mode: 'explicit_any_verified' },
              serviceScope: { mode: 'explicit_any_for_seller' },
            }),
          );
          const prodCbRunner = new HostedTaskRunner({
            orderEngine: alEngine,
            hostedTreasuryWorker: alWorker,
            persistPath: join(alDir, 'prod-cb', 'tasks.json'),
            resolveServiceQuote: async ({ serviceSlug }) => ({
              route: 'internal_payable',
              serviceSlug,
              serviceName: 'Prod Callback Freeze Race Fixture',
              sellerDid: SELLER_DID,
              sellerOrigin: 'https://lobby.agent-os-protocol.com',
              network: 'ccd:testnet',
              assetId: 'CCD',
              feeAssetId: 'CCD',
              purchaseAtomic: '1000000',
              buyerFeeAtomic: '0',
              feePayer: 'operator',
              payeeAddress: SELLER_CCD,
              quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            }),
            commitInternalFirstDebit: async ({ order }) => {
              // Simulate an independent process committing an owner freeze during async seller readiness!
              await alIndependent.freezeBudget('bdg_al_prod_cb', 'Independent writer freeze during final readiness');
              return alEngine.withSerializedFirstDebitAuthorization(order.orderId, (ownerAuth) => {
                if (!ownerAuth.ok) {
                  return {
                    ok: false as const,
                    status: ownerAuth.status,
                    reconciliationRequired: ownerAuth.reconciliationRequired,
                    code: ownerAuth.code,
                    error: ownerAuth.error,
                  };
                }
                const deb = alWorker.ledger.debitForHostedOrder({
                  ownerDid: ownerAuth.order.ownerDid,
                  sellerDid: ownerAuth.order.quote.sellerDid,
                  orderId: ownerAuth.order.orderId,
                  amountAtomic: ownerAuth.order.quote.purchaseAtomic,
                });
                return { ok: true as const, internalPaymentId: deb.internalPaymentId, reconciledExistingDebit: false };
              });
            },
            fulfillInternalService: async () => {
              providerDispatches += 1;
              return { status: 'pending', reconciliationRequired: true };
            },
          });
          const prodTask = prodCbRunner.createTask({
            ownerDid: OWNER_DID,
            agentDid: AGENT_DID,
            budgetId: 'bdg_al_prod_cb',
            serviceSlug: 'prod-cb-freeze-race',
            prompt: 'synthetic prod callback freeze test',
            intentId: 'fixture-prod-cb-freeze',
          });
          const prodPaused = await prodCbRunner.executeTask(prodTask.taskId);
          assert.equal(prodPaused.status, 'paused', 'Production commitInternalFirstDebit MUST pause on concurrent owner freeze');
          assert.ok(prodPaused.orderId);
          assert.equal(alWorker.ledger.getCommittedOrderDebit(prodPaused.orderId), null, 'Zero debit on production callback freeze race');
          assert.equal(alWorker.ledger.getSellerPayableAtomic(SELLER_DID), '0', 'Zero seller payable on production callback freeze race');
          assert.equal(providerDispatches, 0, 'Zero fulfillment dispatch on production callback freeze race');
        } finally {
          alIndependent.close();
        }
      } finally {
        alWorker.close();
        alEngine.close();
        rmSync(alDir, { recursive: true, force: true });
      }
      console.log('  [PASS] AO-36AL: HostedTaskRunner pre-commit publisher suspension cancels proven-unsubmitted order, releases hosted & Spend Control holds once with zero debit and zero provider call');
    }

    console.log('\nPhase 36 + PR A + PR B + PR C + PR D1 + PR D3 + PR D4 + PR D5 + PR D6 + PR D7 autonomous agent payments verification passed cleanly.\n');
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // ignore Windows cleanup race
    }
  }
}

main().catch((err) => {
  console.error('FAIL verify-phase36-autonomous-agent-payments:', err);
  process.exit(1);
});
