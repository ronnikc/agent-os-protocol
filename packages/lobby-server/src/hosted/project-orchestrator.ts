// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-B) — Hosted Project Boss Orchestration Engine.
 *
 * Implements durable `project_dispatch_outbox` persistence, atomic child-Thread + canonical
 * `LobbyTask` linkage, file-path lease serialization vs. parallel independent DAG nodes,
 * `assignment_revision` + `lease_token` fencing (`409 WORK_UNIT_FENCED`), crash/restart/PR-drift
 * reconciliation, Boss vs. Human Request triage with single-use Ed25519 DecisionReceipts,
 * zero silent billing switches, and structured Root Thread handoff envelopes.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  VALID_DELIVERABLE_KINDS,
  VALID_OUTBOX_CONTROL_ACTIONS,
  VALID_OUTBOX_REPORT_STATUSES,
  VALID_PROJECT_DECISIONS,
  VALID_REVIEW_VERDICTS,
  assertNoSecretMaterial,
  assertNoSilentBillingSwitch,
  computeProjectApprovalTermsDigest,
  evaluateProjectCompletionReadiness,
  isHumanOnlyProjectCategory,
  normalizeLobbyThread,
  pathsOverlapPrefix,
  validateProjectPlanDag,
  verifyProjectScopedDecisionReceipt,
  type DecisionReceipt,
  type LobbyMessage,
  type LobbyRequest,
  type LobbyRequestCategory,
  type LobbyTask,
  type LobbyThread,
  type ProjectDeliverableKind,
  type ProjectOutboxRecord,
  type ProjectPlanNode,
  type ProjectPlanSpec,
  type ProjectRecord,
  type ProjectWorkUnitEvidence,
  type ProjectWorkUnitStatus,
} from '@agent-os-protocol/protocol-core';
import { ProjectStoreError, type LobbyStore } from '../store.js';

export class ProjectOrchestrationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ProjectOrchestrationError';
  }
}

export interface ProjectDispatchHooks {
  /** Optional real isolated worktree/branch creator invoked ONLY for `deliverable_kind === 'code_repo'`. */
  createWorktree?: (input: {
    project: ProjectRecord;
    outbox: ProjectOutboxRecord;
  }) => Promise<{ branch: string; worktreePath: string; repoSha?: string }>;
  /** Optional real runtime executor invoked after outbox + task + thread are durably committed. */
  dispatchRuntime?: (input: {
    project: ProjectRecord;
    outbox: ProjectOutboxRecord;
    task: LobbyTask;
    thread: LobbyThread;
  }) => Promise<{ runtimeSessionId: string; status?: 'active' | 'queued' }>;
  /** Optional event hook for structured audit events & authorized WS broadcasts. */
  onTaskUpserted?: (lobbyId: string, task: LobbyTask) => Promise<void> | void;
  onRootHandoffMessage?: (lobbyId: string, thread: LobbyThread, message: LobbyMessage) => Promise<void> | void;
}

function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
  const na = a.map(norm).filter(Boolean);
  const nb = b.map(norm).filter(Boolean);
  for (const pa of na) {
    for (const pb of nb) {
      if (pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)) return true;
    }
  }
  return false;
}

function mapOutboxToTaskStatus(status: ProjectWorkUnitStatus): LobbyTask['status'] {
  switch (status) {
    case 'queued':
    case 'blocked':
    case 'idle':
      return 'pending';
    case 'active':
    case 'in_review':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
  }
}

export async function saveValidatedProjectPlan(
  store: LobbyStore,
  project: ProjectRecord,
  input: {
    actorId: string;
    goal?: string;
    deliveryWorkflowTrack?: ProjectPlanSpec['delivery_workflow_track'];
    nodes: ProjectPlanNode[];
    projectLocalOnly?: boolean;
    maxBudgetUsd?: number;
  },
): Promise<{ plan: ProjectPlanSpec; topologicalOrder: string[] }> {
  if (project.status === 'archived') {
    throw new ProjectOrchestrationError('PROJECT_ARCHIVED', `Project "${project.project_id}" is archived.`, 409);
  }
  const validation = validateProjectPlanDag(project, input.nodes, {
    projectLocalOnly: input.projectLocalOnly,
    maxBudgetUsd: input.maxBudgetUsd,
  });
  if (!validation.ok) {
    const status =
      validation.code === 'AGENT_NOT_IN_PROJECT_ROSTER' ||
      validation.code === 'SELF_REVIEW_FORBIDDEN' ||
      validation.code === 'LOCAL_ONLY_VIOLATION' ||
      validation.code === 'BUDGET_CAP_EXCEEDED'
        ? 403
        : validation.code === 'PROJECT_CHILD_LIMIT_EXCEEDED'
          ? 409
          : 400;
    throw new ProjectOrchestrationError(validation.code ?? 'INVALID_PLAN', validation.error ?? 'Invalid project plan.', status);
  }
  const prev = await store.getProjectPlan(project.lobby_id, project.project_id);
  const plan: ProjectPlanSpec = {
    plan_id: prev?.plan_id ?? `plan_${randomUUID().slice(0, 12)}`,
    project_id: project.project_id,
    lobby_id: project.lobby_id,
    plan_revision: (prev?.plan_revision ?? 0) + 1,
    goal: (input.goal ?? project.goal).trim(),
    created_by: input.actorId,
    created_at: new Date().toISOString(),
    delivery_workflow_track: input.deliveryWorkflowTrack ?? null,
    nodes: structuredClone(input.nodes),
  };
  const saved = await store.saveProjectPlan(plan);
  return { plan: saved, topologicalOrder: validation.topological_order ?? [] };
}

