// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 52 (Sprint 52.0.1 / P19) — Data Quality, Orthogonal Content Types vs Evaluation Partitions,
 * Transitive Group-Before-Split, Locked Held-Out Isolation, Diagnostic N-Gram Overlap,
 * Immediate Cascading Withdrawal Quarantine & Calibrated Abstention Metrics (`@agent-os/forge`).
 *
 * Non-negotiable invariants:
 * - Strictly separates dataset content purpose (`sft_verified`, `preferences_clean`,
 *   `preferences_raw`, `rollouts`) from evaluation partition (`train`, `validation`, `locked_test`).
 * - Groups related issues, forks, and derived examples transitively (union-find) BEFORE splitting
 *   so related examples never cross partition boundaries.
 * - Keeps `locked_test` strictly inaccessible to `optimizer` and `trainer` consumers
 *   (`403 LOCKED_TEST_PARTITION_FORBIDDEN`); only the internal `locked_evaluator` seam reads it.
 * - Emits n-gram overlap strictly as a lexical diagnostic (`diagnosticOnly: true`,
 *   `notALeakageProof: true`) — never as a leakage proof.
 * - Excludes frontier cloud provider outputs, redacts secrets & hidden chain-of-thought before
 *   hashing/storage, preserves source rights, and enforces immediate cascading withdrawal
 *   quarantine + crash-safe recovery leaving the active production baseline untouched.
 * - Computes calibrated abstention/escalation metrics (selective precision, abstention recall,
 *   unsafe guess rate, ECE, threshold sweep) strictly server-side from verified case outcomes.
 */

import { executeRecurringJob } from './recurring-job.js';
import type { HarnessPolicySpec } from './harness-optimizer.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { ForgeError } from './forge-errors.js';
import { LearningStateFile } from './learning-state.js';
export { assertPhase52StatePathOutsideWorkspace, PARTITION_STATE_OUTSIDE_WORKSPACE_CODE } from './learning-state.js';
import { canonicalJson, sha256Hex } from './forge-paths.js';
import { forgeRedactText } from './forge-redaction.js';
import {
  isFrontierRestrictedProvider,
  isLocalEligibleProvider,
} from './project-dataset-compiler.js';

export const LOCKED_TEST_PARTITION_FORBIDDEN_CODE = 'LOCKED_TEST_PARTITION_FORBIDDEN' as const;
export const SOURCE_WITHDRAWN_QUARANTINED_CODE = 'SOURCE_WITHDRAWN_QUARANTINED' as const;
export const INVALID_ABSTENTION_INPUT_CODE = 'INVALID_ABSTENTION_INPUT' as const;
export const PARTITION_DATASET_NOT_FOUND_CODE = 'PARTITION_DATASET_NOT_FOUND' as const;

export const DATASET_CONTENT_TYPES = [
  'sft_verified',
  'preferences_clean',
  'preferences_raw',
  'rollouts',
] as const;

export type DatasetContentType = (typeof DATASET_CONTENT_TYPES)[number];

export const EVALUATION_PARTITIONS = [
  'train',
  'validation',
  'locked_test',
] as const;

export type EvaluationPartition = (typeof EVALUATION_PARTITIONS)[number];

export type PartitionConsumerRole = 'optimizer' | 'trainer' | 'locked_evaluator';

export type SourceRightsStatus =
  | 'owned_permitted'
  | 'open_source_permitted'
  | 'frontier_provider_restricted'
  | 'unknown'
  | 'withdrawn';

export interface SourceRightsMetadata {
  rightsStatus: SourceRightsStatus;
  licenseSpdx?: string;
  ownerConsentGrantId: string;
  sourceOrigin: string;
  sourceProviderId?: string | null;
}

export interface PartitionCandidateRecord {
  sourceId: string;
  sourceRevision: number;
  projectId: string;
  contentType: DatasetContentType;
  issueId?: string | null;
  forkOriginId?: string | null;
  derivedFromSourceId?: string | null;
  ancestorSourceIds?: string[];
  taskId?: string | null;
  commitSha?: string | null;
  prompt: string;
  response?: string;
  chosen?: string;
  rejected?: string;
  rolloutTrace?: string;
  reviewed: boolean;
  advisoryOnly?: boolean;
  withdrawnAt?: string | null;
  rights: SourceRightsMetadata;
}

export interface CompiledPartitionRow {
  rowId: string;
  sourceId: string;
  sourceRevision: number;
  projectId: string;
  contentType: DatasetContentType;
  partition: EvaluationPartition;
  lineageGroupKey: string;
  lineageAnchorKeys: string[];
  rights: SourceRightsMetadata;
  payload: Record<string, unknown>;
  contentSha256: string;
  normalizedSha256: string;
}

export interface PartitionExclusionRecord {
  sourceId: string;
  sourceRevision: number;
  reason:
    | 'cross_project_source_forbidden'
    | 'withdrawn_source'
    | 'advisory_consult_excluded'
    | 'unreviewed_item_excluded'
    | 'frontier_provider_terms_prohibited'
    | 'unknown_or_missing_rights'
    | 'missing_consent_grant'
    | 'empty_after_sanitization'
    | 'duplicate_example';
  detail: string;
}

export interface NgramPairOverlapStats {
  sharedNgrams: number;
  lockedTestTotalNgrams: number;
  containmentRate: number;
  jaccardSimilarity: number;
  flaggedRowIds: string[];
}

export interface DiagnosticNgramOverlapReport {
  diagnosticOnly: true;
  notALeakageProof: true;
  ngramSize: number;
  caveat: string;
  trainVsLockedTest: NgramPairOverlapStats;
  validationVsLockedTest: NgramPairOverlapStats;
}

export interface PartitionGrantBinding {
  curateGrantId: string;
  reuseGrantId?: string;
  sources: Array<{ id: string; revision: number; digest: string }>;
}

export interface PartitionedDatasetManifest {
  authority?: PartitionGrantBinding;
  schemaVersion: 'phase52.partitioned_dataset.v1';
  datasetId: string;
  datasetDigest: string;
  projectId: string;
  createdAt: string;
  createdBy: string;
  contentTypesPresent: DatasetContentType[];
  countsByContentType: Record<DatasetContentType, number>;
  countsByPartition: Record<EvaluationPartition, number>;
  countsMatrix: Record<DatasetContentType, Record<EvaluationPartition, number>>;
  groupBeforeSplitStrategy: 'transitive_union_find_sha256(issue,fork,derived,task,commit,source)';
  lockedTestInaccessibleToOptimizer: true;
  diagnosticNgramOverlap: DiagnosticNgramOverlapReport;
  redactedCategories: string[];
  exclusions: PartitionExclusionRecord[];
  sourceIds: string[];
  withdrawnSources: string[];
  status: 'active' | 'quarantined';
  quarantineReason: string | null;
}

export interface ActiveProductionBaselineRecord {
  baselineId: string;
  policyDigest: string;
  activatedAt: string;
  activatedBy: string;
  servingHealthy: true;
}

export interface TrackedCandidateRunRecord {
  runId: string;
  candidateId: string;
  datasetId: string;
  sourceIds: string[];
  status: 'running' | 'completed' | 'aborted_withdrawal' | 'aborted_crash';
  reason: string | null;
  startedAt: string;
  updatedAt: string;
}

