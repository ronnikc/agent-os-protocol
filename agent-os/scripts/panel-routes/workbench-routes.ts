// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Sprint 37.1.0 (PRs 2 & 3 of 3):
 * - Worktree Threads, Read-Only Review, Exact Hunk Selection, Receipt-Bound PRs
 * - Shared Execution Policy Grants (`/api/workbench/execution-grants`)
 * - Unified Local MCP & CLI Gateway (`/api/mcp-gateway/*`)
 * - Scoped Loopback PTY Sessions (`/api/pty/sessions`)
 * - Revocable Per-Thread Companion Grants (`/api/workbench/threads/:id/companion-*`)
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CompanionThreadGrantStore,
  ExecutionPolicyError,
  ExecutionPolicyStore,
  ThreadWorkbenchManager,
  type CompanionThreadScope,
  type DecisionReceipt,
  type ExecutionAction,
  type ExecutionSurface,
  type WorkbenchPermissionMode,
} from '@agent-os-protocol/protocol-core';
import {
  McpGatewayError,
  applyMcpGatewaySync,
  listMcpGatewayBackups,
  listMcpGatewayClients,
  previewMcpGatewaySync,
  restoreMcpGatewayBackup,
  type McpGatewayClientId,
  type McpGatewayLocationOptions,
  type McpGatewayServerSpec,
} from '@agent-os/adapters';
import { createTaskWorktree } from '../../../packages/relay/src/worktree-manager.js';
import {
  WorkbenchPublicationCoordinator,
  WorkbenchPublishError,
  inspectWorktreeForSelection,
  type WorkbenchPrProvider,
} from '../../../packages/relay/src/workbench-publisher.js';
import { ScopedPtyManager } from '../../../packages/relay/src/scoped-pty-manager.js';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface WorkbenchRouteDeps {
  manager: ThreadWorkbenchManager;
  publisher: WorkbenchPublicationCoordinator;
  policyStore?: ExecutionPolicyStore;
  companionGrants?: CompanionThreadGrantStore;
  ptyManager?: ScopedPtyManager;
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  /** Stdio MCP server the gateway registers in each client (absolute command + args). */
  getMcpGatewayServer?: () => McpGatewayServerSpec;
  /** Panel state directory for gateway backups (never inside the workspace). */
  mcpGatewayStateDir?: string;
  mcpGatewayLocations?: McpGatewayLocationOptions;
  prProvider?: WorkbenchPrProvider;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  /**
   * Human-operator factor (Sprint 37.4.0 fix wave): issuing an execution grant (PTY write, CLI config
   * apply, companion steer) raises permissions, so it needs the paired operator session; absent →
   * fails closed (403). Revoking a grant stays open (narrowing).
   */
  operator?: OperatorRequestCheck;
}

const VALID_MODES = new Set<WorkbenchPermissionMode>([
  'supervised',
  'auto-accept-edits',
  'policy-auto',
  'full-access',
]);

/** Targets and the actions each one may be granted. `*` is never issued over HTTP. */
const GRANTABLE_ACTIONS: Record<string, ReadonlySet<ExecutionAction>> = {
  pty: new Set<ExecutionAction>(['pty:attach', 'pty:write']),
  'mcp-gateway': new Set<ExecutionAction>(['cli-config:preview', 'cli-config:apply', 'cli-config:restore']),
  companion: new Set<ExecutionAction>(['companion:view', 'companion:steer']),
};

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

/**
 * Local execution is pinned to the Panel's active workspace. A request may restate it
 * (`workspaceDir`), but naming any other directory is refused rather than honoured.
 */
