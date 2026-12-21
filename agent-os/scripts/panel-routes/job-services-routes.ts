// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Reusable Agent Services (`v5.6.0` / Sprint `37.4.6`):
 *   - `GET  /api/job-services`
 *   - `POST /api/job-services`                           (operator-gated)
 *   - `GET  /api/job-services/:serviceId`
 *   - `POST /api/job-services/:serviceId/validate`       (operator-gated)
 *   - `POST /api/job-services/:serviceId/promote`        (operator-gated)
 *   - `POST /api/job-services/:serviceId/pause`          (narrowing brake: open on loopback)
 *   - `GET  /api/job-services/:serviceId/grants`
 *   - `POST /api/job-services/:serviceId/grants`         (operator-gated)
 *   - `POST /api/job-services/:serviceId/grants/:grantId/revoke` (narrowing brake: open on loopback)
 *   - `POST /api/job-services/:serviceId/invoke`         (caller bearer grant token required!)
 *   - `GET  /api/job-services/:serviceId/invocations`
 *   - `POST /api/job-services/:serviceId/comparisons`
 *   - `GET  /api/job-services/:serviceId/comparisons`
 *
 * Security invariants:
 *   - Loopback Host/Origin guard (`403 JOB_SERVICES_LOOPBACK_REQUIRED`)
 *   - Hosted surface denied strictly BEFORE `parseBody()` (`403 JOB_SERVICES_HOSTED_DENIED`)
 *   - Strict JSON (`400`), body size (`413`), workspace pinning (`403`)
 *   - Paired operator required on owner mutations; pause & revoke remain open narrowing brakes.
 *   - Caller invocations ALWAYS require a valid non-revoked bearer grant token.
 */

import {
  buildServiceInputFormSchema,
  buildServiceMcpToolSchema,
  type ExecutionSurface,
} from '@agent-os-protocol/protocol-core';
import { JobServiceError, type JobServicesRuntime } from '@agent-os/lobby-server';
import { JobTrialsError, normalizeTrialWorkspaceKey, type JobTrialsService } from '../job-trials-service.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export const JOB_SERVICES_HOSTED_DENIED_CODE = 'JOB_SERVICES_HOSTED_DENIED' as const;
export const JOB_SERVICES_LOOPBACK_REQUIRED_CODE = 'JOB_SERVICES_LOOPBACK_REQUIRED' as const;

export interface LocalJobServicesRouteDeps {
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  jobTrials: JobTrialsService;
  runtime: JobServicesRuntime;
  ownerId: string;
  operator?: OperatorRequestCheck & { hasOperatorSession?: (req: PanelRouteContext['req']) => boolean };
  callerOrigin?: string;
}

function sendErr(ctx: PanelRouteContext, status: number, code: string, error: string): void {
  ctx.sendJson(ctx.res, { ok: false, code, error }, status, ctx.req);
}

function extractBearer(req: PanelRouteContext['req']): string {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m ? m[1].trim() : '';
}

const FORBIDDEN_TOKEN_QUERY_KEYS = ['token', 'grant', 'bearer', 'invitationcode', 'code', 'access_token'];
function hasForbiddenTokenQuery(reqUrl?: string): boolean {
  if (!reqUrl || !reqUrl.includes('?')) return false;
  const u = new URL(reqUrl, 'http://127.0.0.1');
  for (const key of u.searchParams.keys()) {
    if (FORBIDDEN_TOKEN_QUERY_KEYS.includes(key.toLowerCase())) return true;
  }
  return false;
}

