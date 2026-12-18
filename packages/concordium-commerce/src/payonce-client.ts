// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * PayOnce VoP HTTP Client & Non-Custodial `payable_registry_v3` Contract Interop
 * (`@agent-os-protocol/concordium-commerce`).
 *
 * Interoperates cleanly with PayOnce's deployed Concordium Payee Book v3 smart contracts
 * (`<10115,0>` Mainnet, `<13172,0>` Testnet — module ref
 * `8641046eb939a5693731b6d79b227a1a4b356d8cf10308baabca0a93a16b3946`) and hosted read-only
 * EU Regulation 2024/886 Verification of Payee (`VoP`) API without Agent OS Protocol writing
 * or deploying any custom smart contracts itself:
 *
 *   1. Read-only VoP preflight (`probePayOnceVop`, `createPayOnceVopProvider`) enforcing
 *      PayOnce's exact `verdict`, `payable`, `verified_name`, `evidence_hash`, and Payee Book
 *      status fail-closed.
 *   2. Byte-exact Concordium Rust `Serial` little-endian parameter encoders for
 *      `payable_registry_v3`: `acknowledge_payee` (101B), `pay_ccd` (40B), `accept_payee` (68B),
 *      `record_payment_tx` (72B), and `void_payable` (8B).
 *   3. Governance-gated, non-custodial unsigned `UpdateContract` builders
 *      (`buildPayOnceAcknowledgePayeeUpdate`, `buildPayOncePayCcdUpdate`) requiring a verified
 *      human `DecisionReceipt` on `CLOSE_MATCH` and failing closed on `NO_MATCH`/`UNVERIFIED`
 *      or `payable === false`.
 *   4. Optional PayOnce sponsored relay helpers (`preparePayOnceSponsoredUpdate`,
 *      `buildPayOnceSenderFirstUpdate`, `submitPayOnceSenderFirstUpdate`) for Testnet `<13172,0>`.
 */

import { AccountAddress } from '@concordium/web-sdk';
import { verifyDecisionReceipt, type DecisionReceipt } from '@agent-os-protocol/protocol-core';
import { validateFacilitatorUrl } from './facilitator-registry.js';
import {
  PAYABLE_ALREADY_PAID_CODE,
  PAYEE_VERIFICATION_FAILED_CODE,
  VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE,
  computeVopCloseMatchTermsDigest,
  type PayOnceIdempotencyLedger,
  type PayeeVerificationProvider,
  type PayeeVerificationRequest,
  type PayeeVerificationResponse,
  type PayeeVerificationVerdict,
} from './payee-verification.js';

export const PAYONCE_API_BASE_URL = 'https://payonce-api-n98a.onrender.com' as const;
export const PAYONCE_CONTRACT_NAME = 'payable_registry_v3' as const;
export const PAYONCE_CONTRACT_MODULE_REF =
  '8641046eb939a5693731b6d79b227a1a4b356d8cf10308baabca0a93a16b3946' as const;

export interface PayOnceDeployedContract {
  readonly network: 'ccd:mainnet' | 'ccd:testnet';
  readonly shortNetwork: 'mainnet' | 'testnet';
  readonly index: bigint;
  readonly subindex: bigint;
  readonly address: string;
  readonly cis8004Registry: string;
  readonly contractName: typeof PAYONCE_CONTRACT_NAME;
  readonly moduleRef: typeof PAYONCE_CONTRACT_MODULE_REF;
}

export const PAYONCE_DEPLOYED_CONTRACTS: Readonly<
  Record<'mainnet' | 'testnet', PayOnceDeployedContract>
> = Object.freeze({
  mainnet: Object.freeze({
    network: 'ccd:mainnet',
    shortNetwork: 'mainnet',
    index: 10115n,
    subindex: 0n,
    address: '<10115,0>',
    cis8004Registry: '<10082,0>',
    contractName: PAYONCE_CONTRACT_NAME,
    moduleRef: PAYONCE_CONTRACT_MODULE_REF,
  }),
  testnet: Object.freeze({
    network: 'ccd:testnet',
    shortNetwork: 'testnet',
    index: 13172n,
    subindex: 0n,
    address: '<13172,0>',
    cis8004Registry: '<12802,0>',
    contractName: PAYONCE_CONTRACT_NAME,
    moduleRef: PAYONCE_CONTRACT_MODULE_REF,
  }),
});

export const PAYONCE_V3_VERDICT_BYTES: Readonly<Record<PayeeVerificationVerdict, number>> =
  Object.freeze({
    MATCH: 0,
    CLOSE_MATCH: 1,
    NO_MATCH: 2,
    UNVERIFIED: 3,
  });

export interface PayOnceRejectMetadata {
  readonly code: number;
  readonly name: string;
  readonly agentOsCode:
    | typeof PAYABLE_ALREADY_PAID_CODE
    | typeof PAYEE_VERIFICATION_FAILED_CODE
    | 'APPROVAL_REQUIRED'
    | 'PAYONCE_CONTRACT_REJECTED';
  readonly summary: string;
}

/**
 * Frozen `payable_registry_v3` reject code table (`-1..-36`) mapped to Agent OS Protocol
 * fail-closed governance error codes.
 */
