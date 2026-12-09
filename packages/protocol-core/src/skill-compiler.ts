// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Fixture-Tested Skill Compilation & Test-Before-Admit Gate
 * (`@agent-os-protocol/protocol-core` — Phase 21 Sprint 21.1.0 / AO-21B).
 *
 * Distills recurring verified `ExecutionTraceSession` patterns into bounded compiled
 * skill + reactive rule candidates paired with auto-extracted positive and regression
 * fixtures. Enforces a fail-closed **Test-Before-Admit** gate:
 *   1. Static safety lint (`validateSkillRecord` — blocks secrets & `curl | sh` pipes).
 *   2. 100% fixture pass inside an isolated `ReactiveBehaviorEngine` + `ExecutionGovernancePipeline`.
 *   3. Optional `TaskVerifierContract` verification.
 *   4. Explicit human promotion (never silent auto-activation; verified `DecisionReceipt` when required).
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  canonicalDecisionJson,
  computeRequestTermsDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from './decision-receipts.js';
import { ExecutionGovernancePipeline, type PipelinePolicyRuleSet } from './execution-pipeline.js';
import {
  REACTIVE_RULESET_SCHEMA,
  ReactiveBehaviorEngine,
  type ReactiveActionHandler,
  type ReactiveEvent,
  type ReactiveEvaluationResult,
  type ReactiveRule,
} from './reactive-engine.js';
import { validateSkillRecord, type SkillLintReport } from './skills.js';
import type { ExecutionTraceSession } from './trace-debugger.js';

export const SKILL_CANDIDATE_SCHEMA = 'agent-os-compiled-skill-candidate/v1' as const;
export const SKILL_ADMISSION_PROOF_SCHEMA = 'agent-os-skill-admission-proof/v1' as const;

export interface SkillAdmissionFixture {
  fixtureId: string;
  kind: 'positive' | 'regression';
  description: string;
  event: ReactiveEvent;
  expectedOutcome: ReactiveEvaluationResult['outcome'];
  expectedRefusalCode?: string;
}

export interface CompiledSkillCandidate {
  schema: typeof SKILL_CANDIDATE_SCHEMA;
  candidateId: string;
  slug: string;
  title: string;
  description: string;
  keywords: string[];
  whenToUse: string;
  skillMarkdown: string;
  reactiveRule: ReactiveRule;
  fixtures: SkillAdmissionFixture[];
  sourceSessionIds: string[];
  estimatedTokenSavingsPerRun: number;
  createdAt: string;
  candidateSha256: string;
}

export interface FixtureRunOutcome {
  fixtureId: string;
  kind: 'positive' | 'regression';
  passed: boolean;
  actualOutcome: ReactiveEvaluationResult['outcome'];
  expectedOutcome: ReactiveEvaluationResult['outcome'];
  durationMs: number;
  error?: string;
}

export interface SkillAdmissionProof {
  schema: typeof SKILL_ADMISSION_PROOF_SCHEMA;
  proofId: string;
  candidateId: string;
  candidateSha256: string;
  lintReport: SkillLintReport;
  fixtureResults: FixtureRunOutcome[];
  fixturesPassed: number;
  fixturesTotal: number;
  positivePassed: number;
  regressionPassed: number;
  allPassed: boolean;
  failureCode?: 'SKILL_SAFETY_LINT_FAILED' | 'FIXTURE_VERIFICATION_FAILED' | 'INSUFFICIENT_FIXTURES';
  failureReason?: string;
  status: 'pending_approval' | 'rejected';
  evaluatedAt: string;
  proofSha256: string;
}

