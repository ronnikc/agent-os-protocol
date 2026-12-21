// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hosted & Standalone Lobby HTTP + Streamable-HTTP MCP routes for Reusable Agent Services
 * (`packages/lobby-server/src/routes/job-services-routes.ts` — Phase 37 / `v5.6.0` PR 2).
 *
 * Endpoints:
 *   Owner management (authenticated owner identity):
 *     POST /api/v1/job-services
 *     GET  /api/v1/job-services
 *     POST /api/v1/job-services/:serviceId/validate
 *     POST /api/v1/job-services/:serviceId/promote
 *     POST /api/v1/job-services/:serviceId/pause
 *     GET  /api/v1/job-services/:serviceId/grants
 *     POST /api/v1/job-services/:serviceId/grants
 *     POST /api/v1/job-services/:serviceId/grants/:grantId/revoke
 *   Shared caller & owner surface (owner OR bearer grant token):
 *     GET  /api/v1/job-services/:serviceId
 *     POST /api/v1/job-services/:serviceId/invoke        (channel: 'form')
 *     GET  /api/v1/job-services/:serviceId/invocations
 *     POST /api/v1/job-services/:serviceId/comparisons
 *     GET  /api/v1/job-services/:serviceId/comparisons
 *   Authenticated Streamable-HTTP MCP endpoint:
 *     POST /mcp/job-services                             (channel: 'mcp', exact same runtime.invoke)
 *
 * Security invariants:
 *   - Uninvited/unauthenticated callers receive 401/403 without leaking service existence.
 *   - Raw API keys, private owner examples, memory, and training permissions are NEVER returned.
 *   - Sharing grants ZERO spending authority, buyer payment, public listing, or training right.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildServiceInputFormSchema,
  buildServiceMcpToolSchema,
} from '@agent-os-protocol/protocol-core';
import { JobServiceError, type CreateJobServiceInput, type JobServicesRuntime } from '../job-services-runtime.js';

/** The host resolves the authenticated owner's measured evidence, never a client assertion. */
export type ResolveJobServiceTrial = (ownerId: string, trialId: string) => Pick<CreateJobServiceInput,
  'workspaceKey' | 'contract' | 'runnerBinding' | 'model' | 'skillRevisions' | 'allowedTools'> | null;

export interface JobServicesRouteDeps {
  resolveTrial?: ResolveJobServiceTrial;
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  url: URL;
  runtime: JobServicesRuntime;
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  json: (data: unknown, status?: number) => void;
  /** Optional owner identity resolver (e.g. verified wallet/admin session); falls back to none (401). */
  resolveOwnerId: (req: IncomingMessage) => string | null;
}

function extractBearer(req: IncomingMessage): string {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m ? m[1].trim() : '';
}

function extractAudience(req: IncomingMessage): string {
  const h = req.headers['x-agent-os-audience'];
  return typeof h === 'string' ? h.trim() : '';
}

const FORBIDDEN_TOKEN_QUERY_KEYS = ['token', 'grant', 'bearer', 'invitationcode', 'code', 'access_token'];
function hasForbiddenTokenQuery(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    if (FORBIDDEN_TOKEN_QUERY_KEYS.includes(key.toLowerCase())) return true;
  }
  return false;
}

function parsePagination(url: URL): { page: number; pageSize: number } {
  const rawPage = Number(url.searchParams.get('page') ?? '1');
  const rawSize = Number(url.searchParams.get('pageSize') ?? '50');
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const pageSize = Number.isFinite(rawSize) && rawSize >= 1 ? Math.min(100, Math.floor(rawSize)) : 50;
  return { page, pageSize };
}

function matchPath(pattern: string, path: string): Record<string, string> | null {
  const pParts = pattern.split('/');
  const aParts = path.split('/');
  if (pParts.length !== aParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pParts.length; i++) {
    if (pParts[i].startsWith(':')) {
      params[pParts[i].slice(1)] = decodeURIComponent(aParts[i]);
    } else if (pParts[i] !== aParts[i]) {
      return null;
    }
  }
  return params;
}

