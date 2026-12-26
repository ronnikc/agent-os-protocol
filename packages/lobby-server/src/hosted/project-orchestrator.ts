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
  buildProjectDispatchContext,
  type ProjectContextSnapshot,
  pathsOverlapPrefix,
  projectActivationBlock,
  projectReviewMismatch,
  validateProjectDispatchBilling,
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
    context: ProjectContextSnapshot;
  }) => Promise<{ runtimeSessionId: string; status?: 'active' | 'queued' }>;
  /** Optional event hook for structured audit events & authorized WS broadcasts. */
  onTaskUpserted?: (lobbyId: string, task: LobbyTask) => Promise<void> | void;
  onRootHandoffMessage?: (lobbyId: string, thread: LobbyThread, message: LobbyMessage) => Promise<void> | void;
}

// A store CAS protects one operation. This queue also serializes sibling lease/cap decisions
// and side effects for each project, leaving unrelated projects free to run in parallel.
const projectMutations = new WeakMap<LobbyStore, Map<string, Promise<void>>>();

async function withProjectMutation<T>(
  store: LobbyStore, project: ProjectRecord, action: (current: ProjectRecord) => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([project.lobby_id, project.project_id]);
  const pending = projectMutations.get(store) ?? new Map<string, Promise<void>>();
  projectMutations.set(store, pending);
  const previous = pending.get(key);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  pending.set(key, gate);
  try {
    await previous;
    const current = await store.getProject(project.lobby_id, project.project_id);
    if (!current) throw new ProjectOrchestrationError('PROJECT_NOT_FOUND', 'Project no longer available.', 404);
    return await action(current);
  } finally {
    release();
    if (pending.get(key) === gate) pending.delete(key);
  }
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

async function resolveDispatchContext(
  store: LobbyStore,
  project: ProjectRecord,
  unit: ProjectPlanNode | ProjectOutboxRecord,
): Promise<ProjectContextSnapshot> {
  const pinned = 'context_snapshot_digest' in unit ? unit : undefined;
  const items = await store.listProjectContextItems(project.lobby_id, project.project_id);
  const rooms = new Map((items.length ? await store.listRooms(project.lobby_id) : [])
    .map((room) => [room.room_id, normalizeLobbyThread(room)]));
  const snapshot = buildProjectDispatchContext(project, items, unit, (id) => {
    const thread = rooms.get(id);
    return !!thread && thread.project_id === project.project_id
      && (!thread.allowed_agents?.length || thread.allowed_agents.includes(unit.assignee_agent_id))
      && (!thread.allowed_roles?.length || thread.allowed_roles.includes('member'));
  }, pinned ? pinned.context_refs ?? [] : undefined);
  if (pinned?.context_snapshot_digest && snapshot.context_snapshot_digest !== pinned.context_snapshot_digest) {
    throw new ProjectOrchestrationError('CONTEXT_SUPERSEDED', 'Pinned worker context changed. Refresh before dispatch.', 409);
  }
  return snapshot;
}

export function dispatchProjectWorkUnit(
  store: LobbyStore, project: ProjectRecord, input: Parameters<typeof dispatchProjectWorkUnitLocked>[2],
) {
  return withProjectMutation(store, project, (current) => dispatchProjectWorkUnitLocked(store, current, input));
}

async function dispatchProjectWorkUnitLocked(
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
  if (!node || typeof node.work_unit_id !== 'string' || typeof node.title !== 'string'
      || [node.depends_on, node.target_paths, node.acceptance_checks].some((list) =>
        list != null && (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || !v.trim())))) {
    throw new ProjectOrchestrationError('INVALID_WORK_UNIT', 'A work unit needs a title, ID and valid lists of dependencies, paths and checks.', 400);
  }
  if (node.requires_human_approval && !isHumanOnlyProjectCategory(node.approval_category || 'scope_change')) {
    throw new ProjectOrchestrationError('INVALID_APPROVAL_CATEGORY', 'Human approval requires a human-only category.', 400);
  }
  const wid = String(node.work_unit_id ?? '').trim();
  if (!wid || wid !== node.work_unit_id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(wid)) {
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

  const billingIssue = validateProjectDispatchBilling(node);
  if (billingIssue) {
    throw new ProjectOrchestrationError(billingIssue, 'Use a valid billing mode and require financial approval for metered work.', 400);
  }
  // Check idempotency replay before allocating new threads/tasks
  const existingOutbox = await store.listProjectOutbox(project.lobby_id, project.project_id);
  const replayedRec = existingOutbox.find((r) => r.idempotency_key === idem);
  if (replayedRec) {
    if (replayedRec.work_unit_id !== wid) {
      throw new ProjectOrchestrationError('IDEMPOTENCY_CONFLICT', 'Dispatch key belongs to another work unit.', 409);
    }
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
    throw new ProjectOrchestrationError('DISPATCH_INCOMPLETE', 'Reconcile the existing operation before retrying.', 409);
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
  const conflictingLease = activeWorkers.find((o) => pathsOverlapPrefix(o.target_paths, targetPaths));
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
  const snapshot = await resolveDispatchContext(store, project, node);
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
    context_snapshot_digest: snapshot.context_snapshot_digest,
    context_refs: snapshot.included_refs,
    context_revision: snapshot.context_revision,
    evidence: null,
    seen_result_ids: [],
    last_error: null,
    created_at: now,
    updated_at: now,
    completed_at: null,
  };

  const createdOutbox = await store.createProjectOutboxAtomic(outboxDraft);
  if (createdOutbox.replayed) {
    throw new ProjectOrchestrationError('DISPATCH_IN_PROGRESS', 'Another dispatcher claimed this operation. Retry with the same key.', 409);
  }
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
      goal: String(node.description ?? '').slice(0, 400),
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
      context_revision: snapshot.context_revision,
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
      const run = await input.hooks.dispatchRuntime({
        context: await resolveDispatchContext(store, project, outbox),
        project, task, thread: childThread,
        outbox: { ...outbox, worktree_branch: branch, worktree_path: wtPath, repo_sha: repoSha },
      });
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

/** A child's ACL may be stricter than the coordination thread, including through its parent. */
async function handoffThread(store: LobbyStore, project: ProjectRecord, childId: string): Promise<LobbyThread | null> {
  const room = await store.getRoom(project.lobby_id, childId);
  if (!room || room.project_id !== project.project_id) return null;
  const child = normalizeLobbyThread(room);
  let current = child;
  const seen = new Set<string>();
  while (current.thread_id !== project.root_thread_id) {
    if (seen.has(current.thread_id) || current.allowed_agents?.length || current.allowed_roles?.length
        || !current.parent_thread_id) return child;
    seen.add(current.thread_id);
    const ancestor = await store.getRoom(project.lobby_id, current.parent_thread_id);
    if (!ancestor || ancestor.project_id !== project.project_id) return child;
    current = normalizeLobbyThread(ancestor);
  }
  return current;
}

export function reportProjectOutboxResult(
  store: LobbyStore, project: ProjectRecord, input: Parameters<typeof reportProjectOutboxResultLocked>[2],
) {
  return withProjectMutation(store, project, (current) => reportProjectOutboxResultLocked(store, current, input));
}

async function reportProjectOutboxResultLocked(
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
  const rid = String(input.resultId ?? '').trim();
  if (!rid) {
    throw new ProjectOrchestrationError('RESULT_ID_REQUIRED', 'Unique result_id is required to prevent duplicate handoffs.', 400);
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
    if (!cur.reviewer_agent_id || input.actorAgentId !== cur.reviewer_agent_id) {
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

  if (cur.seen_result_ids.includes(rid)) {
    return { outbox: cur, deduplicated: true, promotedOperationIds: [] };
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
  if (project.status !== 'active') {
    throw new ProjectOrchestrationError('PROJECT_NOT_ACTIVE', 'Resume the project before submitting a result.', 409);
  }
  if (input.reviewVerdict && projectReviewMismatch(cur, input)) {
    throw new ProjectOrchestrationError('REVIEW_EVIDENCE_MISMATCH', 'Review the submitted evidence for the current assignment.', 409);
  }
  // A new implementation or artifact must not inherit an earlier approval or tests.
  const prior = (input.outputDigest !== undefined && input.outputDigest !== cur.evidence?.output_digest)
    || (input.commitSha !== undefined && input.commitSha !== cur.evidence?.commit_sha) ? null : cur.evidence;
  let targetStatus: ProjectWorkUnitStatus = input.status;
  if (targetStatus === 'completed') {
    const digest = String(input.outputDigest ?? prior?.output_digest ?? '').trim();
    if (!digest || !String(input.summary ?? '').trim()) {
      throw new ProjectOrchestrationError(
        'EVIDENCE_REQUIRED',
        'Completing a work unit requires verified summary and output_digest evidence.',
        409,
      );
    }
    if (cur.deliverable_kind === 'code_repo' && (input.verifiedTestsPassed ?? prior?.verified_tests_passed) !== true) {
      throw new ProjectOrchestrationError(
        'VERIFIED_TESTS_REQUIRED',
        'Repository-mutating work units require verified_tests_passed=true evidence before completion.',
        409,
      );
    }
    const verdict = input.reviewVerdict;
    if (cur.reviewer_agent_id && verdict !== 'approved') {
      // Transition honestly to in_review until the independent reviewer approves!
      targetStatus = 'in_review';
    }
  }

  const now = new Date().toISOString();
  const nextEvidence: ProjectWorkUnitEvidence = {
    result_id: rid,
    summary: String(input.summary ?? prior?.summary ?? '').slice(0, 1000),
    output_digest: String(input.outputDigest ?? prior?.output_digest ?? createHash('sha256').update(input.summary).digest('hex')),
    verified_tests_passed: input.verifiedTestsPassed ?? prior?.verified_tests_passed,
    test_command: input.testCommand ?? prior?.test_command,
    commit_sha: input.commitSha ?? prior?.commit_sha,
    pr_url: input.prUrl ?? prior?.pr_url,
    pr_state: input.prUrl ? 'open' : prior?.pr_state,
    ci_status: input.ciStatus ?? prior?.ci_status,
    artifact_refs: input.artifactRefs ?? prior?.artifact_refs,
    reviewer_agent_id: input.reviewVerdict ? input.actorAgentId : undefined,
    review_verdict: input.reviewVerdict,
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

  const destination = await handoffThread(store, project, updated.child_thread_id);
  const rootVisible = destination?.thread_id === project.root_thread_id;
  // Sync the task's status even when its private evidence must stay in the child.
  const existingTask = await store.getTask(project.lobby_id, updated.task_id);
  if (existingTask) {
    const syncedTask: LobbyTask = {
      ...existingTask,
      status: mapOutboxToTaskStatus(updated.status),
      progress: rootVisible ? updated.evidence?.summary : undefined,
      result: !rootVisible ? undefined : updated.status === 'completed' || updated.status === 'failed' ? updated.evidence?.summary : existingTask.result,
      result_pr_url: rootVisible ? updated.evidence?.pr_url ?? existingTask.result_pr_url : undefined,
      result_ci_revision: rootVisible ? updated.evidence?.commit_sha ?? existingTask.result_ci_revision : undefined,
      dag_state: updated.status === 'completed' ? 'completed' : updated.status === 'failed' ? 'failed' : 'running',
      ...(updated.status === 'completed' ? { completed_at: now } : {}),
    };
    await store.upsertTask(syncedTask);
    await input.hooks?.onTaskUpserted?.(project.lobby_id, syncedTask);
  }

  if (destination) {
    const seq = await store.nextSeq(project.lobby_id);
    const handoffMsg: LobbyMessage = {
      message_id: `handoff_${project.project_id.slice(0, 12)}_${cur.operation_id.slice(0, 12)}_${createHash('sha256').update(rid).digest('hex').slice(0, 12)}`,
      seq,
      from_agent_id: input.actorAgentId,
      to_agent_id: rootVisible ? (project.boss_agent_id ?? 'all') : updated.assignee_agent_id,
      message_type: 'handoff',
      content: `[PROJECT HANDOFF · ${updated.work_unit_id} · ${updated.status}] ${nextEvidence.summary} (digest=${nextEvidence.output_digest.slice(0, 12)}${nextEvidence.commit_sha ? `, sha=${nextEvidence.commit_sha.slice(0, 8)}` : ''}${nextEvidence.pr_url ? `, pr=${nextEvidence.pr_url}` : ''})`,
      created_at: now,
      delivered: false,
      room_id: destination.thread_id,
      thread_id: destination.thread_id,
    };
    await store.appendMessage(project.lobby_id, handoffMsg);
    if (rootVisible) await input.hooks?.onRootHandoffMessage?.(project.lobby_id, destination, handoffMsg);
  }

  // Promote newly ready downstream DAG / file-lease queued units
  const promotedOperationIds = updated.status === 'completed' || updated.status === 'failed'
    ? await promoteReadyProjectOutboxUnitsLocked(store, project, input.hooks)
    : [];

  return { outbox: updated, deduplicated: false, promotedOperationIds };
}

export function promoteReadyProjectOutboxUnits(
  store: LobbyStore, project: ProjectRecord, hooks: Parameters<typeof promoteReadyProjectOutboxUnitsLocked>[2] = undefined,
) {
  return withProjectMutation(store, project, (current) => promoteReadyProjectOutboxUnitsLocked(store, current, hooks));
}

async function promoteReadyProjectOutboxUnitsLocked(
  store: LobbyStore,
  project: ProjectRecord,
  hooks?: ProjectDispatchHooks,
): Promise<string[]> {
  if (project.status !== 'active') return [];
  const all = await store.listProjectOutbox(project.lobby_id, project.project_id);
  const byUnit = new Map(all.map((o) => [o.work_unit_id, o]));
  const promoted: string[] = [];

  for (const candidate of all) {
    if (candidate.status !== 'queued' || candidate.blocked_by_request_id || candidate.runtime_session_id) continue;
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

    if (projectActivationBlock(project, candidate, [...byUnit.values()])) continue;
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
    let runStatus: 'active' | 'queued' = 'active';
    if (!existingTask || !existingRoom) continue;
    if (!runtimeSessionId && hooks?.dispatchRuntime) {
      const dispatched = await hooks.dispatchRuntime({
        context: await resolveDispatchContext(store, project, candidate),
        project,
        outbox: { ...candidate, dependency_digests: depDigests, worktree_branch: branch, worktree_path: wtPath, repo_sha: repoSha },
        task: existingTask,
        thread: normalizeLobbyThread(existingRoom),
      });
      runtimeSessionId = dispatched.runtimeSessionId;
      runStatus = dispatched.status ?? 'active';
    }
    const updated = await store.updateProjectOutboxCas(
      project.lobby_id,
      project.project_id,
      candidate.operation_id,
      candidate.assignment_revision,
      (cur) => ({
        ...cur,
        status: runStatus,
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
      const synced: LobbyTask = { ...task, status: mapOutboxToTaskStatus(updated.status), dag_state: updated.status === 'active' ? 'running' : task.dag_state };
      await store.upsertTask(synced);
      await hooks?.onTaskUpserted?.(project.lobby_id, synced);
    }
    if (updated.status !== 'active') continue;
    byUnit.set(updated.work_unit_id, updated);
    promoted.push(updated.operation_id);
  }
  return promoted;
}

export function controlProjectOutboxUnit(
  store: LobbyStore, project: ProjectRecord, input: Parameters<typeof controlProjectOutboxUnitLocked>[2],
) {
  return withProjectMutation(store, project, (current) => controlProjectOutboxUnitLocked(store, current, input));
}

async function controlProjectOutboxUnitLocked(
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
  if (cur.status === 'completed' || (cur.status === 'cancelled' && input.action !== 'skip_disposition')) {
    throw new ProjectOrchestrationError('WORK_UNIT_TERMINAL', `Cannot ${input.action} terminal work unit "${cur.work_unit_id}" (${cur.status}).`, 409);
  }

  if ((input.action === 'resume' || input.action === 'reassign') && project.status !== 'active') {
    throw new ProjectOrchestrationError('PROJECT_NOT_ACTIVE', 'Resume the project before restarting a work unit.', 409);
  }
  if (input.action === 'reassign') {
    const nextAgent = String(input.nextAssigneeAgentId ?? '').trim();
    if (cur.requires_human_approval && (nextAgent !== cur.assignee_agent_id
        || (input.nextBillingMode ?? cur.billing_mode) !== cur.billing_mode
        || (input.nextProviderProfile ?? cur.provider_profile) !== cur.provider_profile)) {
      throw new ProjectOrchestrationError('APPROVAL_SCOPE_CHANGED', 'Cancel and resubmit this operation for approval of the new scope.', 409);
    }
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
  const cancelling = input.action === 'cancel' || input.action === 'skip_disposition';
  const retrying = input.action === 'resume' || input.action === 'reassign';
  const candidate = input.action === 'reassign' ? { ...cur, assignee_agent_id: input.nextAssigneeAgentId!.trim() } : cur;
  const waitReason = projectActivationBlock(project, candidate, allProjOutbox);
  const preservedReason = cur.blocked_by_request_id ? `awaiting_human_approval:${cur.approval_category || 'scope_change'}` : waitReason;
  const preservedStatus: ProjectWorkUnitStatus = cur.blocked_by_request_id ? 'blocked' : waitReason ? 'queued' : 'active';
  if (retrying && cur.requires_human_approval && !cur.blocked_by_request_id && !waitReason) {
    throw new ProjectOrchestrationError('FRESH_APPROVAL_REQUIRED', 'Submit a new operation to obtain fresh approval for another attempt.', 409);
  }
  if (retrying && (!(await store.getTask(project.lobby_id, cur.task_id)) || !(await store.getRoom(project.lobby_id, cur.child_thread_id)))) {
    throw new ProjectOrchestrationError('DISPATCH_INCOMPLETE', 'Cancel the incomplete assignment and create a fresh work unit.', 409);
  }
  const updated = await store.updateProjectOutboxCas(
    project.lobby_id,
    project.project_id,
    cur.operation_id,
    input.expectedAssignmentRevision,
    (rec) => {
      const bumpedRev = rec.assignment_revision + 1;
      const next = {
        ...rec,
        runtime_session_id: null,
        ...(retrying ? { evidence: null, completed_at: null } : {}),
        ...(cancelling ? { blocked_by_request_id: null } : {}),
      };
      if (input.action === 'reassign') {
        return {
          ...next,
          assignee_agent_id: input.nextAssigneeAgentId!.trim(),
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
          ...next,
          assignment_revision: bumpedRev,
          lease_token: nextLease,
          status: 'cancelled',
          blocked_reason: input.reason ?? 'cancelled_by_operator',
        };
      }
      if (input.action === 'pause' || input.action === 'quota_exhausted') {
        return {
          ...next,
          assignment_revision: bumpedRev,
          lease_token: nextLease,
          status: 'blocked',
          blocked_reason: input.action === 'quota_exhausted' ? 'provider_quota_exhausted' : (input.reason ?? 'paused_by_operator'),
          last_error: input.reason ?? (input.action === 'quota_exhausted' ? 'Provider quota exhausted; awaiting explicit operator decision.' : null),
        };
      }
      if (input.action === 'skip_disposition') {
        return {
          ...next,
          assignment_revision: bumpedRev,
          lease_token: nextLease,
          disposition: 'explicitly_skipped',
          status: 'cancelled',
          blocked_reason: input.reason ?? 'explicitly_skipped_by_manager',
        };
      }
      // resume
      return {
        ...next,
        assignment_revision: bumpedRev,
        attempt_id: nextAttempt,
        lease_token: nextLease,
        status: preservedStatus,
        blocked_reason: preservedReason,
      };
    },
  );

  if (cancelling && cur.blocked_by_request_id) {
    await store.updateLobbyRequest(project.lobby_id, cur.blocked_by_request_id, {
      status: 'rejected', decision_notes: 'Operation cancelled.', decided_at: new Date().toISOString(),
    });
  }

  if (input.action === 'reassign' && updated.assignee_agent_id !== cur.assignee_agent_id) {
    const child = await store.getRoom(project.lobby_id, updated.child_thread_id);
    if (child) await store.upsertRoom({
      ...child, assigned_agents: [updated.assignee_agent_id, ...(updated.reviewer_agent_id ? [updated.reviewer_agent_id] : [])],
    });
  }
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
  if (project.status === 'active' && (updated.status === 'cancelled' || updated.status === 'blocked')) {
    await promoteReadyProjectOutboxUnitsLocked(store, project, input.hooks);
  }
  return updated;
}

export function triageScopedProjectRequest(
  store: LobbyStore, project: ProjectRecord, input: Parameters<typeof triageScopedProjectRequestLocked>[2],
) {
  return withProjectMutation(store, project, (current) => triageScopedProjectRequestLocked(store, current, input));
}

async function triageScopedProjectRequestLocked(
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
  if (reqItem.status !== 'pending' && reqItem.status !== 'deferred' && reqItem.status !== 'quorum_pending') {
    throw new ProjectOrchestrationError('REQUEST_ALREADY_DECIDED', `Request "${input.requestId}" is already ${reqItem.status}.`, 409);
  }

  const linkedOpId = typeof reqItem.context?.operation_id === 'string' ? reqItem.context.operation_id : null;
  if (linkedOpId && input.decision === 'approved') {
    const op = await store.getProjectOutbox(project.lobby_id, project.project_id, linkedOpId);
    if (!op || op.status !== 'blocked' || op.blocked_by_request_id !== reqItem.request_id
        || op.task_id !== reqItem.context?.task_id || op.assignee_agent_id !== reqItem.agent_id
        || op.child_thread_id !== reqItem.child_thread_id || !op.blocked_reason?.startsWith('awaiting_human_approval:')) {
      throw new ProjectOrchestrationError('REQUEST_OPERATION_STALE', 'Operation no longer awaits this approval.', 409);
    }
    const reason = projectActivationBlock(project, op, await store.listProjectOutbox(project.lobby_id, project.project_id));
    if (reason) throw new ProjectOrchestrationError('WORK_UNIT_BLOCKED', reason, 409);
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

export function reconcileProjectOutboxState(
  store: LobbyStore, project: ProjectRecord, input: Parameters<typeof reconcileProjectOutboxStateLocked>[2] = {},
) {
  return withProjectMutation(store, project, (current) => reconcileProjectOutboxStateLocked(store, current, input));
}

async function reconcileProjectOutboxStateLocked(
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
    if ((!childRoom || !(await store.getTask(project.lobby_id, rec.task_id)))
        && rec.status !== 'cancelled' && rec.status !== 'completed' && rec.blocked_reason !== 'reconciled_pre_side_effect_crash') {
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
          last_error: 'Recovered incomplete dispatch. Cancel the operation and create a new work unit.',
        }),
      );
      reconciledOrphans.push(rec.operation_id);
      continue;
    }

    // 2. Detect lost runtime session after daemon restart
    if (
      (rec.status === 'active' || rec.status === 'queued') &&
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
          status: 'blocked',
          blocked_reason: 'reconciled_after_restart',
          evidence: null,
        }),
      );
      reconciledOrphans.push(rec.operation_id);
      continue;
    }

    // 3. Detect external PR / CI state drift
    const prUrl = rec.evidence?.pr_url;
    if (rec.status !== 'cancelled' && prUrl && input.externalPrStates?.[prUrl]) {
      const ext = input.externalPrStates[prUrl]!;
      const shaChanged = Boolean(ext.headSha && rec.evidence?.commit_sha && ext.headSha !== rec.evidence.commit_sha);
      if ((shaChanged && rec.evidence?.pr_state !== 'drift_detected')
          || (!shaChanged && ext.state !== rec.evidence?.pr_state && rec.evidence?.pr_state !== 'drift_detected')
          || (ext.ciStatus && ext.ciStatus !== rec.evidence?.ci_status)) {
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
                  pr_state: shaChanged || cur.evidence.pr_state === 'drift_detected' ? 'drift_detected' : ext.state,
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

  const promotedOperationIds = await promoteReadyProjectOutboxUnitsLocked(store, project, input.hooks);
  return {
    scanned: all.length,
    reconciledOrphans,
    prDriftDetected,
    promotedOperationIds,
  };
}
