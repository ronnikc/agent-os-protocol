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
  type JobDefinitionContract,
  type JobServiceRunnerBinding,
  type JobServiceSkillRevision,
} from '@agent-os-protocol/protocol-core';
import { JobServiceError, type JobServicesRuntime } from '@agent-os/lobby-server';
import { isActionableTrial, normalizeTrialWorkspaceKey, type JobTrialsService } from '../job-trials-service.js';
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
  operator?: OperatorRequestCheck;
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

  try {
    if (path === '/api/job-services' && method === 'GET') {
      const data = deps.runtime.listServices({ ownerId: deps.ownerId, workspaceKey: wsKey });
      sendJson(res, { ok: true, data, total: data.length }, 200, req);
      return true;
    }

    if (path === '/api/job-services' && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Sharing a Job Trial as a service')) return true;
      const body = await readJson();
      const trialId = typeof body.sourceTrialId === 'string' ? body.sourceTrialId.trim() : '';
      if (!trialId) {
        throw new JobServiceError('INVALID_TRIAL_ID', 'sourceTrialId is required.', 400);
      }
      const trial = deps.jobTrials.getRun(trialId, wsDir);
      const actionable = isActionableTrial(trial);
      if (!actionable || !trial.selection.winner) {
        throw new JobServiceError(
          'TRIAL_NOT_ACTIONABLE',
          `Trial "${trialId}" is not eligible to share as a service (must be fresh, completed, measured with a unique winner).`,
          409,
        );
      }
      const winner = trial.selection.winner;
      const runnerBinding = (body.runnerBinding && typeof body.runnerBinding === 'object'
        ? body.runnerBinding
        : {
            kind: 'loopback-openai-runner',
            targetLabel: `Owner Trial Winner (${winner.provider}:${winner.model})`,
            endpointOrigin: typeof body.endpointOrigin === 'string' ? body.endpointOrigin : undefined,
          }) as JobServiceRunnerBinding;

      const created = deps.runtime.createServiceFromTrial({
        ownerId: deps.ownerId,
        workspaceKey: wsKey,
        slug: typeof body.slug === 'string' ? body.slug : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        sourceTrialId: trial.trialId,
        trialActionable: true,
        contract: trial.contract,
        runnerBinding,
        model: {
          provider: winner.provider,
          model: winner.model,
          ...(typeof body.modelRevision === 'string' && body.modelRevision.trim() ? { modelRevision: body.modelRevision.trim() } : {}),
        },
        skillRevisions: Array.isArray(body.skillRevisions) ? (body.skillRevisions as JobServiceSkillRevision[]) : undefined,
        allowedTools: Array.isArray(body.allowedTools) ? (body.allowedTools as string[]) : undefined,
        spendCapPerCallUsd: body.spendCapPerCallUsd as number,
        spendCapDailyUsd: body.spendCapDailyUsd as number,
        dataDestinationLabel:
          typeof body.dataDestinationLabel === 'string' && body.dataDestinationLabel.trim()
            ? body.dataDestinationLabel.trim()
            : runnerBinding.targetLabel,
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
      const latestContract = deps.runtime.listRevisions(serviceId)[0]?.contract;
      const contract = (body.contract && typeof body.contract === 'object' ? body.contract : latestContract) as JobDefinitionContract;
      const revision = deps.runtime.stageRevision({
        serviceId,
        ownerId: deps.ownerId,
        sourceTrialId: typeof body.sourceTrialId === 'string' ? body.sourceTrialId : undefined,
        contract,
        runnerBinding: body.runnerBinding as JobServiceRunnerBinding | undefined,
        model: body.model as { provider: string; model: string; modelRevision?: string },
        skillRevisions: Array.isArray(body.skillRevisions) ? (body.skillRevisions as JobServiceSkillRevision[]) : undefined,
        allowedTools: Array.isArray(body.allowedTools) ? (body.allowedTools as string[]) : undefined,
      });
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
      const resolution = body.resolution === 'mark_aborted' ? 'mark_aborted' : 'mark_failed';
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
        callerId: typeof body.callerId === 'string' ? body.callerId : '',
        callerLabel: typeof body.callerLabel === 'string' ? body.callerLabel : undefined,
        scopes: Array.isArray(body.scopes) ? (body.scopes as Array<'form' | 'mcp'>) : undefined,
      });
      sendJson(res, { ok: true, ...issued }, 201, req);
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
      const auth = deps.runtime.authenticateCallerToken(token, 'form');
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
        const auth = deps.runtime.authenticateCallerToken(token, 'form');
        if (!auth || auth.service.serviceId !== decodeURIComponent(cmpMatch.serviceId)) {
          sendErr(ctx, 403, 'SERVICE_ACCESS_REVOKED', 'Caller is not authorized or grant has been revoked.');
          return true;
        }
        callerId = auth.grant.callerId;
      } else if (refuseWithoutOperator(ctx, deps.operator, 'Recording a Job Service comparison')) {
        return true;
      }
      const body = await readJson();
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
    if (err instanceof JobServiceError) {
      sendErr(ctx, err.status, err.code, err.message);
      return true;
    }
    sendErr(ctx, 500, 'JOB_SERVICES_INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
    return true;
  }

  sendErr(ctx, 404, 'JOB_SERVICES_NOT_FOUND', `Unknown Job Services route: ${method} ${path}`);
  return true;
}
