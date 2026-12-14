// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Dependency `fizzl-limits` v1 On-Chain Solana Policy PDA Reader,
 * Agent-Bound Spend-Cap Guard, and On-Chain ProgramData / Squads v4 Governance Reader.
 *
 * Reads the frozen 291-byte `fizzl-limits` v1 policy PDA, SPL/Token-2022 Mint decimals,
 * and BPF Upgradeable ProgramData + Squads v4 Multisig upgrade posture directly from
 * Solana JSON-RPC — ZERO trust in any off-chain server.
 *
 * Frozen v1 binary layout (291 bytes, little-endian; `programs/fizzl-limits/src/lib.rs`):
 *   - 0..1     : version (u8 = 1)
 *   - 1..2     : bump (u8)
 *   - 2..34    : owner (32-byte Pubkey)
 *   - 34..66   : asset (32-byte Metaplex Core asset Pubkey)
 *   - 66..98   : agent_key (32-byte agent runtime hot key Pubkey)
 *   - 98..130  : mint (32-byte SPL / Token-2022 mint Pubkey; decimals at mint offset 44)
 *   - 130..138 : max_per_payment (u64 LE, raw mint base units)
 *   - 138..146 : max_per_day (u64 LE, raw mint base units)
 *   - 146..154 : day (i64 LE, UTC day = floor(unix_seconds / 86400))
 *   - 154..162 : spent (u64 LE, counts ONLY when `day === todayUtcDay`, else 0)
 *   - 162..163 : seller_count (u8, 1..4)
 *   - 163..291 : sellers (4 x 32-byte seller TOKEN ACCOUNT / ATA Pubkeys of `mint`)
 *
 * Fail-closed invariants:
 *   - Missing/closed account -> `FIZZL_LIMITS_POLICY_CLOSED` (closed policy is deleted, never version 0)
 *   - owner != expectedProgram -> `FIZZL_LIMITS_OWNER_MISMATCH`
 *   - derived PDA(["policy", expectedAsset], expectedProgram) != policyAddress -> `FIZZL_LIMITS_PDA_MISMATCH`
 *   - policy.asset != expectedAsset -> `FIZZL_LIMITS_ASSET_MISMATCH`
 *   - policy.agentKey != expectedAgentKey (mandatory!) -> `FIZZL_LIMITS_NOT_AGENT_KEY` / `FIZZL_LIMITS_AGENT_KEY_REQUIRED`
 *   - mint.owner not in {SPL Token, Token-2022} -> `FIZZL_LIMITS_INVALID_MINT_OWNER`
 *   - byteLength != 291 -> `FIZZL_LIMITS_INVALID_SIZE`
 *   - version != 1 -> `FIZZL_LIMITS_UNSUPPORTED_VERSION`
 *   - sellerCount < 1 || sellerCount > 4 -> `FIZZL_LIMITS_INVALID_SELLER_COUNT`
 *   - maxPerPayment == 0 || maxPerDay < maxPerPayment -> `FIZZL_LIMITS_INVALID_BOUNDS`
 */

import { createHash } from 'node:crypto';

export const FIZZL_LIMITS_V1_VERSION = 1 as const;
export const FIZZL_LIMITS_V1_POLICY_LEN = 291 as const;
export const FIZZL_LIMITS_MAX_SELLERS = 4 as const;
export const FIZZL_LIMITS_SPL_MINT_DECIMALS_OFFSET = 44 as const;
export const FIZZL_LIMITS_SPL_MINT_MIN_LEN = 82 as const;

export const FIZZL_LIMITS_DEVNET_PROGRAM_ID = 'HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q' as const;
export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as const;
export const SPL_TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' as const;
export const BPF_LOADER_UPGRADEABLE_PROGRAM_ID = 'BPFLoaderUpgradeab1e11111111111111111111111' as const;
export const SQUADS_V4_PROGRAM_ID = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf' as const;
export const SOLANA_SYSTEM_PROGRAM_ID = '11111111111111111111111111111111' as const;

export const SQUADS_V4_MULTISIG_DISCRIMINATOR_HEX = 'e07479ba44a14fec' as const;

export const ALLOWED_SPL_MINT_OWNERS = new Set<string>([SPL_TOKEN_PROGRAM_ID, SPL_TOKEN_2022_PROGRAM_ID]);

export const FIZZL_LIMITS_ERROR_CODES = {
  POLICY_CLOSED: 'FIZZL_LIMITS_POLICY_CLOSED',
  OWNER_MISMATCH: 'FIZZL_LIMITS_OWNER_MISMATCH',
  PDA_MISMATCH: 'FIZZL_LIMITS_PDA_MISMATCH',
  ASSET_REQUIRED: 'FIZZL_LIMITS_ASSET_REQUIRED',
  ASSET_MISMATCH: 'FIZZL_LIMITS_ASSET_MISMATCH',
  AGENT_KEY_REQUIRED: 'FIZZL_LIMITS_AGENT_KEY_REQUIRED',
  INVALID_SIZE: 'FIZZL_LIMITS_INVALID_SIZE',
  UNSUPPORTED_VERSION: 'FIZZL_LIMITS_UNSUPPORTED_VERSION',
  INVALID_SELLER_COUNT: 'FIZZL_LIMITS_INVALID_SELLER_COUNT',
  INVALID_BOUNDS: 'FIZZL_LIMITS_INVALID_BOUNDS',
  INVALID_MINT_OWNER: 'FIZZL_LIMITS_INVALID_MINT_OWNER',
  INVALID_MINT_ACCOUNT: 'FIZZL_LIMITS_INVALID_MINT_ACCOUNT',
  INVALID_PROGRAM_ACCOUNT: 'FIZZL_LIMITS_INVALID_PROGRAM_ACCOUNT',
  INVALID_SQUADS_ACCOUNT: 'FIZZL_LIMITS_INVALID_SQUADS_ACCOUNT',
  SQUADS_VAULT_MISMATCH: 'FIZZL_LIMITS_SQUADS_VAULT_MISMATCH',
  UNSAFE_RPC_URL: 'FIZZL_LIMITS_UNSAFE_RPC_URL',
  OVER_PAYMENT_LIMIT: 'FIZZL_LIMITS_OVER_PAYMENT_LIMIT',
  OVER_DAY_LIMIT: 'FIZZL_LIMITS_OVER_DAY_LIMIT',
  SELLER_NOT_ALLOWED: 'FIZZL_LIMITS_SELLER_NOT_ALLOWED',
  WRONG_MINT: 'FIZZL_LIMITS_WRONG_MINT',
  NOT_AGENT_KEY: 'FIZZL_LIMITS_NOT_AGENT_KEY',
  INVALID_AMOUNT: 'FIZZL_LIMITS_INVALID_AMOUNT',
} as const;

