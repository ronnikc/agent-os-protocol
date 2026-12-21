// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Redacted end-to-end journey correlation, continuity checks, and
 * interrupted-revision reconciliation (Sprint 37.8.1 / AO-37H, W15).
 *
 * Guarantees:
 * - Private source snippets, raw host paths, prompts, secrets, and owner PII
 *   are rejected fail-closed (`JOURNEY_PRIVATE_DATA_LEAK`) from shareable/public
 *   correlation records.
 * - Every transition pins its `evidenceLevel` (`engineering_verified`,
 *   `simulated`, `testnet_verified`, or `deferred_owner_run`) and `permissionMode`
 *   so simulated and live/testnet evidence are never conflated.
 * - Continuity checks halt at any broken or substituted digest link
 *   (`JOURNEY_CONTINUITY_BROKEN`) with an explicit rollback target.
 * - Interrupted calls on revision A can resume after promoting revision B and
 *   restarting, restoring A for new work, verifying each result against its
 *   original digest with zero duplicate effects.
 */

export type JourneyEvidenceLevel =
  | 'engineering_verified'
  | 'simulated'
  | 'testnet_verified'
  | 'deferred_owner_run';

export type JourneyStepKind =
  | 'workspace'
  | 'source'
  | 'lesson'
  | 'dataset'
  | 'trainerPackage'
  | 'adapter'
  | 'activeGeneration'
  | 'observedRequest'
  | 'jobDigest'
  | 'trial'
  | 'service'
  | 'grant'
  | 'listing'
  | 'purchase'
  | 'acceptance'
  | 'disposition';

export interface JourneyTransitionLink {
  readonly step: JourneyStepKind;
  readonly refId: string;
  readonly digestSha256: string;
  readonly previousDigestSha256?: string;
  readonly evidenceLevel: JourneyEvidenceLevel;
  readonly permissionMode: string;
  readonly recordedAt: string;
}

export interface RedactedJourneyCorrelationRecord {
  readonly correlationId: string;
  readonly profileKind: 'clean' | 'upgraded_from_5_6_0';
  readonly w15EngineeringIndependent: boolean;
  readonly workspaceRef: string;
  readonly sourceRef: string;
  readonly lessonRef: string;
  readonly datasetRef: string;
  readonly trainerPackageRef: string;
  readonly adapterRef: string;
  readonly activeGenerationRef: string;
  readonly observedRequestRef: string;
  readonly jobDigest: string;
  readonly trialRef: string;
  readonly serviceRef: string;
  readonly grantRef: string;
  readonly listingRef: string;
  readonly purchaseRef: string;
  readonly acceptanceRef: string;
  readonly dispositionRef: string;
  readonly transitions: readonly JourneyTransitionLink[];
  readonly settlementEvidenceKind: 'simulated' | 'testnet_verified';
}

export type JourneyCheckResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; reason: string; recoveryInstruction?: string; brokenStep?: JourneyStepKind };

const SHA256_RE = /^[a-f0-9]{64}$/i;
const ALL_ZERO_SHA256_RE = /^0{64}$/;