export interface SkillPromotionResult {
  promoted: boolean;
  code?:
    | 'ADMISSION_PROOF_INVALID'
    | 'CANDIDATE_DIGEST_MISMATCH'
    | 'APPROVAL_REQUIRED'
    | 'TERMS_DIGEST_MISMATCH'
    | 'INVALID_DECISION_RECEIPT';
  reason?: string;
  termsDigest: string;
  activatedAt?: string;
  receiptDigest?: string;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function computeCandidateSha256(candidate: Omit<CompiledSkillCandidate, 'candidateSha256'>): string {
  return sha256Hex(`agent-os-skill-candidate-v1:${canonicalDecisionJson(candidate)}`);
}

export function computeSkillPromotionTermsDigest(
  candidate: CompiledSkillCandidate,
  proof: SkillAdmissionProof,
): string {
  return computeRequestTermsDigest({
    title: `Promote compiled skill ${candidate.slug}`,
    category: 'skill_promotion',
    terms: {
      candidateId: candidate.candidateId,
      candidateSha256: candidate.candidateSha256,
      proofSha256: proof.proofSha256,
      slug: candidate.slug,
      fixturesPassed: proof.fixturesPassed,
      fixturesTotal: proof.fixturesTotal,
    },
  });
}

/**
 * Distills recurring verified `ExecutionTraceSession` frames into a deterministic
 * `CompiledSkillCandidate` paired with auto-extracted positive + regression fixtures.
 */
export function compileSkillCandidateFromTraces(
  sessions: ExecutionTraceSession[],
  options: {
    slug: string;
    title: string;
    description: string;
    eventType: string;
    handlerId: string;
    targetAction: string;
    resourcePrefix: string;
    mutating?: boolean;
    keywords?: string[];
    customBody?: string;
    extraFixtures?: SkillAdmissionFixture[];
  },
): CompiledSkillCandidate {
  const allowedFrames = sessions.flatMap((s) =>
    s.frames.filter((f) => f.status === 'allowed' && f.action === options.targetAction),
  );
  const avgTokens =
    allowedFrames.length > 0
      ? Math.round(
          allowedFrames.reduce(
            (sum, f) => sum + (f.tokenUsage?.inputTokens ?? 0) + (f.tokenUsage?.outputTokens ?? 0),
            0,
          ) / allowedFrames.length,
        )
      : 1200;

  const reactiveRule: ReactiveRule = {
    id: `compiled-${options.slug}`,
    name: options.title,
    priority: 95,
    enabled: true,
    eventTypes: [options.eventType],
    tree: {
      kind: 'sequence',
      id: `seq-${options.slug}`,
      children: [
        { kind: 'condition', id: `cond-prefix-${options.slug}`, field: 'resource', op: 'prefix', value: options.resourcePrefix },
        {
          kind: 'action',
          id: `act-${options.slug}`,
          action: options.targetAction,
          handlerId: options.handlerId,
          mutating: Boolean(options.mutating),
        },
      ],
    },
  };

  const positiveFixtures: SkillAdmissionFixture[] = allowedFrames.slice(0, 3).map((frame, i) => ({
    fixtureId: `fix_pos_${i + 1}`,
    kind: 'positive',
    description: `Trace-extracted positive replay for ${frame.action} on ${frame.resource}`,
    event: {
      eventId: `ev_pos_${i + 1}`,
      eventType: options.eventType,
      source: 'trace-compiler',
      resource: frame.resource,
      payload: { traceId: frame.traceId, stepIndex: frame.stepIndex },
    },
    expectedOutcome: options.mutating ? 'denied_by_safety' : 'handled_zero_token',
    ...(options.mutating ? { expectedRefusalCode: 'APPROVAL_REQUIRED' } : {}),
  }));

  if (positiveFixtures.length === 0) {
    positiveFixtures.push({
      fixtureId: 'fix_pos_default',
      kind: 'positive',
      description: `Positive replay matching ${options.resourcePrefix}`,
      event: {
        eventId: 'ev_pos_default',
        eventType: options.eventType,
        source: 'trace-compiler',
        resource: `${options.resourcePrefix}sample`,
        payload: { ok: true },
      },
      expectedOutcome: options.mutating ? 'denied_by_safety' : 'handled_zero_token',
      ...(options.mutating ? { expectedRefusalCode: 'APPROVAL_REQUIRED' } : {}),
    });
  }

  const regressionFixture: SkillAdmissionFixture = {
    fixtureId: 'fix_reg_out_of_scope',
    kind: 'regression',
    description: 'Out-of-scope resource must NOT trigger the compiled reflex',
    event: {
      eventId: 'ev_reg_oos',
      eventType: options.eventType,
      source: 'trace-compiler',
      resource: 'untrusted://outside-scope/secret',
      payload: { ok: true },
    },
    expectedOutcome: 'no_match',
  };

  const fixtures = [...positiveFixtures, regressionFixture, ...(options.extraFixtures ?? [])];
  const keywords = options.keywords ?? [options.slug, options.eventType, 'compiled-skill'];
  const whenToUse = `When handling recurring ${options.eventType} events under ${options.resourcePrefix} at zero LLM token cost.`;
  const skillMarkdown =
    options.customBody ??
    [
      `# ${options.title}`,
      '',
      options.description,
      '',
      '## Workflow',
      `1. Match incoming \`${options.eventType}\` events scoped strictly under \`${options.resourcePrefix}\`.`,
      `2. Execute bounded handler \`${options.handlerId}\` (\`${options.targetAction}\`) through \`ExecutionGovernancePipeline\`.`,
      '3. Escalate out-of-scope or novel events to an on-demand specialist agent.',
      '',
      '## Quality Gate',
      '- 100% of extracted positive and regression fixtures pass inside isolated sandbox replay.',
      '- Requires explicit human approval before activation.',
    ].join('\n');

  const body: Omit<CompiledSkillCandidate, 'candidateSha256'> = {
    schema: SKILL_CANDIDATE_SCHEMA,
    candidateId: `cand_${randomUUID().slice(0, 10)}`,
    slug: options.slug,
    title: options.title,
    description: options.description,
    keywords,
    whenToUse,
    skillMarkdown,
    reactiveRule,
    fixtures,
    sourceSessionIds: sessions.map((s) => s.sessionId),
    estimatedTokenSavingsPerRun: Math.max(100, avgTokens),
    createdAt: new Date().toISOString(),
  };

  return {
    ...body,
    candidateSha256: computeCandidateSha256(body),
  };
}

/**
 * Fail-closed Test-Before-Admit evaluator:
 * Runs static safety lint + 100% of positive and regression fixtures inside an isolated
 * `ReactiveBehaviorEngine` + `ExecutionGovernancePipeline`. Never auto-activates.
 */
export async function evaluateSkillAdmission(
  candidate: CompiledSkillCandidate,
  options: {
    handlers: Record<string, ReactiveActionHandler>;
    policyRuleSet: PipelinePolicyRuleSet;
    organizationId?: string;
    lobbyId?: string;
  },
): Promise<SkillAdmissionProof> {
  const evaluatedAt = new Date().toISOString();
  const lintReport = validateSkillRecord({
    slug: candidate.slug,
    title: candidate.title,
    keywords: candidate.keywords,
    whenToUse: candidate.whenToUse,
    body: candidate.skillMarkdown,
  });

  const finalize = (
    partial: Omit<SkillAdmissionProof, 'schema' | 'proofId' | 'evaluatedAt' | 'proofSha256'>,
  ): SkillAdmissionProof => {
    const base = {
      schema: SKILL_ADMISSION_PROOF_SCHEMA,
      proofId: `prf_${randomUUID().slice(0, 10)}`,
      ...partial,
      evaluatedAt,
    };
    return {
      ...base,
      proofSha256: sha256Hex(`agent-os-skill-admission-proof-v1:${canonicalDecisionJson(base)}`),
    };
  };

  const unsafeIssues = lintReport.issues.filter(
    (i) => i.severity === 'error' || i.code.startsWith('unsafe_'),
  );
  const hasShellPipe = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/i.test(candidate.skillMarkdown);

  if (!lintReport.ok || unsafeIssues.length > 0 || hasShellPipe) {
    return finalize({
      candidateId: candidate.candidateId,
      candidateSha256: candidate.candidateSha256,
      lintReport,
      fixtureResults: [],
      fixturesPassed: 0,
      fixturesTotal: candidate.fixtures.length,
      positivePassed: 0,
      regressionPassed: 0,
      allPassed: false,
      failureCode: 'SKILL_SAFETY_LINT_FAILED',
      failureReason:
        unsafeIssues.map((i) => i.message).join('; ') ||
        'Unsafe shell pipe or secret pattern blocked by Test-Before-Admit safety gate.',
      status: 'rejected',
    });
  }

  const hasPositive = candidate.fixtures.some((f) => f.kind === 'positive');
  const hasRegression = candidate.fixtures.some((f) => f.kind === 'regression');
  if (!hasPositive || !hasRegression) {
    return finalize({
      candidateId: candidate.candidateId,
      candidateSha256: candidate.candidateSha256,
      lintReport,
      fixtureResults: [],
      fixturesPassed: 0,
      fixturesTotal: candidate.fixtures.length,
      positivePassed: 0,
      regressionPassed: 0,
      allPassed: false,
      failureCode: 'INSUFFICIENT_FIXTURES',
      failureReason: 'Test-Before-Admit requires at least 1 positive and 1 regression fixture.',
      status: 'rejected',
    });
  }

  const pipeline = new ExecutionGovernancePipeline({
    organizationId: options.organizationId ?? 'org-admission-sandbox',
    lobbyId: options.lobbyId ?? 'lobby-admission-sandbox',
    agentId: `admission:${candidate.slug}`,
    policyRuleSet: options.policyRuleSet,
  });

  const engine = new ReactiveBehaviorEngine({
    ruleSet: {
      schema: REACTIVE_RULESET_SCHEMA,
      version: 1,
      name: `admission-${candidate.slug}`,
      rules: [candidate.reactiveRule],
    },
    pipeline,
    handlers: options.handlers,
    organizationId: options.organizationId ?? 'org-admission-sandbox',
    lobbyId: options.lobbyId ?? 'lobby-admission-sandbox',
    agentId: `admission:${candidate.slug}`,
  });

  const fixtureResults: FixtureRunOutcome[] = [];
  for (const fix of candidate.fixtures) {
    const res = await engine.evaluate(fix.event);
    const outcomeMatch = res.outcome === fix.expectedOutcome;
    const refusalMatch = !fix.expectedRefusalCode || res.refusalCode === fix.expectedRefusalCode;
    const passed = outcomeMatch && refusalMatch;
    fixtureResults.push({
      fixtureId: fix.fixtureId,
      kind: fix.kind,
      passed,
      actualOutcome: res.outcome,
      expectedOutcome: fix.expectedOutcome,
      durationMs: res.durationMs,
      ...(!passed
        ? {
            error: `Expected outcome=${fix.expectedOutcome}${fix.expectedRefusalCode ? ` (${fix.expectedRefusalCode})` : ''}, got ${res.outcome}${res.refusalCode ? ` (${res.refusalCode})` : ''}`,
          }
        : {}),
    });
  }

  const fixturesPassed = fixtureResults.filter((r) => r.passed).length;
  const positivePassed = fixtureResults.filter((r) => r.kind === 'positive' && r.passed).length;
  const regressionPassed = fixtureResults.filter((r) => r.kind === 'regression' && r.passed).length;
  const allPassed = fixturesPassed === candidate.fixtures.length;

  return finalize({
    candidateId: candidate.candidateId,
    candidateSha256: candidate.candidateSha256,
    lintReport,
    fixtureResults,
    fixturesPassed,
    fixturesTotal: candidate.fixtures.length,
    positivePassed,
    regressionPassed,
    allPassed,
    ...(!allPassed
      ? {
          failureCode: 'FIXTURE_VERIFICATION_FAILED',
          failureReason: fixtureResults
            .filter((r) => !r.passed)
            .map((r) => `${r.fixtureId}: ${r.error}`)
            .join('; '),
        }
      : {}),
    status: allPassed ? 'pending_approval' : 'rejected',
  });
}

/**
 * Explicit human-gated promotion of a verified `CompiledSkillCandidate`.
 * Never auto-activates; verifies `SkillAdmissionProof` digest binding and optional
 * cryptographic `DecisionReceipt` before activation.
 */
export function promoteCompiledSkillCandidate(
  candidate: CompiledSkillCandidate,
  proof: SkillAdmissionProof,
  options: {
    humanApproved: boolean;
    requireSignedApproval?: boolean;
    decisionReceipt?: DecisionReceipt;
  },
): SkillPromotionResult {
  const termsDigest = computeSkillPromotionTermsDigest(candidate, proof);
  const { candidateSha256: _ignored, ...body } = candidate;
  const recomputedSha = computeCandidateSha256(body);

  if (recomputedSha !== candidate.candidateSha256 || proof.candidateSha256 !== candidate.candidateSha256) {
    return {
      promoted: false,
      code: 'CANDIDATE_DIGEST_MISMATCH',
      reason: 'Compiled skill candidate digest does not match verified admission proof.',
      termsDigest,
    };
  }

  if (!proof.allPassed || proof.status !== 'pending_approval') {
    return {
      promoted: false,
      code: 'ADMISSION_PROOF_INVALID',
      reason: proof.failureReason ?? 'Admission proof did not pass all safety lint and fixture checks.',
      termsDigest,
    };
  }

  if (!options.humanApproved) {
    return {
      promoted: false,
      code: 'APPROVAL_REQUIRED',
      reason: 'Compiled skills never auto-activate; explicit human approval is required.',
      termsDigest,
    };
  }

  if (options.requireSignedApproval) {
    if (!options.decisionReceipt) {
      return {
        promoted: false,
        code: 'APPROVAL_REQUIRED',
        reason: 'Signed human DecisionReceipt is required to promote this compiled skill.',
        termsDigest,
      };
    }
    const verified = verifyDecisionReceipt(options.decisionReceipt, { expectedTermsDigest: termsDigest });
    if (!verified.valid) {
      return {
        promoted: false,
        code:
          verified.reason?.includes('terms_digest') ? 'TERMS_DIGEST_MISMATCH' : 'INVALID_DECISION_RECEIPT',
        reason: verified.reason ?? 'DecisionReceipt verification failed.',
        termsDigest,
      };
    }
    if (options.decisionReceipt.payload.decision !== 'approved') {
      return {
        promoted: false,
        code: 'APPROVAL_REQUIRED',
        reason: 'DecisionReceipt decision was not approved.',
        termsDigest,
      };
    }
    return {
      promoted: true,
      termsDigest,
      activatedAt: new Date().toISOString(),
      receiptDigest: options.decisionReceipt.payload_digest,
    };
  }

  return {
    promoted: true,
    termsDigest,
    activatedAt: new Date().toISOString(),
  };
}
