// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.10 — Fizzl Pay Sponsored x402 Adapter (`POST https://buy.fizzl.eu/v1/pay`)
 * and x402 Forge (`https://forge.fizzl.eu`) Integration.
 *
 * Key design guarantees:
 * - Routes via `POST https://buy.fizzl.eu/v1/pay` carrying encoded allowlisted `https://forge.fizzl.eu/*`
 *   target URL & HTTP method (never rewrites to `?format=quote` or `/invoke`).
 * - Strictly separates tool input payload (e.g., CCD converter input `1 CCD` -> `1,000,000 microCCD`)
 *   from quoted call price (e.g., `50000` microCCD).
 * - Correlates Dual-Leg receipts on one order record:
 *     Leg 1: Buyer -> Fizzl Pay (Concordium CCD, `ccd:mainnet` / `ccd:testnet`)
 *     Leg 2: Fizzl Pay -> Forge (Base USDC, `eip155:8453`)
 * - Uses `PreDispatchOrderJournal` before Leg 1 broadcast and holds uncertain Leg 1 or Leg 2 states
 *   without automatic resend (preventing double-pay on lost HTTP responses).
 * - Offline/mock-friendly via injected `fetchImpl` — ZERO live Mainnet expenditure in CI/tests.
 */

import {
  assertEndpointAllowlisted,
  assertNoRedirectResponse,
  assertQuoteTermsUnchanged,
  computeImmutableOperationDigest,
  sha256Hex,
  toSpecCaip2Network,
  type ExternalX402AllowlistEntry,
  type ExternalX402Quote,
} from './external-x402-adapter.js';
import {
  computeDeterministicOrderRef,
  validateDualSignersBeforeDispatch,
  PreDispatchOrderJournal,
  type OrthogonalRecoveryStatus,
} from './order-recovery-guard.js';

export const FIZZL_PAY_ENDPOINT = 'https://buy.fizzl.eu/v1/pay';
export const FORGE_BASE_ORIGIN = 'https://forge.fizzl.eu';

export const FIZZL_PAY_ALLOWLIST: readonly ExternalX402AllowlistEntry[] = [
  {
    origin: 'https://buy.fizzl.eu',
    pathPrefix: '/v1/pay',
    methods: ['POST'],
  },
  {
    origin: 'https://forge.fizzl.eu',
    pathPrefix: '/',
    methods: ['GET', 'POST'],
  },
];

export interface CcdConverterFixtureInput {
  amountCcd: string;
  expectedMicroCcd: string;
  targetUrl: string;
  method: 'POST';
}

export const CCD_CONVERTER_FIXTURE: CcdConverterFixtureInput = {
  amountCcd: '1',
  expectedMicroCcd: '1000000',
  targetUrl: 'https://forge.fizzl.eu/v1/tools/ccd-converter',
  method: 'POST',
};

export interface DualLegOrderReceipt {
  orderRef: string;
  providerId: 'fizzl-pay';
  operationDigest: string;
  targetUrl: string;
  method: string;
  inputSummary: Record<string, unknown>;
  callPriceMicroCcd: string;
  leg1: {
    rail: string;
    payer: string;
    recipient: string;
    sponsor: string;
    txHash: string | null;
    status: 'not_submitted' | 'submitted_uncertain' | 'settled' | 'failed';
  };
  leg2: {
    rail: 'eip155:8453';
    asset: 'USDC';
    merchant: string;
    txHash: string | null;
    status: 'not_started' | 'submitted_uncertain' | 'settled' | 'failed';
  };
  deliveryStatus: 'pending' | 'delivered' | 'delayed_hold' | 'failed';
  recoveryStatus: OrthogonalRecoveryStatus | 'hold_do_not_resend';
  duplicateBroadcastBlocked: boolean;
  result?: unknown;
  holdReason?: string;
}

export interface MinimalFetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export type MinimalFetchFn = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: 'error';
  },
) => Promise<MinimalFetchResponse>;

