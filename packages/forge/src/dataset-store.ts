// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Forge dataset storage, manifest digests, verified loading, withdrawal persistence and
 * retention purging (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Layout (schema 2.0), strictly under `<workspaceDir>/.agent-os/forge/datasets/<datasetId>/`:
 * - `<format>.<split>.jsonl` — one file per format (`sft|dpo|grpo`) and split
 *   (`train|validation|held_out`), e.g. `sft.train.jsonl`, `sft.held_out.jsonl`.
 * - `lineage-manifest.json` — private lineage manifest: one record per row (in file order
 *   for each format/split), per-file SHA-256, per-split normalized content hashes, withdrawals.
 *
 * `manifestDigest` is ALWAYS recomputed from the manifest content (canonical JSON without
 * volatile fields) — a caller-supplied or stored digest is never trusted.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ForgeDatasetFormat } from './dataset-compiler.js';
import { ForgeError } from './forge-errors.js';
import {
  assertValidDatasetId,
  atomicWriteFile,
  canonicalJson,
  readFileCapped,
  resolveForgePath,
  resolveForgeRoot,
  sha256Hex,
  sourceMatchesPattern,
  workspacesEqual,
} from './forge-paths.js';
import type {
  ForgeDatasetManifest,
  ForgeDatasetSplit,
  ForgeLineageRecord,
  ForgePermissionPurpose,
} from './permissions-and-lineage.js';

export const FORGE_DATASET_NOT_FOUND_CODE = 'FORGE_DATASET_NOT_FOUND' as const;
export const FORGE_MANIFEST_DIGEST_MISMATCH_CODE = 'FORGE_MANIFEST_DIGEST_MISMATCH' as const;
export const FORGE_DATASET_INTEGRITY_CODE = 'FORGE_DATASET_INTEGRITY_FAILED' as const;
export const FORGE_DATASET_UNVERIFIABLE_CODE = 'FORGE_DATASET_UNVERIFIABLE' as const;

export const FORGE_DATASET_SCHEMA_VERSION = '2.0' as const;
export const FORGE_DATASET_FORMATS: readonly ForgeDatasetFormat[] = ['sft', 'dpo', 'grpo'];
export const FORGE_DATASET_SPLITS: readonly ForgeDatasetSplit[] = ['train', 'validation', 'held_out'];
export const FORGE_MANIFEST_FILENAME = 'lineage-manifest.json';

const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_ROW_FILE_BYTES = 512 * 1024 * 1024;

export function datasetFileName(format: ForgeDatasetFormat, split: ForgeDatasetSplit): string {
  return `${format}.${split}.jsonl`;
}

/** Whitespace/case/Unicode-normalized content used for dedup and cross-split leakage checks. */
export function normalizeForgeContent(text: string): string {
  return String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function forgeContentHash(text: string): string {
  return sha256Hex(normalizeForgeContent(text));
}

const VOLATILE_MANIFEST_FIELDS = new Set(['manifestDigest', 'createdAt', 'updatedAt']);

/**
 * Canonical SHA-256 digest of a dataset manifest (sorted-key JSON, excluding
 * `manifestDigest`, `createdAt` and `updatedAt`). Grants bind to this value.
 */
export function computeDatasetManifestDigest(
  manifest: Omit<ForgeDatasetManifest, 'manifestDigest'> | ForgeDatasetManifest,
): string {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(manifest as unknown as Record<string, unknown>)) {
    if (!VOLATILE_MANIFEST_FIELDS.has(k)) body[k] = v;
  }
  return sha256Hex(canonicalJson(body));
}

export function isActiveLineage(rec: ForgeLineageRecord): boolean {
  return !rec.withdrawn && !rec.purged;
}

/** Resolves `<ws>/.agent-os/forge/datasets/<datasetId>` with full containment checks. */
export function resolveForgeDatasetDir(workspaceDir: string, datasetId: string, opts: { create?: boolean } = {}): string {
  assertValidDatasetId(datasetId);
  return resolveForgePath(workspaceDir, ['datasets', datasetId], { createDir: opts.create === true });
}

