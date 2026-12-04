// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Reusable self-hosted Concordium x402 facilitator.
 *
 * Designed for developers and teams who want full sovereignty over sponsored
 * CCD and Protocol-Level Token (PLT) settlements without relying on a third-party
 * facilitator. Enforces:
 * - Asset allow-list (CCD and/or PLT token IDs such as EURR, USDR)
 * - Optional seller (payTo) allow-list with Concordium alias equivalence
 * - Payload & memo size energy-budget guardrails before sponsor co-signing
 * - Pre-sponsor PLT pause and allow/deny-list eligibility checks
 * - Persistent UTC daily sponsorship limits (global and per-seller)
 * - Extensible policy hook for identity or zero-knowledge proof checks
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { AccountAddress, type BlockItemSummary } from '@concordium/web-sdk';
import {
  CONCORDIUM_MAINNET_CAIP2,
  CONCORDIUM_TESTNET_CAIP2,
  type ExactConcordiumPayloadV2,
} from '@x402/concordium';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from '@x402/core/types';
import {
  checkPayToTokens,
  checkPltAccountEligibility,
  type PltAccountEligibility,
  type PltNodeReader,
} from './plt.js';
import type { SellerIdentityReport } from './proof-policy.js';
import {
  buildSpendStatement,
  verifyPaymentReceiptOnChain,
  type ChainTransferEntry,
  type PaymentReceipt,
} from './statements-receipts.js';

export type ConcordiumCaip2Network =
  | typeof CONCORDIUM_MAINNET_CAIP2
  | typeof CONCORDIUM_TESTNET_CAIP2;

export interface FacilitatorSchemeAdapter {
  getExtra(network: ConcordiumCaip2Network): Record<string, unknown> | undefined;
  getSigners(network: string): string[];
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
}

export interface FacilitatorPolicyContext {
  payload: PaymentPayload;
  requirements: PaymentRequirements;
  payer: string;
}

export type FacilitatorPolicyResult =
  | { ok: true; extensions?: Record<string, unknown> }
  | { ok: false; reason: string; extensions?: Record<string, unknown> };

export type FacilitatorPolicyHook = (
  ctx: FacilitatorPolicyContext,
) => Promise<FacilitatorPolicyResult> | FacilitatorPolicyResult;

export interface SelfHostedFacilitatorConfig {
  network: ConcordiumCaip2Network;
  sponsorAddress: string;
  /** Allowed assets (default: ['CCD']). May include PLT token IDs like 'EURR', 'USDR'. */
  allowedAssets?: string[];
  /** Optional allow-list of merchant payTo Concordium addresses. Omit to allow any seller. */
  allowedSellers?: string[];
  /** Maximum sponsored settlements per UTC day across all sellers (default: 50). */
  dailyLimit?: number;
  /** Maximum sponsored settlements per UTC day per seller account (default: 10). */
  perSellerDailyLimit?: number;
  /** Maximum permitted transaction expiry offset in seconds (default: 120, max: 600). */
  maxExpiryOffsetSeconds?: number;
  /** Maximum permitted memo byte length to bound sponsored transaction energy (default: 256). */
  maxMemoBytes?: number;
  /** Maximum hex-encoded PLT operations byte length to cap energy cost (default: 512). */
  maxPltOperationsBytes?: number;
  /** Optional path to persist UTC daily counters and recent settled records across restarts. */
  stateFile?: string;
  /** Optional policy hook evaluated after cryptographic/PLT checks and before sponsor signing. */
  policyHook?: FacilitatorPolicyHook;
}

export interface SelfHostedFacilitatorHealth {
  status: 'ok';
  network: ConcordiumCaip2Network;
  sponsor: string;
  allowedAssets: string[];
  sellerAllowListCount: number;
  todayUtc: string;
  sponsoredToday: number;
  dailyLimit: number;
  perSellerDailyLimit: number;
  totalSponsored: number;
}

