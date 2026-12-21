// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Concordium Dedicated-Payer Autonomous x402 Purchase Executor
 * (`@agent-os-protocol/concordium-commerce`, Phase 36 Sprint 2 / v5.0.0).
 *
 * Security & crash-recovery invariants:
 *  - Every purchase flows through a single `AuthoritativeOrderEngine` per `budgetId`.
 *  - Never falls back to `accepts[0]` when the caller selects a specific network/asset.
 *  - Persists `markSubmitted` BEFORE broadcasting to the chain so a process crash or HTTP
 *    disconnect can always reconcile the exact transaction without double-paying.
 *  - Releases budget holds ONLY if failure occurred strictly before chain broadcast
 *    (`markFailedBeforeSubmit`). Uncertain broadcast/finality transitions to `recovery_pending`.
 *  - Separates on-chain settlement (`paid_delivery_pending`) from merchant artifact delivery
 *    (`delivered`), so a dropped merchant response or failed generation NEVER forfeits a
 *    finalized payment and can be recovered via `recoverPaidOrder(orderId)`.
 *  - Never self-approves: when Spend Control returns `approval_pending`, returns the
 *    out-of-band owner approval URL (`/launch/?approve=<orderId>`) and halts.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  AccountAddress,
  AccountTransactionType,
  CcdAmount,
  SequenceNumber,
  TransactionExpiry,
  buildAccountSigner,
  signTransaction,
  type AccountTransaction,
  type AccountTransactionSignature,
} from '@concordium/web-sdk';
import {
  ConcordiumNonceAllocator,
  fetchConcordiumNextAccountNonce,
  fetchConcordiumSimpleTransferCost,
  fetchConcordiumSpendableBalance,
  fetchConcordiumTransactionFinality,
} from './concordium-chain-reader.js';
import { AuthoritativeOrderEngine, type AuthoritativeOrderRecord, type OrderFundingSource } from './order-engine.js';
import { validatePngImageBytes } from './png-validator.js';
import { LocalSpendControlAuthority, type SpendControlAuthority } from './spend-control-authority.js';
import { SPEND_CONTROL_ERROR_CODES, type PinnedUsdRate } from './spend-control-policy.js';
import { decimalToBaseUnits } from './x402-onchain-verifier.js';

export const AUTONOMOUS_PAYER_ERROR_CODES = {
  QUOTE_UNAVAILABLE: 'AUTONOMOUS_PAY_QUOTE_UNAVAILABLE',
  SERVICE_NOT_READY: 'AUTONOMOUS_PAY_SERVICE_NOT_READY',
  QUOTE_OFFER_MISMATCH: 'AUTONOMOUS_PAY_QUOTE_OFFER_MISMATCH',
  BALANCE_UNAVAILABLE: 'AUTONOMOUS_PAY_BALANCE_UNAVAILABLE',
  BROADCAST_FAILED_BEFORE_CHAIN: 'AUTONOMOUS_PAY_BROADCAST_FAILED_BEFORE_CHAIN',
  FINALITY_UNCERTAIN: 'AUTONOMOUS_PAY_FINALITY_UNCERTAIN',
  TX_REJECTED_ONCHAIN: 'AUTONOMOUS_PAY_TX_REJECTED_ONCHAIN',
  MERCHANT_DELIVERY_PENDING: 'AUTONOMOUS_PAY_MERCHANT_DELIVERY_PENDING',
  DELIVERY_DIGEST_MISMATCH: 'AUTONOMOUS_PAY_DELIVERY_DIGEST_MISMATCH',
} as const;

export interface QuotedX402Rail {
  network: string;
  networkName?: string;
  asset: string;
  amountDisplay: string;
  amountAtomic?: string;
  payTo: string;
  scheme?: string;
  buyerFeeAtomic?: string;
  feeAsset?: string;
  decimals?: number;
}

export interface QuotedX402Service {
  listingRevision?: number;
  disclosureDigest?: string;
  paymentId: string;
  expiresAt?: string;
  service: {
    slug: string;
    title?: string;
    agentDid?: string;
    publisherDid?: string;
    backendReady: boolean;
    invokeUrl?: string;
  };
  accepts: QuotedX402Rail[];
}

export interface PayerAccountBalanceSnapshot {
  availableAssetAtomic: bigint;
  availableFeeAtomic: bigint;
  estimatedBuyerFeeAtomic: bigint;
  nextNonce?: bigint;
}

export interface ConcordiumPayerTransferRequest {
  network: 'ccd:mainnet' | 'ccd:testnet';
  payerAddress: string;
  toAddress: string;
  asset: string;
  amountAtomic: bigint;
  orderId: string;
  paymentId: string;
  nonce?: bigint;
}

export interface ConcordiumPayerSubmitResult {
  txHash: string;
  nonce?: string;
}

export interface ConcordiumPayerFinalityResult {
  status: 'finalized' | 'rejected' | 'uncertain';
  blockHash?: string;
  actualFeeAtomic?: string;
  reason?: string;
}

export interface ConcordiumPayerTransport {
  /** Reads confirmed available payer balance & fee estimate (fail closed if unavailable). */
  getPayerBalance(params: {
    network: string;
    payerAddress: string;
    assetId: string;
    feeAssetId: string;
  }): Promise<PayerAccountBalanceSnapshot>;

