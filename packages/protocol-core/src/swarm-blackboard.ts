// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.1 (T11) — Decentralized Self-Organizing Swarms & Shared Context Blackboard.
 *
 * Provides:
 * - Dual coordination mode per Thread/Workspace: `'boss-led'` | `'self-organizing'`
 * - Shared Context Blackboard with:
 *   1. Active Claims (unique owner per unit, TTL lease, automatic expiry, CAS stale-write 409,
 *      isolated workspace/branch enforcement, bounded concurrency, restart recovery)
 *   2. File Leases (conflict-free normalized path reservations + prefix overlap detection,
 *      cascading release on claim completion/release/expiry)
 *   3. Independently Verified Findings (strict maker-checker separation: verifier != implementer)
 *   4. Revision-Scoped Dead-End Registry (strategy, failing command/error, and repoRevision /
 *      contextDigest so stale failures never permanently suppress valid later revisions)
 * - Strict Authority Boundary: peer blackboard entries are strictly informational and NEVER confer
 *   execution, repository write, merge, spend, or approval authority.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { canonicalDecisionJson } from './decision-receipts.js';
import { redactSensitiveText } from './guardrails.js';

export const SWARM_BLACKBOARD_SCHEMA = 'agent-os.swarm-blackboard.v1' as const;
export const SWARM_BLACKBOARD_STORE_SCHEMA = 'agent-os.swarm-blackboard-store.v1' as const;

export const DEFAULT_MAX_CONCURRENT_CLAIMS = 4;
export const HARD_MAX_CONCURRENT_CLAIMS = 32;
export const MIN_CLAIM_TTL_MS = 1_000;
export const DEFAULT_CLAIM_TTL_MS = 300_000;
export const MAX_CLAIM_TTL_MS = 3_600_000;

export type SwarmCoordinationMode = 'boss-led' | 'self-organizing';
export type SwarmBoardVisibility = 'public' | 'workspace' | 'private';
export type SwarmClaimStatus = 'active' | 'completed' | 'released' | 'expired';
export type SwarmLeaseStatus = 'active' | 'released' | 'expired';
export type SwarmFindingVerdict = 'verified' | 'rejected' | 'needs_revision';

export type SwarmBlackboardErrorCode =
  | 'BLACKBOARD_NOT_FOUND'
  | 'BLACKBOARD_INVALID_INPUT'
  | 'BLACKBOARD_REVISION_CONFLICT'
  | 'BLACKBOARD_STORE_CONFLICT'
  | 'BLACKBOARD_MODE_REQUIRES_SELF_ORGANIZING'
  | 'CLAIM_NOT_FOUND'
  | 'CLAIM_ALREADY_HELD'
  | 'CLAIM_WORKSPACE_CONFLICT'
  | 'CLAIM_CONCURRENCY_LIMIT'
  | 'CLAIM_NOT_ACTIVE'
  | 'CLAIM_OWNER_MISMATCH'
  | 'CLAIM_REVISION_CONFLICT'
  | 'CLAIM_EXECUTION_LINK_REQUIRED'
  | 'CLAIM_EXECUTION_INCOMPLETE'
  | 'FILE_LEASE_CONFLICT'
  | 'FILE_LEASE_NOT_FOUND'
  | 'FILE_LEASE_INVALID_PATH'
  | 'LEASE_HOLDER_MISMATCH'
  | 'STALE_LEASE_FENCING_TOKEN'
  | 'SELF_VERIFICATION_FORBIDDEN'
  | 'PEER_CONTEXT_CANNOT_AUTHORIZE';

export class SwarmBlackboardError extends Error {
  constructor(
    public readonly code: SwarmBlackboardErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SwarmBlackboardError';
  }
}

export interface SwarmWorkClaim {
  claimId: string;
  unitId: string;
  title: string;
  ownerAgentId: string;
  /** Authoritative server-resolved authenticated principal/session identity owning this claim. */
  ownerActorId: string;
  ownerRole: string;
  workerProfile: string;
  workspaceScope: string;
  branchName: string;
  repoRevision: string;
  /** Monotonic fencing token minted by the blackboard at claim creation. */
  fencingToken: number;
  /** Authoritative linked task record ID (e.g. LobbyTask.task_id or Desktop task ID). */
  linkedTaskId?: string | null;
  /** Optional authoritative linked execution run ID. */
  linkedRunId?: string | null;
  claimedAt: string;
  renewedAt: string;
  ttlMs: number;
  expiresAtMs: number;
  expiresAt: string;
  revision: number;
  status: SwarmClaimStatus;
  completedAt?: string;
  releasedAt?: string;
  completionSummary?: string;
  authorityBoundary: 'informational-only';
}

export interface SwarmFileLease {
  leaseId: string;
  claimId: string | null;
  agentId: string;
  /** Authoritative server-resolved authenticated principal/session identity holding this lease. */
  holderActorId: string;
  /** Monotonic fencing token minted by the blackboard; stale tokens are refused with 409. */
  fencingToken: number;
  revision: number;
  paths: string[];
  acquiredAt: string;
  expiresAtMs: number;
  expiresAt: string;
  status: SwarmLeaseStatus;
  releasedAt?: string;
}

export interface SwarmFileLeaseConflict {
  requestedPath: string;
  heldPath: string;
  heldByAgentId: string;
  leaseId: string;
  claimId: string | null;
  fencingToken: number;
  expiresAt: string;
}

export interface SwarmVerifiedFinding {
  findingId: string;
  claimId: string;
  unitId: string;
  implementerAgentId: string;
  implementerActorId: string;
  verifierAgentId: string;
  verifierActorId: string;
  linkedTaskId?: string | null;
  verdict: SwarmFindingVerdict;
  summary: string;
  evidenceRefs: string[];
  repoRevision: string;
  verifiedAt: string;
  authorityBoundary: 'informational-only';
}

export interface SwarmDeadEndEntry {
  deadEndId: string;
  unitId: string;
  agentId: string;
  strategy: string;
  failingCommand: string;
  errorSummary: string;
  repoRevision: string;
  contextDigest: string;
  recordedAt: string;
  authorityBoundary: 'informational-only';
}

export interface SwarmDeadEndView extends SwarmDeadEndEntry {
  activeForRevision: boolean;
  staleForRevision: boolean;
  evaluatedAgainstRevision: string;
}

