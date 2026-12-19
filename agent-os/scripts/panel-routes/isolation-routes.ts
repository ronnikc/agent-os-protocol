// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Sprint 37.3.0 (`AO-37C` — `/api/isolation/*`, `/api/controllers/*`).
 *
 * All routes enforce the loopback Host/Origin guard (`isAllowedLocalMutation`),
 * are refused on hosted surfaces (`403 ISOLATION_HOSTED_DENIED`), and map invalid
 * payloads strictly to `400` rather than `500`.
 */

import type { ExecutionSurface } from '@agent-os-protocol/protocol-core';
import {
  SandboxCredentialError,
  buildZeroCredentialSandboxEnv,
  inspectEnvForCredentialLeaks,
  type CredentialIsolatingProxy,
} from '@agent-os/local-sandbox';
import {
  TargetControllerError,
  type ControllerInputSource,
  type NocaExecutionMode,
  type TargetBackendKind,
  type TargetControllerKind,
  type UnifiedTargetControllerManager,
} from '@agent-os/browser-tools';
import type { PanelRouteContext } from './types.js';

export const ISOLATION_HOSTED_DENIED_CODE = 'ISOLATION_HOSTED_DENIED' as const;

export interface IsolationRouteDeps {
  getSurface?: () => ExecutionSurface;
  getTrustedSignerKeys: () => string[];
  proxy: CredentialIsolatingProxy;
  controllers: UnifiedTargetControllerManager;
}