  /**
   * Signs & broadcasts the real on-chain transfer from the dedicated owner-controlled payer account.
   * Throws an error with `{ preBroadcast: true }` if failure occurred cleanly before network submission.
   */
  submitTransfer(req: ConcordiumPayerTransferRequest): Promise<ConcordiumPayerSubmitResult>;

  /** Polls until finalized, rejected, or timeout (uncertain). */
  waitForFinality(params: {
    network: string;
    txHash: string;
    timeoutMs?: number;
  }): Promise<ConcordiumPayerFinalityResult>;
}

export interface ExecuteAutonomousPurchaseInput {
  budgetId: string;
  serviceSlugOrUrl: string;
  lobbyOrigin?: string;
  selectedNetwork: string;
  selectedAsset: string;
  input: Record<string, unknown>;
  connectorId: string;
  /** Durable purchase intent ID; reuse on retries of the same purchase, omit for a fresh deliberate purchase. */
  intentId?: string;
  idempotencyKey?: string;
  fundingSource?: OrderFundingSource;
  pinnedUsdRate?: PinnedUsdRate | null;
  liveBindingNonce?: string;
  livePayerAddress?: string;
  approvalBaseUrl?: string;
  expectedPngDimensions?: { width: number; height: number };
}

export type ExecuteAutonomousPurchaseResult =
  | {
      ok: true;
      status: 'delivered';
      order: AuthoritativeOrderRecord;
      txHash: string;
      privateRetrievalToken: string;
      artifactUrl?: string;
      artifactId?: string;
      privateAccessToken?: string;
      output?: Record<string, unknown>;
      deliveryReceipt?: Record<string, unknown>;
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
      status: 'denied';
      code: string;
      reason: string;
      order?: AuthoritativeOrderRecord;
      txHash?: string;
    }
  | {
      ok: false;
      status: 'recovery_pending' | 'paid_delivery_pending' | 'failed_before_submit' | 'failed_onchain';
      code: string;
      reason: string;
      order: AuthoritativeOrderRecord;
      txHash?: string;
    };

function inferDecimals(asset: string, explicit?: number): number {
  if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit >= 0) return explicit;
  const upper = asset.toUpperCase();
  if (upper === 'ETH' || upper === 'BNB' || upper === 'POL' || upper === 'MATIC') return 18;
  if (upper === 'SOL') return 9;
  return 6; // CCD, EURQ, USDR, USDC, USDT
}

function resolveServiceEndpoints(serviceSlugOrUrl: string, lobbyOrigin: string): {
  quoteUrl: string;
  invokeUrl: string;
  sellerOrigin: string;
  slug: string;
} {
  const raw = String(serviceSlugOrUrl || '').trim();
  if (!raw) throw new Error('serviceSlugOrUrl is required.');
  if (/^https?:\/\//i.test(raw)) {
    const u = new URL(raw);
    const cleanPath = u.pathname.replace(/\/+$/, '');
    const m = cleanPath.match(/\/x402\/services\/([^/]+?)(?:\/invoke)?$/);
    const slug = m ? decodeURIComponent(m[1]) : cleanPath.split('/').filter(Boolean).at(-1) || 'service';
    const basePath = cleanPath.endsWith('/invoke') ? cleanPath.slice(0, -'/invoke'.length) : cleanPath;
    return {
      quoteUrl: `${u.origin}${basePath}?format=quote`,
      invokeUrl: `${u.origin}${basePath}/invoke`,
      sellerOrigin: u.origin,
      slug,
    };
  }
  const cleanOrigin = lobbyOrigin.replace(/\/+$/, '');
  const slug = encodeURIComponent(raw);
  return {
    quoteUrl: `${cleanOrigin}/x402/services/${slug}?format=quote`,
    invokeUrl: `${cleanOrigin}/x402/services/${slug}/invoke`,
    sellerOrigin: cleanOrigin,
    slug: raw,
  };
}

export class ConcordiumAutonomousPayer {
  private readonly authority: SpendControlAuthority;
  private readonly transport: ConcordiumPayerTransport;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultLobbyOrigin: string;
  private readonly defaultApprovalBaseUrl: string;

  constructor(options: {
    authority?: SpendControlAuthority;
    orderEngine?: AuthoritativeOrderEngine;
    transport: ConcordiumPayerTransport;
    fetchImpl?: typeof fetch;
    defaultLobbyOrigin?: string;
    defaultApprovalBaseUrl?: string;
  }) {
    if (options.authority) {
      this.authority = options.authority;
    } else if (options.orderEngine) {
      this.authority = new LocalSpendControlAuthority(options.orderEngine);
    } else {
      throw new Error('ConcordiumAutonomousPayer requires either authority or orderEngine.');
    }
    this.transport = options.transport;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.defaultLobbyOrigin = (options.defaultLobbyOrigin || 'https://lobby.agent-os-protocol.com').replace(/\/+$/, '');
    this.defaultApprovalBaseUrl = (options.defaultApprovalBaseUrl || 'https://agent-os-protocol.com/launch/').replace(/\/+$/, '');
  }

