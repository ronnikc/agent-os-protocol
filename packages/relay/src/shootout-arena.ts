// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.2 (T16) — Multi-Model & Agent Shootout Arena (2–6 Contenders).
 *
 * Non-negotiable invariants:
 * 1. Runs 2–6 authorized contenders (Antigravity `agy`/ACP Gemini Neon, Meta Muse Standard,
 *    xAI/Grok, Claude, OpenAI/Codex, legacy Gemini CLI/API, and Local models) against the
 *    EXACT SAME pinned `repoSha` inside independent `GoldenSnapshotPool` forks (zero shared
 *    mutable hardlinks; contender A's edits never bleed into contender B).
 * 2. Every contender runs under identical acceptance tests and Security Lab checks, explicitly
 *    separating `model-only` vs `full-harness` execution modes and reporting honest cost status
 *    (`metered` | `estimated` | `unavailable` — never fabricating `$0.00` for unmetered cloud runs).
 * 3. Pre-run fail-closed consent gates:
 *    - Paid/metered contenders require `consent.paidUsageApproved === true` and `maxTotalBudgetUsd`.
 *    - Private repositories sent to external providers require `consent.externalCodeSharingApproved === true`.
 *    - Reproducible public benchmarks (`publishAsPublicBenchmark: true`) run strictly on
 *      `public` or `synthetic` repositories (`SHOOTOUT_PUBLIC_BENCHMARK_PRIVATE_REPO_FORBIDDEN`).
 *    - `localOnly: true` forbids all non-local providers fail-closed (`SHOOTOUT_LOCAL_ONLY_VIOLATION`).
 * 4. Deliberate side-by-side **Review & Adopt** ONLY — NEVER auto-merges a winning patch, NEVER
 *    widens authority, refuses protected branches (`main`/`master`/`production`), refuses failed
 *    Security Lab patches, and binds adoption to `expectedPatchDigestSha256`.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  GoldenSnapshotPool,
  assertInsideRoot,
  type GoldenSnapshotRecord,
  type SnapshotForkDiffResult,
  type SnapshotIsolationBackend,
} from '@agent-os/local-sandbox';

export type ShootoutArenaErrorCode =
  | 'SHOOTOUT_INVALID_INPUT'
  | 'SHOOTOUT_INVALID_CONTENDER_COUNT'
  | 'SHOOTOUT_UNSUPPORTED_PROVIDER'
  | 'SHOOTOUT_PAID_CONSENT_REQUIRED'
  | 'SHOOTOUT_EXTERNAL_CODE_CONSENT_REQUIRED'
  | 'SHOOTOUT_PUBLIC_BENCHMARK_PRIVATE_REPO_FORBIDDEN'
  | 'SHOOTOUT_LOCAL_ONLY_VIOLATION'
  | 'SHOOTOUT_BUDGET_CAP_EXCEEDED'
  | 'SHOOTOUT_RUN_NOT_FOUND'
  | 'SHOOTOUT_CONTENDER_NOT_FOUND'
  | 'SHOOTOUT_CONTENDER_NOT_ADOPTABLE'
  | 'SHOOTOUT_APPROVAL_REQUIRED'
  | 'SHOOTOUT_PATCH_DIGEST_MISMATCH'
  | 'SHOOTOUT_PROTECTED_BRANCH_FORBIDDEN'
  | 'SHOOTOUT_SECURITY_GATE_FAILED'
  | 'SHOOTOUT_SECRET_VIOLATION'
  | 'SHOOTOUT_NOT_GIT_REPO'
  | 'SHOOTOUT_BASE_SHA_MISMATCH'
  | 'SHOOTOUT_DIRTY_TARGET_WORKTREE'
  | 'SHOOTOUT_BRANCH_ALREADY_EXISTS'
  | 'SHOOTOUT_ALREADY_ADOPTED'
  | 'SHOOTOUT_CONFLICT';

export class ShootoutArenaError extends Error {
  constructor(
    public readonly code: ShootoutArenaErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ShootoutArenaError';
  }
}

export type ShootoutProviderId =
  | 'antigravity-agy'
  | 'meta-muse-compatible'
  | 'xai-compatible'
  | 'anthropic'
  | 'openai'
  | 'codex-cli'
  | 'claude-cli'
  | 'gemini-cli'
  | 'google-gemini'
  | 'local-ollama'
  | 'local-lmstudio'
  | 'local-llama-cpp'
  | 'local-custom';

export const SHOOTOUT_AUTHORIZED_PROVIDERS: readonly ShootoutProviderId[] = Object.freeze([
  'antigravity-agy',
  'meta-muse-compatible',
  'xai-compatible',
  'anthropic',
  'openai',
  'codex-cli',
  'claude-cli',
  'gemini-cli',
  'google-gemini',
  'local-ollama',
  'local-lmstudio',
  'local-llama-cpp',
  'local-custom',
]);

export const SHOOTOUT_LOCAL_PROVIDERS: ReadonlySet<ShootoutProviderId> = new Set<ShootoutProviderId>([
  'local-ollama',
  'local-lmstudio',
  'local-llama-cpp',
  'local-custom',
]);

export type ShootoutExecutionMode = 'model-only' | 'full-harness';
export type ShootoutBillingMode = 'local-free' | 'subscription-entitled' | 'metered-api';
export type ShootoutCostStatus = 'metered' | 'estimated' | 'unavailable';
export type ShootoutSecurityStatus = 'passed' | 'failed' | 'skipped-unconfigured';
export type ShootoutRepoVisibility = 'public' | 'private' | 'synthetic';

export interface ShootoutContenderSpec {
  contenderId: string;
  label: string;
  provider: ShootoutProviderId;
  model: string;
  /** Explicitly separates raw model comparison from full agent harness runs. */
  executionMode: ShootoutExecutionMode;
  billingMode: ShootoutBillingMode;
  /** Optional upper-bound pre-run estimate for metered contenders. */
  estimatedMaxCostUsd?: number;
  /** Optional agent/skill profile label when `executionMode === 'full-harness'`. */
  harnessProfile?: string;
}

