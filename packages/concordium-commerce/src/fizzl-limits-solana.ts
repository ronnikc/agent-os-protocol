// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Dependency `fizzl-limits` v1 & v2 On-Chain Solana Policy PDA Reader,
 * Merkle Seller Allowlist Builder/Verifier, Agent-Bound Spend-Cap Guard,
 * and On-Chain ProgramData / Squads v4 Governance Reader.
 *
 * Reads the frozen 291-byte `fizzl-limits` v1 policy PDA, the 198-byte v2 Merkle-root
 * policy PDA, SPL/Token-2022 Mint decimals, and BPF Upgradeable ProgramData + Squads v4
 * Multisig upgrade posture directly from Solana JSON-RPC — ZERO trust in any off-chain server.
 *
 * Shared prefix (bytes 0..162, little-endian; `programs/fizzl-limits/src/lib.rs`):
 *   - 0..1     : version (u8: 1 = v1 inline sellers, 2 = v2 Merkle seller allowlist)
 *   - 1..2     : bump (u8)
 *   - 2..34    : owner (32-byte Pubkey)
 *   - 34..66   : asset (32-byte Metaplex Core asset Pubkey)
 *   - 66..98   : agent_key (32-byte agent runtime hot key Pubkey)
 *   - 98..130  : mint (32-byte SPL / Token-2022 mint Pubkey; decimals at mint offset 44)
 *   - 130..138 : max_per_payment (u64 LE, raw mint base units)
 *   - 138..146 : max_per_day (u64 LE, raw mint base units)
 *   - 146..154 : day (i64 LE, UTC day = floor(unix_seconds / 86400))
 *   - 154..162 : spent (u64 LE, counts ONLY when `day === todayUtcDay`, else 0)
 *
 * v1 suffix (total 291 bytes):
 *   - 162..163 : seller_count (u8, 1..4)
 *   - 163..291 : sellers (4 x 32-byte seller TOKEN ACCOUNT / ATA Pubkeys of `mint`)
 *
 * v2 suffix (total 198 bytes):
 *   - 162..194 : sellers_root (32-byte domain-separated SHA-256 Merkle root of seller ATAs)
 *   - 194..198 : seller_total (u32 LE, 1..65,536; display only — `pay` trusts the Merkle proof)
 *
 * Fail-closed invariants:
 *   - Missing/closed account -> `FIZZL_LIMITS_POLICY_CLOSED` (closed policy is deleted, never version 0)
 *   - owner != expectedProgram -> `FIZZL_LIMITS_OWNER_MISMATCH`
 *   - derived PDA(["policy", expectedAsset], expectedProgram) != policyAddress -> `FIZZL_LIMITS_PDA_MISMATCH`
 *   - policy.asset != expectedAsset -> `FIZZL_LIMITS_ASSET_MISMATCH`
 *   - policy.agentKey != expectedAgentKey (mandatory!) -> `FIZZL_LIMITS_NOT_AGENT_KEY` / `FIZZL_LIMITS_AGENT_KEY_REQUIRED`
 *   - mint.owner not in {SPL Token, Token-2022} -> `FIZZL_LIMITS_INVALID_MINT_OWNER`
 *   - v1 reader rejects byteLength != 291 or version != 1 (refuses v2 fail-closed)
 *   - v2 reader rejects byteLength != 198, version != 2, zero root, sellerTotal == 0 or > 65,536
 *   - maxPerPayment == 0 || maxPerDay < maxPerPayment -> `FIZZL_LIMITS_INVALID_BOUNDS`
 */

import { createHash } from 'node:crypto';

export const FIZZL_LIMITS_V1_VERSION = 1 as const;
export const FIZZL_LIMITS_V1_POLICY_LEN = 291 as const;
export const FIZZL_LIMITS_MAX_SELLERS = 4 as const;
export const FIZZL_LIMITS_V2_VERSION = 2 as const;
export const FIZZL_LIMITS_V2_POLICY_LEN = 198 as const;
export const FIZZL_LIMITS_V2_MAX_PROOF = 16 as const;
export const FIZZL_LIMITS_V2_MAX_SELLERS = 65_536 as const;
export const FIZZL_LIMITS_PAY_OPCODE = 4 as const;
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
  INVALID_MERKLE_ROOT: 'FIZZL_LIMITS_INVALID_MERKLE_ROOT',
  MERKLE_PROOF_REQUIRED: 'FIZZL_LIMITS_MERKLE_PROOF_REQUIRED',
  MERKLE_PROOF_TOO_LONG: 'FIZZL_LIMITS_MERKLE_PROOF_TOO_LONG',
  INVALID_MERKLE_PROOF: 'FIZZL_LIMITS_INVALID_MERKLE_PROOF',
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
// Policy v2 Domain-Separated Merkle Seller Allowlist (`lib.rs` byte-exact)
// ---------------------------------------------------------------------------

