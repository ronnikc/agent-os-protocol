// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifiable Local Model Provenance Card (`@agent-os/forge` — Sprint `37.5.0` / `v5.7.0`).
 *
 * The local simulation exercises hybrid signatures and separate local publication
 * consent. No generation lookup, measured-model attestation or public distribution.
 *
 * Security invariants:
 *  - Private workspace identifiers, dataset fingerprints, raw prompts, local paths, and
 *    secrets are strictly refused fail-closed (`PROVENANCE_PRIVATE_DATA_LEAK`).
 *  - Signing requires a valid `DecisionReceipt` bound to `(generationId, summaryDigest)`.
 *  - Publishing requires a SEPARATE `DecisionReceipt` bound to
 *    `(cardId, generationId, summaryDigest, action: 'publish_model_provenance_card')`.
 *  - Mandatory hybrid `Ed25519` + NIST FIPS-204 `ML-DSA-65` cosignature (`PQ_DOWNGRADE_REJECTED`
 *    if `pqCosignature` is stripped or missing).
 */

import {
  createHash,
  createPublicKey,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  PQ_COSIGNATURE_INVALID_CODE,
  PQ_DIGEST_BINDING_MISMATCH_CODE,
  PQ_DOWNGRADE_REJECTED_CODE,
  PQ_MODEL_PROVENANCE_V2_DOMAIN_PREFIX,
  UNTRUSTED_PQ_SIGNER_CODE,
  canonicalDecisionJson,
  computeRequestTermsDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
  type PqArtifactCosignatureEnvelope,
  type PqSignatureProvider,
} from '@agent-os-protocol/protocol-core';

export const MODEL_PROVENANCE_CARD_SCHEMA = 'agent-os-model-provenance/v2' as const;

export const PROVENANCE_ERROR_CODES = {
  PRIVATE_DATA_LEAK: 'PROVENANCE_PRIVATE_DATA_LEAK',
  INVALID_SUMMARY: 'PROVENANCE_INVALID_SUMMARY',
  CARD_CONFLICT: 'PROVENANCE_CARD_CONFLICT',
  STORE_UNAVAILABLE: 'PROVENANCE_STORE_UNAVAILABLE',
  SIGN_RECEIPT_INVALID: 'PROVENANCE_SIGN_RECEIPT_INVALID',
  PUBLISH_RECEIPT_INVALID: 'PROVENANCE_PUBLISH_RECEIPT_INVALID',
  WITHDRAW_RECEIPT_INVALID: 'PROVENANCE_WITHDRAW_RECEIPT_INVALID',
  CARD_NOT_FOUND: 'PROVENANCE_CARD_NOT_FOUND',
  ALREADY_PUBLISHED: 'PROVENANCE_ALREADY_PUBLISHED',
  ALREADY_WITHDRAWN: 'PROVENANCE_ALREADY_WITHDRAWN',
  SIGNATURE_INVALID: 'PROVENANCE_SIGNATURE_INVALID',
  PQ_DOWNGRADE_REJECTED: PQ_DOWNGRADE_REJECTED_CODE,
  PQ_COSIGNATURE_INVALID: PQ_COSIGNATURE_INVALID_CODE,
  PQ_DIGEST_BINDING_MISMATCH: PQ_DIGEST_BINDING_MISMATCH_CODE,
  UNTRUSTED_PQ_SIGNER: UNTRUSTED_PQ_SIGNER_CODE,
} as const;

export class ModelProvenanceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'ModelProvenanceError';
  }
}

export interface ModelProvenanceEvalSummary {
  passRatePct: number;
  criticalRegressions: number;
  qualificationTasksPassed: number;
  qualificationTasksTotal: number;
}

export type ProvenanceEvidenceLevel = 'local_simulation' | 'workspace_verified';

export interface ModelProvenanceSummaryPayload {
  /** Absent only on historical cards. An unlabelled card cannot be issued or published. */
  evidenceLevel?: ProvenanceEvidenceLevel;
  /** Optional opaque public reference unrelated to private workspace or dataset identifiers. */
  publicRef?: string;
  schema: typeof MODEL_PROVENANCE_CARD_SCHEMA;
  cardId: string;
  generationId: string;
  modelFamily: string;
  baseModelRef: string;
  recipeKind: string;
  hardwareTarget: string;
  gpuRunVerified: boolean;
  evalSummary: ModelProvenanceEvalSummary;
  licenseSummary: string;
  issuedAt: string;
  expiresAt: string;
}

export interface PreviewModelProvenanceInput {
  cardId?: string;
  generationId: string;
  modelFamily: string;
  baseModelRef: string;
  recipeKind: string;
  hardwareTarget: string;
  gpuRunVerified: boolean;
  evalSummary: ModelProvenanceEvalSummary;
  licenseSummary: string;
  issuedAt?: string;
  expiresAt?: string;
}

export interface PreviewModelProvenanceResult {
  summary: ModelProvenanceSummaryPayload;
  summaryDigest: string;
  privateFieldsExcluded: readonly string[];
}

export type ProvenancePublicationStatus = 'draft' | 'published' | 'withdrawn';

