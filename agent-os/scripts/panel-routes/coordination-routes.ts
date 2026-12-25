// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Precision Coordination HTTP Routes — Goal Blackboards, File Leases, Maker-Checker Handoffs & Smart Dispatch.
 */

import {
  SwarmBlackboardError,
  SwarmBlackboardStore,
  acquireFileLeaseOnRecord,
  assertFileLeaseFencingOnRecord,
  claimWorkUnitOnRecord,
  createSwarmBlackboardRecord,
  evaluateDeadEndsForRevision,
  recordDeadEndOnRecord,
  recordVerifiedFindingOnRecord,
  releaseFileLeaseOnRecord,
  renewFileLeaseOnRecord,
  setBlackboardModeOnRecord,
  transitionClaimOnRecord,
  type SwarmBoardVisibility,
  type SwarmCoordinationMode,
  type SwarmFindingVerdict,
} from '@agent-os-protocol/protocol-core';
import {
  SmartDispatcher,
  type CandidateAgentProfile,
  type LobbyCoordinator,
} from '@agent-os/lobby-server';
import type { IncomingMessage } from 'node:http';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface DesktopBlackboardResolvedIdentity {
  ok: true;
  actorIdentity: string;
  agentId: string;
  role: string;
  isManager: boolean;
}

export interface DesktopBlackboardIdentityDenied {
  ok: false;
  status: number;
  code: string;
  error: string;
}

