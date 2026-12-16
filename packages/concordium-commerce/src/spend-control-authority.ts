// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Single-Authority Spend Control Abstraction (`@agent-os-protocol/concordium-commerce`, v5.0.0).
 *
 * Ensures that `/launch/`, `agent-os pay` CLI, and paired `agent-os commerce mcp` ALL write to ONE
 * single authoritative Spend Control ledger — either directly in-process (`LocalSpendControlAuthority`)
 * or over authenticated HTTPS (`RemoteSpendControlAuthority`) using a scoped paired device credential
 * (`aosdev_...`) or verified owner session token. Zero split-brain dual-writer state!
 */

import { signDeviceProofOfPossession } from './device-pairing.js';
import type {
  AuthoritativeOrderEngine,
  AuthoritativeOrderRecord,
  OrderSettlementEvidence,
  RequestOrderReservationInput,
  RequestOrderReservationResult,
} from './order-engine.js';

export type SpendControlBudgetSummary = NonNullable<ReturnType<AuthoritativeOrderEngine['getBudgetSummary']>>;

export interface SpendControlAuthority {
  getBudgetSummary(budgetId: string): Promise<SpendControlBudgetSummary | null>;
  getOrderStatus(orderId: string): Promise<AuthoritativeOrderRecord | null>;
  requestOrderReservation(input: RequestOrderReservationInput): Promise<RequestOrderReservationResult>;
  markSubmitted(
    orderId: string,
    attempt: { attemptId: string; txHash?: string; nonce?: string },
    liveChecks?: { liveBindingNonce?: string; livePayerAddress?: string },
  ): Promise<AuthoritativeOrderRecord>;
  recordSubmittedTxHash(orderId: string, patch: { txHash: string; nonce?: string }): Promise<AuthoritativeOrderRecord>;
  markUncertainRecoveryPending(
    orderId: string,
    recoveryNote: string,
    attemptPatch?: { txHash?: string; nonce?: string },
  ): Promise<AuthoritativeOrderRecord>;
  markFailedBeforeSubmit(orderId: string, reason: string): Promise<AuthoritativeOrderRecord>;
  markFailedOnChain(
    orderId: string,
    evidence: { txHash?: string; actualBuyerFeeAtomic: string; reason: string },
  ): Promise<AuthoritativeOrderRecord>;
  markSettled(orderId: string, evidence: OrderSettlementEvidence): Promise<AuthoritativeOrderRecord>;
  markDelivered(
    orderId: string,
    input: {
      artifactBytes: Buffer | Uint8Array;
      expectedSha256?: string;
      contentType: string;
      sellerDid: string;
      retrievalTtlMs?: number;
    },
  ): Promise<{ order: AuthoritativeOrderRecord; privateRetrievalToken: string }>;
}

/** Wraps an in-process `AuthoritativeOrderEngine` as a `SpendControlAuthority`. */
export class LocalSpendControlAuthority implements SpendControlAuthority {
  constructor(public readonly engine: AuthoritativeOrderEngine) {}

  async getBudgetSummary(budgetId: string): Promise<SpendControlBudgetSummary | null> {
    return this.engine.getBudgetSummary(budgetId);
  }

  async getOrderStatus(orderId: string): Promise<AuthoritativeOrderRecord | null> {
    return this.engine.getOrderStatus(orderId);
  }

  requestOrderReservation(input: RequestOrderReservationInput): Promise<RequestOrderReservationResult> {
    return this.engine.requestOrderReservation(input);
  }

  markSubmitted(
    orderId: string,
    attempt: { attemptId: string; txHash?: string; nonce?: string },
    liveChecks?: { liveBindingNonce?: string; livePayerAddress?: string },
  ): Promise<AuthoritativeOrderRecord> {
    return this.engine.markSubmitted(orderId, attempt, liveChecks);
  }

  recordSubmittedTxHash(orderId: string, patch: { txHash: string; nonce?: string }): Promise<AuthoritativeOrderRecord> {
    return this.engine.recordSubmittedTxHash(orderId, patch);
  }

  markUncertainRecoveryPending(
    orderId: string,
    recoveryNote: string,
    attemptPatch?: { txHash?: string; nonce?: string },
  ): Promise<AuthoritativeOrderRecord> {
    return this.engine.markUncertainRecoveryPending(orderId, recoveryNote, attemptPatch);
  }

  markFailedBeforeSubmit(orderId: string, reason: string): Promise<AuthoritativeOrderRecord> {
    return this.engine.markFailedBeforeSubmit(orderId, reason);
  }

  markFailedOnChain(
    orderId: string,
    evidence: { txHash?: string; actualBuyerFeeAtomic: string; reason: string },
  ): Promise<AuthoritativeOrderRecord> {
    return this.engine.markFailedOnChain(orderId, evidence);
  }

  markSettled(orderId: string, evidence: OrderSettlementEvidence): Promise<AuthoritativeOrderRecord> {
    return this.engine.markSettled(orderId, evidence);
  }