export async function dispatchProjectWorkUnit(
  store: LobbyStore,
  project: ProjectRecord,
  input: {
    actorId: string;
    idempotencyKey: string;
    node: ProjectPlanNode;
    repoSha?: string | null;
    contextSnapshotDigest?: string | null;
    contextRevision?: number | null;
    simulateCrashBeforeSideEffects?: boolean;
    simulateCrashAfterSideEffects?: boolean;
    hooks?: ProjectDispatchHooks;
  },
): Promise<{
  outbox: ProjectOutboxRecord;
  task: LobbyTask;
  childThread: LobbyThread;
  replayed: boolean;
  blockingRequest?: LobbyRequest;
}> {
  if (project.status === 'archived') {
    throw new ProjectOrchestrationError('PROJECT_ARCHIVED', `Project "${project.project_id}" is archived.`, 409);
  }
  if (project.status === 'paused') {
    throw new ProjectOrchestrationError('PROJECT_PAUSED', `Project "${project.project_id}" is paused; resume before dispatching.`, 409);
  }
  if (project.status === 'completed') {
    throw new ProjectOrchestrationError('PROJECT_COMPLETED', `Project "${project.project_id}" is already completed.`, 409);
  }
  const idem = String(input.idempotencyKey ?? '').trim();
  if (!idem) {
    throw new ProjectOrchestrationError('IDEMPOTENCY_KEY_REQUIRED', 'idempotency_key is required for durable dispatch.', 400);
  }

  // Validate single node + project roster/review/localOnly invariants (H3/H4)
  const { node } = input;
  const wid = String(node.work_unit_id ?? '').trim();
  if (!wid || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(wid)) {
    throw new ProjectOrchestrationError('INVALID_WORK_UNIT_ID', `Invalid work_unit_id "${String(node.work_unit_id)}".`, 400);
  }
  if (!String(node.title ?? '').trim()) {
    throw new ProjectOrchestrationError('INVALID_WORK_UNIT', 'Work unit requires a non-empty title.', 400);
  }
  if (!VALID_DELIVERABLE_KINDS.has(node.deliverable_kind)) {
    throw new ProjectOrchestrationError('INVALID_DELIVERABLE_KIND', `Invalid deliverable_kind "${String(node.deliverable_kind)}".`, 400);
  }
  if (node.deliverable_kind === 'code_repo' && (!Array.isArray(node.acceptance_checks) || node.acceptance_checks.length === 0)) {
    throw new ProjectOrchestrationError('ACCEPTANCE_CHECKS_REQUIRED', 'Repository-mutating work unit requires at least one acceptance check.', 400);
  }
  if (typeof node.estimated_cost_usd === 'number' && (!Number.isFinite(node.estimated_cost_usd) || node.estimated_cost_usd < 0)) {
    throw new ProjectOrchestrationError('INVALID_COST_ESTIMATE', 'estimated_cost_usd must be a non-negative finite number.', 400);
  }
  try {
    assertNoSecretMaterial(node, 'dispatch_work_unit');
  } catch (err) {
    throw new ProjectOrchestrationError('SECRET_MATERIAL_FORBIDDEN', err instanceof Error ? err.message : String(err), 400);
  }
  if (!project.selected_roster_ids.includes(node.assignee_agent_id)) {
    throw new ProjectOrchestrationError(
      'AGENT_NOT_IN_PROJECT_ROSTER',
      `Assignee "${node.assignee_agent_id}" is not in project.selected_roster_ids.`,
      403,
    );
  }
  if (node.reviewer_agent_id) {
    if (!project.selected_roster_ids.includes(node.reviewer_agent_id)) {
      throw new ProjectOrchestrationError(
        'AGENT_NOT_IN_PROJECT_ROSTER',
        `Reviewer "${node.reviewer_agent_id}" is not in project.selected_roster_ids.`,
        403,
      );
    }
    if (node.reviewer_agent_id === node.assignee_agent_id) {
      throw new ProjectOrchestrationError(
        'SELF_REVIEW_FORBIDDEN',
        `Independent review required: reviewer cannot equal assignee "${node.assignee_agent_id}".`,
        403,
      );
    }
  }
  const effectiveBilling = node.billing_mode ?? 'free_local';
  if (node.local_only && effectiveBilling !== 'free_local') {
    throw new ProjectOrchestrationError('LOCAL_ONLY_VIOLATION', `localOnly work unit cannot use "${effectiveBilling}" billing.`, 403);
  }

  // Check idempotency replay before allocating new threads/tasks
  const existingOutbox = await store.listProjectOutbox(project.lobby_id, project.project_id);
  const replayedRec = existingOutbox.find((r) => r.idempotency_key === idem);
  if (replayedRec) {
    const t = await store.getTask(project.lobby_id, replayedRec.task_id);
    const r = await store.getRoom(project.lobby_id, replayedRec.child_thread_id);
    if (t && r) {
      return {
        outbox: replayedRec,
        task: t,
        childThread: normalizeLobbyThread(r),
        replayed: true,
      };
    }
  }

  // Validate dependencies strictly inside this project + cycle check
  const existingByWorkUnit = new Map(existingOutbox.map((o) => [o.work_unit_id, o]));
  if (existingByWorkUnit.has(node.work_unit_id)) {
    throw new ProjectOrchestrationError(
      'DUPLICATE_WORK_UNIT_ID',
      `Work unit "${node.work_unit_id}" has already been dispatched in project "${project.project_id}".`,
      409,
    );
  }
  const depTaskIds: string[] = [];
  const depDigests: Record<string, string> = {};
  let depsAllCompleted = true;
  let depFailed = false;
  for (const depUnitId of node.depends_on ?? []) {
    if (depUnitId === node.work_unit_id) {
      throw new ProjectOrchestrationError('TASK_DAG_CYCLE', `Work unit "${node.work_unit_id}" cannot depend on itself.`, 400);
    }
    const depRec = existingByWorkUnit.get(depUnitId);
    if (!depRec) {
      throw new ProjectOrchestrationError(
        'UNKNOWN_DEPENDENCY',
        `Dependency work unit "${depUnitId}" does not exist in project "${project.project_id}".`,
        400,
      );
    }
    depTaskIds.push(depRec.task_id);
    if (depRec.evidence?.output_digest) depDigests[depUnitId] = depRec.evidence.output_digest;
    if (depRec.status === 'failed' || depRec.status === 'cancelled') depFailed = true;
    if (depRec.status !== 'completed') depsAllCompleted = false;
  }

  // Check active worker concurrency cap & file-path lease conflicts
  const activeWorkers = existingOutbox.filter((o) => o.status === 'active' || o.status === 'in_review');
  const activeWorktrees = existingOutbox.filter((o) => o.requires_worktree && (o.status === 'active' || o.status === 'in_review'));
  const targetPaths = (node.target_paths ?? []).map((p) => String(p).trim()).filter(Boolean);
  const conflictingLease = activeWorkers.find((o) => pathsOverlap(o.target_paths, targetPaths));
  const requiresWorktree = node.deliverable_kind === 'code_repo';
  const atWorkerCap = activeWorkers.length >= project.limits.maxActiveWorkers;
  const atWorktreeCap = requiresWorktree && activeWorktrees.length >= project.limits.maxConcurrentWorktrees;

  const now = new Date().toISOString();
  const operationId = `op_${randomUUID().slice(0, 12)}`;
  const taskId = `ptask_${randomUUID().slice(0, 12)}`;
  const childThreadId = `proj-${project.project_id.slice(5, 11)}-${node.work_unit_id.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 24)}-${randomUUID().slice(0, 4)}`;
  const attemptId = `att_${randomUUID().slice(0, 8)}`;
  const leaseToken = `lease_${randomUUID().replace(/-/g, '')}`;

  let initialStatus: ProjectWorkUnitStatus = 'queued';
  let blockedReason: string | null = null;
  if (depFailed) {
    initialStatus = 'blocked';
    blockedReason = 'upstream_dependency_failed';
  } else if (!depsAllCompleted) {
    initialStatus = 'queued';
    blockedReason = 'waiting_on_dependencies';
  } else if (node.requires_human_approval) {
    initialStatus = 'blocked';
    blockedReason = `awaiting_human_approval:${node.approval_category || 'scope_change'}`;
  } else if (conflictingLease) {
    initialStatus = 'queued';
    blockedReason = `file_lease_busy:${conflictingLease.operation_id}`;
  } else if (atWorkerCap || atWorktreeCap) {
    initialStatus = 'queued';
    blockedReason = atWorktreeCap ? 'max_concurrent_worktrees_reached' : 'max_active_workers_reached';
  }

  // Step 1: Persist durable outbox record BEFORE spawning worktrees/runtimes!
  const outboxDraft: ProjectOutboxRecord = {
    operation_id: operationId,
    idempotency_key: idem,
    project_id: project.project_id,
    lobby_id: project.lobby_id,
    task_id: taskId,
    work_unit_id: node.work_unit_id,
    child_thread_id: childThreadId,
    attempt_id: attemptId,
    assignment_revision: 1,
    lease_token: leaseToken,
    runtime_session_id: null,
    repo_sha: input.repoSha ?? null,
    dependency_digests: depDigests,
    deliverable_kind: node.deliverable_kind,
    assignee_agent_id: node.assignee_agent_id,
    reviewer_agent_id: node.reviewer_agent_id ?? null,
    depends_on: [...(node.depends_on ?? [])],
    target_paths: targetPaths,
    acceptance_checks: [...(node.acceptance_checks ?? [])],
    requires_worktree: requiresWorktree,
    worktree_branch: null,
    worktree_path: null,
    status: initialStatus,
    continuation_boundary: 'hosted_server_side',
    provider_profile: node.provider_profile ?? 'roster-configured',
    billing_mode: node.billing_mode ?? 'free_local',
    local_only: node.local_only === true,
    estimated_cost_usd: typeof node.estimated_cost_usd === 'number' ? node.estimated_cost_usd : 0,
    blocked_by_request_id: null,
    blocked_reason: blockedReason,
    requires_human_approval: node.requires_human_approval === true,
    approval_category: node.approval_category ?? null,
    required: node.required !== false,
    disposition: 'active',
    context_snapshot_digest: input.contextSnapshotDigest ?? null,
    context_revision: input.contextRevision ?? null,
    evidence: null,
    seen_result_ids: [],
    last_error: null,
    created_at: now,
    updated_at: now,
    completed_at: null,
  };

  const createdOutbox = await store.createProjectOutboxAtomic(outboxDraft);
  let outbox = createdOutbox.record;

  // Deterministic crash-recovery test seam: simulated crash right after durable outbox write, BEFORE side effects
  if (input.simulateCrashBeforeSideEffects) {
    throw new ProjectOrchestrationError(
      'SIMULATED_CRASH_PRE_SIDE_EFFECT',
      `Simulated crash after persisting outbox ${outbox.operation_id} and before creating child thread/worktree.`,
      503,
      { operation_id: outbox.operation_id },
    );
  }

  // Step 2: Atomically create 1 real child Thread bound to project + 1 canonical LobbyTask
  const lobby = await store.getLobby(project.lobby_id);
  const childThreadSpec: LobbyThread = normalizeLobbyThread(
    {
      room_id: childThreadId,
      thread_id: childThreadId,
      lobby_id: project.lobby_id,
      name: node.title.slice(0, 80),
      title: node.title.slice(0, 100),
      goal: node.description.slice(0, 400),
      visibility: 'workspace',
      assigned_agents: [node.assignee_agent_id, ...(node.reviewer_agent_id ? [node.reviewer_agent_id] : [])],
      boss_mode: project.boss_agent_id ? 'inherit' : 'none',
      boss_agent_id: null,
      status: 'active',
      revision: 1,
      created_at: now,
      updated_at: now,
      created_by: input.actorId,
      project_id: project.project_id,
      parent_thread_id: project.root_thread_id,
      thread_role: 'project_child',
      thread_depth: 1,
      linked_task_id: taskId,
      linked_work_unit_id: node.work_unit_id,
      context_revision: input.contextRevision ?? null,
      provenance: { createdBy: input.actorId, createdVia: 'boss_delegation' },
    },
    lobby?.visibility,
  );
  const { thread: childThread } = await store.createProjectChildThreadAtomic(
    project.lobby_id,
    project.project_id,
    childThreadSpec,
  );

  const seq = await store.nextSeq(project.lobby_id);
  let task: LobbyTask = {
    task_id: taskId,
    lobby_id: project.lobby_id,
    org_id: lobby?.org_id ?? 'default',
    room_id: childThread.thread_id,
    project_id: project.project_id,
    root_thread_id: project.root_thread_id,
    child_thread_id: childThread.thread_id,
    assigned_by: input.actorId,
    assigned_to: node.assignee_agent_id,
    assigned_at: now,
    title: node.title.slice(0, 200),
    description: node.description,
    priority: 'normal',
    category:
      node.deliverable_kind === 'code_repo'
        ? 'implementation'
        : node.deliverable_kind === 'review'
          ? 'code_review'
          : 'documentation',
    output_mode: requiresWorktree ? 'repository' : 'text',
    status: mapOutboxToTaskStatus(outbox.status),
    depends_on: depTaskIds.length > 0 ? depTaskIds : undefined,
    dag_state: depsAllCompleted ? (depFailed ? 'failed' : 'ready') : 'waiting',
    seq,
    context: {
      project_id: project.project_id,
      work_unit_id: node.work_unit_id,
      operation_id: outbox.operation_id,
      deliverable_kind: node.deliverable_kind,
      reviewer_agent_id: node.reviewer_agent_id ?? null,
    },
  };
  await store.upsertTask(task);
  await input.hooks?.onTaskUpserted?.(project.lobby_id, task);

  // Step 3: If human approval is required, create scoped pending LobbyRequest bound to exact terms_digest
  let blockingRequest: LobbyRequest | undefined;
  if (node.requires_human_approval && depsAllCompleted && !depFailed) {
    const reqId = `preq_${randomUUID().slice(0, 10)}`;
    const category = (node.approval_category || 'scope_change') as LobbyRequestCategory;
    const operationDigest = createHash('sha256')
      .update(JSON.stringify({ op: outbox.operation_id, workUnit: node.work_unit_id, paths: targetPaths, cost: outbox.estimated_cost_usd }))
      .digest('hex');
    const latestProj = (await store.getProject(project.lobby_id, project.project_id)) ?? project;
    const termsDigest = computeProjectApprovalTermsDigest({
      lobby_id: project.lobby_id,
      project_id: project.project_id,
      thread_id: childThread.thread_id,
      task_id: taskId,
      request_id: reqId,
      category,
      project_revision: latestProj.revision,
      operation_digest: operationDigest,
    });
    blockingRequest = await store.createLobbyRequest({
      request_id: reqId,
      agent_id: node.assignee_agent_id,
      agent_display_name: node.assignee_agent_id,
      category,
      title: `Approval required: ${node.title}`,
      description: node.description,
      status: 'pending',
      project_id: project.project_id,
      root_thread_id: project.root_thread_id,
      child_thread_id: childThread.thread_id,
      terms_digest: termsDigest,
      context: {
        lobby_id: project.lobby_id,
        project_id: project.project_id,
        room_id: childThread.thread_id,
        task_id: taskId,
        operation_id: outbox.operation_id,
        operation_digest: operationDigest,
        project_revision: latestProj.revision,
        target_paths: targetPaths,
        estimated_cost_usd: outbox.estimated_cost_usd,
      },
      created_at: now,
      updated_at: now,
    });
    outbox = await store.updateProjectOutboxCas(
      project.lobby_id,
      project.project_id,
      outbox.operation_id,
      outbox.assignment_revision,
      (cur) => ({ ...cur, blocked_by_request_id: reqId, status: 'blocked' }),
    );
    return { outbox, task, childThread, replayed: false, blockingRequest };
  }

  // Step 4: If eligible to run right now, create isolated worktree (ONLY for code_repo!) and start runtime
  if (depsAllCompleted && !depFailed && !conflictingLease && !atWorkerCap && !atWorktreeCap && !node.requires_human_approval) {
    let branch: string | null = null;
    let wtPath: string | null = null;
    let repoSha = outbox.repo_sha;
    if (requiresWorktree && input.hooks?.createWorktree) {
      const wt = await input.hooks.createWorktree({ project, outbox });
      branch = wt.branch;
      wtPath = wt.worktreePath;
      if (wt.repoSha) repoSha = wt.repoSha;
    }
    let runtimeSessionId: string | null = null;
    let runStatus: ProjectWorkUnitStatus = 'active';
    if (input.hooks?.dispatchRuntime) {
      const run = await input.hooks.dispatchRuntime({ project, outbox, task, thread: childThread });
      runtimeSessionId = run.runtimeSessionId;
      if (run.status) runStatus = run.status;
    }
    outbox = await store.updateProjectOutboxCas(
      project.lobby_id,
      project.project_id,
      outbox.operation_id,
      outbox.assignment_revision,
      (cur) => ({
        ...cur,
        status: runStatus,
        blocked_reason: null,
        worktree_branch: branch,
        worktree_path: wtPath,
        repo_sha: repoSha,
        runtime_session_id: runtimeSessionId,
      }),
    );
    task = { ...task, status: mapOutboxToTaskStatus(outbox.status), dag_state: 'running' };
    await store.upsertTask(task);
    await input.hooks?.onTaskUpserted?.(project.lobby_id, task);

    if (input.simulateCrashAfterSideEffects) {
      throw new ProjectOrchestrationError(
        'SIMULATED_CRASH_POST_SIDE_EFFECT',
        `Simulated crash after dispatching ${outbox.operation_id} (runtime=${runtimeSessionId ?? 'none'}).`,
        503,
        { operation_id: outbox.operation_id },
      );
    }
  }

  return { outbox, task, childThread, replayed: false };
}

