// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-B) — Hosted Project Orchestration, DAG, Outbox & Scoped Request Routes.
 *
 * Mounted under `/api/v1/agent-lobby/lobbies/:lobbyId/projects/:projectId/*`:
 * - `GET  /board`                         — unified Project board (Root, Children, DAG, Outbox, Requests, Completion readiness)
 * - `GET/POST /plan`                      — read/save validated Project DAG plan
 * - `POST /dispatch`                      — idempotent durable outbox dispatch (atomic child Thread + Task + optional worktree)
 * - `POST /outbox/:opId/report`           — fenced worker progress/evidence/review reporting (`409 WORK_UNIT_FENCED`)
 * - `POST /outbox/:opId/control`          — reassign / pause / resume / cancel / quota_exhausted / skip_disposition
 * - `POST /requests`                      — create project-scoped Request with bound `terms_digest`
 * - `POST /requests/:reqId/triage`        — Boss coordination triage vs. Human-only single-use DecisionReceipt decision
 * - `POST /reconcile`                     — crash / restart / external PR-drift reconciliation
 */

import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  connectOperatorQueue,
  ConsultError,
  PluginInstallError,
  ReviewLessonError,
  ReviewLessonRegistry,
  WorkerHandoffError,
  assertNoSecretMaterial,
  buildConsultPreview,
  buildHandoffPreview,
  buildQuotaRecoveryState,
  operatorPluginPublisherPins,
  previewSignedPluginInstall,
  computeProjectApprovalTermsDigest,
  describeHostedCodeUnitExecutors,
  evaluateProjectCompletionReadiness,
  normalizeLegacyOutboxRecord,
  redactOutboxForBoard,
  resolveProjectEffectiveBoss,
  type DecisionReceipt,
  type LobbyEventType,
  type LobbyRequestCategory,
  type LobbySession,
  type ProjectPlanNode,
  type SessionCapabilityDeclaration,
  type SignedMarketplaceManifest,
  type TaskVerifierContract,
  type UnconfirmedExternalAction,
} from '@agent-os-protocol/protocol-core';
const hostedReviewLessonRegistries = new Map<string, ReviewLessonRegistry>();

function getHostedReviewLessonRegistry(lobbyId: string, projectId: string): ReviewLessonRegistry {
  const key = `${lobbyId}::${projectId}`;
  let reg = hostedReviewLessonRegistries.get(key);
  if (!reg) {
    reg = new ReviewLessonRegistry();
    hostedReviewLessonRegistries.set(key, reg);
  }
  return reg;
}

import { ProjectStoreError, type LobbyStore } from '../store.js';
import {
  answerScopedClarificationRequest,
  startHostedProjectDraft,
  acceptHostedProjectDraft,
  mayAcceptHostedDraft,
  controlProjectOutboxUnit,
  dispatchProjectWorkUnit,
  ProjectOrchestrationError,
  reconcileProjectOutboxState,
  reportProjectOutboxResult,
  saveValidatedProjectPlan,
  triageScopedProjectRequest,
  type ProjectDispatchHooks,
} from '../hosted/project-orchestrator.js';
import {
  resolveHostedRequestLiveRevisionDigest,
  type HostedProcessFlowStreamHub,
} from './process-flow-routes.js';
import { assertNotVoiceSigned } from '@agent-os/adapters';
import {
  projectPermissions,
  projectWorkForActor,
  resolveAndAuthorizeProjectScope,
  type ProjectScopeResolverContext,
} from './project-scope.js';

export interface ProjectOrchestrationRouteDeps {
  /** Trusted operator policy only. Never populate from a request or checkout. */
  pluginPolicy?: {
    trustedPublisherKeys?: Record<string, string>;
    workspaceAllowedPermissions?: string[];
    workspaceBlockedPermissions?: string[];
  };
  path: string;
  url: URL;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  recordEvent: (lobbyId: string, type: LobbyEventType, actorId: string, detail?: Record<string, unknown>) => Promise<void>;
  /** Authoritative server-side trusted signer keys for human-only DecisionReceipts (NEVER from request body). */
  getTrustedSignerKeys: (lobbyId: string) => Promise<string[]> | string[];
  getRevokedSignerIds?: (lobbyId: string) => ReadonlySet<string>;
  dispatchHooks?: ProjectDispatchHooks;
  requiresQuorum?: (request: import('@agent-os-protocol/protocol-core').LobbyRequest) => boolean;
  processFlowStreamHub?: HostedProcessFlowStreamHub;
  processFlowNowMs?: () => number;
}

function sendOrchErr(err: unknown, json: (d: unknown, s?: number) => void): void {
  if (err instanceof ProjectOrchestrationError) {
    json({ error: err.message, code: err.code, ...err.details }, err.status);
    return;
  }
  if (err instanceof ProjectStoreError || err instanceof WorkerHandoffError || err instanceof ConsultError || err instanceof PluginInstallError) {
    json({ error: err.message, code: err.code }, err.status);
    return;
  }
  json({ error: err instanceof Error ? err.message : String(err), code: 'PROJECT_ORCHESTRATION_ERROR' }, 500);
}

