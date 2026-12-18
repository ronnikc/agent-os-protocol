// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pre-spend x402 endpoint preflight inspector (`inspectX402Endpoint`).
 *
 * Safely probes an HTTP(S) resource before an agent signs or spends funds:
 * - Detects x401 credential gates (`PROOF-REQUEST`) and x402 v2 payment quotes (`PAYMENT-REQUIRED`)
 * - Validates Concordium `exact` quote structure, CAIP-2 network, base58 addresses, amount, and timeouts
 * - Optionally verifies the advertised sponsor against a facilitator's `/supported` endpoint
 * - Optionally checks PLT pause + allow/deny-list eligibility for `payTo`
 * - Optionally resolves the seller's Concordium identity credential, Agent Registry status, and ZK proof
 */

import { AccountAddress } from '@concordium/web-sdk';
import { HEADER } from '@proof.com/x401-node';
import {
  CONCORDIUM_MAINNET_CAIP2,
  CONCORDIUM_TESTNET_CAIP2,
} from '@x402/concordium';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequirements, SupportedResponse } from '@x402/core/types';
import {
  checkPltAccountEligibility,
  type PltAccountEligibility,
  type PltNodeReader,
} from './plt.js';
import {
  inspectSellerIdentity,
  type CounterpartyPolicyOptions,
  type SellerIdentityReport,
} from './proof-policy.js';
import {
  classifyX402BuyerProofHttpResponse,
  parseBuyerRequirementsFrom402,
  type X402BuyerProofHttpClassification,
  type X402BuyerRequirementsInfo,
  type X402PaymentRequiredLike,
} from './x402-buyer-requirements.js';

export interface X402QuotePreflight {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  feePayer?: string;
  maxTimeoutSeconds?: number;
  buyerProofRequired: string[];
  valid: boolean;
  issues: string[];
  warnings: string[];
  facilitatorVerified?: boolean;
  pltEligibility?: PltAccountEligibility;
  sellerIdentity?: SellerIdentityReport;
}

export interface X402PreflightReport {
  url: string;
  checkedAt: string;
  httpStatus: number;
  x401Required: boolean;
  x402Required: boolean;
  safeToPay: boolean;
  quotes: X402QuotePreflight[];
  /** Parsed top-level x402 `extensions["buyer-requirements"]` when advertised by the seller. */
  buyerRequirements?: X402BuyerRequirementsInfo;
  /** Structured #4767 buyer-proof refusal/outage classification (never inferred from status alone). */
  buyerProofError?: 'buyer_proof_required' | 'buyer_proof_invalid' | 'buyer_proof_verifier_unavailable';
  /** Actionable client hint derived from #4767 response classification. */
  buyerProofAction?: X402BuyerProofHttpClassification['action'];
  /** Raw `error` reason string returned on 402 `PaymentRequired.error` or 503 JSON body (unchanged). */
  errorReason?: string;
  /** Parsed `Retry-After` delay in seconds on HTTP 503 responses. */
  retryAfterSeconds?: number;
  /** Raw `Retry-After` header value when supplied on HTTP 503 responses. */
  retryAfterRaw?: string;
  issues: string[];
  warnings: string[];
}

export interface InspectX402Options {
  /** Optional facilitator base URL to cross-check `/supported` against quoted `feePayer` & `network`. */
  facilitatorUrl?: string;
  /** Optional headers (e.g. Authorization bearer token for invite-only endpoints). */
  headers?: Record<string, string>;
  /** Optional Concordium gRPC reader for PLT and account-credential checks. */
  node?: PltNodeReader & NonNullable<CounterpartyPolicyOptions['node']>;
  /** Optional Agent Registry lookup callback. */
  resolveAgentRegistration?: CounterpartyPolicyOptions['resolveAgentRegistration'];
  /** Optional seller ZK proof verifier (`/.well-known/concordium-proof.json`). */
  verifySellerZkProof?: CounterpartyPolicyOptions['verifySellerZkProof'];
  /** Allow http:// loopback URLs for local dev and automated tests (default: false). */
  allowLoopbackHttp?: boolean;
  /** Optional custom fetch implementation. */
  fetchFn?: typeof fetch;
  /** Optional timeout in milliseconds (default: 10_000). */
  timeoutMs?: number;
}