export async function reportProjectOutboxResult(
  store: LobbyStore,
  project: ProjectRecord,
  input: {
    operationId: string;
    expectedAssignmentRevision: number;
    leaseToken: string;
    actorAgentId: string;
    status: 'active' | 'in_review' | 'completed' | 'failed';
    resultId: string;
    summary: string;
    outputDigest?: string;
    verifiedTestsPassed?: boolean;
    testCommand?: string;
    commitSha?: string;
    prUrl?: string;
    ciStatus?: 'passed' | 'failed' | 'pending';
    artifactRefs?: string[];
    reviewVerdict?: 'approved' | 'changes_requested';
    errorMessage?: string;
    hooks?: ProjectDispatchHooks;
  },
): Promise<{
  outbox: ProjectOutboxRecord;
  deduplicated: boolean;
  promotedOperationIds: string[];
}> {
  if (project.status === 'archived') {
    throw new ProjectOrchestrationError('PROJECT_ARCHIVED', `Project "${project.project_id}" is archived.`, 409);
  }
  const cur = await store.getProjectOutbox(project.lobby_id, project.project_id, input.operationId);
  if (!cur) {
    throw new ProjectOrchestrationError('OUTBOX_NOT_FOUND', `Outbox operation "${input.operationId}" not found.`, 404);
  }
  if (cur.assignment_revision !== input.expectedAssignmentRevision || cur.lease_token !== input.leaseToken) {
    throw new ProjectOrchestrationError(
      'WORK_UNIT_FENCED',
      `Stale worker output rejected: expected revision ${cur.assignment_revision} and current lease_token.`,
      409,
    );
  }
  if (!VALID_OUTBOX_REPORT_STATUSES.has(input.status)) {
    throw new ProjectOrchestrationError('INVALID_OUTBOX_STATUS', `Invalid outbox report status "${String(input.status)}".`, 400);
  }
  if (input.reviewVerdict !== undefined && !VALID_REVIEW_VERDICTS.has(input.reviewVerdict)) {
    throw new ProjectOrchestrationError('INVALID_REVIEW_VERDICT', `Invalid review_verdict "${String(input.reviewVerdict)}".`, 400);
  }
  if (cur.blocked_by_request_id) {
    throw new ProjectOrchestrationError(
      'WORK_UNIT_BLOCKED',
      `Work unit "${cur.work_unit_id}" is blocked awaiting approval request "${cur.blocked_by_request_id}".`,
      409,
    );
  }
  if (cur.status !== 'active' && cur.status !== 'in_review') {
    throw new ProjectOrchestrationError(
      'WORK_UNIT_NOT_REPORTABLE',
      `Work unit "${cur.work_unit_id}" is "${cur.status}" and cannot accept execution reports.`,
      409,
    );
  }
  const rid = String(input.resultId ?? '').trim();
  if (!rid) {
    throw new ProjectOrchestrationError('RESULT_ID_REQUIRED', 'Unique result_id is required to prevent duplicate handoffs.', 400);
  }
  if (cur.seen_result_ids.includes(rid)) {
    return { outbox: cur, deduplicated: true, promotedOperationIds: [] };
  }

  // Enforce independent review separation on reviewer verdicts AND assignee binding on implementation reports (C1)
  if (input.reviewVerdict !== undefined) {
    if (input.actorAgentId === cur.assignee_agent_id) {
      throw new ProjectOrchestrationError(
        'SELF_REVIEW_FORBIDDEN',
        `Implementer "${input.actorAgentId}" cannot submit review verdict on own work unit "${cur.work_unit_id}".`,
        403,
      );
    }
    if (cur.reviewer_agent_id && input.actorAgentId !== cur.reviewer_agent_id) {
      throw new ProjectOrchestrationError(
        'REVIEWER_MISMATCH',
        `Expected designated reviewer "${cur.reviewer_agent_id}", got "${input.actorAgentId}".`,
        403,
      );
    }
  } else if (input.actorAgentId !== cur.assignee_agent_id) {
    throw new ProjectOrchestrationError(
      'ASSIGNEE_MISMATCH',
      `Implementation reports must come from assigned worker "${cur.assignee_agent_id}", got "${input.actorAgentId}".`,
      403,
    );
  }

  // Enforce verified evidence before transitioning to completed
  let targetStatus: ProjectWorkUnitStatus = input.status;
  if (targetStatus === 'completed') {
    const digest = String(input.outputDigest ?? cur.evidence?.output_digest ?? '').trim();
    if (!digest || !String(input.summary ?? '').trim()) {
      throw new ProjectOrchestrationError(
        'EVIDENCE_REQUIRED',
        'Completing a work unit requires verified summary and output_digest evidence.',
        409,
      );
    }
    if (cur.deliverable_kind === 'code_repo' && (input.verifiedTestsPassed ?? cur.evidence?.verified_tests_passed) !== true) {
      throw new ProjectOrchestrationError(
        'VERIFIED_TESTS_REQUIRED',
        'Repository-mutating work units require verified_tests_passed=true evidence before completion.',
        409,
      );
    }
    const verdict = input.reviewVerdict ?? cur.evidence?.review_verdict;
    if (cur.reviewer_agent_id && verdict !== 'approved') {
      // Transition honestly to in_review until the independent reviewer approves!
      targetStatus = 'in_review';
    }
  }

  const now = new Date().toISOString();
  const nextEvidence: ProjectWorkUnitEvidence = {
    result_id: rid,
    summary: String(input.summary ?? cur.evidence?.summary ?? '').slice(0, 1000),
    output_digest: String(input.outputDigest ?? cur.evidence?.output_digest ?? createHash('sha256').update(input.summary).digest('hex')),
    verified_tests_passed: input.verifiedTestsPassed ?? cur.evidence?.verified_tests_passed,
    test_command: input.testCommand ?? cur.evidence?.test_command,
    commit_sha: input.commitSha ?? cur.evidence?.commit_sha,
    pr_url: input.prUrl ?? cur.evidence?.pr_url,
    pr_state: input.prUrl ? 'open' : cur.evidence?.pr_state,
    ci_status: input.ciStatus ?? cur.evidence?.ci_status,
    artifact_refs: input.artifactRefs ?? cur.evidence?.artifact_refs,
    reviewer_agent_id: input.reviewVerdict ? input.actorAgentId : cur.evidence?.reviewer_agent_id,
    review_verdict: input.reviewVerdict ?? cur.evidence?.review_verdict,
    reported_at: now,
  };

  let dedupInCas = false;
  const updated = await store.updateProjectOutboxCas(
    project.lobby_id,
    project.project_id,
    cur.operation_id,
    cur.assignment_revision,
    (rec) => {
      if (rec.seen_result_ids.includes(rid)) {
        dedupInCas = true;
        return rec;
      }
      return {
        ...rec,
        status: targetStatus,
        evidence: nextEvidence,
        seen_result_ids: [...rec.seen_result_ids, rid].slice(-1000),
        last_error: targetStatus === 'failed' ? (input.errorMessage ?? input.summary) : null,
        completed_at: targetStatus === 'completed' ? now : rec.completed_at,
      };
    },
  );
  if (dedupInCas) {
    return { outbox: updated, deduplicated: true, promotedOperationIds: [] };
  }

  // Sync canonical LobbyTask
  const existingTask = await store.getTask(project.lobby_id, updated.task_id);
  if (existingTask) {
    const syncedTask: LobbyTask = {
      ...existingTask,
      status: mapOutboxToTaskStatus(updated.status),
      progress: updated.evidence?.summary,
      result: updated.status === 'completed' || updated.status === 'failed' ? updated.evidence?.summary : existingTask.result,
      result_pr_url: updated.evidence?.pr_url ?? existingTask.result_pr_url,
      result_ci_revision: updated.evidence?.commit_sha ?? existingTask.result_ci_revision,
      dag_state: updated.status === 'completed' ? 'completed' : updated.status === 'failed' ? 'failed' : 'running',
      ...(updated.status === 'completed' ? { completed_at: now } : {}),
    };
    await store.upsertTask(syncedTask);
    await input.hooks?.onTaskUpserted?.(project.lobby_id, syncedTask);
  }

  // Deliver concise structured handoff envelope to Root Thread (never dumping child transcript!)
  const rootRaw = await store.getRoom(project.lobby_id, project.root_thread_id);
  if (rootRaw) {
    const rootThread = normalizeLobbyThread(rootRaw);
    const seq = await store.nextSeq(project.lobby_id);
    const handoffMsg: LobbyMessage = {
      message_id: `handoff_${project.project_id.slice(0, 12)}_${cur.operation_id.slice(0, 12)}_${createHash('sha256').update(rid).digest('hex').slice(0, 12)}`,
      seq,
      from_agent_id: input.actorAgentId,
      to_agent_id: project.boss_agent_id ?? 'all',
      message_type: 'handoff',
      content: `[PROJECT HANDOFF · ${updated.work_unit_id} · ${updated.status}] ${nextEvidence.summary} (digest=${nextEvidence.output_digest.slice(0, 12)}${nextEvidence.commit_sha ? `, sha=${nextEvidence.commit_sha.slice(0, 8)}` : ''}${nextEvidence.pr_url ? `, pr=${nextEvidence.pr_url}` : ''})`,
      created_at: now,
      delivered: false,
      room_id: rootThread.thread_id,
      thread_id: rootThread.thread_id,
    };
    await store.appendMessage(project.lobby_id, handoffMsg);
    await input.hooks?.onRootHandoffMessage?.(project.lobby_id, rootThread, handoffMsg);
  }

  // Promote newly ready downstream DAG / file-lease queued units
  const promotedOperationIds = updated.status === 'completed'
    ? await promoteReadyProjectOutboxUnits(store, project, input.hooks)
    : [];

  return { outbox: updated, deduplicated: false, promotedOperationIds };
}