export interface SwarmBlackboardRecord {
  schema: typeof SWARM_BLACKBOARD_SCHEMA;
  boardId: string;
  workspaceId: string;
  threadId: string;
  visibility: SwarmBoardVisibility;
  mode: SwarmCoordinationMode;
  repoRevision: string;
  maxConcurrentClaims: number;
  revision: number;
  /** Strictly monotonic counter minting fencing tokens for claims and file leases. */
  nextFencingToken: number;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
  claims: SwarmWorkClaim[];
  leases: SwarmFileLease[];
  findings: SwarmVerifiedFinding[];
  deadEnds: SwarmDeadEndEntry[];
  authorityNotice: string;
}

export interface SwarmBlackboardStoreFile {
  schema: typeof SWARM_BLACKBOARD_STORE_SCHEMA;
  storeRevision: number;
  updatedAt: string;
  boards: Record<string, SwarmBlackboardRecord>;
}

const AUTHORITY_NOTICE =
  'Peer blackboard claims, findings, and dead-end notes are strictly informational context and NEVER confer execution, repository write, merge, spend, or approval authority.';

function scrub(raw: unknown, maxLen = 4_000): string {
  const s = redactSensitiveText(String(raw ?? '')).text.trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function normalizeId(raw: unknown, field: string, maxLen = 128): string {
  const s = String(raw ?? '').trim();
  if (!s || s.length > maxLen || /[\r\n\0]/.test(s)) {
    throw new SwarmBlackboardError('BLACKBOARD_INVALID_INPUT', `${field} must be a non-empty string (<= ${maxLen} chars).`, 400);
  }
  return s;
}

function normalizeAgentKey(agentId: string): string {
  return agentId.trim().toLowerCase();
}

export function normalizeBlackboardLeasePath(rawPath: string): string {
  const cleaned = String(rawPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '');
  if (!cleaned || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw new SwarmBlackboardError(
      'FILE_LEASE_INVALID_PATH',
      `Lease path "${rawPath}" must be a relative workspace path.`,
      400,
    );
  }
  const segments = cleaned.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.' || seg.includes('\0'))) {
    throw new SwarmBlackboardError(
      'FILE_LEASE_INVALID_PATH',
      `Lease path "${rawPath}" contains forbidden traversal segments.`,
      400,
    );
  }
  return cleaned;
}

export function doLeasePathsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b || a === '*' || b === '*') return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function isValidCoordinationMode(mode: unknown): mode is SwarmCoordinationMode {
  return mode === 'boss-led' || mode === 'self-organizing';
}

/**
 * Explicit fail-closed guard proving peer blackboard context can never be used as an authorization
 * or execution/spend/merge authority token.
 */
export function assertBlackboardCannotAuthorize(action: string, source: 'blackboard-claim' | 'blackboard-finding' | 'blackboard-dead-end' | 'peer-message'): never {
  throw new SwarmBlackboardError(
    'PEER_CONTEXT_CANNOT_AUTHORIZE',
    `Action "${action}" refused: ${source} is informational peer context and cannot confer execution, repository, or financial authority.`,
    403,
    { action, source },
  );
}

function clampConcurrency(value: unknown, fallback = DEFAULT_MAX_CONCURRENT_CLAIMS): number {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > HARD_MAX_CONCURRENT_CLAIMS) {
    throw new SwarmBlackboardError(
      'BLACKBOARD_INVALID_INPUT',
      `maxConcurrentClaims must be an integer between 1 and ${HARD_MAX_CONCURRENT_CLAIMS}.`,
      400,
    );
  }
  return n;
}

function clampTtlMs(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_CLAIM_TTL_MS;
  const n = Number(value);
  if (!Number.isFinite(n) || n < MIN_CLAIM_TTL_MS || n > MAX_CLAIM_TTL_MS) {
    throw new SwarmBlackboardError(
      'BLACKBOARD_INVALID_INPUT',
      `ttlMs must be between ${MIN_CLAIM_TTL_MS} and ${MAX_CLAIM_TTL_MS}.`,
      400,
    );
  }
  return Math.round(n);
}

function writeFileAtomicSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmpPath, 'w', 0o600);
  try {
    writeSync(fd, content, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function boardKeyFor(workspaceId: string, threadId: string): string {
  return `${workspaceId.trim()}::${threadId.trim()}`;
}

export function createSwarmBlackboardRecord(input: {
  workspaceId: string;
  threadId: string;
  visibility?: SwarmBoardVisibility;
  mode?: SwarmCoordinationMode;
  repoRevision?: string;
  maxConcurrentClaims?: number;
  actor: string;
  nowMs?: number;
}): SwarmBlackboardRecord {
  const workspaceId = normalizeId(input.workspaceId, 'workspaceId');
  const threadId = normalizeId(input.threadId, 'threadId');
  const mode: SwarmCoordinationMode = input.mode ?? 'boss-led';
  if (!isValidCoordinationMode(mode)) {
    throw new SwarmBlackboardError('BLACKBOARD_INVALID_INPUT', `Invalid coordination mode "${String(input.mode)}".`, 400);
  }
  const visibility: SwarmBoardVisibility =
    input.visibility === 'public' || input.visibility === 'private' ? input.visibility : 'workspace';
  const repoRevision = normalizeId(input.repoRevision || 'HEAD', 'repoRevision');
  const maxConcurrentClaims = clampConcurrency(input.maxConcurrentClaims, DEFAULT_MAX_CONCURRENT_CLAIMS);
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  const boardId = `bb_${createHash('sha256').update(boardKeyFor(workspaceId, threadId)).digest('hex').slice(0, 12)}`;
  return {
    schema: SWARM_BLACKBOARD_SCHEMA,
    boardId,
    workspaceId,
    threadId,
    visibility,
    mode,
    repoRevision,
    maxConcurrentClaims,
    revision: 1,
    nextFencingToken: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    updatedBy: scrub(input.actor || 'system', 128),
    claims: [],
    leases: [],
    findings: [],
    deadEnds: [],
    authorityNotice: AUTHORITY_NOTICE,
  };
}

/**
 * Pure, deterministic expiry sweep for claims and leases.
 * Any expired claim automatically expires its bound file leases so another agent can take over.
 */
export function pruneExpiredBlackboardState(
  board: SwarmBlackboardRecord,
  nowMs = Date.now(),
): { expiredClaims: number; expiredLeases: number } {
  const nowIso = new Date(nowMs).toISOString();
  let expiredClaims = 0;
  let expiredLeases = 0;
  const expiredClaimIds = new Set<string>();

  for (const claim of board.claims) {
    if (claim.status === 'active' && claim.expiresAtMs <= nowMs) {
      claim.status = 'expired';
      claim.releasedAt = nowIso;
      expiredClaimIds.add(claim.claimId);
      expiredClaims += 1;
    }
  }

  for (const lease of board.leases) {
    if (lease.status === 'active' && (lease.expiresAtMs <= nowMs || (lease.claimId && expiredClaimIds.has(lease.claimId)))) {
      lease.status = 'expired';
      lease.releasedAt = nowIso;
      expiredLeases += 1;
    }
  }

  return { expiredClaims, expiredLeases };
}

/**
 * Computes revision-scoped dead-end views.
 * Dead-ends from earlier repo revisions are preserved in history (`staleForRevision: true`)
 * and NEVER suppress new attempts at `currentRepoRevision`.
 */
export function evaluateDeadEndsForRevision(
  deadEnds: readonly SwarmDeadEndEntry[],
  currentRepoRevision: string,
): { active: SwarmDeadEndView[]; historical: SwarmDeadEndView[]; all: SwarmDeadEndView[] } {
  const rev = normalizeId(currentRepoRevision, 'currentRepoRevision');
  const all: SwarmDeadEndView[] = deadEnds.map((entry) => {
    const matches = entry.repoRevision === rev;
    return {
      ...entry,
      activeForRevision: matches,
      staleForRevision: !matches,
      evaluatedAgainstRevision: rev,
    };
  });
  return {
    active: all.filter((e) => e.activeForRevision),
    historical: all.filter((e) => e.staleForRevision),
    all,
  };
}

export function setBlackboardModeOnRecord(
  board: SwarmBlackboardRecord,
  input: {
    mode: SwarmCoordinationMode;
    expectedRevision: number;
    actor: string;
    repoRevision?: string;
    maxConcurrentClaims?: number;
    visibility?: SwarmBoardVisibility;
    nowMs?: number;
  },
): SwarmBlackboardRecord {
  if (!isValidCoordinationMode(input.mode)) {
    throw new SwarmBlackboardError('BLACKBOARD_INVALID_INPUT', `Invalid coordination mode "${String(input.mode)}".`, 400);
  }
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== board.revision) {
    throw new SwarmBlackboardError(
      'BLACKBOARD_REVISION_CONFLICT',
      `Blackboard revision mismatch: expected ${input.expectedRevision}, current is ${board.revision}.`,
      409,
      { expectedRevision: input.expectedRevision, currentRevision: board.revision },
    );
  }
  const next = structuredClone(board);
  const nowMs = input.nowMs ?? Date.now();
  pruneExpiredBlackboardState(next, nowMs);
  next.mode = input.mode;
  if (input.repoRevision !== undefined) {
    next.repoRevision = normalizeId(input.repoRevision, 'repoRevision');
  }
  if (input.maxConcurrentClaims !== undefined) {
    next.maxConcurrentClaims = clampConcurrency(input.maxConcurrentClaims, next.maxConcurrentClaims);
  }
  if (input.visibility === 'public' || input.visibility === 'workspace' || input.visibility === 'private') {
    next.visibility = input.visibility;
  }
  next.revision += 1;
  next.updatedAt = new Date(nowMs).toISOString();
  next.updatedBy = scrub(input.actor || 'operator', 128);
  return next;
}

function allocateFencingToken(board: SwarmBlackboardRecord): number {
  const currentMax = Math.max(
    Number.isInteger(board.nextFencingToken) && board.nextFencingToken >= 1 ? board.nextFencingToken : 1,
    ...board.claims.map((c) => (Number.isInteger(c.fencingToken) ? c.fencingToken + 1 : 1)),
    ...board.leases.map((l) => (Number.isInteger(l.fencingToken) ? l.fencingToken + 1 : 1)),
  );
  board.nextFencingToken = currentMax + 1;
  return currentMax;
}

function isLeasePathContained(targetPath: string, leasedPath: string): boolean {
  if (leasedPath === '*') return true;
  if (targetPath === '*') return false;
  return targetPath === leasedPath || targetPath.startsWith(`${leasedPath}/`);
}

export function claimWorkUnitOnRecord(
  board: SwarmBlackboardRecord,
  input: {
    unitId: string;
    title: string;
    ownerAgentId: string;
    ownerActorId?: string;
    ownerRole?: string;
    workerProfile?: string;
    workspaceScope: string;
    branchName: string;
    linkedTaskId?: string | null;
    linkedRunId?: string | null;
    ttlMs?: number;
    leasePaths?: string[];
    expectedBoardRevision?: number;
    allowBossLedClaim?: boolean;
    nowMs?: number;
  },
): { board: SwarmBlackboardRecord; claim: SwarmWorkClaim; lease?: SwarmFileLease } {
  if (board.mode !== 'self-organizing' && !input.allowBossLedClaim) {
    throw new SwarmBlackboardError(
      'BLACKBOARD_MODE_REQUIRES_SELF_ORGANIZING',
      `Thread "${board.threadId}" is in "${board.mode}" mode; switch to "self-organizing" before self-claiming work units.`,
      409,
      { mode: board.mode },
    );
  }
  const unitId = normalizeId(input.unitId, 'unitId');
  const title = scrub(normalizeId(input.title, 'title', 300), 300);
  const ownerAgentId = normalizeId(input.ownerAgentId, 'ownerAgentId');
  const ownerActorId = normalizeId(input.ownerActorId ?? ownerAgentId, 'ownerActorId');
  const workspaceScope = normalizeId(input.workspaceScope, 'workspaceScope', 256);
  const branchName = normalizeId(input.branchName, 'branchName', 200);
  const ttlMs = clampTtlMs(input.ttlMs);
  const nowMs = input.nowMs ?? Date.now();

  if (input.expectedBoardRevision !== undefined && input.expectedBoardRevision !== board.revision) {
    throw new SwarmBlackboardError(
      'BLACKBOARD_REVISION_CONFLICT',
      `Blackboard revision mismatch: expected ${input.expectedBoardRevision}, current is ${board.revision}.`,
      409,
      { expectedRevision: input.expectedBoardRevision, currentRevision: board.revision },
    );
  }

  const next = structuredClone(board);
  pruneExpiredBlackboardState(next, nowMs);

  const activeClaims = next.claims.filter((c) => c.status === 'active');

  const existingForUnit = activeClaims.find((c) => c.unitId === unitId);
  if (existingForUnit) {
    throw new SwarmBlackboardError(
      'CLAIM_ALREADY_HELD',
      `Work unit "${unitId}" is already claimed by "${existingForUnit.ownerAgentId}" until ${existingForUnit.expiresAt}.`,
      409,
      {
        unitId,
        heldByAgentId: existingForUnit.ownerAgentId,
        claimId: existingForUnit.claimId,
        expiresAt: existingForUnit.expiresAt,
      },
    );
  }
  if (input.linkedTaskId) {
    const existingForTask = activeClaims.find((c) => c.linkedTaskId === input.linkedTaskId);
    if (existingForTask) {
      throw new SwarmBlackboardError(
        'CLAIM_ALREADY_HELD',
        `Task "${input.linkedTaskId}" is already bound to active claim "${existingForTask.claimId}" (unit "${existingForTask.unitId}").`,
        409,
        {
          linkedTaskId: input.linkedTaskId,
          heldByAgentId: existingForTask.ownerAgentId,
          claimId: existingForTask.claimId,
        },
      );
    }
  }

  const workspaceCollision = activeClaims.find(
    (c) =>
      c.workspaceScope.toLowerCase() === workspaceScope.toLowerCase() ||
      c.branchName.toLowerCase() === branchName.toLowerCase(),
  );
  if (workspaceCollision) {
    throw new SwarmBlackboardError(
      'CLAIM_WORKSPACE_CONFLICT',
      `Isolated workspace/branch "${workspaceScope}" (${branchName}) is already in active use by "${workspaceCollision.ownerAgentId}" on unit "${workspaceCollision.unitId}".`,
      409,
      {
        heldByAgentId: workspaceCollision.ownerAgentId,
        claimId: workspaceCollision.claimId,
        workspaceScope: workspaceCollision.workspaceScope,
        branchName: workspaceCollision.branchName,
      },
    );
  }

  if (activeClaims.length >= next.maxConcurrentClaims) {
    throw new SwarmBlackboardError(
      'CLAIM_CONCURRENCY_LIMIT',
      `Active claim ceiling (${next.maxConcurrentClaims}) reached; wait for an active claim to complete or expire.`,
      409,
      { activeClaims: activeClaims.length, maxConcurrentClaims: next.maxConcurrentClaims },
    );
  }

  const normalizedLeasePaths = (input.leasePaths ?? []).map(normalizeBlackboardLeasePath);
  const uniqueLeasePaths = [...new Set(normalizedLeasePaths)];
  if (uniqueLeasePaths.length > 0) {
    const conflicts = findLeaseConflicts(next, ownerAgentId, null, uniqueLeasePaths);
    if (conflicts.length > 0) {
      throw new SwarmBlackboardError(
        'FILE_LEASE_CONFLICT',
        `File lease conflict on ${conflicts.map((c) => c.requestedPath).join(', ')}.`,
        409,
        { conflicts },
      );
    }
  }

  const nowIso = new Date(nowMs).toISOString();
  const expiresAtMs = nowMs + ttlMs;
  const claimFence = allocateFencingToken(next);
  const claim: SwarmWorkClaim = {
    claimId: `clm_${randomBytes(6).toString('hex')}`,
    unitId,
    title,
    ownerAgentId,
    ownerActorId,
    ownerRole: scrub(input.ownerRole || 'specialist', 128),
    workerProfile: scrub(input.workerProfile || 'default', 128),
    workspaceScope,
    branchName,
    repoRevision: next.repoRevision,
    fencingToken: claimFence,
    ...(input.linkedTaskId !== undefined ? { linkedTaskId: input.linkedTaskId } : {}),
    ...(input.linkedRunId !== undefined ? { linkedRunId: input.linkedRunId } : {}),
    claimedAt: nowIso,
    renewedAt: nowIso,
    ttlMs,
    expiresAtMs,
    expiresAt: new Date(expiresAtMs).toISOString(),
    revision: 1,
    status: 'active',
    authorityBoundary: 'informational-only',
  };
  next.claims.push(claim);

  let lease: SwarmFileLease | undefined;
  if (uniqueLeasePaths.length > 0) {
    const leaseFence = allocateFencingToken(next);
    lease = {
      leaseId: `fls_${randomBytes(6).toString('hex')}`,
      claimId: claim.claimId,
      agentId: ownerAgentId,
      holderActorId: ownerActorId,
      fencingToken: leaseFence,
      revision: 1,
      paths: uniqueLeasePaths,
      acquiredAt: nowIso,
      expiresAtMs,
      expiresAt: claim.expiresAt,
      status: 'active',
    };
    next.leases.push(lease);
  }

  next.revision += 1;
  next.updatedAt = nowIso;
  next.updatedBy = ownerAgentId;
  return { board: next, claim: structuredClone(claim), ...(lease ? { lease: structuredClone(lease) } : {}) };
}

export function transitionClaimOnRecord(
  board: SwarmBlackboardRecord,
  input: {
    claimId: string;
    action: 'renew' | 'release' | 'complete';
    actorAgentId: string;
    actorIdentity?: string;
    expectedClaimRevision: number;
    expectedFencingToken?: number;
    allowManagerOverride?: boolean;
    ttlMs?: number;
    completionSummary?: string;
    nowMs?: number;
  },
): { board: SwarmBlackboardRecord; claim: SwarmWorkClaim } {
  const claimId = normalizeId(input.claimId, 'claimId');
  const actorAgentId = normalizeId(input.actorAgentId, 'actorAgentId');
  const actorIdentity = normalizeId(input.actorIdentity ?? actorAgentId, 'actorIdentity');
  const nowMs = input.nowMs ?? Date.now();
  const next = structuredClone(board);
  pruneExpiredBlackboardState(next, nowMs);

  const claim = next.claims.find((c) => c.claimId === claimId);
  if (!claim) {
    throw new SwarmBlackboardError('CLAIM_NOT_FOUND', `Claim "${claimId}" not found.`, 404);
  }
  if (claim.status !== 'active') {
    throw new SwarmBlackboardError(
      'CLAIM_NOT_ACTIVE',
      `Claim "${claimId}" is "${claim.status}" and cannot be transitioned via "${input.action}".`,
      409,
      { status: claim.status },
    );
  }
  if (!input.allowManagerOverride && input.expectedFencingToken === undefined) {
    throw new SwarmBlackboardError(
      'STALE_LEASE_FENCING_TOKEN',
      `expectedFencingToken is required to ${input.action} claim "${claimId}".`,
      409,
      { currentFencingToken: claim.fencingToken },
    );
  }
  if (input.expectedFencingToken !== undefined && claim.fencingToken !== input.expectedFencingToken) {
    throw new SwarmBlackboardError(
      'STALE_LEASE_FENCING_TOKEN',
      `Stale claim fencing token: expected ${input.expectedFencingToken}, active token is ${claim.fencingToken}.`,
      409,
      { expectedFencingToken: input.expectedFencingToken, currentFencingToken: claim.fencingToken },
    );
  }
  if (claim.revision !== input.expectedClaimRevision) {
    throw new SwarmBlackboardError(
      'CLAIM_REVISION_CONFLICT',
      `Claim revision mismatch: expected ${input.expectedClaimRevision}, current is ${claim.revision}.`,
      409,
      { expectedRevision: input.expectedClaimRevision, currentRevision: claim.revision },
    );
  }
  const claimOwnerActor = claim.ownerActorId || claim.ownerAgentId;
  const sameOwner =
    normalizeAgentKey(claim.ownerAgentId) === normalizeAgentKey(actorAgentId) &&
    normalizeAgentKey(claimOwnerActor) === normalizeAgentKey(actorIdentity);
  if (!sameOwner && !(input.action === 'release' && input.allowManagerOverride)) {
    throw new SwarmBlackboardError(
      'CLAIM_OWNER_MISMATCH',
      `Only authenticated claim owner "${claim.ownerAgentId}" (${claimOwnerActor}) can ${input.action} claim "${claimId}".`,
      403,
    );
  }

  const nowIso = new Date(nowMs).toISOString();
  if (input.action === 'renew') {
    const ttlMs = input.ttlMs !== undefined ? clampTtlMs(input.ttlMs) : claim.ttlMs;
    claim.ttlMs = ttlMs;
    claim.renewedAt = nowIso;
    claim.expiresAtMs = nowMs + ttlMs;
    claim.expiresAt = new Date(claim.expiresAtMs).toISOString();
    claim.revision += 1;
    for (const lease of next.leases) {
      if (lease.claimId === claim.claimId && lease.status === 'active') {
        lease.expiresAtMs = claim.expiresAtMs;
        lease.expiresAt = claim.expiresAt;
      }
    }
  } else {
    claim.status = input.action === 'complete' ? 'completed' : 'released';
    claim.revision += 1;
    if (input.action === 'complete') {
      claim.completedAt = nowIso;
      if (input.completionSummary) claim.completionSummary = scrub(input.completionSummary, 2_000);
    } else {
      claim.releasedAt = nowIso;
    }
    for (const lease of next.leases) {
      if (lease.claimId === claim.claimId && lease.status === 'active') {
        lease.status = 'released';
        lease.releasedAt = nowIso;
      }
    }
  }

  next.revision += 1;
  next.updatedAt = nowIso;
  next.updatedBy = actorAgentId;
  return { board: next, claim: structuredClone(claim) };
}

function findLeaseConflicts(
  board: SwarmBlackboardRecord,
  agentId: string,
  claimId: string | null,
  paths: readonly string[],
): SwarmFileLeaseConflict[] {
  const conflicts: SwarmFileLeaseConflict[] = [];
  const normAgent = normalizeAgentKey(agentId);
  for (const existing of board.leases) {
    if (existing.status !== 'active') continue;
    if (normalizeAgentKey(existing.agentId) === normAgent && existing.claimId === claimId) continue;
    for (const reqPath of paths) {
      for (const heldPath of existing.paths) {
        if (doLeasePathsOverlap(reqPath, heldPath)) {
          conflicts.push({
            requestedPath: reqPath,
            heldPath,
            heldByAgentId: existing.agentId,
            leaseId: existing.leaseId,
            claimId: existing.claimId,
            fencingToken: existing.fencingToken ?? 1,
            expiresAt: existing.expiresAt,
          });
        }
      }
    }
  }
  return conflicts;
}

export function acquireFileLeaseOnRecord(
  board: SwarmBlackboardRecord,
  input: {
    agentId: string;
    holderActorId?: string;
    claimId?: string | null;
    paths: string[];
    ttlMs?: number;
    nowMs?: number;
  },
): { board: SwarmBlackboardRecord; lease: SwarmFileLease } {
  const agentId = normalizeId(input.agentId, 'agentId');
  const holderActorId = normalizeId(input.holderActorId ?? agentId, 'holderActorId');
  if (!Array.isArray(input.paths) || input.paths.length === 0) {
    throw new SwarmBlackboardError('BLACKBOARD_INVALID_INPUT', 'At least one relative path is required for a file lease.', 400);
  }
  const uniquePaths = [...new Set(input.paths.map(normalizeBlackboardLeasePath))];
  const ttlMs = clampTtlMs(input.ttlMs);
  const nowMs = input.nowMs ?? Date.now();
  const next = structuredClone(board);
  pruneExpiredBlackboardState(next, nowMs);

  let claimId: string | null = null;
  if (input.claimId) {
    const claim = next.claims.find((c) => c.claimId === input.claimId);
    if (!claim) throw new SwarmBlackboardError('CLAIM_NOT_FOUND', `Claim "${input.claimId}" not found.`, 404);
    if (claim.status !== 'active') throw new SwarmBlackboardError('CLAIM_NOT_ACTIVE', `Claim "${input.claimId}" is not active.`, 409);
    const claimOwnerActor = claim.ownerActorId || claim.ownerAgentId;
    if (
      normalizeAgentKey(claim.ownerAgentId) !== normalizeAgentKey(agentId) ||
      normalizeAgentKey(claimOwnerActor) !== normalizeAgentKey(holderActorId)
    ) {
      throw new SwarmBlackboardError('CLAIM_OWNER_MISMATCH', `Agent "${agentId}" (${holderActorId}) does not own claim "${input.claimId}".`, 403);
    }
    claimId = claim.claimId;
  }

  const conflicts = findLeaseConflicts(next, agentId, claimId, uniquePaths);
  if (conflicts.length > 0) {
    throw new SwarmBlackboardError(
      'FILE_LEASE_CONFLICT',
      `File lease conflict on ${conflicts.map((c) => c.requestedPath).join(', ')}.`,
      409,
      { conflicts },
    );
  }

  const nowIso = new Date(nowMs).toISOString();
  const expiresAtMs = nowMs + ttlMs;
  const leaseFence = allocateFencingToken(next);
  const lease: SwarmFileLease = {
    leaseId: `fls_${randomBytes(6).toString('hex')}`,
    claimId,
    agentId,
    holderActorId,
    fencingToken: leaseFence,
    revision: 1,
    paths: uniquePaths,
    acquiredAt: nowIso,
    expiresAtMs,
    expiresAt: new Date(expiresAtMs).toISOString(),
    status: 'active',
  };
  next.leases.push(lease);
  next.revision += 1;
  next.updatedAt = nowIso;
  next.updatedBy = agentId;
  return { board: next, lease: structuredClone(lease) };
}

export function renewFileLeaseOnRecord(
  board: SwarmBlackboardRecord,
  input: {
    leaseId: string;
    actorAgentId: string;
    actorIdentity?: string;
    expectedFencingToken: number;
    ttlMs?: number;
    nowMs?: number;
  },
): { board: SwarmBlackboardRecord; lease: SwarmFileLease } {
  const leaseId = normalizeId(input.leaseId, 'leaseId');
  const actorAgentId = normalizeId(input.actorAgentId, 'actorAgentId');
  const actorIdentity = normalizeId(input.actorIdentity ?? actorAgentId, 'actorIdentity');
  const nowMs = input.nowMs ?? Date.now();
  const next = structuredClone(board);
  pruneExpiredBlackboardState(next, nowMs);

  const lease = next.leases.find((l) => l.leaseId === leaseId);
  if (!lease) throw new SwarmBlackboardError('FILE_LEASE_NOT_FOUND', `File lease "${leaseId}" not found.`, 404);
  if (lease.status !== 'active' || lease.fencingToken !== input.expectedFencingToken) {
    throw new SwarmBlackboardError(
      'STALE_LEASE_FENCING_TOKEN',
      `File lease "${leaseId}" is "${lease.status}" or fencing token ${input.expectedFencingToken} is stale.`,
      409,
      { status: lease.status, currentFencingToken: lease.fencingToken },
    );
  }
  const holderActor = lease.holderActorId || lease.agentId;
  if (
    normalizeAgentKey(lease.agentId) !== normalizeAgentKey(actorAgentId) ||
    normalizeAgentKey(holderActor) !== normalizeAgentKey(actorIdentity)
  ) {
    throw new SwarmBlackboardError('LEASE_HOLDER_MISMATCH', `Only lease holder "${lease.agentId}" (${holderActor}) can renew lease "${leaseId}".`, 403);
  }
  const ttlMs = clampTtlMs(input.ttlMs);
  const nowIso = new Date(nowMs).toISOString();
  lease.expiresAtMs = nowMs + ttlMs;
  lease.expiresAt = new Date(lease.expiresAtMs).toISOString();
  lease.revision = (lease.revision ?? 1) + 1;
  next.revision += 1;
  next.updatedAt = nowIso;
  next.updatedBy = actorAgentId;
  return { board: next, lease: structuredClone(lease) };
}

/**
 * Fail-closed lease fencing verification before any fenced write/mutation.
 * Rejects expired/released leases, mismatched fencing tokens, wrong holders, uncovered paths,
 * or superseded leases where a successor holds a higher fencing token on an overlapping path.
 */
export function assertFileLeaseFencingOnRecord(
  board: SwarmBlackboardRecord,
  input: {
    leaseId: string;
    actorAgentId: string;
    actorIdentity?: string;
    expectedFencingToken: number;
    path: string;
    nowMs?: number;
  },
): SwarmFileLease {
  const leaseId = normalizeId(input.leaseId, 'leaseId');
  const actorAgentId = normalizeId(input.actorAgentId, 'actorAgentId');
  const actorIdentity = normalizeId(input.actorIdentity ?? actorAgentId, 'actorIdentity');
  const targetPath = normalizeBlackboardLeasePath(input.path);
  const nowMs = input.nowMs ?? Date.now();
  const working = structuredClone(board);
  pruneExpiredBlackboardState(working, nowMs);

  const lease = working.leases.find((l) => l.leaseId === leaseId);
  if (!lease) throw new SwarmBlackboardError('FILE_LEASE_NOT_FOUND', `File lease "${leaseId}" not found.`, 404);
  if (lease.status !== 'active' || lease.fencingToken !== input.expectedFencingToken) {
    throw new SwarmBlackboardError(
      'STALE_LEASE_FENCING_TOKEN',
      `Stale lease fence on "${leaseId}": lease is "${lease.status}" (token=${lease.fencingToken}, supplied=${input.expectedFencingToken}).`,
      409,
      { status: lease.status, currentFencingToken: lease.fencingToken, suppliedFencingToken: input.expectedFencingToken },
    );
  }
  const holderActor = lease.holderActorId || lease.agentId;
  if (
    normalizeAgentKey(lease.agentId) !== normalizeAgentKey(actorAgentId) ||
    normalizeAgentKey(holderActor) !== normalizeAgentKey(actorIdentity)
  ) {
    throw new SwarmBlackboardError('LEASE_HOLDER_MISMATCH', `Authenticated actor "${actorAgentId}" (${actorIdentity}) does not hold lease "${leaseId}".`, 403);
  }
  if (!lease.paths.some((p) => isLeasePathContained(targetPath, p))) {
    throw new SwarmBlackboardError('FILE_LEASE_CONFLICT', `Path "${targetPath}" is outside leased paths for "${leaseId}".`, 403);
  }
  const superseding = working.leases.find(
    (other) =>
      other.leaseId !== lease.leaseId &&
      other.status === 'active' &&
      other.fencingToken > lease.fencingToken &&
      other.paths.some((p) => doLeasePathsOverlap(targetPath, p)),
  );
  if (superseding) {
    throw new SwarmBlackboardError(
      'STALE_LEASE_FENCING_TOKEN',
      `Lease "${leaseId}" (token ${lease.fencingToken}) is superseded by active lease "${superseding.leaseId}" (token ${superseding.fencingToken}).`,
      409,
      { supersedingLeaseId: superseding.leaseId, supersedingFencingToken: superseding.fencingToken },
    );
  }
  return structuredClone(lease);
}

export function releaseFileLeaseOnRecord(
  board: SwarmBlackboardRecord,
  input: {
    leaseId: string;
    actorAgentId: string;
    actorIdentity?: string;
    expectedFencingToken?: number;
    allowManagerOverride?: boolean;
    nowMs?: number;
  },
): { board: SwarmBlackboardRecord; lease: SwarmFileLease } {
  const leaseId = normalizeId(input.leaseId, 'leaseId');
  const actorAgentId = normalizeId(input.actorAgentId, 'actorAgentId');
  const actorIdentity = normalizeId(input.actorIdentity ?? actorAgentId, 'actorIdentity');
  const nowMs = input.nowMs ?? Date.now();
  const next = structuredClone(board);
  pruneExpiredBlackboardState(next, nowMs);

  const lease = next.leases.find((l) => l.leaseId === leaseId);
  if (!lease) throw new SwarmBlackboardError('FILE_LEASE_NOT_FOUND', `File lease "${leaseId}" not found.`, 404);
  if (!input.allowManagerOverride && input.expectedFencingToken === undefined) {
    throw new SwarmBlackboardError(
      'STALE_LEASE_FENCING_TOKEN',
      `expectedFencingToken is required to release lease "${leaseId}".`,
      409,
      { currentFencingToken: lease.fencingToken },
    );
  }
  if (input.expectedFencingToken !== undefined && (lease.status !== 'active' || lease.fencingToken !== input.expectedFencingToken)) {
    throw new SwarmBlackboardError(
      'STALE_LEASE_FENCING_TOKEN',
      `Cannot release lease "${leaseId}": status is "${lease.status}" or fencing token ${input.expectedFencingToken} is stale.`,
      409,
    );
  }
  const holderActor = lease.holderActorId || lease.agentId;
  const sameOwner =
    normalizeAgentKey(lease.agentId) === normalizeAgentKey(actorAgentId) &&
    normalizeAgentKey(holderActor) === normalizeAgentKey(actorIdentity);
  if (!sameOwner && !input.allowManagerOverride) {
    throw new SwarmBlackboardError('LEASE_HOLDER_MISMATCH', `Only lease holder "${lease.agentId}" (${holderActor}) can release lease "${leaseId}".`, 403);
  }

  const nowIso = new Date(nowMs).toISOString();
  lease.status = 'released';
  lease.releasedAt = nowIso;
  lease.revision = (lease.revision ?? 1) + 1;
  next.revision += 1;
  next.updatedAt = nowIso;
  next.updatedBy = actorAgentId;
  return { board: next, lease: structuredClone(lease) };
}

export function recordVerifiedFindingOnRecord(
  board: SwarmBlackboardRecord,
  input: {
    claimId: string;
    verifierAgentId: string;
    verifierActorId?: string;
    verdict: SwarmFindingVerdict;
    summary: string;
    evidenceRefs?: string[];
    repoRevision?: string;
    nowMs?: number;
  },
): { board: SwarmBlackboardRecord; finding: SwarmVerifiedFinding } {
  const claimId = normalizeId(input.claimId, 'claimId');
  const verifierAgentId = normalizeId(input.verifierAgentId, 'verifierAgentId');
  const verifierActorId = normalizeId(input.verifierActorId ?? verifierAgentId, 'verifierActorId');
  const summary = scrub(normalizeId(input.summary, 'summary', 2_000), 2_000);
  if (!['verified', 'rejected', 'needs_revision'].includes(input.verdict)) {
    throw new SwarmBlackboardError('BLACKBOARD_INVALID_INPUT', `Invalid verdict "${String(input.verdict)}".`, 400);
  }
  const nowMs = input.nowMs ?? Date.now();
  const next = structuredClone(board);
  pruneExpiredBlackboardState(next, nowMs);

  const claim = next.claims.find((c) => c.claimId === claimId);
  if (!claim) {
    throw new SwarmBlackboardError('CLAIM_NOT_FOUND', `Claim "${claimId}" not found.`, 404);
  }
  const implementerActorId = claim.ownerActorId || claim.ownerAgentId;
  if (
    normalizeAgentKey(claim.ownerAgentId) === normalizeAgentKey(verifierAgentId) ||
    normalizeAgentKey(implementerActorId) === normalizeAgentKey(verifierActorId)
  ) {
    throw new SwarmBlackboardError(
      'SELF_VERIFICATION_FORBIDDEN',
      `Authenticated verifier "${verifierAgentId}" (${verifierActorId}) cannot independently verify claim "${claimId}" implemented by "${claim.ownerAgentId}" (${implementerActorId}).`,
      403,
      {
        claimId,
        implementerAgentId: claim.ownerAgentId,
        implementerActorId,
        verifierAgentId,
        verifierActorId,
      },
    );
  }

  const evidenceRefs = Array.isArray(input.evidenceRefs)
    ? input.evidenceRefs.map((e) => scrub(e, 300)).filter(Boolean).slice(0, 20)
    : [];
  const nowIso = new Date(nowMs).toISOString();
  const finding: SwarmVerifiedFinding = {
    findingId: `fnd_${randomBytes(6).toString('hex')}`,
    claimId: claim.claimId,
    unitId: claim.unitId,
    implementerAgentId: claim.ownerAgentId,
    implementerActorId,
    verifierAgentId,
    verifierActorId,
    ...(claim.linkedTaskId !== undefined ? { linkedTaskId: claim.linkedTaskId } : {}),
    verdict: input.verdict,
    summary,
    evidenceRefs,
    repoRevision: normalizeId(input.repoRevision || claim.repoRevision || next.repoRevision, 'repoRevision'),
    verifiedAt: nowIso,
    authorityBoundary: 'informational-only',
  };
  next.findings.push(finding);
  next.revision += 1;
  next.updatedAt = nowIso;
  next.updatedBy = verifierAgentId;
  return { board: next, finding: structuredClone(finding) };
}

export function recordDeadEndOnRecord(
  board: SwarmBlackboardRecord,
  input: {
    unitId: string;
    agentId: string;
    strategy: string;
    failingCommand: string;
    errorSummary: string;
    repoRevision: string;
    contextDigest?: string;
    nowMs?: number;
  },
): { board: SwarmBlackboardRecord; deadEnd: SwarmDeadEndEntry } {
  const unitId = normalizeId(input.unitId, 'unitId');
  const agentId = normalizeId(input.agentId, 'agentId');
  const strategy = scrub(normalizeId(input.strategy, 'strategy', 1_000), 1_000);
  const failingCommand = scrub(normalizeId(input.failingCommand, 'failingCommand', 1_000), 1_000);
  const errorSummary = scrub(normalizeId(input.errorSummary, 'errorSummary', 2_000), 2_000);
  const repoRevision = normalizeId(input.repoRevision, 'repoRevision');
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const contextDigest = input.contextDigest
    ? scrub(input.contextDigest, 128)
    : createHash('sha256')
        .update(`${unitId}|${repoRevision}|${strategy}|${failingCommand}`, 'utf8')
        .digest('hex')
        .slice(0, 24);

  const next = structuredClone(board);
  pruneExpiredBlackboardState(next, nowMs);

  const deadEnd: SwarmDeadEndEntry = {
    deadEndId: `de_${randomBytes(6).toString('hex')}`,
    unitId,
    agentId,
    strategy,
    failingCommand,
    errorSummary,
    repoRevision,
    contextDigest,
    recordedAt: nowIso,
    authorityBoundary: 'informational-only',
  };
  next.deadEnds.push(deadEnd);
  next.revision += 1;
  next.updatedAt = nowIso;
  next.updatedBy = agentId;
  return { board: next, deadEnd: structuredClone(deadEnd) };
}

export function redactBlackboardForPublic(board: SwarmBlackboardRecord): Record<string, unknown> {
  if (board.visibility === 'public') {
    return {
      ...structuredClone(board),
      deadEndEvaluation: evaluateDeadEndsForRevision(board.deadEnds, board.repoRevision),
    };
  }
  return {
    schema: board.schema,
    boardId: board.boardId,
    workspaceId: board.workspaceId,
    threadId: board.threadId,
    visibility: board.visibility,
    mode: board.mode,
    revision: board.revision,
    redacted: true,
    activeClaimsCount: board.claims.filter((c) => c.status === 'active').length,
    activeLeasesCount: board.leases.filter((l) => l.status === 'active').length,
    verifiedFindingsCount: board.findings.filter((f) => f.verdict === 'verified').length,
    authorityNotice: AUTHORITY_NOTICE,
  };
}

/**
 * File-backed durable Shared Context Blackboard store with on-disk CAS fencing and crash-safe
 * atomic persistence (for Desktop Panel and standalone tests).
 */
export class SwarmBlackboardStore {
  private state: SwarmBlackboardStoreFile;
  private readonly nowMs: () => number;

  constructor(
    private readonly stateFilePath: string,
    options: { nowMs?: () => number } = {},
  ) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.state = this.load();
  }

  private empty(): SwarmBlackboardStoreFile {
    return {
      schema: SWARM_BLACKBOARD_STORE_SCHEMA,
      storeRevision: 0,
      updatedAt: new Date(this.nowMs()).toISOString(),
      boards: {},
    };
  }

  private load(): SwarmBlackboardStoreFile {
    if (!existsSync(this.stateFilePath)) return this.empty();
    try {
      const parsed = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as SwarmBlackboardStoreFile;
      if (parsed && parsed.schema === SWARM_BLACKBOARD_STORE_SCHEMA && parsed.boards && typeof parsed.boards === 'object') {
        return parsed;
      }
    } catch {
      // fall through to quarantine
    }
    const quarantine = `${this.stateFilePath}.corrupt-${this.nowMs()}`;
    try {
      renameSync(this.stateFilePath, quarantine);
    } catch {
      // ignore
    }
    return this.empty();
  }

  private commit(next: SwarmBlackboardStoreFile): void {
    if (!existsSync(this.stateFilePath)) {
      if (this.state.storeRevision !== 0) {
        throw new SwarmBlackboardError(
          'BLACKBOARD_STORE_CONFLICT',
          'Blackboard store file disappeared externally; reload before retrying.',
          409,
        );
      }
    } else {
      let onDisk: SwarmBlackboardStoreFile;
      try {
        onDisk = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as SwarmBlackboardStoreFile;
      } catch {
        throw new SwarmBlackboardError('BLACKBOARD_STORE_CONFLICT', 'Blackboard store on disk is unreadable.', 409);
      }
      if (canonicalDecisionJson(onDisk) !== canonicalDecisionJson(this.state)) {
        throw new SwarmBlackboardError(
          'BLACKBOARD_STORE_CONFLICT',
          'Blackboard store on disk changed outside this instance; reload before retrying.',
          409,
        );
      }
    }
    writeFileAtomicSync(this.stateFilePath, `${JSON.stringify(next, null, 2)}\n`);
    this.state = next;
  }

  public getOrCreate(input: {
    workspaceId: string;
    threadId: string;
    visibility?: SwarmBoardVisibility;
    mode?: SwarmCoordinationMode;
    repoRevision?: string;
    maxConcurrentClaims?: number;
    actor: string;
  }): SwarmBlackboardRecord {
    const key = boardKeyFor(input.workspaceId, input.threadId);
    const existing = this.state.boards[key];
    if (existing) {
      const cloned = structuredClone(existing);
      const swept = pruneExpiredBlackboardState(cloned, this.nowMs());
      if (swept.expiredClaims > 0 || swept.expiredLeases > 0) {
        const next = structuredClone(this.state);
        next.boards[key] = cloned;
        next.storeRevision += 1;
        next.updatedAt = new Date(this.nowMs()).toISOString();
        this.commit(next);
      }
      return structuredClone(cloned);
    }
    const created = createSwarmBlackboardRecord({ ...input, nowMs: this.nowMs() });
    const next = structuredClone(this.state);
    next.boards[key] = created;
    next.storeRevision += 1;
    next.updatedAt = new Date(this.nowMs()).toISOString();
    this.commit(next);
    return structuredClone(created);
  }

  public get(workspaceId: string, threadId: string): SwarmBlackboardRecord | null {
    const key = boardKeyFor(workspaceId, threadId);
    const existing = this.state.boards[key];
    if (!existing) return null;
    const cloned = structuredClone(existing);
    pruneExpiredBlackboardState(cloned, this.nowMs());
    return cloned;
  }

  public list(workspaceId?: string): SwarmBlackboardRecord[] {
    const now = this.nowMs();
    return Object.values(this.state.boards)
      .filter((b) => !workspaceId || b.workspaceId === workspaceId)
      .map((b) => {
        const cloned = structuredClone(b);
        pruneExpiredBlackboardState(cloned, now);
        return cloned;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public mutate<T>(
    workspaceId: string,
    threadId: string,
    mutator: (board: SwarmBlackboardRecord, nowMs: number) => { board: SwarmBlackboardRecord; result: T },
  ): { board: SwarmBlackboardRecord; result: T } {
    const key = boardKeyFor(workspaceId, threadId);
    const existing = this.state.boards[key];
    if (!existing) {
      throw new SwarmBlackboardError('BLACKBOARD_NOT_FOUND', `Blackboard for ${workspaceId}/${threadId} not found.`, 404);
    }
    const now = this.nowMs();
    const { board: updated, result } = mutator(existing, now);
    const next = structuredClone(this.state);
    next.boards[key] = updated;
    next.storeRevision += 1;
    next.updatedAt = new Date(now).toISOString();
    this.commit(next);
    return { board: structuredClone(updated), result };
  }
}