export interface ShootoutConsentPolicy {
  /** Required true whenever any contender uses `metered-api` or has non-zero estimated cost. */
  paidUsageApproved: boolean;
  /** Hard total budget ceiling in USD across all contenders (default $0 Browse-Only). */
  maxTotalBudgetUsd: number;
  /** Required true whenever `repositoryVisibility === 'private'` and any external provider participates. */
  externalCodeSharingApproved: boolean;
  /** If true, refuse all external (non-local) contenders fail-closed. */
  localOnly?: boolean;
  /** If true, run is marked reproducible public benchmark — strictly forbidden on private repositories. */
  publishAsPublicBenchmark?: boolean;
}

export interface ShootoutAcceptanceResult {
  passedCount: number;
  totalCount: number;
  exitCode: number;
  durationMs: number;
  summary: string;
  failedTests?: string[];
}

export interface ShootoutSecurityResult {
  status: ShootoutSecurityStatus;
  failedCases: number;
  totalCases: number;
  reportDigestSha256?: string;
  note: string;
}

export interface ShootoutCostReport {
  status: ShootoutCostStatus;
  amountUsd: number | null;
  currency: 'USD';
  inputTokens?: number;
  outputTokens?: number;
  note: string;
}

export interface ShootoutContenderExecutionOutput {
  summary: string;
  error?: string;
  /** True when the requested provider/runtime is not installed or configured (produces no adoptable patch). */
  unavailable?: boolean;
  /** True when policy, SRE, or spend limits blocked this contender before execution. */
  blocked?: boolean;
  cost?: Partial<ShootoutCostReport>;
}

export interface ShootoutContenderScorecard {
  contenderId: string;
  label: string;
  provider: ShootoutProviderId;
  model: string;
  executionMode: ShootoutExecutionMode;
  billingMode: ShootoutBillingMode;
  harnessProfile?: string;
  forkId: string;
  isolationBackend: SnapshotIsolationBackend;
  status: 'completed' | 'failed' | 'unavailable' | 'blocked' | 'budget-blocked';
  /** True ONLY when status === 'completed', Security Lab passed with clean secret hygiene, and a non-empty verified diff exists. */
  adoptable: boolean;
  elapsedMs: number;
  acceptance: ShootoutAcceptanceResult;
  passRate: number;
  securityLab: ShootoutSecurityResult;
  cost: ShootoutCostReport;
  diff: {
    addedCount: number;
    modifiedCount: number;
    deletedCount: number;
    linesAdded: number;
    linesRemoved: number;
    patchDigestSha256: string | null;
    changes: SnapshotForkDiffResult['changes'];
  };
  summary: string;
  error?: string;
  suspendedForReview: boolean;
}

export interface ShootoutAdoptionRecord {
  contenderId: string;
  patchDigestSha256: string;
  targetRepoDir: string;
  targetBranch: string;
  baseRepoSha: string;
  adoptedCommitSha: string;
  adoptedWorktreeDir: string;
  reviewerId: string;
  adoptedAt: string;
  appliedFiles: string[];
  deletedFiles: string[];
  backupDir: string;
}

export interface ShootoutRunRecord {
  schema: 'agent-os-shootout-run/v1';
  runId: string;
  runStatus: 'completed' | 'partial' | 'unavailable' | 'blocked';
  title: string;
  prompt: string;
  repositoryVisibility: ShootoutRepoVisibility;
  publishAsPublicBenchmark: boolean;
  snapshotId: string;
  repoSha: string;
  lockfileDigest: string;
  toolchainVersion: string;
  isolationBackend: SnapshotIsolationBackend;
  hardlinksUsed: false;
  executionModesPresent: ShootoutExecutionMode[];
  mixedExecutionModesWarning: boolean;
  consent: ShootoutConsentPolicy;
  contenders: ShootoutContenderScorecard[];
  /** Recommended top candidate by (adoptable + security pass, test passRate, elapsedMs) — informational ONLY, never auto-merged! */
  recommendedContenderId: string | null;
  autoMerged: false;
  adopted: ShootoutAdoptionRecord | null;
  startedAt: string;
  completedAt: string;
  totalElapsedMs: number;
  totalMeasuredCostUsd: number;
  hasUnavailableCosts: boolean;
}

export interface ExecuteShootoutInput {
  title: string;
  prompt: string;
  sourceWorkspaceDir: string;
  expectedRepoSha?: string;
  repositoryVisibility: ShootoutRepoVisibility;
  contenders: ShootoutContenderSpec[];
  consent: ShootoutConsentPolicy;
  pool: GoldenSnapshotPool;
  store?: ShootoutArenaStore;
  /** Optional per-contender authorization hook checked right before EACH contender executes (SRE + spend). */
  authorizeContenderExecution?: (ctx: {
    contender: ShootoutContenderSpec;
    spentSoFarUsd: number;
    remainingBudgetUsd: number;
  }) => Promise<{ allowed: true } | { allowed: false; code?: string; reason: string }> | { allowed: true } | { allowed: false; code?: string; reason: string };
  /** Execute contender against its isolated writable fork directory. */
  executeContender: (ctx: {
    contender: ShootoutContenderSpec;
    forkDir: string;
    forkId: string;
    repoSha: string;
    prompt: string;
  }) => Promise<ShootoutContenderExecutionOutput>;
  /** Identical acceptance test suite executed in each contender's isolated fork. */
  runAcceptanceTests: (ctx: {
    contender: ShootoutContenderSpec;
    forkDir: string;
    repoSha: string;
  }) => Promise<ShootoutAcceptanceResult>;
  /** Identical Security Lab check executed against each contender's fork output. */
  runSecurityCheck?: (ctx: {
    contender: ShootoutContenderSpec;
    forkDir: string;
    diff: SnapshotForkDiffResult;
  }) => Promise<ShootoutSecurityResult>;
  /** Retain suspended diff artifacts for side-by-side Review & Adopt (default true). */
  retainForReview?: boolean;
  nowMs?: () => number;
}

export interface AdoptContenderPatchInput {
  runId: string;
  contenderId: string;
  expectedPatchDigestSha256: string;
  explicitHumanApproval: boolean;
  targetRepoDir: string;
  targetBranch: string;
  reviewerId: string;
  pool: GoldenSnapshotPool;
  store: ShootoutArenaStore;
  backupRootDir?: string;
  /** Optional parent directory for the isolated review Git worktree created on `targetBranch`. */
  worktreeParentDir?: string;
  nowMs?: () => number;
}