export type FizzlLimitsErrorCode = (typeof FIZZL_LIMITS_ERROR_CODES)[keyof typeof FIZZL_LIMITS_ERROR_CODES];

/**
 * Locked devnet snapshot vector (2026-12-14 04:44 UTC, unaudited devnet test target).
 * Locks the exact 291-byte account data (`sha256: c619a0f9209b7ef3d1696cffafc81f8b81b7fdd6297520493c5040aca98b5e5c`)
 * rather than live mutable `day`/`spent` state.
 */
export const FIZZL_LIMITS_V1_DEVNET_VECTOR = {
  cluster: 'devnet' as const,
  audited: false as const,
  policyAddress: 'CZrdQQaeFdbLnEujSAHz4DVqF7j6Muha1tBiyK44kr5V',
  programId: FIZZL_LIMITS_DEVNET_PROGRAM_ID,
  squadsMultisigAddress: 'Djp8EVLqeQ4PQC6x6x2JNEJtiYyjYhzsBcsi7unDxWPj',
  squadsVaultAddress: '5vFE1hmHZoepJGvCbb6cBcfLLuM1JnuRZUYRZ43wbzQY',
  snapshotAtUtc: '2026-12-14T04:44:00Z',
  snapshotSha256: 'c619a0f9209b7ef3d1696cffafc81f8b81b7fdd6297520493c5040aca98b5e5c',
  dataBase64:
    'Af4VQrukOTDY3rDwrGndh1/K24QiT8Xk9mlxrAo9Wrh8lonWwPNM2SYAkj0Ax+k6JF+hzvaDFAp4p2KpPKVSvqlAJBeAE70o0Q+1f9shdyS9tvwbi/COj5vnnPQ+qDqmzLriuhXwBrgJPFIv0sO+axdfeUVIhyAkjfIk3kRCLCPzYyBOAAAAAAAAoIYBAAAAAAAAAAAAAAAAAAAAAAAAAAAAApKXE1kBeHcyHGOBE8uZAYNIPCfsk3qBYbW6iaxxRa1ZnicuUC5AM7OA+jXV5iv3QDpMBv6NLEKcMdlQUVFv+vgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  expected: {
    version: 1,
    bump: 254,
    owner: '2RzagFfY6Yud84woYhra5E3GSqnMDKjxZEeYbbDTt4jF',
    asset: 'AH4nTvX8RzJYd4TsPgRReKubcrVraM2zUDUzA2XdCHM1',
    agentKey: '3RtTjV5afsbDDHJPwhhf95k1yuN486uDPdQzsoBR5hhj',
    mint: 'GG3iTfvbsSeVjTxYPN8mFdmrDe8HEaQtNM1vB51HUFhc',
    decimals: 6,
    maxPerPayment: 20_000n,
    maxPerDay: 100_000n,
    day: 0n,
    spent: 0n,
    sellers: [
      'AsE8t6fG17vmS5frLEshNva8Rr5s7prpZZkEtvjg34mv',
      'BeN4wtvHDbMvgLpRGrvUUrwmajnXWJjFbAoeCgy9QhJf',
    ],
  },
} as const;

// ---------------------------------------------------------------------------
// Zero-Dependency Base58 Codec & Pure-Node Ed25519 Solana PDA Derivation
// ---------------------------------------------------------------------------

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const ED25519_P = (1n << 255n) - 19n;
const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

function modP(a: bigint): bigint {
  return ((a % ED25519_P) + ED25519_P) % ED25519_P;
}

function powModP(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = modP(base);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = modP(result * b);
    b = modP(b * b);
    e >>= 1n;
  }
  return result;
}

export function encodeSolanaBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros += 1;
  }

  let value = 0n;
  for (let i = leadingZeros; i < bytes.length; i += 1) {
    value = (value << 8n) + BigInt(bytes[i]!);
  }

  const chars: string[] = [];
  while (value > 0n) {
    const rem = Number(value % 58n);
    value /= 58n;
    chars.push(BASE58_ALPHABET[rem]!);
  }
  for (let i = 0; i < leadingZeros; i += 1) {
    chars.push('1');
  }
  return chars.reverse().join('');
}

export function decodeSolanaBase58(encoded: string): Buffer {
  const str = encoded.trim();
  if (!str) throw new Error('Empty Base58 string.');
  let value = 0n;
  for (const ch of str) {
    const idx = BASE58_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`Invalid Base58 character "${ch}".`);
    value = value * 58n + BigInt(idx);
  }
  const hexRaw = value === 0n ? '' : value.toString(16);
  const hex = hexRaw.length % 2 === 1 ? `0${hexRaw}` : hexRaw;
  const decoded = hex ? Buffer.from(hex, 'hex') : Buffer.alloc(0);
  let leadingZeros = 0;
  while (leadingZeros < str.length && str[leadingZeros] === '1') {
    leadingZeros += 1;
  }
  return Buffer.concat([Buffer.alloc(leadingZeros), decoded]);
}

/**
 * Checks whether a 32-byte compressed point lies on the Ed25519 twisted Edwards curve
 * (`-x^2 + y^2 = 1 + d*x^2*y^2 mod 2^255 - 19`), matching Solana's `Pubkey::is_on_curve`.
 */
export function isOnEd25519Curve(bytes32: Uint8Array): boolean {
  if (bytes32.length !== 32) return false;
  const copy = Buffer.from(bytes32);
  copy[31] = copy[31]! & 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) {
    y = (y << 8n) + BigInt(copy[i]!);
  }
  if (y >= ED25519_P) return false;
  const y2 = modP(y * y);
  const u = modP(y2 - 1n);
  const v = modP(ED25519_D * y2 + 1n);
  const x2 = modP(u * powModP(v, ED25519_P - 2n));
  if (x2 === 0n) return true;
  return powModP(x2, (ED25519_P - 1n) >> 1n) === 1n;
}

