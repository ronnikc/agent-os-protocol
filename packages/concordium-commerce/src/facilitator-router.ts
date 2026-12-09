// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Autonomous Multi-Facilitator Failover Router (`@agent-os-protocol/concordium-commerce` — Phase 19 / AO-19E).
 *
 * Evaluates an ordered chain of Concordium x402 facilitators (e.g.
 * `['fizzl-mainnet-sponsored', 'partner-custom', 'self-hosted']`), handling:
 *   - HTTP 200 structured x402 cap refusals (`facilitator_daily_limit`,
 *     `buyer_daily_limit`, `seller_fee_credit_needed`, or any `*_limit`).
 *   - HTTP 429 / 5xx and network failures.
 *   - Non-custodial `feePayer` signature integrity: NEVER replays a buyer
 *     signature bound to one `feePayer` onto a different facilitator's `feePayer`.
 *     Emits `REQUIRES_RESIGN_FOR_FEE_PAYER` unless a fresh `resignForFeePayer`
 *     callback supplies a newly signed payload + `DecisionReceipt`.
 *   - Cross-feed `/transactions.json` reconciliation supporting both
 *     `transactions[]` and `items[]` feed layouts.
 */

import {
  evaluateFacilitatorCapFallback,
  normalizeOpenProtocolMandateRefusalCode,
  reconcileFacilitatorTransactions,
  resolveFacilitatorSelection,
  type FacilitatorCapFallbackAdvice,
  type FacilitatorOperatorMetadata,
  type FacilitatorPresetId,
  type FacilitatorTransactionRecord,
  type OpenProtocolMandateRefusalCode,
} from './facilitator-registry.js';

export const REQUIRES_RESIGN_FOR_FEE_PAYER_CODE = 'REQUIRES_RESIGN_FOR_FEE_PAYER' as const;
export const MANDATE_REFUSED_CODE = 'MANDATE_REFUSED' as const;

export interface FacilitatorRouterTarget {
  id: string;
  presetId: FacilitatorPresetId;
  baseUrl?: string;
  transactionsJsonUrl?: string;
  /** Concordium account address acting as sponsored `feePayer` (undefined for buyer-paid self-hosted). */
  feePayer?: string;
  operator?: FacilitatorOperatorMetadata;
}

export interface FacilitatorRouteAttempt {
  targetId: string;
  presetId: FacilitatorPresetId;
  baseUrl?: string;
  feePayer?: string;
  httpStatus?: number;
  errorReason?: string;
  /** Canonical Open Protocol v1.0 refusal code (`MANDATE_REVOKED`, `SPEND_CAP_EXCEEDED`, `APPROVAL_REQUIRED`, etc.). */
  reasonCode?: string;
  outcome: 'settled' | 'cap_refused' | 'mandate_refused' | 'http_error' | 'network_error' | 'requires_resign';
  fallbackAdvice?: FacilitatorCapFallbackAdvice;
  error?: string;
}

export interface FacilitatorSettleResponse {
  httpStatus: number;
  success: boolean;
  txHash?: string;
  errorReason?: string;
  /** Canonical Open Protocol v1.0 refusal code returned natively by conforming facilitators (e.g. Fizzl). */
  reasonCode?: string;
  error?: string;
  feesUrl?: string;
}

export interface FacilitatorResignContext {
  previousTargetId: string;
  previousFeePayer?: string;
  nextTarget: FacilitatorRouterTarget;
  nextFeePayer?: string;
  reason: string;
  fallbackAdvice?: FacilitatorCapFallbackAdvice;
}

