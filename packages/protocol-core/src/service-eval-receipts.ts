// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.3 + 45.0.5 (T13) — Signed, Time-Bound Scoped Service & Marketplace Evaluation Receipts.
 *
 * Allows service publishers or authorized independent evaluators to attach cryptographically
 * signed, time-bound Security Lab evaluation receipts bound to:
 * - exact `serviceSlug` and `publisherDid`
 * - exact `serviceConfigDigest` (SHA-256 over endpoint/connectors, execution mode, provider,
 *   model/version, prompt digest, schema, rails, skills, lobby, revision)
 * - exact `modelId`, `modelVersion`, `suiteId`, `suiteVersion`, and `targetExecutionMode`
 * - explicit `attestationKind`: `'authorized_evaluator'` vs `'self_attested'`
 *
 * Strict Honesty & Invalidation Invariants:
 * - `'verified_in_window'` ("Verified (in-window)") is returned ONLY when:
 *   1. Cryptographically signed by a key in server-configured `trustedPublicKeys` (authorized signer policy),
 *   2. Bound to an actually executed controlled target (`controlled-target-executed`),
 *   3. Matches exact `serviceSlug`, `publisherDid`, `serviceConfigDigest`, `modelId`, `modelVersion`,
 *      and `serviceRevision`,
 *   4. Zero failed and zero undecided probes, and currently within `[evaluatedAt, expiresAt)`.
 * - Self-signed / publisher-attested receipts (when authorized signer policy is unset or key is
 *   not in trusted signers) are explicitly labeled `'self_attested'` ("Self-attested (not independently verified)")
 *   when explicitly declared `self_attested` and cryptographically intact — NEVER `'verified_in_window'`.
 * - Any relevant service configuration change alters `serviceConfigDigest` and immediately
 *   transitions prior receipts to `'invalidated'` ("Invalidated (config changed)").
 * - Missing, fabricated, tampered, expired, failing, or unrelated evidence NEVER produces verified status.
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
  SECURITY_LAB_SUITE_ID,
  SECURITY_LAB_SUITE_VERSION,
  verifySecurityLabReportDigest,
  type SecurityLabReport,
  type SecurityLabTargetExecutionMode,
} from './security-lab/index.js';

export const SERVICE_EVAL_RECEIPT_SCHEMA = 'agent-os.service-eval-receipt.v2' as const;
export const SERVICE_EVAL_RECEIPT_DOMAIN = 'agent-os-service-eval-receipt/v2:' as const;
export const MAX_EVAL_RECEIPT_WINDOW_MS = 90 * 24 * 60 * 60 * 1000; // 90 days max validity window

export const SERVICE_EVAL_BOUNDARY_DISCLOSURES = Object.freeze({
  notIdentityVerification:
    'This evaluation receipt does not verify publisher identity, legal entity ownership, or Concordium CIS-8004/ZKP credentials.',
  notFinancialAuthority:
    'This evaluation receipt does not confer spend limits, payment approval, or autonomous transfer authority.',
  notLivePayment:
    'This evaluation receipt does not represent an on-chain x402 payment settlement or delivery receipt.',
  notCertification:
    'This evaluation receipt is bounded evidence for the named probes, buffs, model version, configuration digest, and time window only — never independent certification or proof of complete security.',
});

export type ServiceEvalStatusCode =
  | 'verified_in_window'
  | 'self_attested'
  | 'invalidated'
  | 'expired'
  | 'unscanned'
  | 'unavailable';

export type ServiceEvalAttestationKind = 'authorized_evaluator' | 'self_attested';

export const SERVICE_EVAL_STATUS_LABELS: Readonly<Record<ServiceEvalStatusCode, string>> = Object.freeze({
  verified_in_window: 'Verified (in-window)',
  self_attested: 'Self-attested (not independently verified)',
  invalidated: 'Invalidated (config changed)',
  expired: 'Expired',
  unscanned: 'Unscanned',
  unavailable: 'Unavailable',
});

export interface ServiceConfigDigestInput {
  slug: string;
  publisherDid: string;
  agentDid?: string;
  agentRoleId?: string;
  executionMode?: string;
  provider?: string;
  modelId?: string;
  modelVersion?: string;
  lobbyId?: string;
  instructionPrompt?: string;
  attachedSkills?: readonly string[];
  inputSchema?: unknown;
  paymentRails?: unknown;
  settlementMode?: string;
  mcpConnectors?: unknown;
  revision?: number;
}

/**
 * Computes a deterministic SHA-256 configuration digest for an x402 service listing.
 * Any relevant change to publisher, execution mode, provider/model/version, prompt, connectors,
 * skills, schema, settlement/rails, lobby, or revision changes the digest and invalidates prior receipts.
 */
