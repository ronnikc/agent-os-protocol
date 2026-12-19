// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Sprint 37.3.0 (`AO-37C` — `/api/isolation/*`, `/api/controllers/*`).
 *
 * - Every route enforces the loopback Host/Origin guard (`isAllowedLocalMutation`) and is
 *   refused on hosted surfaces (`403 ISOLATION_HOSTED_DENIED`).
 * - Bodies: malformed JSON → `400 ISOLATION_INVALID_JSON`, oversize → `413 ISOLATION_BODY_TOO_LARGE`;
 *   unknown fields / invalid values → `400 ISOLATION_INVALID_REQUEST` (never silently dropped or defaulted).
 * - Responses expose only the contract shapes: no grant ids (except from start / handback),
 *   confirmation ids (except in a Lite challenge), tokens or raw typed text.
 * - Human-only mutations (`/session/start`, `/confirm`, `/handback`, allowlist widening and
 *   `DELETE /audit`) need the operator factor from `./operator-auth.ts`: the paired operator session
 *   header (`X-Agent-OS-Operator-Session`) on a same-origin request, or a trusted-signer DecisionReceipt
 *   bound to a fresh single-use server nonce (`POST /api/controllers/operator/nonce`, rate limited).
 *   Take Over and Kill stay available without it; factor-less allowlist narrowing is rate limited.
 */

import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import { type DecisionReceipt, type ExecutionSurface } from '@agent-os-protocol/protocol-core';
import { inspectEnvForCredentialLeaks, type CredentialIsolatingProxy } from '@agent-os/local-sandbox';
import {
  CONTROLLER_INVALID_REQUEST_CODE,
  TargetControllerError,
  isPathInside,
  type ControllerAuditStep,
  type ControllerInputSource,
  type DispatchControllerActionInput,
  type PaginatedResult,
  type TargetSessionView,
  type UnifiedTargetControllerManager,
} from '@agent-os/browser-tools';
import type { PanelRouteContext } from './types.js';
import {
  CONTROLLER_OPERATOR_TOKEN_REQUIRED_CODE,
  OPERATOR_NONCE_RATE_LIMITED_CODE,
  OperatorAuthError,
  operatorNonceClientKey,
  operatorRequestDigest,
  type OperatorAuthBinding,
  type OperatorAuthority,
} from './operator-auth.js';

export const ISOLATION_HOSTED_DENIED_CODE = 'ISOLATION_HOSTED_DENIED' as const;
export const ISOLATION_LOOPBACK_REQUIRED_CODE = 'ISOLATION_LOOPBACK_REQUIRED' as const;
export const ISOLATION_INVALID_JSON_CODE = 'ISOLATION_INVALID_JSON' as const;
export const ISOLATION_BODY_TOO_LARGE_CODE = 'ISOLATION_BODY_TOO_LARGE' as const;
export const ISOLATION_INVALID_REQUEST_CODE = 'ISOLATION_INVALID_REQUEST' as const;
export const ISOLATION_ROUTE_NOT_FOUND_CODE = 'ISOLATION_ROUTE_NOT_FOUND' as const;
export const CONTROLLER_ALLOWLIST_RATE_LIMITED_CODE = 'CONTROLLER_ALLOWLIST_RATE_LIMITED' as const;
export { CONTROLLER_OPERATOR_TOKEN_REQUIRED_CODE, OPERATOR_NONCE_RATE_LIMITED_CODE };

export interface IsolationRouteDeps {
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  /**
   * Strictly in-memory per-Panel-boot human-presence factor (paired operator session header or a nonce-bound,
   * single-use trusted-signer DecisionReceipt). Required: without it every human-only mutation is refused.
   */
  operator?: OperatorAuthority;
  /** Trusted signer public keys allowed to authorize human-only mutations via a nonce-bound DecisionReceipt. */
  getTrustedSignerKeys?: () => string[];
  proxy: CredentialIsolatingProxy;
  controllers: UnifiedTargetControllerManager;
}

/**
 * Human-only mutations: /confirm, /handback, allowlist widening, DELETE /audit and /session/start.
 * Take Over and Kill only reduce agent privilege and stay available without the factor.
 */