/**
 * Pure-Node zero-dependency equivalent of Solana's `Pubkey::find_program_address`.
 */
export function findSolanaProgramAddress(
  seeds: ReadonlyArray<Uint8Array | Buffer>,
  programId: string,
): { address: string; bump: number; bytes: Buffer } {
  const programBytes = decodeSolanaBase58(programId);
  if (programBytes.byteLength !== 32) {
    throw new Error(`Invalid 32-byte Solana programId "${programId}".`);
  }
  const pdaMarker = Buffer.from('ProgramDerivedAddress', 'utf8');
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = createHash('sha256');
    for (const seed of seeds) {
      if (seed.byteLength > 32) throw new Error('PDA seed exceeds 32 bytes.');
      hash.update(seed);
    }
    hash.update(Buffer.from([bump]));
    hash.update(programBytes);
    hash.update(pdaMarker);
    const candidate = hash.digest();
    if (!isOnEd25519Curve(candidate)) {
      return { address: encodeSolanaBase58(candidate), bump, bytes: candidate };
    }
  }
  throw new Error('Unable to find a valid off-curve Solana Program Derived Address.');
}

/** Derives the canonical `fizzl-limits` policy PDA: `["policy", asset]` under `programId`. */
export function deriveFizzlLimitsPolicyPda(
  assetAddress: string,
  programId: string = FIZZL_LIMITS_DEVNET_PROGRAM_ID,
): { address: string; bump: number } {
  const assetBytes = decodeSolanaBase58(assetAddress);
  if (assetBytes.byteLength !== 32) {
    throw new Error(`Invalid 32-byte Solana Core asset address "${assetAddress}".`);
  }
  const derived = findSolanaProgramAddress([Buffer.from('policy', 'utf8'), assetBytes], programId);
  return { address: derived.address, bump: derived.bump };
}

/** Derives a Squads v4 Vault PDA: `["multisig", multisig, "vault", [vaultIndex]]`. */
export function deriveSquadsV4VaultPda(
  multisigAddress: string,
  vaultIndex = 0,
  squadsProgramId: string = SQUADS_V4_PROGRAM_ID,
): { address: string; bump: number } {
  const msBytes = decodeSolanaBase58(multisigAddress);
  if (msBytes.byteLength !== 32) {
    throw new Error(`Invalid 32-byte Squads v4 multisig address "${multisigAddress}".`);
  }
  if (!Number.isInteger(vaultIndex) || vaultIndex < 0 || vaultIndex > 255) {
    throw new Error(`Invalid Squads v4 vaultIndex ${vaultIndex}.`);
  }
  const derived = findSolanaProgramAddress(
    [Buffer.from('multisig', 'utf8'), msBytes, Buffer.from('vault', 'utf8'), Buffer.from([vaultIndex])],
    squadsProgramId,
  );
  return { address: derived.address, bump: derived.bump };
}

// ---------------------------------------------------------------------------
// Policy Decoding & SPL/Token-2022 Mint Decimals Extraction
// ---------------------------------------------------------------------------

export interface DecodedFizzlLimitsV1Policy {
  version: 1;
  bump: number;
  ownerProgram: string;
  policyAddress?: string;
  owner: string;
  asset: string;
  agentKey: string;
  mint: string;
  maxPerPayment: bigint;
  maxPerDay: bigint;
  day: bigint;
  spent: bigint;
  sellerCount: number;
  /** Seller SPL token accounts (ATAs of `mint`), NOT wallet addresses. */
  sellers: string[];
  decimals?: number;
  snapshotSha256: string;
}

export type DecodeFizzlLimitsResult =
  | { ok: true; policy: DecodedFizzlLimitsV1Policy }
  | { ok: false; code: FizzlLimitsErrorCode; reason: string };

/**
 * Fail-closed binary decoder for a 291-byte `fizzl-limits` v1 policy PDA.
 * When `expectedAsset` / `expectedAgentKey` / `policyAddress` are provided, binds
 * the decoded policy strictly to that agent and verifies canonical PDA derivation `["policy", asset]`.
 */
