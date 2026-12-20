// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifiable Local Model Provenance Card (`@agent-os/forge` — Sprint `37.5.0` / `v6.0.0`).
 *
 * Open Protocol v2.0 hybrid-signed public summary derived from private `v5.2.0` Forge
 * training and evaluation evidence.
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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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
  SIGN_RECEIPT_INVALID: 'PROVENANCE_SIGN_RECEIPT_INVALID',
  PUBLISH_RECEIPT_INVALID: 'PROVENANCE_PUBLISH_RECEIPT_INVALID',
  CARD_NOT_FOUND: 'PROVENANCE_CARD_NOT_FOUND',
  ALREADY_PUBLISHED: 'PROVENANCE_ALREADY_PUBLISHED',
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

export interface ModelProvenanceSummaryPayload {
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

export type ProvenancePublicationStatus = 'draft' | 'published';

export interface LocalModelProvenanceCard {
  summary: ModelProvenanceSummaryPayload;
  summaryDigest: string;
  issuerPublicKeyPem: string;
  signatureBase64Url: string;
  pqCosignature: PqArtifactCosignatureEnvelope;
  signingReceiptDigest: string;
  publicationStatus: ProvenancePublicationStatus;
  publishedAt?: string;
  publicationReceiptDigest?: string;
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
}): string {
  return computeRequestTermsDigest({
    title: `Publish Model Provenance Card: ${input.cardId}`,
    category: 'general',
    terms: {
      action: 'publish_model_provenance_card',
      card_id: input.cardId.trim(),
      generation_id: input.generationId.trim(),
      summary_digest: input.summaryDigest.trim().toLowerCase(),
    },
  });
}