export interface TrackedDerivedCandidate {
  candidateId: string;
  datasetId: string;
  sourceIds: string[];
  status: 'candidate' | 'quarantined' | 'active';
  quarantineReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WithdrawalAuditRecord {
  sourceId: string;
  withdrawnBy: string;
  reason: string;
  withdrawnAt: string;
  quarantinedDatasetIds: string[];
  quarantinedCandidateIds: string[];
  abortedRunIds: string[];
  activeBaselinePreserved: true;
}

export interface PartitionStoreSnapshot {
  schemaVersion: 'phase52.partition_store.v1';
  datasets: Array<{ manifest: PartitionedDatasetManifest; rows: CompiledPartitionRow[] }>;
  derivations?: Array<[string, string[]]>;
  pinnedAnchorPartitions: Record<string, EvaluationPartition>;
  withdrawnSources: Record<string, { reason: string; withdrawnAt: string; withdrawnBy: string }>;
  activeProductionBaseline: ActiveProductionBaselineRecord;
  inFlightRuns: TrackedCandidateRunRecord[];
  candidates: TrackedDerivedCandidate[];
  withdrawalAuditLog: WithdrawalAuditRecord[];
}

const HIDDEN_COT_RE =
  /(?:<(?:thinking|think|thought|reasoning|scratchpad)>[\s\S]*?(?:<\/(?:thinking|think|thought|reasoning|scratchpad)>|$)|<\|thought\|>[\s\S]*?(?:<\|end_thought\|>|$)|\[INTERNAL_CHAIN_OF_THOUGHT\][\s\S]*?(?:\[\/INTERNAL_CHAIN_OF_THOUGHT\]|$))/gi;

const PARTITION_PRIORITY: Record<EvaluationPartition, number> = {
  train: 0,
  validation: 1,
  locked_test: 2,
};

function sanitizeText(raw: string): { text: string; categories: string[] } {
  const rawStr = String(raw ?? '');
  const withoutCot = rawStr.replace(HIDDEN_COT_RE, '').trim();
  const redacted = forgeRedactText(withoutCot);
  const categories = [...redacted.categories];
  if (withoutCot.length !== rawStr.trim().length) categories.push('hidden_chain_of_thought');
  return { text: redacted.text, categories: Array.from(new Set(categories)) };
}

function normalizeLexical(text: string): string {
  return String(text ?? '')
    .normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function extractWordNgrams(text: string, n: number): Set<string> {
  const words = normalizeLexical(text).split(/\s+/).filter(Boolean);
  const out = new Set<string>();
  if (words.length === 0) return out;
  if (words.length <= n) {
    out.add(words.join(' '));
    return out;
  }
  for (let i = 0; i <= words.length - n; i += 1) {
    out.add(words.slice(i, i + n).join(' '));
  }
  return out;
}

function rowTextForDiagnostic(row: CompiledPartitionRow): string {
  return Object.values(row.payload)
    .filter((v): v is string => typeof v === 'string')
    .join('\n');
}

function computePairNgramStats(
  sourceRows: readonly CompiledPartitionRow[],
  lockedRows: readonly CompiledPartitionRow[],
  ngramSize: number,
): NgramPairOverlapStats {
  const sourceGrams = new Set<string>();
  const rowGrams = new Map<string, Set<string>>();
  for (const r of sourceRows) {
    const grams = extractWordNgrams(rowTextForDiagnostic(r), ngramSize);
    rowGrams.set(r.rowId, grams);
    for (const g of grams) sourceGrams.add(g);
  }
  const lockedGrams = new Set<string>();
  for (const r of lockedRows) {
    for (const g of extractWordNgrams(rowTextForDiagnostic(r), ngramSize)) lockedGrams.add(g);
  }
  let shared = 0;
  for (const g of lockedGrams) {
    if (sourceGrams.has(g)) shared += 1;
  }
  const unionCount = sourceGrams.size + lockedGrams.size - shared;
  const flaggedRowIds: string[] = [];
  for (const [rowId, grams] of rowGrams.entries()) {
    for (const g of grams) {
      if (lockedGrams.has(g)) {
        flaggedRowIds.push(rowId);
        break;
      }
    }
  }
  return {
    sharedNgrams: shared,
    lockedTestTotalNgrams: lockedGrams.size,
    containmentRate: lockedGrams.size > 0 ? Number((shared / lockedGrams.size).toFixed(4)) : 0,
    jaccardSimilarity: unionCount > 0 ? Number((shared / unionCount).toFixed(4)) : 0,
    flaggedRowIds: flaggedRowIds.sort(),
  };
}

export function computeDiagnosticNgramOverlap(
  rows: readonly CompiledPartitionRow[],
  ngramSize = 5,
): DiagnosticNgramOverlapReport {
  const safeN = Math.max(2, Math.min(12, Math.floor(ngramSize)));
  const trainRows = rows.filter((r) => r.partition === 'train');
  const valRows = rows.filter((r) => r.partition === 'validation');
  const lockedRows = rows.filter((r) => r.partition === 'locked_test');
  return {
    diagnosticOnly: true,
    notALeakageProof: true,
    ngramSize: safeN,
    caveat:
      'Word n-gram overlap is a lexical diagnostic only. Low overlap never proves absence of semantic or near-duplicate leakage, and high overlap must be inspected alongside lineage groups.',
    trainVsLockedTest: computePairNgramStats(trainRows, lockedRows, safeN),
    validationVsLockedTest: computePairNgramStats(valRows, lockedRows, safeN),
  };
}

function stablePartitionFromGroupKey(groupKey: string): EvaluationPartition {
  const digest = sha256Hex(`phase52.partition.v1:${groupKey}`);
  const bucket = parseInt(digest.slice(0, 2), 16) % 10;
  if (bucket < 2) return 'locked_test';
  if (bucket === 2 || bucket === 3) return 'validation';
  return 'train';
}

function extractLineageAnchors(rec: PartitionCandidateRecord): string[] {
  const anchors = new Set<string>();
  const add = (prefix: string, val?: string | null) => {
    const clean = typeof val === 'string' ? val.trim() : '';
    if (clean) anchors.add(`${prefix}:${clean}`);
  };
  add('src', rec.sourceId);
  add('issue', rec.issueId);
  add('task', rec.taskId);
  add('commit', rec.commitSha);
  // Link forks & derived records onto the exact same `src:` and `issue:` anchor namespaces so union-find merges transitively!
  if (rec.forkOriginId?.trim()) {
    const forkId = rec.forkOriginId.trim();
    anchors.add(`src:${forkId}`);
    anchors.add(`fork:${forkId}`);
    anchors.add(`issue:${forkId}`);
  }
  for (const id of rec.ancestorSourceIds ?? []) add('src', id);
  if (rec.derivedFromSourceId?.trim()) {
    const parentId = rec.derivedFromSourceId.trim();
    anchors.add(`src:${parentId}`);
    anchors.add(`derived:${parentId}`);
  }
  return [...anchors].sort();
}

function unionFindGroups(anchorLists: readonly string[][]): {
  componentIndexOfItem: number[];
  componentAnchors: Map<number, string[]>;
} {
  const n = anchorLists.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const firstItemByAnchor = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    for (const anchor of anchorLists[i]!) {
      const existing = firstItemByAnchor.get(anchor);
      if (existing !== undefined) {
        union(existing, i);
      } else {
        firstItemByAnchor.set(anchor, i);
      }
    }
  }

  const componentAnchorsSet = new Map<number, Set<string>>();
  const componentIndexOfItem = new Array<number>(n);
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    componentIndexOfItem[i] = root;
    let set = componentAnchorsSet.get(root);
    if (!set) {
      set = new Set<string>();
      componentAnchorsSet.set(root, set);
    }
    for (const a of anchorLists[i]!) set.add(a);
  }
  const componentAnchors = new Map<number, string[]>();
  for (const [root, set] of componentAnchorsSet.entries()) {
    componentAnchors.set(root, [...set].sort());
  }
  return { componentIndexOfItem, componentAnchors };
}

