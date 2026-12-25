// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Adaptive Delivery Workflows (`@agent-os-protocol/protocol-core`, Phase 44 Sprint 44.0.4 + 44.0.5).
 *
 * Four selectable delivery tracks per Thread or Phase:
 *  - `express-fix`        — Low ceremony while preserving mandatory repository verification & authorization
 *  - `prototype`          — Rapid scoped exploration strictly isolated from production branches
 *  - `feature-bolt`       — Structured multi-unit fan-out across real Threads/worktrees & Sprint cards
 *  - `production-release` — Full Inception -> Plan Approval (DecisionReceipt) -> Construction -> Operations
 *
 * Security & durability guarantees:
 *  - Exclusive file lock + Compare-And-Swap (`stateRevision` fencing) + fsynced atomic rename
 *    (`WORKFLOW_CONFLICT_CAS` refuses stale-store overwrites).
 *  - Plan Approval Gate verifies real signed `DecisionReceipt` against authoritative server/workspace
 *    trusted keys (`requireTrustedSigner: true`), bound to exact `{ workflowId, workspaceScope,
 *    repository, linkedThreadId, authorizationPlane, track, planRevision, scopeDigest }`,
 *    authenticated approver identity, freshness/expiry, revocation, and persistent single-use replay.
 *  - Automatic plan-approval invalidation (`PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE`) on ANY
 *    scope change after approval, marking prior active work as `superseded` for safe stop/reconciliation.
 *  - Mandatory real dispatcher on Construction fan-out (`WORKFLOW_DISPATCHER_REQUIRED`) with durable
 *    pre-dispatch intent journal and crash reconciliation — never synthesizes fake IDs or marks
 *    failed dispatches as dispatched.
 *  - Evidence-backed Operations Gate (`OPERATIONS_GATE_BLOCKED`) verifying exact 40-char commit SHA,
 *    real test run exit codes covering mandatory repository verification commands, real CI check
 *    status, and real PR status — never trusting raw caller booleans.
 *  - Idempotent opt-in Retrospective sanitizing title, summary, and lessons and writing approved
 *    Living Memory at most once; supports explicit rejection.
 */

import { createHash, randomUUID, type KeyObject } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  computeRequestTermsDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from './decision-receipts.js';
import { redactSensitiveText } from './guardrails.js';

export const DELIVERY_WORKFLOW_SCHEMA_VERSION = 'phase44.delivery-workflow.v2' as const;
export const PLAN_APPROVAL_INVALIDATED_CODE = 'PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE' as const;
export const PLAN_APPROVAL_REQUIRED_CODE = 'PLAN_APPROVAL_REQUIRED' as const;
export const OPERATIONS_GATE_BLOCKED_CODE = 'OPERATIONS_GATE_BLOCKED' as const;
export const WORKFLOW_NOT_FOUND_CODE = 'WORKFLOW_NOT_FOUND' as const;
export const WORKFLOW_CONFLICT_CAS_CODE = 'WORKFLOW_CONFLICT_CAS' as const;
export const WORKFLOW_DISPATCHER_REQUIRED_CODE = 'WORKFLOW_DISPATCHER_REQUIRED' as const;
export const WORKFLOW_DISPATCH_FAILED_CODE = 'WORKFLOW_DISPATCH_FAILED' as const;
export const WORKFLOW_RECEIPT_REPLAYED_CODE = 'WORKFLOW_RECEIPT_REPLAYED' as const;
export const WORKFLOW_RECEIPT_EXPIRED_CODE = 'WORKFLOW_RECEIPT_EXPIRED' as const;
export const WORKFLOW_AUTHORITY_REVOKED_CODE = 'WORKFLOW_AUTHORITY_REVOKED' as const;
export const WORKFLOW_APPROVER_MISMATCH_CODE = 'WORKFLOW_APPROVER_MISMATCH' as const;
export const WORKFLOW_WORKSPACE_MISMATCH_CODE = 'WORKFLOW_WORKSPACE_MISMATCH' as const;
export const WORKFLOW_NO_TRUSTED_SIGNERS_CODE = 'NO_TRUSTED_SIGNERS_CONFIGURED' as const;
export const WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE = 'WORKFLOW_UNIT_EVIDENCE_REQUIRED' as const;
export const WORKFLOW_EXECUTOR_WORKSPACE_MISMATCH_CODE = 'WORKFLOW_EXECUTOR_WORKSPACE_MISMATCH' as const;
export const WORKFLOW_EXECUTOR_PERMISSION_DENIED_CODE = 'WORKFLOW_EXECUTOR_PERMISSION_DENIED' as const;
export const WORKFLOW_PROTOTYPE_PRODUCTION_FORBIDDEN_CODE = 'WORKFLOW_PROTOTYPE_PRODUCTION_FORBIDDEN' as const;
export const WORKFLOW_RETROSPECTIVE_REJECTED_CODE = 'WORKFLOW_RETROSPECTIVE_REJECTED' as const;

export const DEFAULT_APPROVAL_RECEIPT_MAX_AGE_MS = 5 * 60_000;
export const DEFAULT_APPROVAL_CLOCK_SKEW_MS = 30_000;
const GIT_SHA_RE = /^[0-9a-f]{40}$/i;
const PROTECTED_BRANCH_RE = /^(?:refs\/heads\/)?(?:main|master|production|prod|release\/.+)$/i;

export type DeliveryTrackId = 'express-fix' | 'prototype' | 'feature-bolt' | 'production-release';
export type DeliveryStageId = 'inception' | 'plan-approval' | 'construction' | 'operations' | 'completed';
export type WorkflowAuthorizationPlane = 'hosted' | 'desktop';
export type WorkflowVisibility = 'public' | 'private';
export type WorkflowExecutionLifecycleState =
  | 'queued'
  | 'acknowledged'
  | 'running'
  | 'succeeded'
  | 'failed';

export interface DeliveryTrackSpec {
  id: DeliveryTrackId;
  label: string;
  description: string;
  ceremonyLevel: 'low' | 'medium' | 'high';
  requiresPlanApprovalReceipt: boolean;
  requiresCiGreen: boolean;
  requiresTestsPassed: boolean;
  requiresPrReadiness: boolean;
  productionEligible: boolean;
  isolationBoundary: 'production-eligible' | 'non-production-prototype';
}

export const DELIVERY_TRACKS: Readonly<Record<DeliveryTrackId, DeliveryTrackSpec>> = {
  'express-fix': {
    id: 'express-fix',
    label: 'Express Fix',
    description:
      'Low-ceremony targeted fix preserving mandatory repository verification checks and signed authorization.',
    ceremonyLevel: 'low',
    requiresPlanApprovalReceipt: true,
    requiresCiGreen: false,
    requiresTestsPassed: true,
    requiresPrReadiness: false,
    productionEligible: true,
    isolationBoundary: 'production-eligible',
  },
  prototype: {
    id: 'prototype',
    label: 'Prototype',
    description:
      'Rapid scoped exploration strictly isolated from production branches with mandatory test verification.',
    ceremonyLevel: 'low',
    requiresPlanApprovalReceipt: true,
    requiresCiGreen: false,
    requiresTestsPassed: true,
    requiresPrReadiness: false,
    productionEligible: false,
    isolationBoundary: 'non-production-prototype',
  },
  'feature-bolt': {
    id: 'feature-bolt',
    label: 'Feature Bolt',
    description:
      'Structured feature delivery fanning out scoped work units into real Threads/worktrees and Sprint cards.',
    ceremonyLevel: 'medium',
    requiresPlanApprovalReceipt: true,
    requiresCiGreen: true,
    requiresTestsPassed: true,
    requiresPrReadiness: true,
    productionEligible: true,
    isolationBoundary: 'production-eligible',
  },
  'production-release': {
    id: 'production-release',
    label: 'Production Release',
    description:
      'Full Inception -> Signed Plan Approval Gate -> Real Construction Fan-Out -> Evidence-Backed Operations Gate.',
    ceremonyLevel: 'high',
    requiresPlanApprovalReceipt: true,
    requiresCiGreen: true,
    requiresTestsPassed: true,
    requiresPrReadiness: true,
    productionEligible: true,
    isolationBoundary: 'production-eligible',
  },
};

export function isValidDeliveryTrack(value: unknown): value is DeliveryTrackId {
  return value === 'express-fix' || value === 'prototype' || value === 'feature-bolt' || value === 'production-release';
}

export interface UnitExecutionEvidence {
  verifiedBy: 'desktop-worktree' | 'hosted-task' | 'hosted-run' | 'ci-check-run';
  verifiedAt: string;
  /** Terminal execution lifecycle verdict; completion requires `'succeeded'`. */
  executionState: WorkflowExecutionLifecycleState;
  linkedThreadId?: string;
  linkedSprintCardId?: string;
  linkedRunId?: string;
  executorId?: string;
  executorWorkspacePath?: string;
  executorPermissionVerified?: boolean;
  commitSha?: string;
  artifactDigest?: string;
  summary?: string;
}

export interface DeliveryWorkUnit {
  unitId: string;
  title: string;
  scopeSummary: string;
  assignedAgent?: string;
  providerId?: string;
  modelId?: string;
  status: 'planned' | 'pending_dispatch' | 'dispatched' | 'in_progress' | 'completed' | 'failed' | 'superseded';
  /** Granular execution lifecycle state distinct from dispatch acceptance (`queued` | `acknowledged` | `running` | `succeeded` | `failed`). */
  executionState?: WorkflowExecutionLifecycleState;
  linkedThreadId?: string;
  linkedSprintCardId?: string;
  linkedRunId?: string;
  executorId?: string;
  executorWorkspacePath?: string;
  worktreeBranch?: string;
  worktreePath?: string;
  /** Deterministic idempotency key (`${workflowId}:rev${planRevision}:${unitId}`) preventing duplicate runs. */
  idempotencyKey?: string;
  dispatchCount: number;
  lastDispatchError?: string;
  completionEvidence?: UnitExecutionEvidence;
  providerHistory: Array<{ providerId: string; modelId?: string; transitionedAt: string }>;
  updatedAt: string;
}

export interface DispatchJournalEntry {
  idempotencyKey: string;
  unitId: string;
  planRevision: number;
  state: 'pending_dispatch' | 'dispatched' | 'failed' | 'superseded';
  executionState?: WorkflowExecutionLifecycleState;
  linkedThreadId?: string;
  linkedSprintCardId?: string;
  linkedRunId?: string;
  executorId?: string;
  executorWorkspacePath?: string;
  worktreeBranch?: string;
  worktreePath?: string;
  error?: string;
  startedAt: string;
  updatedAt: string;
}

export interface InceptionBrief {
  repoSummary: string;
  affectedPaths: string[];
  risks: string[];
  acceptanceChecks: string[];
  verificationCommands: string[];
  /** Immutable mandatory baseline repository verification commands that no track or scope edit may strip. */
  mandatoryVerificationCommands?: string[];
  brownfieldGrounded: boolean;
  repoFilesSampled?: number;
  brownfieldNotes?: string;
  createdAt: string;
}