export interface LocalModelProvenanceCard {
  summary: ModelProvenanceSummaryPayload;
  summaryDigest: string;
  issuerPublicKeyPem: string;
  signatureBase64Url: string;
  pqCosignature: PqArtifactCosignatureEnvelope;
  signingReceiptDigest: string;
  publicationStatus: ProvenancePublicationStatus;
  publishedAt?: string;
  publishedDestination?: string;
  publicationReceiptDigest?: string;
  withdrawnAt?: string;
  withdrawalReceiptDigest?: string;
  withdrawalReason?: string;
}

export interface VerifyModelProvenanceResult {
  valid: boolean;
  code?: string;
  reason?: string;
  pqVerified: boolean;
  pqAlgorithm?: string;
}

const FORBIDDEN_KEY_NAMES = new Set([
  'datasetsha256',
  'datasetfingerprint',
  'datasetpath',
  'rawprompt',
  'trainingprompt',
  'prompt',
  'prompts',
  'localpath',
  'workspacepath',
  'workspacedir',
  'privatekey',
  'apikey',
  'secret',
  'token',
  'repourl',
]);

const FORBIDDEN_VALUE_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'windows_local_path', re: /[A-Za-z]:\\/ },
  { label: 'posix_user_path', re: /\/(?:Users|home)\// },
  { label: 'private_forge_dir', re: /\.agent-os\/forge/i },
  { label: 'local_credential', re: /(?:jsvt_|jsinv_code_|aosdev_|Bearer\s+)\S+/i },
  { label: 'private_ssh_repo', re: /(?:^|\s)(?:git@|ssh:\/\/)/i },
  { label: 'openai_or_api_secret', re: /\bsk-[A-Za-z0-9_-]{8,}/ },
  { label: 'github_token', re: /\bghp_[A-Za-z0-9]{10,}/ },
  { label: 'xai_secret', re: /\bxai-[A-Za-z0-9_-]{8,}/ },
  { label: 'pem_private_key', re: /BEGIN [A-Z0-9 ]*PRIVATE KEY/ },
];

export function assertNoPrivateProvenanceLeak(value: unknown, path = 'root'): void {
  if (typeof value === 'string') {
    for (const rule of FORBIDDEN_VALUE_PATTERNS) {
      if (rule.re.test(value)) {
        throw new ModelProvenanceError(
          PROVENANCE_ERROR_CODES.PRIVATE_DATA_LEAK,
          `Private data pattern "${rule.label}" detected at "${path}". Keep local paths, prompts, and secrets private.`,
        );
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoPrivateProvenanceLeak(item, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEY_NAMES.has(key.toLowerCase())) {
        throw new ModelProvenanceError(
          PROVENANCE_ERROR_CODES.PRIVATE_DATA_LEAK,
          `Private field "${key}" is forbidden in public Model Provenance Cards (${path}.${key}).`,
        );
      }
      assertNoPrivateProvenanceLeak(val, `${path}.${key}`);
    }
  }
}

export function computeModelProvenanceSummaryDigest(summary: ModelProvenanceSummaryPayload): string {
  return createHash('sha256')
    .update(`${PQ_MODEL_PROVENANCE_V2_DOMAIN_PREFIX}${canonicalDecisionJson(summary)}`, 'utf8')
    .digest('hex');
}

export function computeProvenanceSignTermsDigest(input: {
  generationId: string;
  summaryDigest: string;
}): string {
  return computeRequestTermsDigest({
    title: `Sign Model Provenance Card: ${input.generationId}`,
    category: 'general',
    terms: {
      action: 'sign_model_provenance_card',
      generation_id: input.generationId.trim(),
      summary_digest: input.summaryDigest.trim().toLowerCase(),
    },
  });
}

export function computeProvenancePublishTermsDigest(input: {
  cardId: string;
  generationId: string;
  summaryDigest: string;
  destination?: string;
}): string {
  const dest = input.destination?.trim();
  return computeRequestTermsDigest({
    title: `Publish Model Provenance Card: ${input.cardId}`,
    category: 'general',
    terms: {
      action: 'publish_model_provenance_card',
      card_id: input.cardId.trim(),
      generation_id: input.generationId.trim(),
      summary_digest: input.summaryDigest.trim().toLowerCase(),
      ...(dest ? { destination: dest } : {}),
    },
  });
}

export function computeProvenanceWithdrawTermsDigest(input: {
  cardId: string;
  generationId: string;
  summaryDigest: string;
  reason: string;
}): string {
  return computeRequestTermsDigest({
    title: `Withdraw Model Provenance Card: ${input.cardId}`,
    category: 'general',
    terms: {
      action: 'withdraw_model_provenance_card',
      card_id: input.cardId.trim(),
      generation_id: input.generationId.trim(),
      summary_digest: input.summaryDigest.trim().toLowerCase(),
      reason: input.reason.trim(),
    },
  });
}

function sha256Hex(bytes: Buffer | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A signed record must preserve the exact measured values, never coerced or rounded values. */
function invalidSummary(message: string): never {
  throw new ModelProvenanceError(PROVENANCE_ERROR_CODES.INVALID_SUMMARY, message);
}

function requiredPublicText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) invalidSummary(`${name} must be a non-empty string.`);
  return value;
}

