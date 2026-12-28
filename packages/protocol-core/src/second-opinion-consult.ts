// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 49 / Sprint 49.0.2 (`P08`) — Bounded Single-Hop Second-Opinion Consultation.
 *
 * Implements explicit, operator-controlled second-opinion consultation (`agent-os consult --render`)
 * with strict security, privacy, cost, and provenance boundaries:
 *
 * 1. **Single-Hop Non-Recursive (`MAX_CONSULT_DEPTH = 1`):** A consulted worker can NEVER
 *    spawn another consultation (`depth > 1` or `parentConsultId` set throws `409 CONSULT_RECURSION_FORBIDDEN`).
 * 2. **Mandatory Dry-Run Preview (`--render`):** Computes exact secret-redacted outbound payload,
 *    destination, outbound byte count, cost cap, and SHA-256 `previewDigest` before any network call.
 * 3. **Fail-Closed `local_only` Guard:** `local_only: true` Projects refuse cloud consultation targets
 *    with `403 LOCAL_ONLY_CLOUD_EXPORT_BLOCKED` and zero outbound bytes.
 * 4. **Hard Cost Cap:** Estimated or actual spend exceeding `maxCostUsd` fails closed (`402 CONSULT_COST_CAP_EXCEEDED`).
 * 5. **Zero-Mutation Denial:** Denying a consultation leaves the original work attempt, diff digest,
 *    and receipts 100% untouched.
 * 6. **Advisory-Only Isolation:** Returned consultation advice is scanned through `InboundPromptFirewall`
 *    + secret redaction, marked `advisoryOnly: true`, requires independent AOS verification (`aos_verified`)
 *    before acceptance, and is strictly excluded from verified `project:<id>` facts and Forge training datasets.
 */

import { createHash, randomUUID } from 'node:crypto';
import { redactSensitiveText } from './guardrails.js';
import { scanAndSanitizeUntrustedInput } from './prompt-firewall.js';

export const CONSULT_SCHEMA_VERSION = 'agent-os/second-opinion-consult/v1' as const;
export const MAX_CONSULT_DEPTH = 1 as const;
export const DEFAULT_CONSULT_MAX_COST_USD = 0.25;

export type ConsultErrorCode =
  | 'CONSULT_RECURSION_FORBIDDEN'
  | 'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED'
  | 'CONSULT_SAME_PROVIDER_REFUSED'
  | 'CONSULT_COST_CAP_EXCEEDED'
  | 'CONSULT_PREVIEW_DRIFT'
  | 'CONSULT_INVALID_INPUT'
  | 'ADVISORY_EXCLUDED_FROM_PROJECT_FACTS'
  | 'ADVISORY_EXCLUDED_FROM_FORGE';

export class ConsultError extends Error {
  public readonly status: number;
  public readonly code: ConsultErrorCode;

  constructor(status: number, code: ConsultErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ConsultError';
    this.status = status;
    this.code = code;
  }
}

export interface ConsultTargetSpec {
  providerId: string;
  model: string;
  endpointLabel?: string;
  isLocalOnly: boolean;
}

export interface ConsultExcerptInput {
  relativePath: string;
  excerpt: string;
}

export interface BuildConsultPreviewInput {
  projectId: string;
  operationId?: string | null;
  workUnitId?: string | null;
  localOnly: boolean;
  sourceProviderId: string;
  sourceModel?: string | null;
  target: ConsultTargetSpec;
  question: string;
  diffExcerpt?: string | null;
  fileExcerpts?: readonly ConsultExcerptInput[];
  /** Current consultation hop depth (must be 1; > 1 or parentConsultId fails closed). */
  depth?: number;
  parentConsultId?: string | null;
  /** Hard ceiling in USD for this single consultation (default $0.25). */
  maxCostUsd?: number;
  /** Estimated cost in USD for the consultation call. */
  estimatedCostUsd: number;
  /** Optional snapshot digests proving denial leaves original attempt untouched. */
  originalAttemptId?: string | null;
  originalDiffDigest?: string | null;
  originalReceiptDigests?: readonly string[];
  requireDistinctProvider?: boolean;
}

