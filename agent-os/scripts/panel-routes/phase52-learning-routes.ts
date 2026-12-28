// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 52 (Sprint 52.0.3 / P18 + P19 + P20 + P02) — Desktop Learning Studio & Harness
 * Optimizer HTTP Routes (`/api/forge/phase52/*`).
 *
 * Mounted inside `handleForgeRoutes` (after loopback Host/Origin guard, `FORGE_HOSTED_DENIED`,
 * and active-workspace pin):
 * - All reads require paired operator session (`requirePairedOperatorRead`); all mutations
 *   require full paired operator auth (`refuseWithoutOperator`).
 * - Actor identity is bound strictly to the authenticated local operator (`desktop-operator`),
 *   never client body fields.
 * - Client-supplied evaluation scores/verdicts are rejected (`400 CLIENT_EVAL_SCORE_FORBIDDEN`).
 * - Raw `locked_test` rows are never returned (`403 LOCKED_TEST_PARTITION_FORBIDDEN`).
 * - State persists strictly outside any Git checkout (`<userData>/forge/phase52/<wsHash>/`).
 */

import type { DesktopProjectRouteDeps } from './desktop-project-routes.js';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  ForgeError,
  GpuRecipeQualificationLedger,
  HarnessOptimizerStore,
  LOCKED_TEST_PARTITION_FORBIDDEN_CODE,
  PartitionedDatasetStore,
  SkillRecommendationStore,
  assertNoClientEvalScores,
  sha256Hex,
  type HarnessPolicySpec,
  type PartitionCandidateRecord,
  ProjectForgeController,
  workspacesEqual,
  type ProjectForgeSnapshot,
  type PartitionGrantBinding,
} from '@agent-os/forge';
import {
  runLocalCacheOffloadBenchmark,
  type LocalCacheOffloadBenchmarkReport,
} from '@agent-os/providers';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export type Phase52Projects = Pick<DesktopProjectRouteDeps, 'projectStore' | 'threadManager'>;

export interface Phase52DesktopRouteDeps {
  projects?: Phase52Projects;
  assertWorkspace: () => void;
  stateDir: string;
  workspaceDir: string;
  readBody: () => Promise<Record<string, unknown>>;
  operator?: OperatorRequestCheck;
  getOperatorIdentity?: () => string;
}

interface WorkspacePhase52State {
  partitions: PartitionedDatasetStore;
  optimizer: HarnessOptimizerStore;
  skills: SkillRecommendationStore;
  gpuLedger: GpuRecipeQualificationLedger;
  lastCacheBenchmark: LocalCacheOffloadBenchmarkReport | null;
}

const stateByWorkspace = new Map<string, WorkspacePhase52State>();

function getWorkspacePhase52State(stateDir: string, workspaceDir: string): WorkspacePhase52State {
  const realWs = realpathSync(workspaceDir);
  const wsHash = sha256Hex(realWs);
  const key = `${stateDir}::${wsHash}`;
  let entry = stateByWorkspace.get(key);
  if (!entry) {
    const privateWsDir = join(stateDir, wsHash);
    const gpuLedger = new GpuRecipeQualificationLedger();
    entry = {
      partitions: new PartitionedDatasetStore({
        stateFile: join(privateWsDir, 'partitions.json'),
        workspaceDir: realWs,
      }),
      optimizer: new HarnessOptimizerStore({
        stateFile: join(privateWsDir, 'harness-optimizer.json'),
        workspaceDir: realWs,
      }),
      skills: new SkillRecommendationStore({
        workspaceDir: realWs,
        stateFile: join(privateWsDir, 'skill-recommendations.json'),
      }),
      gpuLedger,
      lastCacheBenchmark: null,
    };
    stateByWorkspace.set(key, entry);
  }
  return entry;
}

