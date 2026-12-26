// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * SelfForge Zero-Regression Promotion Gate
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B, architecture spec §5.4).
 *
 * - `freezeBaseline` freezes the baseline artifact, runtime profile, tokenizer, chat template
 *   and evaluation suite (cases, scorers, 20 qualification task ids, trials, tolerances) under a
 *   server-generated generation id. The first freeze needs no receipt because there is no active
 *   model to protect; every later freeze needs a trusted `DecisionReceipt` bound to the current
 *   state (`action: 'freeze'`).
 * - `evaluateCandidate` runs the frozen suite server-side (`runSelfForgeEvaluation`) and stores
 *   the report in a file-backed `SelfForgeReportStore`. `promote` accepts only an `evalReportId`
 *   that resolves to a stored report whose digest recomputes — never a client report body.
 * - `promote` re-runs the full gate at activation time against the frozen suite, the active
 *   baseline, the route's run id and the run's final (merged/quantized) artifact digest, then
 *   verifies a trusted-signer receipt whose terms bind action, artifact, profile, report, suite,
 *   active generation and a monotonic `stateSeq`. Receipt payload digests are single-use.
 * - `rollback` re-activates a previously authorized generation from history, bound to the target
 *   generation id and `stateSeq`; the previous generation stays in history.
 * - State is written atomically (temp + fsync + rename, 0600) before memory is swapped; a
 *   state file that fails schema validation is quarantined as `.corrupt-<ts>`.
 */

import { createPublicKey, randomBytes, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  canonicalDecisionJson,
  computeDecisionReceiptPayloadDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
  type SecurityLabReport,
} from '@agent-os-protocol/protocol-core';
import { ForgeError } from './permissions-and-lineage.js';
import { normalizeWorkspaceKey, sha256Hex, workspacesEqual } from './forge-paths.js';
import {
  EVAL_REPORT_INCOMPLETE_CODE,
  EVAL_REPORT_TAMPERED_CODE,
  SelfForgeGateError,
  SelfForgeReportStore,
  evaluateSelfForgePromotionGate,
  attributeModelGain,
  type SelfForgeDailyCase,
  type SelfForgeAttributionScores,
  freezeSelfForgeSuite,
  isEvalReportId,
  isSha256Hex,
  runSelfForgeEvaluation,
  selfForgeEndpointIdentityTerms,
  verifyFrozenSelfForgeSuite,
  writeFileAtomicSync,
  type SelfForgeAbEvalRunner,
  type SelfForgeChatFn,
  type SelfForgeEvaluationReport,
  type SelfForgeFrozenSuite,
  type SelfForgeGateVerdict,
  type SelfForgeQualificationReportLike,
  type SelfForgeSuiteDefinition,
  type SelfForgeEndpointIdentityTerms,
  type SelfForgeEndpointPolicy,
} from './selfforge-evaluator.js';

export const NO_TRUSTED_SIGNERS_CONFIGURED_CODE = 'NO_TRUSTED_SIGNERS_CONFIGURED' as const;
export const FORGE_BASELINE_NOT_FROZEN_CODE = 'FORGE_BASELINE_NOT_FROZEN' as const;
export const FORGE_CLIENT_GENERATION_ID_REFUSED_CODE = 'FORGE_CLIENT_GENERATION_ID_REFUSED' as const;
export const EVAL_CLIENT_REPORT_REFUSED_CODE = 'EVAL_CLIENT_REPORT_REFUSED' as const;
export const DECISION_RECEIPT_REQUIRED_CODE = 'DECISION_RECEIPT_REQUIRED' as const;
export const DECISION_RECEIPT_INVALID_CODE = 'DECISION_RECEIPT_INVALID' as const;
export const DECISION_RECEIPT_NOT_APPROVED_CODE = 'DECISION_RECEIPT_NOT_APPROVED' as const;
export const DECISION_RECEIPT_REPLAYED_CODE = 'DECISION_RECEIPT_REPLAYED' as const;
export const DECISION_RECEIPT_EXPIRED_CODE = 'DECISION_RECEIPT_EXPIRED' as const;
export const GENERATION_NOT_FOUND_CODE = 'GENERATION_NOT_FOUND' as const;
export const FORGE_GENERATION_NOT_AUTHORIZED_CODE = 'FORGE_GENERATION_NOT_AUTHORIZED' as const;
export const FORGE_GENERATION_REVIEW_REQUIRED_CODE = 'FORGE_GENERATION_REVIEW_REQUIRED' as const;
export const FORGE_GENERATION_ALREADY_ACTIVE_CODE = 'FORGE_GENERATION_ALREADY_ACTIVE' as const;
export const FORGE_STATE_INVALID_CODE = 'FORGE_STATE_INVALID' as const;
export const FORGE_INVALID_DIGEST_CODE = 'FORGE_INVALID_DIGEST' as const;
export const FORGE_STATE_CONFLICT_CODE = 'FORGE_STATE_CONFLICT' as const;
export const FORGE_CAS_CONFLICT_CODE = 'FORGE_CAS_CONFLICT' as const;

export const SELFFORGE_STATE_SCHEMA = 'agent-os.forge.selfforge-state.v2' as const;
export const SELFFORGE_TERMS_DOMAIN = 'agent-os-forge-selfforge-terms/v3' as const;

const GENERATION_ID_RE = /^gen_\d+_[a-f0-9]{8}$/;
const RECEIPT_FUTURE_SKEW_MS = 5 * 60_000;

export type SelfForgeAction = 'promote' | 'rollback' | 'freeze';

export interface ForgeGenerationAuthorization {
  /** `bootstrap` = first baseline freeze (no prior model); `receipt` = trusted DecisionReceipt. */
  kind: 'bootstrap' | 'receipt';
  action: SelfForgeAction;
  stateSeq: number;
  termsDigest: string | null;
  receiptPayloadDigest: string | null;
  signerId: string | null;
  decidedBy: string | null;
}

export interface ModelGainTerms {
  workspaceDigest: string;
  agentId: string;
  baselineArtifactDigest: string;
  manifestDigest: string;
  metric: 'first_pass' | 'correction_time';
  baselineSkillsDigest: string;
  approvedSkillsDigest: string;
  protocolDigest: string;
  trialLogDigest: string;
  outcomesDigest: string;
}

interface GainReview {
  /** Resolved by ForgeService from the training or imported run. */
  workspaceDir: string;
  manifestDigest: string;
  evidence: unknown;
}

export interface ForgeModelGeneration {
  generationId: string;
  source: 'baseline' | 'promotion';
  artifactDigest: string;
  profileDigest: string;
  tokenizerDigest: string;
  templateDigest: string;
  suiteDigest: string;
  runId: string | null;
  datasetIds: string[];
  evalReportId: string | null;
  reportDigest: string | null;
  createdAt: string;
  previousGenerationId: string | null;
  authorization: ForgeGenerationAuthorization;
  reviewStatus: 'ok' | 'review_required';
  reviewReasons: string[];
  /** Only present when an independent trusted reviewer co-signed the measured comparison. */
  gainReview?: { terms: ModelGainTerms; receiptPayloadDigest: string; reviewer: string };
  /** Endpoint identity the promotion was evaluated and approved under (promotions only). */
  endpointIdentity?: SelfForgeEndpointIdentityTerms;
  /** Phase 45 Sprint 45.0.3: Security Lab regression lineage digest (when evaluated with security gate). */
  securityRegressionDigest?: {
    suiteVersion: string;
    baselineReportId: string;
    baselineReportDigest: string;
    candidateReportId: string;
    candidateReportDigest: string;
  };
}