export function isFizzlOrForgeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === 'buy.fizzl.eu' || host === 'forge.fizzl.eu';
  } catch {
    return false;
  }
}

export interface PayCliResolvedRoute {
  mode: 'fizzl-pay-adapter' | 'native-x402';
  quoteEndpoint: string;
  quoteMethod: 'GET' | 'POST';
  invokeEndpoint: string;
  targetUrl?: string;
  targetMethod?: 'GET' | 'POST';
}

/**
 * Resolves CLI quote and invoke routes without corrupting external Fizzl Pay / Forge
 * URLs with native `?format=quote` or `/invoke` rewrites.
 */
export function resolvePayCliRoute(params: {
  serviceSlugOrUrl: string;
  lobbyOrigin: string;
  adapterFlag?: string;
  targetMethod?: 'GET' | 'POST';
}): PayCliResolvedRoute {
  const input = String(params.serviceSlugOrUrl || '').trim();
  const adapter = String(params.adapterFlag || '').trim().toLowerCase();
  const useFizzl = adapter === 'fizzl-pay' || isFizzlOrForgeUrl(input);

  if (useFizzl) {
    const targetUrl = /^https?:\/\//i.test(input)
      ? input
      : `${FORGE_BASE_ORIGIN}/${input.replace(/^\/+/, '')}`;
    const method = params.targetMethod ?? 'POST';
    assertEndpointAllowlisted(targetUrl, method, FIZZL_PAY_ALLOWLIST);
    return {
      mode: 'fizzl-pay-adapter',
      quoteEndpoint: FIZZL_PAY_ENDPOINT,
      quoteMethod: 'POST',
      invokeEndpoint: FIZZL_PAY_ENDPOINT,
      targetUrl,
      targetMethod: method,
    };
  }

  const normalizedOrigin = String(params.lobbyOrigin || '').replace(/\/+$/, '');
  const isUrl = /^https?:\/\//i.test(input);
  return {
    mode: 'native-x402',
    quoteEndpoint: isUrl
      ? `${input.replace(/\/+$/, '')}?format=quote`
      : `${normalizedOrigin}/x402/services/${encodeURIComponent(input)}?format=quote`,
    quoteMethod: 'GET',
    invokeEndpoint: isUrl
      ? input
      : `${normalizedOrigin}/x402/services/${encodeURIComponent(input)}/invoke`,
  };
}

export function convertCcdToMicroCcd(amountCcd: string): string {
  const trimmed = String(amountCcd || '').trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) {
    throw new Error(`INVALID_CCD_AMOUNT: '${amountCcd}' must be a non-negative decimal with up to 6 decimals.`);
  }
  const [whole, frac = ''] = trimmed.split('.');
  const padded = (frac + '000000').slice(0, 6);
  const micro = BigInt(whole) * 1_000_000n + BigInt(padded);
  return micro.toString();
}

export class FizzlPayAdapter {
  private readonly journal: PreDispatchOrderJournal;
  private readonly fetchImpl: MinimalFetchFn;
  private readonly payEndpoint: string;
  private readonly allowlist: readonly ExternalX402AllowlistEntry[];

  constructor(opts: {
    journal?: PreDispatchOrderJournal;
    fetchImpl: MinimalFetchFn;
    payEndpoint?: string;
    allowlist?: readonly ExternalX402AllowlistEntry[];
  }) {
    this.journal = opts.journal ?? PreDispatchOrderJournal.fizzlPay();
    this.fetchImpl = opts.fetchImpl;
    this.payEndpoint = opts.payEndpoint ?? FIZZL_PAY_ENDPOINT;
    this.allowlist = opts.allowlist ?? FIZZL_PAY_ALLOWLIST;
  }

