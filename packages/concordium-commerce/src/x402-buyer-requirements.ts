// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * x402 `buyer-requirements` & `concordium-buyer-proof` (v1 & v2) Extensions
 * (`@agent-os-protocol/concordium-commerce` — aligned with `x402-foundation/x402#4182`).
 *
 * Implements the agent-client and verifier sides of:
 *  - `buyer-requirements`: top-level `PaymentRequired.extensions["buyer-requirements"]` declaring
 *    required buyer facts (`adult`, `eu-residence`, `eu-nationality`, `id-document-valid`,
 *    `outside-embargo`) once across every entry in `accepts[]`, plus accepted proof types,
 *    bindings (`payer-account`, `origin+payer`, `payer-key`, `request`), verifiers, and issuers.
 *  - `concordium-buyer-proof`: Concordium zero-knowledge proof presentation fulfilling
 *    `buyer-requirements` on Concordium (v1 `payer-account`) AND cross-chain on Base / Solana /
 *    any CAIP-2 network (v2 `origin+payer` and `payer-key` with CIS-8 external key binding).
 *
 * Agent-Side Hardening:
 *  - Strictly validates the 5-fact vocabulary (refuses unknown facts fail-closed).
 *  - Enforces SSRF & same-origin guardrails on `binding: "request"` `challenge.url`.
 *  - Evaluates date-dependent facts (`adult`, `id-document-valid`) strictly in UTC (`YYYYMMDD`).
 *  - Enforces explicit linkability consent before disclosing a linkable `concordium-buyer-proof`
 *    credential ID to an unapproved seller origin (`BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED`).
 */

import { createHash } from 'node:crypto';
import type { ConcordiumZkpAtomicStatement } from './identity-evidence-bridge.js';

export const X402_BUYER_REQUIREMENTS_EXTENSION_KEY = 'buyer-requirements' as const;
export const X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY = 'concordium-buyer-proof' as const;
export const CONCORDIUM_BUYER_PROOF_INFO_TYPE = 'concordium-x402-buyer-proof' as const;

export const BUYER_PROOF_REQUIRED_CODE = 'buyer_proof_required' as const;
export const BUYER_PROOF_INVALID_CODE = 'buyer_proof_invalid' as const;
export const BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE = 'buyer_proof_verifier_unavailable' as const;
export const BUYER_PROOF_CHAIN_VERIFIER_REQUIRED_CODE = 'BUYER_PROOF_CHAIN_VERIFIER_REQUIRED' as const;
export const BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE = 'BUYER_PROOF_CHALLENGE_UNSAFE_URL' as const;
export const BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED_CODE =
  'BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED' as const;

export const X402_BUYER_REQUIREMENT_FACTS = [
  'adult',
  'eu-residence',
  'eu-nationality',
  'id-document-valid',
  'outside-embargo',
] as const;

export type X402BuyerRequirementFact = (typeof X402_BUYER_REQUIREMENT_FACTS)[number];

export const X402_BUYER_PROOF_BINDINGS = [
  'payer-account',
  'origin+payer',
  'payer-key',
  'request',
] as const;

export type X402BuyerProofBinding = (typeof X402_BUYER_PROOF_BINDINGS)[number];

export type X402BuyerProofVerifierRole = 'seller' | 'facilitator';

/** Exact 27 ISO 3166-1 alpha-2 EU member state codes. */
export const EU27_COUNTRY_CODES = [
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES',
  'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU',
  'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
] as const;

const EU27_SET: ReadonlySet<string> = new Set(EU27_COUNTRY_CODES);

/** Minimum required embargo exclusion set per `extension-concordium-buyer-proof.md`. */
export const REQUIRED_EMBARGO_COUNTRY_CODES = ['CU', 'IR', 'KP'] as const;

export const CONCORDIUM_MAINNET_GENESIS_CAIP2 = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' as const;
export const CONCORDIUM_TESTNET_GENESIS_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27' as const;

export interface X402BuyerProofChallengeSpec {
  url?: string;
  value?: string;
  expiresAt?: string;
}

/**
 * Trust-framework-qualified assurance level per `x402-foundation/x402#4767`
 * (e.g. `{ framework: "eidas", level: "substantial" }`).
 */
export interface X402BuyerProofMinimumLevel {
  framework: string;
  level: string;
}

export interface X402AcceptedBuyerProof {
  proof: string;
  version?: number;
  binding: X402BuyerProofBinding;
  verifier: X402BuyerProofVerifierRole;
  networks?: string[];
  issuers?: Record<string, unknown>;
  minimumLevel?: X402BuyerProofMinimumLevel;
  challenge?: X402BuyerProofChallengeSpec;
}

export interface X402BuyerRequirementsInfo {
  facts: X402BuyerRequirementFact[];
  accepted: X402AcceptedBuyerProof[];
}

export interface X402BuyerRequirementsExtensionEnvelope {
  info: X402BuyerRequirementsInfo;
  schema?: Record<string, unknown>;
}

export interface ConcordiumBuyerProofV1Info {
  type: typeof CONCORDIUM_BUYER_PROOF_INFO_TYPE;
  version: 1;
  network: 'mainnet' | 'testnet';
  account: string;
  presentation: {
    presentationContext: string;
    verifiableCredential: unknown[];
    proof?: Record<string, unknown>;
    [key: string]: unknown;
  };
  created?: string;
}

export interface ConcordiumBuyerProofPayerKey {
  namespace: string;
  key_type: string;
  public_key_hex: string;
}

export interface ConcordiumBuyerProofV2Info {
  type: typeof CONCORDIUM_BUYER_PROOF_INFO_TYPE;
  version: 2;
  network: 'mainnet' | 'testnet';
  origin: string;
  payer: {
    network: string;
    address: string;
    key?: ConcordiumBuyerProofPayerKey;
  };
  presentation: {
    presentationContext: string;
    verifiableCredential: unknown[];
    proof?: Record<string, unknown>;
    [key: string]: unknown;
  };
  created?: string;
}

export type ConcordiumBuyerProofInfo = ConcordiumBuyerProofV1Info | ConcordiumBuyerProofV2Info;

export interface X402PaymentRequiredLike {
  x402Version?: number;
  resource?: { url?: string };
  accepts?: Array<{
    scheme: string;
    network: string;
    amount: string;
    asset: string;
    payTo: string;
    maxTimeoutSeconds?: number;
    extra?: Record<string, unknown>;
  }>;
  extensions?: Record<string, unknown>;
}

export interface X402PaymentPayloadLike {
  x402Version?: number;
  accepted?: {
    scheme?: string;
    network: string;
    amount?: string;
    asset?: string;
    payTo?: string;
  };
  payload?: Record<string, unknown>;
  extensions?: Record<string, unknown>;
}

const VALID_FACTS_SET: ReadonlySet<string> = new Set(X402_BUYER_REQUIREMENT_FACTS);
const VALID_BINDINGS_SET: ReadonlySet<string> = new Set(X402_BUYER_PROOF_BINDINGS);

/**
 * Built-in ordered trust-framework assurance level scales (lowest -> highest) used by
 * `evaluateAssuranceMinimumLevel` per `x402-foundation/x402#4767`.
 */
export const DEFAULT_ASSURANCE_FRAMEWORK_SCALES: Readonly<Record<string, readonly string[]>> = {
  eidas: ['low', 'substantial', 'high'],
  'nist-800-63': ['ial1', 'ial2', 'ial3'],
  'iso-29115': ['loa1', 'loa2', 'loa3', 'loa4'],
};

const RFC3339_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

/**
 * Strict RFC 3339 `date-time` validator (non-leap-second profile):
 *  - Requires full date + time + explicit timezone (`Z`/`z` or `±HH:MM`)
 *  - Rejects date-only strings (`2026-12-17`), missing offsets, invalid calendar dates (`2026-02-30`),
 *    and leap-second `:60` timestamps (per RFC 3339 §5.7, ordinary minutes cannot have 60 seconds)
 *  - Accepts fractional seconds and valid `±HH:MM` offsets.
 */
export function isValidRfc3339DateTime(value: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed !== value) return false;
  const m = RFC3339_DATE_TIME_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDays = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  if (day < 1 || day > maxDays) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false;
  if (m[8] !== undefined) {
    const offHour = Number(m[9]);
    const offMin = Number(m[10]);
    if (offHour < 0 || offHour > 23 || offMin < 0 || offMin > 59) return false;
  }
  return true;
}

const KECCAK_RC: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

const KECCAK_ROTC = [
  1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14,
  27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
] as const;

const KECCAK_PILN = [
  10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4,
  15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
] as const;

const MASK64 = 0xffffffffffffffffn;

function rotl64(x: bigint, s: number): bigint {
  const shift = BigInt(s);
  return ((x << shift) | (x >> (64n - shift))) & MASK64;
}

function keccakF1600(st: BigUint64Array): void {
  const bc = new BigUint64Array(5);
  for (let round = 0; round < 24; round++) {
    // Theta
    for (let i = 0; i < 5; i++) {
      bc[i] = st[i]! ^ st[i + 5]! ^ st[i + 10]! ^ st[i + 15]! ^ st[i + 20]!;
    }
    for (let i = 0; i < 5; i++) {
      const t = bc[(i + 4) % 5]! ^ rotl64(bc[(i + 1) % 5]!, 1);
      for (let j = 0; j < 25; j += 5) {
        st[j + i] = (st[j + i]! ^ t) & MASK64;
      }
    }
    // Rho and Pi
    let t = st[1]!;
    for (let i = 0; i < 24; i++) {
      const j = KECCAK_PILN[i]!;
      bc[0] = st[j]!;
      st[j] = rotl64(t, KECCAK_ROTC[i]!);
      t = bc[0]!;
    }
    // Chi
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = st[j + i]!;
      for (let i = 0; i < 5; i++) {
        st[j + i] = (bc[i]! ^ ((~bc[(i + 1) % 5]! & MASK64) & bc[(i + 2) % 5]!)) & MASK64;
      }
    }
    // Iota
    st[0] = (st[0]! ^ KECCAK_RC[round]!) & MASK64;
  }
}

