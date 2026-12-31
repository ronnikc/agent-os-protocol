// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-B) — Canonical Project Boss Orchestration, Durable Outbox,
 * Task DAG Validation, Roster Qualification Matching & Single-Use Scoped DecisionReceipts.
 *
 * Security & Reliability Invariants:
 * - Zero hard-coded agent/model nicknames; all resolution uses canonical `agent_id` within
 *   `project.selected_roster_ids`.
 * - Independent review separation (`reviewer_agent_id !== assignee_agent_id`) enforced server-side.
 * - Durable `ProjectOutboxRecord` persisted BEFORE runtime/worktree side effects with monotonic
 *   `assignment_revision` and `lease_token` fencing (`409 WORK_UNIT_FENCED`).
 * - Pure `docs_text` / `review` work units NEVER invent git worktrees or PRs.
 * - Boss may triage coordination categories (`hand_raise`, `clarification`, `within_mandate_reassign`)
 *   only; human-only categories ALWAYS require a verified single-use Ed25519 DecisionReceipt bound
 *   to exact `(lobby_id, project_id, thread_id, task_id, request_id, actor, revision, operation_digest)`.
 * - Zero bulk "approve all" bypass; zero silent paid/cross-billing switch (`SILENT_BILLING_SWITCH_FORBIDDEN`).
 */

import { createHash } from 'node:crypto';
import {
  verifyDecisionReceiptEd25519,
  type DecisionReceipt,
} from './decision-receipts.js';
import {
  assertNoSecretMaterial,
  type ProjectRecord,
} from './lobby-protocol.js';
import type { VerificationVerdict } from './task-verifiers.js';

export type ProjectWorkUnitStatus =
  | 'queued'
  | 'active'
  | 'blocked'
  | 'in_review'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ProjectDeliverableKind = 'code_repo' | 'docs_text' | 'review';

export type ProjectExecutionMode = 'draft_proposal' | 'isolated_worktree';

export type VerificationProvenance =
  | 'aos_verified'
  | 'ci_observed'
  | 'worker_reported'
  | 'legacy_worker_reported';

export interface EligibleExecutorSummary {
  executor_id: string;
  kind: 'desktop_worktree_cli' | 'desktop_worktree_harness' | 'hosted_text_worker' | 'paired_node';
  capabilities: string[];
  eligible: boolean;
  reason: string;
}

export type ProjectContinuationBoundary =
  | 'hosted_server_side'
  | 'desktop_local_stops_on_sleep';

export const BOSS_TRIAGABLE_PROJECT_CATEGORIES = new Set<string>([
  'hand_raise',
  'clarification',
  'within_mandate_reassign',
  'needs_assignment',
  'blocker',
]);

export const HUMAN_ONLY_PROJECT_CATEGORIES = new Set<string>([
  'scope_change',
  'repo_access',
  'destructive_action',
  'publish_merge',
  'financial_spend',
  'spend_approval',
  'commit_approval',
  'tool_access',
  'forge_training',
  'forge_export',
  'member_role_change',
]);

export interface ProjectPlanNode {
  work_unit_id: string;
  title: string;
  description: string;
  deliverable_kind: ProjectDeliverableKind;
  /** Canonical roster agent ID strictly inside `project.selected_roster_ids`. */
  assignee_agent_id: string;
  /** Independent reviewer canonical agent ID (`!== assignee_agent_id`) when review is required. */
  reviewer_agent_id?: string | null;
  depends_on: string[];
  /** Optional explicit parent work unit ID for nested fan-out / sub-task delegation (distinct from `depends_on`). */
  parent_work_unit_id?: string | null;
  /** Optional explicit parent child-thread ID inside the same project (validated against parent work unit). */
  parent_thread_id?: string | null;
  target_paths?: string[];
  acceptance_checks: string[];
  estimated_cost_usd?: number;
  local_only?: boolean;
  provider_profile?: string;
  billing_mode?: 'free_local' | 'included_plan' | 'metered_api';
  requires_human_approval?: boolean;
  approval_category?: string;
  required?: boolean;
}

export const VALID_DELIVERABLE_KINDS = new Set<ProjectDeliverableKind>([
  'code_repo',
  'docs_text',
  'review',
]);

export const VALID_PROJECT_DECISIONS = new Set(['approved', 'rejected', 'deferred'] as const);
export const VALID_OUTBOX_REPORT_STATUSES = new Set(['active', 'in_review', 'completed', 'failed'] as const);
export const VALID_OUTBOX_CONTROL_ACTIONS = new Set([
  'reassign',
  'cancel',
  'pause',
  'resume',
  'quota_exhausted',
  'skip_disposition',
] as const);
export const VALID_REVIEW_VERDICTS = new Set(['approved', 'changes_requested'] as const);

export function redactOutboxForBoard(rec: ProjectOutboxRecord): Omit<ProjectOutboxRecord, 'lease_token' | 'runtime_started_by'> {
  const { lease_token: _redacted, runtime_started_by: _controller, ...rest } = rec;
  return rest;
}