export interface PlanApprovalState {
  status: 'pending' | 'approved' | 'invalidated';
  approvedRevision: number | null;
  approvedScopeDigest: string | null;
  termsDigest: string | null;
  receiptDigest: string | null;
  signerId: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  invalidatedAt: string | null;
  invalidatedCode: typeof PLAN_APPROVAL_INVALIDATED_CODE | null;
  invalidatedReason: string | null;
}

export interface VerifiedTestRunEvidence {
  command: string;
  exitCode: number;
  commitSha: string;
  executedAt: string;
  verifiedBy: 'desktop-runner' | 'hosted-run' | 'ci-check-run';
  outputDigest: string;
  durationMs?: number;
  /** Authoritative mapping source proving the exact command actually executed (mandatory for `ci-check-run`). */
  mappingSource?: 'desktop-runner-direct' | 'hosted-run-direct' | 'github-actions-workflow-at-sha';
  /** Repository workflow file path at `commitSha` proving this check executed `command`. */
  workflowPath?: string;
  /** SHA-256 hex digest of the workflow file content at `commitSha`. */
  workflowDigest?: string;
  /** Workflow job ID whose active step executes `command`. */
  jobId?: string;
  /** Exact GitHub check-run name matched to `jobId`. */
  checkRunName?: string;
  /** Numeric GitHub check-run ID when reported by GitHub API. */
  checkRunId?: number;
}

export interface VerifiedCiCheckEvidence {
  commitSha: string;
  status: 'success' | 'failure' | 'pending' | 'unknown';
  checkCount: number;
  failedChecks?: string[];
  url?: string;
  fetchedAt: string;
  verifiedSource: 'github-api' | 'local-ci-verifier';
}

export interface VerifiedPrEvidence {
  prUrl: string;
  prNumber?: number;
  headSha: string;
  baseBranch: string;
  state: 'open' | 'merged' | 'closed';
  mergeable: boolean;
  fetchedAt: string;
  verifiedSource: 'github-api' | 'workbench-publisher';
}

export interface OperationsEvidenceInput {
  targetCommitSha: string;
  testRuns: VerifiedTestRunEvidence[];
  ciCheck?: VerifiedCiCheckEvidence | null;
  prStatus?: VerifiedPrEvidence | null;
  retrospectiveDraft?: string;
  lessons?: string[];
}

export interface OperationsReadinessReport {
  targetCommitSha: string;
  testsPassed: boolean;
  ciGreen: boolean;
  prReady: boolean;
  prUrl?: string;
  commitSha?: string;
  testRuns: VerifiedTestRunEvidence[];
  ciCheck?: VerifiedCiCheckEvidence | null;
  prStatus?: VerifiedPrEvidence | null;
  evaluatedAt: string;
  passed: boolean;
  blockers: string[];
}

export interface RetrospectiveProposal {
  proposalId: string;
  title: string;
  sanitizedSummary: string;
  lessons: string[];
  optInRequired: true;
  autoSaved: false;
  decision: 'pending' | 'accepted' | 'rejected';
  accepted: boolean;
  acceptedAt: string | null;
  acceptedBy: string | null;
  rejectedAt: string | null;
  rejectedBy: string | null;
  rejectedReason: string | null;
  savedMemoryId: string | null;
  redactionsApplied: number;
  createdAt: string;
}

export interface DeliveryWorkflowRecord {
  schemaVersion: typeof DELIVERY_WORKFLOW_SCHEMA_VERSION;
  workflowId: string;
  workspaceScope: string;
  repository?: string;
  authorizationPlane: WorkflowAuthorizationPlane;
  visibility: WorkflowVisibility;
  createdBy: string;
  title: string;
  track: DeliveryTrackId;
  stage: DeliveryStageId;
  linkedThreadId?: string;
  linkedPhaseId?: string;
  planRevision: number;
  scopeDigest: string;
  stateRevision: number;
  inception: InceptionBrief;
  units: DeliveryWorkUnit[];
  dispatchJournal: DispatchJournalEntry[];
  planApproval: PlanApprovalState;
  operations: OperationsReadinessReport | null;
  retrospective: RetrospectiveProposal | null;
  createdAt: string;
  updatedAt: string;
}

/** Deliberately redacted public projection — never exposes private plans, paths, units, receipts, or retrospectives. */
export interface PublicRedactedWorkflowSummary {
  workflowId: string;
  track: DeliveryTrackId;
  stage: DeliveryStageId;
  planRevision: number;
  unitCount: number;
  completedUnitCount: number;
  approvalStatus: PlanApprovalState['status'];
  productionEligible: boolean;
  updatedAt: string;
  publicRedacted: true;
}

export function redactWorkflowForPublic(wf: DeliveryWorkflowRecord): PublicRedactedWorkflowSummary {
  return {
    workflowId: wf.workflowId,
    track: wf.track,
    stage: wf.stage,
    planRevision: wf.planRevision,
    unitCount: wf.units.length,
    completedUnitCount: wf.units.filter((u) => u.status === 'completed').length,
    approvalStatus: wf.planApproval.status,
    productionEligible: DELIVERY_TRACKS[wf.track].productionEligible,
    updatedAt: wf.updatedAt,
    publicRedacted: true,
  };
}

export type DeliveryWorkflowErrorCode =
  | typeof PLAN_APPROVAL_INVALIDATED_CODE
  | typeof PLAN_APPROVAL_REQUIRED_CODE
  | typeof OPERATIONS_GATE_BLOCKED_CODE
  | typeof WORKFLOW_NOT_FOUND_CODE
  | typeof WORKFLOW_CONFLICT_CAS_CODE
  | typeof WORKFLOW_DISPATCHER_REQUIRED_CODE
  | typeof WORKFLOW_DISPATCH_FAILED_CODE
  | typeof WORKFLOW_RECEIPT_REPLAYED_CODE
  | typeof WORKFLOW_RECEIPT_EXPIRED_CODE
  | typeof WORKFLOW_AUTHORITY_REVOKED_CODE
  | typeof WORKFLOW_APPROVER_MISMATCH_CODE
  | typeof WORKFLOW_WORKSPACE_MISMATCH_CODE
  | typeof WORKFLOW_NO_TRUSTED_SIGNERS_CODE
  | typeof WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE
  | typeof WORKFLOW_EXECUTOR_WORKSPACE_MISMATCH_CODE
  | typeof WORKFLOW_EXECUTOR_PERMISSION_DENIED_CODE
  | typeof WORKFLOW_PROTOTYPE_PRODUCTION_FORBIDDEN_CODE
  | typeof WORKFLOW_RETROSPECTIVE_REJECTED_CODE
  | 'INVALID_DECISION_RECEIPT'
  | 'WORKFLOW_INVALID_INPUT';

export class DeliveryWorkflowError extends Error {
  constructor(
    public readonly code: DeliveryWorkflowErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'DeliveryWorkflowError';
  }
}