function isAllowedTargetUrl(parsed: URL, allowLoopbackHttp: boolean): boolean {
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === 'https:') return true;
  if (allowLoopbackHttp && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return true;
  }
  return false;
}

async function fetchFacilitatorSupported(
  facilitatorUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  allowLoopbackHttp: boolean,
): Promise<{ ok: boolean; supported?: SupportedResponse; error?: string }> {
  let base: URL;
  try {
    base = new URL(facilitatorUrl);
  } catch {
    return { ok: false, error: 'invalid_facilitator_url' };
  }
  if (!isAllowedTargetUrl(base, allowLoopbackHttp)) {
    return { ok: false, error: 'facilitator_https_required' };
  }
  const supportedUrl = `${base.href.replace(/\/$/, '')}/supported`;
  try {
    const res = await fetchImpl(supportedUrl, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, error: `facilitator_supported_http_${res.status}` };
    }
    const data = (await res.json()) as SupportedResponse;
    return { ok: true, supported: data };
  } catch {
    return { ok: false, error: 'facilitator_unreachable' };
  }
}

async function inspectSingleQuote(
  quote: PaymentRequirements,
  resourceUrl: string,
  supported: SupportedResponse | undefined,
  options: InspectX402Options,
): Promise<X402QuotePreflight> {
  const issues: string[] = [];
  const warnings: string[] = [];

  const isConcordiumNetwork =
    quote.network === CONCORDIUM_MAINNET_CAIP2 || quote.network === CONCORDIUM_TESTNET_CAIP2;
  if (quote.scheme !== 'exact') {
    issues.push(`Unsupported scheme "${quote.scheme}" (expected "exact")`);
  }
  if (!isConcordiumNetwork) {
    issues.push(`Unsupported Concordium CAIP-2 network "${quote.network}"`);
  }
  if (typeof quote.asset !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]{0,31}$/.test(quote.asset)) {
    issues.push(`Invalid asset identifier "${String(quote.asset)}"`);
  }
  if (typeof quote.amount !== 'string' || !/^[1-9][0-9]{0,19}$/.test(quote.amount)) {
    issues.push(`Invalid atomic amount "${String(quote.amount)}"`);
  }
  if (
    !Number.isInteger(quote.maxTimeoutSeconds) ||
    quote.maxTimeoutSeconds < 10 ||
    quote.maxTimeoutSeconds > 600
  ) {
    issues.push(`maxTimeoutSeconds (${String(quote.maxTimeoutSeconds)}) must be an integer between 10 and 600`);
  }

  let payToAddr: AccountAddress.Type | undefined;
  try {
    payToAddr = AccountAddress.fromBase58(quote.payTo);
  } catch {
    issues.push('payTo is not a valid Concordium base58 account address');
  }

  const feePayerRaw = typeof quote.extra?.feePayer === 'string' ? quote.extra.feePayer : undefined;
  let feePayerAddr: AccountAddress.Type | undefined;
  if (!feePayerRaw) {
    issues.push('Missing extra.feePayer sponsor address');
  } else {
    try {
      feePayerAddr = AccountAddress.fromBase58(feePayerRaw);
    } catch {
      issues.push('extra.feePayer is not a valid Concordium base58 account address');
    }
  }

  if (payToAddr && feePayerAddr && AccountAddress.isAlias(payToAddr, feePayerAddr)) {
    issues.push('payTo and extra.feePayer must be distinct Concordium accounts');
  }

  const buyerProofRaw = quote.extra?.buyerProof;
  const buyerProofRequired = Array.isArray(buyerProofRaw)
    ? buyerProofRaw.filter((p): p is string => typeof p === 'string')
    : [];
  if (buyerProofRequired.length > 0) {
    warnings.push(`Endpoint requires buyer ZK proof predicates: ${buyerProofRequired.join(', ')}`);
  }

  let facilitatorVerified: boolean | undefined;
  if (supported) {
    const matchedKind = (supported.kinds ?? []).some(
      (k) =>
        k.x402Version === 2 &&
        k.scheme === quote.scheme &&
        k.network === quote.network &&
        k.extra?.feePayer === feePayerRaw,
    );
    facilitatorVerified = matchedKind;
    if (!matchedKind) {
      issues.push('Facilitator /supported does not advertise this network and feePayer');
    }
  }

  let pltEligibility: PltAccountEligibility | undefined;
  if (options.node && payToAddr && quote.asset !== 'CCD') {
    pltEligibility = await checkPltAccountEligibility(options.node, quote.asset, payToAddr.address);
    if (!pltEligibility.eligible) {
      issues.push(`PLT ${quote.asset} preflight failed for payTo: ${pltEligibility.reason ?? 'ineligible'}`);
    }
  }

  let sellerIdentity: SellerIdentityReport | undefined;
  if (payToAddr && (options.node || options.resolveAgentRegistration || options.verifySellerZkProof)) {
    sellerIdentity = await inspectSellerIdentity(payToAddr.address, resourceUrl, {
      node: options.node,
      resolveAgentRegistration: options.resolveAgentRegistration,
      verifySellerZkProof: options.verifySellerZkProof,
      fetchFn: options.fetchFn,
      allowLoopbackHttp: options.allowLoopbackHttp,
    });
    if (sellerIdentity.status === 'expired') {
      issues.push('Seller Concordium identity credential is expired');
    } else if (sellerIdentity.status === 'not-read') {
      warnings.push('Could not verify seller Concordium identity credential');
    }
    if (sellerIdentity.proof && !sellerIdentity.proof.verified) {
      warnings.push(`Seller ZK proof not verified (${sellerIdentity.proof.reason ?? 'unverified'})`);
    }
  }

  return {
    scheme: quote.scheme,
    network: quote.network,
    asset: quote.asset,
    amount: quote.amount,
    payTo: quote.payTo,
    feePayer: feePayerRaw,
    maxTimeoutSeconds: quote.maxTimeoutSeconds,
    buyerProofRequired,
    valid: issues.length === 0,
    issues,
    warnings,
    ...(facilitatorVerified !== undefined ? { facilitatorVerified } : {}),
    ...(pltEligibility ? { pltEligibility } : {}),
    ...(sellerIdentity ? { sellerIdentity } : {}),
  };
}