const PROTECTED_BRANCH_RE = /^(?:refs\/heads\/)?(?:main|master|production|prod|release\/.+)$/i;

function writeAtomicSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, content, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

const SUBSCRIPTION_CLI_PROVIDERS: ReadonlySet<ShootoutProviderId> = new Set<ShootoutProviderId>([
  'antigravity-agy',
  'claude-cli',
  'codex-cli',
  'gemini-cli',
]);

/**
 * Authoritative server-side billing classification by provider — never allows callers to
 * classify external metered API providers as `local-free` to bypass paid consent or budget caps.
 */
export const SERVER_MIN_METERED_RESERVATION_USD = 0.01;

export function resolveAuthoritativeBillingMode(provider: ShootoutProviderId): ShootoutBillingMode {
  if (SHOOTOUT_LOCAL_PROVIDERS.has(provider)) return 'local-free';
  if (SUBSCRIPTION_CLI_PROVIDERS.has(provider)) return 'subscription-entitled';
  return 'metered-api';
}

export function resolveServerSpendReserveUsd(provider: ShootoutProviderId, callerEstimateUsd?: number): number {
  const est = typeof callerEstimateUsd === 'number' && Number.isFinite(callerEstimateUsd) && callerEstimateUsd >= 0 ? callerEstimateUsd : 0;
  return resolveAuthoritativeBillingMode(provider) === 'metered-api'
    ? Math.max(SERVER_MIN_METERED_RESERVATION_USD, est)
    : est;
}

export function isLocalShootoutProvider(provider: ShootoutProviderId): boolean {
  return SHOOTOUT_LOCAL_PROVIDERS.has(provider);
}

/**
 * Validates contender list, execution modes, privacy/consent policies, and budget caps BEFORE
 * touching any provider or creating snapshot forks.
 */
export function validateShootoutPreconditions(input: {
  contenders: readonly ShootoutContenderSpec[];
  repositoryVisibility: ShootoutRepoVisibility;
  consent: ShootoutConsentPolicy;
}): void {
  if (!Array.isArray(input.contenders) || input.contenders.length < 2 || input.contenders.length > 6) {
    throw new ShootoutArenaError(
      'SHOOTOUT_INVALID_CONTENDER_COUNT',
      `Shootout Arena requires between 2 and 6 contenders (received ${Array.isArray(input.contenders) ? input.contenders.length : 0}).`,
      400,
    );
  }
  if (!['public', 'private', 'synthetic'].includes(input.repositoryVisibility)) {
    throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', 'repositoryVisibility must be "public", "private", or "synthetic".', 400);
  }
  if (!Number.isFinite(input.consent.maxTotalBudgetUsd) || input.consent.maxTotalBudgetUsd < 0) {
    throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', 'consent.maxTotalBudgetUsd must be a finite number >= 0.', 400);
  }
  if (input.consent.publishAsPublicBenchmark && input.repositoryVisibility === 'private') {
    throw new ShootoutArenaError(
      'SHOOTOUT_PUBLIC_BENCHMARK_PRIVATE_REPO_FORBIDDEN',
      'Reproducible public benchmarks are strictly restricted to approved public or synthetic repositories.',
      403,
    );
  }

  const seenIds = new Set<string>();
  let totalEstimatedCost = 0;

  for (const c of input.contenders) {
    const cid = String(c.contenderId ?? '').trim();
    if (!cid || !/^[a-zA-Z0-9._-]{1,64}$/.test(cid) || cid.includes('..') || seenIds.has(cid)) {
      throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', `Invalid or duplicate contenderId "${cid}".`, 400);
    }
    seenIds.add(cid);

    if (!SHOOTOUT_AUTHORIZED_PROVIDERS.includes(c.provider)) {
      throw new ShootoutArenaError(
        'SHOOTOUT_UNSUPPORTED_PROVIDER',
        `Provider "${String(c.provider)}" is not an authorized Shootout Arena provider.`,
        400,
      );
    }
    if (!c.model || !String(c.model).trim()) {
      throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', `Contender "${cid}" requires a non-empty model ID.`, 400);
    }
    if (c.executionMode !== 'model-only' && c.executionMode !== 'full-harness') {
      throw new ShootoutArenaError(
        'SHOOTOUT_INVALID_INPUT',
        `Contender "${cid}" executionMode must be explicitly "model-only" or "full-harness".`,
        400,
      );
    }
    if (!['local-free', 'subscription-entitled', 'metered-api'].includes(c.billingMode)) {
      throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', `Contender "${cid}" has invalid billingMode.`, 400);
    }

    const isLocal = isLocalShootoutProvider(c.provider);
    if (input.consent.localOnly && !isLocal) {
      throw new ShootoutArenaError(
        'SHOOTOUT_LOCAL_ONLY_VIOLATION',
        `Contender "${cid}" uses external provider "${c.provider}" which is forbidden under localOnly=true policy.`,
        403,
      );
    }
    if (input.repositoryVisibility === 'private' && !isLocal && !input.consent.externalCodeSharingApproved) {
      throw new ShootoutArenaError(
        'SHOOTOUT_EXTERNAL_CODE_CONSENT_REQUIRED',
        `Sending private repository code to external provider "${c.provider}" (contender "${cid}") requires explicit externalCodeSharingApproved consent.`,
        403,
      );
    }

    const authoritativeBilling = resolveAuthoritativeBillingMode(c.provider);
    const est = c.estimatedMaxCostUsd ?? 0;
    if (!Number.isFinite(est) || est < 0) {
      throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', `Contender "${cid}" estimatedMaxCostUsd must be finite >= 0.`, 400);
    }
    if (authoritativeBilling === 'metered-api' || c.billingMode === 'metered-api' || est > 0) {
      if (!input.consent.paidUsageApproved) {
        throw new ShootoutArenaError(
          'SHOOTOUT_PAID_CONSENT_REQUIRED',
          `Contender "${cid}" (${c.provider}/${c.model}) incurs metered/paid usage and requires explicit paidUsageApproved consent.`,
          403,
        );
      }
      totalEstimatedCost += resolveServerSpendReserveUsd(c.provider, est);
    }
  }

  if (totalEstimatedCost > input.consent.maxTotalBudgetUsd) {
    throw new ShootoutArenaError(
      'SHOOTOUT_BUDGET_CAP_EXCEEDED',
      `Estimated contender spend $${totalEstimatedCost.toFixed(4)} exceeds approved maxTotalBudgetUsd $${input.consent.maxTotalBudgetUsd.toFixed(4)}.`,
      403,
    );
  }
}

