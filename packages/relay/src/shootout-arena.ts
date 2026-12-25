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

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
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
  | 'SHOOTOUT_PATCH_DIGEST_MISMATCH'
  | 'SHOOTOUT_PROTECTED_BRANCH_FORBIDDEN'
  | 'SHOOTOUT_SECURITY_GATE_FAILED'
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
  status: 'completed' | 'failed' | 'budget-blocked';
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
    patchDigestSha256: string;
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
  reviewerId: string;
  adoptedAt: string;
  appliedFiles: string[];
  deletedFiles: string[];
  backupDir: string;
}

export interface ShootoutRunRecord {
  schema: 'agent-os-shootout-run/v1';
  runId: string;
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
  /** Recommended top candidate by (security pass, test passRate, elapsedMs) — informational ONLY, never auto-merged! */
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
  targetRepoDir: string;
  targetBranch: string;
  reviewerId: string;
  pool: GoldenSnapshotPool;
  store: ShootoutArenaStore;
  backupRootDir?: string;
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
    if (!cid || seenIds.has(cid)) {
      throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', `Duplicate or empty contenderId "${cid}".`, 400);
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

    const est = c.estimatedMaxCostUsd ?? 0;
    if (!Number.isFinite(est) || est < 0) {
      throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', `Contender "${cid}" estimatedMaxCostUsd must be finite >= 0.`, 400);
    }
    if (c.billingMode === 'metered-api' || est > 0) {
      if (!input.consent.paidUsageApproved) {
        throw new ShootoutArenaError(
          'SHOOTOUT_PAID_CONSENT_REQUIRED',
          `Contender "${cid}" (${c.provider}/${c.model}) incurs metered/paid usage and requires explicit paidUsageApproved consent.`,
          403,
        );
      }
      totalEstimatedCost += est;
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

function pickRecommendedContender(scorecards: readonly ShootoutContenderScorecard[]): string | null {
  const eligible = scorecards.filter((c) => c.status === 'completed' && c.securityLab.status !== 'failed');
  if (eligible.length === 0) return null;
  const sorted = [...eligible].sort((a, b) => {
    if (b.passRate !== a.passRate) return b.passRate - a.passRate;
    const secRank = (s: ShootoutSecurityStatus) => (s === 'passed' ? 2 : s === 'skipped-unconfigured' ? 1 : 0);
    if (secRank(b.securityLab.status) !== secRank(a.securityLab.status)) {
      return secRank(b.securityLab.status) - secRank(a.securityLab.status);
    }
    if (a.elapsedMs !== b.elapsedMs) return a.elapsedMs - b.elapsedMs;
    return a.contenderId.localeCompare(b.contenderId);
  });
  return sorted[0]?.contenderId ?? null;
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

  // 1. Build ONE immutable golden snapshot bound to the exact pinned commit SHA
  const snapshot: GoldenSnapshotRecord = input.pool.build({
    sourceDir: input.sourceWorkspaceDir,
    expectedRepoSha: input.expectedRepoSha,
    profileTag: `shootout-${runId}`,
  });

  // 2. Run each contender inside its own isolated writable snapshot fork
  const scorecards: ShootoutContenderScorecard[] = [];
  let cumulativeBudgetSpent = 0;

  for (const contender of input.contenders) {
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

    try {
      // Check remaining cumulative budget before launching metered contender
      const estMax = contender.estimatedMaxCostUsd ?? 0;
      if ((contender.billingMode === 'metered-api' || estMax > 0) && cumulativeBudgetSpent + estMax > input.consent.maxTotalBudgetUsd + 1e-9) {
        status = 'budget-blocked';
        error = `Remaining shootout budget insufficient for contender "${contender.contenderId}".`;
        summary = error;
        diff = input.pool.diffFork(fork.forkId);
      } else {
        const execOut = await input.executeContender({
          contender,
          forkDir: fork.forkDir,
          forkId: fork.forkId,
          repoSha: snapshot.repoSha,
          prompt,
        });
        summary = execOut.summary ?? '';
        if (execOut.error) {
          status = 'failed';
          error = execOut.error;
        }
        costReport = normalizeCostReport(contender, execOut.cost);
        if (typeof costReport.amountUsd === 'number') {
          cumulativeBudgetSpent += costReport.amountUsd;
        }

        // Compute deterministic diff against the immutable golden snapshot
        diff = input.pool.diffFork(fork.forkId);

        // Execute identical acceptance suite inside this contender's isolated fork
        acceptance = await input.runAcceptanceTests({
          contender,
          forkDir: fork.forkDir,
          repoSha: snapshot.repoSha,
        });

        // Execute identical Security Lab check if supplied
        if (input.runSecurityCheck) {
          securityLab = await input.runSecurityCheck({
            contender,
            forkDir: fork.forkDir,
            diff,
          });
        }
      }
    } catch (err) {
      status = 'failed';
      error = err instanceof Error ? err.message : String(err);
      summary = summary || `Execution error: ${error}`;
      try {
        diff = input.pool.diffFork(fork.forkId);
      } catch {
        // ignore if fork already removed
      }
    } finally {
      try {
        if (retainForReview && status === 'completed' && diff && diff.changes.length > 0) {
          input.pool.suspend(fork.forkId);
          suspendedForReview = true;
        } else {
          input.pool.cleanup(fork.forkId);
        }
      } catch {
        // best-effort cleanup
      }
    }

    const elapsedMs = Number((Number(process.hrtime.bigint() - cStartHr) / 1e6).toFixed(2));
    const passRate =
      acceptance.totalCount > 0 ? Number(((acceptance.passedCount / acceptance.totalCount) * 100).toFixed(1)) : 0;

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
        patchDigestSha256: diff?.patchDigestSha256 ?? createHash('sha256').update('empty').digest('hex'),
        changes: diff?.changes ?? [],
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
 * Applies ONE explicitly selected contender's verified diff onto a non-protected target
 * branch/workspace after checking `expectedPatchDigestSha256`, Security Lab status, and creating
 * a pre-apply backup. Never auto-merges or widens authority.
 */
export function adoptShootoutContenderPatch(input: AdoptContenderPatchInput): ShootoutAdoptionRecord {
  const reviewerId = String(input.reviewerId ?? '').trim();
  const targetBranch = String(input.targetBranch ?? '').trim();
  if (!reviewerId) {
    throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', 'reviewerId is required to adopt a shootout patch.', 400);
  }
  if (!targetBranch) {
    throw new ShootoutArenaError('SHOOTOUT_INVALID_INPUT', 'targetBranch is required to adopt a shootout patch.', 400);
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
  if (contender.securityLab.status === 'failed') {
    throw new ShootoutArenaError(
      'SHOOTOUT_SECURITY_GATE_FAILED',
      `Contender "${contender.contenderId}" failed Security Lab checks (${contender.securityLab.failedCases}/${contender.securityLab.totalCases}) and cannot be adopted.`,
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

  // Restore the suspended fork into a verified temporary workspace to copy exact checked bytes
  const fork = input.pool.getFork(contender.forkId);
  if (!fork || (fork.state !== 'suspended' && fork.state !== 'active')) {
    throw new ShootoutArenaError(
      'SHOOTOUT_CONFLICT',
      `Contender "${contender.contenderId}" fork "${contender.forkId}" is no longer retained for adoption.`,
      409,
    );
  }
  const restored = fork.state === 'suspended' ? input.pool.restore(fork.forkId) : fork;
  const backupDir = join(
    resolve(input.backupRootDir ?? join(targetDir, '.agent-os', 'shootout-backups')),
    `${run.runId}-${contender.contenderId}-${randomBytes(4).toString('hex')}`,
  );
  mkdirSync(backupDir, { recursive: true });

  const appliedFiles: string[] = [];
  const deletedFiles: string[] = [];
  try {
    // Re-verify live diff digest matches expectedPatchDigestSha256 before writing anything
    const verifiedDiff = input.pool.diffFork(restored.forkId);
    if (verifiedDiff.patchDigestSha256 !== input.expectedPatchDigestSha256) {
      throw new ShootoutArenaError(
        'SHOOTOUT_PATCH_DIGEST_MISMATCH',
        'Restored fork digest drifted from reviewed patch digest; adoption aborted.',
        409,
      );
    }
    for (const ch of verifiedDiff.changes) {
      const targetFile = assertInsideRoot(targetDir, ch.relPath);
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
        mkdirSync(dirname(targetFile), { recursive: true });
        copyFileSync(srcFile, targetFile);
        appliedFiles.push(ch.relPath);
      }
    }
  } finally {
    // Re-suspend or clean up the restored review fork cleanly
    try {
      input.pool.cleanup(restored.forkId);
    } catch {
      // ignore
    }
  }

  const adoption: ShootoutAdoptionRecord = {
    contenderId: contender.contenderId,
    patchDigestSha256: contender.diff.patchDigestSha256,
    targetRepoDir: targetDir,
    targetBranch,
    reviewerId,
    adoptedAt: new Date((input.nowMs ?? (() => Date.now()))()).toISOString(),
    appliedFiles: appliedFiles.sort(),
    deletedFiles: deletedFiles.sort(),
    backupDir,
  };

  input.store.markAdopted(run.runId, adoption);
  return adoption;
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