function validateProvenanceFields(input: PreviewModelProvenanceInput): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalidSummary('A public summary object is required.');
  for (const key of ['generationId', 'modelFamily', 'baseModelRef', 'recipeKind', 'hardwareTarget', 'licenseSummary'] as const) {
    requiredPublicText(input[key], key);
  }
  if (input.cardId !== undefined) requiredPublicText(input.cardId, 'cardId');
  if (typeof input.gpuRunVerified !== 'boolean') invalidSummary('gpuRunVerified must be a boolean.');
  const metrics = input.evalSummary;
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) invalidSummary('evalSummary is required.');
  if (!Number.isFinite(metrics.passRatePct) || metrics.passRatePct < 0 || metrics.passRatePct > 100) {
    invalidSummary('passRatePct must be a finite number between 0 and 100.');
  }
  for (const key of ['criticalRegressions', 'qualificationTasksPassed', 'qualificationTasksTotal'] as const) {
    if (!Number.isSafeInteger(metrics[key]) || metrics[key] < 0) invalidSummary(`${key} must be a non-negative safe integer.`);
  }
  if (metrics.qualificationTasksPassed > metrics.qualificationTasksTotal) {
    invalidSummary('qualificationTasksPassed cannot exceed qualificationTasksTotal.');
  }
  for (const key of ['issuedAt', 'expiresAt'] as const) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || !Number.isFinite(Date.parse(input[key]!)))) {
      invalidSummary(`${key} must be a valid date string.`);
    }
  }
}

function validateSummary(summary: ModelProvenanceSummaryPayload): void {
  validateProvenanceFields(summary);
  if (
    summary.evidenceLevel !== undefined &&
    summary.evidenceLevel !== 'local_simulation' &&
    summary.evidenceLevel !== 'workspace_verified'
  ) {
    invalidSummary('Unrecognized evidence level.');
  }
  if (summary.publicRef !== undefined && (typeof summary.publicRef !== 'string' || !/^pubref_[a-f0-9]{16,64}$/.test(summary.publicRef))) {
    invalidSummary('publicRef must be an opaque pubref_<hex> identifier unrelated to private paths or IDs.');
  }
  if (summary.evidenceLevel === 'workspace_verified') {
    const { qualificationTasksTotal: total, qualificationTasksPassed: passed, passRatePct } = summary.evalSummary;
    if (!summary.publicRef || summary.generationId !== summary.publicRef || !total ||
        passRatePct !== Math.round(10_000 * (passed / total)) / 100) invalidSummary('Invalid workspace evidence.');
  }
  if (summary.schema !== MODEL_PROVENANCE_CARD_SCHEMA) invalidSummary('Invalid provenance schema.');
  requiredPublicText(summary.cardId, 'cardId');
  requiredPublicText(summary.issuedAt, 'issuedAt');
  requiredPublicText(summary.expiresAt, 'expiresAt');
  if (Date.parse(summary.expiresAt) <= Date.parse(summary.issuedAt)) {
    invalidSummary('expiresAt must be later than issuedAt.');
  }
}

export interface WorkspaceModelProvenanceInput {
  cardId?: string;
  generationId: string;
  generationCompleted: boolean;
  servingArtifactSha256: string;
  modelFamily: string;
  baseModelRef: string;
  recipeKind: string;
  hardwareTarget: string;
  gpuEvidenceVerified: boolean;
  qualificationPassed: number;
  qualificationTotal: number;
  criticalRegressions: number;
  licenseSummary: string;
  issuedAt?: string;
  expiresAt?: string;
}

/**
 * Derives a `workspace_verified` public provenance summary strictly from workspace records
 * (completed generation + serving artifact digest + exact evaluation denominators) with an
 * opaque `pubref_<hex>` public identifier unrelated to private workspace/dataset IDs.
 */
