// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pluggable x402 Facilitator Registry (`@agent-os-protocol/concordium-commerce` — Phase 16 / AO-16B).
 *
 * Keeps `self-hosted` (`agent-os facilitator`) as the default while supporting opt-in
 * community/partner sponsored facilitators (such as Fizzl on Concordium Mainnet & Testnet)
 * and custom HTTPS URLs verified via SSRF guard + `GET /supported` preflight.
 *
 * Non-custodial guarantee:
 *  `@x402/concordium` signatures and Agent OS `DecisionReceipt`s bind strictly to
 *  `payTo`, `asset`, `amount`, `network`, and `feePayer`. A third-party facilitator
 *  never touches private keys and cannot redirect funds — only liveness/sponsorship caps apply.
 */

import {
  computeRequestTermsDigest,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';

export type FacilitatorPresetId =
  | 'self-hosted'
  | 'fizzl-mainnet-sponsored'
  | 'fizzl-testnet-sponsored'
  | 'custom';

export type FacilitatorTrustTier = 'first-party' | 'community-opt-in' | 'custom-operator';

export interface FacilitatorSponsorshipCaps {
  /** Total daily sponsored transactions across the facilitator (if enforced). */
  daily?: number;
  /** Per-buyer daily sponsored transaction cap (if enforced). */
  perBuyerDaily?: number;
  /** Free daily sponsored transactions per seller before seller-prepaid fees apply. */
  perSellerDailyFree?: number;
  /** Public URL where sellers inspect/top-up their prepaid fee balance. */
  feesUrl?: string;
}

export interface FacilitatorOperatorMetadata {
  name: string;
  contact?: string;
  termsUrl?: string;
  transactionsUrl?: string;
  transactionsJsonUrl?: string;
  sponsorshipCaps?: FacilitatorSponsorshipCaps;
}

export interface FacilitatorPresetDefinition {
  id: FacilitatorPresetId;
  label: string;
  trustTier: FacilitatorTrustTier;
  optInRequired: boolean;
  sponsoredFees: boolean;
  network?: 'ccd:mainnet' | 'ccd:testnet';
  baseUrl?: string;
  supportedUrl?: string;
  operator?: FacilitatorOperatorMetadata;
  description: string;
}

export const BUILTIN_FACILITATOR_PRESETS: readonly FacilitatorPresetDefinition[] = [
  {
    id: 'self-hosted',
    label: 'Self-Hosted Facilitator (Default)',
    trustTier: 'first-party',
    optInRequired: false,
    sponsoredFees: false,
    description:
      'Run your own non-custodial Concordium x402 facilitator (`agent-os facilitator`) or use the seller-advertised facilitator URL.',
  },
  {
    id: 'fizzl-mainnet-sponsored',
    label: 'Fizzl Sponsored Facilitator — Concordium Mainnet (Community Opt-In)',
    trustTier: 'community-opt-in',
    optInRequired: true,
    sponsoredFees: true,
    network: 'ccd:mainnet',
    baseUrl: 'https://checkout.fizzl.eu',
    supportedUrl: 'https://checkout.fizzl.eu/supported',
    operator: {
      name: 'Fizzl',
      transactionsUrl: 'https://checkout.fizzl.eu/transactions',
      transactionsJsonUrl: 'https://checkout.fizzl.eu/transactions.json',
      sponsorshipCaps: {
        daily: 25,
        perSellerDailyFree: 3,
      },
    },
    description:
      'Community opt-in Concordium Mainnet x402 facilitator sponsoring gas fees for CCD & PLT (@x402/concordium 2.31.0) with Agent Registry payTo verification and public /transactions audit explorer.',
  },
  {
    id: 'fizzl-testnet-sponsored',
    label: 'Fizzl Sponsored Facilitator — Concordium Testnet (Community Opt-In)',
    trustTier: 'community-opt-in',
    optInRequired: true,
    sponsoredFees: true,
    network: 'ccd:testnet',
    baseUrl: 'https://ccd-facilitator.fizzl.eu',
    supportedUrl: 'https://ccd-facilitator.fizzl.eu/supported',
    operator: {
      name: 'Fizzl (Testnet)',
      transactionsUrl: 'https://ccd-facilitator.fizzl.eu/transactions',
      transactionsJsonUrl: 'https://ccd-facilitator.fizzl.eu/transactions.json',
      sponsorshipCaps: {
        daily: 50,
      },
    },
    description:
      'Community opt-in Concordium Testnet x402 facilitator for staging/rehearsals with sponsored gas fees and public /transactions audit explorer.',
  },
];

const PRIVATE_OR_METADATA_HOST_RE =
  /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1|.*\.local|.*\.internal)$/i;