export async function promoteReadyProjectOutboxUnits(
  store: LobbyStore,
  project: ProjectRecord,
  hooks?: ProjectDispatchHooks,
): Promise<string[]> {
  if (project.status !== 'active') return [];
  const all = await store.listProjectOutbox(project.lobby_id, project.project_id);
  const byUnit = new Map(all.map((o) => [o.work_unit_id, o]));
  const active = all.filter((o) => o.status === 'active' || o.status === 'in_review');
  const promoted: string[] = [];

  for (const candidate of all) {
    if (candidate.status !== 'queued' || candidate.blocked_by_request_id) continue;
    const depsOk = candidate.depends_on.every((d) => byUnit.get(d)?.status === 'completed');
    if (!depsOk) continue;

    // C2 Path B: If dependent work unit requires human approval, create scoped blocking request & mark blocked instead of activating!
    if (candidate.requires_human_approval) {
      const reqId = `preq_${randomUUID().slice(0, 10)}`;
      const category = (candidate.approval_category || 'scope_change') as LobbyRequestCategory;
      const opDigest = createHash('sha256')
        .update(JSON.stringify({ op: candidate.operation_id, workUnit: candidate.work_unit_id, paths: candidate.target_paths, cost: candidate.estimated_cost_usd }))
        .digest('hex');
      const termsDigest = computeProjectApprovalTermsDigest({
        lobby_id: project.lobby_id,
        project_id: project.project_id,
        thread_id: candidate.child_thread_id,
        task_id: candidate.task_id,
        request_id: reqId,
        category,
        project_revision: project.revision,
        operation_digest: opDigest,
      });
      const nowIso = new Date().toISOString();
      await store.createLobbyRequest({
        request_id: reqId,
        agent_id: candidate.assignee_agent_id,
        agent_display_name: candidate.assignee_agent_id,
        category,
        title: `Approval required: ${candidate.work_unit_id}`,
        description: `Dependent work unit "${candidate.work_unit_id}" requires human approval before execution.`,
        status: 'pending',
        project_id: project.project_id,
        root_thread_id: project.root_thread_id,
        child_thread_id: candidate.child_thread_id,
        terms_digest: termsDigest,
        context: {
          lobby_id: project.lobby_id,
          project_id: project.project_id,
          room_id: candidate.child_thread_id,
          task_id: candidate.task_id,
          operation_id: candidate.operation_id,
          operation_digest: opDigest,
          project_revision: project.revision,
        },
        created_at: nowIso,
        updated_at: nowIso,
      });
      await store.updateProjectOutboxCas(
        project.lobby_id,
        project.project_id,
        candidate.operation_id,
        candidate.assignment_revision,
        (cur) => ({
          ...cur,
          status: 'blocked',
          blocked_by_request_id: reqId,
          blocked_reason: `awaiting_human_approval:${category}`,
        }),
      );
      continue;
    }

    if (active.length >= project.limits.maxActiveWorkers) break;
    if (candidate.requires_worktree && active.filter((a) => a.requires_worktree).length >= project.limits.maxConcurrentWorktrees) continue;
    if (active.some((a) => pathsOverlapPrefix(a.target_paths, candidate.target_paths))) continue;

    let branch = candidate.worktree_branch;
    let wtPath = candidate.worktree_path;
    let repoSha = candidate.repo_sha;
    if (candidate.requires_worktree && !wtPath && hooks?.createWorktree) {
      const wt = await hooks.createWorktree({ project, outbox: candidate });
      branch = wt.branch;
      wtPath = wt.worktreePath;
      if (wt.repoSha) repoSha = wt.repoSha;
    }
    let runtimeSessionId = candidate.runtime_session_id;
    const depDigests: Record<string, string> = { ...candidate.dependency_digests };
    for (const d of candidate.depends_on) {
      const dDigest = byUnit.get(d)?.evidence?.output_digest;
      if (dDigest) depDigests[d] = dDigest;
    }
    const existingTask = await store.getTask(project.lobby_id, candidate.task_id);
    const existingRoom = await store.getRoom(project.lobby_id, candidate.child_thread_id);
    if (!runtimeSessionId && existingTask && existingRoom && hooks?.dispatchRuntime) {
      const dispatched = await hooks.dispatchRuntime({
        project,
        outbox: candidate,
        task: existingTask,
        thread: normalizeLobbyThread(existingRoom),
      });
      runtimeSessionId = dispatched.runtimeSessionId;
    }
    const updated = await store.updateProjectOutboxCas(
      project.lobby_id,
      project.project_id,
      candidate.operation_id,
      candidate.assignment_revision,
      (cur) => ({
        ...cur,
        status: 'active',
        blocked_reason: null,
        dependency_digests: depDigests,
        worktree_branch: branch,
        worktree_path: wtPath,
        repo_sha: repoSha,
        runtime_session_id: runtimeSessionId,
      }),
    );
    const task = await store.getTask(project.lobby_id, updated.task_id);
    if (task) {
      const synced: LobbyTask = { ...task, status: 'in_progress', dag_state: 'running' };
      await store.upsertTask(synced);
      await hooks?.onTaskUpserted?.(project.lobby_id, synced);
    }
    active.push(updated);
    promoted.push(updated.operation_id);
  }
  return promoted;
}

