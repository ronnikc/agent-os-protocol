// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Authoritative Spend Control Policy (`@agent-os-protocol/concordium-commerce`, Phase 36 / v5.0.0).
 *
 * Security & product invariants:
 *  - All spending limits belong exclusively to the owner via Spend Control.
 *  - Zero hardcoded runtime defaults, zero silent clamps, zero auto-approve inheritance,
 *    and zero wildcard seller/service fallbacks.
 *  - Fresh profiles start in `browse_only` (Spending Off).
 *  - Native atomic integer base units (`BigInt`) govern purchase amounts and buyer-paid fees
 *    in their own distinct assets (token units and gas units are never added together).
 *  - Optional USD caps require a pinned, fresh trusted rate (display estimates never authorize spend).
 *  - Every active field is committed into the canonical `policyDigest` signed by the verified owner.
 */

import { createHash } from 'node:crypto';
import { AccountAddress } from '@concordium/web-sdk';

export const SPEND_CONTROL_POLICY_SCHEMA = 'agent-os-spend-control-policy/v1' as const;

export const SPEND_CONTROL_ERROR_CODES = {
  POLICY_MISSING: 'SPEND_POLICY_MISSING',
  POLICY_UNSIGNED: 'SPEND_POLICY_UNSIGNED',
  POLICY_INVALID: 'SPEND_POLICY_INVALID',
  POLICY_DIGEST_MISMATCH: 'SPEND_POLICY_DIGEST_MISMATCH',
  POLICY_EXPIRED: 'SPEND_POLICY_EXPIRED',
  POLICY_SUPERSEDED: 'SPEND_POLICY_SUPERSEDED',
  POLICY_FROZEN: 'SPEND_POLICY_FROZEN',
  POLICY_REVOKED: 'SPEND_POLICY_REVOKED',
  BROWSE_ONLY: 'SPEND_MODE_BROWSE_ONLY',
  PAYER_IS_OWNER_ACCOUNT: 'SPEND_PAYER_IS_OWNER_ACCOUNT',
  PAYER_BINDING_MISMATCH: 'SPEND_PAYER_BINDING_MISMATCH',
  NETWORK_MISMATCH: 'SPEND_NETWORK_MISMATCH',
  ASSET_MISMATCH: 'SPEND_ASSET_MISMATCH',
  FEE_ASSET_MISMATCH: 'SPEND_FEE_ASSET_MISMATCH',
  SELLER_NOT_ALLOWED: 'SPEND_SELLER_NOT_ALLOWED',
  SERVICE_NOT_ALLOWED: 'SPEND_SERVICE_NOT_ALLOWED',
  HARD_PER_ORDER_EXCEEDED: 'SPEND_HARD_PER_ORDER_EXCEEDED',
  HARD_DAILY_EXCEEDED: 'SPEND_HARD_DAILY_EXCEEDED',
  HARD_TOTAL_EXCEEDED: 'SPEND_HARD_TOTAL_EXCEEDED',
  HARD_ORDER_COUNT_EXCEEDED: 'SPEND_HARD_ORDER_COUNT_EXCEEDED',
  HARD_FEE_CAP_EXCEEDED: 'SPEND_HARD_FEE_CAP_EXCEEDED',
  HARD_USD_PER_ORDER_EXCEEDED: 'SPEND_HARD_USD_PER_ORDER_EXCEEDED',
  HARD_USD_DAILY_EXCEEDED: 'SPEND_HARD_USD_DAILY_EXCEEDED',
  USD_RATE_UNAVAILABLE_OR_STALE: 'SPEND_USD_RATE_UNAVAILABLE_OR_STALE',
  INSUFFICIENT_AVAILABLE_FUNDS: 'SPEND_INSUFFICIENT_AVAILABLE_FUNDS',
  ZERO_CAP_BLOCKS_SPEND: 'SPEND_ZERO_CAP_BLOCKS_SPEND',
  APPROVAL_REQUIRED: 'SPEND_OWNER_APPROVAL_REQUIRED',
} as const;

export type SpendApprovalMode = 'browse_only' | 'ask_every_time' | 'auto_within_limits';

export interface SpendAssetSpec {
  /** Exact asset identifier (e.g. `CCD`, `PLT:EURQ`, `eip155:8453/erc20:0x8335...`, `solana:mainnet/spl:EPjF...`). */
  assetId: string;
  symbol: string;
  decimals: number;
}

export type OptionalAtomicCap =
  | { mode: 'capped'; atomic: string }
  | { mode: 'unlimited' };

export type OptionalOrderCountCap =
  | { mode: 'capped'; count: number }
  | { mode: 'unlimited' };

export type SellerScopeRule =
  | { mode: 'allowlist'; allowedSellers: string[] }
  | { mode: 'explicit_any_verified' };

export type ServiceScopeRule =
  | { mode: 'allowlist'; allowedServices: string[] }
  | { mode: 'explicit_any_for_seller' };

export type OptionalUsdLimits =
  | { enabled: false }
  | {
      enabled: true;
      /** Micro-USD integer strings ($1.00 = "1000000") for exact integer arithmetic with conservative rounding. */
      maxPerOrderUsdMicros?: string;
      maxDailyUsdMicros?: string;
      autoApproveMaxUsdMicros?: string;
      maxRateAgeSec: number;
      trustedRateSources: string[];
    };

export interface SpendPolicyOwnerSignature {
  scheme: 'concordium-ed25519' | 'webauthn-es256' | 'ed25519';
  signerRef: string;
  signature: string;
  signedAt: string;
}

/**
 * Unsigned Spend Control Policy payload — every active field is committed into `policyDigest`.
 */