export async function handleCoordinationRoutes(
  ctx: PanelRouteContext,
  deps: {
    coordinator: LobbyCoordinator;
    swarmBlackboardStore?: SwarmBlackboardStore;
    getActiveWorkspaceId?: () => string;
    operator?: OperatorRequestCheck;
    /** Workspace-scoped thread access check before every blackboard read or mutation. */
    canAccessThread?: (workspaceId: string, threadId: string, req: IncomingMessage) => boolean;
    /** Server-resolved authenticated principal + roster agent binding (never trust raw client IDs). */
    resolveBlackboardIdentity?: (
      req: IncomingMessage,
      requestedAgentId?: string,
    ) => DesktopBlackboardResolvedIdentity | DesktopBlackboardIdentityDenied;
    /** Links a blackboard claim to a durable Desktop task/run record (verifying any requestedRunId server-side). */
    linkBlackboardTask?: (input: {
      workspaceId: string;
      threadId: string;
      unitId: string;
      title: string;
      ownerAgentId: string;
      ownerActorId: string;
      linkedTaskId?: string | null;
      requestedRunId?: string | null;
    }) =>
      | Promise<{ ok: true; taskId: string; runId?: string | null } | { ok: false; status: number; code: string; error: string }>
      | { ok: true; taskId: string; runId?: string | null }
      | { ok: false; status: number; code: string; error: string };
    /** Verifies authoritative server-side execution completion BEFORE a claim may transition to completed. */
    verifyBlackboardTaskCompleted?: (input: {
      taskId: string;
      linkedRunId?: string | null;
    }) =>
      | Promise<{ ok: true } | { ok: false; status: number; code: string; error: string }>
      | { ok: true }
      | { ok: false; status: number; code: string; error: string };
    /** Updates linked Desktop task/run status on claim release (never promotes incomplete tasks to completed). */
    transitionBlackboardTask?: (input: {
      taskId: string;
      action: 'complete' | 'release';
      summary?: string;
    }) => Promise<{ ok: true } | { ok: false; status: number; code: string; error: string }> | { ok: true } | { ok: false; status: number; code: string; error: string };
    /** Agent SRE + monotonic policy gate executed before mutating blackboard claims. */
    enforceSreGate?: (input: {
      action: string;
      actionKind: 'dispatch' | 'mutate' | 'read';
      threadId?: string;
    }) => { allowed: boolean; status: number; code?: string; reason: string };
    onEvent?: (type: string, payload: Record<string, unknown>) => void;
  },
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  const { coordinator, swarmBlackboardStore } = deps;

  if (path === '/api/coordination/blackboards') {
    if (method === 'GET') {
      sendJson(res, { ok: true, blackboards: coordinator.blackboards.list() }, 200, req);
      return true;
    }
    if (method === 'POST') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return true;
      }
      if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Creating legacy coordination blackboard')) {
        return true;
      }
      const body = await parseBody(req);
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!title) {
        sendJson(res, { error: 'title is required.' }, 400, req);
        return true;
      }
      const board = coordinator.blackboards.create({
        goalId: typeof body.goalId === 'string' ? body.goalId : undefined,
        title,
        actor: typeof body.actor === 'string' ? body.actor : 'human',
        planSteps: Array.isArray(body.planSteps) ? body.planSteps.map(String) : undefined,
        constraints: Array.isArray(body.constraints) ? body.constraints.map(String) : undefined,
        openQuestions: Array.isArray(body.openQuestions) ? body.openQuestions.map(String) : undefined,
        decisions: Array.isArray(body.decisions) ? body.decisions.map(String) : undefined,
      });
      sendJson(res, { ok: true, blackboard: board }, 200, req);
      return true;
    }
  }

  const bbUpdateMatch = matchRoute('/api/coordination/blackboards/:id', path);
  if (bbUpdateMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Updating legacy coordination blackboard')) {
      return true;
    }
    const body = await parseBody(req);
    const expectedRevision = Number(body.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      sendJson(res, { error: 'Valid expectedRevision is required.' }, 400, req);
      return true;
    }
    const result = coordinator.blackboards.update(bbUpdateMatch.id, {
      expectedRevision,
      actor: typeof body.actor === 'string' ? body.actor : 'human',
      patch: body.patch && typeof body.patch === 'object' ? (body.patch as Record<string, unknown>) : {},
    });
    sendJson(res, result, result.ok ? 200 : result.status, req);
    return true;
  }

  if (path === '/api/coordination/leases') {
    if (method === 'GET') {
      sendJson(res, { ok: true, leases: coordinator.leases.listActive() }, 200, req);
      return true;
    }
    if (method === 'POST') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return true;
      }
      if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Modifying legacy coordination leases')) {
        return true;
      }
      const body = await parseBody(req);
      if (body.action === 'release' && typeof body.leaseId === 'string') {
        sendJson(res, { ok: coordinator.leases.release(body.leaseId) }, 200, req);
        return true;
      }
      const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
      const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
      const scopes = Array.isArray(body.scopes) ? body.scopes.map(String) : [];
      if (!agentId || !taskId || scopes.length === 0) {
        sendJson(res, { error: 'agentId, taskId, and non-empty scopes are required.' }, 400, req);
        return true;
      }
      const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : 300_000;
      const resLease = coordinator.leases.acquire(agentId, taskId, scopes, ttlMs);
      sendJson(res, resLease, resLease.ok ? 200 : 409, req);
      return true;
    }
  }

  if (path === '/api/coordination/handoffs') {
    if (method === 'GET') {
      const taskId = url.searchParams.get('taskId') ?? undefined;
      sendJson(res, { ok: true, handoffs: coordinator.handoffs.list(taskId) }, 200, req);
      return true;
    }
    if (method === 'POST') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return true;
      }
      if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Submitting legacy coordination handoff')) {
        return true;
      }
      const body = await parseBody(req);
      try {
        const handoff = coordinator.handoffs.submit({
          taskId: String(body.taskId ?? ''),
          fromAgent: String(body.fromAgent ?? ''),
          toAgent: String(body.toAgent ?? 'reviewer'),
          summary: String(body.summary ?? ''),
          filesChanged: Array.isArray(body.filesChanged) ? body.filesChanged.map(String) : [],
          verificationEvidence: Array.isArray(body.verificationEvidence) ? body.verificationEvidence.map(String) : [],
          assumptions: Array.isArray(body.assumptions) ? body.assumptions.map(String) : [],
          openRisks: Array.isArray(body.openRisks) ? body.openRisks.map(String) : [],
          requireIndependentReview: body.requireIndependentReview !== false,
        });
        sendJson(res, { ok: true, handoff }, 200, req);
      } catch (err) {
        sendJson(res, { error: err instanceof Error ? err.message : 'Invalid handoff.' }, 400, req);
      }
      return true;
    }
  }

  const hoReviewMatch = matchRoute('/api/coordination/handoffs/:id/review', path);
  if (hoReviewMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Reviewing legacy coordination handoff')) {
      return true;
    }
    const body = await parseBody(req);
    const reviewer = typeof body.reviewer === 'string' ? body.reviewer.trim() : '';
    if (!reviewer) {
      sendJson(res, { error: 'reviewer is required.' }, 400, req);
      return true;
    }
    const result = coordinator.handoffs.recordReview(hoReviewMatch.id, {
      reviewer,
      approved: Boolean(body.approved),
      notes: typeof body.notes === 'string' ? body.notes : '',
    });
    sendJson(res, result, result.ok ? 200 : result.status, req);
    return true;
  }

  if (path === '/api/coordination/dispatch' && method === 'POST') {
    const body = await parseBody(req);
    const candidates = Array.isArray(body.candidates) ? (body.candidates as CandidateAgentProfile[]) : [];
    const decision = SmartDispatcher.selectAgent(candidates, {
      targetRole: typeof body.targetRole === 'string' ? body.targetRole : undefined,
      touchedFiles: Array.isArray(body.touchedFiles) ? body.touchedFiles.map(String) : undefined,
      requiredSkills: Array.isArray(body.requiredSkills) ? body.requiredSkills.map(String) : undefined,
    });
    sendJson(res, { ok: true, ...decision }, 200, req);
    return true;
  }

  // Phase 45 Sprint 45.0.1 + 45.0.5 — Dual Coordination Mode (Boss-Led / Self-Organizing) & Shared Context Blackboard
  if (swarmBlackboardStore && path.startsWith('/api/swarm-blackboard')) {
    const workspaceId = deps.getActiveWorkspaceId?.() || 'desktop-local';
    const qThread = (url.searchParams.get('threadId') || 'general').trim() || 'general';
    const checkThreadScope = (threadId: string): boolean => {
      if (deps.canAccessThread && !deps.canAccessThread(workspaceId, threadId, req)) {
        sendJson(res, { ok: false, code: 'THREAD_ACCESS_DENIED', error: `Thread "${threadId}" is outside the active workspace or unauthorized.` }, 403, req);
        return false;
      }
      return true;
    };
    const resolveIdentity = (requestedAgentId?: string): DesktopBlackboardResolvedIdentity | null => {
      if (!deps.resolveBlackboardIdentity) {
        sendJson(
          res,
          {
            ok: false,
            code: 'ROSTER_IDENTITY_UNBOUND',
            error: 'Server-resolved roster identity binding is required for Desktop blackboard mutations.',
          },
          403,
          req,
        );
        return null;
      }
      const resolved = deps.resolveBlackboardIdentity(req, requestedAgentId);
      if (!resolved.ok) {
        sendJson(res, { ok: false, code: resolved.code, error: resolved.error }, resolved.status, req);
        return null;
      }
      return resolved;
    };

    try {
      // Strictly read-only GET (never creates/writes state to disk on GET).
      if (path === '/api/swarm-blackboard' && method === 'GET') {
        if (!checkThreadScope(qThread)) return true;
        const board =
          swarmBlackboardStore.get(workspaceId, qThread) ??
          createSwarmBlackboardRecord({
            workspaceId,
            threadId: qThread,
            mode: 'boss-led',
            visibility: 'workspace',
            repoRevision: 'HEAD',
            actor: 'desktop-operator',
          });
        const evalRev = (url.searchParams.get('repoRevision') || board.repoRevision).trim() || board.repoRevision;
        sendJson(
          res,
          {
            ok: true,
            blackboard: board,
            deadEndEvaluation: evaluateDeadEndsForRevision(board.deadEnds, evalRev),
          },
          200,
          req,
        );
        return true;
      }

      if (method !== 'POST') {
        sendJson(res, { ok: false, error: 'Method not allowed.' }, 405, req);
        return true;
      }
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { ok: false, error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return true;
      }
      if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Modifying swarm blackboard')) {
        return true;
      }
      const body = await parseBody(req);
      const threadId = (typeof body.threadId === 'string' && body.threadId.trim()) || qThread;
      if (!checkThreadScope(threadId)) return true;
      swarmBlackboardStore.getOrCreate({ workspaceId, threadId, actor: 'desktop-operator' });

      if (path === '/api/swarm-blackboard/mode') {
        const actor = resolveIdentity();
        if (!actor) return true;
        if (!actor.isManager) {
          sendJson(res, { ok: false, code: 'ROLE_FORBIDDEN', error: 'Manager/operator role required to change coordination mode.' }, 403, req);
          return true;
        }
        const { board } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => ({
          board: setBlackboardModeOnRecord(cur, {
            mode: body.mode as SwarmCoordinationMode,
            expectedRevision: Number(body.expectedRevision ?? cur.revision),
            actor: actor.actorIdentity,
            repoRevision: typeof body.repoRevision === 'string' ? body.repoRevision : undefined,
            maxConcurrentClaims: body.maxConcurrentClaims !== undefined ? Number(body.maxConcurrentClaims) : undefined,
            visibility: typeof body.visibility === 'string' ? (body.visibility as SwarmBoardVisibility) : undefined,
            nowMs,
          }),
          result: null,
        }));
        deps.onEvent?.('swarm_blackboard_updated', { threadId, mode: board.mode, revision: board.revision });
        sendJson(res, { ok: true, blackboard: board }, 200, req);
        return true;
      }

      if (path === '/api/swarm-blackboard/claims') {
        if (deps.enforceSreGate) {
          const gate = deps.enforceSreGate({ action: 'desktop.blackboard.claim', actionKind: 'dispatch', threadId });
          if (!gate.allowed) {
            sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
            return true;
          }
        }
        const actor = resolveIdentity(typeof body.ownerAgentId === 'string' ? body.ownerAgentId : undefined);
        if (!actor) return true;

        let linkedTaskId: string | null = typeof body.linkedTaskId === 'string' && body.linkedTaskId.trim() ? body.linkedTaskId.trim() : null;
        const requestedRunId: string | null = typeof body.linkedRunId === 'string' && body.linkedRunId.trim() ? body.linkedRunId.trim() : null;
        if (requestedRunId && !deps.linkBlackboardTask) {
          sendJson(
            res,
            {
              ok: false,
              code: 'UNVERIFIED_LINKED_RUN_ID',
              error: 'Caller-supplied linkedRunId cannot be accepted without server-side execution verification.',
            },
            403,
            req,
          );
          return true;
        }
        // Commit blackboard claim atomically FIRST (preventing orphaned tasks on 409/400 claim rejections),
        // then create/verify linked task (rolling back the claim cleanly if task/run linkage fails!).
        // NEVER store unverified caller-supplied linkedRunId.
        const { board: claimedBoard, result: claimedResult } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = claimWorkUnitOnRecord(cur, {
            unitId: String(body.unitId ?? ''),
            title: String(body.title ?? ''),
            ownerAgentId: actor.agentId,
            ownerActorId: actor.actorIdentity,
            ownerRole: actor.role,
            workerProfile: typeof body.workerProfile === 'string' ? body.workerProfile : 'desktop-worker',
            workspaceScope: String(body.workspaceScope ?? ''),
            branchName: String(body.branchName ?? ''),
            linkedTaskId,
            linkedRunId: null,
            ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
            leasePaths: Array.isArray(body.leasePaths) ? body.leasePaths.map(String) : undefined,
            expectedBoardRevision: body.expectedBoardRevision !== undefined ? Number(body.expectedBoardRevision) : undefined,
            nowMs,
          });
          return { board: out.board, result: { claim: out.claim, lease: out.lease } };
        });

        let finalBoard = claimedBoard;
        let finalClaim = claimedResult.claim;
        if (deps.linkBlackboardTask) {
          const linked = await deps.linkBlackboardTask({
            workspaceId,
            threadId,
            unitId: finalClaim.unitId,
            title: finalClaim.title,
            ownerAgentId: actor.agentId,
            ownerActorId: actor.actorIdentity,
            linkedTaskId,
            requestedRunId,
          });
          if (!linked.ok) {
            // Roll back the claim atomically if task/run binding failed
            swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
              const rolled = transitionClaimOnRecord(cur, {
                claimId: finalClaim.claimId,
                action: 'release',
                actorAgentId: actor.agentId,
                actorIdentity: actor.actorIdentity,
                expectedClaimRevision: finalClaim.revision,
                expectedFencingToken: finalClaim.fencingToken,
                allowManagerOverride: true,
                nowMs,
              });
              return { board: rolled.board, result: null };
            });
            sendJson(res, { ok: false, code: linked.code, error: linked.error }, linked.status, req);
            return true;
          }
          linkedTaskId = linked.taskId;
          const verifiedRunId = linked.runId ?? null;
          const patched = swarmBlackboardStore.mutate(workspaceId, threadId, (cur) => {
            const next = structuredClone(cur);
            const target = next.claims.find((c) => c.claimId === finalClaim.claimId);
            if (target) {
              target.linkedTaskId = linkedTaskId;
              target.linkedRunId = verifiedRunId;
            }
            return { board: next, result: target ? structuredClone(target) : finalClaim };
          });
          finalBoard = patched.board;
          finalClaim = patched.result;
        }
        deps.onEvent?.('swarm_blackboard_updated', { threadId, revision: finalBoard.revision });
        sendJson(res, { ok: true, blackboard: finalBoard, claim: finalClaim, ...(claimedResult.lease ? { lease: claimedResult.lease } : {}) }, 201, req);
        return true;
      }

      const claimActionMatch = matchRoute('/api/swarm-blackboard/claims/:claimId/:action', path);
      if (claimActionMatch && ['renew', 'release', 'complete'].includes(claimActionMatch.action)) {
        const actor = resolveIdentity(typeof body.actorAgentId === 'string' ? body.actorAgentId : undefined);
        if (!actor) return true;
        // Before marking a claim completed, require authoritative server-side proof that the linked
        // Desktop task has ALREADY completed with concrete execution output (never promote in_progress!).
        if (claimActionMatch.action === 'complete') {
          const snapshot = swarmBlackboardStore.get(workspaceId, threadId);
          const targetClaim = snapshot?.claims.find((c) => c.claimId === claimActionMatch.claimId);
          if (targetClaim) {
            if (!targetClaim.linkedTaskId) {
              sendJson(res, { ok: false, code: 'CLAIM_EXECUTION_LINK_REQUIRED', error: 'Claim has no linked Desktop task record and cannot be completed.' }, 409, req);
              return true;
            }
            if (body.executionStatus === 'failed') {
              sendJson(res, { ok: false, code: 'CLAIM_EXECUTION_INCOMPLETE', error: 'Failed execution cannot complete a blackboard claim.' }, 409, req);
              return true;
            }
            if (!deps.verifyBlackboardTaskCompleted) {
              sendJson(res, { ok: false, code: 'CLAIM_EXECUTION_INCOMPLETE', error: 'Server-side execution completion verifier is required before completing a blackboard claim.' }, 409, req);
              return true;
            }
            const verified = await deps.verifyBlackboardTaskCompleted({
              taskId: targetClaim.linkedTaskId,
              linkedRunId: targetClaim.linkedRunId ?? null,
            });
            if (!verified.ok) {
              sendJson(res, { ok: false, code: verified.code, error: verified.error }, verified.status, req);
              return true;
            }
          }
        }
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = transitionClaimOnRecord(cur, {
            claimId: claimActionMatch.claimId,
            action: claimActionMatch.action as 'renew' | 'release' | 'complete',
            actorAgentId: actor.agentId,
            actorIdentity: actor.actorIdentity,
            expectedClaimRevision: Number(body.expectedClaimRevision),
            expectedFencingToken: body.expectedFencingToken !== undefined ? Number(body.expectedFencingToken) : undefined,
            allowManagerOverride: actor.isManager,
            ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
            completionSummary: typeof body.completionSummary === 'string' ? body.completionSummary : undefined,
            nowMs,
          });
          return { board: out.board, result: out.claim };
        });
        if (claimActionMatch.action === 'release' && result.linkedTaskId && deps.transitionBlackboardTask) {
          const tr = await deps.transitionBlackboardTask({
            taskId: result.linkedTaskId,
            action: 'release',
            summary: result.completionSummary,
          });
          if (!tr.ok) {
            sendJson(res, { ok: false, code: tr.code, error: tr.error }, tr.status, req);
            return true;
          }
        }
        sendJson(res, { ok: true, blackboard: board, claim: result }, 200, req);
        return true;
      }

      if (path === '/api/swarm-blackboard/leases') {
        const actor = resolveIdentity(typeof body.agentId === 'string' ? body.agentId : undefined);
        if (!actor) return true;
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = acquireFileLeaseOnRecord(cur, {
            agentId: actor.agentId,
            holderActorId: actor.actorIdentity,
            claimId: typeof body.claimId === 'string' ? body.claimId : null,
            paths: Array.isArray(body.paths) ? body.paths.map(String) : [],
            ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
            nowMs,
          });
          return { board: out.board, result: out.lease };
        });
        sendJson(res, { ok: true, blackboard: board, lease: result }, 201, req);
        return true;
      }

      const leaseActionMatch = matchRoute('/api/swarm-blackboard/leases/:leaseId/:action', path);
      if (leaseActionMatch && ['renew', 'release', 'fence-check'].includes(leaseActionMatch.action)) {
        const actor = resolveIdentity(typeof body.actorAgentId === 'string' ? body.actorAgentId : undefined);
        if (!actor) return true;
        if (leaseActionMatch.action === 'fence-check') {
          const cur = swarmBlackboardStore.get(workspaceId, threadId);
          if (!cur) {
            sendJson(res, { ok: false, code: 'BLACKBOARD_NOT_FOUND', error: 'Blackboard not found.' }, 404, req);
            return true;
          }
          const verified = assertFileLeaseFencingOnRecord(cur, {
            leaseId: leaseActionMatch.leaseId,
            actorAgentId: actor.agentId,
            actorIdentity: actor.actorIdentity,
            expectedFencingToken: Number(body.expectedFencingToken),
            path: String(body.path ?? ''),
          });
          sendJson(res, { ok: true, fenced: true, lease: verified }, 200, req);
          return true;
        }
        if (leaseActionMatch.action === 'renew') {
          const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
            const out = renewFileLeaseOnRecord(cur, {
              leaseId: leaseActionMatch.leaseId,
              actorAgentId: actor.agentId,
              actorIdentity: actor.actorIdentity,
              expectedFencingToken: Number(body.expectedFencingToken),
              ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
              nowMs,
            });
            return { board: out.board, result: out.lease };
          });
          sendJson(res, { ok: true, blackboard: board, lease: result }, 200, req);
          return true;
        }
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = releaseFileLeaseOnRecord(cur, {
            leaseId: leaseActionMatch.leaseId,
            actorAgentId: actor.agentId,
            actorIdentity: actor.actorIdentity,
            expectedFencingToken: body.expectedFencingToken !== undefined ? Number(body.expectedFencingToken) : undefined,
            allowManagerOverride: actor.isManager,
            nowMs,
          });
          return { board: out.board, result: out.lease };
        });
        sendJson(res, { ok: true, blackboard: board, lease: result }, 200, req);
        return true;
      }

      if (path === '/api/swarm-blackboard/findings') {
        const actor = resolveIdentity(typeof body.verifierAgentId === 'string' ? body.verifierAgentId : undefined);
        if (!actor) return true;
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = recordVerifiedFindingOnRecord(cur, {
            claimId: String(body.claimId ?? ''),
            verifierAgentId: actor.agentId,
            verifierActorId: actor.actorIdentity,
            verdict: String(body.verdict ?? '') as SwarmFindingVerdict,
            summary: String(body.summary ?? ''),
            evidenceRefs: Array.isArray(body.evidenceRefs) ? body.evidenceRefs.map(String) : undefined,
            repoRevision: typeof body.repoRevision === 'string' ? body.repoRevision : undefined,
            nowMs,
          });
          return { board: out.board, result: out.finding };
        });
        sendJson(res, { ok: true, blackboard: board, finding: result }, 201, req);
        return true;
      }

      if (path === '/api/swarm-blackboard/dead-ends') {
        const actor = resolveIdentity(typeof body.agentId === 'string' ? body.agentId : undefined);
        if (!actor) return true;
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = recordDeadEndOnRecord(cur, {
            unitId: String(body.unitId ?? ''),
            agentId: actor.agentId,
            strategy: String(body.strategy ?? ''),
            failingCommand: String(body.failingCommand ?? ''),
            errorSummary: String(body.errorSummary ?? ''),
            repoRevision: String(body.repoRevision ?? cur.repoRevision),
            contextDigest: typeof body.contextDigest === 'string' ? body.contextDigest : undefined,
            nowMs,
          });
          return { board: out.board, result: out.deadEnd };
        });
        sendJson(
          res,
          {
            ok: true,
            blackboard: board,
            deadEnd: result,
            deadEndEvaluation: evaluateDeadEndsForRevision(board.deadEnds, board.repoRevision),
          },
          201,
          req,
        );
        return true;
      }

      sendJson(res, { ok: false, error: 'Unknown swarm blackboard route.' }, 404, req);
      return true;
    } catch (err) {
      if (err instanceof SwarmBlackboardError) {
        sendJson(res, { ok: false, code: err.code, error: err.message, ...(err.details ? { details: err.details } : {}) }, err.status, req);
        return true;
      }
      sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Swarm blackboard error.' }, 500, req);
      return true;
    }
  }

  return false;
}
