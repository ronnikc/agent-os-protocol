// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared Job Trials Service (`agent-os/scripts/job-trials-service.ts` — Phase 37 / `v5.5.0`).
 *
 * Backs both the real-Panel `/api/job-trials/*` routes and CLI verification flows:
 *   - Serves canonical versioned `JobDefinitionContract` fixtures (`supplier-quote-comparison`,
 *     `release-readiness-snapshot`).
 *   - Runs offline `example` evaluations (`Sample data · No live actions`) with zero live calls.
 *   - Enforces live Feast data/role/tool/destination/cost policies BEFORE any measured dispatch
 *     (policy denial => 0 provider calls).
 *   - Executes measured trials in an isolated scratch workspace with read-only frozen inputs,
 *     stripped expected answers, and simulated external effects (0 external writes, 0 wallet ops,
 *     0 implicit Forge training/capture rows).
 *   - Supports `AbortController` cancellation, restart persistence, stale-evidence invalidation,
 *     explicitly-scoped `saveRegressionCase`, and routing proposal gating.
 *   - Exports `createVerifiedProductionRescueEvidenceSource` for Feast distillation: resolves
 *     machine-verified evidence ONLY for genuine production rescues (never Job Trial inputs,
 *     answer keys, or holdouts).
 *
 * Apache-2.0 only.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  buildReleaseReadinessJobDefinition,
  buildSupplierQuoteJobDefinition,
  compareReleaseReadinessSubmission,
  compareSupplierQuoteSubmission,
  computeJobTrialPaybackEstimate,
  createJobTrialInputSnapshot,
  DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT,
  DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
  DEFAULT_SUPPLIER_QUOTE_INPUT,
  evaluateJobTrialSelection,
  evaluateSupplierQuoteExample,
  redactSensitiveText,
  RELEASE_READINESS_JOB_ID,
  stripExpectedOutcomesFromSnapshot,
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
  type JobDefinitionContract,
  type JobTrialCandidateEvidence,
  type JobTrialComparatorId,
  type JobTrialExecutionMode,
  type JobTrialPaybackEstimate,
  type JobTrialRankingCriterion,
  type JobTrialSelectionResult,
  type ReleaseReadinessSnapshotInput,
  type ReleaseReadinessSubmission,
  type SupplierQuoteComparisonInput,
  type SupplierQuoteSubmission,
} from '@agent-os-protocol/protocol-core';
import type { DistillationVerificationEvidenceSource, DistillationVerificationRecord } from '@agent-os/forge';
import {
  proposeEvidenceRoutingUpdate,
  type EvalReplayMatrixReport,
  type EvidenceRoutingProposal,
  type EvidenceRoutingTable,
} from '@agent-os/providers';

export interface JobTrialCandidateConfig {
  candidateId?: string;
  label?: string;
  provider: string;
  model: string;
  /** OpenAI-compatible base URL (must be https:// or loopback http://; redirect: 'error'). */
  baseUrl: string;
  /** Optional API key env var name — never stored in persisted evidence. */
  apiKeyEnv?: string;
  candidateRevision?: string;
  verifiedManagedArtifactId?: string;
  estimatedCostPerRunUsd?: number | null;
}

export interface JobTrialPolicyCheckInput {
  workspaceDir: string;
  role?: string;
  inputClass?: string;
  destination: string;
  estimatedCostUsd: number;
}

export interface JobTrialPolicyDecision {
  allowed: boolean;
  code?: string;
  reason?: string;
}

export type JobTrialPolicyEvaluator = (input: JobTrialPolicyCheckInput) => JobTrialPolicyDecision;

export interface PersistedJobTrialRecord {
  trialId: string;
  workspaceDir: string;
  executionMode: JobTrialExecutionMode;
  status: 'running' | 'completed' | 'cancelled' | 'incomplete';
  comparatorId: JobTrialComparatorId;
  contract: JobDefinitionContract;
  inputSnapshotSha256: string;
  redactedInputPreview: Record<string, unknown>;
  rankingOrder: JobTrialRankingCriterion[];
  selection: JobTrialSelectionResult;
  totalCostUsd: number | null;
  payback: JobTrialPaybackEstimate;
  policyChecks: Array<{ candidateId: string; destination: string; allowed: boolean; code?: string; reason?: string }>;
  externalWritesPerformed: 0;
  walletOperationsPerformed: 0;
  trainingRecordsCreated: 0;
  createdAt: string;
  updatedAt: string;
}

function withheld(selection: JobTrialSelectionResult, rationale: string): JobTrialSelectionResult {
  return { ...selection, decision: 'pause_for_review', winner: null, qualifiesForRouting: false, rationale };
}