export function deriveWorkspaceModelProvenanceSummary(
  input: WorkspaceModelProvenanceInput,
): PreviewModelProvenanceResult {
  assertNoPrivateProvenanceLeak(input, 'input');
  if (!input.generationId?.trim() || input.generationCompleted !== true) {
    invalidSummary('Only completed generations can produce a workspace-verified provenance card.');
  }
  if (!/^[a-f0-9]{64}$/i.test(input.servingArtifactSha256?.trim() ?? '') || /^0{64}$/.test(input.servingArtifactSha256.trim())) {
    invalidSummary('A valid non-placeholder 64-hex servingArtifactSha256 is required.');
  }
  if (
    !Number.isSafeInteger(input.qualificationTotal) ||
    input.qualificationTotal <= 0 ||
    !Number.isSafeInteger(input.qualificationPassed) ||
    input.qualificationPassed < 0 ||
    input.qualificationPassed > input.qualificationTotal
  ) {
    invalidSummary('qualificationTotal must be > 0 and qualificationPassed must be an integer within [0, qualificationTotal].');
  }
  if (!Number.isSafeInteger(input.criticalRegressions) || input.criticalRegressions < 0) {
    invalidSummary('criticalRegressions must be a non-negative safe integer.');
  }
  if (typeof input.gpuEvidenceVerified !== 'boolean') {
    invalidSummary('gpuEvidenceVerified must be a boolean.');
  }

  const exactPassRatePct = Math.round((input.qualificationPassed / input.qualificationTotal) * 10_000) / 100;
  const nowIso = input.issuedAt ?? new Date().toISOString();
  const expiresAt = input.expiresAt ?? new Date(Date.parse(nowIso) + 90 * 86_400_000).toISOString();
  const publicRef = `pubref_${createHash('sha256')
    .update(canonicalDecisionJson(['aos-pubref-v2', input.generationId, input.servingArtifactSha256.trim().toLowerCase(),
      input.modelFamily.trim(), nowIso]), 'utf8')
    .digest('hex')
    .slice(0, 24)}`;

  const summary: ModelProvenanceSummaryPayload = {
    evidenceLevel: 'workspace_verified',
    publicRef,
    schema: MODEL_PROVENANCE_CARD_SCHEMA,
    cardId: input.cardId?.trim() || `mpc_${randomUUID().slice(0, 12)}`,
    generationId: publicRef,
    modelFamily: input.modelFamily.trim(),
    baseModelRef: input.baseModelRef.trim(),
    recipeKind: input.recipeKind.trim(),
    hardwareTarget: input.hardwareTarget.trim(),
    gpuRunVerified: input.gpuEvidenceVerified,
    evalSummary: {
      passRatePct: exactPassRatePct,
      criticalRegressions: input.criticalRegressions,
      qualificationTasksPassed: input.qualificationPassed,
      qualificationTasksTotal: input.qualificationTotal,
    },
    licenseSummary: input.licenseSummary.trim(),
    issuedAt: nowIso,
    expiresAt,
  };
  assertNoPrivateProvenanceLeak(summary, 'summary');
  validateSummary(summary);

  return {
    summary,
    summaryDigest: computeModelProvenanceSummaryDigest(summary),
    privateFieldsExcluded: [
      'datasetSha256',
      'datasetFingerprint',
      'rawPrompts',
      'localPaths',
      'workspaceIds',
      'privateRepoUrls',
    ],
  };
}

export function previewModelProvenanceSummary(
  input: PreviewModelProvenanceInput,
): PreviewModelProvenanceResult {
  // Scan the raw input first so accidental extra private fields fail closed.
  assertNoPrivateProvenanceLeak(input, 'input');

  validateProvenanceFields(input);
  const nowIso = input.issuedAt ?? new Date().toISOString();
  const expiresAt = input.expiresAt ?? new Date(Date.parse(nowIso) + 90 * 86_400_000).toISOString();
  const summary: ModelProvenanceSummaryPayload = {
    // The supplied fields are not independently measured. Include the limitation
    // in the digest covered by both the decisions and both signatures.
    evidenceLevel: 'local_simulation',
    schema: MODEL_PROVENANCE_CARD_SCHEMA,
    cardId: (input.cardId?.trim() || `mpc_${randomUUID().slice(0, 12)}`),
    generationId: input.generationId.trim(),
    modelFamily: input.modelFamily.trim(),
    baseModelRef: input.baseModelRef.trim(),
    recipeKind: input.recipeKind.trim(),
    hardwareTarget: input.hardwareTarget.trim(),
    gpuRunVerified: input.gpuRunVerified,
    evalSummary: {
      passRatePct: input.evalSummary.passRatePct,
      criticalRegressions: input.evalSummary.criticalRegressions,
      qualificationTasksPassed: input.evalSummary.qualificationTasksPassed,
      qualificationTasksTotal: input.evalSummary.qualificationTasksTotal,
    },
    licenseSummary: input.licenseSummary.trim(),
    issuedAt: nowIso,
    expiresAt,
  };
  assertNoPrivateProvenanceLeak(summary, 'summary');
  validateSummary(summary);

  return {
    summary,
    summaryDigest: computeModelProvenanceSummaryDigest(summary),
    privateFieldsExcluded: [
      'datasetSha256',
      'datasetFingerprint',
      'rawPrompts',
      'localPaths',
      'workspaceIds',
      'privateRepoUrls',
    ],
  };
}

function requirePublicSummary(summary: ModelProvenanceSummaryPayload): void {
  validateSummary(summary);
  if (summary.evidenceLevel !== 'local_simulation' && summary.evidenceLevel !== 'workspace_verified') {
    invalidSummary('Only explicitly labelled local_simulation or workspace_verified summaries are supported.');
  }
  const publicKeys = ['schema', 'evidenceLevel', 'publicRef', 'cardId', 'generationId', 'modelFamily', 'baseModelRef',
    'recipeKind', 'hardwareTarget', 'gpuRunVerified', 'evalSummary', 'licenseSummary', 'issuedAt', 'expiresAt'];
  const metrics = ['passRatePct', 'criticalRegressions', 'qualificationTasksPassed', 'qualificationTasksTotal'];
  if (Object.keys(summary).some((key) => !publicKeys.includes(key)) ||
      Object.keys(summary.evalSummary).some((key) => !metrics.includes(key))) {
    invalidSummary('Only the public preview fields are allowed.');
  }
  const now = Date.now();
  if (now < Date.parse(summary.issuedAt) || now >= Date.parse(summary.expiresAt)) {
    invalidSummary('The summary is outside its validity period.');
  }
}