function resolveSelection(projects: Phase52Projects | undefined, workspace: string, projectId: string,
  actorId: string, ids: string[], curateGrantId: string, reuseGrantId?: string) {
  const deny = () => new ForgeError('FORGE_PERMISSION_DENIED', 'Select accessible reviewed sources and active project grants.', 403);
  if (!projects || !projectId || !curateGrantId || !ids.length || ids.length > 256) throw deny();
  const { projectStore, threadManager } = projects;
  const project = projectStore.getProject(workspace, projectId);
  if (!project || project.status === 'archived' || project.selected_roster_ids.includes(actorId) || project.boss_agent_id === actorId) throw deny();
  const snapshot = projectStore.getForgeSnapshot() as unknown as ProjectForgeSnapshot | null;
  if (!snapshot) throw deny();
  const controller = new ProjectForgeController({ initialSnapshot: snapshot });
  const check = (grantId: string, purpose: 'project:dataset_curate' | 'project:provider_output_reuse', providerId?: string) => {
    const result = controller.checkGrant({ projectId, lobbyId: project.lobby_id, purpose, grantId, providerId, requireExplicitGrantId: true });
    if (!result.allowed || result.grant?.actor_kind !== 'human' || result.grant.granted_by !== actorId) throw deny();
  };
  check(curateGrantId, 'project:dataset_curate');
  const byId = new Map(projectStore.listContextItems(workspace, projectId).map(item => [item.item_id, item]));
  const selected = new Set(ids);
  const authority: PartitionGrantBinding = { curateGrantId, reuseGrantId, sources: [] };
  const candidates: PartitionCandidateRecord[] = [];
  for (const id of selected) {
    const item = byId.get(id);
    if (!item || item.lobby_id !== project.lobby_id || item.project_id !== projectId || item.withdrawn_at
      || item.conflict_status !== 'clean' || !['approved', 'reviewed'].includes(item.approval_state)
      || !['owned_permitted', 'open_source_permitted'].includes(item.rights_classification)
      || (item.strictest_acl_principals && !item.strictest_acl_principals.includes(actorId))) throw deny();
    const tids = new Set(item.required_thread_ids ?? []);
    if (item.source_thread_id) tids.add(item.source_thread_id);
    if (item.scope.startsWith('thread:')) tids.add(item.scope.slice(7));
    for (const tid of tids) {
      const thread = threadManager.getThread(tid);
      if (!thread || thread.projectId !== projectId || !workspacesEqual(thread.projectDir, workspace)) throw deny();
    }
    if (item.model_provider_id) check(reuseGrantId ?? '', 'project:provider_output_reuse', item.model_provider_id);
    const ancestors = item.derived_from_item_ids ?? [];
    // Explicit selection of every parent makes transitive rights checks and withdrawal reproducible.
    if (ancestors.some(parent => !selected.has(parent))) throw deny();
    authority.sources.push({ id, revision: item.revision, digest: item.content_sha256 });
    candidates.push({
      projectId, sourceId: id, sourceRevision: item.revision, contentType: 'sft_verified', reviewed: true,
      taskId: item.source_ref, ancestorSourceIds: ancestors, forkOriginId: item.supersedes_item_id,
      prompt: item.title, response: item.content,
      rights: { rightsStatus: item.rights_classification, sourceOrigin: item.source_kind,
        ownerConsentGrantId: curateGrantId, sourceProviderId: item.model_provider_id },
    });
  }
  return { authority, candidates };
}

function reconcile(st: WorkspacePhase52State, projects: Phase52Projects | undefined, workspace: string, actor: string) {
  for (const manifest of st.partitions.listDatasets()) {
    const auth = manifest.authority;
    if (manifest.status !== 'active') continue;
    let valid = false;
    if (auth && manifest.createdBy === actor) {
      try {
        const check = resolveSelection(projects, workspace, manifest.projectId, actor, auth.sources.map(s => s.id),
          auth.curateGrantId, auth.reuseGrantId);
        valid = JSON.stringify(check.authority.sources) === JSON.stringify(auth.sources);
      } catch (error) {
        if (!(error instanceof ForgeError)) throw error;
      }
    }
    if (!valid) st.partitions.quarantineDataset(manifest.datasetId, actor, 'Project evidence or permission changed');
  }
  // Repair interrupted cross-store cascades before any read or action.
  for (const row of st.partitions.listWithdrawalAuditLog()) {
    const reason = 'Source or grant withdrawn';
    if (row.sourceId) st.optimizer.quarantineByLineage({ sourceId: row.sourceId, authenticatedActorId: actor, reason });
    for (const datasetId of row.quarantinedDatasetIds) {
      st.optimizer.quarantineByLineage({ datasetId, authenticatedActorId: actor, reason });
    }
  }
  st.skills.reconcileReviews(st.optimizer.reviewedFailureIds());
}

