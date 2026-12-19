// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Forge Permissions, Private Lineage Manifest & Split-Leakage Guard
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Enforces independent revocable owner grants per purpose:
 * - `background-capture` NEVER authorizes `local-training`, `provider-reuse`, or `notebook-export`.
 * - Every dataset row carries private lineage back to source revision, policy, split, and expiry.
 * - Overlap between `train` and `held_out` content digests fails closed (`FORGE_SPLIT_LEAKAGE_DETECTED`).
 * - Withdrawing a grant or source propagates review flags to derived rows, pending jobs, and generations.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const FORGE_PERMISSION_DENIED_CODE = 'FORGE_PERMISSION_DENIED' as const;
export const FORGE_SPLIT_LEAKAGE_CODE = 'FORGE_SPLIT_LEAKAGE_DETECTED' as const;
export const FORGE_GRANT_REVOKED_CODE = 'FORGE_GRANT_REVOKED' as const;

export type ForgePermissionPurpose =
  | 'background-capture'
  | 'local-training'
  | 'provider-reuse'
  | 'notebook-export';

export type ForgeDatasetSplit = 'train' | 'validation' | 'held_out';

export class ForgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 403,
  ) {
    super(message);
    this.name = 'ForgeError';
  }
}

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
  sourceType: 'repo-file' | 'git-diff' | 'doc' | 'kb' | 'diary' | 'skill-patch' | 'trajectory';
  sourceRevision: string;
  workspaceDir: string;
  permittedUses: readonly ForgePermissionPurpose[];
  policyRevision: string;
  split: ForgeDatasetSplit;
  contentSha256: string;
  transformations: readonly string[];
  providerId?: string;
  grantId?: string;
  expiresAt?: string;
  withdrawn?: boolean;
  withdrawalReason?: string;
}

export interface ForgeDatasetManifest {
  schemaVersion: '1.0';
  datasetId: string;
  workspaceDir: string;
  createdAt: string;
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
  lineage: ForgeLineageRecord[];
  manifestDigest: string;
}

export interface WithdrawalPropagationTarget {
  rows?: ForgeLineageRecord[];
  pendingJobs?: Array<{
    jobId: string;
    grantId?: string;
    sourceIds?: readonly string[];
    status: string;
    flaggedForReview?: boolean;
    withdrawalReason?: string;
  }>;
  generations?: Array<{
    generationId: string;
    grantIds?: readonly string[];
    sourceIds?: readonly string[];
    flaggedForReview?: boolean;
    withdrawalReason?: string;
  }>;
}

export interface WithdrawalPropagationReport {
  withdrawnRows: number;
  flaggedJobs: number;
  flaggedGenerations: number;
}

function normalizeWs(dir: string): string {
  return resolve(dir).replace(/\\/g, '/').toLowerCase();
}