/** Lists dataset ids that exist under the workspace (invalid directory names are ignored). */
export function listForgeDatasetIds(workspaceDir: string): string[] {
  const root = resolveForgeRoot(workspaceDir);
  const dir = join(root, 'datasets');
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    try {
      assertValidDatasetId(ent.name);
      out.push(ent.name);
    } catch {
      // skip
    }
  }
  return out.sort();
}

/** Reads (without verifying the digest) a dataset manifest. */
export function readForgeDatasetManifest(workspaceDir: string, datasetId: string): ForgeDatasetManifest {
  const dir = resolveForgeDatasetDir(workspaceDir, datasetId);
  const res = readFileCapped(join(dir, FORGE_MANIFEST_FILENAME), MAX_MANIFEST_BYTES);
  if (!res.ok) {
    throw new ForgeError(FORGE_DATASET_NOT_FOUND_CODE, `Forge dataset '${datasetId}' manifest not found or unreadable (${res.reason}).`, 404);
  }
  let parsed: ForgeDatasetManifest;
  try {
    parsed = JSON.parse(res.data.toString('utf8')) as ForgeDatasetManifest;
  } catch {
    throw new ForgeError(FORGE_DATASET_INTEGRITY_CODE, `Forge dataset '${datasetId}' manifest is not valid JSON.`, 409);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.lineage)) {
    throw new ForgeError(FORGE_DATASET_INTEGRITY_CODE, `Forge dataset '${datasetId}' manifest is malformed.`, 409);
  }
  return parsed;
}

interface LoadedRowFile {
  name: string;
  format: ForgeDatasetFormat;
  split: ForgeDatasetSplit;
  lines: string[];
  records: ForgeLineageRecord[];
}

function loadRowFile(
  dir: string,
  manifest: ForgeDatasetManifest,
  format: ForgeDatasetFormat,
  split: ForgeDatasetSplit,
  strict: boolean,
): LoadedRowFile {
  const name = datasetFileName(format, split);
  const records = manifest.lineage.filter((r) => r.format === format && r.split === split && isActiveLineage(r));
  const entry = manifest.files?.[name];
  if (!entry) {
    if (records.length && strict) {
      throw new ForgeError(FORGE_DATASET_INTEGRITY_CODE, `Dataset file '${name}' missing from manifest.`, 409);
    }
    return { name, format, split, lines: [], records };
  }
  const res = readFileCapped(join(dir, name), MAX_ROW_FILE_BYTES);
  if (!res.ok) {
    if (!strict) return { name, format, split, lines: [], records: [] };
    throw new ForgeError(FORGE_DATASET_INTEGRITY_CODE, `Dataset file '${name}' unreadable (${res.reason}).`, 409);
  }
  const text = res.data.toString('utf8');
  if (strict && sha256Hex(res.data) !== entry.sha256) {
    throw new ForgeError(FORGE_DATASET_INTEGRITY_CODE, `Dataset file '${name}' hash does not match the manifest.`, 409);
  }
  const lines = text.split('\n').filter((l) => l.length > 0);
  if (lines.length !== records.length) {
    if (strict) {
      throw new ForgeError(FORGE_DATASET_INTEGRITY_CODE, `Dataset file '${name}' row count does not match the manifest lineage.`, 409);
    }
  }
  if (strict) {
    lines.forEach((line, i) => {
      if (sha256Hex(line) !== records[i]!.contentSha256) {
        throw new ForgeError(FORGE_DATASET_INTEGRITY_CODE, `Dataset row ${records[i]!.rowId} in '${name}' does not match its lineage hash.`, 409);
      }
    });
  }
  return { name, format, split, lines, records };
}

export interface LoadVerifiedForgeDatasetParams {
  workspaceDir: string;
  datasetId: string;
  /** The digest the authorization (grant) is bound to; compared with the recomputed digest. */
  manifestDigest: string;
  split: ForgeDatasetSplit;
  format?: ForgeDatasetFormat;
  /** When set, rows whose lineage `permittedUses` lacks this purpose are excluded. */
  purpose?: ForgePermissionPurpose;
  /** When set, rows whose `sourceId` matches none of these (segment-aware) are excluded. */
  eligibleSources?: readonly string[];
  nowMs?: number;
}

export interface VerifiedForgeDatasetRow {
  rowId: string;
  format: ForgeDatasetFormat;
  split: ForgeDatasetSplit;
  sourceId: string;
  row: Record<string, unknown>;
  lineage: ForgeLineageRecord;
}