function requireOperator(ctx: PanelRouteContext, deps: IsolationRouteDeps, binding: OperatorAuthBinding, decisionReceipt: unknown): void {
  if (!deps.operator) {
    throw new IsolationHttpError(403, CONTROLLER_OPERATOR_TOKEN_REQUIRED_CODE, 'No operator authority is configured; human-only controller mutations are refused.');
  }
  try {
    deps.operator.requireOperator(ctx.req, binding, decisionReceipt, deps.getTrustedSignerKeys?.() ?? []);
  } catch (err) {
    if (err instanceof OperatorAuthError) throw new IsolationHttpError(err.status, err.code, err.message);
    throw err;
  }
}

/** Factor-less allowlist narrowing: per-session token bucket (burst, then one update per interval). */
export const ALLOWLIST_NARROWING_BURST = 10;
export const ALLOWLIST_NARROWING_REFILL_MS = 5_000;
const narrowingBuckets = new WeakMap<object, Map<string, { tokens: number; atMs: number }>>();

/** Take one narrowing token for `sessionId`; returns 0 when allowed, else the wait in ms. */
function takeNarrowingToken(owner: object, sessionId: string, nowMs = Date.now()): number {
  let perOwner = narrowingBuckets.get(owner);
  if (!perOwner) {
    perOwner = new Map();
    narrowingBuckets.set(owner, perOwner);
  }
  const b = perOwner.get(sessionId) ?? { tokens: ALLOWLIST_NARROWING_BURST, atMs: nowMs };
  b.tokens = Math.min(ALLOWLIST_NARROWING_BURST, b.tokens + (nowMs - b.atMs) / ALLOWLIST_NARROWING_REFILL_MS);
  b.atMs = nowMs;
  perOwner.set(sessionId, b);
  if (perOwner.size > 1024) {
    for (const [k, v] of perOwner) if (v.tokens + (nowMs - v.atMs) / ALLOWLIST_NARROWING_REFILL_MS >= ALLOWLIST_NARROWING_BURST) perOwner.delete(k);
  }
  if (b.tokens < 1) return Math.ceil((1 - b.tokens) * ALLOWLIST_NARROWING_REFILL_MS);
  b.tokens -= 1;
  return 0;
}

/** True when every requested entry is already in the current list (a narrowing or no-op change). */
function isSubsetOf(requested: unknown, current: readonly string[], caseInsensitive: boolean): boolean {
  if (requested === undefined) return true;
  if (!Array.isArray(requested)) return false;
  const norm = (v: string) => (caseInsensitive ? v.trim().toLowerCase() : v.trim());
  const have = new Set(current.map(norm));
  return requested.every((v) => typeof v === 'string' && have.has(norm(v)));
}

class IsolationHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function bad(message: string): never {
  throw new IsolationHttpError(400, ISOLATION_INVALID_REQUEST_CODE, message);
}

function sendError(ctx: PanelRouteContext, err: unknown): void {
  const { res, req, sendJson } = ctx;
  if (err instanceof IsolationHttpError) {
    sendJson(res, { error: err.message, code: err.code, ...err.extra }, err.status, req);
    return;
  }
  if (err instanceof TargetControllerError) {
    const code = err.code === CONTROLLER_INVALID_REQUEST_CODE ? ISOLATION_INVALID_REQUEST_CODE : err.code;
    if (err.statusCode === 429 && typeof err.extra.retryAfterMs === 'number') {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.extra.retryAfterMs / 1000))));
    }
    sendJson(res, { error: err.message, code, ...err.extra }, err.statusCode, req);
    return;
  }
  // Never echo internal error text (it may contain paths); keep it in the server log.
  console.error('[isolation] internal error:', err instanceof Error ? err.message : String(err));
  sendJson(res, { error: 'Internal isolation error.', code: 'ISOLATION_INTERNAL_ERROR' }, 500, req);
}