export async function handleProjectOrchestrationRoutes(deps: ProjectOrchestrationRouteDeps): Promise<boolean> {
  const { path, req, store, scopedLobby, json, readBody, recordEvent } = deps;
  const match = path.match(
    /^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/projects\/([^/]+)\/(board|plan|dispatch|reconcile|outbox|requests|plugin-preview|phase50-steward|review-lessons)(?:\/([^/]+)(?:\/(report|control|triage|answer|start|accept|recovery|handoff-preview|consult-preview|approve))?)?$/,
  );
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]!);
  const projectId = decodeURIComponent(match[2]!);
  const section = match[3]!;
  const itemId = match[4] ? decodeURIComponent(match[4]) : undefined;
  const subAction = match[5];

  const scopeCtx: ProjectScopeResolverContext = {
    store,
    scopedLobby,
    isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
    verifiedAdminIdentity: deps.verifiedAdminIdentity,
    sessionIdentity: deps.sessionIdentity,
    isLobbyManager: deps.isLobbyManager,
  };

  // ── GET /board ──
  if (section === 'board' && !itemId && req.method === 'GET') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'read' });
    if (!scope.ok) {
      json({ error: scope.error, code: scope.code }, scope.status);
      return true;
    }
    if (scope.redacted) {
      json({ error: 'Project board details are private to authorized project members.', code: 'PROJECT_BOARD_PRIVATE' }, 403);
      return true;
    }
    const { plan, outbox, threads, tasks, requests } = await projectWorkForActor(store, scope);
    const rootThread = threads.find((t) => t.thread_id === scope.project.root_thread_id) ?? null;
    const childThreads = threads.filter((t) => t.thread_role === 'project_child');
    const pendingReqIds = requests.filter((r) => r.status === 'pending' || r.status === 'quorum_pending' || r.status === 'deferred').map((r) => r.request_id);
    const completionReadiness = evaluateProjectCompletionReadiness({
      outboxRecords: outbox,
      pendingRequestIds: pendingReqIds,
      planNodes: plan?.nodes ?? null,
    });
    const reviewable: string[] = [];
    if (projectPermissions(scope).can_write) {
      for (const op of outbox) {
        if (await mayAcceptHostedDraft(store, scope.project, op, {
          actorIdentity: scope.actor.identity ?? '', isProjectManager: scope.isProjectManager,
        })) reviewable.push(op.operation_id);
      }
    }
    const effectiveBoss = rootThread ? resolveProjectEffectiveBoss(rootThread, scope.project) : null;

    let githubQueue = null;
    if (scope.isProjectManager) {
      try { githubQueue = await connectOperatorQueue({ lobbyId, projectId })?.observe() ?? null; }
      catch { githubQueue = { unavailable: true }; }
    }
    json({
      project: scope.project,
      githubQueue,
      reviewLessons: scope.isProjectManager ? getHostedReviewLessonRegistry(lobbyId, projectId).listLessons()
        .map(({ lessonId, title, status, expiresAt }) => ({ lessonId, title, status, expiresAt })) : [],
      permissions: projectPermissions(scope),
      effective_boss: effectiveBoss,
      reviewable_operation_ids: reviewable,
      hosted_runtimes: scope.isProjectManager ? scope.project.selected_roster_ids.flatMap(id => {
        const binding = deps.dispatchHooks?.hostedBinding?.(lobbyId, id);
        return binding ? [binding] : [];
      }) : [],
      interrupted_operation_ids: outbox.filter(o => o.status === 'active' && o.runtime_session_id
        && deps.dispatchHooks?.activeHostedRuns && !deps.dispatchHooks.activeHostedRuns(lobbyId).has(o.runtime_session_id))
        .map(o => o.operation_id),
      root_thread: rootThread,
      child_threads: childThreads,
      plan: plan ?? null,
      // C1: Never leak fencing lease_token on read-only board views!
      outbox: outbox.map((o) => {
        const norm = normalizeLegacyOutboxRecord(o);
        const execInfo = describeHostedCodeUnitExecutors(norm);
        return redactOutboxForBoard({
          ...norm,
          eligible_executors: execInfo.eligible_executors,
          capability_reason: execInfo.capability_reason,
        });
      }),
      tasks,
      requests,
      completion_readiness: completionReadiness,
      continuation_boundary: 'hosted_server_side',
    });
    return true;
  }

  // ── GET / POST /plan ──
  if (section === 'plan' && !itemId) {
    if (req.method === 'GET') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'read' });
      if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
      if (scope.redacted) { json({ error: 'Project plan is private.', code: 'PROJECT_PLAN_PRIVATE' }, 403); return true; }
      const { plan } = await projectWorkForActor(store, scope);
      json({ plan: plan ?? null, permissions: projectPermissions(scope) });
      return true;
    }
    if (req.method === 'POST') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'write' });
      if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
      const body = await readBody(req);
      try {
        const res = await saveValidatedProjectPlan(store, scope.project, {
          actorId: scope.actor.identity ?? 'platform-admin',
          goal: typeof body.goal === 'string' ? body.goal : undefined,
          deliveryWorkflowTrack: body.delivery_workflow_track ?? null,
          nodes: Array.isArray(body.nodes) ? (body.nodes as ProjectPlanNode[]) : [],
          projectLocalOnly: body.local_only === true,
          maxBudgetUsd: typeof body.max_budget_usd === 'number' ? body.max_budget_usd : undefined,
        });
        await recordEvent(lobbyId, 'project_updated', scope.actor.identity ?? 'platform-admin', {
          project_id: projectId,
          plan_id: res.plan.plan_id,
          plan_revision: res.plan.plan_revision,
          node_count: res.plan.nodes.length,
        });
        json({ plan: res.plan, topological_order: res.topologicalOrder }, 201);
      } catch (err) {
        sendOrchErr(err, json);
      }
      return true;
    }
    json({ error: 'method not allowed' }, 405);
    return true;
  }

  // ── POST /dispatch ──
  if (section === 'dispatch' && !itemId && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'write' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const reconState = store.getRestoreReconciliationState(lobbyId);
    if (reconState?.reconciliation_required) {
      json(
        {
          error: 'Lobby restored from periodic bucket snapshot; reconcile unresolved external effects and restored authority before dispatching work.',
          code: 'RECONCILIATION_REQUIRED',
          execution_epoch: reconState.execution_epoch,
          unresolved_count: reconState.unresolved_items.filter((i) => !i.resolvedAt).length,
          dbRestoreDoesNotReverseExternalActions: true,
        },
        409,
      );
      return true;
    }
    const body = await readBody(req);
    try {
      const res = await dispatchProjectWorkUnit(store, scope.project, {
        actorId: scope.actor.identity ?? 'platform-admin',
        idempotencyKey: String(body.idempotency_key ?? ''),
        node: body.node as ProjectPlanNode,
        repoSha: typeof body.repo_sha === 'string' ? body.repo_sha : null,
        hooks: deps.dispatchHooks,
      });
      if (!res.replayed) await deps.processFlowStreamHub?.notify(lobbyId, 'outbox_updated',
        { projectId, operationId: res.outbox.operation_id });
      json(
        {
          outbox: res.outbox,
          task: res.task,
          child_thread: res.childThread,
          replayed: res.replayed,
          ...(res.blockingRequest ? { blocking_request: res.blockingRequest } : {}),
        },
        res.replayed ? 200 : 201,
      );
    } catch (err) {
      sendOrchErr(err, json);
    }
    return true;
  }

  if (section === 'outbox' && itemId && (subAction === 'start' || subAction === 'accept') && req.method === 'POST') {
    const authority = subAction === 'start' ? 'manage' : 'write';
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: authority });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const op = await store.getProjectOutbox(lobbyId, projectId, itemId);
    if (!op) { json({ error: 'Missing assignment.', code: 'OUTBOX_NOT_FOUND' }, 404); return true; }
    const child = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, threadId: op.child_thread_id, action: authority });
    if (!child.ok) { json({ error: child.error, code: child.code }, child.status); return true; }
    const body = await readBody(req);
    const action = {
      operationId: itemId, expectedRevision: body.expected_assignment_revision, hooks: deps.dispatchHooks,
      actorIdentity: child.actor.identity ?? '', isProjectManager: child.isProjectManager,
    };
    try {
      const outbox = subAction === 'start'
        ? await startHostedProjectDraft(store, scope.project, {
          ...action, confirmed: body.confirmed === true, trustedPublicKeysPem: await deps.getTrustedSignerKeys(lobbyId),
          revokedSignerIds: deps.getRevokedSignerIds?.(lobbyId),
        })
        : await acceptHostedProjectDraft(store, scope.project, { ...action, outputDigest: body.output_digest });
      json({ outbox: redactOutboxForBoard(outbox) }, subAction === 'start' ? 202 : 200);
    } catch (err) { sendOrchErr(err, json); }
    return true;
  }

  // ── POST /outbox/:opId/report ──
  if (section === 'outbox' && itemId && subAction === 'report' && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'write' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const existingOutbox = await store.getProjectOutbox(lobbyId, projectId, itemId);
    if (!existingOutbox) {
      json({ error: `Outbox operation "${itemId}" not found.`, code: 'OUTBOX_NOT_FOUND' }, 404);
      return true;
    }
    // C1: Enforce child-thread ACL before accepting reports
    const threadScope = await resolveAndAuthorizeProjectScope(scopeCtx, {
      lobbyId,
      projectId,
      threadId: existingOutbox.child_thread_id,
      action: 'write',
    });
    if (!threadScope.ok) { json({ error: threadScope.error, code: threadScope.code }, threadScope.status); return true; }
    const body = await readBody(req);
    if (existingOutbox.runtime_model && existingOutbox.runtime_session_id) {
      json({ error: 'Use the Hosted draft acceptance action or the designated independent reviewer.', code: 'HOSTED_DRAFT_RESERVED' }, 409);
      return true;
    }
    // C1: Non-manager callers cannot spoof an arbitrary actor_agent_id; only project managers/owners or matching authenticated principal may submit
    const callerIdentity = scope.actor.identity ?? '';
    const requestedAgentId = typeof body.actor_agent_id === 'string' && body.actor_agent_id.trim() ? body.actor_agent_id.trim() : callerIdentity;
    if (!scope.isProjectManager && requestedAgentId !== callerIdentity) {
      json(
        {
          error: 'Only project managers/runtime controllers may report on behalf of another agent_id; caller identity mismatch.',
          code: 'ACTOR_SPOOFING_FORBIDDEN',
        },
        403,
      );
      return true;
    }
    try {
      const res = await reportProjectOutboxResult(store, scope.project, {
        operationId: itemId,
        expectedAssignmentRevision: Number(body.assignment_revision),
        leaseToken: String(body.lease_token ?? ''),
        actorAgentId: requestedAgentId,
        status: body.status,
        resultId: String(body.result_id ?? ''),
        summary: String(body.summary ?? ''),
        outputDigest: typeof body.output_digest === 'string' ? body.output_digest : undefined,
        verifiedTestsPassed: typeof body.verified_tests_passed === 'boolean' ? body.verified_tests_passed : undefined,
        testCommand: typeof body.test_command === 'string' ? body.test_command : undefined,
        commitSha: typeof body.commit_sha === 'string' ? body.commit_sha : undefined,
        prUrl: typeof body.pr_url === 'string' ? body.pr_url : undefined,
        ciStatus: body.ci_status,
        artifactRefs: Array.isArray(body.artifact_refs) ? body.artifact_refs.map(String) : undefined,
        reviewVerdict: body.review_verdict,
        errorMessage: typeof body.error_message === 'string' ? body.error_message : undefined,
        hooks: deps.dispatchHooks,
      });
      if (!res.deduplicated) await deps.processFlowStreamHub?.notify(lobbyId, 'outbox_updated', { projectId, operationId: itemId });
      json({
        outbox: res.outbox,
        deduplicated: res.deduplicated,
        promoted_operation_ids: res.promotedOperationIds,
      });
    } catch (err) {
      sendOrchErr(err, json);
    }
    return true;
  }

  // ── Phase 49 / Sprint 49.0.1 — Hosted Quota Recovery & Cross-Provider Handoff Preview (RBAC enforced) ──
  if (section === 'outbox' && itemId && subAction === 'recovery' && req.method === 'GET') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'read' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    if (scope.redacted) {
      json({ error: 'Outbox recovery details are private to authorized project members.', code: 'PROJECT_BOARD_PRIVATE' }, 403);
      return true;
    }
    const existingOp = await store.getProjectOutbox(lobbyId, projectId, itemId);
    if (!existingOp) { json({ error: `Outbox operation "${itemId}" not found.`, code: 'OUTBOX_NOT_FOUND' }, 404); return true; }
    const childScope = await resolveAndAuthorizeProjectScope(scopeCtx, {
      lobbyId,
      projectId,
      threadId: existingOp.child_thread_id,
      action: 'read',
    });
    if (!childScope.ok) { json({ error: childScope.error, code: childScope.code }, childScope.status); return true; }
    const unconfirmed: UnconfirmedExternalAction[] = existingOp.reconciliation_required
      ? [{
          actionId: `reconcile:${existingOp.operation_id}`,
          kind: existingOp.workbench_publish_op_id ? 'github_pr_publish' : 'metered_provider_call',
          summary: 'External reconciliation required before dispatching another worker.',
          observedAt: existingOp.updated_at,
          reconciliationHint: 'Run POST /reconcile and verify external PR/charge state first.',
        }]
      : [];
    const recovery = buildQuotaRecoveryState({
      projectId,
      operationId: existingOp.operation_id,
      workUnitId: existingOp.work_unit_id,
      localOnly: existingOp.local_only === true,
      interruptionReason:
        ['provider_quota_exhausted', 'quota_exhausted'].includes(existingOp.blocked_reason ?? '')
          ? 'quota_exceeded'
          : ['paused', 'operator_paused'].includes(existingOp.blocked_reason ?? '')
            ? 'operator_paused'
            : 'worker_disconnected',
      lastConfirmedEdit: {
        treeSha256: existingOp.tested_tree_sha256 ?? existingOp.evidence?.tested_tree_sha256 ?? null,
        summary: existingOp.evidence?.summary || 'No verified edit recorded yet.',
        observedAt: existingOp.evidence ? existingOp.updated_at : null,
      },
      lastVerifiedTest: {
        provenance: existingOp.evidence?.verification_provenance ?? 'none',
        passed: existingOp.evidence?.verification_provenance === 'aos_verified' ? existingOp.evidence.verified_tests_passed ?? null : null,
        testedTreeSha256: existingOp.tested_tree_sha256 ?? existingOp.evidence?.tested_tree_sha256 ?? null,
        observedAt: existingOp.evidence?.verification_provenance === 'aos_verified' ? existingOp.updated_at : null,
      },
      unconfirmedExternalActions: unconfirmed,
      quotaWindow: { freshness: 'unavailable', resetAt: null, remainingLabel: null, observedAt: null, source: null },
      eligibleLocalTargets: [],
      // Hosted routes preview only. No provider is eligible by default.
      eligibleCloudTargets: [],
    });
    json({ ok: true, recovery });
    return true;
  }

  if (section === 'outbox' && itemId && subAction === 'handoff-preview' && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const existingOp = await store.getProjectOutbox(lobbyId, projectId, itemId);
    if (!existingOp) { json({ error: `Outbox operation "${itemId}" not found.`, code: 'OUTBOX_NOT_FOUND' }, 404); return true; }
    const childScope = await resolveAndAuthorizeProjectScope(scopeCtx, {
      lobbyId,
      projectId,
      threadId: existingOp.child_thread_id,
      action: 'manage',
    });
    if (!childScope.ok) { json({ error: childScope.error, code: childScope.code }, childScope.status); return true; }
    const body = await readBody(req);
    try {
      const targetRaw = (body.target && typeof body.target === 'object' ? body.target : {}) as Record<string, unknown>;
      const targetCap: SessionCapabilityDeclaration = {
        runtimeId: String(targetRaw.runtimeId ?? targetRaw.runtime_id ?? '').trim(),
        model: typeof targetRaw.model === 'string' && targetRaw.model.trim() ? targetRaw.model.trim() : undefined,
        supportsNativeResume: false,
        supportsContextRebuild: true,
        supportsToolCalling: false,
        supportsIsolatedWorktree: false,
        isLocalOnly: false,
        billingMode: 'metered_api',
      };
      const sourceCap: SessionCapabilityDeclaration = {
        runtimeId: existingOp.provider_profile || 'hosted-runner',
        supportsNativeResume: false,
        supportsContextRebuild: true,
        supportsToolCalling: true,
        supportsIsolatedWorktree: existingOp.requires_worktree === true,
        isLocalOnly: existingOp.local_only === true,
        billingMode: (
          existingOp.billing_mode === 'free_local'
          || existingOp.billing_mode === 'included_plan'
          || existingOp.billing_mode === 'metered_api'
            ? existingOp.billing_mode
            : 'free_local'
        ) as SessionCapabilityDeclaration['billingMode'],
      };
      const unconfirmed: UnconfirmedExternalAction[] = existingOp.reconciliation_required
        ? [{
            actionId: `reconcile:${existingOp.operation_id}`,
            kind: 'github_pr_publish',
            summary: 'External reconciliation required before handoff.',
            observedAt: existingOp.updated_at,
            reconciliationHint: 'Reconcile first.',
          }]
        : [];
      const rawExcerpts = Array.isArray(body.file_excerpts ?? body.fileExcerpts)
        ? (body.file_excerpts ?? body.fileExcerpts) as Array<{ relativePath?: string; relative_path?: string; excerpt?: string }>
        : [];
      const preview = buildHandoffPreview({
        projectId,
        operationId: existingOp.operation_id,
        assignmentRevision: existingOp.assignment_revision,
        attemptId: existingOp.attempt_id,
        workUnitId: existingOp.work_unit_id,
        threadId: existingOp.child_thread_id,
        purpose: body.purpose === 'cross_provider_review' ? 'cross_provider_review' : 'continue_work',
        localOnly: existingOp.local_only === true,
        sourceAgentId: existingOp.assignee_agent_id,
        targetAgentId: String(body.target_agent_id ?? body.targetAgentId ?? existingOp.assignee_agent_id).trim(),
        sourceSessionId: existingOp.runtime_session_id ?? null,
        source: sourceCap,
        target: targetCap,
        baseCommitSha: existingOp.repo_sha ?? null,
        lastTestedTreeSha256: existingOp.tested_tree_sha256 ?? existingOp.evidence?.tested_tree_sha256 ?? null,
        structuredBrief: existingOp.instruction ?? '',
        fileExcerpts: rawExcerpts.map((e) => ({
          relativePath: String(e.relativePath ?? e.relative_path ?? ''),
          excerpt: String(e.excerpt ?? ''),
        })),
        acceptanceCheckIds: existingOp.acceptance_checks ?? [],
        estimatedTargetCostUsd: Number(body.estimated_target_cost_usd ?? body.estimatedTargetCostUsd ?? 0),
        unconfirmedExternalActions: unconfirmed,
        reconciliationResolved: false,
        inheritTokens: body.inherit_tokens === true || body.inheritTokens === true,
        inheritWalletGrants: body.inherit_wallet_grants === true || body.inheritWalletGrants === true,
        inheritHiddenReasoning: body.inherit_hidden_reasoning === true || body.inheritHiddenReasoning === true,
        inheritPermissions: body.inherit_permissions === true || body.inheritPermissions === true,
      });
      json({ ok: true, preview });
    } catch (err) {
      sendOrchErr(err, json);
    }
    return true;
  }

  // ── POST /outbox/:opId/consult-preview (Phase 49 Sprint 49.0.2 P08 bounded second-opinion preview) ──
  if (section === 'outbox' && itemId && subAction === 'consult-preview' && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const existingOp = await store.getProjectOutbox(lobbyId, projectId, itemId);
    if (!existingOp) { json({ error: `Outbox operation "${itemId}" not found.`, code: 'OUTBOX_NOT_FOUND' }, 404); return true; }
    const childScope = await resolveAndAuthorizeProjectScope(scopeCtx, {
      lobbyId,
      projectId,
      threadId: existingOp.child_thread_id,
      action: 'manage',
    });
    if (!childScope.ok) { json({ error: childScope.error, code: childScope.code }, childScope.status); return true; }
    const body = await readBody(req);
    try {
      const targetRaw = (body.target && typeof body.target === 'object' ? body.target : {}) as Record<string, unknown>;
      const rawExcerpts = Array.isArray(body.file_excerpts ?? body.fileExcerpts)
        ? (body.file_excerpts ?? body.fileExcerpts) as Array<{ relativePath?: string; relative_path?: string; excerpt?: string }>
        : [];
      const preview = buildConsultPreview({
        projectId,
        operationId: existingOp.operation_id,
        workUnitId: existingOp.work_unit_id,
        localOnly: existingOp.local_only === true,
        sourceProviderId: existingOp.provider_profile || 'hosted-runner',
        sourceModel: existingOp.runtime_model ?? null,
        target: {
          providerId: String(targetRaw.providerId ?? targetRaw.provider_id ?? '').trim(),
          model: String(targetRaw.model ?? '').trim(),
          // Only the built-in local provider may be previewed as on-device.
          isLocalOnly: (targetRaw.providerId ?? targetRaw.provider_id) === 'local-ollama',
        },
        question: String(body.question ?? '').trim(),
        diffExcerpt: typeof (body.diff_excerpt ?? body.diffExcerpt) === 'string'
          ? String(body.diff_excerpt ?? body.diffExcerpt)
          : null,
        fileExcerpts: rawExcerpts.map((e) => ({
          relativePath: String(e.relativePath ?? e.relative_path ?? ''),
          excerpt: String(e.excerpt ?? ''),
        })),
        depth: body.depth === undefined ? 1 : (typeof body.depth === 'number' ? body.depth : NaN),
        parentConsultId: body.parent_consult_id ?? body.parentConsultId ?? null,
        maxCostUsd: body.max_cost_usd ?? body.maxCostUsd,
        estimatedCostUsd: body.estimated_cost_usd ?? body.estimatedCostUsd ?? 0,
        originalAttemptId: existingOp.attempt_id,
        originalDiffDigest: existingOp.tested_tree_sha256 ?? existingOp.evidence?.tested_tree_sha256 ?? null,
      });
      json({ ok: true, preview });
    } catch (err) {
      sendOrchErr(err, json);
    }
    return true;
  }

  // ── POST /outbox/:opId/control ──
  if (section === 'outbox' && itemId && subAction === 'control' && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const existingOp = await store.getProjectOutbox(lobbyId, projectId, itemId);
    if (!existingOp) { json({ error: `Outbox operation "${itemId}" not found.`, code: 'OUTBOX_NOT_FOUND' }, 404); return true; }
    // Enforce child-thread ACL for non-Lobby-Manager project_manager actors before mutating or returning outbox state
    const childScope = await resolveAndAuthorizeProjectScope(scopeCtx, {
      lobbyId,
      projectId,
      threadId: existingOp.child_thread_id,
      action: 'manage',
    });
    if (!childScope.ok) { json({ error: childScope.error, code: childScope.code }, childScope.status); return true; }
    const body = await readBody(req);
    try {
      const updated = await controlProjectOutboxUnit(store, scope.project, {
        operationId: itemId,
        action: body.action,
        expectedAssignmentRevision: Number(body.expected_assignment_revision),
        nextAssigneeAgentId: typeof body.next_assignee_agent_id === 'string' ? body.next_assignee_agent_id : undefined,
        nextBillingMode: body.next_billing_mode,
        nextProviderProfile: typeof body.next_provider_profile === 'string' ? body.next_provider_profile : undefined,
        explicitBillingSwitchApproved: body.explicit_billing_switch_approved === true,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        hooks: deps.dispatchHooks,
      });
      await deps.processFlowStreamHub?.notify(lobbyId, 'outbox_updated', { projectId, operationId: itemId });
      json({ outbox: updated });
    } catch (err) {
      sendOrchErr(err, json);
    }
    return true;
  }

  // Resolve again inside the project queue, including reverse-only task and private ancestor links.
  const recheckRequest = async (id: string, actor: string | null, manager: boolean) => {
    const live = await resolveAndAuthorizeProjectScope({ ...scopeCtx, scopedLobby: await store.getLobby(lobbyId) },
      { lobbyId, projectId, requestId: id, action: 'write' });
    if (!live.ok || live.actor.identity !== actor || (manager && !live.isProjectManager) ||
        !(await projectWorkForActor(store, live)).requests.some((r) => r.request_id === id)) {
      throw new ProjectOrchestrationError('PROJECT_ACCESS_DENIED', 'Project request access changed.', 403);
    }
  };

  // ── POST /requests (create scoped request) ──
  if (section === 'requests' && !itemId && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'write' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    if (scope.project.status === 'archived') {
      json({ error: `Project "${projectId}" is archived.`, code: 'PROJECT_ARCHIVED' }, 409);
      return true;
    }
    const body = await readBody(req);
    try {
      assertNoSecretMaterial(body, 'project_request');
    } catch (err) {
      json({ error: err instanceof Error ? err.message : 'Secret material forbidden.', code: 'SECRET_MATERIAL_FORBIDDEN' }, 400);
      return true;
    }
    const reqId = `preq_${randomUUID().slice(0, 10)}`;
    const category = String(body.category ?? 'clarification').trim() as LobbyRequestCategory;
    const threadId = typeof body.thread_id === 'string' && body.thread_id.trim() ? body.thread_id.trim() : scope.project.root_thread_id;
    // M4.1: Validate thread_id, task_id, and operation_id tuples belong strictly to this project!
    const authorized = await projectWorkForActor(store, scope);
    const roomCheck = authorized.threads.find((t) => t.thread_id === threadId);
    if (!roomCheck || roomCheck.project_id !== projectId) {
      json({ error: `Thread "${threadId}" does not belong to project "${projectId}".`, code: 'SCOPE_TUPLE_MISMATCH' }, 400);
      return true;
    }
    const taskId = typeof body.task_id === 'string' ? body.task_id.trim() : '';
    if (taskId) {
      const tCheck = authorized.tasks.find((t) => t.task_id === taskId);
      if (!tCheck || tCheck.project_id !== projectId) {
        json({ error: `Task "${taskId}" does not belong to project "${projectId}".`, code: 'SCOPE_TUPLE_MISMATCH' }, 400);
        return true;
      }
    }
    const opId = typeof body.operation_id === 'string' ? body.operation_id.trim() : '';
    if (opId) {
      const oCheck = authorized.outbox.find((o) => o.operation_id === opId);
      if (!oCheck || oCheck.child_thread_id !== threadId || (taskId && taskId !== oCheck.task_id)) {
        json({ error: `Operation "${opId}" does not belong to project "${projectId}".`, code: 'SCOPE_TUPLE_MISMATCH' }, 400);
        return true;
      }
    }
    const reqAgentId = typeof body.agent_id === 'string' && body.agent_id.trim() ? body.agent_id.trim() : (scope.actor.identity ?? 'member');
    if (
      typeof body.agent_id === 'string'
      && body.agent_id.trim()
      && !scope.isProjectManager
      && body.agent_id.trim() !== scope.actor.identity
    ) {
      json({ error: 'Cannot forge another agent_id on project request.', code: 'ACTOR_SPOOFING_FORBIDDEN' }, 403);
      return true;
    }
    const opDigest = createHash('sha256')
      .update(JSON.stringify({ opId, taskId, category, title: body.title ?? '', terms: body.terms ?? null }))
      .digest('hex');
    const termsDigest = computeProjectApprovalTermsDigest({
      lobby_id: lobbyId,
      project_id: projectId,
      thread_id: threadId,
      task_id: taskId,
      request_id: reqId,
      category,
      project_revision: scope.project.revision,
      operation_digest: opDigest,
    });
    const now = new Date().toISOString();
    const created = await store.createLobbyRequest({
      request_id: reqId,
      agent_id: reqAgentId,
      agent_display_name: typeof body.agent_display_name === 'string' ? body.agent_display_name : reqAgentId,
      category,
      title: String(body.title ?? 'Project request').slice(0, 200),
      description: String(body.description ?? '').slice(0, 2000),
      status: 'pending',
      project_id: projectId,
      root_thread_id: scope.project.root_thread_id,
      ...(threadId !== scope.project.root_thread_id ? { child_thread_id: threadId } : {}),
      terms_digest: termsDigest,
      context: {
        lobby_id: lobbyId,
        project_id: projectId,
        room_id: threadId,
        task_id: taskId,
        operation_id: opId,
        operation_digest: opDigest,
        project_revision: scope.project.revision,
      },
      created_at: now,
      updated_at: now,
    });
    await deps.processFlowStreamHub?.notify(lobbyId, 'request_created', {
      projectId, requestId: reqId,
      nowMs: deps.processFlowNowMs?.(),
    });
    json({ request: created, terms_digest: termsDigest }, 201);
    return true;
  }

  // ── Phase 56 / Sprint 56.0.3 — POST /requests/:reqId/answer (scoped clarification contract) ──
  if (section === 'requests' && itemId && subAction === 'answer' && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, {
      lobbyId,
      projectId,
      requestId: itemId,
      action: 'write',
    });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const actorIdentity = scope.actor.identity;
    if (!actorIdentity) {
      json({ error: 'Authenticated operator identity required.', code: 'AUTH_REQUIRED' }, 401);
      return true;
    }
    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      json({ error: 'Request body must be a JSON object.', code: 'INVALID_REQUEST' }, 400);
      return true;
    }
    if (body.__body_too_large) {
      json({ error: 'Request body is too large.', code: 'BODY_TOO_LARGE' }, 413);
      return true;
    }
    const allowedKeys = new Set(['threadId', 'revisionDigest', 'answer', 'clientRequestId']);
    const extraKeys = Object.keys(body).filter((k) => !allowedKeys.has(k));
    if (extraKeys.length > 0) {
      json({ error: `Unexpected field(s): ${extraKeys.slice(0, 5).join(', ')}.`, code: 'INVALID_REQUEST' }, 400);
      return true;
    }
    // Verify caller also has live read/write scope on the requested threadId before committing.
    const requestedThreadId = typeof body.threadId === 'string' ? body.threadId.trim() : '';
    if (requestedThreadId) {
      const threadScope = await resolveAndAuthorizeProjectScope(scopeCtx, {
        lobbyId,
        projectId,
        threadId: requestedThreadId,
        action: 'write',
      });
      if (!threadScope.ok) {
        json({ error: threadScope.error, code: threadScope.code }, threadScope.status);
        return true;
      }
    }
    try {
      const nowMs = deps.processFlowNowMs?.() ?? Date.now();
      const result = await answerScopedClarificationRequest(store, scope.project, {
        recheckAccess: () => recheckRequest(itemId, scope.actor.identity, false),
        requestId: itemId,
        threadId: requestedThreadId,
        revisionDigest: typeof body.revisionDigest === 'string' ? body.revisionDigest : '',
        resolveLiveRevisionDigest: async () =>
          resolveHostedRequestLiveRevisionDigest(
            {
              store,
              isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
              verifiedAdminIdentity: deps.verifiedAdminIdentity,
              sessionIdentity: deps.sessionIdentity,
              isLobbyManager: deps.isLobbyManager,
              nowMs: () => nowMs,
            },
            scope.lobby,
            projectId,
            itemId,
          ),
        answer: typeof body.answer === 'string' ? body.answer : '',
        clientRequestId: typeof body.clientRequestId === 'string' ? body.clientRequestId : '',
        actorId: actorIdentity,
        nowMs,
      });
      if (!result.replayed) {
        await deps.processFlowStreamHub?.notify(lobbyId, 'request_answered', { projectId, requestId: itemId, nowMs });
      }
      json({
        requestId: result.requestId,
        replyId: result.replyId,
        answeredAt: result.answeredAt,
      });
    } catch (err) {
      sendOrchErr(err, json);
    }
    return true;
  }

  // ── POST /requests/:reqId/triage ──
  if (section === 'requests' && itemId && subAction === 'triage' && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, {
      lobbyId,
      projectId,
      requestId: itemId,
      action: 'write',
    });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const body = await readBody(req);
    const voiceSigned = body.voice === true || body.via_voice === true ||
      !assertNotVoiceSigned({ body, headers: req.headers }).allowed;
    const actorKind = body.actor_kind === 'boss' ? 'boss' : 'human';
    if (actorKind === 'human' && !scope.isProjectManager) {
      json({ error: 'Project manager or Lobby owner authority required for human request decisions.', code: 'PROJECT_MANAGER_REQUIRED' }, 403);
      return true;
    }
    // H1.1: Non-Boss/non-manager members cannot impersonate Project Boss on triage!
    if (actorKind === 'boss') {
      if (!scope.project.boss_agent_id) {
        json({ error: 'Project has no appointed Boss for boss triage.', code: 'NO_PROJECT_BOSS' }, 403);
        return true;
      }
      const callerIsBossOrMgr = scope.isProjectManager || scope.actor.identity === scope.project.boss_agent_id;
      if (!callerIsBossOrMgr) {
        json({ error: 'Only the appointed Project Boss or Project manager may perform boss triage.', code: 'BOSS_AUTHORITY_REQUIRED' }, 403);
        return true;
      }
    }
    try {
      const nowMs = deps.processFlowNowMs?.() ?? Date.now();
      const trustedKeys = await deps.getTrustedSignerKeys(lobbyId);
      const expectedRevisionDigest =
        typeof (body.expected_revision_digest ?? body.expectedRevisionDigest) === 'string'
          ? String(body.expected_revision_digest ?? body.expectedRevisionDigest).trim()
          : undefined;
      const res = await triageScopedProjectRequest(store, scope.project, {
        requestId: itemId,
        actorKind,
        actorId: scope.actor.identity ?? 'platform-admin',
        decision: body.decision,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
        bulkApproveAll: body.approve_all === true || body.bulk === true,
        voiceSigned,
        expectedThreadId:
          typeof (body.expected_thread_id ?? body.expectedThreadId) === 'string'
            ? String(body.expected_thread_id ?? body.expectedThreadId).trim()
            : undefined,
        expectedRevisionDigest,
        requiresQuorum: deps.requiresQuorum,
        recheckAccess: () => recheckRequest(itemId, scope.actor.identity, actorKind === 'human'),
        resolveLiveRevisionDigest: () => resolveHostedRequestLiveRevisionDigest(
          { ...scopeCtx, nowMs: () => nowMs }, scope.lobby, projectId, itemId,
        ),
        receipt: (body.decision_receipt ?? null) as DecisionReceipt | null,
        trustedPublicKeysPem: trustedKeys,
        revokedSignerIds: deps.getRevokedSignerIds?.(lobbyId),
        nowMs,
        hooks: deps.dispatchHooks,
      });
      await deps.processFlowStreamHub?.notify(lobbyId, 'request_triaged', { projectId, requestId: itemId, nowMs });
      json({ request: res.request, resumed_operation_id: res.resumedOperationId });
    } catch (err) {
      sendOrchErr(err, json);
    }
    return true;
  }

  // ── POST /plugin-preview (Phase 49 Sprint 49.0.3 P03 signed plugin install preview) ──
  if (section === 'plugin-preview' && !itemId && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const body = await readBody(req);
    try {
      const preview = previewSignedPluginInstall({
        manifest: body.manifest as SignedMarketplaceManifest,
        artifactContent: String(body.artifact_content ?? body.artifactContent ?? ''),
        trustedPublisherKeys: deps.pluginPolicy?.trustedPublisherKeys ?? operatorPluginPublisherPins,
        workspaceAllowedPermissions: deps.pluginPolicy?.workspaceAllowedPermissions ?? [],
        workspaceBlockedPermissions: deps.pluginPolicy?.workspaceBlockedPermissions ?? [],
        requirePinnedPublisher: true,
      });
      json({ ok: true, preview });
    } catch (err) {
      sendOrchErr(err, json);
    }
    return true;
  }

  // ── Phase 50 (Sprint 50.0.3): Hosted GitHub Queue Observation & Review Lessons (6-role RBAC) ──
  if (section === 'phase50-steward' && !itemId && req.method === 'GET') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'read' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const reg = getHostedReviewLessonRegistry(lobbyId, projectId);
    let queue = null;
    if (scope.isProjectManager && !scope.redacted) {
      try { queue = await connectOperatorQueue({ lobbyId, projectId })?.observe() ?? null; }
      catch { json({ error: 'GitHub queue unavailable.' }, 503); return true; }
    }
    json({
      ok: true,
      queue,
      queuePolicy: {
        mode: 'observation',
        maxConcurrentIssues: 1,
        stopBoundary: 'draft_pr',
        policySource: 'operator_config',
        forkPosture: 'read_only',
        oidcWriteGrantSeparate: true,
        autoMergeOrClosePermitted: false,
      },
      assurance: {
        defensiveOnly: true,
        offensiveActionsForbidden: true,
        securityMdRequired: true,
      },
      reviewLessons: scope.redacted ? [] : reg.listLessons().map((lesson) =>
        scope.isProjectManager ? lesson : {
          lessonId: lesson.lessonId, status: lesson.status, title: lesson.title, expiresAt: lesson.expiresAt,
        }),
    });
    return true;
  }

  if (section === 'review-lessons') {
    if (!itemId && req.method === 'POST') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'write' });
      if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
      const body = await readBody(req);
      try {
        const lesson = getHostedReviewLessonRegistry(lobbyId, projectId).proposeLesson({
          title: String(body.title ?? ''),
          owner: String(body.owner ?? ''),
          provenance: {
            prNumber: Number(body.pr_number ?? 0),
            reviewId: String(body.review_id ?? ''),
            commitSha: String(body.commit_sha ?? ''),
            proposerId: scope.actor.identity ?? '',
            lessonSummary: String(body.lesson_summary ?? ''),
          },
          targetPaths: Array.isArray(body.target_paths) ? body.target_paths.map(String) : [],
          scriptSha256: String(body.script_sha256 ?? ''),
          verifierDescriptor: (body.verifier_descriptor && typeof body.verifier_descriptor === 'object'
            ? body.verifier_descriptor
            : {}) as Partial<TaskVerifierContract>,
          expiresAt: String(body.expires_at ?? new Date(Date.now() + 30 * 86_400_000).toISOString()),
        });
        json({ ok: true, lesson }, 201);
      } catch (err) {
        if (err instanceof ReviewLessonError) {
          json({ ok: false, code: err.code, error: err.message }, 400);
          return true;
        }
        sendOrchErr(err, json);
      }
      return true;
    }
    if (itemId && subAction === 'approve' && req.method === 'POST') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
      if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
      await readBody(req);
      try {
        const reviewerId = scope.actor.identity ?? '';
        const lesson = getHostedReviewLessonRegistry(lobbyId, projectId).approveLesson({
          lessonId: itemId,
          reviewerId,
        });
        json({ ok: true, lesson });
      } catch (err) {
        if (err instanceof ReviewLessonError) {
          const st = err.code === 'REVIEW_LESSON_NOT_FOUND' ? 404 : err.code === 'SELF_APPROVAL_FORBIDDEN' ? 403 : 400;
          json({ ok: false, code: err.code, error: err.message }, st);
          return true;
        }
        sendOrchErr(err, json);
      }
      return true;
    }
  }

  // ── POST /reconcile ──
  if (section === 'reconcile' && !itemId && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const body = await readBody(req);
    try {
      const res = await reconcileProjectOutboxState(store, scope.project, {
        activeRuntimeSessionIds: deps.dispatchHooks?.activeHostedRuns?.(lobbyId) ?? (Array.isArray(body.active_runtime_session_ids)
          ? new Set(body.active_runtime_session_ids.map(String))
          : undefined),
        externalPrStates: body.external_pr_states && typeof body.external_pr_states === 'object' ? body.external_pr_states : undefined,
        hooks: deps.dispatchHooks,
      });
      if (!scope.actor.isManager) {
        const visibleIds = new Set((await projectWorkForActor(store, scope)).outbox.map((o) => o.operation_id));
        json({
          ok: true,
          scanned: visibleIds.size,
          reconciledOrphans: res.reconciledOrphans.filter((id) => visibleIds.has(id)),
          prDriftDetected: res.prDriftDetected.filter((id) => visibleIds.has(id)),
          promotedOperationIds: res.promotedOperationIds.filter((id) => visibleIds.has(id)),
        });
        return true;
      }
      json({ ok: true, ...res });
    } catch (err) {
      sendOrchErr(err, json);
    }
    return true;
  }

  return false;
}