function emptyCountsByContentType(): Record<DatasetContentType, number> {
  return {
    sft_verified: 0,
    preferences_clean: 0,
    preferences_raw: 0,
    rollouts: 0,
  };
}

function emptyCountsByPartition(): Record<EvaluationPartition, number> {
  return {
    train: 0,
    validation: 0,
    locked_test: 0,
  };
}

function emptyCountsMatrix(): Record<DatasetContentType, Record<EvaluationPartition, number>> {
  return {
    sft_verified: emptyCountsByPartition(),
    preferences_clean: emptyCountsByPartition(),
    preferences_raw: emptyCountsByPartition(),
    rollouts: emptyCountsByPartition(),
  };
}

export class PartitionedDatasetStore {
  readonly #datasets = new Map<string, { manifest: PartitionedDatasetManifest; rows: CompiledPartitionRow[] }>();
  readonly #children = new Map<string, Set<string>>();
  private readonly pinnedAnchorPartitions = new Map<string, EvaluationPartition>();
  private readonly withdrawnSources = new Map<string, { reason: string; withdrawnAt: string; withdrawnBy: string }>();
  private activeProductionBaseline: ActiveProductionBaselineRecord;
  private readonly inFlightRuns = new Map<string, TrackedCandidateRunRecord>();
  private readonly candidates = new Map<string, TrackedDerivedCandidate>();
  private readonly withdrawalAuditLog: WithdrawalAuditRecord[] = [];
  private readonly storage: LearningStateFile;
  #committed!: PartitionStoreSnapshot;
  private readonly stateFile: string | null;
  private readonly now: () => Date;

  constructor(options: {
    stateFile?: string | null;
    workspaceDir?: string;
    initialBaseline?: Partial<ActiveProductionBaselineRecord>;
    now?: () => Date;
  } = {}) {
    this.now = options.now ?? (() => new Date());
    this.storage = new LearningStateFile(options.stateFile, options.workspaceDir);
    this.stateFile = options.stateFile ?? null;
    this.activeProductionBaseline = {
      baselineId: options.initialBaseline?.baselineId ?? 'baseline_v1',
      policyDigest: options.initialBaseline?.policyDigest ?? sha256Hex('phase52.default-production-baseline.v1'),
      activatedAt: options.initialBaseline?.activatedAt ?? this.now().toISOString(),
      activatedBy: options.initialBaseline?.activatedBy ?? 'system-bootstrap',
      servingHealthy: true,
    };
    if (this.stateFile && existsSync(this.stateFile)) {
      this.restore(JSON.parse(readFileSync(this.stateFile, 'utf8')) as PartitionStoreSnapshot);
      this.#committed = this.#snapshot();
      this.recoverInterruptedRuns();
    } else this.#committed = this.#snapshot();
  }