export interface RouteSettlementInput<TPayload = Record<string, unknown>> {
  /** Initial signed x402 payment payload. */
  payload: TPayload;
  /** The `feePayer` address bound into the initial signed payload (if sponsored). */
  signedForFeePayer?: string;
  /** Optional custom settlement transport (defaults to HTTP POST `<baseUrl>/settle`). */
  settleWithTarget?: (
    target: FacilitatorRouterTarget,
    payload: TPayload,
  ) => Promise<FacilitatorSettleResponse>;
  /**
   * Optional non-custodial re-signing hook invoked ONLY when failover changes `feePayer`.
   * If omitted or returning `null`, the router fails closed with `REQUIRES_RESIGN_FOR_FEE_PAYER`
   * instead of replaying an invalid signature to another facilitator.
   */
  resignForFeePayer?: (
    ctx: FacilitatorResignContext,
  ) => Promise<{ payload: TPayload; signedForFeePayer?: string } | null> | { payload: TPayload; signedForFeePayer?: string } | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type RouteSettlementResult =
  | {
      ok: true;
      code: 'SETTLED';
      settledTarget: FacilitatorRouterTarget;
      txHash: string;
      resignedCount: number;
      attempts: FacilitatorRouteAttempt[];
      sellerGuidance?: FacilitatorCapFallbackAdvice;
    }
  | {
      ok: false;
      code: typeof REQUIRES_RESIGN_FOR_FEE_PAYER_CODE;
      nextTarget: FacilitatorRouterTarget;
      previousFeePayer?: string;
      nextFeePayer?: string;
      fallbackAdvice?: FacilitatorCapFallbackAdvice;
      sellerGuidance?: FacilitatorCapFallbackAdvice;
      attempts: FacilitatorRouteAttempt[];
      error: string;
    }
  | {
      ok: false;
      code: typeof MANDATE_REFUSED_CODE;
      reasonCode: OpenProtocolMandateRefusalCode;
      target: FacilitatorRouterTarget;
      attempts: FacilitatorRouteAttempt[];
      error: string;
    }
  | {
      ok: false;
      code: 'ALL_FACILITATORS_EXHAUSTED';
      attempts: FacilitatorRouteAttempt[];
      sellerGuidance?: FacilitatorCapFallbackAdvice;
      error: string;
    };

export interface MultiFeedReconcileResult {
  ok: boolean;
  matched: boolean;
  matchedTargetId?: string;
  matchedFeedUrl?: string;
  record?: FacilitatorTransactionRecord;
  inspectedFeeds: Array<{
    targetId: string;
    feedUrl: string;
    ok: boolean;
    matched: boolean;
    totalInspected: number;
    error?: string;
  }>;
}

export interface FacilitatorRouterOptions {
  /** Ordered list of preset IDs, HTTPS URLs, or explicit target objects. */
  chain: ReadonlyArray<string | FacilitatorRouterTarget>;
  allowLoopback?: boolean;
}

function normalizeFeePayer(fp?: string): string {
  return (fp ?? '').trim();
}

export class FacilitatorRouter {
  readonly targets: readonly FacilitatorRouterTarget[];
  private readonly allowLoopback: boolean;

  constructor(options: FacilitatorRouterOptions) {
    this.allowLoopback = Boolean(options.allowLoopback);
    const resolved: FacilitatorRouterTarget[] = [];

    for (let i = 0; i < options.chain.length; i += 1) {
      const entry = options.chain[i];
      if (typeof entry === 'string') {
        const sel = resolveFacilitatorSelection(entry, { allowLoopback: this.allowLoopback });
        if (!sel.ok) {
          throw new Error(`Invalid facilitator in chain[${i}] ('${entry}'): ${sel.error}`);
        }
        resolved.push({
          id: sel.presetId === 'custom' ? `custom-${i + 1}` : sel.presetId,
          presetId: sel.presetId,
          baseUrl: sel.baseUrl,
          transactionsJsonUrl:
            sel.operator?.transactionsJsonUrl ??
            (sel.baseUrl ? `${sel.baseUrl}/transactions.json` : undefined),
          operator: sel.operator,
        });
      } else {
        if (entry.baseUrl) {
          const sel = resolveFacilitatorSelection(entry.baseUrl, { allowLoopback: this.allowLoopback });
          if (!sel.ok) {
            throw new Error(`Invalid facilitator URL for target '${entry.id}': ${sel.error}`);
          }
        }
        resolved.push({
          ...entry,
          transactionsJsonUrl:
            entry.transactionsJsonUrl ??
            entry.operator?.transactionsJsonUrl ??
            (entry.baseUrl ? `${entry.baseUrl.replace(/\/+$/, '')}/transactions.json` : undefined),
        });
      }
    }

    if (resolved.length === 0) {
      throw new Error('FacilitatorRouter requires at least one facilitator target.');
    }
    this.targets = resolved;
  }