export interface ConsultPreview {
  schemaVersion: typeof CONSULT_SCHEMA_VERSION;
  projectId: string;
  operationId: string | null;
  workUnitId: string | null;
  depth: 1;
  maxDepth: typeof MAX_CONSULT_DEPTH;
  nonRecursive: true;
  localOnlyProject: boolean;
  sourceProviderId: string;
  sourceModel: string | null;
  destination: {
    providerId: string;
    model: string;
    endpointLabel: string;
    isCloudDestination: boolean;
  };
  redactedQuestion: string;
  questionRedacted: boolean;
  redactedDiffExcerpt: string | null;
  diffRedacted: boolean;
  redactedExcerpts: Array<{
    relativePath: string;
    excerpt: string;
    redacted: boolean;
    bytes: number;
  }>;
  filesLeavingDevice: string[];
  totalOutboundBytes: number;
  estimatedCostUsd: number;
  maxCostUsd: number;
  advisoryOnly: true;
  excludedFromProjectFacts: true;
  excludedFromForgeTraining: true;
  originalAttemptId: string | null;
  originalDiffDigest: string | null;
  originalReceiptDigests: string[];
  createdAt: string;
  previewDigest: string;
}

export interface ConsultDecisionInput {
  approved: boolean;
  previewDigest: string;
  decidedBy: string;
  /** Optional advice response text returned by the consulted provider (only when approved === true). */
  rawAdviceText?: string;
  /** Optional actual spend reported for the consultation (must not exceed preview.maxCostUsd). */
  actualCostUsd?: number;
  reason?: string;
}

export interface ConsultRecord {
  schemaVersion: typeof CONSULT_SCHEMA_VERSION;
  consultId: string;
  status: 'denied' | 'completed';
  projectId: string;
  operationId: string | null;
  workUnitId: string | null;
  previewDigest: string;
  decidedBy: string;
  decidedAt: string;
  destination: ConsultPreview['destination'];
  depth: 1;
  maxDepth: typeof MAX_CONSULT_DEPTH;
  /** Strictly true on every consultation record. */
  advisoryOnly: true;
  /** Consultation advice is NEVER promoted directly into verified `project:<id>` facts. */
  eligibleForProjectFacts: false;
  /** Consultation advice is NEVER eligible for Forge training datasets. */
  eligibleForForgeDataset: false;
  /** Proposed fixes from advice still require independent AOS test verification. */
  verificationRequiredBeforeAcceptance: true;
  verificationProvenance: 'unverified_advisory';
  /** Provenance proof that denying (or consulting) did not mutate original attempt/diff/receipts. */
  sideEffects: 'none' | 'advisory_recorded_only';
  originalAttemptUntouched: true;
  originalAttemptId: string | null;
  originalDiffDigest: string | null;
  originalReceiptDigests: string[];
  actualCostUsd: number;
  maxCostUsd: number;
  sanitizedAdviceText: string | null;
  adviceInjectionFindings: number;
  reason?: string;
}

function redactField(text: string): { sanitized: string; redacted: boolean } {
  const res = redactSensitiveText(text);
  return { sanitized: res.text, redacted: res.redacted };
}

/**
 * Builds a strictly dry-run, secret-redacted preview (`agent-os consult --render`)
 * for a bounded single-hop second-opinion consultation. Makes zero network calls.
 */
