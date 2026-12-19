// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Sprint 37.1.0 PR 2 of 3 —
 * Worktree Threads, Read-Only Review, Exact Hunk Selection, Receipt-Bound
 * Publication & Recoverable PR Checkpoints.
 *
 *   GET  /api/workbench/threads
 *   POST /api/workbench/threads
 *   POST /api/workbench/threads/:id/handoff
 *   POST /api/workbench/threads/:id/compare
 *   GET  /api/workbench/threads/:id/review
 *   POST /api/workbench/threads/:id/selection
 *   POST /api/workbench/threads/:id/pr-preview
 *   POST /api/workbench/threads/:id/pr
 *   GET  /api/workbench/threads/:id/operations/:operationId
 */

import { existsSync } from 'node:fs';
import {
  ThreadWorkbenchManager,
  type DecisionReceipt,
  type WorkbenchPermissionMode,
} from '@agent-os-protocol/protocol-core';
import { createTaskWorktree } from '../../../packages/relay/src/worktree-manager.js';
import {
  WorkbenchPublicationCoordinator,
  WorkbenchPublishError,
  inspectWorktreeForSelection,
  type WorkbenchPrProvider,
} from '../../../packages/relay/src/workbench-publisher.js';
import type { PanelRouteContext } from './types.js';

export interface WorkbenchRouteDeps {
  manager: ThreadWorkbenchManager;
  publisher: WorkbenchPublicationCoordinator;
  getActiveWorkspaceDir: () => string;
  prProvider?: WorkbenchPrProvider;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

const VALID_MODES = new Set<WorkbenchPermissionMode>([
  'supervised',
  'auto-accept-edits',
  'policy-auto',
  'full-access',
]);

function resolveThreadWorktreePath(
  threadId: string,
  manager: ThreadWorkbenchManager,
  getActiveWorkspaceDir: () => string,
): string {
  if (threadId === 'active-workspace') {
    return getActiveWorkspaceDir();
  }
  const thread = manager.getThread(threadId);
  if (thread && existsSync(thread.worktreePath)) {
    return thread.worktreePath;
  }
  if (thread && existsSync(thread.projectDir)) {
    return thread.projectDir;
  }
  return getActiveWorkspaceDir();
}

function sendRouteError(ctx: PanelRouteContext, err: unknown): void {
  if (err instanceof WorkbenchPublishError) {
    ctx.sendJson(ctx.res, { ok: false, code: err.code, error: err.message }, err.status, ctx.req);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const status = msg.includes('THREAD_NOT_FOUND') ? 404
    : msg.includes('CONFLICT') ? 409
    : msg.includes('GOVERNANCE_RECEIPT') ? 403
    : 400;
  ctx.sendJson(ctx.res, { ok: false, error: msg }, status, ctx.req);
}

export async function handleWorkbenchRoutes(
  ctx: PanelRouteContext,
  deps: WorkbenchRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  if (!path.startsWith('/api/workbench/') || path === '/api/workbench/capabilities') {
    return false;
  }

  // GET /api/workbench/threads
  if (path === '/api/workbench/threads' && method === 'GET') {
    const page = Math.max(1, Number(url.searchParams.get('page') ?? 1) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(url.searchParams.get('page_size') ?? 50) || 50));
    const all = deps.manager.listThreads();
    const start = (page - 1) * pageSize;
    sendJson(
      res,
      {
        ok: true,
        data: all.slice(start, start + pageSize),
        total: all.length,
        page,
        page_size: pageSize,
      },
      200,
      req,
    );
    return true;
  }

  // POST /api/workbench/threads
  if (path === '/api/workbench/threads' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const title = String(body.title ?? '').trim();
      const projectDir = String(body.projectDir ?? deps.getActiveWorkspaceDir()).trim();
      const provider = String(body.provider ?? '').trim();
      const model = String(body.model ?? '').trim();
      const modeRaw = String(body.permissionMode ?? 'supervised') as WorkbenchPermissionMode;
      if (!title || !projectDir || !provider || !model) {
        sendJson(res, { ok: false, error: 'Missing required fields: title, projectDir, provider, model.' }, 400, req);
        return true;
      }
      const permissionMode: WorkbenchPermissionMode = VALID_MODES.has(modeRaw) ? modeRaw : 'supervised';
      const thread = deps.manager.createThread({ title, projectDir, provider, model, permissionMode });
      if (body.createWorktree === true) {
        try {
          const wt = await createTaskWorktree(projectDir, thread.threadId, 'workbench');
          thread.branch = wt.branch;
          thread.worktreePath = wt.worktreePath;
        } catch (wtErr) {
          sendJson(
            res,
            { ok: false, error: `Thread worktree creation failed: ${wtErr instanceof Error ? wtErr.message : String(wtErr)}` },
            400,
            req,
          );
          return true;
        }
      }
      deps.onEvent?.('workbench_thread_created', { threadId: thread.threadId });
      sendJson(res, { ok: true, thread }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/threads/:id/handoff
  const handoffMatch = matchRoute('/api/workbench/threads/:id/handoff', path);
  if (handoffMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const toProvider = String(body.toProvider ?? '').trim();
      const toModel = String(body.toModel ?? '').trim();
      if (!toProvider || !toModel) {
        sendJson(res, { ok: false, error: 'Missing required fields: toProvider, toModel.' }, 400, req);
        return true;
      }
      const thread = deps.manager.switchThreadModel(handoffMatch.id, { provider: toProvider, model: toModel });
      sendJson(res, { ok: true, thread }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/threads/:id/compare
  const compareMatch = matchRoute('/api/workbench/threads/:id/compare', path);
  if (compareMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const variants = Array.isArray(body.variants)
        ? body.variants.map((v) => {
            const rec = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
            return { provider: String(rec.provider ?? '').trim(), model: String(rec.model ?? '').trim() };
          })
        : [];
      const prompt = String(body.prompt ?? '').trim();
      const projectDir = String(body.projectDir ?? deps.getActiveWorkspaceDir()).trim();
      const resCompare = deps.manager.spawnParallelModelCompare({ prompt, projectDir, variants });
      sendJson(res, { ok: true, ...resCompare }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // GET /api/workbench/threads/:id/review
  const reviewMatch = matchRoute('/api/workbench/threads/:id/review', path);
  if (reviewMatch && method === 'GET') {
    try {
      const worktreePath = resolveThreadWorktreePath(reviewMatch.id, deps.manager, deps.getActiveWorkspaceDir);
      const baseRef = url.searchParams.get('baseRef') ?? undefined;
      const review = await inspectWorktreeForSelection({ worktreePath, baseRef });
      sendJson(res, { ok: true, threadId: reviewMatch.id, ...review }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/threads/:id/selection
  const selectionMatch = matchRoute('/api/workbench/threads/:id/selection', path);
  if (selectionMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const expectedHead = String(body.expectedHead ?? '').trim();
      const action = body.action === 'discard' ? 'discard' : 'stage-for-pr';
      const hunkIds = Array.isArray(body.hunkIds) ? body.hunkIds.map(String) : [];
      const untrackedPaths = Array.isArray(body.untrackedPaths) ? body.untrackedPaths.map(String) : [];
      const confirmDestructiveDiscard = body.confirmDestructiveDiscard === true;
      if (!expectedHead) {
        sendJson(res, { ok: false, error: 'Missing required field: expectedHead.' }, 400, req);
        return true;
      }
      const worktreePath = resolveThreadWorktreePath(selectionMatch.id, deps.manager, deps.getActiveWorkspaceDir);
      const result = await deps.publisher.createSelectionPlan({
        threadId: selectionMatch.id,
        worktreePath,
        expectedHead,
        hunkIds,
        untrackedPaths,
        action,
        confirmDestructiveDiscard,
      });
      sendJson(res, result, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/threads/:id/pr-preview
  const previewMatch = matchRoute('/api/workbench/threads/:id/pr-preview', path);
  if (previewMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const planId = String(body.planId ?? '').trim();
      const destination = String(body.destination ?? '').trim();
      const baseBranch = String(body.baseBranch ?? 'main').trim();
      const commitMessage = String(body.commitMessage ?? '').trim();
      const prTitle = typeof body.prTitle === 'string' ? body.prTitle.trim() : undefined;
      if (!planId || !destination || !commitMessage) {
        sendJson(res, { ok: false, error: 'Missing required fields: planId, destination, commitMessage.' }, 400, req);
        return true;
      }
      const preview = await deps.publisher.previewPrPublication({
        threadId: previewMatch.id,
        planId,
        destination,
        baseBranch,
        commitMessage,
        prTitle,
      });
      sendJson(res, preview, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/threads/:id/pr
  const prMatch = matchRoute('/api/workbench/threads/:id/pr', path);
  if (prMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const operationId = String(body.operationId ?? '').trim();
      const planId = String(body.planId ?? '').trim();
      const treeOid = String(body.treeOid ?? '').trim();
      const baseBranch = String(body.baseBranch ?? 'main').trim();
      const commitMessage = String(body.commitMessage ?? '').trim();
      const prTitle = typeof body.prTitle === 'string' ? body.prTitle.trim() : undefined;
      const destination = String(body.destination ?? '').trim();
      const decisionReceipt = (body.decisionReceipt && typeof body.decisionReceipt === 'object'
        ? body.decisionReceipt
        : undefined) as DecisionReceipt | undefined;

      if (!operationId || !planId || !treeOid || !commitMessage || !destination) {
        sendJson(
          res,
          { ok: false, error: 'Missing required fields: operationId, planId, treeOid, commitMessage, destination.' },
          400,
          req,
        );
        return true;
      }
      const op = await deps.publisher.publishSelectedTreeAsPr({
        operationId,
        threadId: prMatch.id,
        planId,
        treeOid,
        baseBranch,
        commitMessage,
        prTitle,
        destination,
        decisionReceipt,
        prProvider: deps.prProvider,
      });
      deps.onEvent?.('workbench_pr_published', { threadId: prMatch.id, operationId: op.operationId, stage: op.stage });
      sendJson(res, { ok: true, operation: op }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // GET /api/workbench/threads/:id/operations/:operationId
  const opMatch = matchRoute('/api/workbench/threads/:id/operations/:operationId', path);
  if (opMatch && method === 'GET') {
    const op = deps.publisher.getOperation(opMatch.id, opMatch.operationId);
    if (!op) {
      sendJson(res, { ok: false, error: `Operation "${opMatch.operationId}" not found for thread "${opMatch.id}".` }, 404, req);
      return true;
    }
    sendJson(res, { ok: true, operation: op }, 200, req);
    return true;
  }

  return false;
}
