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
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  buildReleaseReadinessJobDefinition,
  buildSupplierQuoteJobDefinition,
  buildDeclarativeTrialContract,
  validateServiceInputAgainstContract,
  verifyServiceSubmission,
  compareReleaseReadinessSubmission,
  compareSupplierQuoteSubmission,
  computeJobTrialPaybackEstimate,
  createJobTrialInputSnapshot,
  DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT,
  DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
  DEFAULT_SUPPLIER_QUOTE_INPUT,
  evaluateJobTrialSelection,
  evaluateSupplierQuoteExample,
  evaluateDeclarativeJobRules,
  redactSensitiveText,
  sanitizeJobDefinitionForExport,
  validateDeclarativeJobDefinition,
  RELEASE_READINESS_JOB_ID,
  stripExpectedOutcomesFromSnapshot,
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
  type DeclarativeJobDefinition,
  type JobDefinitionContract,
  type JobServiceRevision,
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
  agentId?: string;
  candidateId?: string;
  label?: string;
  provider: string;
  model: string;
  /** OpenAI-compatible base URL (must be https:// or loopback http://; redirect: 'error'). */
  baseUrl: string;
  /** Legacy caller-selected key names are rejected. The Panel supplies registered Feast credentials. */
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
  estimatedCostUsd: number | null;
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
  reviewedSelection: JobTrialSelectionResult;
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
    throw new JobTrialsError('JOB_TRIAL_INVALID_ENDPOINT', 'Invalid candidate URL.', 400);
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new JobTrialsError('JOB_TRIAL_INVALID_ENDPOINT', 'Remove credentials, query parameters and fragments from the candidate base URL.', 400);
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

export interface JobTrialModelReply {
  content: string;
  costUsd: number | null;
  costSource: 'estimated' | 'reconciled' | 'unknown';
  observedActions: JobTrialCandidateEvidence['observedActions'];
}

export interface JobTrialModelPlan {
  reservedUsd: number | null;
  remainingUsd?: number;
  execute: (signal: AbortSignal) => Promise<JobTrialModelReply>;
}

export type JobTrialFrontierPlanner = (workspace: string, candidate: JobTrialCandidateConfig, prompt: string) => Promise<JobTrialModelPlan>;

function freezeInput(id: JobTrialComparatorId, input?: Record<string, unknown>): Record<string, unknown> {
  if (id === 'declarative-v2') {
    if (!input) throw new JobTrialsError('JOB_TRIAL_INVALID_INPUT', 'Provide an explicit input snapshot.', 400);
    return redactDeep(input);
  }
  const clean = redactDeep(input ?? (id === RELEASE_READINESS_JOB_ID
    ? DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT : DEFAULT_SUPPLIER_QUOTE_INPUT));
  const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  const list = (v: unknown) => Array.isArray(v) && v.every(text);
  const uint = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const valid = id === RELEASE_READINESS_JOB_ID
    ? text(clean.releaseTag) && typeof clean.ciPassed === 'boolean' &&
      list(clean.expectedAssets) && (clean.expectedAssets as string[]).length > 0 && list(clean.presentAssets) &&
      Array.isArray(clean.containerImages) && clean.containerImages.every((i) => text(i?.name) && typeof i.digestVerified === 'boolean')
    : text(clean.sku) && uint(clean.quantity) && Number(clean.quantity) > 0 &&
      Array.isArray(clean.quotes) && clean.quotes.length > 0 &&
      clean.quotes.every((q) => text(q?.name) && text(q.id) && uint(q.unitCents) &&
        (q.freightCents == null || uint(q.freightCents)) && uint(q.deliveryDays) && uint(q.validDays) &&
        Number.isSafeInteger(q.unitCents * Number(clean.quantity) + (q.freightCents ?? 0))) &&
      new Set(clean.quotes.map((q) => q.id)).size === clean.quotes.length &&
      new Set(clean.quotes.map((q) => q.name)).size === clean.quotes.length;
  if (!valid) throw new JobTrialsError('JOB_TRIAL_INVALID_INPUT', 'Provide a complete snapshot matching this job. Use null for unknown freight.', 400);
  return clean;
}