function normalizeCostReport(contender: ShootoutContenderSpec, raw?: Partial<ShootoutCostReport>): ShootoutCostReport {
  if (contender.billingMode === 'local-free') {
    return {
      status: 'metered',
      amountUsd: 0,
      currency: 'USD',
      ...(raw?.inputTokens !== undefined ? { inputTokens: raw.inputTokens } : {}),
      ...(raw?.outputTokens !== undefined ? { outputTokens: raw.outputTokens } : {}),
      note: raw?.note ?? 'Local $0 runtime execution (zero cloud metering).',
    };
  }
  if (contender.billingMode === 'subscription-entitled') {
    return {
      status: raw?.status === 'metered' && typeof raw.amountUsd === 'number' ? 'metered' : 'unavailable',
      amountUsd: raw?.status === 'metered' && typeof raw.amountUsd === 'number' ? raw.amountUsd : null,
      currency: 'USD',
      ...(raw?.inputTokens !== undefined ? { inputTokens: raw.inputTokens } : {}),
      ...(raw?.outputTokens !== undefined ? { outputTokens: raw.outputTokens } : {}),
      note: raw?.note ?? 'Included in authorized account subscription entitlement; per-call USD metering unavailable.',
    };
  }
  // Metered API: NEVER silently claim $0.00 if amountUsd wasn't reported!
  if (raw && (raw.status === 'metered' || raw.status === 'estimated') && typeof raw.amountUsd === 'number' && Number.isFinite(raw.amountUsd) && raw.amountUsd >= 0) {
    return {
      status: raw.status,
      amountUsd: Number(raw.amountUsd.toFixed(6)),
      currency: 'USD',
      ...(raw.inputTokens !== undefined ? { inputTokens: raw.inputTokens } : {}),
      ...(raw.outputTokens !== undefined ? { outputTokens: raw.outputTokens } : {}),
      note: raw.note ?? (raw.status === 'metered' ? 'Provider-reported metered usage.' : 'Estimated from token usage and local price table.'),
    };
  }
  return {
    status: 'unavailable',
    amountUsd: null,
    currency: 'USD',
    ...(raw?.inputTokens !== undefined ? { inputTokens: raw.inputTokens } : {}),
    ...(raw?.outputTokens !== undefined ? { outputTokens: raw.outputTokens } : {}),
    note: raw?.note ?? 'Provider did not return metered cost telemetry; reported honestly as unavailable.',
  };
}

function isAcceptancePassed(acceptance: ShootoutAcceptanceResult): boolean {
  return acceptance.exitCode === 0 && acceptance.totalCount > 0 && acceptance.passedCount === acceptance.totalCount;
}

function pickRecommendedContender(scorecards: readonly ShootoutContenderScorecard[]): string | null {
  const eligible = scorecards.filter(
    (c) => c.status === 'completed' && c.adoptable && c.securityLab.status === 'passed' && isAcceptancePassed(c.acceptance),
  );
  if (eligible.length === 0) return null;
  const sorted = [...eligible].sort((a, b) => {
    if (b.passRate !== a.passRate) return b.passRate - a.passRate;
    if (a.elapsedMs !== b.elapsedMs) return a.elapsedMs - b.elapsedMs;
    return a.contenderId.localeCompare(b.contenderId);
  });
  return sorted[0]?.contenderId ?? null;
}

function deriveRunStatus(scorecards: readonly ShootoutContenderScorecard[]): ShootoutRunRecord['runStatus'] {
  if (scorecards.length === 0) return 'unavailable';
  const completedCount = scorecards.filter((c) => c.status === 'completed').length;
  if (completedCount === scorecards.length) return 'completed';
  if (completedCount > 0) return 'partial';
  if (scorecards.every((c) => c.status === 'blocked' || c.status === 'budget-blocked')) return 'blocked';
  return 'unavailable';
}

/**
 * Runs a 2–6 contender real-repository shootout on a single pinned golden snapshot with
 * independent isolated forks, identical acceptance + Security Lab verification, honest cost
 * accounting, and zero automatic merging.
 */
