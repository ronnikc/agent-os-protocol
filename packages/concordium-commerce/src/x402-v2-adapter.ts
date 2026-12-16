// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Standard x402 v2 HTTP Client Adapter (`@agent-os-protocol/concordium-commerce`, Phase 36 Sprint 3 / v5.0.0).
 *
 * Interoperates with independent external x402 v2 merchants (Concordium, Base USDC `exact`,
 * Solana USDC, Fizzl, x402-list.com endpoints) using standard HTTP headers:
 *   - Request 1 (probe): returns HTTP 402 with `PAYMENT-REQUIRED` (base64 JSON) or JSON body
 *   - Request 2 (paid):  sends `PAYMENT-SIGNATURE` (base64 JSON) & reads `PAYMENT-RESPONSE` (base64 JSON)
 *
 * Security invariants:
 *  - SSRF-guarded HTTPS-only URLs (`assertSafeCommerceHttpsUrl`).
 *  - Exact `network` + `asset` + optional `scheme` offer matching (NEVER falls back to `accepts[0]`).
 *  - Every payment flows through `AuthoritativeOrderEngine` (single authoritative budget per `budgetId`).
 *  - Never self-approves; returns `approval_required` + out-of-band URL when Spend Control requires review.
 *  - Preserves finalized / submitted state across dropped responses (`recovery_pending` / `paid_delivery_pending`).
 */

import { createHash, randomUUID } from 'node:crypto';
import { assertSafeCommerceHttpsUrl } from './commerce-mcp-server.js';
import { AuthoritativeOrderEngine, type AuthoritativeOrderRecord } from './order-engine.js';
import { SPEND_CONTROL_ERROR_CODES, type PinnedUsdRate } from './spend-control-policy.js';

export const X402_V2_ERROR_CODES = {
  NOT_HTTP_402: 'X402_V2_NOT_HTTP_402',
  INVALID_PAYMENT_REQUIRED: 'X402_V2_INVALID_PAYMENT_REQUIRED',
  OFFER_MISMATCH: 'X402_V2_OFFER_MISMATCH',
  SIGNER_UNAVAILABLE: 'X402_V2_SIGNER_UNAVAILABLE',
  MERCHANT_REJECTED_PAYMENT: 'X402_V2_MERCHANT_REJECTED_PAYMENT',
  DELIVERY_UNCERTAIN: 'X402_V2_DELIVERY_UNCERTAIN',
} as const;

export interface X402V2PaymentOffer {
  scheme: string;
  network: string;
  asset: string;
  amount: string; // atomic integer string per x402 v2 spec (or maxAmountRequired in v1/v2 compat)
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
}

export interface X402V2PaymentRequired {
  x402Version: number;
  error?: string;
  resource?: {
    url?: string;
    description?: string;
    mimeType?: string;
  };
  accepts: X402V2PaymentOffer[];
  extensions?: Record<string, unknown>;
}

export interface X402V2SignedPayload {
  x402Version: 2;
  accepted: X402V2PaymentOffer;
  payload: Record<string, unknown>;
  /** Optional known on-chain transaction hash (if scheme settled directly prior to invoke). */
  txHash?: string;
}

export interface X402V2SettlementResponse {
  success: boolean;
  transaction?: string;
  network?: string;
  payer?: string;
  errorReason?: string;
}

export interface X402V2SchemeSigner {
  /** Returns true if this signer can sign the matched x402 v2 offer. */
  supports(offer: X402V2PaymentOffer): boolean;
  /** Reads confirmed available payer balance for purchase asset and fee asset. */
  getAvailableBalance(params: {
    network: string;
    payerAddress: string;
    assetId: string;
    feeAssetId: string;
  }): Promise<{ availableAssetAtomic: bigint; availableFeeAtomic: bigint; estimatedBuyerFeeAtomic: bigint }>;
  /** Produces the x402 v2 `PAYMENT-SIGNATURE` payload (e.g. EIP-3009 authorization or finalized Concordium tx proof). */
  signOffer(params: {
    offer: X402V2PaymentOffer;
    payerAddress: string;
    orderId: string;
    resourceUrl: string;
  }): Promise<X402V2SignedPayload>;
}