export interface VerifiedForgeDataset {
  datasetId: string;
  manifestDigest: string;
  split: ForgeDatasetSplit;
  manifest: ForgeDatasetManifest;
  rows: VerifiedForgeDatasetRow[];
  excluded: { expired: number; withdrawn: number; purpose: number; ineligible: number };
}

/**
 * Loads a dataset split after verifying: dataset id, workspace binding, schema version,
 * recomputed manifest digest == `manifestDigest` (and == the stored digest), every row
 * file SHA-256 and every row's lineage hash. Expired / withdrawn / purpose-ineligible /
 * source-ineligible rows are excluded. Only rows of the requested split are returned.
 */
export function loadVerifiedForgeDataset(params: LoadVerifiedForgeDatasetParams): VerifiedForgeDataset {
  assertValidDatasetId(params.datasetId);
  if (!FORGE_DATASET_SPLITS.includes(params.split)) {
    throw new ForgeError('FORGE_INVALID_SPLIT', `Invalid dataset split '${String(params.split)}'.`, 400);
  }
  if (params.format !== undefined && !FORGE_DATASET_FORMATS.includes(params.format)) {
    throw new ForgeError('FORGE_INVALID_FORMAT', `Invalid dataset format '${String(params.format)}'.`, 400);
  }
  if (typeof params.manifestDigest !== 'string' || !/^[0-9a-f]{64}$/.test(params.manifestDigest)) {
    throw new ForgeError(FORGE_MANIFEST_DIGEST_MISMATCH_CODE, 'A 64-hex manifestDigest is required to load a Forge dataset.', 400);
  }
  const nowMs = params.nowMs ?? Date.now();
  const dir = resolveForgeDatasetDir(params.workspaceDir, params.datasetId);
  const manifest = readForgeDatasetManifest(params.workspaceDir, params.datasetId);
  if (manifest.schemaVersion !== FORGE_DATASET_SCHEMA_VERSION || !manifest.files) {
    throw new ForgeError(
      FORGE_DATASET_UNVERIFIABLE_CODE,
      `Forge dataset '${params.datasetId}' uses legacy schema ${String(manifest.schemaVersion)} without per-file hashes; recompile it.`,
      409,
    );
  }
  if (manifest.datasetId !== params.datasetId) {
    throw new ForgeError(FORGE_DATASET_INTEGRITY_CODE, 'Manifest datasetId does not match the requested dataset.', 409);
  }
  if (!workspacesEqual(manifest.workspaceDir, params.workspaceDir)) {
    throw new ForgeError(FORGE_DATASET_INTEGRITY_CODE, 'Manifest is bound to a different workspace.', 409);
  }
  const recomputed = computeDatasetManifestDigest(manifest);
  if (recomputed !== params.manifestDigest || recomputed !== manifest.manifestDigest) {
    throw new ForgeError(
      FORGE_MANIFEST_DIGEST_MISMATCH_CODE,
      `Forge dataset '${params.datasetId}' manifest digest mismatch (authorized ${params.manifestDigest.slice(0, 12)}…, on-disk ${recomputed.slice(0, 12)}…).`,
      409,
    );
  }

  const formats = params.format ? [params.format] : manifest.formats.filter((f) => FORGE_DATASET_FORMATS.includes(f));
  const excluded = { expired: 0, withdrawn: 0, purpose: 0, ineligible: 0 };
  excluded.withdrawn = manifest.lineage.filter((r) => r.split === params.split && (r.withdrawn || r.purged)).length;
  const rows: VerifiedForgeDatasetRow[] = [];
  for (const format of formats) {
    const file = loadRowFile(dir, manifest, format, params.split, true);
    file.lines.forEach((line, i) => {
      const rec = file.records[i]!;
      if (rec.expiresAt !== undefined) {
        const exp = Date.parse(rec.expiresAt);
        if (!Number.isFinite(exp) || exp <= nowMs) {
          excluded.expired++;
          return;
        }
      }
      if (params.purpose && !rec.permittedUses.includes(params.purpose)) {
        excluded.purpose++;
        return;
      }
      if (params.eligibleSources && !params.eligibleSources.some((p) => sourceMatchesPattern(rec.sourceId, p))) {
        excluded.ineligible++;
        return;
      }
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new ForgeError(FORGE_DATASET_INTEGRITY_CODE, `Dataset row ${rec.rowId} is not valid JSON.`, 409);
      }
      rows.push({ rowId: rec.rowId, format, split: params.split, sourceId: rec.sourceId, row, lineage: rec });
    });
  }
  return { datasetId: params.datasetId, manifestDigest: recomputed, split: params.split, manifest, rows, excluded };
}