const ZERO_HASH_32 = Buffer.alloc(32);
const HEX_64_RE = /^(?:0x)?([0-9a-fA-F]{64})$/;

function toSolanaPubkey32(pubkey: string | Uint8Array | Buffer): Buffer {
  if (typeof pubkey === 'string') {
    const decoded = decodeSolanaBase58(pubkey);
    if (decoded.byteLength !== 32) {
      throw new Error(`Invalid 32-byte Solana pubkey "${pubkey}" (decoded ${decoded.byteLength} bytes).`);
    }
    return decoded;
  }
  const buf = Buffer.isBuffer(pubkey) ? pubkey : Buffer.from(pubkey);
  if (buf.byteLength !== 32) {
    throw new Error(`Invalid 32-byte Solana pubkey buffer (got ${buf.byteLength} bytes).`);
  }
  return buf;
}

function toHash32(hash: string | Uint8Array | Buffer): Buffer {
  if (typeof hash === 'string') {
    const match = HEX_64_RE.exec(hash.trim());
    if (!match) {
      throw new Error(`Invalid 32-byte hex hash "${hash}".`);
    }
    return Buffer.from(match[1]!, 'hex');
  }
  const buf = Buffer.isBuffer(hash) ? hash : Buffer.from(hash);
  if (buf.byteLength !== 32) {
    throw new Error(`Invalid 32-byte hash buffer (got ${buf.byteLength} bytes).`);
  }
  return buf;
}

/**
 * Merkle leaf of a seller token account: `sha256(0x00 || seller_token_account_32bytes)`.
 * Matches `seller_leaf` in `programs/fizzl-limits/src/lib.rs`.
 */
export function hashFizzlLimitsSellerLeaf(sellerTokenAccount: string | Uint8Array | Buffer): Buffer {
  const pubkey = toSolanaPubkey32(sellerTokenAccount);
  return createHash('sha256').update(Buffer.from([0x00])).update(pubkey).digest();
}

/**
 * Sorted inner Merkle node: `sha256(0x01 || lower || higher)`.
 * Pair is ordered lexicographically (`Buffer.compare(a, b) <= 0`), so proofs require no left/right flags.
 * The `0x00` / `0x01` domain prefixes prevent an inner node from posing as a seller leaf.
 * Matches `merkle_node` in `programs/fizzl-limits/src/lib.rs`.
 */
export function hashFizzlLimitsMerkleNode(
  a: string | Uint8Array | Buffer,
  b: string | Uint8Array | Buffer,
): Buffer {
  const ba = toHash32(a);
  const bb = toHash32(b);
  const [lo, hi] = Buffer.compare(ba, bb) <= 0 ? [ba, bb] : [bb, ba];
  return createHash('sha256').update(Buffer.from([0x01])).update(lo).update(hi).digest();
}

/**
 * Computes the v2 Merkle root of a seller token account list (odd node at a level is carried up unchanged).
 * Empty list returns 32 zero bytes (matches `sellers_root` in `lib.rs`).
 */
export function computeFizzlLimitsSellersRoot(
  sellers: ReadonlyArray<string | Uint8Array | Buffer>,
): Buffer {
  if (sellers.length === 0) return Buffer.alloc(32);
  let level: Buffer[] = sellers.map((seller) => hashFizzlLimitsSellerLeaf(seller));
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) {
        next.push(hashFizzlLimitsMerkleNode(level[i]!, level[i + 1]!));
      } else {
        next.push(level[i]!);
      }
    }
    level = next;
  }
  return level[0]!;
}

/**
 * Builds the Merkle inclusion proof (as lowercase 64-char hex hashes) for `sellers[index]`,
 * in the exact folding order checked on chain by `pay` (`seller_proof` in `lib.rs`).
 */