export async function signModelProvenanceCard(input: {
  summary: ModelProvenanceSummaryPayload;
  decisionReceipt: DecisionReceipt;
  trustedApproverKeys?: ReadonlyArray<KeyObject | string>;
  issuerPrivateKey: KeyObject;
  issuerPublicKey: KeyObject;
  pq: {
    provider: PqSignatureProvider;
    privateKey: Uint8Array;
    publicKey: Uint8Array;
  };
}): Promise<LocalModelProvenanceCard> {
  const summary = structuredClone(input.summary);
  assertNoPrivateProvenanceLeak(summary, 'summary');
  requirePublicSummary(summary);
  const summaryDigest = computeModelProvenanceSummaryDigest(summary);
  const expectedSignTerms = computeProvenanceSignTermsDigest({
    generationId: summary.generationId,
    summaryDigest,
  });

  const trusted = input.trustedApproverKeys ?? [];
  const receiptCheck = verifyDecisionReceipt(input.decisionReceipt, {
    trustedPublicKeys: trusted,
    requireTrustedSigner: true,
    expectedTermsDigest: expectedSignTerms,
  });
  if (!trusted.length || !receiptCheck.valid || input.decisionReceipt?.payload?.decision !== 'approved') {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.SIGN_RECEIPT_INVALID,
      `Signing DecisionReceipt invalid: ${receiptCheck.reason || `decision=${input.decisionReceipt?.payload?.decision}`}`,
    );
  }

  if (input.issuerPrivateKey.asymmetricKeyType !== 'ed25519' || input.issuerPublicKey.asymmetricKeyType !== 'ed25519') {
    throw new ModelProvenanceError(PROVENANCE_ERROR_CODES.SIGNATURE_INVALID, 'Ed25519 issuer keys are required.');
  }
  if (input.pq.provider.algorithm !== 'ML-DSA-65' || input.pq.provider.nistFips !== 'FIPS-204') {
    throw new ModelProvenanceError(PROVENANCE_ERROR_CODES.PQ_COSIGNATURE_INVALID, 'ML-DSA-65 (FIPS-204) is required.');
  }
  const messageBytes = Buffer.from(`${PQ_MODEL_PROVENANCE_V2_DOMAIN_PREFIX}${summaryDigest}`, 'utf8');
  const classicalSig = cryptoSign(null, messageBytes, input.issuerPrivateKey).toString('base64url');
  const pqSigBytes = await input.pq.provider.sign(messageBytes, input.pq.privateKey);
  const issuerPublicKeyPem = input.issuerPublicKey.export({ type: 'spki', format: 'pem' }).toString();

  return {
    summary,
    summaryDigest,
    issuerPublicKeyPem,
    signatureBase64Url: classicalSig,
    pqCosignature: {
      algorithm: input.pq.provider.algorithm,
      nistFips: input.pq.provider.nistFips,
      domainPrefix: PQ_MODEL_PROVENANCE_V2_DOMAIN_PREFIX,
      classicalPayloadDigest: summaryDigest,
      publicKeyBase64Url: Buffer.from(input.pq.publicKey).toString('base64url'),
      signatureBase64Url: Buffer.from(pqSigBytes).toString('base64url'),
      signedAt: new Date().toISOString(),
    },
    signingReceiptDigest: input.decisionReceipt.payload_digest,
    publicationStatus: 'draft',
  };
}

export function publishModelProvenanceCard(input: {
  card: LocalModelProvenanceCard;
  publicationReceipt: DecisionReceipt;
  trustedApproverKeys?: ReadonlyArray<KeyObject | string>;
  destination?: string;
  publishedAt?: string;
}): LocalModelProvenanceCard {
  if (input.card.publicationStatus === 'withdrawn') {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.ALREADY_WITHDRAWN,
      `Model provenance card "${input.card.summary.cardId}" has been withdrawn and cannot be republished.`,
    );
  }
  if (input.card.publicationStatus === 'published') {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.ALREADY_PUBLISHED,
      `Model provenance card "${input.card.summary.cardId}" is already published.`,
    );
  }
  requirePublicSummary(input.card.summary);
  if (computeModelProvenanceSummaryDigest(input.card.summary) !== input.card.summaryDigest) {
    invalidSummary('Stored summary differs from its signed digest.');
  }
  if (!input.publicationReceipt || input.publicationReceipt.payload_digest === input.card.signingReceiptDigest) {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.PUBLISH_RECEIPT_INVALID,
      'Publication requires a separate DecisionReceipt; the signing receipt cannot be reused to publish.',
    );
  }

  const destination = input.destination?.trim();
  if (destination) {
    assertNoPrivateProvenanceLeak(destination, 'destination');
    let url: URL;
    try { url = new URL(destination); } catch { invalidSummary('An HTTPS publication URL is required.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) {
      invalidSummary('Use an HTTPS publication URL without credentials, query or fragment.');
    }
  } else if (input.card.summary.evidenceLevel === 'workspace_verified') {
    invalidSummary('Workspace publication requires an explicit destination.');
  }
  const expectedPubTerms = computeProvenancePublishTermsDigest({
    cardId: input.card.summary.cardId,
    generationId: input.card.summary.generationId,
    summaryDigest: input.card.summaryDigest,
    ...(destination ? { destination } : {}),
  });
  const trusted = input.trustedApproverKeys ?? [];
  const check = verifyDecisionReceipt(input.publicationReceipt, {
    trustedPublicKeys: trusted,
    requireTrustedSigner: true,
    expectedTermsDigest: expectedPubTerms,
  });
  if (!trusted.length || !check.valid || input.publicationReceipt?.payload?.decision !== 'approved') {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.PUBLISH_RECEIPT_INVALID,
      `Publication DecisionReceipt invalid: ${check.reason || `decision=${input.publicationReceipt?.payload?.decision}`}`,
    );
  }

  return {
    ...structuredClone(input.card),
    publicationStatus: 'published',
    publishedAt: input.publishedAt ?? new Date().toISOString(),
    ...(destination ? { publishedDestination: destination } : {}),
    publicationReceiptDigest: input.publicationReceipt.payload_digest,
  };
}

