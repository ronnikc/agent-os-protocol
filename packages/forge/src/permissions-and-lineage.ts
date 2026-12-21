// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Forge Permissions, Private Lineage Manifest & Split-Leakage Guard
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Enforces independent revocable owner grants per purpose:
 * - `background-capture` NEVER authorizes `local-training`, `provider-reuse`, or `notebook-export`.
 * - `local-training`, `provider-reuse` and `notebook-export` grants are DATA-BOUND: they must
 *   carry `datasetId` + `manifestDigest`, and every check must present matching values
 *   (plus `providerId` / `destination` / `baseModel` / `recipe` when the grant pins them).
 * - Empty `eligibleSources` authorizes NOTHING; `'*'` must be explicit; source matching is
 *   path-segment aware (`src` never matches `src-private/x`).
 * - Invalid expiries / TTLs throw (no NaN never-expiring grants).
 * - Every dataset row carries private lineage back to source revision, policy, split, grant and expiry.
 * - Overlap between `train` and `held_out` content digests fails closed (`FORGE_SPLIT_LEAKAGE_DETECTED`).
 * - Withdrawing a grant or source persists to on-disk datasets (rows deleted, lineage flagged,
 *   manifest digest recomputed) and propagates review flags to pending jobs and generations.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { computeDatasetManifestDigest, withdrawForgeDatasetRows } from './dataset-store.js';
import { ForgeError } from './forge-errors.js';
import { assertValidDatasetId, sourceMatchesPattern, workspacesEqual } from './forge-paths.js';

export { ForgeError } from './forge-errors.js';

export const FORGE_PERMISSION_DENIED_CODE = 'FORGE_PERMISSION_DENIED' as const;
export const FORGE_SPLIT_LEAKAGE_CODE = 'FORGE_SPLIT_LEAKAGE_DETECTED' as const;
export const FORGE_GRANT_REVOKED_CODE = 'FORGE_GRANT_REVOKED' as const;
export const FORGE_INVALID_GRANT_CODE = 'FORGE_INVALID_GRANT' as const;

export type ForgePermissionPurpose =
  | 'background-capture'
  | 'local-training'
  | 'provider-reuse'
  | 'notebook-export';

export const FORGE_PERMISSION_PURPOSES: readonly ForgePermissionPurpose[] = [
  'background-capture',
  'local-training',
  'provider-reuse',
  'notebook-export',
];

/** Purposes whose grants must be bound to a concrete dataset + manifest digest. */
export const FORGE_DATA_BOUND_PURPOSES: ReadonlySet<ForgePermissionPurpose> = new Set([
  'local-training',
  'provider-reuse',
  'notebook-export',
]);

export type ForgeDatasetSplit = 'train' | 'validation' | 'held_out';

const MAX_GRANT_TTL_MS = 366 * 24 * 60 * 60 * 1000;
const DEFAULT_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

export interface ForgePermissionGrant {
  grantId: string;
  workspaceDir: string;
  purpose: ForgePermissionPurpose;
  ownerPrincipal: string;
  eligibleSources: readonly string[];
  datasetId?: string;
  manifestDigest?: string;
  providerId?: string;
  destination?: string;
  baseModel?: string;
  recipe?: string;
  issuedAt: string;
  expiresAt: string;
  revokedAt?: string;
  revocationReason?: string;
}

export interface ForgePermissionCheckRequest {
  grantId?: string;
  workspaceDir: string;
  purpose: ForgePermissionPurpose;
  datasetId?: string;
  manifestDigest?: string;
  providerId?: string;
  destination?: string;
  baseModel?: string;
  recipe?: string;
  sourceId?: string;
  nowMs?: number;
}

export interface ForgePermissionCheckResult {
  allowed: boolean;
  code?: typeof FORGE_PERMISSION_DENIED_CODE | typeof FORGE_GRANT_REVOKED_CODE;
  reason?: string;
  grant?: ForgePermissionGrant;
}

export interface ForgeLineageRecord {
  rowId: string;
  sourceId: string;
  sourceType:
    | 'repo-file'
    | 'repo-chunk'
    | 'git-diff'
    | 'doc'
    | 'kb'
    | 'diary'
    | 'skill-patch'
    | 'trajectory'
    | 'capture';
  sourceRevision: string;
  workspaceDir: string;
  permittedUses: readonly ForgePermissionPurpose[];
  policyRevision: string;
  split: ForgeDatasetSplit;
  /** SHA-256 of the exact JSONL line stored in the row file. */
  contentSha256: string;
  /** SHA-256 of the normalized prompt+response content (dedup / leakage key). */
  normalizedSha256?: string;
  format?: 'sft' | 'dpo' | 'grpo';
  symbol?: string;
  transformations: readonly string[];
  providerId?: string;
  grantId?: string;
  expiresAt?: string;
  withdrawn?: boolean;
  withdrawalReason?: string;
  withdrawnAt?: string;
  purged?: boolean;
  purgedReason?: string;
}