export function decodeFizzlLimitsV1Policy(input: {
  data: Uint8Array | Buffer | null | undefined;
  ownerProgram: string | null | undefined;
  expectedProgram: string;
  expectedAsset?: string;
  expectedAgentKey?: string;
  policyAddress?: string;
  decimals?: number;
}): DecodeFizzlLimitsResult {
  if (!input.data) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.POLICY_CLOSED,
      reason: 'Policy PDA account does not exist (closed or never initialized).',
    };
  }

  const expectedProgram = input.expectedProgram.trim();
  const actualOwner = String(input.ownerProgram ?? '').trim();
  if (!expectedProgram || actualOwner !== expectedProgram) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.OWNER_MISMATCH,
      reason: `Policy PDA owner "${actualOwner || '(missing)'}" does not match expected program "${expectedProgram}".`,
    };
  }

  const buf = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data);
  if (buf.byteLength !== FIZZL_LIMITS_V1_POLICY_LEN) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_SIZE,
      reason: `Policy PDA byte length is ${buf.byteLength}; fizzl-limits v1 requires exactly ${FIZZL_LIMITS_V1_POLICY_LEN} bytes.`,
    };
  }

  const version = buf.readUInt8(0);
  if (version !== FIZZL_LIMITS_V1_VERSION) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.UNSUPPORTED_VERSION,
      reason: `Unsupported fizzl-limits policy version ${version}; v1 reader only accepts version 1.`,
    };
  }

  const bump = buf.readUInt8(1);
  const owner = encodeSolanaBase58(buf.subarray(2, 34));
  const asset = encodeSolanaBase58(buf.subarray(34, 66));
  const agentKey = encodeSolanaBase58(buf.subarray(66, 98));
  const mint = encodeSolanaBase58(buf.subarray(98, 130));
  const maxPerPayment = buf.readBigUInt64LE(130);
  const maxPerDay = buf.readBigUInt64LE(138);
  const day = buf.readBigInt64LE(146);
  const spent = buf.readBigUInt64LE(154);
  const sellerCount = buf.readUInt8(162);

  if (sellerCount < 1 || sellerCount > FIZZL_LIMITS_MAX_SELLERS) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_SELLER_COUNT,
      reason: `Invalid seller_count=${sellerCount}; must be in 1..${FIZZL_LIMITS_MAX_SELLERS}.`,
    };
  }

  if (maxPerPayment === 0n || maxPerDay < maxPerPayment) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_BOUNDS,
      reason: `Invalid spend bounds (maxPerPayment=${maxPerPayment}, maxPerDay=${maxPerDay}).`,
    };
  }

  // Bind policy to the agent's Core asset & canonical ["policy", asset] PDA
  const derivedPda = deriveFizzlLimitsPolicyPda(asset, expectedProgram);
  if (derivedPda.bump !== bump) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.PDA_MISMATCH,
      reason: `Policy bump ${bump} does not match canonical PDA bump ${derivedPda.bump} for asset "${asset}".`,
    };
  }
  if (input.policyAddress && input.policyAddress.trim() !== derivedPda.address) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.PDA_MISMATCH,
      reason: `Policy address "${input.policyAddress}" does not match derived PDA "${derivedPda.address}" for asset "${asset}".`,
    };
  }
  if (input.expectedAsset && input.expectedAsset.trim() !== asset) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.ASSET_MISMATCH,
      reason: `Policy asset "${asset}" does not match agent Core asset "${input.expectedAsset}".`,
    };
  }
  if (input.expectedAgentKey && input.expectedAgentKey.trim() !== agentKey) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.NOT_AGENT_KEY,
      reason: `Policy agent_key "${agentKey}" does not match expected agent key "${input.expectedAgentKey}".`,
    };
  }

  const sellers: string[] = [];
  for (let i = 0; i < sellerCount; i += 1) {
    const start = 163 + i * 32;
    sellers.push(encodeSolanaBase58(buf.subarray(start, start + 32)));
  }

  const snapshotSha256 = createHash('sha256').update(buf).digest('hex');
  return {
    ok: true,
    policy: {
      version: 1,
      bump,
      ownerProgram: actualOwner,
      policyAddress: derivedPda.address,
      owner,
      asset,
      agentKey,
      mint,
      maxPerPayment,
      maxPerDay,
      day,
      spent,
      sellerCount,
      sellers,
      ...(input.decimals !== undefined ? { decimals: input.decimals } : {}),
      snapshotSha256,
    },
  };
}

/**
 * Extracts `decimals` (`u8` at byte offset 44) from an SPL Token or Token-2022 Mint account.
 * Verifies the mint account is owned by `Tokenkeg...` (SPL Token) or `TokenzQd...` (Token-2022)
 * before reading any bytes.
 */
export function parseSplMintDecimals(
  mintAccountBytes: Uint8Array | Buffer | null | undefined,
  mintOwnerProgram: string | null | undefined,
):
  | { ok: true; decimals: number; tokenProgram: string }
  | {
      ok: false;
      code: typeof FIZZL_LIMITS_ERROR_CODES.INVALID_MINT_OWNER | typeof FIZZL_LIMITS_ERROR_CODES.INVALID_MINT_ACCOUNT;
      reason: string;
    } {
  const owner = String(mintOwnerProgram ?? '').trim();
  if (!ALLOWED_SPL_MINT_OWNERS.has(owner)) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_MINT_OWNER,
      reason: `Mint account owner "${owner || '(missing)'}" is neither SPL Token nor Token-2022.`,
    };
  }
  if (!mintAccountBytes || mintAccountBytes.byteLength < FIZZL_LIMITS_SPL_MINT_MIN_LEN) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_MINT_ACCOUNT,
      reason: `SPL Mint account data too short (got ${mintAccountBytes?.byteLength ?? 0}, need >= ${FIZZL_LIMITS_SPL_MINT_MIN_LEN}).`,
    };
  }
  const buf = Buffer.isBuffer(mintAccountBytes) ? mintAccountBytes : Buffer.from(mintAccountBytes);
  const isInitialized = buf.readUInt8(45);
  if (isInitialized !== 1) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_MINT_ACCOUNT,
      reason: `SPL Mint account is not initialized (offset 45 = ${isInitialized}).`,
    };
  }
  return { ok: true, decimals: buf.readUInt8(FIZZL_LIMITS_SPL_MINT_DECIMALS_OFFSET), tokenProgram: owner };
}

// ---------------------------------------------------------------------------
// Ground-Truth Spend Policy Evaluation (Agent-Bound Fail-Closed)
// ---------------------------------------------------------------------------