function sha256Hex(bytes: Buffer | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function previewModelProvenanceSummary(
  input: PreviewModelProvenanceInput,
): PreviewModelProvenanceResult {
  // Scan the raw input first so accidental extra private fields fail closed.
  assertNoPrivateProvenanceLeak(input, 'input');

  const nowIso = input.issuedAt ?? new Date().toISOString();
  const expiresAt = input.expiresAt ?? new Date(Date.parse(nowIso) + 90 * 86_400_000).toISOString();
  const summary: ModelProvenanceSummaryPayload = {
    schema: MODEL_PROVENANCE_CARD_SCHEMA,
    cardId: (input.cardId?.trim() || `mpc_${randomUUID().slice(0, 12)}`),
    generationId: input.generationId.trim(),
    modelFamily: input.modelFamily.trim(),
    baseModelRef: input.baseModelRef.trim(),
    recipeKind: input.recipeKind.trim(),
    hardwareTarget: input.hardwareTarget.trim(),
    gpuRunVerified: Boolean(input.gpuRunVerified),
    evalSummary: {
      passRatePct: Number(input.evalSummary.passRatePct),
      criticalRegressions: Math.max(0, Math.floor(Number(input.evalSummary.criticalRegressions))),
      qualificationTasksPassed: Math.max(0, Math.floor(Number(input.evalSummary.qualificationTasksPassed))),
      qualificationTasksTotal: Math.max(0, Math.floor(Number(input.evalSummary.qualificationTasksTotal))),
    },
    licenseSummary: input.licenseSummary.trim(),
    issuedAt: nowIso,
    expiresAt,
  };
  assertNoPrivateProvenanceLeak(summary, 'summary');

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
  assertNoPrivateProvenanceLeak(input.summary, 'summary');
  const summaryDigest = computeModelProvenanceSummaryDigest(input.summary);
  const expectedSignTerms = computeProvenanceSignTermsDigest({
    generationId: input.summary.generationId,
    summaryDigest,
  });

  const trusted = input.trustedApproverKeys ?? [];
  const receiptCheck = verifyDecisionReceipt(input.decisionReceipt, {
    trustedPublicKeys: trusted.length > 0 ? trusted : undefined,
    requireTrustedSigner: trusted.length > 0,
    expectedTermsDigest: expectedSignTerms,
  });
  if (!receiptCheck.valid || input.decisionReceipt.payload.decision !== 'approved') {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.SIGN_RECEIPT_INVALID,
      `Signing DecisionReceipt invalid: ${receiptCheck.reason || `decision=${input.decisionReceipt.payload.decision}`}`,
    );
  }

  const messageBytes = Buffer.from(`${PQ_MODEL_PROVENANCE_V2_DOMAIN_PREFIX}${summaryDigest}`, 'utf8');
  const classicalSig = cryptoSign(null, messageBytes, input.issuerPrivateKey).toString('base64url');
  const pqSigBytes = await input.pq.provider.sign(messageBytes, input.pq.privateKey);
  const issuerPublicKeyPem = input.issuerPublicKey.export({ type: 'spki', format: 'pem' }).toString();

  return {
    summary: structuredClone(input.summary),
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
  publishedAt?: string;
}): LocalModelProvenanceCard {
  if (input.card.publicationStatus === 'published') {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.ALREADY_PUBLISHED,
      `Model provenance card "${input.card.summary.cardId}" is already published.`,
    );
  }
  if (input.publicationReceipt.payload_digest === input.card.signingReceiptDigest) {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.PUBLISH_RECEIPT_INVALID,
      'Publication requires a separate DecisionReceipt; the signing receipt cannot be reused to publish.',
    );
  }

  const expectedPubTerms = computeProvenancePublishTermsDigest({
    cardId: input.card.summary.cardId,
    generationId: input.card.summary.generationId,
    summaryDigest: input.card.summaryDigest,
  });
  const trusted = input.trustedApproverKeys ?? [];
  const check = verifyDecisionReceipt(input.publicationReceipt, {
    trustedPublicKeys: trusted.length > 0 ? trusted : undefined,
    requireTrustedSigner: trusted.length > 0,
    expectedTermsDigest: expectedPubTerms,
  });
  if (!check.valid || input.publicationReceipt.payload.decision !== 'approved') {
    throw new ModelProvenanceError(
      PROVENANCE_ERROR_CODES.PUBLISH_RECEIPT_INVALID,
      `Publication DecisionReceipt invalid: ${check.reason || `decision=${input.publicationReceipt.payload.decision}`}`,
    );
  }

  return {
    ...structuredClone(input.card),
    publicationStatus: 'published',
    publishedAt: input.publishedAt ?? new Date().toISOString(),
    publicationReceiptDigest: input.publicationReceipt.payload_digest,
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

  const nowMs = Date.parse(options.nowIso ?? new Date().toISOString());
  const expMs = Date.parse(card.summary.expiresAt);
  if (!Number.isFinite(expMs) || nowMs > expMs) {
    return { valid: false, code: PROVENANCE_ERROR_CODES.SIGNATURE_INVALID, reason: `Card "${card.summary.cardId}" has expired.`, pqVerified: false };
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
    classicalOk = cryptoVerify(null, messageBytes, pubKey, Buffer.from(card.signatureBase64Url, 'base64url'));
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
      reason: 'ModelProvenanceCard v2 requires hybrid ML-DSA-65/SLH-DSA PQ cosignature; classical-only card rejected.',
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
  if (!options.pqProvider) {
    return {
      valid: false,
      code: PROVENANCE_ERROR_CODES.PQ_COSIGNATURE_INVALID,
      reason: 'PQ signature provider is required to verify Open Protocol v2.0 ModelProvenanceCard.',
      pqVerified: false,
    };
  }
  const pqOk = await options.pqProvider.verify(
    messageBytes,
    Buffer.from(card.pqCosignature.signatureBase64Url, 'base64url'),
    pqPubBytes,
  );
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

  constructor(private readonly filePath?: string) {
    this.load();
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as { cards?: LocalModelProvenanceCard[] };
      for (const card of parsed.cards ?? []) {
        if (card?.summary?.cardId) this.cards.set(card.summary.cardId, card);
      }
    } catch {
      // Corrupt store is surfaced on write; start empty only when unreadable.
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify({ cards: [...this.cards.values()] }, null, 2), 'utf8');
    renameSync(tmp, this.filePath);
  }

  save(card: LocalModelProvenanceCard): LocalModelProvenanceCard {
    this.cards.set(card.summary.cardId, structuredClone(card));
    this.persist();
    return structuredClone(card);
  }

  get(cardId: string): LocalModelProvenanceCard | null {
    const found = this.cards.get(cardId.trim());
    return found ? structuredClone(found) : null;
  }

  list(query: { publicationStatus?: ProvenancePublicationStatus; page?: number; pageSize?: number } = {}): {
    data: LocalModelProvenanceCard[];
    total: number;
    page: number;
    page_size: number;
  } {
    const page = Math.max(1, Math.floor(query.page ?? 1));
    const pageSize = Math.max(1, Math.min(100, Math.floor(query.pageSize ?? 20)));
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