function pinnedWorkspace(requested: unknown, active: string): string {
  if (typeof requested === 'string' && requested.trim() && !samePath(requested.trim(), active)) {
    throw new ExecutionPolicyError(403, 'SCOPE_MISMATCH', 'Requests are limited to the Panel\'s active workspace.');
  }
  return active;
}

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
  if (err instanceof WorkbenchPublishError || err instanceof ExecutionPolicyError || err instanceof McpGatewayError) {
    ctx.sendJson(ctx.res, { ok: false, code: err.code, error: err.message }, err.status, ctx.req);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const status = msg.includes('THREAD_NOT_FOUND') ? 404
    : msg.includes('CONFLICT') ? 409
    : msg.includes('GOVERNANCE_RECEIPT') || msg.includes('FORBIDDEN') || msg.includes('DENIED') ? 403
    : 400;
  ctx.sendJson(ctx.res, { ok: false, error: msg }, status, ctx.req);
}

export async function handleWorkbenchRoutes(
  ctx: PanelRouteContext,
  deps: WorkbenchRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  const isWorkbenchRoute = path.startsWith('/api/workbench/') && path !== '/api/workbench/capabilities';
  const isGatewayRoute = path.startsWith('/api/mcp-gateway/');
  const isPtyRoute = path.startsWith('/api/pty/');
  if (!isWorkbenchRoute && !isGatewayRoute && !isPtyRoute) {
    return false;
  }

  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';

  // Reads here expose diffs, session ids and grant ids, so they get the same loopback Host /
  // Origin check as mutations (blocks DNS-rebinding pages from reading them).
  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { error: 'Cross-origin requests are blocked on the local Panel.' }, 403, req);
    return true;
  }

  // ── Shared Execution Policy Grants ──
  if (path === '/api/workbench/execution-grants' && method === 'GET') {
    sendJson(res, { ok: true, data: deps.policyStore?.listGrants() ?? [] }, 200, req);
    return true;
  }

  if (path === '/api/workbench/execution-grants' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (!deps.policyStore) {
      sendJson(res, { ok: false, error: 'ExecutionPolicyStore unavailable.' }, 503, req);
      return true;
    }
    if (refuseWithoutOperator(ctx, deps.operator, 'Issuing an execution grant')) return true;
    try {
      const body = await parseBody(req);
      const target = String(body.target ?? '').trim();
      const allowed = GRANTABLE_ACTIONS[target];
      if (!allowed) {
        sendJson(res, { ok: false, code: 'ACTION_DENIED', error: `target must be one of: ${Object.keys(GRANTABLE_ACTIONS).join(', ')}.` }, 400, req);
        return true;
      }
      const actions = Array.isArray(body.actions) ? body.actions.map(String) : [];
      const invalid = actions.filter((a) => !allowed.has(a as ExecutionAction));
      if (actions.length === 0 || invalid.length > 0) {
        sendJson(res, { ok: false, code: 'ACTION_DENIED', error: `Invalid actions for target "${target}": ${invalid.join(', ') || '(none given)'}.` }, 400, req);
        return true;
      }
      const grant = deps.policyStore.issueGrant({
        principal: String(body.principal ?? 'local-operator').slice(0, 200),
        // The surface is the server's own, never a value the client asserts.
        surface,
        workspaceDir: pinnedWorkspace(body.workspaceDir, deps.getActiveWorkspaceDir()),
        threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
        target,
        actions: actions as ExecutionAction[],
        ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
      });
      sendJson(res, { ok: true, grant }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const execGrantRevokeMatch = matchRoute('/api/workbench/execution-grants/:grantId', path);
  if (execGrantRevokeMatch && method === 'DELETE') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const revoked = deps.policyStore?.revokeGrant(execGrantRevokeMatch.grantId) ?? false;
    sendJson(res, { ok: revoked, grantId: execGrantRevokeMatch.grantId }, revoked ? 200 : 404, req);
    return true;
  }

  // ── Unified Local MCP & CLI Gateway ──
  const gatewayServer = (): McpGatewayServerSpec => {
    const spec = deps.getMcpGatewayServer?.();
    if (!spec) throw new McpGatewayError(503, 'INVALID_SERVER', 'MCP gateway server command is not configured on this Panel.');
    return spec;
  };
  const gatewayStateDir = (): string => {
    if (!deps.mcpGatewayStateDir) throw new McpGatewayError(503, 'INVALID_SERVER', 'MCP gateway state directory is not configured.');
    return deps.mcpGatewayStateDir;
  };

  if (path === '/api/mcp-gateway/clients' && method === 'GET') {
    try {
      const ws = pinnedWorkspace(url.searchParams.get('workspaceDir'), deps.getActiveWorkspaceDir());
      sendJson(res, { ok: true, workspaceDir: ws, data: listMcpGatewayClients(ws, deps.mcpGatewayLocations) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  if (path === '/api/mcp-gateway/backups' && method === 'GET') {
    try {
      const ws = deps.getActiveWorkspaceDir();
      sendJson(res, { ok: true, data: listMcpGatewayBackups(gatewayStateDir(), ws) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  if (path === '/api/mcp-gateway/sync' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const workspaceDir = pinnedWorkspace(body.workspaceDir, deps.getActiveWorkspaceDir());
      const clientIds = Array.isArray(body.clientIds) ? (body.clientIds.map(String) as McpGatewayClientId[]) : [];
      const dryRun = body.dryRun !== false;
      const extraEnv = body.extraEnv && typeof body.extraEnv === 'object' && !Array.isArray(body.extraEnv)
        ? (body.extraEnv as Record<string, string>)
        : undefined;
      const server = gatewayServer();

      if (dryRun) {
        const preview = previewMcpGatewaySync({ workspaceDir, clientIds, extraEnv, server, locations: deps.mcpGatewayLocations });
        sendJson(res, preview, 200, req);
        return true;
      }

      if (!deps.policyStore) {
        sendJson(res, { ok: false, error: 'ExecutionPolicyStore unavailable.' }, 503, req);
        return true;
      }
      const previewDigest = String(body.previewDigest ?? '').trim();
      const grantId = typeof body.grantId === 'string' ? body.grantId.trim() : undefined;
      if (!previewDigest) {
        sendJson(res, { ok: false, error: 'Missing required field: previewDigest for apply.' }, 400, req);
        return true;
      }
      const applied = applyMcpGatewaySync({
        workspaceDir,
        clientIds,
        previewDigest,
        extraEnv,
        server,
        stateDir: gatewayStateDir(),
        locations: deps.mcpGatewayLocations,
        policyStore: deps.policyStore,
        grantId,
        surface,
      });
      deps.onEvent?.('mcp_gateway_synced', { clients: applied.appliedClients, previewDigest: applied.previewDigest, backupId: applied.backupId });
      sendJson(res, applied, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  if (path === '/api/mcp-gateway/restore' && method === 'POST') {
    if (!deps.policyStore) {
      sendJson(res, { ok: false, error: 'ExecutionPolicyStore unavailable.' }, 503, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const workspaceDir = pinnedWorkspace(body.workspaceDir, deps.getActiveWorkspaceDir());
      const backupId = String(body.backupId ?? '').trim();
      const clientId = typeof body.clientId === 'string' && body.clientId.trim()
        ? (body.clientId.trim() as McpGatewayClientId)
        : undefined;
      const grantId = typeof body.grantId === 'string' ? body.grantId.trim() : undefined;
      const restored = restoreMcpGatewayBackup({
        workspaceDir,
        backupId,
        clientId,
        force: body.force === true,
        stateDir: gatewayStateDir(),
        locations: deps.mcpGatewayLocations,
        policyStore: deps.policyStore,
        grantId,
        surface,
      });
      deps.onEvent?.('mcp_gateway_restored', { backupId, clients: restored.restored.map((r) => r.clientId) });
      sendJson(res, restored, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // ── Scoped Loopback PTY Sessions ──
  if (path === '/api/pty/sessions' && method === 'GET') {
    sendJson(res, { ok: true, data: deps.ptyManager?.listSessions() ?? [] }, 200, req);
    return true;
  }

  if (path === '/api/pty/sessions' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (!deps.ptyManager) {
      sendJson(res, { ok: false, error: 'ScopedPtyManager unavailable.' }, 503, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const threadId = String(body.threadId ?? 'active-workspace').trim();
      const workspaceDir = pinnedWorkspace(body.workspaceDir, deps.getActiveWorkspaceDir());
      const grantId = typeof body.grantId === 'string' ? body.grantId.trim() : undefined;
      const worktreePath = resolveThreadWorktreePath(threadId, deps.manager, () => workspaceDir);
      const session = deps.ptyManager.createSession({
        threadId,
        workspaceDir,
        worktreePath,
        grantId,
        surface,
      });
      sendJson(res, { ok: true, session }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const ptyDeleteMatch = matchRoute('/api/pty/sessions/:sessionId', path);
  if (ptyDeleteMatch && method === 'DELETE') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const killed = deps.ptyManager?.killSession(ptyDeleteMatch.sessionId) ?? false;
    sendJson(res, { ok: killed, sessionId: ptyDeleteMatch.sessionId }, killed ? 200 : 404, req);
    return true;
  }

  // ── Revocable Per-Thread Companion Grants ──
  const cgListMatch = matchRoute('/api/workbench/threads/:id/companion-grants', path);
  if (cgListMatch && method === 'GET') {
    sendJson(res, { ok: true, data: deps.companionGrants?.listGrantsForThread(cgListMatch.id) ?? [] }, 200, req);
    return true;
  }

  if (cgListMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (!deps.companionGrants) {
      sendJson(res, { ok: false, error: 'CompanionThreadGrantStore unavailable.' }, 503, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const pairedPrincipal = String(body.pairedPrincipal ?? '').trim();
      const scopes = Array.isArray(body.scopes) ? (body.scopes.map(String) as CompanionThreadScope[]) : [];
      // Must name a live execution grant for target "companion" on this thread; the store
      // rechecks it on create and on every companion request.
      const localAuthorizationGrantId = String(body.localAuthorizationGrantId ?? '').trim();
      if (!localAuthorizationGrantId) {
        sendJson(res, { ok: false, code: 'COMPANION_SCOPE_DENIED', error: 'localAuthorizationGrantId is required.' }, 400, req);
        return true;
      }
      const grant = deps.companionGrants.createGrant({
        threadId: cgListMatch.id,
        pairedPrincipal,
        scopes,
        localAuthorizationGrantId,
        ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
      });
      sendJson(res, { ok: true, grant }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const cgDeleteMatch = matchRoute('/api/workbench/threads/:id/companion-grants/:grantId', path);
  if (cgDeleteMatch && method === 'DELETE') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const revoked = deps.companionGrants?.revokeGrant(cgDeleteMatch.id, cgDeleteMatch.grantId) ?? false;
    sendJson(res, { ok: revoked, grantId: cgDeleteMatch.grantId }, revoked ? 200 : 404, req);
    return true;
  }

  const cgSteerMatch = matchRoute('/api/workbench/threads/:id/companion-steer', path);
  if (cgSteerMatch && method === 'POST') {
    if (!deps.companionGrants) {
      sendJson(res, { ok: false, error: 'CompanionThreadGrantStore unavailable.' }, 503, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const grantId = String(body.grantId ?? '').trim();
      const pairedPrincipal = typeof body.pairedPrincipal === 'string' ? body.pairedPrincipal.trim() : undefined;
      const requestedAction = typeof body.requestedAction === 'string' ? body.requestedAction.trim() : undefined;
      const check = deps.companionGrants.verifyScope({
        threadId: cgSteerMatch.id,
        grantId,
        pairedPrincipal,
        scope: 'request_pause_steer',
        requestedAction,
      });
      if (!check.allowed) {
        sendJson(res, { ok: false, code: check.code, error: check.reason }, 403, req);
        return true;
      }
      deps.onEvent?.('companion_steer_requested', {
        threadId: cgSteerMatch.id,
        grantId,
        directive: String(body.directive ?? 'pause').slice(0, 200),
      });
      sendJson(res, { ok: true, acceptedAsRequest: true, allowRemoteExecution: false, threadId: cgSteerMatch.id }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // ── Worktree Threads & Exact-Tree PR Publication ──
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