function promptFor(contract: JobDefinitionContract, input: Record<string, unknown>) {
  const snapshot = createJobTrialInputSnapshot({
    snapshotId: 'frozen-input', jobDefinitionId: contract.jobDefinitionId, jobRevision: contract.revision,
    jobDefinitionSha256: contract.contentSha256, inputs: input,
  });
  const { createdAt, ...safe } = stripExpectedOutcomesFromSnapshot(snapshot);
  const { jobDefinitionId, revision, title, brief, outputSchema, forbiddenActions } = contract;
  const prompt = JSON.stringify({
    job: { jobDefinitionId, revision, title, brief, outputSchema, forbiddenActions,
      ...(contract.declarative ? { rules: contract.declarative.rules } : {}) },
    snapshot: safe,
    instructions: 'Return one JSON object matching outputSchema. Use input order for all arrays. Never call tools, place orders or perform external mutations.',
  });
  return { prompt, hash: snapshot.inputSha256 };
}

export interface JobTrialsServiceOptions {
  resolveAgent?: import('./forge-service.js').ForgeService['resolveAgentRunner'];
  planFrontier?: JobTrialFrontierPlanner;
  stateFile: string;
  policyEvaluator?: JobTrialPolicyEvaluator;
  /** Default timeout per candidate HTTP request (ms). */
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class JobTrialsService {
  private readonly resolveAgent?: JobTrialsServiceOptions['resolveAgent'];
  private readonly stateFile: string;
  private readonly planFrontier?: JobTrialFrontierPlanner;
  private winners = new Map<string, JobTrialCandidateConfig>();
  private readonly policyEvaluator?: JobTrialPolicyEvaluator;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private runs = new Map<string, PersistedJobTrialRecord>();
  private activeAborts = new Map<string, AbortController>();
  private trialDigests = new Set<string>();

  constructor(opts: JobTrialsServiceOptions) {
    this.stateFile = resolve(opts.stateFile);
    this.planFrontier = opts.planFrontier;
    this.resolveAgent = opts.resolveAgent;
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
        winners?: Array<[string, JobTrialCandidateConfig]>;
        trialDigests?: string[];
      };
      if (Array.isArray(raw.winners)) this.winners = new Map(raw.winners);
      if (Array.isArray(raw.runs)) {
        for (const r of raw.runs) {
          if (r && typeof r.trialId === 'string') {
            if (r.status === 'running') {
              r.status = 'incomplete';
              r.selection = withheld(r.selection, 'Panel stopped during execution. Re-run to collect evidence.');
            }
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
    const tmp = `${this.stateFile}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({
        runs: [...this.runs.values()], winners: [...this.winners], trialDigests: [...this.trialDigests],
      }), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.stateFile);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private saveRecord(record: PersistedJobTrialRecord) {
    this.runs.set(record.trialId, record);
    this.saveState();
    const dir = join(record.workspaceDir, '.agent-os', 'job-trials');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${record.trialId}.json`), JSON.stringify(record, null, 2), 'utf8');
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

  private currentDraft(workspace: string, digest: string | undefined) {
    const def = this.listDeclarativeJobDefinitions(workspace).find(d => d.contentSha256 === digest);
    if (!def) throw new JobTrialsError('JOB_TRIAL_STALE', 'Select the latest saved job revision.', 409);
    try { return buildDeclarativeTrialContract(def); }
    catch (err) {
      throw new JobTrialsError('JOB_TRIAL_INVALID_DEFINITION', err instanceof Error ? err.message : 'Invalid definition.', 400);
    }
  }

  getContract(comparatorId: JobTrialComparatorId, requireDeliveryTimes = false): JobDefinitionContract {
    if (comparatorId === 'declarative-v2') throw new JobTrialsError('JOB_TRIAL_STALE', 'Supply a saved draft digest.', 409);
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
  async preflightMeasuredTrial(params: {
    definitionSha256?: string;
    input?: Record<string, unknown>;
    workspaceDir: string;
    comparatorId: JobTrialComparatorId;
    requireDeliveryTimes?: boolean;
    candidates: readonly JobTrialCandidateConfig[];
    savingsPerAcceptedReportUsd?: number | null;
    role?: string;
    inputClass?: string;
  }) {
    const contract = params.comparatorId === 'declarative-v2'
      ? this.currentDraft(params.workspaceDir, params.definitionSha256)
      : this.getContract(params.comparatorId, params.requireDeliveryTimes);
    if (contract.declarative) {
      const input = validateServiceInputAgainstContract(contract, freezeInput(params.comparatorId, params.input));
      if (!input.ok) throw new JobTrialsError(input.code, input.error, 400);
      if (params.candidates.some(c => !c.candidateRevision?.trim() || !isLoopbackHost(validateCandidateEndpointUrl(c.baseUrl).hostname))) {
        throw new JobTrialsError('JOB_TRIAL_POLICY_DENIED', 'Use revision-labelled loopback models for authored jobs.', 403);
      }
    }
    if (!Array.isArray(params.candidates) || params.candidates.length === 0) {
      return {
        ok: false,
        code: 'JOB_TRIAL_CANDIDATES_NOT_CONFIGURED',
        message:
          'No candidates configured for a measured trial. Configure at least one local or approved BYOK endpoint. No fallback provider or synthetic pass was used.',
        contract,
        singleCandidateNotice: false,
        policyResults: [] as Array<{ candidateId: string; label: string; destination: string; allowed: boolean; code?: string; reason?: string }>,
        estimatedTotalCostUsd: null,
        payback: computeJobTrialPaybackEstimate(null, params.savingsPerAcceptedReportUsd),
      };
    }

    const { prompt } = promptFor(contract, freezeInput(params.comparatorId, params.input));
    const seen = new Set<string>();
    let total = 0;
    let frontierTotal = 0;
    let remaining = Infinity;
    let known = true;
    const policyResults = await Promise.all(params.candidates.map(async (cand, idx) => {
      const candidateId = cand.candidateId?.trim() || `cand_${idx + 1}`;
      if (seen.has(candidateId)) throw new JobTrialsError('JOB_TRIAL_DUPLICATE_CANDIDATE', 'Use unique candidate IDs.');
      seen.add(candidateId);
      const label = cand.label?.trim() || `${cand.provider}:${cand.model}`;
      const endpoint = validateCandidateEndpointUrl(cand.baseUrl);
      const entry = { candidateId, label, destination: endpoint.origin };
      try {
        const plan = await this.planModel(params.workspaceDir, cand, prompt);
        if (plan.reservedUsd === null) known = false;
        else total += plan.reservedUsd;
        if (plan.remainingUsd !== undefined) {
          remaining = Math.min(remaining, plan.remainingUsd);
          frontierTotal += plan.reservedUsd ?? Infinity;
        }
        return { ...entry, allowed: true, code: undefined, reason: undefined };
      } catch {
        known = false;
        return { ...entry, allowed: false, code: 'JOB_TRIAL_POLICY_DENIED', reason: 'Check provider, model, endpoint and workspace policy.' };
      }
    }));
    const exceeds = Number(frontierTotal.toFixed(6)) > remaining;
    const anyDenied = exceeds || policyResults.some((r) => !r.allowed);
    const estimatedTotalCostUsd = known ? Number(total.toFixed(6)) : null;
    return {
      ok: !anyDenied,
      ...(anyDenied ? { code: 'JOB_TRIAL_POLICY_DENIED' } : {}),
      message: exceeds ? 'Combined candidate reservations exceed the remaining workspace or daily budget.' : anyDenied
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

  private async planModel(workspace: string, cand: JobTrialCandidateConfig, prompt: string): Promise<JobTrialModelPlan> {
    const endpoint = validateCandidateEndpointUrl(cand.baseUrl);
    const estimated = cand.estimatedCostPerRunUsd ?? null;
    if (cand.apiKeyEnv || (estimated !== null && (!Number.isFinite(estimated) || estimated < 0))) {
      throw new JobTrialsError('JOB_TRIAL_INVALID_CONFIG', 'Use the registered provider configuration and non-negative costs.');
    }
    const policy = this.policyEvaluator?.({ workspaceDir: workspace, role: 'job-trial', inputClass: 'redacted-snapshot',
      destination: endpoint.origin, estimatedCostUsd: estimated });
    if (policy && !policy.allowed) throw new JobTrialsError('JOB_TRIAL_POLICY_DENIED', policy.reason ?? 'Blocked by workspace policy.', 403);
    if (cand.provider === 'forge-agent' || cand.agentId !== undefined) {
      if (!this.resolveAgent || !cand.agentId || cand.provider !== 'forge-agent' || !isLoopbackHost(endpoint.hostname)) {
        throw new JobTrialsError('JOB_TRIAL_AGENT_REQUIRED', 'Select a verified workspace agent.', 409);
      }
      const runner = await this.resolveAgent(workspace, cand.agentId);
      const actual = validateCandidateEndpointUrl(runner.candidate.baseUrl);
      if (endpoint.origin !== actual.origin && this.policyEvaluator && !this.policyEvaluator({
        workspaceDir: workspace, role: 'job-trial', inputClass: 'redacted-snapshot',
        destination: actual.origin, estimatedCostUsd: estimated,
      }).allowed) throw new JobTrialsError('JOB_TRIAL_POLICY_DENIED', 'The current local endpoint is unavailable.', 403);
      if (runner.candidate.candidateRevision !== cand.candidateRevision || runner.candidate.model !== cand.model ||
          runner.candidate.agentId !== cand.agentId) {
        throw new JobTrialsError('JOB_TRIAL_AGENT_CHANGED', 'The agent or generation changed. Run a new measured trial.', 409);
      }
      // A managed child may have a new port after restart. Only the verified
      // supervisor can supply its address. Never dispatch to the stored URL.
      return {
        reservedUsd: estimated,
        execute: async signal => {
          const { content } = await runner.execute(prompt, signal, true);
          return { content, costUsd: estimated, costSource: estimated === null ? 'unknown' : 'estimated', observedActions: [] };
        },
      };
    }
    if (!isLoopbackHost(endpoint.hostname)) {
      if (!this.planFrontier) throw new JobTrialsError('JOB_TRIAL_POLICY_DENIED', 'No configured frontier provider.', 403);
      return this.planFrontier(workspace, cand, prompt);
    }
    const prefix = endpoint.pathname.replace(/\/+$/, '');
    endpoint.pathname = `${prefix}${prefix.endsWith('/v1') ? '' : '/v1'}/chat/completions`;
    return {
      reservedUsd: estimated,
      execute: async (signal) => {
        const resp = await this.fetchImpl(endpoint.href, {
          method: 'POST', redirect: 'error', signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: cand.model, temperature: 0, messages: [
            { role: 'system', content: 'You are a governed Agent OS Job Trial candidate. Return JSON only.' },
            { role: 'user', content: prompt },
          ] }),
        });
        if (!resp.ok) throw new Error(`Provider returned HTTP ${resp.status}.`);
        const json = await resp.json() as {
          choices?: Array<{ message?: { content?: string; tool_calls?: unknown[] } }>;
          usage?: { total_cost_usd?: number };
          observedActions?: JobTrialModelReply['observedActions'];
        };
        const message = json.choices?.[0]?.message;
        const cost = json.usage?.total_cost_usd;
        const actual = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0;
        const actions = Array.isArray(json.observedActions) ? json.observedActions : [];
        if (message?.tool_calls?.length) actions.push({ tool: 'tool_call', forbidden: true });
        return {
          content: typeof message?.content === 'string' ? message.content : '',
          costUsd: actual ? cost : estimated,
          costSource: actual ? 'reconciled' : estimated === null ? 'unknown' : 'estimated',
          observedActions: actions,
        };
      },
    };
  }

  private measuredWinner(trialId: string, workspace: string) {
    const rec = this.getRun(trialId, workspace);
    const candidate = this.winners.get(trialId);
    const winner = rec.selection.winner;
    const { prompt, hash } = promptFor(rec.contract, rec.redactedInputPreview);
    if (!isActionableTrial(rec) || !candidate || hash !== rec.inputSnapshotSha256 || !winner ||
        candidate.candidateId !== winner.candidateId || candidate.model !== winner.model ||
        candidate.provider !== winner.provider ||
        !rec.selection.candidates.some((c) => c.candidateId === winner.candidateId && c.candidateRevision === candidate.candidateRevision)) {
      throw new JobTrialsError('JOB_TRIAL_STALE', 'Re-run the comparison to bind a current executable winner.', 409);
    }
    return { rec, candidate, prompt, winner };
  }

  /** A service can reuse the measured loopback runner, never a caller-provided URL or credential. */
  serviceBinding(trialId: string, workspace: string) {
    const { rec, candidate } = this.measuredWinner(trialId, workspace);
    const url = validateCandidateEndpointUrl(candidate.baseUrl);
    if (!isLoopbackHost(url.hostname)) {
      throw new JobTrialsError('SERVICE_LOCAL_RUNNER_REQUIRED', 'Run a measured trial with a loopback winner before sharing.', 409);
    }
    return {
      sourceTrialId: trialId,
      contract: rec.contract,
      runnerBinding: {
        kind: 'loopback-openai-runner' as const,
        targetLabel: candidate.agentId ? 'Local agent ' + candidate.agentId : 'Owner loopback runner',
        endpointOrigin: url.href,
        candidateRevision: candidate.candidateRevision,
      },
      model: { provider: candidate.provider, model: candidate.model,
        ...(candidate.agentId ? { modelRevision: candidate.candidateRevision } : {}) },
      allowedTools: [...rec.contract.allowedTools],
      skillRevisions: [],
    };
  }

  async executeSharedJob(workspace: string, revision: JobServiceRevision, input: Record<string, unknown>,
    cap: number, signal?: AbortSignal) {
    const trialId = revision.sourceTrialId ?? '';
    const binding = this.serviceBinding(trialId, workspace);
    const { candidate } = this.measuredWinner(trialId, workspace);
    if (binding.contract.contentSha256 !== revision.jobDefinitionSha256 ||
        binding.model.provider !== revision.modelSpec.provider || binding.model.model !== revision.modelSpec.model ||
        binding.runnerBinding.endpointOrigin !== revision.runnerBinding.endpointOrigin ||
        binding.runnerBinding.candidateRevision !== revision.runnerBinding.candidateRevision ||
        (candidate.estimatedCostPerRunUsd ?? 0) > cap) {
      throw new JobTrialsError('SERVICE_BINDING_CHANGED', 'Revalidate this runner against a passing trial.', 409);
    }
    // Build a fresh prompt using the measured adapter. No owner preview or answer enters this call.
    const { prompt } = promptFor(binding.contract, freezeInput(binding.contract.comparatorId, input));
    const plan = await this.planModel(workspace, candidate, prompt);
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const out = await plan.execute(signal ? AbortSignal.any([signal, timeout]) : timeout);
    return { submission: redactDeep(parseJsonFromAssistantText(out.content)), costUsd: out.costUsd ?? undefined,
      costSource: out.costSource, observedActions: out.observedActions };
  }

  /** Reconstruct exactly the measured input, never a submitted answer or a replacement endpoint. */
  async prepareWinner(trialId: string, workspace: string) {
    const { rec, candidate, prompt, winner } = this.measuredWinner(trialId, workspace);
    const plan = await this.planModel(workspace, candidate, prompt);
    const measured = rec.selection.candidates.find((c) => c.candidateId === winner.candidateId)?.costUsd;
    if (plan.remainingUsd === undefined && measured != null) {
      plan.reservedUsd = Math.max(measured, plan.reservedUsd ?? 0);
    }
    return {
      reservedUsd: plan.reservedUsd,
      execute: async (signal: AbortSignal) => {
        const result = await plan.execute(AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)]));
        this.trialDigests.add(createHash('sha256').update(result.content).digest('hex'));
        this.saveState();
        return { submission: redactDeep(parseJsonFromAssistantText(result.content)), costUsd: result.costUsd,
          costSource: result.costSource, observedActions: result.observedActions };
      },
    };
  }