  markDelivered(
    orderId: string,
    input: {
      artifactBytes: Buffer | Uint8Array;
      expectedSha256?: string;
      contentType: string;
      sellerDid: string;
      retrievalTtlMs?: number;
    },
  ): Promise<{ order: AuthoritativeOrderRecord; privateRetrievalToken: string }> {
    return this.engine.markDelivered(orderId, input);
  }
}

/**
 * Authenticated HTTP client talking to the single remote Lobby Spend Control Authority
 * (`/api/v1/spend-control/*`), eliminating split-brain dual-writer ledgers across CLI, MCP, and `/launch/`.
 */
export class RemoteSpendControlAuthority implements SpendControlAuthority {
  private readonly lobbyOrigin: string;
  private readonly bearerToken: string;
  private readonly devicePrivateKeyHex?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    lobbyOrigin: string;
    bearerToken: string;
    devicePrivateKeyHex?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.lobbyOrigin = options.lobbyOrigin.replace(/\/+$/, '');
    this.bearerToken = options.bearerToken.trim();
    this.devicePrivateKeyHex = options.devicePrivateKeyHex?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestJson<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<{ status: number; data: T }> {
    const rawBody = body !== undefined ? JSON.stringify(body) : undefined;
    const popHeaders: Record<string, string> = {};
    if (this.devicePrivateKeyHex && this.bearerToken.startsWith('aosdev_')) {
      const pop = signDeviceProofOfPossession({
        method,
        path,
        rawBody: rawBody ?? '',
        devicePrivateKeyHex: this.devicePrivateKeyHex,
      });
      popHeaders['x-agentos-device-timestamp'] = String(pop.timestampSec);
      popHeaders['x-agentos-device-nonce'] = pop.nonce;
      popHeaders['x-agentos-device-signature'] = pop.signatureHex;
    }
    const res = await this.fetchImpl(`${this.lobbyOrigin}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(rawBody !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(this.bearerToken ? { authorization: `Bearer ${this.bearerToken}` } : {}),
        ...popHeaders,
      },
      body: rawBody,
    });
    const data = (await res.json().catch(() => ({}))) as T;
    return { status: res.status, data };
  }

  /**
   * Executes a hosted-balance purchase directly on the remote authority (internal or external CCD
   * merchant) without requiring ANY dedicated customer payer key on the local machine!
   */
  async executeHostedOrder(input: {
    budgetId: string;
    serviceSlug: string;
    prompt: string;
    agentName?: string;
    style?: string;
    intentId?: string;
  }): Promise<{ status: number; data: any }> {
    return this.requestJson<any>('/api/v1/hosted-balance/orders/execute', 'POST', input);
  }

  async getBudgetSummary(budgetId: string): Promise<SpendControlBudgetSummary | null> {
    const { status, data } = await this.requestJson<any>(`/api/v1/spend-control/budgets/${encodeURIComponent(budgetId)}`, 'GET');
    if (status === 404 || !data?.ok || !data?.budget) return null;
    return {
      budget: data.budget,
      openHolds: data.openHolds,
      remainingDailyAtomic: data.remainingDailyAtomic,
      remainingTotalAtomic: data.remainingTotalAtomic,
      remainingOrderCount: data.remainingOrderCount,
    };
  }

  async getOrderStatus(orderId: string): Promise<AuthoritativeOrderRecord | null> {
    const { status, data } = await this.requestJson<any>(`/api/v1/spend-control/orders/${encodeURIComponent(orderId)}`, 'GET');
    if (status === 404 || !data?.ok || !data?.order) return null;
    return data.order as AuthoritativeOrderRecord;
  }

  async requestOrderReservation(input: RequestOrderReservationInput): Promise<RequestOrderReservationResult> {
    const { data } = await this.requestJson<RequestOrderReservationResult & { error?: string }>(
      '/api/v1/spend-control/orders/reserve',
      'POST',
      {
        ...input,
        payerAvailableAssetAtomic: input.payerAvailableAssetAtomic !== null ? input.payerAvailableAssetAtomic.toString() : null,
        payerAvailableFeeAtomic: input.payerAvailableFeeAtomic !== null ? input.payerAvailableFeeAtomic.toString() : null,
      },
    );
    if (!data || typeof data.ok !== 'boolean') {
      return {
        ok: false,
        reusedExisting: false,
        code: 'AUTHORITY_UNAVAILABLE',
        reason: (data as any)?.error || 'Remote Spend Control authority returned an invalid reservation response.',
      };
    }
    return data;
  }

  async markSubmitted(
    orderId: string,
    attempt: { attemptId: string; txHash?: string; nonce?: string },
    liveChecks?: { liveBindingNonce?: string; livePayerAddress?: string },
  ): Promise<AuthoritativeOrderRecord> {
    const { status, data } = await this.requestJson<{ ok?: boolean; order?: AuthoritativeOrderRecord; error?: string }>(
      `/api/v1/spend-control/orders/${encodeURIComponent(orderId)}/submit`,
      'POST',
      { attempt, liveChecks },
    );
    if (status >= 400 || !data?.ok || !data.order) {
      throw new Error(data?.error || `Remote authority refused submit for ${orderId} (HTTP ${status}).`);
    }
    return data.order;
  }

  async recordSubmittedTxHash(orderId: string, patch: { txHash: string; nonce?: string }): Promise<AuthoritativeOrderRecord> {
    const { status, data } = await this.requestJson<{ ok?: boolean; order?: AuthoritativeOrderRecord; error?: string }>(
      `/api/v1/spend-control/orders/${encodeURIComponent(orderId)}/txhash`,
      'POST',
      patch,
    );
    if (status >= 400 || !data?.ok || !data.order) {
      throw new Error(data?.error || `Remote authority failed recording txHash for ${orderId} (HTTP ${status}).`);
    }
    return data.order;
  }

  async markUncertainRecoveryPending(
    orderId: string,
    recoveryNote: string,
    attemptPatch?: { txHash?: string; nonce?: string },
  ): Promise<AuthoritativeOrderRecord> {
    const { status, data } = await this.requestJson<{ ok?: boolean; order?: AuthoritativeOrderRecord; error?: string }>(
      `/api/v1/spend-control/orders/${encodeURIComponent(orderId)}/recovery`,
      'POST',
      { recoveryNote, attemptPatch },
    );
    if (status >= 400 || !data?.ok || !data.order) {
      throw new Error(data?.error || `Remote authority failed marking recovery_pending for ${orderId} (HTTP ${status}).`);
    }
    return data.order;
  }

  async markFailedBeforeSubmit(orderId: string, reason: string): Promise<AuthoritativeOrderRecord> {
    const { status, data } = await this.requestJson<{ ok?: boolean; order?: AuthoritativeOrderRecord; error?: string }>(
      `/api/v1/spend-control/orders/${encodeURIComponent(orderId)}/fail-before-submit`,
      'POST',
      { reason },
    );
    if (status >= 400 || !data?.ok || !data.order) {
      throw new Error(data?.error || `Remote authority failed marking failed_before_submit for ${orderId} (HTTP ${status}).`);
    }
    return data.order;
  }

  async markFailedOnChain(
    orderId: string,
    evidence: { txHash?: string; actualBuyerFeeAtomic: string; reason: string },
  ): Promise<AuthoritativeOrderRecord> {
    const { status, data } = await this.requestJson<{ ok?: boolean; order?: AuthoritativeOrderRecord; error?: string }>(
      `/api/v1/spend-control/orders/${encodeURIComponent(orderId)}/fail-onchain`,
      'POST',
      evidence,
    );
    if (status >= 400 || !data?.ok || !data.order) {
      throw new Error(data?.error || `Remote authority failed marking failed_onchain for ${orderId} (HTTP ${status}).`);
    }
    return data.order;
  }

  async markSettled(orderId: string, evidence: OrderSettlementEvidence): Promise<AuthoritativeOrderRecord> {
    const { status, data } = await this.requestJson<{ ok?: boolean; order?: AuthoritativeOrderRecord; error?: string }>(
      `/api/v1/spend-control/orders/${encodeURIComponent(orderId)}/settle`,
      'POST',
      evidence,
    );
    if (status >= 400 || !data?.ok || !data.order) {
      throw new Error(data?.error || `Remote authority failed marking settled for ${orderId} (HTTP ${status}).`);
    }
    return data.order;
  }

  async markDelivered(
    orderId: string,
    input: {
      artifactBytes: Buffer | Uint8Array;
      expectedSha256?: string;
      contentType: string;
      sellerDid: string;
      retrievalTtlMs?: number;
    },
  ): Promise<{ order: AuthoritativeOrderRecord; privateRetrievalToken: string }> {
    const bytesBuf = Buffer.isBuffer(input.artifactBytes) ? input.artifactBytes : Buffer.from(input.artifactBytes);
    const { status, data } = await this.requestJson<{
      ok?: boolean;
      order?: AuthoritativeOrderRecord;
      privateRetrievalToken?: string;
      error?: string;
    }>(`/api/v1/spend-control/orders/${encodeURIComponent(orderId)}/deliver`, 'POST', {
      artifactBase64: bytesBuf.toString('base64'),
      expectedSha256: input.expectedSha256,
      contentType: input.contentType,
      sellerDid: input.sellerDid,
      retrievalTtlMs: input.retrievalTtlMs,
    });
    if (status >= 400 || !data?.ok || !data.order || !data.privateRetrievalToken) {
      throw new Error(data?.error || `Remote authority failed marking delivered for ${orderId} (HTTP ${status}).`);
    }
    return { order: data.order, privateRetrievalToken: data.privateRetrievalToken };
  }
}