/**
 * Rewrites a dataset removing `rowIds` from its row files, marking their lineage records via
 * `mark`, refreshing file hashes / counts / split hashes, and recomputing the digest.
 * Returns the number of rows removed.
 */
function rewriteDatasetWithout(
  workspaceDir: string,
  datasetId: string,
  manifest: ForgeDatasetManifest,
  rowIds: ReadonlySet<string>,
  mark: (rec: ForgeLineageRecord) => void,
  extra: (m: ForgeDatasetManifest) => void,
  nowMs: number,
): number {
  if (rowIds.size === 0) return 0;
  const dir = resolveForgeDatasetDir(workspaceDir, datasetId);
  const files = new Map<string, LoadedRowFile>();
  for (const format of manifest.formats) {
    for (const split of FORGE_DATASET_SPLITS) {
      const f = loadRowFile(dir, manifest, format, split, false);
      if (f.records.some((r) => rowIds.has(r.rowId))) files.set(f.name, f);
    }
  }
  let removed = 0;
  for (const rec of manifest.lineage) {
    if (rowIds.has(rec.rowId) && isActiveLineage(rec)) {
      mark(rec);
      removed++;
    }
  }
  for (const f of files.values()) {
    const kept: string[] = [];
    f.records.forEach((rec, i) => {
      if (!rowIds.has(rec.rowId) && f.lines[i] !== undefined) kept.push(f.lines[i]!);
    });
    const content = kept.length ? `${kept.join('\n')}\n` : '';
    atomicWriteFile(join(dir, f.name), content);
    manifest.files = manifest.files ?? {};
    manifest.files[f.name] = { format: f.format, split: f.split, sha256: sha256Hex(content), rows: kept.length };
  }
  recountManifest(manifest);
  extra(manifest);
  manifest.updatedAt = new Date(nowMs).toISOString();
  manifest.manifestDigest = computeDatasetManifestDigest(manifest);
  atomicWriteFile(join(dir, FORGE_MANIFEST_FILENAME), JSON.stringify(manifest, null, 2));
  return removed;
}

/** Recomputes rowCounts / splitCounts / splitHashes from active lineage. */
export function recountManifest(manifest: ForgeDatasetManifest): void {
  const rowCounts = { sft: 0, dpo: 0, grpo: 0 };
  const splitCounts = { train: 0, validation: 0, held_out: 0 };
  const splitHashes: Record<ForgeDatasetSplit, Set<string>> = { train: new Set(), validation: new Set(), held_out: new Set() };
  for (const rec of manifest.lineage) {
    if (!isActiveLineage(rec)) continue;
    if (rec.format) rowCounts[rec.format]++;
    splitCounts[rec.split]++;
    if (rec.normalizedSha256) splitHashes[rec.split].add(rec.normalizedSha256);
  }
  manifest.rowCounts = rowCounts;
  manifest.splitCounts = splitCounts;
  manifest.splitHashes = {
    train: [...splitHashes.train].sort(),
    validation: [...splitHashes.validation].sort(),
    held_out: [...splitHashes.held_out].sort(),
  };
}

export interface ForgeDatasetWithdrawalResult {
  affectedDatasetIds: string[];
  withdrawnRows: number;
}

/**
 * Persists a withdrawal: every dataset in the workspace whose lineage rows match `grantId`
 * or `sourceId` (segment-aware) has those rows deleted from its row files, lineage flagged
 * `withdrawn` with the reason, the manifest marked `reviewRequired`, and its digest
 * recomputed (so grants bound to the old digest no longer match).
 */