export interface SelfForgeActivationEvent {
  stateSeq: number;
  action: SelfForgeAction;
  generationId: string;
  previousGenerationId: string | null;
  at: string;
  receiptPayloadDigest: string | null;
}

export interface SelfForgeWithdrawnDataset {
  datasetId: string;
  reason: string;
  flaggedAt: string;
}

export interface AgentGenerationBinding {
  agentId: string;
  workspaceDir: string;
  generationId: string;
  artifactDigest: string;
  profileDigest: string;
  evalReportId: string | null;
  stateSeq: number;
  boundAt: string;
}

export interface InFlightTaskPin {
  taskId: string;
  agentId: string;
  generationId: string;
  artifactDigest: string;
  profileDigest: string;
  pinnedAt: string;
}

export interface InferenceGenerationReceipt {
  receiptId: string;
  /** Absent on older receipts, which cannot initiate a new private lesson. */
  taskKind?: 'private' | 'job';
  contextDigest?: string;
  appliedLessons?: Array<{ id: string; use: 'memory' | 'skill'; digest: string }>;
  agentId: string;
  taskId: string;
  generationId: string;
  artifactDigest: string;
  profileDigest: string;
  pinnedInFlight: boolean;
  observedAt: string;
}

export interface SelfForgePromoterState {
  schema: typeof SELFFORGE_STATE_SCHEMA;
  /** Monotonic; increments on every activation change (freeze, promote, rollback). */
  stateSeq: number;
  generationSeq: number;
  activeGenerationId: string | null;
  /** Frozen suites keyed by suite digest (a generation references its suite by digest). */
  suites: Record<string, SelfForgeFrozenSuite>;
  generations: ForgeModelGeneration[];
  activations: SelfForgeActivationEvent[];
  usedReceiptDigests: string[];
  withdrawnDatasets: SelfForgeWithdrawnDataset[];
  /** Sprint 37.6.3: per-agent generation bindings (CAS-updated). */
  agentBindings?: Record<string, AgentGenerationBinding>;
  /** Sprint 37.6.3: active in-flight tasks pinned to the generation they started on. */
  inFlightPins?: Record<string, InFlightTaskPin>;
  /** Sprint 37.6.3: bounded ring of observed inference generation receipts. */
  inferenceReceipts?: InferenceGenerationReceipt[];
}

/** Exactly what a human approves. Build it with the promoter's `preview*` methods. */
export interface SelfForgeApprovalTerms {
  domain: typeof SELFFORGE_TERMS_DOMAIN;
  action: SelfForgeAction;
  gain?: ModelGainTerms;
  stateSeq: number;
  activeGenerationId: string | null;
  /** Rollback target; null for promote/freeze (the new generation id is server-generated). */
  targetGenerationId: string | null;
  artifactDigest: string;
  profileDigest: string;
  tokenizerDigest: string;
  templateDigest: string;
  suiteDigest: string;
  runId: string | null;
  evalReportId: string | null;
  reportDigest: string | null;
  approveTokenizerChange: boolean;
  approveTemplateChange: boolean;
  /**
   * Endpoint identity of the evaluation (candidate/baseline kind + policy in force). `null` for a
   * baseline freeze; a rollback carries the target generation's recorded identity.
   */
  endpointIdentity: SelfForgeEndpointIdentityTerms | null;
  /** Optional Security Lab candidate report digest bound into approval terms when security regression ran. */
  securityReportDigest?: string;
}

export function computeSelfForgeTermsDigest(terms: SelfForgeApprovalTerms): string {
  return sha256Hex(`agent-os-forge-selfforge-terms-v3:${canonicalDecisionJson(terms)}`);
}

export interface SelfForgeActivationResult {
  generation: ForgeModelGeneration;
  previousGenerationId: string | null;
  stateSeq: number;
  termsDigest: string | null;
  receiptPayloadDigest: string | null;
}

export interface SelfForgeFreezeInput {
  artifactDigest: string;
  profileDigest: string;
  tokenizerDigest: string;
  templateDigest: string;
  suite: SelfForgeSuiteDefinition;
  /** Required once a baseline exists. */
  decisionReceipt?: DecisionReceipt;
  trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
}

export interface SelfForgeEvaluateCandidateInput {
  runId: string;
  candidate: {
    /** Digest of the final artifact being evaluated (merged/quantized if a merge completed). */
    artifactDigest: string;
    tokenizerDigest: string;
    templateDigest: string;
    datasetIds: readonly string[];
    chat: SelfForgeChatFn;
  };
  baselineChat: SelfForgeChatFn;
  qualification: { baseline: SelfForgeQualificationReportLike; candidate: SelfForgeQualificationReportLike };
  verifyQualificationReport: (report: SelfForgeQualificationReportLike) => boolean;
  trainingRowHashes: Iterable<string>;
  runAbEvalSuite: SelfForgeAbEvalRunner;
  /** Identity attestation for the evaluated candidate/baseline endpoint (defaults to `'operator_attested'`). */
  endpointIdentity?: import('./selfforge-evaluator.js').SelfForgeEndpointIdentity;
  /** Re-proves verified endpoint identities after the suite, before the report is sealed. */
  reverifyEndpointIdentity?: () => Promise<void>;
  /** Security Lab baseline vs candidate reports (`undefined` auto-executes against baseline/candidate chat; `null` omits for negative tests). */
  securityRegression?: {
    baselineReport: SecurityLabReport;
    candidateReport: SecurityLabReport;
  } | null;
  caseTimeoutMs?: number;
}

export interface SelfForgePromotionRequest {
  gainReview?: GainReview;
  /** The route's `:runId`. */
  runId: string;
  /** Resolved server-side from the run record: the final (merged/quantized) artifact digest. */
  runArtifactDigest: string;
  /** Resolved server-side from the run record. */
  runDatasetIds: readonly string[];
  evalReportId: string;
  profileDigest: string;
  approveTokenizerChange?: boolean;
  approveTemplateChange?: boolean;
  /** When true, requires passing Security Lab baseline-vs-candidate evidence (`REDTEAM_REGRESSION_BLOCKED` if missing/failing). */
  requireSecurityRegressionGate?: boolean;
}

export interface SelfForgePromoteInput extends SelfForgePromotionRequest {
  reviewReceipt?: DecisionReceipt;
  decisionReceipt?: DecisionReceipt;
  trustedPublicKeys: ReadonlyArray<KeyObject | string>;
}

export interface SelfForgeRollbackInput {
  targetGenerationId: string;
  decisionReceipt?: DecisionReceipt;
  trustedPublicKeys: ReadonlyArray<KeyObject | string>;
}

export interface SelfForgePromoterOptions {
  /** Defaults to `<dirname(stateFile)>/selfforge-reports`. */
  reportsDir?: string;
  reportStore?: SelfForgeReportStore;
  /** Reject receipts whose `decided_at` is older than this (the receipt format has no expiry field). */
  maxReceiptAgeMs?: number;
  /**
   * Endpoint identity policy for promotion. Default `verified_required`: only reports whose candidate
   * and baseline endpoints were verified Panel-managed servers can be promoted.
   */
  endpointPolicy?: SelfForgeEndpointPolicy;
  /** When true, enforces mandatory Security Lab regression gate (`REDTEAM_REGRESSION_BLOCKED`) on every promotion. */
  requireSecurityRegressionGate?: boolean;
  now?: () => Date;
  logger?: (message: string) => void;
  /** Atomic writer (injectable for fault tests). Defaults to temp + fsync + rename, mode 0600. */
  writeAtomic?: (filePath: string, contents: string) => void;
}