/** Pure-TS Ethereum Keccak-256 (0x01 domain separator, rate = 136 bytes). */
function keccak256(input: Uint8Array): Uint8Array {
  const rate = 136;
  const st = new BigUint64Array(25);
  const block = new Uint8Array(rate);
  let offset = 0;

  while (input.length - offset >= rate) {
    for (let i = 0; i < rate; i += 8) {
      let lane = 0n;
      for (let b = 0; b < 8; b++) {
        lane |= BigInt(input[offset + i + b]!) << BigInt(b * 8);
      }
      st[i >> 3] = (st[i >> 3]! ^ lane) & MASK64;
    }
    keccakF1600(st);
    offset += rate;
  }

  const rem = input.length - offset;
  block.fill(0);
  block.set(input.subarray(offset), 0);
  block[rem] = 0x01; // Keccak-256 domain padding (NOT NIST SHA-3 0x06)
  block[rate - 1] = block[rate - 1]! | 0x80;

  for (let i = 0; i < rate; i += 8) {
    let lane = 0n;
    for (let b = 0; b < 8; b++) {
      lane |= BigInt(block[i + b]!) << BigInt(b * 8);
    }
    st[i >> 3] = (st[i >> 3]! ^ lane) & MASK64;
  }
  keccakF1600(st);

  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 8) {
    const lane = st[i >> 3]!;
    for (let b = 0; b < 8; b++) {
      out[i + b] = Number((lane >> BigInt(b * 8)) & 0xffn);
    }
  }
  return out;
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros++;
  }
  let num = 0n;
  for (const byte of bytes) {
    num = (num << 8n) | BigInt(byte);
  }
  let encoded = '';
  while (num > 0n) {
    const rem = Number(num % 58n);
    num = num / 58n;
    encoded = BASE58_ALPHABET[rem]! + encoded;
  }
  return '1'.repeat(leadingZeros) + encoded;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) {
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Derives the normative on-chain payer address from `payer.key` per `x402-foundation/x402#4767`:
 *  - `eip155`: requires `key_type === "secp256k1-uncompressed"` and exact 65-byte `04` + 64-byte hex
 *    (`130` hex chars). Rejects compressed keys (`02`/`03` or `secp256k1-compressed`) fail-closed.
 *    Returns lowercase `0x` + last 20 bytes of Keccak-256(64-byte pubkey without `04` prefix).
 *  - `solana`: requires `key_type === "ed25519"` and exact 32-byte hex (`64` hex chars).
 *    Returns Base58(32-byte pubkey).
 *  - Any other CAIP-2 namespace or mismatched `key.namespace` fails closed.
 */
export function derivePayerAddressFromBuyerProofKey(
  payerNetwork: string,
  key: ConcordiumBuyerProofPayerKey | undefined,
):
  | { ok: true; namespace: 'eip155' | 'solana'; derivedAddress: string }
  | { ok: false; code: typeof BUYER_PROOF_INVALID_CODE; reason: string } {
  if (!key || typeof key !== 'object') {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: 'payer.key is required for key-to-address derivation.',
    };
  }
  const colonIdx = payerNetwork.indexOf(':');
  if (colonIdx <= 0 || colonIdx === payerNetwork.length - 1) {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `Invalid CAIP-2 payer.network "${payerNetwork}".`,
    };
  }
  const caip2Namespace = payerNetwork.slice(0, colonIdx).trim().toLowerCase();
  const keyNamespace = typeof key.namespace === 'string' ? key.namespace.trim().toLowerCase() : '';
  const keyType = typeof key.key_type === 'string' ? key.key_type.trim() : '';
  const pubHex = typeof key.public_key_hex === 'string' ? key.public_key_hex.trim() : '';

  if (!keyNamespace || keyNamespace !== caip2Namespace) {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `payer.key.namespace "${keyNamespace || 'missing'}" must match CAIP-2 payer.network namespace "${caip2Namespace}".`,
    };
  }

  if (caip2Namespace === 'eip155') {
    if (keyType !== 'secp256k1-uncompressed') {
      return {
        ok: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason: `eip155 payer.key.key_type must be "secp256k1-uncompressed" (got "${keyType || 'missing'}"); compressed keys are rejected.`,
      };
    }
    if (!/^04[0-9a-fA-F]{128}$/.test(pubHex)) {
      return {
        ok: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason:
          'eip155 payer.key.public_key_hex must be an exact 65-byte uncompressed secp256k1 key (130 hex chars starting with "04", without 0x prefix).',
      };
    }
    const pub64 = hexToBytes(pubHex.slice(2));
    const hash = keccak256(pub64);
    const derivedAddress = `0x${bytesToHex(hash.subarray(12))}`;
    return { ok: true, namespace: 'eip155', derivedAddress };
  }

  if (caip2Namespace === 'solana') {
    if (keyType !== 'ed25519') {
      return {
        ok: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason: `solana payer.key.key_type must be "ed25519" (got "${keyType || 'missing'}").`,
      };
    }
    if (!/^[0-9a-fA-F]{64}$/.test(pubHex)) {
      return {
        ok: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason: 'solana payer.key.public_key_hex must be an exact 32-byte Ed25519 key (64 hex chars).',
      };
    }
    const derivedAddress = encodeBase58(hexToBytes(pubHex));
    return { ok: true, namespace: 'solana', derivedAddress };
  }

  return {
    ok: false,
    code: BUYER_PROOF_INVALID_CODE,
    reason: `Unsupported CAIP-2 namespace "${caip2Namespace}" for payer.key address derivation.`,
  };
}

/**
 * Enforces `accepted[].minimumLevel` against the issuer's verified assurance level.
 * Fails closed on unsupported trust frameworks, unmapped issuers (including Concordium IdPs
 * without an explicit framework placement), framework mismatches, and insufficient levels.
 */
export function evaluateAssuranceMinimumLevel(
  required: X402BuyerProofMinimumLevel,
  actual: X402BuyerProofMinimumLevel | null | undefined,
  frameworkScales?: Readonly<Record<string, readonly string[]>>,
): { ok: true } | { ok: false; code: typeof BUYER_PROOF_INVALID_CODE; reason: string } {
  const reqFw = required.framework.trim().toLowerCase();
  const reqLvl = required.level.trim().toLowerCase();
  const mergedScales: Record<string, readonly string[]> = { ...DEFAULT_ASSURANCE_FRAMEWORK_SCALES };
  if (frameworkScales) {
    for (const [k, v] of Object.entries(frameworkScales)) {
      mergedScales[k.trim().toLowerCase()] = v.map((item) => item.trim().toLowerCase());
    }
  }
  const scale = mergedScales[reqFw];
  if (!scale || scale.length === 0) {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `Unsupported minimumLevel trust framework "${required.framework}".`,
    };
  }
  const requiredRank = scale.indexOf(reqLvl);
  if (requiredRank < 0) {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `Unsupported minimumLevel "${required.level}" for trust framework "${required.framework}".`,
    };
  }
  if (!actual || typeof actual.framework !== 'string' || typeof actual.level !== 'string') {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `Verified issuer has no trust-framework assurance mapping satisfying minimumLevel "${required.framework}:${required.level}".`,
    };
  }
  const actualFw = actual.framework.trim().toLowerCase();
  const actualLvl = actual.level.trim().toLowerCase();
  if (actualFw !== reqFw) {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `Verified issuer assurance framework "${actual.framework}" does not match required "${required.framework}".`,
    };
  }
  const actualRank = scale.indexOf(actualLvl);
  if (actualRank < 0 || actualRank < requiredRank) {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `Verified issuer assurance level "${actual.level}" does not satisfy required minimumLevel "${required.framework}:${required.level}".`,
    };
  }
  return { ok: true };
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isPrivateOrMetadataHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === '169.254.169.254' || h === 'metadata.google.internal' || h.startsWith('169.254.')) {
    return true;
  }
  if (h.startsWith('10.') || h.startsWith('192.168.') || h === '0.0.0.0' || h === '::') {
    return true;
  }
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) {
    return true;
  }
  return false;
}

/**
 * Normalizes a Concordium network identifier (`"mainnet"`, `"testnet"`, `"ccd:mainnet"`,
 * `"ccd:testnet"`, or CAIP-2 genesis hash `ccd:9dd9ca4d...` / `ccd:4221332d...`) into the
 * literal `"mainnet"` | `"testnet"` used in `concordium-buyer-proof` challenges.
 */
export function normalizeConcordiumBuyerProofNetwork(
  network: string,
): 'mainnet' | 'testnet' | null {
  const n = String(network || '').trim().toLowerCase();
  if (n === 'mainnet' || n === 'ccd:mainnet' || n === CONCORDIUM_MAINNET_GENESIS_CAIP2) {
    return 'mainnet';
  }
  if (n === 'testnet' || n === 'ccd:testnet' || n === CONCORDIUM_TESTNET_GENESIS_CAIP2) {
    return 'testnet';
  }
  return null;
}

/**
 * Validates a `binding: "request"` `challenge.url` against SSRF and cross-origin exfiltration.
 * Per x402-foundation/x402#4767 (afc2325), `challenge.url` MUST be same-origin with the
 * requested resource URL for BOTH `verifier: "seller"` and `verifier: "facilitator"`
 * (the resource server handles any facilitator challenge on the buyer's behalf).
 * Requires `https://` (unless `allowLoopbackHttp: true` for local dev), compares parsed
 * scheme, hostname, and effective port, and fails closed if `resourceUrl` cannot be established.
 */
export function validateBuyerProofChallengeUrl(
  challengeUrl: string,
  options: {
    verifier: X402BuyerProofVerifierRole;
    resourceUrl?: string;
    /** Accepted for backward API compatibility (used for separate facilitator discovery, NEVER for challenge.url origin). */
    facilitatorUrl?: string;
    allowLoopbackHttp?: boolean;
  },
): { ok: true; url: string } | { ok: false; code: typeof BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(challengeUrl);
  } catch {
    return { ok: false, code: BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE, reason: 'Invalid challenge.url.' };
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return {
      ok: false,
      code: BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE,
      reason: 'challenge.url must not contain credentials or URL fragments.',
    };
  }
  const isLoopback =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(options.allowLoopbackHttp && parsed.protocol === 'http:' && isLoopback)) {
    return {
      ok: false,
      code: BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE,
      reason: 'challenge.url must use https:// (or loopback http:// only when allowLoopbackHttp is enabled).',
    };
  }
  if (!isLoopback && isPrivateOrMetadataHost(parsed.hostname)) {
    return {
      ok: false,
      code: BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE,
      reason: `challenge.url host "${parsed.hostname}" is a blocked private/metadata address (SSRF guard).`,
    };
  }
  if (!options.resourceUrl || !options.resourceUrl.trim()) {
    return {
      ok: false,
      code: BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE,
      reason: 'resourceUrl is required to establish trusted same-origin binding for challenge.url.',
    };
  }
  let resourceParsed: URL;
  try {
    resourceParsed = new URL(options.resourceUrl);
  } catch {
    return { ok: false, code: BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE, reason: 'Invalid resourceUrl for origin check.' };
  }
  const resourceIsLoopback =
    resourceParsed.hostname === 'localhost' ||
    resourceParsed.hostname === '127.0.0.1' ||
    resourceParsed.hostname === '::1';
  if (
    resourceParsed.protocol !== 'https:' &&
    !(options.allowLoopbackHttp && resourceParsed.protocol === 'http:' && resourceIsLoopback)
  ) {
    return {
      ok: false,
      code: BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE,
      reason: 'resourceUrl must use https:// (or loopback http:// only when allowLoopbackHttp is enabled).',
    };
  }
  const effectivePort = (u: URL): string => {
    if (u.port) return u.port;
    return u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '';
  };
  const sameOrigin =
    parsed.protocol.toLowerCase() === resourceParsed.protocol.toLowerCase() &&
    parsed.hostname.toLowerCase() === resourceParsed.hostname.toLowerCase() &&
    effectivePort(parsed) === effectivePort(resourceParsed);
  if (!sameOrigin) {
    return {
      ok: false,
      code: BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE,
      reason: `Request-bound challenge.url origin "${parsed.origin}" must match requested resource origin "${resourceParsed.origin}" for verifier="${options.verifier}".`,
    };
  }
  return { ok: true, url: parsed.href };
}

/**
 * Safely fetches an out-of-band `binding: "request"` challenge from `challenge.url` at the
 * transport boundary. Enforces same-origin binding with `resourceUrl`, rejects ALL HTTP
 * redirects (preventing cross-origin redirect leaks), bounds response size, and validates
 * `{ value, expiresAt }` (strict future RFC 3339 date-time).
 */