export function buildConsultPreview(input: BuildConsultPreviewInput): ConsultPreview {
  const depth = input.depth ?? 1;
  if (input.parentConsultId != null && typeof input.parentConsultId !== 'string') {
    throw new ConsultError(409, 'CONSULT_RECURSION_FORBIDDEN', 'Invalid parent consultation.');
  }
  if (depth > MAX_CONSULT_DEPTH || (typeof input.parentConsultId === 'string' && input.parentConsultId.trim().length > 0)) {
    throw new ConsultError(
      409,
      'CONSULT_RECURSION_FORBIDDEN',
      `Second-opinion consultation is strictly single-hop (maxDepth=${MAX_CONSULT_DEPTH}); recursive consultation (depth=${depth}) is forbidden.`,
    );
  }
  if (depth < 1 || !Number.isInteger(depth)) {
    throw new ConsultError(400, 'CONSULT_INVALID_INPUT', 'Consultation depth must be integer 1.');
  }

  const question = String(input.question || '').trim();
  if (!question) {
    throw new ConsultError(400, 'CONSULT_INVALID_INPUT', 'Consultation question is required.');
  }

  const targetProvider = String(input.target?.providerId || '').trim();
  const targetModel = String(input.target?.model || '').trim();
  if (!targetProvider || !targetModel) {
    throw new ConsultError(400, 'CONSULT_INVALID_INPUT', 'target.providerId and target.model are required.');
  }

  // Fail-closed local_only boundary — zero outbound data transfer
  if (input.localOnly && !input.target.isLocalOnly) {
    throw new ConsultError(
      403,
      'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED',
      `Project "${input.projectId}" is local_only: cloud second-opinion consultation to "${targetProvider}/${targetModel}" is refused with 0 bytes transferred.`,
    );
  }

  const sourceProvider = String(input.sourceProviderId || '').trim();
  const sourceModel = input.sourceModel ? String(input.sourceModel).trim() : null;
  if (sourceProvider && sourceProvider.toLowerCase() === targetProvider.toLowerCase()) {
    throw new ConsultError(409, 'CONSULT_SAME_PROVIDER_REFUSED', 'Select an independent provider.');
  }
  const maxCostUsd = input.maxCostUsd === undefined ? DEFAULT_CONSULT_MAX_COST_USD : input.maxCostUsd;
  const estimatedCostUsd = input.estimatedCostUsd;
  if (![maxCostUsd, estimatedCostUsd].every(n => Number.isFinite(n) && n >= 0)) {
    throw new ConsultError(400, 'CONSULT_INVALID_INPUT', 'Expected finite non-negative USD amounts.');
  }
  if (estimatedCostUsd > maxCostUsd) {
    throw new ConsultError(
      402,
      'CONSULT_COST_CAP_EXCEEDED',
      `Estimated consultation cost ($${estimatedCostUsd.toFixed(4)}) exceeds hard cap ($${maxCostUsd.toFixed(4)}).`,
    );
  }

  const qRedacted = redactField(question);
  const diffRaw = typeof input.diffExcerpt === 'string' && input.diffExcerpt.length > 0 ? input.diffExcerpt : null;
  const diffRedacted = diffRaw ? redactField(diffRaw) : { sanitized: '', redacted: false };

  const redactedExcerpts = (input.fileExcerpts ?? [])
    .filter((f) => String(f.relativePath || '').trim().length > 0)
    .map((f) => {
      const r = redactField(String(f.excerpt ?? ''));
      return {
        relativePath: String(f.relativePath).trim().replace(/\\/g, '/'),
        excerpt: r.sanitized,
        redacted: r.redacted,
        bytes: Buffer.byteLength(r.sanitized, 'utf8'),
      };
    });

  if (redactedExcerpts.some(e => /[:\x00-\x1f]/.test(e.relativePath) ||
      e.relativePath.split('/').some(p => !p || p === '.' || p === '..') ||
      redactSensitiveText(e.relativePath).redacted)) {
    throw new ConsultError(400, 'CONSULT_INVALID_INPUT', 'Expected a safe relative excerpt path.');
  }
  const isCloudDestination = !input.target.isLocalOnly;
  const filesLeavingDevice = isCloudDestination ? redactedExcerpts.map((e) => e.relativePath) : [];
  const totalOutboundBytes = isCloudDestination
    ? Buffer.byteLength(qRedacted.sanitized, 'utf8')
      + (diffRaw ? Buffer.byteLength(diffRedacted.sanitized, 'utf8') : 0)
      + redactedExcerpts.reduce((sum, e) => sum + e.bytes, 0)
    : 0;

  const destination = {
    providerId: targetProvider,
    model: targetModel,
    endpointLabel: input.target.endpointLabel?.trim() || (isCloudDestination ? `${targetProvider} (cloud)` : `${targetProvider} (local)`),
    isCloudDestination,
  };

  const originalReceiptDigests = [...(input.originalReceiptDigests ?? [])];
  const createdAt = new Date().toISOString();

  const preview: ConsultPreview = {
    schemaVersion: CONSULT_SCHEMA_VERSION,
    projectId: input.projectId,
    operationId: input.operationId ?? null,
    workUnitId: input.workUnitId ?? null,
    depth: 1,
    maxDepth: MAX_CONSULT_DEPTH,
    nonRecursive: true,
    localOnlyProject: input.localOnly,
    sourceProviderId: sourceProvider || 'unknown',
    sourceModel,
    destination,
    redactedQuestion: qRedacted.sanitized,
    questionRedacted: qRedacted.redacted,
    redactedDiffExcerpt: diffRaw ? diffRedacted.sanitized : null,
    diffRedacted: diffRedacted.redacted,
    redactedExcerpts,
    filesLeavingDevice,
    totalOutboundBytes,
    estimatedCostUsd,
    maxCostUsd,
    advisoryOnly: true,
    excludedFromProjectFacts: true,
    excludedFromForgeTraining: true,
    originalAttemptId: input.originalAttemptId ?? null,
    originalDiffDigest: input.originalDiffDigest ?? null,
    originalReceiptDigests,
    createdAt,
    previewDigest: '',
  };
  preview.previewDigest = digestConsult(preview);
  return preview;
}

