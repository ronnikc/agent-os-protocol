// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Concordium Account Signature Verification for `DecisionReceipt` (`@agent-os-protocol/concordium-commerce`).
 *
 * Verifies non-custodial Concordium Browser Wallet / AccountSigner signatures over
 * `canonicalDecisionReceiptBytes(receipt.payload)` against on-chain or offline-cached
 * `AccountInfo` credentials and thresholds via `@concordium/web-sdk`.
 */

import {
  AccountAddress,
  verifyAccountSignature,
  type AccountInfo,
  type AccountTransactionSignature,
} from '@concordium/web-sdk';
import {
  canonicalDecisionReceiptBytes,
  computeDecisionReceiptPayloadDigest,
  type DecisionReceipt,
  type DecisionReceiptValidationResult,
} from '@agent-os-protocol/protocol-core';

export interface VerifyConcordiumDecisionReceiptOptions {
  /** Optional expected SHA-256 hex digest of the canonical terms shown before signing. */
  expectedTermsDigest?: string;
  /** Optional expected Base58 Concordium account address. */
  expectedAccountAddress?: string;
}

function parseAccountSignatureMap(receipt: DecisionReceipt): AccountTransactionSignature | null {
  const fromMeta = receipt.metadata?.account_signature;
  if (fromMeta && typeof fromMeta === 'object' && !Array.isArray(fromMeta)) {
    return fromMeta as AccountTransactionSignature;
  }
  const raw = typeof receipt.signature === 'string' ? receipt.signature.trim() : '';
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as AccountTransactionSignature;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Cryptographically verify a `concordium-account` `DecisionReceipt` against a Concordium
 * `AccountInfo` snapshot (on-chain gRPC lookup or offline fixture).
 */
export async function verifyDecisionReceiptConcordium(
  receipt: DecisionReceipt,
  accountInfo: Pick<AccountInfo, 'accountAddress' | 'accountThreshold' | 'accountCredentials'>,
  options: VerifyConcordiumDecisionReceiptOptions = {},
): Promise<DecisionReceiptValidationResult> {
  if (!receipt || receipt.signer?.scheme !== 'concordium-account') {
    return { valid: false, reason: 'NOT_CONCORDIUM_ACCOUNT_RECEIPT' };
  }

  let signerAddr: AccountAddress.Type;
  try {
    signerAddr = AccountAddress.fromBase58(receipt.signer.id);
  } catch {
    return { valid: false, reason: 'INVALID_CONCORDIUM_ACCOUNT_ADDRESS' };
  }

  if (options.expectedAccountAddress) {
    try {
      const expectedAddr = AccountAddress.fromBase58(options.expectedAccountAddress);
      if (expectedAddr.address !== signerAddr.address) {
        return { valid: false, reason: 'SIGNER_ACCOUNT_MISMATCH' };
      }
    } catch {
      return { valid: false, reason: 'INVALID_EXPECTED_ACCOUNT_ADDRESS' };
    }
  }

  if (accountInfo.accountAddress) {
    const infoAddr =
      typeof accountInfo.accountAddress === 'string'
        ? accountInfo.accountAddress
        : accountInfo.accountAddress.address;
    if (infoAddr !== signerAddr.address) {
      return { valid: false, reason: 'ACCOUNT_INFO_ADDRESS_MISMATCH' };
    }
  }

  if (
    options.expectedTermsDigest &&
    receipt.payload.terms_digest !== options.expectedTermsDigest.toLowerCase()
  ) {
    return { valid: false, reason: 'TERMS_DIGEST_MISMATCH' };
  }

  const expectedPayloadDigest = computeDecisionReceiptPayloadDigest(receipt.payload);
  if (receipt.payload_digest !== expectedPayloadDigest) {
    return { valid: false, reason: 'PAYLOAD_DIGEST_MISMATCH' };
  }

  const sigMap = parseAccountSignatureMap(receipt);
  if (!sigMap) {
    return { valid: false, reason: 'INVALID_CONCORDIUM_SIGNATURE_MAP' };
  }

  try {
    const bytes = canonicalDecisionReceiptBytes(receipt.payload);
    const ok = await verifyAccountSignature(bytes, sigMap, accountInfo as AccountInfo);
    return ok ? { valid: true } : { valid: false, reason: 'INVALID_CONCORDIUM_SIGNATURE' };
  } catch {
    return { valid: false, reason: 'CONCORDIUM_VERIFY_ERROR' };
  }
}