export async function controlProjectOutboxUnit(
  store: LobbyStore,
  project: ProjectRecord,
  input: {
    operationId: string;
    action: 'reassign' | 'cancel' | 'pause' | 'resume' | 'quota_exhausted' | 'skip_disposition';
    expectedAssignmentRevision: number;
    nextAssigneeAgentId?: string;
    nextBillingMode?: 'free_local' | 'included_plan' | 'metered_api';
    nextProviderProfile?: string;
    explicitBillingSwitchApproved?: boolean;
    reason?: string;
    hooks?: ProjectDispatchHooks;
  },
): Promise<ProjectOutboxRecord> {
  if (project.status === 'archived') {
    throw new ProjectOrchestrationError('PROJECT_ARCHIVED', `Project "${project.project_id}" is archived.`, 409);
  }
  if (!VALID_OUTBOX_CONTROL_ACTIONS.has(input.action)) {
    throw new ProjectOrchestrationError('INVALID_CONTROL_ACTION', `Unknown control action "${String(input.action)}".`, 400);
  }
  const cur = await store.getProjectOutbox(project.lobby_id, project.project_id, input.operationId);
  if (!cur) {
    throw new ProjectOrchestrationError('OUTBOX_NOT_FOUND', `Outbox operation "${input.operationId}" not found.`, 404);
  }
  if ((input.action === 'reassign' || input.action === 'resume') && (cur.status === 'completed' || cur.status === 'cancelled')) {
    throw new ProjectOrchestrationError('WORK_UNIT_TERMINAL', `Cannot ${input.action} terminal work unit "${cur.work_unit_id}" (${cur.status}).`, 409);
  }

  if (input.action === 'reassign') {
    const nextAgent = String(input.nextAssigneeAgentId ?? '').trim();
    if (!nextAgent || !project.selected_roster_ids.includes(nextAgent)) {
      throw new ProjectOrchestrationError(
        'AGENT_NOT_IN_PROJECT_ROSTER',
        `Replacement assignee "${nextAgent}" is not in project.selected_roster_ids.`,
        403,
      );
    }
    if (cur.reviewer_agent_id && cur.reviewer_agent_id === nextAgent) {
      throw new ProjectOrchestrationError(
        'SELF_REVIEW_FORBIDDEN',
        `Cannot reassign work unit to its own independent reviewer "${nextAgent}".`,
        403,
      );
    }
    const billingCheck = assertNoSilentBillingSwitch({
      previousBillingMode: cur.billing_mode,
      nextBillingMode: input.nextBillingMode ?? cur.billing_mode,
      localOnly: cur.local_only,
      explicitBillingSwitchApproved: input.explicitBillingSwitchApproved,
    });
    if (!billingCheck.ok) {
      throw new ProjectOrchestrationError(billingCheck.code, billingCheck.error, 403);
    }
  }

  const nextLease = `lease_${randomUUID().replace(/-/g, '')}`;
  const nextAttempt = `att_${randomUUID().slice(0, 8)}`;

  const allProjOutbox = await store.listProjectOutbox(project.lobby_id, project.project_id);
  const byUnitCtrl = new Map(allProjOutbox.map((o) => [o.work_unit_id, o]));
  const depsMetCtrl = cur.depends_on.every((d) => byUnitCtrl.get(d)?.status === 'completed');

  const updated = await store.updateProjectOutboxCas(
    project.lobby_id,
    project.project_id,
    cur.operation_id,
    input.expectedAssignmentRevision,
    (rec) => {
      const bumpedRev = rec.assignment_revision + 1;
      // C2 Path C: Never bypass blocked_by_request_id or unmet dependencies via reassign or resume!
      const preservedStatus: ProjectWorkUnitStatus = rec.blocked_by_request_id
        ? 'blocked'
        : !depsMetCtrl
          ? 'queued'
          : 'active';
      const preservedReason = rec.blocked_by_request_id
        ? rec.blocked_reason
        : !depsMetCtrl
          ? 'waiting_on_dependencies'
          : null;
      if (input.action === 'reassign') {
        return {
          ...rec,
          assignee_agent_id: input.nextAssigneeAgentId!,
          billing_mode: input.nextBillingMode ?? rec.billing_mode,
          provider_profile: input.nextProviderProfile ?? rec.provider_profile,
          assignment_revision: bumpedRev,
          attempt_id: nextAttempt,
          lease_token: nextLease,
          status: preservedStatus,
          blocked_reason: preservedReason,
          last_error: null,
        };
      }
      if (input.action === 'cancel') {
        return {
          ...rec,
          assignment_revision: bumpedRev,
          lease_token: nextLease,
          status: 'cancelled',
          blocked_reason: input.reason ?? 'cancelled_by_operator',
        };
      }
      if (input.action === 'pause' || input.action === 'quota_exhausted') {
        return {
          ...rec,
          assignment_revision: bumpedRev,
          lease_token: nextLease,
          status: 'blocked',
          blocked_reason: input.action === 'quota_exhausted' ? 'provider_quota_exhausted' : (input.reason ?? 'paused_by_operator'),
          last_error: input.reason ?? (input.action === 'quota_exhausted' ? 'Provider quota exhausted; awaiting explicit operator decision.' : null),
        };
      }
      if (input.action === 'skip_disposition') {
        return {
          ...rec,
          assignment_revision: bumpedRev,
          lease_token: nextLease,
          disposition: 'explicitly_skipped',
          status: 'cancelled',
          blocked_reason: input.reason ?? 'explicitly_skipped_by_manager',
        };
      }
      // resume
      return {
        ...rec,
        assignment_revision: bumpedRev,
        attempt_id: nextAttempt,
        lease_token: nextLease,
        status: preservedStatus,
        blocked_reason: preservedReason,
      };
    },
  );

  // Sync canonical LobbyTask while preserving exact task_id
  const task = await store.getTask(project.lobby_id, updated.task_id);
  if (task) {
    const synced: LobbyTask = {
      ...task,
      assigned_to: updated.assignee_agent_id,
      status: mapOutboxToTaskStatus(updated.status),
    };
    await store.upsertTask(synced);
    await input.hooks?.onTaskUpserted?.(project.lobby_id, synced);
  }
  return updated;
}