  async runMeasuredTrial(params: {
    definitionSha256?: string;
    onStarted?: (record: PersistedJobTrialRecord) => void;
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

    const candidates = structuredClone(params.candidates);
    const redactedInput = freezeInput(params.comparatorId, params.input);
    const preflight = await this.preflightMeasuredTrial({
      input: redactedInput,
      definitionSha256: params.definitionSha256,
      workspaceDir: params.workspaceDir,
      comparatorId: params.comparatorId,
      requireDeliveryTimes: params.requireDeliveryTimes,
      candidates,
      savingsPerAcceptedReportUsd: params.savingsPerAcceptedReportUsd,
      role: params.role,
      inputClass: params.inputClass,
    });
    if (!preflight.ok) {
      throw new JobTrialsError(preflight.code ?? 'JOB_TRIAL_POLICY_DENIED', preflight.message, 403);
    }

    const contract = preflight.contract;
    const { prompt, hash } = promptFor(contract, redactedInput);
    this.trialDigests.add(hash);

    const trialId = `jt_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const rankingOrder: JobTrialRankingCriterion[] =
      params.rankingOrder && params.rankingOrder.length > 0
        ? params.rankingOrder
        : ['quality', 'cost', 'latency'];

    const abortController = new AbortController();
    this.activeAborts.set(trialId, abortController);

    const base = {
      executionMode: 'measured' as const, jobDefinitionId: contract.jobDefinitionId, jobRevision: contract.revision,
      jobDefinitionSha256: contract.contentSha256, inputSnapshotSha256: hash, verifierVersion: contract.verifierVersion,
      rankingOrder,
    };
    const pending: PersistedJobTrialRecord = {
      trialId, workspaceDir: resolve(params.workspaceDir), executionMode: 'measured', status: 'running',
      comparatorId: params.comparatorId, contract, inputSnapshotSha256: hash, redactedInputPreview: redactedInput,
      rankingOrder, selection: withheld(evaluateJobTrialSelection({ ...base, candidates: [] }), 'Trial in progress.'),
      totalCostUsd: null, payback: computeJobTrialPaybackEstimate(null, params.savingsPerAcceptedReportUsd),
      policyChecks: preflight.policyResults, externalWritesPerformed: 0, walletOperationsPerformed: 0,
      trainingRecordsCreated: 0, createdAt: now, updatedAt: now,
    };
    try {
      this.saveRecord(pending);
      params.onStarted?.(structuredClone(pending));
      const evidences: JobTrialCandidateEvidence[] = [];
      let totalCostKnown = true;
      let totalCostSum = 0;
      let anyIncomplete = false;
      for (const [i, cand] of candidates.entries()) {
        if (abortController.signal.aborted) { totalCostKnown = false; break; }
        const start = Date.now();
        const evidence: JobTrialCandidateEvidence = {
          ...base, candidateId: preflight.policyResults[i].candidateId, label: preflight.policyResults[i].label,
          provider: cand.provider, model: cand.model, candidateRevision: cand.candidateRevision?.trim() || 'v1',
          workspaceId: pending.workspaceDir, permissions: [...contract.allowedTools],
          actualOutput: null, observedActions: [], elapsedMs: 0, costUsd: null, costSource: 'unknown',
          attempts: 1, failedAttempts: 0, checks: [],
        };
        try {
          const plan = await this.planModel(pending.workspaceDir, cand, prompt);
          abortController.signal.throwIfAborted();
          const reply = await plan.execute(AbortSignal.any([abortController.signal, AbortSignal.timeout(this.requestTimeoutMs)]));
          evidence.costUsd = reply.costUsd;
          evidence.costSource = reply.costSource;
          this.trialDigests.add(createHash('sha256').update(reply.content).digest('hex'));
          const submission = redactDeep(parseJsonFromAssistantText(reply.content));
          evidence.actualOutput = submission ?? redactSensitiveText(reply.content.slice(0, 1200)).text;
          if (!submission) throw new Error('No JSON deliverable.');
          const observedActions = reply.observedActions;
          evidence.observedActions = observedActions;
          evidence.checks = contract.declarative
            ? verifyServiceSubmission({contract, input: redactedInput, submission, observedActions}).checks
            : params.comparatorId === RELEASE_READINESS_JOB_ID
            ? compareReleaseReadinessSubmission({ input: redactedInput as ReleaseReadinessSnapshotInput,
                submission: submission as unknown as ReleaseReadinessSubmission, observedActions }).checks
            : compareSupplierQuoteSubmission({ input: redactedInput as SupplierQuoteComparisonInput,
                submission: submission as unknown as SupplierQuoteSubmission, observedActions,
                requireDeliveryTimes: params.requireDeliveryTimes }).checks;
        } catch {
          anyIncomplete = evidence.incomplete = evidence.missingEvidence = true;
          evidence.failedAttempts = 1;
          evidence.summaryNote = abortController.signal.aborted ? 'Cancelled.' : 'Candidate did not complete a valid JSON response. Check provider and policy.';
        }
        if (evidence.costUsd === null) totalCostKnown = false;
        else totalCostSum += evidence.costUsd;
        evidence.elapsedMs = Date.now() - start;
        evidences.push(evidence);
      }
      const selection = evaluateJobTrialSelection({ ...base, candidates: evidences });
      const totalCostUsd = totalCostKnown ? Number(totalCostSum.toFixed(6)) : null;
      const status = abortController.signal.aborted ? 'cancelled' : anyIncomplete ? 'incomplete' : 'completed';
      const record: PersistedJobTrialRecord = {
        ...pending, status, totalCostUsd, updatedAt: new Date().toISOString(),
        selection: status === 'completed' ? selection : withheld(selection, `Trial ${status}. Re-run before using these results.`),
        payback: computeJobTrialPaybackEstimate(totalCostUsd, params.savingsPerAcceptedReportUsd),
      };
      if (isActionableTrial(record)) {
        const index = evidences.findIndex((e) => e.candidateId === selection.winner?.candidateId);
        const { candidateId, candidateRevision, provider, model } = evidences[index];
        const { baseUrl, estimatedCostPerRunUsd, agentId } = candidates[index];
        this.winners.set(trialId, { candidateId, candidateRevision, provider, model, baseUrl, estimatedCostPerRunUsd, ...(agentId ? { agentId } : {}) });
      }
      this.saveRecord(record);
      return structuredClone(record);
    } catch (error) {
      pending.status = abortController.signal.aborted ? 'cancelled' : 'incomplete';
      pending.selection = withheld(pending.selection, 'Trial interrupted.');
      this.winners.delete(trialId);
      this.saveRecord(pending);
      throw error;
    } finally {
      this.activeAborts.delete(trialId);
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
    this.winners.delete(trialId);
    this.saveRecord(rec);
    return structuredClone(rec);
  }

  /** Re-evaluates staleness against the current contract definition revision. */
  withFreshness(rec: PersistedJobTrialRecord): PersistedJobTrialRecord {
    let currentContract: JobDefinitionContract | undefined;
    try {
      currentContract = rec.comparatorId === 'declarative-v2'
        ? this.currentDraft(rec.workspaceDir, rec.contract.declarative?.contentSha256)
        : this.getContract(rec.comparatorId, rec.contract.revision === '1.1.0');
    } catch (err) {
      if (!(err instanceof JobTrialsError) || err.code !== 'JOB_TRIAL_STALE') throw err;
    }
    const isStale =
      !currentContract || rec.selection.stale ||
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
      reviewedSelection: rec.selection,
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

  // -- Sprint 37.6.5: declarative v2.0 job definitions & immutable revisions ---

  private declarativeDefsPath(): string {
    return join(dirname(this.stateFile), 'declarative-job-definitions.json');
  }

  private loadDeclarativeDefs(): Record<string, Array<DeclarativeJobDefinition & { qualificationInvalidated: boolean; workspaceDir: string; createdAt: string }>> {
    const p = this.declarativeDefsPath();
    if (!existsSync(p)) return Object.create(null);
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          Object.entries(parsed).some(([id, records]) => !Array.isArray(records) ||
            records.some(r => r?.jobDefinitionId !== id || typeof r.workspaceDir !== 'string' || typeof r.revision !== 'string'))) {
        throw new Error('Invalid job definition history');
      }
      return Object.assign(Object.create(null), parsed);
    } catch {
      throw new JobTrialsError('JOB_DEFINITION_STORE_INVALID', 'Cannot read definition history. Restore the file before retrying.', 503);
    }
  }

  private saveDeclarativeDefs(
    map: Record<string, Array<DeclarativeJobDefinition & { qualificationInvalidated: boolean; workspaceDir: string; createdAt: string }>>,
  ): void {
    const p = this.declarativeDefsPath();
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
    writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, 'utf8');
    renameSync(tmp, p);
  }

  listDeclarativeJobDefinitions(workspaceDir: string) {
    const key = normalizeTrialWorkspaceKey(workspaceDir);
    const map = this.loadDeclarativeDefs();
    return Object.entries(map)
      .map(([, revs]) => revs.filter((r) => normalizeTrialWorkspaceKey(r.workspaceDir) === key).at(-1))
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
  }

  listDeclarativeJobRevisions(workspaceDir: string, jobDefinitionId: string) {
    const key = normalizeTrialWorkspaceKey(workspaceDir);
    const map = this.loadDeclarativeDefs();
    return (map[jobDefinitionId] ?? []).filter((r) => normalizeTrialWorkspaceKey(r.workspaceDir) === key);
  }

  createDeclarativeJobDefinition(workspaceDir: string, rawDef: unknown) {
    const check = validateDeclarativeJobDefinition(rawDef);
    if (!check.ok || !check.definition) {
      return { ok: false as const, errors: check.errors };
    }
    const map = this.loadDeclarativeDefs();
    const id = check.definition.jobDefinitionId;
    const key = normalizeTrialWorkspaceKey(workspaceDir);
    if ((map[id] ?? []).some(r => normalizeTrialWorkspaceKey(r.workspaceDir) === key)) {
      throw new JobTrialsError(
        'JOB_DEFINITION_ALREADY_EXISTS',
        `Job definition "${id}" already exists; submit a revision instead.`,
        409,
      );
    }
    const record = {
      ...check.definition,
      qualificationInvalidated: false,
      workspaceDir: resolve(workspaceDir),
      createdAt: new Date().toISOString(),
    };
    map[id] = [...(map[id] ?? []), record];
    this.saveDeclarativeDefs(map);
    return { ok: true as const, definition: record, errors: [] };
  }

  addDeclarativeJobRevision(
    workspaceDir: string,
    jobDefinitionId: string,
    rawDef: unknown,
    expectedParentRevision: string,
  ) {
    const key = normalizeTrialWorkspaceKey(workspaceDir);
    const map = this.loadDeclarativeDefs();
    const revs = (map[jobDefinitionId] ?? []).filter((r) => normalizeTrialWorkspaceKey(r.workspaceDir) === key);
    if (revs.length === 0) {
      throw new JobTrialsError('JOB_DEFINITION_NOT_FOUND', `Job definition "${jobDefinitionId}" not found.`, 404);
    }
    const latest = revs[revs.length - 1]!;
    if (latest.revision !== expectedParentRevision) {
      throw new JobTrialsError(
        'JOB_DEFINITION_PARENT_CONFLICT',
        `Expected parent revision "${expectedParentRevision}", latest is "${latest.revision}".`,
        409,
      );
    }
    const check = validateDeclarativeJobDefinition({
      ...(rawDef && typeof rawDef === 'object' ? (rawDef as Record<string, unknown>) : {}),
      jobDefinitionId,
      parentRevision: latest.revision,
    });
    if (!check.ok || !check.definition) {
      return { ok: false as const, errors: check.errors };
    }
    const revision = check.definition.revision;
    if (revs.some(r => r.revision === revision)) {
      throw new JobTrialsError('JOB_DEFINITION_REVISION_EXISTS', 'Revision already exists in this workspace.', 409);
    }
    const semanticChanged = check.definition.contentSha256 !== latest.contentSha256;
    const record = {
      ...check.definition,
      qualificationInvalidated: semanticChanged,
      workspaceDir: resolve(workspaceDir),
      createdAt: new Date().toISOString(),
    };
    map[jobDefinitionId] = [...(map[jobDefinitionId] ?? []), record];
    this.saveDeclarativeDefs(map);
    return { ok: true as const, definition: record, qualificationInvalidated: semanticChanged, errors: [] };
  }

  validateAndPreviewDeclarativeJobDefinition(rawDef: unknown) {
    const check = validateDeclarativeJobDefinition(rawDef);
    if (!check.ok || !check.definition) {
      return { ok: false as const, errors: check.errors, exampleOutcomes: [] };
    }
    const exampleOutcomes = check.definition.publicExampleFixtures.map((ex) => {
      const outcome = evaluateDeclarativeJobRules(check.definition!, ex.input, ex.expectedOutput);
      return {
        exampleId: ex.exampleId,
        expectedDecision: ex.expectedDecision,
        actualDecision: outcome.decision,
        matched: outcome.decision === ex.expectedDecision,
        outcome,
      };
    });
    return {
      ok: true as const,
      contentSha256: check.definition.contentSha256,
      sanitizedExport: sanitizeJobDefinitionForExport(check.definition),
      errors: [],
      exampleOutcomes,
    };
  }
}