export interface SponsoredSettlementRecord {
  settledAt: string;
  network: ConcordiumCaip2Network;
  asset: string;
  amount: string;
  payer: string;
  payTo: string;
  transaction: string;
}

export interface SelfHostedFacilitator {
  getSupported(): Promise<SupportedResponse>;
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse & { extensions?: Record<string, unknown> }>;
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse & { extensions?: Record<string, unknown> }>;
  getHealth(): SelfHostedFacilitatorHealth;
  getRecentPayments(limit?: number): SponsoredSettlementRecord[];
  checkPayToEligibility(payTo: string, tokenIds?: string[]): Promise<PltAccountEligibility[]>;
}

interface PersistedFacilitatorState {
  day: string;
  totalSponsored: number;
  dailyTotal: number;
  perSeller: Record<string, number>;
  recent: SponsoredSettlementRecord[];
}

function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

function accountBaseKey(address: string): string {
  const parsed = AccountAddress.fromBase58(address);
  return Buffer.from(AccountAddress.toBuffer(parsed)).subarray(0, 29).toString('hex');
}

function readState(stateFile: string | undefined): PersistedFacilitatorState {
  const today = utcDay();
  const empty: PersistedFacilitatorState = {
    day: today,
    totalSponsored: 0,
    dailyTotal: 0,
    perSeller: {},
    recent: [],
  };
  if (!stateFile || !existsSync(stateFile)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as Partial<PersistedFacilitatorState>;
    const sameDay = parsed.day === today;
    return {
      day: today,
      totalSponsored: typeof parsed.totalSponsored === 'number' ? parsed.totalSponsored : 0,
      dailyTotal: sameDay && typeof parsed.dailyTotal === 'number' ? parsed.dailyTotal : 0,
      perSeller: sameDay && parsed.perSeller && typeof parsed.perSeller === 'object' ? { ...parsed.perSeller } : {},
      recent: Array.isArray(parsed.recent) ? parsed.recent.slice(-200) : [],
    };
  } catch {
    return empty;
  }
}