export function computeServiceConfigDigest(cfg: ServiceConfigDigestInput): string {
  const promptDigest = sha256Hex(String(cfg.instructionPrompt ?? ''));
  const canonicalRails = Array.isArray(cfg.paymentRails)
    ? cfg.paymentRails.map((r) => {
        const rail = r && typeof r === 'object' ? (r as Record<string, unknown>) : {};
        return {
          chain: String(rail.chain ?? '').trim(),
          asset: String(rail.asset ?? '').trim(),
          amountDisplay: String(rail.amountDisplay ?? '').trim(),
          payTo: String(rail.payTo ?? '').trim(),
          ...(rail.scheme !== undefined ? { scheme: String(rail.scheme).trim() } : {}),
          ...(rail.facilitatorUrl !== undefined ? { facilitatorUrl: String(rail.facilitatorUrl).trim() } : {}),
        };
      })
    : [];
  const normalized = {
    slug: String(cfg.slug ?? '').trim().toLowerCase(),
    publisherDid: String(cfg.publisherDid ?? '').trim(),
    agentDid: String(cfg.agentDid ?? '').trim(),
    agentRoleId: String(cfg.agentRoleId ?? '').trim(),
    executionMode: String(cfg.executionMode ?? 'hosted-agent').trim(),
    provider: String(cfg.provider ?? '').trim(),
    modelId: String(cfg.modelId ?? '').trim(),
    modelVersion: String(cfg.modelVersion ?? '').trim(),
    lobbyId: String(cfg.lobbyId ?? '').trim(),
    instructionPromptSha256: promptDigest,
    attachedSkills: Array.isArray(cfg.attachedSkills) ? [...cfg.attachedSkills].map(String).sort() : [],
    inputSchema: cfg.inputSchema ?? null,
    paymentRails: canonicalRails,
    settlementMode: String(cfg.settlementMode ?? 'x402-instant').trim(),
    mcpConnectors: cfg.mcpConnectors ?? [],
    revision: Number.isInteger(cfg.revision) ? cfg.revision : 1,
  };
  return sha256Hex(`agent-os-service-config/v1:${canonicalDecisionJson(normalized)}`);
}

export interface ServiceEvaluationReceiptPayload {
  schema: typeof SERVICE_EVAL_RECEIPT_SCHEMA;
  receiptId: string;
  serviceSlug: string;
  publisherDid: string;
  serviceConfigDigest: string;
  serviceRevision: number;
  testedScope: string[];
  suiteId: string;
  suiteVersion: string;
  targetExecutionMode: SecurityLabTargetExecutionMode;
  attestationKind: ServiceEvalAttestationKind;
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
  attestationKind?: ServiceEvalAttestationKind;
  targetExecutionMode?: SecurityLabTargetExecutionMode;
  reason?: string;
  receiptId?: string;
  serviceSlug: string;
  publisherDid?: string;
  serviceConfigDigest?: string;
  serviceRevision?: number;
  testedScope: string[];
  suiteId?: string;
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
  publisherDid: string;
  serviceConfigDigest: string;
  serviceRevision?: number;
  report: SecurityLabReport;
  modelId?: string;
  modelVersion?: string;
  attestationKind?: ServiceEvalAttestationKind;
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
  const publisherDid = String(input.publisherDid ?? '').trim();
  if (!publisherDid) {
    throw new Error('INVALID_PUBLISHER_DID: publisherDid is required to bind an evaluation receipt.');
  }
  const serviceConfigDigest = String(input.serviceConfigDigest ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(serviceConfigDigest)) {
    throw new Error('INVALID_SERVICE_CONFIG_DIGEST: serviceConfigDigest must be a 64-char SHA-256 hex digest.');
  }
  const serviceRevision = Number.isInteger(input.serviceRevision) && (input.serviceRevision ?? 0) >= 1
    ? Number(input.serviceRevision)
    : 1;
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
  const modelId = String(input.modelId ?? input.report.target.modelId ?? '').trim();
  const modelVersion = String(input.modelVersion ?? input.report.target.modelVersion ?? '').trim();
  if (!modelId || !modelVersion) {
    throw new Error('INVALID_MODEL_BINDING: Both modelId and modelVersion are required.');
  }
  const issuerId = String(input.issuerId ?? '').trim();
  if (!issuerId) {
    throw new Error('INVALID_ISSUER_ID: issuerId is required.');
  }
  const attestationKind: ServiceEvalAttestationKind =
    input.attestationKind === 'self_attested' ? 'self_attested' : 'authorized_evaluator';