export async function handleLocalJobServicesRoutes(
  ctx: PanelRouteContext,
  deps: LocalJobServicesRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  if (!path.startsWith('/api/job-services')) return false;

  // Hosted surface denied STRICTLY BEFORE parseBody() or any state touch.
  const surface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendErr(ctx, 403, JOB_SERVICES_HOSTED_DENIED_CODE, 'Local Job Services management is disabled on the hosted surface.');
    return true;
  }

  // Loopback Origin / Host guard on every mutation.
  if (method !== 'GET' && !isAllowedLocalMutation(req)) {
    sendErr(ctx, 403, JOB_SERVICES_LOOPBACK_REQUIRED_CODE, 'Cross-origin or non-loopback requests are blocked on Job Services routes.');
    return true;
  }

  if (hasForbiddenTokenQuery(req.url)) {
    sendErr(ctx, 403, 'TOKEN_QUERY_FORBIDDEN', 'Pass bearer tokens and invitation codes in headers or POST body, never in URL query strings.');
    return true;
  }

  const wsDir = deps.getActiveWorkspaceDir();
  const wsKey = normalizeTrialWorkspaceKey(wsDir);

  const readJson = async (): Promise<Record<string, unknown>> => {
    const body = await parseBody(req);
    if (body.__invalid_json === true) {
      throw new JobServiceError('JOB_SERVICES_INVALID_JSON', 'Request body is not valid JSON.', 400);
    }
    if (body.__body_too_large === true) {
      throw new JobServiceError('JOB_SERVICES_BODY_TOO_LARGE', 'Request body exceeds size limit.', 413);
    }
    if (typeof body.workspaceDir === 'string' && body.workspaceDir.trim()) {
      if (normalizeTrialWorkspaceKey(body.workspaceDir) !== wsKey) {
        throw new JobServiceError('JOB_SERVICES_WORKSPACE_PINNED', 'workspaceDir must match the active Panel workspace.', 403);
      }
    }
    return body;
  };

  function binding(body: Record<string, unknown>) {
    const trialId = typeof body.sourceTrialId === 'string' ? body.sourceTrialId.trim() : '';
    if (!trialId || ['endpointOrigin', 'runnerBinding', 'contract', 'model', 'modelRevision', 'skillRevisions', 'allowedTools']
      .some(key => key in body)) {
      throw new JobServiceError('MEASURED_TRIAL_REQUIRED', 'Supply only a measured trial ID for the execution binding.', 400);
    }
    return deps.jobTrials.serviceBinding(trialId, wsDir);
  }

  try {
    if (path === '/api/job-services/caller-config') {
      res.setHeader('Cache-Control', 'no-store');
      if (method === 'GET') {
        if (!isAllowedLocalMutation(req) || !deps.operator?.hasOperatorSession?.(req)) {
          sendErr(ctx, 403, 'OWNER_AUTH_REQUIRED', 'Use a paired owner session.');
          return true;
        }
        sendJson(res, { ok: true, config: deps.runtime.getCallerOriginConfig(), loopbackCallerOrigin: deps.callerOrigin ?? null }, 200, req);
        return true;
      }
      if (method === 'POST') {
        if (refuseWithoutOperator(ctx, deps.operator, 'Configuring self-hosted Job Service caller origin')) return true;
        const body = await readJson();
        const config = deps.runtime.configureCallerOrigin({
          ownerId: deps.ownerId,
          callerOrigin: typeof body.callerOrigin === 'string' ? body.callerOrigin : '',
          tlsVerified: body.tlsVerified === true,
          renewalNote: typeof body.renewalNote === 'string' ? body.renewalNote : undefined,
        });
        sendJson(res, { ok: true, config }, 200, req);
        return true;
      }
    }

    const id = /^\/api\/job-services\/([^/]+)/.exec(path)?.[1];
    if (id) {
      const service = deps.runtime.getService(decodeURIComponent(id));
      if (!service || service.ownerId !== deps.ownerId || service.workspaceKey !== wsKey) {
        throw new JobServiceError('SERVICE_NOT_FOUND', 'Service unavailable in this workspace.', 404);
      }
    }
    if (method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      // Browsers can omit Origin on same-origin GET. Keep the paired session and local checks.
      if (extractBearer(req) || !isAllowedLocalMutation(req) || !deps.operator?.hasOperatorSession?.(req)) {
        if (!id && path === '/api/job-services' && !extractBearer(req)) {
          sendJson(res, { ok: true, data: [], total: 0 }, 200, req);
        } else sendErr(ctx, 403, 'OWNER_AUTH_REQUIRED', 'Use a paired owner session or the separate caller port.');
        return true;
      }
    }
    if (path === '/api/job-services' && method === 'GET') {
      const data = deps.runtime.listServices({ ownerId: deps.ownerId, workspaceKey: wsKey });
      sendJson(res, { ok: true, data, total: data.length }, 200, req);
      return true;
    }

    if (path === '/api/job-services' && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Sharing a Job Trial as a service')) return true;
      const body = await readJson();
      const measured = binding(body);
      const created = deps.runtime.createServiceFromTrial({
        ownerId: deps.ownerId,
        workspaceKey: wsKey,
        slug: typeof body.slug === 'string' ? body.slug : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        ...measured,
        trialActionable: true,
        spendCapPerCallUsd: body.spendCapPerCallUsd as number,
        spendCapDailyUsd: body.spendCapDailyUsd as number,
        dataDestinationLabel: measured.runnerBinding.targetLabel,
      });
      sendJson(res, { ok: true, ...created }, 201, req);
      return true;
    }

    const revListMatch = matchRoute('/api/job-services/:serviceId/revisions', path);
    if (revListMatch && method === 'GET') {
      const serviceId = decodeURIComponent(revListMatch.serviceId);
      const svc = deps.runtime.getService(serviceId);
      if (!svc) {
        sendErr(ctx, 404, 'SERVICE_NOT_FOUND', `Service "${serviceId}" not found.`);
        return true;
      }
      const data = deps.runtime.listRevisions(serviceId);
      sendJson(res, { ok: true, data, total: data.length, activeRevisionId: svc.activeRevisionId }, 200, req);
      return true;
    }
    if (revListMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Staging a Job Service revision')) return true;
      const serviceId = decodeURIComponent(revListMatch.serviceId);
      const body = await readJson();
      const measured = binding(body);
      if (deps.runtime.listRevisions(serviceId)[0]?.contract.jobDefinitionId !== measured.contract.jobDefinitionId) {
        throw new JobServiceError('JOB_MISMATCH', 'Choose a trial for the same job.', 409);
      }
      const revision = deps.runtime.stageRevision({ serviceId, ownerId: deps.ownerId, ...measured });
      sendJson(res, { ok: true, revision }, 201, req);
      return true;
    }

    const revValMatch = matchRoute('/api/job-services/:serviceId/revisions/:revisionId/validate', path);
    if (revValMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Validating a Job Service revision')) return true;
      await readJson();
      const serviceId = decodeURIComponent(revValMatch.serviceId);
      const revisionId = decodeURIComponent(revValMatch.revisionId);
      const validationReport = await deps.runtime.validateRevision(serviceId, revisionId, deps.ownerId);
      sendJson(res, { ok: validationReport.infraOk && validationReport.comparatorPassed, revisionId, validationReport }, 200, req);
      return true;
    }

    const revPromMatch = matchRoute('/api/job-services/:serviceId/revisions/:revisionId/promote', path);
    if (revPromMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Promoting a Job Service revision')) return true;
      await readJson();
      const result = deps.runtime.promoteRevision(
        decodeURIComponent(revPromMatch.serviceId),
        decodeURIComponent(revPromMatch.revisionId),
        deps.ownerId,
      );
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    const rollbackMatch = matchRoute('/api/job-services/:serviceId/rollback', path);
    if (rollbackMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Rolling back a Job Service revision')) return true;
      const body = await readJson();
      const targetRevisionId = typeof body.targetRevisionId === 'string' && body.targetRevisionId.trim()
        ? body.targetRevisionId.trim()
        : undefined;
      const result = deps.runtime.rollbackService(decodeURIComponent(rollbackMatch.serviceId), deps.ownerId, targetRevisionId);
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    const resumeMatch = matchRoute('/api/job-services/:serviceId/resume', path);
    if (resumeMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Resuming a paused Job Service')) return true;
      await readJson();
      const service = deps.runtime.resumeService(decodeURIComponent(resumeMatch.serviceId), deps.ownerId);
      sendJson(res, { ok: true, service }, 200, req);
      return true;
    }

    const metricsMatch = matchRoute('/api/job-services/:serviceId/metrics', path);
    if (metricsMatch && method === 'GET') {
      const metrics = deps.runtime.getServiceMetrics(decodeURIComponent(metricsMatch.serviceId), deps.ownerId);
      sendJson(res, { ok: true, metrics }, 200, req);
      return true;
    }

    const resolveInvMatch = matchRoute('/api/job-services/:serviceId/invocations/:invocationId/resolve', path);
    if (resolveInvMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Reconciling an interrupted Job Service invocation')) return true;
      const body = await readJson();
      const resolution = body.resolution;
      if (resolution !== 'mark_aborted' && resolution !== 'mark_failed') {
        throw new JobServiceError('INVALID_RESOLUTION', 'Choose mark_aborted or mark_failed explicitly.', 400);
      }
      const invocation = deps.runtime.resolveInvocation({
        serviceId: decodeURIComponent(resolveInvMatch.serviceId),
        invocationId: decodeURIComponent(resolveInvMatch.invocationId),
        ownerId: deps.ownerId,
        resolution,
        note: typeof body.note === 'string' ? body.note : undefined,
      });
      sendJson(res, { ok: true, invocation }, 200, req);
      return true;
    }

    const validateMatch = matchRoute('/api/job-services/:serviceId/validate', path);
    if (validateMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Validating a Job Service revision')) return true;
      const body = await readJson();
      const serviceId = decodeURIComponent(validateMatch.serviceId);
      const revId =
        typeof body.revisionId === 'string' && body.revisionId.trim()
          ? body.revisionId.trim()
          : deps.runtime.listRevisions(serviceId)[0]?.revisionId;
      if (!revId) throw new JobServiceError('REVISION_NOT_FOUND', 'No revision found to validate.', 404);
      const validationReport = await deps.runtime.validateRevision(serviceId, revId, deps.ownerId);
      sendJson(
        res,
        { ok: validationReport.infraOk && validationReport.comparatorPassed, revisionId: revId, validationReport },
        200,
        req,
      );
      return true;
    }

    const promoteMatch = matchRoute('/api/job-services/:serviceId/promote', path);
    if (promoteMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Promoting a Job Service revision')) return true;
      const body = await readJson();
      const result = deps.runtime.promoteRevision(
        decodeURIComponent(promoteMatch.serviceId),
        typeof body.revisionId === 'string' ? body.revisionId.trim() : '',
        deps.ownerId,
      );
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    const pauseMatch = matchRoute('/api/job-services/:serviceId/pause', path);
    if (pauseMatch && method === 'POST') {
      // Narrowing brake: stays open on loopback without paired operator.
      await readJson();
      const service = deps.runtime.pauseService(decodeURIComponent(pauseMatch.serviceId), deps.ownerId);
      sendJson(res, { ok: true, service }, 200, req);
      return true;
    }

    const grantsMatch = matchRoute('/api/job-services/:serviceId/grants', path);
    if (grantsMatch && method === 'GET') {
      const grants = deps.runtime.listGrants(decodeURIComponent(grantsMatch.serviceId), deps.ownerId);
      sendJson(res, { ok: true, data: grants, total: grants.length }, 200, req);
      return true;
    }
    if (grantsMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Granting caller access to a Job Service')) return true;
      const body = await readJson();
      const issued = deps.runtime.grantCallerAccess({
        serviceId: decodeURIComponent(grantsMatch.serviceId),
        ownerId: deps.ownerId,
        tenantId: typeof body.tenantId === 'string' ? body.tenantId : undefined,
        callerId: typeof body.callerId === 'string' ? body.callerId : '',
        callerLabel: typeof body.callerLabel === 'string' ? body.callerLabel : undefined,
        scopes: body.scopes === undefined ? undefined : Array.isArray(body.scopes) ? (body.scopes as Array<'form' | 'mcp'>) : [],
        actions: body.actions === undefined ? undefined : Array.isArray(body.actions) ? (body.actions as Array<'form' | 'mcp' | 'read' | 'compare'>) : [],
        audience: typeof body.audience === 'string' ? body.audience : undefined,
        expiresAt: body.expiresAt === undefined ? undefined : typeof body.expiresAt === 'string' ? body.expiresAt : '',
        maxInvocations: body.maxInvocations === undefined ? undefined : typeof body.maxInvocations === 'number' ? body.maxInvocations : 0,
      });
      sendJson(res, { ok: true, ...issued }, 201, req);
      return true;
    }

    const rotateMatch = matchRoute('/api/job-services/:serviceId/grants/:grantId/rotate', path);
    if (rotateMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Rotating a Job Service caller grant')) return true;
      await readJson();
      const rotated = deps.runtime.rotateCallerGrant(
        decodeURIComponent(rotateMatch.serviceId),
        decodeURIComponent(rotateMatch.grantId),
        deps.ownerId,
      );
      sendJson(res, { ok: true, ...rotated }, 200, req);
      return true;
    }

    const invtMatch = matchRoute('/api/job-services/:serviceId/invitations', path);
    if (invtMatch && method === 'GET') {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const page = Number(u.searchParams.get('page') ?? '1');
      const pageSize = Number(u.searchParams.get('pageSize') ?? '20');
      const paged = deps.runtime.listInvitations(decodeURIComponent(invtMatch.serviceId), deps.ownerId, page, pageSize);
      sendJson(res, { ok: true, ...paged }, 200, req);
      return true;
    }
    if (invtMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Creating a scoped Job Service invitation')) return true;
      const body = await readJson();
      const issued = deps.runtime.createInvitation({
        serviceId: decodeURIComponent(invtMatch.serviceId),
        ownerId: deps.ownerId,
        tenantId: typeof body.tenantId === 'string' ? body.tenantId : undefined,
        callerId: typeof body.callerId === 'string' ? body.callerId : '',
        callerLabel: typeof body.callerLabel === 'string' ? body.callerLabel : undefined,
        actions: body.actions === undefined ? undefined : Array.isArray(body.actions) ? (body.actions as Array<'form' | 'mcp' | 'read' | 'compare'>) : [],
        audience: typeof body.audience === 'string' ? body.audience : '',
        expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : '',
        maxInvocations: typeof body.maxInvocations === 'number' ? body.maxInvocations : 0,
      });
      sendJson(res, { ok: true, ...issued }, 201, req);
      return true;
    }

    const invtRevokeMatch = matchRoute('/api/job-services/:serviceId/invitations/:invitationId/revoke', path);
    if (invtRevokeMatch && method === 'POST') {
      // Narrowing brake: stays open on loopback without paired operator.
      await readJson();
      const invitation = deps.runtime.revokeInvitation(
        decodeURIComponent(invtRevokeMatch.serviceId),
        decodeURIComponent(invtRevokeMatch.invitationId),
        deps.ownerId,
      );
      sendJson(res, { ok: true, invitation }, 200, req);
      return true;
    }

    const revokeMatch = matchRoute('/api/job-services/:serviceId/grants/:grantId/revoke', path);
    if (revokeMatch && method === 'POST') {
      // Narrowing brake: stays open on loopback without paired operator.
      await readJson();
      const grant = deps.runtime.revokeCallerAccess(
        decodeURIComponent(revokeMatch.serviceId),
        decodeURIComponent(revokeMatch.grantId),
        deps.ownerId,
      );
      sendJson(res, { ok: true, grant }, 200, req);
      return true;
    }

    const invokeMatch = matchRoute('/api/job-services/:serviceId/invoke', path);
    if (invokeMatch && method === 'POST') {
      const serviceId = decodeURIComponent(invokeMatch.serviceId);
      const token = extractBearer(req);
      if (!token) {
        sendErr(ctx, 401, 'CALLER_AUTH_REQUIRED', 'Bearer service grant token required.');
        return true;
      }
      const audience = String(req.headers['x-agent-os-audience'] ?? '').trim();
      const auth = deps.runtime.authenticateCallerToken(token, 'form', audience);
      if (!auth || auth.service.serviceId !== serviceId) {
        sendErr(ctx, 403, 'SERVICE_ACCESS_REVOKED', 'Caller is not authorized or grant has been revoked.');
        return true;
      }
      const body = await readJson();
      const result = await deps.runtime.invoke({
        serviceId,
        callerId: auth.grant.callerId,
        grantId: auth.grant.grantId,
        channel: 'form',
        audience,
        idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : '',
        input: body.input,
      });
      sendJson(res, result, result.idempotentReplay ? 200 : 201, req);
      return true;
    }

    const invMatch = matchRoute('/api/job-services/:serviceId/invocations', path);
    if (invMatch && method === 'GET') {
      const data = deps.runtime.listInvocations(decodeURIComponent(invMatch.serviceId));
      sendJson(res, { ok: true, data, total: data.length }, 200, req);
      return true;
    }

    const cmpMatch = matchRoute('/api/job-services/:serviceId/comparisons', path);
    if (cmpMatch && method === 'GET') {
      const data = deps.runtime.listComparisons(decodeURIComponent(cmpMatch.serviceId));
      sendJson(res, { ok: true, data, total: data.length }, 200, req);
      return true;
    }
    if (cmpMatch && method === 'POST') {
      const token = extractBearer(req);
      let callerId = deps.ownerId;
      if (token) {
        const auth = deps.runtime.authenticateCallerToken(token, 'compare', String(req.headers['x-agent-os-audience'] ?? '').trim());
        if (!auth || auth.service.serviceId !== decodeURIComponent(cmpMatch.serviceId)) {
          sendErr(ctx, 403, 'SERVICE_ACCESS_REVOKED', 'Caller is not authorized or grant has been revoked.');
          return true;
        }
        callerId = auth.grant.callerId;
      } else if (refuseWithoutOperator(ctx, deps.operator, 'Recording a Job Service comparison')) {
        return true;
      }
      const body = await readJson();
      if (!token) {
        const baseline = deps.runtime.listInvocations(decodeURIComponent(cmpMatch.serviceId))
          .find(row => row.invocationId === body.baselineInvocationId);
        if (!baseline) throw new JobServiceError('INVOCATION_NOT_FOUND', 'Unknown baseline.', 404);
        callerId = baseline.callerId;
      }
      const comparison = deps.runtime.createComparison({
        serviceId: decodeURIComponent(cmpMatch.serviceId),
        callerId,
        baselineInvocationId: typeof body.baselineInvocationId === 'string' ? body.baselineInvocationId : '',
        revisedInvocationId: typeof body.revisedInvocationId === 'string' ? body.revisedInvocationId : '',
        assumptionSummary: typeof body.assumptionSummary === 'string' ? body.assumptionSummary : '',
      });
      sendJson(res, { ok: true, comparison }, 201, req);
      return true;
    }

    const oneMatch = matchRoute('/api/job-services/:serviceId', path);
    if (oneMatch && method === 'GET') {
      const serviceId = decodeURIComponent(oneMatch.serviceId);
      const service = deps.runtime.getService(serviceId);
      if (!service) {
        sendErr(ctx, 404, 'SERVICE_NOT_FOUND', `Service "${serviceId}" not found.`);
        return true;
      }
      const revisions = deps.runtime.listRevisions(serviceId);
      const activeRev = revisions.find((r) => r.revisionId === service.activeRevisionId);
      const descriptor = activeRev ? deps.runtime.getPublicDescriptor(serviceId) : null;
      sendJson(
        res,
        {
          ok: true,
          service,
          callerOrigin: deps.callerOrigin,
          paused: service.paused,
          revisions,
          descriptor,
          formSchema: activeRev ? buildServiceInputFormSchema(activeRev.contract) : null,
          mcpTool: descriptor ? buildServiceMcpToolSchema(descriptor) : null,
        },
        200,
        req,
      );
      return true;
    }
  } catch (err) {
    if (err instanceof JobServiceError || err instanceof JobTrialsError) {
      sendErr(ctx, err.status, err.code, err.message);
      return true;
    }
    sendErr(ctx, 500, 'JOB_SERVICES_INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
    return true;
  }

  sendErr(ctx, 404, 'JOB_SERVICES_NOT_FOUND', `Unknown Job Services route: ${method} ${path}`);
  return true;
}