export function refreshPhase52ProjectAccess(stateDir: string, workspace: string, projects: Phase52Projects) {
  if (!existsSync(workspace) || !existsSync(join(stateDir, sha256Hex(realpathSync(workspace)), 'partitions.json'))) return;
  reconcile(getWorkspacePhase52State(stateDir, workspace), projects, workspace, 'desktop-operator');
}

function parseCandidateSpec(raw: unknown): HarnessPolicySpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'candidateSpec object is required.', 400);
  }
  const obj = raw as Record<string, unknown>;
  const routingRaw = obj.routingPolicy;
  if (!routingRaw || typeof routingRaw !== 'object' || Array.isArray(routingRaw)) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'candidateSpec.routingPolicy object is required.', 400);
  }
  const rp = routingRaw as Record<string, unknown>;
  const threshold = Number(rp.escalationConfidenceThreshold ?? 0.8);
  const maxCost = Number(rp.maxCostPerTaskUsd ?? 0.05);
  if (!Number.isFinite(threshold) || threshold < 0.5 || threshold > 0.99) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'escalationConfidenceThreshold must be in [0.5, 0.99].', 400);
  }
  if (!Number.isFinite(maxCost) || maxCost < 0 || maxCost > 100) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'maxCostPerTaskUsd must be a finite non-negative number.', 400);
  }
  return {
    label: String(obj.label ?? '').trim(),
    promptTemplate: String(obj.promptTemplate ?? '').trim(),
    skillBundleRef: String(obj.skillBundleRef ?? '').trim(),
    routingPolicy: {
      primaryProfile: String(rp.primaryProfile ?? 'local-specialist-default').trim(),
      fallbackProfile: String(rp.fallbackProfile ?? 'operator-approved-secondary').trim(),
      escalationConfidenceThreshold: threshold,
      maxCostPerTaskUsd: maxCost,
      localOnlyPreferred: rp.localOnlyPreferred === true,
    },
    ...(Array.isArray(obj.derivedFromDatasetIds)
      ? { derivedFromDatasetIds: obj.derivedFromDatasetIds.map(String).filter(Boolean) }
      : {}),
    ...(Array.isArray(obj.derivedFromSourceIds)
      ? { derivedFromSourceIds: obj.derivedFromSourceIds.map(String).filter(Boolean) }
      : {}),
  };
}