function writeState(stateFile: string | undefined, state: PersistedFacilitatorState): void {
  if (!stateFile) return;
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const temp = `${stateFile}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600, flush: true });
  renameSync(temp, stateFile);
}

function validatePayloadEnergyBounds(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  maxMemoBytes: number,
  maxPltOperationsBytes: number,
  maxExpiryOffsetSeconds: number,
): string | null {
  const concordiumPayload = payload.payload as unknown as Partial<ExactConcordiumPayloadV2> | undefined;
  const tx = concordiumPayload?.signedTransaction;
  if (!tx || typeof tx !== 'object') return null; // Let scheme.verify handle malformed payload shape

  if (tx.header && typeof tx.header.expiry === 'number') {
    const nowSec = Math.floor(Date.now() / 1000);
    if (tx.header.expiry > nowSec + maxExpiryOffsetSeconds) {
      return 'expiry_exceeds_facilitator_limit';
    }
  }

  const txPayload = tx.payload;
  if (!txPayload || typeof txPayload !== 'object') return null;

  if (txPayload.type === 'transferWithMemo') {
    const memo = typeof txPayload.memo === 'string' ? txPayload.memo.replace(/^0x/i, '') : '';
    if (memo.length / 2 > maxMemoBytes) {
      return 'memo_exceeds_energy_cap';
    }
  } else if (txPayload.type === 'tokenUpdate') {
    const ops = typeof txPayload.operations === 'string' ? txPayload.operations.replace(/^0x/i, '') : '';
    if (ops.length / 2 > maxPltOperationsBytes) {
      return 'plt_operations_exceed_energy_cap';
    }
    if (requirements.asset === 'CCD') {
      return 'asset_payload_mismatch';
    }
  } else if (txPayload.type === 'transfer') {
    if (requirements.asset !== 'CCD') {
      return 'asset_payload_mismatch';
    }
  } else {
    return 'unsupported_transaction_payload';
  }

  return null;
}

export function createSelfHostedFacilitator(
  config: SelfHostedFacilitatorConfig,
  deps: {
    scheme: FacilitatorSchemeAdapter;
    node?: PltNodeReader;
    now?: () => number;
  },
): SelfHostedFacilitator {
  if (![CONCORDIUM_MAINNET_CAIP2, CONCORDIUM_TESTNET_CAIP2].includes(config.network)) {
    throw new Error('Unsupported Concordium network');
  }
  const sponsor = AccountAddress.fromBase58(config.sponsorAddress);
  const allowedAssets = (config.allowedAssets && config.allowedAssets.length > 0 ? config.allowedAssets : ['CCD']).map(
    (a) => a.trim(),
  );
  for (const asset of allowedAssets) {
    if (!/^[A-Za-z][A-Za-z0-9._-]{0,31}$/.test(asset)) {
      throw new Error(`Invalid allowed asset identifier: ${asset}`);
    }
  }
  const allowedSellers = (config.allowedSellers ?? []).map((addr) => AccountAddress.fromBase58(addr));
  const dailyLimit = Math.max(1, Math.floor(config.dailyLimit ?? 50));
  const perSellerDailyLimit = Math.max(1, Math.floor(config.perSellerDailyLimit ?? 10));
  const maxExpiryOffsetSeconds = Math.min(600, Math.max(10, Math.floor(config.maxExpiryOffsetSeconds ?? 120)));
  const maxMemoBytes = Math.min(256, Math.max(0, Math.floor(config.maxMemoBytes ?? 256)));
  const maxPltOperationsBytes = Math.min(2048, Math.max(64, Math.floor(config.maxPltOperationsBytes ?? 512)));
  const nowFn = deps.now ?? Date.now;

  let state = readState(config.stateFile);

  function rolloverDay(): void {
    const today = utcDay(nowFn());
    if (state.day !== today) {
      state.day = today;
      state.dailyTotal = 0;
      state.perSeller = {};
      writeState(config.stateFile, state);
    }
  }

  function isSellerAllowed(payTo: AccountAddress.Type): boolean {
    if (allowedSellers.length === 0) return true;
    return allowedSellers.some((allowed) => AccountAddress.isAlias(allowed, payTo));
  }

  function checkQuota(payToAddress: string): string | null {
    rolloverDay();
    if (state.dailyTotal >= dailyLimit) return 'facilitator_daily_limit_reached';
    const sellerKey = accountBaseKey(payToAddress);
    if ((state.perSeller[sellerKey] ?? 0) >= perSellerDailyLimit) {
      return 'seller_daily_limit_reached';
    }
    return null;
  }

  function recordSponsored(requirements: PaymentRequirements, payer: string, transaction: string): void {
    rolloverDay();
    const sellerKey = accountBaseKey(requirements.payTo);
    state.totalSponsored += 1;
    state.dailyTotal += 1;
    state.perSeller[sellerKey] = (state.perSeller[sellerKey] ?? 0) + 1;
    state.recent.push({
      settledAt: new Date(nowFn()).toISOString(),
      network: config.network,
      asset: requirements.asset,
      amount: requirements.amount,
      payer,
      payTo: requirements.payTo,
      transaction,
    });
    if (state.recent.length > 200) {
      state.recent = state.recent.slice(-200);
    }
    writeState(config.stateFile, state);
  }

  async function verifyInternal(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse & { extensions?: Record<string, unknown> }> {
    if (payload.x402Version !== 2) {
      return { isValid: false, invalidReason: 'unsupported_x402_version' };
    }
    if (requirements.scheme !== 'exact' || requirements.network !== config.network) {
      return { isValid: false, invalidReason: 'unsupported_scheme_or_network' };
    }
    if (!allowedAssets.includes(requirements.asset)) {
      return { isValid: false, invalidReason: 'unsupported_asset' };
    }
    if (requirements.extra?.feePayer !== sponsor.address) {
      return { isValid: false, invalidReason: 'sponsor_mismatch' };
    }

    let payTo: AccountAddress.Type;
    try {
      payTo = AccountAddress.fromBase58(requirements.payTo);
    } catch {
      return { isValid: false, invalidReason: 'invalid_payto_address' };
    }

    if (AccountAddress.isAlias(payTo, sponsor)) {
      return { isValid: false, invalidReason: 'payto_matches_sponsor' };
    }
    if (!isSellerAllowed(payTo)) {
      return { isValid: false, invalidReason: 'seller_not_allowed' };
    }

    const energyErr = validatePayloadEnergyBounds(
      payload,
      requirements,
      maxMemoBytes,
      maxPltOperationsBytes,
      maxExpiryOffsetSeconds,
    );
    if (energyErr) {
      return { isValid: false, invalidReason: energyErr };
    }

    const quotaErr = checkQuota(payTo.address);
    if (quotaErr) {
      return { isValid: false, invalidReason: quotaErr };
    }

    const schemeResult = await deps.scheme.verify(payload, requirements);
    if (!schemeResult.isValid || !schemeResult.payer) {
      return schemeResult;
    }

    let payerAccount: AccountAddress.Type;
    try {
      payerAccount = AccountAddress.fromBase58(schemeResult.payer);
    } catch {
      return { isValid: false, invalidReason: 'invalid_payer_address' };
    }
    if (AccountAddress.isAlias(payerAccount, sponsor) || AccountAddress.isAlias(payerAccount, payTo)) {
      return { isValid: false, invalidReason: 'payer_must_be_distinct' };
    }

    // Pre-sponsor PLT checks: avoid burning sponsor CCD fees on paused tokens or blocked accounts.
    if (requirements.asset !== 'CCD' && deps.node) {
      const payToElig = await checkPltAccountEligibility(deps.node, requirements.asset, payTo.address);
      if (!payToElig.eligible) {
        return {
          isValid: false,
          payer: payerAccount.address,
          invalidReason: `payto_${payToElig.reason ?? 'plt_ineligible'}`,
        };
      }
      const payerElig = await checkPltAccountEligibility(deps.node, requirements.asset, payerAccount.address);
      if (!payerElig.eligible) {
        return {
          isValid: false,
          payer: payerAccount.address,
          invalidReason: `payer_${payerElig.reason ?? 'plt_ineligible'}`,
        };
      }
    }

    let extensions: Record<string, unknown> | undefined;
    if (config.policyHook) {
      const policyOutcome = await config.policyHook({
        payload,
        requirements,
        payer: payerAccount.address,
      });
      if (!policyOutcome.ok) {
        return {
          isValid: false,
          payer: payerAccount.address,
          invalidReason: policyOutcome.reason,
          ...(policyOutcome.extensions ? { extensions: policyOutcome.extensions } : {}),
        };
      }
      extensions = policyOutcome.extensions;
    }

    return {
      ...schemeResult,
      payer: payerAccount.address,
      ...(extensions ? { extensions } : {}),
    };
  }

  return {
    async getSupported(): Promise<SupportedResponse> {
      return {
        kinds: [
          {
            x402Version: 2,
            scheme: 'exact',
            network: config.network,
            extra: {
              ...(deps.scheme.getExtra(config.network) ?? {}),
              feePayer: sponsor.address,
              assets: allowedAssets,
            },
          },
        ],
        extensions: [],
        signers: {
          [config.network]: deps.scheme.getSigners(config.network).length > 0
            ? deps.scheme.getSigners(config.network)
            : [sponsor.address],
        },
      };
    },

    verify: verifyInternal,

    async settle(
      payload: PaymentPayload,
      requirements: PaymentRequirements,
    ): Promise<SettleResponse & { extensions?: Record<string, unknown> }> {
      const checked = await verifyInternal(payload, requirements);
      if (!checked.isValid || !checked.payer) {
        return {
          success: false,
          transaction: '',
          network: config.network,
          payer: checked.payer,
          errorReason: checked.invalidReason ?? 'verification_failed',
          ...(checked.extensions ? { extensions: checked.extensions } : {}),
        };
      }

      const settled = await deps.scheme.settle(payload, requirements);
      if (settled.success && settled.transaction) {
        recordSponsored(requirements, settled.payer ?? checked.payer, settled.transaction);
      }
      return {
        ...settled,
        ...(checked.extensions ? { extensions: checked.extensions } : {}),
      };
    },

    getHealth(): SelfHostedFacilitatorHealth {
      rolloverDay();
      return {
        status: 'ok',
        network: config.network,
        sponsor: sponsor.address,
        allowedAssets: [...allowedAssets],
        sellerAllowListCount: allowedSellers.length,
        todayUtc: state.day,
        sponsoredToday: state.dailyTotal,
        dailyLimit,
        perSellerDailyLimit,
        totalSponsored: state.totalSponsored,
      };
    },

    getRecentPayments(limit = 50): SponsoredSettlementRecord[] {
      const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
      return state.recent.slice(-clamped).reverse();
    },

    async checkPayToEligibility(payTo: string, tokenIds?: string[]): Promise<PltAccountEligibility[]> {
      if (!deps.node) return [];
      const targets = tokenIds && tokenIds.length > 0
        ? tokenIds
        : allowedAssets.filter((a) => a !== 'CCD');
      return checkPayToTokens(deps.node, payTo, targets);
    },
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error('Request payload exceeds size limit') as Error & { statusCode?: number };
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

export interface FacilitatorHttpOptions {
  /** Optional bearer token protecting POST /verify and POST /settle (and optionally all routes). */
  bearerToken?: string;
  /** Require bearer token on read-only GET routes too (default: false; always required on POST when set). */
  protectReadRoutes?: boolean;
  maxBodyBytes?: number;
  /** Optional chain transfer reader for GET /statement (defaults to recent sponsored payments). */
  getChainTransfers?: (account: string) => Promise<ChainTransferEntry[]>;
  /** Optional live payee identity resolver used to annotate GET /statement payees. */
  resolvePayeeIdentity?: (payTo: string) => Promise<SellerIdentityReport | undefined>;
  /** Optional finalized transaction summary loader enabling POST /receipt verification. */
  fetchTransactionSummary?: (txHash: string) => Promise<BlockItemSummary | null | undefined>;
}

/**
 * Standard HTTP request handler for a self-hosted Concordium x402 facilitator.
 * Exposes:
 * - GET  /health
 * - GET  /supported
 * - GET  /payments
 * - GET  /payto?payTo=<account>&asset=<tokenId>
 * - GET  /statement?account=<account>
 * - POST /receipt
 * - POST /verify
 * - POST /settle
 */
export function createFacilitatorHttpHandler(
  facilitator: SelfHostedFacilitator,
  options: FacilitatorHttpOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const expectedAuth = options.bearerToken ? sha256(`Bearer ${options.bearerToken}`) : undefined;
  const maxBodyBytes = options.maxBodyBytes ?? 32_768;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    const isWriteRoute = method === 'POST' && (path === '/verify' || path === '/settle');
    if (expectedAuth && (isWriteRoute || options.protectReadRoutes)) {
      const provided = sha256(req.headers.authorization ?? '');
      if (!timingSafeEqual(expectedAuth, provided)) {
        return sendJson(res, 401, { error: 'Facilitator authorization required' });
      }
    }

    try {
      if (method === 'GET' && path === '/health') {
        return sendJson(res, 200, facilitator.getHealth());
      }
      if (method === 'GET' && path === '/supported') {
        return sendJson(res, 200, await facilitator.getSupported());
      }
      if (method === 'GET' && path === '/payments') {
        const limitParam = Number(url.searchParams.get('limit') ?? '50');
        return sendJson(res, 200, {
          payments: facilitator.getRecentPayments(Number.isFinite(limitParam) ? limitParam : 50),
        });
      }
      if (method === 'GET' && path === '/payto') {
        const payTo = url.searchParams.get('payTo')?.trim() ?? '';
        if (!payTo) return sendJson(res, 400, { error: 'payTo query parameter is required' });
        try {
          AccountAddress.fromBase58(payTo);
        } catch {
          return sendJson(res, 400, { error: 'Invalid Concordium payTo address' });
        }
        const assetParam = url.searchParams.get('asset')?.trim();
        const tokens = await facilitator.checkPayToEligibility(payTo, assetParam ? [assetParam] : undefined);
        return sendJson(res, 200, { payTo, tokens });
      }
      if (method === 'GET' && path === '/statement') {
        const account = url.searchParams.get('account')?.trim() ?? '';
        if (!account) return sendJson(res, 400, { error: 'account query parameter is required' });
        try {
          AccountAddress.fromBase58(account);
        } catch {
          return sendJson(res, 400, { error: 'Invalid Concordium account address' });
        }
        const health = facilitator.getHealth();
        const transfers: ChainTransferEntry[] = options.getChainTransfers
          ? await options.getChainTransfers(account)
          : facilitator.getRecentPayments(200).map((p) => ({
              timestamp: p.settledAt,
              txHash: p.transaction,
              network: p.network,
              asset: p.asset,
              amount: p.amount,
              payer: p.payer,
              payTo: p.payTo,
              sponsor: health.sponsor,
            }));
        const statement = await buildSpendStatement(account, transfers, {
          resolvePayeeIdentity: options.resolvePayeeIdentity,
        });
        return sendJson(res, 200, statement);
      }
      if (method === 'POST' && path === '/receipt') {
        if (!options.fetchTransactionSummary) {
          return sendJson(res, 501, { error: 'Receipt on-chain verification is not configured on this instance' });
        }
        const body = (await readJsonBody(req, maxBodyBytes)) as {
          receipt?: PaymentReceipt;
          payer?: string;
          tx?: string;
        };
        if (!body?.receipt || typeof body.payer !== 'string' || typeof body.tx !== 'string' || !/^[a-f0-9]{64}$/i.test(body.tx)) {
          return sendJson(res, 400, { error: 'Expected { receipt, payer, tx } with a 64-hex transaction hash' });
        }
        const summary = await options.fetchTransactionSummary(body.tx);
        const sponsor = facilitator.getHealth().sponsor;
        const result = verifyPaymentReceiptOnChain(body.receipt, body.payer, sponsor, summary);
        return sendJson(res, 200, { tx: body.tx.toLowerCase(), ...result });
      }

      if (method === 'POST' && (path === '/verify' || path === '/settle')) {
        const body = (await readJsonBody(req, maxBodyBytes)) as {
          x402Version?: number;
          paymentPayload?: PaymentPayload;
          paymentRequirements?: PaymentRequirements;
        };
        if (body?.x402Version !== 2 || !body.paymentPayload || !body.paymentRequirements) {
          return sendJson(res, 400, { error: 'Expected an x402 v2 paymentPayload and paymentRequirements' });
        }
        if (path === '/verify') {
          return sendJson(res, 200, await facilitator.verify(body.paymentPayload, body.paymentRequirements));
        }
        return sendJson(res, 200, await facilitator.settle(body.paymentPayload, body.paymentRequirements));
      }

      return sendJson(res, 404, { error: 'Unknown facilitator route' });
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode ?? 502;
      if (status === 413) {
        return sendJson(res, 413, { error: 'Payment payload exceeds size limit' });
      }
      if (err instanceof SyntaxError) {
        return sendJson(res, 400, { error: 'Malformed JSON body' });
      }
      return sendJson(res, 502, { error: 'Facilitator operation unavailable' });
    }
  };
}