export function formatRawTokenAmount(rawAmount: bigint, decimals: number): string {
  if (decimals <= 0) return rawAmount.toString();
  const divisor = 10n ** BigInt(decimals);
  const whole = rawAmount / divisor;
  const frac = (rawAmount % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole.toString()}.${frac}` : whole.toString();
}

export function getFizzlUtcDay(unixSeconds: number): bigint {
  return BigInt(Math.floor(unixSeconds / 86_400));
}

export function computeEffectiveSpentToday(
  policy: Pick<DecodedFizzlLimitsV1Policy, 'day' | 'spent'>,
  nowUnixSeconds: number,
): bigint {
  const todayUtcDay = getFizzlUtcDay(nowUnixSeconds);
  return policy.day === todayUtcDay ? policy.spent : 0n;
}

export interface EvaluateFizzlLimitsSpendInput {
  policy: DecodedFizzlLimitsV1Policy;
  /** Mandatory: the agent's own Metaplex Core asset pubkey (prevents pointing at another agent's looser policy). */
  expectedAsset: string;
  /** Mandatory: the agent's own runtime signing key pubkey. */
  agentKey: string;
  /** Raw token base units of `policy.mint`. */
  amountRaw: bigint;
  /** Seller SPL token account (ATA of `policy.mint`), NOT wallet pubkey. */
  sellerTokenAccount: string;
  mint?: string;
  nowUnixSeconds?: number;
}

export interface EvaluateFizzlLimitsSpendResult {
  allowed: boolean;
  code?: FizzlLimitsErrorCode;
  reason?: string;
  todayUtcDay: bigint;
  spentTodayRaw: bigint;
  remainingTodayRaw: bigint;
  maxPerPaymentHuman?: string;
  maxPerDayHuman?: string;
  spentTodayHuman?: string;
  remainingTodayHuman?: string;
}

export function evaluateFizzlLimitsSpend(input: EvaluateFizzlLimitsSpendInput): EvaluateFizzlLimitsSpendResult {
  const nowSec = input.nowUnixSeconds ?? Math.floor(Date.now() / 1000);
  const todayUtcDay = getFizzlUtcDay(nowSec);
  const spentTodayRaw = computeEffectiveSpentToday(input.policy, nowSec);
  const remainingTodayRaw = input.policy.maxPerDay > spentTodayRaw ? input.policy.maxPerDay - spentTodayRaw : 0n;

  const humanFields =
    input.policy.decimals !== undefined
      ? {
          maxPerPaymentHuman: formatRawTokenAmount(input.policy.maxPerPayment, input.policy.decimals),
          maxPerDayHuman: formatRawTokenAmount(input.policy.maxPerDay, input.policy.decimals),
          spentTodayHuman: formatRawTokenAmount(spentTodayRaw, input.policy.decimals),
          remainingTodayHuman: formatRawTokenAmount(remainingTodayRaw, input.policy.decimals),
        }
      : {};

  const reject = (code: FizzlLimitsErrorCode, reason: string): EvaluateFizzlLimitsSpendResult => ({
    allowed: false,
    code,
    reason,
    todayUtcDay,
    spentTodayRaw,
    remainingTodayRaw,
    ...humanFields,
  });

  if (!input.expectedAsset?.trim()) {
    return reject(
      FIZZL_LIMITS_ERROR_CODES.ASSET_REQUIRED,
      'expectedAsset is mandatory to bind the on-chain policy to this agent.',
    );
  }
  if (input.expectedAsset.trim() !== input.policy.asset) {
    return reject(
      FIZZL_LIMITS_ERROR_CODES.ASSET_MISMATCH,
      `Policy asset "${input.policy.asset}" does not match this agent's Core asset "${input.expectedAsset}".`,
    );
  }
  if (!input.agentKey?.trim()) {
    return reject(
      FIZZL_LIMITS_ERROR_CODES.AGENT_KEY_REQUIRED,
      'agentKey is mandatory to bind spending authority to this agent runtime key.',
    );
  }
  if (input.agentKey.trim() !== input.policy.agentKey) {
    return reject(
      FIZZL_LIMITS_ERROR_CODES.NOT_AGENT_KEY,
      `Agent key "${input.agentKey}" does not match policy agent_key "${input.policy.agentKey}".`,
    );
  }
  if (input.amountRaw <= 0n) {
    return reject(FIZZL_LIMITS_ERROR_CODES.INVALID_AMOUNT, 'Payment amountRaw must be positive.');
  }
  if (input.mint && input.mint.trim() !== input.policy.mint) {
    return reject(
      FIZZL_LIMITS_ERROR_CODES.WRONG_MINT,
      `Mint "${input.mint}" does not match on-chain policy mint "${input.policy.mint}".`,
    );
  }
  if (!input.policy.sellers.includes(input.sellerTokenAccount.trim())) {
    return reject(
      FIZZL_LIMITS_ERROR_CODES.SELLER_NOT_ALLOWED,
      `Seller token account (ATA) "${input.sellerTokenAccount}" is not in the on-chain allowlist.`,
    );
  }
  if (input.amountRaw > input.policy.maxPerPayment) {
    return reject(
      FIZZL_LIMITS_ERROR_CODES.OVER_PAYMENT_LIMIT,
      `Payment ${input.amountRaw} exceeds on-chain max_per_payment ${input.policy.maxPerPayment}.`,
    );
  }
  if (spentTodayRaw + input.amountRaw > input.policy.maxPerDay) {
    return reject(
      FIZZL_LIMITS_ERROR_CODES.OVER_DAY_LIMIT,
      `Payment ${input.amountRaw} plus spent_today ${spentTodayRaw} exceeds on-chain max_per_day ${input.policy.maxPerDay}.`,
    );
  }

  return {
    allowed: true,
    todayUtcDay,
    spentTodayRaw,
    remainingTodayRaw,
    ...humanFields,
  };
}

// ---------------------------------------------------------------------------
// On-Chain BPF ProgramData & Squads v4 Multisig Upgrade Authority Decoders
// ---------------------------------------------------------------------------

export interface FizzlLimitsUpgradeMultisig {
  kind: 'squads-v4' | string;
  address: string;
  vault: string;
  threshold: number;
  members: number;
  time_lock_s: number;
  config_authority: string | null;
}

export interface DecodedSquadsV4Multisig {
  createKey: string;
  configAuthority: string | null;
  threshold: number;
  timeLockSeconds: number;
  transactionIndex: bigint;
  staleTransactionIndex: bigint;
  rentCollector: string | null;
  bump: number;
  membersCount: number;
  memberKeys: string[];
}

export interface UpgradeAuthorityAssessment {
  posture: 'immutable' | 'multisig_timelocked' | 'multisig_no_timelock' | 'single_key_upgradeable';
  upgradeAuthority: string | null;
  programDataAddress?: string;
  upgradeMultisig?: FizzlLimitsUpgradeMultisig;
  warnings: string[];
}