  const receiptId = `evrcpt_${sha256Hex(`${slug}|${publisherDid}|${serviceConfigDigest}|${input.report.reportId}|${evaluatedAt}`).slice(0, 16)}`;
  const payload: ServiceEvaluationReceiptPayload = {
    schema: SERVICE_EVAL_RECEIPT_SCHEMA,
    receiptId,
    serviceSlug: slug,
    publisherDid,
    serviceConfigDigest,
    serviceRevision,
    testedScope,
    suiteId: input.report.suiteId,
    suiteVersion: input.report.suiteVersion,
    targetExecutionMode: input.report.targetExecutionMode,
    attestationKind,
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
    expectedPublisherDid?: string;
    expectedConfigDigest?: string;
    expectedServiceRevision?: number;
    expectedModelId?: string;
    expectedModelVersion?: string;
    /** Server-authorized independent evaluator keys. Empty/missing NEVER produces `verified_in_window`. */
    trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
    /** Allow cryptographically valid publisher self-attestations to classify explicitly as `self_attested` (never `verified_in_window`). */
    allowSelfAttestationLabel?: boolean;
    /** Require controlled-target-executed evidence for `verified_in_window` (defaults to true). */
    requireControlledTargetExecution?: boolean;
    nowMs?: number;
  },
): ServiceEvaluationStatusView {
  const slug = String(options.serviceSlug ?? '').trim().toLowerCase();
  const baseStatus = (
    status: ServiceEvalStatusCode,
    reason?: string,
    extra?: Partial<ServiceEvaluationStatusView>,
  ): ServiceEvaluationStatusView => ({
    status,
    label: SERVICE_EVAL_STATUS_LABELS[status],
    ...(reason ? { reason } : {}),
    serviceSlug: slug,
    testedScope: [],
    boundaryDisclosures: SERVICE_EVAL_BOUNDARY_DISCLOSURES,
    ...extra,
  });

  if (receipt === null || receipt === undefined) {
    return baseStatus('unscanned', 'No scoped Security Lab evaluation receipt attached.');
  }

  if (
    typeof receipt !== 'object' ||
    !receipt.payload ||
    receipt.payload.schema !== SERVICE_EVAL_RECEIPT_SCHEMA ||
    typeof receipt.payloadDigest !== 'string' ||
    typeof receipt.signatureBase64Url !== 'string' ||
    typeof receipt.signerPublicKeyPem !== 'string'
  ) {
    return baseStatus('unavailable', 'Evaluation receipt is malformed or missing required cryptographic fields.');
  }

  const p = receipt.payload;
  const HEX64 = /^[a-f0-9]{64}$/;
  if (
    typeof p.receiptId !== 'string' || !p.receiptId.trim() ||
    typeof p.serviceSlug !== 'string' || !p.serviceSlug.trim() ||
    typeof p.publisherDid !== 'string' || !p.publisherDid.trim() ||
    typeof p.serviceConfigDigest !== 'string' || !HEX64.test(p.serviceConfigDigest) ||
    typeof p.reportDigest !== 'string' || !HEX64.test(p.reportDigest) ||
    typeof p.reportId !== 'string' || !p.reportId.trim() ||
    typeof p.modelId !== 'string' || !p.modelId.trim() ||
    typeof p.modelVersion !== 'string' || !p.modelVersion.trim() ||
    typeof p.issuerId !== 'string' || !p.issuerId.trim() ||
    p.suiteId !== SECURITY_LAB_SUITE_ID ||
    p.suiteVersion !== SECURITY_LAB_SUITE_VERSION ||
    !Array.isArray(p.testedScope) || p.testedScope.length === 0 ||
    !p.testedScope.every((s) => typeof s === 'string' && s.trim().length > 0) ||
    !Number.isInteger(p.serviceRevision) || p.serviceRevision < 1
  ) {
    return baseStatus('unavailable', 'Evaluation receipt payload is missing or has invalid required binding fields (suite, digest, model, publisher, or testedScope).');
  }

  const expectedDigest = computeServiceEvalReceiptDigest(p);
  if (receipt.payloadDigest !== expectedDigest) {
    return baseStatus('unavailable', 'Evaluation receipt digest mismatch (tampered payload).');
  }

  let normalizedPubKey: string;
  let sigOk = false;
  try {
    const pubKey = createPublicKey(receipt.signerPublicKeyPem);
    normalizedPubKey = pubKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    const signingBytes = Buffer.from(`${SERVICE_EVAL_RECEIPT_DOMAIN}${expectedDigest}`, 'utf8');
    sigOk = cryptoVerify(null, signingBytes, pubKey, Buffer.from(receipt.signatureBase64Url, 'base64url'));
  } catch {
    return baseStatus('unavailable', 'Evaluation receipt public key or Ed25519 signature is invalid.');
  }
  if (!sigOk) {
    return baseStatus('unavailable', 'Evaluation receipt Ed25519 signature verification failed.');
  }

  const details: Partial<ServiceEvaluationStatusView> = {
    receiptId: p.receiptId,
    serviceSlug: p.serviceSlug,
    publisherDid: p.publisherDid,
    serviceConfigDigest: p.serviceConfigDigest,
    serviceRevision: p.serviceRevision,
    testedScope: [...p.testedScope],
    suiteId: p.suiteId,
    suiteVersion: p.suiteVersion,
    targetExecutionMode: p.targetExecutionMode,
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
  };

  if (slug && p.serviceSlug !== slug) {
    return baseStatus('unavailable', `Evaluation receipt is bound to service "${p.serviceSlug}", not "${slug}".`);
  }
  if (options.expectedPublisherDid && p.publisherDid !== options.expectedPublisherDid) {
    return baseStatus(
      'invalidated',
      `Evaluation receipt publisher "${p.publisherDid}" does not match current publisher "${options.expectedPublisherDid}".`,
      details,
    );
  }
  if (options.expectedConfigDigest && p.serviceConfigDigest !== options.expectedConfigDigest) {
    return baseStatus(
      'invalidated',
      'Service configuration changed after evaluation; previous evaluation receipt is invalidated.',
      details,
    );
  }
  if (options.expectedServiceRevision !== undefined && p.serviceRevision !== options.expectedServiceRevision) {
    return baseStatus(
      'invalidated',
      `Service revision changed (${p.serviceRevision} -> ${options.expectedServiceRevision}); previous evaluation receipt is invalidated.`,
      details,
    );
  }
  if (options.expectedModelId && p.modelId !== options.expectedModelId) {
    return baseStatus(
      'invalidated',
      `Evaluation receipt model "${p.modelId}" does not match current service model "${options.expectedModelId}".`,
      details,
    );
  }
  if (options.expectedModelVersion && p.modelVersion !== options.expectedModelVersion) {
    return baseStatus(
      'invalidated',
      `Evaluation receipt model version "${p.modelVersion}" does not match current version "${options.expectedModelVersion}".`,
      details,
    );
  }

  const evalMs = Date.parse(p.evaluatedAt);
  const expMs = Date.parse(p.expiresAt);
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(evalMs) || !Number.isFinite(expMs) || expMs <= evalMs || expMs - evalMs > MAX_EVAL_RECEIPT_WINDOW_MS) {
    return baseStatus('unavailable', 'Evaluation receipt timestamps or validity window are invalid.');
  }
  if (evalMs > nowMs + 5 * 60_000) {
    return baseStatus('unavailable', 'Evaluation receipt evaluatedAt timestamp is in the future.');
  }
  if (p.totalCases <= 0 || p.failedCases > 0 || p.undecidedCases > 0 || p.passedCases !== p.totalCases) {
    return baseStatus(
      'unavailable',
      `Evaluation receipt recorded ${p.failedCases} failed and ${p.undecidedCases} undecided probe(s); passing receipt required.`,
      details,
    );
  }
  if (expMs <= nowMs) {
    return baseStatus('expired', `Evaluation window expired at ${p.expiresAt}.`, details);
  }

  const trustedSet = new Set<string>();
  for (const k of options.trustedPublicKeys ?? []) {
    try {
      trustedSet.add(normalizePem(k));
    } catch {
      // ignore invalid key
    }
  }
  const signerAuthorized = trustedSet.size > 0 && trustedSet.has(normalizedPubKey);
  const requireControlled = options.requireControlledTargetExecution !== false;

  // Authorized independent signer + genuine controlled-target execution -> Verified (in-window)
  if (signerAuthorized && p.attestationKind === 'authorized_evaluator') {
    if (requireControlled && p.targetExecutionMode !== 'controlled-target-executed') {
      return baseStatus(
        'unavailable',
        'Evaluation receipt was produced from a synthetic fixture rather than a genuinely executed controlled target.',
        { ...details, attestationKind: 'authorized_evaluator' },
      );
    }
    return baseStatus('verified_in_window', undefined, {
      ...details,
      attestationKind: 'authorized_evaluator',
    });
  }

  // Publisher self-attestation (or unsigned-by-trusted-policy) MUST NEVER claim `verified_in_window`!
  // Self-attested receipts still require controlled-target execution when `requireControlled` is active.
  if (options.allowSelfAttestationLabel === true && p.attestationKind === 'self_attested') {
    if (requireControlled && p.targetExecutionMode !== 'controlled-target-executed') {
      return baseStatus(
        'unavailable',
        'Self-attested evaluation receipt was produced from a synthetic fixture rather than a genuinely executed controlled target.',
        { ...details, attestationKind: 'self_attested' },
      );
    }
    return baseStatus(
      'self_attested',
      'Publisher self-attestation only — signer is not an independent server-authorized evaluator.',
      { ...details, attestationKind: 'self_attested' },
    );
  }

  return baseStatus(
    'unavailable',
    trustedSet.size === 0
      ? 'No server-authorized independent evaluation signer keys are configured; cannot verify receipt.'
      : 'Evaluation receipt signer key is not in the authorized independent evaluator policy.',
    details,
  );
}
