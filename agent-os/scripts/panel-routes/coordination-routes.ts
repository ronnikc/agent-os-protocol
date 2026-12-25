// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Precision Coordination HTTP Routes — Goal Blackboards, File Leases, Maker-Checker Handoffs & Smart Dispatch.
 */

import {
  SwarmBlackboardError,
  SwarmBlackboardStore,
  acquireFileLeaseOnRecord,
  claimWorkUnitOnRecord,
  evaluateDeadEndsForRevision,
  recordDeadEndOnRecord,
  recordVerifiedFindingOnRecord,
  releaseFileLeaseOnRecord,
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
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export async function handleCoordinationRoutes(
  ctx: PanelRouteContext,
  deps: {
    coordinator: LobbyCoordinator;
    swarmBlackboardStore?: SwarmBlackboardStore;
    getActiveWorkspaceId?: () => string;
    operator?: OperatorRequestCheck;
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

  // Phase 45 Sprint 45.0.1 — Dual Coordination Mode (Boss-Led / Self-Organizing) & Shared Context Blackboard
  if (swarmBlackboardStore && path.startsWith('/api/swarm-blackboard')) {
    const workspaceId = deps.getActiveWorkspaceId?.() || 'desktop-local';
    const qThread = (url.searchParams.get('threadId') || 'general').trim() || 'general';
    try {
      if (path === '/api/swarm-blackboard' && method === 'GET') {
        const board = swarmBlackboardStore.getOrCreate({
          workspaceId,
          threadId: qThread,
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
      const body = await parseBody(req);
      const threadId = (typeof body.threadId === 'string' && body.threadId.trim()) || qThread;
      swarmBlackboardStore.getOrCreate({ workspaceId, threadId, actor: 'desktop-operator' });

      if (path === '/api/swarm-blackboard/mode') {
        if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Changing swarm coordination mode')) {
          return true;
        }
        const { board } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => ({
          board: setBlackboardModeOnRecord(cur, {
            mode: body.mode as SwarmCoordinationMode,
            expectedRevision: Number(body.expectedRevision ?? cur.revision),
            actor: typeof body.actor === 'string' ? body.actor : 'desktop-operator',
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
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = claimWorkUnitOnRecord(cur, {
            unitId: String(body.unitId ?? ''),
            title: String(body.title ?? ''),
            ownerAgentId: String(body.ownerAgentId ?? ''),
            ownerRole: typeof body.ownerRole === 'string' ? body.ownerRole : 'specialist',
            workerProfile: typeof body.workerProfile === 'string' ? body.workerProfile : 'desktop-worker',
            workspaceScope: String(body.workspaceScope ?? ''),
            branchName: String(body.branchName ?? ''),
            ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
            leasePaths: Array.isArray(body.leasePaths) ? body.leasePaths.map(String) : undefined,
            expectedBoardRevision: body.expectedBoardRevision !== undefined ? Number(body.expectedBoardRevision) : undefined,
            nowMs,
          });
          return { board: out.board, result: { claim: out.claim, lease: out.lease } };
        });
        deps.onEvent?.('swarm_blackboard_updated', { threadId, revision: board.revision });
        sendJson(res, { ok: true, blackboard: board, ...result }, 201, req);
        return true;
      }

      const claimActionMatch = matchRoute('/api/swarm-blackboard/claims/:claimId/:action', path);
      if (claimActionMatch && ['renew', 'release', 'complete'].includes(claimActionMatch.action)) {
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = transitionClaimOnRecord(cur, {
            claimId: claimActionMatch.claimId,
            action: claimActionMatch.action as 'renew' | 'release' | 'complete',
            actorAgentId: String(body.actorAgentId ?? 'desktop-operator'),
            expectedClaimRevision: Number(body.expectedClaimRevision),
            allowManagerOverride: body.allowManagerOverride === true,
            ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
            completionSummary: typeof body.completionSummary === 'string' ? body.completionSummary : undefined,
            nowMs,
          });
          return { board: out.board, result: out.claim };
        });
        sendJson(res, { ok: true, blackboard: board, claim: result }, 200, req);
        return true;
      }

      if (path === '/api/swarm-blackboard/leases') {
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = acquireFileLeaseOnRecord(cur, {
            agentId: String(body.agentId ?? ''),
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

      const leaseReleaseMatch = matchRoute('/api/swarm-blackboard/leases/:leaseId/release', path);
      if (leaseReleaseMatch) {
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = releaseFileLeaseOnRecord(cur, {
            leaseId: leaseReleaseMatch.leaseId,
            actorAgentId: String(body.actorAgentId ?? 'desktop-operator'),
            allowManagerOverride: body.allowManagerOverride === true,
            nowMs,
          });
          return { board: out.board, result: out.lease };
        });
        sendJson(res, { ok: true, blackboard: board, lease: result }, 200, req);
        return true;
      }

      if (path === '/api/swarm-blackboard/findings') {
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = recordVerifiedFindingOnRecord(cur, {
            claimId: String(body.claimId ?? ''),
            verifierAgentId: String(body.verifierAgentId ?? ''),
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
        const { board, result } = swarmBlackboardStore.mutate(workspaceId, threadId, (cur, nowMs) => {
          const out = recordDeadEndOnRecord(cur, {
            unitId: String(body.unitId ?? ''),
            agentId: String(body.agentId ?? ''),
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