export function buildFizzlLimitsSellerProof(
  sellers: ReadonlyArray<string | Uint8Array | Buffer>,
  index: number,
): string[] {
  if (sellers.length === 0 || sellers.length > FIZZL_LIMITS_V2_MAX_SELLERS) {
    throw new Error(
      `Invalid seller list length ${sellers.length}; must be in 1..${FIZZL_LIMITS_V2_MAX_SELLERS}.`,
    );
  }
  if (!Number.isInteger(index) || index < 0 || index >= sellers.length) {
    throw new Error(`Seller index ${index} out of range 0..${sellers.length - 1}.`);
  }
  let level: Buffer[] = sellers.map((seller) => hashFizzlLimitsSellerLeaf(seller));
  let i = index;
  const proof: string[] = [];
  while (level.length > 1) {
    const sibling = i ^ 1;
    if (sibling < level.length) {
      proof.push(level[sibling]!.toString('hex'));
    }
    const next: Buffer[] = [];
    for (let j = 0; j < level.length; j += 2) {
      if (j + 1 < level.length) {
        next.push(hashFizzlLimitsMerkleNode(level[j]!, level[j + 1]!));
      } else {
        next.push(level[j]!);
      }
    }
    level = next;
    i = Math.floor(i / 2);
  }
  return proof;
}

/**
 * Verifies a v2 Merkle inclusion proof for `sellerTokenAccount` against `sellersRoot`
 * (matches `on_root` + `proof.len() <= MAX_PROOF` in `lib.rs`). Fails closed on malformed inputs.
 */
export function verifyFizzlLimitsSellerProof(input: {
  sellersRoot: string | Uint8Array | Buffer;
  sellerTokenAccount: string | Uint8Array | Buffer;
  proof: ReadonlyArray<string | Uint8Array | Buffer>;
}): boolean {
  if (!Array.isArray(input.proof) || input.proof.length > FIZZL_LIMITS_V2_MAX_PROOF) {
    return false;
  }
  let rootBuf: Buffer;
  let hash: Buffer;
  const stepBufs: Buffer[] = [];
  try {
    rootBuf = toHash32(input.sellersRoot);
    if (rootBuf.equals(ZERO_HASH_32)) return false;
    hash = hashFizzlLimitsSellerLeaf(input.sellerTokenAccount);
    for (const step of input.proof) {
      stepBufs.push(toHash32(step));
    }
  } catch {
    return false;
  }
  for (const step of stepBufs) {
    hash = hashFizzlLimitsMerkleNode(hash, step);
  }
  return hash.equals(rootBuf);
}

/**
 * Encodes `fizzl-limits` v1 `pay` instruction data: `[4 (pay opcode), amount u64 LE]` (9 bytes).
 */
export function encodeFizzlLimitsV1PayInstructionData(amountRaw: bigint): Buffer {
  if (amountRaw <= 0n || amountRaw > 0xffffffffffffffffn) {
    throw new Error(`Invalid u64 payment amountRaw ${amountRaw}.`);
  }
  const out = Buffer.alloc(9);
  out.writeUInt8(FIZZL_LIMITS_PAY_OPCODE, 0);
  out.writeBigUInt64LE(amountRaw, 1);
  return out;
}

/**
 * Encodes `fizzl-limits` v2 `pay` instruction data:
 * `[4 (pay opcode), amount u64 LE, n u8 (n <= 16), n x 32-byte proof]` (`10 + 32 * n` bytes).
 */
