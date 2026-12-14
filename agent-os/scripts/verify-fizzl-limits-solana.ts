// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verification Gate: `fizzl-limits` v1 On-Chain Solana Policy PDA Reader.
 *
 * Locks Frits's exact 291-byte devnet snapshot (`sha256: c619a0f9209b7ef3d1696cffafc81f8b81b7fdd6297520493c5040aca98b5e5c`),
 * verifies every fail-closed invariant (`owner != program`, `size != 291`, `version != 1`,
 * deleted/closed account, UTC day rollover on `spent`, ATA seller allowlist, mint decimals at offset 44,
 * SSRF RPC guard, and Squads v4 `upgrade_multisig` assessment).
 */

import assert from 'node:assert/strict';
import {
  FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  FIZZL_LIMITS_ERROR_CODES,
  FIZZL_LIMITS_V1_DEVNET_VECTOR,
  assessFizzlLimitsUpgradeAuthority,
  decodeFizzlLimitsV1Policy,
  evaluateFizzlLimitsSpend,
  fetchFizzlLimitsPolicyFromRpc,
  parseSplMintDecimals,
  validateSolanaRpcUrl,
} from '@agent-os-protocol/concordium-commerce';

async function main(): Promise<void> {
  console.log('\n=== fizzl-limits v1 Solana On-Chain Policy PDA Reader Verification Gate ===');

  // 1. Decode exact locked 291-byte devnet snapshot vector
  const snapshotBytes = Buffer.from(FIZZL_LIMITS_V1_DEVNET_VECTOR.dataBase64, 'base64');
  assert.equal(snapshotBytes.byteLength, 291);

  const decoded = decodeFizzlLimitsV1Policy({
    data: snapshotBytes,
    ownerProgram: FIZZL_LIMITS_V1_DEVNET_VECTOR.programId,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    decimals: FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.decimals,
  });
  assert.equal(decoded.ok, true);
  if (!decoded.ok) throw new Error(decoded.reason);

  const p = decoded.policy;
  assert.equal(p.snapshotSha256, FIZZL_LIMITS_V1_DEVNET_VECTOR.snapshotSha256);
  assert.equal(p.version, 1);
  assert.equal(p.owner, FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.owner);
  assert.equal(p.asset, FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.asset);
  assert.equal(p.agentKey, FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.agentKey);
  assert.equal(p.mint, FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.mint);
  assert.equal(p.maxPerPayment, 20_000n);
  assert.equal(p.maxPerDay, 100_000n);
  assert.equal(p.day, 0n);
  assert.equal(p.spent, 0n);
  assert.deepEqual(p.sellers, [...FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.sellers]);
  console.log(`  [PASS] Locked devnet snapshot decoded byte-for-byte (sha256=${p.snapshotSha256.slice(0, 16)}..., 2 sellers, max 0.02/pay, 0.1/day)`);

  // 2. Fail-closed binary validation invariants
  const closed = decodeFizzlLimitsV1Policy({ data: null, ownerProgram: null, expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID });
  assert.equal(closed.ok, false);
  if (!closed.ok) assert.equal(closed.code, FIZZL_LIMITS_ERROR_CODES.POLICY_CLOSED);

  const wrongOwner = decodeFizzlLimitsV1Policy({
    data: snapshotBytes,
    ownerProgram: '11111111111111111111111111111111',
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  });
  assert.equal(wrongOwner.ok, false);
  if (!wrongOwner.ok) assert.equal(wrongOwner.code, FIZZL_LIMITS_ERROR_CODES.OWNER_MISMATCH);

  const badSize = decodeFizzlLimitsV1Policy({
    data: snapshotBytes.subarray(0, 290),
    ownerProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  });
  assert.equal(badSize.ok, false);
  if (!badSize.ok) assert.equal(badSize.code, FIZZL_LIMITS_ERROR_CODES.INVALID_SIZE);

  const v2Bytes = Buffer.from(snapshotBytes);
  v2Bytes.writeUInt8(2, 0);
  const badVer = decodeFizzlLimitsV1Policy({
    data: v2Bytes,
    ownerProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  });
  assert.equal(badVer.ok, false);
  if (!badVer.ok) assert.equal(badVer.code, FIZZL_LIMITS_ERROR_CODES.UNSUPPORTED_VERSION);
  console.log('  [PASS] Fail-closed decoder guards verified (closed/deleted, owner mismatch, size != 291, version != 1)');

  // 3. Spend evaluation: UTC day rollover on `spent`, ATA allowlist, per-payment & per-day caps
  const todaySec = 20_800 * 86_400 + 3600; // UTC day 20800
  const yesterdayPolicy = { ...p, day: 20_799n, spent: 99_000n };
  const rolloverOk = evaluateFizzlLimitsSpend({
    policy: yesterdayPolicy,
    amountRaw: 20_000n,
    sellerTokenAccount: p.sellers[0]!,
    mint: p.mint,
    agentKey: p.agentKey,
    nowUnixSeconds: todaySec,
  });
  assert.equal(rolloverOk.allowed, true, 'Prior UTC day spent must reset to 0 today');
  assert.equal(rolloverOk.spentTodayRaw, 0n);
  assert.equal(rolloverOk.maxPerPaymentHuman, '0.02');
  assert.equal(rolloverOk.maxPerDayHuman, '0.1');

  const sameDayPolicy = { ...p, day: 20_800n, spent: 90_000n };
  const overDay = evaluateFizzlLimitsSpend({
    policy: sameDayPolicy,
    amountRaw: 15_000n,
    sellerTokenAccount: p.sellers[0]!,
    nowUnixSeconds: todaySec,
  });
  assert.equal(overDay.allowed, false);
  assert.equal(overDay.code, FIZZL_LIMITS_ERROR_CODES.OVER_DAY_LIMIT);

  const overPay = evaluateFizzlLimitsSpend({
    policy: p,
    amountRaw: 20_001n,
    sellerTokenAccount: p.sellers[0]!,
    nowUnixSeconds: todaySec,
  });
  assert.equal(overPay.allowed, false);
  assert.equal(overPay.code, FIZZL_LIMITS_ERROR_CODES.OVER_PAYMENT_LIMIT);

  const badSeller = evaluateFizzlLimitsSpend({
    policy: p,
    amountRaw: 1_000n,
    sellerTokenAccount: '2RzagFfY6Yud84woYhra5E3GSqnMDKjxZEeYbbDTt4jF', // wallet, not ATA!
    nowUnixSeconds: todaySec,
  });
  assert.equal(badSeller.allowed, false);
  assert.equal(badSeller.code, FIZZL_LIMITS_ERROR_CODES.SELLER_NOT_ALLOWED);
  console.log('  [PASS] Spend evaluator verified (UTC day rollover, per-payment cap, per-day cap, seller ATA check)');

  // 4. SPL Mint decimals at offset 44, SSRF RPC guard, mock JSON-RPC reader & Squads v4 upgrade posture
  const mockMint = Buffer.alloc(82);
  mockMint.writeUInt8(6, 44);
  mockMint.writeUInt8(1, 45); // isInitialized = 1
  const mintDec = parseSplMintDecimals(mockMint);
  assert.equal(mintDec.ok, true);
  if (mintDec.ok) assert.equal(mintDec.decimals, 6);

  const ssrf = validateSolanaRpcUrl('http://169.254.169.254/latest/meta-data');
  assert.equal(ssrf.ok, false);

  const rpcRes = await fetchFizzlLimitsPolicyFromRpc({
    rpcUrl: 'https://api.devnet.solana.com',
    policyAddress: FIZZL_LIMITS_V1_DEVNET_VECTOR.policyAddress,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    fetchFn: async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { params: [string] };
      const addr = req.params[0];
      if (addr === FIZZL_LIMITS_V1_DEVNET_VECTOR.policyAddress) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              value: {
                owner: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
                data: [FIZZL_LIMITS_V1_DEVNET_VECTOR.dataBase64, 'base64'],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            value: {
              owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
              data: [mockMint.toString('base64'), 'base64'],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(rpcRes.ok, true);
  if (rpcRes.ok) {
    assert.equal(rpcRes.policy.decimals, 6);
    assert.equal(rpcRes.policy.snapshotSha256, FIZZL_LIMITS_V1_DEVNET_VECTOR.snapshotSha256);
  }

  const posture = assessFizzlLimitsUpgradeAuthority({
    upgradeable: true,
    cluster: 'devnet',
    audited: false,
    upgradeMultisig: {
      kind: 'squads-v4',
      address: 'Djp8EVLqeQ4PQC6x6x2JNEJtiYyjYhzsBcsi7unDxWPj',
      vault: '5vFE1hmHZoepJGvCbb6cBcfLLuM1JnuRZUYRZ43wbzQY',
      threshold: 2,
      members: 3,
      time_lock_s: 600,
      config_authority: null,
    },
  });
  assert.equal(posture.posture, 'multisig_timelocked');
  assert.equal(posture.warnings.length, 2, 'devnet + unaudited warnings emitted');
  console.log('  [PASS] SPL mint offset-44 decimals, SSRF RPC guard, RPC reader & Squads v4 upgrade assessment verified');

  console.log('\nfizzl-limits v1 Solana PDA reader verification passed.\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