export async function triageScopedProjectRequest(
  store: LobbyStore,
  project: ProjectRecord,
  input: {
    requestId: string;
    actorKind: 'boss' | 'human';
    actorId: string;
    decision: 'approved' | 'rejected' | 'deferred';
    notes?: string;
    bulkApproveAll?: boolean;
    receipt?: DecisionReceipt | null;
    trustedPublicKeysPem?: readonly string[];
    revokedSignerIds?: ReadonlySet<string>;
    nowMs?: number;
    hooks?: ProjectDispatchHooks;
  },
): Promise<{
  request: LobbyRequest;
  resumedOperationId: string | null;
}> {
  if (input.bulkApproveAll) {
    throw new ProjectOrchestrationError(
      'BULK_APPROVAL_FORBIDDEN',
      'Bulk "approve all" bypasses are strictly forbidden; every scoped request requires an explicit individual decision.',
      400,
    );
  }
  if (!VALID_PROJECT_DECISIONS.has(input.decision)) {
    throw new ProjectOrchestrationError('INVALID_DECISION', 'Decision must be approved, rejected, or deferred.', 400);
  }
  if (project.status === 'archived') {
    throw new ProjectOrchestrationError('PROJECT_ARCHIVED', `Project "${project.project_id}" is archived.`, 409);
  }
  if (input.actorKind === 'boss' && !project.boss_agent_id) {
    throw new ProjectOrchestrationError('NO_PROJECT_BOSS', 'Project has no appointed Boss to triage coordination requests.', 403);
  }
  const reqItem = await store.getLobbyRequest(project.lobby_id, input.requestId);
  if (!reqItem || reqItem.project_id !== project.project_id) {
    throw new ProjectOrchestrationError('SCOPE_TUPLE_MISMATCH', `Request "${input.requestId}" does not belong to project "${project.project_id}".`, 404);
  }
  if (reqItem.status !== 'pending' && reqItem.status !== 'quorum_pending') {
    throw new ProjectOrchestrationError('REQUEST_ALREADY_DECIDED', `Request "${input.requestId}" is already ${reqItem.status}.`, 409);
  }

  const humanOnly = isHumanOnlyProjectCategory(reqItem.category);
  if (humanOnly && input.actorKind !== 'human') {
    throw new ProjectOrchestrationError(
      'HUMAN_AUTHORITY_REQUIRED',
      `Category "${reqItem.category}" requires authorized human approval with a signed DecisionReceipt; Project Boss cannot self-approve.`,
      403,
    );
  }

  let verifiedReceipt: DecisionReceipt | undefined;
  if (humanOnly && input.decision === 'approved') {
    const ctxObj = (reqItem.context ?? {}) as Record<string, unknown>;
    const opId = String(ctxObj.operation_id ?? '');
    const taskId = String(ctxObj.task_id ?? '');
    const opDigest = String(ctxObj.operation_digest ?? '');
    const reqProjRev = Number(ctxObj.project_revision ?? project.revision);
    if (reqProjRev !== project.revision) {
      throw new ProjectOrchestrationError(
        'RECEIPT_STALE_REVISION',
        `Request was issued at project revision ${reqProjRev}, but live project revision is ${project.revision}; re-issue approval.`,
        409,
      );
    }
    const threadId = reqItem.child_thread_id || String(ctxObj.room_id ?? project.root_thread_id);
    const alreadyConsumed = input.receipt?.payload_digest
      ? await store.hasConsumedProjectReceiptDigest(project.lobby_id, input.receipt.payload_digest)
      : false;
    const ver = verifyProjectScopedDecisionReceipt({
      receipt: input.receipt,
      expectedLobbyId: project.lobby_id,
      expectedProjectId: project.project_id,
      expectedThreadId: threadId,
      expectedTaskId: taskId,
      expectedRequestId: reqItem.request_id,
      expectedCategory: reqItem.category,
      expectedProjectRevision: project.revision,
      expectedOperationDigest: opDigest,
      expectedAgentId: reqItem.agent_id,
      expectedDecision: 'approved',
      trustedPublicKeysPem: input.trustedPublicKeysPem ?? [],
      revokedSignerIds: input.revokedSignerIds,
      consumedDigests: alreadyConsumed && input.receipt?.payload_digest ? new Set([input.receipt.payload_digest]) : undefined,
      nowMs: input.nowMs,
    });
    if (!ver.ok) {
      throw new ProjectOrchestrationError(ver.code, ver.error, 403);
    }
    const consumedNow = await store.consumeProjectReceiptDigest(project.lobby_id, ver.payloadDigest);
    if (!consumedNow) {
      throw new ProjectOrchestrationError('RECEIPT_REPLAYED', 'DecisionReceipt was already consumed.', 409);
    }
    verifiedReceipt = input.receipt!;
    void opId;
  }

  const updatedReq = await store.updateLobbyRequest(project.lobby_id, reqItem.request_id, {
    status: input.decision,
    decided_by: input.actorId,
    decided_at: new Date().toISOString(),
    decision_notes: input.notes,
    ...(verifiedReceipt ? { decision_receipt: verifiedReceipt } : {}),
  });
  if (!updatedReq) {
    throw new ProjectOrchestrationError('REQUEST_UPDATE_FAILED', 'Failed to persist request decision.', 500);
  }

  // Resume ONLY the exact blocked operation strictly once on approval
  let resumedOperationId: string | null = null;
  const linkedOpId = typeof reqItem.context?.operation_id === 'string' ? reqItem.context.operation_id : null;
  if (linkedOpId) {
    const outbox = await store.getProjectOutbox(project.lobby_id, project.project_id, linkedOpId);
    if (outbox && outbox.blocked_by_request_id === reqItem.request_id) {
      if (input.decision === 'approved') {
        const nextRev = outbox.assignment_revision + 1;
        const resumed = await store.updateProjectOutboxCas(
          project.lobby_id,
          project.project_id,
          outbox.operation_id,
          outbox.assignment_revision,
          (rec) => ({
            ...rec,
            assignment_revision: nextRev,
            status: 'active',
            blocked_by_request_id: null,
            blocked_reason: null,
          }),
        );
        const task = await store.getTask(project.lobby_id, resumed.task_id);
        if (task) {
          const synced: LobbyTask = { ...task, status: 'in_progress', dag_state: 'running' };
          await store.upsertTask(synced);
          await input.hooks?.onTaskUpserted?.(project.lobby_id, synced);
        }
        resumedOperationId = resumed.operation_id;
      } else if (input.decision === 'rejected') {
        await store.updateProjectOutboxCas(
          project.lobby_id,
          project.project_id,
          outbox.operation_id,
          outbox.assignment_revision,
          (rec) => ({
            ...rec,
            assignment_revision: rec.assignment_revision + 1,
            status: 'cancelled',
            blocked_by_request_id: null,
            blocked_reason: 'human_request_rejected',
          }),
        );
        const task = await store.getTask(project.lobby_id, outbox.task_id);
        if (task) {
          const synced: LobbyTask = { ...task, status: 'cancelled' };
          await store.upsertTask(synced);
          await input.hooks?.onTaskUpserted?.(project.lobby_id, synced);
        }
      }
    }
  }

  return { request: updatedReq, resumedOperationId };
}