export async function handlePhase52LearningRoutes(
  ctx: PanelRouteContext,
  deps: Phase52DesktopRouteDeps,
): Promise<boolean> {
  const { path, method, req, res, sendJson, matchRoute } = ctx;
  if (path !== '/api/forge/phase52' && !path.startsWith('/api/forge/phase52/')) return false;

  const actorId = deps.getOperatorIdentity?.() || 'desktop-operator';

  const requireRead = (action: string): boolean => {
    if (deps.operator?.isOperatorBrowserRequest(req)) return true;
    if (deps.operator?.hasOperatorSession?.(req)) {
      const sfs = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
      if (!sfs || sfs === 'same-origin' || sfs === 'none') return true;
    }
    return !refuseWithoutOperator(ctx, deps.operator, action);
  };

  if (method === 'GET') {
    if (!requireRead('Reading Phase 52 learning optimizer state')) return true;
  } else {
    if (refuseWithoutOperator(ctx, deps.operator, 'Mutating Phase 52 learning optimizer state')) return true;
  }

  const st = getWorkspacePhase52State(deps.stateDir, deps.workspaceDir);
  const refresh = () => {
    deps.assertWorkspace();
    reconcile(st, deps.projects, deps.workspaceDir, actorId);
  };
  const read = async () => {
    const body = await deps.readBody();
    refresh();
    return body;
  };
  if (method === 'GET') refresh();

  if (path === '/api/forge/phase52/overview' && method === 'GET') {
    const reports = st.optimizer.listReports();
    const latestReport = reports.length > 0 ? reports[reports.length - 1]! : null;
    sendJson(
      res,
      {
        ok: true,
        reviewedFailureIds: st.optimizer.reviewedFailureIds(),
        approvalEpoch: st.optimizer.listAuditLog().length,
        activePolicy: st.optimizer.getActiveVersion(),
        baselinePolicy: st.optimizer.getBaselineVersion(),
        versions: st.optimizer.listVersions(),
        reports: reports.slice(-12).reverse(),
        auditLog: st.optimizer.listAuditLog().slice(-20).reverse(),
        latestAbstention: latestReport ? latestReport.candidateMetrics.abstention : null,
        datasets: st.partitions.listDatasets(),
        activeProductionBaseline: st.partitions.getActiveProductionBaseline(),
        withdrawalAuditLog: st.partitions.listWithdrawalAuditLog().slice(-15).reverse(),
        trackedCandidates: st.partitions.listCandidates(),
        gpuRecipes: st.gpuLedger.listRecords(),
        lastCacheBenchmark: st.lastCacheBenchmark,
        skillRecommendations: {
          consent: st.skills.getConsentStatus(),
          recommendations: st.skills.listRecommendations(),
        },
        guardrails: {
          weightFreeHarnessOptimizer: true,
          lockedTestInaccessibleToOptimizer: true,
          historyInspectionDefaultOff: true,
          clientEvalScoresForbidden: true,
          noUniversalFlatMemoryClaim: true,
        },
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/forge/phase52/partitions/compile' && method === 'POST') {
    const body = await read();
    if (body.includeLockedTestRows === true || body.partition === 'locked_test') {
      throw new ForgeError(
        LOCKED_TEST_PARTITION_FORBIDDEN_CODE,
        'Locked held-out test rows are strictly inaccessible to optimization and UI previews.',
        403,
      );
    }
    if ('candidates' in body || !Array.isArray(body.sourceIds) || body.sourceIds.some(id => typeof id !== 'string')) {
      throw new ForgeError('UNTRUSTED_CANDIDATES_FORBIDDEN', 'Select stored project source IDs only.', 400);
    }
    const projectId = String(body.projectId ?? '').trim();
    const selection = resolveSelection(deps.projects, deps.workspaceDir, projectId, actorId,
      body.sourceIds, String(body.curateGrantId ?? ''), typeof body.reuseGrantId === 'string' ? body.reuseGrantId : undefined);
    const manifest = st.partitions.compilePartitionedDataset({ projectId, authenticatedActorId: actorId, ...selection });
    sendJson(res, { ok: true, manifest }, 201, req);
    return true;
  }

  if (path === '/api/forge/phase52/sources/withdraw' && method === 'POST') {
    const body = await read();
    const sourceId = String(body.sourceId ?? '').trim();
    if (!st.partitions.listDatasets().some(d => d.sourceIds.includes(sourceId))) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'Select an existing partition source.', 400);
    }
    const reason = 'operator_withdrawn_source';
    const partitionAudit = st.partitions.withdrawSource({
      sourceId,
      authenticatedActorId: actorId,
      reason,
    });
    const optimizerQuarantine = st.optimizer.quarantineByLineage({
      sourceId,
      authenticatedActorId: actorId,
      reason,
    });
    refresh();
    sendJson(
      res,
      {
        ok: true,
        withdrawal: partitionAudit,
        optimizerQuarantine,
        activePolicy: st.optimizer.getActiveVersion(),
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/forge/phase52/optimizer/evaluate' && method === 'POST') {
    const body = await read();
    assertNoClientEvalScores(body);
    if (body.candidateSpec && typeof body.candidateSpec === 'object' && !Array.isArray(body.candidateSpec)) {
      assertNoClientEvalScores(body.candidateSpec as Record<string, unknown>);
    }
    const candidateSpec = parseCandidateSpec(body.candidateSpec);
    const ids = candidateSpec.derivedFromDatasetIds ?? [];
    if (ids.length > 1 || candidateSpec.derivedFromSourceIds !== undefined) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'Select one current benchmark. The server resolves its sources.', 400);
    }
    if (ids.length) {
      const manifest = st.partitions.listDatasets().find(d => d.datasetId === ids[0]);
      if (!manifest?.authority || manifest.status !== 'active') throw new ForgeError('FORGE_PERMISSION_DENIED', 'Project benchmark unavailable.', 403);
      candidateSpec.derivedFromSourceIds = manifest.sourceIds;
    }
    const report = await st.optimizer.evaluateCandidate({
      authenticatedActorId: actorId,
      candidateSpec,
      partitions: st.partitions,
      recheckAccess: refresh,
    });
    sendJson(res, { ok: true, report }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/optimizer/run' && method === 'POST') {
    const body = await read();
    if (typeof body.input !== 'string') throw new ForgeError('FORGE_INVALID_REQUEST', 'Job input required.', 400);
    sendJson(res, { ok: true, ...st.optimizer.runActiveJob(body.input) }, 200, req);
    return true;
  }
  if (path === '/api/forge/phase52/optimizer/review' && method === 'POST') {
    const body = await read();
    st.optimizer.reviewFailure(String(body.evalReportId ?? ''), actorId);
    sendJson(res, { ok: true }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/optimizer/activate' && method === 'POST') {
    const body = await read();
    const evalReportId = String(body.evalReportId ?? '').trim();
    if (!evalReportId) throw new ForgeError('FORGE_INVALID_REQUEST', 'evalReportId is required.', 400);
    if (body.candidatePolicyDigest !== st.optimizer.getReport(evalReportId).candidatePolicyDigest) {
      throw new ForgeError('FORGE_STATE_CONFLICT', 'Confirm the reviewed candidate digest.', 409);
    }
    const result = st.optimizer.activateCandidate({
      evalReportId,
      authenticatedOperatorId: actorId,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    sendJson(res, { ok: true, ...result }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/optimizer/rollback' && method === 'POST') {
    const body = await read();
    const result = st.optimizer.rollbackPolicy({
      targetVersionId: typeof body.targetVersionId === 'string' && body.targetVersionId.trim() ? body.targetVersionId.trim() : null,
      authenticatedOperatorId: actorId,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    sendJson(res, { ok: true, ...result }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/gpu-recipes/qualify-cpu' && method === 'POST') {
    await read();
    const record = st.gpuLedger.qualifyNativeCpuBaseline();
    sendJson(res, { ok: true, record, gpuRecipes: st.gpuLedger.listRecords() }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/cache-benchmark' && method === 'POST') {
    const body = await read();
    const report = runLocalCacheOffloadBenchmark({
      corpusFileCount: typeof body.corpusFileCount === 'number' ? body.corpusFileCount : 12,
      bytesPerFile: typeof body.bytesPerFile === 'number' ? body.bytesPerFile : 4096,
    });
    st.lastCacheBenchmark = report;
    sendJson(res, { ok: true, benchmark: report }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/skill-recommendations/consent' && method === 'POST') {
    const body = await read();
    if (typeof body.enabled !== 'boolean') {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'enabled (boolean) is required.', 400);
    }
    if (body.enabled) {
      const consent = st.skills.grantHistoryInspectionConsent({
        authenticatedOwnerId: actorId,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      sendJson(res, { ok: true, consent, recommendations: st.skills.listRecommendations() }, 200, req);
    } else {
      const resRev = st.skills.revokeHistoryInspectionConsent({
        authenticatedOwnerId: actorId,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      sendJson(res, { ok: true, ...resRev, recommendations: st.skills.listRecommendations() }, 200, req);
    }
    return true;
  }

  if (path === '/api/forge/phase52/skill-recommendations/analyze' && method === 'POST') {
    const body = await read();
    const result = st.skills.analyzeOptimizer(st.optimizer, actorId, sha256Hex(deps.workspaceDir), body);
    sendJson(res, { ok: true, ...result }, 200, req);
    return true;
  }

  const decideMatch = matchRoute('/api/forge/phase52/skill-recommendations/:recommendationId/decide', path);
  if (decideMatch && method === 'POST') {
    const body = await read();
    const decision = body.decision === 'approved' || body.decision === 'rejected' ? body.decision : null;
    if (!decision) throw new ForgeError('FORGE_INVALID_REQUEST', 'decision must be "approved" or "rejected".', 400);
    const recommendation = st.skills.decideRecommendation({
      recommendationId: decodeURIComponent(decideMatch.recommendationId),
      authenticatedOwnerId: actorId,
      decision,
    });
    sendJson(res, { ok: true, recommendation }, 200, req);
    return true;
  }

  return false;
}