export async function fetchBuyerProofRequestChallenge(
  challengeUrl: string,
  options: {
    verifier: X402BuyerProofVerifierRole;
    resourceUrl: string;
    allowLoopbackHttp?: boolean;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    referenceDate?: Date;
    /** Exact selected `PaymentRequirements` offer entry to POST to a request-bound challenge URL (required when multiple offers exist). */
    selectedPaymentRequirements?: Record<string, unknown>;
    /** Optional count of entries in `accepts[]` so multi-offer flows fail closed if `selectedPaymentRequirements` is omitted. */
    availableOffersCount?: number;
  },
): Promise<
  | { ok: true; value: string; expiresAt: string }
  | { ok: false; code: string; reason: string; httpStatus?: number }
> {
  const urlCheck = validateBuyerProofChallengeUrl(challengeUrl, {
    verifier: options.verifier,
    resourceUrl: options.resourceUrl,
    allowLoopbackHttp: options.allowLoopbackHttp,
  });
  if (!urlCheck.ok) {
    return { ok: false, code: urlCheck.code, reason: urlCheck.reason };
  }
  if (
    options.availableOffersCount !== undefined &&
    options.availableOffersCount > 1 &&
    options.selectedPaymentRequirements === undefined
  ) {
    return {
      ok: false,
      code: 'BUYER_PROOF_OFFER_SELECTION_REQUIRED',
      reason: 'Multiple payment offers were presented; pass selectedPaymentRequirements to fetch a request-bound challenge.',
    };
  }
  const hasSelectedOffer = options.selectedPaymentRequirements !== undefined;
  if (
    hasSelectedOffer &&
    (!options.selectedPaymentRequirements ||
      typeof options.selectedPaymentRequirements !== 'object' ||
      Array.isArray(options.selectedPaymentRequirements))
  ) {
    return {
      ok: false,
      code: 'BUYER_PROOF_INVALID_OFFER_SELECTION',
      reason: 'selectedPaymentRequirements must be a non-null PaymentRequirements JSON object.',
    };
  }
  const fetchImpl = options.fetchFn ?? fetch;
  const timeoutMs = Math.max(100, Math.min(30_000, options.timeoutMs ?? 8_000));
  let res: Response;
  try {
    res = await fetchImpl(urlCheck.url, {
      method: hasSelectedOffer ? 'POST' : 'GET',
      redirect: 'manual',
      cache: 'no-store',
      headers: hasSelectedOffer
        ? { accept: 'application/json', 'content-type': 'application/json' }
        : { accept: 'application/json' },
      ...(hasSelectedOffer ? { body: JSON.stringify(options.selectedPaymentRequirements) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      code: BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE,
      reason: `Challenge fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    return {
      ok: false,
      code: BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE,
      reason: `Refusing HTTP ${res.status} redirect on buyer-proof challenge.url.`,
      httpStatus: res.status,
    };
  }
  if (!res.ok) {
    await res.body?.cancel();
    return {
      ok: false,
      code: res.status === 503 ? BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE : BUYER_PROOF_INVALID_CODE,
      reason: `Challenge endpoint returned HTTP ${res.status}.`,
      httpStatus: res.status,
    };
  }
  let rawText = '';
  try {
    const reader = res.body?.getReader();
    if (reader) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > 16_384) {
          await reader.cancel();
          return {
            ok: false,
            code: BUYER_PROOF_INVALID_CODE,
            reason: 'Challenge endpoint response exceeded 16 KiB safety bound.',
            httpStatus: res.status,
          };
        }
        chunks.push(value);
      }
      rawText = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    } else {
      rawText = await res.text();
      if (Buffer.byteLength(rawText, 'utf8') > 16_384) {
        return {
          ok: false,
          code: BUYER_PROOF_INVALID_CODE,
          reason: 'Challenge endpoint response exceeded 16 KiB safety bound.',
          httpStatus: res.status,
        };
      }
    }
  } catch {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: 'Could not read challenge endpoint body.',
      httpStatus: res.status,
    };
  }
  let parsedBody: Record<string, unknown>;
  try {
    const obj = JSON.parse(rawText);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('non-object');
    }
    parsedBody = obj as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: 'Challenge endpoint did not return a JSON object.',
      httpStatus: res.status,
    };
  }
  const value = typeof parsedBody.value === 'string' ? parsedBody.value.trim() : '';
  const expiresAt = typeof parsedBody.expiresAt === 'string' ? parsedBody.expiresAt.trim() : '';
  if (!value || !expiresAt || !isValidRfc3339DateTime(expiresAt)) {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: 'Challenge response must include non-empty value and strict RFC 3339 expiresAt.',
      httpStatus: res.status,
    };
  }
  const refMs = (options.referenceDate ?? new Date()).getTime();
  if (Date.parse(expiresAt) <= refMs) {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: 'Challenge response expiresAt is already expired.',
      httpStatus: res.status,
    };
  }
  return { ok: true, value, expiresAt };
}

export type ParseBuyerRequirementsResult =
  | { present: false; valid: true }
  | {
      present: true;
      valid: true;
      envelope: X402BuyerRequirementsExtensionEnvelope;
      info: X402BuyerRequirementsInfo;
    }
  | {
      present: true;
      valid: false;
      code: string;
      errors: string[];
    };

/**
 * Parses and strictly validates top-level `PaymentRequired.extensions["buyer-requirements"]`.
 * Fails closed on unknown facts, missing/empty `accepted`, invalid bindings, empty `challenge: {}`,
 * or SSRF-unsafe `challenge.url`.
 */
export function parseBuyerRequirementsFrom402(
  paymentRequired: X402PaymentRequiredLike,
  options: { resourceUrl?: string; facilitatorUrl?: string; allowLoopbackHttp?: boolean } = {},
): ParseBuyerRequirementsResult {
  const rawExt = paymentRequired?.extensions?.[X402_BUYER_REQUIREMENTS_EXTENSION_KEY];
  if (rawExt === undefined || rawExt === null) {
    return { present: false, valid: true };
  }
  if (typeof rawExt !== 'object' || Array.isArray(rawExt)) {
    return {
      present: true,
      valid: false,
      code: BUYER_PROOF_INVALID_CODE,
      errors: ['extensions["buyer-requirements"] must be an object.'],
    };
  }
  const extObj = rawExt as Record<string, unknown>;
  const infoRaw = extObj.info;
  if (!infoRaw || typeof infoRaw !== 'object' || Array.isArray(infoRaw)) {
    return {
      present: true,
      valid: false,
      code: BUYER_PROOF_INVALID_CODE,
      errors: ['extensions["buyer-requirements"].info must be an object.'],
    };
  }
  const infoObj = infoRaw as Record<string, unknown>;
  const errors: string[] = [];

  if (!Array.isArray(infoObj.facts) || infoObj.facts.length === 0) {
    errors.push('buyer-requirements.info.facts must be a non-empty array.');
  }
  const facts: X402BuyerRequirementFact[] = [];
  const seenFacts = new Set<string>();
  if (Array.isArray(infoObj.facts)) {
    for (const f of infoObj.facts) {
      if (typeof f !== 'string' || !VALID_FACTS_SET.has(f)) {
        errors.push(`Unsupported buyer-requirements fact: ${String(f)}`);
      } else if (seenFacts.has(f)) {
        errors.push(`Duplicate buyer-requirements fact: ${f}`);
      } else {
        seenFacts.add(f);
        facts.push(f as X402BuyerRequirementFact);
      }
    }
  }

  if (!Array.isArray(infoObj.accepted) || infoObj.accepted.length === 0) {
    errors.push('buyer-requirements.info.accepted must be a non-empty array.');
  }
  const accepted: X402AcceptedBuyerProof[] = [];
  let unsafeChallengeCode: string | null = null;

  if (Array.isArray(infoObj.accepted)) {
    infoObj.accepted.forEach((rawEntry, idx) => {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        errors.push(`accepted[${idx}] must be an object.`);
        return;
      }
      const entry = rawEntry as Record<string, unknown>;
      if (typeof entry.proof !== 'string' || !entry.proof.trim()) {
        errors.push(`accepted[${idx}].proof must be a non-empty string.`);
      }
      if (entry.version !== undefined && (!Number.isInteger(entry.version) || (entry.version as number) < 1)) {
        errors.push(`accepted[${idx}].version must be an integer >= 1.`);
      }
      if (typeof entry.binding !== 'string' || !VALID_BINDINGS_SET.has(entry.binding)) {
        errors.push(`accepted[${idx}].binding invalid: ${String(entry.binding)}`);
      }
      if (entry.verifier !== 'seller' && entry.verifier !== 'facilitator') {
        errors.push(`accepted[${idx}].verifier must be "seller" or "facilitator".`);
      }
      if (entry.networks !== undefined) {
        if (!Array.isArray(entry.networks) || entry.networks.some((n) => typeof n !== 'string' || !n.trim())) {
          errors.push(`accepted[${idx}].networks must be an array of CAIP-2 strings.`);
        }
      }
      let parsedMinimumLevel: X402BuyerProofMinimumLevel | undefined;
      if (entry.minimumLevel !== undefined) {
        if (!entry.minimumLevel || typeof entry.minimumLevel !== 'object' || Array.isArray(entry.minimumLevel)) {
          errors.push(`accepted[${idx}].minimumLevel must be an object with non-empty "framework" and "level" strings.`);
        } else {
          const ml = entry.minimumLevel as Record<string, unknown>;
          const fw = typeof ml.framework === 'string' ? ml.framework.trim() : '';
          const lvl = typeof ml.level === 'string' ? ml.level.trim() : '';
          if (!fw || !lvl) {
            errors.push(`accepted[${idx}].minimumLevel must specify non-empty "framework" and "level" strings.`);
          } else {
            parsedMinimumLevel = { framework: fw, level: lvl };
          }
        }
      }
      if (entry.binding === 'request' || entry.challenge !== undefined) {
        const ch = entry.challenge as Record<string, unknown> | undefined;
        if (!ch || typeof ch !== 'object' || Array.isArray(ch)) {
          errors.push(`accepted[${idx}].challenge is required when binding="request" and must be an object.`);
        } else {
          const hasUrlProp = ch.url !== undefined;
          const hasValueProp = ch.value !== undefined;
          const hasExpiresAtProp = ch.expiresAt !== undefined;
          // Strict XOR per x402-foundation/x402#4767: either `url`, OR `value` together with `expiresAt` — never both and never neither!
          const isUrlMode = hasUrlProp && !hasValueProp && !hasExpiresAtProp;
          const isInlineMode = !hasUrlProp && hasValueProp && hasExpiresAtProp;
          if (!isUrlMode && !isInlineMode) {
            errors.push(
              `accepted[${idx}].challenge must hold either "url", or "value" together with "expiresAt" — never both and never neither.`,
            );
          } else if (isUrlMode) {
            if (typeof ch.url !== 'string' || !ch.url.trim()) {
              errors.push(`accepted[${idx}].challenge.url must be a non-empty https:// URL.`);
            } else {
              const urlCheck = validateBuyerProofChallengeUrl(ch.url, {
                verifier: entry.verifier === 'facilitator' ? 'facilitator' : 'seller',
                resourceUrl: options.resourceUrl ?? paymentRequired.resource?.url,
                facilitatorUrl: options.facilitatorUrl,
                allowLoopbackHttp: options.allowLoopbackHttp,
              });
              if (!urlCheck.ok) {
                unsafeChallengeCode = urlCheck.code;
                errors.push(`accepted[${idx}].challenge.url rejected: ${urlCheck.reason}`);
              }
            }
          } else if (isInlineMode) {
            if (typeof ch.value !== 'string' || !ch.value.trim()) {
              errors.push(`accepted[${idx}].challenge.value must be a non-empty string.`);
            }
            if (typeof ch.expiresAt !== 'string' || !isValidRfc3339DateTime(ch.expiresAt)) {
              errors.push(`accepted[${idx}].challenge.expiresAt must be a valid RFC 3339 date-time string.`);
            }
          }
        }
      }

      accepted.push({
        proof: String(entry.proof || '').trim(),
        ...(typeof entry.version === 'number' ? { version: entry.version } : {}),
        binding: entry.binding as X402BuyerProofBinding,
        verifier: entry.verifier as X402BuyerProofVerifierRole,
        ...(Array.isArray(entry.networks) ? { networks: entry.networks as string[] } : {}),
        ...(entry.issuers && typeof entry.issuers === 'object'
          ? { issuers: entry.issuers as Record<string, unknown> }
          : {}),
        ...(parsedMinimumLevel ? { minimumLevel: parsedMinimumLevel } : {}),
        ...(entry.challenge && typeof entry.challenge === 'object'
          ? { challenge: entry.challenge as X402BuyerProofChallengeSpec }
          : {}),
      });
    });
  }

  if (errors.length > 0) {
    return {
      present: true,
      valid: false,
      code: unsafeChallengeCode ?? BUYER_PROOF_INVALID_CODE,
      errors,
    };
  }

  const info: X402BuyerRequirementsInfo = { facts, accepted };
  const envelope: X402BuyerRequirementsExtensionEnvelope = {
    info,
    ...(extObj.schema && typeof extObj.schema === 'object'
      ? { schema: extObj.schema as Record<string, unknown> }
      : {}),
  };
  return { present: true, valid: true, envelope, info };
}