  async routeSettlement<TPayload = Record<string, unknown>>(
    input: RouteSettlementInput<TPayload>,
  ): Promise<RouteSettlementResult> {
    const attempts: FacilitatorRouteAttempt[] = [];
    let activePayload = input.payload;
    let activeSignedFeePayer = input.signedForFeePayer;
    let resignedCount = 0;
    let sellerGuidance: FacilitatorCapFallbackAdvice | undefined;
    let lastFallbackAdvice: FacilitatorCapFallbackAdvice | undefined;
    let previousTargetId = this.targets[0].id;

    for (let i = 0; i < this.targets.length; i += 1) {
      const target = this.targets[i];
      const targetFeePayer = target.feePayer;

      // Enforce non-custodial feePayer signature integrity whenever feePayer changes.
      const feePayerChanged =
        i > 0 && normalizeFeePayer(activeSignedFeePayer) !== normalizeFeePayer(targetFeePayer);
      const initialMismatch =
        i === 0 &&
        activeSignedFeePayer !== undefined &&
        targetFeePayer !== undefined &&
        normalizeFeePayer(activeSignedFeePayer) !== normalizeFeePayer(targetFeePayer);

      if (feePayerChanged || initialMismatch) {
        if (input.resignForFeePayer) {
          const resigned = await input.resignForFeePayer({
            previousTargetId,
            previousFeePayer: activeSignedFeePayer,
            nextTarget: target,
            nextFeePayer: targetFeePayer,
            reason: `Failover switched feePayer from '${activeSignedFeePayer ?? 'buyer-paid'}' to '${targetFeePayer ?? 'buyer-paid'}'.`,
            fallbackAdvice: lastFallbackAdvice,
          });
          if (!resigned) {
            attempts.push({
              targetId: target.id,
              presetId: target.presetId,
              baseUrl: target.baseUrl,
              feePayer: targetFeePayer,
              outcome: 'requires_resign',
              fallbackAdvice: lastFallbackAdvice,
              error: 'Re-signing for new feePayer was declined or unavailable.',
            });
            return {
              ok: false,
              code: REQUIRES_RESIGN_FOR_FEE_PAYER_CODE,
              nextTarget: target,
              previousFeePayer: activeSignedFeePayer,
              nextFeePayer: targetFeePayer,
              fallbackAdvice: lastFallbackAdvice,
              sellerGuidance,
              attempts,
              error: `Fresh signature required for target '${target.id}' (feePayer changed from '${activeSignedFeePayer ?? 'buyer-paid'}' to '${targetFeePayer ?? 'buyer-paid'}').`,
            };
          }
          activePayload = resigned.payload;
          activeSignedFeePayer = resigned.signedForFeePayer ?? targetFeePayer;
          resignedCount += 1;
        } else {
          attempts.push({
            targetId: target.id,
            presetId: target.presetId,
            baseUrl: target.baseUrl,
            feePayer: targetFeePayer,
            outcome: 'requires_resign',
            fallbackAdvice: lastFallbackAdvice,
            error: 'Refused to replay signature bound to previous feePayer.',
          });
          return {
            ok: false,
            code: REQUIRES_RESIGN_FOR_FEE_PAYER_CODE,
            nextTarget: target,
            previousFeePayer: activeSignedFeePayer,
            nextFeePayer: targetFeePayer,
            fallbackAdvice: lastFallbackAdvice,
            sellerGuidance,
            attempts,
            error: `Cannot replay signature bound to feePayer '${activeSignedFeePayer ?? 'buyer-paid'}' onto '${target.id}' ('${targetFeePayer ?? 'buyer-paid'}'). Re-sign required.`,
          };
        }
      }

      let response: FacilitatorSettleResponse;
      try {
        response = input.settleWithTarget
          ? await input.settleWithTarget(target, activePayload)
          : await this.defaultHttpSettle(target, activePayload, input.fetchImpl ?? fetch, input.timeoutMs ?? 8_000);
      } catch (err) {
        attempts.push({
          targetId: target.id,
          presetId: target.presetId,
          baseUrl: target.baseUrl,
          feePayer: targetFeePayer,
          outcome: 'network_error',
          error: err instanceof Error ? err.message : String(err),
        });
        previousTargetId = target.id;
        continue;
      }

      if (response.httpStatus >= 200 && response.httpStatus < 300 && response.success) {
        const txHash = response.txHash || `tx_${target.id}_${Date.now()}`;
        attempts.push({
          targetId: target.id,
          presetId: target.presetId,
          baseUrl: target.baseUrl,
          feePayer: targetFeePayer,
          httpStatus: response.httpStatus,
          outcome: 'settled',
        });
        return {
          ok: true,
          code: 'SETTLED',
          settledTarget: target,
          txHash,
          resignedCount,
          attempts,
          ...(sellerGuidance ? { sellerGuidance } : {}),
        };
      }

      // Fail closed immediately on canonical Open Protocol v1.0 mandate refusals
      // (`MANDATE_REVOKED`, `SPEND_CAP_EXCEEDED`, `APPROVAL_REQUIRED`, etc.) — never mask with failover.
      const mandateRefusalCode =
        normalizeOpenProtocolMandateRefusalCode(response.reasonCode) ??
        normalizeOpenProtocolMandateRefusalCode(response.errorReason);
      if (mandateRefusalCode) {
        const errMsg =
          response.error ||
          `Facilitator '${target.id}' refused settlement under Open Protocol v1.0 policy (${mandateRefusalCode}).`;
        attempts.push({
          targetId: target.id,
          presetId: target.presetId,
          baseUrl: target.baseUrl,
          feePayer: targetFeePayer,
          httpStatus: response.httpStatus,
          ...(response.errorReason ? { errorReason: response.errorReason } : {}),
          reasonCode: mandateRefusalCode,
          outcome: 'mandate_refused',
          error: errMsg,
        });
        return {
          ok: false,
          code: MANDATE_REFUSED_CODE,
          reasonCode: mandateRefusalCode,
          target,
          attempts,
          error: errMsg,
        };
      }

      // Inspect structured HTTP 200 cap refusals (`*_limit`, `seller_fee_credit_needed`) and 429/5xx
      const mergedOperator: FacilitatorOperatorMetadata | undefined = response.feesUrl
        ? {
            name: target.operator?.name ?? target.id,
            ...target.operator,
            sponsorshipCaps: {
              ...target.operator?.sponsorshipCaps,
              feesUrl: response.feesUrl,
            },
          }
        : target.operator;

      const advice = evaluateFacilitatorCapFallback({
        httpStatus: response.httpStatus,
        errorText: response.error ?? response.errorReason ?? '',
        errorReason: response.errorReason,
        reasonCode: response.reasonCode,
        presetId: target.presetId,
        operator: mergedOperator,
      });

      if (advice.recommendedFallback === 'seller-prepaid-fees') {
        sellerGuidance = advice;
      }
      lastFallbackAdvice = advice.capReached ? advice : undefined;

      const isRetriableHttp = response.httpStatus === 429 || response.httpStatus >= 500;
      attempts.push({
        targetId: target.id,
        presetId: target.presetId,
        baseUrl: target.baseUrl,
        feePayer: targetFeePayer,
        httpStatus: response.httpStatus,
        errorReason: response.errorReason,
        outcome: advice.capReached ? 'cap_refused' : 'http_error',
        ...(advice.capReached ? { fallbackAdvice: advice } : {}),
        error: response.error || response.errorReason || `HTTP ${response.httpStatus}`,
      });

      previousTargetId = target.id;
      if (!advice.capReached && !isRetriableHttp) {
        // Non-cap, non-transient 4xx (e.g. invalid payment proof) — do not mask with failover
        break;
      }
    }

    return {
      ok: false,
      code: 'ALL_FACILITATORS_EXHAUSTED',
      attempts,
      ...(sellerGuidance ? { sellerGuidance } : {}),
      error: `All ${attempts.length} facilitator attempt(s) failed or hit sponsorship caps.`,
    };
  }