export function validateFacilitatorUrl(
  rawUrl: string,
  options?: { allowLoopback?: boolean },
): { ok: true; normalizedUrl: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: `Invalid facilitator URL: ${rawUrl}` };
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';

  if (parsed.protocol === 'http:') {
    if (!(options?.allowLoopback && isLoopback)) {
      return { ok: false, error: 'Facilitator URL must use HTTPS (plain HTTP blocked outside opt-in loopback tests).' };
    }
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, error: `Unsupported facilitator URL scheme: ${parsed.protocol}` };
  }

  if (PRIVATE_OR_METADATA_HOST_RE.test(host)) {
    if (!(options?.allowLoopback && isLoopback)) {
      return { ok: false, error: `SSRF guard blocked private, link-local, or metadata host: ${host}` };
    }
  }

  return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') };
}

export interface ResolvedFacilitatorSelection {
  ok: true;
  presetId: FacilitatorPresetId;
  trustTier: FacilitatorTrustTier;
  optInRequired: boolean;
  sponsoredFees: boolean;
  baseUrl?: string;
  supportedUrl?: string;
  network?: 'ccd:mainnet' | 'ccd:testnet';
  operator?: FacilitatorOperatorMetadata;
}

export function resolveFacilitatorSelection(
  selector?: string,
  options?: { allowLoopback?: boolean },
): ResolvedFacilitatorSelection | { ok: false; error: string } {
  const raw = (selector ?? 'self-hosted').trim();
  if (!raw || raw === 'self-hosted') {
    const def = BUILTIN_FACILITATOR_PRESETS[0];
    return {
      ok: true,
      presetId: 'self-hosted',
      trustTier: def.trustTier,
      optInRequired: false,
      sponsoredFees: false,
    };
  }

  const preset = BUILTIN_FACILITATOR_PRESETS.find((p) => p.id === raw);
  if (preset) {
    return {
      ok: true,
      presetId: preset.id,
      trustTier: preset.trustTier,
      optInRequired: preset.optInRequired,
      sponsoredFees: preset.sponsoredFees,
      baseUrl: preset.baseUrl,
      supportedUrl: preset.supportedUrl,
      network: preset.network,
      operator: preset.operator ? structuredClone(preset.operator) : undefined,
    };
  }

  // Custom HTTPS URL
  const checked = validateFacilitatorUrl(raw, options);
  if (!checked.ok) return checked;
  const baseUrl = checked.normalizedUrl.endsWith('/supported')
    ? checked.normalizedUrl.slice(0, -'/supported'.length)
    : checked.normalizedUrl;

  return {
    ok: true,
    presetId: 'custom',
    trustTier: 'custom-operator',
    optInRequired: true,
    sponsoredFees: false,
    baseUrl,
    supportedUrl: `${baseUrl}/supported`,
  };
}

export interface FacilitatorSupportedKind {
  scheme: string;
  network: string;
  feePayer?: string;
  assets?: string[];
}

export interface FacilitatorProbeResult {
  ok: boolean;
  baseUrl: string;
  supportedUrl: string;
  httpStatus?: number;
  kinds: FacilitatorSupportedKind[];
  operator?: FacilitatorOperatorMetadata;
  error?: string;
}