/**
 * Computes the exact `concordium-buyer-proof` v1 (`payer-account`) challenge:
 * `hex(sha256("concordium-x402-buyer-proof:v1|" + network + "|" + account))`
 */
export function computeConcordiumBuyerProofChallengeV1(
  network: string,
  account: string,
): string {
  const normNet = normalizeConcordiumBuyerProofNetwork(network);
  if (!normNet) {
    throw new Error(`Unsupported Concordium network for buyer-proof v1: "${network}"`);
  }
  const acct = account.trim();
  if (!acct) {
    throw new Error('Concordium account address is required for buyer-proof v1 challenge.');
  }
  return sha256Hex(`concordium-x402-buyer-proof:v1|${normNet}|${acct}`);
}

/**
 * Computes the exact `concordium-buyer-proof` v2 (`origin+payer` / `payer-key`) challenge:
 * `hex(sha256("concordium-x402-buyer-proof:v2|" + network + "|" + origin + "|" + payer.network + "|" + payer.address))`
 *
 * Per spec: `origin` is lowercased; on `eip155` networks `payer.address` is lowercased;
 * on other networks (e.g. Solana) `payer.address` is preserved as given.
 */
export function computeConcordiumBuyerProofChallengeV2(params: {
  network: string;
  origin: string;
  payerNetwork: string;
  payerAddress: string;
}): string {
  const normNet = normalizeConcordiumBuyerProofNetwork(params.network);
  if (!normNet) {
    throw new Error(`Unsupported Concordium network for buyer-proof v2: "${params.network}"`);
  }
  const parsedOrigin = new URL(params.origin).origin.toLowerCase();
  const payerNet = params.payerNetwork.trim();
  const rawAddr = params.payerAddress.trim();
  if (!payerNet || !rawAddr) {
    throw new Error('payerNetwork and payerAddress are required for buyer-proof v2 challenge.');
  }
  const normAddr = payerNet.toLowerCase().startsWith('eip155:') ? rawAddr.toLowerCase() : rawAddr;
  return sha256Hex(
    `concordium-x402-buyer-proof:v2|${normNet}|${parsedOrigin}|${payerNet}|${normAddr}`,
  );
}

const REQUIRED_EMBARGO_SET: ReadonlySet<string> = new Set(REQUIRED_EMBARGO_COUNTRY_CODES);
const ADULT_LOWER_BOUND_YYYYMMDD = '18000101';
const ID_DOC_UPPER_BOUND_YYYYMMDD = '99991231';
const MAX_DATE_WINDOW_DAYS = 31;
const MS_PER_UTC_DAY = 86_400_000;

/** Strictly parses a `YYYYMMDD` UTC calendar date, rejecting impossible dates like `20100229` or `20260230`. */
export function parseStrictYyyymmddUtc(raw: string): Date | null {
  if (typeof raw !== 'string') return null;
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt;
}