  /**
   * Executes a full crash-safe autonomous purchase through the single `SpendControlAuthority`.
   */
  async executePurchase(req: ExecuteAutonomousPurchaseInput): Promise<ExecuteAutonomousPurchaseResult> {
    const summary = await this.authority.getBudgetSummary(req.budgetId);
    if (!summary) {
      return {
        ok: false,
        status: 'denied',
        code: 'ORDER_BUDGET_NOT_REGISTERED',
        reason: `Spend Control budget "${req.budgetId}" is not registered.`,
      };
    }

    const policy = summary.budget.policy;
    const endpoints = resolveServiceEndpoints(req.serviceSlugOrUrl, req.lobbyOrigin || this.defaultLobbyOrigin);

    // 1. Fetch fresh HTTP 402 quote & require exact selected network + asset (NO accepts[0] fallback!)
    const quoteRes = await this.fetchImpl(endpoints.quoteUrl, { headers: { Accept: 'application/json' } });
    const quoteBody = (await quoteRes.json().catch(() => null)) as QuotedX402Service | null;
    if (!quoteBody?.paymentId || !Array.isArray(quoteBody.accepts) || quoteBody.accepts.length === 0) {
      return {
        ok: false,
        status: 'denied',
        code: AUTONOMOUS_PAYER_ERROR_CODES.QUOTE_UNAVAILABLE,
        reason: `Could not obtain valid HTTP 402 quote from ${endpoints.quoteUrl} (HTTP ${quoteRes.status}).`,
      };
    }
    if ((quoteBody.listingRevision !== undefined || quoteBody.disclosureDigest !== undefined) &&
        (!Number.isSafeInteger(quoteBody.listingRevision) || Number(quoteBody.listingRevision) < 1 ||
         !/^[a-f0-9]{64}$/.test(quoteBody.disclosureDigest ?? '') || quoteBody.service?.slug !== endpoints.slug)) {
      return { ok: false, status: 'denied', code: 'QUOTE_REVISION_MISMATCH', reason: 'Incomplete listing binding.' };
    }
    if (!quoteBody.service?.backendReady) {
      return {
        ok: false,
        status: 'denied',
        code: AUTONOMOUS_PAYER_ERROR_CODES.SERVICE_NOT_READY,
        reason: `Service "${endpoints.slug}" is Draft / Preview Only (no live AI backend configured).`,
      };
    }

    const selectedNet = req.selectedNetwork.trim().toLowerCase();
    const selectedAsset = req.selectedAsset.trim().toUpperCase();
    const matchedRail = quoteBody.accepts.find(
      (a) =>
        String(a.network || '').trim().toLowerCase() === selectedNet &&
        String(a.asset || '').trim().toUpperCase() === selectedAsset,
    );
    if (!matchedRail) {
      return {
        ok: false,
        status: 'denied',
        code: AUTONOMOUS_PAYER_ERROR_CODES.QUOTE_OFFER_MISMATCH,
        reason: `Live quote for "${endpoints.slug}" does not offer ${selectedAsset} on ${selectedNet}.`,
      };
    }

    const decimals = inferDecimals(matchedRail.asset, matchedRail.decimals ?? policy.asset.decimals);
    const purchaseAtomic = matchedRail.amountAtomic
      ? String(matchedRail.amountAtomic)
      : decimalToBaseUnits(matchedRail.amountDisplay, decimals).toString();

    // 2. Read live confirmed balance & fee estimate from dedicated payer account (fail closed on error)
    let balance: PayerAccountBalanceSnapshot;
    try {
      balance = await this.transport.getPayerBalance({
        network: policy.network,
        payerAddress: policy.payerAddress,
        assetId: policy.asset.assetId,
        feeAssetId: policy.feeAsset.assetId,
      });
    } catch (err) {
      return {
        ok: false,
        status: 'denied',
        code: AUTONOMOUS_PAYER_ERROR_CODES.BALANCE_UNAVAILABLE,
        reason: `Could not verify confirmed payer balance: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // Independent network fee verification: a merchant quote can NEVER undercut the live Concordium network fee!
    const quotedFeeAtomic =
      matchedRail.buyerFeeAtomic && /^\d+$/.test(String(matchedRail.buyerFeeAtomic))
        ? BigInt(String(matchedRail.buyerFeeAtomic))
        : 0n;
    const effectiveBuyerFeeAtomic =
      quotedFeeAtomic > balance.estimatedBuyerFeeAtomic ? quotedFeeAtomic : balance.estimatedBuyerFeeAtomic;
    const buyerFeeAtomic = effectiveBuyerFeeAtomic.toString();

    const requestDigest = createHash('sha256')
      .update(JSON.stringify({ slug: endpoints.slug, invokeUrl: endpoints.invokeUrl, input: req.input }))
      .digest('hex');
    // Fresh durable intentId per deliberate purchase; callers reuse intentId or idempotencyKey when retrying the same intent!
    const intentId = req.intentId?.trim() || `int_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const idempotencyKey = req.idempotencyKey?.trim() || `pay_${intentId}`;

    const sellerDid = quoteBody.service.publisherDid || quoteBody.service.agentDid || `did:web:${new URL(endpoints.sellerOrigin).hostname}`;
    const quoteExpiresAt = quoteBody.expiresAt || new Date(Date.now() + 5 * 60_000).toISOString();
    // Blocker #6: Preserve the ACTUAL offered asset from the merchant quote (never overwrite with policy.asset.assetId!)
    const offeredAssetId =
      matchedRail.asset.toUpperCase() === 'CCD'
        ? 'CCD'
        : matchedRail.asset.startsWith('PLT:')
          ? matchedRail.asset
          : policy.asset.assetId.toUpperCase() === `PLT:${matchedRail.asset.toUpperCase()}`
            ? policy.asset.assetId
            : matchedRail.asset;

    // Enforce strict funding source binding: never silently switch fundingSource between dedicated_payer and hosted_balance!
    const policyFundingSource: OrderFundingSource = policy.fundingSource ?? 'dedicated_payer';
    if (req.fundingSource && req.fundingSource !== policyFundingSource) {
      return {
        ok: false,
        status: 'denied',
        code: 'FUNDING_SOURCE_MISMATCH',
        reason: `Requested fundingSource "${req.fundingSource}" does not match signed Spend Control policy fundingSource "${policyFundingSource}". Automatic funding-source fallback is forbidden.`,
      };
    }

    // 3. Reserve atomically in the single SpendControlAuthority (persisting full execution context & intentId)
    const reserve = await this.authority.requestOrderReservation({
      budgetId: req.budgetId,
      idempotencyKey,
      intentId,
      fundingSource: policyFundingSource,
      executionContext: {
        ...(quoteBody.disclosureDigest ? { listingRevision: quoteBody.listingRevision, disclosureDigest: quoteBody.disclosureDigest } : {}),
        invokeUrl: endpoints.invokeUrl,
        paymentId: quoteBody.paymentId,
        amountDisplay: matchedRail.amountDisplay,
        input: req.input,
        inputSummary: typeof req.input?.prompt === 'string' ? req.input.prompt.slice(0, 120) : undefined,
        feePayer: 'buyer',
      },
      requestDigest,
      buyerAgentDid: policy.agentDid,
      connectorId: req.connectorId,
      quote: {
        network: matchedRail.network,
        assetId: offeredAssetId,
        purchaseAtomic,
        feeAssetId: policy.feeAsset.assetId,
        buyerFeeAtomic,
        sellerDid,
        sellerOrigin: endpoints.sellerOrigin,
        serviceSlug: endpoints.slug,
        ...(quoteBody.disclosureDigest ? { serviceTermsDigest: quoteBody.disclosureDigest } : {}),
        payeeAddress: matchedRail.payTo,
        operation: 'x402-pay',
        quoteExpiresAt,
      },
      payerAvailableAssetAtomic: balance.availableAssetAtomic,
      payerAvailableFeeAtomic: balance.availableFeeAtomic,
      liveBindingNonce: req.liveBindingNonce,
      livePayerAddress: req.livePayerAddress ?? policy.payerAddress,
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
      const base = (req.approvalBaseUrl || this.defaultApprovalBaseUrl).replace(/\/+$/, '');
      const approvalUrl = `${base}/?approve=${encodeURIComponent(reserve.order.orderId)}`;
      return {
        ok: true,
        status: 'approval_required',
        code: SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED,
        reason: reserve.reason,
        order: reserve.order,
        approvalUrl,
      };
    }

    // If an idempotent retry hit an order already submitted/recovery_pending/paid_delivery_pending/delivered,
    // NEVER re-broadcast! Delegate to settlement/delivery recovery instead.
    if (reserve.reusedExisting && reserve.order.status !== 'reserved') {
      return this.recoverOrder({
        orderId: reserve.order.orderId,
        invokeUrl: endpoints.invokeUrl,
        paymentId: quoteBody.paymentId,
        amountDisplay: matchedRail.amountDisplay,
        input: req.input,
        expectedPngDimensions: req.expectedPngDimensions,
      });
    }

    return this.executeReservedOrder({
      order: reserve.order,
      invokeUrl: endpoints.invokeUrl,
      paymentId: quoteBody.paymentId,
      amountDisplay: matchedRail.amountDisplay,
      input: req.input,
      nextNonce: balance.nextNonce,
      expectedPngDimensions: req.expectedPngDimensions,
    });
  }

  /**
   * Executes a previously approved & reserved order (e.g. after out-of-band owner approval).
   * Resolves invokeUrl, paymentId, amountDisplay, and input from persisted `order.executionContext` when omitted.
   */
  async executeReservedOrder(params: {
    order: AuthoritativeOrderRecord;
    invokeUrl?: string;
    paymentId?: string;
    amountDisplay?: string;
    input?: Record<string, unknown>;
    nextNonce?: bigint;
    expectedPngDimensions?: { width: number; height: number };
  }): Promise<ExecuteAutonomousPurchaseResult> {
    const { order } = params;
    const ctx = order.executionContext;
    const invokeUrl = ctx?.invokeUrl || params.invokeUrl;
    const paymentId = ctx?.paymentId || params.paymentId;
    const amountDisplay = ctx?.amountDisplay || params.amountDisplay;
    const input = ctx?.input ?? params.input ?? {};
    if (!invokeUrl || !paymentId || !amountDisplay) {
      return {
        ok: false,
        status: 'denied',
        code: 'ORDER_EXECUTION_CONTEXT_MISSING',
        reason: `Order "${order.orderId}" is missing execution context (invokeUrl/paymentId/amountDisplay).`,
        order,
      };
    }
    // A delayed approval must still match a fresh merchant quote immediately before submission.
    if (ctx?.disclosureDigest) {
      const current = await this.fetchImpl(invokeUrl.replace(/\/invoke$/, '?format=quote'),
        { headers: { Accept: 'application/json' }, cache: 'no-store' }).catch(() => null);
      const fresh: QuotedX402Service | null = current?.status === 402 ? await current.json().catch(() => null) : null;
      if (!fresh?.service?.backendReady || fresh.service.slug !== order.quote.serviceSlug ||
          fresh.disclosureDigest !== ctx.disclosureDigest || fresh.listingRevision !== ctx.listingRevision ||
          !fresh.accepts?.some(r => r.payTo === order.quote.payeeAddress && r.amountDisplay === amountDisplay &&
            r.network === order.quote.network && r.asset.toUpperCase() === order.quote.assetId.replace(/^PLT:/i, '').toUpperCase())) {
        return { ok: false, status: 'denied', code: 'QUOTE_REVISION_MISMATCH', order,
          reason: 'Listing changed or could not be confirmed. No transfer submitted.' };
      }
    }
    const attemptId = `att_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    // 4. Persist submission attempt BEFORE broadcasting to chain (crash safety!)
    let submittedOrder: AuthoritativeOrderRecord;
    try {
      submittedOrder = await this.authority.markSubmitted(order.orderId, {
        attemptId,
        nonce: params.nextNonce?.toString(),
      });
    } catch (err) {
      return {
        ok: false,
        status: 'denied',
        code: 'SUBMISSION_BLOCKED',
        reason: err instanceof Error ? err.message : String(err),
        order,
      };
    }

    // 5. Broadcast real on-chain transfer from dedicated payer
    let submitRes: ConcordiumPayerSubmitResult;
    try {
      submitRes = await this.transport.submitTransfer({
        network: order.quote.network as 'ccd:mainnet' | 'ccd:testnet',
        payerAddress: order.payerAddress,
        toAddress: order.quote.payeeAddress,
        asset: order.quote.assetId,
        amountAtomic: BigInt(order.quote.purchaseAtomic),
        orderId: order.orderId,
        paymentId,
        nonce: params.nextNonce,
      });
    } catch (err: any) {
      if (err?.preBroadcast === true) {
        // Guaranteed never transmitted -> keep recovery_pending unless explicitly pre-broadcast reconciled
        const rec = await this.authority.markUncertainRecoveryPending(
          order.orderId,
          `Pre-broadcast transport error (reconcile nonce before retrying): ${err instanceof Error ? err.message : String(err)}`,
        );
        return {
          ok: false,
          status: 'recovery_pending',
          code: AUTONOMOUS_PAYER_ERROR_CODES.BROADCAST_FAILED_BEFORE_CHAIN,
          reason: rec.recoveryNote || 'Transfer failed before broadcast; verify account nonce.',
          order: rec,
        };
      }
      const rec = await this.authority.markUncertainRecoveryPending(
        order.orderId,
        `Uncertain submission outcome (connection dropped/timed out): ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        ok: false,
        status: 'recovery_pending',
        code: AUTONOMOUS_PAYER_ERROR_CODES.FINALITY_UNCERTAIN,
        reason: rec.recoveryNote || 'Submission outcome uncertain; held in recovery_pending (no duplicate payment).',
        order: rec,
      };
    }

    // 5b. Immediately journal returned txHash/nonce in durable authority BEFORE waiting for finality!
    await this.authority.recordSubmittedTxHash(order.orderId, {
      txHash: submitRes.txHash,
      nonce: submitRes.nonce,
    });

    // 6. Wait for on-chain finality
    const finality = await this.transport
      .waitForFinality({ network: order.quote.network, txHash: submitRes.txHash })
      .catch((err) => ({
        status: 'uncertain' as const,
        reason: err instanceof Error ? err.message : String(err),
      }));

    if (finality.status === 'rejected') {
      if (finality.actualFeeAtomic === undefined) {
        // Leave in recovery_pending when rejected tx fee cost was not reported by the node — NEVER silently book 0!
        const rec = await this.authority.markUncertainRecoveryPending(
          order.orderId,
          `On-chain transaction ${submitRes.txHash} rejected (${finality.reason || 'rejected'}), but actual fee cost was unavailable; reconcile fee before closing.`,
          { txHash: submitRes.txHash, nonce: submitRes.nonce },
        );
        return {
          ok: false,
          status: 'recovery_pending',
          code: AUTONOMOUS_PAYER_ERROR_CODES.TX_REJECTED_ONCHAIN,
          reason: rec.recoveryNote || 'Rejected transaction fee cost unresolved.',
          order: rec,
          txHash: submitRes.txHash,
        };
      }
      const failedOrd = await this.authority.markFailedOnChain(order.orderId, {
        txHash: submitRes.txHash,
        actualBuyerFeeAtomic: finality.actualFeeAtomic,
        reason: `On-chain transaction ${submitRes.txHash} rejected: ${finality.reason || 'rejected'}`,
      });
      return {
        ok: false,
        status: 'denied',
        code: AUTONOMOUS_PAYER_ERROR_CODES.TX_REJECTED_ONCHAIN,
        reason: failedOrd.decisionReason,
        order: failedOrd,
        txHash: submitRes.txHash,
      };
    }

    if (finality.status !== 'finalized') {
      const rec = await this.authority.markUncertainRecoveryPending(
        order.orderId,
        `Finality pending/uncertain for tx ${submitRes.txHash}: ${finality.reason || 'timeout'}`,
        { txHash: submitRes.txHash, nonce: submitRes.nonce },
      );
      return {
        ok: false,
        status: 'recovery_pending',
        code: AUTONOMOUS_PAYER_ERROR_CODES.FINALITY_UNCERTAIN,
        reason: rec.recoveryNote || 'Finality uncertain.',
        order: rec,
        txHash: submitRes.txHash,
      };
    }

    // 7. Commit verified on-chain settlement -> transitions to `paid_delivery_pending`
    const settledOrder = await this.authority.markSettled(submittedOrder.orderId, {
      kind: 'direct_onchain',
      txHash: submitRes.txHash,
      verifiedOnChain: true,
      actualPurchaseAtomic: order.quote.purchaseAtomic,
      actualBuyerFeeAtomic: finality.actualFeeAtomic ?? order.quote.buyerFeeAtomic,
      settledAt: new Date().toISOString(),
      blockHash: finality.blockHash,
    });

    // 8. Invoke merchant with verified finalized payment proof (if merchant fails/drops, payment stays preserved!)
    return this.invokeAndDeliverPaidOrder({
      order: settledOrder,
      invokeUrl,
      paymentId,
      amountDisplay,
      txHash: submitRes.txHash,
      input,
      expectedPngDimensions: params.expectedPngDimensions,
    });
  }

  /**
   * Reconciles a `recovery_pending` or `paid_delivery_pending` order without double-charging!
   * Needs ONLY `orderId` when executionContext was persisted on reservation.
   */
  async recoverOrder(params: {
    orderId: string;
    invokeUrl?: string;
    paymentId?: string;
    amountDisplay?: string;
    input?: Record<string, unknown>;
    txHash?: string;
    expectedPngDimensions?: { width: number; height: number };
  }): Promise<ExecuteAutonomousPurchaseResult> {
    const order = await this.authority.getOrderStatus(params.orderId);
    if (!order) {
      return {
        ok: false,
        status: 'denied',
        code: 'ORDER_NOT_FOUND',
        reason: `Order "${params.orderId}" not found.`,
      };
    }

    if (order.status === 'delivered') {
      return {
        ok: false,
        status: 'denied',
        code: 'ORDER_ALREADY_DELIVERED',
        reason: `Order "${order.orderId}" was already delivered (artifact SHA-256: ${order.delivery?.artifactSha256 || 'recorded'}).`,
        order,
      };
    }

    const ctx = order.executionContext;
    const invokeUrl = ctx?.invokeUrl || params.invokeUrl;
    const paymentId = ctx?.paymentId || params.paymentId;
    const amountDisplay = ctx?.amountDisplay || params.amountDisplay;
    const input = ctx?.input ?? params.input ?? {};

    if (!invokeUrl || !paymentId || !amountDisplay) {
      return {
        ok: false,
        status: 'denied',
        code: 'ORDER_EXECUTION_CONTEXT_MISSING',
        reason: `Order "${order.orderId}" is missing persisted execution context (invokeUrl/paymentId/amountDisplay).`,
        order,
      };
    }

    if (order.status === 'recovery_pending' || order.status === 'submitted') {
      const txHash = params.txHash || order.submissionAttempt?.txHash;
      if (!txHash) {
        return {
          ok: false,
          status: 'recovery_pending',
          code: AUTONOMOUS_PAYER_ERROR_CODES.FINALITY_UNCERTAIN,
          reason: 'Order has no recorded txHash yet — reconcile account nonce on-chain before creating a new order.',
          order,
        };
      }
      const finality = await this.transport.waitForFinality({
        network: order.quote.network,
        txHash,
      });
      if (finality.status === 'rejected' && finality.actualFeeAtomic !== undefined) {
        const failedOrd = await this.authority.markFailedOnChain(order.orderId, {
          txHash,
          actualBuyerFeeAtomic: finality.actualFeeAtomic,
          reason: `Recovered rejected on-chain tx ${txHash}: ${finality.reason || 'rejected'}`,
        });
        return {
          ok: false,
          status: 'failed_onchain',
          code: AUTONOMOUS_PAYER_ERROR_CODES.TX_REJECTED_ONCHAIN,
          reason: failedOrd.decisionReason,
          order: failedOrd,
          txHash,
        };
      }
      if (finality.status !== 'finalized') {
        return {
          ok: false,
          status: 'recovery_pending',
          code: AUTONOMOUS_PAYER_ERROR_CODES.FINALITY_UNCERTAIN,
          reason: `Transaction ${txHash} is not finalized yet (${finality.status}).`,
          order,
          txHash,
        };
      }
      const settled = await this.authority.markSettled(order.orderId, {
        kind: 'direct_onchain',
        txHash,
        verifiedOnChain: true,
        actualPurchaseAtomic: order.quote.purchaseAtomic,
        actualBuyerFeeAtomic: finality.actualFeeAtomic ?? order.quote.buyerFeeAtomic,
        settledAt: new Date().toISOString(),
        blockHash: finality.blockHash,
      });
      return this.invokeAndDeliverPaidOrder({
        order: settled,
        invokeUrl,
        paymentId,
        amountDisplay,
        txHash,
        input,
        isRecovery: true,
        expectedPngDimensions: params.expectedPngDimensions,
      });
    }

    if (order.status === 'paid_delivery_pending' && order.settlement?.txHash) {
      return this.invokeAndDeliverPaidOrder({
        order,
        invokeUrl,
        paymentId,
        amountDisplay,
        txHash: order.settlement.txHash,
        input,
        isRecovery: true,
        expectedPngDimensions: params.expectedPngDimensions,
      });
    }

    return {
      ok: false,
      status: 'denied',
      code: 'ORDER_NOT_RECOVERABLE',
      reason: `Order "${order.orderId}" is in status "${order.status}" and cannot be recovered.`,
      order,
    };
  }

  private async invokeAndDeliverPaidOrder(params: {
    order: AuthoritativeOrderRecord;
    invokeUrl: string;
    paymentId: string;
    amountDisplay: string;
    txHash: string;
    input: Record<string, unknown>;
    isRecovery?: boolean;
    expectedPngDimensions?: { width: number; height: number };
  }): Promise<ExecuteAutonomousPurchaseResult> {
    const { order, invokeUrl, paymentId, amountDisplay, txHash, input, isRecovery = false } = params;
    const paymentProof = {
      x402Version: 2,
      paymentId,
      network: order.quote.network,
      asset: order.quote.assetId.replace(/^PLT:/i, ''),
      amountDisplay,
      payTo: order.quote.payeeAddress,
      payer: order.payerAddress,
      txHash,
    };

    try {
      const invokeRes = await this.fetchImpl(invokeUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'payment-signature': JSON.stringify(paymentProof),
          ...(isRecovery ? { 'x-agent-os-recovery': '1' } : {}),
        },
        body: JSON.stringify({ input, ...(!isRecovery && order.executionContext?.disclosureDigest
          ? { expectedRevision: order.executionContext.listingRevision, expectedDisclosureDigest: order.executionContext.disclosureDigest }
          : {}) }),
      });
      const invokeData = (await invokeRes.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        output?: {
          artifactUrl?: string;
          artifactId?: string;
          privateArtifactId?: string;
          privateAccessToken?: string;
          sha256?: string;
          contentType?: string;
          text?: string;
          dataBase64?: string;
        };
        deliveryReceipt?: Record<string, unknown>;
      } | null;

      if (!invokeRes.ok || !invokeData?.ok) {
        return {
          ok: false,
          status: 'paid_delivery_pending',
          code: AUTONOMOUS_PAYER_ERROR_CODES.MERCHANT_DELIVERY_PENDING,
          reason:
            invokeData?.error ||
            `Payment ${txHash} is finalized and preserved, but merchant invoke returned HTTP ${invokeRes.status}. Retry recovery without paying again.`,
          order,
          txHash,
        };
      }

      // Blocker #7: Fetch and verify ACTUAL private deliverable bytes (and format magic bytes for PNG)
      // instead of hashing JSON response metadata!
      let rawBytes: Buffer;
      const contentType = invokeData.output?.contentType || 'application/octet-stream';
      const expectedSha = invokeData.output?.sha256;
      if (invokeData.output?.dataBase64) {
        rawBytes = Buffer.from(invokeData.output.dataBase64, 'base64');
      } else if (invokeData.output?.artifactUrl) {
        const artRes = await this.fetchImpl(invokeData.output.artifactUrl, {
          headers: invokeData.output.privateAccessToken
            ? { authorization: `Bearer ${invokeData.output.privateAccessToken}` }
            : undefined,
        });
        if (!artRes.ok) {
          return {
            ok: false,
            status: 'paid_delivery_pending',
            code: AUTONOMOUS_PAYER_ERROR_CODES.MERCHANT_DELIVERY_PENDING,
            reason: `Payment ${txHash} settled, but fetching private artifact failed (HTTP ${artRes.status}). Retry recovery without paying again.`,
            order,
            txHash,
          };
        }
        rawBytes = Buffer.from(await artRes.arrayBuffer());
      } else if (typeof invokeData.output?.text === 'string') {
        rawBytes = Buffer.from(invokeData.output.text, 'utf8');
      } else {
        return {
          ok: false,
          status: 'paid_delivery_pending',
          code: AUTONOMOUS_PAYER_ERROR_CODES.MERCHANT_DELIVERY_PENDING,
          reason: `Payment ${txHash} settled, but merchant response contained no verifiable deliverable bytes or artifactUrl.`,
          order,
          txHash,
        };
      }

      if (contentType === 'image/png') {
        const pngCheck = validatePngImageBytes(rawBytes, {
          expectedWidth: params.expectedPngDimensions?.width,
          expectedHeight: params.expectedPngDimensions?.height,
        });
        if (!pngCheck.valid) {
          return {
            ok: false,
            status: 'paid_delivery_pending',
            code: 'ORDER_DELIVERY_FORMAT_INVALID',
            reason: `Delivered image/png artifact failed full PNG decode validation (${pngCheck.error}); keeping order in paid_delivery_pending.`,
            order,
            txHash,
          };
        }
      }

      const delivered = await this.authority.markDelivered(order.orderId, {
        artifactBytes: rawBytes,
        expectedSha256: expectedSha,
        contentType,
        sellerDid: order.quote.sellerDid,
      });

      return {
        ok: true,
        status: 'delivered',
        order: delivered.order,
        txHash,
        privateRetrievalToken: delivered.privateRetrievalToken,
        artifactUrl: invokeData.output?.artifactUrl,
        artifactId: invokeData.output?.artifactId || invokeData.output?.privateArtifactId,
        privateAccessToken: invokeData.output?.privateAccessToken,
        output: invokeData.output as Record<string, unknown> | undefined,
        deliveryReceipt: invokeData.deliveryReceipt,
      };
    } catch (err) {
      return {
        ok: false,
        status: 'paid_delivery_pending',
        code: AUTONOMOUS_PAYER_ERROR_CODES.MERCHANT_DELIVERY_PENDING,
        reason: `Payment ${txHash} is finalized and preserved, but merchant response dropped: ${err instanceof Error ? err.message : String(err)}. Run recovery to retrieve delivery without paying again.`,
        order,
        txHash,
      };
    }
  }
}