/**
 * Safely probes an x402/x401 endpoint without signing or spending any funds.
 */
export async function inspectX402Endpoint(
  url: string,
  options: InspectX402Options = {},
): Promise<X402PreflightReport> {
  const checkedAt = new Date().toISOString();
  const issues: string[] = [];
  const warnings: string[] = [];
  const allowLoopback = Boolean(options.allowLoopbackHttp);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const fetchImpl = options.fetchFn ?? fetch;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      url,
      checkedAt,
      httpStatus: 0,
      x401Required: false,
      x402Required: false,
      safeToPay: false,
      quotes: [],
      issues: ['Invalid endpoint URL'],
      warnings,
    };
  }

  if (!isAllowedTargetUrl(parsed, allowLoopback)) {
    return {
      url: parsed.href,
      checkedAt,
      httpStatus: 0,
      x401Required: false,
      x402Required: false,
      safeToPay: false,
      quotes: [],
      issues: ['Endpoint must use HTTPS without embedded credentials or fragments'],
      warnings,
    };
  }

  let response: Response;
  try {
    response = await fetchImpl(parsed, {
      method: 'GET',
      headers: options.headers,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      url: parsed.href,
      checkedAt,
      httpStatus: 0,
      x401Required: false,
      x402Required: false,
      safeToPay: false,
      quotes: [],
      issues: [`Endpoint request failed: ${(err as Error).message}`],
      warnings,
    };
  }

  const x401Required = Boolean(response.headers.get(HEADER.PROOF_REQUEST));
  const paymentHeader = response.headers.get('PAYMENT-REQUIRED');
  const retryAfterHeader = response.headers.get('retry-after');

  // Read bounded error body (<= 16 KiB) ONLY for HTTP 503 so we distinguish
  // `buyer_proof_verifier_unavailable` from generic 503 outages without unbounded reads.
  let bounded503BodyText: string | null = null;
  if (response.status === 503) {
    try {
      const reader = response.body?.getReader();
      if (reader) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const remaining = 16_384 - total;
          if (remaining <= 0) {
            await reader.cancel();
            break;
          }
          if (value.byteLength > remaining) {
            chunks.push(value.subarray(0, remaining));
            total += remaining;
            await reader.cancel();
            break;
          }
          chunks.push(value);
          total += value.byteLength;
        }
        bounded503BodyText = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
      } else if (typeof response.text === 'function') {
        const raw = await response.text();
        bounded503BodyText = raw.slice(0, 16_384);
      }
    } catch {
      bounded503BodyText = null;
    }
  } else {
    await response.body?.cancel();
  }

  if (x401Required && response.status === 401) {
    warnings.push('Endpoint requires an x401 credential presentation before quoting payment');
    return {
      url: parsed.href,
      checkedAt,
      httpStatus: response.status,
      x401Required: true,
      x402Required: false,
      safeToPay: false,
      quotes: [],
      issues,
      warnings,
    };
  }

  if (response.status === 503) {
    const classified503 = classifyX402BuyerProofHttpResponse({
      httpStatus: 503,
      responseBodyText: bounded503BodyText,
      retryAfterHeader,
    });
    if (classified503?.kind === 'buyer_proof_verifier_unavailable') {
      issues.push(
        `Buyer-proof verifier temporarily unavailable (buyer_proof_verifier_unavailable)${classified503.retryAfterSeconds !== undefined ? `; retry after ${classified503.retryAfterSeconds}s` : ''}; preserve still-valid proof and recheck expiry, binding, and Spend Control before retrying.`,
      );
      return {
        url: parsed.href,
        checkedAt,
        httpStatus: 503,
        x401Required,
        x402Required: false,
        safeToPay: false,
        quotes: [],
        buyerProofError: 'buyer_proof_verifier_unavailable',
        buyerProofAction: classified503.action,
        errorReason: classified503.errorReason,
        ...(classified503.retryAfterSeconds !== undefined ? { retryAfterSeconds: classified503.retryAfterSeconds } : {}),
        ...(classified503.retryAfterRaw ? { retryAfterRaw: classified503.retryAfterRaw } : {}),
        issues,
        warnings,
      };
    }
    warnings.push(
      `Endpoint returned generic HTTP 503 Service Unavailable (distinct from buyer_proof_verifier_unavailable)${classified503 && 'retryAfterSeconds' in classified503 && classified503.retryAfterSeconds !== undefined ? `; retry after ${classified503.retryAfterSeconds}s` : ''}`,
    );
    return {
      url: parsed.href,
      checkedAt,
      httpStatus: 503,
      x401Required,
      x402Required: false,
      safeToPay: false,
      quotes: [],
      buyerProofAction: 'retry_service_unavailable',
      ...(classified503 && 'errorReason' in classified503 && classified503.errorReason ? { errorReason: classified503.errorReason } : {}),
      ...(classified503 && 'retryAfterSeconds' in classified503 && classified503.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: classified503.retryAfterSeconds }
        : {}),
      ...(classified503 && 'retryAfterRaw' in classified503 && classified503.retryAfterRaw
        ? { retryAfterRaw: classified503.retryAfterRaw }
        : {}),
      issues,
      warnings,
    };
  }

  if (response.status !== 402) {
    warnings.push(`Endpoint returned HTTP ${response.status} instead of 402 Payment Required`);
    return {
      url: parsed.href,
      checkedAt,
      httpStatus: response.status,
      x401Required,
      x402Required: false,
      safeToPay: false,
      quotes: [],
      issues,
      warnings,
    };
  }

  if (!paymentHeader || paymentHeader.length > 16_384) {
    issues.push('402 response is missing a bounded PAYMENT-REQUIRED header');
    return {
      url: parsed.href,
      checkedAt,
      httpStatus: 402,
      x401Required,
      x402Required: true,
      safeToPay: false,
      quotes: [],
      issues,
      warnings,
    };
  }

  let challenge;
  try {
    challenge = decodePaymentRequiredHeader(paymentHeader);
  } catch {
    issues.push('PAYMENT-REQUIRED header could not be decoded as x402 v2');
    return {
      url: parsed.href,
      checkedAt,
      httpStatus: 402,
      x401Required,
      x402Required: true,
      safeToPay: false,
      quotes: [],
      issues,
      warnings,
    };
  }

  if (challenge.x402Version !== 2) {
    issues.push(`Unsupported x402Version (${String(challenge.x402Version)}; expected 2)`);
  }
  if (challenge.resource?.url !== parsed.href) {
    issues.push(`Quoted resource URL "${String(challenge.resource?.url)}" does not match requested URL "${parsed.href}"`);
  }

  let supported: SupportedResponse | undefined;
  if (options.facilitatorUrl) {
    const facCheck = await fetchFacilitatorSupported(options.facilitatorUrl, fetchImpl, timeoutMs, allowLoopback);
    if (facCheck.ok) {
      supported = facCheck.supported;
    } else {
      issues.push(`Facilitator preflight failed: ${facCheck.error}`);
    }
  }

  const accepts = Array.isArray(challenge.accepts) ? challenge.accepts : [];
  if (accepts.length === 0) {
    issues.push('PAYMENT-REQUIRED header contains no payment quotes in accepts[]');
  }

  const buyerReqParsed = parseBuyerRequirementsFrom402(
    challenge as unknown as X402PaymentRequiredLike,
    {
      resourceUrl: parsed.href,
      facilitatorUrl: options.facilitatorUrl,
      allowLoopbackHttp: allowLoopback,
    },
  );
  let buyerRequirements: X402BuyerRequirementsInfo | undefined;
  if (buyerReqParsed.present) {
    if (buyerReqParsed.valid) {
      buyerRequirements = buyerReqParsed.info;
      warnings.push(
        `Seller requires x402 buyer-requirements facts [${buyerReqParsed.info.facts.join(', ')}] via ${buyerReqParsed.info.accepted.map((a) => `${a.proof}(${a.binding})`).join(', ')}`,
      );
    } else {
      issues.push(
        `Invalid x402 buyer-requirements extension (${buyerReqParsed.code}): ${buyerReqParsed.errors.join('; ')}`,
      );
    }
  }

  const rawChallengeError =
    typeof (challenge as unknown as Record<string, unknown>)?.error === 'string'
      ? String((challenge as unknown as Record<string, unknown>).error).trim()
      : undefined;
  const classified402 = classifyX402BuyerProofHttpResponse({
    httpStatus: 402,
    paymentRequiredError: rawChallengeError,
  });

  const quotes: X402QuotePreflight[] = [];
  for (const quote of accepts) {
    quotes.push(await inspectSingleQuote(quote, parsed.href, supported, options));
  }

  let buyerProofError: X402PreflightReport['buyerProofError'];
  let buyerProofAction: X402PreflightReport['buyerProofAction'];
  if (classified402?.kind === 'buyer_proof_required') {
    buyerProofError = 'buyer_proof_required';
    buyerProofAction = 'attach_proof';
    if (!buyerReqParsed.present) {
      issues.push(
        'Server returned 402 error "buyer_proof_required" without repeating the x402 "buyer-requirements" extension.',
      );
    }
    warnings.push('Seller refused payment due to missing buyer proof (buyer_proof_required); attach an accepted proof before paying.');
  } else if (classified402?.kind === 'buyer_proof_invalid') {
    buyerProofError = 'buyer_proof_invalid';
    buyerProofAction = 'do_not_resubmit_invalid_proof';
    if (!buyerReqParsed.present) {
      issues.push(
        'Server returned 402 error "buyer_proof_invalid" without repeating the x402 "buyer-requirements" extension.',
      );
    }
    issues.push('Seller rejected the submitted buyer proof (buyer_proof_invalid); do NOT blindly resubmit the same proof.');
  }

  // Keep quote validity separate from payment readiness: an explicit missing/invalid buyer-proof refusal is NOT safeToPay!
  const safeToPay =
    issues.length === 0 &&
    quotes.length > 0 &&
    quotes.some((q) => q.valid) &&
    buyerProofError !== 'buyer_proof_required' &&
    buyerProofError !== 'buyer_proof_invalid';

  return {
    url: parsed.href,
    checkedAt,
    httpStatus: 402,
    x401Required,
    x402Required: true,
    safeToPay,
    quotes,
    ...(buyerRequirements ? { buyerRequirements } : {}),
    ...(buyerProofError ? { buyerProofError } : {}),
    ...(buyerProofAction ? { buyerProofAction } : {}),
    ...(rawChallengeError ? { errorReason: rawChallengeError } : {}),
    issues,
    warnings,
  };
}