function formatUtcYyyymmddDate(date: Date): string {
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}${mm}${dd}`;
}

function utcDayMidnight(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/**
 * Computes the UTC adult cutoff date `C = D - 18 calendar years`, clamping Feb 29 in a leap year
 * to Feb 28 in the non-leap target year so the returned `Date` is always a real calendar date.
 * Note: For Concordium's upper-exclusive `AttributeInRange` `dob` predicate (`19e9bde`), use
 * {@link computeAdultUpperBoundYyyymmddUtc}.
 */
export function computeAdultCutoffDateUtc(referenceDate: Date): Date {
  const year = referenceDate.getUTCFullYear() - 18;
  const month = referenceDate.getUTCMonth();
  const day = referenceDate.getUTCDate();
  const isTargetLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const clampedDay = month === 1 && day === 29 && !isTargetLeap ? 28 : day;
  return new Date(Date.UTC(year, month, clampedDay));
}

/**
 * Computes the exclusive UTC upper comparison string `A(D)` for the `adult` predicate
 * per x402-foundation/x402#4767 (`19e9bde`):
 *  1. Advance UTC calendar day `D` by 1 calendar day (`nextDay = utcDayMidnight(D) + 1 UTC day`).
 *  2. Subtract 18 from `nextDay.getUTCFullYear()` while preserving `nextDay`'s month and day as
 *     8 ASCII digits (`YYYYMMDD`) without re-normalizing through a `Date` object (e.g. `2028-02-28` -> `"20100229"`).
 */
export function computeAdultUpperBoundYyyymmddUtc(referenceDate: Date): string {
  const nextUtcDay = new Date(utcDayMidnight(referenceDate).getTime() + MS_PER_UTC_DAY);
  const yyyy = String(nextUtcDay.getUTCFullYear() - 18).padStart(4, '0');
  const mm = String(nextUtcDay.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(nextUtcDay.getUTCDate()).padStart(2, '0');
  return `${yyyy}${mm}${dd}`;
}

function isValidAdultComparisonBoundYyyymmdd(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !/^\d{8}$/.test(raw)) return false;
  const month = Number(raw.slice(4, 6));
  const day = Number(raw.slice(6, 8));
  if (month < 1 || month > 12 || day < 1) return false;
  // Allow Feb 29 as a comparison string in any year (e.g. A(2028-02-28) = "20100229").
  const maxDayByMonth = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= maxDayByMonth[month];
}

function hasExactCountryCodeSet(set: readonly string[], expected: ReadonlySet<string>): boolean {
  if (!Array.isArray(set) || set.length !== expected.size) return false;
  const seen = new Set<string>();
  for (const entry of set) {
    if (typeof entry !== 'string') return false;
    // Compare raw tokens directly (no trim/uppercase normalization): altering proved tokens
    // can change what a negative membership proof actually establishes.
    if (!expected.has(entry) || seen.has(entry)) return false;
    seen.add(entry);
  }
  return seen.size === expected.size;
}

/**
 * Maps every normative `buyer-requirements` fact into Concordium `AtomicStatementV2`
 * statements evaluated strictly on the **UTC** calendar day of payment (per x402#4767 `19e9bde`).
 */
export function buildConcordiumBuyerProofStatements(
  facts: readonly X402BuyerRequirementFact[],
  referenceDate: Date = new Date(),
): ConcordiumZkpAtomicStatement[] {
  const statements: ConcordiumZkpAtomicStatement[] = [];
  const todayUtc = formatUtcYyyymmddDate(utcDayMidnight(referenceDate));
  const adultUpperUtc = computeAdultUpperBoundYyyymmddUtc(referenceDate);

  for (const fact of facts) {
    switch (fact) {
      case 'adult':
        statements.push({
          type: 'AttributeInRange',
          attributeTag: 'dob',
          lower: ADULT_LOWER_BOUND_YYYYMMDD,
          upper: adultUpperUtc,
        });
        break;
      case 'eu-residence':
        statements.push({
          type: 'AttributeInSet',
          attributeTag: 'countryOfResidence',
          set: [...EU27_COUNTRY_CODES],
        });
        break;
      case 'eu-nationality':
        statements.push({
          type: 'AttributeInSet',
          attributeTag: 'nationality',
          set: [...EU27_COUNTRY_CODES],
        });
        break;
      case 'id-document-valid':
        statements.push({
          type: 'AttributeInRange',
          attributeTag: 'idDocExpiresAt',
          lower: todayUtc,
          upper: ID_DOC_UPPER_BOUND_YYYYMMDD,
        });
        break;
      case 'outside-embargo':
        statements.push(
          {
            type: 'AttributeNotInSet',
            attributeTag: 'nationality',
            set: [...REQUIRED_EMBARGO_COUNTRY_CODES],
          },
          {
            type: 'AttributeNotInSet',
            attributeTag: 'countryOfResidence',
            set: [...REQUIRED_EMBARGO_COUNTRY_CODES],
          },
        );
        break;
    }
  }
  return statements;
}

/**
 * Verifies fail-closed that a set of Concordium ZKP statements establishes every required
 * `buyer-requirements` fact on the UTC day of payment using the EXACT privacy-preserving
 * predicates mandated by x402-foundation/x402#4767 (`19e9bde`):
 *  - `adult`: `dob` in `[18000101, U)` where `A(D - 31d) <= U <= A(D)` (8 ASCII digits)
 *  - `id-document-valid`: `idDocExpiresAt` in `[L, 99991231)` where `L` is a valid calendar date in `[D, D + 31d]`
 *  - `eu-residence` / `eu-nationality`: exact 27-code canonical EU set (raw tokens, order-independent, no duplicates)
 *  - `outside-embargo`: exact `['CU','IR','KP']` (raw tokens) on BOTH `nationality` and `countryOfResidence`
 *  - Rejects any extra/narrower statement piggybacking alongside a valid statement (prevents over-disclosure).
 */
export function verifyConcordiumBuyerProofStatementsCoverFacts(
  statements: readonly ConcordiumZkpAtomicStatement[],
  requiredFacts: readonly X402BuyerRequirementFact[],
  referenceDate: Date = new Date(),
): { ok: true } | { ok: false; missingFacts: X402BuyerRequirementFact[]; extraDisclosingStatements?: number } {
  if (!Array.isArray(statements) || statements.length === 0) {
    return { ok: false, missingFacts: [...requiredFacts] };
  }
  const dayD = utcDayMidnight(referenceDate);
  const dayDMs = dayD.getTime();
  const dayDPlus31Ms = dayDMs + MAX_DATE_WINDOW_DAYS * MS_PER_UTC_DAY;
  const minAdultUpper = computeAdultUpperBoundYyyymmddUtc(new Date(dayDMs - MAX_DATE_WINDOW_DAYS * MS_PER_UTC_DAY));
  const maxAdultUpper = computeAdultUpperBoundYyyymmddUtc(dayD);

  const matchesExactAdult = (s: ConcordiumZkpAtomicStatement): boolean => {
    if (s.type !== 'AttributeInRange' || s.attributeTag !== 'dob') return false;
    if (s.lower !== ADULT_LOWER_BOUND_YYYYMMDD) return false;
    if (!isValidAdultComparisonBoundYyyymmdd(s.upper)) return false;
    return s.upper >= minAdultUpper && s.upper <= maxAdultUpper;
  };
  const matchesExactIdDocValid = (s: ConcordiumZkpAtomicStatement): boolean => {
    if (s.type !== 'AttributeInRange' || s.attributeTag !== 'idDocExpiresAt') return false;
    if (s.upper !== ID_DOC_UPPER_BOUND_YYYYMMDD) return false;
    const lowerDt = parseStrictYyyymmddUtc(s.lower);
    if (!lowerDt) return false;
    const lowerMs = lowerDt.getTime();
    return lowerMs >= dayDMs && lowerMs <= dayDPlus31Ms;
  };
  const matchesExactEuRes = (s: ConcordiumZkpAtomicStatement): boolean =>
    s.type === 'AttributeInSet' && s.attributeTag === 'countryOfResidence' && hasExactCountryCodeSet(s.set, EU27_SET);
  const matchesExactEuNat = (s: ConcordiumZkpAtomicStatement): boolean =>
    s.type === 'AttributeInSet' && s.attributeTag === 'nationality' && hasExactCountryCodeSet(s.set, EU27_SET);
  const matchesExactEmbargoNat = (s: ConcordiumZkpAtomicStatement): boolean =>
    s.type === 'AttributeNotInSet' && s.attributeTag === 'nationality' && hasExactCountryCodeSet(s.set, REQUIRED_EMBARGO_SET);
  const matchesExactEmbargoRes = (s: ConcordiumZkpAtomicStatement): boolean =>
    s.type === 'AttributeNotInSet' && s.attributeTag === 'countryOfResidence' && hasExactCountryCodeSet(s.set, REQUIRED_EMBARGO_SET);

  const requiredSet = new Set(requiredFacts);
  const missingFacts: X402BuyerRequirementFact[] = [];

  for (const fact of requiredFacts) {
    let satisfied = false;
    if (fact === 'adult') {
      satisfied = statements.some(matchesExactAdult);
    } else if (fact === 'eu-residence') {
      satisfied = statements.some(matchesExactEuRes);
    } else if (fact === 'eu-nationality') {
      satisfied = statements.some(matchesExactEuNat);
    } else if (fact === 'id-document-valid') {
      satisfied = statements.some(matchesExactIdDocValid);
    } else if (fact === 'outside-embargo') {
      satisfied = statements.some(matchesExactEmbargoNat) && statements.some(matchesExactEmbargoRes);
    }
    if (!satisfied) missingFacts.push(fact);
  }

  // Anti-over-disclosure privacy check: EVERY statement present in the proof MUST match one of
  // the exact canonical predicates authorized by `requiredFacts` (no narrower duplicate or extra attribute)!
  let extraDisclosingStatements = 0;
  for (const s of statements) {
    const allowed =
      (requiredSet.has('adult') && matchesExactAdult(s)) ||
      (requiredSet.has('id-document-valid') && matchesExactIdDocValid(s)) ||
      (requiredSet.has('eu-residence') && matchesExactEuRes(s)) ||
      (requiredSet.has('eu-nationality') && matchesExactEuNat(s)) ||
      (requiredSet.has('outside-embargo') && (matchesExactEmbargoNat(s) || matchesExactEmbargoRes(s)));
    if (!allowed) extraDisclosingStatements += 1;
  }

  if (missingFacts.length > 0 || extraDisclosingStatements > 0) {
    return {
      ok: false,
      missingFacts,
      ...(extraDisclosingStatements > 0 ? { extraDisclosingStatements } : {}),
    };
  }
  return { ok: true };
}

/**
 * Single Concordium-specific profile compatibility check shared by buyer-side selection and
 * verifier-side candidate matching.
 *
 * Rules per x402-foundation/x402#4767:
 *  - Only numeric versions `1` and `2` are locally supported for `concordium-buyer-proof`.
 *  - `version: 1` is permitted ONLY with `binding: "payer-account"` on a Concordium payment
 *    network matching any declared `issuers.network`.
 *  - `version: 2` is permitted ONLY with `binding: "origin+payer"` or `binding: "payer-key"`.
 *  - When `entry.version` is omitted, any locally supported version compatible with the entry's
 *    binding and `paymentNetwork` is permitted; when `entry.version` is explicit, it must match
 *    the resolved/presented numeric version exactly.
 */
export function resolveConcordiumAcceptedProfile(
  entry: X402AcceptedBuyerProof,
  paymentNetwork: string,
  options: {
    proofVersion?: number;
    proofNetwork?: 'mainnet' | 'testnet';
    hasPayerKey?: boolean;
    issuerIdentityProviderIndex?: number;
    supportedProofVersions?: readonly (1 | 2)[];
    issuerAssurance?: X402BuyerProofMinimumLevel;
  } = {},
): { version: 1 | 2; binding: 'payer-account' | 'origin+payer' | 'payer-key' } | null {
  if (entry.proof !== X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY) return null;
  if (entry.networks && entry.networks.length > 0 && !entry.networks.includes(paymentNetwork)) {
    return null;
  }

  let supportedVersion: 1 | 2;
  let binding: 'payer-account' | 'origin+payer' | 'payer-key';

  if (entry.binding === 'payer-account') {
    const paymentCcdNet = normalizeConcordiumBuyerProofNetwork(paymentNetwork);
    if (!paymentCcdNet) return null;
    if (options.proofNetwork !== undefined && options.proofNetwork !== paymentCcdNet) {
      return null;
    }
    if (typeof entry.issuers?.network === 'string') {
      const reqIssuerNet = normalizeConcordiumBuyerProofNetwork(entry.issuers.network);
      if (reqIssuerNet && reqIssuerNet !== paymentCcdNet) return null;
    }
    supportedVersion = 1;
    binding = 'payer-account';
  } else if (entry.binding === 'origin+payer' || entry.binding === 'payer-key') {
    if (entry.binding === 'payer-key' && options.hasPayerKey === false) {
      return null;
    }
    supportedVersion = 2;
    binding = entry.binding;
  } else {
    return null;
  }

  if (entry.version !== undefined && entry.version !== supportedVersion) {
    return null;
  }
  if (options.proofVersion !== undefined && options.proofVersion !== supportedVersion) {
    return null;
  }
  if (
    options.supportedProofVersions !== undefined &&
    !options.supportedProofVersions.includes(supportedVersion)
  ) {
    return null;
  }
  if (options.proofNetwork !== undefined && typeof entry.issuers?.network === 'string') {
    const reqIssuerNet = normalizeConcordiumBuyerProofNetwork(entry.issuers.network);
    if (reqIssuerNet && reqIssuerNet !== options.proofNetwork) {
      return null;
    }
  }
  if (
    typeof options.issuerIdentityProviderIndex === 'number' &&
    Array.isArray(entry.issuers?.identityProviders) &&
    !entry.issuers.identityProviders.includes(options.issuerIdentityProviderIndex)
  ) {
    return null;
  }
  if (
    options.issuerAssurance !== undefined &&
    entry.minimumLevel &&
    !evaluateAssuranceMinimumLevel(entry.minimumLevel, options.issuerAssurance).ok
  ) {
    return null;
  }

  return { version: supportedVersion, binding };
}

/**
 * Local wallet capability predicate evaluated strictly on the buyer side before
 * selecting an `accepted[]` proof alternative or prompting the wallet. Never serialized.
 */
export type BuyerProofCapabilityPredicate = (entry: X402AcceptedBuyerProof) => boolean;

/**
 * Selects the best matching `accepted` entry for a chosen `accepts` CAIP-2 payment network.
 * Skips unsupported Concordium proof versions or incompatible binding/network/key/issuer/assurance
 * entries while keeping generic parsing/selection forwards-compatible for non-Concordium proof types.
 */
export function selectAcceptedBuyerProof(
  requirements: X402BuyerRequirementsInfo,
  paymentNetwork: string,
  options: {
    preferredProof?: string;
    hasPayerKey?: boolean;
    proofNetwork?: 'mainnet' | 'testnet';
    issuerIdentityProviderIndex?: number;
    supportedProofVersions?: readonly (1 | 2)[];
    issuerAssurance?: X402BuyerProofMinimumLevel;
    canSatisfyBuyerProof?: BuyerProofCapabilityPredicate;
  } = {},
): X402AcceptedBuyerProof | null {
  const preferred = options.preferredProof ?? X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY;
  const matching = requirements.accepted.filter((entry) => {
    if (entry.networks && entry.networks.length > 0 && !entry.networks.includes(paymentNetwork)) {
      return false;
    }
    if (entry.proof === X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY) {
      if (
        resolveConcordiumAcceptedProfile(entry, paymentNetwork, {
          hasPayerKey: options.hasPayerKey,
          proofNetwork: options.proofNetwork,
          issuerIdentityProviderIndex: options.issuerIdentityProviderIndex,
          supportedProofVersions: options.supportedProofVersions,
          issuerAssurance: options.issuerAssurance,
        }) === null
      ) {
        return false;
      }
    }
    if (options.canSatisfyBuyerProof && !options.canSatisfyBuyerProof(entry)) {
      return false;
    }
    return true;
  });
  return matching.find((e) => e.proof === preferred) ?? matching[0] ?? null;
}

export interface ConcordiumBuyerProofProviderRequest {
  acceptedEntry: X402AcceptedBuyerProof;
  facts: X402BuyerRequirementFact[];
  statements: ConcordiumZkpAtomicStatement[];
  challenge: string;
  concordiumNetwork: 'mainnet' | 'testnet';
  paymentNetwork: string;
  payerAddress: string;
  resourceOrigin: string;
  payerKey?: ConcordiumBuyerProofPayerKey;
}

export type ConcordiumBuyerProofProvider = (
  req: ConcordiumBuyerProofProviderRequest,
) => Promise<ConcordiumBuyerProofInfo | null> | ConcordiumBuyerProofInfo | null;

export interface AttachBuyerProofInput {
  paymentRequired: X402PaymentRequiredLike;
  paymentPayload: X402PaymentPayloadLike;
  resourceUrl: string;
  payerAddress: string;
  /** Optional external payer key required when the matched `accepted` entry uses `binding: "payer-key"`. */
  payerKey?: ConcordiumBuyerProofPayerKey;
  /** Optional local wallet capability hint describing the available Concordium credential network. */
  proofNetwork?: 'mainnet' | 'testnet';
  /** Optional local wallet capability hint describing the available Concordium identity provider index. */
  issuerIdentityProviderIndex?: number;
  /** Optional local wallet capability hint listing supported Concordium proof versions (e.g. `[2]` or `[1]`). Never serialized. */
  supportedProofVersions?: readonly (1 | 2)[];
  /** Optional local wallet capability hint describing the credential assurance level. Never serialized. */
  issuerAssurance?: X402BuyerProofMinimumLevel;
  /** Optional local wallet capability predicate evaluated before invoking `proofProvider`. Never serialized. */
  canSatisfyBuyerProof?: BuyerProofCapabilityPredicate;
  /** Callback resolving a cached or wallet-generated `concordium-buyer-proof` presentation. */
  proofProvider: ConcordiumBuyerProofProvider;
  /**
   * Origins pre-approved by the operator for disclosing a linkable `concordium-buyer-proof`
   * credential ID. If the resource origin is not listed and `allowLinkableProofDisclosure` is
   * not `true`, attachment fails closed with `BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED`.
   */
  trustedLinkableOrigins?: readonly string[];
  /** Explicit per-request human consent (e.g. backed by a signed Agent OS `DecisionReceipt`). */
  allowLinkableProofDisclosure?: boolean;
  /** Optional UTC reference date override for deterministic tests. */
  referenceDate?: Date;
  allowLoopbackHttp?: boolean;
}

export type AttachBuyerProofResult =
  | {
      ok: true;
      attached: boolean;
      paymentPayload: X402PaymentPayloadLike;
      matchedEntry?: X402AcceptedBuyerProof;
      challenge?: string;
    }
  | {
      ok: false;
      code: string;
      reason: string;
      missingFacts?: X402BuyerRequirementFact[];
    };

/**
 * Agent-side end-to-end handler: reads `buyer-requirements` from a `402 PaymentRequired`,
 * verifies linkability consent for the seller's origin, computes the normative v1 or v2
 * `concordium-buyer-proof` challenge & `AtomicStatementV2` list, invokes `proofProvider`,
 * validates the returned proof's binding/challenge, echoes `buyer-requirements` verbatim,
 * and attaches `extensions["concordium-buyer-proof"] = { info }` to `paymentPayload`.
 */
export async function attachBuyerProofToPaymentPayload(
  input: AttachBuyerProofInput,
): Promise<AttachBuyerProofResult> {
  const parsed = parseBuyerRequirementsFrom402(input.paymentRequired, {
    resourceUrl: input.resourceUrl,
    allowLoopbackHttp: input.allowLoopbackHttp,
  });
  if (!parsed.present) {
    return { ok: true, attached: false, paymentPayload: input.paymentPayload };
  }
  if (!parsed.valid) {
    return {
      ok: false,
      code: parsed.code,
      reason: parsed.errors.join('; '),
    };
  }

  const paymentNetwork = input.paymentPayload.accepted?.network?.trim() || '';
  if (!paymentNetwork) {
    return {
      ok: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: 'paymentPayload.accepted.network is required to satisfy buyer-requirements.',
    };
  }

  const matched = selectAcceptedBuyerProof(parsed.info, paymentNetwork, {
    preferredProof: X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY,
    hasPayerKey: Boolean(input.payerKey),
    proofNetwork: input.proofNetwork,
    issuerIdentityProviderIndex: input.issuerIdentityProviderIndex,
    supportedProofVersions: input.supportedProofVersions,
    issuerAssurance: input.issuerAssurance,
    canSatisfyBuyerProof: input.canSatisfyBuyerProof,
  });
  const profile = matched
    ? resolveConcordiumAcceptedProfile(matched, paymentNetwork, {
        hasPayerKey: Boolean(input.payerKey),
        proofNetwork: input.proofNetwork,
        issuerIdentityProviderIndex: input.issuerIdentityProviderIndex,
        supportedProofVersions: input.supportedProofVersions,
        issuerAssurance: input.issuerAssurance,
      })
    : null;
  if (!matched || !profile) {
    return {
      ok: false,
      code: BUYER_PROOF_REQUIRED_CODE,
      reason: `No supported concordium-buyer-proof entry matches payment network "${paymentNetwork}".`,
    };
  }

  const resourceOrigin = new URL(input.resourceUrl).origin.toLowerCase();
  const originTrusted = (input.trustedLinkableOrigins ?? []).some((o) => {
    try {
      return new URL(o).origin.toLowerCase() === resourceOrigin;
    } catch {
      return o.trim().toLowerCase() === resourceOrigin;
    }
  });
  if (!originTrusted && !input.allowLinkableProofDisclosure) {
    return {
      ok: false,
      code: BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED_CODE,
      reason: `concordium-buyer-proof discloses a linkable credential ID to "${resourceOrigin}"; obtain operator consent or add origin to trustedLinkableOrigins.`,
    };
  }

  const explicitIssuerNetwork =
    typeof matched.issuers?.network === 'string'
      ? normalizeConcordiumBuyerProofNetwork(matched.issuers.network)
      : null;
  const paymentCcdNetwork = normalizeConcordiumBuyerProofNetwork(paymentNetwork);
  const isV1 = profile.version === 1;
  // Use explicit seller issuer network or v1-required Concordium rail first; when a v2 offer leaves
  // issuers.network open, honor the compatible local wallet hint before defaulting to mainnet.
  const concordiumNetwork = isV1
    ? (explicitIssuerNetwork ?? paymentCcdNetwork ?? 'mainnet')
    : (explicitIssuerNetwork ?? input.proofNetwork ?? paymentCcdNetwork ?? 'mainnet');

  if (matched.binding === 'payer-key' && !input.payerKey) {
    return {
      ok: false,
      code: BUYER_PROOF_REQUIRED_CODE,
      reason: 'binding="payer-key" requires payerKey (public key bound in Concordium CIS-8 registry).',
    };
  }

  const challenge = isV1
    ? computeConcordiumBuyerProofChallengeV1(concordiumNetwork, input.payerAddress)
    : computeConcordiumBuyerProofChallengeV2({
        network: concordiumNetwork,
        origin: resourceOrigin,
        payerNetwork: paymentNetwork,
        payerAddress: input.payerAddress,
      });

  const statements = buildConcordiumBuyerProofStatements(
    parsed.info.facts,
    input.referenceDate ?? new Date(),
  );

  const proofInfo = await input.proofProvider({
    acceptedEntry: matched,
    facts: parsed.info.facts,
    statements,
    challenge,
    concordiumNetwork,
    paymentNetwork,
    payerAddress: input.payerAddress,
    resourceOrigin,
    ...(input.payerKey ? { payerKey: input.payerKey } : {}),
  });

  if (!proofInfo) {
    return {
      ok: false,
      code: BUYER_PROOF_REQUIRED_CODE,
      reason: 'No Concordium buyer proof returned by proofProvider.',
    };
  }

  // Self-verify structural & challenge binding fail-closed before attaching
  const check = validateConcordiumBuyerProofEnvelopeStructure({
    requirements: parsed.info,
    paymentNetwork,
    payerAddress: input.payerAddress,
    resourceOrigin,
    proofInfo,
    extractedStatements: statements,
    referenceDate: input.referenceDate,
  });
  if (!check.structureValid) {
    return {
      ok: false,
      code: check.code,
      reason: check.reason,
      ...(check.missingFacts ? { missingFacts: check.missingFacts } : {}),
    };
  }

  const nextPayload: X402PaymentPayloadLike = {
    ...input.paymentPayload,
    extensions: {
      ...(input.paymentPayload.extensions ?? {}),
      // Echo buyer-requirements verbatim as received per spec
      [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: input.paymentRequired.extensions![
        X402_BUYER_REQUIREMENTS_EXTENSION_KEY
      ],
      [X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY]: {
        info: proofInfo,
      },
    },
  };

  return {
    ok: true,
    attached: true,
    paymentPayload: nextPayload,
    matchedEntry: matched,
    challenge,
  };
}

/**
 * On-chain cryptographic verification result returned by a Concordium node verifier callback.
 * Every boolean check MUST hold for `verifyConcordiumBuyerProofEnvelope` to return `valid: true`.
 */
export interface ConcordiumBuyerProofChainVerificationResult {
  /** Cryptographic ZK presentation verified against Concordium chain global parameters. */
  presentationValid: boolean;
  /** Credential is active (not revoked / expired) on the Concordium chain. */
  credentialActive: boolean;
  /** Credential belongs to `payer` account (v1) or verified CIS-8 external key registration (v2). */
  accountOrCis8Bound: boolean;
  /** Verified Concordium identity provider index extracted from the on-chain credential. */
  credentialIdentityProviderIndex?: number;
  /**
   * Optional verified trust-framework assurance level attested for the credential's issuer
   * (e.g. `{ framework: "eidas", level: "substantial" }`). Required when `accepted[].minimumLevel`
   * is declared; omit for unmapped issuers (including Concordium IdPs without formal placement).
   */
  issuerAssurance?: X402BuyerProofMinimumLevel;
  /**
   * Verified Concordium ZKP atomic statements cryptographically bound inside the verified
   * presentation. Required (either here or via trusted `extractedStatements`) so proof
   * verification covers the actual signed statements and rejects missing/narrower predicates.
   */
  verifiedStatements?: readonly ConcordiumZkpAtomicStatement[];
  /** Optional human-readable refusal reason. */
  reason?: string;
}

export type ConcordiumBuyerProofChainVerifier = (ctx: {
  proofInfo: ConcordiumBuyerProofInfo;
  matchedEntry: X402AcceptedBuyerProof;
  expectedChallenge: string;
  paymentNetwork: string;
  payerAddress: string;
  resourceOrigin: string;
}) => Promise<ConcordiumBuyerProofChainVerificationResult> | ConcordiumBuyerProofChainVerificationResult;

/**
 * Validates ONLY the wire structure, accepted entry matching, issuer network, exact SHA-256
 * challenge recomputation, `payer.key` presence for `payer-key`, and UTC fact statement coverage
 * of a `concordium-buyer-proof` (v1 or v2) envelope.
 *
 * SECURITY NOTICE: Does NOT cryptographically verify the ZK presentation against Concordium chain
 * parameters or check active on-chain credential status. Returns `structureValid` (never `valid`).
 * Sellers and facilitators MUST use `verifyConcordiumBuyerProofEnvelope` with a `chainVerifier`.
 */
export function validateConcordiumBuyerProofEnvelopeStructure(params: {
  requirements: X402BuyerRequirementsInfo;
  paymentNetwork: string;
  payerAddress: string;
  resourceOrigin: string;
  proofInfo: ConcordiumBuyerProofInfo | undefined;
  extractedStatements?: readonly ConcordiumZkpAtomicStatement[];
  issuerIdentityProviderIndex?: number;
  referenceDate?: Date;
}):
  | {
      structureValid: true;
      matchedEntry: X402AcceptedBuyerProof;
      matchingEntries: X402AcceptedBuyerProof[];
      expectedChallenge: string;
    }
  | { structureValid: false; code: string; reason: string; missingFacts?: X402BuyerRequirementFact[] } {
  if (!params.proofInfo) {
    return {
      structureValid: false,
      code: BUYER_PROOF_REQUIRED_CODE,
      reason: 'Missing concordium-buyer-proof extension.',
    };
  }
  const { proofInfo } = params;
  if (proofInfo.type !== CONCORDIUM_BUYER_PROOF_INFO_TYPE) {
    return {
      structureValid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `Unexpected proof info type: ${String((proofInfo as unknown as Record<string, unknown>).type)}`,
    };
  }

  const rawVersion = (proofInfo as unknown as Record<string, unknown>).version;
  if (rawVersion !== 1 && rawVersion !== 2) {
    return {
      structureValid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `Unsupported or missing concordium-buyer-proof version: ${
        rawVersion === undefined ? 'omitted' : JSON.stringify(rawVersion)
      }. Only numeric versions 1 and 2 are supported.`,
    };
  }
  const proofVersion: 1 | 2 = rawVersion;
  const proofNetwork =
    proofInfo.network === 'mainnet' || proofInfo.network === 'testnet' ? proofInfo.network : undefined;
  if (!proofNetwork) {
    return {
      structureValid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `Unsupported or missing concordium-buyer-proof network: ${String((proofInfo as unknown as Record<string, unknown>).network)}`,
    };
  }
  const hasPayerKey =
    proofVersion === 2
      ? Boolean((proofInfo as ConcordiumBuyerProofV2Info).payer?.key)
      : undefined;

  const candidates = params.requirements.accepted.filter(
    (entry) =>
      resolveConcordiumAcceptedProfile(entry, params.paymentNetwork, {
        proofVersion,
        proofNetwork,
        hasPayerKey,
        issuerIdentityProviderIndex: params.issuerIdentityProviderIndex,
      }) !== null,
  );

  if (candidates.length === 0) {
    return {
      structureValid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `No accepted entry permits concordium-buyer-proof v${proofVersion} on ${params.paymentNetwork}.`,
    };
  }

  const matchedEntry = candidates[0];

  // Check issuers.network & optional issuers.identityProviders
  if (matchedEntry.issuers) {
    if (typeof matchedEntry.issuers.network === 'string') {
      const reqNet = normalizeConcordiumBuyerProofNetwork(matchedEntry.issuers.network);
      if (reqNet && reqNet !== proofInfo.network) {
        return {
          structureValid: false,
          code: BUYER_PROOF_INVALID_CODE,
          reason: `Proof network "${proofInfo.network}" does not match required issuer network "${reqNet}".`,
        };
      }
    }
    if (
      Array.isArray(matchedEntry.issuers.identityProviders) &&
      typeof params.issuerIdentityProviderIndex === 'number'
    ) {
      if (!matchedEntry.issuers.identityProviders.includes(params.issuerIdentityProviderIndex)) {
        return {
          structureValid: false,
          code: BUYER_PROOF_INVALID_CODE,
          reason: `Credential identityProvider ${params.issuerIdentityProviderIndex} is not in accepted issuers.identityProviders.`,
        };
      }
    }
  }

  // Recompute normative v1 or v2 challenge and verify binding
  let expectedChallenge: string;
  if (proofVersion === 1) {
    if (matchedEntry.binding !== 'payer-account') {
      return {
        structureValid: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason: `concordium-buyer-proof v1 only supports binding="payer-account", not "${matchedEntry.binding}".`,
      };
    }
    const v1Proof = proofInfo as ConcordiumBuyerProofV1Info;
    const payNetNorm = normalizeConcordiumBuyerProofNetwork(params.paymentNetwork);
    if (!payNetNorm || payNetNorm !== v1Proof.network) {
      return {
        structureValid: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason: 'v1 proof network must match the Concordium payment network.',
      };
    }
    if (v1Proof.account !== params.payerAddress) {
      return {
        structureValid: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason: 'v1 proof account does not match the paying Concordium account.',
      };
    }
    expectedChallenge = computeConcordiumBuyerProofChallengeV1(v1Proof.network, v1Proof.account);
  } else {
    if (matchedEntry.binding !== 'origin+payer' && matchedEntry.binding !== 'payer-key') {
      return {
        structureValid: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason: `concordium-buyer-proof v2 requires binding "origin+payer" or "payer-key", not "${matchedEntry.binding}".`,
      };
    }
    const v2Proof = proofInfo as ConcordiumBuyerProofV2Info;
    const expectedOrigin = new URL(params.resourceOrigin).origin.toLowerCase();
    const proofOrigin = new URL(v2Proof.origin).origin.toLowerCase();
    if (proofOrigin !== expectedOrigin) {
      return {
        structureValid: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason: `v2 proof origin "${proofOrigin}" does not match resource origin "${expectedOrigin}".`,
      };
    }
    const isEip155 = params.paymentNetwork.toLowerCase().startsWith('eip155:');
    const normExpectedPayer = isEip155 ? params.payerAddress.toLowerCase() : params.payerAddress;
    const normProofPayer = isEip155 ? v2Proof.payer.address.toLowerCase() : v2Proof.payer.address;
    if (v2Proof.payer.network !== params.paymentNetwork || normProofPayer !== normExpectedPayer) {
      return {
        structureValid: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason: 'v2 proof payer.network or payer.address does not match the payment.',
      };
    }
    if (matchedEntry.binding === 'payer-key' || v2Proof.payer.key !== undefined) {
      if (!v2Proof.payer.key) {
        return {
          structureValid: false,
          code: BUYER_PROOF_INVALID_CODE,
          reason: 'binding="payer-key" requires payer.key for key derivation and CIS-8 verification.',
        };
      }
      const derived = derivePayerAddressFromBuyerProofKey(params.paymentNetwork, v2Proof.payer.key);
      if (!derived.ok) {
        return {
          structureValid: false,
          code: derived.code,
          reason: derived.reason,
        };
      }
      if (derived.derivedAddress !== normExpectedPayer) {
        return {
          structureValid: false,
          code: BUYER_PROOF_INVALID_CODE,
          reason: `Derived address "${derived.derivedAddress}" from payer.key does not match payer.address "${normExpectedPayer}".`,
        };
      }
    }
    expectedChallenge = computeConcordiumBuyerProofChallengeV2({
      network: v2Proof.network,
      origin: expectedOrigin,
      payerNetwork: params.paymentNetwork,
      payerAddress: normExpectedPayer,
    });
  }

  if (proofInfo.presentation?.presentationContext !== expectedChallenge) {
    return {
      structureValid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: 'presentation.presentationContext does not match the expected SHA-256 challenge.',
    };
  }

  if (
    !Array.isArray(proofInfo.presentation.verifiableCredential) ||
    proofInfo.presentation.verifiableCredential.length !== 1
  ) {
    return {
      structureValid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: 'presentation.verifiableCredential must hold exactly one Concordium account credential.',
    };
  }

  if (params.extractedStatements) {
    const coverage = verifyConcordiumBuyerProofStatementsCoverFacts(
      params.extractedStatements,
      params.requirements.facts,
      params.referenceDate ?? new Date(),
    );
    if (!coverage.ok) {
      const extraNote = coverage.extraDisclosingStatements
        ? ` (${coverage.extraDisclosingStatements} extra/over-disclosing statement(s) rejected)`
        : '';
      return {
        structureValid: false,
        code: BUYER_PROOF_INVALID_CODE,
        reason: `Proof statements do not match exact required facts: [${coverage.missingFacts.join(', ')}]${extraNote}.`,
        missingFacts: coverage.missingFacts,
      };
    }
  }

  return { structureValid: true, matchedEntry, matchingEntries: candidates, expectedChallenge };
}

/**
 * Full fail-closed verifier for `concordium-buyer-proof` (v1 & v2).
 *
 * Performs structural + challenge + UTC fact validation AND strictly requires a
 * `chainVerifier` callback that verifies:
 *  1. Cryptographic ZKP presentation against Concordium chain global parameters,
 *  2. Active (non-revoked/non-expired) on-chain credential status,
 *  3. Credential ownership by `payer` account (v1) or CIS-8 registration (v2), and
 *  4. Credential's verified `identityProviders` index against `accepted.issuers.identityProviders`.
 *
 * Fails closed with `BUYER_PROOF_CHAIN_VERIFIER_REQUIRED` if `chainVerifier` is omitted
 * so structural validation can never be mistaken for cryptographic verification.
 */
export async function verifyConcordiumBuyerProofEnvelope(params: {
  requirements: X402BuyerRequirementsInfo;
  paymentNetwork: string;
  payerAddress: string;
  resourceOrigin: string;
  proofInfo: ConcordiumBuyerProofInfo | undefined;
  extractedStatements?: readonly ConcordiumZkpAtomicStatement[];
  referenceDate?: Date;
  /** Mandatory on-chain Concordium ZKP + active credential + account/CIS-8 + IdP verifier callback. */
  chainVerifier?: ConcordiumBuyerProofChainVerifier;
  /**
   * Optional verifier-side resolver mapping a verified issuer / IdP to its formal trust-framework
   * assurance level (used when `matchedEntry.minimumLevel` is set and `chainRes.issuerAssurance`
   * is not provided). Unmapped issuers fail closed when `minimumLevel` is required.
   */
  resolveIssuerAssurance?: (ctx: {
    matchedEntry: X402AcceptedBuyerProof;
    proofInfo: ConcordiumBuyerProofInfo;
    credentialIdentityProviderIndex?: number;
  }) => X402BuyerProofMinimumLevel | null | undefined;
  /** Optional additional or overridden ordered trust-framework assurance scales. */
  assuranceFrameworkScales?: Readonly<Record<string, readonly string[]>>;
}): Promise<
  | {
      valid: true;
      chainVerified: true;
      matchedEntry: X402AcceptedBuyerProof;
      expectedChallenge: string;
      /**
       * True ONLY when the binding cryptographically proves control of the paying address
       * (`payer-account` or `payer-key`); `false` for `origin+payer`, which is a person
       * vouching for an address rather than proof of address control.
       */
      payerControlProven: boolean;
      verifiedStatements: readonly ConcordiumZkpAtomicStatement[];
      credentialIdentityProviderIndex?: number;
      issuerAssurance?: X402BuyerProofMinimumLevel;
    }
  | { valid: false; code: string; reason: string; missingFacts?: X402BuyerRequirementFact[] }
> {
  const structural = validateConcordiumBuyerProofEnvelopeStructure({
    requirements: params.requirements,
    paymentNetwork: params.paymentNetwork,
    payerAddress: params.payerAddress,
    resourceOrigin: params.resourceOrigin,
    proofInfo: params.proofInfo,
    extractedStatements: params.extractedStatements,
    referenceDate: params.referenceDate,
  });
  if (!structural.structureValid) {
    return {
      valid: false,
      code: structural.code,
      reason: structural.reason,
      ...(structural.missingFacts ? { missingFacts: structural.missingFacts } : {}),
    };
  }

  if (typeof params.chainVerifier !== 'function') {
    return {
      valid: false,
      code: BUYER_PROOF_CHAIN_VERIFIER_REQUIRED_CODE,
      reason:
        'verifyConcordiumBuyerProofEnvelope requires a chainVerifier callback (presentation against Concordium chain, active credential, account/CIS-8 binding, and identityProviders). Use validateConcordiumBuyerProofEnvelopeStructure() for structural-only preflight.',
    };
  }

  let chainRes: ConcordiumBuyerProofChainVerificationResult;
  try {
    chainRes = await params.chainVerifier({
      proofInfo: params.proofInfo!,
      matchedEntry: structural.matchedEntry,
      expectedChallenge: structural.expectedChallenge,
      paymentNetwork: params.paymentNetwork,
      payerAddress: params.payerAddress,
      resourceOrigin: params.resourceOrigin,
    });
  } catch (err) {
    return {
      valid: false,
      code: BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE,
      reason: `Concordium chain verifier failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!chainRes.presentationValid) {
    return {
      valid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: chainRes.reason ?? 'Concordium ZKP presentation cryptographic check failed against chain parameters.',
    };
  }
  if (!chainRes.credentialActive) {
    return {
      valid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: chainRes.reason ?? 'Concordium account credential is revoked or inactive on chain.',
    };
  }
  if (!chainRes.accountOrCis8Bound) {
    return {
      valid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: chainRes.reason ?? 'Concordium credential is not bound to the paying account or CIS-8 registration.',
    };
  }

  // Enforce exact privacy-preserving statement coverage over the ACTUAL verified presentation:
  // prefer statements returned directly by the cryptographic chainVerifier, falling back to
  // trusted caller-supplied `extractedStatements`, and FAIL CLOSED if neither is provided!
  const authoritativeStatements = chainRes.verifiedStatements ?? params.extractedStatements;
  if (!authoritativeStatements || authoritativeStatements.length === 0) {
    return {
      valid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason:
        'Missing verified ZKP statement evidence from the cryptographic presentation; cannot verify required buyer-requirements facts.',
      missingFacts: [...params.requirements.facts],
    };
  }
  const verifiedCoverage = verifyConcordiumBuyerProofStatementsCoverFacts(
    authoritativeStatements,
    params.requirements.facts,
    params.referenceDate ?? new Date(),
  );
  if (!verifiedCoverage.ok) {
    const extraNote = verifiedCoverage.extraDisclosingStatements
      ? ` (${verifiedCoverage.extraDisclosingStatements} extra/narrower disclosing statement(s) rejected)`
      : '';
    return {
      valid: false,
      code: BUYER_PROOF_INVALID_CODE,
      reason: `Verified presentation statements failed exact #4767 predicate check: missing=[${verifiedCoverage.missingFacts.join(', ')}]${extraNote}.`,
      missingFacts: verifiedCoverage.missingFacts,
    };
  }

  // Match the verified issuer & assurance against complete, otherwise equivalent candidates
  // (preserving exact binding, verifier role, and issuer network — never combining fields across
  // entries, retrying failed cryptography, or downgrading payer control).
  const baseEntry = structural.matchedEntry;
  const baseIssuerNet =
    typeof baseEntry.issuers?.network === 'string'
      ? normalizeConcordiumBuyerProofNetwork(baseEntry.issuers.network)
      : null;
  const equivalentCandidates = structural.matchingEntries.filter((cand) => {
    if (cand.binding !== baseEntry.binding) return false;
    if (cand.verifier !== baseEntry.verifier) return false;
    const candIssuerNet =
      typeof cand.issuers?.network === 'string'
        ? normalizeConcordiumBuyerProofNetwork(cand.issuers.network)
        : null;
    if (baseIssuerNet !== null && candIssuerNet !== null && candIssuerNet !== baseIssuerNet) {
      return false;
    }
    return true;
  });

  let selectedEntry: X402AcceptedBuyerProof | null = null;
  let selectedAssurance: X402BuyerProofMinimumLevel | undefined;
  let lastFailure: { code: string; reason: string } | null = null;

  for (const candidate of equivalentCandidates) {
    const requiredIdps = candidate.issuers?.identityProviders;
    if (Array.isArray(requiredIdps) && requiredIdps.length > 0) {
      if (
        typeof chainRes.credentialIdentityProviderIndex !== 'number' ||
        !requiredIdps.includes(chainRes.credentialIdentityProviderIndex)
      ) {
        lastFailure = {
          code: BUYER_PROOF_INVALID_CODE,
          reason: `Verified credential identityProvider (${String(chainRes.credentialIdentityProviderIndex ?? 'missing')}) is not in accepted issuers.identityProviders.`,
        };
        continue;
      }
    }

    const candidateAssurance =
      chainRes.issuerAssurance ??
      params.resolveIssuerAssurance?.({
        matchedEntry: candidate,
        proofInfo: params.proofInfo!,
        credentialIdentityProviderIndex: chainRes.credentialIdentityProviderIndex,
      }) ??
      undefined;

    if (candidate.minimumLevel) {
      const assuranceCheck = evaluateAssuranceMinimumLevel(
        candidate.minimumLevel,
        candidateAssurance,
        params.assuranceFrameworkScales,
      );
      if (!assuranceCheck.ok) {
        lastFailure = {
          code: assuranceCheck.code,
          reason: assuranceCheck.reason,
        };
        continue;
      }
    }

    selectedEntry = candidate;
    selectedAssurance = candidateAssurance;
    break;
  }

  if (!selectedEntry) {
    return {
      valid: false,
      code: lastFailure?.code ?? BUYER_PROOF_INVALID_CODE,
      reason:
        lastFailure?.reason ??
        `Verified credential identityProvider (${String(chainRes.credentialIdentityProviderIndex ?? 'missing')}) does not satisfy any accepted entry.`,
    };
  }

  const payerControlProven =
    selectedEntry.binding === 'payer-account' || selectedEntry.binding === 'payer-key';

  return {
    valid: true,
    chainVerified: true,
    matchedEntry: selectedEntry,
    expectedChallenge: structural.expectedChallenge,
    payerControlProven,
    verifiedStatements: authoritativeStatements,
    ...(typeof chainRes.credentialIdentityProviderIndex === 'number'
      ? { credentialIdentityProviderIndex: chainRes.credentialIdentityProviderIndex }
      : {}),
    ...(selectedAssurance ? { issuerAssurance: selectedAssurance } : {}),
  };
}