function parseOperatorMetadata(raw: unknown): FacilitatorOperatorMetadata | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined;
  if (!name) return undefined;

  const capsRaw = obj.sponsorshipCaps && typeof obj.sponsorshipCaps === 'object'
    ? (obj.sponsorshipCaps as Record<string, unknown>)
    : undefined;

  const sponsorshipCaps: FacilitatorSponsorshipCaps | undefined = capsRaw
    ? {
        ...(typeof capsRaw.daily === 'number' ? { daily: capsRaw.daily } : {}),
        ...(typeof capsRaw.perBuyerDaily === 'number' ? { perBuyerDaily: capsRaw.perBuyerDaily } : {}),
        ...(typeof capsRaw.perSellerDailyFree === 'number' ? { perSellerDailyFree: capsRaw.perSellerDailyFree } : {}),
        ...(typeof capsRaw.feesUrl === 'string' && capsRaw.feesUrl.trim() ? { feesUrl: capsRaw.feesUrl.trim() } : {}),
      }
    : undefined;

  return {
    name,
    ...(typeof obj.contact === 'string' && obj.contact.trim() ? { contact: obj.contact.trim() } : {}),
    ...(typeof obj.termsUrl === 'string' && obj.termsUrl.trim() ? { termsUrl: obj.termsUrl.trim() } : {}),
    ...(typeof obj.transactionsUrl === 'string' && obj.transactionsUrl.trim()
      ? { transactionsUrl: obj.transactionsUrl.trim() }
      : {}),
    ...(typeof obj.transactionsJsonUrl === 'string' && obj.transactionsJsonUrl.trim()
      ? { transactionsJsonUrl: obj.transactionsJsonUrl.trim() }
      : {}),
    ...(sponsorshipCaps && Object.keys(sponsorshipCaps).length > 0 ? { sponsorshipCaps } : {}),
  };
}

/**
 * Probe `GET <baseUrl>/supported` over SSRF-guarded HTTPS to discover supported
 * Concordium networks, `feePayer` addresses, and optional `operator` metadata.
 */