async function readBody(ctx: PanelRouteContext, allowed: readonly string[]): Promise<Record<string, unknown>> {
  const body = (await ctx.parseBody(ctx.req)) as unknown;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    if (rec.__invalid_json === true) throw new IsolationHttpError(400, ISOLATION_INVALID_JSON_CODE, 'Request body is not valid JSON.');
    if (rec.__body_too_large === true) throw new IsolationHttpError(413, ISOLATION_BODY_TOO_LARGE_CODE, 'Request body is too large.');
    if (rec.__read_error === true) throw new IsolationHttpError(400, ISOLATION_INVALID_JSON_CODE, 'Request body could not be read.');
    const unknown = Object.keys(rec).filter((k) => !allowed.includes(k));
    if (unknown.length > 0) bad(`Unknown field(s): ${unknown.slice(0, 5).join(', ')}.`);
    return rec;
  }
  bad('Request body must be a JSON object.');
}

function parsePaging(url: URL): { page: number; pageSize: number } {
  const parseInt10 = (name: string, fallback: number, min: number, max: number): number => {
    const raw = url.searchParams.get(name);
    if (raw === null) return fallback;
    if (!/^\d{1,9}$/.test(raw)) bad(`${name} must be an integer.`);
    const n = Number(raw);
    if (n < min || n > max) bad(`${name} must be between ${min} and ${max}.`);
    return n;
  };
  return { page: parseInt10('page', 1, 1, 1_000_000), pageSize: parseInt10('page_size', 50, 1, 200) };
}

/** GET routes without parameters: any query string is an unknown field (400), never ignored. */
function rejectQuery(url: URL): void {
  const names = [...new Set([...url.searchParams.keys()])];
  if (names.length > 0) bad(`Unknown query parameter(s): ${names.map((n) => n.slice(0, 32)).join(', ')}.`);
}

function optionalInputSource(raw: unknown, required: boolean): ControllerInputSource | undefined {
  if (raw === undefined) {
    if (required) bad("inputSource is required ('keyboard' | 'pointer').");
    return undefined;
  }
  if (raw === 'keyboard' || raw === 'pointer') return raw;
  bad("inputSource must be 'keyboard' or 'pointer'.");
}

function optionalShortString(raw: unknown, field: string, max = 200): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length > max) bad(`${field} must be a string of at most ${max} characters.`);
  return raw;
}

function exactView(v: TargetSessionView): TargetSessionView {
  return {
    sessionId: v.sessionId,
    status: v.status,
    mode: v.mode,
    controllers: [...v.controllers],
    targetBackend: v.targetBackend,
    appAllowlist: [...v.appAllowlist],
    allowedOrigins: [...v.allowedOrigins],
    grantActive: v.grantActive,
    connected: v.connected,
    pausedOnDisconnect: v.pausedOnDisconnect,
    localSuspendedAt: v.localSuspendedAt,
    remoteAcknowledged: v.remoteAcknowledged,
    inFlightCount: v.inFlightCount,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  };
}

function exactAuditPage(p: PaginatedResult<ControllerAuditStep>): PaginatedResult<ControllerAuditStep> {
  return {
    data: p.data.map((s) => ({
      id: s.id,
      at: s.at,
      controller: s.controller,
      action: s.action,
      outcome: s.outcome,
      summary: s.summary,
      ...(s.inputSource ? { inputSource: s.inputSource } : {}),
      ...(s.receiptDigest ? { receiptDigest: s.receiptDigest } : {}),
      ...(s.screenshotRef ? { screenshotRef: s.screenshotRef } : {}),
    })),
    total: p.total,
    page: p.page,
    page_size: p.page_size,
  };
}

/** Resolve `terminalRoot` (default: active workspace) and require it to be inside the active workspace. */
function resolveTerminalRoot(raw: unknown, activeWorkspaceDir: string): string {
  let workspace: string;
  try {
    workspace = realpathSync.native(activeWorkspaceDir);
  } catch {
    throw new IsolationHttpError(409, 'ISOLATION_NO_ACTIVE_WORKSPACE', 'The active workspace directory is not available.');
  }
  if (raw === undefined) return workspace;
  if (typeof raw !== 'string' || !raw.trim()) bad('terminalRoot must be a non-empty path.');
  const candidate = isAbsolute(raw) ? raw : resolvePath(workspace, raw);
  let real: string;
  try {
    real = realpathSync.native(candidate);
  } catch {
    bad('terminalRoot does not exist.');
  }
  if (!statSync(real).isDirectory()) bad('terminalRoot must be a directory.');
  if (!isPathInside(workspace, real)) bad('terminalRoot must resolve inside the active workspace.');
  return real;
}