/**
 * Live Concordium native CCD transfer transport using `@concordium/web-sdk` + the single trusted
 * `concordium-chain-reader` (`/v1/accBalance`, `/v0/transactionCost?type=simpleTransfer`, `/v0/accNonce`,
 * `/v0/submissionStatus`, serialized per-payer nonce allocation, and `SequenceNumber.create`).
 * Works on both `ccd:mainnet` and `ccd:testnet` using a dedicated owner-controlled account key.
 */
export function createConcordiumLivePayerTransport(options: {
  /** Ed25519 signing key hex for the dedicated payer account (key 0, credential 0). */
  payerPrivateKeyHex: string;
  walletProxyMainnet?: string;
  walletProxyTestnet?: string;
  nonceAllocator?: ConcordiumNonceAllocator;
  grpcSubmitFn?: (network: 'ccd:mainnet' | 'ccd:testnet', tx: AccountTransaction, sig: AccountTransactionSignature) => Promise<string>;
  fetchImpl?: typeof fetch;
}): ConcordiumPayerTransport {
  const readerOpts = {
    walletProxyMainnet: options.walletProxyMainnet,
    walletProxyTestnet: options.walletProxyTestnet,
    fetchImpl: options.fetchImpl ?? fetch,
  };
  const nonceAllocator = options.nonceAllocator ?? new ConcordiumNonceAllocator();

  return {
    async getPayerBalance({ network, payerAddress }) {
      const [bal, cost, nonceRes] = await Promise.all([
        fetchConcordiumSpendableBalance(network, payerAddress, readerOpts),
        fetchConcordiumSimpleTransferCost(network, readerOpts),
        fetchConcordiumNextAccountNonce(network, payerAddress, readerOpts),
      ]);
      return {
        availableAssetAtomic: bal.spendableAtDisposalAtomic,
        availableFeeAtomic: bal.spendableAtDisposalAtomic,
        estimatedBuyerFeeAtomic: cost.costAtomic,
        nextNonce: nonceRes.nonce,
      };
    },

    async submitTransfer(req) {
      if (req.asset.toUpperCase() !== 'CCD') {
        const err = new Error(`Live direct Concordium payer currently supports native CCD transfers (requested: ${req.asset}).`) as Error & { preBroadcast?: boolean };
        err.preBroadcast = true;
        throw err;
      }

      const { result: txHash, nonce } = await nonceAllocator.withAllocatedNonce(
        req.network,
        req.payerAddress,
        async () => {
          if (req.nonce !== undefined) return req.nonce;
          try {
            const live = await fetchConcordiumNextAccountNonce(req.network, req.payerAddress, readerOpts);
            return live.nonce;
          } catch (e) {
            const err = new Error(e instanceof Error ? e.message : String(e)) as Error & { preBroadcast?: boolean };
            err.preBroadcast = true;
            throw err;
          }
        },
        async (allocatedNonce) => {
          const tx: AccountTransaction = {
            header: {
              expiry: TransactionExpiry.futureMinutes(10),
              nonce: SequenceNumber.create(allocatedNonce),
              sender: AccountAddress.fromBase58(req.payerAddress),
            },
            payload: {
              amount: CcdAmount.fromMicroCcd(req.amountAtomic),
              toAddress: AccountAddress.fromBase58(req.toAddress),
            },
            type: AccountTransactionType.Transfer,
          };

          let signature: AccountTransactionSignature;
          try {
            const signer = buildAccountSigner(options.payerPrivateKeyHex);
            signature = await signTransaction(tx, signer);
          } catch (e) {
            const err = new Error(`Failed to sign Concordium transaction: ${e instanceof Error ? e.message : String(e)}`) as Error & { preBroadcast?: boolean };
            err.preBroadcast = true;
            throw err;
          }

          if (options.grpcSubmitFn) {
            return options.grpcSubmitFn(req.network, tx, signature);
          }

          // Built-in live Concordium gRPC broadcast client (`@concordium/web-sdk/nodejs`)
          const { ConcordiumGRPCNodeClient, credentials } = await import('@concordium/web-sdk/nodejs');
          const grpcHost =
            process.env.AGENT_OS_CONCORDIUM_GRPC_HOST?.trim() ||
            (req.network === 'ccd:testnet' ? 'grpc.testnet.concordium.com' : 'grpc.mainnet.concordium.software');
          const grpcPort = Number(process.env.AGENT_OS_CONCORDIUM_GRPC_PORT || 20000);
          const client = new ConcordiumGRPCNodeClient(grpcHost, grpcPort, credentials.createSsl());
          const hashObj = await client.sendAccountTransaction(tx, signature);
          return typeof hashObj === 'string'
            ? hashObj
            : String((hashObj as { toString?: () => string })?.toString?.() ?? hashObj);
        },
      );

      return { txHash, nonce: nonce.toString() };
    },

    async waitForFinality({ network, txHash, timeoutMs = 60_000 }) {
      const res = await fetchConcordiumTransactionFinality(network, txHash, {
        ...readerOpts,
        pollTimeoutMs: timeoutMs,
        pollIntervalMs: 1500,
      });
      return {
        status: res.status,
        blockHash: res.blockHash,
        actualFeeAtomic: res.actualFeeAtomic,
        reason: res.reason,
      };
    },
  };
}