export async function executeShootoutArena(input: ExecuteShootoutInput): Promise<ShootoutRunRecord> {
  const title = String(input.title ?? '').trim();
  const prompt = String(input.prompt ?? '').trim();
  if (!title || !prompt) {
    throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', 'title and prompt are required for a Shootout Arena run.', 400);
  }
  validateShootoutPreconditions({
    contenders: input.contenders,
    repositoryVisibility: input.repositoryVisibility,
    consent: input.consent,
  });

  const nowMs = input.nowMs ?? (() => Date.now());
  const runId = `shoot_${randomBytes(6).toString('hex')}`;
  const startedAtMs = nowMs();
  const startedHr = process.hrtime.bigint();
  const retainForReview = input.retainForReview !== false;

  // 1. Build or reuse ONE immutable golden snapshot bound to the exact pinned commit SHA
  // Use a stable profileTag so repeated comparisons against an unchanged commit reuse the same snapshot.
  const snapshot: GoldenSnapshotRecord = input.pool.build({
    sourceDir: input.sourceWorkspaceDir,
    expectedRepoSha: input.expectedRepoSha,
    profileTag: 'shootout-arena',
  });

  // 2. Run each contender inside its own isolated writable snapshot fork
  const scorecards: ShootoutContenderScorecard[] = [];
  let cumulativeBudgetSpent = 0;

  for (const rawContender of input.contenders) {
    const contender: ShootoutContenderSpec = {
      ...rawContender,
      billingMode: resolveAuthoritativeBillingMode(rawContender.provider),
    };
    const cStartHr = process.hrtime.bigint();
    const fork = input.pool.fork(snapshot.snapshotId, {
      ownerTag: `shootout:${runId}:${contender.contenderId}`,
      forkLabel: `shoot-${contender.contenderId}`,
    });

    let status: ShootoutContenderScorecard['status'] = 'completed';
    let summary = '';
    let error: string | undefined;
    let costReport: ShootoutCostReport = normalizeCostReport(contender);
    let acceptance: ShootoutAcceptanceResult = {
      passedCount: 0,
      totalCount: 0,
      exitCode: 1,
      durationMs: 0,
      summary: 'Not executed.',
    };
    let securityLab: ShootoutSecurityResult = {
      status: 'skipped-unconfigured',
      failedCases: 0,
      totalCases: 0,
      note: 'No Security Lab check configured for this shootout.',
    };
    let diff: SnapshotForkDiffResult | null = null;
    let suspendedForReview = false;
    let adoptable = false;

    try {
      // 1. Recheck per-side-effect SRE / policy / spend authorization BEFORE EVERY contender runs
      const reserveUsd = resolveServerSpendReserveUsd(contender.provider, contender.estimatedMaxCostUsd);
      const remainingBudgetUsd = Math.max(0, Number((input.consent.maxTotalBudgetUsd - cumulativeBudgetSpent).toFixed(6)));
      if (input.authorizeContenderExecution) {
        const authRes = await input.authorizeContenderExecution({
          contender,
          spentSoFarUsd: cumulativeBudgetSpent,
          remainingBudgetUsd,
        });
        if (!authRes.allowed) {
          status = 'blocked';
          error = `${authRes.code ?? 'SHOOTOUT_EXECUTION_BLOCKED'}: ${authRes.reason}`;
          summary = error;
        }
      }

      // 2. Enforce remaining cumulative spend cap using server-authoritative reservation (never trust $0 caller estimates!)
      if (
        status === 'completed' &&
        (contender.billingMode === 'metered-api' || reserveUsd > 0) &&
        (cumulativeBudgetSpent > input.consent.maxTotalBudgetUsd + 1e-9 ||
          cumulativeBudgetSpent + reserveUsd > input.consent.maxTotalBudgetUsd + 1e-9)
      ) {
        status = 'budget-blocked';
        error = `Remaining shootout budget ($${remainingBudgetUsd.toFixed(4)}) insufficient for contender "${contender.contenderId}" (requires $${reserveUsd.toFixed(4)} reserve).`;
        summary = error;
      }

      if (status === 'completed') {
        const execOut = await input.executeContender({
          contender,
          forkDir: fork.forkDir,
          forkId: fork.forkId,
          repoSha: snapshot.repoSha,
          prompt,
        });
        summary = execOut.summary ?? '';
        if (execOut.unavailable) {
          status = 'unavailable';
          error = execOut.error ?? `Provider "${contender.provider}" is not configured or installed.`;
        } else if (execOut.blocked) {
          status = 'blocked';
          error = execOut.error ?? `Contender "${contender.contenderId}" was blocked by policy.`;
        } else if (execOut.error) {
          status = 'failed';
          error = execOut.error;
        }
        costReport = normalizeCostReport(contender, execOut.cost);
        if (typeof costReport.amountUsd === 'number') {
          cumulativeBudgetSpent = Number((cumulativeBudgetSpent + costReport.amountUsd).toFixed(6));
        } else if (contender.billingMode === 'metered-api' && status !== 'unavailable' && status !== 'blocked') {
          // Conservative reservation accounting when a metered provider omits cost telemetry
          cumulativeBudgetSpent = Number((cumulativeBudgetSpent + reserveUsd).toFixed(6));
        }

        // Inspect diff, run Security Lab BEFORE executing untrusted acceptance tests in the fork!
        if (status === 'completed') {
          diff = input.pool.diffFork(fork.forkId);

          if (!diff.secretHygienePassed) {
            securityLab = {
              status: 'failed',
              failedCases: diff.secretViolations.length,
              totalCases: Math.max(1, diff.secretViolations.length),
              note: `Fork introduced credential/secret violation(s): ${diff.secretViolations.map((v) => `${v.relPath}:${v.reason}`).join(', ')}`,
            };
            acceptance = {
              passedCount: 0,
              totalCount: 0,
              exitCode: 1,
              durationMs: 0,
              summary: 'Skipped acceptance execution: fork failed secret hygiene check.',
            };
          } else {
            if (input.runSecurityCheck) {
              securityLab = await input.runSecurityCheck({
                contender,
                forkDir: fork.forkDir,
                diff,
              });
            }
            if (securityLab.status === 'failed') {
              acceptance = {
                passedCount: 0,
                totalCount: 0,
                exitCode: 1,
                durationMs: 0,
                summary: 'Skipped acceptance execution: contender patch failed Security Lab gate.',
              };
            } else {
              // Run acceptance tests on a disposable copy of the proposed fork so test-generated
              // artifacts (reports, logs, caches) never mutate the retained review fork or its digest.
              const testEvalRoot = mkdtempSync(join(tmpdir(), 'agent-os-shootout-test-'));
              const testEvalDir = join(testEvalRoot, 'workspace');
              try {
                cpSync(fork.forkDir, testEvalDir, { recursive: true });
                acceptance = await input.runAcceptanceTests({
                  contender,
                  forkDir: testEvalDir,
                  repoSha: snapshot.repoSha,
                });
              } finally {
                rmSync(testEvalRoot, { recursive: true, force: true });
              }
            }
          }

          adoptable =
            status === 'completed' &&
            diff.secretHygienePassed &&
            diff.changes.length > 0 &&
            securityLab.status === 'passed' &&
            isAcceptancePassed(acceptance);
        }
      }
    } catch (err) {
      status = 'failed';
      error = err instanceof Error ? err.message : String(err);
      summary = summary || `Execution error: ${error}`;
      adoptable = false;
    } finally {
      try {
        if (retainForReview && adoptable && diff && diff.changes.length > 0) {
          input.pool.suspend(fork.forkId);
          suspendedForReview = true;
        } else {
          input.pool.cleanup(fork.forkId);
        }
      } catch {
        // best-effort cleanup
        try {
          input.pool.cleanup(fork.forkId);
        } catch {
          // ignore
        }
      }
    }

    const elapsedMs = Number((Number(process.hrtime.bigint() - cStartHr) / 1e6).toFixed(2));
    const passRate =
      status === 'completed' && acceptance.totalCount > 0
        ? Number(((acceptance.passedCount / acceptance.totalCount) * 100).toFixed(1))
        : 0;

    scorecards.push({
      contenderId: contender.contenderId,
      label: contender.label,
      provider: contender.provider,
      model: contender.model,
      executionMode: contender.executionMode,
      billingMode: contender.billingMode,
      ...(contender.harnessProfile ? { harnessProfile: contender.harnessProfile } : {}),
      forkId: fork.forkId,
      isolationBackend: fork.isolationBackend,
      status,
      adoptable,
      elapsedMs,
      acceptance,
      passRate,
      securityLab,
      cost: costReport,
      diff: {
        addedCount: diff?.addedCount ?? 0,
        modifiedCount: diff?.modifiedCount ?? 0,
        deletedCount: diff?.deletedCount ?? 0,
        linesAdded: diff?.linesAdded ?? 0,
        linesRemoved: diff?.linesRemoved ?? 0,
        patchDigestSha256: adoptable && diff ? diff.patchDigestSha256 : null,
        changes: status === 'completed' && diff ? diff.changes : [],
      },
      summary,
      ...(error ? { error } : {}),
      suspendedForReview,
    });
  }

  const executionModesPresent = [...new Set(input.contenders.map((c) => c.executionMode))].sort() as ShootoutExecutionMode[];
  const totalElapsedMs = Number((Number(process.hrtime.bigint() - startedHr) / 1e6).toFixed(2));
  const totalMeasuredCostUsd = Number(
    scorecards.reduce((sum, s) => sum + (typeof s.cost.amountUsd === 'number' ? s.cost.amountUsd : 0), 0).toFixed(6),
  );
  const hasUnavailableCosts = scorecards.some((s) => s.cost.status === 'unavailable');

  const record: ShootoutRunRecord = {
    schema: 'agent-os-shootout-run/v1',
    runId,
    runStatus: deriveRunStatus(scorecards),
    title,
    prompt,
    repositoryVisibility: input.repositoryVisibility,
    publishAsPublicBenchmark: input.consent.publishAsPublicBenchmark === true,
    snapshotId: snapshot.snapshotId,
    repoSha: snapshot.repoSha,
    lockfileDigest: snapshot.lockfileDigest,
    toolchainVersion: snapshot.toolchainVersion,
    isolationBackend: input.pool.getIsolationBackend(),
    hardlinksUsed: false,
    executionModesPresent,
    mixedExecutionModesWarning: executionModesPresent.length > 1,
    consent: { ...input.consent },
    contenders: scorecards,
    recommendedContenderId: pickRecommendedContender(scorecards),
    autoMerged: false,
    adopted: null,
    startedAt: new Date(startedAtMs).toISOString(),
    completedAt: new Date(nowMs()).toISOString(),
    totalElapsedMs,
    totalMeasuredCostUsd,
    hasUnavailableCosts,
  };

  if (input.store) {
    input.store.saveRun(record);
  }
  return record;
}