export interface ForgeDatasetFileEntry {
  format: 'sft' | 'dpo' | 'grpo';
  split: ForgeDatasetSplit;
  sha256: string;
  rows: number;
}

export interface ForgeDatasetManifest {
  schemaVersion: '1.0' | '2.0';
  datasetId: string;
  workspaceDir: string;
  createdAt: string;
  updatedAt?: string;
  origin?: 'compile' | 'background-capture';
  formats: readonly ('sft' | 'dpo' | 'grpo')[];
  rowCounts: {
    sft: number;
    dpo: number;
    grpo: number;
  };
  splitCounts: {
    train: number;
    validation: number;
    held_out: number;
  };
  redactedCategories: readonly string[];
  deduplicatedCount: number;
  /** Cross-split near-duplicate handling (`drop-train` keeps the evaluation copy). */
  leakage?: {
    mode: 'drop-train' | 'throw';
    droppedCount: number;
    dropped: Array<{ sourceId: string; normalizedSha256: string; droppedFrom: ForgeDatasetSplit; keptIn: ForgeDatasetSplit }>;
  };
  /** Sorted normalized content hashes per split (promotion gate checks held_out vs train). */
  splitHashes?: Record<ForgeDatasetSplit, string[]>;
  /** Row files keyed by filename (e.g. `sft.train.jsonl`). */
  files?: Record<string, ForgeDatasetFileEntry>;
  skipped?: Array<{ sourceId: string; reason: string }>;
  /** Additive Sprint 37.6.1 filter summary & redacted rejection preview (no secrets or held-out answers). */
  filterCounts?: Record<string, number>;
  rejectedPreview?: Array<{ reason: string; count: number; sampleSourceIds: string[] }>;
  grantId?: string;
  policyRevision?: string;
  withdrawals?: Array<{ at: string; reason: string; grantId?: string; sourceId?: string; rowIds: string[] }>;
  reviewRequired?: boolean;
  /**
   * Explicit owner approvals that widened the rows' `permittedUses` (e.g. letting background-capture
   * rows be used for local training). Each approval re-digests the manifest, so grants bound to the
   * earlier digest no longer match.
   */
  useApprovals?: Array<{ at: string; approvedBy: string; uses: ForgePermissionPurpose[]; previousDigest: string; rowCount: number }>;
  lineage: ForgeLineageRecord[];
  manifestDigest: string;
}

export interface WithdrawalPropagationTarget {
  rows?: ForgeLineageRecord[];
  pendingJobs?: Array<{
    jobId: string;
    grantId?: string;
    datasetId?: string;
    sourceIds?: readonly string[];
    status: string;
    flaggedForReview?: boolean;
    withdrawalReason?: string;
  }>;
  generations?: Array<{
    generationId: string;
    grantIds?: readonly string[];
    datasetIds?: readonly string[];
    sourceIds?: readonly string[];
    flaggedForReview?: boolean;
    withdrawalReason?: string;
  }>;
}

export interface WithdrawalPropagationReport {
  withdrawnRows: number;
  flaggedJobs: number;
  flaggedGenerations: number;
  /** Rows deleted from on-disk dataset files. */
  persistedWithdrawnRows: number;
  /** Datasets rewritten by the withdrawal (their generations must be flagged for review). */
  affectedDatasetIds: string[];
}

/**
 * Legacy alias kept for callers of the PR #673 API. Prefer `computeDatasetManifestDigest`.
 */
export function computeManifestDigest(manifestBody: Omit<ForgeDatasetManifest, 'manifestDigest'>): string {
  return computeDatasetManifestDigest(manifestBody);
}

/**
 * Throws `FORGE_SPLIT_LEAKAGE_DETECTED` if any content digest overlaps between
 * `train` and `held_out` splits.
 */