function sendErr(json: (d: unknown, s?: number) => void, status: number, code: string, error: string): void {
  json({ ok: false, code, error }, status);
}

export async function handleJobServicesRoutes(deps: JobServicesRouteDeps): Promise<boolean> {
  const { req, res, path, runtime, readBody, json, resolveOwnerId } = deps;
  const method = req.method || 'GET';
  function binding(ownerId: string, body: Record<string, unknown>) {
    const sourceTrialId = typeof body.sourceTrialId === 'string' ? body.sourceTrialId.trim() : '';
    const trial = sourceTrialId && deps.resolveTrial?.(ownerId, sourceTrialId);
    if (!trial) throw new JobServiceError('TRIAL_NOT_ACTIONABLE', 'A verified owner trial is required.', 409);
    return { ...trial, sourceTrialId };
  }

  if (path !== '/mcp/job-services' && !path.startsWith('/api/v1/job-services')) {
    return false;
  }

  // Never allow bearer tokens or invitation codes in URL query strings, history, or logs.
  if (hasForbiddenTokenQuery(deps.url)) {
    sendErr(json, 403, 'TOKEN_QUERY_FORBIDDEN', 'Pass bearer tokens and invitation codes in headers or POST body, never in URL query strings.');
    return true;
  }

  const audience = extractAudience(req);

  try {
    // ── Minimal health check for caller origin (zero owner/workspace secrets) ──
    if (path === '/api/v1/job-services/health' && method === 'GET') {
      const cfg = runtime.getCallerOriginConfig();
      json({
        ok: true,
        service: 'job-services',
        callerOrigin: cfg?.callerOrigin ?? null,
        tlsVerified: cfg?.tlsVerified ?? false,
        healthPath: cfg?.healthPath ?? '/health',
      }, 200);
      return true;
    }

    // ── Persistent self-hosted TLS caller origin config (owner-only) ──
    if (path === '/api/v1/job-services/caller-config') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      if (method === 'GET') {
        json({ ok: true, config: runtime.getCallerOriginConfig() }, 200);
        return true;
      }
      if (method === 'POST') {
        const body = await readBody(req);
        const config = runtime.configureCallerOrigin({
          ownerId,
          callerOrigin: typeof body.callerOrigin === 'string' ? body.callerOrigin : '',
          tlsVerified: body.tlsVerified === true,
          renewalNote: typeof body.renewalNote === 'string' ? body.renewalNote : undefined,
        });
        json({ ok: true, config }, 200);
        return true;
      }
    }

    // ── Authenticated Streamable-HTTP MCP Endpoint (backed by exact same runtime.invoke) ──
    if (path === '/mcp/job-services') {
      if (method !== 'POST') {
        sendErr(json, 405, 'METHOD_NOT_ALLOWED', 'Use POST for Streamable-HTTP MCP requests.');
        return true;
      }
      const token = extractBearer(req);
      if (!token) {
        sendErr(json, 401, 'MCP_AUTH_REQUIRED', 'Bearer service grant token required.');
        return true;
      }
      const auth = runtime.authenticateCallerToken(token, 'mcp', audience);
      if (!auth) {
        sendErr(json, 403, 'SERVICE_ACCESS_REVOKED', 'Service grant token is invalid, revoked, or lacks mcp scope.');
        return true;
      }

      const rpc = (await readBody(req)) as {
        jsonrpc?: string;
        id?: string | number | null;
        method?: string;
        params?: Record<string, unknown>;
      };
      const rpcId = rpc.id ?? null;

      if (rpc.method === 'notifications/initialized' && rpc.id === undefined) {
        res.writeHead(202);
        res.end();
        return true;
      }
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'agent-os-job-services-mcp', version: '1.0.0' },
            },
          }),
        );
        return true;
      }

      let descriptor;
      try {
        descriptor = runtime.getPublicDescriptor(auth.service.serviceId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Service not active';
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpcId, error: { code: -32001, message: msg } }));
        return true;
      }
      const toolSchema = buildServiceMcpToolSchema(descriptor);

      if (rpc.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            result: { tools: [toolSchema] },
          }),
        );
        return true;
      }

      if (rpc.method === 'tools/call') {
        const toolName = String(rpc.params?.name ?? '');
        if (toolName !== toolSchema.name) {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              error: { code: -32602, message: `Unknown tool "${toolName}". Expected "${toolSchema.name}".` },
            }),
          );
          return true;
        }
        const args = (rpc.params?.arguments && typeof rpc.params.arguments === 'object'
          ? { ...(rpc.params.arguments as Record<string, unknown>) }
          : {}) as Record<string, unknown>;
        const idempotencyKey = typeof args.idempotencyKey === 'string' ? args.idempotencyKey : '';
        delete args.idempotencyKey;

        const invResult = await runtime.invoke({
          serviceId: auth.service.serviceId,
          callerId: auth.grant.callerId,
          grantId: auth.grant.grantId,
          audience,
          channel: 'mcp',
          idempotencyKey,
          input: args,
        });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              content: [{ type: 'text', text: JSON.stringify(invResult) }],
              structuredContent: invResult,
              isError: invResult.invocation.status === 'failed',
            },
          }),
        );
        return true;
      }

      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32601, message: `Unsupported MCP method "${String(rpc.method ?? '')}".` },
        }),
      );
      return true;
    }

    // ── REST API: /api/v1/job-services* ──
    if (path === '/api/v1/job-services' && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const body = await readBody(req);
      const measured = binding(ownerId, body);
      const created = runtime.createServiceFromTrial({
        ownerId,
        ...measured,
        slug: typeof body.slug === 'string' ? body.slug : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        trialActionable: true,
        spendCapPerCallUsd: body.spendCapPerCallUsd as number,
        spendCapDailyUsd: body.spendCapDailyUsd as number,
        dataDestinationLabel: measured.runnerBinding.targetLabel,
      });
      json({ ok: true, ...created }, 201);
      return true;
    }

    if (path === '/api/v1/job-services' && method === 'GET') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const data = runtime.listServices({ ownerId });
      json({ ok: true, data, total: data.length }, 200);
      return true;
    }

    const revListMatch = matchPath('/api/v1/job-services/:serviceId/revisions', path);
    if (revListMatch && method === 'GET') {
      const ownerId = resolveOwnerId(req);
      const svc = runtime.getService(revListMatch.serviceId);
      if (!ownerId || !svc || svc.ownerId !== ownerId) {
        sendErr(json, 403, 'SERVICE_FORBIDDEN', 'Only the service owner may view revision history.');
        return true;
      }
      const data = runtime.listRevisions(revListMatch.serviceId);
      json({ ok: true, data, total: data.length, activeRevisionId: svc.activeRevisionId }, 200);
      return true;
    }

    if (revListMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const body = await readBody(req);
      const measured = binding(ownerId, body);
      const service = runtime.getService(revListMatch.serviceId);
      if (!service || service.ownerId !== ownerId || service.workspaceKey !== measured.workspaceKey ||
          runtime.listRevisions(service.serviceId)[0]?.contract.jobDefinitionId !== measured.contract.jobDefinitionId) {
        throw new JobServiceError('JOB_MISMATCH', 'Choose a trial for this service.', 409);
      }
      const revision = runtime.stageRevision({ serviceId: service.serviceId, ownerId, ...measured });
      json({ ok: true, revision }, 201);
      return true;
    }

    const revValMatch = matchPath('/api/v1/job-services/:serviceId/revisions/:revisionId/validate', path);
    if (revValMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const report = await runtime.validateRevision(revValMatch.serviceId, revValMatch.revisionId, ownerId);
      json({ ok: report.infraOk && report.comparatorPassed, revisionId: revValMatch.revisionId, validationReport: report }, 200);
      return true;
    }

    const revPromMatch = matchPath('/api/v1/job-services/:serviceId/revisions/:revisionId/promote', path);
    if (revPromMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const result = runtime.promoteRevision(revPromMatch.serviceId, revPromMatch.revisionId, ownerId);
      json({ ok: true, ...result }, 200);
      return true;
    }

    const rollbackMatch = matchPath('/api/v1/job-services/:serviceId/rollback', path);
    if (rollbackMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const body = await readBody(req);
      const targetRevisionId = typeof body.targetRevisionId === 'string' && body.targetRevisionId.trim()
        ? body.targetRevisionId.trim()
        : undefined;
      const result = runtime.rollbackService(rollbackMatch.serviceId, ownerId, targetRevisionId);
      json({ ok: true, ...result }, 200);
      return true;
    }

    const resumeMatch = matchPath('/api/v1/job-services/:serviceId/resume', path);
    if (resumeMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const service = runtime.resumeService(resumeMatch.serviceId, ownerId);
      json({ ok: true, service }, 200);
      return true;
    }

    const metricsMatch = matchPath('/api/v1/job-services/:serviceId/metrics', path);
    if (metricsMatch && method === 'GET') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const metrics = runtime.getServiceMetrics(metricsMatch.serviceId, ownerId);
      json({ ok: true, metrics }, 200);
      return true;
    }

    const resolveInvMatch = matchPath('/api/v1/job-services/:serviceId/invocations/:invocationId/resolve', path);
    if (resolveInvMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const body = await readBody(req);
      const resolution = body.resolution;
      if (resolution !== 'mark_aborted' && resolution !== 'mark_failed') {
        throw new JobServiceError('INVALID_RESOLUTION', 'Choose mark_aborted or mark_failed explicitly.', 400);
      }
      const invocation = runtime.resolveInvocation({
        serviceId: resolveInvMatch.serviceId,
        invocationId: resolveInvMatch.invocationId,
        ownerId,
        resolution,
        note: typeof body.note === 'string' ? body.note : undefined,
      });
      json({ ok: true, invocation }, 200);
      return true;
    }

    const validateMatch = matchPath('/api/v1/job-services/:serviceId/validate', path);
    if (validateMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const body = await readBody(req);
      const revId = typeof body.revisionId === 'string' && body.revisionId.trim()
        ? body.revisionId.trim()
        : runtime.listRevisions(validateMatch.serviceId)[0]?.revisionId;
      if (!revId) {
        sendErr(json, 404, 'REVISION_NOT_FOUND', 'No revision found to validate.');
        return true;
      }
      const report = await runtime.validateRevision(validateMatch.serviceId, revId, ownerId);
      json({ ok: report.infraOk && report.comparatorPassed, revisionId: revId, validationReport: report }, 200);
      return true;
    }

    const promoteMatch = matchPath('/api/v1/job-services/:serviceId/promote', path);
    if (promoteMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const body = await readBody(req);
      const revId = typeof body.revisionId === 'string' ? body.revisionId.trim() : '';
      const result = runtime.promoteRevision(promoteMatch.serviceId, revId, ownerId);
      json({ ok: true, ...result }, 200);
      return true;
    }

    const pauseMatch = matchPath('/api/v1/job-services/:serviceId/pause', path);
    if (pauseMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const service = runtime.pauseService(pauseMatch.serviceId, ownerId);
      json({ ok: true, service }, 200);
      return true;
    }

    const grantsMatch = matchPath('/api/v1/job-services/:serviceId/grants', path);
    if (grantsMatch && method === 'GET') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const all = runtime.listGrants(grantsMatch.serviceId, ownerId);
      const { page, pageSize } = parsePagination(deps.url);
      const data = all.slice((page - 1) * pageSize, page * pageSize);
      json({ ok: true, data, total: all.length, page, pageSize }, 200);
      return true;
    }

    if (grantsMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const body = await readBody(req);
      const issued = runtime.grantCallerAccess({
        serviceId: grantsMatch.serviceId,
        ownerId,
        tenantId: typeof body.tenantId === 'string' ? body.tenantId : undefined,
        callerId: typeof body.callerId === 'string' ? body.callerId : '',
        callerLabel: typeof body.callerLabel === 'string' ? body.callerLabel : undefined,
        scopes: body.scopes === undefined ? undefined : Array.isArray(body.scopes) ? (body.scopes as Array<'form' | 'mcp'>) : [],
        actions: body.actions === undefined ? undefined : Array.isArray(body.actions) ? (body.actions as Array<'form' | 'mcp' | 'read' | 'compare'>) : [],
        audience: typeof body.audience === 'string' ? body.audience : undefined,
        expiresAt: body.expiresAt === undefined ? undefined : typeof body.expiresAt === 'string' ? body.expiresAt : '',
        maxInvocations: body.maxInvocations === undefined ? undefined : typeof body.maxInvocations === 'number' ? body.maxInvocations : 0,
      });
      json({ ok: true, ...issued }, 201);
      return true;
    }

    const rotateMatch = matchPath('/api/v1/job-services/:serviceId/grants/:grantId/rotate', path);
    if (rotateMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const rotated = runtime.rotateCallerGrant(rotateMatch.serviceId, rotateMatch.grantId, ownerId);
      json({ ok: true, ...rotated }, 200);
      return true;
    }

    const invtListMatch = matchPath('/api/v1/job-services/:serviceId/invitations', path);
    if (invtListMatch && method === 'GET') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const { page, pageSize } = parsePagination(deps.url);
      const paged = runtime.listInvitations(invtListMatch.serviceId, ownerId, page, pageSize);
      json({ ok: true, ...paged }, 200);
      return true;
    }
    if (invtListMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const body = await readBody(req);
      const issued = runtime.createInvitation({
        serviceId: invtListMatch.serviceId,
        ownerId,
        tenantId: typeof body.tenantId === 'string' ? body.tenantId : undefined,
        callerId: typeof body.callerId === 'string' ? body.callerId : '',
        callerLabel: typeof body.callerLabel === 'string' ? body.callerLabel : undefined,
        actions: body.actions === undefined ? undefined : Array.isArray(body.actions) ? (body.actions as Array<'form' | 'mcp' | 'read' | 'compare'>) : [],
        audience: typeof body.audience === 'string' ? body.audience : '',
        expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : '',
        maxInvocations: typeof body.maxInvocations === 'number' ? body.maxInvocations : 0,
      });
      json({ ok: true, ...issued }, 201);
      return true;
    }

    const invtExchangeMatch = matchPath('/api/v1/job-services/:serviceId/invitations/exchange', path);
    if (invtExchangeMatch && method === 'POST') {
      const body = await readBody(req);
      const exchanged = runtime.exchangeInvitation({
        serviceId: invtExchangeMatch.serviceId,
        invitationCode: typeof body.invitationCode === 'string' ? body.invitationCode : '',
        callerId: typeof body.callerId === 'string' ? body.callerId : '',
        audience: typeof body.audience === 'string' ? body.audience : audience,
      });
      const { grantId, serviceId, callerId, actions, audience: boundAudience, expiresAt, maxInvocations } = exchanged.grant;
      json({ ok: true, bearerToken: exchanged.bearerToken,
        grant: { grantId, serviceId, callerId, actions, audience: boundAudience, expiresAt, maxInvocations } }, 201);
      return true;
    }

    const invtRevokeMatch = matchPath('/api/v1/job-services/:serviceId/invitations/:invitationId/revoke', path);
    if (invtRevokeMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const invitation = runtime.revokeInvitation(invtRevokeMatch.serviceId, invtRevokeMatch.invitationId, ownerId);
      json({ ok: true, invitation }, 200);
      return true;
    }

    const revokeMatch = matchPath('/api/v1/job-services/:serviceId/grants/:grantId/revoke', path);
    if (revokeMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'OWNER_AUTH_REQUIRED', 'Authenticated service owner required.');
        return true;
      }
      const grant = runtime.revokeCallerAccess(revokeMatch.serviceId, revokeMatch.grantId, ownerId);
      json({ ok: true, grant }, 200);
      return true;
    }

    const invokeMatch = matchPath('/api/v1/job-services/:serviceId/invoke', path);
    if (invokeMatch && method === 'POST') {
      const token = extractBearer(req);
      if (!token) {
        sendErr(json, 401, 'CALLER_AUTH_REQUIRED', 'Bearer service grant token required.');
        return true;
      }
      const auth = runtime.authenticateCallerToken(token, 'form', audience);
      if (!auth || auth.service.serviceId !== invokeMatch.serviceId) {
        sendErr(json, 403, 'SERVICE_ACCESS_REVOKED', 'Caller is not authorized or grant has been revoked.');
        return true;
      }
      const body = await readBody(req);
      const result = await runtime.invoke({
        serviceId: invokeMatch.serviceId,
        callerId: auth.grant.callerId,
        grantId: auth.grant.grantId,
        audience,
        channel: 'form',
        idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : '',
        input: body.input,
      });
      json(result, result.idempotentReplay ? 200 : 201);
      return true;
    }

    const invOneMatch = matchPath('/api/v1/job-services/:serviceId/invocations/:invocationId', path);
    if (invOneMatch && method === 'GET') {
      const ownerId = resolveOwnerId(req);
      const svc = runtime.getService(invOneMatch.serviceId);
      if (ownerId && svc?.ownerId === ownerId) {
        const inv = runtime.getInvocation(invOneMatch.serviceId, invOneMatch.invocationId);
        if (!inv) {
          sendErr(json, 404, 'INVOCATION_NOT_FOUND', 'Invocation not found.');
          return true;
        }
        json({ ok: true, invocation: inv }, 200);
        return true;
      }
      const token = extractBearer(req);
      const auth = token ? runtime.authenticateCallerToken(token, 'read', audience) : null;
      if (!auth || auth.service.serviceId !== invOneMatch.serviceId) {
        sendErr(json, 403, 'SERVICE_ACCESS_REVOKED', 'Not authorized to inspect this invocation.');
        return true;
      }
      const inv = runtime.getInvocation(invOneMatch.serviceId, invOneMatch.invocationId, auth.grant.callerId);
      if (!inv) {
        sendErr(json, 404, 'INVOCATION_NOT_FOUND', 'Invocation not found for this caller.');
        return true;
      }
      json({ ok: true, invocation: inv }, 200);
      return true;
    }

    const invListMatch = matchPath('/api/v1/job-services/:serviceId/invocations', path);
    if (invListMatch && method === 'GET') {
      const ownerId = resolveOwnerId(req);
      const svc = runtime.getService(invListMatch.serviceId);
      const { page, pageSize } = parsePagination(deps.url);
      if (ownerId && svc?.ownerId === ownerId) {
        const all = runtime.listInvocations(invListMatch.serviceId);
        json({ ok: true, data: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, pageSize }, 200);
        return true;
      }
      const token = extractBearer(req);
      const auth = token ? runtime.authenticateCallerToken(token, 'read', audience) : null;
      if (!auth || auth.service.serviceId !== invListMatch.serviceId) {
        sendErr(json, 403, 'SERVICE_ACCESS_REVOKED', 'Not authorized to inspect invocations for this service.');
        return true;
      }
      const all = runtime.listInvocations(invListMatch.serviceId, auth.grant.callerId);
      json({ ok: true, data: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, pageSize }, 200);
      return true;
    }

    const cmpMatch = matchPath('/api/v1/job-services/:serviceId/comparisons', path);
    if (cmpMatch && method === 'POST') {
      const ownerId = resolveOwnerId(req);
      const svc = runtime.getService(cmpMatch.serviceId);
      let actorId = '';
      if (ownerId && svc?.ownerId === ownerId) {
        actorId = ownerId;
      } else {
        const auth = runtime.authenticateCallerToken(extractBearer(req), 'compare', audience);
        if (!auth || auth.service.serviceId !== cmpMatch.serviceId) {
          sendErr(json, 403, 'SERVICE_ACCESS_REVOKED', 'Not authorized to compare invocations.');
          return true;
        }
        actorId = auth.grant.callerId;
      }
      const body = await readBody(req);
      if (ownerId && svc?.ownerId === ownerId) {
        const baseline = runtime.listInvocations(svc.serviceId).find(row => row.invocationId === body.baselineInvocationId);
        if (!baseline) throw new JobServiceError('INVOCATION_NOT_FOUND', 'Unknown baseline.', 404);
        actorId = baseline.callerId;
      }
      const comparison = runtime.createComparison({
        serviceId: cmpMatch.serviceId,
        callerId: actorId,
        baselineInvocationId: typeof body.baselineInvocationId === 'string' ? body.baselineInvocationId : '',
        revisedInvocationId: typeof body.revisedInvocationId === 'string' ? body.revisedInvocationId : '',
        assumptionSummary: typeof body.assumptionSummary === 'string' ? body.assumptionSummary : '',
      });
      json({ ok: true, comparison }, 201);
      return true;
    }

    if (cmpMatch && method === 'GET') {
      const ownerId = resolveOwnerId(req);
      const svc = runtime.getService(cmpMatch.serviceId);
      const { page, pageSize } = parsePagination(deps.url);
      if (ownerId && svc?.ownerId === ownerId) {
        const all = runtime.listComparisons(cmpMatch.serviceId);
        json({ ok: true, data: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, pageSize }, 200);
        return true;
      }
      const auth = runtime.authenticateCallerToken(extractBearer(req), 'read', audience);
      if (!auth || auth.service.serviceId !== cmpMatch.serviceId) {
        sendErr(json, 403, 'SERVICE_ACCESS_REVOKED', 'Not authorized to view comparisons.');
        return true;
      }
      const all = runtime.listComparisons(cmpMatch.serviceId, auth.grant.callerId);
      json({ ok: true, data: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, pageSize }, 200);
      return true;
    }

    const svcOneMatch = matchPath('/api/v1/job-services/:serviceId', path);
    if (svcOneMatch && method === 'GET') {
      const ownerId = resolveOwnerId(req);
      const svc = runtime.getService(svcOneMatch.serviceId);
      if (!svc) {
        sendErr(json, 403, 'SERVICE_ACCESS_REVOKED', 'Not authorized to view this service.');
        return true;
      }
      if (ownerId && svc.ownerId === ownerId) {
        const revisions = runtime.listRevisions(svc.serviceId);
        const activeRev = revisions.find((r) => r.revisionId === svc.activeRevisionId);
        const descriptor = activeRev ? runtime.getPublicDescriptor(svc.serviceId) : null;
        json(
          {
            ok: true,
            service: svc,
            paused: svc.paused,
            revisions,
            descriptor,
            formSchema: activeRev ? buildServiceInputFormSchema(activeRev.contract) : null,
            mcpTool: descriptor ? buildServiceMcpToolSchema(descriptor) : null,
          },
          200,
        );
        return true;
      }
      const auth = runtime.authenticateCallerToken(extractBearer(req), 'read', audience);
      if (!auth || auth.service.serviceId !== svc.serviceId) {
        sendErr(json, 403, 'SERVICE_ACCESS_REVOKED', 'Not authorized to view this service.');
        return true;
      }
      const descriptor = runtime.getPublicDescriptor(svc.serviceId);
      const activeRev = runtime.listRevisions(svc.serviceId).find((r) => r.revisionId === svc.activeRevisionId)!;
      json(
        {
          ok: true,
          paused: svc.paused,
          descriptor,
          formSchema: buildServiceInputFormSchema(activeRev.contract),
          mcpTool: buildServiceMcpToolSchema(descriptor),
        },
        200,
      );
      return true;
    }
  } catch (err) {
    if (err instanceof JobServiceError) {
      sendErr(json, err.status, err.code, err.message);
      return true;
    }
    sendErr(json, 500, 'JOB_SERVICES_INTERNAL_ERROR', 'Service request failed.');
    return true;
  }

  sendErr(json, 404, 'JOB_SERVICES_NOT_FOUND', `Unknown Job Services route: ${method} ${path}`);
  return true;
}
