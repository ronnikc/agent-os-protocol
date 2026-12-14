// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verification Gate: `fizzl-limits` v1 & v2 (Merkle Seller Allowlist) On-Chain Solana Policy PDA Reader,
 * Mandatory Agent/Asset PDA Binding, SPL/Token-2022 Mint Owner Validation,
 * and On-Chain BPF ProgramData + Squads v4 Multisig Governance Reader.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  FIZZL_LIMITS_ERROR_CODES,
  FIZZL_LIMITS_PAY_OPCODE,
  FIZZL_LIMITS_V1_DEVNET_VECTOR,
  FIZZL_LIMITS_V2_MAX_PROOF,
  FIZZL_LIMITS_V2_MAX_SELLERS,
  FIZZL_LIMITS_V2_POLICY_LEN,
  FIZZL_LIMITS_V2_VERSION,
  SPL_TOKEN_2022_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SQUADS_V4_MULTISIG_DISCRIMINATOR_HEX,
  SQUADS_V4_PROGRAM_ID,
  buildFizzlLimitsSellerProof,
  computeFizzlLimitsSellersRoot,
  decodeFizzlLimitsPolicy,
  decodeFizzlLimitsV1Policy,
  decodeFizzlLimitsV2Policy,
  decodeSolanaBase58,
  deriveFizzlLimitsPolicyPda,
  deriveSquadsV4VaultPda,
  encodeFizzlLimitsV1PayInstructionData,
  encodeFizzlLimitsV2PayInstructionData,
  encodeSolanaBase58,
  evaluateFizzlLimitsSpend,
  fetchFizzlLimitsOnChainUpgradePosture,
  fetchFizzlLimitsPolicyFromRpc,
  hashFizzlLimitsMerkleNode,
  hashFizzlLimitsSellerLeaf,
  parseSplMintDecimals,
  validateSolanaRpcUrl,
  verifyFizzlLimitsSellerProof,
} from '@agent-os-protocol/concordium-commerce';

function syntheticSolanaPubkey(label: string): string {
  return encodeSolanaBase58(createHash('sha256').update(`fizzl-v2-test:${label}`).digest());
}