  private async defaultHttpSettle<TPayload>(
    target: FacilitatorRouterTarget,
    payload: TPayload,
    fetchFn: typeof fetch,
    timeoutMs: number,
  ): Promise<FacilitatorSettleResponse> {
    if (!target.baseUrl) {
      return {
        httpStatus: 503,
        success: false,
        errorReason: 'missing_facilitator_base_url',
        error: `Target '${target.id}' has no baseUrl configured.`,
      };
    }
    const url = `${target.baseUrl.replace(/\/+$/, '')}/settle`;
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, any>;
    const reasonCode = typeof body.reasonCode === 'string' && body.reasonCode.trim() ? body.reasonCode.trim() : undefined;
    const errorReason = typeof body.errorReason === 'string' && body.errorReason.trim() ? body.errorReason.trim() : undefined;
    const success = res.ok && body.success !== false && !errorReason && !reasonCode;
    return {
      httpStatus: res.status,
      success,
      txHash: typeof body.txHash === 'string' ? body.txHash : typeof body.transaction === 'string' ? body.transaction : undefined,
      errorReason,
      reasonCode,
      error: typeof body.error === 'string' ? body.error : undefined,
      feesUrl: typeof body.feesUrl === 'string' ? body.feesUrl : undefined,
    };
  }

  /**
   * Reconciles a payment receipt across all configured facilitator `/transactions.json` feeds
   * (supporting both `transactions[]` and `items[]` JSON shapes).
   */
  async reconcileAcrossFeeds(
    match: { txHash?: string; memoDigest?: string; payTo?: string },
    options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
  ): Promise<MultiFeedReconcileResult> {
    const inspectedFeeds: MultiFeedReconcileResult['inspectedFeeds'] = [];

    for (const target of this.targets) {
      if (!target.transactionsJsonUrl) continue;
      const res = await reconcileFacilitatorTransactions(target.transactionsJsonUrl, match, {
        allowLoopback: this.allowLoopback,
        fetchImpl: options?.fetchImpl,
        timeoutMs: options?.timeoutMs,
      });
      inspectedFeeds.push({
        targetId: target.id,
        feedUrl: target.transactionsJsonUrl,
        ok: res.ok,
        matched: res.matched,
        totalInspected: res.totalInspected,
        ...(res.error ? { error: res.error } : {}),
      });
      if (res.ok && res.matched && res.record) {
        return {
          ok: true,
          matched: true,
          matchedTargetId: target.id,
          matchedFeedUrl: target.transactionsJsonUrl,
          record: res.record,
          inspectedFeeds,
        };
      }
    }

    return {
      ok: inspectedFeeds.some((f) => f.ok),
      matched: false,
      inspectedFeeds,
    };
  }
}