export function pathsOverlapPrefix(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const norm = (path: string) => {
    const parts: string[] = [];
    for (const segment of path.trim().replace(/\\/g, '/').toLowerCase().split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') {
        if (!parts.length) return ''; // Outside the declared root, conservatively conflict.
        parts.pop();
      } else parts.push(segment);
    }
    return parts.join('/');
  };
  const na = a.map(norm);
  const nb = b.map(norm);
  if (na.includes('') || nb.includes('')) return true;
  for (const x of na) {
    for (const y of nb) {
      if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) return true;
    }
  }
  return false;
}

export function validateProjectDispatchBilling(node: ProjectPlanNode): string | null {
  if (node.billing_mode != null && !['free_local', 'included_plan', 'metered_api'].includes(node.billing_mode)) {
    return 'INVALID_BILLING_MODE';
  }
  if (node.estimated_cost_usd != null && (!Number.isFinite(node.estimated_cost_usd) || node.estimated_cost_usd < 0)) {
    return 'INVALID_COST_ESTIMATE';
  }
  if ((node.billing_mode === 'metered_api' || (node.estimated_cost_usd ?? 0) > 0)
      && (node.requires_human_approval !== true || node.approval_category !== 'financial_spend')) {
    return 'SPEND_APPROVAL_REQUIRED';
  }
  return null;
}

// Manual reports remain available for compatibility. Automated progression
// from repository changes requires an independently checked artifact.
export function canAdvanceProjectDependency(rec: ProjectOutboxRecord | undefined): boolean {
  return rec?.status === 'completed' && !rec.reconciliation_required
    && (rec.deliverable_kind !== 'code_repo' || hasAuthoritativeTestVerification(rec.evidence, rec.tested_tree_sha256));
}

/** Apply the same scheduler constraints on manual resume and approval as on initial dispatch. */
export function projectActivationBlock(
  project: ProjectRecord,
  unit: ProjectOutboxRecord,
  siblings: readonly ProjectOutboxRecord[],
): string | null {
  if (project.status !== 'active') return 'project_not_active';
  if (!project.selected_roster_ids.includes(unit.assignee_agent_id)
      || (unit.reviewer_agent_id && !project.selected_roster_ids.includes(unit.reviewer_agent_id))) return 'agent_not_in_roster';
  if (!unit.depends_on.every((id) => siblings.some((s) => s.work_unit_id === id && canAdvanceProjectDependency(s)))) {
    return 'waiting_on_dependencies';
  }
  const active = siblings.filter((s) => s.operation_id !== unit.operation_id && (s.status === 'active' || s.status === 'in_review'));
  const conflict = active.find((s) => pathsOverlapPrefix(s.target_paths, unit.target_paths));
  if (conflict) return `file_lease_busy:${conflict.operation_id}`;
  if (active.length >= project.limits.maxActiveWorkers) return 'max_active_workers_reached';
  if (unit.requires_worktree && active.filter((s) => s.requires_worktree).length >= project.limits.maxConcurrentWorktrees) {
    return 'max_concurrent_worktrees_reached';
  }
  return null;
}

/** A verdict is for the submitted artifact only. Review cannot replace the worker's evidence. */
export function projectReviewMismatch(unit: ProjectOutboxRecord, report: {
  status: ProjectWorkUnitStatus;
  outputDigest?: string;
  commitSha?: string;
  prUrl?: string;
  testCommand?: string;
  verifiedTestsPassed?: boolean;
}): boolean {
  const e = unit.evidence;
  return unit.status !== 'in_review' || !e?.output_digest || !e.summary.trim()
    || (report.status !== 'completed' && report.status !== 'in_review')
    || (report.outputDigest !== undefined && report.outputDigest !== e.output_digest)
    || (report.commitSha !== undefined && report.commitSha !== e.commit_sha)
    || (report.prUrl !== undefined && report.prUrl !== e.pr_url)
    || (report.testCommand !== undefined && report.testCommand !== e.test_command)
    || (report.verifiedTestsPassed === true && unit.requires_worktree && e.verified_tests_passed !== true);
}

export interface ProjectPlanSpec {
  plan_id: string;
  project_id: string;
  lobby_id: string;
  plan_revision: number;
  goal: string;
  created_by: string;
  created_at: string;
  delivery_workflow_track?: 'express-fix' | 'prototype' | 'feature-bolt' | 'production-release' | null;
  nodes: ProjectPlanNode[];
}