export interface SpendControlPolicyPayload {
  schema: typeof SPEND_CONTROL_POLICY_SCHEMA;
  /** Stable policy document identifier. */
  policyId: string;
  /** Stable budget identity independent of policy version, session, connector, or retry. */
  budgetId: string;
  /** Monotonically increasing positive integer version. */
  version: number;
  /** Verified owner DID (e.g. `did:ccd:mainnet:4...` or `did:ccd:testnet:4...`). */
  ownerDid: string;
  /** Verified owner base account address (used to enforce distinct dedicated payer). */
  ownerAccountAddress: string;
  /** Bound buyer Agent DID (CIS-8004). */
  agentDid: string;
  /** Target CAIP-2 network (e.g. `ccd:mainnet`, `ccd:testnet`, `eip155:8453`). */
  network: string;
  /** Dedicated owner-controlled payer address (or verified hosted treasury account when fundingSource === 'hosted_balance'; MUST differ from owner account and its aliases). */
  payerAddress: string;
  /** Optional explicit funding source bound into the owner-signed policy (`dedicated_payer` default, or `hosted_balance`). */
  fundingSource?: 'dedicated_payer' | 'hosted_balance';
  /** Finalized on-chain CIS-8004 wallet-binding rotation nonce (non-negative integer string). */
  bindingNonce: string;
  /** Exact purchase asset spec. */
  asset: SpendAssetSpec;
  /** Separate fee asset spec (never added to token purchase units when assets differ). */
  feeAsset: SpendAssetSpec;
  /** Explicit owner choice; never inferred. */
  approvalMode: SpendApprovalMode;
  limits: {
    /** Hard max purchase amount per order in `asset` atomic base units (`"0"` blocks positive spend). */
    maxPerOrderAtomic: string;
    /** Hard max daily purchase amount in `asset` atomic base units (`>= maxPerOrderAtomic`). */
    maxDailyAtomic: string;
    /** Daily budget reset timezone (normative `'UTC'`). */
    dailyResetTz: 'UTC';
    /** Explicit cumulative lifetime limit across this `budgetId`. */
    maxTotalPolicy: OptionalAtomicCap;
    /** Explicit distinct purchase count limit across this `budgetId`. */
    maxOrderCountPolicy: OptionalOrderCountCap;
    /** Hard max buyer-paid network fee per order in `feeAsset` atomic units (`"0"` permits fee-free/sponsored only). */
    maxBuyerFeeAtomic: string;
    /**
     * Required when `approvalMode === 'auto_within_limits'`; must be `null` otherwise.
     * NEVER inherited from `maxPerOrderAtomic`. Explicit `"0"` forces owner approval on every positive order.
     */
    autoApproveMaxAtomic: string | null;
    /** Optional user-enabled USD constraints (never evaluated from display-only spot feeds). */
    usdLimits: OptionalUsdLimits;
    /** Optional owner choice: when true and purchase+fee share the same asset, daily & lifetime caps include buyer fees too. */
    includeSameAssetFeeInCaps?: boolean;
  };
  sellerScope: SellerScopeRule;
  serviceScope: ServiceScopeRule;
  /** Optional explicit allowed operation list (e.g. `['x402-pay']`). */
  allowedOperations: string[];
  issuedAt: string;
  expiresAt: string;
}

export interface SignedSpendControlPolicy extends SpendControlPolicyPayload {
  /** Canonical SHA-256 hex digest of the versioned `SpendControlPolicyPayload` (excluding `policyDigest` & `ownerSignature`). */
  policyDigest: string;
  ownerSignature: SpendPolicyOwnerSignature;
}

export interface SpendControlValidationResult {
  valid: boolean;
  errors: Array<{ field: string; code: string; message: string }>;
}

export interface PinnedUsdRate {
  assetId: string;
  /** Micro-USD per 1 whole token (e.g., $0.00161671 -> "1617" or exact numerator/denominator via micro-USD per 1e6 units). */
  usdMicrosPerWholeUnit: string;
  source: string;
  observedAt: string;
}

export interface SpendBudgetUsageSnapshot {
  /** UTC day key `YYYY-MM-DD`. */
  dailyWindowKey: string;
  /** Committed settled purchase spend in `asset` atomic units for current UTC day. */
  dailyCommittedAtomic: bigint;
  /** Unresolved held purchase reservations in `asset` atomic units (carried across UTC midnight). */
  openHoldPurchaseAtomic: bigint;
  /** Committed settled purchase spend across all time for this `budgetId`. */
  totalCommittedAtomic: bigint;
  /** Distinct committed + held order count across this `budgetId`. */
  distinctOrderCount: number;
  /** Committed + held micro-USD for current UTC day (when USD limits enabled). */
  dailyCommittedAndHeldUsdMicros: bigint;
  /** Available confirmed payer balance in `asset` atomic units (`null` if balance unknown -> fail closed!). */
  payerAvailableAssetAtomic: bigint | null;
  /** Available confirmed payer balance in `feeAsset` atomic units (`null` if unknown -> fail closed when fee > 0!). */
  payerAvailableFeeAtomic: bigint | null;
}

export interface SpendOrderQuoteForDecision {
  orderId: string;
  network: string;
  assetId: string;
  purchaseAtomic: string;
  feeAssetId: string;
  buyerFeeAtomic: string;
  sellerDid: string;
  sellerOrigin: string;
  serviceSlug: string;
  /** Optional server-resolved marketplace listing incarnation ID (prevents delete+recreate swap before debit). */
  serviceListingId?: string;
  /** Optional server-resolved SHA-256 digest of material service offer terms at quote time. */
  serviceTermsDigest?: string;
  payeeAddress: string;
  operation: string;
  quoteExpiresAt: string;
}

export interface SpendControlDecisionContext {
  policy: SignedSpendControlPolicy | null | undefined;
  /** Live verification flags checked at the last controllable point before reserving/signing. */
  policyFrozen: boolean;
  policyRevoked: boolean;
  supersededByVersion?: number;
  liveBindingNonce?: string;
  livePayerAddress?: string;
  /** Optional cryptographic verification callback for `ownerSignature`. */
  verifyOwnerSignature?: (policy: SignedSpendControlPolicy) => boolean;
  quote: SpendOrderQuoteForDecision;
  usage: SpendBudgetUsageSnapshot;
  pinnedUsdRate?: PinnedUsdRate | null;
  nowMs?: number;
}

export type SpendControlDecisionOutcome =
  | {
      decision: 'deny';
      code: string;
      reason: string;
      policyId?: string;
      policyVersion?: number;
      policyDigest?: string;
    }
  | {
      decision: 'approval_required';
      code: typeof SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED;
      reason: string;
      policyId: string;
      policyVersion: number;
      policyDigest: string;
      computedUsdMicros?: string;
    }
  | {
      decision: 'authorized_auto';
      reason: string;
      policyId: string;
      policyVersion: number;
      policyDigest: string;
      computedUsdMicros?: string;
    };

const NON_NEGATIVE_INT_RE = /^(0|[1-9]\d*)$/;

function parseExactNonNegativeBigInt(raw: unknown): bigint | null {
  if (typeof raw !== 'string' || !NON_NEGATIVE_INT_RE.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

function canonicalSort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSort);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalSort(v);
    }
    return out;
  }
  return value;
}

/**
 * Strips `policyDigest` and `ownerSignature` and hashes the canonical versioned policy payload.
 */
export function extractUnsignedSpendControlPayload(
  policy: SpendControlPolicyPayload | SignedSpendControlPolicy,
): SpendControlPolicyPayload {
  const {
    policyDigest: _d,
    ownerSignature: _s,
    ...rest
  } = policy as SignedSpendControlPolicy;
  return rest;
}