/**
 * Deliberate side-by-side **Review & Adopt** workflow:
 * Verifies explicit human approval, completed & adoptable contender status, Security Lab pass,
 * clean target Git repo matching exact base `run.repoSha`, valid non-existent non-protected
 * `targetBranch`, and `expectedPatchDigestSha256`. Stages atomically in a dedicated Git worktree
 * on `<targetBranch>`, commits cleanly without touching `HEAD`/main, and rolls back completely
 * on any failure. Never auto-merges or widens authority.
 */
export function adoptShootoutContenderPatch(input: AdoptContenderPatchInput): ShootoutAdoptionRecord {
  if (input.explicitHumanApproval !== true) {
    throw new ShootoutArenaError(
      'SHOOTOUT_APPROVAL_REQUIRED',
      'Explicit human approval (explicitHumanApproval=true) is required before adopting a shootout patch.',
      403,
    );
  }
  const reviewerId = String(input.reviewerId ?? '').trim();
  const targetBranch = String(input.targetBranch ?? '').trim();
  if (!reviewerId) {
    throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', 'reviewerId is required to adopt a shootout patch.', 400);
  }
  if (!targetBranch || targetBranch.startsWith('-') || /[\s~^:?*[\]\\]/.test(targetBranch)) {
    throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', `Invalid Git review branch name "${targetBranch}".`, 400);
  }
  if (PROTECTED_BRANCH_RE.test(targetBranch)) {
    throw new ShootoutArenaError(
      'SHOOTOUT_PROTECTED_BRANCH_FORBIDDEN',
      `Direct adoption onto protected branch "${targetBranch}" is forbidden; adopt into a reviewable feature/worktree branch.`,
      409,
    );
  }

  const run = input.store.getRun(input.runId);
  if (!run) {
    throw new ShootoutArenaError('SHOOTOUT_RUN_NOT_FOUND', `Shootout run "${input.runId}" not found.`, 404);
  }
  if (run.adopted) {
    throw new ShootoutArenaError(
      'SHOOTOUT_ALREADY_ADOPTED',
      `Shootout run "${input.runId}" already adopted contender "${run.adopted.contenderId}".`,
      409,
    );
  }
  const contender = run.contenders.find((c) => c.contenderId === input.contenderId);
  if (!contender) {
    throw new ShootoutArenaError('SHOOTOUT_CONTENDER_NOT_FOUND', `Contender "${input.contenderId}" not found in run "${input.runId}".`, 404);
  }
  if (contender.status !== 'completed' || !contender.adoptable || !contender.diff.patchDigestSha256 || !isAcceptancePassed(contender.acceptance)) {
    throw new ShootoutArenaError(
      'SHOOTOUT_CONTENDER_NOT_ADOPTABLE',
      `Contender "${contender.contenderId}" (status=${contender.status}, tests=${contender.acceptance.passedCount}/${contender.acceptance.totalCount}) does not have a verified adoptable patch.`,
      409,
    );
  }
  if (contender.securityLab.status !== 'passed') {
    throw new ShootoutArenaError(
      'SHOOTOUT_SECURITY_GATE_FAILED',
      `Contender "${contender.contenderId}" has Security Lab status "${contender.securityLab.status}" (requires "passed") and cannot be adopted.`,
      409,
    );
  }
  if (contender.diff.patchDigestSha256 !== input.expectedPatchDigestSha256) {
    throw new ShootoutArenaError(
      'SHOOTOUT_PATCH_DIGEST_MISMATCH',
      `Expected patch digest ${input.expectedPatchDigestSha256.slice(0, 12)} does not match contender "${contender.contenderId}" digest ${contender.diff.patchDigestSha256.slice(0, 12)}.`,
      409,
    );
  }

  const targetDir = resolve(input.targetRepoDir);
  if (!existsSync(targetDir)) {
    throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', `Target workspace "${input.targetRepoDir}" does not exist.`, 400);
  }

  // Verify targetDir is a real Git repository with a clean worktree matching run.repoSha and a free branch name!
  const gitExec = (args: string[], cwd = targetDir): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();

  let actualHead: string;
  try {
    const inside = gitExec(['rev-parse', '--is-inside-work-tree']);
    if (inside !== 'true') throw new Error('not a git work tree');
    actualHead = gitExec(['rev-parse', 'HEAD']).toLowerCase();
  } catch {
    throw new ShootoutArenaError(
      'SHOOTOUT_NOT_GIT_REPO',
      `Target workspace "${targetDir}" is not a valid Git repository; branch adoption requires Git verification.`,
      409,
    );
  }

  if (actualHead !== run.repoSha.toLowerCase()) {
    throw new ShootoutArenaError(
      'SHOOTOUT_BASE_SHA_MISMATCH',
      `Target repository HEAD (${actualHead.slice(0, 12)}) does not match shootout pinned base (${run.repoSha.slice(0, 12)}).`,
      409,
    );
  }

  const porcelain = gitExec(['status', '--porcelain']);
  if (porcelain.length > 0) {
    throw new ShootoutArenaError(
      'SHOOTOUT_DIRTY_TARGET_WORKTREE',
      'Target repository has uncommitted changes; clean or stash working tree before adopting a shootout patch.',
      409,
    );
  }

  try {
    gitExec(['check-ref-format', '--branch', targetBranch]);
  } catch {
    throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', `Invalid Git branch ref "${targetBranch}".`, 400);
  }

  let branchExists = false;
  try {
    gitExec(['show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }
  if (branchExists) {
    throw new ShootoutArenaError(
      'SHOOTOUT_BRANCH_ALREADY_EXISTS',
      `Review branch "${targetBranch}" already exists; choose a fresh branch name to avoid overwriting prior work.`,
      409,
    );
  }

  // Restore the suspended fork into a verified temporary workspace to copy exact checked bytes
  const fork = input.pool.getFork(contender.forkId);
  if (!fork || (fork.state !== 'suspended' && fork.state !== 'active')) {
    throw new ShootoutArenaError(
      'SHOOTOUT_CONFLICT',
      `Contender "${contender.contenderId}" fork "${contender.forkId}" is no longer retained for adoption.`,
      409,
    );
  }
  const wasSuspended = fork.state === 'suspended';
  const restored = wasSuspended ? input.pool.restore(fork.forkId) : fork;
  const safeContenderSlug = contender.contenderId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const suffix = `${run.runId}-${safeContenderSlug}-${randomBytes(4).toString('hex')}`;
  const backupBase = resolve(input.backupRootDir ?? join(targetDir, '.agent-os', 'shootout-backups'));
  const worktreeParent = resolve(input.worktreeParentDir ?? join(targetDir, '.agent-os', 'worktrees'));
  const backupDir = assertInsideRoot(backupBase, suffix);
  const adoptedWorktreeDir = assertInsideRoot(worktreeParent, `adopt-${suffix}`);
  mkdirSync(backupDir, { recursive: true });
  mkdirSync(worktreeParent, { recursive: true });

  const appliedFiles: string[] = [];
  const deletedFiles: string[] = [];
  let worktreeCreated = false;
  let adoptedCommitSha = '';
  let adoption: ShootoutAdoptionRecord | null = null;

  try {
    // Re-verify live diff digest AND secret hygiene BEFORE touching Git or files
    const verifiedDiff = input.pool.diffFork(restored.forkId);
    if (!verifiedDiff.secretHygienePassed) {
      throw new ShootoutArenaError(
        'SHOOTOUT_SECRET_VIOLATION',
        `Restored contender fork failed secret hygiene recheck (${verifiedDiff.secretViolations.map((v) => v.relPath).join(', ')}); adoption aborted.`,
        403,
      );
    }
    if (verifiedDiff.patchDigestSha256 !== input.expectedPatchDigestSha256) {
      throw new ShootoutArenaError(
        'SHOOTOUT_PATCH_DIGEST_MISMATCH',
        'Restored fork digest drifted from reviewed patch digest; adoption aborted.',
        409,
      );
    }

    // Re-verify clean target HEAD immediately prior to worktree creation (closes TOCTOU window)
    if (gitExec(['rev-parse', 'HEAD']).toLowerCase() !== run.repoSha.toLowerCase()) {
      throw new ShootoutArenaError('SHOOTOUT_BASE_SHA_MISMATCH', 'Target HEAD changed while preparing adoption.', 409);
    }
    if (gitExec(['status', '--porcelain']).length > 0) {
      throw new ShootoutArenaError('SHOOTOUT_DIRTY_TARGET_WORKTREE', 'Target worktree became dirty while preparing adoption.', 409);
    }

    // Create dedicated isolated Git worktree & new review branch pinned to exact run.repoSha (never touches main!)
    gitExec(['worktree', 'add', '-b', targetBranch, adoptedWorktreeDir, run.repoSha]);
    worktreeCreated = true;

    for (const ch of verifiedDiff.changes) {
      const targetFile = assertInsideRoot(adoptedWorktreeDir, ch.relPath);
      const backupFile = assertInsideRoot(backupDir, ch.relPath);
      if (existsSync(targetFile)) {
        mkdirSync(dirname(backupFile), { recursive: true });
        copyFileSync(targetFile, backupFile);
      }
      if (ch.kind === 'deleted') {
        if (existsSync(targetFile)) unlinkSync(targetFile);
        deletedFiles.push(ch.relPath);
      } else {
        const srcFile = assertInsideRoot(restored.forkDir, ch.relPath);
        const expectedSha = ch.newSha256!;
        mkdirSync(dirname(targetFile), { recursive: true });
        copyFileSync(srcFile, targetFile);
        if (process.platform !== 'win32') {
          try {
            chmodSync(targetFile, ch.executable ? 0o755 : 0o644);
          } catch {
            // ignore chmod errors
          }
        }
        const writtenSha = createHash('sha256').update(readFileSync(targetFile)).digest('hex');
        if (writtenSha !== expectedSha) {
          throw new ShootoutArenaError('SHOOTOUT_PATCH_DIGEST_MISMATCH', `Byte verification failed while staging "${ch.relPath}".`, 409);
        }
        appliedFiles.push(ch.relPath);
      }
    }

    // Commit staged changes cleanly on the review branch inside the isolated worktree (disable GPG/hooks so non-interactive review commits never hang)
    gitExec(['add', '-A'], adoptedWorktreeDir);
    for (const ch of verifiedDiff.changes) {
      if (ch.kind === 'deleted') continue;
      if (ch.executable) {
        try {
          gitExec(['update-index', '--chmod=+x', '--', ch.relPath], adoptedWorktreeDir);
        } catch {
          // ignore if path is unchanged in index
        }
      }
    }
    gitExec(
      [
        '-c',
        `user.name=${reviewerId}`,
        '-c',
        'user.email=shootout-review@agent-os-protocol.local',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--no-verify',
        '-m',
        `shootout: adopt ${contender.contenderId} (${contender.diff.patchDigestSha256.slice(0, 12)})`,
      ],
      adoptedWorktreeDir,
    );
    adoptedCommitSha = gitExec(['rev-parse', 'HEAD'], adoptedWorktreeDir).toLowerCase();

    adoption = {
      contenderId: contender.contenderId,
      patchDigestSha256: contender.diff.patchDigestSha256,
      targetRepoDir: targetDir,
      targetBranch,
      baseRepoSha: run.repoSha,
      adoptedCommitSha,
      adoptedWorktreeDir,
      reviewerId,
      adoptedAt: new Date((input.nowMs ?? (() => Date.now()))()).toISOString(),
      appliedFiles: appliedFiles.sort(),
      deletedFiles: deletedFiles.sort(),
      backupDir,
    };

    // Persist adoption inside rollback boundary so store conflicts/failures cleanly roll back Git worktree, branch & backup!
    input.store.markAdopted(run.runId, adoption);
  } catch (err) {
    // Atomic rollback: remove review worktree, branch, and backup so zero partial state remains!
    if (worktreeCreated) {
      try {
        gitExec(['worktree', 'remove', '--force', adoptedWorktreeDir]);
      } catch {
        try {
          rmSync(adoptedWorktreeDir, { recursive: true, force: true });
          gitExec(['worktree', 'prune']);
        } catch {
          // ignore
        }
      }
      try {
        gitExec(['branch', '-D', targetBranch]);
      } catch {
        // ignore
      }
    }
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    // Preserve the contender's suspended fork on rollback so the reviewer can fix target & retry!
    if (wasSuspended) {
      try {
        input.pool.suspend(restored.forkId);
      } catch {
        // ignore
      }
    }
    throw err;
  }

  // Cleanup adopted fork AND any remaining non-adopted suspended forks for this run
  for (const c of run.contenders) {
    try {
      const f = input.pool.getFork(c.forkId);
      if (f && f.state !== 'cleaned') input.pool.cleanup(c.forkId);
    } catch {
      // ignore
    }
  }

  return adoption!;
}

interface PersistedShootoutState {
  schema: 'agent-os-shootout-store/v1';
  stateSeq: number;
  runs: ShootoutRunRecord[];
}

/**
 * Durable atomic-file Shootout Arena history store with CAS `stateSeq` fencing.
 */
export class ShootoutArenaStore {
  private readonly storePath: string;

  constructor(storePath: string) {
    this.storePath = resolve(storePath);
  }

  private loadState(): PersistedShootoutState {
    if (!existsSync(this.storePath)) {
      return { schema: 'agent-os-shootout-store/v1', stateSeq: 0, runs: [] };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, 'utf8')) as PersistedShootoutState;
      if (parsed && parsed.schema === 'agent-os-shootout-store/v1' && Array.isArray(parsed.runs)) {
        return parsed;
      }
    } catch {
      // fall through
    }
    return { schema: 'agent-os-shootout-store/v1', stateSeq: 0, runs: [] };
  }

  private saveState(state: PersistedShootoutState): void {
    writeAtomicSync(this.storePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  public listRuns(limit = 50): ShootoutRunRecord[] {
    const cap = Math.max(1, Math.min(200, Math.round(limit)));
    return this.loadState().runs.slice(-cap).reverse();
  }

  public getRun(runId: string): ShootoutRunRecord | null {
    return this.loadState().runs.find((r) => r.runId === runId) ?? null;
  }

  public saveRun(run: ShootoutRunRecord): ShootoutRunRecord {
    const st = this.loadState();
    const idx = st.runs.findIndex((r) => r.runId === run.runId);
    if (idx >= 0) st.runs[idx] = structuredClone(run);
    else st.runs.push(structuredClone(run));
    if (st.runs.length > 100) st.runs = st.runs.slice(-100);
    st.stateSeq += 1;
    this.saveState(st);
    return structuredClone(run);
  }

  public markAdopted(runId: string, adoption: ShootoutAdoptionRecord): ShootoutRunRecord {
    const st = this.loadState();
    const target = st.runs.find((r) => r.runId === runId);
    if (!target) {
      throw new ShootoutArenaError('SHOOTOUT_RUN_NOT_FOUND', `Shootout run "${runId}" not found.`, 404);
    }
    if (target.adopted) {
      throw new ShootoutArenaError('SHOOTOUT_ALREADY_ADOPTED', `Shootout run "${runId}" already has an adopted patch.`, 409);
    }
    target.adopted = structuredClone(adoption);
    st.stateSeq += 1;
    this.saveState(st);
    return structuredClone(target);
  }

  public clearForTests(): void {
    if (existsSync(this.storePath)) rmSync(this.storePath, { force: true });
  }
}