export const PAYONCE_V3_REJECT_CODES: Readonly<Record<number, PayOnceRejectMetadata>> =
  Object.freeze({
    [-5]: {
      code: -5,
      name: 'WrongStatus',
      agentOsCode: PAYABLE_ALREADY_PAID_CODE,
      summary: 'Payable is already paid or in a non-payable status; second payment refused on chain.',
    },
    [-6]: {
      code: -6,
      name: 'WrongAmount',
      agentOsCode: 'PAYONCE_CONTRACT_REJECTED',
      summary: 'Attached CCD does not match the registered invoice amount.',
    },
    [-7]: {
      code: -7,
      name: 'PastDue',
      agentOsCode: 'PAYONCE_CONTRACT_REJECTED',
      summary: 'Invoice due timestamp has passed.',
    },
    [-8]: {
      code: -8,
      name: 'AgentNotFound',
      agentOsCode: PAYEE_VERIFICATION_FAILED_CODE,
      summary: 'Seller CIS-8004 agent token was not found in the on-chain registry.',
    },
    [-9]: {
      code: -9,
      name: 'AgentRevoked',
      agentOsCode: PAYEE_VERIFICATION_FAILED_CODE,
      summary: 'Seller CIS-8004 agent token is revoked or inactive.',
    },
    [-10]: {
      code: -10,
      name: 'AgentOwnerMismatch',
      agentOsCode: PAYEE_VERIFICATION_FAILED_CODE,
      summary: 'Seller account does not own the CIS-8004 agent token.',
    },
    [-16]: {
      code: -16,
      name: 'NotUnpaid',
      agentOsCode: PAYABLE_ALREADY_PAID_CODE,
      summary: 'Payable is no longer Unpaid.',
    },
    [-19]: {
      code: -19,
      name: 'NotApprovedVendor',
      agentOsCode: 'APPROVAL_REQUIRED',
      summary: 'Buyer strict vendor list does not approve this seller.',
    },
    [-21]: {
      code: -21,
      name: 'NotExpectedPayer',
      agentOsCode: 'PAYONCE_CONTRACT_REJECTED',
      summary: 'Sender does not match the payable expected_payer.',
    },
    [-23]: {
      code: -23,
      name: 'CapExceeded',
      agentOsCode: 'PAYONCE_CONTRACT_REJECTED',
      summary: 'Payment exceeds buyer per-payable or period spend cap.',
    },
    [-25]: {
      code: -25,
      name: 'Voided',
      agentOsCode: 'PAYONCE_CONTRACT_REJECTED',
      summary: 'Payable was voided by the seller.',
    },
    [-28]: {
      code: -28,
      name: 'PayeeNotBound',
      agentOsCode: PAYEE_VERIFICATION_FAILED_CODE,
      summary: 'Payee account is not Bound in the seller Payee Book.',
    },
    [-29]: {
      code: -29,
      name: 'PayeeNotMature',
      agentOsCode: PAYEE_VERIFICATION_FAILED_CODE,
      summary: 'Payee cooling-off hold period has not completed yet.',
    },
    [-30]: {
      code: -30,
      name: 'PayeeNotAcknowledged',
      agentOsCode: 'APPROVAL_REQUIRED',
      summary: 'Buyer must sign acknowledge_payee for this payee version before pay_ccd.',
    },
    [-31]: {
      code: -31,
      name: 'PayeeChanged',
      agentOsCode: PAYEE_VERIFICATION_FAILED_CODE,
      summary: 'Payee record version changed after invoice registration.',
    },
    [-32]: {
      code: -32,
      name: 'PayeeNotProposed',
      agentOsCode: PAYEE_VERIFICATION_FAILED_CODE,
      summary: 'No pending payee proposal exists for this (seller, payee) pair.',
    },
    [-33]: {
      code: -33,
      name: 'AnchorMismatch',
      agentOsCode: PAYEE_VERIFICATION_FAILED_CODE,
      summary: 'proof_anchor does not match the seller proposal.',
    },
    [-34]: {
      code: -34,
      name: 'PayeeVersionMismatch',
      agentOsCode: PAYEE_VERIFICATION_FAILED_CODE,
      summary: 'Supplied payee version does not match the on-chain Payee Book version.',
    },
    [-35]: {
      code: -35,
      name: 'NotPayeeParty',
      agentOsCode: 'PAYONCE_CONTRACT_REJECTED',
      summary: 'Sender is neither seller nor payee for revoke_payee.',
    },
    [-36]: {
      code: -36,
      name: 'VerdictNotPayable',
      agentOsCode: PAYEE_VERIFICATION_FAILED_CODE,
      summary: 'Contract refuses acknowledge_payee for NO_MATCH or UNVERIFIED verdicts.',
    },
  });

export function mapPayOnceRejectCode(code: number): PayOnceRejectMetadata {
  return (
    PAYONCE_V3_REJECT_CODES[code] ?? {
      code,
      name: `RejectCode(${code})`,
      agentOsCode: 'PAYONCE_CONTRACT_REJECTED',
      summary: `payable_registry_v3 rejected the call with code ${code}.`,
    }
  );
}