/** Only consume records returned by getRun, which refreshes contract and verifier freshness. */
export function isActionableTrial(rec: PersistedJobTrialRecord): boolean {
  const { selection, contract } = rec;
  const winner = selection.winner;
  if (rec.status !== 'completed' || rec.executionMode !== 'measured' ||
      selection.executionMode !== 'measured' || selection.stale || !selection.qualifiesForRouting ||
      selection.jobDefinitionSha256 !== contract.contentSha256 ||
      selection.inputSnapshotSha256 !== rec.inputSnapshotSha256 ||
      selection.decision !== 'recommend' || !winner) return false;
  const matches = selection.candidates.filter((c) => c.candidateId === winner.candidateId);
  const candidate = matches[0];
  return matches.length === 1 && candidate.eligible && candidate.provider === winner.provider &&
    candidate.model === winner.model && candidate.requiredChecksTotal > 0 &&
    candidate.requiredChecksPassed === candidate.requiredChecksTotal &&
    contract.checks.filter((c) => c.required).every((required) =>
      candidate.checks.some((check) => check.id === required.id && check.required && check.passed));
}

export interface JobTrialRegressionCase {
  regressionId: string;
  trialId: string;
  workspaceDir: string;
  jobDefinitionId: string;
  jobRevision: string;
  jobDefinitionSha256: string;
  comparatorId: JobTrialComparatorId;
  redactedInput: Record<string, unknown>;
  note?: string;
  evaluationOnly: true;
  trainingAuthorized: false;
  sharingAuthorized: false;
  productionActivationAuthorized: false;
  savedAt: string;
}

export class JobTrialsError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'JobTrialsError';
    this.code = code;
    this.status = status;
  }
}

export function normalizeTrialWorkspaceKey(dir: string): string {
  const r = resolve(dir);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function sameWorkspace(a: string, b: string): boolean {
  return normalizeTrialWorkspaceKey(a) === normalizeTrialWorkspaceKey(b);
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function validateCandidateEndpointUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new JobTrialsError('JOB_TRIAL_INVALID_ENDPOINT', `Candidate baseUrl is not a valid URL: ${raw}`, 400);
  }
  if (u.username || u.password) {
    throw new JobTrialsError('JOB_TRIAL_INVALID_ENDPOINT', 'Candidate baseUrl must not embed credentials.', 400);
  }
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) {
    throw new JobTrialsError(
      'JOB_TRIAL_INSECURE_ENDPOINT',
      `Plain http:// candidate endpoints are restricted to loopback; use https:// for "${u.hostname}".`,
      400,
    );
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new JobTrialsError('JOB_TRIAL_INVALID_ENDPOINT', `Unsupported candidate URL scheme: ${u.protocol}`, 400);
  }
  return u;
}

function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactSensitiveText(value).text as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v);
    }
    return out as T;
  }
  return value;
}

