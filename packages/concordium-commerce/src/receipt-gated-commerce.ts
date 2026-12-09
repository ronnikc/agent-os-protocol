// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Receipt-Gated x402 Commerce Authorization (`@agent-os-protocol/concordium-commerce`).
 *
 * Bridges operator-signed `DecisionReceipt` records (Ed25519, ES256/WebAuthn, or
 * Concordium account signatures) directly into `CommerceAuthorization.authorize(quote)`
 * and on-chain `PaymentReceipt` memo hashes (`decisionReceiptDigest`).
 *
 * Fail-closed guarantee: `baseAuth.authorize(quote)` is NEVER invoked unless a
 * cryptographically valid, approved `DecisionReceipt` matches the exact live x402
 * quote (network, asset, amount, payee, feePayer) AND commercial terms digest.
 */

import { AccountAddress, type AccountInfo } from '@concordium/web-sdk';
import type { PaymentRequirements } from '@x402/core/types';
import {
  computeRequestTermsDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import { verifyDecisionReceiptConcordium } from './decision-receipt-verifier.js';
import type { ConcordiumCaip2Network } from './facilitator.js';
import type { CommerceAuthorization } from './request.js';
import type { PaymentReceipt } from './statements-receipts.js';

export interface CommerceQuoteTermsOptions {
  /** Target HTTPS resource URL being paid for. */
  resource?: string;
  /** Optional mandate reference governing this authorization. */
  mandateRef?: string;
  /** Commercial terms displayed to the operator before approval (e.g. refundability, cancellation window). */
  terms?: Record<string, unknown>;
  /** Optional human-readable approval request title. */
  title?: string;
  /** Optional request category bound into the terms digest (defaults to 'approval'). */
  category?: string;
  /** Optional human-readable approval request description. */
  description?: string;
  /** Optional additional canonical metadata bound into the digest. */
  metadata?: Record<string, unknown>;
}

export interface VerifiedCommerceReceipt {
  receipt: DecisionReceipt;
  payloadDigest: string;
  termsDigest: string;
  verifiedAt: string;
}

export type CommerceMandateCheck = (
  receipt: DecisionReceipt,
  quote: Readonly<PaymentRequirements>,
) => Promise<{ allowed: boolean; reason?: string }> | { allowed: boolean; reason?: string };

export interface ReceiptGatedAuthorizationOptions extends CommerceQuoteTermsOptions {
  /** Static DecisionReceipt authorizing this payment. */
  receipt?: DecisionReceipt;
  /** Dynamic resolver for fetching/presenting the DecisionReceipt for a given quote & terms digest. */
  resolveReceipt?: (
    quote: Readonly<PaymentRequirements>,
    expectedTermsDigest: string,
  ) => Promise<DecisionReceipt | null | undefined> | DecisionReceipt | null | undefined;
  /** Optional expected agent ID that must match `receipt.payload.agent_id`. */
  expectedAgentId?: string;
  /** Optional expected signer ID (key ID, DID, or Concordium Base58 address). */
  expectedSignerId?: string;
  /** Required when verifying `concordium-account` receipts against on-chain or cached AccountInfo. */
  resolveAccountInfo?: (
    accountAddress: string,
  ) =>
    | Promise<Pick<AccountInfo, 'accountAddress' | 'accountThreshold' | 'accountCredentials'> | null | undefined>
    | Pick<AccountInfo, 'accountAddress' | 'accountThreshold' | 'accountCredentials'>
    | null
    | undefined;
  /** Optional mandate/budget/policy check executed after cryptographic receipt verification. */
  mandateCheck?: CommerceMandateCheck;
  /** Optional callback invoked once a DecisionReceipt is verified and before signer release. */
  onReceiptVerified?: (verified: VerifiedCommerceReceipt) => void | Promise<void>;
}

export interface ReceiptGatedCommerceAuthorization extends CommerceAuthorization {
  /** Returns the most recently verified DecisionReceipt context, if any. */
  getLastVerifiedReceipt(): VerifiedCommerceReceipt | undefined;
  /**
   * Builds a `PaymentReceipt` whose `decisionReceiptDigest` commits to the verified
   * `DecisionReceipt.payload_digest` for on-chain memo binding.
   */
  buildBoundPaymentReceipt(
    quote: Readonly<PaymentRequirements>,
    details: {
      resource: string;
      nonce: string;
      issuedAt?: string;
      taskId?: string;
    },
  ): PaymentReceipt;
}

/**
 * Computes the canonical SHA-256 `terms_digest` binding both the exact x402 quote
 * (scheme, network, normalized payee, asset, amount, timeout, feePayer, resource)
 * and any operator-visible commercial terms (such as refundability or SLA clauses).
 */
export function computeCommerceQuoteTermsDigest(
  quote: Readonly<PaymentRequirements>,
  options: CommerceQuoteTermsOptions = {},
): string {
  const normalizedPayTo = AccountAddress.fromBase58(quote.payTo).address;
  const x402Quote: Record<string, unknown> = {
    scheme: quote.scheme,
    network: quote.network,
    payTo: normalizedPayTo,
    asset: quote.asset,
    amount: quote.amount,
    maxTimeoutSeconds: quote.maxTimeoutSeconds,
  };
  if (quote.extra?.feePayer !== undefined) {
    x402Quote.feePayer = String(quote.extra.feePayer);
  }
  if (options.resource) {
    x402Quote.resource = options.resource;
  }

  const combinedTerms: Record<string, unknown> = {
    ...(options.terms ?? {}),
    x402_quote: x402Quote,
  };

  return computeRequestTermsDigest({
    category: options.category ?? 'approval',
    title: options.title ?? `x402 payment to ${normalizedPayTo}`,
    ...(options.description ? { description: options.description } : {}),
    ...(options.mandateRef ? { mandate_ref: options.mandateRef } : {}),
    terms: combinedTerms,
    ...(options.metadata ? { metadata: options.metadata } : {}),
  });
}

/**
 * Wraps a `CommerceAuthorization` so `authorize(quote)` fails closed unless a
 * cryptographically verified, approved `DecisionReceipt` matches the exact live
 * x402 quote and commercial terms digest before releasing the payment signer.
 */
export function createReceiptGatedAuthorization(
  baseAuth: CommerceAuthorization,
  options: ReceiptGatedAuthorizationOptions,
): ReceiptGatedCommerceAuthorization {
  let lastVerified: VerifiedCommerceReceipt | undefined;

  return {
    async authorize(quote: Readonly<PaymentRequirements>) {
      const expectedTermsDigest = computeCommerceQuoteTermsDigest(quote, options);
      const receipt = options.resolveReceipt
        ? await options.resolveReceipt(quote, expectedTermsDigest)
        : options.receipt;

      if (!receipt) {
        throw new Error('DECISION_RECEIPT_REQUIRED: missing operator-signed DecisionReceipt for x402 quote');
      }

      if (receipt.payload.decision !== 'approved') {
        throw new Error(
          `DECISION_RECEIPT_NOT_APPROVED: receipt decision is '${receipt.payload.decision}'`,
        );
      }

      if (options.expectedAgentId && receipt.payload.agent_id !== options.expectedAgentId) {
        throw new Error(
          `DECISION_RECEIPT_AGENT_MISMATCH: expected '${options.expectedAgentId}', got '${receipt.payload.agent_id}'`,
        );
      }

      if (options.mandateRef && receipt.payload.mandate_ref !== options.mandateRef) {
        throw new Error(
          `DECISION_RECEIPT_MANDATE_MISMATCH: expected '${options.mandateRef}', got '${receipt.payload.mandate_ref ?? ''}'`,
        );
      }

      if (options.expectedSignerId && receipt.signer.id !== options.expectedSignerId) {
        throw new Error(
          `DECISION_RECEIPT_SIGNER_MISMATCH: expected '${options.expectedSignerId}', got '${receipt.signer.id}'`,
        );
      }

      if (receipt.signer.scheme === 'concordium-account') {
        if (!options.resolveAccountInfo) {
          throw new Error(
            'DECISION_RECEIPT_ACCOUNT_INFO_REQUIRED: resolveAccountInfo is required to verify concordium-account receipts',
          );
        }
        const accountInfo = await options.resolveAccountInfo(receipt.signer.id);
        if (!accountInfo) {
          throw new Error(
            `DECISION_RECEIPT_ACCOUNT_NOT_FOUND: unable to resolve Concordium AccountInfo for '${receipt.signer.id}'`,
          );
        }
        const check = await verifyDecisionReceiptConcordium(receipt, accountInfo, {
          expectedTermsDigest,
          ...(options.expectedSignerId ? { expectedAccountAddress: options.expectedSignerId } : {}),
        });
        if (!check.valid) {
          throw new Error(`DECISION_RECEIPT_INVALID: ${check.reason ?? 'concordium_verification_failed'}`);
        }
      } else {
        const check = verifyDecisionReceipt(receipt, { expectedTermsDigest });
        if (!check.valid) {
          throw new Error(`DECISION_RECEIPT_INVALID: ${check.reason ?? 'verification_failed'}`);
        }
      }

      if (options.mandateCheck) {
        const mandateResult = await options.mandateCheck(receipt, quote);
        if (!mandateResult.allowed) {
          throw new Error(
            `DECISION_RECEIPT_MANDATE_DENIED: ${mandateResult.reason ?? 'mandate_policy_rejected'}`,
          );
        }
      }

      const verified: VerifiedCommerceReceipt = {
        receipt,
        payloadDigest: receipt.payload_digest,
        termsDigest: expectedTermsDigest,
        verifiedAt: new Date().toISOString(),
      };
      lastVerified = verified;
      if (options.onReceiptVerified) {
        await options.onReceiptVerified(verified);
      }

      return baseAuth.authorize(quote);
    },

    verifySettlement(receipt, quote, submission) {
      return baseAuth.verifySettlement(receipt, quote, submission);
    },

    ...(baseAuth.recordSubmission
      ? {
          recordSubmission(submission) {
            return baseAuth.recordSubmission!(submission);
          },
        }
      : {}),

    ...(baseAuth.presentProof
      ? {
          presentProof(request) {
            return baseAuth.presentProof!(request);
          },
        }
      : {}),

    getLastVerifiedReceipt() {
      return lastVerified;
    },

    buildBoundPaymentReceipt(quote, details) {
      if (!lastVerified) {
        throw new Error('NO_VERIFIED_DECISION_RECEIPT: authorize(quote) must verify a DecisionReceipt first');
      }
      return {
        version: 1,
        resource: details.resource,
        payTo: AccountAddress.fromBase58(quote.payTo).address,
        asset: quote.asset,
        amount: quote.amount,
        network: quote.network as ConcordiumCaip2Network,
        ...(details.taskId ? { taskId: details.taskId } : {}),
        decisionReceiptDigest: lastVerified.payloadDigest,
        issuedAt: details.issuedAt ?? new Date().toISOString(),
        nonce: details.nonce,
      };
    },
  };
}