export function withdrawForgeDatasetRows(params: {
  workspaceDir: string;
  grantId?: string;
  sourceId?: string;
  /** Rows whose source matches any of these patterns (a data-bound grant's `eligibleSources`). */
  sourcePatterns?: readonly string[];
  /** Restrict the withdrawal to one dataset (a data-bound grant's `datasetId`). */
  datasetId?: string;
  reason: string;
  nowMs?: number;
}): ForgeDatasetWithdrawalResult {
  const nowMs = params.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  const result: ForgeDatasetWithdrawalResult = { affectedDatasetIds: [], withdrawnRows: 0 };
  const patterns = (params.sourcePatterns ?? []).filter((p) => typeof p === 'string' && p.trim().length > 0);
  if (!params.grantId && !params.sourceId && patterns.length === 0) return result;
  let ids: string[];
  try {
    ids = listForgeDatasetIds(params.workspaceDir);
  } catch {
    return result;
  }
  if (params.datasetId !== undefined) ids = ids.filter((id) => id === params.datasetId);
  for (const id of ids) {
    let manifest: ForgeDatasetManifest;
    try {
      manifest = readForgeDatasetManifest(params.workspaceDir, id);
    } catch {
      continue;
    }
    const matchIds = new Set<string>();
    for (const rec of manifest.lineage) {
      if (!isActiveLineage(rec)) continue;
      const byGrant = Boolean(params.grantId && (rec.grantId === params.grantId || manifest.grantId === params.grantId));
      const bySource = Boolean(params.sourceId && sourceMatchesPattern(rec.sourceId, params.sourceId));
      const byPattern = patterns.some((p) => sourceMatchesPattern(rec.sourceId, p));
      if (byGrant || bySource || byPattern) matchIds.add(rec.rowId);
    }
    if (matchIds.size === 0) continue;
    const removed = rewriteDatasetWithout(
      params.workspaceDir,
      id,
      manifest,
      matchIds,
      (rec) => {
        rec.withdrawn = true;
        rec.withdrawalReason = params.reason;
        rec.withdrawnAt = at;
      },
      (m) => {
        m.reviewRequired = true;
        m.withdrawals = [
          ...(m.withdrawals ?? []),
          {
            at,
            reason: params.reason,
            ...(params.grantId ? { grantId: params.grantId } : {}),
            ...(params.sourceId ? { sourceId: params.sourceId } : {}),
            rowIds: [...matchIds].sort(),
          },
        ];
      },
      nowMs,
    );
    if (removed > 0) {
      result.affectedDatasetIds.push(id);
      result.withdrawnRows += removed;
    }
  }
  return result;
}

/**
 * Physically purges expired rows (lineage `expiresAt` <= now) from datasets in the
 * workspace (optionally a single dataset / only background-capture datasets).
 */
export function purgeExpiredForgeRows(params: {
  workspaceDir: string;
  datasetId?: string;
  origin?: 'compile' | 'background-capture';
  nowMs?: number;
}): { purgedRows: number; affectedDatasetIds: string[] } {
  const nowMs = params.nowMs ?? Date.now();
  const out = { purgedRows: 0, affectedDatasetIds: [] as string[] };
  let ids: string[];
  try {
    ids = params.datasetId ? [params.datasetId] : listForgeDatasetIds(params.workspaceDir);
  } catch {
    return out;
  }
  for (const id of ids) {
    let manifest: ForgeDatasetManifest;
    try {
      manifest = readForgeDatasetManifest(params.workspaceDir, id);
    } catch {
      continue;
    }
    if (params.origin && (manifest.origin ?? 'compile') !== params.origin) continue;
    const expired = new Set<string>();
    for (const rec of manifest.lineage) {
      if (!isActiveLineage(rec) || rec.expiresAt === undefined) continue;
      const exp = Date.parse(rec.expiresAt);
      if (!Number.isFinite(exp) || exp <= nowMs) expired.add(rec.rowId);
    }
    if (!expired.size) continue;
    const removed = rewriteDatasetWithout(
      params.workspaceDir,
      id,
      manifest,
      expired,
      (rec) => {
        rec.purged = true;
        rec.purgedReason = 'retention_expired';
      },
      () => undefined,
      nowMs,
    );
    if (removed) {
      out.purgedRows += removed;
      out.affectedDatasetIds.push(id);
    }
  }
  return out;
}