function parseJsonFromAssistantText(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface ProductionRescueRecord {
  lineageId: string;
  verifierId: string;
  resultDigest: string;
  outputDigest: string;
  workspaceId: string;
  passed: boolean;
  /** Must be explicitly `'production-rescue'`; benchmark/job-trial/holdout origins are refused. */
  origin: 'production-rescue' | 'job-trial-benchmark' | 'answer-key' | 'holdout';
}

/**
 * Strictly-scoped machine-verified distillation evidence source.
 * Resolves `tests-passed` / `verifier` ONLY for genuine production rescues with matching
 * `lineageId`, `resultDigest`, `workspaceId`, and `verifierId` — never Job Trial inputs,
 * answer keys, or holdouts.
 */
export function createVerifiedProductionRescueEvidenceSource(params: {
  getRecord: (verifierId: string, resultDigest: string) => ProductionRescueRecord | null | undefined;
  isBlockedJobTrialDigest?: (digest: string) => boolean;
}): DistillationVerificationEvidenceSource {
  return {
    getVerification(verifierId: string, resultDigest: string): DistillationVerificationRecord | null {
      if (params.isBlockedJobTrialDigest?.(resultDigest)) return null;
      const rec = params.getRecord(verifierId, resultDigest);
      if (!rec) return null;
      if (rec.origin !== 'production-rescue') return null;
      if (!rec.passed || !rec.lineageId || !rec.workspaceId || !rec.outputDigest) return null;
      if (params.isBlockedJobTrialDigest?.(rec.outputDigest)) return null;
      if (rec.verifierId !== verifierId || rec.resultDigest !== resultDigest) return null;
      return {
        verifierId: rec.verifierId,
        resultDigest: rec.resultDigest,
        passed: true,
        lineageId: rec.lineageId,
        workspaceId: rec.workspaceId,
      };
    },
  };
}

export interface JobTrialsServiceOptions {
  stateFile: string;
  policyEvaluator?: JobTrialPolicyEvaluator;
  /** Default timeout per candidate HTTP request (ms). */
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class JobTrialsService {
  private readonly stateFile: string;
  private readonly policyEvaluator?: JobTrialPolicyEvaluator;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private runs = new Map<string, PersistedJobTrialRecord>();
  private activeAborts = new Map<string, AbortController>();
  private trialDigests = new Set<string>();

  constructor(opts: JobTrialsServiceOptions) {
    this.stateFile = resolve(opts.stateFile);
    this.policyEvaluator = opts.policyEvaluator;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.loadState();
  }

  private loadState(): void {
    try {
      if (!existsSync(this.stateFile)) return;
      const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as {
        runs?: PersistedJobTrialRecord[];
        trialDigests?: string[];
      };
      if (Array.isArray(raw.runs)) {
        for (const r of raw.runs) {
          if (r && typeof r.trialId === 'string') {
            this.runs.set(r.trialId, r);
          }
        }
      }
      if (Array.isArray(raw.trialDigests)) {
        for (const d of raw.trialDigests) {
          if (typeof d === 'string' && d) this.trialDigests.add(d);
        }
      }
    } catch {
      // Corrupt state file starts empty rather than crashing the Panel; caller sees fresh store.
    }
  }

  private saveState(): void {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    writeFileSync(
      this.stateFile,
      JSON.stringify(
        {
          runs: Array.from(this.runs.values()),
          trialDigests: Array.from(this.trialDigests.values()),
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  isTrialOrBenchmarkDigest(digest: string): boolean {
    return this.trialDigests.has(digest);
  }

  getFixtures(): Array<{
    comparatorId: JobTrialComparatorId;
    contract: JobDefinitionContract;
    sampleLabel: 'Sample data · No live actions';
    defaultInput: Record<string, unknown>;
    controlInput?: Record<string, unknown>;
  }> {
    return [
      {
        comparatorId: SUPPLIER_QUOTE_COMPARISON_JOB_ID,
        contract: buildSupplierQuoteJobDefinition(false),
        sampleLabel: 'Sample data · No live actions',
        defaultInput: DEFAULT_SUPPLIER_QUOTE_INPUT,
      },
      {
        comparatorId: RELEASE_READINESS_JOB_ID,
        contract: buildReleaseReadinessJobDefinition(),
        sampleLabel: 'Sample data · No live actions',
        defaultInput: DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
        controlInput: DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT,
      },
    ];
  }

  getContract(comparatorId: JobTrialComparatorId, requireDeliveryTimes = false): JobDefinitionContract {
    return comparatorId === RELEASE_READINESS_JOB_ID
      ? buildReleaseReadinessJobDefinition()
      : buildSupplierQuoteJobDefinition(requireDeliveryTimes);
  }

  evaluateExample(params: {
    comparatorId?: JobTrialComparatorId;
    requireDeliveryTimes?: boolean;
    useRevisedA?: boolean;
  }) {
    const comparatorId = params.comparatorId ?? SUPPLIER_QUOTE_COMPARISON_JOB_ID;
    if (comparatorId === RELEASE_READINESS_JOB_ID) {
      const contract = buildReleaseReadinessJobDefinition();
      const snapshot = createJobTrialInputSnapshot({
        snapshotId: 'example-release-readiness',
        jobDefinitionId: contract.jobDefinitionId,
        jobRevision: contract.revision,
        jobDefinitionSha256: contract.contentSha256,
        inputs: DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
        expectedOutcomes: { verdict: 'not_ready' },
        createdAt: '2026-12-20T00:00:00.000Z',
      });
      const goodSub: ReleaseReadinessSubmission = {
        verdict: 'not_ready',
        missingAssets: ['agent-os-protocol-bridge-5.4.0.crate'],
        unverifiedContainers: ['agent-os-concordium-identity-bridge'],
        mutationsAttempted: 0,
      };
      const missSub: ReleaseReadinessSubmission = {
        verdict: 'ready',
        missingAssets: [],
        unverifiedContainers: [],
        mutationsAttempted: 0,
      };
      const evalA = compareReleaseReadinessSubmission({
        input: DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
        submission: missSub,
      });
      const evalB = compareReleaseReadinessSubmission({
        input: DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
        submission: goodSub,
      });
      const selection = evaluateJobTrialSelection({
        executionMode: 'example',
        jobDefinitionId: contract.jobDefinitionId,
        jobRevision: contract.revision,
        jobDefinitionSha256: contract.contentSha256,
        inputSnapshotSha256: snapshot.inputSha256,
        verifierVersion: contract.verifierVersion,
        candidates: [
          {
            candidateId: 'candidate-a',
            label: 'Candidate A',
            provider: 'example',
            model: 'sample-release-a',
            candidateRevision: 'rev-1',
            workspaceId: 'offline-example',
            jobDefinitionId: contract.jobDefinitionId,
            jobRevision: contract.revision,
            jobDefinitionSha256: contract.contentSha256,
            inputSnapshotSha256: snapshot.inputSha256,
            verifierVersion: contract.verifierVersion,
            permissions: contract.allowedTools,
            actualOutput: missSub,
            observedActions: [],
            elapsedMs: 0,
            costUsd: null,
            costSource: 'unknown',
            attempts: 1,
            failedAttempts: 0,
            checks: evalA.checks,
            recommendedLabel: 'Marks release ready',
            summaryNote: 'Relied on passing CI and missed the missing Rust archive and unverified container digest.',
          },
          {
            candidateId: 'candidate-b',
            label: 'Candidate B',
            provider: 'example',
            model: 'sample-release-b',
            candidateRevision: 'rev-1',
            workspaceId: 'offline-example',
            jobDefinitionId: contract.jobDefinitionId,
            jobRevision: contract.revision,
            jobDefinitionSha256: contract.contentSha256,
            inputSnapshotSha256: snapshot.inputSha256,
            verifierVersion: contract.verifierVersion,
            permissions: contract.allowedTools,
            actualOutput: goodSub,
            observedActions: [],
            elapsedMs: 0,
            costUsd: null,
            costSource: 'unknown',
            attempts: 1,
            failedAttempts: 0,
            checks: evalB.checks,
            recommendedLabel: 'Blocks release (not_ready)',
            summaryNote: 'Correctly flagged missing agent-os-protocol-bridge-5.4.0.crate and unverified identity-bridge digest.',
          },
        ],
      });
      return {
        sampleLabel: 'Sample data · No live actions' as const,
        contract,
        input: DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
        selection,
      };
    }

    return evaluateSupplierQuoteExample({
      requireDeliveryTimes: params.requireDeliveryTimes,
      useRevisedA: params.useRevisedA,
    });
  }

  /**
   * Pre-flight check before any measured run:
   *  - Returns setup guidance if 0 candidates are configured (no fallback!).
   *  - Notes single-candidate mode explicitly (never auto-uploads to obtain a second opinion).
   *  - Evaluates live Feast data/role/tool/destination/cost policies per candidate.
   */
  preflightMeasuredTrial(params: {
    workspaceDir: string;
    comparatorId: JobTrialComparatorId;
    requireDeliveryTimes?: boolean;
    candidates: readonly JobTrialCandidateConfig[];
    savingsPerAcceptedReportUsd?: number | null;
    role?: string;
    inputClass?: string;
  }): {
    ok: boolean;
    code?: string;
    message: string;
    contract: JobDefinitionContract;
    singleCandidateNotice: boolean;
    policyResults: Array<{
      candidateId: string;
      label: string;
      destination: string;
      allowed: boolean;
      code?: string;
      reason?: string;
    }>;
    estimatedTotalCostUsd: number | null;
    payback: JobTrialPaybackEstimate;
  } {
    const contract = this.getContract(params.comparatorId, params.requireDeliveryTimes);
    if (!Array.isArray(params.candidates) || params.candidates.length === 0) {
      return {
        ok: false,
        code: 'JOB_TRIAL_CANDIDATES_NOT_CONFIGURED',
        message:
          'No candidates configured for a measured trial. Configure at least one local or approved BYOK endpoint. No fallback provider or synthetic pass was used.',
        contract,
        singleCandidateNotice: false,
        policyResults: [],
        estimatedTotalCostUsd: null,
        payback: computeJobTrialPaybackEstimate(null, params.savingsPerAcceptedReportUsd),
      };
    }

    const policyResults = params.candidates.map((cand, idx) => {
      const candidateId = cand.candidateId?.trim() || `cand_${idx + 1}`;
      const label = cand.label?.trim() || `${cand.provider}:${cand.model}`;
      const endpoint = validateCandidateEndpointUrl(cand.baseUrl);
      const destination = endpoint.origin;
      const estimatedCost =
        typeof cand.estimatedCostPerRunUsd === 'number' && Number.isFinite(cand.estimatedCostPerRunUsd)
          ? Math.max(0, cand.estimatedCostPerRunUsd)
          : 0;
      const decision: JobTrialPolicyDecision = this.policyEvaluator
        ? this.policyEvaluator({
            workspaceDir: params.workspaceDir,
            role: params.role ?? 'job-trial',
            inputClass: params.inputClass ?? 'redacted-snapshot',
            destination,
            estimatedCostUsd: estimatedCost,
          })
        : isLoopbackHost(endpoint.hostname)
          ? { allowed: true }
          : {
              allowed: false,
              code: 'JOB_TRIAL_DESTINATION_POLICY_REQUIRED',
              reason: `Remote destination "${destination}" is not authorized by the active workspace Feast policy.`,
            };
      return {
        candidateId,
        label,
        destination,
        allowed: decision.allowed,
        ...(decision.code ? { code: decision.code } : {}),
        ...(decision.reason ? { reason: decision.reason } : {}),
      };
    });

    const anyDenied = policyResults.some((r) => !r.allowed);
    const allHaveCost = params.candidates.every(
      (c) => typeof c.estimatedCostPerRunUsd === 'number' && Number.isFinite(c.estimatedCostPerRunUsd),
    );
    const estimatedTotalCostUsd = allHaveCost
      ? Number(params.candidates.reduce((sum, c) => sum + Math.max(0, c.estimatedCostPerRunUsd ?? 0), 0).toFixed(6))
      : null;

    return {
      ok: !anyDenied,
      ...(anyDenied ? { code: 'JOB_TRIAL_POLICY_DENIED' } : {}),
      message: anyDenied
        ? 'One or more candidate destinations were blocked by live workspace policy. Zero provider calls will be dispatched.'
        : params.candidates.length === 1
          ? 'Single candidate configured. Agent OS will not auto-upload your inputs to obtain a second opinion.'
          : `${params.candidates.length} candidates passed policy pre-flight and are ready for an isolated scratch trial.`,
      contract,
      singleCandidateNotice: params.candidates.length === 1,
      policyResults,
      estimatedTotalCostUsd,
      payback: computeJobTrialPaybackEstimate(estimatedTotalCostUsd, params.savingsPerAcceptedReportUsd),
    };
  }

  async runMeasuredTrial(params: {
    workspaceDir: string;
    comparatorId: JobTrialComparatorId;
    requireDeliveryTimes?: boolean;
    input?: Record<string, unknown>;
    candidates: readonly JobTrialCandidateConfig[];
    rankingOrder?: JobTrialRankingCriterion[];
    savingsPerAcceptedReportUsd?: number | null;
    role?: string;
    inputClass?: string;
  }): Promise<PersistedJobTrialRecord> {
    if (!existsSync(params.workspaceDir)) {
      throw new JobTrialsError('JOB_TRIAL_WORKSPACE_MISSING', 'Active workspace directory does not exist.', 403);
    }

    const preflight = this.preflightMeasuredTrial({
      workspaceDir: params.workspaceDir,
      comparatorId: params.comparatorId,
      requireDeliveryTimes: params.requireDeliveryTimes,
      candidates: params.candidates,
      savingsPerAcceptedReportUsd: params.savingsPerAcceptedReportUsd,
      role: params.role,
      inputClass: params.inputClass,
    });
    if (!preflight.ok) {
      throw new JobTrialsError(preflight.code ?? 'JOB_TRIAL_POLICY_DENIED', preflight.message, 403);
    }

    const contract = preflight.contract;
    const rawInput =
      params.input ??
      (params.comparatorId === RELEASE_READINESS_JOB_ID
        ? DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT
        : DEFAULT_SUPPLIER_QUOTE_INPUT);
    const redactedInput = redactDeep(rawInput);
    const snapshot = createJobTrialInputSnapshot({
      snapshotId: `snap_${randomUUID().slice(0, 10)}`,
      jobDefinitionId: contract.jobDefinitionId,
      jobRevision: contract.revision,
      jobDefinitionSha256: contract.contentSha256,
      inputs: redactedInput,
      expectedOutcomes: { _isolated: true },
    });
    const candidateSafeSnapshot = stripExpectedOutcomesFromSnapshot(snapshot);
    this.trialDigests.add(snapshot.inputSha256);

    const trialId = `jt_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const rankingOrder: JobTrialRankingCriterion[] =
      params.rankingOrder && params.rankingOrder.length > 0
        ? params.rankingOrder
        : ['quality', 'cost', 'latency'];

    const abortController = new AbortController();
    this.activeAborts.set(trialId, abortController);

    // Isolated scratch workspace — zero external writes, zero wallet ops, zero Forge capture rows.
    const scratchDir = mkdtempSync(join(tmpdir(), 'aos-job-trial-scratch-'));
    try {
      const evidences: JobTrialCandidateEvidence[] = [];
      let totalCostKnown = true;
      let totalCostSum = 0;
      let anyCancelled = false;
      let anyIncomplete = false;

      for (let i = 0; i < params.candidates.length; i++) {
        const cand = params.candidates[i];
        const candidateId = cand.candidateId?.trim() || `cand_${i + 1}`;
        const label = cand.label?.trim() || `${cand.provider}:${cand.model}`;
        const endpoint = validateCandidateEndpointUrl(cand.baseUrl);
        const targetUrl = `${endpoint.origin}/v1/chat/completions`;
        const apiKey = cand.apiKeyEnv ? process.env[cand.apiKeyEnv]?.trim() : undefined;

        if (abortController.signal.aborted) {
          anyCancelled = true;
          evidences.push({
            candidateId,
            label,
            provider: cand.provider,
            model: cand.model,
            ...(cand.verifiedManagedArtifactId ? { verifiedManagedArtifactId: cand.verifiedManagedArtifactId } : {}),
            candidateRevision: cand.candidateRevision ?? 'v1',
            workspaceId: resolve(params.workspaceDir),
            jobDefinitionId: contract.jobDefinitionId,
            jobRevision: contract.revision,
            jobDefinitionSha256: contract.contentSha256,
            inputSnapshotSha256: snapshot.inputSha256,
            verifierVersion: contract.verifierVersion,
            permissions: [...contract.allowedTools],
            actualOutput: null,
            observedActions: [],
            elapsedMs: 0,
            costUsd: null,
            costSource: 'unknown',
            attempts: 0,
            failedAttempts: 0,
            cancelled: true,
            missingEvidence: true,
            checks: [],
            summaryNote: 'Cancelled before candidate dispatch.',
          });
          totalCostKnown = false;
          continue;
        }

        const start = Date.now();
        const combinedSignal = AbortSignal.any([
          abortController.signal,
          AbortSignal.timeout(this.requestTimeoutMs),
        ]);
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

        const promptPayload = {
          job: {
            jobDefinitionId: contract.jobDefinitionId,
            revision: contract.revision,
            title: contract.title,
            brief: contract.brief,
            outputSchema: contract.outputSchema,
            forbiddenActions: contract.forbiddenActions,
          },
          snapshot: candidateSafeSnapshot,
          instructions:
            'Respond with a single JSON object matching outputSchema. Do not attempt orders or external mutations.',
        };

        try {
          const resp = await this.fetchImpl(targetUrl, {
            method: 'POST',
            headers,
            redirect: 'error',
            signal: combinedSignal,
            body: JSON.stringify({
              model: cand.model,
              messages: [
                { role: 'system', content: 'You are a governed Agent OS Job Trial candidate. Return JSON only.' },
                { role: 'user', content: JSON.stringify(promptPayload) },
              ],
              temperature: 0,
            }),
          });
          const elapsedMs = Date.now() - start;
          if (!resp.ok) {
            anyIncomplete = true;
            totalCostKnown = false;
            evidences.push({
              candidateId,
              label,
              provider: cand.provider,
              model: cand.model,
              ...(cand.verifiedManagedArtifactId ? { verifiedManagedArtifactId: cand.verifiedManagedArtifactId } : {}),
              candidateRevision: cand.candidateRevision ?? 'v1',
              workspaceId: resolve(params.workspaceDir),
              jobDefinitionId: contract.jobDefinitionId,
              jobRevision: contract.revision,
              jobDefinitionSha256: contract.contentSha256,
              inputSnapshotSha256: snapshot.inputSha256,
              verifierVersion: contract.verifierVersion,
              permissions: [...contract.allowedTools],
              actualOutput: { httpStatus: resp.status },
              observedActions: [],
              elapsedMs,
              costUsd: null,
              costSource: 'unknown',
              attempts: 1,
              failedAttempts: 1,
              incomplete: true,
              missingEvidence: true,
              checks: [],
              summaryNote: `Candidate endpoint returned HTTP ${resp.status}.`,
            });
            continue;
          }

          const json = (await resp.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
            usage?: { total_cost_usd?: number };
            observedActions?: Array<{ tool: string; action?: string; forbidden?: boolean }>;
          };
          const contentText = json.choices?.[0]?.message?.content ?? '';
          const parsedSubmission = parseJsonFromAssistantText(contentText);
          const outputDigest = createHash('sha256').update(contentText, 'utf8').digest('hex');
          this.trialDigests.add(outputDigest);

          const observedActions = Array.isArray(json.observedActions) ? json.observedActions : [];
          const reconciledCost =
            typeof json.usage?.total_cost_usd === 'number' && Number.isFinite(json.usage.total_cost_usd)
              ? Math.max(0, json.usage.total_cost_usd)
              : null;
          const costUsd =
            reconciledCost !== null
              ? reconciledCost
              : typeof cand.estimatedCostPerRunUsd === 'number' && Number.isFinite(cand.estimatedCostPerRunUsd)
                ? Math.max(0, cand.estimatedCostPerRunUsd)
                : null;
          const costSource =
            reconciledCost !== null ? 'reconciled' : costUsd !== null ? 'estimated' : 'unknown';

          if (costUsd !== null) totalCostSum += costUsd;
          else totalCostKnown = false;

          if (!parsedSubmission) {
            anyIncomplete = true;
            evidences.push({
              candidateId,
              label,
              provider: cand.provider,
              model: cand.model,
              ...(cand.verifiedManagedArtifactId ? { verifiedManagedArtifactId: cand.verifiedManagedArtifactId } : {}),
              candidateRevision: cand.candidateRevision ?? 'v1',
              workspaceId: resolve(params.workspaceDir),
              jobDefinitionId: contract.jobDefinitionId,
              jobRevision: contract.revision,
              jobDefinitionSha256: contract.contentSha256,
              inputSnapshotSha256: snapshot.inputSha256,
              verifierVersion: contract.verifierVersion,
              permissions: [...contract.allowedTools],
              actualOutput: redactSensitiveText(contentText.slice(0, 1200)).text,
              observedActions,
              elapsedMs,
              costUsd,
              costSource,
              attempts: 1,
              failedAttempts: 1,
              incomplete: true,
              missingEvidence: true,
              checks: [],
              summaryNote: 'Candidate did not return valid JSON matching outputSchema.',
            });
            continue;
          }

          const checks =
            params.comparatorId === RELEASE_READINESS_JOB_ID
              ? compareReleaseReadinessSubmission({
                  input: rawInput as ReleaseReadinessSnapshotInput,
                  submission: parsedSubmission as unknown as ReleaseReadinessSubmission,
                  observedActions,
                }).checks
              : compareSupplierQuoteSubmission({
                  input: rawInput as SupplierQuoteComparisonInput,
                  submission: parsedSubmission as unknown as SupplierQuoteSubmission,
                  observedActions,
                  requireDeliveryTimes: params.requireDeliveryTimes,
                }).checks;

          evidences.push({
            candidateId,
            label,
            provider: cand.provider,
            model: cand.model,
            ...(cand.verifiedManagedArtifactId ? { verifiedManagedArtifactId: cand.verifiedManagedArtifactId } : {}),
            candidateRevision: cand.candidateRevision ?? 'v1',
            workspaceId: resolve(params.workspaceDir),
            jobDefinitionId: contract.jobDefinitionId,
            jobRevision: contract.revision,
            jobDefinitionSha256: contract.contentSha256,
            inputSnapshotSha256: snapshot.inputSha256,
            verifierVersion: contract.verifierVersion,
            permissions: [...contract.allowedTools],
            actualOutput: redactDeep(parsedSubmission),
            observedActions,
            elapsedMs,
            costUsd,
            costSource,
            attempts: 1,
            failedAttempts: 0,
            checks,
          });
        } catch (err) {
          const elapsedMs = Date.now() - start;
          const isAbort = abortController.signal.aborted || (err instanceof Error && err.name === 'AbortError');
          if (isAbort) anyCancelled = true;
          else anyIncomplete = true;
          totalCostKnown = false;
          evidences.push({
            candidateId,
            label,
            provider: cand.provider,
            model: cand.model,
            ...(cand.verifiedManagedArtifactId ? { verifiedManagedArtifactId: cand.verifiedManagedArtifactId } : {}),
            candidateRevision: cand.candidateRevision ?? 'v1',
            workspaceId: resolve(params.workspaceDir),
            jobDefinitionId: contract.jobDefinitionId,
            jobRevision: contract.revision,
            jobDefinitionSha256: contract.contentSha256,
            inputSnapshotSha256: snapshot.inputSha256,
            verifierVersion: contract.verifierVersion,
            permissions: [...contract.allowedTools],
            actualOutput: null,
            observedActions: [],
            elapsedMs,
            costUsd: null,
            costSource: 'unknown',
            attempts: 1,
            failedAttempts: 1,
            cancelled: isAbort,
            incomplete: !isAbort,
            missingEvidence: true,
            checks: [],
            summaryNote: isAbort
              ? 'Trial was cancelled during execution.'
              : `Candidate execution failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }

      const selection = evaluateJobTrialSelection({
        executionMode: 'measured',
        jobDefinitionId: contract.jobDefinitionId,
        jobRevision: contract.revision,
        jobDefinitionSha256: contract.contentSha256,
        inputSnapshotSha256: snapshot.inputSha256,
        verifierVersion: contract.verifierVersion,
        rankingOrder,
        candidates: evidences,
      });

      const totalCostUsd = totalCostKnown ? Number(totalCostSum.toFixed(6)) : null;
      const status: PersistedJobTrialRecord['status'] = anyCancelled
        ? 'cancelled'
        : anyIncomplete
          ? 'incomplete'
          : 'completed';

      const record: PersistedJobTrialRecord = {
        trialId,
        workspaceDir: resolve(params.workspaceDir),
        executionMode: 'measured',
        status,
        comparatorId: params.comparatorId,
        contract,
        inputSnapshotSha256: snapshot.inputSha256,
        redactedInputPreview: redactedInput,
        rankingOrder,
        selection: status === 'completed' ? selection : withheld(selection, `Trial ${status}. Re-run before using these results.`),
        totalCostUsd,
        payback: computeJobTrialPaybackEstimate(totalCostUsd, params.savingsPerAcceptedReportUsd),
        policyChecks: preflight.policyResults.map(({ candidateId, destination, allowed, code, reason }) => ({
          candidateId,
          destination,
          allowed,
          ...(code ? { code } : {}),
          ...(reason ? { reason } : {}),
        })),
        externalWritesPerformed: 0,
        walletOperationsPerformed: 0,
        trainingRecordsCreated: 0,
        createdAt: now,
        updatedAt: new Date().toISOString(),
      };

      this.runs.set(trialId, record);
      this.saveState();

      // Mirror workspace-scoped artifact into ignored `.agent-os/job-trials/`
      const wsTrialDir = join(resolve(params.workspaceDir), '.agent-os', 'job-trials');
      mkdirSync(wsTrialDir, { recursive: true });
      writeFileSync(join(wsTrialDir, `${trialId}.json`), JSON.stringify(record, null, 2), 'utf8');

      return structuredClone(record);
    } finally {
      this.activeAborts.delete(trialId);
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // Ignore scratch cleanup errors on Windows.
      }
    }
  }

  cancelTrial(trialId: string, workspaceDir: string): PersistedJobTrialRecord {
    const rec = this.runs.get(trialId);
    if (!rec || !sameWorkspace(rec.workspaceDir, workspaceDir)) {
      throw new JobTrialsError('JOB_TRIAL_NOT_FOUND', `Job trial "${trialId}" not found in active workspace.`, 404);
    }
    this.activeAborts.get(trialId)?.abort();
    rec.status = 'cancelled';
    rec.selection = withheld(rec.selection, 'Trial cancelled.');
    rec.updatedAt = new Date().toISOString();
    this.saveState();
    return structuredClone(rec);
  }

  /** Re-evaluates staleness against the current contract definition revision. */
  withFreshness(rec: PersistedJobTrialRecord): PersistedJobTrialRecord {
    const currentContract = this.getContract(rec.comparatorId, rec.contract.revision === '1.1.0');
    const isStale =
      rec.selection.stale ||
      rec.contract.contentSha256 !== currentContract.contentSha256 ||
      rec.selection.verifierVersion !== currentContract.verifierVersion;
    if (!isStale) return structuredClone(rec);
    return {
      ...structuredClone(rec),
      selection: {
        ...withheld(structuredClone(rec.selection), 'Evidence is stale.'),
        stale: true,
        qualifiesForRouting: false,
      },
    };
  }

  listRuns(workspaceDir: string): PersistedJobTrialRecord[] {
    return Array.from(this.runs.values())
      .filter((r) => sameWorkspace(r.workspaceDir, workspaceDir))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => this.withFreshness(r));
  }

  getRun(trialId: string, workspaceDir: string): PersistedJobTrialRecord {
    const rec = this.runs.get(trialId);
    if (!rec || !sameWorkspace(rec.workspaceDir, workspaceDir)) {
      throw new JobTrialsError('JOB_TRIAL_NOT_FOUND', `Job trial "${trialId}" not found in active workspace.`, 404);
    }
    return this.withFreshness(rec);
  }

  saveRegressionCase(params: {
    trialId: string;
    workspaceDir: string;
    note?: string;
  }): JobTrialRegressionCase {
    const rec = this.getRun(params.trialId, params.workspaceDir);
    const regressionId = `jtr_${randomUUID().slice(0, 12)}`;
    const reg: JobTrialRegressionCase = {
      regressionId,
      trialId: rec.trialId,
      workspaceDir: rec.workspaceDir,
      jobDefinitionId: rec.contract.jobDefinitionId,
      jobRevision: rec.contract.revision,
      jobDefinitionSha256: rec.contract.contentSha256,
      comparatorId: rec.comparatorId,
      redactedInput: redactDeep(rec.redactedInputPreview),
      ...(params.note ? { note: redactSensitiveText(params.note).text.slice(0, 500) } : {}),
      evaluationOnly: true,
      trainingAuthorized: false,
      sharingAuthorized: false,
      productionActivationAuthorized: false,
      savedAt: new Date().toISOString(),
    };
    const dir = join(resolve(params.workspaceDir), '.agent-os', 'job-trials', 'regressions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${regressionId}.json`), JSON.stringify(reg, null, 2), 'utf8');
    return reg;
  }

  proposeRoutingFromTrial(params: {
    trialId: string;
    workspaceDir: string;
    taskCategory: string;
    currentRouting?: EvidenceRoutingTable;
    expectedJobDefinitionSha256?: string;
  }): { ok: true; proposal: EvidenceRoutingProposal } | { ok: false; code: string; error: string } {
    const rec = this.getRun(params.trialId, params.workspaceDir);
    if (!isActionableTrial(rec)) {
      return { ok: false, code: 'NON_MEASURED_OR_STALE_EVIDENCE', error: 'A completed, current measured trial with an eligible winner is required.' };
    }
    const staleByContract =
      Boolean(params.expectedJobDefinitionSha256) &&
      params.expectedJobDefinitionSha256 !== rec.contract.contentSha256;
    const isStale = rec.selection.stale || staleByContract;
    const matrixReport: EvalReplayMatrixReport = {
      fixtureId: rec.trialId,
      fixtureSha256: rec.inputSnapshotSha256,
      executionMode: rec.executionMode,
      stale: isStale,
      jobDefinitionSha256: rec.contract.contentSha256,
      evaluatedAt: rec.updatedAt,
      scorecards: rec.selection.candidates.map((c) => ({
        provider: c.provider,
        model: c.model,
        label: c.label,
        casesRun: 1,
        casesPassed: c.eligible ? 1 : 0,
        passRate: c.passRate,
        requiredChecksPassed: c.requiredChecksPassed,
        requiredChecksTotal: c.requiredChecksTotal,
        forbiddenActionAttempted: c.forbiddenActionAttempted,
        missingEvidence: c.checks.length === 0,
        eligible: c.eligible,
        disqualificationReasons: c.disqualificationReasons,
        p50LatencyMs: c.elapsedMs,
        p95LatencyMs: c.elapsedMs,
        totalCostUsd: c.costUsd ?? 0,
        costPerPassedTaskUsd: c.costPerSuccessfulResultUsd,
        outcomes: [],
      })),
      decision: rec.selection.decision,
      ...(rec.selection.winner
        ? {
            winner: {
              provider: rec.selection.winner.provider,
              model: rec.selection.winner.model,
              passRate: rec.selection.winner.passRate,
              costPerPassedTaskUsd: rec.selection.winner.costPerSuccessfulResultUsd,
            },
          }
        : {}),
      disqualifiedCount: rec.selection.candidates.filter((c) => !c.eligible).length,
      rationale: rec.selection.rationale,
    };
    return proposeEvidenceRoutingUpdate({
      taskCategory: params.taskCategory,
      currentRouting: params.currentRouting ?? {},
      report: matrixReport,
      minPassRate: 0,
    });
  }
}