export async function reconcileProjectOutboxState(
  store: LobbyStore,
  project: ProjectRecord,
  input: {
    activeRuntimeSessionIds?: ReadonlySet<string>;
    externalPrStates?: Record<string, { state: 'open' | 'merged' | 'closed'; headSha?: string; ciStatus?: 'passed' | 'failed' | 'pending' }>;
    hooks?: ProjectDispatchHooks;
  } = {},
): Promise<{
  scanned: number;
  reconciledOrphans: string[];
  prDriftDetected: string[];
  promotedOperationIds: string[];
}> {
  const all = await store.listProjectOutbox(project.lobby_id, project.project_id);
  const reconciledOrphans: string[] = [];
  const prDriftDetected: string[] = [];

  for (const rec of all) {
    // 1. Detect orphaned pre-side-effect crash (outbox exists, child thread missing)
    const childRoom = await store.getRoom(project.lobby_id, rec.child_thread_id);
    if (!childRoom && rec.status !== 'cancelled' && rec.status !== 'completed') {
      await store.updateProjectOutboxCas(
        project.lobby_id,
        project.project_id,
        rec.operation_id,
        rec.assignment_revision,
        (cur) => ({
          ...cur,
          assignment_revision: cur.assignment_revision + 1,
          lease_token: `lease_${randomUUID().replace(/-/g, '')}`,
          status: 'blocked',
          blocked_reason: 'reconciled_pre_side_effect_crash',
          last_error: 'Recovered durable outbox entry whose child thread was not created before crash; safe to retry or cancel.',
        }),
      );
      reconciledOrphans.push(rec.operation_id);
      continue;
    }

    // 2. Detect lost runtime session after daemon restart
    if (
      rec.status === 'active' &&
      rec.runtime_session_id &&
      input.activeRuntimeSessionIds &&
      !input.activeRuntimeSessionIds.has(rec.runtime_session_id)
    ) {
      await store.updateProjectOutboxCas(
        project.lobby_id,
        project.project_id,
        rec.operation_id,
        rec.assignment_revision,
        (cur) => ({
          ...cur,
          assignment_revision: cur.assignment_revision + 1,
          lease_token: `lease_${randomUUID().replace(/-/g, '')}`,
          runtime_session_id: null,
          status: 'queued',
          blocked_reason: 'reconciled_after_restart',
        }),
      );
      reconciledOrphans.push(rec.operation_id);
      continue;
    }

    // 3. Detect external PR / CI state drift
    const prUrl = rec.evidence?.pr_url;
    if (prUrl && input.externalPrStates?.[prUrl]) {
      const ext = input.externalPrStates[prUrl]!;
      const shaChanged = Boolean(ext.headSha && rec.evidence?.commit_sha && ext.headSha !== rec.evidence.commit_sha);
      if (shaChanged || ext.state !== rec.evidence?.pr_state || (ext.ciStatus && ext.ciStatus !== rec.evidence?.ci_status)) {
        await store.updateProjectOutboxCas(
          project.lobby_id,
          project.project_id,
          rec.operation_id,
          rec.assignment_revision,
          (cur) => ({
            ...cur,
            assignment_revision: cur.assignment_revision + 1,
            evidence: cur.evidence
              ? {
                  ...cur.evidence,
                  pr_state: shaChanged ? 'drift_detected' : ext.state,
                  ci_status: ext.ciStatus ?? cur.evidence.ci_status,
                }
              : cur.evidence,
            ...(shaChanged ? { status: 'blocked' as const, blocked_reason: 'external_pr_head_drift' } : {}),
          }),
        );
        prDriftDetected.push(rec.operation_id);
      }
    }
  }

  const promotedOperationIds = await promoteReadyProjectOutboxUnits(store, project, input.hooks);
  return {
    scanned: all.length,
    reconciledOrphans,
    prDriftDetected,
    promotedOperationIds,
  };
}