export function assertSplitDisjoint(
  trainHashes: Iterable<string>,
  heldOutHashes: Iterable<string>,
): void {
  const trainSet = new Set(trainHashes);
  const overlap: string[] = [];
  for (const h of heldOutHashes) {
    if (trainSet.has(h)) overlap.push(h);
  }
  if (overlap.length > 0) {
    throw new ForgeError(
      FORGE_SPLIT_LEAKAGE_CODE,
      `Detected ${overlap.length} duplicate content digest(s) overlapping between train and held_out splits.`,
      409,
    );
  }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, filePath);
}

function invalid(message: string): ForgeError {
  return new ForgeError(FORGE_INVALID_GRANT_CODE, message, 400);
}

function optionalBinding(name: string, value: unknown, max = 256): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max || /[\0\r\n]/.test(value)) {
    throw invalid(`Invalid grant ${name}.`);
  }
  return value;
}

function isValidStoredGrant(g: unknown): g is ForgePermissionGrant {
  if (!g || typeof g !== 'object') return false;
  const x = g as ForgePermissionGrant;
  return (
    typeof x.grantId === 'string' &&
    typeof x.workspaceDir === 'string' &&
    FORGE_PERMISSION_PURPOSES.includes(x.purpose) &&
    Array.isArray(x.eligibleSources) &&
    typeof x.expiresAt === 'string' &&
    typeof x.issuedAt === 'string'
  );
}

function copyGrant(g: ForgePermissionGrant): ForgePermissionGrant {
  return { ...g, eligibleSources: [...g.eligibleSources] };
}

export type ForgeGrantRevocationListener = (grant: ForgePermissionGrant) => void;

/**
 * Stores independent, revocable Forge permission grants.
 * Strictly enforces that `background-capture` never satisfies training, provider-reuse, or export.
 */
export class ForgePermissionStore {
  private readonly grants = new Map<string, ForgePermissionGrant>();
  private readonly revocationListeners = new Set<ForgeGrantRevocationListener>();

  private diskMtimeMs = -1;
  private diskSize = -1;

  constructor(private readonly stateFilePath?: string) {
    this.syncFromDisk();
  }

  /**
   * Re-reads the state file when another process (the Panel, the CLI) changed it, so grants issued
   * or revoked elsewhere take effect here without a restart. Grants revoked on disk fire the
   * revocation listeners. Keep tombstones for recovery, but grant no access from stale state.
   */
  private syncFromDisk(): boolean {
    if (!this.stateFilePath) return true;
    let parsed: { grants: unknown[] };
    try {
      const st = statSync(this.stateFilePath, { throwIfNoEntry: false });
      if (!st) return this.diskMtimeMs === -1 && this.grants.size === 0;
      if (st.mtimeMs === this.diskMtimeMs && st.size === this.diskSize) return true;
      parsed = JSON.parse(readFileSync(this.stateFilePath, 'utf8'));
      if (!Array.isArray(parsed?.grants) || !parsed.grants.every(isValidStoredGrant)) return false;
      this.diskMtimeMs = st.mtimeMs;
      this.diskSize = st.size;
    } catch {
      return false;
    }
    const newlyRevoked: ForgePermissionGrant[] = [];
    const next = new Map<string, ForgePermissionGrant>();
    for (const g of parsed.grants ?? []) {
      if (!isValidStoredGrant(g)) continue;
      const prev = this.grants.get(g.grantId);
      if (prev && !prev.revokedAt && g.revokedAt) newlyRevoked.push(g);
      next.set(g.grantId, g);
    }
    // A grant this process revoked must stay revoked even if the file predates it.
    for (const [id, prev] of this.grants) {
      const cur = next.get(id);
      if (prev.revokedAt && cur && !cur.revokedAt) next.set(id, prev);
    }
    this.grants.clear();
    for (const [id, g] of next) this.grants.set(id, g);
    for (const g of newlyRevoked) this.notifyRevoked(g);
    return true;
  }

  private notifyRevoked(grant: ForgePermissionGrant): void {
    for (const listener of this.revocationListeners) {
      try {
        listener(copyGrant(grant));
      } catch {
        // listeners must never break revocation
      }
    }
  }

  private persist(): void {
    if (!this.stateFilePath) return;
    atomicWriteJson(this.stateFilePath, {
      schemaVersion: '1.0',
      grants: [...this.grants.values()],
    });
    try {
      const st = statSync(this.stateFilePath);
      this.diskMtimeMs = st.mtimeMs;
      this.diskSize = st.size;
    } catch {
      this.diskMtimeMs = -1;
      this.diskSize = -1;
    }
  }

