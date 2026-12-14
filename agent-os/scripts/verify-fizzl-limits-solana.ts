// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verification Gate: `fizzl-limits` v1 On-Chain Solana Policy PDA Reader,
 * Mandatory Agent/Asset PDA Binding, SPL/Token-2022 Mint Owner Validation,
 * and On-Chain BPF ProgramData + Squads v4 Multisig Governance Reader.
 */

import assert from 'node:assert/strict';
import {
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  FIZZL_LIMITS_ERROR_CODES,
  FIZZL_LIMITS_V1_DEVNET_VECTOR,
  SPL_TOKEN_2022_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SQUADS_V4_MULTISIG_DISCRIMINATOR_HEX,
  SQUADS_V4_PROGRAM_ID,
  decodeFizzlLimitsV1Policy,
  decodeSolanaBase58,
  deriveFizzlLimitsPolicyPda,
  deriveSquadsV4VaultPda,
  evaluateFizzlLimitsSpend,
  fetchFizzlLimitsOnChainUpgradePosture,
  fetchFizzlLimitsPolicyFromRpc,
  parseSplMintDecimals,
  validateSolanaRpcUrl,
} from '@agent-os-protocol/concordium-commerce';

async function main(): Promise<void> {
  console.log('\n=== fizzl-limits v1 Solana PDA Reader, Agent Binding & On-Chain Squads v4 Gate ===');

  // 1. Pure-Node zero-dep Solana PDA derivation matches Frits's exact devnet policy & Squads vault
  const derivedPolicy = deriveFizzlLimitsPolicyPda(
    FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.asset,
    FIZZL_LIMITS_V1_DEVNET_VECTOR.programId,
  );
  assert.equal(derivedPolicy.address, FIZZL_LIMITS_V1_DEVNET_VECTOR.policyAddress);
  assert.equal(derivedPolicy.bump, FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.bump);

  const derivedVault = deriveSquadsV4VaultPda(FIZZL_LIMITS_V1_DEVNET_VECTOR.squadsMultisigAddress, 0);
  assert.equal(derivedVault.address, FIZZL_LIMITS_V1_DEVNET_VECTOR.squadsVaultAddress);
  console.log(`  [PASS] Pure-Node Ed25519 PDA derivation verified (policy=${derivedPolicy.address}, vault=${derivedVault.address})`);

  // 2. Decode exact locked 291-byte devnet snapshot vector with mandatory asset/agent binding
  const snapshotBytes = Buffer.from(FIZZL_LIMITS_V1_DEVNET_VECTOR.dataBase64, 'base64');
  assert.equal(snapshotBytes.byteLength, 291);

  const decoded = decodeFizzlLimitsV1Policy({
    data: snapshotBytes,
    ownerProgram: FIZZL_LIMITS_V1_DEVNET_VECTOR.programId,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedAsset: FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.asset,
    expectedAgentKey: FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.agentKey,
    policyAddress: FIZZL_LIMITS_V1_DEVNET_VECTOR.policyAddress,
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
  assert.deepEqual(p.sellers, [...FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.sellers]);
  console.log(`  [PASS] Locked devnet snapshot decoded byte-for-byte (sha256=${p.snapshotSha256.slice(0, 16)}...)`);

  // 3. Fail-closed binary + agent-binding invariants (prevents pointing at another agent's looser policy!)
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

  const wrongAsset = decodeFizzlLimitsV1Policy({
    data: snapshotBytes,
    ownerProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedAsset: '2RzagFfY6Yud84woYhra5E3GSqnMDKjxZEeYbbDTt4jF',
  });
  assert.equal(wrongAsset.ok, false);
  if (!wrongAsset.ok) assert.equal(wrongAsset.code, FIZZL_LIMITS_ERROR_CODES.ASSET_MISMATCH);

  const wrongPda = decodeFizzlLimitsV1Policy({
    data: snapshotBytes,
    ownerProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    policyAddress: '2RzagFfY6Yud84woYhra5E3GSqnMDKjxZEeYbbDTt4jF',
  });
  assert.equal(wrongPda.ok, false);
  if (!wrongPda.ok) assert.equal(wrongPda.code, FIZZL_LIMITS_ERROR_CODES.PDA_MISMATCH);

  const wrongAgentKey = decodeFizzlLimitsV1Policy({
    data: snapshotBytes,
    ownerProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedAgentKey: '2RzagFfY6Yud84woYhra5E3GSqnMDKjxZEeYbbDTt4jF',
  });
  assert.equal(wrongAgentKey.ok, false);
  if (!wrongAgentKey.ok) assert.equal(wrongAgentKey.code, FIZZL_LIMITS_ERROR_CODES.NOT_AGENT_KEY);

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
  console.log('  [PASS] Fail-closed guards verified (closed, owner, PDA, asset, agentKey, size != 291, version != 1)');

  // 4. Spend evaluation: mandatory asset & agentKey + UTC day rollover + ATA allowlist
  const todaySec = 20_800 * 86_400 + 3600;
  const yesterdayPolicy = { ...p, day: 20_799n, spent: 99_000n };
  const rolloverOk = evaluateFizzlLimitsSpend({
    policy: yesterdayPolicy,
    expectedAsset: p.asset,
    agentKey: p.agentKey,
    amountRaw: 20_000n,
    sellerTokenAccount: p.sellers[0]!,
    mint: p.mint,
    nowUnixSeconds: todaySec,
  });
  assert.equal(rolloverOk.allowed, true);
  assert.equal(rolloverOk.spentTodayRaw, 0n);

  const missingKey = evaluateFizzlLimitsSpend({
    policy: p,
    expectedAsset: p.asset,
    agentKey: '',
    amountRaw: 1_000n,
    sellerTokenAccount: p.sellers[0]!,
    nowUnixSeconds: todaySec,
  });
  assert.equal(missingKey.allowed, false);
  assert.equal(missingKey.code, FIZZL_LIMITS_ERROR_CODES.AGENT_KEY_REQUIRED);

  const wrongSpendAsset = evaluateFizzlLimitsSpend({
    policy: p,
    expectedAsset: '2RzagFfY6Yud84woYhra5E3GSqnMDKjxZEeYbbDTt4jF',
    agentKey: p.agentKey,
    amountRaw: 1_000n,
    sellerTokenAccount: p.sellers[0]!,
    nowUnixSeconds: todaySec,
  });
  assert.equal(wrongSpendAsset.allowed, false);
  assert.equal(wrongSpendAsset.code, FIZZL_LIMITS_ERROR_CODES.ASSET_MISMATCH);

  const overDay = evaluateFizzlLimitsSpend({
    policy: { ...p, day: 20_800n, spent: 90_000n },
    expectedAsset: p.asset,
    agentKey: p.agentKey,
    amountRaw: 15_000n,
    sellerTokenAccount: p.sellers[0]!,
    nowUnixSeconds: todaySec,
  });
  assert.equal(overDay.allowed, false);
  assert.equal(overDay.code, FIZZL_LIMITS_ERROR_CODES.OVER_DAY_LIMIT);

  const badSeller = evaluateFizzlLimitsSpend({
    policy: p,
    expectedAsset: p.asset,
    agentKey: p.agentKey,
    amountRaw: 1_000n,
    sellerTokenAccount: '2RzagFfY6Yud84woYhra5E3GSqnMDKjxZEeYbbDTt4jF',
    nowUnixSeconds: todaySec,
  });
  assert.equal(badSeller.allowed, false);
  assert.equal(badSeller.code, FIZZL_LIMITS_ERROR_CODES.SELLER_NOT_ALLOWED);
  console.log('  [PASS] Mandatory agent/asset-bound spend evaluator verified');

  // 5. SPL Token / Token-2022 mint owner validation + SSRF guard + RPC policy reader
  const mockMint = Buffer.alloc(82);
  mockMint.writeUInt8(6, 44);
  mockMint.writeUInt8(1, 45);
  assert.equal(parseSplMintDecimals(mockMint, SPL_TOKEN_PROGRAM_ID).ok, true);
  assert.equal(parseSplMintDecimals(mockMint, SPL_TOKEN_2022_PROGRAM_ID).ok, true);
  const badMintOwner = parseSplMintDecimals(mockMint, '11111111111111111111111111111111');
  assert.equal(badMintOwner.ok, false);
  if (!badMintOwner.ok) assert.equal(badMintOwner.code, FIZZL_LIMITS_ERROR_CODES.INVALID_MINT_OWNER);

  assert.equal(validateSolanaRpcUrl('http://169.254.169.254/latest/meta-data').ok, false);

  const rpcRes = await fetchFizzlLimitsPolicyFromRpc({
    rpcUrl: 'https://api.devnet.solana.com',
    expectedAsset: FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.asset,
    expectedAgentKey: FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.agentKey,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    fetchFn: async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { params: [string] };
      const addr = req.params[0];
      if (addr === FIZZL_LIMITS_V1_DEVNET_VECTOR.policyAddress) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { value: { owner: FIZZL_LIMITS_DEVNET_PROGRAM_ID, data: [FIZZL_LIMITS_V1_DEVNET_VECTOR.dataBase64, 'base64'] } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { value: { owner: SPL_TOKEN_PROGRAM_ID, data: [mockMint.toString('base64'), 'base64'] } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(rpcRes.ok, true);
  if (rpcRes.ok) assert.equal(rpcRes.policy.decimals, 6);
  console.log('  [PASS] SPL Token / Token-2022 mint owner guard & auto-PDA RPC policy reader verified');

  // 6. On-Chain Program -> ProgramData -> Squads v4 Vault PDA & Multisig decoder (zero server trust)
  const progBuf = Buffer.alloc(36);
  progBuf.writeUInt32LE(2, 0);
  const pdAddr = '4jxidF4gBrWp88YgypM7T4DbshitCdJetFH2tmfVDgtx';
  decodeSolanaBase58(pdAddr).copy(progBuf, 4);

  const pdBuf = Buffer.alloc(45);
  pdBuf.writeUInt32LE(3, 0);
  pdBuf.writeBigUInt64LE(12345n, 4);
  pdBuf.writeUInt8(1, 12);
  decodeSolanaBase58(FIZZL_LIMITS_V1_DEVNET_VECTOR.squadsVaultAddress).copy(pdBuf, 13);

  const msBuf = Buffer.alloc(100 + 3 * 33);
  Buffer.from(SQUADS_V4_MULTISIG_DISCRIMINATOR_HEX, 'hex').copy(msBuf, 0);
  msBuf.writeUInt16LE(2, 72); // threshold = 2
  msBuf.writeUInt32LE(600, 74); // time_lock = 600s
  msBuf.writeUInt8(0, 94); // rent_collector = None
  msBuf.writeUInt8(255, 95); // bump
  msBuf.writeUInt32LE(3, 96); // members = 3

  const onChainPosture = await fetchFizzlLimitsOnChainUpgradePosture({
    rpcUrl: 'https://api.devnet.solana.com',
    programId: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    squadsMultisigAddress: FIZZL_LIMITS_V1_DEVNET_VECTOR.squadsMultisigAddress,
    cluster: 'devnet',
    audited: false,
    fetchFn: async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { params: [string] };
      const addr = req.params[0];
      if (addr === FIZZL_LIMITS_DEVNET_PROGRAM_ID) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: { owner: BPF_LOADER_UPGRADEABLE_PROGRAM_ID, data: [progBuf.toString('base64'), 'base64'] } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (addr === pdAddr) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: { owner: BPF_LOADER_UPGRADEABLE_PROGRAM_ID, data: [pdBuf.toString('base64'), 'base64'] } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: { owner: SQUADS_V4_PROGRAM_ID, data: [msBuf.toString('base64'), 'base64'] } } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(onChainPosture.ok, true);
  if (onChainPosture.ok) {
    assert.equal(onChainPosture.assessment.posture, 'multisig_timelocked');
    assert.equal(onChainPosture.assessment.upgradeMultisig?.threshold, 2);
    assert.equal(onChainPosture.assessment.upgradeMultisig?.members, 3);
    assert.equal(onChainPosture.assessment.upgradeMultisig?.time_lock_s, 600);
    assert.equal(onChainPosture.assessment.upgradeMultisig?.config_authority, null);
  }

  // Tampered/wrong Squads multisig address fails closed with SQUADS_VAULT_MISMATCH
  const wrongSquads = await fetchFizzlLimitsOnChainUpgradePosture({
    rpcUrl: 'https://api.devnet.solana.com',
    programId: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    squadsMultisigAddress: '2RzagFfY6Yud84woYhra5E3GSqnMDKjxZEeYbbDTt4jF',
    fetchFn: async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { params: [string] };
      const addr = req.params[0];
      const data = addr === FIZZL_LIMITS_DEVNET_PROGRAM_ID ? progBuf : pdBuf;
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: { owner: BPF_LOADER_UPGRADEABLE_PROGRAM_ID, data: [data.toString('base64'), 'base64'] } } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(wrongSquads.ok, false);
  if (!wrongSquads.ok) assert.equal(wrongSquads.code, FIZZL_LIMITS_ERROR_CODES.SQUADS_VAULT_MISMATCH);
  console.log('  [PASS] On-chain BPF ProgramData + Squads v4 vault PDA & multisig governance verification passed');

  console.log('\nfizzl-limits v1 hardened on-chain verification passed.\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