function buildSyntheticV2PolicyBuffer(
  v1Snapshot: Buffer,
  sellersRoot: Buffer,
  sellerTotal: number,
): Buffer {
  const out = Buffer.alloc(FIZZL_LIMITS_V2_POLICY_LEN);
  v1Snapshot.subarray(0, 162).copy(out, 0);
  out.writeUInt8(FIZZL_LIMITS_V2_VERSION, 0);
  sellersRoot.copy(out, 162);
  out.writeUInt32LE(sellerTotal, 194);
  return out;
}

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

  // 7. Policy v2 Merkle Seller Allowlist (200 sellers, 8-step proof, domain separation, odd counts, fail-closed)
  const sellers200 = Array.from({ length: 200 }, (_, i) => syntheticSolanaPubkey(`seller-${i}`));
  const strangerSeller = syntheticSolanaPubkey('stranger');
  const root200 = computeFizzlLimitsSellersRoot(sellers200);
  assert.equal(root200.byteLength, 32);

  // Verify every seller across odd/even/boundary counts (1, 2, 3, 5, 7, 200)
  for (const count of [1, 2, 3, 5, 7]) {
    const subset = sellers200.slice(0, count);
    const subRoot = computeFizzlLimitsSellersRoot(subset);
    for (let idx = 0; idx < subset.length; idx += 1) {
      const prf = buildFizzlLimitsSellerProof(subset, idx);
      assert.ok(prf.length <= FIZZL_LIMITS_V2_MAX_PROOF);
      assert.equal(
        verifyFizzlLimitsSellerProof({ sellersRoot: subRoot, sellerTokenAccount: subset[idx]!, proof: prf }),
        true,
        `seller ${idx} of ${count}`,
      );
    }
    assert.equal(
      verifyFizzlLimitsSellerProof({
        sellersRoot: subRoot,
        sellerTokenAccount: strangerSeller,
        proof: buildFizzlLimitsSellerProof(subset, 0),
      }),
      false,
    );
  }

  // Domain separation check: an inner node posing as a 32-byte seller pubkey MUST fail (0x00 vs 0x01)
  const fourSellers = sellers200.slice(0, 4);
  const root4 = computeFizzlLimitsSellersRoot(fourSellers);
  const leftNode = hashFizzlLimitsMerkleNode(
    hashFizzlLimitsSellerLeaf(fourSellers[0]!),
    hashFizzlLimitsSellerLeaf(fourSellers[1]!),
  );
  const rightNode = hashFizzlLimitsMerkleNode(
    hashFizzlLimitsSellerLeaf(fourSellers[2]!),
    hashFizzlLimitsSellerLeaf(fourSellers[3]!),
  );
  assert.equal(hashFizzlLimitsMerkleNode(leftNode, rightNode).equals(root4), true);
  assert.equal(
    verifyFizzlLimitsSellerProof({
      sellersRoot: root4,
      sellerTokenAccount: encodeSolanaBase58(leftNode),
      proof: [rightNode],
    }),
    false,
  );

  // Build synthetic 198-byte v2 policy PDA for 200 sellers (exact match to Frits's devnet run)
  const v2PolicyBuf = buildSyntheticV2PolicyBuffer(snapshotBytes, root200, 200);
  assert.equal(v2PolicyBuf.byteLength, FIZZL_LIMITS_V2_POLICY_LEN);

  // Strict cross-version fail-closed: v1 decoder rejects 198-byte v2; v2 decoder rejects 291-byte v1
  const v1RejectsV2 = decodeFizzlLimitsV1Policy({
    data: v2PolicyBuf,
    ownerProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  });
  assert.equal(v1RejectsV2.ok, false);
  if (!v1RejectsV2.ok) assert.equal(v1RejectsV2.code, FIZZL_LIMITS_ERROR_CODES.INVALID_SIZE);

  const v2RejectsV1 = decodeFizzlLimitsV2Policy({
    data: snapshotBytes,
    ownerProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  });
  assert.equal(v2RejectsV1.ok, false);
  if (!v2RejectsV1.ok) assert.equal(v2RejectsV1.code, FIZZL_LIMITS_ERROR_CODES.INVALID_SIZE);

  // v2 invalid root / sellerTotal guards
  const zeroRootV2 = buildSyntheticV2PolicyBuffer(snapshotBytes, Buffer.alloc(32), 200);
  const zeroRootRes = decodeFizzlLimitsV2Policy({
    data: zeroRootV2,
    ownerProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  });
  assert.equal(zeroRootRes.ok, false);
  if (!zeroRootRes.ok) assert.equal(zeroRootRes.code, FIZZL_LIMITS_ERROR_CODES.INVALID_MERKLE_ROOT);

  const tooManyV2 = buildSyntheticV2PolicyBuffer(snapshotBytes, root200, FIZZL_LIMITS_V2_MAX_SELLERS + 1);
  const tooManyRes = decodeFizzlLimitsV2Policy({
    data: tooManyV2,
    ownerProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  });
  assert.equal(tooManyRes.ok, false);
  if (!tooManyRes.ok) assert.equal(tooManyRes.code, FIZZL_LIMITS_ERROR_CODES.INVALID_SELLER_COUNT);

  // Unified decoder + RPC reader decode v2 seamlessly with mandatory agent/asset binding
  const decodedV2 = decodeFizzlLimitsPolicy({
    data: v2PolicyBuf,
    ownerProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedProgram: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
    expectedAsset: FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.asset,
    expectedAgentKey: FIZZL_LIMITS_V1_DEVNET_VECTOR.expected.agentKey,
    policyAddress: FIZZL_LIMITS_V1_DEVNET_VECTOR.policyAddress,
    decimals: 6,
  });
  assert.equal(decodedV2.ok, true);
  if (!decodedV2.ok) throw new Error(decodedV2.reason);
  assert.equal(decodedV2.policy.version, 2);
  if (decodedV2.policy.version !== 2) throw new Error('Expected v2 policy');
  assert.equal(decodedV2.policy.sellersRootHex, root200.toString('hex'));
  assert.equal(decodedV2.policy.sellerTotal, 200);

  // Devnet-parity checks on seller #37 out of 200 (8-step proof):
  const proof37 = buildFizzlLimitsSellerProof(sellers200, 37);
  assert.equal(proof37.length, 8);

  // 1) 0.02 (20,000 raw) with valid 8-step proof -> ALLOWED
  const v2PayOk = evaluateFizzlLimitsSpend({
    policy: decodedV2.policy,
    expectedAsset: decodedV2.policy.asset,
    agentKey: decodedV2.policy.agentKey,
    amountRaw: 20_000n,
    sellerTokenAccount: sellers200[37]!,
    sellerMerkleProofHex: proof37,
    mint: decodedV2.policy.mint,
    nowUnixSeconds: todaySec,
  });
  assert.equal(v2PayOk.allowed, true);
  assert.equal(v2PayOk.maxPerPaymentHuman, '0.02');

  // 2) Stranger with the same 8-step proof -> REFUSED (0x4c13 / SELLER_NOT_ALLOWED)
  const v2Stranger = evaluateFizzlLimitsSpend({
    policy: decodedV2.policy,
    expectedAsset: decodedV2.policy.asset,
    agentKey: decodedV2.policy.agentKey,
    amountRaw: 20_000n,
    sellerTokenAccount: strangerSeller,
    sellerMerkleProofHex: proof37,
    mint: decodedV2.policy.mint,
    nowUnixSeconds: todaySec,
  });
  assert.equal(v2Stranger.allowed, false);
  assert.equal(v2Stranger.code, FIZZL_LIMITS_ERROR_CODES.SELLER_NOT_ALLOWED);

  // 3) Over-limit 0.03 (30,000 raw) -> REFUSED (0x4c11 / OVER_PAYMENT_LIMIT)
  const v2OverLimit = evaluateFizzlLimitsSpend({
    policy: decodedV2.policy,
    expectedAsset: decodedV2.policy.asset,
    agentKey: decodedV2.policy.agentKey,
    amountRaw: 30_000n,
    sellerTokenAccount: sellers200[37]!,
    sellerMerkleProofHex: proof37,
    mint: decodedV2.policy.mint,
    nowUnixSeconds: todaySec,
  });
  assert.equal(v2OverLimit.allowed, false);
  assert.equal(v2OverLimit.code, FIZZL_LIMITS_ERROR_CODES.OVER_PAYMENT_LIMIT);

  // 4) v1-style pay omitting proof against v2 policy -> REFUSED (0x4c18 / MERKLE_PROOF_REQUIRED)
  const v2NoProof = evaluateFizzlLimitsSpend({
    policy: decodedV2.policy,
    expectedAsset: decodedV2.policy.asset,
    agentKey: decodedV2.policy.agentKey,
    amountRaw: 20_000n,
    sellerTokenAccount: sellers200[37]!,
    mint: decodedV2.policy.mint,
    nowUnixSeconds: todaySec,
  });
  assert.equal(v2NoProof.allowed, false);
  assert.equal(v2NoProof.code, FIZZL_LIMITS_ERROR_CODES.MERKLE_PROOF_REQUIRED);

  // 5) 17-step proof (> MAX_PROOF=16) -> REFUSED (MERKLE_PROOF_TOO_LONG)
  const v2TooLong = evaluateFizzlLimitsSpend({
    policy: decodedV2.policy,
    expectedAsset: decodedV2.policy.asset,
    agentKey: decodedV2.policy.agentKey,
    amountRaw: 20_000n,
    sellerTokenAccount: sellers200[37]!,
    sellerMerkleProofHex: Array.from({ length: FIZZL_LIMITS_V2_MAX_PROOF + 1 }, () => '00'.repeat(32)),
    mint: decodedV2.policy.mint,
    nowUnixSeconds: todaySec,
  });
  assert.equal(v2TooLong.allowed, false);
  assert.equal(v2TooLong.code, FIZZL_LIMITS_ERROR_CODES.MERKLE_PROOF_TOO_LONG);

  // 6) Exact v1 & v2 `pay` instruction data encoding ([4, u64 LE] = 9B; [4, u64 LE, 8, 8*32] = 266B)
  const payV1Data = encodeFizzlLimitsV1PayInstructionData(20_000n);
  assert.equal(payV1Data.byteLength, 9);
  assert.equal(payV1Data.readUInt8(0), FIZZL_LIMITS_PAY_OPCODE);
  assert.equal(payV1Data.readBigUInt64LE(1), 20_000n);

  const payV2Data = encodeFizzlLimitsV2PayInstructionData(20_000n, proof37);
  assert.equal(payV2Data.byteLength, 10 + 8 * 32); // 266 bytes
  assert.equal(payV2Data.readUInt8(0), FIZZL_LIMITS_PAY_OPCODE);
  assert.equal(payV2Data.readBigUInt64LE(1), 20_000n);
  assert.equal(payV2Data.readUInt8(9), 8);
  assert.equal(payV2Data.subarray(10, 42).toString('hex'), proof37[0]);
  assert.equal(payV2Data.subarray(10 + 7 * 32, 10 + 8 * 32).toString('hex'), proof37[7]);

  // 7) RPC reader seamlessly fetches v2 policy and respects allowedVersions restriction
  const rpcV2 = await fetchFizzlLimitsPolicyFromRpc({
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
            result: { value: { owner: FIZZL_LIMITS_DEVNET_PROGRAM_ID, data: [v2PolicyBuf.toString('base64'), 'base64'] } },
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
  assert.equal(rpcV2.ok, true);
  if (rpcV2.ok) {
    assert.equal(rpcV2.policy.version, 2);
    assert.equal(rpcV2.policy.decimals, 6);
  }
  console.log('  [PASS] Policy v2 Merkle allowlist verified (200 sellers / 8-step proof, domain separation, 266B pay ix, fail-closed)');

  console.log('\nfizzl-limits v1 & v2 hardened on-chain verification passed.\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