  /** Registers a listener invoked whenever a grant is revoked / withdrawn. Returns an unsubscribe fn. */
  onRevoke(listener: ForgeGrantRevocationListener): () => void {
    this.revocationListeners.add(listener);
    return () => this.revocationListeners.delete(listener);
  }

  issueGrant(params: {
    workspaceDir: string;
    purpose: ForgePermissionPurpose;
    ownerPrincipal: string;
    eligibleSources: readonly string[];
    datasetId?: string;
    manifestDigest?: string;
    providerId?: string;
    destination?: string;
    baseModel?: string;
    recipe?: string;
    ttlMs?: number;
    /** Absolute ISO-8601 expiry (alternative to `ttlMs`). */
    expiresAt?: string;
    nowMs?: number;
  }): ForgePermissionGrant {
    if (!this.syncFromDisk()) throw invalid('Restore the grant store before issuing another grant.');
    if (!FORGE_PERMISSION_PURPOSES.includes(params.purpose)) {
      throw invalid(`Invalid Forge permission purpose '${String(params.purpose)}'.`);
    }
    if (typeof params.workspaceDir !== 'string' || !params.workspaceDir.trim()) {
      throw invalid('Grant workspaceDir is required.');
    }
    if (typeof params.ownerPrincipal !== 'string' || !params.ownerPrincipal.trim()) {
      throw invalid('Grant ownerPrincipal is required.');
    }
    if (!Array.isArray(params.eligibleSources) || params.eligibleSources.some((s) => typeof s !== 'string' || !s.trim() || s.length > 1024)) {
      throw invalid('Grant eligibleSources must be an explicit array of source patterns (use "*" explicitly for all sources).');
    }
    const nowMs = params.nowMs ?? Date.now();
    if (!Number.isFinite(nowMs)) throw invalid('Invalid nowMs.');
    let expiresMs: number;
    if (params.expiresAt !== undefined) {
      expiresMs = typeof params.expiresAt === 'string' ? Date.parse(params.expiresAt) : Number.NaN;
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) throw invalid('Grant expiresAt must be a valid future ISO-8601 timestamp.');
      if (expiresMs - nowMs > MAX_GRANT_TTL_MS) throw invalid('Grant expiry exceeds the maximum of 366 days.');
    } else {
      const ttlMs = params.ttlMs ?? DEFAULT_GRANT_TTL_MS;
      if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_GRANT_TTL_MS) {
        throw invalid('Grant ttlMs must be a positive finite number of milliseconds (max 366 days).');
      }
      expiresMs = nowMs + ttlMs;
    }

    const datasetId = optionalBinding('datasetId', params.datasetId, 64);
    const manifestDigest = optionalBinding('manifestDigest', params.manifestDigest, 64);
    if (datasetId !== undefined) assertValidDatasetId(datasetId);
    if (manifestDigest !== undefined && !/^[0-9a-f]{64}$/.test(manifestDigest)) {
      throw invalid('Grant manifestDigest must be a 64-char lowercase hex SHA-256.');
    }
    if (FORGE_DATA_BOUND_PURPOSES.has(params.purpose) && (!datasetId || !manifestDigest)) {
      throw invalid(`'${params.purpose}' grants must be bound to a datasetId and manifestDigest.`);
    }

    const providerId = optionalBinding('providerId', params.providerId);
    const destination = optionalBinding('destination', params.destination);
    const baseModel = optionalBinding('baseModel', params.baseModel);
    const recipe = optionalBinding('recipe', params.recipe, 64);
    const grant: ForgePermissionGrant = {
      grantId: `fg_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      workspaceDir: resolve(params.workspaceDir),
      purpose: params.purpose,
      ownerPrincipal: params.ownerPrincipal.slice(0, 200),
      eligibleSources: [...params.eligibleSources],
      ...(datasetId ? { datasetId } : {}),
      ...(manifestDigest ? { manifestDigest } : {}),
      ...(providerId ? { providerId } : {}),
      ...(destination ? { destination } : {}),
      ...(baseModel ? { baseModel } : {}),
      ...(recipe ? { recipe } : {}),
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
    };
    this.grants.set(grant.grantId, grant);
    try { this.persist(); } catch (err) { this.grants.delete(grant.grantId); throw err; }
    return copyGrant(grant);
  }

  getGrant(grantId: string): ForgePermissionGrant | null {
    if (!this.syncFromDisk()) return null;
    const g = this.grants.get(grantId);
    return g ? copyGrant(g) : null;
  }

  checkGrant(req: ForgePermissionCheckRequest): ForgePermissionCheckResult {
    const deny = (reason: string): ForgePermissionCheckResult => ({ allowed: false, code: FORGE_PERMISSION_DENIED_CODE, reason });
    if (!this.syncFromDisk()) return deny('The grant store is unavailable.');
    if (!req.grantId) {
      return deny(`Missing required grantId for Forge purpose '${req.purpose}'.`);
    }
    const grant = this.grants.get(req.grantId);
    if (!grant) {
      return deny(`Forge grant '${req.grantId}' not found.`);
    }
    if (grant.revokedAt) {
      return {
        allowed: false,
        code: FORGE_GRANT_REVOKED_CODE,
        reason: `Forge grant '${req.grantId}' was revoked at ${grant.revokedAt}.`,
      };
    }
    const nowMs = req.nowMs ?? Date.now();
    const expMs = Date.parse(grant.expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(expMs) || expMs <= nowMs) {
      return deny(`Forge grant '${req.grantId}' expired (or has an invalid expiry) at ${grant.expiresAt}.`);
    }
    if (typeof req.workspaceDir !== 'string' || !workspacesEqual(grant.workspaceDir, req.workspaceDir)) {
      return deny(`Forge grant '${req.grantId}' is bound to a different workspace.`);
    }
    // Exact purpose match — background-capture NEVER grants training, provider-reuse, or export.
    if (grant.purpose !== req.purpose) {
      return deny(`Forge grant '${req.grantId}' authorizes '${grant.purpose}', not '${req.purpose}'.`);
    }
    if (FORGE_DATA_BOUND_PURPOSES.has(grant.purpose)) {
      if (!grant.datasetId || !grant.manifestDigest) {
        return deny(`Forge grant '${req.grantId}' is not bound to a dataset and manifest digest.`);
      }
      if (!req.datasetId || !req.manifestDigest) {
        return deny(`Forge purpose '${req.purpose}' requires the request to name the datasetId and manifestDigest.`);
      }
    }
    const bindings: Array<[keyof ForgePermissionGrant & keyof ForgePermissionCheckRequest, string]> = [
      ['datasetId', 'dataset'],
      ['manifestDigest', 'manifest digest'],
      ['providerId', 'provider'],
      ['destination', 'destination'],
      ['baseModel', 'base model'],
      ['recipe', 'recipe'],
    ];
    for (const [field, label] of bindings) {
      const bound = grant[field];
      if (bound === undefined) continue;
      if (req[field] !== bound) {
        return deny(
          `Forge grant '${req.grantId}' is scoped to ${label} '${String(bound).slice(0, 80)}', not '${String(req[field] ?? '(none)').slice(0, 80)}'.`,
        );
      }
    }
    if (req.sourceId !== undefined && !this.isSourceEligible(grant, req.sourceId)) {
      return deny(`Source '${req.sourceId}' is not eligible under grant '${req.grantId}'.`);
    }
    return { allowed: true, grant: copyGrant(grant) };
  }

  /** Segment-aware eligibility; empty `eligibleSources` authorizes nothing. */
  isSourceEligible(grant: Pick<ForgePermissionGrant, 'eligibleSources'>, sourceId: string): boolean {
    return grant.eligibleSources.some((pattern) => sourceMatchesPattern(sourceId, pattern));
  }

  revokeGrant(grantId: string, reason = 'owner_revoked', nowMs = Date.now()): ForgePermissionGrant | null {
    if (!this.syncFromDisk()) throw invalid('Restore the grant store before changing a grant.');
    const grant = this.grants.get(grantId);
    if (!grant) return null;
    if (!grant.revokedAt) {
      grant.revokedAt = new Date(nowMs).toISOString();
      grant.revocationReason = reason;
      this.persist();
      this.notifyRevoked(grant);
    }
    return copyGrant(grant);
  }

  listGrants(workspaceDir?: string): ForgePermissionGrant[] {
    if (!this.syncFromDisk()) return [];
    const list = [...this.grants.values()];
    const filtered = workspaceDir
      ? list.filter((g) => workspacesEqual(g.workspaceDir, workspaceDir))
      : list;
    return filtered.map(copyGrant);
  }

  /** Returns the first active (non-revoked, unexpired) grant for `purpose` in `workspaceDir`. */
  findActiveGrant(workspaceDir: string, purpose: ForgePermissionPurpose, nowMs = Date.now()): ForgePermissionGrant | null {
    if (!this.syncFromDisk()) return null;
    for (const g of this.grants.values()) {
      if (g.purpose !== purpose || g.revokedAt) continue;
      const exp = Date.parse(g.expiresAt);
      if (!Number.isFinite(exp) || exp <= nowMs) continue;
      if (workspacesEqual(g.workspaceDir, workspaceDir)) return copyGrant(g);
    }
    return null;
  }

  /**
   * Withdraws a grant and/or source ID. Persists the withdrawal to on-disk datasets of the
   * workspace (`workspaceDir`, or the grant's workspace) and propagates review flags to
   * in-memory rows, pending jobs, and model generations (by grant, source, or affected dataset).
   */
  withdrawByGrantOrSource(params: {
    grantId?: string;
    sourceId?: string;
    reason?: string;
    workspaceDir?: string;
    persistDatasets?: boolean;
    nowMs?: number;
    targets?: WithdrawalPropagationTarget;
  }): WithdrawalPropagationReport {
    const reason = params.reason ?? 'permission_withdrawn';
    const nowMs = params.nowMs ?? Date.now();
    const grant = params.grantId ? this.grants.get(params.grantId) : undefined;
    if (params.grantId) {
      this.revokeGrant(params.grantId, reason, nowMs);
    }

    let affectedDatasetIds: string[] = [];
    let persistedWithdrawnRows = 0;
    const ws = params.workspaceDir ?? grant?.workspaceDir;
    if (ws && params.persistDatasets !== false && (params.grantId || params.sourceId)) {
      const res = withdrawForgeDatasetRows({
        workspaceDir: ws,
        ...(params.grantId ? { grantId: params.grantId } : {}),
        ...(params.sourceId ? { sourceId: params.sourceId } : {}),
        reason,
        nowMs,
      });
      affectedDatasetIds = res.affectedDatasetIds;
      persistedWithdrawnRows = res.withdrawnRows;
      // A data-bound grant covers the rows of its dataset whose source it lists, even though those
      // rows were compiled before the grant existed (their lineage carries no grant id).
      if (grant?.datasetId && grant.eligibleSources.length > 0) {
        const bound = withdrawForgeDatasetRows({
          workspaceDir: ws,
          datasetId: grant.datasetId,
          sourcePatterns: grant.eligibleSources,
          reason,
          nowMs,
        });
        affectedDatasetIds = [...new Set([...affectedDatasetIds, ...bound.affectedDatasetIds])];
        persistedWithdrawnRows += bound.withdrawnRows;
      }
    }
    const affected = new Set(affectedDatasetIds);
    const sourceHit = (ids?: readonly string[]): boolean =>
      Boolean(params.sourceId && ids?.some((s) => sourceMatchesPattern(s, params.sourceId!)));

    let withdrawnRows = 0;
    let flaggedJobs = 0;
    let flaggedGenerations = 0;
    const targets = params.targets ?? {};

    for (const row of targets.rows ?? []) {
      const matchGrant = Boolean(params.grantId && row.grantId === params.grantId);
      const matchSource = Boolean(params.sourceId && sourceMatchesPattern(row.sourceId, params.sourceId));
      if ((matchGrant || matchSource) && !row.withdrawn) {
        row.withdrawn = true;
        row.withdrawalReason = reason;
        withdrawnRows++;
      }
    }

    for (const job of targets.pendingJobs ?? []) {
      const matchGrant = Boolean(params.grantId && job.grantId === params.grantId);
      const matchDataset = Boolean(job.datasetId && affected.has(job.datasetId));
      if ((matchGrant || sourceHit(job.sourceIds) || matchDataset) && !job.flaggedForReview) {
        job.flaggedForReview = true;
        job.withdrawalReason = reason;
        if (job.status === 'queued' || job.status === 'pending') {
          job.status = 'review_required';
        }
        flaggedJobs++;
      }
    }

    for (const gen of targets.generations ?? []) {
      const matchGrant = Boolean(params.grantId && gen.grantIds?.includes(params.grantId));
      const matchDataset = Boolean(gen.datasetIds?.some((d) => affected.has(d)));
      if ((matchGrant || sourceHit(gen.sourceIds) || matchDataset) && !gen.flaggedForReview) {
        gen.flaggedForReview = true;
        gen.withdrawalReason = reason;
        flaggedGenerations++;
      }
    }

    return { withdrawnRows, flaggedJobs, flaggedGenerations, persistedWithdrawnRows, affectedDatasetIds };
  }
}