export function withdrawModelProvenanceCard(input: {
  card: LocalModelProvenanceCard;
  withdrawalReceipt: DecisionReceipt;
  trustedApproverKeys?: ReadonlyArray<KeyObject | string>;
  reason: string;
  withdrawnAt?: string;
}): LocalModelProvenanceCard {
  if (input.card.publicationStatus === 'withdrawn') {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.ALREADY_WITHDRAWN,
      `Model provenance card "${input.card.summary.cardId}" is already withdrawn.`,
    );
  }
  if (input.card.publicationStatus !== 'published') {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.WITHDRAW_RECEIPT_INVALID,
      `Only published provenance cards can be withdrawn (current status: "${input.card.publicationStatus}").`,
    );
  }
  const reason = input.reason?.trim();
  assertNoPrivateProvenanceLeak(reason, 'withdrawalReason');
  if (!reason) {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.WITHDRAW_RECEIPT_INVALID,
      'A non-empty withdrawal reason is required.',
    );
  }
  if (
    !input.withdrawalReceipt ||
    input.withdrawalReceipt.payload_digest === input.card.signingReceiptDigest ||
    input.withdrawalReceipt.payload_digest === input.card.publicationReceiptDigest
  ) {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.WITHDRAW_RECEIPT_INVALID,
      'Withdrawal requires a separate DecisionReceipt.',
    );
  }
  const expectedTerms = computeProvenanceWithdrawTermsDigest({
    cardId: input.card.summary.cardId,
    generationId: input.card.summary.generationId,
    summaryDigest: input.card.summaryDigest,
    reason,
  });
  const trusted = input.trustedApproverKeys ?? [];
  const check = verifyDecisionReceipt(input.withdrawalReceipt, {
    trustedPublicKeys: trusted,
    requireTrustedSigner: true,
    expectedTermsDigest: expectedTerms,
  });
  if (!trusted.length || !check.valid || input.withdrawalReceipt?.payload?.decision !== 'approved') {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.WITHDRAW_RECEIPT_INVALID,
      `Withdrawal DecisionReceipt invalid: ${check.reason || `decision=${input.withdrawalReceipt?.payload?.decision}`}`,
    );
  }
  // Preserve full signed history while marking publication status withdrawn.
  return {
    ...structuredClone(input.card),
    publicationStatus: 'withdrawn',
    withdrawnAt: input.withdrawnAt ?? new Date().toISOString(),
    withdrawalReceiptDigest: input.withdrawalReceipt.payload_digest,
    withdrawalReason: reason,
  };
}