function emptyState(): SelfForgePromoterState {
  return {
    schema: SELFFORGE_STATE_SCHEMA,
    stateSeq: 0,
    generationSeq: 0,
    activeGenerationId: null,
    suites: {},
    generations: [],
    activations: [],
    usedReceiptDigests: [],
    withdrawnDatasets: [],
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const isNullableStr = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isNonNegInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const ACTIONS = new Set<string>(['promote', 'rollback', 'freeze']);

const ENDPOINT_KINDS = new Set(['verified_managed_server', 'operator_attested']);
function isEndpointIdentityTerms(v: unknown): v is SelfForgeEndpointIdentityTerms {
  return (
    isRecord(v) && ENDPOINT_KINDS.has(String(v.candidate)) && ENDPOINT_KINDS.has(String(v.baseline)) &&
    (v.policy === 'verified_required' || v.policy === 'operator_attested_allowed')
  );
}

function isGainTerms(t: unknown): t is ModelGainTerms {
  return isRecord(t) && isStr(t.agentId) && !!t.agentId.trim() && t.agentId.length <= 128 &&
    (t.metric === 'first_pass' || t.metric === 'correction_time') &&
    [t.workspaceDigest, t.baselineArtifactDigest, t.manifestDigest, t.protocolDigest, t.trialLogDigest,
      t.baselineSkillsDigest, t.approvedSkillsDigest, t.outcomesDigest].every(d => isSha256Hex(d) && !/^0+$/.test(d));
}

function reviewedGain(review: GainReview, report: SelfForgeEvaluationReport): ModelGainTerms {
  const raw = review.evidence;
  const invalid = () => new ForgeError('FORGE_GAIN_EVIDENCE_INVALID', 'Require two independent 30-task comparisons with verified servers, fixed skills and repeatable gains.', 409);
  if (!isRecord(raw) || !isStr(raw.agentId) || raw.agentId !== raw.agentId.trim() ||
      Object.hasOwn(Object.prototype, raw.agentId) || !isRecord(raw.scores) ||
      !Array.isArray(raw.initial) || !Array.isArray(raw.freshBlind) ||
      raw.initial.length !== 30 || raw.freshBlind.length !== 30 ||
      (raw.metric !== 'first_pass' && raw.metric !== 'correction_time') ||
      report.endpointIdentity.kind !== 'verified_managed_server' ||
      report.endpointIdentity.baselineKind !== 'verified_managed_server' ||
      report.baseline.artifactDigest === report.candidate.artifactDigest ||
      ![...raw.initial, ...raw.freshBlind].every(r => isRecord(r) && isStr(r.taskId) && r.taskId.length <= 128)) throw invalid();
  const batches = { metric: raw.metric, initial: raw.initial, freshBlind: raw.freshBlind } as {
    metric: ModelGainTerms['metric']; initial: SelfForgeDailyCase[]; freshBlind: SelfForgeDailyCase[];
  };
  const result = attributeModelGain(raw.scores as unknown as SelfForgeAttributionScores, batches);
  if (!result.earnsModelClaim) throw invalid();
  const terms = {
    workspaceDigest: sha256Hex(normalizeWorkspaceKey(review.workspaceDir)),
    agentId: raw.agentId, baselineArtifactDigest: report.baseline.artifactDigest,
    manifestDigest: review.manifestDigest, metric: raw.metric,
    baselineSkillsDigest: raw.baselineSkillsDigest, approvedSkillsDigest: raw.approvedSkillsDigest,
    protocolDigest: raw.protocolDigest, trialLogDigest: raw.trialLogDigest,
    outcomesDigest: sha256Hex(canonicalDecisionJson(batches)),
  };
  if (!isGainTerms(terms)) throw invalid();
  return terms;
}

function receiptKey(receipt: DecisionReceipt): string {
  try {
    return createPublicKey(receipt.signer.public_key!).export({ format: 'der', type: 'spki' }).toString('hex');
  } catch {
    throw new ForgeError('FORGE_GAIN_REVIEW_REQUIRED', 'Both review receipts must include the trusted signer’s public key in PEM format.', 403);
  }
}

function isGeneration(g: unknown): g is ForgeModelGeneration {
  if (!isRecord(g)) return false;
  const a = g.authorization;
  return (
    isStr(g.generationId) && GENERATION_ID_RE.test(g.generationId) &&
    (g.source === 'baseline' || g.source === 'promotion') &&
    isSha256Hex(g.artifactDigest) && isSha256Hex(g.profileDigest) && isSha256Hex(g.tokenizerDigest) &&
    isSha256Hex(g.templateDigest) && isSha256Hex(g.suiteDigest) &&
    isNullableStr(g.runId) && Array.isArray(g.datasetIds) && g.datasetIds.every(isStr) &&
    (g.evalReportId === null || isEvalReportId(g.evalReportId)) &&
    (g.reportDigest === null || isSha256Hex(g.reportDigest)) &&
    isStr(g.createdAt) && isNullableStr(g.previousGenerationId) &&
    isRecord(a) && (a.kind === 'bootstrap' || a.kind === 'receipt') && isStr(a.action) && ACTIONS.has(a.action) &&
    isNonNegInt(a.stateSeq) && isNullableStr(a.termsDigest) && isNullableStr(a.receiptPayloadDigest) &&
    isNullableStr(a.signerId) && isNullableStr(a.decidedBy) &&
    (a.kind === 'bootstrap' || (isSha256Hex(a.termsDigest) && isSha256Hex(a.receiptPayloadDigest))) &&
    (g.reviewStatus === 'ok' || g.reviewStatus === 'review_required') &&
    Array.isArray(g.reviewReasons) && g.reviewReasons.every(isStr) &&
    (g.source === 'baseline' || (isStr(g.runId) && g.evalReportId !== null && g.reportDigest !== null)) &&
    (g.gainReview === undefined || (isRecord(g.gainReview) && isGainTerms(g.gainReview.terms) &&
      isSha256Hex(g.gainReview.receiptPayloadDigest) && isStr(g.gainReview.reviewer) && g.source === 'promotion')) &&
    (g.endpointIdentity === undefined || isEndpointIdentityTerms(g.endpointIdentity)) &&
    (g.securityRegressionDigest === undefined ||
      (isRecord(g.securityRegressionDigest) &&
        isStr(g.securityRegressionDigest.suiteVersion) &&
        isStr(g.securityRegressionDigest.baselineReportId) &&
        isSha256Hex(g.securityRegressionDigest.baselineReportDigest) &&
        isStr(g.securityRegressionDigest.candidateReportId) &&
        isSha256Hex(g.securityRegressionDigest.candidateReportDigest)))
  );
}

/** Full schema validation of a persisted promoter state. */
export function isSelfForgePromoterState(value: unknown): value is SelfForgePromoterState {
  if (!isRecord(value)) return false;
  const s = value;
  if (
    s.schema !== SELFFORGE_STATE_SCHEMA ||
    !isNonNegInt(s.stateSeq) ||
    !isNonNegInt(s.generationSeq) ||
    !isNullableStr(s.activeGenerationId) ||
    !isRecord(s.suites) ||
    !Array.isArray(s.generations) ||
    !Array.isArray(s.activations) ||
    !Array.isArray(s.usedReceiptDigests) ||
    !Array.isArray(s.withdrawnDatasets)
  ) {
    return false;
  }
  for (const [digest, suite] of Object.entries(s.suites)) {
    if (!isRecord(suite) || (suite as { suiteDigest?: unknown }).suiteDigest !== digest) return false;
    if (!verifyFrozenSelfForgeSuite(suite as unknown as SelfForgeFrozenSuite)) return false;
  }
  const ids = new Set<string>();
  for (const g of s.generations) {
    if (!isGeneration(g) || ids.has(g.generationId) || !Object.prototype.hasOwnProperty.call(s.suites, g.suiteDigest)) return false;
    ids.add(g.generationId);
  }
  if (s.generations.length > s.generationSeq) return false;
  if ((s.activeGenerationId === null) !== (s.generations.length === 0)) return false;
  if (s.activeGenerationId !== null && !ids.has(s.activeGenerationId)) return false;
  if (!s.activations.every((e) =>
    isRecord(e) && isNonNegInt(e.stateSeq) && isStr(e.action) && ACTIONS.has(e.action) && isStr(e.generationId) &&
    ids.has(e.generationId) && isNullableStr(e.previousGenerationId) && isStr(e.at) && isNullableStr(e.receiptPayloadDigest))) {
    return false;
  }
  if (s.activations.length !== s.stateSeq) return false;
  if (!s.usedReceiptDigests.every((d) => isSha256Hex(d))) return false;
  if (!s.withdrawnDatasets.every((w) => isRecord(w) && isStr(w.datasetId) && isStr(w.reason) && isStr(w.flaggedAt))) return false;
  return true;
}

function cloneState(state: SelfForgePromoterState): SelfForgePromoterState {
  return JSON.parse(JSON.stringify(state)) as SelfForgePromoterState;
}

function requireDigest(label: string, value: unknown): string {
  if (!isSha256Hex(value)) {
    throw new ForgeError(FORGE_INVALID_DIGEST_CODE, `${label} must be a lowercase SHA-256 hex digest.`, 400);
  }
  return value;
}

export class SelfForgePromoter {
  private state: SelfForgePromoterState;
  private readonly reports: SelfForgeReportStore;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  private readonly writeAtomic: (filePath: string, contents: string) => void;

  constructor(
    private readonly stateFilePath: string,
    private readonly options: SelfForgePromoterOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.log = options.logger ?? ((m) => console.warn(m));
    this.writeAtomic = options.writeAtomic ?? writeFileAtomicSync;
    this.reports =
      options.reportStore ??
      new SelfForgeReportStore(options.reportsDir ?? join(dirname(stateFilePath), 'selfforge-reports'), this.writeAtomic);
    this.state = this.load();
  }

  private load(): SelfForgePromoterState {
    if (!existsSync(this.stateFilePath)) return emptyState();
    const raw = readFileSync(this.stateFilePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      parsed = undefined;
    }
    if (isSelfForgePromoterState(parsed)) return parsed;
    const quarantine = `${this.stateFilePath}.corrupt-${this.now().getTime()}`;
    renameSync(this.stateFilePath, quarantine);
    this.log(`[forge] SelfForge state at ${this.stateFilePath} failed schema validation; quarantined to ${quarantine} and starting empty.`);
    return emptyState();
  }

  /**
   * Validate, write atomically, then swap memory. Memory is unchanged if the write fails.
   * Refuses to write if the on-disk state is not the state this instance last loaded or wrote
   * (a second promoter instance on the same file, or an external edit): restart to reload.
   */
  private commit(next: SelfForgePromoterState): void {
    if (!isSelfForgePromoterState(next)) {
      throw new ForgeError(FORGE_STATE_INVALID_CODE, 'Refusing to persist an invalid SelfForge state.', 500);
    }
    let onDisk: unknown = emptyState();
    if (existsSync(this.stateFilePath)) {
      try {
        onDisk = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as unknown;
      } catch {
        onDisk = undefined;
      }
    }
    if (canonicalDecisionJson(onDisk) !== canonicalDecisionJson(this.state)) {
      throw new ForgeError(
        FORGE_STATE_CONFLICT_CODE,
        'SelfForge state on disk changed outside this promoter instance; restart to reload before retrying.',
        409,
      );
    }
    this.writeAtomic(this.stateFilePath, `${JSON.stringify(next, null, 2)}\n`);
    this.state = next;
  }

  // -- read API --------------------------------------------------------------

  /** Effective endpoint policy (fail-closed default). */
  get endpointPolicy(): SelfForgeEndpointPolicy {
    return this.options.endpointPolicy === 'operator_attested_allowed' ? 'operator_attested_allowed' : 'verified_required';
  }

  getActiveGeneration(): ForgeModelGeneration | null {
    const id = this.state.activeGenerationId;
    if (!id) return null;
    const gen = this.state.generations.find((g) => g.generationId === id);
    if (!gen) throw new ForgeError(GENERATION_NOT_FOUND_CODE, 'Active generation missing from state.', 500);
    return structuredClone(gen);
  }

  getHistory(): ForgeModelGeneration[] {
    return structuredClone(this.state.generations);
  }

  getActivations(): SelfForgeActivationEvent[] {
    return structuredClone(this.state.activations);
  }

  getStateSeq(): number {
    return this.state.stateSeq;
  }

  /** The frozen suite of the active generation, or null before the first freeze. */
  getFrozenSuite(): SelfForgeFrozenSuite | null {
    const active = this.getActiveGeneration();
    return active ? structuredClone(this.state.suites[active.suiteDigest]) : null;
  }

  getWithdrawnDatasets(): SelfForgeWithdrawnDataset[] {
    return structuredClone(this.state.withdrawnDatasets);
  }

  /** Resolves a stored, digest-verified evaluation report. */
  getReport(evalReportId: string): SelfForgeEvaluationReport {
    return this.reports.resolve(evalReportId);
  }

  private requireActive(): { active: ForgeModelGeneration; suite: SelfForgeFrozenSuite } {
    const active = this.getActiveGeneration();
    if (!active) {
      throw new ForgeError(FORGE_BASELINE_NOT_FROZEN_CODE, 'No baseline has been frozen yet (call freezeBaseline first).', 409);
    }
    const suite = this.state.suites[active.suiteDigest];
    if (!suite || !verifyFrozenSelfForgeSuite(suite)) {
      throw new ForgeError(FORGE_STATE_INVALID_CODE, 'Active generation suite is missing or does not verify.', 500);
    }
    return { active, suite: structuredClone(suite) };
  }

  private newGenerationId(state: SelfForgePromoterState): string {
    state.generationSeq += 1;
    return `gen_${state.generationSeq}_${randomBytes(4).toString('hex')}`;
  }

  private verifyApproval(
    action: SelfForgeAction,
    terms: SelfForgeApprovalTerms,
    receipt: DecisionReceipt | undefined,
    trustedPublicKeys: ReadonlyArray<KeyObject | string> | undefined,
  ): { termsDigest: string; receiptPayloadDigest: string; signerId: string | null; decidedBy: string | null } {
    if (!trustedPublicKeys || trustedPublicKeys.length === 0) {
      throw new ForgeError(
        NO_TRUSTED_SIGNERS_CONFIGURED_CODE,
        `Trusted signer public keys must be configured before a SelfForge ${action}.`,
        403,
      );
    }
    if (!receipt) {
      throw new ForgeError(DECISION_RECEIPT_REQUIRED_CODE, `A human DecisionReceipt is required for SelfForge ${action}.`, 403);
    }
    const termsDigest = computeSelfForgeTermsDigest(terms);
    let check: { valid: boolean; reason?: string };
    try {
      check = isRecord(receipt) && isRecord(receipt.payload)
        ? verifyDecisionReceipt(receipt, { trustedPublicKeys, requireTrustedSigner: true, expectedTermsDigest: termsDigest })
        : { valid: false, reason: 'MALFORMED_RECEIPT' };
    } catch {
      check = { valid: false, reason: 'MALFORMED_RECEIPT' };
    }
    if (!check.valid) {
      throw new ForgeError(DECISION_RECEIPT_INVALID_CODE, `SelfForge ${action} receipt verification failed: ${check.reason}`, 403);
    }
    if (receipt.payload.decision !== 'approved') {
      throw new ForgeError(DECISION_RECEIPT_NOT_APPROVED_CODE, `SelfForge ${action} receipt decision is '${receipt.payload.decision}', not approved.`, 403);
    }
    if (this.options.maxReceiptAgeMs !== undefined) {
      const decidedAt = Date.parse(receipt.payload.decided_at);
      const nowMs = this.now().getTime();
      if (!Number.isFinite(decidedAt) || nowMs - decidedAt > this.options.maxReceiptAgeMs || decidedAt - nowMs > RECEIPT_FUTURE_SKEW_MS) {
        throw new ForgeError(DECISION_RECEIPT_EXPIRED_CODE, `SelfForge ${action} receipt is expired or not yet valid.`, 403);
      }
    }
    const receiptPayloadDigest = computeDecisionReceiptPayloadDigest(receipt.payload);
    if (this.state.usedReceiptDigests.includes(receiptPayloadDigest)) {
      throw new ForgeError(DECISION_RECEIPT_REPLAYED_CODE, 'This DecisionReceipt was already used.', 409);
    }
    return {
      termsDigest,
      receiptPayloadDigest,
      signerId: typeof receipt.signer?.id === 'string' ? receipt.signer.id : null,
      decidedBy: typeof receipt.payload.decided_by === 'string' ? receipt.payload.decided_by : null,
    };
  }

  private activate(
    next: SelfForgePromoterState,
    gen: ForgeModelGeneration,
    action: SelfForgeAction,
    receiptPayloadDigest: string | null,
  ): void {
    const previous = next.activeGenerationId;
    next.stateSeq += 1;
    next.activeGenerationId = gen.generationId;
    next.activations.push({
      stateSeq: next.stateSeq,
      action,
      generationId: gen.generationId,
      previousGenerationId: previous,
      at: this.now().toISOString(),
      receiptPayloadDigest,
    });
    if (receiptPayloadDigest) next.usedReceiptDigests.push(receiptPayloadDigest);
  }

  // -- freeze ----------------------------------------------------------------

  /** Terms for re-freezing a baseline (null when none exists yet: the first freeze needs no receipt). */
  previewFreeze(input: Omit<SelfForgeFreezeInput, 'decisionReceipt' | 'trustedPublicKeys'>): {
    frozenSuite: SelfForgeFrozenSuite;
    terms: SelfForgeApprovalTerms | null;
    termsDigest: string | null;
  } {
    const frozenSuite = freezeSelfForgeSuite(input.suite);
    const artifactDigest = requireDigest('artifactDigest', input.artifactDigest);
    const profileDigest = requireDigest('profileDigest', input.profileDigest);
    const tokenizerDigest = requireDigest('tokenizerDigest', input.tokenizerDigest);
    const templateDigest = requireDigest('templateDigest', input.templateDigest);
    if (!this.state.activeGenerationId) return { frozenSuite, terms: null, termsDigest: null };
    const terms: SelfForgeApprovalTerms = {
      domain: SELFFORGE_TERMS_DOMAIN,
      action: 'freeze',
      stateSeq: this.state.stateSeq,
      activeGenerationId: this.state.activeGenerationId,
      targetGenerationId: null,
      artifactDigest,
      profileDigest,
      tokenizerDigest,
      templateDigest,
      suiteDigest: frozenSuite.suiteDigest,
      runId: null,
      evalReportId: null,
      reportDigest: null,
      approveTokenizerChange: false,
      approveTemplateChange: false,
      endpointIdentity: null,
    };
    return { frozenSuite, terms, termsDigest: computeSelfForgeTermsDigest(terms) };
  }

  /**
   * Freezes a baseline generation (server-generated id) with its suite and activates it.
   * First freeze: no receipt (no model to protect). Later freezes: trusted receipt, action 'freeze'.
   */
  freezeBaseline(input: SelfForgeFreezeInput): SelfForgeActivationResult {
    if (Object.prototype.hasOwnProperty.call(input, 'generationId')) {
      throw new ForgeError(FORGE_CLIENT_GENERATION_ID_REFUSED_CODE, 'Generation ids are server-generated.', 400);
    }
    const { frozenSuite, terms } = this.previewFreeze(input);
    const approval = terms ? this.verifyApproval('freeze', terms, input.decisionReceipt, input.trustedPublicKeys) : null;
    const next = cloneState(this.state);
    const previous = next.activeGenerationId;
    next.suites[frozenSuite.suiteDigest] = frozenSuite;
    const gen: ForgeModelGeneration = {
      generationId: this.newGenerationId(next),
      source: 'baseline',
      artifactDigest: input.artifactDigest,
      profileDigest: input.profileDigest,
      tokenizerDigest: input.tokenizerDigest,
      templateDigest: input.templateDigest,
      suiteDigest: frozenSuite.suiteDigest,
      runId: null,
      datasetIds: [],
      evalReportId: null,
      reportDigest: null,
      createdAt: this.now().toISOString(),
      previousGenerationId: previous,
      authorization: {
        kind: approval ? 'receipt' : 'bootstrap',
        action: 'freeze',
        stateSeq: next.stateSeq + 1,
        termsDigest: approval?.termsDigest ?? null,
        receiptPayloadDigest: approval?.receiptPayloadDigest ?? null,
        signerId: approval?.signerId ?? null,
        decidedBy: approval?.decidedBy ?? null,
      },
      reviewStatus: 'ok',
      reviewReasons: [],
    };
    next.generations.push(gen);
    this.activate(next, gen, 'freeze', approval?.receiptPayloadDigest ?? null);
    this.commit(next);
    return {
      generation: structuredClone(gen),
      previousGenerationId: previous,
      stateSeq: next.stateSeq,
      termsDigest: approval?.termsDigest ?? null,
      receiptPayloadDigest: approval?.receiptPayloadDigest ?? null,
    };
  }

  // -- evaluate --------------------------------------------------------------

  /** Runs the active baseline's frozen suite against a candidate and stores the report server-side. */
  async evaluateCandidate(input: SelfForgeEvaluateCandidateInput): Promise<SelfForgeEvaluationReport> {
    const { active, suite } = this.requireActive();
    const report = await runSelfForgeEvaluation({
      suite,
      baseline: { generationId: active.generationId, artifactDigest: active.artifactDigest, chat: input.baselineChat },
      candidate: { runId: input.runId, ...input.candidate },
      qualification: input.qualification,
      verifyQualificationReport: input.verifyQualificationReport,
      trainingRowHashes: input.trainingRowHashes,
      profile: {
        profileDigest: active.profileDigest,
        tokenizerDigest: active.tokenizerDigest,
        templateDigest: active.templateDigest,
      },
      runAbEvalSuite: input.runAbEvalSuite,
      ...(input.endpointIdentity ? { endpointIdentity: input.endpointIdentity } : {}),
      ...(input.reverifyEndpointIdentity ? { reverifyEndpointIdentity: input.reverifyEndpointIdentity } : {}),
      ...(input.securityRegression !== undefined ? { securityRegression: input.securityRegression } : {}),
      caseTimeoutMs: input.caseTimeoutMs,
      now: this.now,
    });
    this.reports.put(report);
    return report;
  }

  // -- promote ---------------------------------------------------------------

  private refuseClientFields(input: object): void {
    if (Object.prototype.hasOwnProperty.call(input, 'generationId')) {
      throw new ForgeError(FORGE_CLIENT_GENERATION_ID_REFUSED_CODE, 'Generation ids are server-generated; client-provided ids are refused.', 400);
    }
    for (const key of ['report', 'evalReport']) {
      if (Object.prototype.hasOwnProperty.call(input, key)) {
        throw new ForgeError(EVAL_CLIENT_REPORT_REFUSED_CODE, 'Client-supplied evaluation reports are refused; pass a server-issued evalReportId.', 400);
      }
    }
  }

  /**
   * Resolves the stored report, re-runs the gate and returns the exact terms to sign.
   * Does not throw on a blocked gate (the verdict says why); throws on unknown/tampered reports.
   */
  previewPromotion(request: SelfForgePromotionRequest): {
    verdict: SelfForgeGateVerdict;
    report: SelfForgeEvaluationReport;
    terms: SelfForgeApprovalTerms;
    termsDigest: string;
  } {
    this.refuseClientFields(request);
    if (typeof request.runId !== 'string' || request.runId.length === 0) {
      throw new ForgeError(EVAL_REPORT_INCOMPLETE_CODE, 'runId is required.', 400);
    }
    const { active, suite } = this.requireActive();
    const report = this.reports.resolve(request.evalReportId);
    const verdict = evaluateSelfForgePromotionGate({
      report,
      frozenSuite: suite,
      activeGeneration: active,
      runId: request.runId,
      runArtifactDigest: request.runArtifactDigest,
      runDatasetIds: Array.isArray(request.runDatasetIds) ? request.runDatasetIds : [],
      profileDigest: request.profileDigest,
      approveTokenizerChange: request.approveTokenizerChange === true,
      approveTemplateChange: request.approveTemplateChange === true,
      withdrawnDatasetIds: this.state.withdrawnDatasets.map((w) => w.datasetId),
      endpointPolicy: this.endpointPolicy,
      // Mandatory Security Lab regression gate is permanently active on all promotions (no bypass flag).
      requireSecurityRegressionGate: true,
    });
    const terms: SelfForgeApprovalTerms = {
      domain: SELFFORGE_TERMS_DOMAIN,
      action: 'promote',
      ...(request.gainReview && { gain: reviewedGain(request.gainReview, report) }),
      stateSeq: this.state.stateSeq,
      activeGenerationId: active.generationId,
      targetGenerationId: null,
      artifactDigest: report.candidate.artifactDigest,
      profileDigest: report.profile.profileDigest,
      tokenizerDigest: report.candidate.tokenizerDigest,
      templateDigest: report.candidate.templateDigest,
      suiteDigest: report.suiteDigest,
      runId: request.runId,
      evalReportId: report.evalReportId,
      reportDigest: report.reportDigest,
      approveTokenizerChange: request.approveTokenizerChange === true,
      approveTemplateChange: request.approveTemplateChange === true,
      endpointIdentity: selfForgeEndpointIdentityTerms(report.endpointIdentity, this.endpointPolicy),
      ...(report.securityRegression ? { securityReportDigest: report.securityRegression.candidateReportDigest } : {}),
    };
    return { verdict, report, terms, termsDigest: computeSelfForgeTermsDigest(terms) };
  }

  /** Revalidates everything at activation time, verifies the receipt, then atomically activates. */
  promote(input: SelfForgePromoteInput): SelfForgeActivationResult {
    this.refuseClientFields(input);
    if (!input.trustedPublicKeys || input.trustedPublicKeys.length === 0) {
      throw new ForgeError(NO_TRUSTED_SIGNERS_CONFIGURED_CODE, 'Trusted signer public keys must be configured before promoting a model generation.', 403);
    }
    const { verdict, report, terms } = this.previewPromotion(input);
    if (!verdict.eligible) throw new SelfForgeGateError(verdict);
    const approval = this.verifyApproval('promote', terms, input.decisionReceipt, input.trustedPublicKeys);
    let gainReview: ForgeModelGeneration['gainReview'];
    if (terms.gain) {
      const reviewer = this.verifyApproval('promote', terms, input.reviewReceipt, input.trustedPublicKeys);
      if (!reviewer.decidedBy || reviewer.decidedBy === approval.decidedBy ||
          reviewer.signerId === approval.signerId || receiptKey(input.reviewReceipt!) === receiptKey(input.decisionReceipt!) ||
          input.reviewReceipt!.payload.agent_id !== terms.gain.agentId ||
          input.reviewReceipt!.payload.mandate_ref !== 'forge:independent-gain-review' ||
          input.decisionReceipt!.payload.mandate_ref === 'forge:independent-gain-review') {
        throw new ForgeError('FORGE_GAIN_REVIEW_REQUIRED', 'Require an independent reviewer and a separate owner approval for this agent.', 403);
      }
      gainReview = { terms: terms.gain, receiptPayloadDigest: reviewer.receiptPayloadDigest, reviewer: reviewer.decidedBy };
    } else if (input.reviewReceipt !== undefined) {
      throw new ForgeError('FORGE_GAIN_EVIDENCE_INVALID', 'Review receipt supplied without a measured comparison.', 409);
    }

    const next = cloneState(this.state);
    if (gainReview) next.usedReceiptDigests.push(gainReview.receiptPayloadDigest);
    const previous = next.activeGenerationId;
    const gen: ForgeModelGeneration = {
      generationId: this.newGenerationId(next),
      source: 'promotion',
      artifactDigest: report.candidate.artifactDigest,
      profileDigest: report.profile.profileDigest,
      tokenizerDigest: report.candidate.tokenizerDigest,
      templateDigest: report.candidate.templateDigest,
      suiteDigest: report.suiteDigest,
      runId: input.runId,
      datasetIds: [...report.candidate.datasetIds],
      evalReportId: report.evalReportId,
      reportDigest: report.reportDigest,
      createdAt: this.now().toISOString(),
      previousGenerationId: previous,
      authorization: {
        kind: 'receipt',
        action: 'promote',
        stateSeq: next.stateSeq + 1,
        termsDigest: approval.termsDigest,
        receiptPayloadDigest: approval.receiptPayloadDigest,
        signerId: approval.signerId,
        decidedBy: approval.decidedBy,
      },
      reviewStatus: 'ok',
      reviewReasons: [],
      ...(gainReview && { gainReview }),
      ...(terms.endpointIdentity ? { endpointIdentity: terms.endpointIdentity } : {}),
      ...(report.securityRegression
        ? {
            securityRegressionDigest: {
              suiteVersion: report.securityRegression.suiteVersion,
              baselineReportId: report.securityRegression.baselineReportId,
              baselineReportDigest: report.securityRegression.baselineReportDigest,
              candidateReportId: report.securityRegression.candidateReportId,
              candidateReportDigest: report.securityRegression.candidateReportDigest,
            },
          }
        : {}),
    };
    next.generations.push(gen);
    this.activate(next, gen, 'promote', approval.receiptPayloadDigest);
    this.commit(next);
    return {
      generation: structuredClone(gen),
      previousGenerationId: previous,
      stateSeq: next.stateSeq,
      termsDigest: approval.termsDigest,
      receiptPayloadDigest: approval.receiptPayloadDigest,
    };
  }

  // -- rollback --------------------------------------------------------------

  private resolveRollbackTarget(targetGenerationId: string): { active: ForgeModelGeneration; target: ForgeModelGeneration } {
    const { active } = this.requireActive();
    const target = this.state.generations.find((g) => g.generationId === targetGenerationId);
    if (!target) {
      throw new ForgeError(GENERATION_NOT_FOUND_CODE, `Target generation '${targetGenerationId}' is not in history.`, 404);
    }
    if (target.generationId === active.generationId) {
      throw new ForgeError(FORGE_GENERATION_ALREADY_ACTIVE_CODE, `Generation '${targetGenerationId}' is already active.`, 409);
    }
    const authorized =
      target.authorization.kind === 'bootstrap' ||
      (isSha256Hex(target.authorization.receiptPayloadDigest) &&
        this.state.usedReceiptDigests.includes(target.authorization.receiptPayloadDigest));
    if (!authorized) {
      throw new ForgeError(FORGE_GENERATION_NOT_AUTHORIZED_CODE, `Generation '${targetGenerationId}' was never authorized.`, 409);
    }
    if (target.reviewStatus === 'review_required') {
      throw new ForgeError(
        FORGE_GENERATION_REVIEW_REQUIRED_CODE,
        `Generation '${targetGenerationId}' requires review: ${target.reviewReasons.join('; ')}`,
        409,
      );
    }
    const suite = this.state.suites[target.suiteDigest];
    if (!suite || !verifyFrozenSelfForgeSuite(suite)) {
      throw new ForgeError(FORGE_STATE_INVALID_CODE, `Suite of generation '${targetGenerationId}' does not verify.`, 500);
    }
    if (target.evalReportId) {
      const report = this.reports.resolve(target.evalReportId);
      if (report.reportDigest !== target.reportDigest || report.candidate.artifactDigest !== target.artifactDigest) {
        throw new ForgeError(EVAL_REPORT_TAMPERED_CODE, `Evidence of generation '${targetGenerationId}' no longer matches.`, 409);
      }
    }
    return { active, target: structuredClone(target) };
  }

  previewRollback(targetGenerationId: string): { target: ForgeModelGeneration; terms: SelfForgeApprovalTerms; termsDigest: string } {
    const { active, target } = this.resolveRollbackTarget(targetGenerationId);
    const terms: SelfForgeApprovalTerms = {
      domain: SELFFORGE_TERMS_DOMAIN,
      action: 'rollback',
      stateSeq: this.state.stateSeq,
      activeGenerationId: active.generationId,
      targetGenerationId: target.generationId,
      artifactDigest: target.artifactDigest,
      profileDigest: target.profileDigest,
      tokenizerDigest: target.tokenizerDigest,
      templateDigest: target.templateDigest,
      suiteDigest: target.suiteDigest,
      runId: target.runId,
      evalReportId: target.evalReportId,
      reportDigest: target.reportDigest,
      approveTokenizerChange: false,
      approveTemplateChange: false,
      endpointIdentity: target.endpointIdentity ?? null,
    };
    return { target, terms, termsDigest: computeSelfForgeTermsDigest(terms) };
  }

  /** Re-activates a previously authorized generation; the current one stays in history. */
  rollback(input: SelfForgeRollbackInput): SelfForgeActivationResult {
    if (!input.trustedPublicKeys || input.trustedPublicKeys.length === 0) {
      throw new ForgeError(NO_TRUSTED_SIGNERS_CONFIGURED_CODE, 'Trusted signer public keys must be configured before rolling back a model generation.', 403);
    }
    const { target, terms } = this.previewRollback(String(input.targetGenerationId ?? ''));
    const approval = this.verifyApproval('rollback', terms, input.decisionReceipt, input.trustedPublicKeys);
    const next = cloneState(this.state);
    const previous = next.activeGenerationId;
    const stored = next.generations.find((g) => g.generationId === target.generationId);
    if (!stored) throw new ForgeError(GENERATION_NOT_FOUND_CODE, 'Rollback target vanished.', 500);
    this.activate(next, stored, 'rollback', approval.receiptPayloadDigest);
    this.commit(next);
    return {
      generation: structuredClone(stored),
      previousGenerationId: previous,
      stateSeq: next.stateSeq,
      termsDigest: approval.termsDigest,
      receiptPayloadDigest: approval.receiptPayloadDigest,
    };
  }

  // -- withdrawal ------------------------------------------------------------

  /**
   * Marks every generation trained on any of `datasetIds` as `review_required` and records the
   * datasets as withdrawn: candidates from runs on those datasets are blocked at the gate and
   * flagged generations cannot be rollback targets. Does not deactivate the active generation.
   */
  flagGenerationsForDatasets(
    datasetIds: readonly string[],
    reason: string,
  ): { flaggedGenerationIds: string[]; activeGenerationFlagged: boolean } {
    const ids = [...new Set((Array.isArray(datasetIds) ? datasetIds : []).filter((d): d is string => typeof d === 'string' && d.length > 0))];
    if (ids.length === 0) throw new ForgeError('FORGE_INVALID_DATASET_IDS', 'At least one dataset id is required.', 400);
    const why = typeof reason === 'string' && reason.trim() ? reason.trim() : 'dataset withdrawn';
    const next = cloneState(this.state);
    const at = this.now().toISOString();
    for (const datasetId of ids) {
      if (!next.withdrawnDatasets.some((w) => w.datasetId === datasetId)) {
        next.withdrawnDatasets.push({ datasetId, reason: why, flaggedAt: at });
      }
    }
    const flagged: string[] = [];
    for (const g of next.generations) {
      const hits = g.datasetIds.filter((d) => ids.includes(d));
      if (hits.length === 0) continue;
      g.reviewStatus = 'review_required';
      const note = `${why} (dataset ${hits.join(', ')})`;
      if (!g.reviewReasons.includes(note)) g.reviewReasons.push(note);
      flagged.push(g.generationId);
    }
    this.commit(next);
    return { flaggedGenerationIds: flagged, activeGenerationFlagged: flagged.includes(next.activeGenerationId ?? '') };
  }

  // -- Sprint 37.6.3: CAS agent bindings & inference receipts ----------------

  /**
   * Compare-and-swap binding of `agentId` to an authorized generation in history.
   * Refuses stale `expectedGenerationId` or `expectedStateSeq` with `FORGE_CAS_CONFLICT` (409).
   * Does not mutate already pinned in-flight tasks.
   */
  bindAgentGeneration(input: {
    agentId: string;
    workspaceDir: string;
    targetGenerationId: string;
    expectedGenerationId?: string | null;
    expectedStateSeq?: number;
  }): AgentGenerationBinding {
    const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : '';
    if (!agentId || agentId.length > 128 || Object.hasOwn(Object.prototype, agentId)) {
      throw new ForgeError('FORGE_INVALID_AGENT_ID', 'agentId is required (max 128 chars).', 400);
    }
    const workspaceDir = typeof input.workspaceDir === 'string' ? input.workspaceDir.trim() : '';
    if (!workspaceDir) {
      throw new ForgeError('FORGE_INVALID_WORKSPACE', 'workspaceDir is required.', 400);
    }
    const target = this.state.generations.find((g) => g.generationId === input.targetGenerationId);
    if (!target) {
      throw new ForgeError(GENERATION_NOT_FOUND_CODE, `Target generation '${input.targetGenerationId}' not found.`, 404);
    }
    if (target.reviewStatus === 'review_required') {
      throw new ForgeError(
        FORGE_GENERATION_REVIEW_REQUIRED_CODE,
        `Generation '${target.generationId}' requires review: ${target.reviewReasons.join('; ')}`,
        409,
      );
    }
    if (target.gainReview && (target.gainReview.terms.agentId !== agentId ||
        target.gainReview.terms.workspaceDigest !== sha256Hex(normalizeWorkspaceKey(workspaceDir)))) {
      throw new ForgeError('FORGE_GAIN_SCOPE_MISMATCH', 'The reviewed generation belongs to another agent or workspace.', 409);
    }
    const current = this.state.agentBindings?.[agentId] ?? null;
    if (current && !workspacesEqual(current.workspaceDir, workspaceDir)) {
      throw new ForgeError('FORGE_INVALID_WORKSPACE', 'This agent is bound in another workspace.', 409);
    }
    if (input.expectedStateSeq === undefined && input.expectedGenerationId === undefined) {
      throw new ForgeError(FORGE_CAS_CONFLICT_CODE, 'Supply the expected generation or state sequence.', 409);
    }
    if (input.expectedStateSeq !== undefined && input.expectedStateSeq !== this.state.stateSeq) {
      throw new ForgeError(
        FORGE_CAS_CONFLICT_CODE,
        `Expected stateSeq ${input.expectedStateSeq}, current is ${this.state.stateSeq}.`,
        409,
      );
    }
    if (input.expectedGenerationId !== undefined) {
      const actualId = current?.generationId ?? null;
      if (actualId !== input.expectedGenerationId) {
        throw new ForgeError(
          FORGE_CAS_CONFLICT_CODE,
          `Agent '${agentId}' is bound to '${actualId ?? 'none'}', expected '${input.expectedGenerationId ?? 'none'}'.`,
          409,
        );
      }
    }
    const next = cloneState(this.state);
    if (!next.agentBindings) next.agentBindings = {};
    const binding: AgentGenerationBinding = {
      agentId,
      workspaceDir,
      generationId: target.generationId,
      artifactDigest: target.artifactDigest,
      profileDigest: target.profileDigest,
      evalReportId: target.evalReportId,
      stateSeq: next.stateSeq,
      boundAt: this.now().toISOString(),
    };
    next.agentBindings[agentId] = binding;
    this.commit(next);
    return structuredClone(binding);
  }

  getAgentBindings(): Record<string, AgentGenerationBinding> {
    return structuredClone(this.state.agentBindings ?? {});
  }

  /** Resolves the generation an agent should use for a NEW task (falls back to active generation). */
  resolveAgentGeneration(agentId: string): ForgeModelGeneration {
    const binding = this.state.agentBindings?.[agentId];
    if (binding) {
      const g = this.state.generations.find((x) => x.generationId === binding.generationId);
      if (!g || g.reviewStatus === 'review_required' || g.artifactDigest !== binding.artifactDigest ||
          g.profileDigest !== binding.profileDigest) {
        throw new ForgeError(FORGE_GENERATION_REVIEW_REQUIRED_CODE, 'Recheck the agent binding before use.', 409);
      }
      return structuredClone(g);
    }
    return structuredClone(this.requireActive().active);
  }

  /** Pins an in-flight task to the generation resolved at start time (unaffected by later switches). */
  pinInFlightTask(taskId: string, agentId: string): InFlightTaskPin {
    const cleanTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    if (!cleanTaskId || Object.hasOwn(Object.prototype, cleanTaskId)) throw new ForgeError('FORGE_INVALID_TASK_ID', 'taskId is required.', 400);
    const existing = this.state.inFlightPins?.[cleanTaskId];
    if (existing && existing.agentId !== agentId) {
      throw new ForgeError('FORGE_INVALID_AGENT_ID', 'Task is pinned to another agent.', 409);
    }
    if (existing) return structuredClone(existing);
    const gen = this.resolveAgentGeneration(agentId);
    const next = cloneState(this.state);
    if (!next.inFlightPins) next.inFlightPins = {};
    const pin: InFlightTaskPin = {
      taskId: cleanTaskId,
      agentId,
      generationId: gen.generationId,
      artifactDigest: gen.artifactDigest,
      profileDigest: gen.profileDigest,
      pinnedAt: this.now().toISOString(),
    };
    next.inFlightPins[cleanTaskId] = pin;
    this.commit(next);
    return structuredClone(pin);
  }

  /** A cancelled or failed dispatch releases only its own pin, without an inference receipt. */
  abandonTask(taskId: string, agentId: string): void {
    if (this.state.inFlightPins?.[taskId]?.agentId !== agentId) return;
    const next = cloneState(this.state);
    if (next.inFlightPins) delete next.inFlightPins[taskId];
    this.commit(next);
  }

  /** Records an inference receipt with the actual observed generation/artifact/profile digest. */
  recordInferenceReceipt(input: {
    taskId: string;
    agentId: string;
    observed: Pick<InferenceGenerationReceipt, 'generationId' | 'artifactDigest' | 'profileDigest'>;
    completeTask?: boolean;
    taskKind?: InferenceGenerationReceipt['taskKind'];
    context?: Pick<InferenceGenerationReceipt, 'contextDigest' | 'appliedLessons'>;
  }): InferenceGenerationReceipt {
    const pin = this.state.inFlightPins?.[input.taskId];
    const expected = pin ?? this.resolveAgentGeneration(input.agentId);
    if (!input.taskId.trim() || !input.agentId.trim() || (pin && pin.agentId !== input.agentId) || !input.observed ||
        input.observed.generationId !== expected.generationId || input.observed.artifactDigest !== expected.artifactDigest ||
        input.observed.profileDigest !== expected.profileDigest) {
      throw new ForgeError('FORGE_INFERENCE_MISMATCH', 'Observed serving identity does not match the task.', 409);
    }
    const receipt: InferenceGenerationReceipt = {
      receiptId: `ir_${randomBytes(8).toString('hex')}`,
      agentId: input.agentId,
      taskId: input.taskId,
      generationId: input.observed.generationId,
      artifactDigest: input.observed.artifactDigest,
      profileDigest: input.observed.profileDigest,
      ...(input.taskKind && { taskKind: input.taskKind }),
      ...(input.context && {
        contextDigest: input.context.contextDigest,
        appliedLessons: structuredClone(input.context.appliedLessons),
      }),
      pinnedInFlight: Boolean(pin),
      observedAt: this.now().toISOString(),
    };
    const next = cloneState(this.state);
    const list = [...(next.inferenceReceipts ?? []), receipt];
    next.inferenceReceipts = list.length > 500 ? list.slice(list.length - 500) : list;
    if (input.completeTask && next.inFlightPins) {
      delete next.inFlightPins[input.taskId];
    }
    this.commit(next);
    return structuredClone(receipt);
  }

  listInferenceReceipts(): InferenceGenerationReceipt[] {
    return structuredClone(this.state.inferenceReceipts ?? []);
  }
}