export function encodeFizzlLimitsV2PayInstructionData(
  amountRaw: bigint,
  proof: ReadonlyArray<string | Uint8Array | Buffer>,
): Buffer {
  if (amountRaw <= 0n || amountRaw > 0xffffffffffffffffn) {
    throw new Error(`Invalid u64 payment amountRaw ${amountRaw}.`);
  }
  if (proof.length > FIZZL_LIMITS_V2_MAX_PROOF) {
    throw new Error(`Merkle proof length ${proof.length} exceeds MAX_PROOF (${FIZZL_LIMITS_V2_MAX_PROOF}).`);
  }
  const stepBufs = proof.map((step) => toHash32(step));
  const out = Buffer.alloc(10 + stepBufs.length * 32);
  out.writeUInt8(FIZZL_LIMITS_PAY_OPCODE, 0);
  out.writeBigUInt64LE(amountRaw, 1);
  out.writeUInt8(stepBufs.length, 9);
  for (let i = 0; i < stepBufs.length; i += 1) {
    stepBufs[i]!.copy(out, 10 + i * 32);
  }
  return out;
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

export interface DecodedFizzlLimitsV2Policy {
  version: 2;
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
  /** 32-byte lowercase hex Merkle root of allowed seller SPL token accounts (ATAs of `mint`). */
  sellersRootHex: string;
  /** Display-only count of sellers under `sellersRootHex` (1..65,536; `pay` trusts the Merkle proof, not this counter). */
  sellerTotal: number;
  decimals?: number;
  snapshotSha256: string;
}

export type DecodedFizzlLimitsPolicy = DecodedFizzlLimitsV1Policy | DecodedFizzlLimitsV2Policy;

export type DecodeFizzlLimitsV1Result =
  | { ok: true; policy: DecodedFizzlLimitsV1Policy }
  | { ok: false; code: FizzlLimitsErrorCode; reason: string };

export type DecodeFizzlLimitsV2Result =
  | { ok: true; policy: DecodedFizzlLimitsV2Policy }
  | { ok: false; code: FizzlLimitsErrorCode; reason: string };

export type DecodeFizzlLimitsResult =
  | { ok: true; policy: DecodedFizzlLimitsPolicy }
  | { ok: false; code: FizzlLimitsErrorCode; reason: string };

export interface DecodeFizzlLimitsInput {
  data: Uint8Array | Buffer | null | undefined;
  ownerProgram: string | null | undefined;
  expectedProgram: string;
  expectedAsset?: string;
  expectedAgentKey?: string;
  policyAddress?: string;
  decimals?: number;
}

/**
 * Fail-closed binary decoder for a 291-byte `fizzl-limits` v1 policy PDA.
 * Strictly refuses v2 (198-byte / version 2) accounts.
 * When `expectedAsset` / `expectedAgentKey` / `policyAddress` are provided, binds
 * the decoded policy strictly to that agent and verifies canonical PDA derivation `["policy", asset]`.
 */
export function decodeFizzlLimitsV1Policy(input: DecodeFizzlLimitsInput): DecodeFizzlLimitsV1Result {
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
 * Fail-closed binary decoder for a 198-byte `fizzl-limits` v2 Merkle-root policy PDA.
 * Strictly refuses v1 (291-byte / version 1) accounts, zero Merkle roots, and invalid `seller_total`.
 */
export function decodeFizzlLimitsV2Policy(input: DecodeFizzlLimitsInput): DecodeFizzlLimitsV2Result {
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
  if (buf.byteLength !== FIZZL_LIMITS_V2_POLICY_LEN) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_SIZE,
      reason: `Policy PDA byte length is ${buf.byteLength}; fizzl-limits v2 requires exactly ${FIZZL_LIMITS_V2_POLICY_LEN} bytes.`,
    };
  }

  const version = buf.readUInt8(0);
  if (version !== FIZZL_LIMITS_V2_VERSION) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.UNSUPPORTED_VERSION,
      reason: `Unsupported fizzl-limits policy version ${version}; v2 reader only accepts version 2.`,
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
  const sellersRootBuf = buf.subarray(162, 194);
  const sellerTotal = buf.readUInt32LE(194);

  if (maxPerPayment === 0n || maxPerDay < maxPerPayment) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_BOUNDS,
      reason: `Invalid spend bounds (maxPerPayment=${maxPerPayment}, maxPerDay=${maxPerDay}).`,
    };
  }

  if (sellersRootBuf.equals(ZERO_HASH_32)) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_MERKLE_ROOT,
      reason: 'Policy v2 sellers_root cannot be all-zero.',
    };
  }

  if (sellerTotal < 1 || sellerTotal > FIZZL_LIMITS_V2_MAX_SELLERS) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_SELLER_COUNT,
      reason: `Invalid v2 seller_total=${sellerTotal}; must be in 1..${FIZZL_LIMITS_V2_MAX_SELLERS}.`,
    };
  }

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

  const snapshotSha256 = createHash('sha256').update(buf).digest('hex');
  return {
    ok: true,
    policy: {
      version: 2,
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
      sellersRootHex: sellersRootBuf.toString('hex'),
      sellerTotal,
      ...(input.decimals !== undefined ? { decimals: input.decimals } : {}),
      snapshotSha256,
    },
  };
}

/**
 * Unified fail-closed decoder accepting `fizzl-limits` v1 (291 bytes) and v2 (198 bytes) policy PDAs.
 * Fails closed on any version/length mismatch or disallowed version.
 */