/** Parses BPF Upgradeable Loader `Program` account (`tag=2`, 36 bytes) -> `ProgramData` address. */
export function parseBpfUpgradeableProgramDataAddress(
  programAccountBytes: Uint8Array | Buffer | null | undefined,
  ownerProgram: string | null | undefined,
):
  | { ok: true; programDataAddress: string }
  | { ok: false; code: typeof FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT; reason: string } {
  if (String(ownerProgram ?? '').trim() !== BPF_LOADER_UPGRADEABLE_PROGRAM_ID) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT,
      reason: `Program account owner "${ownerProgram ?? ''}" is not BPF Loader Upgradeable.`,
    };
  }
  if (!programAccountBytes || programAccountBytes.byteLength < 36) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT,
      reason: `Program account too short (${programAccountBytes?.byteLength ?? 0} < 36 bytes).`,
    };
  }
  const buf = Buffer.isBuffer(programAccountBytes) ? programAccountBytes : Buffer.from(programAccountBytes);
  const tag = buf.readUInt32LE(0);
  if (tag !== 2) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT,
      reason: `Expected UpgradeableLoaderState::Program tag=2, got ${tag}.`,
    };
  }
  return { ok: true, programDataAddress: encodeSolanaBase58(buf.subarray(4, 36)) };
}

/** Parses BPF Upgradeable Loader `ProgramData` account (`tag=3`) -> `upgradeAuthority` (`null` = immutable). */
export function parseBpfProgramDataUpgradeAuthority(
  programDataBytes: Uint8Array | Buffer | null | undefined,
  ownerProgram: string | null | undefined,
):
  | { ok: true; slot: bigint; upgradeAuthority: string | null }
  | { ok: false; code: typeof FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT; reason: string } {
  if (String(ownerProgram ?? '').trim() !== BPF_LOADER_UPGRADEABLE_PROGRAM_ID) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT,
      reason: `ProgramData owner "${ownerProgram ?? ''}" is not BPF Loader Upgradeable.`,
    };
  }
  if (!programDataBytes || programDataBytes.byteLength < 45) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT,
      reason: `ProgramData account too short (${programDataBytes?.byteLength ?? 0} < 45 bytes).`,
    };
  }
  const buf = Buffer.isBuffer(programDataBytes) ? programDataBytes : Buffer.from(programDataBytes);
  const tag = buf.readUInt32LE(0);
  if (tag !== 3) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT,
      reason: `Expected UpgradeableLoaderState::ProgramData tag=3, got ${tag}.`,
    };
  }
  const slot = buf.readBigUInt64LE(4);
  const hasAuthority = buf.readUInt8(12);
  if (hasAuthority === 0) {
    return { ok: true, slot, upgradeAuthority: null };
  }
  if (hasAuthority !== 1) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT,
      reason: `Invalid Option tag ${hasAuthority} for ProgramData upgrade_authority.`,
    };
  }
  return { ok: true, slot, upgradeAuthority: encodeSolanaBase58(buf.subarray(13, 45)) };
}

/**
 * Decodes an on-chain Squads v4 `Multisig` Anchor account (`SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`).
 */
export function parseSquadsV4MultisigAccount(
  multisigBytes: Uint8Array | Buffer | null | undefined,
  ownerProgram: string | null | undefined,
):
  | { ok: true; multisig: DecodedSquadsV4Multisig }
  | { ok: false; code: typeof FIZZL_LIMITS_ERROR_CODES.INVALID_SQUADS_ACCOUNT; reason: string } {
  if (String(ownerProgram ?? '').trim() !== SQUADS_V4_PROGRAM_ID) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_SQUADS_ACCOUNT,
      reason: `Squads v4 Multisig owner "${ownerProgram ?? ''}" does not match ${SQUADS_V4_PROGRAM_ID}.`,
    };
  }
  if (!multisigBytes || multisigBytes.byteLength < 100) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_SQUADS_ACCOUNT,
      reason: `Squads v4 Multisig account too short (${multisigBytes?.byteLength ?? 0} < 100 bytes).`,
    };
  }
  const buf = Buffer.isBuffer(multisigBytes) ? multisigBytes : Buffer.from(multisigBytes);
  const discHex = buf.subarray(0, 8).toString('hex');
  if (discHex !== SQUADS_V4_MULTISIG_DISCRIMINATOR_HEX) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_SQUADS_ACCOUNT,
      reason: `Invalid Squads v4 Multisig discriminator "${discHex}" (expected "${SQUADS_V4_MULTISIG_DISCRIMINATOR_HEX}").`,
    };
  }

  const createKey = encodeSolanaBase58(buf.subarray(8, 40));
  const rawConfigAuth = encodeSolanaBase58(buf.subarray(40, 72));
  const configAuthority = rawConfigAuth === SOLANA_SYSTEM_PROGRAM_ID ? null : rawConfigAuth;
  const threshold = buf.readUInt16LE(72);
  const timeLockSeconds = buf.readUInt32LE(74);
  const transactionIndex = buf.readBigUInt64LE(78);
  const staleTransactionIndex = buf.readBigUInt64LE(86);

  let offset = 94;
  const hasRentCollector = buf.readUInt8(offset);
  offset += 1;
  let rentCollector: string | null = null;
  if (hasRentCollector === 1) {
    if (offset + 32 > buf.byteLength) {
      return { ok: false, code: FIZZL_LIMITS_ERROR_CODES.INVALID_SQUADS_ACCOUNT, reason: 'Truncated rent_collector.' };
    }
    rentCollector = encodeSolanaBase58(buf.subarray(offset, offset + 32));
    offset += 32;
  } else if (hasRentCollector !== 0) {
    return { ok: false, code: FIZZL_LIMITS_ERROR_CODES.INVALID_SQUADS_ACCOUNT, reason: `Invalid rent_collector Option tag ${hasRentCollector}.` };
  }

  if (offset + 5 > buf.byteLength) {
    return { ok: false, code: FIZZL_LIMITS_ERROR_CODES.INVALID_SQUADS_ACCOUNT, reason: 'Truncated bump/members header.' };
  }
  const bump = buf.readUInt8(offset);
  offset += 1;
  const membersCount = buf.readUInt32LE(offset);
  offset += 4;
  if (offset + membersCount * 33 > buf.byteLength) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_SQUADS_ACCOUNT,
      reason: `Truncated members vector (count=${membersCount}).`,
    };
  }
  const memberKeys: string[] = [];
  for (let i = 0; i < membersCount; i += 1) {
    memberKeys.push(encodeSolanaBase58(buf.subarray(offset, offset + 32)));
    offset += 33; // 32-byte pubkey + 1-byte permissions mask
  }

  return {
    ok: true,
    multisig: {
      createKey,
      configAuthority,
      threshold,
      timeLockSeconds,
      transactionIndex,
      staleTransactionIndex,
      rentCollector,
      bump,
      membersCount,
      memberKeys,
    },
  };
}