export function extractPayOnceRejectCode(message: string): number | null {
  const m = /reject(?:ed)?(?: code)?\s*\(?\s*(-?\d+)/i.exec(message);
  return m ? Number(m[1]) : null;
}

function normalizePayOnceVerdict(raw?: unknown): PayeeVerificationVerdict {
  const up = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (up === 'MATCH') return 'MATCH';
  if (up === 'CLOSE_MATCH') return 'CLOSE_MATCH';
  if (up === 'NO_MATCH') return 'NO_MATCH';
  return 'UNVERIFIED';
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function decodeAccount32(address: string, fieldName: string): Uint8Array {
  try {
    const decoded = AccountAddress.fromBase58(address).decodedAddress;
    if (decoded.length !== 32) {
      throw new Error(`expected 32 decoded bytes, got ${decoded.length}`);
    }
    return decoded;
  } catch (err) {
    throw new Error(
      `Invalid Concordium AccountAddress for '${fieldName}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function assertHex32(hex: string, fieldName: string): string {
  const clean = hex.trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(`'${fieldName}' must be a 32-byte (64-char) hex string`);
  }
  return clean;
}

function encodeU32LeHex(value: number, fieldName: string): string {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`'${fieldName}' must be an unsigned 32-bit integer`);
  }
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value, true);
  return toHex(buf);
}

function encodeU64LeHex(value: bigint | number | string, fieldName: string): string {
  let big: bigint;
  try {
    big = typeof value === 'bigint' ? value : BigInt(value);
  } catch {
    throw new Error(`'${fieldName}' must be an unsigned 64-bit integer`);
  }
  if (big < 0n || big > 0xffffffffffffffffn) {
    throw new Error(`'${fieldName}' is out of uint64 range`);
  }
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, big, true);
  return toHex(buf);
}

export interface PayOnceCheckItem {
  id: string;
  ok: boolean;
  detail: string;
}

export interface PayOnceVopProbeResult {
  ok: boolean;
  verdict: PayeeVerificationVerdict;
  payable: boolean;
  verifiedName?: string;
  verifiedCountry?: string;
  nameSource?: string;
  identityKind?: string;
  standin?: boolean;
  reasons: string[];
  checks: PayOnceCheckItem[];
  evidenceHash?: string;
  checkedAt?: string;
  network: 'mainnet' | 'testnet';
  book?: string;
  seller?: string;
  payee: string;
  invoiceName: string;
  bookStatus?: string;
  bookVersion?: number;
  bookMatureAtMs?: number;
  proofAnchor?: string;
  endpointUrl: string;
  error?: string;
}

export interface PayOnceVopProbeInput {
  payee: string;
  name: string;
  seller?: string;
  buyer?: string;
  network?: 'mainnet' | 'testnet' | 'ccd:mainnet' | 'ccd:testnet';
  book?: string;
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function resolveShortNetwork(net?: string): 'mainnet' | 'testnet' {
  return net === 'testnet' || net === 'ccd:testnet' ? 'testnet' : 'mainnet';
}

/**
 * Probes PayOnce's live read-only EU Reg 2024/886 Verification of Payee endpoint
 * (`GET /api/vop/check`), parsing `verdict`, `payable`, `verified_name`, `evidence_hash`,
 * `book`, `bookVersion`, and per-check details.
 */
export async function probePayOnceVop(input: PayOnceVopProbeInput): Promise<PayOnceVopProbeResult> {
  const network = resolveShortNetwork(input.network);
  const rawBase = input.baseUrl ?? PAYONCE_API_BASE_URL;
  const checked = validateFacilitatorUrl(rawBase, { allowLoopback: input.allowLoopback });
  if (!checked.ok) {
    return {
      ok: false,
      verdict: 'UNVERIFIED',
      payable: false,
      reasons: [`Blocked PayOnce API URL: ${checked.error}`],
      checks: [],
      network,
      payee: input.payee,
      invoiceName: input.name,
      endpointUrl: rawBase,
      error: `Blocked PayOnce API URL: ${checked.error}`,
    };
  }

  const u = new URL(`${checked.normalizedUrl}/api/vop/check`);
  u.searchParams.set('network', network);
  u.searchParams.set('payee', input.payee);
  u.searchParams.set('name', input.name);
  if (input.seller) u.searchParams.set('seller', input.seller);
  if (input.buyer) u.searchParams.set('buyer', input.buyer);
  if (input.book) u.searchParams.set('book', input.book);

  const fetchFn = input.fetchImpl ?? fetch;
  const endpointUrl = u.toString();

  try {
    const res = await fetchFn(endpointUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(input.timeoutMs ?? 25_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        verdict: 'UNVERIFIED',
        payable: false,
        reasons: [`PayOnce VoP check returned HTTP ${res.status}`],
        checks: [],
        network,
        payee: input.payee,
        invoiceName: input.name,
        endpointUrl,
        error: `PayOnce VoP check returned HTTP ${res.status}`,
      };
    }

    const body = (await res.json()) as Record<string, unknown>;
    const subject =
      body.subject && typeof body.subject === 'object'
        ? (body.subject as Record<string, unknown>)
        : undefined;
    const subjectBook =
      subject?.book && typeof subject.book === 'object'
        ? (subject.book as Record<string, unknown>)
        : undefined;

    const checks: PayOnceCheckItem[] = Array.isArray(body.checks)
      ? body.checks
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
          .map((c) => ({
            id: String(c.id ?? ''),
            ok: Boolean(c.ok),
            detail: String(c.detail ?? ''),
          }))
      : [];

    const reasons = Array.isArray(body.reasons)
      ? body.reasons.map((r) => String(r))
      : typeof body.reason === 'string'
        ? [body.reason]
        : [];

    const verdict = normalizePayOnceVerdict(body.verdict);
    const payable = body.payable === true;
    const book =
      typeof body.book === 'string'
        ? body.book
        : typeof subject?.contract === 'string'
          ? subject.contract
          : undefined;

    return {
      ok: true,
      verdict,
      payable,
      ...(typeof body.verified_name === 'string' ? { verifiedName: body.verified_name } : {}),
      ...(typeof body.verified_country === 'string'
        ? { verifiedCountry: body.verified_country }
        : {}),
      ...(typeof body.name_source === 'string' ? { nameSource: body.name_source } : {}),
      ...(typeof body.identity_kind === 'string' ? { identityKind: body.identity_kind } : {}),
      ...(typeof body.standin === 'boolean' ? { standin: body.standin } : {}),
      reasons,
      checks,
      ...(typeof body.evidence_hash === 'string' ? { evidenceHash: body.evidence_hash } : {}),
      ...(typeof body.checked_at === 'string' ? { checkedAt: body.checked_at } : {}),
      network,
      ...(book ? { book } : {}),
      ...(typeof subject?.seller === 'string' ? { seller: subject.seller } : {}),
      payee: input.payee,
      invoiceName: input.name,
      ...(typeof subjectBook?.status === 'string' ? { bookStatus: subjectBook.status } : {}),
      ...(typeof subjectBook?.version === 'number' ? { bookVersion: subjectBook.version } : {}),
      ...(typeof subjectBook?.mature_at_ms === 'number'
        ? { bookMatureAtMs: subjectBook.mature_at_ms }
        : {}),
      ...(typeof subject?.proof_anchor === 'string'
        ? { proofAnchor: subject.proof_anchor }
        : typeof subjectBook?.proof_anchor === 'string'
          ? { proofAnchor: subjectBook.proof_anchor }
          : {}),
      endpointUrl,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      verdict: 'UNVERIFIED',
      payable: false,
      reasons: [`PayOnce VoP request failed: ${msg}`],
      checks: [],
      network,
      payee: input.payee,
      invoiceName: input.name,
      endpointUrl,
      error: msg,
    };
  }
}

export interface PayOnceVopConfigResult {
  ok: boolean;
  contractAddress?: string;
  contractName?: string;
  moduleRef?: string;
  cis8004?: string;
  coolingOffSecs?: number;
  reservationSecs?: number;
  verdicts: string[];
  endpointUrl: string;
  error?: string;
}

/**
 * Probes PayOnce's live `/api/vop/config` metadata endpoint.
 */
export async function probePayOnceConfig(options?: {
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<PayOnceVopConfigResult> {
  const rawBase = options?.baseUrl ?? PAYONCE_API_BASE_URL;
  const checked = validateFacilitatorUrl(rawBase, { allowLoopback: options?.allowLoopback });
  if (!checked.ok) {
    return {
      ok: false,
      verdicts: [],
      endpointUrl: rawBase,
      error: `Blocked PayOnce API URL: ${checked.error}`,
    };
  }
  const endpointUrl = `${checked.normalizedUrl}/api/vop/config`;
  const fetchFn = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(endpointUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(options?.timeoutMs ?? 25_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        verdicts: [],
        endpointUrl,
        error: `PayOnce /api/vop/config returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const contract =
      body.contract && typeof body.contract === 'object'
        ? (body.contract as Record<string, unknown>)
        : undefined;
    const cfg =
      contract?.config && typeof contract.config === 'object'
        ? (contract.config as Record<string, unknown>)
        : undefined;
    return {
      ok: true,
      ...(typeof contract?.address === 'string' ? { contractAddress: contract.address } : {}),
      ...(typeof contract?.name === 'string' ? { contractName: contract.name } : {}),
      ...(typeof contract?.module_ref === 'string' ? { moduleRef: contract.module_ref } : {}),
      ...(typeof cfg?.cis8004 === 'string' ? { cis8004: cfg.cis8004 } : {}),
      ...(typeof cfg?.cooling_off_secs === 'number'
        ? { coolingOffSecs: cfg.cooling_off_secs }
        : {}),
      ...(typeof cfg?.reservation_secs === 'number'
        ? { reservationSecs: cfg.reservation_secs }
        : {}),
      verdicts: Array.isArray(body.verdicts) ? body.verdicts.map((v) => String(v)) : [],
      endpointUrl,
    };
  } catch (err) {
    return {
      ok: false,
      verdicts: [],
      endpointUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface PayOnceMainnetBookResult {
  ok: boolean;
  contract?: string;
  contractName?: string;
  moduleRef?: string;
  registry?: string;
  agentToken?: number;
  seller?: string;
  payee?: string;
  proofAnchor?: string;
  payeeVersion?: number;
  latestPayableId?: number;
  latestPayableAmountMicroCcd?: string;
  endpointUrl: string;
  error?: string;
}

/**
 * Probes PayOnce's live Mainnet Payee Book snapshot (`GET /api/mainnet/book`, `<10115,0>`).
 */
export async function probePayOnceMainnetBook(options?: {
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<PayOnceMainnetBookResult> {
  const rawBase = options?.baseUrl ?? PAYONCE_API_BASE_URL;
  const checked = validateFacilitatorUrl(rawBase, { allowLoopback: options?.allowLoopback });
  if (!checked.ok) {
    return { ok: false, endpointUrl: rawBase, error: `Blocked PayOnce API URL: ${checked.error}` };
  }
  const endpointUrl = `${checked.normalizedUrl}/api/mainnet/book`;
  const fetchFn = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(endpointUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(options?.timeoutMs ?? 25_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        endpointUrl,
        error: `PayOnce /api/mainnet/book returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const book =
      body.book && typeof body.book === 'object'
        ? (body.book as Record<string, unknown>)
        : undefined;
    const payable =
      book?.payable && typeof book.payable === 'object'
        ? (book.payable as Record<string, unknown>)
        : undefined;
    const payeeRecord =
      book?.payee_record && typeof book.payee_record === 'object'
        ? (book.payee_record as Record<string, unknown>)
        : undefined;
    return {
      ok: true,
      ...(typeof book?.contract === 'string' ? { contract: book.contract } : {}),
      ...(typeof book?.name === 'string' ? { contractName: book.name } : {}),
      ...(typeof book?.module_ref === 'string' ? { moduleRef: book.module_ref } : {}),
      ...(typeof book?.registry === 'string' ? { registry: book.registry } : {}),
      ...(typeof book?.agent_token === 'number' ? { agentToken: book.agent_token } : {}),
      ...(typeof book?.seller === 'string' ? { seller: book.seller } : {}),
      ...(typeof book?.payee === 'string' ? { payee: book.payee } : {}),
      ...(typeof payeeRecord?.proof_anchor === 'string'
        ? { proofAnchor: payeeRecord.proof_anchor }
        : {}),
      ...(typeof payeeRecord?.version === 'number' ? { payeeVersion: payeeRecord.version } : {}),
      ...(typeof payable?.payable_id === 'number' ? { latestPayableId: payable.payable_id } : {}),
      ...(typeof payable?.amount_micro_ccd === 'string'
        ? { latestPayableAmountMicroCcd: payable.amount_micro_ccd }
        : {}),
      endpointUrl,
    };
  } catch (err) {
    return {
      ok: false,
      endpointUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface PayOnceRelayConfigResult {
  ok: boolean;
  sponsor?: string;
  contract?: { index: string; subindex: string; name: string };
  entrypoints: string[];
  maxContractEnergy?: string;
  endpointUrl: string;
  error?: string;
}

/**
 * Probes PayOnce's live Testnet sponsored relay configuration (`GET /api/relay/config`).
 */
export async function probePayOnceRelayConfig(options?: {
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<PayOnceRelayConfigResult> {
  const rawBase = options?.baseUrl ?? PAYONCE_API_BASE_URL;
  const checked = validateFacilitatorUrl(rawBase, { allowLoopback: options?.allowLoopback });
  if (!checked.ok) {
    return {
      ok: false,
      entrypoints: [],
      endpointUrl: rawBase,
      error: `Blocked PayOnce API URL: ${checked.error}`,
    };
  }
  const endpointUrl = `${checked.normalizedUrl}/api/relay/config`;
  const fetchFn = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(endpointUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(options?.timeoutMs ?? 25_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        entrypoints: [],
        endpointUrl,
        error: `PayOnce /api/relay/config returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const c =
      body.contract && typeof body.contract === 'object'
        ? (body.contract as Record<string, unknown>)
        : undefined;
    const limits =
      body.limits && typeof body.limits === 'object'
        ? (body.limits as Record<string, unknown>)
        : undefined;
    return {
      ok: true,
      ...(typeof body.sponsor === 'string' ? { sponsor: body.sponsor } : {}),
      ...(c && typeof c.index === 'string' && typeof c.subindex === 'string' && typeof c.name === 'string'
        ? { contract: { index: c.index, subindex: c.subindex, name: c.name } }
        : {}),
      entrypoints: Array.isArray(body.entrypoints)
        ? body.entrypoints.map((e) => String(e))
        : [],
      ...(typeof limits?.max_contract_energy === 'string'
        ? { maxContractEnergy: limits.max_contract_energy }
        : {}),
      endpointUrl,
    };
  } catch (err) {
    return {
      ok: false,
      entrypoints: [],
      endpointUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Creates a `PayeeVerificationProvider` wired directly to PayOnce's live `/api/vop/check` API.
 *
 * Fail-closed guarantee: when `requirePayable` is true (default), a `MATCH` verdict whose
 * on-chain Payee Book status is not yet `payable === true` (e.g., still in cooling-off or
 * unbound) is downgraded to `UNVERIFIED` so `evaluatePayeeVerificationGate` blocks payment.
 */
export function createPayOnceVopProvider(options?: {
  baseUrl?: string;
  seller?: string;
  buyer?: string;
  book?: string;
  requirePayable?: boolean;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): PayeeVerificationProvider {
  const rawBase = options?.baseUrl ?? PAYONCE_API_BASE_URL;
  const checked = validateFacilitatorUrl(rawBase, { allowLoopback: options?.allowLoopback });
  if (!checked.ok) {
    throw new Error(`Invalid PayOnce API base URL: ${checked.error}`);
  }
  const requirePayable = options?.requirePayable ?? true;

  return {
    name: 'payonce-vop',
    async checkPayee(req: PayeeVerificationRequest): Promise<PayeeVerificationResponse> {
      const probed = await probePayOnceVop({
        payee: req.payTo,
        name: req.expectedLegalName,
        network: req.network,
        seller: options?.seller,
        buyer: options?.buyer,
        book: options?.book,
        baseUrl: checked.normalizedUrl,
        allowLoopback: options?.allowLoopback,
        fetchImpl: options?.fetchImpl,
        timeoutMs: options?.timeoutMs,
      });

      if (!probed.ok) {
        return {
          verdict: 'UNVERIFIED',
          provider: 'payonce-vop',
          reasons: probed.reasons.length > 0 ? probed.reasons : [probed.error ?? 'PayOnce VoP failed'],
          checkedAt: probed.checkedAt ?? new Date().toISOString(),
        };
      }

      if (probed.verdict === 'MATCH' && requirePayable && !probed.payable) {
        return {
          verdict: 'UNVERIFIED',
          ...(probed.verifiedName ? { matchedLegalName: probed.verifiedName } : {}),
          provider: 'payonce-vop',
          reasons: [
            ...probed.reasons,
            `PayOnce Payee Book (${probed.book ?? probed.network}) reported payable=false (status=${probed.bookStatus ?? 'unknown'}); blocking fail-closed.`,
          ],
          checkedAt: probed.checkedAt ?? new Date().toISOString(),
        };
      }

      return {
        verdict: probed.verdict,
        ...(probed.verifiedName ? { matchedLegalName: probed.verifiedName } : {}),
        badgeValid: probed.checks.some((c) => c.id === 'proof_valid' && c.ok),
        provider: 'payonce-vop',
        reasons: probed.reasons,
        checkedAt: probed.checkedAt ?? new Date().toISOString(),
      };
    },
  };
}

// ============================================================================
// Byte-Exact `payable_registry_v3` Concordium Binary Parameter Encoders
// ============================================================================

export interface EncodePayOnceAcknowledgePayeeInput {
  seller: string;
  payee: string;
  version: number;
  verdict: 'MATCH' | 'CLOSE_MATCH';
  evidenceHash: string;
}

/**
 * Encodes `AcknowledgePayeeParam` for `payable_registry_v3.acknowledge_payee` (101 bytes):
 *   `seller: AccountAddress (32B)` + `payee: AccountAddress (32B)` + `version: u32 LE (4B)` +
 *   `verdict: u8 (1B; 0=MATCH, 1=CLOSE_MATCH)` + `evidence_hash: [u8; 32] (32B)`.
 */
export function encodePayOnceAcknowledgePayeeParams(
  input: EncodePayOnceAcknowledgePayeeInput,
): string {
  if (input.verdict !== 'MATCH' && input.verdict !== 'CLOSE_MATCH') {
    throw new Error(
      `payable_registry_v3.acknowledge_payee refuses verdict '${String(input.verdict)}' (-36 VerdictNotPayable); only MATCH or CLOSE_MATCH may be acknowledged.`,
    );
  }
  const sellerHex = toHex(decodeAccount32(input.seller, 'seller'));
  const payeeHex = toHex(decodeAccount32(input.payee, 'payee'));
  const versionHex = encodeU32LeHex(input.version, 'version');
  const verdictHex = PAYONCE_V3_VERDICT_BYTES[input.verdict].toString(16).padStart(2, '0');
  const evidenceHex = assertHex32(input.evidenceHash, 'evidenceHash');
  return `${sellerHex}${payeeHex}${versionHex}${verdictHex}${evidenceHex}`;
}

export interface EncodePayOncePayCcdInput {
  seller: string;
  payableId: bigint | number | string;
}

/**
 * Encodes `PayableKeyParam` for `payable_registry_v3.pay_ccd` (40 bytes):
 *   `seller: AccountAddress (32B)` + `payable_id: u64 LE (8B)`.
 */
export function encodePayOncePayCcdParams(input: EncodePayOncePayCcdInput): string {
  const sellerHex = toHex(decodeAccount32(input.seller, 'seller'));
  const payableIdHex = encodeU64LeHex(input.payableId, 'payableId');
  return `${sellerHex}${payableIdHex}`;
}

export interface EncodePayOnceAcceptPayeeInput {
  seller: string;
  version: number;
  proofAnchor: string;
}

/**
 * Encodes `AcceptPayeeParam` for `payable_registry_v3.accept_payee` (68 bytes):
 *   `seller: AccountAddress (32B)` + `version: u32 LE (4B)` + `proof_anchor: [u8; 32] (32B)`.
 */
export function encodePayOnceAcceptPayeeParams(input: EncodePayOnceAcceptPayeeInput): string {
  const sellerHex = toHex(decodeAccount32(input.seller, 'seller'));
  const versionHex = encodeU32LeHex(input.version, 'version');
  const anchorHex = assertHex32(input.proofAnchor, 'proofAnchor');
  return `${sellerHex}${versionHex}${anchorHex}`;
}

export interface EncodePayOnceRecordPaymentTxInput {
  seller: string;
  payableId: bigint | number | string;
  txHash: string;
}

/**
 * Encodes `RecordPaymentTxParam` for `payable_registry_v3.record_payment_tx` (72 bytes):
 *   `seller: AccountAddress (32B)` + `payable_id: u64 LE (8B)` + `tx_hash: [u8; 32] (32B)`.
 */
export function encodePayOnceRecordPaymentTxParams(
  input: EncodePayOnceRecordPaymentTxInput,
): string {
  const sellerHex = toHex(decodeAccount32(input.seller, 'seller'));
  const payableIdHex = encodeU64LeHex(input.payableId, 'payableId');
  const txHashHex = assertHex32(input.txHash, 'txHash');
  return `${sellerHex}${payableIdHex}${txHashHex}`;
}

/**
 * Encodes `VoidPayableParam` for `payable_registry_v3.void_payable` (8 bytes):
 *   `payable_id: u64 LE (8B)`.
 */
export function encodePayOnceVoidPayableParams(input: {
  payableId: bigint | number | string;
}): string {
  return encodeU64LeHex(input.payableId, 'payableId');
}

// ============================================================================
// Governance-Gated Non-Custodial Wallet-Signed `UpdateContract` Builders
// ============================================================================

export type PayOnceContractEntrypoint =
  | 'acknowledge_payee'
  | 'pay_ccd'
  | 'accept_payee'
  | 'record_payment_tx'
  | 'void_payable';

export interface PayOnceUnsignedContractUpdate {
  readonly signingMode: 'non-custodial-wallet';
  readonly network: 'ccd:mainnet' | 'ccd:testnet';
  readonly contractAddress: { index: string; subindex: string; formatted: string };
  readonly contractName: typeof PAYONCE_CONTRACT_NAME;
  readonly entrypoint: PayOnceContractEntrypoint;
  readonly receiveName: `${typeof PAYONCE_CONTRACT_NAME}.${PayOnceContractEntrypoint}`;
  readonly parameterHex: string;
  readonly parameterByteLength: number;
  readonly amountMicroCcd: string;
  readonly maxContractExecutionEnergy: number;
  readonly metadata: Record<string, unknown>;
}

export interface PayOnceBuildUpdateResult {
  allowed: boolean;
  /** Local only, non-enumerable. Retain this handle outside the unsigned update. */
  readonly localReservation?: Readonly<{ idempotencyKey: string; reservationToken: string }>;
  update?: PayOnceUnsignedContractUpdate;
  code?:
    | 'APPROVAL_REQUIRED'
    | typeof PAYEE_VERIFICATION_FAILED_CODE
    | typeof PAYABLE_ALREADY_PAID_CODE;
  detailCode?: typeof VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE;
  termsDigest?: string;
  receiptDigest?: string;
  error?: string;
}

function resolveContractTarget(
  network: 'mainnet' | 'testnet' | 'ccd:mainnet' | 'ccd:testnet',
  overrideContract?: { index: bigint | number | string; subindex?: bigint | number | string },
): { network: 'ccd:mainnet' | 'ccd:testnet'; index: string; subindex: string; formatted: string } {
  const short = resolveShortNetwork(network);
  const deployed = PAYONCE_DEPLOYED_CONTRACTS[short];
  const index = overrideContract ? BigInt(overrideContract.index).toString() : deployed.index.toString();
  const subindex = overrideContract?.subindex !== undefined
    ? BigInt(overrideContract.subindex).toString()
    : deployed.subindex.toString();
  return {
    network: deployed.network,
    index,
    subindex,
    formatted: `<${index},${subindex}>`,
  };
}

export interface BuildPayOnceAcknowledgeInput {
  vop: PayOnceVopProbeResult;
  seller?: string;
  version?: number;
  /** Required when `vop.verdict === 'CLOSE_MATCH'`. Must bind `computeVopCloseMatchTermsDigest`. */
  humanDecisionReceipt?: DecisionReceipt;
  contractOverride?: { index: bigint | number | string; subindex?: bigint | number | string };
  maxContractExecutionEnergy?: number;
}

/**
 * Governance-gated builder for a non-custodial wallet-signed `payable_registry_v3.acknowledge_payee`
 * transaction against Mohamed's deployed PayOnce Payee Book contract (`<10115,0>` Mainnet or
 * `<13172,0>` Testnet).
 *
 * Refuses fail-closed on `NO_MATCH` / `UNVERIFIED` and requires a cryptographically verified
 * human `DecisionReceipt` on `CLOSE_MATCH`.
 */
export function buildPayOnceAcknowledgePayeeUpdate(
  input: BuildPayOnceAcknowledgeInput,
): PayOnceBuildUpdateResult {
  const { vop } = input;
  if (!vop.ok) {
    return {
      allowed: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: `Cannot build acknowledge_payee: VoP check failed (${vop.error ?? 'unknown error'}).`,
    };
  }
  if (vop.verdict === 'NO_MATCH' || vop.verdict === 'UNVERIFIED') {
    return {
      allowed: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: `Refusing acknowledge_payee for verdict ${vop.verdict} (contract rejects with -36 VerdictNotPayable).`,
    };
  }

  let termsDigest: string | undefined;
  let receiptDigest: string | undefined;
  if (vop.verdict === 'CLOSE_MATCH') {
    termsDigest = computeVopCloseMatchTermsDigest({
      payTo: vop.payee,
      expectedLegalName: vop.invoiceName,
      matchedLegalName: vop.verifiedName,
      network: vop.network === 'testnet' ? 'ccd:testnet' : 'ccd:mainnet',
    });
    if (!input.humanDecisionReceipt) {
      return {
        allowed: false,
        code: 'APPROVAL_REQUIRED',
        detailCode: VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE,
        termsDigest,
        error: `VoP CLOSE_MATCH requires a signed human DecisionReceipt bound to termsDigest ${termsDigest} before acknowledging payee on chain.`,
      };
    }
    const verified = verifyDecisionReceipt(input.humanDecisionReceipt, {
      expectedTermsDigest: termsDigest,
    });
    if (!verified.valid || input.humanDecisionReceipt.payload.decision !== 'approved') {
      return {
        allowed: false,
        code: 'APPROVAL_REQUIRED',
        detailCode: VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE,
        termsDigest,
        error: `Supplied DecisionReceipt failed verification: ${verified.reason ?? 'not approved'}`,
      };
    }
    receiptDigest = input.humanDecisionReceipt.payload_digest;
  }

  const seller = input.seller ?? vop.seller;
  const version = input.version ?? vop.bookVersion;
  const evidenceHash = vop.evidenceHash;
  if (!seller) {
    return {
      allowed: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: 'Missing seller account address for payable_registry_v3.acknowledge_payee.',
    };
  }
  if (version === undefined || !Number.isInteger(version) || version < 1) {
    return {
      allowed: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: 'Missing positive Payee Book version for payable_registry_v3.acknowledge_payee.',
    };
  }
  if (!evidenceHash || !/^[0-9a-f]{64}$/i.test(evidenceHash)) {
    return {
      allowed: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: 'Missing 32-byte SHA-256 evidence_hash from PayOnce VoP check.',
    };
  }

  const parameterHex = encodePayOnceAcknowledgePayeeParams({
    seller,
    payee: vop.payee,
    version,
    verdict: vop.verdict,
    evidenceHash,
  });
  const target = resolveContractTarget(vop.network, input.contractOverride);

  return {
    allowed: true,
    ...(termsDigest ? { termsDigest } : {}),
    ...(receiptDigest ? { receiptDigest } : {}),
    update: {
      signingMode: 'non-custodial-wallet',
      network: target.network,
      contractAddress: {
        index: target.index,
        subindex: target.subindex,
        formatted: target.formatted,
      },
      contractName: PAYONCE_CONTRACT_NAME,
      entrypoint: 'acknowledge_payee',
      receiveName: `${PAYONCE_CONTRACT_NAME}.acknowledge_payee`,
      parameterHex,
      parameterByteLength: parameterHex.length / 2,
      amountMicroCcd: '0',
      maxContractExecutionEnergy: input.maxContractExecutionEnergy ?? 30_000,
      metadata: {
        seller,
        payee: vop.payee,
        version,
        verdict: vop.verdict,
        verdictByte: PAYONCE_V3_VERDICT_BYTES[vop.verdict],
        evidenceHash: evidenceHash.toLowerCase(),
        ...(receiptDigest ? { decisionReceiptDigest: receiptDigest } : {}),
      },
    },
  };
}

export interface BuildPayOncePayCcdInput {
  vop: PayOnceVopProbeResult;
  seller?: string;
  payableId: bigint | number | string;
  amountMicroCcd: bigint | number | string;
  /** Required when `vop.verdict === 'CLOSE_MATCH'`. */
  humanDecisionReceipt?: DecisionReceipt;
  /** Default `true`: requires `vop.payable === true` on `MATCH` so cooling-off / unbound payees fail closed. */
  requirePayable?: boolean;
  /** Optional local idempotency ledger check before preparing the on-chain tx. */
  idempotencyLedger?: PayOnceIdempotencyLedger;
  contractOverride?: { index: bigint | number | string; subindex?: bigint | number | string };
  maxContractExecutionEnergy?: number;
}

/**
 * Governance-gated builder for a non-custodial wallet-signed `payable_registry_v3.pay_ccd`
 * transaction against Mohamed's deployed PayOnce contract (`<10115,0>` Mainnet or `<13172,0>`
 * Testnet).
 */
export function buildPayOncePayCcdUpdate(input: BuildPayOncePayCcdInput): PayOnceBuildUpdateResult {
  const { vop } = input;
  if (!vop.ok) {
    return {
      allowed: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: `Cannot build pay_ccd: VoP check failed (${vop.error ?? 'unknown error'}).`,
    };
  }
  if (vop.verdict === 'NO_MATCH' || vop.verdict === 'UNVERIFIED') {
    return {
      allowed: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: `Refusing pay_ccd for verdict ${vop.verdict}.`,
    };
  }

  let termsDigest: string | undefined;
  let receiptDigest: string | undefined;
  if (vop.verdict === 'CLOSE_MATCH') {
    termsDigest = computeVopCloseMatchTermsDigest({
      payTo: vop.payee,
      expectedLegalName: vop.invoiceName,
      matchedLegalName: vop.verifiedName,
      network: vop.network === 'testnet' ? 'ccd:testnet' : 'ccd:mainnet',
    });
    if (!input.humanDecisionReceipt) {
      return {
        allowed: false,
        code: 'APPROVAL_REQUIRED',
        detailCode: VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE,
        termsDigest,
        error: `VoP CLOSE_MATCH requires a signed human DecisionReceipt before paying on chain.`,
      };
    }
    const verified = verifyDecisionReceipt(input.humanDecisionReceipt, {
      expectedTermsDigest: termsDigest,
    });
    if (!verified.valid || input.humanDecisionReceipt.payload.decision !== 'approved') {
      return {
        allowed: false,
        code: 'APPROVAL_REQUIRED',
        detailCode: VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE,
        termsDigest,
        error: `Supplied DecisionReceipt failed verification: ${verified.reason ?? 'not approved'}`,
      };
    }
    receiptDigest = input.humanDecisionReceipt.payload_digest;
  } else if ((input.requirePayable ?? true) && !vop.payable) {
    return {
      allowed: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: `PayOnce reported payable=false (book=${vop.book ?? vop.network}, status=${vop.bookStatus ?? 'unknown'}); refusing pay_ccd fail-closed.`,
    };
  }

  const seller = input.seller ?? vop.seller;
  if (!seller) {
    return {
      allowed: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: 'Missing seller account address for payable_registry_v3.pay_ccd.',
    };
  }

  const amountBig = BigInt(input.amountMicroCcd);
  if (amountBig <= 0n) {
    return {
      allowed: false,
      code: PAYEE_VERIFICATION_FAILED_CODE,
      error: 'amountMicroCcd must be a positive integer.',
    };
  }

  const target = resolveContractTarget(vop.network, input.contractOverride);
  const payableIdStr = BigInt(input.payableId).toString();

  const parameterHex = encodePayOncePayCcdParams({
    seller,
    payableId: payableIdStr,
  });

  const result: PayOnceBuildUpdateResult = {
    allowed: true,
    ...(termsDigest ? { termsDigest } : {}),
    ...(receiptDigest ? { receiptDigest } : {}),
    update: {
      signingMode: 'non-custodial-wallet',
      network: target.network,
      contractAddress: {
        index: target.index,
        subindex: target.subindex,
        formatted: target.formatted,
      },
      contractName: PAYONCE_CONTRACT_NAME,
      entrypoint: 'pay_ccd',
      receiveName: `${PAYONCE_CONTRACT_NAME}.pay_ccd`,
      parameterHex,
      parameterByteLength: parameterHex.length / 2,
      amountMicroCcd: amountBig.toString(),
      maxContractExecutionEnergy: input.maxContractExecutionEnergy ?? 30_000,
      metadata: {
        seller,
        payee: vop.payee,
        payableId: payableIdStr,
        verdict: vop.verdict,
        ...(vop.evidenceHash ? { evidenceHash: vop.evidenceHash.toLowerCase() } : {}),
        ...(receiptDigest ? { decisionReceiptDigest: receiptDigest } : {}),
      },
    },
  };

  if (input.idempotencyLedger) {
    const existing = input.idempotencyLedger.reservePayable({
      network: target.network,
      invoiceId: `payonce:${target.formatted}:${seller}:${payableIdStr}`,
      payTo: vop.payee,
      asset: 'CCD',
      amount: amountBig.toString(),
    });
    if (!existing.ok) {
      return {
        allowed: false,
        code: PAYABLE_ALREADY_PAID_CODE,
        error: existing.error,
      };
    }
    // Never send the local ownership token to a signer or relay.
    Object.defineProperty(result, 'localReservation', {
      enumerable: false,
      value: Object.freeze({
        idempotencyKey: existing.idempotencyKey,
        reservationToken: existing.reservationToken,
      }),
    });
  }
  return result;
}

// ============================================================================
// Optional PayOnce Sponsored Relay Helpers (Testnet `<13172,0>`)
// ============================================================================

export interface PayOnceRelayPrepareResult {
  ok: boolean;
  mode?: 'sponsor-first' | 'sender-first';
  transaction?: unknown;
  sender?: string;
  sponsor?: string;
  feePaidBy?: string;
  expiresAt?: string;
  schema?: string | null;
  reject?: PayOnceRejectMetadata;
  endpointUrl: string;
  error?: string;
}

/**
 * Calls PayOnce's sponsor-first relay (`POST /api/relay/prepare`) for a non-custodial wallet
 * `sendSponsoredTransaction` flow (Testnet `<13172,0>`). The relay dry-runs the contract call
 * first and refuses duplicate payments (`-5 WrongStatus`) or unacknowledged payees (`-30`)
 * before anything is sponsored or signed.
 */
export async function preparePayOnceSponsoredUpdate(input: {
  sender: string;
  update: PayOnceUnsignedContractUpdate;
  book?: string;
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<PayOnceRelayPrepareResult> {
  decodeAccount32(input.sender, 'sender');
  const rawBase = input.baseUrl ?? PAYONCE_API_BASE_URL;
  const checked = validateFacilitatorUrl(rawBase, { allowLoopback: input.allowLoopback });
  if (!checked.ok) {
    return {
      ok: false,
      endpointUrl: rawBase,
      error: `Blocked PayOnce relay URL: ${checked.error}`,
    };
  }
  const endpointUrl = `${checked.normalizedUrl}/api/relay/prepare`;
  const fetchFn = input.fetchImpl ?? fetch;

  const payload: Record<string, unknown> = {
    sender: input.sender,
    entrypoint: input.update.entrypoint,
    parameter: input.update.parameterHex,
    ...(input.update.amountMicroCcd !== '0'
      ? { amount_micro_ccd: input.update.amountMicroCcd }
      : {}),
    ...(input.book ? { book: input.book } : {}),
  };

  try {
    const res = await fetchFn(endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(input.timeoutMs ?? 25_000),
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // non-json error body
    }

    if (!res.ok) {
      const errObj =
        body.error && typeof body.error === 'object'
          ? (body.error as Record<string, unknown>)
          : undefined;
      const errMsg = String(errObj?.message ?? body.message ?? text ?? `HTTP ${res.status}`);
      const rejectCode = extractPayOnceRejectCode(errMsg);
      return {
        ok: false,
        ...(rejectCode !== null ? { reject: mapPayOnceRejectCode(rejectCode) } : {}),
        endpointUrl,
        error: errMsg,
      };
    }

    return {
      ok: true,
      mode: 'sponsor-first',
      transaction: body.transaction,
      ...(typeof body.sender === 'string' ? { sender: body.sender } : {}),
      ...(typeof body.sponsor === 'string' ? { sponsor: body.sponsor } : {}),
      ...(typeof body.fee_paid_by === 'string' ? { feePaidBy: body.fee_paid_by } : {}),
      ...(typeof body.expires_at === 'string' ? { expiresAt: body.expires_at } : {}),
      schema: typeof body.schema === 'string' ? body.schema : null,
      endpointUrl,
    };
  } catch (err) {
    return {
      ok: false,
      endpointUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Calls PayOnce's sender-first relay build step (`POST /api/relay/build`) returning an unsigned
 * sponsored transaction JSON for local non-custodial signing (`Transaction.sign`).
 */
export async function buildPayOnceSenderFirstUpdate(input: {
  sender: string;
  update: PayOnceUnsignedContractUpdate;
  book?: string;
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<PayOnceRelayPrepareResult> {
  decodeAccount32(input.sender, 'sender');
  const rawBase = input.baseUrl ?? PAYONCE_API_BASE_URL;
  const checked = validateFacilitatorUrl(rawBase, { allowLoopback: input.allowLoopback });
  if (!checked.ok) {
    return {
      ok: false,
      endpointUrl: rawBase,
      error: `Blocked PayOnce relay URL: ${checked.error}`,
    };
  }
  const endpointUrl = `${checked.normalizedUrl}/api/relay/build`;
  const fetchFn = input.fetchImpl ?? fetch;

  const payload: Record<string, unknown> = {
    sender: input.sender,
    entrypoint: input.update.entrypoint,
    parameter: input.update.parameterHex,
    ...(input.update.amountMicroCcd !== '0'
      ? { amount_micro_ccd: input.update.amountMicroCcd }
      : {}),
    ...(input.book ? { book: input.book } : {}),
  };

  try {
    const res = await fetchFn(endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(input.timeoutMs ?? 25_000),
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // non-json error body
    }

    if (!res.ok) {
      const errObj =
        body.error && typeof body.error === 'object'
          ? (body.error as Record<string, unknown>)
          : undefined;
      const errMsg = String(errObj?.message ?? body.message ?? text ?? `HTTP ${res.status}`);
      const rejectCode = extractPayOnceRejectCode(errMsg);
      return {
        ok: false,
        ...(rejectCode !== null ? { reject: mapPayOnceRejectCode(rejectCode) } : {}),
        endpointUrl,
        error: errMsg,
      };
    }

    return {
      ok: true,
      mode: 'sender-first',
      transaction: body.transaction ?? body,
      ...(typeof body.sender === 'string' ? { sender: body.sender } : {}),
      ...(typeof body.sponsor === 'string' ? { sponsor: body.sponsor } : {}),
      ...(typeof body.expires_at === 'string' ? { expiresAt: body.expires_at } : {}),
      schema: typeof body.schema === 'string' ? body.schema : null,
      endpointUrl,
    };
  } catch (err) {
    return {
      ok: false,
      endpointUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface PayOnceRelaySubmitResult {
  ok: boolean;
  txHash?: string;
  reject?: PayOnceRejectMetadata;
  endpointUrl: string;
  error?: string;
}

/**
 * Submits a sender-signed sponsored transaction to PayOnce's relay (`POST /api/relay/submit`)
 * for sponsor co-signing and single broadcast.
 */
export async function submitPayOnceSenderFirstUpdate(input: {
  signedTransaction: unknown;
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<PayOnceRelaySubmitResult> {
  const rawBase = input.baseUrl ?? PAYONCE_API_BASE_URL;
  const checked = validateFacilitatorUrl(rawBase, { allowLoopback: input.allowLoopback });
  if (!checked.ok) {
    return {
      ok: false,
      endpointUrl: rawBase,
      error: `Blocked PayOnce relay URL: ${checked.error}`,
    };
  }
  const endpointUrl = `${checked.normalizedUrl}/api/relay/submit`;
  const fetchFn = input.fetchImpl ?? fetch;

  try {
    const res = await fetchFn(endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(input.signedTransaction),
      signal: AbortSignal.timeout(input.timeoutMs ?? 25_000),
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // non-json error body
    }

    if (!res.ok) {
      const errObj =
        body.error && typeof body.error === 'object'
          ? (body.error as Record<string, unknown>)
          : undefined;
      const errMsg = String(errObj?.message ?? body.message ?? text ?? `HTTP ${res.status}`);
      const rejectCode = extractPayOnceRejectCode(errMsg);
      return {
        ok: false,
        ...(rejectCode !== null ? { reject: mapPayOnceRejectCode(rejectCode) } : {}),
        endpointUrl,
        error: errMsg,
      };
    }

    const txHash =
      typeof body.tx_hash === 'string'
        ? body.tx_hash
        : typeof body.txHash === 'string'
          ? body.txHash
          : typeof body.hash === 'string'
            ? body.hash
            : undefined;
    return {
      ok: true,
      ...(txHash ? { txHash } : {}),
      endpointUrl,
    };
  } catch (err) {
    return {
      ok: false,
      endpointUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