/** Parses an HTTP `Retry-After` header (non-negative integer seconds or HTTP-date) into non-negative seconds. */
export function parseHttpRetryAfterSeconds(
  rawHeader: string | null | undefined,
  referenceDate: Date = new Date(),
): number | undefined {
  if (!rawHeader || typeof rawHeader !== 'string') return undefined;
  const trimmed = rawHeader.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? secs : undefined;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return undefined;
  return Math.max(0, Math.ceil((parsedMs - referenceDate.getTime()) / 1000));
}

export type X402BuyerProofHttpClassification =
  | {
      kind: 'buyer_proof_required';
      httpStatus: 402;
      errorReason: typeof BUYER_PROOF_REQUIRED_CODE;
      action: 'attach_proof';
      retryable: false;
      preserveProof: false;
    }
  | {
      kind: 'buyer_proof_invalid';
      httpStatus: 402;
      errorReason: typeof BUYER_PROOF_INVALID_CODE;
      action: 'do_not_resubmit_invalid_proof';
      retryable: false;
      preserveProof: false;
    }
  | {
      kind: 'buyer_proof_verifier_unavailable';
      httpStatus: 503;
      errorReason: typeof BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE;
      action: 'retry_later_preserving_proof';
      retryable: true;
      preserveProof: true;
      retryAfterSeconds?: number;
      retryAfterRaw?: string;
    }
  | {
      kind: 'service_unavailable';
      httpStatus: 503;
      errorReason?: string;
      action: 'retry_service_unavailable';
      retryable: true;
      preserveProof: false;
      retryAfterSeconds?: number;
      retryAfterRaw?: string;
    }
  | {
      kind: 'payment_required';
      httpStatus: 402;
      errorReason?: string;
      action: 'quote_received';
      retryable: false;
      preserveProof: false;
    };