export function assessFizzlLimitsUpgradeAuthority(input: {
  upgradeable: boolean;
  upgradeAuthority?: string | null;
  programDataAddress?: string;
  upgradeMultisig?: FizzlLimitsUpgradeMultisig | null;
  cluster?: 'devnet' | 'mainnet-beta' | string;
  audited?: boolean;
}): UpgradeAuthorityAssessment {
  const warnings: string[] = [];
  if (input.cluster && input.cluster !== 'mainnet-beta') {
    warnings.push(`Program is on ${input.cluster} (test target only).`);
  }
  if (input.audited === false) {
    warnings.push('Program is marked unaudited; do not use for high-value mainnet funds before audit completion.');
  }
  const base = {
    upgradeAuthority: input.upgradeAuthority ?? null,
    ...(input.programDataAddress ? { programDataAddress: input.programDataAddress } : {}),
    ...(input.upgradeMultisig ? { upgradeMultisig: input.upgradeMultisig } : {}),
  };
  if (!input.upgradeable || input.upgradeAuthority === null) {
    return { posture: 'immutable', ...base, warnings };
  }
  const ms = input.upgradeMultisig;
  if (ms && ms.threshold >= 2 && ms.members >= ms.threshold) {
    if (ms.config_authority !== null) {
      warnings.push('Multisig config_authority is set; verify governance controls.');
    }
    if (ms.time_lock_s > 0) {
      return { posture: 'multisig_timelocked', ...base, warnings };
    }
    warnings.push('Multisig has 0s time lock.');
    return { posture: 'multisig_no_timelock', ...base, warnings };
  }
  warnings.push('Upgrade authority is a single mutable key without multisig/timelock protection.');
  return { posture: 'single_key_upgradeable', ...base, warnings };
}

// ---------------------------------------------------------------------------
// SSRF-Guarded Direct Solana JSON-RPC Readers (Zero Server Trust)
// ---------------------------------------------------------------------------

const PRIVATE_HOST_RE =
  /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|0\.0\.0\.0|metadata\.google\.internal)/i;

export function validateSolanaRpcUrl(
  rawUrl: string,
  allowLoopback = false,
): { ok: true; url: string } | { ok: false; code: typeof FIZZL_LIMITS_ERROR_CODES.UNSAFE_RPC_URL; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, code: FIZZL_LIMITS_ERROR_CODES.UNSAFE_RPC_URL, reason: `Invalid Solana RPC URL "${rawUrl}".` };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (isLoopback) {
    if (allowLoopback && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return { ok: true, url: parsed.toString() };
    }
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.UNSAFE_RPC_URL,
      reason: 'Loopback RPC URL requires allowLoopback=true.',
    };
  }
  if (parsed.protocol !== 'https:' || PRIVATE_HOST_RE.test(host)) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.UNSAFE_RPC_URL,
      reason: `Solana RPC URL "${rawUrl}" must be public HTTPS (SSRF guard).`,
    };
  }
  return { ok: true, url: parsed.toString() };
}

interface SolanaGetAccountInfoResponse {
  result?: {
    value: {
      owner: string;
      data: [string, string];
    } | null;
  };
  error?: { message?: string };
}

async function fetchSolanaAccountInfo(
  rpcUrl: string,
  address: string,
  doFetch: typeof fetch,
): Promise<{ owner: string; bytes: Buffer } | null> {
  const res = await doFetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getAccountInfo',
      params: [address, { encoding: 'base64' }],
    }),
  });
  if (!res.ok) {
    throw new Error(`Solana RPC HTTP ${res.status}`);
  }
  const json = (await res.json()) as SolanaGetAccountInfoResponse;
  if (json.error) {
    throw new Error(`Solana RPC error: ${json.error.message ?? JSON.stringify(json.error)}`);
  }
  const value = json.result?.value;
  if (!value) return null;
  return { owner: value.owner, bytes: Buffer.from(value.data[0], 'base64') };
}

/**
 * Fetches and fail-closed verifies a `fizzl-limits` v1 policy PDA directly from Solana JSON-RPC:
 *  1. Derives canonical `["policy", expectedAsset]` PDA (rejecting any mismatched `policyAddress`).
 *  2. Verifies account owner === `expectedProgram`, size === 291, version === 1,
 *     `policy.asset === expectedAsset`, and `policy.agentKey === expectedAgentKey`.
 *  3. Verifies the SPL mint account is owned by SPL Token or Token-2022 before reading `decimals` @44.
 */
export async function fetchFizzlLimitsPolicyFromRpc(options: {
  rpcUrl: string;
  /** Mandatory: the agent's own Metaplex Core asset pubkey. */
  expectedAsset: string;
  /** Mandatory: the agent's own runtime key pubkey. */
  expectedAgentKey: string;
  expectedProgram: string;
  /** Optional explicit policy address; if supplied, must match canonical `deriveFizzlLimitsPolicyPda(expectedAsset, expectedProgram)`. */
  policyAddress?: string;
  fetchMintDecimals?: boolean;
  allowLoopback?: boolean;
  fetchFn?: typeof fetch;
}): Promise<DecodeFizzlLimitsResult> {
  const urlCheck = validateSolanaRpcUrl(options.rpcUrl, options.allowLoopback ?? false);
  if (!urlCheck.ok) {
    return { ok: false, code: urlCheck.code, reason: urlCheck.reason };
  }
  if (!options.expectedAsset?.trim()) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.ASSET_REQUIRED,
      reason: 'expectedAsset is required to derive and bind the fizzl-limits policy PDA.',
    };
  }
  if (!options.expectedAgentKey?.trim()) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.AGENT_KEY_REQUIRED,
      reason: 'expectedAgentKey is required to bind the fizzl-limits policy to this agent.',
    };
  }

  const derived = deriveFizzlLimitsPolicyPda(options.expectedAsset, options.expectedProgram);
  if (options.policyAddress && options.policyAddress.trim() !== derived.address) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.PDA_MISMATCH,
      reason: `Supplied policyAddress "${options.policyAddress}" does not match derived PDA "${derived.address}" for asset "${options.expectedAsset}".`,
    };
  }

  const doFetch = options.fetchFn ?? fetch;
  const account = await fetchSolanaAccountInfo(urlCheck.url, derived.address, doFetch);
  if (!account) {
    return decodeFizzlLimitsV1Policy({
      data: null,
      ownerProgram: null,
      expectedProgram: options.expectedProgram,
    });
  }

  const decoded = decodeFizzlLimitsV1Policy({
    data: account.bytes,
    ownerProgram: account.owner,
    expectedProgram: options.expectedProgram,
    expectedAsset: options.expectedAsset,
    expectedAgentKey: options.expectedAgentKey,
    policyAddress: derived.address,
  });
  if (!decoded.ok) return decoded;

  if (options.fetchMintDecimals !== false) {
    const mintAccount = await fetchSolanaAccountInfo(urlCheck.url, decoded.policy.mint, doFetch);
    if (!mintAccount) {
      return {
        ok: false,
        code: FIZZL_LIMITS_ERROR_CODES.INVALID_MINT_ACCOUNT,
        reason: `Mint account "${decoded.policy.mint}" not found on chain.`,
      };
    }
    const decRes = parseSplMintDecimals(mintAccount.bytes, mintAccount.owner);
    if (!decRes.ok) return decRes;
    decoded.policy.decimals = decRes.decimals;
  }

  return decoded;
}