export function computeManifestDigest(
  manifestBody: Omit<ForgeDatasetManifest, 'manifestDigest'>,
): string {
  const canonical = JSON.stringify(manifestBody);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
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

/**
 * Stores independent, revocable Forge permission grants.
 * Strictly enforces that `background-capture` never satisfies training, provider-reuse, or export.
 */
export class ForgePermissionStore {
  private readonly grants = new Map<string, ForgePermissionGrant>();

  constructor(private readonly stateFilePath?: string) {
    if (stateFilePath && existsSync(stateFilePath)) {
      const parsed = JSON.parse(readFileSync(stateFilePath, 'utf8')) as {
        grants?: ForgePermissionGrant[];
      };
      for (const g of parsed.grants ?? []) {
        this.grants.set(g.grantId, g);
      }
    }
  }

  private persist(): void {
    if (!this.stateFilePath) return;
    atomicWriteJson(this.stateFilePath, {
      schemaVersion: '1.0',
      grants: [...this.grants.values()],
    });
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
    ttlMs?: number;
    nowMs?: number;
  }): ForgePermissionGrant {
    const nowMs = params.nowMs ?? Date.now();
    const ttlMs = Math.max(60_000, params.ttlMs ?? 24 * 60 * 60 * 1000);
    const grant: ForgePermissionGrant = {
      grantId: `fg_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      workspaceDir: resolve(params.workspaceDir),
      purpose: params.purpose,
      ownerPrincipal: params.ownerPrincipal,
      eligibleSources: [...params.eligibleSources],
      ...(params.datasetId ? { datasetId: params.datasetId } : {}),
      ...(params.manifestDigest ? { manifestDigest: params.manifestDigest } : {}),
      ...(params.providerId ? { providerId: params.providerId } : {}),
      ...(params.destination ? { destination: params.destination } : {}),
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
    };
    this.grants.set(grant.grantId, grant);
    this.persist();
    return { ...grant, eligibleSources: [...grant.eligibleSources] };
  }

  checkGrant(req: ForgePermissionCheckRequest): ForgePermissionCheckResult {
    if (!req.grantId) {
      return {
        allowed: false,
        code: FORGE_PERMISSION_DENIED_CODE,
        reason: `Missing required grantId for Forge purpose '${req.purpose}'.`,
      };
    }
    const grant = this.grants.get(req.grantId);
    if (!grant) {
      return {
        allowed: false,
        code: FORGE_PERMISSION_DENIED_CODE,
        reason: `Forge grant '${req.grantId}' not found.`,
      };
    }
    if (grant.revokedAt) {
      return {
        allowed: false,
        code: FORGE_GRANT_REVOKED_CODE,
        reason: `Forge grant '${req.grantId}' was revoked at ${grant.revokedAt}.`,
      };
    }
    const nowMs = req.nowMs ?? Date.now();
    if (Date.parse(grant.expiresAt) <= nowMs) {
      return {
        allowed: false,
        code: FORGE_PERMISSION_DENIED_CODE,
        reason: `Forge grant '${req.grantId}' expired at ${grant.expiresAt}.`,
      };
    }
    if (normalizeWs(grant.workspaceDir) !== normalizeWs(req.workspaceDir)) {
      return {
        allowed: false,
        code: FORGE_PERMISSION_DENIED_CODE,
        reason: `Forge grant '${req.grantId}' is bound to a different workspace.`,
      };
    }
    // Exact purpose match — background-capture NEVER grants training, provider-reuse, or export.
    if (grant.purpose !== req.purpose) {
      return {
        allowed: false,
        code: FORGE_PERMISSION_DENIED_CODE,
        reason: `Forge grant '${req.grantId}' authorizes '${grant.purpose}', not '${req.purpose}'.`,
      };
    }
    if (grant.datasetId && req.datasetId && grant.datasetId !== req.datasetId) {
      return {
        allowed: false,
        code: FORGE_PERMISSION_DENIED_CODE,
        reason: `Forge grant '${req.grantId}' is scoped to dataset '${grant.datasetId}', not '${req.datasetId}'.`,
      };
    }
    if (grant.manifestDigest && req.manifestDigest !== grant.manifestDigest) {
      return {
        allowed: false,
        code: FORGE_PERMISSION_DENIED_CODE,
        reason: `Forge grant '${req.grantId}' manifest digest mismatch.`,
      };
    }
    if (grant.providerId && req.providerId && grant.providerId !== req.providerId) {
      return {
        allowed: false,
        code: FORGE_PERMISSION_DENIED_CODE,
        reason: `Forge grant '${req.grantId}' is scoped to provider '${grant.providerId}', not '${req.providerId}'.`,
      };
    }
    if (grant.destination && req.destination && grant.destination !== req.destination) {
      return {
        allowed: false,
        code: FORGE_PERMISSION_DENIED_CODE,
        reason: `Forge grant '${req.grantId}' is scoped to destination '${grant.destination}', not '${req.destination}'.`,
      };
    }
    if (req.sourceId && grant.eligibleSources.length > 0 && !grant.eligibleSources.includes('*')) {
      const matched = grant.eligibleSources.some(
        (pattern) => req.sourceId === pattern || req.sourceId!.startsWith(pattern),
      );
      if (!matched) {
        return {
          allowed: false,
          code: FORGE_PERMISSION_DENIED_CODE,
          reason: `Source '${req.sourceId}' is not eligible under grant '${req.grantId}'.`,
        };
      }
    }
    return { allowed: true, grant: { ...grant, eligibleSources: [...grant.eligibleSources] } };
  }

  revokeGrant(grantId: string, reason = 'owner_revoked', nowMs = Date.now()): ForgePermissionGrant | null {
    const grant = this.grants.get(grantId);
    if (!grant) return null;
    if (!grant.revokedAt) {
      grant.revokedAt = new Date(nowMs).toISOString();
      grant.revocationReason = reason;
      this.persist();
    }
    return { ...grant, eligibleSources: [...grant.eligibleSources] };
  }

  listGrants(workspaceDir?: string): ForgePermissionGrant[] {
    const list = [...this.grants.values()];
    const filtered = workspaceDir
      ? list.filter((g) => normalizeWs(g.workspaceDir) === normalizeWs(workspaceDir))
      : list;
    return filtered.map((g) => ({ ...g, eligibleSources: [...g.eligibleSources] }));
  }

  /**
   * Withdraws a grant and/or source ID and propagates review flags to derived rows,
   * pending jobs, and model generations.
   */
  withdrawByGrantOrSource(params: {
    grantId?: string;
    sourceId?: string;
    reason?: string;
    targets: WithdrawalPropagationTarget;
  }): WithdrawalPropagationReport {
    const reason = params.reason ?? 'permission_withdrawn';
    if (params.grantId) {
      this.revokeGrant(params.grantId, reason);
    }

    let withdrawnRows = 0;
    let flaggedJobs = 0;
    let flaggedGenerations = 0;

    for (const row of params.targets.rows ?? []) {
      const matchGrant = Boolean(params.grantId && row.grantId === params.grantId);
      const matchSource = Boolean(params.sourceId && row.sourceId === params.sourceId);
      if ((matchGrant || matchSource) && !row.withdrawn) {
        row.withdrawn = true;
        row.withdrawalReason = reason;
        withdrawnRows++;
      }
    }

    for (const job of params.targets.pendingJobs ?? []) {
      const matchGrant = Boolean(params.grantId && job.grantId === params.grantId);
      const matchSource = Boolean(params.sourceId && job.sourceIds?.includes(params.sourceId));
      if ((matchGrant || matchSource) && !job.flaggedForReview) {
        job.flaggedForReview = true;
        job.withdrawalReason = reason;
        if (job.status === 'queued' || job.status === 'pending') {
          job.status = 'review_required';
        }
        flaggedJobs++;
      }
    }

    for (const gen of params.targets.generations ?? []) {
      const matchGrant = Boolean(params.grantId && gen.grantIds?.includes(params.grantId));
      const matchSource = Boolean(params.sourceId && gen.sourceIds?.includes(params.sourceId));
      if ((matchGrant || matchSource) && !gen.flaggedForReview) {
        gen.flaggedForReview = true;
        gen.withdrawalReason = reason;
        flaggedGenerations++;
      }
    }

    return { withdrawnRows, flaggedJobs, flaggedGenerations };
  }
}