export interface ProjectWorkUnitEvidence {
  result_id: string;
  summary: string;
  output_digest: string;
  verified_tests_passed?: boolean;
  /** Explicit provenance distinguishing independent AOS/CI verification from caller self-reports. */
  verification_provenance?: VerificationProvenance | null;
  /** Canonical worktree tree SHA-256 tested by independent AOS verifiers. */
  tested_tree_sha256?: string | null;
  /** Hash-linked independent VerificationVerdict records emitted by task-verifiers.ts. */
  verification_verdicts?: VerificationVerdict[];
  test_command?: string;
  commit_sha?: string;
  pr_url?: string;
  pr_state?: 'open' | 'merged' | 'closed' | 'drift_detected';
  ci_status?: 'passed' | 'failed' | 'pending';
  artifact_refs?: string[];
  reviewer_agent_id?: string;
  review_verdict?: 'approved' | 'changes_requested';
  reported_at: string;
}

export interface ProjectOutboxRecord {
  operation_id: string;
  idempotency_key: string;
  project_id: string;
  lobby_id: string;
  task_id: string;
  work_unit_id: string;
  /** Optional canonical parent work unit ID when dispatched as a nested fan-out sub-task. */
  parent_work_unit_id?: string | null;
  child_thread_id: string;
  attempt_id: string;
  assignment_revision: number;
  lease_token: string;
  runtime_session_id: string | null;
  /** Explicit execution mode: text-only `draft_proposal` vs real file-editing `isolated_worktree`. */
  execution_mode?: ProjectExecutionMode;
  /** Exact canonical worktree tree digest verified by AOS `task-verifiers.ts`. */
  tested_tree_sha256?: string | null;
  /** Exact tree/selection digest reviewed by a separate reviewer in Workbench Review. */
  reviewed_selection_digest?: string | null;
  /** Durable Workbench publication coordinator operation ID (single-PR idempotency fence). */
  workbench_publish_op_id?: string | null;
  publish_terms_digest?: string | null;
  publish_receipt_digest?: string | null;
  publish_target_repo?: string | null;
  publish_plan_id?: string | null;
  /** Published GitHub Draft PR number & URL linked back to this outbox attempt. */
  pr_number?: number | null;
  pr_url?: string | null;
  /** Linked Delivery Record v1 identifier emitted after authorized Draft PR publication. */
  delivery_record_id?: string | null;
  /** Set when restoring from a pre-upgrade snapshot with an in-flight external action. */
  reconciliation_required?: boolean;
  /** Capability & eligible executor explanation surfaced on Hosted & Desktop boards. */
  eligible_executors?: EligibleExecutorSummary[];
  capability_reason?: string | null;
  /** Persisted after explicit operator approval. No credentials or executable configuration. */
  worker_handoff?: {
    id: string;
    digest: string;
    editorBinding: string | null;
    worktreeDigest: string | null;
    brief: string;
    excerpts: { relativePath: string; excerpt: string }[];
    reviewerRuntime?: string;
  };
  /** Captured at dispatch. A local draft is text only, never verified repository execution. */
  instruction?: string;
  runtime_model?: string;
  runtime_model_revision?: string;
  /** Authenticated manager who initiated the Hosted turn. Excluded from board projections. */
  runtime_started_by?: string;
  repo_sha: string | null;
  dependency_digests: Record<string, string>;
  deliverable_kind: ProjectDeliverableKind;
  assignee_agent_id: string;
  reviewer_agent_id: string | null;
  depends_on: string[];
  target_paths: string[];
  acceptance_checks: string[];
  requires_worktree: boolean;
  worktree_branch: string | null;
  worktree_path: string | null;
  status: ProjectWorkUnitStatus;
  continuation_boundary: ProjectContinuationBoundary;
  provider_profile: string;
  billing_mode: 'free_local' | 'included_plan' | 'metered_api';
  local_only: boolean;
  estimated_cost_usd: number;
  blocked_by_request_id: string | null;
  /** A signed authorization is consumed by one admission and never reused on retry. */
  approved_request_id?: string | null;
  /** SHA-256 of the canonical title/instructions at dispatch. */
  task_input_digest?: string;
  blocked_reason: string | null;
  requires_human_approval?: boolean;
  approval_category?: string | null;
  required: boolean;
  disposition: 'active' | 'explicitly_skipped';
  context_snapshot_digest: string | null;
  context_revision: number | null;
  /** Exact server-selected references. Never persist prompt plaintext on the outbox. */
  context_refs?: string[];
  evidence: ProjectWorkUnitEvidence | null;
  seen_result_ids: string[];
  last_error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface RosterAgentCandidate {
  agent_id: string;
  skills: string[];
  available: boolean;
  active_workers: number;
  max_workers: number;
  local_only_capable: boolean;
  billing_mode: 'free_local' | 'included_plan' | 'metered_api';
  provider_profile: string;
  quota_status: 'ok' | 'exhausted' | 'unavailable' | 'auth_required';
  repo_permitted: boolean;
}

export interface ProjectPlanValidationResult {
  ok: boolean;
  code?: string;
  error?: string;
  topological_order?: string[];
}

export function isHumanOnlyProjectCategory(category: string): boolean {
  const norm = String(category ?? '').trim().toLowerCase();
  if (HUMAN_ONLY_PROJECT_CATEGORIES.has(norm)) return true;
  if (BOSS_TRIAGABLE_PROJECT_CATEGORIES.has(norm)) return false;
  // Fail closed: any unknown category requires human authority!
  return true;
}

/**
 * Decoupled, provider-neutral roster qualification matcher.
 * Never matches free-text nicknames or hard-coded model names; strictly filters within
 * `project.selected_roster_ids` respecting skills, availability, `localOnly`, quota, and load.
 */
export function selectQualifiedRosterAgent(
  project: Pick<ProjectRecord, 'selected_roster_ids'>,
  candidates: readonly RosterAgentCandidate[],
  requirement: {
    requiredSkills?: readonly string[];
    requiresRepoAccess?: boolean;
    localOnly?: boolean;
    allowMeteredApi?: boolean;
    excludeAgentIds?: readonly string[];
  },
): { ok: true; agent: RosterAgentCandidate } | { ok: false; code: string; error: string } {
  const rosterSet = new Set(project.selected_roster_ids);
  const excluded = new Set(requirement.excludeAgentIds ?? []);
  const reqSkills = (requirement.requiredSkills ?? []).map((s) => s.toLowerCase());

  const eligible: Array<{ candidate: RosterAgentCandidate; score: number }> = [];
  for (const c of candidates) {
    if (!rosterSet.has(c.agent_id)) continue;
    if (excluded.has(c.agent_id)) continue;
    if (!c.available || c.quota_status !== 'ok') continue;
    if (c.active_workers >= c.max_workers) continue;
    if (requirement.requiresRepoAccess && !c.repo_permitted) continue;
    if (requirement.localOnly && !c.local_only_capable) continue;
    if (requirement.allowMeteredApi === false && c.billing_mode === 'metered_api') continue;

    const candSkills = new Set(c.skills.map((s) => s.toLowerCase()));
    let matchedSkills = 0;
    for (const sk of reqSkills) {
      if (candSkills.has(sk)) matchedSkills++;
    }
    if (reqSkills.length > 0 && matchedSkills === 0) continue;

    const loadHeadroom = Math.max(0, c.max_workers - c.active_workers);
    const localBonus = c.billing_mode === 'free_local' ? 1 : 0;
    eligible.push({ candidate: c, score: matchedSkills * 100 + loadHeadroom * 10 + localBonus });
  }

  if (eligible.length === 0) {
    return {
      ok: false,
      code: 'NO_QUALIFIED_ROSTER_AGENT',
      error: 'No eligible roster agent inside project.selected_roster_ids satisfies availability, quota, localOnly, and skill constraints.',
    };
  }
  eligible.sort((a, b) => b.score - a.score || a.candidate.agent_id.localeCompare(b.candidate.agent_id));
  return { ok: true, agent: eligible[0]!.candidate };
}

/**
 * Validates a bounded Project DAG plan:
 * - Secret-free payload
 * - All assignees & reviewers strictly inside `project.selected_roster_ids`
 * - Independent reviewer separation (`reviewer_agent_id !== assignee_agent_id`)
 * - Within-project DAG dependencies with deterministic cycle rejection (`TASK_DAG_CYCLE`)
 * - Bounded fan-out (`nodes.length <= project.limits.maxChildThreads`)
 * - `localOnly` & `$0` budget ceiling enforcement
 */
export function validateProjectPlanDag(
  project: ProjectRecord,
  nodes: readonly ProjectPlanNode[],
  options: {
    projectLocalOnly?: boolean;
    maxBudgetUsd?: number;
  } = {},
): ProjectPlanValidationResult {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { ok: false, code: 'EMPTY_PROJECT_PLAN', error: 'Project plan must contain at least one work unit.' };
  }
  if (nodes.length > project.limits.maxChildThreads) {
    return {
      ok: false,
      code: 'PROJECT_CHILD_LIMIT_EXCEEDED',
      error: `Plan requests ${nodes.length} work units, exceeding project maxChildThreads (${project.limits.maxChildThreads}).`,
    };
  }
  try {
    assertNoSecretMaterial(nodes, 'project_plan');
  } catch (err) {
    return {
      ok: false,
      code: 'SECRET_MATERIAL_FORBIDDEN',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const roster = new Set(project.selected_roster_ids);
  const byId = new Map<string, ProjectPlanNode>();
  let totalCostUsd = 0;

  for (const node of nodes) {
    const id = String(node.work_unit_id ?? '').trim();
    if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) {
      return { ok: false, code: 'INVALID_WORK_UNIT_ID', error: `Invalid work_unit_id "${String(node.work_unit_id)}".` };
    }
    if (byId.has(id)) {
      return { ok: false, code: 'DUPLICATE_WORK_UNIT_ID', error: `Duplicate work_unit_id "${id}" in project plan.` };
    }
    if (!String(node.title ?? '').trim()) {
      return { ok: false, code: 'INVALID_WORK_UNIT', error: `Work unit "${id}" requires a non-empty title.` };
    }
    if (!VALID_DELIVERABLE_KINDS.has(node.deliverable_kind)) {
      return {
        ok: false,
        code: 'INVALID_DELIVERABLE_KIND',
        error: `Work unit "${id}" has invalid deliverable_kind "${String(node.deliverable_kind)}".`,
      };
    }
    if (!roster.has(node.assignee_agent_id)) {
      return {
        ok: false,
        code: 'AGENT_NOT_IN_PROJECT_ROSTER',
        error: `Assignee "${node.assignee_agent_id}" on "${id}" is not in project.selected_roster_ids.`,
      };
    }
    if (node.reviewer_agent_id) {
      if (!roster.has(node.reviewer_agent_id)) {
        return {
          ok: false,
          code: 'AGENT_NOT_IN_PROJECT_ROSTER',
          error: `Reviewer "${node.reviewer_agent_id}" on "${id}" is not in project.selected_roster_ids.`,
        };
      }
      if (node.reviewer_agent_id === node.assignee_agent_id) {
        return {
          ok: false,
          code: 'SELF_REVIEW_FORBIDDEN',
          error: `Work unit "${id}" violates independent review separation (reviewer === assignee "${node.assignee_agent_id}").`,
        };
      }
    }
    if (node.deliverable_kind === 'code_repo' && (!Array.isArray(node.acceptance_checks) || node.acceptance_checks.length === 0)) {
      return {
        ok: false,
        code: 'ACCEPTANCE_CHECKS_REQUIRED',
        error: `Repository-mutating work unit "${id}" requires at least one acceptance check.`,
      };
    }
    const effectiveBilling = node.billing_mode ?? 'free_local';
    if ((options.projectLocalOnly || node.local_only) && effectiveBilling !== 'free_local') {
      return {
        ok: false,
        code: 'LOCAL_ONLY_VIOLATION',
        error: `Work unit "${id}" violates localOnly lock by requesting remote billing "${effectiveBilling}".`,
      };
    }
    const cost = typeof node.estimated_cost_usd === 'number' && Number.isFinite(node.estimated_cost_usd) ? node.estimated_cost_usd : 0;
    if (cost < 0) {
      return { ok: false, code: 'INVALID_COST_ESTIMATE', error: `Negative cost estimate on "${id}".` };
    }
    totalCostUsd += cost;
    byId.set(id, node);
  }

  if (options.maxBudgetUsd !== undefined && totalCostUsd > options.maxBudgetUsd + 1e-9) {
    return {
      ok: false,
      code: 'BUDGET_CAP_EXCEEDED',
      error: `Planned estimated spend ($${totalCostUsd.toFixed(4)}) exceeds authorized budget ceiling ($${options.maxBudgetUsd.toFixed(4)}).`,
    };
  }

  // Validate dependencies strictly inside this plan + Kahn's topological sort for cycle detection
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of byId.keys()) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const [id, node] of byId.entries()) {
    for (const dep of node.depends_on ?? []) {
      if (dep === id) {
        return { ok: false, code: 'TASK_DAG_CYCLE', error: `Work unit "${id}" cannot depend on itself.` };
      }
      if (!byId.has(dep)) {
        return { ok: false, code: 'UNKNOWN_DEPENDENCY', error: `Work unit "${id}" references unknown dependency "${dep}" outside project plan.` };
      }
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      dependents.get(dep)!.push(id);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const nxt of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(nxt) ?? 1) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }
  if (order.length !== byId.size) {
    return { ok: false, code: 'TASK_DAG_CYCLE', error: 'Dependency cycle detected in project task DAG.' };
  }
  return { ok: true, topological_order: order };
}