/**
 * Reads the `fizzl-limits` program's upgrade authority posture DIRECTLY ON CHAIN
 * (Program -> ProgramData -> optional Squads v4 Vault PDA verification + Multisig account decode)
 * without trusting any off-chain API server.
 */
export async function fetchFizzlLimitsOnChainUpgradePosture(options: {
  rpcUrl: string;
  programId: string;
  /** Optional Squads v4 multisig account address; verified cryptographically against `ProgramData.upgradeAuthority` via vault PDA derivation. */
  squadsMultisigAddress?: string;
  squadsVaultIndex?: number;
  cluster?: 'devnet' | 'mainnet-beta' | string;
  audited?: boolean;
  allowLoopback?: boolean;
  fetchFn?: typeof fetch;
}): Promise<
  | { ok: true; assessment: UpgradeAuthorityAssessment; squadsMultisig?: DecodedSquadsV4Multisig }
  | { ok: false; code: FizzlLimitsErrorCode; reason: string }
> {
  const urlCheck = validateSolanaRpcUrl(options.rpcUrl, options.allowLoopback ?? false);
  if (!urlCheck.ok) {
    return { ok: false, code: urlCheck.code, reason: urlCheck.reason };
  }
  const doFetch = options.fetchFn ?? fetch;

  const progAcc = await fetchSolanaAccountInfo(urlCheck.url, options.programId, doFetch);
  if (!progAcc) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT,
      reason: `Program account "${options.programId}" not found on chain.`,
    };
  }
  const pdAddrRes = parseBpfUpgradeableProgramDataAddress(progAcc.bytes, progAcc.owner);
  if (!pdAddrRes.ok) return pdAddrRes;

  const pdAcc = await fetchSolanaAccountInfo(urlCheck.url, pdAddrRes.programDataAddress, doFetch);
  if (!pdAcc) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_PROGRAM_ACCOUNT,
      reason: `ProgramData account "${pdAddrRes.programDataAddress}" not found on chain.`,
    };
  }
  const pdAuthRes = parseBpfProgramDataUpgradeAuthority(pdAcc.bytes, pdAcc.owner);
  if (!pdAuthRes.ok) return pdAuthRes;

  if (pdAuthRes.upgradeAuthority === null) {
    return {
      ok: true,
      assessment: assessFizzlLimitsUpgradeAuthority({
        upgradeable: false,
        upgradeAuthority: null,
        programDataAddress: pdAddrRes.programDataAddress,
        cluster: options.cluster,
        audited: options.audited,
      }),
    };
  }

  let upgradeMultisig: FizzlLimitsUpgradeMultisig | undefined;
  let decodedSquads: DecodedSquadsV4Multisig | undefined;

  if (options.squadsMultisigAddress) {
    const vaultIndex = options.squadsVaultIndex ?? 0;
    const expectedVault = deriveSquadsV4VaultPda(options.squadsMultisigAddress, vaultIndex);
    if (expectedVault.address !== pdAuthRes.upgradeAuthority) {
      return {
        ok: false,
        code: FIZZL_LIMITS_ERROR_CODES.SQUADS_VAULT_MISMATCH,
        reason: `Squads v4 vault PDA "${expectedVault.address}" for multisig "${options.squadsMultisigAddress}" does not match on-chain ProgramData upgrade_authority "${pdAuthRes.upgradeAuthority}".`,
      };
    }
    const msAcc = await fetchSolanaAccountInfo(urlCheck.url, options.squadsMultisigAddress, doFetch);
    if (!msAcc) {
      return {
        ok: false,
        code: FIZZL_LIMITS_ERROR_CODES.INVALID_SQUADS_ACCOUNT,
        reason: `Squads v4 multisig account "${options.squadsMultisigAddress}" not found on chain.`,
      };
    }
    const parsedMs = parseSquadsV4MultisigAccount(msAcc.bytes, msAcc.owner);
    if (!parsedMs.ok) return parsedMs;
    decodedSquads = parsedMs.multisig;
    upgradeMultisig = {
      kind: 'squads-v4',
      address: options.squadsMultisigAddress,
      vault: expectedVault.address,
      threshold: decodedSquads.threshold,
      members: decodedSquads.membersCount,
      time_lock_s: decodedSquads.timeLockSeconds,
      config_authority: decodedSquads.configAuthority,
    };
  }

  const assessment = assessFizzlLimitsUpgradeAuthority({
    upgradeable: true,
    upgradeAuthority: pdAuthRes.upgradeAuthority,
    programDataAddress: pdAddrRes.programDataAddress,
    upgradeMultisig,
    cluster: options.cluster,
    audited: options.audited,
  });

  return {
    ok: true,
    assessment,
    ...(decodedSquads ? { squadsMultisig: decodedSquads } : {}),
  };
}
