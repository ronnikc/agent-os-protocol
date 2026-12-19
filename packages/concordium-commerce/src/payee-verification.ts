// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verification of Payee (`VoP`, EU Regulation 2024/886), CIS-8004 Badge Preflight &
 * Pay-Once Invoice Idempotency (`@agent-os-protocol/concordium-commerce` — Phase 22 / AO-22C).
 *
 * Defends autonomous agents against impostor payees, lookalike invoices, and duplicate
 * payments on timeout retries without requiring custom smart contracts:
 *   - 4-verdict VoP gate: `MATCH` (allow), `CLOSE_MATCH` (fail-closed `APPROVAL_REQUIRED`
 *     until human signs `DecisionReceipt`), `NO_MATCH` & `UNVERIFIED` (hard block
 *     `PAYEE_VERIFICATION_FAILED`).
 *   - Pluggable `PayeeVerificationProvider` supporting Concordium's official CIS-8004
 *     badge API, Fizzl `concordium_badge_check`, and opt-in PayOnce `check_payee`.
 *   - Durable `PayOnceIdempotencyLedger` blocking duplicate invoice settlement
 *     fail-closed (`PAYABLE_ALREADY_PAID`).
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  canonicalDecisionJson,
  computeRequestTermsDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import { validateFacilitatorUrl } from './facilitator-registry.js';

export const PAYEE_VERIFICATION_FAILED_CODE = 'PAYEE_VERIFICATION_FAILED' as const;
export const VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE = 'VOP_CLOSE_MATCH_APPROVAL_REQUIRED' as const;
export const PAYABLE_ALREADY_PAID_CODE = 'PAYABLE_ALREADY_PAID' as const;
export const CONCORDIUM_OFFICIAL_BADGE_BASE_URL = 'https://agent-registry-mcp.concordium.com' as const;
export const FIZZL_X402_DOCTOR_BASE_URL = 'https://x402-doctor.fizzl.eu' as const;
export const FIZZL_X402_DOCTOR_MCP_URL = 'https://x402-doctor.fizzl.eu/mcp/free' as const;

export type PayeeVerificationVerdict = 'MATCH' | 'CLOSE_MATCH' | 'NO_MATCH' | 'UNVERIFIED';

export interface PayeeVerificationRequest {
  payTo: string;
  expectedLegalName: string;
  network: 'ccd:mainnet' | 'ccd:testnet';
  agentToken?: string;
}

export interface PayeeVerificationResponse {
  verdict: PayeeVerificationVerdict;
  matchedLegalName?: string;
  badgeValid?: boolean;
  provider: string;
  reasons: string[];
  checkedAt: string;
}

export interface PayeeVerificationProvider {
  readonly name: string;
  checkPayee(req: PayeeVerificationRequest): Promise<PayeeVerificationResponse>;
}

export interface PayeeVerificationGateInput {
  request: PayeeVerificationRequest;
  provider: PayeeVerificationProvider;
  /** Required when VoP returns `CLOSE_MATCH`. Must bind the exact `termsDigest`. */
  humanDecisionReceipt?: DecisionReceipt;
}

export interface PayeeVerificationGateResult {
  allowed: boolean;
  verdict: PayeeVerificationVerdict;
  code?: 'APPROVAL_REQUIRED' | typeof PAYEE_VERIFICATION_FAILED_CODE;
  detailCode?: typeof VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE;
  termsDigest?: string;
  receiptDigest?: string;
  provider: string;
  matchedLegalName?: string;
  reasons: string[];
  error?: string;
}

export function computeVopCloseMatchTermsDigest(input: {
  payTo: string;
  expectedLegalName: string;
  matchedLegalName?: string;
  network: string;
}): string {
  return computeRequestTermsDigest({
    title: 'Verification of Payee close-match approval',
    category: 'payment',
    terms: {
      network: input.network,
      payTo: input.payTo,
      expectedLegalName: input.expectedLegalName,
      matchedLegalName: input.matchedLegalName ?? '',
      verdict: 'CLOSE_MATCH',
    },
  });
}