export async function verifyModelProvenanceCard(
  card: LocalModelProvenanceCard,
  options: {
    pqProvider?: PqSignatureProvider;
    trustedIssuerPublicKeyPems?: string[];
    trustedPqKeyHashes?: string[];
    nowIso?: string;
  } = {},
): Promise<VerifyModelProvenanceResult> {
  if (!card || card.summary?.schema !== MODEL_PROVENANCE_CARD_SCHEMA) {
    return { valid: false, code: PROVENANCE_ERROR_CODES.SIGNATURE_INVALID, reason: 'Invalid ModelProvenanceCard v2 schema.', pqVerified: false };
  }
  try {
    assertNoPrivateProvenanceLeak(card.summary, 'summary');
  } catch (err) {
    return { valid: false, code: PROVENANCE_ERROR_CODES.PRIVATE_DATA_LEAK, reason: (err as Error).message, pqVerified: false };
  }

  try {
    validateSummary(card.summary);
  } catch (err) {
    return { valid: false, code: PROVENANCE_ERROR_CODES.INVALID_SUMMARY, reason: (err as Error).message, pqVerified: false };
  }

  const nowMs = Date.parse(options.nowIso ?? new Date().toISOString());
  const expMs = Date.parse(card.summary.expiresAt);
  if (!Number.isFinite(nowMs) || nowMs < Date.parse(card.summary.issuedAt) || nowMs >= expMs) {
    return { valid: false, code: PROVENANCE_ERROR_CODES.SIGNATURE_INVALID, reason: `Card "${card.summary.cardId}" is outside its validity period.`, pqVerified: false };
  }

  const recomputedDigest = computeModelProvenanceSummaryDigest(card.summary);
  if (recomputedDigest !== card.summaryDigest) {
    return { valid: false, code: PROVENANCE_ERROR_CODES.SIGNATURE_INVALID, reason: 'summaryDigest does not match canonical summary payload.', pqVerified: false };
  }

  if (options.trustedIssuerPublicKeyPems?.length) {
    const norm = card.issuerPublicKeyPem.trim();
    if (!options.trustedIssuerPublicKeyPems.some((p) => p.trim() === norm)) {
      return { valid: false, code: PROVENANCE_ERROR_CODES.SIGNATURE_INVALID, reason: 'Issuer public key is not trusted.', pqVerified: false };
    }
  }

  const messageBytes = Buffer.from(`${PQ_MODEL_PROVENANCE_V2_DOMAIN_PREFIX}${recomputedDigest}`, 'utf8');
  let classicalOk = false;
  try {
    const pubKey = createPublicKey(card.issuerPublicKeyPem);
    classicalOk = pubKey.asymmetricKeyType === 'ed25519' && cryptoVerify(null, messageBytes, pubKey, Buffer.from(card.signatureBase64Url, 'base64url'));
  } catch {
    classicalOk = false;
  }
  if (!classicalOk) {
    return { valid: false, code: PROVENANCE_ERROR_CODES.SIGNATURE_INVALID, reason: 'Classical Ed25519 signature verification failed.', pqVerified: false };
  }

  // Open Protocol v2.0 mandates hybrid PQ cosignature.
  if (!card.pqCosignature) {
    return {
      valid: false,
      code: PROVENANCE_ERROR_CODES.PQ_DOWNGRADE_REJECTED,
      reason: 'ModelProvenanceCard v2 requires hybrid ML-DSA-65 PQ cosignature; classical-only card rejected.',
      pqVerified: false,
    };
  }
  if (
    card.pqCosignature.domainPrefix !== PQ_MODEL_PROVENANCE_V2_DOMAIN_PREFIX ||
    card.pqCosignature.classicalPayloadDigest !== recomputedDigest
  ) {
    return {
      valid: false,
      code: PROVENANCE_ERROR_CODES.PQ_DIGEST_BINDING_MISMATCH,
      reason: 'PQ cosignature domain prefix or classicalPayloadDigest mismatch.',
      pqVerified: false,
    };
  }
  if (
    card.pqCosignature.algorithm !== 'ML-DSA-65' ||
    card.pqCosignature.nistFips !== 'FIPS-204' ||
    typeof card.pqCosignature.publicKeyBase64Url !== 'string' ||
    typeof card.pqCosignature.signatureBase64Url !== 'string'
  ) {
    return { valid: false, code: PROVENANCE_ERROR_CODES.PQ_COSIGNATURE_INVALID, reason: 'Invalid ML-DSA-65 cosignature metadata.', pqVerified: false };
  }
  const pqPubBytes = Buffer.from(card.pqCosignature.publicKeyBase64Url, 'base64url');
  if (options.trustedPqKeyHashes?.length) {
    const pqHash = sha256Hex(pqPubBytes);
    if (!options.trustedPqKeyHashes.some((h) => h.trim().toLowerCase() === pqHash)) {
      return {
        valid: false,
        code: PROVENANCE_ERROR_CODES.UNTRUSTED_PQ_SIGNER,
        reason: 'PQ public key fingerprint is not in trustedPqKeyHashes.',
        pqVerified: false,
      };
    }
  }
  if (!options.pqProvider || options.pqProvider.algorithm !== 'ML-DSA-65' || options.pqProvider.nistFips !== 'FIPS-204') {
    return {
      valid: false,
      code: PROVENANCE_ERROR_CODES.PQ_COSIGNATURE_INVALID,
      reason: 'PQ signature provider is required to verify Open Protocol v2.0 ModelProvenanceCard.',
      pqVerified: false,
    };
  }
  let pqOk = false;
  try {
    pqOk = await options.pqProvider.verify(
      messageBytes,
      Buffer.from(card.pqCosignature.signatureBase64Url, 'base64url'),
      pqPubBytes,
    );
  } catch {
    pqOk = false;
  }
  if (!pqOk) {
    return {
      valid: false,
      code: PROVENANCE_ERROR_CODES.PQ_COSIGNATURE_INVALID,
      reason: 'Hybrid PQ cosignature verification failed.',
      pqVerified: false,
      pqAlgorithm: card.pqCosignature.algorithm,
    };
  }

  return { valid: true, pqVerified: true, pqAlgorithm: card.pqCosignature.algorithm };
}

/** Durable local store for signed draft & published Model Provenance Cards. */
export class ModelProvenanceStore {
  private readonly cards = new Map<string, LocalModelProvenanceCard>();
  private loadError: ModelProvenanceError | undefined;
  private loadedBytes?: string;
  private cacheVersion = 0;