  /**
   * Requests a quote from Fizzl Pay via `POST /v1/pay` carrying the encoded allowlisted
   * Forge target URL and HTTP method — never rewrites to `?format=quote` or `/invoke`.
   */
  async requestQuote(params: {
    targetUrl: string;
    method: 'GET' | 'POST';
    requestBody?: Record<string, unknown>;
    nowMs?: number;
  }): Promise<ExternalX402Quote> {
    assertEndpointAllowlisted(this.payEndpoint, 'POST', this.allowlist);
    const { url: validatedTarget, method } = assertEndpointAllowlisted(
      params.targetUrl,
      params.method,
      this.allowlist,
    );
    const bodyText = JSON.stringify(params.requestBody ?? {});
    const bodyHash = sha256Hex(bodyText);

    const response = await this.fetchImpl(this.payEndpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        mode: 'quote',
        targetUrl: validatedTarget.toString(),
        method,
        bodyHash,
        payload: params.requestBody ?? {},
      }),
      redirect: 'error',
    });

    assertNoRedirectResponse(response.status, response.headers.get('location'));
    if (response.status !== 200 && response.status !== 402) {
      throw new Error(`FIZZL_PAY_QUOTE_HTTP_${response.status}: Quote request failed.`);
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const recipient = String(payload.recipient || '').trim();
    const sponsor = String(payload.sponsor || '').trim();
    const expiresAt = String(payload.expiresAt || '').trim();
    const buyerDebitMicro = String(payload.callPriceMicroCcd || payload.buyerDebitMicro || '').trim();
    const caip2Network = toSpecCaip2Network(String(payload.network || 'ccd:mainnet'));

    if (!recipient || !sponsor || !expiresAt || !/^\d+$/.test(buyerDebitMicro)) {
      throw new Error('FIZZL_PAY_QUOTE_INCOMPLETE: Quote missing recipient, sponsor, expiresAt, or callPriceMicroCcd.');
    }

    const expMs = Date.parse(expiresAt);
    const nowMs = params.nowMs ?? Date.now();
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      throw new Error(`EXTERNAL_X402_QUOTE_EXPIRED: Quote expired at ${expiresAt}.`);
    }

    const operationDigest = computeImmutableOperationDigest({
      targetUrl: validatedTarget.toString(),
      method,
      bodyHash,
      caip2Network,
      recipient,
      sponsor,
      expiresAt,
      buyerDebitMicro,
    });

    return {
      providerId: 'fizzl-pay',
      targetUrl: validatedTarget.toString(),
      method,
      bodyHash,
      caip2Network,
      recipient,
      sponsor,
      expiresAt,
      buyerDebitMicro,
      priceDisplay: String(payload.priceDisplay || `${buyerDebitMicro} microCCD`),
      operationDigest,
      rawQuoteId: String(payload.quoteId || operationDigest.slice(0, 16)),
    };
  }

  /**
   * Executes a single paid request bound to `quote.operationDigest`.
   * Persists a pre-dispatch journal entry before Leg 1 broadcast and holds uncertain Leg 1 / Leg 2
   * responses without automatic resend.
   */
  async executePaidCall(params: {
    quote: ExternalX402Quote;
    payerAddress: string;
    requestBody?: Record<string, unknown>;
    /** Override terms to verify fail-closed drift detection when caller/server terms diverge. */
    invokeOverride?: Partial<{
      targetUrl: string;
      method: string;
      caip2Network: string;
      recipient: string;
      sponsor: string;
      expiresAt: string;
      buyerDebitMicro: string;
    }>;
    signerReadiness?: { buyerUnlocked: boolean; sponsorUnlocked: boolean; sponsorAddress: string };
    signLeg1: (operationDigest: string) => Promise<{ txHash: string; signatureHex: string }>;
    nowMs?: number;
  }): Promise<DualLegOrderReceipt> {
    const nowMs = params.nowMs ?? Date.now();
    const bodyText = JSON.stringify(params.requestBody ?? {});
    const bodyHash = sha256Hex(bodyText);

    const invokeTerms = {
      targetUrl: params.invokeOverride?.targetUrl ?? params.quote.targetUrl,
      method: params.invokeOverride?.method ?? params.quote.method,
      bodyHash,
      caip2Network: params.invokeOverride?.caip2Network ?? params.quote.caip2Network,
      recipient: params.invokeOverride?.recipient ?? params.quote.recipient,
      sponsor: params.invokeOverride?.sponsor ?? params.quote.sponsor,
      expiresAt: params.invokeOverride?.expiresAt ?? params.quote.expiresAt,
      buyerDebitMicro: params.invokeOverride?.buyerDebitMicro ?? params.quote.buyerDebitMicro,
    };

    assertEndpointAllowlisted(this.payEndpoint, 'POST', this.allowlist);
    assertEndpointAllowlisted(invokeTerms.targetUrl, invokeTerms.method, this.allowlist);
    assertQuoteTermsUnchanged(params.quote, invokeTerms, nowMs);

    const orderRef = computeDeterministicOrderRef({
      payerAddress: params.payerAddress,
      recipientAddress: invokeTerms.recipient,
      amountAtomic: invokeTerms.buyerDebitMicro,
      nonce: params.quote.operationDigest,
      network: invokeTerms.caip2Network,
    });

    const ready = validateDualSignersBeforeDispatch({
      buyerAddress: params.payerAddress, buyerUnlocked: params.signerReadiness?.buyerUnlocked === true,
      sponsorRequired: true, sponsorAddress: invokeTerms.sponsor,
      sponsorUnlocked: params.signerReadiness?.sponsorUnlocked === true && params.signerReadiness.sponsorAddress === invokeTerms.sponsor,
    });
    if (!ready.ok) throw new Error(ready.code);
    if (this.journal.get(orderRef)) throw new Error('DUPLICATE_DISPATCH_BLOCKED: Reconcile the original order.');
    const signed = await params.signLeg1(params.quote.operationDigest);
    assertQuoteTermsUnchanged(params.quote, invokeTerms, params.nowMs ?? Date.now());
    if (!/^[a-f0-9]{64}$/i.test(signed.txHash) || !/^[a-f0-9]{128}$/i.test(signed.signatureHex)) {
      throw new Error('FIZZL_INVALID_SIGNER_RESULT');
    }

    // Pre-dispatch journal prevents duplicate Leg 1 broadcast if user/agent retries.
    this.journal.recordBeforeBroadcast({
      orderRef,
      localTxHash: signed.txHash,
      network: invokeTerms.caip2Network,
      payerAddress: params.payerAddress,
      sponsorAddress: invokeTerms.sponsor,
    });

    try {
      const response = await this.fetchImpl(this.payEndpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-agent-os-order-ref': orderRef,
          'x-agent-os-operation-digest': params.quote.operationDigest,
        },
        body: JSON.stringify({
          mode: 'pay',
          quoteId: params.quote.rawQuoteId,
          operationDigest: params.quote.operationDigest,
          targetUrl: invokeTerms.targetUrl,
          method: invokeTerms.method,
          payload: JSON.parse(bodyText),
          leg1Proof: {
            network: invokeTerms.caip2Network,
            payer: params.payerAddress,
            recipient: invokeTerms.recipient,
            sponsor: invokeTerms.sponsor,
            buyerDebitMicro: invokeTerms.buyerDebitMicro,
            txHash: signed.txHash,
            signatureHex: signed.signatureHex,
          },
        }),
        redirect: 'error',
      });

      assertNoRedirectResponse(response.status, response.headers.get('location'));

      if (response.status === 202) {
        const body = (await response.json()) as Record<string, unknown>;
        if (body.status !== 'pending_base_usdc' || body.leg1TxHash !== signed.txHash) {
          throw new Error('FIZZL_UNCONFIRMED_LEG1');
        }
        this.journal.markFinalizedAwaitingDelivery(orderRef, { delayedHold: true });
        return {
          orderRef,
          providerId: 'fizzl-pay',
          operationDigest: params.quote.operationDigest,
          targetUrl: invokeTerms.targetUrl,
          method: invokeTerms.method,
          inputSummary: JSON.parse(bodyText),
          callPriceMicroCcd: invokeTerms.buyerDebitMicro,
          leg1: {
            rail: invokeTerms.caip2Network,
            payer: params.payerAddress,
            recipient: invokeTerms.recipient,
            sponsor: invokeTerms.sponsor,
            txHash: signed.txHash,
            status: 'settled',
          },
          leg2: {
            rail: 'eip155:8453',
            asset: 'USDC',
            merchant: FORGE_BASE_ORIGIN,
            txHash: typeof body.leg2TxHash === 'string' ? body.leg2TxHash : null,
            status: 'submitted_uncertain',
          },
          deliveryStatus: 'delayed_hold',
          recoveryStatus: 'hold_do_not_resend',
          duplicateBroadcastBlocked: true,
          holdReason: 'LEG2_UNCERTAIN_HOLD: Leg 1 submitted; hold order and recover by orderRef without resending payment.',
        };
      }

      if (response.status !== 200) {
        throw new Error(`FIZZL_PAY_HTTP_${response.status}: Paid request returned non-200 status.`);
      }

      const body = (await response.json()) as Record<string, unknown>;
      if (body.ok !== true || body.leg1TxHash !== signed.txHash ||
          typeof body.leg2TxHash !== 'string' || !/^0x[a-f0-9]{64}$/i.test(body.leg2TxHash) ||
          body.result == null || (body.orderRef != null && body.orderRef !== orderRef)) {
        throw new Error('FIZZL_RECEIPT_UNCONFIRMED');
      }
      this.journal.markDelivered(orderRef, undefined, body.leg2TxHash);
      return {
        orderRef,
        providerId: 'fizzl-pay',
        operationDigest: params.quote.operationDigest,
        targetUrl: invokeTerms.targetUrl,
        method: invokeTerms.method,
        inputSummary: JSON.parse(bodyText),
        callPriceMicroCcd: invokeTerms.buyerDebitMicro,
        leg1: {
          rail: invokeTerms.caip2Network,
          payer: params.payerAddress,
          recipient: invokeTerms.recipient,
          sponsor: invokeTerms.sponsor,
          txHash: signed.txHash,
          status: 'settled',
        },
        leg2: {
          rail: 'eip155:8453',
          asset: 'USDC',
          merchant: FORGE_BASE_ORIGIN,
          txHash: typeof body.leg2TxHash === 'string' ? body.leg2TxHash : null,
          status: 'settled',
        },
        deliveryStatus: 'delivered',
        recoveryStatus: 'completed',
        duplicateBroadcastBlocked: true,
        result: body.result,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('EXTERNAL_X402_REDIRECT_FORBIDDEN')) {
        throw err;
      }
      // Network timeout / lost HTTP response after Leg 1 pre-dispatch: hold order, NEVER auto-resend.
      return {
        orderRef,
        providerId: 'fizzl-pay',
        operationDigest: params.quote.operationDigest,
        targetUrl: invokeTerms.targetUrl,
        method: invokeTerms.method,
        inputSummary: params.requestBody ?? {},
        callPriceMicroCcd: invokeTerms.buyerDebitMicro,
        leg1: {
          rail: invokeTerms.caip2Network,
          payer: params.payerAddress,
          recipient: invokeTerms.recipient,
          sponsor: invokeTerms.sponsor,
          txHash: signed.txHash,
          status: 'submitted_uncertain',
        },
        leg2: {
          rail: 'eip155:8453',
          asset: 'USDC',
          merchant: FORGE_BASE_ORIGIN,
          txHash: null,
          status: 'not_started',
        },
        deliveryStatus: 'delayed_hold',
        recoveryStatus: 'hold_do_not_resend',
        duplicateBroadcastBlocked: true,
        holdReason: `LEG1_RESPONSE_LOST_HOLD: Payment status unconfirmed. Original txHash preserved in journal; do not auto-resend.`,
      };
    }
  }
}
