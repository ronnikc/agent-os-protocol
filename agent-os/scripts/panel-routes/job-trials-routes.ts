// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Job Trials (`v5.5.0` / Sprint `37.4.5`):
 *   - `GET  /api/job-trials/fixtures`
 *   - `GET  /api/job-trials/runs`
 *   - `GET  /api/job-trials/runs/:trialId`
 *   - `POST /api/job-trials/evaluate-example`
 *   - `POST /api/job-trials/preflight`
 *   - `POST /api/job-trials/runs`                    (operator-gated)
 *   - `POST /api/job-trials/runs/:trialId/cancel`    (operator-gated)
 *   - `POST /api/job-trials/runs/:trialId/save-regression` (operator-gated)
 *   - `POST /api/job-trials/runs/:trialId/propose-routing` (operator-gated)
 *
 * Security invariants (aligned with `#686`):
 *   - Loopback Host/Origin guard (`403 JOB_TRIALS_LOOPBACK_REQUIRED`)
 *   - Hosted surface denied strictly BEFORE `parseBody()` or any state touch (`403 JOB_TRIALS_HOSTED_DENIED`)
 *   - Strict JSON (`400`), body size (`413`), unknown fields/query params (`400`), workspace pinning (`403`)
 *   - All mutating/measured/consent actions require the paired operator (`refuseWithoutOperator`)
 */

import { resolve } from 'node:path';
import {
  RELEASE_READINESS_JOB_ID,
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
  type ExecutionSurface,
  type JobTrialComparatorId,
  type JobTrialRankingCriterion,
} from '@agent-os-protocol/protocol-core';
import {
  JobTrialsError,
  normalizeTrialWorkspaceKey,
  type JobTrialCandidateConfig,
  type JobTrialsService,
  type PersistedJobTrialRecord,
} from '../job-trials-service.js';
import type { JobTrialDelegationManager } from '../job-trials-delegation.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export const JOB_TRIALS_HOSTED_DENIED_CODE = 'JOB_TRIALS_HOSTED_DENIED' as const;
export const JOB_TRIALS_LOOPBACK_REQUIRED_CODE = 'JOB_TRIALS_LOOPBACK_REQUIRED' as const;
export const JOB_TRIALS_INVALID_JSON_CODE = 'JOB_TRIALS_INVALID_JSON' as const;
export const JOB_TRIALS_BODY_TOO_LARGE_CODE = 'JOB_TRIALS_BODY_TOO_LARGE' as const;
export const JOB_TRIALS_INVALID_REQUEST_CODE = 'JOB_TRIALS_INVALID_REQUEST' as const;
export const JOB_TRIALS_WORKSPACE_PINNED_CODE = 'JOB_TRIALS_WORKSPACE_PINNED' as const;

export interface JobTrialsRouteDeps {
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  service: JobTrialsService;
  delegations?: JobTrialDelegationManager;
  operator?: OperatorRequestCheck;
}

const VALID_COMPARATORS = new Set<string>([
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
  RELEASE_READINESS_JOB_ID,
]);
const VALID_RANKING = new Set<string>(['quality', 'cost', 'latency']);

function sendError(ctx: PanelRouteContext, status: number, code: string, error: string): void {
  ctx.sendJson(ctx.res, { ok: false, code, error }, status, ctx.req);
}

function assertAllowedKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const allowSet = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!allowSet.has(key)) {
      throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, `Unknown request field "${key}".`, 400);
    }
  }
}

function assertAllowedQuery(url: URL, allowed: readonly string[]): void {
  const allowSet = new Set(allowed);
  for (const key of url.searchParams.keys()) {
    if (!allowSet.has(key)) {
      throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, `Unknown query parameter "${key}".`, 400);
    }
  }
}

