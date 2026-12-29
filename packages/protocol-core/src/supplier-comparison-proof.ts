// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 / Sprint 55.0.1 — Non-Code Business Proof (Three-Supplier Comparison),
 * Claim-Level Partial Invalidation, Redacted Cross-Org Delivery Record Export &
 * Reusable Public Job Template (`docs/roadmap-v7.1-to-v8.0.md` Section 4.2).
 *
 * Non-negotiable invariants:
 * 1. Zero repository, zero wallet, zero paid service, and zero training consent required.
 * 2. Exact source SHA-256 verification: caller-supplied digests are NEVER trusted blindly;
 *    digests are recomputed from raw supplier document text (and mismatched caller digests fail closed).
 * 3. Secret hygiene: raw credentials/private keys in supplier documents or public templates are refused.
 * 4. Exact partial invalidation: modifying one supplier source invalidates ONLY claims linked
 *    to that supplier (`status: 're_review_required'`), preserving unrelated verified claims
 *    (`status: 'preserved_verified'`), and blocks Delivery Record export (`409 STALE_SOURCE_REVIEW_REQUIRED`)
 *    until an independent reviewer (`403 SELF_REVIEW_FORBIDDEN`) acknowledges every affected claim.
 * 5. Withheld-source visibility: exporting a recipient-redacted Delivery Record omitting a required
 *    supplier check delegates to `createRedactedDeliveryExport()` so offline TS & Python verifiers
 *    always report `coverage: 'incomplete_omissions'` (`DELIVERY_EVIDENCE_WITHHELD`).
 * 6. Public Job Template isolation: private supplier documents are never embedded in public templates,
 *    and commercial ordering stays strictly inside existing Services and Marketplace flows.
 */

import { createHash } from 'node:crypto';
import {
  buildDeliveryRecord,
  type DeliveryActorIdentity,
  type DeliveryCheckEntry,
  type ProjectDeliveryRecord,
} from './delivery-record.js';
import {
  canonicalDeliveryJson,
  createRedactedDeliveryExport,
  signDeliveryRecordEnvelope,
  type DeliveryEnvelopeSigningIdentity,
  type SignedDeliveryRecordEnvelope,
} from './delivery-record-verifier.js';
import {
  JOB_DEFINITION_SCHEMA_VERSION,
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
  SUPPLIER_QUOTE_VERIFIER_VERSION,
  type JobDefinitionCheckSpec,
  type JobTrialFieldSchema,
} from './job-trials.js';

export const SUPPLIER_COMPARISON_SCHEMA_VERSION = 'agent-os/three-supplier-comparison/v1' as const;
export const PUBLIC_JOB_TEMPLATE_SCHEMA_VERSION = 'agent-os/public-job-template/v1' as const;