/** Union of registered held-out normalized content hashes across the workspace's datasets. */
export function collectWorkspaceHeldOutHashes(workspaceDir: string): Set<string> {
  const out = new Set<string>();
  let ids: string[];
  try {
    ids = listForgeDatasetIds(workspaceDir);
  } catch {
    return out;
  }
  for (const id of ids) {
    try {
      const m = readForgeDatasetManifest(workspaceDir, id);
      for (const h of m.splitHashes?.held_out ?? []) out.add(h);
    } catch {
      // skip unreadable manifests
    }
  }
  return out;
}

export const FORGE_PERMITTABLE_DATASET_USES = ['local-training', 'notebook-export'] as const;
export type ForgePermittableDatasetUse = (typeof FORGE_PERMITTABLE_DATASET_USES)[number];

export interface ForgeDatasetUseApprovalResult {
  datasetId: string;
  previousDigest: string;
  manifestDigest: string;
  uses: ForgePermittableDatasetUse[];
  rowCount: number;
}

/**
 * Explicit owner approval that widens the `permittedUses` of every active row in a dataset
 * (for example, letting background-capture rows be used for local training or notebook export).
 *
 * Capture alone never grants training rights; this is the separate, deliberate step. The dataset
 * is verified first (recomputed digest == `manifestDigest`, file + row hashes), the approval is
 * recorded in `useApprovals`, and the manifest is re-digested, so any grant bound to the previous
 * digest stops matching and a new data-bound grant must be issued for the new digest.
 * `provider-reuse` and `background-capture` can never be added here.
 */
export function permitForgeDatasetUses(params: {
  workspaceDir: string;
  datasetId: string;
  manifestDigest: string;
  uses: readonly string[];
  approvedBy: string;
  nowMs?: number;
}): ForgeDatasetUseApprovalResult {
  const uses = [...new Set(params.uses)];
  if (uses.length === 0 || !uses.every((u) => (FORGE_PERMITTABLE_DATASET_USES as readonly string[]).includes(u))) {
    throw new ForgeError(
      'FORGE_INVALID_DATASET_USE',
      `uses must be a non-empty subset of ${FORGE_PERMITTABLE_DATASET_USES.join(', ')}.`,
      400,
    );
  }
  const approvedBy = typeof params.approvedBy === 'string' ? params.approvedBy.trim().slice(0, 200) : '';
  if (!approvedBy) {
    throw new ForgeError('FORGE_INVALID_DATASET_USE', 'approvedBy is required.', 400);
  }
  const nowMs = params.nowMs ?? Date.now();
  // Full verification of every split (throws on digest / file / row hash mismatch or legacy schema).
  for (const split of FORGE_DATASET_SPLITS) {
    loadVerifiedForgeDataset({
      workspaceDir: params.workspaceDir,
      datasetId: params.datasetId,
      manifestDigest: params.manifestDigest,
      split,
      nowMs,
    });
  }
  const manifest = readForgeDatasetManifest(params.workspaceDir, params.datasetId);
  let rowCount = 0;
  for (const rec of manifest.lineage) {
    if (!isActiveLineage(rec)) continue;
    const next = new Set<ForgePermissionPurpose>(rec.permittedUses);
    for (const u of uses) next.add(u as ForgePermissionPurpose);
    rec.permittedUses = [...next].sort();
    rowCount++;
  }
  if (rowCount === 0) {
    throw new ForgeError('FORGE_DATASET_EMPTY', `Dataset '${params.datasetId}' has no active rows to permit.`, 409);
  }
  const at = new Date(nowMs).toISOString();
  manifest.useApprovals = [
    ...(manifest.useApprovals ?? []),
    { at, approvedBy, uses: [...uses].sort() as ForgePermissionPurpose[], previousDigest: params.manifestDigest, rowCount },
  ];
  manifest.updatedAt = at;
  manifest.manifestDigest = computeDatasetManifestDigest(manifest);
  const dir = resolveForgeDatasetDir(params.workspaceDir, params.datasetId);
  atomicWriteFile(join(dir, FORGE_MANIFEST_FILENAME), JSON.stringify(manifest, null, 2));
  return {
    datasetId: params.datasetId,
    previousDigest: params.manifestDigest,
    manifestDigest: manifest.manifestDigest,
    uses: [...uses].sort() as ForgePermittableDatasetUse[],
    rowCount,
  };
}