function parseComparatorId(raw: unknown): JobTrialComparatorId {
  const id = raw === undefined ? SUPPLIER_QUOTE_COMPARISON_JOB_ID : String(raw);
  if (!VALID_COMPARATORS.has(id)) {
    throw new JobTrialsError(
      JOB_TRIALS_INVALID_REQUEST_CODE,
      `Unknown comparatorId "${id}". Expected one of: ${Array.from(VALID_COMPARATORS).join(', ')}.`,
      400,
    );
  }
  return id as JobTrialComparatorId;
}

function parseInput(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, 'Expected a job input object.', 400);
  }
  return raw as Record<string, unknown>;
}

function parseRanking(raw: unknown): JobTrialRankingCriterion[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((x) => typeof x === 'string' && VALID_RANKING.has(x))) {
    throw new JobTrialsError(
      JOB_TRIALS_INVALID_REQUEST_CODE,
      'rankingOrder must be a non-empty array of "quality" | "cost" | "latency".',
      400,
    );
  }
  return raw as JobTrialRankingCriterion[];
}

function parseCandidates(raw: unknown): JobTrialCandidateConfig[] {
  if (!Array.isArray(raw)) {
    throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, 'candidates must be an array.', 400);
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, `candidates[${idx}] must be an object.`, 400);
    }
    const c = item as Record<string, unknown>;
    if (typeof c.provider !== 'string' || !c.provider.trim() || typeof c.model !== 'string' || !c.model.trim() || typeof c.baseUrl !== 'string' || !c.baseUrl.trim()) {
      throw new JobTrialsError(
        JOB_TRIALS_INVALID_REQUEST_CODE,
        `candidates[${idx}] requires non-empty string provider, model, and baseUrl.`,
        400,
      );
    }
    if (c.agentId !== undefined && (typeof c.agentId !== 'string' || !c.agentId.trim() || c.agentId.length > 128)) {
      throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, 'Invalid agent ID.', 400);
    }
    if (c.apiKeyEnv !== undefined || c.verifiedManagedArtifactId !== undefined) {
      throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, 'Use configured Feast credentials and server-verified identities.', 400);
    }
    return {
      ...(typeof c.agentId === 'string' ? { agentId: c.agentId.trim() } : {}),
      ...(typeof c.candidateId === 'string' ? { candidateId: c.candidateId } : {}),
      ...(typeof c.label === 'string' ? { label: c.label } : {}),
      provider: c.provider.trim(),
      model: c.model.trim(),
      baseUrl: c.baseUrl.trim(),
      ...(typeof c.candidateRevision === 'string' ? { candidateRevision: c.candidateRevision.trim() } : {}),
      ...(typeof c.estimatedCostPerRunUsd === 'number' || c.estimatedCostPerRunUsd === null
        ? { estimatedCostPerRunUsd: c.estimatedCostPerRunUsd }
        : {}),
    };
  });
}