const SECRET_DOCUMENT_PATTERNS: readonly RegExp[] = [
  /(?:^|[^a-z\d])(?:github_pat_|gh[pousr]_|sk-(?:ant-)?|xox[baprs]-|AIza|AKIA)[a-z\d_-]{12,}/i,
  /(?:password|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
];

export type SupplierComparisonErrorCode =
  | 'THREE_SUPPLIERS_REQUIRED'
  | 'DUPLICATE_SUPPLIER_ID'
  | 'UNAPPROVED_SOURCE_REFUSED'
  | 'INVALID_SUPPLIER_SOURCE'
  | 'SOURCE_DIGEST_MISMATCH'
  | 'SECRET_IN_SOURCE_DOCUMENT_BLOCKED'
  | 'UNKNOWN_SUPPLIER_ID'
  | 'SOURCE_UNCHANGED'
  | 'SELF_REVIEW_FORBIDDEN'
  | 'INCOMPLETE_PARTIAL_REVIEW'
  | 'REVISION_MISMATCH'
  | 'STALE_SOURCE_REVIEW_REQUIRED'
  | 'INDEPENDENT_REVIEW_REQUIRED'
  | 'PRIVATE_DATA_IN_PUBLIC_TEMPLATE_BLOCKED';

export class SupplierComparisonError extends Error {
  readonly code: SupplierComparisonErrorCode;
  readonly httpStatus: number;

  constructor(code: SupplierComparisonErrorCode, message: string, httpStatus = 400) {
    super(`${code}: ${message}`);
    this.name = 'SupplierComparisonError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface ApprovedSupplierSourceInput {
  supplierId: string;
  supplierName: string;
  documentFilename: string;
  documentRevision: string;
  approved: boolean;
  approvedBy: string;
  unitPriceUsd: number;
  quantity: number;
  shippingUsd: number;
  leadTimeDays: number;
  warrantyMonths: number;
  rawDocumentText: string;
  /** Optional caller-claimed SHA-256; always recomputed and verified against `rawDocumentText`. */
  claimedSourceSha256?: string;
}

export interface VerifiedSupplierSource {
  supplierId: string;
  supplierName: string;
  documentFilename: string;
  documentRevision: string;
  approved: true;
  approvedBy: string;
  unitPriceUsd: number;
  quantity: number;
  shippingUsd: number;
  landedTotalUsd: number;
  leadTimeDays: number;
  warrantyMonths: number;
  sourceSha256: string;
  rawByteLength: number;
}

export type SupplierClaimStatus = 'pending' | 'verified' | 'preserved_verified' | 're_review_required';

export interface SourceLinkedSupplierClaim {
  claimId: string;
  summary: string;
  linkedSourceIds: string[];
  linkedSourceDigests: Record<string, string>;
  status: SupplierClaimStatus;
  invalidatedBySourceIds: string[];
  verifiedAtRevision: number;
}

export interface ThreeSupplierComparisonState {
  schemaVersion: typeof SUPPLIER_COMPARISON_SCHEMA_VERSION;
  comparisonId: string;
  projectId: string;
  taskId: string;
  operationId: string;
  ownerId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  requirements: {
    repositoryRequired: false;
    walletRequired: false;
    paidServiceRequired: false;
    trainingConsentRequired: false;
  };
  sources: VerifiedSupplierSource[];
  claims: SourceLinkedSupplierClaim[];
  lowestLandedSupplierId: string;
  fastestDeliverySupplierId: string;
  deliverableMarkdown: string;
  deliverableSha256: string;
  inputDigest: string;
  worker: DeliveryActorIdentity;
  reviewer: DeliveryActorIdentity | null;
  reviewStatus: 'pending_initial_review' | 'reviewed' | 'partial_re_review_required';
  reviewedAt: string | null;
  reviewedRevision: number | null;
}

export interface CreateThreeSupplierComparisonInput {
  comparisonId?: string;
  projectId: string;
  taskId: string;
  operationId?: string;
  ownerId: string;
  worker: DeliveryActorIdentity;
  sources: readonly ApprovedSupplierSourceInput[];
  now?: string;
}

export interface ReviewSupplierComparisonInput {
  reviewer: DeliveryActorIdentity;
  expectedRevision: number;
  expectedDeliverableSha256: string;
  acknowledgedClaimIds: readonly string[];
  now?: string;
}

export interface PublicJobTemplateExport {
  schemaVersion: typeof PUBLIC_JOB_TEMPLATE_SCHEMA_VERSION;
  jobDefinitionSchemaVersion: typeof JOB_DEFINITION_SCHEMA_VERSION;
  jobDefinitionId: typeof SUPPLIER_QUOTE_COMPARISON_JOB_ID;
  verifierVersion: typeof SUPPLIER_QUOTE_VERIFIER_VERSION;
  templateId: string;
  revision: string;
  title: string;
  description: string;
  inputSchema: JobTrialFieldSchema[];
  acceptanceChecks: JobDefinitionCheckSpec[];
  publicSampleInputs: Array<{
    supplierId: string;
    supplierName: string;
    documentFilename: string;
    unitPriceUsd: number;
    quantity: number;
    shippingUsd: number;
    leadTimeDays: number;
    warrantyMonths: number;
    documentRevision: string;
    approved: false;
    rawDocumentText: string;
    sampleExcerpt: string;
  }>;
  expectedCostRange: {
    localZeroUsdSupported: true;
    localCostUsd: 0;
    estimatedMeteredUsdMin: number;
    estimatedMeteredUsdMax: number;
    note: string;
  };
  boundaries: {
    requiresRepo: false;
    requiresWallet: false;
    requiresPaidService: false;
    requiresTrainingConsent: false;
    privateWorkKeptPrivate: true;
    commercialOrderingIsolatedToServicesAndMarketplace: true;
    freeEvaluationWithOwnModel: true;
  };
  templateSha256: string;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function assertNoSecretsInText(text: string, label: string): void {
  for (const pat of SECRET_DOCUMENT_PATTERNS) {
    if (pat.test(text.normalize('NFKC'))) {
      throw new SupplierComparisonError(
        'SECRET_IN_SOURCE_DOCUMENT_BLOCKED',
        `${label} contains a sensitive secret/key pattern and cannot be ingested or exported.`,
        400,
      );
    }
  }
}

// The caller must authenticate the actors. Client JSON is never a review grant.
// Issue immutable, single-lineage snapshots and retire them on each transition.
const activeStates = new WeakSet<ThreeSupplierComparisonState>();

function issue(state: ThreeSupplierComparisonState, prior?: ThreeSupplierComparisonState) {
  function freeze(value: unknown): void {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
  }
  freeze(state);
  if (prior && !activeStates.delete(prior)) stale();
  activeStates.add(state);
  return state;
}

function stale(): never {
  throw new SupplierComparisonError('STALE_SOURCE_REVIEW_REQUIRED', 'Use the current server-issued comparison and complete its review.', 409);
}

function rejectSource(): never {
  throw new SupplierComparisonError('INVALID_SUPPLIER_SOURCE', 'Use a valid approved quote with matching supplier, revision, price, quantity, freight, delivery and warranty.', 400);
}

function normalized(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function metadata(...values: string[]) {
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim() || value.length > 256 ||
        /[\p{Cc}\p{Cf}<>]/u.test(value)) rejectSource();
    assertNoSecretsInText(value, 'Comparison metadata');
  }
}

function distinct(sources: VerifiedSupplierSource[]) {
  for (const key of ['supplierId','supplierName','documentFilename','sourceSha256'] as const) {
    if (new Set(sources.map(s => normalized(s[key]))).size !== sources.length) {
      throw new SupplierComparisonError('DUPLICATE_SUPPLIER_ID', 'Use three distinct suppliers and source documents.', 400);
    }
  }
  if (new Set(sources.map(s => s.quantity)).size !== 1) rejectSource();
}

function cents(amount: number) {
  const n = Math.round(amount * 100);
  if (!Number.isSafeInteger(n) || n / 100 !== amount || amount < 0) rejectSource();
  return n;
}

// Only this bounded text format is machine checked. Never attest unrelated
// uploaded bytes merely because their digest matches a caller-provided hash.
function verifyQuote(raw: ApprovedSupplierSourceInput) {
  const total = cents(raw.unitPriceUsd) * raw.quantity + cents(raw.shippingUsd);
  if (!Number.isSafeInteger(total) || total > 1e14) rejectSource();
  const prefix = raw.supplierName + ' Quote ' + raw.documentRevision + ': ';
  const text = raw.rawDocumentText.trim();
  if (!text.startsWith(prefix)) rejectSource();
  const fields = /^(\d+) units @ \$(\d+(?:\.\d{1,2})?) \+ \$(\d+(?:\.\d{1,2})?) (?:freight|shipping)(?: = \$(\d+(?:\.\d{1,2})?))?, (\d+) days, (\d+)m warranty\.$/.exec(text.slice(prefix.length));
  if (!fields || Number(fields[1]) !== raw.quantity || Number(fields[2]) !== raw.unitPriceUsd ||
      Number(fields[3]) !== raw.shippingUsd || (fields[4] !== undefined && cents(Number(fields[4])) !== total) ||
      Number(fields[5]) !== raw.leadTimeDays || Number(fields[6]) !== raw.warrantyMonths) rejectSource();
  return total / 100;
}

function validateActor(actor: DeliveryActorIdentity, label: string): DeliveryActorIdentity {
  if (
    !actor ||
    typeof actor !== 'object' ||
    !String(actor.account_id ?? '').trim() ||
    !String(actor.agent_id ?? '').trim() ||
    !String(actor.model_id ?? '').trim() ||
    !String(actor.display_name ?? '').trim()
  ) {
    throw new SupplierComparisonError('INVALID_SUPPLIER_SOURCE', `${label} identity requires account_id, agent_id, model_id, and display_name.`, 400);
  }
  metadata(actor.account_id, actor.agent_id, actor.model_id, actor.display_name);
  if (actor.runtime_profile !== undefined) metadata(actor.runtime_profile);
  return {
    account_id: String(actor.account_id).trim(),
    agent_id: String(actor.agent_id).trim(),
    model_id: String(actor.model_id).trim(),
    display_name: String(actor.display_name).trim(),
    ...(actor.runtime_profile ? { runtime_profile: String(actor.runtime_profile).trim() } : {}),
  };
}

function verifySingleSupplierSource(raw: ApprovedSupplierSourceInput): VerifiedSupplierSource {
  if (!raw || typeof raw !== 'object') {
    throw new SupplierComparisonError('INVALID_SUPPLIER_SOURCE', 'Supplier source must be an object.', 400);
  }
  metadata(raw.supplierId, raw.supplierName, raw.documentFilename, raw.documentRevision);
  if (typeof raw.rawDocumentText !== 'string' || raw.rawDocumentText.length > 65536 ||
      !/^[\p{L}\p{N} .,'&()\-]+$/u.test(raw.supplierName) ||
      !/^[a-z\d][a-z\d ._-]{0,127}$/i.test(raw.documentFilename) || raw.documentFilename.includes('..') ||
      !/^[a-z\d][a-z\d._-]{0,63}$/i.test(raw.documentRevision)) rejectSource();
  const supplierId = String(raw.supplierId ?? '').trim();
  const supplierName = String(raw.supplierName ?? '').trim();
  const documentFilename = String(raw.documentFilename ?? '').trim();
  const documentRevision = String(raw.documentRevision ?? '').trim();
  const approvedBy = String(raw.approvedBy ?? '').trim();
  const rawDocumentText = String(raw.rawDocumentText ?? '');

  if (!supplierId || !/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(supplierId)) {
    throw new SupplierComparisonError('INVALID_SUPPLIER_SOURCE', 'Invalid supplier ID.', 400);
  }
  if (!supplierName || !documentFilename || !documentRevision || !rawDocumentText.trim()) {
    throw new SupplierComparisonError('INVALID_SUPPLIER_SOURCE', `Supplier "${supplierId}" requires non-empty name, filename, revision, and rawDocumentText.`, 400);
  }
  if (raw.approved !== true || !approvedBy) {
    throw new SupplierComparisonError(
      'UNAPPROVED_SOURCE_REFUSED',
      `Supplier "${supplierId}" is not explicitly approved by an operator.`,
      403,
    );
  }
  if (
    !Number.isFinite(raw.unitPriceUsd) ||
    raw.unitPriceUsd < 0 ||
    !Number.isSafeInteger(raw.quantity) ||
    raw.quantity <= 0 ||
    !Number.isFinite(raw.shippingUsd) ||
    raw.shippingUsd < 0 ||
    !Number.isSafeInteger(raw.leadTimeDays) ||
    raw.leadTimeDays <= 0 ||
    !Number.isSafeInteger(raw.warrantyMonths) ||
    raw.warrantyMonths < 0
  ) {
    throw new SupplierComparisonError(
      'INVALID_SUPPLIER_SOURCE',
      `Supplier "${supplierId}" has invalid numeric pricing, quantity, lead time, or warranty values.`,
      400,
    );
  }

  assertNoSecretsInText(rawDocumentText, `Supplier source "${supplierId}"`);

  metadata(raw.approvedBy);
  const computedDigest = sha256Hex(rawDocumentText);
  if (raw.claimedSourceSha256 !== undefined) {
    const claimed = String(raw.claimedSourceSha256).trim().toLowerCase();
    if (claimed !== computedDigest) {
      throw new SupplierComparisonError(
        'SOURCE_DIGEST_MISMATCH',
        'Supplier document digest mismatch.',
        400,
      );
    }
  }

  return {
    supplierId,
    supplierName,
    documentFilename,
    documentRevision,
    approved: true,
    approvedBy,
    unitPriceUsd: raw.unitPriceUsd,
    quantity: raw.quantity,
    shippingUsd: raw.shippingUsd,
    landedTotalUsd: verifyQuote(raw),
    leadTimeDays: raw.leadTimeDays,
    warrantyMonths: raw.warrantyMonths,
    sourceSha256: computedDigest,
    rawByteLength: Buffer.byteLength(rawDocumentText, 'utf8'),
  };
}

function buildClaimsAndDeliverable(
  sources: readonly VerifiedSupplierSource[],
  revision: number,
  priorClaims?: readonly SourceLinkedSupplierClaim[],
  changedSourceId?: string,
): {
  claims: SourceLinkedSupplierClaim[];
  lowestLandedSupplierId: string;
  fastestDeliverySupplierId: string;
  deliverableMarkdown: string;
  deliverableSha256: string;
  inputDigest: string;
} {
  const byId = new Map(sources.map((s) => [s.supplierId, s]));
  const sortedByLanded = [...sources].sort(
    (a, b) =>
      a.landedTotalUsd - b.landedTotalUsd ||
      a.leadTimeDays - b.leadTimeDays ||
      (a.supplierId < b.supplierId ? -1 : a.supplierId > b.supplierId ? 1 : 0),
  );
  const sortedBySpeed = [...sources].sort(
    (a, b) =>
      a.leadTimeDays - b.leadTimeDays ||
      a.landedTotalUsd - b.landedTotalUsd ||
      (a.supplierId < b.supplierId ? -1 : a.supplierId > b.supplierId ? 1 : 0),
  );

  const lowest = sortedByLanded[0]!;
  const fastest = sortedBySpeed[0]!;
  const allIds = sources.map((s) => s.supplierId);
  const allDigests: Record<string, string> = {};
  for (const s of sources) allDigests[s.supplierId] = s.sourceSha256;

  const priorById = new Map((priorClaims ?? []).map((c) => [c.claimId, c]));

  const makeClaim = (claimId: string, summary: string, linkedIds: string[]): SourceLinkedSupplierClaim => {
    const linkedSourceDigests: Record<string, string> = {};
    for (const id of linkedIds) {
      const src = byId.get(id);
      if (src) linkedSourceDigests[id] = src.sourceSha256;
    }

    if (changedSourceId && priorById.has(claimId)) {
      const prev = priorById.get(claimId)!;
      const impacted = linkedIds.includes(changedSourceId);
      if (!impacted && prev.status !== 're_review_required') {
        return {
          ...structuredClone(prev),
          status: 'preserved_verified',
          invalidatedBySourceIds: [],
        };
      }
      if (!impacted) return structuredClone(prev);
      return {
        claimId,
        summary,
        linkedSourceIds: [...linkedIds],
        linkedSourceDigests,
        status: 're_review_required',
        invalidatedBySourceIds: [...new Set([...prev.invalidatedBySourceIds, changedSourceId])],
        verifiedAtRevision: prev.verifiedAtRevision,
      };
    }

    return {
      claimId,
      summary,
      linkedSourceIds: [...linkedIds],
      linkedSourceDigests,
      status: 'pending',
      invalidatedBySourceIds: [],
      verifiedAtRevision: 0,
    };
  };

  const claims: SourceLinkedSupplierClaim[] = [
    ...sources.map((s) =>
      makeClaim(
        `claim-${s.supplierId}-terms`,
        `${s.supplierName} (${s.documentRevision}): $${s.landedTotalUsd.toFixed(2)} landed (${s.quantity} x $${s.unitPriceUsd.toFixed(2)} + $${s.shippingUsd.toFixed(2)} shipping), ${s.leadTimeDays}d lead time, ${s.warrantyMonths}mo warranty.`,
        [s.supplierId],
      ),
    ),
    makeClaim(
      'claim-lowest-landed-cost',
      `Lowest total landed cost: ${lowest.supplierName} (${lowest.supplierId}) at $${lowest.landedTotalUsd.toFixed(2)} across all 3 approved quotes.`,
      allIds,
    ),
    makeClaim(
      'claim-fastest-delivery',
      `Fastest delivery lead time: ${fastest.supplierName} (${fastest.supplierId}) at ${fastest.leadTimeDays} days across all 3 approved quotes.`,
      allIds,
    ),
  ];

  const lines: string[] = [
    `# Three-Supplier Comparison (Revision ${revision})`,
    '',
    'Requirements: Zero repository, zero wallet, zero paid service, zero training consent.',
    '',
    '## Approved Sources',
    ...sources.map(
      (s) =>
        `- ${s.supplierId} (${s.supplierName}, ${s.documentFilename} @ ${s.documentRevision}): sha256=${s.sourceSha256}`,
    ),
    '',
    '## Source-Linked Conclusions',
    ...claims.map(
      (c) => `- [${c.claimId}] ${c.summary} [sources: ${c.linkedSourceIds.join(', ')}]`,
    ),
  ];
  const deliverableMarkdown = lines.join('\n') + '\n';
  const deliverableSha256 = sha256Hex(deliverableMarkdown);
  const inputDigest = sha256Hex(canonicalDeliveryJson(sources));

  return {
    claims,
    lowestLandedSupplierId: lowest.supplierId,
    fastestDeliverySupplierId: fastest.supplierId,
    deliverableMarkdown,
    deliverableSha256,
    inputDigest,
  };
}

/**
 * Evaluates three approved local/uploaded supplier quote documents into a deterministic,
 * source-linked comparison ready for independent human review.
 */
export function evaluateThreeSupplierComparison(
  input: CreateThreeSupplierComparisonInput,
): ThreeSupplierComparisonState {
  if (!Array.isArray(input.sources) || input.sources.length !== 3) {
    throw new SupplierComparisonError(
      'THREE_SUPPLIERS_REQUIRED',
      `Three-supplier comparison requires exactly 3 approved supplier documents (received ${Array.isArray(input.sources) ? input.sources.length : 0}).`,
      400,
    );
  }
  const projectId = String(input.projectId ?? '').trim();
  const taskId = String(input.taskId ?? '').trim();
  const ownerId = String(input.ownerId ?? '').trim();
  if (!projectId || !taskId || !ownerId) {
    throw new SupplierComparisonError('INVALID_SUPPLIER_SOURCE', 'projectId, taskId, and ownerId are required.', 400);
  }
  const worker = validateActor(input.worker, 'worker');
  const verifiedSources = input.sources.map((src) => verifySingleSupplierSource(structuredClone(src)));
  metadata(input.projectId, input.taskId, input.ownerId);
  for (const opt of [input.comparisonId, input.operationId]) if (opt !== undefined) metadata(opt);
  distinct(verifiedSources);
  if (verifiedSources.some(src => src.approvedBy !== ownerId)) rejectSource();

  const now = input.now ?? new Date().toISOString();
  const computed = buildClaimsAndDeliverable(verifiedSources, 1);

  return issue({
    schemaVersion: SUPPLIER_COMPARISON_SCHEMA_VERSION,
    comparisonId: input.comparisonId?.trim() || `supcmp-${sha256Hex(`${projectId}:${taskId}:${computed.inputDigest}`).slice(0, 12)}`,
    projectId,
    taskId,
    operationId: input.operationId?.trim() || `op-${sha256Hex(`${taskId}:${now}`).slice(0, 12)}`,
    ownerId,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    requirements: {
      repositoryRequired: false,
      walletRequired: false,
      paidServiceRequired: false,
      trainingConsentRequired: false,
    },
    sources: verifiedSources,
    claims: computed.claims,
    lowestLandedSupplierId: computed.lowestLandedSupplierId,
    fastestDeliverySupplierId: computed.fastestDeliverySupplierId,
    deliverableMarkdown: computed.deliverableMarkdown,
    deliverableSha256: computed.deliverableSha256,
    inputDigest: computed.inputDigest,
    worker,
    reviewer: null,
    reviewStatus: 'pending_initial_review',
    reviewedAt: null,
    reviewedRevision: null,
  });
}

/**
 * Applies an updated approved supplier document to an existing comparison.
 * Strictly marks ONLY conclusions linked to the modified supplier as `re_review_required`,
 * keeping all unrelated verified conclusions intact as `preserved_verified`.
 */
export function applySupplierSourceUpdate(
  current: ThreeSupplierComparisonState,
  updatedSourceInput: ApprovedSupplierSourceInput,
  now = new Date().toISOString(),
): {
  state: ThreeSupplierComparisonState;
  invalidatedClaimIds: string[];
  preservedClaimIds: string[];
  previousSourceSha256: string;
  updatedSourceSha256: string;
} {
  if (!activeStates.has(current) || current.reviewStatus === 'pending_initial_review') stale();
  const verifiedUpdated = verifySingleSupplierSource(structuredClone(updatedSourceInput));
  if (verifiedUpdated.approvedBy !== current.ownerId) rejectSource();
  const idx = current.sources.findIndex((s) => s.supplierId === verifiedUpdated.supplierId);
  if (idx === -1) {
    throw new SupplierComparisonError(
      'UNKNOWN_SUPPLIER_ID',
      `Supplier "${verifiedUpdated.supplierId}" is not part of comparison "${current.comparisonId}".`,
      404,
    );
  }
  const previous = current.sources[idx]!;
  if (previous.sourceSha256 === verifiedUpdated.sourceSha256 && previous.documentRevision === verifiedUpdated.documentRevision) {
    throw new SupplierComparisonError(
      'SOURCE_UNCHANGED',
      `Supplier "${verifiedUpdated.supplierId}" document content and revision are unchanged.`,
      400,
    );
  }

  const nextSources = current.sources.map((s, i) => (i === idx ? verifiedUpdated : structuredClone(s)));
  distinct(nextSources);
  const nextRevision = current.revision + 1;
  const computed = buildClaimsAndDeliverable(nextSources, nextRevision, current.claims, verifiedUpdated.supplierId);

  const invalidatedClaimIds = computed.claims.filter((c) => c.status === 're_review_required').map((c) => c.claimId);
  const preservedClaimIds = computed.claims.filter((c) => c.status === 'preserved_verified').map((c) => c.claimId);

  const nextState: ThreeSupplierComparisonState = {
    ...structuredClone(current),
    revision: nextRevision,
    updatedAt: now,
    sources: nextSources,
    claims: computed.claims,
    lowestLandedSupplierId: computed.lowestLandedSupplierId,
    fastestDeliverySupplierId: computed.fastestDeliverySupplierId,
    deliverableMarkdown: computed.deliverableMarkdown,
    deliverableSha256: computed.deliverableSha256,
    inputDigest: computed.inputDigest,
    reviewStatus: 'partial_re_review_required', reviewer: null, reviewedAt: null, reviewedRevision: null,
  };

  return {
    state: issue(nextState, current),
    invalidatedClaimIds,
    preservedClaimIds,
    previousSourceSha256: previous.sourceSha256,
    updatedSourceSha256: verifiedUpdated.sourceSha256,
  };
}

/**
 * Independent review gate for initial review OR partial re-review strictly covering affected claims.
 * Refuses self-review, revision drift, or missing acknowledgements of invalidated claims.
 */
export function reviewSupplierComparison(
  current: ThreeSupplierComparisonState,
  input: ReviewSupplierComparisonInput,
): ThreeSupplierComparisonState {
  if (!activeStates.has(current) || current.reviewStatus === "reviewed") stale();
  const reviewer = validateActor(input.reviewer, 'reviewer');
  if (
    normalized(reviewer.account_id) === normalized(current.worker.account_id) ||
    normalized(reviewer.agent_id) === normalized(current.worker.agent_id)
  ) {
    throw new SupplierComparisonError(
      'SELF_REVIEW_FORBIDDEN',
      'Independent reviewer must be distinct from the authoring worker account and agent.',
      403,
    );
  }
  if (input.expectedRevision !== current.revision || input.expectedDeliverableSha256 !== current.deliverableSha256) {
    throw new SupplierComparisonError(
      'REVISION_MISMATCH',
      `Review target (rev=${input.expectedRevision}, sha=${input.expectedDeliverableSha256}) does not match current comparison (rev=${current.revision}, sha=${current.deliverableSha256}).`,
      409,
    );
  }

  if (!Array.isArray(input.acknowledgedClaimIds) || input.acknowledgedClaimIds.some(id => typeof id !== 'string')) stale();
  const ackSet = new Set(input.acknowledgedClaimIds);
  const requiredClaimIds =
    current.reviewStatus === 'partial_re_review_required'
      ? current.claims.filter((c) => c.status === 're_review_required').map((c) => c.claimId)
      : current.claims.map((c) => c.claimId);

  const missing = requiredClaimIds.filter((id) => !ackSet.has(id));
  if (missing.length > 0) {
    throw new SupplierComparisonError(
      'INCOMPLETE_PARTIAL_REVIEW',
      `Reviewer must explicitly verify every required/invalidated claim: missing [${missing.join(', ')}].`,
      409,
    );
  }

  const now = input.now ?? new Date().toISOString();
  const nextClaims: SourceLinkedSupplierClaim[] = current.claims.map((c) => {
    if (c.status === 'preserved_verified') {
      return { ...structuredClone(c), status: 'verified', invalidatedBySourceIds: [] };
    }
    return {
      ...structuredClone(c),
      status: 'verified',
      invalidatedBySourceIds: [],
      verifiedAtRevision: current.revision,
    };
  });

  return issue({
    ...structuredClone(current),
    claims: nextClaims,
    reviewer,
    reviewStatus: 'reviewed',
    reviewedAt: now,
    reviewedRevision: current.revision,
    updatedAt: now,
  }, current);
}

/**
 * Exports a signed Cross-Organization Delivery Record v1.0 for a reviewed Three-Supplier Comparison.
 * Fails closed if any claim is invalidated or unreviewed.
 */
export function exportSupplierDeliveryRecord(
  state: ThreeSupplierComparisonState,
  options: {
    signer: DeliveryEnvelopeSigningIdentity;
    decisionReceiptDigests?: string[];
    observedAt?: string;
    costUsd?: number;
    executionLocation?: 'desktop_local' | 'hosted_text';
  },
): {
  record: ProjectDeliveryRecord;
  envelope: SignedDeliveryRecordEnvelope;
} {
  if (!activeStates.has(state) || state.reviewStatus !== 'reviewed' || state.reviewedRevision !== state.revision || state.claims.some((c) => c.status !== 'verified')) {
    throw new SupplierComparisonError(
      'STALE_SOURCE_REVIEW_REQUIRED',
      'Cannot export Delivery Record while source-linked claims require fresh review.',
      409,
    );
  }
  if (!state.reviewer) {
    throw new SupplierComparisonError(
      'INDEPENDENT_REVIEW_REQUIRED',
      'Cannot export Delivery Record without an independent reviewer identity.',
      403,
    );
  }

  const observedAt = options.observedAt ?? state.reviewedAt ?? state.updatedAt;
  const attemptId = `att-${state.comparisonId}-r${state.revision}`;
  const acceptanceChecks = [
    ...state.sources.map((s) => `source-linked:${s.supplierId}`),
    'supplier-comparison-claims-verified',
  ];

  const checks: DeliveryCheckEntry[] = [
    ...state.sources.map((s) => ({
      check_id: `source-linked:${s.supplierId}`,
      name: `Approved Source Verified (${s.supplierName} ${s.documentRevision})`,
      provenance: 'aos_verified' as const,
      runner_id: 'aos-supplier-comparison-verifier-v1',
      attempt_id: attemptId,
      observed_at: observedAt,
      verdict: 'passed' as const,
      evidence_digest: s.sourceSha256,
    })),
    {
      check_id: 'supplier-comparison-claims-verified',
      name: 'All 5 Source-Linked Comparison Claims Reconciled & Reviewed',
      provenance: 'aos_verified' as const,
      runner_id: 'aos-supplier-comparison-verifier-v1',
      attempt_id: attemptId,
      observed_at: observedAt,
      verdict: 'passed' as const,
      evidence_digest: state.deliverableSha256,
    },
  ];

  const costUsd = options.costUsd === undefined ? 0 : options.costUsd;
  if (!Number.isFinite(costUsd) || costUsd < 0 || costUsd > Number.MAX_SAFE_INTEGER ||
      options.decisionReceiptDigests?.some(d => !/^[a-f0-9]{64}$/.test(d))) rejectSource();

  const record = buildDeliveryRecord({
    delivery_record_id: `deliv-${state.comparisonId}-r${state.revision}`,
    created_at: observedAt,
    agreement: {
      project_id: state.projectId,
      task_id: state.taskId,
      operation_id: state.operationId,
      assignment_revision: state.revision,
      input_digest: state.inputDigest,
      acceptance_checks: acceptanceChecks,
      allowed_scope: ['non_code_document_analysis', 'read_approved_supplier_docs', 'emit_comparison_report'],
      owner_id: state.ownerId,
      budget_ceiling_usd: costUsd,
      expires_at: null,
    },
    actors: {
      attempt_id: attemptId,
      worker: state.worker,
      reviewer: state.reviewer,
      execution_location: options.executionLocation ?? 'desktop_local',
      decision_receipt_digests: [...(options.decisionReceiptDigests ?? [])],
    },
    changes: {
      base_sha: `doc-input-${state.inputDigest.slice(0, 16)}`,
      pr_head_sha: null,
      tested_tree_sha256: state.deliverableSha256,
      reviewed_selection_digest: state.deliverableSha256,
      selected_files: state.sources.map((s) => s.documentFilename),
      pr_number: null,
      pr_url: null,
      pr_draft: false,
      merged_sha: null,
    },
    checks,
    cost_breakdown: {
      confirmed_usd: costUsd,
      reserved_usd: 0,
      estimated_usd: costUsd,
      unresolved_usd: 0,
      units: [
        {
          category: costUsd === 0 ? 'compute' : 'metered_api',
          amount_usd: costUsd,
          freshness: 'reported',
          unit_label: costUsd === 0 ? 'local_zero_usd (Browse only · $0)' : 'metered_document_comparison',
        },
      ],
    },
    open_items: [
      {
        kind: 'exclusion',
        summary: 'Commercial procurement or supplier contracting remains outside Agent OS Delivery Record scope and requires separate human authorization.',
        required_authority: 'human_procurement_owner',
      },
    ],
  });

  const artifactDigests: Record<string, string> = {
    tested_tree_sha256: state.deliverableSha256,
    reviewed_selection_digest: state.deliverableSha256,
    deliverable_markdown: state.deliverableSha256,
  };
  for (const s of state.sources) {
    artifactDigests[`source:${s.supplierId}`] = s.sourceSha256;
  }

  const envelope = signDeliveryRecordEnvelope(record, options.signer, {
    reproductionSpec: {
      input_digest: state.inputDigest,
      artifact_digests: artifactDigests,
      reproducible_checks: acceptanceChecks,
      instructions:
        'Recompute SHA-256 of the three approved supplier documents and run evaluateThreeSupplierComparison() to confirm deliverable_markdown digest and claim-to-source linkage offline.',
    },
  });

  return { record, envelope };
}

/**
 * Exports an operator-authorized recipient-redacted Delivery Record omitting one required
 * supplier source check. Offline TS & Python verifiers MUST report `coverage: 'incomplete_omissions'`.
 */
export function exportRedactedSupplierDeliveryRecord(
  sourceEnvelope: SignedDeliveryRecordEnvelope,
  input: {
    withheldSupplierId: string;
    reason: string;
    recipientScope: string;
    exportedBy: string;
    exportedAt?: string;
    signer: DeliveryEnvelopeSigningIdentity;
    trustedSourcePublicKeys?: readonly string[];
  },
): SignedDeliveryRecordEnvelope {
  metadata(input.withheldSupplierId, input.reason, input.recipientScope, input.exportedBy);
  if (sourceEnvelope.record.agreement.owner_id !== input.exportedBy) {
    throw new SupplierComparisonError('UNAPPROVED_SOURCE_REFUSED', 'The operator must authorize the redaction.', 403);
  }
  const supplierId = String(input.withheldSupplierId ?? '').trim();
  if (!supplierId) {
    throw new SupplierComparisonError('UNKNOWN_SUPPLIER_ID', 'withheldSupplierId is required.', 400);
  }
  return createRedactedDeliveryExport(sourceEnvelope, {
    recipientScope: input.recipientScope,
    exportedBy: input.exportedBy,
    exportedAt: input.exportedAt,
    signer: input.signer,
    trustedSourcePublicKeys: input.trustedSourcePublicKeys,
    redactions: [
      { target: 'selected_files', reason: 'Withheld supplier filenames', isRequiredEvidence: false },
      {
        target: `check:source-linked:${supplierId}`,
        reason: input.reason,
        isRequiredEvidence: true,
      },
    ],
  });
}

/**
 * Publishes a reusable public job template for the Three-Supplier Comparison using strictly
 * public sample inputs (zero private customer data; zero commercial Services/Marketplace coupling).
 */
export function buildSupplierComparisonPublicTemplate(options?: {
  revision?: string;
  privateCanaryTokens?: readonly string[];
}): PublicJobTemplateExport {
  const revision = options?.revision?.trim() || '8.0.0';
  if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(revision)) rejectSource();
  const body = {
    schemaVersion: PUBLIC_JOB_TEMPLATE_SCHEMA_VERSION,
    jobDefinitionSchemaVersion: JOB_DEFINITION_SCHEMA_VERSION,
    jobDefinitionId: SUPPLIER_QUOTE_COMPARISON_JOB_ID,
    verifierVersion: SUPPLIER_QUOTE_VERIFIER_VERSION,
    templateId: 'public-template-three-supplier-comparison-v1',
    revision,
    title: 'Three-Supplier Quote Comparison (Source-Linked, Zero-Wallet)',
    description:
      'Compare three approved local or uploaded supplier quotes with SHA-256 claim-to-source linkage, partial invalidation when a single supplier quote changes, and offline-verifiable Delivery Record v1.0 output.',
    inputSchema: [
      { name: 'supplierId', label: 'Supplier ID', type: 'string', required: true, description: 'Unique supplier identifier.' },
      { name: 'supplierName', label: 'Supplier Name', type: 'string', required: true },
      { name: 'documentFilename', label: 'Quote Document Filename', type: 'string', required: true },
      { name: 'documentRevision', label: 'Quote Revision', type: 'string', required: true },
      { name: 'rawDocumentText', label: 'Quote text', type: 'string', required: true,
        description: 'Follow the exact sample format, including name, revision and USD values. Use equal quantities.' },
      { name: 'approved', label: 'Approved by current operator', type: 'boolean', required: true,
        description: 'Review each source before setting true. The server supplies the operator identity.' },
      { name: 'unitPriceUsd', label: 'Unit Price (USD)', type: 'number', required: true, unit: 'USD', min: 0 },
      { name: 'quantity', label: 'Quantity', type: 'integer', required: true, min: 1 },
      { name: 'shippingUsd', label: 'Shipping (USD)', type: 'number', required: true, unit: 'USD', min: 0 },
      { name: 'leadTimeDays', label: 'Lead Time (Days)', type: 'integer', required: true, unit: 'days', min: 1 },
      { name: 'warrantyMonths', label: 'Warranty (Months)', type: 'integer', required: true, unit: 'months', min: 0 },
    ] satisfies JobTrialFieldSchema[],
    acceptanceChecks: [
      { id: 'source-linked:supplier-alpha', label: 'Supplier Alpha quote SHA-256 verified', required: true },
      { id: 'source-linked:supplier-beta', label: 'Supplier Beta quote SHA-256 verified', required: true },
      { id: 'source-linked:supplier-gamma', label: 'Supplier Gamma quote SHA-256 verified', required: true },
      { id: 'supplier-comparison-claims-verified', label: 'All 5 source-linked claims verified by independent reviewer', required: true },
    ] satisfies JobDefinitionCheckSpec[],
    publicSampleInputs: [
      {
        supplierId: 'supplier-alpha',
        supplierName: 'Nordic Components Sample Co.',
        documentFilename: 'sample-quote-alpha.txt',
        unitPriceUsd: 42.5,
        quantity: 100,
        shippingUsd: 180,
        leadTimeDays: 14,
        warrantyMonths: 24,
        documentRevision: 'rev-1',
        approved: false as const,
        rawDocumentText: 'Nordic Components Sample Co. Quote rev-1: 100 units @ $42.50 + $180 shipping, 14 days, 24m warranty.',
        sampleExcerpt: 'Nordic Components Sample Co. Quote rev-1: 100 units @ $42.50 + $180 shipping, 14 days, 24m warranty.',
      },
      {
        supplierId: 'supplier-beta',
        supplierName: 'Baltic Industrial Sample Ltd.',
        documentFilename: 'sample-quote-beta.txt',
        unitPriceUsd: 41.0,
        quantity: 100,
        shippingUsd: 260,
        leadTimeDays: 9,
        warrantyMonths: 18,
        documentRevision: 'rev-1',
        approved: false as const,
        rawDocumentText: 'Baltic Industrial Sample Ltd. Quote rev-1: 100 units @ $41.00 + $260 shipping, 9 days, 18m warranty.',
        sampleExcerpt: 'Baltic Industrial Sample Ltd. Quote rev-1: 100 units @ $41.00 + $260 shipping, 9 days, 18m warranty.',
      },
      {
        supplierId: 'supplier-gamma',
        supplierName: 'Alpine Precision Sample GmbH',
        documentFilename: 'sample-quote-gamma.txt',
        unitPriceUsd: 44.0,
        quantity: 100,
        shippingUsd: 95,
        leadTimeDays: 11,
        warrantyMonths: 36,
        documentRevision: 'rev-1',
        approved: false as const,
        rawDocumentText: 'Alpine Precision Sample GmbH Quote rev-1: 100 units @ $44.00 + $95 shipping, 11 days, 36m warranty.',
        sampleExcerpt: 'Alpine Precision Sample GmbH Quote rev-1: 100 units @ $44.00 + $95 shipping, 11 days, 36m warranty.',
      },
    ],
    expectedCostRange: {
      localZeroUsdSupported: true as const,
      localCostUsd: 0 as const,
      estimatedMeteredUsdMin: 0.01,
      estimatedMeteredUsdMax: 0.12,
      note: 'Free ($0) on local deterministic/local-model runs; metered cloud estimate reflects 3 short text quotes (~2k-6k tokens).',
    },
    boundaries: {
      requiresRepo: false as const,
      requiresWallet: false as const,
      requiresPaidService: false as const,
      requiresTrainingConsent: false as const,
      privateWorkKeptPrivate: true as const,
      commercialOrderingIsolatedToServicesAndMarketplace: true as const,
      freeEvaluationWithOwnModel: true as const,
    },
  };

  const serialized = canonicalDeliveryJson(body);
  assertNoSecretsInText(serialized, 'Public Job Template');
  for (const canary of options?.privateCanaryTokens ?? []) {
    const token = String(canary ?? '').trim();
    if (token && serialized.includes(token)) {
      throw new SupplierComparisonError(
        'PRIVATE_DATA_IN_PUBLIC_TEMPLATE_BLOCKED',
        'Private workspace/customer data may never appear inside a Public Job Template.',
        400,
      );
    }
  }

  return {
    ...body,
    templateSha256: sha256Hex(serialized),
  };
}