function sendIsolationError(ctx: PanelRouteContext, err: unknown): void {
  const { res, req, sendJson } = ctx;
  if (err instanceof TargetControllerError) {
    sendJson(res, { ok: false, code: err.code, error: err.message }, err.statusCode, req);
    return;
  }
  if (err instanceof SandboxCredentialError) {
    sendJson(res, { ok: false, code: err.code, error: err.message }, err.statusCode, req);
    return;
  }
  if (err instanceof TypeError || err instanceof RangeError || err instanceof URIError || err instanceof SyntaxError) {
    sendJson(res, { ok: false, code: 'CONTROLLER_INVALID_REQUEST', error: err.message }, 400, req);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  sendJson(res, { ok: false, code: 'ISOLATION_INTERNAL_ERROR', error: msg }, 500, req);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function parseInputSource(raw: unknown): ControllerInputSource {
  if (raw === 'keyboard' || raw === 'pointer' || raw === 'api') return raw;
  return 'api';
}

export async function handleIsolationRoutes(ctx: PanelRouteContext, deps: IsolationRouteDeps): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  if (!path.startsWith('/api/isolation/') && !path.startsWith('/api/controllers/')) {
    return false;
  }

  // Loopback Host / Origin guard on ALL /api/isolation/* and /api/controllers/* routes.
  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { ok: false, error: 'Cross-origin requests are blocked on the local Panel.' }, 403, req);
    return true;
  }

  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendJson(
      res,
      {
        ok: false,
        code: ISOLATION_HOSTED_DENIED_CODE,
        error: 'Local zero-credential isolation and target controllers are disabled on hosted surfaces.',
      },
      403,
      req,
    );
    return true;
  }

  try {
    // ----- Zero-credential proxy status & env leak check -----
    if (method === 'GET' && path === '/api/isolation/proxy/status') {
      sendJson(
        res,
        {
          ok: true,
          ...deps.proxy.getStatus(),
          trustedSignerConfigured: deps.getTrustedSignerKeys().length > 0,
        },
        200,
        req,
      );
      return true;
    }

    if (method === 'POST' && path === '/api/isolation/proxy/check-env') {
      const body = asRecord(await parseBody(req));
      let envToInspect: Record<string, string | undefined>;
      if (body.env && typeof body.env === 'object' && !Array.isArray(body.env)) {
        envToInspect = {};
        for (const [k, v] of Object.entries(body.env as Record<string, unknown>)) {
          if (typeof v === 'string') envToInspect[k] = v;
        }
      } else {
        envToInspect = buildZeroCredentialSandboxEnv(process.env, {
          proxyUrl: deps.proxy.listenUrl ?? 'http://127.0.0.1:0',
          sessionToken: 'ephemeral-check',
        });
      }
      const inspection = inspectEnvForCredentialLeaks(envToInspect);
      if (!inspection.clean) {
        deps.proxy.recordBlockedCredentialLeak(`env-check blocked keys: ${inspection.leakedKeys.join(', ')}`);
      }
      sendJson(
        res,
        {
          ok: inspection.clean,
          clean: inspection.clean,
          leakedKeys: inspection.leakedKeys,
          blockedCredentialLeaks: deps.proxy.getStatus().blockedCredentialLeaks,
        },
        inspection.clean ? 200 : 403,
        req,
      );
      return true;
    }

    // ----- Controller sessions -----
    if (method === 'GET' && path === '/api/controllers/sessions') {
      const page = Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1;
      const pageSize = Number.parseInt(url.searchParams.get('page_size') ?? '20', 10) || 20;
      sendJson(res, deps.controllers.listSessions({ page, pageSize }), 200, req);
      return true;
    }

    if (method === 'POST' && path === '/api/controllers/session/start') {
      const body = asRecord(await parseBody(req));
      const controllers = Array.isArray(body.controllers) ? (body.controllers as TargetControllerKind[]) : [];
      const mode = (body.mode ?? 'lite') as NocaExecutionMode;
      const appAllowlist = Array.isArray(body.appAllowlist) ? (body.appAllowlist as string[]) : [];
      const allowedOrigins = Array.isArray(body.allowedOrigins) ? (body.allowedOrigins as string[]) : [];
      const targetBackend = (body.targetBackend ?? 'local-os-sandbox') as TargetBackendKind;
      const started = deps.controllers.startSession({
        controllers,
        mode,
        appAllowlist,
        allowedOrigins,
        targetBackend,
        optInScreenshots: Boolean(body.optInScreenshots),
        ...(typeof body.auditRetentionMs === 'number' ? { auditRetentionMs: body.auditRetentionMs } : {}),
        ...(typeof body.operatorId === 'string' ? { operatorId: body.operatorId } : {}),
      });
      sendJson(res, { ok: true, ...started }, 201, req);
      return true;
    }

    const actionParams = matchRoute(path, '/api/controllers/session/:id/action');
    if (method === 'POST' && actionParams) {
      const body = asRecord(await parseBody(req));
      const result = await deps.controllers.dispatchAction(decodeURIComponent(actionParams.id), {
        controller: body.controller as TargetControllerKind,
        action: typeof body.action === 'string' ? body.action : '',
        grantId: typeof body.grantId === 'string' ? body.grantId : '',
        ...(typeof body.targetApp === 'string' ? { targetApp: body.targetApp } : {}),
        ...(typeof body.url === 'string' ? { url: body.url } : {}),
        ...(typeof body.selector === 'string' ? { selector: body.selector } : {}),
        ...(typeof body.text === 'string' ? { text: body.text } : {}),
        ...(typeof body.shortcut === 'string' ? { shortcut: body.shortcut } : {}),
        ...(typeof body.command === 'string' ? { command: body.command } : {}),
        ...(Array.isArray(body.args) ? { args: body.args.filter((a): a is string => typeof a === 'string') } : {}),
        ...(typeof body.humanConfirmed === 'boolean' ? { humanConfirmed: body.humanConfirmed } : {}),
        ...(body.decisionReceipt ? { decisionReceipt: body.decisionReceipt as Parameters<UnifiedTargetControllerManager['dispatchAction']>[1]['decisionReceipt'] } : {}),
      });
      sendJson(res, result, 200, req);
      return true;
    }

    const takeoverParams = matchRoute(path, '/api/controllers/session/:id/takeover');
    if (method === 'POST' && takeoverParams) {
      const body = asRecord(await parseBody(req));
      const result = deps.controllers.takeOver(decodeURIComponent(takeoverParams.id), {
        operatorId: typeof body.operatorId === 'string' ? body.operatorId : 'operator',
        inputSource: parseInputSource(body.inputSource),
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
      });
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    const handbackParams = matchRoute(path, '/api/controllers/session/:id/handback');
    if (method === 'POST' && handbackParams) {
      const body = asRecord(await parseBody(req));
      const session = deps.controllers.handBack(decodeURIComponent(handbackParams.id), {
        operatorId: typeof body.operatorId === 'string' ? body.operatorId : 'operator',
        freshGrantId: typeof body.freshGrantId === 'string' ? body.freshGrantId : '',
      });
      sendJson(res, { ok: true, session }, 200, req);
      return true;
    }

    const killParams = matchRoute(path, '/api/controllers/session/:id/kill');
    if (method === 'POST' && killParams) {
      const body = asRecord(await parseBody(req));
      const result = await deps.controllers.kill(decodeURIComponent(killParams.id), {
        operatorId: typeof body.operatorId === 'string' ? body.operatorId : 'operator',
        inputSource: parseInputSource(body.inputSource),
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
      });
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    const allowlistParams = matchRoute(path, '/api/controllers/session/:id/allowlist');
    if (method === 'POST' && allowlistParams) {
      const body = asRecord(await parseBody(req));
      const session = deps.controllers.updateAllowlist(decodeURIComponent(allowlistParams.id), {
        ...(Array.isArray(body.appAllowlist) ? { appAllowlist: body.appAllowlist as string[] } : {}),
        ...(Array.isArray(body.allowedOrigins) ? { allowedOrigins: body.allowedOrigins as string[] } : {}),
      });
      sendJson(res, { ok: true, session }, 200, req);
      return true;
    }

    const auditParams = matchRoute(path, '/api/controllers/session/:id/audit');
    if (auditParams && method === 'GET') {
      const page = Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1;
      const pageSize = Number.parseInt(url.searchParams.get('page_size') ?? '50', 10) || 50;
      sendJson(res, deps.controllers.getAuditReplay(decodeURIComponent(auditParams.id), { page, pageSize }), 200, req);
      return true;
    }
    if (auditParams && method === 'DELETE') {
      const result = deps.controllers.deleteAudit(decodeURIComponent(auditParams.id));
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    sendJson(res, { ok: false, code: 'ISOLATION_ROUTE_NOT_FOUND', error: `Unknown isolation route: ${method} ${path}` }, 404, req);
    return true;
  } catch (err) {
    sendIsolationError(ctx, err);
    return true;
  }
}