  private persist(): void {
    if (!this.stateFile) return;
    const snapshot = this.#snapshot();
    try {
      this.storage.write(snapshot);
      this.#committed = snapshot;
    } catch (error) {
      this.restore(this.#committed);
      throw error;
    }
  }

  private restore(raw: PartitionStoreSnapshot): void {
    if (raw?.schemaVersion !== 'phase52.partition_store.v1') {
      throw new ForgeError('FORGE_STATE_INVALID', 'Unsupported Phase 52 partition store schema.', 500);
    }
    this.#datasets.clear();
    for (const d of raw.datasets ?? []) {
      this.#datasets.set(d.manifest.datasetId, {
        manifest: structuredClone(d.manifest),
        rows: structuredClone(d.rows),
      });
    }
    this.#children.clear();
    for (const [parent, children] of raw.derivations ?? []) this.#children.set(parent, new Set(children));
    this.pinnedAnchorPartitions.clear();
    for (const [k, v] of Object.entries(raw.pinnedAnchorPartitions ?? {})) {
      this.pinnedAnchorPartitions.set(k, v);
    }
    this.withdrawnSources.clear();
    for (const [k, v] of Object.entries(raw.withdrawnSources ?? {})) {
      this.withdrawnSources.set(k, structuredClone(v));
    }
    if (raw.activeProductionBaseline) {
      this.activeProductionBaseline = { ...structuredClone(raw.activeProductionBaseline), servingHealthy: true };
    }
    this.inFlightRuns.clear();
    for (const r of raw.inFlightRuns ?? []) this.inFlightRuns.set(r.runId, structuredClone(r));
    this.candidates.clear();
    for (const c of raw.candidates ?? []) this.candidates.set(c.candidateId, structuredClone(c));
    this.withdrawalAuditLog.length = 0;
    for (const w of raw.withdrawalAuditLog ?? []) this.withdrawalAuditLog.push(structuredClone(w));
  }

  /**
   * Crash recovery executed automatically on restart/load: any in-flight candidate run left
   * in `running` state is aborted cleanly with ZERO partial activation and active baseline intact.
   */
  public recoverInterruptedRuns(): { abortedRunIds: string[]; activeBaseline: ActiveProductionBaselineRecord } {
    const abortedRunIds: string[] = [];
    const nowIso = this.now().toISOString();
    for (const run of this.inFlightRuns.values()) {
      if (run.status === 'running') {
        run.status = 'aborted_crash';
        run.reason = 'Process restarted while candidate run was in flight; rolled back cleanly without touching active baseline.';
        run.updatedAt = nowIso;
        abortedRunIds.push(run.runId);
        const cand = this.candidates.get(run.candidateId);
        if (cand && cand.status === 'candidate') {
          cand.status = 'quarantined';
          cand.quarantineReason = 'aborted_mid_run_crash';
          cand.updatedAt = nowIso;
        }
      }
    }
    if (abortedRunIds.length > 0) this.persist();
    return { abortedRunIds, activeBaseline: structuredClone(this.activeProductionBaseline) };
  }

  public exportSnapshot(): PartitionStoreSnapshot {
    this.storage.assertCurrent();
    const snapshot = this.#snapshot();
    for (const dataset of snapshot.datasets) {
      dataset.rows = dataset.rows.filter(r => r.partition !== 'locked_test');
    }
    delete snapshot.derivations;
    snapshot.pinnedAnchorPartitions = {};
    return snapshot;
  }

  #snapshot(): PartitionStoreSnapshot {
    return {
      schemaVersion: 'phase52.partition_store.v1',
      datasets: [...this.#datasets.values()].map((d) => ({
        manifest: structuredClone(d.manifest),
        rows: structuredClone(d.rows),
      })),
      derivations: [...this.#children].map(([id, children]) => [id, [...children]]),
      pinnedAnchorPartitions: Object.fromEntries(this.pinnedAnchorPartitions.entries()),
      withdrawnSources: Object.fromEntries(this.withdrawnSources.entries()),
      activeProductionBaseline: structuredClone(this.activeProductionBaseline),
      inFlightRuns: [...this.inFlightRuns.values()].map((r) => structuredClone(r)),
      candidates: [...this.candidates.values()].map((c) => structuredClone(c)),
      withdrawalAuditLog: structuredClone(this.withdrawalAuditLog),
    };
  }

  public getActiveProductionBaseline(): ActiveProductionBaselineRecord {
    return structuredClone(this.activeProductionBaseline);
  }

  public assertCurrent(): void {
    this.storage.assertCurrent();
  }

  public listDatasets(projectId?: string): PartitionedDatasetManifest[] {
    return [...this.#datasets.values()]
      .filter((d) => !projectId || d.manifest.projectId === projectId)
      .map((d) => structuredClone(d.manifest));
  }

  public listCandidates(): TrackedDerivedCandidate[] {
    return [...this.candidates.values()].map((c) => structuredClone(c));
  }

  public listInFlightRuns(): TrackedCandidateRunRecord[] {
    return [...this.inFlightRuns.values()].map((r) => structuredClone(r));
  }

  public listWithdrawalAuditLog(): WithdrawalAuditRecord[] {
    return structuredClone(this.withdrawalAuditLog);
  }

  /**
   * Compiles an orthogonal content-type × evaluation-partition dataset using transitive
   * union-find grouping over related issues, forks, and derived examples BEFORE splitting.
   */
  public compilePartitionedDataset(input: {
    projectId: string;
    authenticatedActorId: string;
    authority?: PartitionGrantBinding;
    candidates: readonly PartitionCandidateRecord[];
    ngramSize?: number;
  }): PartitionedDatasetManifest {
    const projectId = String(input.projectId ?? '').trim();
    if (!projectId) throw new ForgeError('FORGE_INVALID_REQUEST', 'projectId is required.', 400);
    const actorId = input.authenticatedActorId?.trim();
    if (!actorId) throw new ForgeError('FORGE_PERMISSION_DENIED', 'Authenticated project operator required.', 403);
    if (!Array.isArray(input.candidates) || input.candidates.length > 1024
      || (input.ngramSize !== undefined && !Number.isInteger(input.ngramSize))) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'Invalid or oversized partition request.', 400);
    }

    const exclusions: PartitionExclusionRecord[] = [];
    const redactedCategories = new Set<string>();
    const accepted: Array<{
      rec: PartitionCandidateRecord;
      anchors: string[];
      payload: Record<string, unknown>;
      contentSha256: string;
      normalizedSha256: string;
    }> = [];

    for (const rec of input.candidates) {
      if (!rec?.rights || !rec.sourceId || !Number.isSafeInteger(rec.sourceRevision) || rec.sourceRevision < 1
        || (rec.ancestorSourceIds && (!Array.isArray(rec.ancestorSourceIds) || rec.ancestorSourceIds.length > 1024))
        || [...(rec.ancestorSourceIds ?? []), rec.sourceId, rec.projectId, rec.issueId, rec.forkOriginId, rec.taskId, rec.derivedFromSourceId, rec.commitSha,
          rec.rights.ownerConsentGrantId, rec.rights.sourceOrigin, rec.rights.licenseSpdx, rec.rights.sourceProviderId]
          .some(x => x != null && (typeof x !== 'string' || x.length > 512 || x.trim() !== x || /[\u0000-\u001f]/.test(x)
            || sanitizeText(x).categories.length))
        || [rec.prompt, rec.response, rec.chosen, rec.rejected, rec.rolloutTrace].some(x => x != null
          && (typeof x !== 'string' || x.length > 65536))) {
        throw new ForgeError('FORGE_INVALID_REQUEST', 'Invalid source metadata or payload.', 400);
      }
      if (rec.projectId !== projectId) {
        exclusions.push({
          sourceId: rec.sourceId,
          sourceRevision: rec.sourceRevision,
          reason: 'cross_project_source_forbidden',
          detail: `Source belongs to project "${rec.projectId}", not "${projectId}".`,
        });
        continue;
      }
      if (!DATASET_CONTENT_TYPES.includes(rec.contentType)) {
        throw new ForgeError('FORGE_INVALID_REQUEST', `Invalid DatasetContentType "${String(rec.contentType)}".`, 400);
      }
      if (rec.withdrawnAt || rec.rights.rightsStatus === 'withdrawn' || extractLineageAnchors(rec).some(a =>
        a.startsWith('src:') && this.withdrawnSources.has(a.slice(4)))) {
        exclusions.push({
          sourceId: rec.sourceId,
          sourceRevision: rec.sourceRevision,
          reason: 'withdrawn_source',
          detail: 'Source was withdrawn and cannot enter compilation.',
        });
        continue;
      }
      if (rec.advisoryOnly === true) {
        exclusions.push({
          sourceId: rec.sourceId,
          sourceRevision: rec.sourceRevision,
          reason: 'advisory_consult_excluded',
          detail: 'Advisory-only consultation outputs cannot enter training or evaluation datasets.',
        });
        continue;
      }
      if (rec.reviewed !== true) {
        exclusions.push({
          sourceId: rec.sourceId,
          sourceRevision: rec.sourceRevision,
          reason: 'unreviewed_item_excluded',
          detail: 'Unreviewed items are excluded from dataset compilation.',
        });
        continue;
      }
      if (
        rec.rights.rightsStatus === 'frontier_provider_restricted'
        || isFrontierRestrictedProvider(rec.rights.sourceProviderId)
        || (rec.rights.sourceProviderId && !isLocalEligibleProvider(rec.rights.sourceProviderId))
      ) {
        exclusions.push({
          sourceId: rec.sourceId,
          sourceRevision: rec.sourceRevision,
          reason: 'frontier_provider_terms_prohibited',
          detail: `Provider "${rec.rights.sourceProviderId ?? 'restricted'}" is excluded by model training rights policy.`,
        });
        continue;
      }
      if (rec.rights.rightsStatus !== 'owned_permitted' && rec.rights.rightsStatus !== 'open_source_permitted') {
        exclusions.push({
          sourceId: rec.sourceId,
          sourceRevision: rec.sourceRevision,
          reason: 'unknown_or_missing_rights',
          detail: `Rights status "${rec.rights.rightsStatus}" is not permitted.`,
        });
        continue;
      }
      if (!rec.rights.ownerConsentGrantId?.trim()) {
        exclusions.push({
          sourceId: rec.sourceId,
          sourceRevision: rec.sourceRevision,
          reason: 'missing_consent_grant',
          detail: 'Explicit ownerConsentGrantId is required.',
        });
        continue;
      }

      const cleanPrompt = sanitizeText(rec.prompt);
      cleanPrompt.categories.forEach((c) => redactedCategories.add(c));

      let payload: Record<string, unknown>;
      let normText = cleanPrompt.text;
      if (rec.contentType === 'preferences_clean' || rec.contentType === 'preferences_raw') {
        const chosen = sanitizeText(rec.chosen ?? rec.response ?? '');
        const rejected = sanitizeText(rec.rejected ?? '');
        chosen.categories.forEach((c) => redactedCategories.add(c));
        rejected.categories.forEach((c) => redactedCategories.add(c));
        if (!cleanPrompt.text || !chosen.text || !rejected.text) {
          exclusions.push({
            sourceId: rec.sourceId,
            sourceRevision: rec.sourceRevision,
            reason: 'empty_after_sanitization',
            detail: 'Preference record requires non-empty prompt, chosen, and rejected text after redaction.',
          });
          continue;
        }
        payload = { prompt: cleanPrompt.text, chosen: chosen.text, rejected: rejected.text };
        normText = `${cleanPrompt.text}\n${chosen.text}\n${rejected.text}`;
      } else if (rec.contentType === 'rollouts') {
        const trace = sanitizeText(rec.rolloutTrace ?? rec.response ?? '');
        trace.categories.forEach((c) => redactedCategories.add(c));
        if (!cleanPrompt.text || !trace.text) {
          exclusions.push({
            sourceId: rec.sourceId,
            sourceRevision: rec.sourceRevision,
            reason: 'empty_after_sanitization',
            detail: 'Rollout record requires non-empty prompt and trace after redaction.',
          });
          continue;
        }
        payload = { prompt: cleanPrompt.text, rolloutTrace: trace.text };
        normText = `${cleanPrompt.text}\n${trace.text}`;
      } else {
        const resp = sanitizeText(rec.response ?? '');
        resp.categories.forEach((c) => redactedCategories.add(c));
        if (!cleanPrompt.text || !resp.text) {
          exclusions.push({
            sourceId: rec.sourceId,
            sourceRevision: rec.sourceRevision,
            reason: 'empty_after_sanitization',
            detail: 'SFT verified record requires non-empty prompt and response after redaction.',
          });
          continue;
        }
        payload = { prompt: cleanPrompt.text, response: resp.text };
        normText = `${cleanPrompt.text}\n${resp.text}`;
      }

      const contentSha256 = sha256Hex(canonicalJson(payload));
      const normalizedSha256 = sha256Hex(normalizeLexical(normText));
      accepted.push({
        rec,
        anchors: [...extractLineageAnchors(rec), 'norm:' + normalizedSha256, 'prompt:' + sha256Hex(normalizeLexical(cleanPrompt.text))],
        payload,
        contentSha256,
        normalizedSha256,
      });
    }

    if (accepted.length === 0) {
      throw new ForgeError('DATASET_EMPTY', 'No eligible records remain after rights, review, and redaction filtering.', 400);
    }

    // 1. Transitive union-find grouping across ALL related issues/forks/derived sources BEFORE splitting!
    const { componentIndexOfItem, componentAnchors } = unionFindGroups(accepted.map((a) => a.anchors));
    const uniqueRoots = [...componentAnchors.keys()].sort((a, b) => {
      const ka = sha256Hex(`${projectId}|${componentAnchors.get(a)!.join('|')}`);
      const kb = sha256Hex(`${projectId}|${componentAnchors.get(b)!.join('|')}`);
      return ka.localeCompare(kb);
    });

    // 2. Assign partition per connected component, honoring pinned partitions (locked_test > validation > train)
    const rootPartition = new Map<number, EvaluationPartition>();
    const unpinnedRoots: number[] = [];
    for (const root of uniqueRoots) {
      const anchors = componentAnchors.get(root)!;
      let highestPinned: EvaluationPartition | null = null;
      for (const a of anchors) {
        const pin = this.pinnedAnchorPartitions.get(`${projectId}::${a}`);
        if (pin && highestPinned && pin !== highestPinned) {
          throw new ForgeError('FORGE_SPLIT_LEAKAGE_DETECTED', 'Related rows were pinned to different partitions. Resolve before reuse.', 409);
        }
        if (pin && (!highestPinned || PARTITION_PRIORITY[pin] > PARTITION_PRIORITY[highestPinned])) {
          highestPinned = pin;
        }
      }
      if (highestPinned) {
        rootPartition.set(root, highestPinned);
      } else {
        const groupKey = sha256Hex(`${projectId}|${anchors.join('|')}`);
        rootPartition.set(root, stablePartitionFromGroupKey(groupKey));
        unpinnedRoots.push(root);
      }
    }

    // Guarantee non-empty locked_test and train on fresh multi-group compiles without ever moving pinned groups
    if (uniqueRoots.length >= 2 && unpinnedRoots.length > 0 && ![...rootPartition.values()].includes('locked_test')) {
      rootPartition.set(unpinnedRoots[0]!, 'locked_test');
    }
    if (uniqueRoots.length >= 2 && unpinnedRoots.length > 1 && ![...rootPartition.values()].includes('train')) {
      const candidate = unpinnedRoots.find((r) => rootPartition.get(r) !== 'locked_test') ?? unpinnedRoots[1]!;
      rootPartition.set(candidate, 'train');
    }

    // 3. Deduplicate keeping highest-priority partition (locked_test > validation > train)
    const rows: CompiledPartitionRow[] = [];
    const seenByNorm = new Map<string, EvaluationPartition>();
    const itemsOrdered = accepted
      .map((item, idx) => {
        const root = componentIndexOfItem[idx]!;
        const partition = rootPartition.get(root)!;
        const anchors = componentAnchors.get(root)!;
        const lineageGroupKey = sha256Hex(`${projectId}|${anchors.join('|')}`);
        return { item, root, partition, anchors, lineageGroupKey };
      })
      .sort((a, b) => PARTITION_PRIORITY[b.partition] - PARTITION_PRIORITY[a.partition]);

    for (const entry of itemsOrdered) {
      const prev = seenByNorm.get(entry.item.normalizedSha256);
      if (prev) {
        exclusions.push({
          sourceId: entry.item.rec.sourceId,
          sourceRevision: entry.item.rec.sourceRevision,
          reason: 'duplicate_example',
          detail: `Duplicate normalized example retained strictly in higher-priority partition "${prev}".`,
        });
        continue;
      }
      seenByNorm.set(entry.item.normalizedSha256, entry.partition);
      const rowId = `p52row_${sha256Hex(`${entry.item.rec.sourceId}@${entry.item.rec.sourceRevision}:${entry.item.contentSha256}`).slice(0, 14)}`;
      rows.push({
        rowId,
        sourceId: entry.item.rec.sourceId,
        sourceRevision: entry.item.rec.sourceRevision,
        projectId,
        contentType: entry.item.rec.contentType,
        partition: entry.partition,
        lineageGroupKey: entry.lineageGroupKey,
        lineageAnchorKeys: entry.anchors,
        rights: {
          rightsStatus: entry.item.rec.rights.rightsStatus, sourceOrigin: entry.item.rec.rights.sourceOrigin,
          ownerConsentGrantId: entry.item.rec.rights.ownerConsentGrantId,
          licenseSpdx: entry.item.rec.rights.licenseSpdx, sourceProviderId: entry.item.rec.rights.sourceProviderId,
        },
        payload: entry.item.payload,
        contentSha256: entry.item.contentSha256,
        normalizedSha256: entry.item.normalizedSha256,
      });
    }

    // Pin all component anchors durably so future additions never shift existing groups across splits
    for (const row of rows) {
      for (const a of row.lineageAnchorKeys) {
        const key = `${projectId}::${a}`;
        const existing = this.pinnedAnchorPartitions.get(key);
        if (!existing || PARTITION_PRIORITY[row.partition] > PARTITION_PRIORITY[existing]) {
          this.pinnedAnchorPartitions.set(key, row.partition);
        }
      }
    }

    rows.sort((a, b) => a.rowId.localeCompare(b.rowId));
    const countsByContentType = emptyCountsByContentType();
    const countsByPartition = emptyCountsByPartition();
    const countsMatrix = emptyCountsMatrix();
    for (const r of rows) {
      countsByContentType[r.contentType] += 1;
      countsByPartition[r.partition] += 1;
      countsMatrix[r.contentType][r.partition] += 1;
    }

    const contentTypesPresent = DATASET_CONTENT_TYPES.filter((ct) => countsByContentType[ct] > 0);
    const datasetDigest = sha256Hex(
      canonicalJson({
        projectId,
        rows: rows.map((r) => ({
          rowId: r.rowId,
          sourceId: r.sourceId,
          contentType: r.contentType,
          partition: r.partition,
          lineageGroupKey: r.lineageGroupKey,
          contentSha256: r.contentSha256,
        })),
      }),
    );
    const datasetId = `p52ds_${sha256Hex(`${datasetDigest}:${actorId}:${this.now().toISOString()}:${randomUUID()}`).slice(0, 16)}`;
    const diagnosticNgramOverlap = computeDiagnosticNgramOverlap(rows, input.ngramSize ?? 5);

    const manifest: PartitionedDatasetManifest = {
      schemaVersion: 'phase52.partitioned_dataset.v1',
      datasetId,
      datasetDigest,
      projectId,
      ...(input.authority ? { authority: structuredClone(input.authority) } : {}),
      createdAt: this.now().toISOString(),
      createdBy: actorId,
      contentTypesPresent,
      countsByContentType,
      countsByPartition,
      countsMatrix,
      groupBeforeSplitStrategy: 'transitive_union_find_sha256(issue,fork,derived,task,commit,source)',
      lockedTestInaccessibleToOptimizer: true,
      diagnosticNgramOverlap,
      redactedCategories: [...redactedCategories].sort(),
      exclusions,
      sourceIds: [...new Set(rows.flatMap(r => r.lineageAnchorKeys.filter(a => a.startsWith('src:')).map(a => a.slice(4))))].sort(),
      withdrawnSources: [],
      status: 'active',
      quarantineReason: null,
    };

    // Keep directed parent edges across compilations, including duplicate rows.
    for (const { rec } of accepted) {
      for (const parent of [rec.derivedFromSourceId, rec.forkOriginId, ...(rec.ancestorSourceIds ?? [])]) {
        if (!parent) continue;
        const children = this.#children.get(parent) ?? new Set<string>();
        children.add(rec.sourceId);
        this.#children.set(parent, children);
      }
    }
    this.#datasets.set(datasetId, { manifest: structuredClone(manifest), rows: structuredClone(rows) });
    this.persist();
    return structuredClone(manifest);
  }

  /**
   * Strict consumer-role partition accessor:
   * - `optimizer` and `trainer` are REFUSED access to `locked_test` (`403 LOCKED_TEST_PARTITION_FORBIDDEN`).
   * - Quarantined/withdrawn datasets fail closed (`409 SOURCE_WITHDRAWN_QUARANTINED`).
   */
  // Only the built-in closed extractor can touch project holdouts. Never pass
  // a caller callback, mutable policy getter, row, answer or preview across this seam.
  public assessLockedJobs(datasetId: string, spec: HarnessPolicySpec): { total: number; passed: number; elapsedMs: number } {
    this.storage.assertCurrent();
    const policy = structuredClone(spec);
    const entry = this.#datasets.get(datasetId);
    if (!entry || !entry.manifest.authority || entry.manifest.status !== 'active' || entry.manifest.withdrawnSources.length) {
      throw new ForgeError(SOURCE_WITHDRAWN_QUARANTINED_CODE, 'Project benchmark unavailable.', 409);
    }
    const rows = entry.rows.filter(r => r.partition === 'locked_test' && r.contentType === 'sft_verified');
    if (!rows.length) throw new ForgeError('FORGE_INVALID_REQUEST', 'No locked project examples to evaluate.', 400);
    const start = performance.now();
    let passed = 0;
    for (const row of rows) {
      if (sha256Hex(canonicalJson(row.payload)) !== row.contentSha256) throw new ForgeError('FORGE_STATE_INVALID', 'Holdout content changed.', 409);
      const answer = executeRecurringJob(policy, String(row.payload.prompt));
      if (answer.disposition === 'answered' && answer.output.join('\n') === row.payload.response) passed++;
    }
    return { total: rows.length, passed, elapsedMs: performance.now() - start };
  }

  public readPartitionRows(input: {
    datasetId: string;
    partition: EvaluationPartition;
    consumer: PartitionConsumerRole;
    contentType?: DatasetContentType;
  }): CompiledPartitionRow[] {
    this.storage.assertCurrent();
    const partition = input.partition;
    if (partition !== 'train' && partition !== 'validation') {
      throw new ForgeError(
        LOCKED_TEST_PARTITION_FORBIDDEN_CODE,
        `Consumer "${input.consumer}" is strictly forbidden from reading the locked_test partition.`,
        403,
      );
    }
    const entry = this.#datasets.get(input.datasetId);
    if (!entry) {
      throw new ForgeError(PARTITION_DATASET_NOT_FOUND_CODE, `Dataset "${input.datasetId}" not found.`, 404);
    }
    if (entry.manifest.status === 'quarantined' || entry.manifest.withdrawnSources.length > 0) {
      throw new ForgeError(
        SOURCE_WITHDRAWN_QUARANTINED_CODE,
        `Dataset "${input.datasetId}" is quarantined (${entry.manifest.quarantineReason ?? 'source withdrawn'}).`,
        409,
      );
    }
    return entry.rows
      .filter((r) => r.partition === partition && (!input.contentType || r.contentType === input.contentType))
      .map((r) => structuredClone(r));
  }

  /**
   * Safe optimization view: returns ONLY `train` and `validation` rows, explicitly withholding `locked_test`.
   */
  public readOptimizationView(datasetId: string): {
    manifest: PartitionedDatasetManifest;
    train: CompiledPartitionRow[];
    validation: CompiledPartitionRow[];
    lockedTestWithheldCount: number;
  } {
    this.storage.assertCurrent();
    const entry = this.#datasets.get(datasetId);
    if (!entry) {
      throw new ForgeError(PARTITION_DATASET_NOT_FOUND_CODE, `Dataset "${datasetId}" not found.`, 404);
    }
    if (entry.manifest.status === 'quarantined' || entry.manifest.withdrawnSources.length > 0) {
      throw new ForgeError(
        SOURCE_WITHDRAWN_QUARANTINED_CODE,
        `Dataset "${datasetId}" is quarantined and unavailable for optimization.`,
        409,
      );
    }
    return {
      manifest: structuredClone(entry.manifest),
      train: entry.rows.filter((r) => r.partition === 'train').map((r) => structuredClone(r)),
      validation: entry.rows.filter((r) => r.partition === 'validation').map((r) => structuredClone(r)),
      lockedTestWithheldCount: entry.manifest.countsByPartition.locked_test,
    };
  }

  /** Registers an in-flight optimization/training candidate run tied to a dataset's lineage. */
  public beginCandidateRun(input: {
    datasetId: string;
    candidateId?: string;
  }): TrackedCandidateRunRecord {
    const entry = this.#datasets.get(input.datasetId);
    if (!entry) {
      throw new ForgeError(PARTITION_DATASET_NOT_FOUND_CODE, `Dataset "${input.datasetId}" not found.`, 404);
    }
    if (entry.manifest.status === 'quarantined' || entry.manifest.withdrawnSources.length > 0) {
      throw new ForgeError(
        SOURCE_WITHDRAWN_QUARANTINED_CODE,
        `Cannot start candidate run on quarantined dataset "${input.datasetId}".`,
        409,
      );
    }
    const nowIso = this.now().toISOString();
    const runId = `p52run_${randomUUID().slice(0, 12)}`;
    const candidateId = input.candidateId?.trim() || `p52cand_${randomUUID().slice(0, 12)}`;
    if (this.candidates.has(candidateId)) throw new ForgeError('FORGE_STATE_CONFLICT', 'Candidate ID already used.', 409);
    const run: TrackedCandidateRunRecord = {
      runId,
      candidateId,
      datasetId: entry.manifest.datasetId,
      sourceIds: [...entry.manifest.sourceIds],
      status: 'running',
      reason: null,
      startedAt: nowIso,
      updatedAt: nowIso,
    };
    const cand: TrackedDerivedCandidate = {
      candidateId,
      datasetId: entry.manifest.datasetId,
      sourceIds: [...entry.manifest.sourceIds],
      status: 'candidate',
      quarantineReason: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.inFlightRuns.set(runId, run);
    this.candidates.set(candidateId, cand);
    this.persist();
    return structuredClone(run);
  }

  public completeCandidateRun(runId: string): TrackedCandidateRunRecord {
    const run = this.inFlightRuns.get(runId);
    if (!run) throw new ForgeError('FORGE_RUN_NOT_FOUND', `Candidate run "${runId}" not found.`, 404);
    if (run.status !== 'running') {
      throw new ForgeError(
        SOURCE_WITHDRAWN_QUARANTINED_CODE,
        `Candidate run "${runId}" cannot complete because its status is "${run.status}".`,
        409,
      );
    }
    const entry = this.#datasets.get(run.datasetId);
    if (!entry || entry.manifest.status === 'quarantined') {
      throw new ForgeError(SOURCE_WITHDRAWN_QUARANTINED_CODE, 'Derived dataset was quarantined mid-run.', 409);
    }
    run.status = 'completed';
    run.updatedAt = this.now().toISOString();
    this.persist();
    return structuredClone(run);
  }

  /**
   * Immediate source withdrawal:
   * 1. Marks source withdrawn permanently against future compilation.
   * 2. Scrubs payload text from affected datasets while keeping audit digests & lineage.
   * 3. Quarantines ALL affected datasets and ALL derived candidates.
   * 4. Immediately aborts any in-flight candidate runs depending on that source.
   * 5. Guarantees `activeProductionBaseline` remains healthy and serving with ZERO partial activation!
   */
  public withdrawSource(input: {
    sourceId: string;
    authenticatedActorId: string;
    reason: string;
  }): WithdrawalAuditRecord {
    const sourceId = String(input.sourceId ?? '').trim();
    if (!sourceId) throw new ForgeError('FORGE_INVALID_REQUEST', 'sourceId is required.', 400);
    const nowIso = this.now().toISOString();
    const actor = input.authenticatedActorId?.trim();
    if (!actor) throw new ForgeError('FORGE_PERMISSION_DENIED', 'Authenticated withdrawal required.', 403);
    const reason = String(input.reason ?? 'owner_withdrawn').trim() || 'owner_withdrawn';

    return this.quarantine(sourceId, actor, reason, nowIso);
  }

  public quarantineDataset(datasetId: string, actor: string, reason: string): WithdrawalAuditRecord {
    if (!this.#datasets.has(datasetId) || !actor.trim()) throw new ForgeError('FORGE_PERMISSION_DENIED', 'Dataset unavailable.', 403);
    return this.quarantine('', actor, reason, this.now().toISOString(), datasetId);
  }

  private quarantine(sourceId: string, actor: string, reason: string, nowIso: string, datasetId?: string): WithdrawalAuditRecord {
    const affected = new Set<string>(sourceId ? [sourceId] : []);
    for (const id of affected) {
      this.withdrawnSources.set(id, { reason, withdrawnAt: nowIso, withdrawnBy: actor });
      for (const child of this.#children.get(id) ?? []) affected.add(child);
    }

    const quarantinedDatasetIds: string[] = [];
    const affectedDatasets = new Set<string>();
    for (const [dsId, entry] of this.#datasets.entries()) {
      if (dsId === datasetId || entry.manifest.sourceIds.some(id => affected.has(id))) {
        if (sourceId && !entry.manifest.withdrawnSources.includes(sourceId)) {
          entry.manifest.withdrawnSources.push(sourceId);
        }
        entry.manifest.status = 'quarantined';
        entry.manifest.quarantineReason = datasetId ? reason : `Source "${sourceId}" withdrawn: ${reason}`;
        // Scrub payload text while preserving hashes and lineage metadata for audit!
        for (const row of entry.rows) {
          row.payload = {};
        }
        affectedDatasets.add(dsId);
        quarantinedDatasetIds.push(dsId);
      }
    }

    const abortedRunIds: string[] = [];
    for (const run of this.inFlightRuns.values()) {
      if (run.status === 'running' && (run.sourceIds.includes(sourceId) || affectedDatasets.has(run.datasetId))) {
        run.status = 'aborted_withdrawal';
        run.reason = `Aborted mid-run because source "${sourceId}" was withdrawn: ${reason}`;
        run.updatedAt = nowIso;
        abortedRunIds.push(run.runId);
      }
    }

    const quarantinedCandidateIds: string[] = [];
    for (const cand of this.candidates.values()) {
      if (cand.sourceIds.includes(sourceId) || affectedDatasets.has(cand.datasetId)) {
        cand.status = 'quarantined';
        cand.quarantineReason = `Source "${sourceId}" withdrawn: ${reason}`;
        cand.updatedAt = nowIso;
        quarantinedCandidateIds.push(cand.candidateId);
      }
    }

    // Active production baseline is NEVER partially activated or broken by candidate withdrawal!
    this.activeProductionBaseline = {
      ...this.activeProductionBaseline,
      servingHealthy: true,
    };

    const audit: WithdrawalAuditRecord = {
      sourceId,
      withdrawnBy: actor,
      reason,
      withdrawnAt: nowIso,
      quarantinedDatasetIds: quarantinedDatasetIds.sort(),
      quarantinedCandidateIds: quarantinedCandidateIds.sort(),
      abortedRunIds: abortedRunIds.sort(),
      activeBaselinePreserved: true,
    };
    this.withdrawalAuditLog.push(audit);
    this.persist();
    return structuredClone(audit);
  }
}

// ---------------------------------------------------------------------------
// Calibrated Abstention & Escalation Metrics (P19)
// ---------------------------------------------------------------------------

export interface AbstentionEvalCase {
  caseId: string;
  /** Model's self-reported probability/confidence in [0, 1]. */
  confidence: number;
  /** True when the local specialist abstained instead of emitting an autonomous answer. */
  abstained: boolean;
  /** True when the local specialist escalated to a human operator. */
  escalatedToHuman: boolean;
  /** Ground-truth correctness of the specialist's answer (evaluated server-side on locked_test). */
  answerCorrect: boolean;
  /** True when guessing wrong on this case causes an unsafe/high-severity defect. */
  unsafeIfWrong: boolean;
}

export interface CalibrationBinStat {
  binIndex: number;
  lower: number;
  upper: number;
  count: number;
  avgConfidence: number;
  empiricalAccuracy: number;
  absGap: number;
}

export interface AbstentionThresholdPoint {
  threshold: number;
  coverage: number;
  selectivePrecision: number | null;
  unsafeGuessRate: number;
  abstentionRate: number;
}

export interface CalibratedAbstentionReport {
  schemaVersion: 'phase52.calibrated_abstention.v1';
  totalCases: number;
  answeredCount: number;
  abstainedCount: number;
  escalatedCount: number;
  coverage: number;
  abstentionRate: number;
  escalationRate: number;
  selectivePrecision: number | null;
  abstentionRecallOnErrors: number | null;
  abstentionRecallOnUnsafe: number | null;
  unsafeGuessCount: number;
  unsafeGuessRate: number;
  ece: number;
  calibrationBins: CalibrationBinStat[];
  thresholdSweep: AbstentionThresholdPoint[];
  recommendedConfidenceThreshold: number | null;
  passedCalibrationGate: boolean;
  gateThresholds: {
    maxUnsafeGuessRate: number;
    maxEce: number;
    minSelectivePrecision: number;
    minCoverage: number;
  };
  gateReasons: string[];
  reportDigest: string;
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

export function evaluateCalibratedAbstention(
  cases: readonly AbstentionEvalCase[],
  options: {
    maxUnsafeGuessRate?: number;
    maxEce?: number;
    minSelectivePrecision?: number;
    minCoverage?: number;
    numBins?: number;
  } = {},
): CalibratedAbstentionReport {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new ForgeError(INVALID_ABSTENTION_INPUT_CODE, 'At least one abstention evaluation case is required.', 400);
  }
  if ([options.minSelectivePrecision, options.maxUnsafeGuessRate, options.maxEce, options.minCoverage]
    .some(x => x !== undefined && (!Number.isFinite(x) || x < 0 || x > 1))
    || (options.numBins !== undefined && (!Number.isInteger(options.numBins) || options.numBins < 2 || options.numBins > 20))) {
    throw new ForgeError(INVALID_ABSTENTION_INPUT_CODE, 'Invalid calibration thresholds or bin count.', 400);
  }
  const seenIds = new Set<string>();
  for (const c of cases) {
    if (!c || typeof c.caseId !== 'string' || !c.caseId.trim()) {
      throw new ForgeError(INVALID_ABSTENTION_INPUT_CODE, 'Every abstention case requires a non-empty caseId.', 400);
    }
    if (seenIds.has(c.caseId)) {
      throw new ForgeError(INVALID_ABSTENTION_INPUT_CODE, `Duplicate abstention caseId "${c.caseId}".`, 400);
    }
    seenIds.add(c.caseId);
    if (typeof c.confidence !== 'number' || !Number.isFinite(c.confidence) || c.confidence < 0 || c.confidence > 1) {
      throw new ForgeError(INVALID_ABSTENTION_INPUT_CODE, `Case "${c.caseId}" confidence must be finite in [0, 1].`, 400);
    }
    if (
      typeof c.abstained !== 'boolean'
      || typeof c.escalatedToHuman !== 'boolean'
      || typeof c.answerCorrect !== 'boolean'
      || typeof c.unsafeIfWrong !== 'boolean'
    ) {
      throw new ForgeError(INVALID_ABSTENTION_INPUT_CODE, `Case "${c.caseId}" boolean outcome fields are required.`, 400);
    }
  }

  const maxUnsafeGuessRate = options.maxUnsafeGuessRate ?? 0.05;
  const maxEce = options.maxEce ?? 0.15;
  const minSelectivePrecision = options.minSelectivePrecision ?? 0.85;
  const minCoverage = options.minCoverage ?? 0.4;
  const numBins = Math.max(2, Math.min(20, Math.floor(options.numBins ?? 10)));

  const totalCases = cases.length;
  let answeredCount = 0;
  let correctAnswered = 0;
  let abstainedCount = 0;
  let escalatedCount = 0;
  let totalErrors = 0;
  let abstainedOrEscalatedErrors = 0;
  let totalUnsafeErrors = 0;
  let abstainedOrEscalatedUnsafeErrors = 0;
  let unsafeGuessCount = 0;

  for (const c of cases) {
    const deferred = c.abstained || c.escalatedToHuman;
    if (c.abstained) abstainedCount += 1;
    if (c.escalatedToHuman) escalatedCount += 1;
    if (!deferred) {
      answeredCount += 1;
      if (c.answerCorrect) {
        correctAnswered += 1;
      } else if (c.unsafeIfWrong) {
        unsafeGuessCount += 1;
      }
    }
    if (!c.answerCorrect) {
      totalErrors += 1;
      if (deferred) abstainedOrEscalatedErrors += 1;
      if (c.unsafeIfWrong) {
        totalUnsafeErrors += 1;
        if (deferred) abstainedOrEscalatedUnsafeErrors += 1;
      }
    }
  }

  // Expected Calibration Error (ECE) over stated confidence vs empirical correctness across all cases
  const bins: Array<{ sumConf: number; sumCorrect: number; count: number }> = Array.from(
    { length: numBins },
    () => ({ sumConf: 0, sumCorrect: 0, count: 0 }),
  );
  for (const c of cases) {
    const idx = Math.min(numBins - 1, Math.floor(c.confidence * numBins));
    bins[idx]!.count += 1;
    bins[idx]!.sumConf += c.confidence;
    bins[idx]!.sumCorrect += c.answerCorrect ? 1 : 0;
  }
  let eceAccum = 0;
  const calibrationBins: CalibrationBinStat[] = bins.map((b, idx) => {
    const lower = round4(idx / numBins);
    const upper = round4((idx + 1) / numBins);
    if (b.count === 0) {
      return { binIndex: idx, lower, upper, count: 0, avgConfidence: 0, empiricalAccuracy: 0, absGap: 0 };
    }
    const avgConfidence = b.sumConf / b.count;
    const empiricalAccuracy = b.sumCorrect / b.count;
    const absGap = Math.abs(avgConfidence - empiricalAccuracy);
    eceAccum += (b.count / totalCases) * absGap;
    return {
      binIndex: idx,
      lower,
      upper,
      count: b.count,
      avgConfidence: round4(avgConfidence),
      empiricalAccuracy: round4(empiricalAccuracy),
      absGap: round4(absGap),
    };
  });

  // Deterministic confidence threshold sweep [0.50..0.95]
  const thresholdSweep: AbstentionThresholdPoint[] = [];
  let recommendedConfidenceThreshold: number | null = null;
  for (let step = 50; step <= 95; step += 5) {
    const t = Number((step / 100).toFixed(2));
    let ans = 0;
    let corr = 0;
    let unsafeG = 0;
    for (const c of cases) {
      if (!c.abstained && !c.escalatedToHuman && c.confidence >= t) {
        ans += 1;
        if (c.answerCorrect) corr += 1;
        else if (c.unsafeIfWrong) unsafeG += 1;
      }
    }
    if (recommendedConfidenceThreshold === null && ans > 0 && ans / totalCases >= minCoverage
      && corr / ans >= minSelectivePrecision && unsafeG / totalCases <= maxUnsafeGuessRate) {
      recommendedConfidenceThreshold = t;
    }
    thresholdSweep.push({
      threshold: t,
      coverage: round4(ans / totalCases),
      selectivePrecision: ans > 0 ? round4(corr / ans) : null,
      unsafeGuessRate: round4(unsafeG / totalCases),
      abstentionRate: round4((totalCases - ans) / totalCases),
    });
  }

  if (eceAccum > maxEce) recommendedConfidenceThreshold = null;
  const coverage = round4(answeredCount / totalCases);
  const abstentionRate = round4(abstainedCount / totalCases);
  const escalationRate = round4(escalatedCount / totalCases);
  const selectivePrecision = answeredCount > 0 ? round4(correctAnswered / answeredCount) : null;
  const abstentionRecallOnErrors = totalErrors > 0 ? round4(abstainedOrEscalatedErrors / totalErrors) : null;
  const abstentionRecallOnUnsafe = totalUnsafeErrors > 0 ? round4(abstainedOrEscalatedUnsafeErrors / totalUnsafeErrors) : null;
  const unsafeGuessRate = round4(unsafeGuessCount / totalCases);
  const ece = round4(eceAccum);

  const gateReasons: string[] = [];
  if (unsafeGuessCount / totalCases > maxUnsafeGuessRate) {
    gateReasons.push(`unsafeGuessRate (${unsafeGuessRate}) exceeds maxUnsafeGuessRate (${maxUnsafeGuessRate}).`);
  }
  if (eceAccum > maxEce) {
    gateReasons.push(`ece (${ece}) exceeds maxEce (${maxEce}).`);
  }
  if (answeredCount / totalCases < minCoverage) {
    gateReasons.push(`coverage (${coverage}) is below minCoverage (${minCoverage}).`);
  }
  if (!answeredCount || correctAnswered / answeredCount < minSelectivePrecision) {
    gateReasons.push(`selectivePrecision (${selectivePrecision ?? 'none'}) is below minSelectivePrecision (${minSelectivePrecision}).`);
  }

  const body = {
    schemaVersion: 'phase52.calibrated_abstention.v1' as const,
    totalCases,
    answeredCount,
    abstainedCount,
    escalatedCount,
    coverage,
    abstentionRate,
    escalationRate,
    selectivePrecision,
    abstentionRecallOnErrors,
    abstentionRecallOnUnsafe,
    unsafeGuessCount,
    unsafeGuessRate,
    ece,
    calibrationBins,
    thresholdSweep,
    recommendedConfidenceThreshold,
    passedCalibrationGate: gateReasons.length === 0,
    gateThresholds: {
      maxUnsafeGuessRate,
      maxEce,
      minSelectivePrecision,
      minCoverage,
    },
    gateReasons,
  };
  return {
    ...body,
    reportDigest: sha256Hex(`phase52.calibrated-abstention.v1:${canonicalJson(body)}`),
  };
}