export async function probeFacilitatorSupported(
  baseUrl: string,
  options?: { allowLoopback?: boolean; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<FacilitatorProbeResult> {
  const checked = validateFacilitatorUrl(baseUrl, options);
  if (!checked.ok) {
    return { ok: false, baseUrl, supportedUrl: `${baseUrl}/supported`, kinds: [], error: checked.error };
  }
  const cleanBase = checked.normalizedUrl.endsWith('/supported')
    ? checked.normalizedUrl.slice(0, -'/supported'.length)
    : checked.normalizedUrl;
  const supportedUrl = `${cleanBase}/supported`;

  const fetchFn = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(supportedUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(options?.timeoutMs ?? 8_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        baseUrl: cleanBase,
        supportedUrl,
        httpStatus: res.status,
        kinds: [],
        error: `Facilitator /supported returned HTTP ${res.status}`,
      };
    }
    const payload = (await res.json()) as {
      kinds?: Array<{ scheme?: string; network?: string; extra?: { feePayer?: string; assets?: string[] } }>;
      operator?: unknown;
    };
    const kinds: FacilitatorSupportedKind[] = Array.isArray(payload.kinds)
      ? payload.kinds
          .filter((k) => typeof k?.scheme === 'string' && typeof k?.network === 'string')
          .map((k) => ({
            scheme: String(k.scheme),
            network: String(k.network),
            ...(typeof k.extra?.feePayer === 'string' ? { feePayer: k.extra.feePayer } : {}),
            ...(Array.isArray(k.extra?.assets) ? { assets: k.extra.assets.map(String) } : {}),
          }))
      : [];
    const operator = parseOperatorMetadata(payload.operator);
    return {
      ok: kinds.length > 0,
      baseUrl: cleanBase,
      supportedUrl,
      httpStatus: res.status,
      kinds,
      ...(operator ? { operator } : {}),
      ...(kinds.length === 0 ? { error: 'Facilitator /supported returned zero supported kinds.' } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      baseUrl: cleanBase,
      supportedUrl,
      kinds: [],
      error: `Failed to probe facilitator /supported: ${(err as Error).message}`,
    };
  }
}

export interface FacilitatorTransactionRecord {
  txHash: string;
  memo?: string;
  payTo?: string;
  payeeIdentityProvider?: string;
  asset?: string;
  amount?: string;
  network?: string;
  explorerUrl?: string;
  timestamp?: string;
  /** Optional `fizzl-fzdl-v1` delivery proof envelope carried in `/transactions.json`. */
  delivery?: Record<string, unknown>;
}

export interface ReconcileFacilitatorTransactionsResult {
  ok: boolean;
  matched: boolean;
  record?: FacilitatorTransactionRecord;
  totalInspected: number;
  error?: string;
}

/**
 * Read-only reconciliation against a facilitator's public `/transactions.json` feed
 * (e.g., `https://checkout.fizzl.eu/transactions.json`) matching by `txHash` or
 * `decisionReceiptDigest` embedded in the on-chain memo.
 */
export async function reconcileFacilitatorTransactions(
  transactionsJsonUrl: string,
  match: { txHash?: string; memoDigest?: string; payTo?: string },
  options?: { allowLoopback?: boolean; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<ReconcileFacilitatorTransactionsResult> {
  const checked = validateFacilitatorUrl(transactionsJsonUrl, options);
  if (!checked.ok) {
    return { ok: false, matched: false, totalInspected: 0, error: checked.error };
  }
  const fetchFn = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(checked.normalizedUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(options?.timeoutMs ?? 8_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        matched: false,
        totalInspected: 0,
        error: `Facilitator transactions feed returned HTTP ${res.status}`,
      };
    }
    const raw = (await res.json()) as unknown;
    const rawObj = raw && typeof raw === 'object' ? (raw as { transactions?: unknown[]; items?: unknown[] }) : undefined;
    const list: Array<Record<string, unknown>> = Array.isArray(raw)
      ? raw
      : rawObj && Array.isArray(rawObj.transactions)
        ? (rawObj.transactions as Array<Record<string, unknown>>)
        : rawObj && Array.isArray(rawObj.items)
          ? (rawObj.items as Array<Record<string, unknown>>)
          : [];

    const wantHash = match.txHash?.trim().toLowerCase();
    const wantMemo = match.memoDigest?.trim().toLowerCase();
    const wantPayTo = match.payTo?.trim();

    for (const item of list) {
      const txHash = String(item.txHash ?? item.tx ?? item.hash ?? item.transactionHash ?? '').trim();
      const memo = typeof item.memo === 'string' ? item.memo : undefined;
      const payTo =
        typeof item.payTo === 'string'
          ? item.payTo
          : typeof item.to === 'string'
            ? item.to
            : typeof item.recipient === 'string'
              ? item.recipient
              : undefined;
      const timestamp =
        typeof item.timestamp === 'string'
          ? item.timestamp
          : typeof item.time === 'string'
            ? item.time
            : undefined;

      const hashMatches = wantHash ? txHash.toLowerCase() === wantHash : true;
      const memoMatches = wantMemo ? Boolean(memo && memo.toLowerCase().includes(wantMemo)) : true;
      const payToMatches = wantPayTo ? payTo === wantPayTo : true;

      if ((wantHash || wantMemo) && hashMatches && memoMatches && payToMatches) {
        const baseExplorer = checked.normalizedUrl.replace(/\.json$/i, '');
        return {
          ok: true,
          matched: true,
          totalInspected: list.length,
          record: {
            txHash,
            ...(memo ? { memo } : {}),
            ...(payTo ? { payTo } : {}),
            ...(typeof item.payeeIdentityProvider === 'string'
              ? { payeeIdentityProvider: item.payeeIdentityProvider }
              : typeof item.identityProvider === 'string'
                ? { payeeIdentityProvider: item.identityProvider }
                : {}),
            ...(typeof item.asset === 'string' ? { asset: item.asset } : {}),
            ...(typeof item.amount === 'string' ? { amount: item.amount } : {}),
            ...(typeof item.network === 'string' ? { network: item.network } : {}),
            explorerUrl:
              typeof item.url === 'string' ? item.url : txHash ? `${baseExplorer}/${txHash}` : baseExplorer,
            ...(timestamp ? { timestamp } : {}),
            ...(item.delivery && typeof item.delivery === 'object'
              ? { delivery: item.delivery as Record<string, unknown> }
              : {}),
          },
        };
      }
    }

    return { ok: true, matched: false, totalInspected: list.length };
  } catch (err) {
    return {
      ok: false,
      matched: false,
      totalInspected: 0,
      error: `Failed to read facilitator transactions feed: ${(err as Error).message}`,
    };
  }
}

export const OPEN_PROTOCOL_MANDATE_REFUSAL_CODES = [
  'MANDATE_REVOKED',
  'SPEND_CAP_EXCEEDED',
  'APPROVAL_REQUIRED',
  'TERMS_DIGEST_MISMATCH',
  'INVALID_DECISION_RECEIPT',
  'DELEGATION_CHAIN_REVOKED',
  'DELEGATION_ATTENUATION_VIOLATION',
] as const;

export const X402_DECISION_RECEIPT_EXTENSION_KEY = 'agent-os-decision-receipt' as const;

export interface X402PaymentApprovalTermsInput {
  network: string;
  payer: string;
  payTo: string;
  asset: string;
  amount: string;
  ticket: string;
  mandateRef?: string;
}

export interface X402DecisionReceiptTermsEnvelope {
  title: 'x402 payment';
  category: 'payment';
  mandate_ref?: string;
  terms: {
    network: string;
    payer: string;
    payTo: string;
    asset: string;
    amount: string;
    ticket: string;
  };
  termsDigest: string;
}

/**
 * Builds the canonical Open Protocol v1.0 structured-terms approval envelope and
 * `terms_digest` for owner-approved x402 payments accepted by conforming Concordium
 * facilitators (e.g. Fizzl `/prepare` `extensions["agent-os-decision-receipt"]`).
 */
export function buildX402DecisionReceiptTerms(
  input: X402PaymentApprovalTermsInput,
): X402DecisionReceiptTermsEnvelope {
  const mandateRef = input.mandateRef?.trim();
  const terms = {
    network: input.network,
    payer: input.payer,
    payTo: input.payTo,
    asset: input.asset,
    amount: input.amount,
    ticket: input.ticket,
  };
  const envelope = {
    title: 'x402 payment' as const,
    category: 'payment' as const,
    ...(mandateRef ? { mandate_ref: mandateRef } : {}),
    terms,
  };
  return {
    ...envelope,
    termsDigest: computeRequestTermsDigest(envelope),
  };
}

export interface FacilitatorDecisionReceiptExtensionPayload {
  receipt: DecisionReceipt;
  ownerProof?: unknown;
}

/**
 * Wraps an operator-signed Open Protocol v1.0 `DecisionReceipt` (and optional owner ZK/adult proof)
 * into the x402 `/prepare` `extensions` map (`extensions["agent-os-decision-receipt"]`).
 */
export function buildFacilitatorDecisionReceiptExtension(
  input: FacilitatorDecisionReceiptExtensionPayload,
): { [X402_DECISION_RECEIPT_EXTENSION_KEY]: FacilitatorDecisionReceiptExtensionPayload } {
  return {
    [X402_DECISION_RECEIPT_EXTENSION_KEY]: {
      receipt: input.receipt,
      ...(input.ownerProof !== undefined ? { ownerProof: input.ownerProof } : {}),
    },
  };
}

export type OpenProtocolMandateRefusalCode = (typeof OPEN_PROTOCOL_MANDATE_REFUSAL_CODES)[number];

const OPEN_PROTOCOL_MANDATE_REFUSAL_SET = new Set<string>(OPEN_PROTOCOL_MANDATE_REFUSAL_CODES);

/**
 * Normalizes a structured facilitator `reasonCode` (Open Protocol v1.0) into a canonical
 * mandate refusal code when present, avoiding brittle free-text error parsing.
 */
export function normalizeOpenProtocolMandateRefusalCode(
  code?: string,
): OpenProtocolMandateRefusalCode | undefined {
  const normalized = (code ?? '').trim().toUpperCase();
  if (!normalized || !OPEN_PROTOCOL_MANDATE_REFUSAL_SET.has(normalized)) {
    return undefined;
  }
  return normalized as OpenProtocolMandateRefusalCode;
}

export interface FacilitatorCapFallbackAdvice {
  capReached: boolean;
  recommendedFallback: 'self-hosted' | 'seller-prepaid-fees' | 'none';
  /** Canonical Open Protocol v1.0 mandate refusal code when the facilitator refused due to operator policy/mandate rather than sponsorship cap. */
  mandateRefusalCode?: OpenProtocolMandateRefusalCode;
  message: string;
  feesUrl?: string;
}

/**
 * Evaluate a failed sponsored settlement response and surface clear fallback guidance
 * when a community facilitator hits its daily or free-seller sponsorship cap.
 */
export function evaluateFacilitatorCapFallback(params: {
  httpStatus: number;
  errorText: string;
  /** Structured x402 /settle refusal code (may be returned on HTTP 200 per x402 spec). */
  errorReason?: string;
  /** Canonical Open Protocol v1.0 `reasonCode` (e.g. `MANDATE_REVOKED`, `SPEND_CAP_EXCEEDED`, `APPROVAL_REQUIRED`). */
  reasonCode?: string;
  presetId: FacilitatorPresetId;
  operator?: FacilitatorOperatorMetadata;
}): FacilitatorCapFallbackAdvice {
  const mandateRefusalCode =
    normalizeOpenProtocolMandateRefusalCode(params.reasonCode) ??
    normalizeOpenProtocolMandateRefusalCode(params.errorReason);
  if (mandateRefusalCode) {
    return {
      capReached: false,
      recommendedFallback: 'none',
      mandateRefusalCode,
      message: `Facilitator refused settlement under Open Protocol v1.0 mandate policy (${mandateRefusalCode}); do not fail over to another facilitator.`,
    };
  }

  const lower = (params.errorText ?? '').toLowerCase();
  const reasonLower = (params.errorReason ?? '').trim().toLowerCase();

  const isSellerFeeCreditNeeded =
    reasonLower === 'seller_fee_credit_needed' || lower.includes('seller_fee_credit_needed');
  const isStructuredLimit =
    reasonLower.endsWith('_limit') || /\b[a-z0-9_]+_limit\b/.test(lower);

  const isCap =
    params.httpStatus === 429 ||
    isSellerFeeCreditNeeded ||
    isStructuredLimit ||
    lower.includes('cap') ||
    lower.includes('quota') ||
    lower.includes('daily limit') ||
    lower.includes('sponsor_cap_exceeded') ||
    lower.includes('prepay');

  if (!isCap) {
    return {
      capReached: false,
      recommendedFallback: 'none',
      message: 'Settlement failure was not caused by sponsorship cap exhaustion.',
    };
  }

  const feesUrl = params.operator?.sponsorshipCaps?.feesUrl;
  if (
    isSellerFeeCreditNeeded ||
    (feesUrl && (lower.includes('seller') || lower.includes('prepay') || lower.includes('deposit')))
  ) {
    return {
      capReached: true,
      recommendedFallback: 'seller-prepaid-fees',
      ...(feesUrl ? { feesUrl } : {}),
      message: feesUrl
        ? `Free daily seller sponsorship cap reached on ${params.presetId}. Seller can top up prepaid fees at ${feesUrl}, or switch to the self-hosted facilitator.`
        : `Free daily seller sponsorship cap reached on ${params.presetId} (seller_fee_credit_needed). Seller should top up prepaid fees with the facilitator or switch to the self-hosted facilitator.`,
    };
  }

  return {
    capReached: true,
    recommendedFallback: 'self-hosted',
    ...(feesUrl ? { feesUrl } : {}),
    message: `Daily sponsorship cap reached on ${params.presetId}${reasonLower ? ` (${reasonLower})` : ''}. Switch to the self-hosted facilitator (\`--facilitator self-hosted\`) or settle with user-paid CCD gas.`,
  };
}
