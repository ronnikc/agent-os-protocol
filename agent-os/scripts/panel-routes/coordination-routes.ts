// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Precision Coordination HTTP Routes — Goal Blackboards, File Leases, Maker-Checker Handoffs & Smart Dispatch.
 */

import {
  SmartDispatcher,
  type CandidateAgentProfile,
  type LobbyCoordinator,
} from '@agent-os/lobby-server';
import type { PanelRouteContext } from './types.js';

export async function handleCoordinationRoutes(
  ctx: PanelRouteContext,
  deps: { coordinator: LobbyCoordinator },
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  const { coordinator } = deps;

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

  return false;
}