/**
 * Deterministic SHA-256 digest binding a Project DecisionReceipt strictly to:
 * `(lobby_id, project_id, thread_id, task_id, request_id, actor, revision, operation_digest)`.
 */
export function computeProjectApprovalTermsDigest(binding: {
  lobby_id: string;
  project_id: string;
  thread_id: string;
  task_id: string;
  request_id: string;
  category: string;
  project_revision: number;
  operation_digest: string;
}): string {
  const canonical = JSON.stringify({
    v: 'phase47.project_approval.v1',
    lobby_id: binding.lobby_id,
    project_id: binding.project_id,
    thread_id: binding.thread_id,
    task_id: binding.task_id,
    request_id: binding.request_id,
    category: binding.category,
    project_revision: binding.project_revision,
    operation_digest: binding.operation_digest,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Verifies a single-use Ed25519 DecisionReceipt against exact Project scope, trusted signers,
 * expiry window, revocation list, and replay ledger. Zero side effects may run if this returns `ok: false`.
 */
export function verifyProjectScopedDecisionReceipt(input: {
  receipt: DecisionReceipt | null | undefined;
  expectedLobbyId: string;
  expectedProjectId: string;
  expectedThreadId: string;
  expectedTaskId: string;
  expectedRequestId: string;
  expectedCategory: string;
  expectedProjectRevision: number;
  expectedOperationDigest: string;
  expectedAgentId?: string;
  expectedDecidedBy?: string;
  expectedDecision?: 'approved' | 'rejected' | 'deferred';
  trustedPublicKeysPem: readonly string[];
  revokedSignerIds?: ReadonlySet<string>;
  consumedDigests?: ReadonlySet<string>;
  maxAgeMs?: number;
  nowMs?: number;
}): { ok: true; payloadDigest: string; signerId: string } | { ok: false; code: string; error: string } {
  const { receipt } = input;
  if (!receipt || typeof receipt !== 'object') {
    return { ok: false, code: 'RECEIPT_REQUIRED', error: 'Signed DecisionReceipt is required for human-only project authority.' };
  }
  if (!input.trustedPublicKeysPem || input.trustedPublicKeysPem.length === 0) {
    return { ok: false, code: 'NO_TRUSTED_SIGNERS', error: 'No trusted signer public keys configured; failing closed.' };
  }
  const signerId = String(receipt.signer?.id ?? '').trim();
  if (!signerId) {
    return { ok: false, code: 'INVALID_SIGNER', error: 'DecisionReceipt missing signer.id.' };
  }
  if (input.revokedSignerIds?.has(signerId)) {
    return { ok: false, code: 'SIGNER_REVOKED', error: `DecisionReceipt signer "${signerId}" has been revoked.` };
  }

  // Cryptographic signature verification against authoritative trusted keys ONLY
  let verifiedKeyMatch = false;
  for (const pubPem of input.trustedPublicKeysPem) {
    const res = verifyDecisionReceiptEd25519(receipt, {
      expectedPublicKey: pubPem,
      requireTrustedSigner: true,
    });
    if (res.valid) {
      verifiedKeyMatch = true;
      break;
    }
  }
  if (!verifiedKeyMatch) {
    return { ok: false, code: 'RECEIPT_SIGNATURE_INVALID', error: 'DecisionReceipt signature does not match any authoritative trusted signer.' };
  }

  const p = receipt.payload;
  if (p.version !== 1) {
    return { ok: false, code: 'RECEIPT_VERSION_UNSUPPORTED', error: 'DecisionReceipt payload.version must be 1.' };
  }
  if (p.lobby_id !== input.expectedLobbyId) {
    return { ok: false, code: 'RECEIPT_SCOPE_MISMATCH', error: 'DecisionReceipt lobby_id mismatch.' };
  }
  if (p.request_id !== input.expectedRequestId) {
    return { ok: false, code: 'RECEIPT_SCOPE_MISMATCH', error: 'DecisionReceipt request_id mismatch.' };
  }
  if (input.expectedAgentId && p.agent_id !== input.expectedAgentId) {
    return { ok: false, code: 'RECEIPT_AGENT_MISMATCH', error: `DecisionReceipt agent_id "${p.agent_id}" does not match "${input.expectedAgentId}".` };
  }
  if (input.expectedDecidedBy && p.decided_by !== input.expectedDecidedBy) {
    return { ok: false, code: 'RECEIPT_ACTOR_MISMATCH', error: `DecisionReceipt decided_by "${p.decided_by}" does not match acting approver.` };
  }
  if (input.expectedDecision && p.decision !== input.expectedDecision) {
    return { ok: false, code: 'RECEIPT_DECISION_MISMATCH', error: `DecisionReceipt decision "${p.decision}" does not match "${input.expectedDecision}".` };
  }

  const expectedTermsDigest = computeProjectApprovalTermsDigest({
    lobby_id: input.expectedLobbyId,
    project_id: input.expectedProjectId,
    thread_id: input.expectedThreadId,
    task_id: input.expectedTaskId,
    request_id: input.expectedRequestId,
    category: input.expectedCategory,
    project_revision: input.expectedProjectRevision,
    operation_digest: input.expectedOperationDigest,
  });
  if (p.terms_digest !== expectedTermsDigest) {
    return {
      ok: false,
      code: 'RECEIPT_TERMS_MISMATCH',
      error: 'DecisionReceipt terms_digest does not match exact (lobby, project, thread, task, revision, operation_digest) binding.',
    };
  }

  // Freshness / expiry check
  const now = input.nowMs ?? Date.now();
  const maxAge = input.maxAgeMs ?? 15 * 60_000;
  const decidedMs = Date.parse(p.decided_at);
  if (!Number.isFinite(decidedMs) || decidedMs > now + 60_000 || now - decidedMs > maxAge) {
    return { ok: false, code: 'RECEIPT_EXPIRED', error: 'DecisionReceipt timestamp is expired or invalid.' };
  }

  // Single-use replay prevention
  if (input.consumedDigests?.has(receipt.payload_digest)) {
    return { ok: false, code: 'RECEIPT_REPLAYED', error: 'DecisionReceipt has already been consumed; single-use receipts cannot be replayed.' };
  }

  return { ok: true, payloadDigest: receipt.payload_digest, signerId };
}

/**
 * Evaluates whether a Project satisfies the strict Completion Gate before transitioning to `completed`:
 * - Every required work unit in the project outbox must be `completed` with verified evidence
 *   (or explicitly dispositioned as `explicitly_skipped`).
 * - Zero unresolved (`pending` / `quorum_pending`) required Requests bound to the project.
 */
export function evaluateProjectCompletionReadiness(input: {
  outboxRecords: readonly ProjectOutboxRecord[];
  pendingRequestIds: readonly string[];
  planNodes?: readonly ProjectPlanNode[] | null;
}): { ready: boolean; blocking_work_units: string[]; blocking_requests: string[]; reason?: string } {
  const blockingUnits: string[] = [];
  const planned = new Map(input.planNodes?.map((node) => [node.work_unit_id, node]));
  const seenUnits = new Set<string>();
  for (const rec of input.outboxRecords) {
    seenUnits.add(rec.work_unit_id);
    const node = planned.get(rec.work_unit_id);
    if (rec.disposition === 'explicitly_skipped' || (!rec.required && (!node || node.required === false))) continue;
    if (rec.status !== 'completed' || !rec.evidence || !rec.evidence.output_digest) {
      blockingUnits.push(rec.work_unit_id);
      continue;
    }
    const reviewer = node?.reviewer_agent_id ?? rec.reviewer_agent_id;
    if ((node && node.deliverable_kind !== rec.deliverable_kind)
        || rec.reconciliation_required
        || (rec.execution_mode === 'isolated_worktree' && !hasAuthoritativeTestVerification(rec.evidence, rec.tested_tree_sha256))
        || (rec.deliverable_kind === 'code_repo' && rec.evidence.verified_tests_passed !== true)
        || rec.evidence.pr_state === 'drift_detected'
        || (rec.evidence.ci_status && rec.evidence.ci_status !== 'passed')
        || (reviewer && (reviewer === rec.assignee_agent_id || rec.evidence.reviewer_agent_id !== reviewer
          || rec.evidence.review_verdict !== 'approved'))) {
      blockingUnits.push(rec.work_unit_id);
    }
  }
  if (Array.isArray(input.planNodes)) {
    for (const node of input.planNodes) {
      if (node.required !== false && !seenUnits.has(node.work_unit_id)) {
        blockingUnits.push(`undispatched:${node.work_unit_id}`);
      }
    }
  }
  const blockingRequests = [...input.pendingRequestIds];
  if (blockingUnits.length > 0 || blockingRequests.length > 0) {
    return {
      ready: false,
      blocking_work_units: blockingUnits,
      blocking_requests: blockingRequests,
      reason: `Project completion blocked: ${blockingUnits.length} unverified/incomplete work unit(s) and ${blockingRequests.length} pending request(s).`,
    };
  }
  return { ready: true, blocking_work_units: [], blocking_requests: [] };
}

/**
 * Verifies that reassigning/resuming a work unit never silently switches billing mode or
 * violates a `localOnly` lock without explicit human authorization.
 */
export function assertNoSilentBillingSwitch(input: {
  previousBillingMode: 'free_local' | 'included_plan' | 'metered_api';
  nextBillingMode: 'free_local' | 'included_plan' | 'metered_api';
  localOnly: boolean;
  explicitBillingSwitchApproved?: boolean;
}): { ok: true } | { ok: false; code: string; error: string } {
  if (input.localOnly && input.nextBillingMode !== 'free_local') {
    return {
      ok: false,
      code: 'LOCAL_ONLY_VIOLATION',
      error: 'Work unit is locked to localOnly; cannot route to remote/paid runtime.',
    };
  }
  const rank = { free_local: 0, included_plan: 1, metered_api: 2 } as const;
  if (!Object.hasOwn(rank, input.nextBillingMode)) {
    return { ok: false, code: 'INVALID_BILLING_MODE', error: 'Choose a recognized billing mode.' };
  }
  if (input.nextBillingMode === 'metered_api' && input.previousBillingMode !== 'metered_api' && input.explicitBillingSwitchApproved) {
    return { ok: false, code: 'SPEND_APPROVAL_REQUIRED', error: 'Submit a new metered operation with a signed spend approval.' };
  }
  if (rank[input.nextBillingMode] > rank[input.previousBillingMode] && !input.explicitBillingSwitchApproved) {
    return {
      ok: false,
      code: 'SILENT_BILLING_SWITCH_FORBIDDEN',
      error: `Refusing silent billing escalation from "${input.previousBillingMode}" to "${input.nextBillingMode}" without explicit human approval.`,
    };
  }
  return { ok: true };
}

/**
 * Losslessly normalizes a pre-v7.1.0 `ProjectOutboxRecord` on load/migration:
 * - Defaults omitted `execution_mode` to `'draft_proposal'`.
 * - Tags legacy `verified_tests_passed: true` records lacking explicit provenance as
 *   `'legacy_worker_reported'` (never silently promoting them to `'aos_verified'`).
 */
export function normalizeLegacyOutboxRecord(rec: ProjectOutboxRecord): ProjectOutboxRecord {
  const clone = structuredClone(rec);
  if (!clone.execution_mode) {
    clone.execution_mode = 'draft_proposal';
  }
  if (clone.evidence && clone.evidence.verified_tests_passed === true && !clone.evidence.verification_provenance) {
    clone.evidence.verification_provenance = 'legacy_worker_reported';
  }
  return clone;
}

/**
 * Returns true ONLY when independent AOS (`aos_verified`) or reconciled CI (`ci_observed`)
 * verification passed for the expected tree digest. Caller self-reports (`worker_reported`)
 * and legacy migrated records (`legacy_worker_reported`) NEVER satisfy authoritative readiness.
 */
export function hasAuthoritativeTestVerification(
  evidence: ProjectWorkUnitEvidence | null | undefined,
  expectedTreeSha256?: string | null,
): boolean {
  if (!evidence || evidence.verified_tests_passed !== true) return false;
  if (evidence.verification_provenance !== 'aos_verified' && evidence.verification_provenance !== 'ci_observed') {
    return false;
  }
  if (!expectedTreeSha256 || !/^[a-f0-9]{64}$/.test(expectedTreeSha256)
      || evidence.tested_tree_sha256 !== expectedTreeSha256 || evidence.output_digest !== expectedTreeSha256) return false;
  const verdicts = evidence.verification_verdicts;
  return Array.isArray(verdicts) && verdicts.some(v => v?.required === true)
    && verdicts.every(v => v?.artifactSha256 === expectedTreeSha256
      && (v.required === false || v.passed === true) && Boolean(v.verdictId && v.verifierId));
}

/**
 * Computes transparent executor eligibility & capability explanations for Hosted boards so
 * operators immediately understand why `code_repo` units require a worktree-capable Desktop
 * worker (or future Phase 51 paired node) rather than a Hosted text-only worker.
 */
export function describeHostedCodeUnitExecutors(
  op: Pick<ProjectOutboxRecord, 'deliverable_kind' | 'requires_worktree' | 'local_only' | 'assignee_agent_id'>,
): { eligible_executors: EligibleExecutorSummary[]; capability_reason: string | null } {
  if (op.deliverable_kind === 'code_repo' || op.requires_worktree) {
    return {
      eligible_executors: [
        {
          executor_id: 'desktop-isolated-worktree',
          kind: 'desktop_worktree_cli',
          capabilities: ['isolated_worktree', 'file_edit', 'aos_verifier', 'workbench_review'],
          eligible: false,
          reason: 'A local checkout with an approved editing profile is required. No paired Desktop worker has been confirmed.',
        },
        {
          executor_id: `hosted-text:${op.assignee_agent_id}`,
          kind: 'hosted_text_worker',
          capabilities: ['docs_text', 'review'],
          eligible: false,
          reason: 'Hosted cloud workers are restricted to text/review drafts and cannot mutate repository worktrees (PROJECT_WORKTREE_REQUIRED).',
        },
      ],
      capability_reason:
        'PROJECT_WORKTREE_REQUIRED: Code changes require a Desktop isolated-worktree worker (or paired execution node) with independent AOS verification. Hosted cloud workers run text/review drafts only.',
    };
  }
  return {
    eligible_executors: [
      {
        executor_id: `hosted-text:${op.assignee_agent_id}`,
        kind: 'hosted_text_worker',
        capabilities: ['docs_text', 'review'],
        eligible: !op.local_only,
        reason: op.local_only
          ? 'Unit is locked local_only=true; execute on Desktop local runtime only.'
          : 'Eligible for confirmed single-turn Hosted text/review draft.',
      },
    ],
    capability_reason: op.local_only ? 'LOCAL_ONLY_LOCKED: Execute on Desktop local model only.' : null,
  };
}

/**
 * Phase 48 / Sprint 48.0.3 — Canonical terms digest for human-authorized Draft PR publication
 * bound to exact `(project_id, operation_id, assignment_revision, reviewed_selection_digest,
 * target_repo, target_base_branch, action: 'publish_draft_pr')`.
 */
export function computeDraftPrApprovalTermsDigest(params: {
  projectId: string;
  operationId: string;
  assignmentRevision: number;
  reviewedSelectionDigest: string;
  targetRepo: string;
  targetBaseBranch: string;
  workbenchTermsDigest?: string;
}): string {
  const canonical = JSON.stringify({
    action: 'publish_draft_pr',
    assignment_revision: params.assignmentRevision,
    operation_id: params.operationId,
    project_id: params.projectId,
    reviewed_selection_digest: params.reviewedSelectionDigest,
    target_base_branch: params.targetBaseBranch,
    target_repo: params.targetRepo,
    workbench_terms_digest: params.workbenchTermsDigest,
  });
  return createHash('sha256').update(`agent-os-draft-pr-terms-v1:${canonical}`, 'utf8').digest('hex');
}