export function computeWorkflowScopeDigest(params: {
  workflowId: string;
  workspaceScope: string;
  repository?: string;
  linkedThreadId?: string;
  authorizationPlane: WorkflowAuthorizationPlane;
  track: DeliveryTrackId;
  title: string;
  affectedPaths: readonly string[];
  acceptanceChecks?: readonly string[];
  units: ReadonlyArray<Pick<DeliveryWorkUnit, 'unitId' | 'title' | 'scopeSummary'>>;
  verificationCommands: readonly string[];
}): string {
  const canonical = JSON.stringify({
    workflowId: params.workflowId,
    workspaceScope: params.workspaceScope.trim(),
    repository: params.repository?.trim() ?? null,
    linkedThreadId: params.linkedThreadId?.trim() ?? null,
    authorizationPlane: params.authorizationPlane,
    track: params.track,
    title: params.title.trim(),
    affectedPaths: [...params.affectedPaths].map((p) => p.trim()).sort(),
    acceptanceChecks: [...(params.acceptanceChecks ?? [])].map((c) => c.trim()),
    units: params.units.map((u) => ({
      unitId: u.unitId,
      title: u.title.trim(),
      scopeSummary: u.scopeSummary.trim(),
    })),
    verificationCommands: [...params.verificationCommands].map((c) => c.trim()),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function computeWorkflowPlanApprovalTermsDigest(
  workflow: Pick<
    DeliveryWorkflowRecord,
    'workflowId' | 'workspaceScope' | 'repository' | 'linkedThreadId' | 'authorizationPlane' | 'title' | 'track' | 'planRevision' | 'scopeDigest'
  >,
): string {
  return computeRequestTermsDigest({
    title: `Approve Delivery Plan: ${workflow.title}`,
    category: 'delivery_plan_approval',
    terms: {
      workflowId: workflow.workflowId,
      workspaceScope: workflow.workspaceScope,
      repository: workflow.repository ?? null,
      linkedThreadId: workflow.linkedThreadId ?? null,
      authorizationPlane: workflow.authorizationPlane,
      track: workflow.track,
      planRevision: workflow.planRevision,
      scopeDigest: workflow.scopeDigest,
    },
  });
}

/**
 * Generates repository-grounded brownfield Inception metadata from real sampled file paths
 * and package/repo scripts (never substituting a branch name as an affected path).
 */
export function buildBrownfieldInception(input: {
  title: string;
  track: DeliveryTrackId;
  repoName?: string;
  branch?: string;
  repoPaths: readonly string[];
  packageScripts?: Record<string, string>;
  requestedPaths?: readonly string[];
  requestedRisks?: readonly string[];
  requestedChecks?: readonly string[];
  requestedVerificationCommands?: readonly string[];
}): {
  repoSummary: string;
  affectedPaths: string[];
  risks: string[];
  acceptanceChecks: string[];
  verificationCommands: string[];
  mandatoryVerificationCommands: string[];
  units: Array<{ unitId: string; title: string; scopeSummary: string }>;
  brownfieldGrounded: boolean;
  repoFilesSampled: number;
} {
  const cleanTitle = String(input.title ?? '').trim() || 'Adaptive delivery task';
  const normalizedRepoPaths = input.repoPaths
    .map((p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim())
    .filter((p) => p.length > 0 && !p.startsWith('.git/') && p !== '.git');

  // Filter requested paths to ensure branch names or traversal tokens are never treated as file paths
  const branchToken = String(input.branch ?? '').trim();
  const explicitPaths = (input.requestedPaths ?? [])
    .map((p) => String(p ?? '').replace(/\\/g, '/').trim())
    .filter((p) => p.length > 0 && !p.includes('..') && p !== branchToken);

  const tokens = cleanTitle
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);

  let affectedPaths = explicitPaths;
  if (affectedPaths.length === 0 && normalizedRepoPaths.length > 0) {
    const scored = normalizedRepoPaths
      .map((p) => {
        const lower = p.toLowerCase();
        const hits = tokens.reduce((acc, t) => acc + (lower.includes(t) ? 1 : 0), 0);
        return { p, hits };
      })
      .sort((a, b) => b.hits - a.hits || a.p.localeCompare(b.p));
    const matched = scored.filter((s) => s.hits > 0).slice(0, 8).map((s) => s.p);
    affectedPaths = matched.length > 0 ? matched : normalizedRepoPaths.slice(0, 6);
  }

  const scripts = input.packageScripts ?? {};
  const detectedCmds: string[] = [];
  for (const key of ['typecheck', 'test', 'verify-all', 'build', 'lint']) {
    if (typeof scripts[key] === 'string' && scripts[key]!.trim()) {
      detectedCmds.push(`npm run ${key}`);
    }
  }
  const mandatoryDefaults = detectedCmds.length > 0 ? detectedCmds.slice(0, 3) : ['npm test'];
  const mandatoryVerificationCommands = mandatoryDefaults.slice(0, 1);
  const verificationCommands =
    input.requestedVerificationCommands && input.requestedVerificationCommands.length > 0
      ? Array.from(new Set([...mandatoryVerificationCommands, ...input.requestedVerificationCommands.map((c) => c.trim()).filter(Boolean)]))
      : mandatoryDefaults;

  const trackSpec = DELIVERY_TRACKS[input.track];
  const risks =
    input.requestedRisks && input.requestedRisks.length > 0
      ? input.requestedRisks.map((r) => r.trim()).filter(Boolean)
      : [
          ...(input.track === 'prototype'
            ? ['Non-production prototype track: keep isolated from main/production branches.']
            : ['Verify backward compatibility and authorization boundaries on modified modules.']),
          ...(affectedPaths.length === 0
            ? ['Repository file index was empty or unconnected — confirm exact affected paths before plan approval.']
            : [`Scope touches ${affectedPaths.length} repository path(s); scope changes invalidate prior plan approval.`]),
        ];

  const acceptanceChecks =
    input.requestedChecks && input.requestedChecks.length > 0
      ? input.requestedChecks.map((c) => c.trim()).filter(Boolean)
      : [
          `Signed DecisionReceipt approval bound to exact planRevision & scopeDigest.`,
          `All mandatory verification commands pass on target commit SHA: ${verificationCommands.join(', ')}.`,
          ...(trackSpec.requiresCiGreen ? ['Authorized CI checks green on exact target commit SHA.'] : []),
          ...(trackSpec.requiresPrReadiness ? ['PR head SHA matches verified commit SHA and target branch policy.'] : []),
        ];

  const groupedDirs = Array.from(
    new Set(
      affectedPaths.map((p) => {
        const parts = p.split('/');
        return parts.length > 1 ? parts.slice(0, Math.min(2, parts.length - 1)).join('/') : p;
      }),
    ),
  );

  const units =
    groupedDirs.length > 1 && (input.track === 'feature-bolt' || input.track === 'production-release')
      ? groupedDirs.slice(0, 4).map((dir, idx) => ({
          unitId: `unit_${idx + 1}`,
          title: `${cleanTitle} — ${dir}`,
          scopeSummary: `Implement and test scoped changes under ${dir} (${affectedPaths.filter((p) => p.startsWith(dir)).join(', ') || dir}).`,
        }))
      : [
          {
            unitId: 'unit_1',
            title: `Implement ${cleanTitle}`,
            scopeSummary:
              affectedPaths.length > 0
                ? `Apply scoped changes across ${affectedPaths.slice(0, 5).join(', ')} and verify with ${verificationCommands.join(' && ')}.`
                : `Execute scoped ${trackSpec.label} changes and verify with ${verificationCommands.join(' && ')}.`,
          },
        ];

  const repoLabel = input.repoName || 'active repository';
  const repoSummary =
    normalizedRepoPaths.length > 0
      ? `Brownfield inception on ${repoLabel} (${normalizedRepoPaths.length} file(s) inspected; ${affectedPaths.length} scoped path(s); ${trackSpec.label} track).`
      : `Scoped inception for "${cleanTitle}" on ${repoLabel} (${trackSpec.label} track).`;

  return {
    repoSummary,
    affectedPaths,
    risks,
    acceptanceChecks,
    verificationCommands,
    mandatoryVerificationCommands,
    units,
    brownfieldGrounded: normalizedRepoPaths.length > 0,
    repoFilesSampled: normalizedRepoPaths.length,
  };
}

interface WorkflowStateFile {
  schemaVersion: typeof DELIVERY_WORKFLOW_SCHEMA_VERSION;
  stateRevision: number;
  updatedAt: string;
  consumedReceiptDigests: string[];
  workflows: DeliveryWorkflowRecord[];
}

export interface CreateWorkflowInput {
  workflowId?: string;
  workspaceScope: string;
  repository?: string;
  authorizationPlane: WorkflowAuthorizationPlane;
  visibility?: WorkflowVisibility;
  createdBy: string;
  title: string;
  track: DeliveryTrackId;
  linkedThreadId?: string;
  linkedPhaseId?: string;
  repoSummary: string;
  affectedPaths: string[];
  risks?: string[];
  acceptanceChecks?: string[];
  verificationCommands?: string[];
  /** Mandatory repository baseline verification commands that express-fix cannot waive. */
  mandatoryVerificationCommands?: string[];
  brownfieldGrounded?: boolean;
  repoFilesSampled?: number;
  brownfieldNotes?: string;
  units: Array<{
    unitId?: string;
    title: string;
    scopeSummary: string;
    assignedAgent?: string;
    providerId?: string;
    modelId?: string;
  }>;
}

export interface ApprovePlanOptions {
  decisionReceipt: DecisionReceipt;
  /** Authoritative trusted signer keys resolved from server/workspace policy (NEVER caller body). */
  trustedPublicKeys: ReadonlyArray<KeyObject | string>;
  /** Authenticated approver identity resolved from server/workspace auth (NEVER caller body). */
  authenticatedApproverId: string;
  /** Expected workspace scope (defaults to workflow.workspaceScope; cross-workspace refuses). */
  expectedWorkspaceScope?: string;
  /** Expected authorization plane (defaults to workflow.authorizationPlane). */
  expectedAuthorizationPlane?: WorkflowAuthorizationPlane;
  /** Optional expected request_id / server nonce binding. */
  expectedRequestId?: string;
  /** Optional clock seam for deterministic expiry tests. */
  nowMs?: number;
  /** Maximum accepted receipt age in ms (default 5 min). */
  maxReceiptAgeMs?: number;
  /** Optional revocation check (e.g. live member/signer revocation lookup). */
  isAuthorityRevoked?: (info: { approverId: string; signerId: string; signerPublicKey?: string }) => Promise<boolean> | boolean;
  /** Optional CAS expected stateRevision. */
  expectedStateRevision?: number;
}

export interface ConstructionUnitDispatchResult {
  linkedThreadId: string;
  linkedSprintCardId: string;
  /** Authoritative execution run/dispatch ID proving a real tracked runtime handoff exists. */
  linkedRunId: string;
  /** Observed execution lifecycle state (`queued` | `acknowledged` | `running` | `succeeded`; `'failed'` aborts dispatch). */
  executionState?: WorkflowExecutionLifecycleState;
  executorId?: string;
  executorWorkspacePath?: string;
  worktreeBranch?: string;
  worktreePath?: string;
}

export type ConstructionUnitDispatcher = (
  unit: DeliveryWorkUnit,
  context: { workflow: DeliveryWorkflowRecord; idempotencyKey: string },
) => Promise<ConstructionUnitDispatchResult> | ConstructionUnitDispatchResult;

export type ConstructionUnitReconciler = (
  unit: DeliveryWorkUnit,
  entry: DispatchJournalEntry,
  workflow: DeliveryWorkflowRecord,
) => Promise<ConstructionUnitDispatchResult | null> | ConstructionUnitDispatchResult | null;

const MAX_CONSUMED_RECEIPT_DIGESTS = 4096;
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_ATTEMPTS = 120;

function sleepSync(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/**
 * Transactional, restart-safe atomic store backing `agent-os/workflow-state.json` (Desktop & CLI)
 * as well as serialized Hosted state. Enforces exclusive file lock + CAS stateRevision fencing
 * so stale store instances never overwrite newer revisions.
 */
export class DeliveryWorkflowStore {
  private readonly stateFilePath: string | null;
  private stateRevision = 0;
  private workflows = new Map<string, DeliveryWorkflowRecord>();
  private consumedReceiptDigests = new Set<string>();

  constructor(
    options: {
      stateFilePath?: string | null;
      initialWorkflows?: DeliveryWorkflowRecord[];
      initialStateRevision?: number;
      initialConsumedReceiptDigests?: string[];
    } = {},
  ) {
    this.stateFilePath = options.stateFilePath ? resolve(options.stateFilePath) : null;
    if (this.stateFilePath && existsSync(this.stateFilePath)) {
      this.loadFromDisk();
    } else {
      this.stateRevision = Number(options.initialStateRevision ?? 0);
      for (const d of options.initialConsumedReceiptDigests ?? []) {
        this.consumedReceiptDigests.add(String(d).toLowerCase());
      }
      if (Array.isArray(options.initialWorkflows)) {
        for (const wf of options.initialWorkflows) {
          this.workflows.set(wf.workflowId, structuredClone(wf));
        }
      }
    }
  }

  getStateRevision(): number {
    return this.stateRevision;
  }

  getConsumedReceiptDigests(): string[] {
    return [...this.consumedReceiptDigests];
  }

  private loadFromDisk(): void {
    if (!this.stateFilePath || !existsSync(this.stateFilePath)) return;
    const parsed = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as Partial<WorkflowStateFile>;
    this.workflows.clear();
    this.consumedReceiptDigests.clear();
    this.stateRevision = Number(parsed.stateRevision || 0);
    for (const d of Array.isArray(parsed.consumedReceiptDigests) ? parsed.consumedReceiptDigests : []) {
      this.consumedReceiptDigests.add(String(d).toLowerCase());
    }
    for (const wf of Array.isArray(parsed.workflows) ? parsed.workflows : []) {
      this.workflows.set(wf.workflowId, wf);
    }
  }

  reload(): void {
    this.loadFromDisk();
  }

  private withFileLock<T>(fn: () => T): T {
    if (!this.stateFilePath) return fn();
    mkdirSync(dirname(this.stateFilePath), { recursive: true });
    const lockPath = `${this.stateFilePath}.lock`;
    let acquired = false;
    for (let attempt = 0; attempt < LOCK_RETRY_ATTEMPTS; attempt += 1) {
      try {
        const fd = openSync(lockPath, 'wx', 0o600);
        try {
          writeSync(fd, `${process.pid}:${Date.now()}:${randomUUID().slice(0, 8)}`, 0, 'utf8');
        } finally {
          closeSync(fd);
        }
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw err;
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          // lock released concurrently
          continue;
        }
        sleepSync(15);
      }
    }
    if (!acquired) {
      throw new DeliveryWorkflowError(WORKFLOW_CONFLICT_CAS_CODE, 'Could not acquire workflow state lock before timeout.');
    }
    try {
      return fn();
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        // best effort
      }
    }
  }

  /**
   * Executes a synchronous state transition with exclusive lock + Compare-And-Swap verification
   * + rollback on persistence I/O failure.
   *
   * When `workflowId` is provided, `expectedStateRevision` is checked against THAT workflow's own
   * monotonic `wf.stateRevision` (so mutating Workflow B never bricks Workflow A's CAS!).
   * Disk-level stale-instance detection still refuses overwriting concurrent disk writes.
   */
  private runTransaction<T>(
    expectedStateRevision: number | undefined,
    mutator: () => T,
    casWorkflowId?: string,
  ): T {
    return this.withFileLock(() => {
      const priorKnownRevision = this.stateRevision;
      if (this.stateFilePath && existsSync(this.stateFilePath)) {
        const parsed = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as Partial<WorkflowStateFile>;
        const diskRevision = Number(parsed.stateRevision || 0);
        if (diskRevision !== priorKnownRevision) {
          throw new DeliveryWorkflowError(
            WORKFLOW_CONFLICT_CAS_CODE,
            `Stale workflow store revision ${priorKnownRevision} conflicts with persisted revision ${diskRevision}. Reload and retry.`,
          );
        }
      }
      if (expectedStateRevision !== undefined) {
        if (casWorkflowId) {
          const targetWf = this.workflows.get(casWorkflowId);
          if (targetWf && expectedStateRevision !== targetWf.stateRevision && expectedStateRevision !== this.stateRevision) {
            throw new DeliveryWorkflowError(
              WORKFLOW_CONFLICT_CAS_CODE,
              `Expected workflow "${casWorkflowId}" stateRevision ${expectedStateRevision} does not match current revision ${targetWf.stateRevision}.`,
            );
          }
        } else if (expectedStateRevision !== this.stateRevision) {
          throw new DeliveryWorkflowError(
            WORKFLOW_CONFLICT_CAS_CODE,
            `Expected stateRevision ${expectedStateRevision} does not match current revision ${this.stateRevision}.`,
          );
        }
      }
      // Snapshot in-memory state so any exception or disk I/O error rolls back cleanly
      const snapWorkflows = new Map<string, DeliveryWorkflowRecord>();
      for (const [k, v] of this.workflows) snapWorkflows.set(k, structuredClone(v));
      const snapDigests = new Set(this.consumedReceiptDigests);
      const snapRev = this.stateRevision;
      try {
        const result = mutator();
        this.persistUnlocked();
        return result;
      } catch (err) {
        this.workflows.clear();
        for (const [k, v] of snapWorkflows) this.workflows.set(k, v);
        this.consumedReceiptDigests.clear();
        for (const d of snapDigests) this.consumedReceiptDigests.add(d);
        this.stateRevision = snapRev;
        throw err;
      }
    });
  }

  private persistUnlocked(): void {
    const nextStoreRev = this.stateRevision + 1;
    if (!this.stateFilePath) {
      this.stateRevision = nextStoreRev;
      return;
    }
    mkdirSync(dirname(this.stateFilePath), { recursive: true });
    const digests = [...this.consumedReceiptDigests];
    const boundedDigests =
      digests.length > MAX_CONSUMED_RECEIPT_DIGESTS
        ? digests.slice(digests.length - MAX_CONSUMED_RECEIPT_DIGESTS)
        : digests;
    const payload: WorkflowStateFile = {
      schemaVersion: DELIVERY_WORKFLOW_SCHEMA_VERSION,
      stateRevision: nextStoreRev,
      updatedAt: new Date().toISOString(),
      consumedReceiptDigests: boundedDigests,
      workflows: [...this.workflows.values()],
    };
    const temp = `${this.stateFilePath}.${randomUUID().slice(0, 8)}.tmp`;
    let fd: number | null = null;
    try {
      fd = openSync(temp, 'wx', 0o600);
      writeSync(fd, JSON.stringify(payload, null, 2), 0, 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(temp, this.stateFilePath);
      this.stateRevision = nextStoreRev;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      rmSync(temp, { force: true });
    }
  }

  listWorkflows(filter?: { workspaceScope?: string }): DeliveryWorkflowRecord[] {
    const all = [...this.workflows.values()];
    const filtered = filter?.workspaceScope
      ? all.filter((w) => w.workspaceScope === filter.workspaceScope)
      : all;
    return filtered.map((w) => structuredClone(w));
  }

  getWorkflow(workflowId: string, expectedWorkspaceScope?: string): DeliveryWorkflowRecord | undefined {
    const wf = this.workflows.get(workflowId);
    if (!wf) return undefined;
    if (expectedWorkspaceScope && wf.workspaceScope !== expectedWorkspaceScope) return undefined;
    return structuredClone(wf);
  }

  private require(workflowId: string, expectedWorkspaceScope?: string): DeliveryWorkflowRecord {
    const wf = this.workflows.get(workflowId);
    if (!wf) throw new DeliveryWorkflowError(WORKFLOW_NOT_FOUND_CODE, `Unknown workflow "${workflowId}".`);
    if (expectedWorkspaceScope && wf.workspaceScope !== expectedWorkspaceScope) {
      throw new DeliveryWorkflowError(
        WORKFLOW_WORKSPACE_MISMATCH_CODE,
        `Workflow "${workflowId}" does not belong to workspace "${expectedWorkspaceScope}".`,
      );
    }
    return wf;
  }

  createWorkflow(input: CreateWorkflowInput): DeliveryWorkflowRecord {
    const title = String(input.title ?? '').trim();
    if (!title) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'title is required.');
    const workspaceScope = String(input.workspaceScope ?? '').trim();
    if (!workspaceScope) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'workspaceScope is required.');
    if (!isValidDeliveryTrack(input.track)) {
      throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', `Invalid track "${String(input.track)}".`);
    }
    const createdBy = String(input.createdBy ?? '').trim();
    if (!createdBy) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'createdBy is required.');

    return this.runTransaction(undefined, () => {
      const now = new Date().toISOString();
      const workflowId = input.workflowId?.trim() || `wf_${randomUUID().slice(0, 10)}`;
      const affectedPaths = (input.affectedPaths ?? []).map((p) => String(p).trim()).filter(Boolean);
      const mandatoryCmds = (input.mandatoryVerificationCommands ?? []).map((c) => String(c).trim()).filter(Boolean);
      const requestedCmds = (input.verificationCommands ?? []).map((c) => String(c).trim()).filter(Boolean);
      // Express Fix (and every other track) NEVER waives mandatory repository verification commands.
      const mergedCmds = Array.from(new Set([...mandatoryCmds, ...requestedCmds]));
      const verificationCommands = mergedCmds.length > 0 ? mergedCmds : ['npm test'];
      const acceptanceChecks = (input.acceptanceChecks ?? []).map((c) => String(c).trim()).filter(Boolean);

      const units: DeliveryWorkUnit[] = (
        input.units?.length ? input.units : [{ title, scopeSummary: input.repoSummary || title }]
      ).map((u, idx) => ({
        unitId: u.unitId?.trim() || `unit_${idx + 1}`,
        title: String(u.title ?? '').trim() || `Unit ${idx + 1}`,
        scopeSummary: String(u.scopeSummary ?? '').trim() || title,
        ...(u.assignedAgent ? { assignedAgent: u.assignedAgent.trim() } : {}),
        ...(u.providerId ? { providerId: u.providerId.trim() } : {}),
        ...(u.modelId ? { modelId: u.modelId.trim() } : {}),
        status: 'planned',
        dispatchCount: 0,
        providerHistory: u.providerId
          ? [{ providerId: u.providerId.trim(), ...(u.modelId ? { modelId: u.modelId.trim() } : {}), transitionedAt: now }]
          : [],
        updatedAt: now,
      }));

      const scopeDigest = computeWorkflowScopeDigest({
        workflowId,
        workspaceScope,
        repository: input.repository,
        linkedThreadId: input.linkedThreadId,
        authorizationPlane: input.authorizationPlane,
        track: input.track,
        title,
        affectedPaths,
        acceptanceChecks,
        units,
        verificationCommands,
      });

      const record: DeliveryWorkflowRecord = {
        schemaVersion: DELIVERY_WORKFLOW_SCHEMA_VERSION,
        workflowId,
        workspaceScope,
        ...(input.repository ? { repository: input.repository.trim() } : {}),
        authorizationPlane: input.authorizationPlane,
        visibility: input.visibility ?? 'private',
        createdBy,
        title,
        track: input.track,
        stage: 'plan-approval',
        ...(input.linkedThreadId ? { linkedThreadId: input.linkedThreadId } : {}),
        ...(input.linkedPhaseId ? { linkedPhaseId: input.linkedPhaseId } : {}),
        planRevision: 1,
        scopeDigest,
        stateRevision: this.stateRevision + 1,
        inception: {
          repoSummary: String(input.repoSummary ?? '').trim() || title,
          affectedPaths,
          risks: (input.risks ?? []).map((r) => String(r).trim()).filter(Boolean),
          acceptanceChecks,
          verificationCommands,
          mandatoryVerificationCommands: mandatoryCmds.length > 0 ? mandatoryCmds : verificationCommands.slice(0, 1),
          brownfieldGrounded: Boolean(input.brownfieldGrounded),
          ...(typeof input.repoFilesSampled === 'number' ? { repoFilesSampled: input.repoFilesSampled } : {}),
          ...(input.brownfieldNotes ? { brownfieldNotes: input.brownfieldNotes.trim() } : {}),
          createdAt: now,
        },
        units,
        dispatchJournal: [],
        planApproval: {
          status: 'pending',
          approvedRevision: null,
          approvedScopeDigest: null,
          termsDigest: null,
          receiptDigest: null,
          signerId: null,
          approvedBy: null,
          approvedAt: null,
          invalidatedAt: null,
          invalidatedCode: null,
          invalidatedReason: null,
        },
        operations: null,
        retrospective: null,
        createdAt: now,
        updatedAt: now,
      };

      this.workflows.set(workflowId, record);
      return structuredClone(record);
    });
  }

  /**
   * Modifies scope/paths/units/commands. Any change to the computed `scopeDigest` increments
   * `planRevision`, AUTOMATICALLY invalidates prior plan approval (`PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE`),
   * marks active dispatched/in-progress work units as `superseded`, and invokes `onScopeInvalidated`
   * so stale executions are safely stopped/reconciled before fresh review.
   */
  updatePlanScope(
    workflowId: string,
    patch: {
      workspaceScope?: string;
      title?: string;
      repoSummary?: string;
      affectedPaths?: string[];
      risks?: string[];
      acceptanceChecks?: string[];
      verificationCommands?: string[];
      mandatoryVerificationCommands?: string[];
      addUnits?: Array<{
        unitId?: string;
        title: string;
        scopeSummary: string;
        assignedAgent?: string;
        providerId?: string;
        modelId?: string;
      }>;
      reason?: string;
      expectedStateRevision?: number;
      onScopeInvalidated?: (wf: DeliveryWorkflowRecord, staleUnits: DeliveryWorkUnit[]) => void;
    },
  ): DeliveryWorkflowRecord {
    const invalidatedRef: { snapshot: { wf: DeliveryWorkflowRecord; staleUnits: DeliveryWorkUnit[] } | null } = {
      snapshot: null,
    };
    const out = this.runTransaction(patch.expectedStateRevision, () => {
      const wf = this.require(workflowId, patch.workspaceScope);
      const now = new Date().toISOString();
      const nextTitle = patch.title?.trim() || wf.title;
      const nextPaths = patch.affectedPaths
        ? patch.affectedPaths.map((p) => p.trim()).filter(Boolean)
        : wf.inception.affectedPaths;
      const storedMandatory = Array.isArray(wf.inception.mandatoryVerificationCommands)
        ? wf.inception.mandatoryVerificationCommands
        : [];
      const mandatoryCmds = Array.from(
        new Set([...storedMandatory, ...(patch.mandatoryVerificationCommands ?? [])].map((c) => c.trim()).filter(Boolean)),
      );
      const nextCmdsBase = patch.verificationCommands
        ? patch.verificationCommands.map((c) => c.trim()).filter(Boolean)
        : wf.inception.verificationCommands;
      const nextCmds = Array.from(new Set([...mandatoryCmds, ...nextCmdsBase]));
      if (nextCmds.length === 0) {
        throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'verificationCommands cannot be emptied.');
      }
      const nextChecks = patch.acceptanceChecks
        ? patch.acceptanceChecks.map((c) => c.trim()).filter(Boolean)
        : wf.inception.acceptanceChecks;
      const nextUnits = [...wf.units];
      for (const u of patch.addUnits ?? []) {
        const uid = u.unitId?.trim() || `unit_${nextUnits.length + 1}`;
        nextUnits.push({
          unitId: uid,
          title: u.title.trim(),
          scopeSummary: u.scopeSummary.trim(),
          ...(u.assignedAgent ? { assignedAgent: u.assignedAgent.trim() } : {}),
          ...(u.providerId ? { providerId: u.providerId.trim() } : {}),
          ...(u.modelId ? { modelId: u.modelId.trim() } : {}),
          status: 'planned',
          dispatchCount: 0,
          providerHistory: u.providerId
            ? [{ providerId: u.providerId.trim(), ...(u.modelId ? { modelId: u.modelId.trim() } : {}), transitionedAt: now }]
            : [],
          updatedAt: now,
        });
      }

      const nextDigest = computeWorkflowScopeDigest({
        workflowId: wf.workflowId,
        workspaceScope: wf.workspaceScope,
        repository: wf.repository,
        linkedThreadId: wf.linkedThreadId,
        authorizationPlane: wf.authorizationPlane,
        track: wf.track,
        title: nextTitle,
        affectedPaths: nextPaths,
        acceptanceChecks: nextChecks,
        units: nextUnits,
        verificationCommands: nextCmds,
      });

      if (patch.repoSummary?.trim()) wf.inception.repoSummary = patch.repoSummary.trim();
      if (patch.risks) wf.inception.risks = patch.risks.map((r) => r.trim()).filter(Boolean);

      if (nextDigest === wf.scopeDigest) {
        wf.stateRevision += 1;
        wf.updatedAt = now;
      } else {
        const wasApproved = wf.planApproval.status === 'approved';
        const staleUnits: DeliveryWorkUnit[] = [];
        for (const u of nextUnits) {
          if (u.status === 'dispatched' || u.status === 'in_progress' || u.status === 'pending_dispatch') {
            u.status = 'superseded';
            u.updatedAt = now;
            staleUnits.push(structuredClone(u));
          }
        }
        for (const entry of wf.dispatchJournal) {
          if (entry.state === 'pending_dispatch' || entry.state === 'dispatched') {
            entry.state = 'superseded';
            entry.updatedAt = now;
          }
        }
        wf.title = nextTitle;
        wf.inception.affectedPaths = nextPaths;
        wf.inception.acceptanceChecks = nextChecks;
        wf.inception.verificationCommands = nextCmds;
        wf.inception.mandatoryVerificationCommands = mandatoryCmds.length > 0 ? mandatoryCmds : wf.inception.mandatoryVerificationCommands;
        wf.units = nextUnits;
        wf.planRevision += 1;
        wf.scopeDigest = nextDigest;
        wf.stage = 'plan-approval';
        wf.operations = null;
        if (wasApproved) {
          wf.planApproval = {
            ...wf.planApproval,
            status: 'invalidated',
            invalidatedAt: now,
            invalidatedCode: PLAN_APPROVAL_INVALIDATED_CODE,
            invalidatedReason:
              patch.reason?.trim() ||
              `Scope changed at planRevision ${wf.planRevision}; previous approval for revision ${wf.planApproval.approvedRevision} is invalidated.`,
          };
        }
        wf.stateRevision += 1;
        wf.updatedAt = now;
        if (wasApproved || staleUnits.length > 0) {
          invalidatedRef.snapshot = { wf: structuredClone(wf), staleUnits };
        }
      }
      return structuredClone(wf);
    }, workflowId);

    if (invalidatedRef.snapshot && patch.onScopeInvalidated) {
      patch.onScopeInvalidated(invalidatedRef.snapshot.wf, invalidatedRef.snapshot.staleUnits);
    }
    return out;
  }

  /**
   * Approves the current `planRevision` + `scopeDigest` via a cryptographically verified
   * `DecisionReceipt` anchored strictly to authoritative server/workspace trusted signer keys.
   * Never accepts untrusted self-signed receipts or caller-overridden verification policies.
   */
  async approvePlan(workflowId: string, options: ApprovePlanOptions): Promise<DeliveryWorkflowRecord> {
    if (!Array.isArray(options.trustedPublicKeys) || options.trustedPublicKeys.length === 0) {
      throw new DeliveryWorkflowError(
        WORKFLOW_NO_TRUSTED_SIGNERS_CODE,
        'No authoritative trusted signer keys configured for workflow plan approval.',
      );
    }
    const authenticatedApproverId = String(options.authenticatedApproverId ?? '').trim();
    if (!authenticatedApproverId) {
      throw new DeliveryWorkflowError(
        WORKFLOW_APPROVER_MISMATCH_CODE,
        'Authenticated approver identity is required.',
      );
    }
    const receipt = options.decisionReceipt;
    if (!receipt || typeof receipt !== 'object' || !receipt.payload) {
      throw new DeliveryWorkflowError(
        PLAN_APPROVAL_REQUIRED_CODE,
        'A signed DecisionReceipt is required to approve a delivery plan.',
      );
    }

    // Read current snapshot before async crypto/revocation verification
    const snap = this.require(workflowId, options.expectedWorkspaceScope);
    if (options.expectedAuthorizationPlane && snap.authorizationPlane !== options.expectedAuthorizationPlane) {
      throw new DeliveryWorkflowError(
        WORKFLOW_WORKSPACE_MISMATCH_CODE,
        `Receipt plane "${options.expectedAuthorizationPlane}" does not match workflow plane "${snap.authorizationPlane}".`,
      );
    }
    if (receipt.payload.version !== 1) {
      throw new DeliveryWorkflowError('INVALID_DECISION_RECEIPT', 'DecisionReceipt payload.version must be 1.');
    }
    if (!String(receipt.payload.request_id ?? '').trim()) {
      throw new DeliveryWorkflowError('INVALID_DECISION_RECEIPT', 'DecisionReceipt payload.request_id is required.');
    }
    if (!String(receipt.signer?.id ?? '').trim()) {
      throw new DeliveryWorkflowError('INVALID_DECISION_RECEIPT', 'DecisionReceipt signer.id is required.');
    }
    if (receipt.payload.decision !== 'approved') {
      throw new DeliveryWorkflowError('INVALID_DECISION_RECEIPT', 'DecisionReceipt decision must be "approved".');
    }
    if (receipt.payload.lobby_id !== snap.workspaceScope) {
      throw new DeliveryWorkflowError(
        WORKFLOW_WORKSPACE_MISMATCH_CODE,
        `Receipt lobby_id "${receipt.payload.lobby_id}" does not match workflow workspace "${snap.workspaceScope}".`,
      );
    }
    if (options.expectedRequestId && receipt.payload.request_id !== options.expectedRequestId) {
      throw new DeliveryWorkflowError(
        'INVALID_DECISION_RECEIPT',
        `Receipt request_id "${receipt.payload.request_id}" does not match expected request "${options.expectedRequestId}".`,
      );
    }
    if (String(receipt.payload.decided_by ?? '').trim() !== authenticatedApproverId) {
      throw new DeliveryWorkflowError(
        WORKFLOW_APPROVER_MISMATCH_CODE,
        `Receipt decided_by "${receipt.payload.decided_by}" does not match authenticated approver "${authenticatedApproverId}".`,
      );
    }

    // Freshness & expiry checks
    const nowMs = options.nowMs ?? Date.now();
    const maxAgeMs = Math.max(1_000, Math.min(options.maxReceiptAgeMs ?? DEFAULT_APPROVAL_RECEIPT_MAX_AGE_MS, 24 * 60 * 60_000));
    const decidedAtMs = Date.parse(String(receipt.payload.decided_at ?? ''));
    if (!Number.isFinite(decidedAtMs)) {
      throw new DeliveryWorkflowError(WORKFLOW_RECEIPT_EXPIRED_CODE, 'Receipt decided_at is missing or invalid.');
    }
    if (decidedAtMs > nowMs + DEFAULT_APPROVAL_CLOCK_SKEW_MS) {
      throw new DeliveryWorkflowError(WORKFLOW_RECEIPT_EXPIRED_CODE, 'Receipt decided_at is in the future.');
    }
    if (nowMs - decidedAtMs > maxAgeMs) {
      throw new DeliveryWorkflowError(
        WORKFLOW_RECEIPT_EXPIRED_CODE,
        `Receipt is stale/expired (age ${Math.round((nowMs - decidedAtMs) / 1000)}s exceeds ${Math.round(maxAgeMs / 1000)}s).`,
      );
    }

    // Exact canonical terms_digest bound to workspace, repo, thread, plane, track, revision & scope
    const expectedTermsDigest = computeWorkflowPlanApprovalTermsDigest(snap);
    const verified = await verifyDecisionReceipt(receipt, {
      expectedTermsDigest,
      trustedPublicKeys: options.trustedPublicKeys,
      requireTrustedSigner: true,
    });
    if (!verified.valid) {
      throw new DeliveryWorkflowError(
        'INVALID_DECISION_RECEIPT',
        `Plan approval receipt verification failed: ${verified.reason ?? 'invalid signature or untrusted signer'}.`,
      );
    }

    // Live authority / signer / membership revocation check
    if (options.isAuthorityRevoked) {
      const revoked = await options.isAuthorityRevoked({
        approverId: authenticatedApproverId,
        signerId: String(receipt.signer?.id ?? ''),
        signerPublicKey: typeof receipt.signer?.public_key === 'string' ? receipt.signer.public_key : undefined,
      });
      if (revoked) {
        throw new DeliveryWorkflowError(
          WORKFLOW_AUTHORITY_REVOKED_CODE,
          `Approver "${authenticatedApproverId}" or signer "${receipt.signer?.id ?? ''}" has been revoked.`,
        );
      }
    }

    // Commit atomically under lock + CAS, verifying revision & replay digest did not race
    const payloadDigest = String(receipt.payload_digest ?? '').toLowerCase();
    return this.runTransaction(options.expectedStateRevision, () => {
      const wf = this.require(workflowId, options.expectedWorkspaceScope);
      if (wf.planRevision !== snap.planRevision || wf.scopeDigest !== snap.scopeDigest) {
        throw new DeliveryWorkflowError(
          PLAN_APPROVAL_INVALIDATED_CODE,
          'Workflow scope or planRevision changed concurrently during approval; re-sign the updated revision.',
        );
      }
      if (this.consumedReceiptDigests.has(payloadDigest)) {
        throw new DeliveryWorkflowError(
          WORKFLOW_RECEIPT_REPLAYED_CODE,
          `DecisionReceipt digest "${payloadDigest.slice(0, 16)}…" has already been consumed (replay refused).`,
        );
      }
      const nowIso = new Date(nowMs).toISOString();
      this.consumedReceiptDigests.add(payloadDigest);
      wf.planApproval = {
        status: 'approved',
        approvedRevision: wf.planRevision,
        approvedScopeDigest: wf.scopeDigest,
        termsDigest: expectedTermsDigest,
        receiptDigest: payloadDigest,
        signerId: String(receipt.signer?.id ?? ''),
        approvedBy: authenticatedApproverId,
        approvedAt: nowIso,
        invalidatedAt: null,
        invalidatedCode: null,
        invalidatedReason: null,
      };
      wf.stage = 'construction';
      wf.stateRevision += 1;
      wf.updatedAt = nowIso;
      return structuredClone(wf);
    }, workflowId);
  }

  private assertPlanApproved(wf: DeliveryWorkflowRecord): void {
    if (wf.planApproval.status === 'invalidated') {
      throw new DeliveryWorkflowError(
        PLAN_APPROVAL_INVALIDATED_CODE,
        wf.planApproval.invalidatedReason || 'Prior plan approval was invalidated by a scope change; fresh approval is required.',
      );
    }
    if (
      wf.planApproval.status !== 'approved' ||
      wf.planApproval.approvedRevision !== wf.planRevision ||
      wf.planApproval.approvedScopeDigest !== wf.scopeDigest
    ) {
      throw new DeliveryWorkflowError(
        PLAN_APPROVAL_REQUIRED_CODE,
        `Plan revision ${wf.planRevision} is not approved. Approve the current scope before Construction.`,
      );
    }
  }

  /**
   * Durable, idempotent Construction fan-out:
   *  - Requires a REAL `dispatcher` callback creating actual scoped Threads, Sprint cards, worktrees,
   *    or runtime dispatches (NEVER synthesizes fake IDs!).
   *  - Records `pending_dispatch` journal intent BEFORE invoking the dispatcher, reconciles partial
   *    crashes via `reconciler`, records verified linked IDs on success, and marks `failed` (never
   *    `dispatched`) if creation/dispatch throws.
   */
  async fanOutConstructionUnits(
    workflowId: string,
    options: {
      workspaceScope?: string;
      dispatcher: ConstructionUnitDispatcher;
      reconciler?: ConstructionUnitReconciler;
      /** Optional durable hook persisted on every journal transition (e.g. Hosted pre-dispatch pending_dispatch). */
      onStateUpdated?: (workflow: DeliveryWorkflowRecord) => Promise<void> | void;
      retryFailedUnits?: boolean;
      expectedStateRevision?: number;
    },
  ): Promise<{
    workflow: DeliveryWorkflowRecord;
    dispatchedUnits: string[];
    skippedIdempotentUnits: string[];
    reconciledUnits: string[];
    failedUnits: Array<{ unitId: string; error: string }>;
  }> {
    if (typeof options?.dispatcher !== 'function') {
      throw new DeliveryWorkflowError(
        WORKFLOW_DISPATCHER_REQUIRED_CODE,
        'Construction fan-out requires a real Thread/Card/Worktree dispatcher; synthetic IDs are forbidden.',
      );
    }

    const dispatchedUnits: string[] = [];
    const skippedIdempotentUnits: string[] = [];
    const reconciledUnits: string[] = [];
    const failedUnits: Array<{ unitId: string; error: string }> = [];

    // Phase 1: Inspect approved workflow and collect units to dispatch or reconcile
    const initialSnap = this.require(workflowId, options.workspaceScope);
    this.assertPlanApproved(initialSnap);
    const targetRev = initialSnap.planRevision;

    for (const unitSnap of initialSnap.units) {
      const key = `${initialSnap.workflowId}:rev${targetRev}:${unitSnap.unitId}`;
      const existingEntry = initialSnap.dispatchJournal.find((e) => e.idempotencyKey === key);

      if (
        existingEntry?.state === 'dispatched' &&
        unitSnap.idempotencyKey === key &&
        unitSnap.dispatchCount > 0 &&
        unitSnap.linkedThreadId &&
        unitSnap.linkedSprintCardId &&
        unitSnap.linkedRunId
      ) {
        skippedIdempotentUnits.push(unitSnap.unitId);
        continue;
      }

      if (existingEntry?.state === 'failed' && !options.retryFailedUnits) {
        failedUnits.push({ unitId: unitSnap.unitId, error: existingEntry.error ?? 'Prior dispatch failed.' });
        continue;
      }

      // Crash recovery: if a prior run crashed after recording `pending_dispatch`, reconcile actual execution state first
      if (existingEntry?.state === 'pending_dispatch' && options.reconciler) {
        const reconciled = await options.reconciler(unitSnap, existingEntry, initialSnap);
        if (reconciled && reconciled.linkedThreadId && reconciled.linkedSprintCardId && reconciled.linkedRunId) {
          this.runTransaction(undefined, () => {
            const wf = this.require(workflowId, options.workspaceScope);
            this.assertPlanApproved(wf);
            const u = wf.units.find((x) => x.unitId === unitSnap.unitId);
            if (!u) return;
            const now = new Date().toISOString();
            u.idempotencyKey = key;
            u.linkedThreadId = reconciled.linkedThreadId;
            u.linkedSprintCardId = reconciled.linkedSprintCardId;
            if (reconciled.linkedRunId) u.linkedRunId = reconciled.linkedRunId;
            u.executionState = reconciled.executionState ?? 'queued';
            if (reconciled.executorId) u.executorId = reconciled.executorId;
            if (reconciled.executorWorkspacePath) u.executorWorkspacePath = reconciled.executorWorkspacePath;
            if (reconciled.worktreeBranch) u.worktreeBranch = reconciled.worktreeBranch;
            if (reconciled.worktreePath) u.worktreePath = reconciled.worktreePath;
            u.status = u.executionState === 'running' ? 'in_progress' : 'dispatched';
            u.dispatchCount = Math.max(1, u.dispatchCount);
            u.lastDispatchError = undefined;
            u.updatedAt = now;
            const je = wf.dispatchJournal.find((e) => e.idempotencyKey === key);
            if (je) {
              je.state = 'dispatched';
              je.executionState = u.executionState;
              je.linkedThreadId = reconciled.linkedThreadId;
              je.linkedSprintCardId = reconciled.linkedSprintCardId;
              je.linkedRunId = reconciled.linkedRunId;
              je.executorId = reconciled.executorId;
              je.executorWorkspacePath = reconciled.executorWorkspacePath;
              je.worktreeBranch = reconciled.worktreeBranch;
              je.worktreePath = reconciled.worktreePath;
              je.error = undefined;
              je.updatedAt = now;
            }
            wf.stateRevision += 1;
            wf.updatedAt = now;
          }, workflowId);
          reconciledUnits.push(unitSnap.unitId);
          continue;
        }
      }

      // Reserve durable `pending_dispatch` intent BEFORE triggering external side effects
      const reservedWf = this.runTransaction(
        dispatchedUnits.length === 0 && reconciledUnits.length === 0 && failedUnits.length === 0
          ? options.expectedStateRevision
          : undefined,
        () => {
          const wf = this.require(workflowId, options.workspaceScope);
          this.assertPlanApproved(wf);
          if (wf.planRevision !== targetRev) {
            throw new DeliveryWorkflowError(
              PLAN_APPROVAL_INVALIDATED_CODE,
              'Workflow planRevision changed concurrently during Construction fan-out.',
            );
          }
          const u = wf.units.find((x) => x.unitId === unitSnap.unitId);
          if (!u) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', `Unknown unit "${unitSnap.unitId}".`);
          // Guard against concurrent duplicate dispatch when another worker already reserved pending_dispatch or dispatched!
          const existing = wf.dispatchJournal.find((e) => e.idempotencyKey === key);
          if (existing?.state === 'dispatched') {
            throw new DeliveryWorkflowError(
              WORKFLOW_CONFLICT_CAS_CODE,
              `Unit "${unitSnap.unitId}" was concurrently dispatched (${key}).`,
            );
          }
          if (existing?.state === 'pending_dispatch' && !options.retryFailedUnits) {
            throw new DeliveryWorkflowError(
              WORKFLOW_CONFLICT_CAS_CODE,
              `Unit "${unitSnap.unitId}" is already pending_dispatch (${key}); concurrent duplicate dispatch refused.`,
            );
          }
          const now = new Date().toISOString();
          u.idempotencyKey = key;
          u.status = 'pending_dispatch';
          u.lastDispatchError = undefined;
          u.updatedAt = now;
          if (existing) {
            existing.state = 'pending_dispatch';
            existing.error = undefined;
            existing.updatedAt = now;
          } else {
            wf.dispatchJournal.push({
              idempotencyKey: key,
              unitId: u.unitId,
              planRevision: wf.planRevision,
              state: 'pending_dispatch',
              startedAt: now,
              updatedAt: now,
            });
          }
          wf.stateRevision += 1;
          wf.updatedAt = now;
          return structuredClone(wf);
        },
        workflowId,
      );
      if (options.onStateUpdated) {
        await options.onStateUpdated(reservedWf);
      }

      // Execute real external dispatcher
      try {
        const created = await options.dispatcher(structuredClone(unitSnap), {
          workflow: reservedWf,
          idempotencyKey: key,
        });
        if (
          !created ||
          !String(created.linkedThreadId ?? '').trim() ||
          !String(created.linkedSprintCardId ?? '').trim() ||
          !String(created.linkedRunId ?? '').trim()
        ) {
          throw new Error(
            'Dispatcher did not return verified linkedThreadId, linkedSprintCardId, and linkedRunId proving a tracked execution dispatch.',
          );
        }
        if (created.executionState === 'failed') {
          throw new Error(
            `Dispatcher reported failed executionState for unit "${unitSnap.unitId}"; refusing to mark unit dispatched.`,
          );
        }
        const observedExecState: WorkflowExecutionLifecycleState = created.executionState ?? 'queued';
        this.runTransaction(undefined, () => {
          const wf = this.require(workflowId, options.workspaceScope);
          const u = wf.units.find((x) => x.unitId === unitSnap.unitId);
          if (!u) return;
          const now = new Date().toISOString();
          u.idempotencyKey = key;
          u.linkedThreadId = created.linkedThreadId.trim();
          u.linkedSprintCardId = created.linkedSprintCardId.trim();
          if (created.linkedRunId) u.linkedRunId = created.linkedRunId.trim();
          u.executionState = observedExecState;
          if (created.executorId) u.executorId = created.executorId.trim();
          if (created.executorWorkspacePath) u.executorWorkspacePath = created.executorWorkspacePath.trim();
          if (created.worktreeBranch) u.worktreeBranch = created.worktreeBranch.trim();
          if (created.worktreePath) u.worktreePath = created.worktreePath.trim();
          // If scope changed mid-dispatch, mark superseded rather than active
          const scopeDrifted = wf.planRevision !== targetRev || wf.planApproval.status !== 'approved';
          u.status = scopeDrifted ? 'superseded' : observedExecState === 'running' ? 'in_progress' : 'dispatched';
          u.dispatchCount += 1;
          u.lastDispatchError = undefined;
          u.updatedAt = now;
          const je = wf.dispatchJournal.find((e) => e.idempotencyKey === key);
          if (je) {
            je.state = scopeDrifted ? 'superseded' : 'dispatched';
            je.executionState = observedExecState;
            je.linkedThreadId = u.linkedThreadId;
            je.linkedSprintCardId = u.linkedSprintCardId;
            je.linkedRunId = u.linkedRunId;
            je.executorId = u.executorId;
            je.executorWorkspacePath = u.executorWorkspacePath;
            je.worktreeBranch = u.worktreeBranch;
            je.worktreePath = u.worktreePath;
            je.updatedAt = now;
          }
          if (!scopeDrifted) wf.stage = 'construction';
          wf.stateRevision += 1;
          wf.updatedAt = now;
        }, workflowId);
        if (options.onStateUpdated) {
          await options.onStateUpdated(this.require(workflowId, options.workspaceScope));
        }
        dispatchedUnits.push(unitSnap.unitId);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.runTransaction(undefined, () => {
          const wf = this.require(workflowId, options.workspaceScope);
          const u = wf.units.find((x) => x.unitId === unitSnap.unitId);
          if (!u) return;
          const now = new Date().toISOString();
          u.status = 'failed';
          u.executionState = 'failed';
          u.lastDispatchError = errMsg;
          u.updatedAt = now;
          const je = wf.dispatchJournal.find((e) => e.idempotencyKey === key);
          if (je) {
            je.state = 'failed';
            je.executionState = 'failed';
            je.error = errMsg;
            je.updatedAt = now;
          }
          wf.stateRevision += 1;
          wf.updatedAt = now;
        }, workflowId);
        if (options.onStateUpdated) {
          await options.onStateUpdated(this.require(workflowId, options.workspaceScope));
        }
        failedUnits.push({ unitId: unitSnap.unitId, error: errMsg });
      }
    }

    const latest = this.require(workflowId, options.workspaceScope);
    return {
      workflow: structuredClone(latest),
      dispatchedUnits,
      skippedIdempotentUnits,
      reconciledUnits,
      failedUnits,
    };
  }

  /**
   * Transitions a work unit across providers (e.g. `antigravity-agy` -> `meta-muse-compatible`)
   * preserving the exact same `unitId`, `linkedThreadId`, `linkedSprintCardId`, `worktreeBranch`,
   * `idempotencyKey`, and `dispatchCount` (zero duplicate launch).
   */
  transitionUnitProvider(
    workflowId: string,
    unitId: string,
    nextProviderId: string,
    nextModelId?: string,
    options: { workspaceScope?: string; expectedStateRevision?: number } = {},
  ): DeliveryWorkflowRecord {
    const prov = String(nextProviderId ?? '').trim();
    if (!prov) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'nextProviderId is required.');
    return this.runTransaction(options.expectedStateRevision, () => {
      const wf = this.require(workflowId, options.workspaceScope);
      const unit = wf.units.find((u) => u.unitId === unitId);
      if (!unit) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', `Unknown unit "${unitId}".`);
      const now = new Date().toISOString();
      unit.providerId = prov;
      if (nextModelId) unit.modelId = nextModelId.trim();
      unit.providerHistory.push({
        providerId: unit.providerId,
        ...(unit.modelId ? { modelId: unit.modelId } : {}),
        transitionedAt: now,
      });
      unit.updatedAt = now;
      wf.stateRevision += 1;
      wf.updatedAt = now;
      return structuredClone(wf);
    }, workflowId);
  }

  /**
   * Marks a unit `completed` ONLY with verifiable execution evidence matching its real linked IDs.
   * Refuses raw unverified completions (`WORKFLOW_UNIT_EVIDENCE_REQUIRED`).
   */
  markUnitCompleted(
    workflowId: string,
    unitId: string,
    evidence: UnitExecutionEvidence,
    options: { workspaceScope?: string; expectedStateRevision?: number } = {},
  ): DeliveryWorkflowRecord {
    if (!evidence || typeof evidence !== 'object' || !evidence.verifiedBy || !evidence.verifiedAt) {
      throw new DeliveryWorkflowError(
        WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE,
        'Unit completion requires verified execution evidence (verifiedBy, verifiedAt, executionState="succeeded", and linked execution references).',
      );
    }
    if (evidence.executionState !== 'succeeded') {
      throw new DeliveryWorkflowError(
        WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE,
        `Unit "${unitId}" completion requires terminal executionState "succeeded" (received "${String(evidence.executionState ?? 'missing')}").`,
      );
    }
    return this.runTransaction(options.expectedStateRevision, () => {
      const wf = this.require(workflowId, options.workspaceScope);
      this.assertPlanApproved(wf);
      const unit = wf.units.find((u) => u.unitId === unitId);
      if (!unit) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', `Unknown unit "${unitId}".`);
      if (unit.status !== 'dispatched' && unit.status !== 'in_progress' && unit.status !== 'completed') {
        throw new DeliveryWorkflowError(
          WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE,
          `Unit "${unitId}" is in status "${unit.status}" and cannot be completed without an active dispatch.`,
        );
      }
      if (!unit.linkedThreadId || !unit.linkedSprintCardId || !unit.linkedRunId) {
        throw new DeliveryWorkflowError(
          WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE,
          `Unit "${unitId}" has no verified linked Thread, Sprint card, and started execution run (linkedRunId).`,
        );
      }
      if (evidence.linkedThreadId && evidence.linkedThreadId !== unit.linkedThreadId) {
        throw new DeliveryWorkflowError(
          WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE,
          `Evidence linkedThreadId "${evidence.linkedThreadId}" does not match unit thread "${unit.linkedThreadId}".`,
        );
      }
      if (evidence.linkedSprintCardId && evidence.linkedSprintCardId !== unit.linkedSprintCardId) {
        throw new DeliveryWorkflowError(
          WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE,
          `Evidence linkedSprintCardId "${evidence.linkedSprintCardId}" does not match unit card "${unit.linkedSprintCardId}".`,
        );
      }
      if (evidence.linkedRunId && evidence.linkedRunId !== unit.linkedRunId) {
        throw new DeliveryWorkflowError(
          WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE,
          `Evidence linkedRunId "${evidence.linkedRunId}" does not match unit run "${unit.linkedRunId}".`,
        );
      }
      if (evidence.commitSha && !GIT_SHA_RE.test(evidence.commitSha)) {
        throw new DeliveryWorkflowError(
          WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE,
          `Evidence commitSha "${evidence.commitSha}" must be a full 40-character hex Git SHA.`,
        );
      }
      const now = new Date().toISOString();
      unit.status = 'completed';
      unit.executionState = 'succeeded';
      unit.completionEvidence = {
        ...evidence,
        executionState: 'succeeded',
        linkedThreadId: unit.linkedThreadId,
        linkedSprintCardId: unit.linkedSprintCardId,
        linkedRunId: unit.linkedRunId,
      };
      unit.updatedAt = now;
      if (wf.units.every((u) => u.status === 'completed') && wf.stage === 'construction') {
        wf.stage = 'operations';
      }
      wf.stateRevision += 1;
      wf.updatedAt = now;
      return structuredClone(wf);
    }, workflowId);
  }

  markUnitFailed(
    workflowId: string,
    unitId: string,
    error: string,
    options: { workspaceScope?: string; expectedStateRevision?: number } = {},
  ): DeliveryWorkflowRecord {
    return this.runTransaction(options.expectedStateRevision, () => {
      const wf = this.require(workflowId, options.workspaceScope);
      const unit = wf.units.find((u) => u.unitId === unitId);
      if (!unit) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', `Unknown unit "${unitId}".`);
      const now = new Date().toISOString();
      unit.status = 'failed';
      unit.executionState = 'failed';
      unit.lastDispatchError = String(error || 'Unit execution failed.');
      unit.updatedAt = now;
      wf.stateRevision += 1;
      wf.updatedAt = now;
      return structuredClone(wf);
    }, workflowId);
  }

  /**
   * Evidence-backed Operations Readiness Gate:
   *  - Verifies exact 40-char `targetCommitSha`.
   *  - Verifies real `testRuns[]` covering EVERY mandatory `inception.verificationCommands` on the exact
   *    `targetCommitSha` with `exitCode === 0` and non-empty `outputDigest`.
   *  - Verifies real `ciCheck` matching exact `targetCommitSha` with `status === 'success'` when required.
   *  - Verifies real `prStatus` matching `headSha === targetCommitSha`, `state !== 'closed'`, and
   *    `mergeable === true` (or `merged`) when required.
   *  - Enforces Prototype isolation: rejects any `prStatus` targeting a production/main branch!
   *  - Generates an explicit opt-in retrospective proposal with title, summary, and lessons ALL secret-scrubbed.
   */
  evaluateOperationsAndProposeRetrospective(
    workflowId: string,
    input: OperationsEvidenceInput,
    options: { workspaceScope?: string; expectedStateRevision?: number } = {},
  ): DeliveryWorkflowRecord {
    let blockedError: DeliveryWorkflowError | null = null;
    const out = this.runTransaction(options.expectedStateRevision, () => {
      const wf = this.require(workflowId, options.workspaceScope);
      this.assertPlanApproved(wf);
      const trackSpec = DELIVERY_TRACKS[wf.track];
      const now = new Date().toISOString();
      const blockers: string[] = [];

      const targetSha = String(input.targetCommitSha ?? '').trim().toLowerCase();
      if (!GIT_SHA_RE.test(targetSha)) {
        blockers.push('targetCommitSha must be a full 40-character Git commit SHA.');
      }

      // Prototype isolation: never allow PR targeting production/main/release branches
      if (!trackSpec.productionEligible && input.prStatus && PROTECTED_BRANCH_RE.test(input.prStatus.baseBranch)) {
        throw new DeliveryWorkflowError(
          WORKFLOW_PROTOTYPE_PRODUCTION_FORBIDDEN_CODE,
          `Prototype track "${wf.workflowId}" cannot target protected production branch "${input.prStatus.baseBranch}".`,
        );
      }

      const incompleteUnits = wf.units.filter((u) => u.status !== 'completed' || !u.completionEvidence);
      if (incompleteUnits.length > 0) {
        blockers.push(
          `Incomplete or unverified construction units: ${incompleteUnits.map((u) => u.unitId).join(', ')}.`,
        );
      }

      // Verify real test runs on exact targetCommitSha covering mandatory verificationCommands.
      // For `ci-check-run` entries, REQUIRE authoritative workflow-YAML-at-SHA command-to-check provenance
      // (raw GitHub check-run names without workflow mapping are NEVER treated as proof a command ran!).
      const runs = Array.isArray(input.testRuns) ? input.testRuns : [];
      const isAuthoritativeTestRun = (r: VerifiedTestRunEvidence): boolean => {
        if (!r || typeof r !== 'object') return false;
        if (r.exitCode !== 0) return false;
        if (String(r.commitSha ?? '').trim().toLowerCase() !== targetSha) return false;
        if (typeof r.outputDigest !== 'string' || r.outputDigest.trim().length < 8) return false;
        if (!Number.isFinite(Date.parse(String(r.executedAt ?? '')))) return false;
        if (r.verifiedBy === 'ci-check-run') {
          return (
            r.mappingSource === 'github-actions-workflow-at-sha' &&
            typeof r.workflowPath === 'string' &&
            r.workflowPath.trim().startsWith('.github/workflows/') &&
            typeof r.workflowDigest === 'string' &&
            /^[0-9a-f]{64}$/i.test(r.workflowDigest.trim()) &&
            typeof r.jobId === 'string' &&
            r.jobId.trim().length > 0 &&
            typeof r.checkRunName === 'string' &&
            r.checkRunName.trim().length > 0
          );
        }
        return r.verifiedBy === 'desktop-runner' || r.verifiedBy === 'hosted-run';
      };
      const matchingPassingRuns = runs.filter(isAuthoritativeTestRun);
      const unmappedCiRuns = runs.filter(
        (r) => r && r.verifiedBy === 'ci-check-run' && r.exitCode === 0 && !isAuthoritativeTestRun(r),
      );
      if (unmappedCiRuns.length > 0) {
        blockers.push(
          `${unmappedCiRuns.length} CI check-run entry(ies) lack authoritative workflow-at-SHA command mapping provenance and cannot prove mandatory commands executed.`,
        );
      }
      const failedOrStaleRuns = runs.filter(
        (r) => r.exitCode !== 0 || String(r.commitSha ?? '').trim().toLowerCase() !== targetSha,
      );
      if (failedOrStaleRuns.length > 0) {
        blockers.push(
          `${failedOrStaleRuns.length} test run(s) failed or referenced a stale/mismatched commit SHA (expected ${targetSha || 'valid SHA'}).`,
        );
      }
      const missingCommands = wf.inception.verificationCommands.filter(
        (cmd) => !matchingPassingRuns.some((r) => r.command.trim() === cmd.trim()),
      );
      const testsPassed =
        GIT_SHA_RE.test(targetSha) &&
        matchingPassingRuns.length > 0 &&
        failedOrStaleRuns.length === 0 &&
        missingCommands.length === 0;
      if (trackSpec.requiresTestsPassed && !testsPassed) {
        blockers.push(
          missingCommands.length > 0
            ? `Missing verified passing test run(s) on ${targetSha.slice(0, 8)} for: ${missingCommands.join(', ')}.`
            : 'Mandatory test verification has no passing evidence on targetCommitSha.',
        );
      }

      // Verify real CI check status on exact targetCommitSha
      const ci = input.ciCheck ?? null;
      const ciGreen = Boolean(
        ci &&
          GIT_SHA_RE.test(targetSha) &&
          String(ci.commitSha ?? '').trim().toLowerCase() === targetSha &&
          ci.status === 'success' &&
          ci.checkCount > 0 &&
          Number.isFinite(Date.parse(String(ci.fetchedAt ?? ''))),
      );
      if (trackSpec.requiresCiGreen && !ciGreen) {
        if (!ci) blockers.push(`Track "${trackSpec.label}" requires verified CI check evidence on ${targetSha.slice(0, 8)}.`);
        else if (String(ci.commitSha ?? '').trim().toLowerCase() !== targetSha) {
          blockers.push(`CI check evidence SHA "${ci.commitSha}" does not match targetCommitSha "${targetSha}".`);
        } else {
          blockers.push(`CI checks on ${targetSha.slice(0, 8)} are "${ci.status}" (checks=${ci.checkCount}).`);
        }
      }

      // Verify real PR readiness on exact targetCommitSha
      const pr = input.prStatus ?? null;
      const prReady = Boolean(
        pr &&
          GIT_SHA_RE.test(targetSha) &&
          String(pr.headSha ?? '').trim().toLowerCase() === targetSha &&
          (pr.state === 'merged' || (pr.state === 'open' && pr.mergeable)) &&
          typeof pr.prUrl === 'string' &&
          pr.prUrl.trim().length > 0,
      );
      if (trackSpec.requiresPrReadiness && !prReady) {
        if (!pr) blockers.push(`Track "${trackSpec.label}" requires verified PR readiness evidence on ${targetSha.slice(0, 8)}.`);
        else if (String(pr.headSha ?? '').trim().toLowerCase() !== targetSha) {
          blockers.push(`PR head SHA "${pr.headSha}" is stale relative to targetCommitSha "${targetSha}".`);
        } else {
          blockers.push(`PR "${pr.prUrl}" is not ready (state=${pr.state}, mergeable=${String(pr.mergeable)}).`);
        }
      }

      const passed = blockers.length === 0;
      wf.operations = {
        targetCommitSha: targetSha,
        testsPassed,
        ciGreen,
        prReady,
        ...(pr?.prUrl ? { prUrl: pr.prUrl } : {}),
        ...(GIT_SHA_RE.test(targetSha) ? { commitSha: targetSha } : {}),
        testRuns: runs,
        ciCheck: ci,
        prStatus: pr,
        evaluatedAt: now,
        passed,
        blockers,
      };

      if (!passed) {
        wf.stage = 'operations';
        wf.stateRevision += 1;
        wf.updatedAt = now;
        blockedError = new DeliveryWorkflowError(OPERATIONS_GATE_BLOCKED_CODE, blockers.join(' '));
        return structuredClone(wf);
      }

      // Sanitize title, summary, AND lessons (both guardrails + inline secret KV/token patterns) so secrets NEVER leak into Living Memory.
      const scrubInline = (raw: string): { text: string; count: number } => {
        const base = redactSensitiveText(raw);
        let text = base.text;
        let count = base.categories.length;
        const inlinePatterns: RegExp[] = [
          /\b(?:api[_-]?key|secret|token|password|passwd|bearer)\s*[:=]\s*['"]?[A-Za-z0-9._/+=-]{8,}['"]?/gi,
          /\bsk-(?:live|test|proj|ant)-[A-Za-z0-9_-]{12,}\b/g,
          /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
        ];
        for (const re of inlinePatterns) {
          text = text.replace(re, () => {
            count += 1;
            return '[REDACTED_SECRET]';
          });
        }
        return { text, count };
      };
      const rawTitle = `Retrospective: ${wf.title}`;
      const redactedTitle = scrubInline(rawTitle);
      const rawDraft =
        input.retrospectiveDraft?.trim() ||
        `Completed ${trackSpec.label} workflow "${wf.title}" across ${wf.units.length} unit(s) at planRevision ${wf.planRevision} (${targetSha.slice(0, 8)}).`;
      const redactedDraft = scrubInline(rawDraft);
      const rawLessons = (input.lessons ?? []).map((l) => String(l).trim()).filter(Boolean);
      let totalRedactions = redactedTitle.count + redactedDraft.count;
      const sanitizedLessons = rawLessons.map((l) => {
        const r = scrubInline(l);
        totalRedactions += r.count;
        return r.text;
      });

      wf.retrospective = {
        proposalId: `retro_${randomUUID().slice(0, 8)}`,
        title: redactedTitle.text,
        sanitizedSummary: redactedDraft.text,
        lessons: sanitizedLessons,
        optInRequired: true,
        autoSaved: false,
        decision: 'pending',
        accepted: false,
        acceptedAt: null,
        acceptedBy: null,
        rejectedAt: null,
        rejectedBy: null,
        rejectedReason: null,
        savedMemoryId: null,
        redactionsApplied: totalRedactions,
        createdAt: now,
      };
      wf.stage = 'completed';
      wf.stateRevision += 1;
      wf.updatedAt = now;
      return structuredClone(wf);
    }, workflowId);

    if (blockedError) throw blockedError;
    return out;
  }

  /**
   * Idempotently opts in to persisting the sanitized retrospective into Living Memory.
   * Calls `persistMemory` AT MOST ONCE; subsequent calls return `{ alreadyAccepted: true }` without
   * writing a duplicate memory entry.
   */
  acceptRetrospectiveProposal(
    workflowId: string,
    operatorId: string,
    options: {
      workspaceScope?: string;
      expectedStateRevision?: number;
      persistMemory?: (proposal: RetrospectiveProposal) => string;
    } = {},
  ): { proposal: RetrospectiveProposal; alreadyAccepted: boolean; memoryWritten: boolean } {
    return this.runTransaction(options.expectedStateRevision, () => {
      const wf = this.require(workflowId, options.workspaceScope);
      if (!wf.retrospective) {
        throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'No retrospective proposal exists for this workflow yet.');
      }
      if (wf.retrospective.decision === 'rejected') {
        throw new DeliveryWorkflowError(
          WORKFLOW_RETROSPECTIVE_REJECTED_CODE,
          'Retrospective proposal was already rejected and cannot be saved to Living Memory.',
        );
      }
      if (wf.retrospective.decision === 'accepted' || wf.retrospective.accepted) {
        return {
          proposal: structuredClone(wf.retrospective),
          alreadyAccepted: true,
          memoryWritten: false,
        };
      }
      const now = new Date().toISOString();
      const approver = String(operatorId ?? '').trim();
      if (!approver) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'operatorId is required.');
      const savedId = options.persistMemory ? options.persistMemory(structuredClone(wf.retrospective)) : wf.retrospective.proposalId;
      wf.retrospective.decision = 'accepted';
      wf.retrospective.accepted = true;
      wf.retrospective.acceptedAt = now;
      wf.retrospective.acceptedBy = approver;
      wf.retrospective.savedMemoryId = savedId;
      wf.stateRevision += 1;
      wf.updatedAt = now;
      return {
        proposal: structuredClone(wf.retrospective),
        alreadyAccepted: false,
        memoryWritten: Boolean(options.persistMemory),
      };
    }, workflowId);
  }

  /** Explicitly rejects the retrospective proposal so it is never persisted to Living Memory. */
  rejectRetrospectiveProposal(
    workflowId: string,
    operatorId: string,
    reason?: string,
    options: { workspaceScope?: string; expectedStateRevision?: number } = {},
  ): RetrospectiveProposal {
    return this.runTransaction(options.expectedStateRevision, () => {
      const wf = this.require(workflowId, options.workspaceScope);
      if (!wf.retrospective) {
        throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'No retrospective proposal exists for this workflow yet.');
      }
      if (wf.retrospective.decision === 'accepted' || wf.retrospective.accepted) {
        throw new DeliveryWorkflowError(
          'WORKFLOW_INVALID_INPUT',
          'Retrospective proposal was already accepted into Living Memory.',
        );
      }
      const now = new Date().toISOString();
      wf.retrospective.decision = 'rejected';
      wf.retrospective.accepted = false;
      wf.retrospective.rejectedAt = now;
      wf.retrospective.rejectedBy = String(operatorId ?? '').trim() || 'operator';
      wf.retrospective.rejectedReason = reason?.trim() || 'Rejected by operator.';
      wf.stateRevision += 1;
      wf.updatedAt = now;
      return structuredClone(wf.retrospective);
    }, workflowId);
  }
}
