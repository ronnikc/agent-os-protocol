#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline Decision Receipt Verifier CLI (`agent-os verify-receipt`).
 *
 * Verifies a signed `DecisionReceipt` JSON file completely offline against optional
 * expected terms (`--terms <file.json>`), expected public key (`--pubkey <file>`),
 * or Concordium AccountInfo JSON (`--account-info <file.json>`).
 *
 * Usage:
 *   node bin/agent-os.mjs verify-receipt <receipt.json> [--terms <request-or-terms.json>] [--pubkey <key.pem|jwk>] [--account-info <acct.json>] [--json]
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  computeRequestTermsDigest,
  verifyDecisionReceiptEd25519,
  verifyDecisionReceiptEs256,
  type DecisionReceipt,
  type RequestTermsDigestInput,
} from '@agent-os-protocol/protocol-core';
import { verifyDecisionReceiptConcordium } from '@agent-os-protocol/concordium-commerce';

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const receiptPath = args.find((a) => !a.startsWith('-') && args[args.indexOf(a) - 1] !== '--terms' && args[args.indexOf(a) - 1] !== '--pubkey' && args[args.indexOf(a) - 1] !== '--account-info');

  if (!receiptPath || args.includes('--help') || args.includes('-h')) {
    console.log('Usage: agent-os verify-receipt <receipt.json> [--terms <terms.json>] [--pubkey <key.pem|jwk>] [--account-info <account.json>] [--json]');
    process.exit(args.includes('--help') || args.includes('-h') ? 0 : 1);
  }

  const rawReceipt = JSON.parse(readFileSync(resolve(receiptPath), 'utf8')) as Record<string, unknown>;
  const receipt = (rawReceipt.decision_receipt ?? rawReceipt) as DecisionReceipt;

  let expectedTermsDigest: string | undefined;
  const termsPath = getArg(args, '--terms');
  if (termsPath) {
    const termsJson = JSON.parse(readFileSync(resolve(termsPath), 'utf8')) as Record<string, unknown>;
    if (typeof termsJson.terms_digest === 'string' && !termsJson.terms && !termsJson.title) {
      expectedTermsDigest = termsJson.terms_digest;
    } else {
      expectedTermsDigest = computeRequestTermsDigest({
        title: String(termsJson.title ?? ''),
        category: String(termsJson.category ?? 'general'),
        description: typeof termsJson.description === 'string' ? termsJson.description : undefined,
        context: termsJson.context && typeof termsJson.context === 'object' ? (termsJson.context as Record<string, unknown>) : undefined,
        mandate_ref: typeof termsJson.mandate_ref === 'string' ? termsJson.mandate_ref : undefined,
        terms: termsJson.terms && typeof termsJson.terms === 'object' ? (termsJson.terms as Record<string, unknown>) : undefined,
      } satisfies RequestTermsDigestInput);
    }
  }

  const pubkeyPath = getArg(args, '--pubkey');
  const expectedPublicKey = pubkeyPath ? readFileSync(resolve(pubkeyPath), 'utf8').trim() : undefined;
  const accountInfoPath = getArg(args, '--account-info');

  let result: { valid: boolean; reason?: string };
  if (receipt?.signer?.scheme === 'ed25519') {
    result = verifyDecisionReceiptEd25519(receipt, { expectedPublicKey, expectedTermsDigest });
  } else if (receipt?.signer?.scheme === 'es256') {
    result = verifyDecisionReceiptEs256(receipt, { expectedPublicKey, expectedTermsDigest });
  } else if (receipt?.signer?.scheme === 'concordium-account') {
    if (!accountInfoPath) {
      result = { valid: false, reason: 'MISSING_ACCOUNT_INFO_FOR_CONCORDIUM_RECEIPT' };
    } else {
      const accountInfo = JSON.parse(readFileSync(resolve(accountInfoPath), 'utf8'));
      result = await verifyDecisionReceiptConcordium(receipt, accountInfo, { expectedTermsDigest });
    }
  } else {
    result = { valid: false, reason: `UNSUPPORTED_SCHEME:${String(receipt?.signer?.scheme ?? 'unknown')}` };
  }

  const output = {
    valid: result.valid,
    ...(result.reason ? { reason: result.reason } : {}),
    scheme: receipt?.signer?.scheme,
    signer_id: receipt?.signer?.id,
    request_id: receipt?.payload?.request_id,
    decision: receipt?.payload?.decision,
    mandate_ref: receipt?.payload?.mandate_ref,
    terms_digest: receipt?.payload?.terms_digest,
    ...(expectedTermsDigest ? { expected_terms_digest: expectedTermsDigest } : {}),
  };

  if (asJson) {
    console.log(JSON.stringify(output, null, 2));
  } else if (result.valid) {
    console.log(`✓ Receipt VALID (${output.scheme} · ${output.signer_id})`);
    console.log(`  request_id:   ${output.request_id}`);
    console.log(`  decision:     ${output.decision}`);
    if (output.mandate_ref) console.log(`  mandate_ref:  ${output.mandate_ref}`);
    console.log(`  terms_digest: ${output.terms_digest}`);
  } else {
    console.error(`✗ Receipt INVALID: ${result.reason}`);
  }
  process.exit(result.valid ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