const START_FIELDS = [
  'controllers', 'mode', 'targetBackend', 'appAllowlist', 'allowedOrigins', 'terminalRoot', 'proxyScopes', 'optInScreenshots', 'auditRetentionMs', 'decisionReceipt',
] as const;
const ACTION_FIELDS = [
  'controller', 'action', 'grantId', 'target', 'targetApp', 'selector', 'text', 'shortcut', 'url', 'command', 'args', 'cwd',
  'timeoutMs', 'decisionReceipt', 'confirmationId', 'screenshot',
] as const;

export async function handleIsolationRoutes(ctx: PanelRouteContext, deps: IsolationRouteDeps): Promise<boolean> {
  const { req, res, url, path, method, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  if (!path.startsWith('/api/isolation/') && !path.startsWith('/api/controllers/')) {
    return false;
  }

  // Loopback Host / Origin guard on ALL /api/isolation/* and /api/controllers/* routes.
  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { error: 'Isolation and controller routes are only available from the local Panel origin.', code: ISOLATION_LOOPBACK_REQUIRED_CODE }, 403, req);
    return true;
  }
  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendJson(
      res,
      { error: 'Local zero-credential isolation and target controllers are disabled on hosted surfaces.', code: ISOLATION_HOSTED_DENIED_CODE },
      403,
      req,
    );
    return true;
  }

  try {
    // ----- Zero-credential proxy -----
    if (path === '/api/isolation/proxy/status' && method === 'GET') {
      const st = deps.proxy.getStatus();
      const lv = st.lastVerification;
      sendJson(
        res,
        {
          active: st.active,
          activeSessions: st.activeSessions,
          blockedCredentialLeaks: st.blockedCredentialLeaks,
          // True ONLY when a real terminal child env was verified clean immediately before spawn.
          zeroSecretEnvVerified: lv ? lv.leakCount === 0 : false,
          lastVerification: lv ? { verifiedAt: lv.verifiedAt, leakCount: lv.leakCount, source: lv.source } : null,
          // What local terminal commands actually run inside (never claims more than is enforced).
          terminalSandbox: deps.controllers.getTerminalSandboxStatus(),
          proxyScopesAllowlist: deps.controllers.getOperatorProxyScopes(),
        },
        200,
        req,
      );
      return true;
    }

    if (path === '/api/isolation/proxy/check-env' && method === 'POST') {
      const body = await readBody(ctx, ['env']);
      let env: Record<string, string>;
      if (body.env === undefined) {
        // Dry-run of the exact env the terminal controller hands to local children.
        env = deps.controllers.buildTerminalChildEnv();
      } else {
        if (!body.env || typeof body.env !== 'object' || Array.isArray(body.env)) bad('env must be an object of string values.');
        const entries = Object.entries(body.env as Record<string, unknown>);
        if (entries.length > 1000) bad('env supports at most 1000 entries.');
        env = {};
        for (const [k, v] of entries) {
          if (typeof v !== 'string') bad(`env.${k.slice(0, 64)} must be a string.`);
          env[k] = v as string;
        }
      }
      // Pure dry run: never touches proxy counters, verification state or session tokens.
      const inspection = inspectEnvForCredentialLeaks(env);
      const leaks = inspection.leaks.map((l) => ({ name: l.name, reason: l.reason }));
      sendJson(res, { leaks, clean: inspection.clean }, 200, req);
      return true;
    }

    // ----- Controller sessions -----
    if (path === '/api/controllers/sessions' && method === 'GET') {
      const { page, pageSize } = parsePaging(url);
      const list = deps.controllers.listSessions({ page, pageSize });
      sendJson(res, { data: list.data.map(exactView), total: list.total, page: list.page, page_size: list.page_size }, 200, req);
      return true;
    }

    // What each backend's controllers can really do (driver probes refreshed when stale), shown by
    // the Workbench before any session or action: live / simulated / recording-only / unavailable.
    if (path === '/api/controllers/capabilities' && method === 'GET') {
      rejectQuery(url);
      await deps.controllers.refreshCapabilityProbes();
      sendJson(res, deps.controllers.describeCapabilities(), 200, req);
      return true;
    }

    // Anti-replay nonce for the DecisionReceipt alternative to the operator session. Readable by anyone
    // on loopback: it authorizes nothing by itself (the receipt must be signed by a trusted key).
    if (path === '/api/controllers/operator/nonce' && method === 'POST') {
      await readBody(ctx, []);
      if (!deps.operator) throw new IsolationHttpError(403, CONTROLLER_OPERATOR_TOKEN_REQUIRED_CODE, 'No operator authority is configured.');
      // Per-client (all of loopback = one client) + global token buckets; live nonces are never
      // evicted to make room (429 instead). A paired operator request bypasses the buckets and has
      // reserved slots, so a local flood can never lock the human out.
      const issued = deps.operator.issueNonce(operatorNonceClientKey(req.socket?.remoteAddress), {
        operator: deps.operator.isOperatorBrowserRequest(req),
      });
      if (!issued.ok) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(issued.retryAfterMs / 1000))));
        throw new IsolationHttpError(
          429,
          OPERATOR_NONCE_RATE_LIMITED_CODE,
          issued.reason === 'store_full'
            ? 'Too many outstanding operator nonces; retry once some expire.'
            : 'Operator nonce requests are rate limited; retry shortly.',
          { retryAfterMs: issued.retryAfterMs },
        );
      }
      sendJson(res, { nonce: issued.nonce, expiresAt: issued.expiresAt, termsVersion: 'agent-os-controller-operator-auth-v2' }, 200, req);
      return true;
    }

    if (path === '/api/controllers/session/start' && method === 'POST') {
      const body = await readBody(ctx, START_FIELDS);
      requireOperator(ctx, deps, { action: 'session_start', sessionId: null, requestDigest: operatorRequestDigest(body) }, body.decisionReceipt);
      if (body.controllers === undefined) bad('controllers is required.');
      if (body.mode === undefined) bad('mode is required.');
      if (body.targetBackend === undefined) bad('targetBackend is required.');
      const controllers = body.controllers;
      const wantsTerminal = Array.isArray(controllers) && controllers.includes('terminal');
      if (body.terminalRoot !== undefined && !wantsTerminal) bad('terminalRoot is only valid with the terminal controller.');
      // The local sandbox and the Docker bind mount use a HOST directory: it defaults to, and must
      // stay inside, the active workspace (realpath). Only a remote backend (NOCA) takes a path
      // inside that backend, passed through as given.
      const terminalRoot = !wantsTerminal
        ? undefined
        : body.targetBackend === 'local-os-sandbox' || (body.targetBackend === 'docker' && deps.controllers.hasBackend('docker'))
          ? resolveTerminalRoot(body.terminalRoot, deps.getActiveWorkspaceDir())
          : body.terminalRoot;
      const started = deps.controllers.startSession({
        controllers,
        mode: body.mode,
        targetBackend: body.targetBackend,
        ...(body.appAllowlist !== undefined ? { appAllowlist: body.appAllowlist } : {}),
        ...(body.allowedOrigins !== undefined ? { allowedOrigins: body.allowedOrigins } : {}),
        ...(terminalRoot !== undefined ? { terminalRoot } : {}),
        ...(body.proxyScopes !== undefined ? { proxyScopes: body.proxyScopes } : {}),
        ...(body.optInScreenshots !== undefined ? { optInScreenshots: body.optInScreenshots } : {}),
        ...(body.auditRetentionMs !== undefined ? { auditRetentionMs: body.auditRetentionMs } : {}),
      });
      sendJson(res, { session: exactView(started.session), grantId: started.grantId }, 201, req);
      return true;
    }

    const sessionRoute = (suffix: string): string | null => {
      const params = matchRoute(`/api/controllers/session/:id/${suffix}`, path);
      if (!params) return null;
      let id: string;
      try {
        id = decodeURIComponent(params.id);
      } catch {
        bad('Malformed session id.');
      }
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) bad('Malformed session id.');
      return id;
    };

    const capsId = sessionRoute('capabilities');
    if (capsId && method === 'GET') {
      rejectQuery(url);
      deps.controllers.getSession(capsId); // 404 before probing for an unknown session
      await deps.controllers.refreshCapabilityProbes();
      sendJson(res, deps.controllers.describeSessionCapabilities(capsId), 200, req);
      return true;
    }

    const actionId = sessionRoute('action');
    if (actionId && method === 'POST') {
      const body = await readBody(ctx, ACTION_FIELDS);
      if (body.target !== undefined && body.targetApp !== undefined && body.target !== body.targetApp) {
        bad('target and targetApp disagree; send only target.');
      }
      if (typeof body.grantId !== 'string' || !body.grantId) bad('grantId is required.');
      if (body.decisionReceipt !== undefined && (!body.decisionReceipt || typeof body.decisionReceipt !== 'object' || Array.isArray(body.decisionReceipt))) {
        bad('decisionReceipt must be a DecisionReceipt object.');
      }
      if (body.confirmationId !== undefined && (typeof body.confirmationId !== 'string' || !body.confirmationId)) bad('confirmationId must be a string.');
      if (body.screenshot !== undefined && (!body.screenshot || typeof body.screenshot !== 'object' || Array.isArray(body.screenshot))) {
        bad('screenshot must be an object.');
      }
      const input: DispatchControllerActionInput = {
        controller: body.controller as string,
        action: body.action as string,
        grantId: body.grantId as string,
        ...(body.target !== undefined || body.targetApp !== undefined ? { target: (body.target ?? body.targetApp) as string } : {}),
        ...(body.selector !== undefined ? { selector: body.selector as string } : {}),
        ...(body.text !== undefined ? { text: body.text as string } : {}),
        ...(body.shortcut !== undefined ? { shortcut: body.shortcut as string } : {}),
        ...(body.url !== undefined ? { url: body.url as string } : {}),
        ...(body.command !== undefined ? { command: body.command as string } : {}),
        ...(body.args !== undefined ? { args: body.args as string[] } : {}),
        ...(body.cwd !== undefined ? { cwd: body.cwd as string } : {}),
        ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs as number } : {}),
        ...(body.decisionReceipt !== undefined ? { decisionReceipt: body.decisionReceipt as DecisionReceipt } : {}),
        ...(body.confirmationId !== undefined ? { confirmationId: body.confirmationId as string } : {}),
        ...(body.screenshot !== undefined ? { screenshot: body.screenshot as DispatchControllerActionInput['screenshot'] } : {}),
      };
      const out = await deps.controllers.dispatchAction(actionId, input);
      const r = out.result;
      sendJson(
        res,
        {
          result: {
            ok: r.ok,
            outcome: r.outcome,
            ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
            ...(r.exitSignal !== undefined ? { exitSignal: r.exitSignal } : {}),
            summary: r.summary,
          },
          auditId: out.auditId,
        },
        200,
        req,
      );
      return true;
    }

    const confirmId = sessionRoute('confirm');
    if (confirmId && method === 'POST') {
      const body = await readBody(ctx, ['confirmationId', 'decisionReceipt']);
      if (typeof body.confirmationId !== 'string' || !body.confirmationId || body.confirmationId.length > 128) bad('confirmationId is required.');
      requireOperator(ctx, deps, { action: 'confirm', sessionId: confirmId, confirmationId: body.confirmationId as string }, body.decisionReceipt);
      const out = deps.controllers.confirmAction(confirmId, body.confirmationId);
      sendJson(res, { confirmationId: out.confirmationId, confirmed: true, expiresAt: out.expiresAt }, 200, req);
      return true;
    }

    const takeoverId = sessionRoute('takeover');
    if (takeoverId && method === 'POST') {
      const body = await readBody(ctx, ['inputSource', 'operatorId', 'reason']);
      const inputSource = optionalInputSource(body.inputSource, true);
      const operatorId = optionalShortString(body.operatorId, 'operatorId');
      const reason = optionalShortString(body.reason, 'reason', 500);
      const out = deps.controllers.takeOver(takeoverId, {
        ...(inputSource ? { inputSource } : {}),
        ...(operatorId ? { operatorId } : {}),
        ...(reason ? { reason } : {}),
      });
      sendJson(res, { session: exactView(out.session), localSuspendedAt: out.localSuspendedAt, remoteAcknowledged: out.remoteAcknowledged }, 200, req);
      return true;
    }

    const handbackId = sessionRoute('handback');
    if (handbackId && method === 'POST') {
      const body = await readBody(ctx, ['operatorId', 'decisionReceipt']);
      requireOperator(ctx, deps, { action: 'handback', sessionId: handbackId }, body.decisionReceipt);
      const operatorId = optionalShortString(body.operatorId, 'operatorId');
      const out = deps.controllers.handBack(handbackId, operatorId ? { operatorId } : {});
      sendJson(res, { session: exactView(out.session), grantId: out.grantId }, 200, req);
      return true;
    }

    const killId = sessionRoute('kill');
    if (killId && method === 'POST') {
      const body = await readBody(ctx, ['inputSource', 'operatorId', 'reason']);
      const inputSource = optionalInputSource(body.inputSource, false);
      const operatorId = optionalShortString(body.operatorId, 'operatorId');
      const reason = optionalShortString(body.reason, 'reason', 500);
      const out = await deps.controllers.kill(killId, {
        ...(inputSource ? { inputSource } : {}),
        ...(operatorId ? { operatorId } : {}),
        ...(reason ? { reason } : {}),
      });
      sendJson(
        res,
        {
          session: exactView(out.session),
          localSuspendedAt: out.localSuspendedAt,
          remoteAcknowledged: out.remoteAcknowledged,
          inFlightOutcomes: out.inFlightOutcomes.map((o) => ({ actionId: o.actionId, outcome: o.outcome })),
        },
        200,
        req,
      );
      return true;
    }

    const allowlistId = sessionRoute('allowlist');
    if (allowlistId && method === 'POST') {
      const body = await readBody(ctx, ['appAllowlist', 'allowedOrigins', 'decisionReceipt']);
      // Narrowing (every requested entry already allowed) only reduces privilege; anything that could
      // add an app or origin needs the human factor.
      const current = deps.controllers.getSession(allowlistId);
      const narrowing = isSubsetOf(body.appAllowlist, current.appAllowlist, true) && isSubsetOf(body.allowedOrigins, current.allowedOrigins, false);
      if (!narrowing || body.decisionReceipt !== undefined) {
        requireOperator(ctx, deps, { action: 'allowlist', sessionId: allowlistId, requestDigest: operatorRequestDigest(body) }, body.decisionReceipt);
      } else if (!deps.operator?.isOperatorBrowserRequest(req)) {
        // Factor-less narrowing (anyone on loopback, including an agent) is rate limited per session so
        // it cannot be used to flood the audit ring or keep cancelling pending Lite confirmations.
        // No-op updates change nothing at all (see UnifiedTargetControllerManager.updateAllowlist).
        const wait = takeNarrowingToken(deps.controllers, allowlistId);
        if (wait > 0) {
          res.setHeader('Retry-After', String(Math.max(1, Math.ceil(wait / 1000))));
          throw new IsolationHttpError(429, CONTROLLER_ALLOWLIST_RATE_LIMITED_CODE, 'Allowlist updates without the operator factor are rate limited for this session; retry shortly.', {
            retryAfterMs: wait,
          });
        }
      }
      const session = deps.controllers.updateAllowlist(allowlistId, {
        ...(body.appAllowlist !== undefined ? { appAllowlist: body.appAllowlist } : {}),
        ...(body.allowedOrigins !== undefined ? { allowedOrigins: body.allowedOrigins } : {}),
      });
      sendJson(res, { session: exactView(session) }, 200, req);
      return true;
    }

    const auditId = sessionRoute('audit');
    if (auditId && method === 'GET') {
      const { page, pageSize } = parsePaging(url);
      sendJson(res, exactAuditPage(deps.controllers.getAuditReplay(auditId, { page, pageSize })), 200, req);
      return true;
    }
    if (auditId && method === 'DELETE') {
      const body = await readBody(ctx, ['decisionReceipt']);
      requireOperator(ctx, deps, { action: 'audit_delete', sessionId: auditId }, body.decisionReceipt);
      const out = deps.controllers.deleteAudit(auditId);
      sendJson(res, { deleted: out.deleted }, 200, req);
      return true;
    }

    sendJson(res, { error: `Unknown isolation route: ${method} ${path}`, code: ISOLATION_ROUTE_NOT_FOUND_CODE }, 404, req);
    return true;
  } catch (err) {
    sendError(ctx, err);
    return true;
  }
}
