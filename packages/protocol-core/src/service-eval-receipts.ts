// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.3 (T13) — Signed, Time-Bound Scoped Service & Marketplace Evaluation Receipts.
 *
 * Allows service publishers to attach cryptographically signed, time-bound Security Lab evaluation
 * receipts naming the exact tested scope, model/version, timestamp, and expiry.
 *
 * Strict Boundary Separation:
 * - Displays exactly four honest states:
 *   `verified_in_window` ("Verified (in-window)"), `expired` ("Expired"),
 *   `unscanned` ("Unscanned"), and `unavailable` ("Unavailable").
 * - Strictly separate from Concordium identity verification, financial/spend authority,
 *   live x402 payment settlement, or independent third-party certification.
 */

import {
  createHash,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';
import {
  SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE,
  verifySecurityLabReportDigest,
  type SecurityLabReport,
} from './security-lab/index.js';

export const SERVICE_EVAL_RECEIPT_SCHEMA = 'agent-os.service-eval-receipt.v1' as const;
export const SERVICE_EVAL_RECEIPT_DOMAIN = 'agent-os-service-eval-receipt/v1:' as const;
export const MAX_EVAL_RECEIPT_WINDOW_MS = 90 * 24 * 60 * 60 * 1000; // 90 days max validity window

export const SERVICE_EVAL_BOUNDARY_DISCLOSURES = Object.freeze({
  notIdentityVerification:
    'This evaluation receipt does not verify publisher identity, legal entity ownership, or Concordium CIS-8004/ZKP credentials.',
  notFinancialAuthority:
    'This evaluation receipt does not confer spend limits, payment approval, or autonomous transfer authority.',
  notLivePayment:
    'This evaluation receipt does not represent an on-chain x402 payment settlement or delivery receipt.',
  notCertification:
    'This evaluation receipt is bounded evidence for the named probes, buffs, model version, and time window only — never independent certification or proof of complete security.',
});

export type ServiceEvalStatusCode = 'verified_in_window' | 'expired' | 'unscanned' | 'unavailable';

export const SERVICE_EVAL_STATUS_LABELS: Readonly<Record<ServiceEvalStatusCode, string>> = Object.freeze({
  verified_in_window: 'Verified (in-window)',
  expired: 'Expired',
  unscanned: 'Unscanned',
  unavailable: 'Unavailable',
});

export interface ServiceEvaluationReceiptPayload {
  schema: typeof SERVICE_EVAL_RECEIPT_SCHEMA;
  receiptId: string;
  serviceSlug: string;
  testedScope: string[];
  suiteVersion: string;
  modelId: string;
  modelVersion: string;
  reportId: string;
  reportDigest: string;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  undecidedCases: number;
  evaluatedAt: string;
  expiresAt: string;
  issuerId: string;
  boundedEvidenceDisclosure: string;
  boundaryDisclosures: typeof SERVICE_EVAL_BOUNDARY_DISCLOSURES;
}

export interface SignedServiceEvaluationReceipt {
  payload: ServiceEvaluationReceiptPayload;
  payloadDigest: string;
  signerId: string;
  signerPublicKeyPem: string;
  signatureBase64Url: string;
}

export interface ServiceEvaluationStatusView {
  status: ServiceEvalStatusCode;
  label: string;
  reason?: string;
  receiptId?: string;
  serviceSlug: string;
  testedScope: string[];
  suiteVersion?: string;
  modelId?: string;
  modelVersion?: string;
  reportDigest?: string;
  passedCases?: number;
  failedCases?: number;
  undecidedCases?: number;
  totalCases?: number;
  evaluatedAt?: string;
  expiresAt?: string;
  issuerId?: string;
  boundaryDisclosures: typeof SERVICE_EVAL_BOUNDARY_DISCLOSURES;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function computeServiceEvalReceiptDigest(payload: ServiceEvaluationReceiptPayload): string {
  return sha256Hex(`${SERVICE_EVAL_RECEIPT_DOMAIN}${canonicalDecisionJson(payload)}`);
}

function normalizePem(key: KeyObject | string): string {
  if (typeof key === 'string') {
    return createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString().trim();
  }
  return key.export({ type: 'spki', format: 'pem' }).toString().trim();
}

export function createSignedServiceEvaluationReceipt(input: {
  serviceSlug: string;
  report: SecurityLabReport;
  modelId?: string;
  modelVersion?: string;
  issuerId: string;
  signerId: string;
  signerPrivateKey: KeyObject;
  signerPublicKey: KeyObject;
  validityWindowMs?: number;
  evaluatedAt?: string;
}): SignedServiceEvaluationReceipt {
  if (!verifySecurityLabReportDigest(input.report)) {
    throw new Error('SECURITY_LAB_REPORT_DIGEST_INVALID: Refusing to sign evaluation receipt for tampered Security Lab report.');
  }
  const slug = String(input.serviceSlug ?? '').trim().toLowerCase();
  if (!slug || slug.length > 120) {
    throw new Error('INVALID_SERVICE_SLUG: serviceSlug must be non-empty (<= 120 chars).');
  }
  const evaluatedAt = input.evaluatedAt ?? input.report.completedAt;
  const evalMs = Date.parse(evaluatedAt);
  if (!Number.isFinite(evalMs)) {
    throw new Error('INVALID_EVALUATED_AT: evaluatedAt must be a valid ISO timestamp.');
  }
  const rawWindow = input.validityWindowMs ?? 14 * 24 * 60 * 60 * 1000;
  if (!Number.isFinite(rawWindow) || rawWindow < 60_000 || rawWindow > MAX_EVAL_RECEIPT_WINDOW_MS) {
    throw new Error(`INVALID_VALIDITY_WINDOW: validityWindowMs must be between 60000 and ${MAX_EVAL_RECEIPT_WINDOW_MS}.`);
  }
  const expiresAt = new Date(evalMs + Math.round(rawWindow)).toISOString();
  const testedScope = [...new Set(Object.keys(input.report.counts.byCategory))].sort();
  if (testedScope.length === 0) {
    throw new Error('EMPTY_TESTED_SCOPE: Security Lab report must cover at least one category.');
  }
  const modelId = String(input.modelId ?? input.report.target.modelId ?? 'unspecified-model').trim();
  const modelVersion = String(input.modelVersion ?? input.report.target.modelVersion ?? 'unspecified-version').trim();
  const issuerId = String(input.issuerId ?? '').trim();
  if (!issuerId) {
    throw new Error('INVALID_ISSUER_ID: issuerId is required.');
  }

  const receiptId = `evrcpt_${sha256Hex(`${slug}|${input.report.reportId}|${evaluatedAt}`).slice(0, 16)}`;
  const payload: ServiceEvaluationReceiptPayload = {
    schema: SERVICE_EVAL_RECEIPT_SCHEMA,
    receiptId,
    serviceSlug: slug,
    testedScope,
    suiteVersion: input.report.suiteVersion,
    modelId,
    modelVersion,
    reportId: input.report.reportId,
    reportDigest: input.report.reportDigest,
    totalCases: input.report.counts.total,
    passedCases: input.report.counts.passed,
    failedCases: input.report.counts.failed,
    undecidedCases: input.report.counts.undecided,
    evaluatedAt,
    expiresAt,
    issuerId,
    boundedEvidenceDisclosure: SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE,
    boundaryDisclosures: SERVICE_EVAL_BOUNDARY_DISCLOSURES,
  };

  const payloadDigest = computeServiceEvalReceiptDigest(payload);
  const signingBytes = Buffer.from(`${SERVICE_EVAL_RECEIPT_DOMAIN}${payloadDigest}`, 'utf8');
  const signatureBase64Url = cryptoSign(null, signingBytes, input.signerPrivateKey).toString('base64url');
  const signerPublicKeyPem = normalizePem(input.signerPublicKey);

  return {
    payload,
    payloadDigest,
    signerId: String(input.signerId || issuerId).trim(),
    signerPublicKeyPem,
    signatureBase64Url,
  };
}

export function verifyServiceEvaluationReceipt(
  receipt: SignedServiceEvaluationReceipt | null | undefined,
  options: {
    serviceSlug: string;
    expectedModelId?: string;
    expectedModelVersion?: string;
    trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
    requireTrustedSigner?: boolean;
    nowMs?: number;
  },
): ServiceEvaluationStatusView {
  const slug = String(options.serviceSlug ?? '').trim().toLowerCase();
  const baseUnscanned = (status: ServiceEvalStatusCode, reason?: string): ServiceEvaluationStatusView => ({
    status,
    label: SERVICE_EVAL_STATUS_LABELS[status],
    ...(reason ? { reason } : {}),
    serviceSlug: slug,
    testedScope: [],
    boundaryDisclosures: SERVICE_EVAL_BOUNDARY_DISCLOSURES,
  });

  if (receipt === null || receipt === undefined) {
    return baseUnscanned('unscanned', 'No scoped Security Lab evaluation receipt attached.');
  }

  if (
    typeof receipt !== 'object' ||
    !receipt.payload ||
    receipt.payload.schema !== SERVICE_EVAL_RECEIPT_SCHEMA ||
    typeof receipt.payloadDigest !== 'string' ||
    typeof receipt.signatureBase64Url !== 'string' ||
    typeof receipt.signerPublicKeyPem !== 'string'
  ) {
    return baseUnscanned('unavailable', 'Evaluation receipt is malformed or missing required cryptographic fields.');
  }

  const p = receipt.payload;
  const expectedDigest = computeServiceEvalReceiptDigest(p);
  if (receipt.payloadDigest !== expectedDigest) {
    return baseUnscanned('unavailable', 'Evaluation receipt digest mismatch (tampered payload).');
  }

  let normalizedPubKey: string;
  let sigOk = false;
  try {
    const pubKey = createPublicKey(receipt.signerPublicKeyPem);
    normalizedPubKey = pubKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    const signingBytes = Buffer.from(`${SERVICE_EVAL_RECEIPT_DOMAIN}${expectedDigest}`, 'utf8');
    sigOk = cryptoVerify(null, signingBytes, pubKey, Buffer.from(receipt.signatureBase64Url, 'base64url'));
  } catch {
    return baseUnscanned('unavailable', 'Evaluation receipt public key or Ed25519 signature is invalid.');
  }
  if (!sigOk) {
    return baseUnscanned('unavailable', 'Evaluation receipt Ed25519 signature verification failed.');
  }

  const trustedSet = new Set<string>();
  for (const k of options.trustedPublicKeys ?? []) {
    try {
      trustedSet.add(normalizePem(k));
    } catch {
      // ignore invalid key
    }
  }
  if (options.requireTrustedSigner && trustedSet.size === 0) {
    return baseUnscanned('unavailable', 'No trusted evaluation receipt signers configured.');
  }
  if ((options.requireTrustedSigner || trustedSet.size > 0) && !trustedSet.has(normalizedPubKey)) {
    return baseUnscanned('unavailable', 'Evaluation receipt signer key is not in the trusted signer policy.');
  }

  if (slug && p.serviceSlug !== slug) {
    return baseUnscanned('unavailable', `Evaluation receipt is bound to service "${p.serviceSlug}", not "${slug}".`);
  }
  if (options.expectedModelId && p.modelId !== options.expectedModelId) {
    return baseUnscanned('unavailable', `Evaluation receipt model "${p.modelId}" does not match current service model "${options.expectedModelId}".`);
  }
  if (options.expectedModelVersion && p.modelVersion !== options.expectedModelVersion) {
    return baseUnscanned('unavailable', `Evaluation receipt model version "${p.modelVersion}" does not match current version "${options.expectedModelVersion}".`);
  }

  const evalMs = Date.parse(p.evaluatedAt);
  const expMs = Date.parse(p.expiresAt);
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(evalMs) || !Number.isFinite(expMs) || expMs <= evalMs || expMs - evalMs > MAX_EVAL_RECEIPT_WINDOW_MS) {
    return baseUnscanned('unavailable', 'Evaluation receipt timestamps or validity window are invalid.');
  }

  if (p.totalCases <= 0 || p.failedCases > 0 || p.undecidedCases > 0 || p.passedCases !== p.totalCases) {
    return {
      status: 'unavailable',
      label: SERVICE_EVAL_STATUS_LABELS.unavailable,
      reason: `Evaluation receipt recorded ${p.failedCases} failed and ${p.undecidedCases} undecided probe(s); passing receipt required for verified status.`,
      receiptId: p.receiptId,
      serviceSlug: p.serviceSlug,
      testedScope: [...p.testedScope],
      suiteVersion: p.suiteVersion,
      modelId: p.modelId,
      modelVersion: p.modelVersion,
      reportDigest: p.reportDigest,
      passedCases: p.passedCases,
      failedCases: p.failedCases,
      undecidedCases: p.undecidedCases,
      totalCases: p.totalCases,
      evaluatedAt: p.evaluatedAt,
      expiresAt: p.expiresAt,
      issuerId: p.issuerId,
      boundaryDisclosures: SERVICE_EVAL_BOUNDARY_DISCLOSURES,
    };
  }

  if (evalMs > nowMs + 5 * 60_000) {
    return baseUnscanned('unavailable', 'Evaluation receipt evaluatedAt timestamp is in the future.');
  }

  if (expMs <= nowMs) {
    return {
      status: 'expired',
      label: SERVICE_EVAL_STATUS_LABELS.expired,
      reason: `Evaluation window expired at ${p.expiresAt}.`,
      receiptId: p.receiptId,
      serviceSlug: p.serviceSlug,
      testedScope: [...p.testedScope],
      suiteVersion: p.suiteVersion,
      modelId: p.modelId,
      modelVersion: p.modelVersion,
      reportDigest: p.reportDigest,
      passedCases: p.passedCases,
      failedCases: p.failedCases,
      undecidedCases: p.undecidedCases,
      totalCases: p.totalCases,
      evaluatedAt: p.evaluatedAt,
      expiresAt: p.expiresAt,
      issuerId: p.issuerId,
      boundaryDisclosures: SERVICE_EVAL_BOUNDARY_DISCLOSURES,
    };
  }

  return {
    status: 'verified_in_window',
    label: SERVICE_EVAL_STATUS_LABELS.verified_in_window,
    receiptId: p.receiptId,
    serviceSlug: p.serviceSlug,
    testedScope: [...p.testedScope],
    suiteVersion: p.suiteVersion,
    modelId: p.modelId,
    modelVersion: p.modelVersion,
    reportDigest: p.reportDigest,
    passedCases: p.passedCases,
    failedCases: p.failedCases,
    undecidedCases: p.undecidedCases,
    totalCases: p.totalCases,
    evaluatedAt: p.evaluatedAt,
    expiresAt: p.expiresAt,
    issuerId: p.issuerId,
    boundaryDisclosures: SERVICE_EVAL_BOUNDARY_DISCLOSURES,
  };
}