  constructor(private readonly filePath?: string) {
    this.load();
  }

  getCacheVersion(): number {
    return this.cacheVersion;
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      this.loadedBytes = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(this.loadedBytes) as { cards?: LocalModelProvenanceCard[]; cacheVersion?: number };
      if (parsed.cacheVersion !== undefined && (!Number.isSafeInteger(parsed.cacheVersion) || parsed.cacheVersion < 0)) {
        throw new Error('Invalid card store revision');
      }
      this.cacheVersion = parsed.cacheVersion ?? 0;
      if (!Array.isArray(parsed?.cards)) throw new Error('Invalid card store');
      for (const card of parsed.cards) {
        validateSummary(card?.summary);
        if (card.summaryDigest !== computeModelProvenanceSummaryDigest(card.summary) ||
            !['draft', 'published', 'withdrawn'].includes(card.publicationStatus)) throw new Error('Invalid stored card');
        if (this.cards.has(card.summary.cardId)) throw new Error('Duplicate card ID');
        this.cards.set(card.summary.cardId, card);
      }
    } catch {
      this.cards.clear();
      this.loadError = new ModelProvenanceError(PROVENANCE_ERROR_CODES.STORE_UNAVAILABLE, 'Provenance card store is unreadable. Restore or repair the existing store before continuing.');
    }
  }

  private assertAvailable(): void {
    if (this.loadError) throw this.loadError;
  }

  private persist(cards: Map<string, LocalModelProvenanceCard>): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    const bytes = JSON.stringify({ cards: [...cards.values()], cacheVersion: this.cacheVersion + 1 }, null, 2);
    // Never break a writer's lock automatically. After an interrupted write,
    // stop all writers and inspect the store before removing an abandoned lock.
    const lock = this.filePath + '.lock';
    let acquired = false;
    try {
      writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
      acquired = true;
      const current = existsSync(this.filePath) ? readFileSync(this.filePath, 'utf8') : undefined;
      if (current !== this.loadedBytes) throw new Error('Store changed');
      writeFileSync(tmp, bytes, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      renameSync(tmp, this.filePath);
      this.loadedBytes = bytes;
    } catch {
      throw new ModelProvenanceError(PROVENANCE_ERROR_CODES.STORE_UNAVAILABLE,
        'Store busy, changed or unavailable. Reopen with the latest records before retrying.');
    } finally {
      if (acquired) rmSync(lock, { force: true });
      rmSync(tmp, { force: true });
    }
  }

  save(card: LocalModelProvenanceCard): LocalModelProvenanceCard {
    this.assertAvailable();
    validateSummary(card.summary);
    const prior = this.cards.get(card.summary.cardId);
    // Allowed transitions for the exact signed card: draft -> published, or published -> withdrawn.
    const sameSignedHistory = prior &&
      prior.summaryDigest === card.summaryDigest &&
      prior.signingReceiptDigest === card.signingReceiptDigest &&
      prior.signatureBase64Url === card.signatureBase64Url &&
      prior.pqCosignature?.signatureBase64Url === card.pqCosignature?.signatureBase64Url;
    const validTransition = !prior || (
      sameSignedHistory && (
        (prior.publicationStatus === 'draft' && card.publicationStatus === 'published') ||
        (prior.publicationStatus === 'published' && card.publicationStatus === 'withdrawn')
      )
    );
    if (!validTransition) {
      throw new ModelProvenanceError(PROVENANCE_ERROR_CODES.CARD_CONFLICT, 'A signed card with this ID already exists.');
    }
    if (computeModelProvenanceSummaryDigest(card.summary) !== card.summaryDigest) invalidSummary('Card digest mismatch.');
    const snapshot = new Map(this.cards);
    const stored = structuredClone(card);
    snapshot.set(card.summary.cardId, stored);
    this.persist(snapshot);
    this.cards.set(card.summary.cardId, stored);
    this.cacheVersion += 1;
    return structuredClone(stored);
  }

  get(cardId: string): LocalModelProvenanceCard | null {
    this.assertAvailable();
    const found = this.cards.get(cardId.trim());
    return found ? structuredClone(found) : null;
  }

  list(query: { publicationStatus?: ProvenancePublicationStatus; page?: number; pageSize?: number } = {}): {
    data: LocalModelProvenanceCard[];
    total: number;
    page: number;
    page_size: number;
  } {
    this.assertAvailable();
    const page = Number.isFinite(query.page) ? Math.max(1, Math.floor(query.page!)) : 1;
    const pageSize = Number.isFinite(query.pageSize) ? Math.max(1, Math.min(100, Math.floor(query.pageSize!))) : 20;
    const items = [...this.cards.values()]
      .filter((c) => !query.publicationStatus || c.publicationStatus === query.publicationStatus)
      .sort((a, b) => b.summary.issuedAt.localeCompare(a.summary.issuedAt) || a.summary.cardId.localeCompare(b.summary.cardId));
    const start = (page - 1) * pageSize;
    return {
      data: items.slice(start, start + pageSize).map((c) => structuredClone(c)),
      total: items.length,
      page,
      page_size: pageSize,
    };
  }
}