const PRIVATE_LEAK_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'unix-home-path', pattern: /(?:^|[\s"'`:])\/(?:Users|home)\/[A-Za-z0-9._-]+/i },
  { label: 'windows-user-path', pattern: /[A-Za-z]:\\Users\\[^\s"'`]+/i },
  { label: 'api-secret-token', pattern: /\b(?:sk-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16})\b/ },
  { label: 'private-key-pem', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'email-address', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { label: 'raw-prompt-field', pattern: /"(?:rawPrompt|privateSource|sourceSnippet|secretToken)"\s*:/i },
];

export const REQUIRED_JOURNEY_STEP_ORDER: readonly JourneyStepKind[] = [
  'workspace',
  'source',
  'lesson',
  'dataset',
  'trainerPackage',
  'adapter',
  'activeGeneration',
  'observedRequest',
  'jobDigest',
  'trial',
  'service',
  'grant',
  'listing',
  'purchase',
  'acceptance',
  'disposition',
];

/**
 * Rejects any correlation payload containing raw private host paths, prompts,
 * source snippets, API secrets, private keys, or email PII.
 */
export function validateNoPrivateLeakInPublicCorrelation(
  payload: unknown,
): JourneyCheckResult<{ clean: true }> {
  if (!payload || (typeof payload !== 'object' && typeof payload !== 'string')) {
    return { ok: false, code: 'JOURNEY_PRIVATE_DATA_LEAK', reason: 'Expected a redacted record.' };
  }
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const rule of PRIVATE_LEAK_PATTERNS) {
    if (rule.pattern.test(serialized)) {
      return {
        ok: false,
        code: 'JOURNEY_PRIVATE_DATA_LEAK',
        reason: `Public/shareable correlation payload matched forbidden private pattern (${rule.label}).`,
        recoveryInstruction: 'Strip private paths, prompts, snippets, credentials, and personal identifiers; keep only redacted IDs and SHA-256 digests.',
      };
    }
  }
  return { ok: true, value: { clean: true } };
}

/**
 * Validates that a correlation record has an unbroken digest chain across all
 * required steps, no private data leaks, no placeholder digests, and no
 * conflation of simulated vs testnet evidence.
 */
export function validateJourneyContinuity(
  record: RedactedJourneyCorrelationRecord,
  options?: {
    requireSettlementEvidenceKind?: 'simulated' | 'testnet_verified';
    lastEligibleRevisionRef?: string;
  },
): JourneyCheckResult<{
  stepsVerified: number;
  settlementEvidenceKind: 'simulated' | 'testnet_verified';
  evidenceCounts: Record<JourneyEvidenceLevel, number>;
}> {
  const leakCheck = validateNoPrivateLeakInPublicCorrelation(record);
  if (!leakCheck.ok) {
    return leakCheck;
  }

  const refKeys = REQUIRED_JOURNEY_STEP_ORDER.map(step => step === 'jobDigest' ? step : step + 'Ref');
  const allowedFields = new Set(['correlationId', 'profileKind', 'w15EngineeringIndependent',
    'settlementEvidenceKind', 'transitions', ...refKeys]);
  const isRef = (ref: unknown) => typeof ref === 'string' && /^[a-zA-Z0-9_:-][a-zA-Z0-9_.:-]{0,127}$/.test(ref);
  if (!isRef(record.correlationId) || !['clean', 'upgraded_from_5_6_0'].includes(record.profileKind) ||
      record.w15EngineeringIndependent !== true || !Array.isArray(record.transitions) ||
      Object.keys(record).some(k => !allowedFields.has(k))) {
    return { ok: false, code: 'JOURNEY_CONTINUITY_BROKEN', reason: 'Expected a redacted engineering profile and known fields.' };
  }
  if (!['simulated', 'testnet_verified'].includes(record.settlementEvidenceKind)) {
    return { ok: false, code: 'JOURNEY_EVIDENCE_KIND_MISMATCH', reason: 'Unknown settlement evidence kind.' };
  }
  if (options?.requireSettlementEvidenceKind && record.settlementEvidenceKind !== options.requireSettlementEvidenceKind) {
    return {
      ok: false,
      code: 'JOURNEY_EVIDENCE_KIND_MISMATCH',
      reason: `Expected settlement evidence "${options.requireSettlementEvidenceKind}" but record declares "${record.settlementEvidenceKind}".`,
      recoveryInstruction: 'Keep simulated and test-network evidence strictly separated; never present simulated settlement as testnet_verified.',
    };
  }

  if (record.transitions.length !== REQUIRED_JOURNEY_STEP_ORDER.length) {
    const missing = REQUIRED_JOURNEY_STEP_ORDER.find(
      (s) => !record.transitions.some((t) => t.step === s),
    );
    return {
      ok: false,
      code: 'JOURNEY_CONTINUITY_BROKEN',
      brokenStep: missing,
      reason: `Correlation chain is incomplete (got ${record.transitions.length}/${REQUIRED_JOURNEY_STEP_ORDER.length} steps; missing "${missing ?? 'unknown'}").`,
      recoveryInstruction: `Halt at broken link "${missing ?? 'unknown'}", restore ${options?.lastEligibleRevisionRef ?? 'the last eligible revision'}, and repeat this stage and dependent stages.`,
    };
  }

  const evidenceCounts: Record<JourneyEvidenceLevel, number> = {
    engineering_verified: 0,
    simulated: 0,
    testnet_verified: 0,
    deferred_owner_run: 0,
  };

  const linkKeys = new Set(['step', 'refId', 'digestSha256', 'previousDigestSha256', 'evidenceLevel', 'permissionMode', 'recordedAt']);
  let lastTime = -Infinity;
  let prevDigest: string | undefined;
  for (let i = 0; i < REQUIRED_JOURNEY_STEP_ORDER.length; i += 1) {
    const expectedStep = REQUIRED_JOURNEY_STEP_ORDER[i];
    const link: JourneyTransitionLink = record.transitions[i];
    if (!link || link.step !== expectedStep) {
      return {
        ok: false,
        code: 'JOURNEY_CONTINUITY_BROKEN',
        brokenStep: expectedStep,
        reason: `Expected step "${expectedStep}" at index ${i}, found "${link?.step ?? 'missing'}".`,
        recoveryInstruction: `Halt and restore ${options?.lastEligibleRevisionRef ?? 'the last eligible revision'}.`,
      };
    }
    const ref = record[refKeys[i] as keyof RedactedJourneyCorrelationRecord];
    const time = Date.parse(link.recordedAt);
    if (!isRef(link.refId) || ref !== link.refId || !isRef(link.permissionMode) ||
        !Number.isFinite(time) || time < lastTime || typeof link.recordedAt !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(link.recordedAt) ||
        Object.keys(link).some(k => !linkKeys.has(k)) ||
        (expectedStep === 'jobDigest' && link.digestSha256 !== record.jobDigest)) {
      return {
        ok: false,
        code: 'JOURNEY_CONTINUITY_BROKEN',
        brokenStep: expectedStep,
        reason: `Step "${expectedStep}" has an inconsistent reference, permission, time or shape.`,
        recoveryInstruction: `Re-record step "${expectedStep}" from the authoritative local API before continuing.`,
      };
    }
    lastTime = time;
    if (!Object.hasOwn(evidenceCounts, link.evidenceLevel) ||
        (['purchase', 'disposition'].includes(expectedStep) && link.evidenceLevel !== record.settlementEvidenceKind)) {
      return { ok: false, code: 'JOURNEY_EVIDENCE_KIND_MISMATCH', brokenStep: expectedStep,
        reason: 'Evidence must be known and settlement steps must match the declared evidence kind.' };
    }
    if (typeof link.digestSha256 !== 'string' || !SHA256_RE.test(link.digestSha256) || ALL_ZERO_SHA256_RE.test(link.digestSha256)) {
      return {
        ok: false,
        code: 'JOURNEY_CONTINUITY_BROKEN',
        brokenStep: expectedStep,
        reason: `Step "${expectedStep}" has an invalid or placeholder SHA-256 digest.`,
        recoveryInstruction: `Halt at "${expectedStep}", restore ${options?.lastEligibleRevisionRef ?? 'the last eligible revision'}, and recompute the digest from verified bytes.`,
      };
    }
    if (link.previousDigestSha256 !== prevDigest) {
      return {
        ok: false,
        code: 'JOURNEY_CONTINUITY_BROKEN',
        brokenStep: expectedStep,
        reason: `Digest chain break at "${expectedStep}": previousDigestSha256 does not match prior step digest.`,
        recoveryInstruction: `Possible substituted model or result — halt at "${expectedStep}", restore ${options?.lastEligibleRevisionRef ?? 'the last eligible revision'}, and replay dependent stages.`,
      };
    }
    evidenceCounts[link.evidenceLevel] += 1;
    prevDigest = link.digestSha256;
  }

  return {
    ok: true,
    value: {
      stepsVerified: REQUIRED_JOURNEY_STEP_ORDER.length,
      settlementEvidenceKind: record.settlementEvidenceKind,
      evidenceCounts,
    },
  };
}

export interface RevisionCallState {
  callId: string;
  originalRevisionId: string;
  originalInputDigest: string;
  status: 'in_flight' | 'interrupted' | 'completed';
  activeRevisionAtStart: string;
  effectIds: string[];
  resultDigest?: string;
}

export interface RevisionPromotionState {
  activeRevisionId: string;
  calls: Map<string, RevisionCallState>;
  executedEffectCount: number;
}

/**
 * Reconciles an interrupted call on revision A across promotion of revision B
 * and a restart: resumes A using its original digest, optionally restores A
 * as active for new work, and guarantees zero duplicate external effects.
 */
export function reconcileInterruptedRevisionCall(input: {
  state: RevisionPromotionState;
  callId: string;
  expectedOriginalDigest: string;
  resultDigest: string;
  effectId: string;
  restoreOriginalRevisionActive?: boolean;
}): JourneyCheckResult<{
  call: RevisionCallState;
  activeRevisionId: string;
  duplicateEffectCount: 0;
  executedEffectCount: number;
}> {
  const call = input.state.calls.get(input.callId);
  if (!call) {
    return {
      ok: false,
      code: 'JOURNEY_CALL_NOT_FOUND',
      reason: `Interrupted call "${input.callId}" not found.`,
    };
  }
  if (call.callId !== input.callId || !call.originalRevisionId || call.activeRevisionAtStart !== call.originalRevisionId ||
      !['interrupted', 'completed'].includes(call.status) || !input.effectId?.trim() ||
      (call.status === 'completed' && !call.effectIds.includes(input.effectId)) ||
      (call.effectIds.length > 0 && !call.effectIds.includes(input.effectId)) ||
      [...input.state.calls.values()].some(other => other !== call && other.effectIds.includes(input.effectId))) {
    return { ok: false, code: 'JOURNEY_EFFECT_MISMATCH', reason: 'Interrupted call, revision or recorded effect does not match.' };
  }
  if (!SHA256_RE.test(call.originalInputDigest) || ALL_ZERO_SHA256_RE.test(call.originalInputDigest) ||
      call.originalInputDigest !== input.expectedOriginalDigest) {
    return {
      ok: false,
      code: 'JOURNEY_DIGEST_MISMATCH',
      reason: `Call "${input.callId}" original input digest does not match expected digest (possible substitution).`,
      recoveryInstruction: `Keep active revision unchanged and re-verify call "${input.callId}" against its recorded digest.`,
    };
  }
  if (!SHA256_RE.test(input.resultDigest) || ALL_ZERO_SHA256_RE.test(input.resultDigest)) {
    return {
      ok: false,
      code: 'JOURNEY_DIGEST_MISMATCH',
      reason: 'Result digest must be a valid non-placeholder SHA-256 hex string.',
    };
  }

  // Idempotent replay: already completed with same digest & effect -> zero extra effects.
  if (call.status === 'completed') {
    if (call.resultDigest !== input.resultDigest) {
      return {
        ok: false,
        code: 'JOURNEY_DIGEST_MISMATCH',
        reason: `Completed call "${input.callId}" cannot be overwritten with a different result digest.`,
      };
    }
    // A replay must not undo a subsequent promotion.
    return {
      ok: true,
      value: {
        call: { ...call, effectIds: [...call.effectIds] },
        activeRevisionId: input.state.activeRevisionId,
        duplicateEffectCount: 0,
        executedEffectCount: input.state.executedEffectCount,
      },
    };
  }

  if (!call.effectIds.includes(input.effectId)) {
    call.effectIds.push(input.effectId);
    input.state.executedEffectCount += 1;
  }
  call.resultDigest = input.resultDigest;
  call.status = 'completed';

  if (input.restoreOriginalRevisionActive) {
    input.state.activeRevisionId = call.originalRevisionId;
  }

  return {
    ok: true,
    value: {
      call: { ...call, effectIds: [...call.effectIds] },
      activeRevisionId: input.state.activeRevisionId,
      duplicateEffectCount: 0,
      executedEffectCount: input.state.executedEffectCount,
    },
  };
}