export function computeSpendControlPolicyDigest(
  policy: SpendControlPolicyPayload | SignedSpendControlPolicy,
): string {
  const unsigned = extractUnsignedSpendControlPayload(policy);
  const canonical = JSON.stringify(canonicalSort(unsigned));
  return createHash('sha256').update(`agent-os-spend-control-policy-v1:${canonical}`, 'utf8').digest('hex');
}

/**
 * Checks whether two Concordium addresses are identical OR aliases of the same account
 * (first 29 bytes of the 32-byte Concordium account address match -> same account alias!).
 */
export function areSameAccountOrAlias(network: string, a: string, b: string): boolean {
  const left = String(a || '').trim();
  const right = String(b || '').trim();
  if (!left || !right) return false;
  if (left === right) return true;
  if (network.startsWith('ccd:')) {
    try {
      const addrA = AccountAddress.fromBase58(left);
      const addrB = AccountAddress.fromBase58(right);
      const bufA = Buffer.from(AccountAddress.toBuffer(addrA));
      const bufB = Buffer.from(AccountAddress.toBuffer(addrB));
      if (bufA.length >= 29 && bufB.length >= 29 && bufA.subarray(0, 29).equals(bufB.subarray(0, 29))) {
        return true;
      }
    } catch {
      return false;
    }
  }
  if (network.startsWith('eip155:')) {
    return left.toLowerCase() === right.toLowerCase();
  }
  return false;
}

/**
 * Validates a Spend Control policy strictly with zero silent defaults or clamping.
 */
