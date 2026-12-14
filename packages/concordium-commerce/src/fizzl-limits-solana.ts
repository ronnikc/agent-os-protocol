// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Dependency `fizzl-limits` v1 On-Chain Solana Policy PDA Reader & Spend-Cap Guard.
 *
 * Reads the frozen 291-byte `fizzl-limits` v1 policy PDA directly from Solana JSON-RPC
 * (no server trust required) so Agent OS Protocol budgets can treat on-chain owner-signed
 * spending limits as ground truth.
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

export const FIZZL_LIMITS_ERROR_CODES = {
  POLICY_CLOSED: 'FIZZL_LIMITS_POLICY_CLOSED',
  OWNER_MISMATCH: 'FIZZL_LIMITS_OWNER_MISMATCH',
  INVALID_SIZE: 'FIZZL_LIMITS_INVALID_SIZE',
  UNSUPPORTED_VERSION: 'FIZZL_LIMITS_UNSUPPORTED_VERSION',
  INVALID_SELLER_COUNT: 'FIZZL_LIMITS_INVALID_SELLER_COUNT',
  INVALID_BOUNDS: 'FIZZL_LIMITS_INVALID_BOUNDS',
  INVALID_MINT_ACCOUNT: 'FIZZL_LIMITS_INVALID_MINT_ACCOUNT',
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
  snapshotAtUtc: '2026-12-14T04:44:00Z',
  snapshotSha256: 'c619a0f9209b7ef3d1696cffafc81f8b81b7fdd6297520493c5040aca98b5e5c',
  dataBase64:
    'Af4VQrukOTDY3rDwrGndh1/K24QiT8Xk9mlxrAo9Wrh8lonWwPNM2SYAkj0Ax+k6JF+hzvaDFAp4p2KpPKVSvqlAJBeAE70o0Q+1f9shdyS9tvwbi/COj5vnnPQ+qDqmzLriuhXwBrgJPFIv0sO+axdfeUVIhyAkjfIk3kRCLCPzYyBOAAAAAAAAoIYBAAAAAAAAAAAAAAAAAAAAAAAAAAAAApKXE1kBeHcyHGOBE8uZAYNIPCfsk3qBYbW6iaxxRa1ZnicuUC5AM7OA+jXV5iv3QDpMBv6NLEKcMdlQUVFv+vgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  expected: {
    version: 1,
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
// Zero-Dependency Base58 Encoder (Bitcoin / Solana Alphabet)
// ---------------------------------------------------------------------------

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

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

// ---------------------------------------------------------------------------
// Policy Decoding & Mint Decimals Extraction
// ---------------------------------------------------------------------------

export interface DecodedFizzlLimitsV1Policy {
  version: 1;
  bump: number;
  ownerProgram: string;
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
 */
export function decodeFizzlLimitsV1Policy(input: {
  data: Uint8Array | Buffer | null | undefined;
  ownerProgram: string | null | undefined;
  expectedProgram: string;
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
 */
export function parseSplMintDecimals(
  mintAccountBytes: Uint8Array | Buffer | null | undefined,
): { ok: true; decimals: number } | { ok: false; code: typeof FIZZL_LIMITS_ERROR_CODES.INVALID_MINT_ACCOUNT; reason: string } {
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
  return { ok: true, decimals: buf.readUInt8(FIZZL_LIMITS_SPL_MINT_DECIMALS_OFFSET) };
}

// ---------------------------------------------------------------------------
// Ground-Truth Spend Policy Evaluation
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

export function computeEffectiveSpentToday(policy: Pick<DecodedFizzlLimitsV1Policy, 'day' | 'spent'>, nowUnixSeconds: number): bigint {
  const todayUtcDay = getFizzlUtcDay(nowUnixSeconds);
  return policy.day === todayUtcDay ? policy.spent : 0n;
}

export interface EvaluateFizzlLimitsSpendInput {
  policy: DecodedFizzlLimitsV1Policy;
  /** Raw token base units of `policy.mint`. */
  amountRaw: bigint;
  /** Seller SPL token account (ATA of `policy.mint`), NOT wallet pubkey. */
  sellerTokenAccount: string;
  mint?: string;
  agentKey?: string;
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

  if (input.amountRaw <= 0n) {
    return reject(FIZZL_LIMITS_ERROR_CODES.INVALID_AMOUNT, 'Payment amountRaw must be positive.');
  }
  if (input.mint && input.mint.trim() !== input.policy.mint) {
    return reject(
      FIZZL_LIMITS_ERROR_CODES.WRONG_MINT,
      `Mint "${input.mint}" does not match on-chain policy mint "${input.policy.mint}".`,
    );
  }
  if (input.agentKey && input.agentKey.trim() !== input.policy.agentKey) {
    return reject(
      FIZZL_LIMITS_ERROR_CODES.NOT_AGENT_KEY,
      `Agent key "${input.agentKey}" does not match policy agent_key "${input.policy.agentKey}".`,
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
// Upgrade Authority Governance Assessment (Squads v4 / Immutable)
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

export interface UpgradeAuthorityAssessment {
  posture: 'immutable' | 'multisig_timelocked' | 'multisig_no_timelock' | 'single_key_upgradeable';
  warnings: string[];
}

export function assessFizzlLimitsUpgradeAuthority(input: {
  upgradeable: boolean;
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
  if (!input.upgradeable) {
    return { posture: 'immutable', warnings };
  }
  const ms = input.upgradeMultisig;
  if (ms && ms.threshold >= 2 && ms.members >= ms.threshold) {
    if (ms.config_authority !== null) {
      warnings.push('Multisig config_authority is set; verify governance controls.');
    }
    if (ms.time_lock_s > 0) {
      return { posture: 'multisig_timelocked', warnings };
    }
    warnings.push('Multisig has 0s time lock.');
    return { posture: 'multisig_no_timelock', warnings };
  }
  warnings.push('Upgrade authority is a single mutable key without multisig/timelock protection.');
  return { posture: 'single_key_upgradeable', warnings };
}

// ---------------------------------------------------------------------------
// SSRF-Guarded Direct Solana JSON-RPC Reader (Zero Server Trust)
// ---------------------------------------------------------------------------

const PRIVATE_HOST_RE =
  /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|0\.0\.0\.0|metadata\.google\.internal)/i;

export function validateSolanaRpcUrl(rawUrl: string, allowLoopback = false): { ok: true; url: string } | { ok: false; code: typeof FIZZL_LIMITS_ERROR_CODES.UNSAFE_RPC_URL; reason: string } {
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
    return { ok: false, code: FIZZL_LIMITS_ERROR_CODES.UNSAFE_RPC_URL, reason: 'Loopback RPC URL requires allowLoopback=true.' };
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

/**
 * Fetches and fail-closed verifies a `fizzl-limits` v1 policy PDA directly from a Solana JSON-RPC endpoint,
 * optionally resolving SPL/Token-2022 mint `decimals` (offset 44) in a second RPC call.
 */
export async function fetchFizzlLimitsPolicyFromRpc(options: {
  rpcUrl: string;
  policyAddress: string;
  expectedProgram: string;
  fetchMintDecimals?: boolean;
  allowLoopback?: boolean;
  fetchFn?: typeof fetch;
}): Promise<DecodeFizzlLimitsResult> {
  const urlCheck = validateSolanaRpcUrl(options.rpcUrl, options.allowLoopback ?? false);
  if (!urlCheck.ok) {
    return { ok: false, code: urlCheck.code, reason: urlCheck.reason };
  }
  const doFetch = options.fetchFn ?? fetch;

  const getAccount = async (address: string) => {
    const res = await doFetch(urlCheck.url, {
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
    return json.result?.value ?? null;
  };

  const account = await getAccount(options.policyAddress);
  if (!account) {
    return decodeFizzlLimitsV1Policy({
      data: null,
      ownerProgram: null,
      expectedProgram: options.expectedProgram,
    });
  }

  const rawBytes = Buffer.from(account.data[0], 'base64');
  const decoded = decodeFizzlLimitsV1Policy({
    data: rawBytes,
    ownerProgram: account.owner,
    expectedProgram: options.expectedProgram,
  });
  if (!decoded.ok) return decoded;

  if (options.fetchMintDecimals !== false) {
    const mintAccount = await getAccount(decoded.policy.mint);
    if (!mintAccount) {
      return {
        ok: false,
        code: FIZZL_LIMITS_ERROR_CODES.INVALID_MINT_ACCOUNT,
        reason: `Mint account "${decoded.policy.mint}" not found on chain.`,
      };
    }
    const mintBytes = Buffer.from(mintAccount.data[0], 'base64');
    const decRes = parseSplMintDecimals(mintBytes);
    if (!decRes.ok) return decRes;
    decoded.policy.decimals = decRes.decimals;
  }

  return decoded;
}