export async function handleJobTrialsRoutes(
  ctx: PanelRouteContext,
  deps: JobTrialsRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, sendJson, parseBody, matchRoute } = ctx;
  if (
    path !== '/api/job-trials' &&
    !path.startsWith('/api/job-trials/') &&
    path !== '/api/job-definitions' &&
    !path.startsWith('/api/job-definitions/')
  ) return false;

  // 1) Hosted surface denied strictly BEFORE reading body or touching state.
  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendError(ctx, 403, JOB_TRIALS_HOSTED_DENIED_CODE, 'Job Trials are disabled on hosted surfaces.');
    return true;
  }

  // 2) Loopback Host/Origin guard on all routes (including GET).
  if (!ctx.isAllowedLocalMutation(req)) {
    sendError(ctx, 403, JOB_TRIALS_LOOPBACK_REQUIRED_CODE, 'Cross-origin or non-loopback requests are blocked on Job Trials routes.');
    return true;
  }

  const activeWs = resolve(deps.getActiveWorkspaceDir());

  const readPinnedBody = async (allowedKeys: readonly string[]): Promise<Record<string, unknown>> => {
    const body = await parseBody(req);
    if (body.__invalid_json === true) {
      throw new JobTrialsError(JOB_TRIALS_INVALID_JSON_CODE, 'Request body is not valid JSON.', 400);
    }
    if (body.__body_too_large === true) {
      throw new JobTrialsError(JOB_TRIALS_BODY_TOO_LARGE_CODE, 'Request body is too large.', 413);
    }
    if (
      body.workspaceDir !== undefined &&
      (typeof body.workspaceDir !== 'string' ||
        normalizeTrialWorkspaceKey(body.workspaceDir) !== normalizeTrialWorkspaceKey(activeWs))
    ) {
      throw new JobTrialsError(
        JOB_TRIALS_WORKSPACE_PINNED_CODE,
        'Job Trials are pinned to the Panel active workspace.',
        403,
      );
    }
    assertAllowedKeys(body, allowedKeys);
    return body;
  };

  try {
    const queryWs = url.searchParams.get('workspaceDir');
    if (queryWs !== null && normalizeTrialWorkspaceKey(queryWs) !== normalizeTrialWorkspaceKey(activeWs)) {
      throw new JobTrialsError(JOB_TRIALS_WORKSPACE_PINNED_CODE, 'Job Trials reads are pinned to the active workspace.', 403);
    }

    if ((path === '/api/job-definitions' || path.startsWith('/api/job-definitions/')) &&
        refuseWithoutOperator(ctx, deps.operator, 'Managing local job definitions')) return true;

    // -- Sprint 37.6.5: declarative v2.0 job definitions (/api/job-definitions*) --
    if ((path === '/api/job-definitions' && method === 'GET') ||
        (path === '/api/job-definitions/list' && method === 'POST')) {
      // Same-origin browser GETs can omit Origin. The UI uses POST to retain the full operator check.
      if (method === 'POST') await readPinnedBody(['workspaceDir']);
      assertAllowedQuery(url, ['page', 'page_size', 'workspaceDir']);
      const items = deps.service.listDeclarativeJobDefinitions(activeWs);
      const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
      const pageSize = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get('page_size') ?? '20', 10) || 20));
      const start = (page - 1) * pageSize;
      sendJson(res, { ok: true, data: items.slice(start, start + pageSize), total: items.length, page, page_size: pageSize }, 200, req);
      return true;
    }

    if (path === '/api/job-definitions' && method === 'POST') {
      const body = await readPinnedBody(['workspaceDir', 'definition']);
      const result = deps.service.createDeclarativeJobDefinition(activeWs, body.definition);
      sendJson(res, result, result.ok ? 201 : 400, req);
      return true;
    }

    const jdRevMatch = matchRoute('/api/job-definitions/:id/revisions', path);
    if (jdRevMatch && method === 'GET') {
      assertAllowedQuery(url, ['workspaceDir']);
      const revisions = deps.service.listDeclarativeJobRevisions(activeWs, decodeURIComponent(jdRevMatch.id));
      sendJson(res, { ok: true, data: revisions, total: revisions.length }, 200, req);
      return true;
    }
    if (jdRevMatch && method === 'POST') {
      const body = await readPinnedBody(['workspaceDir', 'expectedParentRevision', 'definition']);
      if (typeof body.expectedParentRevision !== 'string' || !body.expectedParentRevision.trim()) {
        throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, 'expectedParentRevision is required.', 400);
      }
      const result = deps.service.addDeclarativeJobRevision(
        activeWs,
        decodeURIComponent(jdRevMatch.id),
        body.definition,
        body.expectedParentRevision.trim(),
      );
      sendJson(res, result, result.ok ? 201 : 400, req);
      return true;
    }

    const jdValMatch = matchRoute('/api/job-definitions/:id/validate', path);
    if (jdValMatch && method === 'POST') {
      const body = await readPinnedBody(['workspaceDir', 'definition']);
      const result = deps.service.validateAndPreviewDeclarativeJobDefinition(body.definition);
      sendJson(res, result, result.ok ? 200 : 400, req);
      return true;
    }

    if (path === '/api/job-trials/fixtures' && method === 'GET') {
      assertAllowedQuery(url, ['workspaceDir']);
      sendJson(res, { ok: true, workspaceDir: activeWs, fixtures: deps.service.getFixtures() }, 200, req);
      return true;
    }

    if (path === '/api/job-trials/runs' && method === 'GET') {
      assertAllowedQuery(url, ['workspaceDir', 'page', 'page_size']);
      const all = deps.service.listRuns(activeWs);
      const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
      const pageSize = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get('page_size') ?? '20', 10) || 20));
      const start = (page - 1) * pageSize;
      sendJson(
        res,
        { ok: true, data: all.slice(start, start + pageSize), total: all.length, page, page_size: pageSize },
        200,
        req,
      );
      return true;
    }

    if (path === '/api/job-trials/evaluate-example' && method === 'POST') {
      const body = await readPinnedBody(['workspaceDir', 'comparatorId', 'requireDeliveryTimes', 'useRevisedA']);
      const result = deps.service.evaluateExample({
        comparatorId: parseComparatorId(body.comparatorId),
        requireDeliveryTimes: body.requireDeliveryTimes === true,
        useRevisedA: body.useRevisedA === true,
      });
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    if (path === '/api/job-trials/preflight' && method === 'POST') {
      const body = await readPinnedBody([
        'workspaceDir',
        'comparatorId',
        'definitionSha256',
        'requireDeliveryTimes',
        'input',
        'candidates',
        'savingsPerAcceptedReportUsd',
        'role',
        'inputClass',
      ]);
      if ((body.comparatorId === 'declarative-v2' || parseCandidates(body.candidates).some(c => c.agentId)) && refuseWithoutOperator(ctx, deps.operator, 'Checking a saved definition')) return true;
      const result = await deps.service.preflightMeasuredTrial({
        input: parseInput(body.input),
        workspaceDir: activeWs,
        comparatorId: body.comparatorId === 'declarative-v2' ? 'declarative-v2' : parseComparatorId(body.comparatorId),
        definitionSha256: typeof body.definitionSha256 === 'string' ? body.definitionSha256 : undefined,
        requireDeliveryTimes: body.requireDeliveryTimes === true,
        candidates: parseCandidates(body.candidates),
        savingsPerAcceptedReportUsd:
          typeof body.savingsPerAcceptedReportUsd === 'number' ? body.savingsPerAcceptedReportUsd : null,
        role: typeof body.role === 'string' ? body.role : undefined,
        inputClass: typeof body.inputClass === 'string' ? body.inputClass : undefined,
      });
      sendJson(res, result, result.ok ? 200 : 400, req);
      return true;
    }

    if (path === '/api/job-trials/runs' && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Running a measured Job Trial')) return true;
      const body = await readPinnedBody([
        'workspaceDir',
        'comparatorId',
        'definitionSha256',
        'requireDeliveryTimes',
        'input',
        'candidates',
        'rankingOrder',
        'background',
        'savingsPerAcceptedReportUsd',
        'role',
        'inputClass',
      ]);
      let publish!: (trial: PersistedJobTrialRecord) => void;
      const started = new Promise<PersistedJobTrialRecord>((resolve) => { publish = resolve; });
      const work = deps.service.runMeasuredTrial({
        onStarted: publish,
        workspaceDir: activeWs,
        comparatorId: body.comparatorId === 'declarative-v2' ? 'declarative-v2' : parseComparatorId(body.comparatorId),
        definitionSha256: typeof body.definitionSha256 === 'string' ? body.definitionSha256 : undefined,
        requireDeliveryTimes: body.requireDeliveryTimes === true,
        input: parseInput(body.input),
        candidates: parseCandidates(body.candidates),
        rankingOrder: parseRanking(body.rankingOrder),
        savingsPerAcceptedReportUsd:
          typeof body.savingsPerAcceptedReportUsd === 'number' ? body.savingsPerAcceptedReportUsd : null,
        role: typeof body.role === 'string' ? body.role : undefined,
        inputClass: typeof body.inputClass === 'string' ? body.inputClass : undefined,
      });
      const record = body.background === true ? await Promise.race([started, work]) : await work;
      sendJson(res, { ok: true, trial: record }, record.status === 'running' ? 202 : 201, req);
      return true;
    }

    const cancelMatch = matchRoute('/api/job-trials/runs/:trialId/cancel', path);
    if (cancelMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Cancelling a Job Trial')) return true;
      await readPinnedBody(['workspaceDir']);
      const trial = deps.service.cancelTrial(decodeURIComponent(cancelMatch.trialId), activeWs);
      deps.delegations?.revokeTrial(trial.trialId, activeWs);
      sendJson(res, { ok: true, trial }, 200, req);
      return true;
    }

    const regMatch = matchRoute('/api/job-trials/runs/:trialId/save-regression', path);
    if (regMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Saving a Job Trial regression case')) return true;
      const body = await readPinnedBody(['workspaceDir', 'note']);
      const regression = deps.service.saveRegressionCase({
        trialId: decodeURIComponent(regMatch.trialId),
        workspaceDir: activeWs,
        note: typeof body.note === 'string' ? body.note : undefined,
      });
      sendJson(res, { ok: true, regression }, 201, req);
      return true;
    }

    const routePropMatch = matchRoute('/api/job-trials/runs/:trialId/propose-routing', path);
    if (routePropMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Proposing a routing update from a Job Trial')) return true;
      const body = await readPinnedBody(['workspaceDir', 'taskCategory', 'expectedJobDefinitionSha256']);
      const taskCategory = typeof body.taskCategory === 'string' ? body.taskCategory.trim() : '';
      if (!taskCategory) {
        throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, 'taskCategory is required.', 400);
      }
      const resProp = deps.service.proposeRoutingFromTrial({
        trialId: decodeURIComponent(routePropMatch.trialId),
        workspaceDir: activeWs,
        taskCategory,
        expectedJobDefinitionSha256:
          typeof body.expectedJobDefinitionSha256 === 'string' ? body.expectedJobDefinitionSha256 : undefined,
      });
      if (!resProp.ok) {
        sendError(ctx, 409, resProp.code, resProp.error);
        return true;
      }
      sendJson(res, { ok: true, proposal: resProp.proposal }, 200, req);
      return true;
    }

    const runMatch = matchRoute('/api/job-trials/runs/:trialId', path);
    if (runMatch && method === 'GET') {
      assertAllowedQuery(url, ['workspaceDir']);
      const trial = deps.service.getRun(decodeURIComponent(runMatch.trialId), activeWs);
      sendJson(res, { ok: true, trial }, 200, req);
      return true;
    }

    // ── v5.5.0 PR 3: Paused-by-default draft_report delegation ──
    if (path === '/api/job-trials/delegations' && method === 'GET') {
      assertAllowedQuery(url, ['workspaceDir']);
      const list = deps.delegations ? deps.delegations.listDelegations(activeWs) : [];
      const exceptions = deps.delegations ? deps.delegations.listExceptions(activeWs) : [];
      sendJson(res, { ok: true, data: list, total: list.length, exceptions }, 200, req);
      return true;
    }

    if (path === '/api/job-trials/delegations' && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Creating a delegated draft report')) return true;
      if (!deps.delegations) {
        sendError(ctx, 501, 'DELEGATION_UNAVAILABLE', 'Job Trial delegations are not configured on this Panel.');
        return true;
      }
      const body = await readPinnedBody([
        'workspaceDir',
        'trialId',
        'name',
        'cronExpression',
        'spendCapUsd',
        'maxToolTurns',
        'allowedTools',
      ]);
      if (typeof body.trialId !== 'string' || !body.trialId.trim()) {
        throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, 'trialId is required.', 400);
      }
      const delegation = deps.delegations.createDelegation({
        trialId: body.trialId.trim(),
        workspaceDir: activeWs,
        name: typeof body.name === 'string' ? body.name : undefined,
        cronExpression: typeof body.cronExpression === 'string' ? body.cronExpression : undefined,
        spendCapUsd: body.spendCapUsd as number,
        maxToolTurns: body.maxToolTurns as number,
        allowedTools: body.allowedTools as string[],
      });
      sendJson(res, { ok: true, delegation }, 201, req);
      return true;
    }

    const delActMatch = matchRoute('/api/job-trials/delegations/:delegationId/activate', path);
    if (delActMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Activating a recurring Job Trial draft report')) return true;
      if (!deps.delegations) {
        sendError(ctx, 501, 'DELEGATION_UNAVAILABLE', 'Job Trial delegations are not configured.');
        return true;
      }
      await readPinnedBody(['workspaceDir']);
      const delegation = deps.delegations.activateDelegation(decodeURIComponent(delActMatch.delegationId), activeWs);
      sendJson(res, { ok: true, delegation }, 200, req);
      return true;
    }

    const delPauseMatch = matchRoute('/api/job-trials/delegations/:delegationId/pause', path);
    if (delPauseMatch && method === 'POST') {
      // Narrowing brake: stays open to local loopback without operator secret.
      if (!deps.delegations) {
        sendError(ctx, 501, 'DELEGATION_UNAVAILABLE', 'Job Trial delegations are not configured.');
        return true;
      }
      await readPinnedBody(['workspaceDir']);
      const delegation = deps.delegations.pauseDelegation(decodeURIComponent(delPauseMatch.delegationId), activeWs);
      sendJson(res, { ok: true, delegation }, 200, req);
      return true;
    }

    const delRunMatch = matchRoute('/api/job-trials/delegations/:delegationId/run', path);
    if (delRunMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Running a delegated Job Trial draft report')) return true;
      if (!deps.delegations) {
        sendError(ctx, 501, 'DELEGATION_UNAVAILABLE', 'Job Trial delegations are not configured.');
        return true;
      }
      const body = await readPinnedBody(['workspaceDir', 'occurrenceKey']);
      if (typeof body.occurrenceKey !== 'string' || !body.occurrenceKey.trim() ||
          body.occurrenceKey.length > 160 || body.occurrenceKey.trim().startsWith('cron:')) {
        throw new JobTrialsError(JOB_TRIALS_INVALID_REQUEST_CODE, 'Supply a stable manual occurrence key.', 400);
      }
      const result = await deps.delegations.runOccurrence({
        delegationId: decodeURIComponent(delRunMatch.delegationId),
        workspaceDir: activeWs,
        occurrenceKey: body.occurrenceKey.trim(),
        triggerKind: 'manual',
      });
      if (!result.ok) {
        const status = ['DELEGATION_REVOKED', 'DELEGATION_PAUSED', 'JOB_TRIAL_STALE',
          'OCCURRENCE_IN_PROGRESS', 'RECONCILIATION_REQUIRED'].includes(result.code) ? 409 : 422;
        sendJson(res, result, status, req);
        return true;
      }
      sendJson(res, result, result.idempotentReplay ? 200 : 201, req);
      return true;
    }

    const delOneMatch = matchRoute('/api/job-trials/delegations/:delegationId', path);
    if (delOneMatch && method === 'GET') {
      assertAllowedQuery(url, ['workspaceDir']);
      if (!deps.delegations) {
        sendError(ctx, 501, 'DELEGATION_UNAVAILABLE', 'Job Trial delegations are not configured.');
        return true;
      }
      const id = decodeURIComponent(delOneMatch.delegationId);
      const delegation = deps.delegations.getDelegation(id, activeWs);
      const reports = deps.delegations.listReports(id, activeWs);
      sendJson(res, { ok: true, delegation, reports }, 200, req);
      return true;
    }
  } catch (err) {
    if (err instanceof JobTrialsError) {
      sendError(ctx, err.status, err.code, err.message);
      return true;
    }
    sendError(ctx, 500, 'JOB_TRIALS_INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
    return true;
  }

  sendError(ctx, 404, 'JOB_TRIALS_NOT_FOUND', `Unknown Job Trials route: ${method} ${path}`);
  return true;
}