export function validateSpendControlPolicy(
  policy: SpendControlPolicyPayload | SignedSpendControlPolicy,
  options: { requireSignature?: boolean; nowMs?: number } = {},
): SpendControlValidationResult {
  const errors: Array<{ field: string; code: string; message: string }> = [];
  const addErr = (field: string, code: string, message: string) => errors.push({ field, code, message });

  if (!policy || typeof policy !== 'object') {
    addErr('policy', SPEND_CONTROL_ERROR_CODES.POLICY_MISSING, 'Spend Control policy object is required.');
    return { valid: false, errors };
  }

  if (policy.schema !== SPEND_CONTROL_POLICY_SCHEMA) {
    addErr('schema', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, `schema must be "${SPEND_CONTROL_POLICY_SCHEMA}".`);
  }
  if (!policy.policyId?.trim()) addErr('policyId', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'policyId is required.');
  if (!policy.budgetId?.trim()) addErr('budgetId', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'budgetId is required.');
  if (!Number.isSafeInteger(policy.version) || policy.version < 1) {
    addErr('version', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'version must be a positive integer.');
  }
  if (!policy.ownerDid?.trim()) addErr('ownerDid', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'ownerDid is required.');
  if (!policy.ownerAccountAddress?.trim()) {
    addErr('ownerAccountAddress', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'ownerAccountAddress is required.');
  }
  if (!policy.agentDid?.trim()) addErr('agentDid', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'agentDid is required.');
  if (!policy.network?.trim()) addErr('network', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'network is required.');
  if (!policy.payerAddress?.trim()) addErr('payerAddress', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'payerAddress is required.');

  if (
    policy.network &&
    policy.ownerAccountAddress &&
    policy.payerAddress &&
    areSameAccountOrAlias(policy.network, policy.ownerAccountAddress, policy.payerAddress)
  ) {
    addErr(
      'payerAddress',
      SPEND_CONTROL_ERROR_CODES.PAYER_IS_OWNER_ACCOUNT,
      'Dedicated agent payerAddress must be distinct from the owner account and its aliases.',
    );
  }

  if (policy.fundingSource !== undefined && policy.fundingSource !== 'dedicated_payer' && policy.fundingSource !== 'hosted_balance') {
    addErr('fundingSource', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'fundingSource must be "dedicated_payer" or "hosted_balance".');
  }
  if (parseExactNonNegativeBigInt(policy.bindingNonce) === null) {
    addErr('bindingNonce', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'bindingNonce must be a non-negative integer string.');
  }

  // Asset & Fee Asset specs
  if (!policy.asset?.assetId?.trim() || !policy.asset?.symbol?.trim() || !Number.isInteger(policy.asset?.decimals) || policy.asset.decimals < 0 || policy.asset.decimals > 18) {
    addErr('asset', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'asset must specify assetId, symbol, and integer decimals (0..18).');
  }
  if (!policy.feeAsset?.assetId?.trim() || !policy.feeAsset?.symbol?.trim() || !Number.isInteger(policy.feeAsset?.decimals) || policy.feeAsset.decimals < 0 || policy.feeAsset.decimals > 18) {
    addErr('feeAsset', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'feeAsset must specify assetId, symbol, and integer decimals (0..18).');
  }

  if (!['browse_only', 'ask_every_time', 'auto_within_limits'].includes(policy.approvalMode)) {
    addErr('approvalMode', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'approvalMode must be browse_only, ask_every_time, or auto_within_limits.');
  }

  // Limits validation
  const limits = policy.limits;
  if (!limits || typeof limits !== 'object') {
    addErr('limits', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'limits object is required.');
  } else {
    const maxPerOrder = parseExactNonNegativeBigInt(limits.maxPerOrderAtomic);
    const maxDaily = parseExactNonNegativeBigInt(limits.maxDailyAtomic);
    const maxBuyerFee = parseExactNonNegativeBigInt(limits.maxBuyerFeeAtomic);
    if (maxPerOrder === null) addErr('limits.maxPerOrderAtomic', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'maxPerOrderAtomic must be a non-negative integer string.');
    if (maxDaily === null) addErr('limits.maxDailyAtomic', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'maxDailyAtomic must be a non-negative integer string.');
    if (maxBuyerFee === null) addErr('limits.maxBuyerFeeAtomic', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'maxBuyerFeeAtomic must be a non-negative integer string.');
    if (maxPerOrder !== null && maxDaily !== null && maxDaily < maxPerOrder) {
      addErr('limits.maxDailyAtomic', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'maxDailyAtomic cannot be less than maxPerOrderAtomic.');
    }
    if (limits.dailyResetTz !== 'UTC') {
      addErr('limits.dailyResetTz', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'dailyResetTz must be "UTC".');
    }

    // Explicit optional maxTotalPolicy
    if (!limits.maxTotalPolicy || !['capped', 'unlimited'].includes(limits.maxTotalPolicy.mode)) {
      addErr('limits.maxTotalPolicy', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'maxTotalPolicy must explicitly be { mode: "capped", atomic } or { mode: "unlimited" }.');
    } else if (limits.maxTotalPolicy.mode === 'capped') {
      const maxTotal = parseExactNonNegativeBigInt(limits.maxTotalPolicy.atomic);
      if (maxTotal === null) {
        addErr('limits.maxTotalPolicy.atomic', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'maxTotalPolicy.atomic must be a non-negative integer string.');
      } else if (maxPerOrder !== null && maxTotal > 0n && maxTotal < maxPerOrder) {
        addErr('limits.maxTotalPolicy.atomic', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'maxTotalPolicy.atomic cannot be less than maxPerOrderAtomic when non-zero.');
      }
    }

    // Explicit optional maxOrderCountPolicy
    if (!limits.maxOrderCountPolicy || !['capped', 'unlimited'].includes(limits.maxOrderCountPolicy.mode)) {
      addErr('limits.maxOrderCountPolicy', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'maxOrderCountPolicy must explicitly be { mode: "capped", count } or { mode: "unlimited" }.');
    } else if (limits.maxOrderCountPolicy.mode === 'capped') {
      if (!Number.isSafeInteger(limits.maxOrderCountPolicy.count) || limits.maxOrderCountPolicy.count < 0) {
        addErr('limits.maxOrderCountPolicy.count', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'maxOrderCountPolicy.count must be a non-negative safe integer.');
      }
    }

    // Explicit autoApproveMaxAtomic (NEVER inferred from maxPerOrderAtomic)
    if (policy.approvalMode === 'auto_within_limits') {
      const autoMax = parseExactNonNegativeBigInt(limits.autoApproveMaxAtomic);
      if (autoMax === null) {
        addErr(
          'limits.autoApproveMaxAtomic',
          SPEND_CONTROL_ERROR_CODES.POLICY_INVALID,
          'autoApproveMaxAtomic is required (non-negative integer string) when approvalMode is auto_within_limits.',
        );
      } else if (maxPerOrder !== null && autoMax > maxPerOrder) {
        addErr(
          'limits.autoApproveMaxAtomic',
          SPEND_CONTROL_ERROR_CODES.POLICY_INVALID,
          'autoApproveMaxAtomic cannot exceed maxPerOrderAtomic.',
        );
      }
    } else if (limits.autoApproveMaxAtomic !== null) {
      addErr(
        'limits.autoApproveMaxAtomic',
        SPEND_CONTROL_ERROR_CODES.POLICY_INVALID,
        'autoApproveMaxAtomic must be null unless approvalMode is auto_within_limits.',
      );
    }

    // Optional USD limits validation
    if (!limits.usdLimits || typeof limits.usdLimits.enabled !== 'boolean') {
      addErr('limits.usdLimits', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'usdLimits must explicitly set enabled: true or false.');
    } else if (limits.usdLimits.enabled) {
      if (!Number.isSafeInteger(limits.usdLimits.maxRateAgeSec) || limits.usdLimits.maxRateAgeSec < 1 || limits.usdLimits.maxRateAgeSec > 3600) {
        addErr('limits.usdLimits.maxRateAgeSec', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'maxRateAgeSec must be 1..3600 seconds.');
      }
      if (!Array.isArray(limits.usdLimits.trustedRateSources) || limits.usdLimits.trustedRateSources.length === 0) {
        addErr('limits.usdLimits.trustedRateSources', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'trustedRateSources must list at least one approved rate source.');
      }
      for (const key of ['maxPerOrderUsdMicros', 'maxDailyUsdMicros', 'autoApproveMaxUsdMicros'] as const) {
        const val = limits.usdLimits[key];
        if (val !== undefined && parseExactNonNegativeBigInt(val) === null) {
          addErr(`limits.usdLimits.${key}`, SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, `${key} must be a non-negative integer micro-USD string.`);
        }
      }
    }
  }

  // Explicit Seller Scope (blank allowlist NEVER expands to wildcard)
  if (!policy.sellerScope || !['allowlist', 'explicit_any_verified'].includes(policy.sellerScope.mode)) {
    addErr('sellerScope', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'sellerScope must be allowlist or explicit_any_verified.');
  } else if (policy.sellerScope.mode === 'allowlist') {
    const cleaned = Array.isArray(policy.sellerScope.allowedSellers)
      ? policy.sellerScope.allowedSellers.map((s) => s.trim()).filter(Boolean)
      : [];
    if (policy.approvalMode !== 'browse_only' && cleaned.length === 0) {
      addErr('sellerScope.allowedSellers', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'allowedSellers cannot be empty in allowlist mode when spending is enabled.');
    }
  }

  // Explicit Service Scope (blank allowlist NEVER expands to wildcard)
  if (!policy.serviceScope || !['allowlist', 'explicit_any_for_seller'].includes(policy.serviceScope.mode)) {
    addErr('serviceScope', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'serviceScope must be allowlist or explicit_any_for_seller.');
  } else if (policy.serviceScope.mode === 'allowlist') {
    const cleaned = Array.isArray(policy.serviceScope.allowedServices)
      ? policy.serviceScope.allowedServices.map((s) => s.trim()).filter(Boolean)
      : [];
    if (policy.approvalMode !== 'browse_only' && cleaned.length === 0) {
      addErr('serviceScope.allowedServices', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'allowedServices cannot be empty in allowlist mode when spending is enabled.');
    }
  }

  if (!Array.isArray(policy.allowedOperations) || policy.allowedOperations.length === 0) {
    addErr('allowedOperations', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'allowedOperations must include at least one operation.');
  }

  const issuedMs = Date.parse(policy.issuedAt || '');
  const expiresMs = Date.parse(policy.expiresAt || '');
  if (!Number.isFinite(issuedMs)) addErr('issuedAt', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'issuedAt must be a valid ISO timestamp.');
  if (!Number.isFinite(expiresMs)) addErr('expiresAt', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'expiresAt must be a valid ISO timestamp.');
  if (Number.isFinite(issuedMs) && Number.isFinite(expiresMs) && expiresMs <= issuedMs) {
    addErr('expiresAt', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'expiresAt must be strictly after issuedAt.');
  }
  if (options.nowMs !== undefined && Number.isFinite(expiresMs) && expiresMs <= options.nowMs) {
    addErr('expiresAt', SPEND_CONTROL_ERROR_CODES.POLICY_EXPIRED, 'Spend Control policy has expired.');
  }

  // Signature & canonical digest checks
  if (options.requireSignature) {
    const signed = policy as SignedSpendControlPolicy;
    if (!signed.policyDigest?.trim() || !signed.ownerSignature?.signature?.trim() || !signed.ownerSignature?.signerRef?.trim()) {
      addErr('ownerSignature', SPEND_CONTROL_ERROR_CODES.POLICY_UNSIGNED, 'Active Spend Control policy requires a verified owner signature and policyDigest.');
    } else {
      if ((signed.ownerSignature.scheme as string) === 'demo-preview-only') {
        addErr('ownerSignature.scheme', SPEND_CONTROL_ERROR_CODES.POLICY_UNSIGNED, 'Demo preview signatures cannot authorize an active Spend Control policy.');
      }
      const expectedDigest = computeSpendControlPolicyDigest(signed);
      if (signed.policyDigest !== expectedDigest) {
        addErr('policyDigest', SPEND_CONTROL_ERROR_CODES.POLICY_DIGEST_MISMATCH, 'policyDigest does not match canonical policy payload.');
      }
      if (signed.ownerSignature.signerRef !== signed.ownerDid && signed.ownerSignature.signerRef !== signed.ownerAccountAddress) {
        addErr('ownerSignature.signerRef', SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, 'ownerSignature.signerRef must match the verified policy owner.');
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/** Canonical human-readable message signed by Concordium Owner Wallet for a Spend Control policy. */
export function buildSpendControlPolicySigningMessage(policy: {
  version: number;
  budgetId: string;
  policyDigest: string;
}): string {
  return `Agent OS Spend Control Policy v${policy.version}\nBudget: ${policy.budgetId}\nDigest: ${policy.policyDigest}`;
}

/** Canonical human-readable message signed by Concordium Owner Wallet for an out-of-band order decision. */
export function buildOwnerApprovalSigningMessage(input: {
  decision: 'approve' | 'reject';
  orderId: string;
  challengeId: string;
  termsDigest: string;
  policyVersion: number;
  expiresAt: string;
}): string {
  return [
    `Agent OS Owner ${input.decision.toUpperCase()}`,
    `Order: ${input.orderId}`,
    `Challenge: ${input.challengeId}`,
    `Terms: ${input.termsDigest}`,
    `PolicyVersion: ${input.policyVersion}`,
    `ExpiresAt: ${input.expiresAt}`,
  ].join('\n');
}

/**
 * Conservative integer ceiling conversion from atomic units to micro-USD (`$1.00 = 1_000_000`).
 * Always rounds UP so a user's USD limit is never exceeded due to truncation.
 */
export function convertAtomicToUsdMicrosCeiling(
  atomicAmount: bigint,
  decimals: number,
  usdMicrosPerWholeUnit: bigint,
): bigint {
  if (atomicAmount <= 0n) return 0n;
  const scale = 10n ** BigInt(decimals);
  const numerator = atomicAmount * usdMicrosPerWholeUnit;
  return (numerator + scale - 1n) / scale;
}

/**
 * Single authoritative decision engine shared across Panel, `/launch/`, `/services/`,
 * `agent-os pay`, Local MCP, and Hosted MCP.
 */
export function evaluateSpendControlDecision(ctx: SpendControlDecisionContext): SpendControlDecisionOutcome {
  const now = ctx.nowMs ?? Date.now();
  const policy = ctx.policy;
  if (!policy) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.POLICY_MISSING,
      reason: 'Spending is off — configure and sign Spend Control before authorizing any payment.',
    };
  }

  const meta = {
    policyId: policy.policyId,
    policyVersion: policy.version,
    policyDigest: policy.policyDigest,
  };

  if (ctx.policyRevoked) {
    return { decision: 'deny', code: SPEND_CONTROL_ERROR_CODES.POLICY_REVOKED, reason: 'Spend Control policy has been revoked by the owner.', ...meta };
  }
  if (ctx.policyFrozen) {
    return { decision: 'deny', code: SPEND_CONTROL_ERROR_CODES.POLICY_FROZEN, reason: 'Agent spending is frozen by the owner.', ...meta };
  }
  if (ctx.supersededByVersion !== undefined && ctx.supersededByVersion > policy.version) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.POLICY_SUPERSEDED,
      reason: `Policy version ${policy.version} was superseded by version ${ctx.supersededByVersion}.`,
      ...meta,
    };
  }

  const validation = validateSpendControlPolicy(policy, { requireSignature: true, nowMs: now });
  if (!validation.valid) {
    return {
      decision: 'deny',
      code: validation.errors[0]?.code || SPEND_CONTROL_ERROR_CODES.POLICY_INVALID,
      reason: validation.errors.map((e) => `${e.field}: ${e.message}`).join('; '),
      ...meta,
    };
  }

  if (ctx.verifyOwnerSignature && !ctx.verifyOwnerSignature(policy)) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.POLICY_UNSIGNED,
      reason: 'Owner cryptographic signature verification failed for Spend Control policy.',
      ...meta,
    };
  }

  if (policy.approvalMode === 'browse_only') {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.BROWSE_ONLY,
      reason: 'Spend Control is set to Browse Only. Change mode in Spend Control to enable purchases.',
      ...meta,
    };
  }

  // Payer binding verification against live on-chain state when provided
  if (ctx.liveBindingNonce !== undefined && ctx.liveBindingNonce !== policy.bindingNonce) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH,
      reason: 'On-chain payer binding nonce changed; refresh and re-sign Spend Control.',
      ...meta,
    };
  }
  if (ctx.livePayerAddress !== undefined && ctx.livePayerAddress !== policy.payerAddress) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH,
      reason: 'Connected payer address does not match the dedicated payer bound in Spend Control.',
      ...meta,
    };
  }

  // Quote validation & exact matching
  const q = ctx.quote;
  const quoteExpMs = Date.parse(q.quoteExpiresAt || '');
  if (!Number.isFinite(quoteExpMs) || quoteExpMs <= now) {
    return { decision: 'deny', code: SPEND_CONTROL_ERROR_CODES.POLICY_EXPIRED, reason: 'Merchant quote has expired; fetch a fresh quote.', ...meta };
  }
  if (q.network !== policy.network) {
    return { decision: 'deny', code: SPEND_CONTROL_ERROR_CODES.NETWORK_MISMATCH, reason: `Quote network "${q.network}" does not match Spend Control network "${policy.network}".`, ...meta };
  }
  if (q.assetId !== policy.asset.assetId) {
    return { decision: 'deny', code: SPEND_CONTROL_ERROR_CODES.ASSET_MISMATCH, reason: `Quote asset "${q.assetId}" does not match Spend Control asset "${policy.asset.assetId}".`, ...meta };
  }
  if (q.feeAssetId !== policy.feeAsset.assetId) {
    return { decision: 'deny', code: SPEND_CONTROL_ERROR_CODES.FEE_ASSET_MISMATCH, reason: `Fee asset "${q.feeAssetId}" does not match Spend Control feeAsset "${policy.feeAsset.assetId}".`, ...meta };
  }
  if (!policy.allowedOperations.includes(q.operation)) {
    return { decision: 'deny', code: SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, reason: `Operation "${q.operation}" is not authorized in Spend Control.`, ...meta };
  }

  const purchaseAtomic = parseExactNonNegativeBigInt(q.purchaseAtomic);
  const buyerFeeAtomic = parseExactNonNegativeBigInt(q.buyerFeeAtomic);
  if (purchaseAtomic === null || buyerFeeAtomic === null) {
    return { decision: 'deny', code: SPEND_CONTROL_ERROR_CODES.POLICY_INVALID, reason: 'Quote purchaseAtomic and buyerFeeAtomic must be exact non-negative integer base units.', ...meta };
  }

  if (!q.payeeAddress || !q.payeeAddress.trim()) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.POLICY_INVALID,
      reason: 'Merchant quote must include a verified payeeAddress.',
      ...meta,
    };
  }
  if (!q.sellerOrigin || !q.sellerOrigin.trim()) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.POLICY_INVALID,
      reason: 'Merchant quote must include a verified sellerOrigin.',
      ...meta,
    };
  }

  // Seller & service scope checks (typed strict binding — blank allowlist never grants access)
  if (policy.sellerScope.mode === 'allowlist') {
    const normalizedOrigin = (() => {
      try {
        return new URL(q.sellerOrigin).origin.toLowerCase();
      } catch {
        return q.sellerOrigin.trim().toLowerCase();
      }
    })();
    const normalizedHost = (() => {
      try {
        return new URL(q.sellerOrigin).hostname.toLowerCase();
      } catch {
        return q.sellerOrigin.trim().toLowerCase();
      }
    })();
    const matched = policy.sellerScope.allowedSellers.some((rawEntry) => {
      const entry = rawEntry.trim();
      if (!entry) return false;
      // Paired `seller|payee` entry requires BOTH seller identity and exact payee destination to match
      if (entry.includes('|')) {
        const [sellerPart, payeePart] = entry.split('|').map((s) => s.trim());
        if (!sellerPart || !payeePart || payeePart !== q.payeeAddress) return false;
        if (sellerPart.startsWith('did:')) return sellerPart === q.sellerDid;
        try {
          return new URL(sellerPart).origin.toLowerCase() === normalizedOrigin;
        } catch {
          return sellerPart.toLowerCase() === normalizedHost || sellerPart.toLowerCase() === normalizedOrigin;
        }
      }
      if (entry.startsWith('did:')) {
        return Boolean(q.sellerDid) && entry === q.sellerDid;
      }
      if (/^https?:\/\//i.test(entry)) {
        try {
          return new URL(entry).origin.toLowerCase() === normalizedOrigin;
        } catch {
          return false;
        }
      }
      if (entry.includes('.')) {
        return entry.toLowerCase() === normalizedHost;
      }
      return entry === q.payeeAddress;
    });
    if (!matched) {
      return {
        decision: 'deny',
        code: SPEND_CONTROL_ERROR_CODES.SELLER_NOT_ALLOWED,
        reason: `Seller "${q.sellerDid || q.sellerOrigin}" (payee ${q.payeeAddress}) is not authorized in your Spend Control allowlist.`,
        ...meta,
      };
    }
  }
  if (policy.serviceScope.mode === 'allowlist') {
    const allowedSvc = new Set(policy.serviceScope.allowedServices.map((s) => s.trim()));
    if (!allowedSvc.has(q.serviceSlug)) {
      return {
        decision: 'deny',
        code: SPEND_CONTROL_ERROR_CODES.SERVICE_NOT_ALLOWED,
        reason: `Service "${q.serviceSlug}" is not in your Spend Control allowed services list.`,
        ...meta,
      };
    }
  }

  // Hard native atomic limits (explicit zero hard cap blocks positive spend; zero fee cap allows 0-fee/sponsored orders)
  const maxPerOrder = BigInt(policy.limits.maxPerOrderAtomic);
  const maxDaily = BigInt(policy.limits.maxDailyAtomic);
  const maxBuyerFee = BigInt(policy.limits.maxBuyerFeeAtomic);

  if (purchaseAtomic > 0n && (maxPerOrder === 0n || maxDaily === 0n)) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.ZERO_CAP_BLOCKS_SPEND,
      reason: 'A zero hard spending limit in Spend Control blocks positive purchases.',
      ...meta,
    };
  }
  if (buyerFeeAtomic > maxBuyerFee) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.HARD_FEE_CAP_EXCEEDED,
      reason: `Buyer-paid fee (${buyerFeeAtomic} ${policy.feeAsset.symbol} base units) exceeds Spend Control maxBuyerFeeAtomic (${maxBuyerFee}).`,
      ...meta,
    };
  }
  if (purchaseAtomic > maxPerOrder) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.HARD_PER_ORDER_EXCEEDED,
      reason: `Order amount (${purchaseAtomic}) exceeds Spend Control per-order limit (${maxPerOrder}).`,
      ...meta,
    };
  }

  const sameFeeAndPurchaseAsset = policy.asset.assetId === policy.feeAsset.assetId;
  const effectivePurchaseAndSameAssetFee = sameFeeAndPurchaseAsset ? purchaseAtomic + buyerFeeAtomic : purchaseAtomic;
  const capOrderCharge = policy.limits.includeSameAssetFeeInCaps && sameFeeAndPurchaseAsset
    ? purchaseAtomic + buyerFeeAtomic
    : purchaseAtomic;

  // Hard daily cap (includes committed + open holds carried across midnight!)
  const projectedDaily = ctx.usage.dailyCommittedAtomic + ctx.usage.openHoldPurchaseAtomic + capOrderCharge;
  if (projectedDaily > maxDaily) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.HARD_DAILY_EXCEEDED,
      reason: `Order would exceed Spend Control daily limit (${projectedDaily} > ${maxDaily}).`,
      ...meta,
    };
  }

  // Hard cumulative total cap (if capped)
  if (policy.limits.maxTotalPolicy.mode === 'capped') {
    const maxTotal = BigInt(policy.limits.maxTotalPolicy.atomic);
    if (purchaseAtomic > 0n && maxTotal === 0n) {
      return { decision: 'deny', code: SPEND_CONTROL_ERROR_CODES.ZERO_CAP_BLOCKS_SPEND, reason: 'Cumulative total cap is zero; positive spend is blocked.', ...meta };
    }
    const projectedTotal = ctx.usage.totalCommittedAtomic + ctx.usage.openHoldPurchaseAtomic + capOrderCharge;
    if (projectedTotal > maxTotal) {
      return {
        decision: 'deny',
        code: SPEND_CONTROL_ERROR_CODES.HARD_TOTAL_EXCEEDED,
        reason: `Order would exceed Spend Control cumulative total limit (${projectedTotal} > ${maxTotal}).`,
        ...meta,
      };
    }
  }

  // Hard distinct order count cap (if capped)
  if (policy.limits.maxOrderCountPolicy.mode === 'capped') {
    if (ctx.usage.distinctOrderCount + 1 > policy.limits.maxOrderCountPolicy.count) {
      return {
        decision: 'deny',
        code: SPEND_CONTROL_ERROR_CODES.HARD_ORDER_COUNT_EXCEEDED,
        reason: `Order would exceed Spend Control permitted order count (${ctx.usage.distinctOrderCount}/${policy.limits.maxOrderCountPolicy.count}).`,
        ...meta,
      };
    }
  }

  // Confirmed available payer funds check (distinct purchase vs fee asset balances; unknown balance pauses/denies!)
  if (ctx.usage.payerAvailableAssetAtomic === null) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.INSUFFICIENT_AVAILABLE_FUNDS,
      reason: 'Available payer balance cannot be confirmed; pausing new purchases fail-closed.',
      ...meta,
    };
  }
  if (ctx.usage.payerAvailableAssetAtomic < effectivePurchaseAndSameAssetFee) {
    return {
      decision: 'deny',
      code: SPEND_CONTROL_ERROR_CODES.INSUFFICIENT_AVAILABLE_FUNDS,
      reason: `Insufficient available payer balance (${ctx.usage.payerAvailableAssetAtomic} < ${effectivePurchaseAndSameAssetFee}).`,
      ...meta,
    };
  }
  if (!sameFeeAndPurchaseAsset && buyerFeeAtomic > 0n) {
    if (ctx.usage.payerAvailableFeeAtomic === null || ctx.usage.payerAvailableFeeAtomic < buyerFeeAtomic) {
      return {
        decision: 'deny',
        code: SPEND_CONTROL_ERROR_CODES.INSUFFICIENT_AVAILABLE_FUNDS,
        reason: `Insufficient available fee-asset balance in ${policy.feeAsset.symbol} for buyer-paid network fee.`,
        ...meta,
      };
    }
  }

  // Optional user-enabled USD caps (strict pinned trusted rate; display estimates rejected!)
  let computedUsdMicros: bigint | undefined;
  if (policy.limits.usdLimits.enabled) {
    const rate = ctx.pinnedUsdRate;
    if (!rate || rate.assetId !== policy.asset.assetId) {
      return {
        decision: 'deny',
        code: SPEND_CONTROL_ERROR_CODES.USD_RATE_UNAVAILABLE_OR_STALE,
        reason: 'USD limits are enabled in Spend Control, but no trusted pinned rate is available for this asset.',
        ...meta,
      };
    }
    if (!policy.limits.usdLimits.trustedRateSources.includes(rate.source)) {
      return {
        decision: 'deny',
        code: SPEND_CONTROL_ERROR_CODES.USD_RATE_UNAVAILABLE_OR_STALE,
        reason: `Rate source "${rate.source}" is not in Spend Control trustedRateSources.`,
        ...meta,
      };
    }
    const obsMs = Date.parse(rate.observedAt || '');
    if (!Number.isFinite(obsMs) || now - obsMs > policy.limits.usdLimits.maxRateAgeSec * 1000 || obsMs > now + 60_000) {
      return {
        decision: 'deny',
        code: SPEND_CONTROL_ERROR_CODES.USD_RATE_UNAVAILABLE_OR_STALE,
        reason: `Pinned USD rate is stale (max age ${policy.limits.usdLimits.maxRateAgeSec}s); pausing spend fail-closed.`,
        ...meta,
      };
    }
    const rateMicros = parseExactNonNegativeBigInt(rate.usdMicrosPerWholeUnit);
    if (rateMicros === null || rateMicros <= 0n) {
      return {
        decision: 'deny',
        code: SPEND_CONTROL_ERROR_CODES.USD_RATE_UNAVAILABLE_OR_STALE,
        reason: 'Invalid pinned USD rate.',
        ...meta,
      };
    }
    computedUsdMicros = convertAtomicToUsdMicrosCeiling(purchaseAtomic, policy.asset.decimals, rateMicros);
    if (policy.limits.usdLimits.maxPerOrderUsdMicros !== undefined) {
      const maxUsdOrder = BigInt(policy.limits.usdLimits.maxPerOrderUsdMicros);
      if (computedUsdMicros > maxUsdOrder) {
        return {
          decision: 'deny',
          code: SPEND_CONTROL_ERROR_CODES.HARD_USD_PER_ORDER_EXCEEDED,
          reason: `Order USD value (${computedUsdMicros} µUSD) exceeds Spend Control hard USD per-order cap (${maxUsdOrder} µUSD).`,
          ...meta,
        };
      }
    }
    if (policy.limits.usdLimits.maxDailyUsdMicros !== undefined) {
      const maxUsdDaily = BigInt(policy.limits.usdLimits.maxDailyUsdMicros);
      if (ctx.usage.dailyCommittedAndHeldUsdMicros + computedUsdMicros > maxUsdDaily) {
        return {
          decision: 'deny',
          code: SPEND_CONTROL_ERROR_CODES.HARD_USD_DAILY_EXCEEDED,
          reason: 'Order would exceed Spend Control hard daily USD cap.',
          ...meta,
        };
      }
    }
  }

  // All hard limits passed -> evaluate approval mode & automatic threshold (inclusive `<=`)
  if (policy.approvalMode === 'ask_every_time') {
    return {
      decision: 'approval_required',
      code: SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED,
      reason: 'Spend Control is set to "Ask me every time"; owner approval is required.',
      ...meta,
      ...(computedUsdMicros !== undefined ? { computedUsdMicros: computedUsdMicros.toString() } : {}),
    };
  }

  const autoMaxAtomic = BigInt(policy.limits.autoApproveMaxAtomic!);
  if (purchaseAtomic > 0n && autoMaxAtomic === 0n) {
    return {
      decision: 'approval_required',
      code: SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED,
      reason: 'Automatic approval threshold is set to 0; owner approval is required for every positive order.',
      ...meta,
      ...(computedUsdMicros !== undefined ? { computedUsdMicros: computedUsdMicros.toString() } : {}),
    };
  }
  if (purchaseAtomic > autoMaxAtomic) {
    return {
      decision: 'approval_required',
      code: SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED,
      reason: `Order amount (${purchaseAtomic}) exceeds your automatic threshold (${autoMaxAtomic}); owner approval is required.`,
      ...meta,
      ...(computedUsdMicros !== undefined ? { computedUsdMicros: computedUsdMicros.toString() } : {}),
    };
  }
  if (
    policy.limits.usdLimits.enabled &&
    policy.limits.usdLimits.autoApproveMaxUsdMicros !== undefined &&
    computedUsdMicros !== undefined
  ) {
    const autoUsdMax = BigInt(policy.limits.usdLimits.autoApproveMaxUsdMicros);
    if (computedUsdMicros > autoUsdMax || (purchaseAtomic > 0n && autoUsdMax === 0n)) {
      return {
        decision: 'approval_required',
        code: SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED,
        reason: `Order USD value (${computedUsdMicros} µUSD) exceeds your automatic USD threshold (${autoUsdMax} µUSD); owner approval is required.`,
        ...meta,
        computedUsdMicros: computedUsdMicros.toString(),
      };
    }
  }

  return {
    decision: 'authorized_auto',
    reason: 'Authorized automatically under signed Spend Control policy.',
    ...meta,
    ...(computedUsdMicros !== undefined ? { computedUsdMicros: computedUsdMicros.toString() } : {}),
  };
}