function digestConsult({ previewDigest: _, ...payload }: ConsultPreview): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Formats a human-readable `--render` dry-run disclosure for CLI and UI review.
 */
export function renderConsultPreviewText(preview: ConsultPreview): string {
  const lines: string[] = [
    '=== Agent OS Second-Opinion Consultation — Dry-Run Render Preview ===',
    `Project:          ${preview.projectId}${preview.workUnitId ? ` / ${preview.workUnitId}` : ''}`,
    `Destination:      ${preview.destination.endpointLabel} (${preview.destination.providerId} / ${preview.destination.model})`,
    `Data Boundary:    ${preview.destination.isCloudDestination ? `Cloud export (${preview.totalOutboundBytes} bytes outbound)` : 'Local only (0 bytes leaving device)'}`,
    `Files Outbound:   ${preview.filesLeavingDevice.length > 0 ? preview.filesLeavingDevice.join(', ') : 'None (0 files leaving device)'}`,
    `Cost Cap:         est $${preview.estimatedCostUsd.toFixed(4)} / hard cap $${preview.maxCostUsd.toFixed(4)}`,
    `Hop Limit:        depth ${preview.depth} of ${preview.maxDepth} (strictly non-recursive)`,
    `Governance:       advisory_only=true | excluded from verified project:<id> facts | excluded from Forge training`,
    `Preview Digest:   ${preview.previewDigest}`,
    '',
    '--- Redacted Question ---',
    preview.redactedQuestion,
  ];
  if (preview.redactedDiffExcerpt) {
    lines.push('', '--- Redacted Diff Excerpt ---', preview.redactedDiffExcerpt);
  }
  for (const ex of preview.redactedExcerpts) {
    lines.push('', `--- File Excerpt: ${ex.relativePath} (${ex.bytes} bytes${ex.redacted ? ', secrets redacted' : ''}) ---`, ex.excerpt);
  }
  return lines.join('\n');
}

/**
 * Records either an explicit operator denial (zero side effects; original attempt/diff/receipts
 * preserved intact) or an approved single-hop bounded consultation response (firewalled and
 * strictly isolated as `advisoryOnly: true`).
 */