export function decodeX402Base64Json<T>(rawHeader: string | null | undefined): T | null {
  if (!rawHeader || !rawHeader.trim()) return null;
  const trimmed = rawHeader.trim();
  try {
    if (trimmed.startsWith('{')) return JSON.parse(trimmed) as T;
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    return JSON.parse(decoded) as T;
  } catch {
    return null;
  }
}

export function encodeX402Base64Json(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

export function normalizeX402V2Offer(raw: Record<string, unknown>): X402V2PaymentOffer | null {
  const scheme = String(raw.scheme || '').trim();
  const network = String(raw.network || '').trim();
  const asset = String(raw.asset || '').trim();
  const amount = String(raw.amount ?? raw.maxAmountRequired ?? '').trim();
  const payTo = String(raw.payTo || '').trim();
  if (!scheme || !network || !asset || !/^\d+$/.test(amount) || !payTo) return null;
  return {
    scheme,
    network,
    asset,
    amount,
    payTo,
    maxTimeoutSeconds: typeof raw.maxTimeoutSeconds === 'number' ? raw.maxTimeoutSeconds : undefined,
    extra: raw.extra && typeof raw.extra === 'object' ? (raw.extra as Record<string, unknown>) : undefined,
  };
}

export interface ExecuteX402V2PurchaseInput {
  budgetId: string;
  url: string;
  method?: 'GET' | 'POST';
  body?: unknown;
  headers?: Record<string, string>;
  selectedNetwork: string;
  selectedAsset: string;
  selectedScheme?: string;
  connectorId: string;
  idempotencyKey?: string;
  pinnedUsdRate?: PinnedUsdRate | null;
  approvalBaseUrl?: string;
}

export type ExecuteX402V2PurchaseResult =
  | {
      ok: true;
      status: 'delivered';
      order: AuthoritativeOrderRecord;
      txHash: string;
      privateRetrievalToken: string;
      settlementResponse: X402V2SettlementResponse;
      responseContentType: string;
      responseBytes: Buffer;
    }
  | {
      ok: true;
      status: 'approval_required';
      code: typeof SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED;
      reason: string;
      order: AuthoritativeOrderRecord;
      approvalUrl: string;
    }
  | {
      ok: false;
      status: 'denied' | 'recovery_pending' | 'paid_delivery_pending';
      code: string;
      reason: string;
      order?: AuthoritativeOrderRecord;
    };

export type X402V2OnChainSettlementVerifier = (params: {
  network: string;
  txHash: string;
  payerAddress: string;
  payeeAddress: string;
  assetId: string;
  amountAtomic: string;
}) => Promise<{ verified: boolean; actualFeeAtomic?: string; blockHash?: string; reason?: string }>;

export class X402V2ClientAdapter {
  private readonly orderEngine: AuthoritativeOrderEngine;
  private readonly signers: X402V2SchemeSigner[];
  private readonly fetchImpl: typeof fetch;
  private readonly allowLocalhostForTests: boolean;
  private readonly verifySettlementOnChain?: X402V2OnChainSettlementVerifier;

  constructor(options: {
    orderEngine: AuthoritativeOrderEngine;
    signers: X402V2SchemeSigner[];
    fetchImpl?: typeof fetch;
    allowLocalhostForTests?: boolean;
    /** Independent on-chain finality verifier; without it, merchant HTTP 200 is NEVER promoted to verifiedOnChain=true! */
    verifySettlementOnChain?: X402V2OnChainSettlementVerifier;
  }) {
    this.orderEngine = options.orderEngine;
    this.signers = options.signers;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.allowLocalhostForTests = Boolean(options.allowLocalhostForTests);
    this.verifySettlementOnChain = options.verifySettlementOnChain;
  }

  async execute(req: ExecuteX402V2PurchaseInput): Promise<ExecuteX402V2PurchaseResult> {
    const safeUrl = this.allowLocalhostForTests ? new URL(req.url).toString() : assertSafeCommerceHttpsUrl(req.url);
    const parsedUrl = new URL(safeUrl);
    const summary = this.orderEngine.getBudgetSummary(req.budgetId);
    if (!summary) {
      return { ok: false, status: 'denied', code: 'ORDER_BUDGET_NOT_REGISTERED', reason: `Budget "${req.budgetId}" is not registered.` };
    }
    const policy = summary.budget.policy;
    const method = req.method || 'GET';

    // 1. Initial unauthenticated HTTP request -> expect HTTP 402 with PAYMENT-REQUIRED header or JSON body
    const probeRes = await this.fetchImpl(safeUrl, {
      method,
      headers: {
        Accept: 'application/json, */*',
        ...(req.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(req.headers || {}),
      },
      ...(req.body !== undefined && method === 'POST' ? { body: JSON.stringify(req.body) } : {}),
    });

    if (probeRes.status !== 402) {
      return {
        ok: false,
        status: 'denied',
        code: X402_V2_ERROR_CODES.NOT_HTTP_402,
        reason: `Expected HTTP 402 Payment Required from ${safeUrl}, received HTTP ${probeRes.status}.`,
      };
    }

    const headerPr = decodeX402Base64Json<X402V2PaymentRequired>(probeRes.headers.get('payment-required'));
    const bodyPr = headerPr ?? ((await probeRes.json().catch(() => null)) as X402V2PaymentRequired | null);
    if (!bodyPr || !Array.isArray(bodyPr.accepts) || bodyPr.accepts.length === 0) {
      return {
        ok: false,
        status: 'denied',
        code: X402_V2_ERROR_CODES.INVALID_PAYMENT_REQUIRED,
        reason: 'HTTP 402 response did not contain a valid x402 v2 PAYMENT-REQUIRED accepts[] array.',
      };
    }

    const normalizedOffers = bodyPr.accepts
      .map((a) => normalizeX402V2Offer(a as unknown as Record<string, unknown>))
      .filter((a): a is X402V2PaymentOffer => a !== null);

    // 2. Exact match on selectedNetwork + selectedAsset (+ optional selectedScheme) — NEVER fall back to accepts[0]!
    const targetNet = req.selectedNetwork.trim().toLowerCase();
    const targetAsset = req.selectedAsset.trim().toLowerCase();
    const targetScheme = req.selectedScheme?.trim().toLowerCase();
    const matched = normalizedOffers.find((o) => {
      const netMatch = o.network.toLowerCase() === targetNet;
      const assetMatch = o.asset.toLowerCase() === targetAsset;
      const schemeMatch = !targetScheme || o.scheme.toLowerCase() === targetScheme;
      return netMatch && assetMatch && schemeMatch;
    });

    if (!matched) {
      return {
        ok: false,
        status: 'denied',
        code: X402_V2_ERROR_CODES.OFFER_MISMATCH,
        reason: `External x402 v2 merchant did not offer ${req.selectedAsset} on ${req.selectedNetwork}${req.selectedScheme ? ` (scheme ${req.selectedScheme})` : ''}.`,
      };
    }

    const signer = this.signers.find((s) => s.supports(matched));
    if (!signer) {
      return {
        ok: false,
        status: 'denied',
        code: X402_V2_ERROR_CODES.SIGNER_UNAVAILABLE,
        reason: `No qualified signer registered for x402 v2 offer (${matched.scheme} / ${matched.network} / ${matched.asset}).`,
      };
    }

    // 3. Check live confirmed balance & reserve atomically in AuthoritativeOrderEngine
    const bal = await signer.getAvailableBalance({
      network: policy.network,
      payerAddress: policy.payerAddress,
      assetId: policy.asset.assetId,
      feeAssetId: policy.feeAsset.assetId,
    });

    const requestDigest = createHash('sha256')
      .update(JSON.stringify({ url: safeUrl, method, body: req.body ?? null }))
      .digest('hex');
    const idempotencyKey =
      req.idempotencyKey?.trim() ||
      `x402v2_${createHash('sha256').update(`${req.budgetId}:${safeUrl}:${matched.amount}:${matched.payTo}:${requestDigest}`).digest('hex').slice(0, 24)}`;

    const serviceSlug = parsedUrl.pathname.replace(/^\/+|\/+$/g, '') || parsedUrl.hostname;
    const reserve = await this.orderEngine.requestOrderReservation({
      budgetId: req.budgetId,
      idempotencyKey,
      requestDigest,
      buyerAgentDid: policy.agentDid,
      connectorId: req.connectorId,
      quote: {
        network: matched.network,
        // Preserve exact offer asset from the external merchant (never substitute policy.asset.assetId!)
        assetId: matched.asset,
        purchaseAtomic: matched.amount,
        feeAssetId: policy.feeAsset.assetId,
        buyerFeeAtomic: bal.estimatedBuyerFeeAtomic.toString(),
        sellerDid: `did:web:${parsedUrl.hostname}`,
        sellerOrigin: parsedUrl.origin,
        serviceSlug,
        payeeAddress: matched.payTo,
        operation: 'x402-pay',
        quoteExpiresAt: new Date(Date.now() + (matched.maxTimeoutSeconds ?? 300) * 1000).toISOString(),
      },
      payerAvailableAssetAtomic: bal.availableAssetAtomic,
      payerAvailableFeeAtomic: bal.availableFeeAtomic,
      livePayerAddress: policy.payerAddress,
      pinnedUsdRate: req.pinnedUsdRate,
    });

    if (!reserve.ok || !reserve.order) {
      return {
        ok: false,
        status: 'denied',
        code: reserve.code || 'SPEND_DENIED',
        reason: reserve.reason,
        order: reserve.order,
      };
    }

    if (reserve.order.status === 'approval_pending') {
      const base = (req.approvalBaseUrl || 'https://agent-os-protocol.com/launch').replace(/\/+$/, '');
      return {
        ok: true,
        status: 'approval_required',
        code: SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED,
        reason: reserve.reason,
        order: reserve.order,
        approvalUrl: `${base}/?approve=${encodeURIComponent(reserve.order.orderId)}`,
      };
    }

    // 4. Persist submission attempt BEFORE signing/transmitting PAYMENT-SIGNATURE
    const attemptId = `x402v2_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    await this.orderEngine.markSubmitted(reserve.order.orderId, { attemptId });

    let signed: X402V2SignedPayload;
    try {
      signed = await signer.signOffer({
        offer: matched,
        payerAddress: policy.payerAddress,
        orderId: reserve.order.orderId,
        resourceUrl: safeUrl,
      });
    } catch (err) {
      const rec = await this.orderEngine.markUncertainRecoveryPending(
        reserve.order.orderId,
        `Signer error after markSubmitted: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        ok: false,
        status: 'recovery_pending',
        code: X402_V2_ERROR_CODES.SIGNER_UNAVAILABLE,
        reason: rec.recoveryNote || 'Signer failed.',
        order: rec,
      };
    }

    // 5. Transmit standard x402 v2 `PAYMENT-SIGNATURE` header (base64-encoded JSON)
    try {
      const paidRes = await this.fetchImpl(safeUrl, {
        method,
        headers: {
          Accept: 'application/json, */*',
          'payment-signature': encodeX402Base64Json(signed),
          ...(req.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(req.headers || {}),
        },
        ...(req.body !== undefined && method === 'POST' ? { body: JSON.stringify(req.body) } : {}),
      });

      const settlementResp = decodeX402Base64Json<X402V2SettlementResponse>(paidRes.headers.get('payment-response'));
      if (!paidRes.ok || !settlementResp?.success || !(settlementResp.transaction || signed.txHash)) {
        const rec = await this.orderEngine.markUncertainRecoveryPending(
          reserve.order.orderId,
          `External x402 v2 merchant returned HTTP ${paidRes.status} (settlement=${JSON.stringify(settlementResp)})`,
        );
        return {
          ok: false,
          status: 'recovery_pending',
          code: X402_V2_ERROR_CODES.MERCHANT_REJECTED_PAYMENT,
          reason: rec.recoveryNote || 'External merchant rejected or did not confirm x402 v2 settlement.',
          order: rec,
        };
      }

      const txHash = settlementResp.transaction || signed.txHash!;
      await this.orderEngine.recordSubmittedTxHash(reserve.order.orderId, { txHash });
      const responseBytes = Buffer.from(await paidRes.arrayBuffer());
      const contentType = paidRes.headers.get('content-type') || 'application/octet-stream';

      // Blocker #6: Keep merchant acknowledgement separate from independently verified on-chain finality!
      if (!this.verifySettlementOnChain) {
        const rec = await this.orderEngine.markUncertainRecoveryPending(
          reserve.order.orderId,
          `Merchant acknowledged x402 v2 payment (tx ${txHash}), awaiting independent on-chain finality verification.`,
          { txHash },
        );
        return {
          ok: false,
          status: 'recovery_pending',
          code: 'SETTLEMENT_UNVERIFIED_ONCHAIN',
          reason: rec.recoveryNote || 'Independent on-chain settlement verifier required before committing verifiedOnChain=true.',
          order: rec,
        };
      }

      const chainCheck = await this.verifySettlementOnChain({
        network: matched.network,
        txHash,
        payerAddress: policy.payerAddress,
        payeeAddress: matched.payTo,
        assetId: matched.asset,
        amountAtomic: matched.amount,
      });
      if (!chainCheck.verified) {
        const rec = await this.orderEngine.markUncertainRecoveryPending(
          reserve.order.orderId,
          `On-chain verification for tx ${txHash} did not confirm finality: ${chainCheck.reason || 'unverified'}`,
          { txHash },
        );
        return {
          ok: false,
          status: 'recovery_pending',
          code: 'SETTLEMENT_UNVERIFIED_ONCHAIN',
          reason: rec.recoveryNote || 'Independent on-chain verification did not confirm finality.',
          order: rec,
        };
      }

      await this.orderEngine.markSettled(reserve.order.orderId, {
        kind: 'x402_v2_exact',
        txHash,
        verifiedOnChain: true,
        actualPurchaseAtomic: matched.amount,
        actualBuyerFeeAtomic: chainCheck.actualFeeAtomic ?? bal.estimatedBuyerFeeAtomic.toString(),
        settledAt: new Date().toISOString(),
        blockHash: chainCheck.blockHash,
      });

      const delivered = await this.orderEngine.markDelivered(reserve.order.orderId, {
        artifactBytes: responseBytes,
        contentType,
        sellerDid: `did:web:${parsedUrl.hostname}`,
      });

      return {
        ok: true,
        status: 'delivered',
        order: delivered.order,
        txHash,
        privateRetrievalToken: delivered.privateRetrievalToken,
        settlementResponse: settlementResp,
        responseContentType: contentType,
        responseBytes,
      };
    } catch (err) {
      const rec = await this.orderEngine.markUncertainRecoveryPending(
        reserve.order.orderId,
        `Network drop during x402 v2 paid request: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        ok: false,
        status: 'recovery_pending',
        code: X402_V2_ERROR_CODES.DELIVERY_UNCERTAIN,
        reason: rec.recoveryNote || 'Network error during x402 v2 delivery.',
        order: rec,
      };
    }
  }
}