export function decodeFizzlLimitsPolicy(
  input: DecodeFizzlLimitsInput & { allowedVersions?: ReadonlyArray<1 | 2> },
): DecodeFizzlLimitsResult {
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
  if (buf.byteLength === 0) {
    return {
      ok: false,
      code: FIZZL_LIMITS_ERROR_CODES.INVALID_SIZE,
      reason: 'Policy PDA account data is empty.',
    };
  }
  const version = buf.readUInt8(0);
  const allowed = input.allowedVersions ?? [1, 2];
  if (version === FIZZL_LIMITS_V1_VERSION && allowed.includes(1)) {
    return decodeFizzlLimitsV1Policy(input);
  }
  if (version === FIZZL_LIMITS_V2_VERSION && allowed.includes(2)) {
    return decodeFizzlLimitsV2Policy(input);
  }
  return {
    ok: false,
    code: FIZZL_LIMITS_ERROR_CODES.UNSUPPORTED_VERSION,
    reason: `Unsupported or disallowed fizzl-limits policy version ${version} (allowed: [${allowed.join(', ')}]).`,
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
  policy: Pick<DecodedFizzlLimitsPolicy, 'day' | 'spent'>,
  nowUnixSeconds: number,
): bigint {
  const todayUtcDay = getFizzlUtcDay(nowUnixSeconds);
  return policy.day === todayUtcDay ? policy.spent : 0n;
}

export interface EvaluateFizzlLimitsSpendInput {
  policy: DecodedFizzlLimitsPolicy;
  /** Mandatory: the agent's own Metaplex Core asset pubkey (prevents pointing at another agent's looser policy). */
  expectedAsset: string;
  /** Mandatory: the agent's own runtime signing key pubkey. */
  agentKey: string;
  /** Raw token base units of `policy.mint`. */
  amountRaw: bigint;
  /** Seller SPL token account (ATA of `policy.mint`), NOT wallet pubkey. */
  sellerTokenAccount: string;
  /** Required when `policy.version === 2`: Merkle inclusion proof (0..16 x 32-byte hashes, hex or Buffer). */
  sellerMerkleProofHex?: ReadonlyArray<string | Uint8Array | Buffer>;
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
  if (input.policy.version === 1) {
    if (!input.policy.sellers.includes(input.sellerTokenAccount.trim())) {
      return reject(
        FIZZL_LIMITS_ERROR_CODES.SELLER_NOT_ALLOWED,
        `Seller token account (ATA) "${input.sellerTokenAccount}" is not in the on-chain allowlist.`,
      );
    }
  } else {
    if (input.sellerMerkleProofHex === undefined) {
      return reject(
        FIZZL_LIMITS_ERROR_CODES.MERKLE_PROOF_REQUIRED,
        'Policy v2 requires sellerMerkleProofHex (v1-style pay without proof is rejected on chain with 0x4c18).',
      );
    }
    if (input.sellerMerkleProofHex.length > FIZZL_LIMITS_V2_MAX_PROOF) {
      return reject(
        FIZZL_LIMITS_ERROR_CODES.MERKLE_PROOF_TOO_LONG,
        `Merkle proof length ${input.sellerMerkleProofHex.length} exceeds v2 MAX_PROOF (${FIZZL_LIMITS_V2_MAX_PROOF}).`,
      );
    }
    for (const step of input.sellerMerkleProofHex) {
      try {
        toHash32(step);
      } catch {
        return reject(
          FIZZL_LIMITS_ERROR_CODES.INVALID_MERKLE_PROOF,
          'Merkle proof contains a malformed 32-byte hash entry.',
        );
      }
    }
    if (
      !verifyFizzlLimitsSellerProof({
        sellersRoot: input.policy.sellersRootHex,
        sellerTokenAccount: input.sellerTokenAccount.trim(),
        proof: input.sellerMerkleProofHex,
      })
    ) {
      return reject(
        FIZZL_LIMITS_ERROR_CODES.SELLER_NOT_ALLOWED,
        `Seller token account (ATA) "${input.sellerTokenAccount}" failed v2 Merkle proof verification against sellers_root "${input.policy.sellersRootHex}".`,
      );
    }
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
 * Fetches and fail-closed verifies a `fizzl-limits` v1 (291-byte) or v2 (198-byte Merkle-root)
 * policy PDA directly from Solana JSON-RPC:
 *  1. Derives canonical `["policy", expectedAsset]` PDA (rejecting any mismatched `policyAddress`).
 *  2. Verifies account owner === `expectedProgram`, exact v1/v2 size & version,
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
  /** Restrict accepted policy versions (defaults to `[1, 2]`). */
  allowedVersions?: ReadonlyArray<1 | 2>;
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
    return decodeFizzlLimitsPolicy({
      data: null,
      ownerProgram: null,
      expectedProgram: options.expectedProgram,
      allowedVersions: options.allowedVersions,
    });
  }

  const decoded = decodeFizzlLimitsPolicy({
    data: account.bytes,
    ownerProgram: account.owner,
    expectedProgram: options.expectedProgram,
    expectedAsset: options.expectedAsset,
    expectedAgentKey: options.expectedAgentKey,
    policyAddress: derived.address,
    allowedVersions: options.allowedVersions,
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