/**
 * Classifies an HTTP 402 or 503 response according to x402-foundation/x402#4767 wire rules:
 *  - 402 `error === "buyer_proof_required"` -> attach an accepted proof
 *  - 402 `error === "buyer_proof_invalid"` -> do NOT blindly resubmit the same invalid proof
 *  - 402 with no proof error -> ordinary initial payment quote
 *  - 503 `{"x402Version":2,"error":"buyer_proof_verifier_unavailable"}` -> retry later (prefer `Retry-After`), preserving still-valid proof
 *  - Generic 503 -> distinct service outage (never inferred as a proof diagnosis from HTTP 503 alone).
 */
export function classifyX402BuyerProofHttpResponse(input: {
  httpStatus: number;
  paymentRequiredError?: string | null;
  responseBodyText?: string | null;
  retryAfterHeader?: string | null;
  referenceDate?: Date;
}): X402BuyerProofHttpClassification | null {
  if (input.httpStatus === 402) {
    const errReason = typeof input.paymentRequiredError === 'string' ? input.paymentRequiredError.trim() : '';
    if (errReason === BUYER_PROOF_REQUIRED_CODE) {
      return {
        kind: 'buyer_proof_required',
        httpStatus: 402,
        errorReason: BUYER_PROOF_REQUIRED_CODE,
        action: 'attach_proof',
        retryable: false,
        preserveProof: false,
      };
    }
    if (errReason === BUYER_PROOF_INVALID_CODE) {
      return {
        kind: 'buyer_proof_invalid',
        httpStatus: 402,
        errorReason: BUYER_PROOF_INVALID_CODE,
        action: 'do_not_resubmit_invalid_proof',
        retryable: false,
        preserveProof: false,
      };
    }
    return {
      kind: 'payment_required',
      httpStatus: 402,
      ...(errReason ? { errorReason: errReason } : {}),
      action: 'quote_received',
      retryable: false,
      preserveProof: false,
    };
  }
  if (input.httpStatus === 503) {
    const retryAfterRaw = typeof input.retryAfterHeader === 'string' && input.retryAfterHeader.trim()
      ? input.retryAfterHeader.trim()
      : undefined;
    const retryAfterSeconds = parseHttpRetryAfterSeconds(retryAfterRaw, input.referenceDate);
    let bodyObj: Record<string, unknown> | null = null;
    if (typeof input.responseBodyText === 'string' && input.responseBodyText.trim()) {
      try {
        const parsed = JSON.parse(input.responseBodyText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          bodyObj = parsed as Record<string, unknown>;
        }
      } catch {
        bodyObj = null;
      }
    }
    const bodyErr = typeof bodyObj?.error === 'string' ? bodyObj.error.trim() : undefined;
    if (bodyObj?.x402Version === 2 && bodyErr === BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE) {
      return {
        kind: 'buyer_proof_verifier_unavailable',
        httpStatus: 503,
        errorReason: BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE,
        action: 'retry_later_preserving_proof',
        retryable: true,
        preserveProof: true,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        ...(retryAfterRaw ? { retryAfterRaw } : {}),
      };
    }
    return {
      kind: 'service_unavailable',
      httpStatus: 503,
      ...(bodyErr ? { errorReason: bodyErr } : {}),
      action: 'retry_service_unavailable',
      retryable: true,
      preserveProof: false,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...(retryAfterRaw ? { retryAfterRaw } : {}),
    };
  }
  return null;
}

/** Builds a normative #4767 HTTP 503 verifier-unavailable response body and headers. */
export function buildX402BuyerProofVerifierUnavailable503(retryAfterSeconds = 30): {
  status: 503;
  headers: Record<string, string>;
  body: { x402Version: 2; error: typeof BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE };
} {
  const secs = Math.max(1, Math.floor(retryAfterSeconds));
  return {
    status: 503,
    headers: {
      'content-type': 'application/json',
      'retry-after': String(secs),
      'cache-control': 'no-store',
    },
    body: {
      x402Version: 2,
      error: BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE,
    },
  };
}