export function recordConsultDecision(preview: ConsultPreview, decision: ConsultDecisionInput): ConsultRecord {
  if (decision.previewDigest !== preview.previewDigest || digestConsult(preview) !== preview.previewDigest) {
    throw new ConsultError(
      409,
      'CONSULT_PREVIEW_DRIFT',
      'Consultation previewDigest does not match the rendered preview. Re-render preview before deciding.',
    );
  }
  const decidedBy = String(decision.decidedBy || '').trim();
  if (!decidedBy) {
    throw new ConsultError(400, 'CONSULT_INVALID_INPUT', 'decidedBy is required.');
  }

  const consultId = `cns_${randomUUID().slice(0, 12)}`;
  const decidedAt = new Date().toISOString();

  if (decision.approved !== true) {
    return {
      schemaVersion: CONSULT_SCHEMA_VERSION,
      consultId,
      status: 'denied',
      projectId: preview.projectId,
      operationId: preview.operationId,
      workUnitId: preview.workUnitId,
      previewDigest: preview.previewDigest,
      decidedBy,
      decidedAt,
      destination: preview.destination,
      depth: 1,
      maxDepth: MAX_CONSULT_DEPTH,
      advisoryOnly: true,
      eligibleForProjectFacts: false,
      eligibleForForgeDataset: false,
      verificationRequiredBeforeAcceptance: true,
      verificationProvenance: 'unverified_advisory',
      sideEffects: 'none',
      originalAttemptUntouched: true,
      originalAttemptId: preview.originalAttemptId,
      originalDiffDigest: preview.originalDiffDigest,
      originalReceiptDigests: [...preview.originalReceiptDigests],
      actualCostUsd: 0,
      maxCostUsd: preview.maxCostUsd,
      sanitizedAdviceText: null,
      adviceInjectionFindings: 0,
      reason: decision.reason ?? 'operator_denied_consult',
    };
  }

  const actualCostUsd = decision.actualCostUsd === undefined ? preview.estimatedCostUsd : decision.actualCostUsd;
  if (!Number.isFinite(actualCostUsd) || actualCostUsd < 0 || !decision.rawAdviceText?.trim()) {
    throw new ConsultError(400, 'CONSULT_INVALID_INPUT', 'A completed consultation requires actual advice and valid cost.');
  }
  if (actualCostUsd > preview.maxCostUsd) {
    throw new ConsultError(
      402,
      'CONSULT_COST_CAP_EXCEEDED',
      `Actual consultation cost ($${actualCostUsd.toFixed(4)}) exceeded preview hard cap ($${preview.maxCostUsd.toFixed(4)}).`,
    );
  }

  const rawAdvice = String(decision.rawAdviceText ?? '');
  const secretScrubbed = redactSensitiveText(rawAdvice).text;
  const fw = scanAndSanitizeUntrustedInput(secretScrubbed);

  return {
    schemaVersion: CONSULT_SCHEMA_VERSION,
    consultId,
    status: 'completed',
    projectId: preview.projectId,
    operationId: preview.operationId,
    workUnitId: preview.workUnitId,
    previewDigest: preview.previewDigest,
    decidedBy,
    decidedAt,
    destination: preview.destination,
    depth: 1,
    maxDepth: MAX_CONSULT_DEPTH,
    advisoryOnly: true,
    eligibleForProjectFacts: false,
    eligibleForForgeDataset: false,
    verificationRequiredBeforeAcceptance: true,
    verificationProvenance: 'unverified_advisory',
    sideEffects: 'advisory_recorded_only',
    originalAttemptUntouched: true,
    originalAttemptId: preview.originalAttemptId,
    originalDiffDigest: preview.originalDiffDigest,
    originalReceiptDigests: [...preview.originalReceiptDigests],
    actualCostUsd,
    maxCostUsd: preview.maxCostUsd,
    sanitizedAdviceText: fw.sanitizedText,
    adviceInjectionFindings: fw.findings.length,
    reason: decision.reason,
  };
}

/**
 * Guard: strictly prevents raw second-opinion consultation advice from being
 * promoted directly into verified `project:<id>` facts without independent AOS verification.
 */
export function assertConsultNotPromotedToProjectFacts(record: Pick<ConsultRecord, 'consultId' | 'advisoryOnly' | 'eligibleForProjectFacts'>): never {
  throw new ConsultError(
    403,
    'ADVISORY_EXCLUDED_FROM_PROJECT_FACTS',
    `Second-opinion consultation "${record.consultId}" is advisory_only and cannot be promoted directly into verified project:<id> facts. Run independent AOS verifiers and human review first.`,
  );
}

/**
 * Guard: strictly prevents second-opinion consultation advice from entering Forge training datasets.
 */
export function assertConsultExcludedFromForge(record: Pick<ConsultRecord, 'consultId' | 'advisoryOnly' | 'eligibleForForgeDataset'>): never {
  throw new ConsultError(
    403,
    'ADVISORY_EXCLUDED_FROM_FORGE',
    `Second-opinion consultation "${record.consultId}" is advisory_only and permanently excluded from Forge training datasets.`,
  );
}