function normalizeVerdict(raw?: string): PayeeVerificationVerdict {
  const up = (raw ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (up === 'MATCH') return 'MATCH';
  if (up === 'CLOSE_MATCH') return 'CLOSE_MATCH';
  if (up === 'NO_MATCH') return 'NO_MATCH';
  return 'UNVERIFIED';
}

/**
 * Evaluates a Verification of Payee (`VoP`) check fail-closed before any x402 spend.
 */
export async function evaluatePayeeVerificationGate(
  input: PayeeVerificationGateInput,
): Promise<PayeeVerificationGateResult> {
  let response: PayeeVerificationResponse;
  try {
    response = await input.provider.checkPayee(input.request);
  } catch (err) {
    return {
      allowed: false,
      verdict: 'UNVERIFIED',
      code: PAYEE_VERIFICATION_FAILED_CODE,
      provider: input.provider.name,
      reasons: ['Payee verification provider request failed (fail-closed).'],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const verdict = normalizeVerdict(response.verdict);

  if (verdict === 'MATCH') {
    return {
      allowed: true,
      verdict: 'MATCH',
      provider: response.provider || input.provider.name,
      ...(response.matchedLegalName ? { matchedLegalName: response.matchedLegalName } : {}),
      reasons: response.reasons ?? [],
    };
  }

  if (verdict === 'CLOSE_MATCH') {
    const termsDigest = computeVopCloseMatchTermsDigest({
      payTo: input.request.payTo,
      expectedLegalName: input.request.expectedLegalName,
      matchedLegalName: response.matchedLegalName,
      network: input.request.network,
    });

    if (input.humanDecisionReceipt) {
      const verified = verifyDecisionReceipt(input.humanDecisionReceipt, {
        expectedTermsDigest: termsDigest,
      });
      if (verified.valid && input.humanDecisionReceipt.payload.decision === 'approved') {
        return {
          allowed: true,
          verdict: 'CLOSE_MATCH',
          termsDigest,
          receiptDigest: input.humanDecisionReceipt.payload_digest,
          provider: response.provider || input.provider.name,
          ...(response.matchedLegalName ? { matchedLegalName: response.matchedLegalName } : {}),
          reasons: [...(response.reasons ?? []), 'Close match explicitly approved via signed DecisionReceipt.'],
        };
      }
      return {
        allowed: false,
        verdict: 'CLOSE_MATCH',
        code: 'APPROVAL_REQUIRED',
        detailCode: VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE,
        termsDigest,
        provider: response.provider || input.provider.name,
        ...(response.matchedLegalName ? { matchedLegalName: response.matchedLegalName } : {}),
        reasons: response.reasons ?? [],
        error: `Supplied DecisionReceipt for VoP CLOSE_MATCH failed verification: ${verified.reason || 'not approved'}`,
      };
    }

    return {
      allowed: false,
      verdict: 'CLOSE_MATCH',
      code: 'APPROVAL_REQUIRED',
      detailCode: VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE,
      termsDigest,
      provider: response.provider || input.provider.name,
      ...(response.matchedLegalName ? { matchedLegalName: response.matchedLegalName } : {}),
      reasons: response.reasons ?? [],
      error: `Payee '${input.request.expectedLegalName}' is a CLOSE_MATCH to '${response.matchedLegalName ?? 'registered entity'}'; signed human DecisionReceipt required.`,
    };
  }

  // NO_MATCH and UNVERIFIED always fail closed
  return {
    allowed: false,
    verdict,
    code: PAYEE_VERIFICATION_FAILED_CODE,
    provider: response.provider || input.provider.name,
    ...(response.matchedLegalName ? { matchedLegalName: response.matchedLegalName } : {}),
    reasons: response.reasons ?? [],
    error:
      verdict === 'NO_MATCH'
        ? `Payee account ${input.request.payTo} does NOT match '${input.request.expectedLegalName}' (NO_MATCH).`
        : `Payee account ${input.request.payTo} has no verifiable identity proof (UNVERIFIED).`,
  };
}

/**
 * Creates an SSRF-guarded HTTP `PayeeVerificationProvider` compatible with PayOnce
 * (`/api/vop/check`) or Fizzl (`concordium_badge_check`) endpoints.
 */
export function createHttpPayeeVerificationProvider(options: {
  name?: string;
  endpointUrl: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): PayeeVerificationProvider {
  const checked = validateFacilitatorUrl(options.endpointUrl, {
    allowLoopback: options.allowLoopback,
  });
  if (!checked.ok) {
    throw new Error(`Invalid VoP provider endpoint URL: ${checked.error}`);
  }
  const baseEndpoint = checked.normalizedUrl;
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 6_000;
  const providerName = options.name ?? 'http-vop-provider';

  return {
    name: providerName,
    async checkPayee(req: PayeeVerificationRequest): Promise<PayeeVerificationResponse> {
      const net = req.network === 'ccd:mainnet' ? 'mainnet' : 'testnet';
      const u = new URL(baseEndpoint);
      u.searchParams.set('network', net);
      u.searchParams.set('payee', req.payTo);
      u.searchParams.set('name', req.expectedLegalName);
      if (req.agentToken) u.searchParams.set('token', req.agentToken);

      const res = await fetchFn(u.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        return {
          verdict: 'UNVERIFIED',
          provider: providerName,
          reasons: [`HTTP ${res.status} from VoP provider`],
          checkedAt: new Date().toISOString(),
        };
      }
      const body = (await res.json()) as Record<string, unknown>;
      const rawVerdict = String(body.verdict ?? body.status ?? body.result ?? 'UNVERIFIED');
      const reasons = Array.isArray(body.reasons)
        ? body.reasons.map((r) => String(r))
        : typeof body.reason === 'string'
          ? [body.reason]
          : [];
      return {
        verdict: normalizeVerdict(rawVerdict),
        ...(typeof body.matchedLegalName === 'string'
          ? { matchedLegalName: body.matchedLegalName }
          : typeof body.matchedName === 'string'
            ? { matchedLegalName: body.matchedName }
            : typeof body.verified_name === 'string'
              ? { matchedLegalName: body.verified_name }
              : {}),
        ...(typeof body.badge_valid === 'boolean'
          ? { badgeValid: body.badge_valid }
          : typeof body.badgeValid === 'boolean'
            ? { badgeValid: body.badgeValid }
            : {}),
        provider: providerName,
        reasons,
        checkedAt: new Date().toISOString(),
      };
    },
  };
}

export interface ConcordiumBadgeProbeResult {
  ok: boolean;
  badgeValid: boolean;
  token: string;
  network: 'mainnet' | 'testnet';
  agentId?: string;
  payTo?: string;
  owner?: string;
  endpointUrl: string;
  error?: string;
}

/**
 * Probes Concordium's official CIS-8004 badge verification endpoint (or a custom SSRF-guarded
 * badge verifier such as Fizzl's `concordium_badge_check`).
 */
export async function probeConcordiumAgentBadge(input: {
  token: string;
  network?: 'mainnet' | 'testnet';
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ConcordiumBadgeProbeResult> {
  const network = input.network ?? 'mainnet';
  const rawBase = input.baseUrl ?? CONCORDIUM_OFFICIAL_BADGE_BASE_URL;
  const checked = validateFacilitatorUrl(rawBase, { allowLoopback: input.allowLoopback });
  if (!checked.ok) {
    return {
      ok: false,
      badgeValid: false,
      token: input.token,
      network,
      endpointUrl: rawBase,
      error: `Blocked badge endpoint URL: ${checked.error}`,
    };
  }

  const endpointUrl = `${checked.normalizedUrl}/v1/check-badge/${encodeURIComponent(input.token)}?network=${network}`;
  const fetchFn = input.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(endpointUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(input.timeoutMs ?? 6_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        badgeValid: false,
        token: input.token,
        network,
        endpointUrl,
        error: `Badge check returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const badgeValid = Boolean(body.badge_valid ?? body.badgeValid ?? false);
    return {
      ok: true,
      badgeValid,
      token: input.token,
      network,
      ...(body.agent_id !== undefined ? { agentId: String(body.agent_id) } : body.agentId !== undefined ? { agentId: String(body.agentId) } : {}),
      ...(typeof body.payTo === 'string' ? { payTo: body.payTo } : typeof body.agentWallet === 'string' ? { payTo: body.agentWallet } : {}),
      ...(typeof body.owner === 'string' ? { owner: body.owner } : {}),
      endpointUrl,
    };
  } catch (err) {
    return {
      ok: false,
      badgeValid: false,
      token: input.token,
      network,
      endpointUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface X402DoctorBadgeExternalKey {
  namespace?: string;
  keyType?: string;
  address?: string;
  stillBound: boolean;
}

export interface X402DoctorBadgeProbeResult {
  ok: boolean;
  valid: boolean;
  badge: string;
  issues: string[];
  network?: string;
  chain?: string;
  registry?: string;
  tokenId?: string;
  tokenAddress?: string;
  owner?: string;
  agentWallet?: string;
  status?: string;
  agentUri?: string;
  card?: 'match' | 'mismatch' | 'unread' | string;
  cardOrigins: string[];
  externalKey?: X402DoctorBadgeExternalKey;
  spendingRules?: unknown;
  endpointUrl: string;
  error?: string;
}

/**
 * Probes Fizzl's free, keyless x402 Doctor Concordium badge verifier:
 *   `POST https://x402-doctor.fizzl.eu/api/v1/concordium/badge`
 * with `{ badge, mandate? }`. SSRF-guarded via `validateFacilitatorUrl`.
 */
export async function probeX402DoctorBadge(input: {
  badge: string;
  mandate?: Record<string, unknown>;
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<X402DoctorBadgeProbeResult> {
  const rawBase = input.baseUrl ?? FIZZL_X402_DOCTOR_BASE_URL;
  const checked = validateFacilitatorUrl(rawBase, { allowLoopback: input.allowLoopback });
  if (!checked.ok) {
    return {
      ok: false,
      valid: false,
      badge: input.badge,
      issues: [`Blocked x402 Doctor endpoint URL: ${checked.error}`],
      cardOrigins: [],
      endpointUrl: rawBase,
      error: `Blocked x402 Doctor endpoint URL: ${checked.error}`,
    };
  }

  const endpointUrl = `${checked.normalizedUrl}/api/v1/concordium/badge`;
  const fetchFn = input.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        badge: input.badge,
        ...(input.mandate ? { mandate: input.mandate } : {}),
      }),
      signal: AbortSignal.timeout(input.timeoutMs ?? 15_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        valid: false,
        badge: input.badge,
        issues: [`x402 Doctor badge check returned HTTP ${res.status}`],
        cardOrigins: [],
        endpointUrl,
        error: `x402 Doctor badge check returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const rawExt = body.external_key && typeof body.external_key === 'object'
      ? (body.external_key as Record<string, unknown>)
      : undefined;
    const externalKey: X402DoctorBadgeExternalKey | undefined = rawExt
      ? {
          ...(typeof rawExt.namespace === 'string' ? { namespace: rawExt.namespace } : {}),
          ...(typeof rawExt.key_type === 'string' ? { keyType: rawExt.key_type } : {}),
          ...(typeof rawExt.address === 'string' ? { address: rawExt.address } : {}),
          stillBound: Boolean(rawExt.still_bound ?? false),
        }
      : undefined;

    return {
      ok: true,
      valid: Boolean(body.valid ?? false),
      badge: typeof body.badge === 'string' ? body.badge : input.badge,
      issues: Array.isArray(body.issues) ? body.issues.map((i) => String(i)) : [],
      ...(typeof body.network === 'string' ? { network: body.network } : {}),
      ...(typeof body.chain === 'string' ? { chain: body.chain } : {}),
      ...(typeof body.registry === 'string' ? { registry: body.registry } : {}),
      ...(body.tokenId !== undefined ? { tokenId: String(body.tokenId) } : {}),
      ...(typeof body.tokenAddress === 'string' ? { tokenAddress: body.tokenAddress } : {}),
      ...(typeof body.owner === 'string' ? { owner: body.owner } : {}),
      ...(typeof body.agentWallet === 'string' ? { agentWallet: body.agentWallet } : {}),
      ...(typeof body.status === 'string' ? { status: body.status } : {}),
      ...(typeof body.agentUri === 'string' ? { agentUri: body.agentUri } : {}),
      ...(typeof body.card === 'string' ? { card: body.card } : {}),
      cardOrigins: Array.isArray(body.card_origins) ? body.card_origins.map((o) => String(o)) : [],
      ...(externalKey ? { externalKey } : {}),
      ...(body.spending_rules !== undefined ? { spendingRules: body.spending_rules } : {}),
      endpointUrl,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      valid: false,
      badge: input.badge,
      issues: [msg],
      cardOrigins: [],
      endpointUrl,
      error: msg,
    };
  }
}

export interface X402DoctorSellerPayeeOutcome {
  network: string;
  payTo: string;
  outcome: string;
}

export interface X402DoctorSellerProbeResult {
  ok: boolean;
  sellerUrl: string;
  verdict: string;
  summary?: string;
  agent?: {
    network?: string;
    tokenId?: string;
    tokenAddress?: string;
    owner?: string;
    agentWallet?: string;
  };
  payees: X402DoctorSellerPayeeOutcome[];
  verifiedPayees: X402DoctorSellerPayeeOutcome[];
  endpointUrl: string;
  error?: string;
}

/**
 * Probes Fizzl's free, keyless x402 Doctor seller verifier:
 *   `POST https://x402-doctor.fizzl.eu/api/v1/concordium/seller`
 * with `{ url }` to inspect `badge.verdict` and which `payTo` addresses the seller's
 * Verified by Concordium badge vouches for. SSRF-guards both endpoint and seller URLs.
 */
export async function probeX402DoctorSeller(input: {
  url: string;
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<X402DoctorSellerProbeResult> {
  const rawBase = input.baseUrl ?? FIZZL_X402_DOCTOR_BASE_URL;
  const checkedBase = validateFacilitatorUrl(rawBase, { allowLoopback: input.allowLoopback });
  if (!checkedBase.ok) {
    return {
      ok: false,
      sellerUrl: input.url,
      verdict: 'error',
      payees: [],
      verifiedPayees: [],
      endpointUrl: rawBase,
      error: `Blocked x402 Doctor endpoint URL: ${checkedBase.error}`,
    };
  }
  const checkedSeller = validateFacilitatorUrl(input.url, { allowLoopback: input.allowLoopback });
  if (!checkedSeller.ok) {
    return {
      ok: false,
      sellerUrl: input.url,
      verdict: 'error',
      payees: [],
      verifiedPayees: [],
      endpointUrl: `${checkedBase.normalizedUrl}/api/v1/concordium/seller`,
      error: `Blocked seller URL: ${checkedSeller.error}`,
    };
  }

  const endpointUrl = `${checkedBase.normalizedUrl}/api/v1/concordium/seller`;
  const fetchFn = input.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ url: checkedSeller.normalizedUrl }),
      signal: AbortSignal.timeout(input.timeoutMs ?? 15_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        sellerUrl: checkedSeller.normalizedUrl,
        verdict: 'error',
        payees: [],
        verifiedPayees: [],
        endpointUrl,
        error: `x402 Doctor seller check returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const badgeObj = body.badge && typeof body.badge === 'object'
      ? (body.badge as Record<string, unknown>)
      : {};
    const agentRaw = badgeObj.agent && typeof badgeObj.agent === 'object'
      ? (badgeObj.agent as Record<string, unknown>)
      : undefined;
    const payees: X402DoctorSellerPayeeOutcome[] = Array.isArray(badgeObj.payees)
      ? badgeObj.payees
          .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
          .map((p) => ({
            network: String(p.network ?? ''),
            payTo: String(p.payTo ?? ''),
            outcome: String(p.outcome ?? 'unknown'),
          }))
      : [];
    const verifiedPayees = payees.filter((p) => p.outcome.toLowerCase().startsWith('verified'));

    return {
      ok: true,
      sellerUrl: typeof body.url === 'string' ? body.url : checkedSeller.normalizedUrl,
      verdict: typeof badgeObj.verdict === 'string' ? badgeObj.verdict : 'unverified',
      ...(typeof badgeObj.summary === 'string' ? { summary: badgeObj.summary } : {}),
      ...(agentRaw
        ? {
            agent: {
              ...(typeof agentRaw.network === 'string' ? { network: agentRaw.network } : {}),
              ...(agentRaw.tokenId !== undefined ? { tokenId: String(agentRaw.tokenId) } : {}),
              ...(typeof agentRaw.tokenAddress === 'string' ? { tokenAddress: agentRaw.tokenAddress } : {}),
              ...(typeof agentRaw.owner === 'string' ? { owner: agentRaw.owner } : {}),
              ...(typeof agentRaw.agentWallet === 'string' ? { agentWallet: agentRaw.agentWallet } : {}),
            },
          }
        : {}),
      payees,
      verifiedPayees,
      endpointUrl,
    };
  } catch (err) {
    return {
      ok: false,
      sellerUrl: checkedSeller.normalizedUrl,
      verdict: 'error',
      payees: [],
      verifiedPayees: [],
      endpointUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Adapts Fizzl's `x402-doctor.fizzl.eu` badge endpoint into the standard
 * `PayeeVerificationProvider` contract for `evaluatePayeeVerificationGate()`.
 */
export function createX402DoctorPayeeVerificationProvider(options: {
  baseUrl?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
} = {}): PayeeVerificationProvider {
  const checked = validateFacilitatorUrl(options.baseUrl ?? FIZZL_X402_DOCTOR_BASE_URL, {
    allowLoopback: options.allowLoopback,
  });
  if (!checked.ok) {
    throw new Error(`Invalid x402 Doctor endpoint URL: ${checked.error}`);
  }
  return {
    name: 'fizzl-x402-doctor',
    async checkPayee(req: PayeeVerificationRequest): Promise<PayeeVerificationResponse> {
      const badgeId = req.agentToken || req.payTo;
      const res = await probeX402DoctorBadge({
        badge: badgeId,
        baseUrl: checked.normalizedUrl,
        allowLoopback: options.allowLoopback,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
      });
      const checkedAt = new Date().toISOString();
      if (!res.ok) {
        return {
          verdict: 'UNVERIFIED',
          badgeValid: false,
          provider: 'fizzl-x402-doctor',
          reasons: res.issues,
          checkedAt,
        };
      }
      if (!res.valid) {
        return {
          verdict: 'NO_MATCH',
          badgeValid: false,
          provider: 'fizzl-x402-doctor',
          reasons: res.issues.length > 0 ? res.issues : ['Badge reported invalid by x402 Doctor.'],
          checkedAt,
        };
      }
      const payToLower = req.payTo.toLowerCase();
      const walletMatches =
        res.agentWallet?.toLowerCase() === payToLower ||
        res.owner?.toLowerCase() === payToLower ||
        (res.externalKey?.stillBound === true && res.externalKey.address?.toLowerCase() === payToLower);

      if (!walletMatches || res.card === 'mismatch') {
        return {
          verdict: 'NO_MATCH',
          badgeValid: res.valid,
          ...(res.agentUri ? { matchedLegalName: res.agentUri } : {}),
          provider: 'fizzl-x402-doctor',
          reasons: [
            ...res.issues,
            !walletMatches ? `Payee ${req.payTo} does not match badge wallet or bound CIS-8 key.` : 'Agent card mismatch.',
          ],
          checkedAt,
        };
      }
      if (res.card === 'unread') {
        return {
          verdict: 'CLOSE_MATCH',
          badgeValid: true,
          ...(res.agentUri ? { matchedLegalName: res.agentUri } : {}),
          provider: 'fizzl-x402-doctor',
          reasons: ['Badge valid and payee matches, but agent card could not be read (card=unread).'],
          checkedAt,
        };
      }
      return {
        verdict: 'MATCH',
        badgeValid: true,
        ...(res.agentUri ? { matchedLegalName: res.agentUri } : {}),
        provider: 'fizzl-x402-doctor',
        reasons: [],
        checkedAt,
      };
    },
  };
}

export interface PayOnceReservationInput {
  network: string;
  invoiceId: string;
  payTo: string;
  asset: string;
  amount: string;
}

export interface PayOnceLedgerRecord extends PayOnceReservationInput {
  idempotencyKey: string;
  status: 'reserved' | 'settled';
  reservedAt: string;
  settledAt?: string;
  txHash?: string;
  reservationToken?: string;
  /** Persisted before dispatch. A reserved row with this flag may already have been paid. */
  settlementStarted?: true;
}

export type PayOnceReserveResult =
  | { ok: true; idempotencyKey: string; record: PayOnceLedgerRecord; reservationToken: string }
  | { ok: false; code: typeof PAYABLE_ALREADY_PAID_CODE; idempotencyKey: string; existing: PayOnceLedgerRecord; error: string };

const PAY_ONCE_LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const PAY_ONCE_LOCK_TIMEOUT_MS = 10_000;
const PAY_ONCE_LOCK_POLL_MS = 10;
const PAY_ONCE_RENAME_RETRY_MS = 250;

function sleepPayOnceSyncMs(ms: number): void {
  Atomics.wait(PAY_ONCE_LOCK_SLEEP_BUF, 0, 0, ms);
}

// Only the successful reserve result conveys authority to mutate this attempt.
function publicLedgerRecord(rec: PayOnceLedgerRecord): PayOnceLedgerRecord {
  const { reservationToken: _token, ...view } = rec;
  return view;
}

export function validPayOnceTerms(input: PayOnceReservationInput): boolean {
  return [input.invoiceId, input.network, input.payTo, input.asset, input.amount]
    .every(value => typeof value === 'string' && value.trim().length > 0);
}

function parseAuthoritativePayOnceRecords(raw: string, filePath: string): Map<string, PayOnceLedgerRecord> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `PAY_ONCE_LEDGER_CORRUPT: Failed to parse ledger JSON at "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`PAY_ONCE_LEDGER_CORRUPT: Root ledger document at "${filePath}" must be a JSON object.`);
  }
  const recordsObj = (parsed as { records?: unknown }).records;
  if (!recordsObj || typeof recordsObj !== 'object' || Array.isArray(recordsObj)) {
    throw new Error(`PAY_ONCE_LEDGER_CORRUPT: Missing or invalid "records" map in ledger "${filePath}".`);
  }
  const out = new Map<string, PayOnceLedgerRecord>();
  for (const [key, value] of Object.entries(recordsObj as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`PAY_ONCE_LEDGER_CORRUPT: Invalid record for key "${key}" in ledger "${filePath}".`);
    }
    const rec = value as Record<string, unknown>;
    if (
      rec.idempotencyKey !== key ||
      typeof rec.invoiceId !== 'string' ||
      !rec.invoiceId ||
      typeof rec.network !== 'string' ||
      !rec.network ||
      typeof rec.payTo !== 'string' ||
      !rec.payTo ||
      typeof rec.asset !== 'string' ||
      !rec.asset ||
      typeof rec.amount !== 'string' ||
      !rec.amount ||
      (rec.status !== 'reserved' && rec.status !== 'settled') ||
      typeof rec.reservedAt !== 'string' ||
      !rec.reservedAt
    ) {
      throw new Error(`PAY_ONCE_LEDGER_CORRUPT: Malformed record fields for key "${key}" in ledger "${filePath}".`);
    }
    if (rec.status === 'settled' && (typeof rec.txHash !== 'string' || !rec.txHash)) {
      throw new Error(`PAY_ONCE_LEDGER_CORRUPT: Settled record "${key}" is missing txHash in ledger "${filePath}".`);
    }
    if (rec.txHash !== undefined && typeof rec.txHash !== 'string') {
      throw new Error(`PAY_ONCE_LEDGER_CORRUPT: Invalid txHash for key "${key}" in ledger "${filePath}".`);
    }
    if (rec.settledAt !== undefined && typeof rec.settledAt !== 'string') {
      throw new Error(`PAY_ONCE_LEDGER_CORRUPT: Invalid settledAt for key "${key}" in ledger "${filePath}".`);
    }
    if (rec.reservationToken !== undefined && typeof rec.reservationToken !== 'string') {
      throw new Error(`PAY_ONCE_LEDGER_CORRUPT: Invalid reservationToken for key "${key}" in ledger "${filePath}".`);
    }
    if (rec.settlementStarted !== undefined && rec.settlementStarted !== true) {
      throw new Error(`PAY_ONCE_LEDGER_CORRUPT: Invalid settlementStarted flag for key "${key}" in ledger "${filePath}".`);
    }
    out.set(key, {
      idempotencyKey: key,
      invoiceId: rec.invoiceId,
      network: rec.network,
      payTo: rec.payTo,
      asset: rec.asset,
      amount: rec.amount,
      status: rec.status,
      reservedAt: rec.reservedAt,
      ...(rec.settlementStarted === true ? { settlementStarted: true as const } : {}),
      ...(typeof rec.settledAt === 'string' ? { settledAt: rec.settledAt } : {}),
      ...(typeof rec.txHash === 'string' ? { txHash: rec.txHash } : {}),
      ...(typeof rec.reservationToken === 'string' ? { reservationToken: rec.reservationToken } : {}),
    });
  }
  return out;
}

export function computePayOnceIdempotencyKey(input: PayOnceReservationInput): string {
  return createHash('sha256')
    .update(
      `agent-os-pay-once-v1:${canonicalDecisionJson({
        network: input.network.trim(),
        invoiceId: input.invoiceId.trim(),
        payTo: input.payTo.trim(),
        asset: input.asset.trim(),
        amount: input.amount.trim(),
      })}`,
      'utf8',
    )
    .digest('hex');
}

/**
 * Durable pay-once invoice idempotency ledger preventing duplicate x402 payments
 * across retries, crashes, or multi-agent races (`PAYABLE_ALREADY_PAID`).
 */
export class PayOnceIdempotencyLedger {
  private readonly records = new Map<string, PayOnceLedgerRecord>();
  private readonly filePath?: string;

  constructor(options: { filePath?: string } = {}) {
    if (options.filePath) {
      this.filePath = resolve(options.filePath);
      if (existsSync(this.filePath) || existsSync(`${this.filePath}.lock`)) {
        this.withFileLock(() => {
          const diskRecords = this.readAuthoritativeRecordsLocked();
          this.syncLocalCache(diskRecords);
        });
      }
    }
  }

  private syncLocalCache(source: Map<string, PayOnceLedgerRecord>): void {
    this.records.clear();
    for (const [k, v] of source.entries()) {
      this.records.set(k, { ...v });
    }
  }

  private withFileLock<T>(fn: () => T): T {
    if (!this.filePath) {
      return fn();
    }
    const lockPath = `${this.filePath}.lock`;
    mkdirSync(dirname(this.filePath), { recursive: true });

    let acquiredLock = false;
    const deadline = Date.now() + PAY_ONCE_LOCK_TIMEOUT_MS;
    try {
      while (true) {
        try {
          const fd = openSync(lockPath, 'wx');
          // Mark ownership immediately after exclusive open so any write/close error still cleans up.
          acquiredLock = true;
          try {
            writeSync(fd, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }), null, 'utf8');
          } finally {
            closeSync(fd);
          }
          break;
        } catch (err: any) {
          const retryable =
            !acquiredLock &&
            (err?.code === 'EEXIST' ||
              (process.platform === 'win32' &&
                (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY')));
          if (!retryable) {
            throw err;
          }
          if (Date.now() >= deadline) {
            throw new Error(`PAY_ONCE_LEDGER_LOCK_TIMEOUT: Timed out waiting for ledger lock "${lockPath}".`);
          }
          sleepPayOnceSyncMs(PAY_ONCE_LOCK_POLL_MS);
        }
      }
      return fn();
    } finally {
      if (acquiredLock) {
        try {
          unlinkSync(lockPath);
        } catch (err: any) {
          if (err?.code !== 'ENOENT') {
            // Best-effort cleanup of owned lock; never mask primary result or error.
          }
        }
      }
    }
  }

  private readAuthoritativeRecordsLocked(): Map<string, PayOnceLedgerRecord> {
    if (!this.filePath || !existsSync(this.filePath)) {
      return new Map<string, PayOnceLedgerRecord>();
    }
    const raw = readFileSync(this.filePath, 'utf8');
    return parseAuthoritativePayOnceRecords(raw, this.filePath);
  }

  private writeAuthoritativeRecordsLocked(records: Map<string, PayOnceLedgerRecord>): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const serialized = JSON.stringify(
      {
        schemaVersion: '1.0',
        updatedAt: new Date().toISOString(),
        records: Object.fromEntries(records.entries()),
      },
      null,
      2,
    );
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    let createdTmp = false;
    try {
      const fd = openSync(tmpPath, 'wx');
      createdTmp = true;
      try {
        writeFileSync(fd, serialized, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const renameDeadline = Date.now() + PAY_ONCE_RENAME_RETRY_MS;
      while (true) {
        try {
          renameSync(tmpPath, this.filePath);
          createdTmp = false;
          break;
        } catch (err: any) {
          const retryable = err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES';
          if (!retryable || Date.now() >= renameDeadline) {
            throw err;
          }
          sleepPayOnceSyncMs(5);
        }
      }
    } finally {
      if (createdTmp) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }

  private mutateAuthoritative<T>(
    fn: (records: Map<string, PayOnceLedgerRecord>) => { result: T; dirty: boolean },
  ): T {
    if (!this.filePath) {
      const { result } = fn(this.records);
      return result;
    }
    return this.withFileLock(() => {
      const diskRecords = this.readAuthoritativeRecordsLocked();
      const { result, dirty } = fn(diskRecords);
      if (dirty) {
        this.writeAuthoritativeRecordsLocked(diskRecords);
      }
      this.syncLocalCache(diskRecords);
      return result;
    });
  }

  public reservePayable(input: PayOnceReservationInput): PayOnceReserveResult {
    if (!validPayOnceTerms(input)) {
      throw new Error('PAY_ONCE_INVALID_TERMS: Expected nonempty invoice, network, payee, asset and amount.');
    }
    const idempotencyKey = computePayOnceIdempotencyKey(input);
    return this.mutateAuthoritative<PayOnceReserveResult>((records) => {
      const existing = records.get(idempotencyKey);
      if (existing) {
        return {
          dirty: false,
          result: {
            ok: false,
            code: PAYABLE_ALREADY_PAID_CODE,
            idempotencyKey,
            existing: publicLedgerRecord(existing),
            error: `Invoice '${input.invoiceId}' for ${input.payTo} (${input.amount} ${input.asset}) is already ${existing.status}${existing.txHash ? ` (tx ${existing.txHash})` : ''}.`,
          },
        };
      }

      const reservationToken = randomUUID();
      const record: PayOnceLedgerRecord = {
        invoiceId: input.invoiceId,
        network: input.network,
        payTo: input.payTo,
        asset: input.asset,
        amount: input.amount,
        idempotencyKey,
        status: 'reserved',
        reservedAt: new Date().toISOString(),
        reservationToken,
      };
      records.set(idempotencyKey, record);
      return {
        dirty: true,
        result: { ok: true, idempotencyKey, record: publicLedgerRecord(record), reservationToken },
      };
    });
  }

  // The original key-only API is retained for in-memory ledgers. A durable
  // pre-upgrade row with no token has unknown ownership and must be reconciled.
  private ownsReservation(rec: PayOnceLedgerRecord, token?: string): boolean {
    if (!this.filePath && token === undefined) return true;
    return !!rec.reservationToken && rec.reservationToken === token;
  }

  /** Persist the start of settlement and release the lock before invoking the settlement callback. */
  public beginSettlement(idempotencyKey: string, reservationToken: string): boolean {
    return this.mutateAuthoritative<boolean>((records) => {
      const rec = records.get(idempotencyKey);
      if (!rec || rec.status !== 'reserved' || rec.settlementStarted ||
          !reservationToken || !this.ownsReservation(rec, reservationToken)) {
        return { dirty: false, result: false };
      }
      records.set(idempotencyKey, { ...rec, settlementStarted: true });
      return { dirty: true, result: true };
    });
  }

  /** File-backed callers must pass the token returned by their successful reserve. */
  public markSettled(
    idempotencyKey: string,
    txHash: string,
    reservationToken?: string,
  ): PayOnceLedgerRecord | null {
    return this.mutateAuthoritative<PayOnceLedgerRecord | null>((records) => {
      const rec = records.get(idempotencyKey);
      if (!rec) {
        return { dirty: false, result: null };
      }
      if (rec.status === 'settled') {
        // Preserve already-committed settlement txHash and timestamp immutably.
        return { dirty: false, result: publicLedgerRecord(rec) };
      }
      if (!this.ownsReservation(rec, reservationToken) || typeof txHash !== 'string' || !txHash.trim()) {
        return { dirty: false, result: null };
      }
      const updated: PayOnceLedgerRecord = {
        ...publicLedgerRecord(rec),
        status: 'settled',
        txHash,
        settledAt: new Date().toISOString(),
      };
      records.set(idempotencyKey, updated);
      return { dirty: true, result: publicLedgerRecord(updated) };
    });
  }

  /** Only a pre-dispatch reservation can be released. Durable callers must supply their token. */
  public releaseUnsentReservation(idempotencyKey: string, reservationToken?: string): boolean {
    return this.mutateAuthoritative<boolean>((records) => {
      const rec = records.get(idempotencyKey);
      if (!rec || rec.status !== 'reserved' || rec.settlementStarted ||
          !this.ownsReservation(rec, reservationToken)) {
        return { dirty: false, result: false };
      }
      records.delete(idempotencyKey);
      return { dirty: true, result: true };
    });
  }

  public listRecords(): PayOnceLedgerRecord[] {
    if (!this.filePath) {
      return Array.from(this.records.values(), publicLedgerRecord);
    }
    if (!existsSync(this.filePath) && !existsSync(`${this.filePath}.lock`)) {
      this.records.clear();
      return [];
    }
    return this.withFileLock(() => {
      const diskRecords = this.readAuthoritativeRecordsLocked();
      this.syncLocalCache(diskRecords);
      return Array.from(diskRecords.values(), publicLedgerRecord);
    });
  }
}