export type UnifiedBuyerAuthorityClient = 'launch' | 'cli' | 'mcp';
export type UnifiedBuyerProofStatus = 'not_required' | 'verified' | 'missing' | 'invalid' | 'unavailable';

export interface UnifiedBuyerAuthorityInput {
  client: UnifiedBuyerAuthorityClient;
  proofRequired: boolean;
  proofStatus: UnifiedBuyerProofStatus;
  paymentContext: SpendControlDecisionContext;
}

export interface UnifiedBuyerAuthorityResult {
  client: UnifiedBuyerAuthorityClient;
  decision: 'browse' | 'deny' | 'ask' | 'execute';
  code: string;
  reason: string;
  policyRevision: number | null;
  policyDigest?: string;
  proofDecision: 'not_required' | 'passed' | 'blocked';
  paymentDecision: 'browse_only' | 'deny' | 'approval_required' | 'authorized_auto';
  signaturePermitted: boolean;
  chargePermitted: boolean;
}

const REDACT_SECRET_RE = /(?:sk-[a-zA-Z0-9_-]{8,}|xai-[a-zA-Z0-9_-]{8,}|aosdev_[a-zA-Z0-9_-]{8,}|jsvt_[a-zA-Z0-9_-]{8,}|Bearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/gi;

function redactAuthorityReason(text: string): string {
  return text.replace(REDACT_SECRET_RE, '[REDACTED]').slice(0, 400);
}

/**
 * Unified buyer-authority evaluator shared across `/launch/`, `agent-os pay` CLI, and Commerce MCP.
 * Strictly separates `x401` identity proof status from `x402` payment Spend Control authority so
 * neither can ever bypass or conflate the other.
 */
export function evaluateUnifiedBuyerAuthority(input: UnifiedBuyerAuthorityInput): UnifiedBuyerAuthorityResult {
  const policy = input.paymentContext.policy;
  const policyRevision = policy ? policy.version : null;

  // 1. Evaluate x401 identity proof requirement independently first.
  if (input.proofRequired && input.proofStatus !== 'verified') {
    const code =
      input.proofStatus === 'unavailable'
        ? 'BUYER_PROOF_VERIFIER_UNAVAILABLE'
        : input.proofStatus === 'invalid'
          ? 'BUYER_PROOF_INVALID'
          : 'BUYER_PROOF_REQUIRED';
    return {
      client: input.client,
      decision: 'deny',
      code,
      reason: redactAuthorityReason(
        `x401 buyer proof check blocked execution (status=${input.proofStatus}). Payment authority was not invoked.`,
      ),
      policyRevision,
      policyDigest: policy?.policyDigest,
      proofDecision: 'blocked',
      paymentDecision: policy?.approvalMode === 'browse_only' ? 'browse_only' : 'deny',
      signaturePermitted: false,
      chargePermitted: false,
    };
  }

  const proofDecision: UnifiedBuyerAuthorityResult['proofDecision'] = input.proofRequired ? 'passed' : 'not_required';

  // 2. Evaluate Spend Control payment policy independently.
  if (policy?.approvalMode === 'browse_only' && !input.paymentContext.policyFrozen && !input.paymentContext.policyRevoked) {
    return {
      client: input.client,
      decision: 'browse',
      code: SPEND_CONTROL_ERROR_CODES.BROWSE_ONLY,
      reason: 'Browse Only mode is active (spending off). No signature or charge permitted.',
      policyRevision,
      policyDigest: policy.policyDigest,
      proofDecision,
      paymentDecision: 'browse_only',
      signaturePermitted: false,
      chargePermitted: false,
    };
  }

  const payOutcome = evaluateSpendControlDecision(input.paymentContext);
  if (payOutcome.decision === 'deny') {
    return {
      client: input.client,
      decision: 'deny',
      code: payOutcome.code || SPEND_CONTROL_ERROR_CODES.POLICY_INVALID,
      reason: redactAuthorityReason(payOutcome.reason),
      policyRevision,
      policyDigest: payOutcome.policyDigest,
      proofDecision,
      paymentDecision: 'deny',
      signaturePermitted: false,
      chargePermitted: false,
    };
  }
  if (payOutcome.decision === 'approval_required') {
    return {
      client: input.client,
      decision: 'ask',
      code: payOutcome.code || SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED,
      reason: redactAuthorityReason(payOutcome.reason),
      policyRevision,
      policyDigest: payOutcome.policyDigest,
      proofDecision,
      paymentDecision: 'approval_required',
      signaturePermitted: false,
      chargePermitted: false,
    };
  }
  return {
    client: input.client,
    decision: 'execute',
    code: 'AUTHORIZED_AUTO',
    reason: redactAuthorityReason(payOutcome.reason),
    policyRevision,
    policyDigest: payOutcome.policyDigest,
    proofDecision,
    paymentDecision: 'authorized_auto',
    signaturePermitted: true,
    chargePermitted: true,
  };
}

/**
 * Restores a prior configuration snapshot WITHOUT resurrecting revoked policies,
 * revoked device grants, or superseded wallet bindings.
 */
export function buildNonResurrectingConfigRestore<T extends { version: number; policyDigest: string }>(params: {
  snapshot: T;
  revokedPolicyDigests: ReadonlySet<string>;
  revokedGrantIds: ReadonlySet<string>;
  snapshotGrantIds: readonly string[];
  currentBindingNonce: string;
  snapshotBindingNonce: string;
}): { ok: true; restored: T; activeGrantIds: string[] } | { ok: false; code: string; reason: string } {
  if (!params.snapshot.policyDigest?.trim() || !Number.isSafeInteger(params.snapshot.version) ||
      params.snapshot.version < 1 || params.revokedPolicyDigests.has(params.snapshot.policyDigest)) {
    return {
      ok: false,
      code: SPEND_CONTROL_ERROR_CODES.POLICY_REVOKED,
      reason: 'Cannot restore a configuration whose policyDigest has been revoked.',
    };
  }
  if (!params.currentBindingNonce?.trim() || params.snapshotBindingNonce !== params.currentBindingNonce) {
    return {
      ok: false,
      code: SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH,
      reason: 'Cannot restore a configuration bound to a rotated wallet bindingNonce.',
    };
  }
  const activeGrantIds = [...new Set(params.snapshotGrantIds.filter(id => id.trim() && !params.revokedGrantIds.has(id)))];
  return { ok: true, restored: structuredClone(params.snapshot), activeGrantIds };
}
