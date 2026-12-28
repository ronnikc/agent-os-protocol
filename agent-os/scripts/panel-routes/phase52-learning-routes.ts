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

import { realpathSync } from 'node:fs';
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
  type ReviewedFailureHistoryRecord,
} from '@agent-os/forge';
import {
  runLocalCacheOffloadBenchmark,
  type LocalCacheOffloadBenchmarkReport,
} from '@agent-os/providers';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface Phase52DesktopRouteDeps {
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

  if (path === '/api/forge/phase52/overview' && method === 'GET') {
    const reports = st.optimizer.listReports();
    const latestReport = reports.length > 0 ? reports[reports.length - 1]! : null;
    sendJson(
      res,
      {
        ok: true,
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
    const body = await deps.readBody();
    if (body.includeLockedTestRows === true || body.partition === 'locked_test') {
      throw new ForgeError(
        LOCKED_TEST_PARTITION_FORBIDDEN_CODE,
        'Locked held-out test rows are strictly inaccessible to optimization and UI previews.',
        403,
      );
    }
    const projectId = String(body.projectId ?? 'desktop-workspace').trim() || 'desktop-workspace';
    const rawCandidates = Array.isArray(body.candidates) ? (body.candidates as PartitionCandidateRecord[]) : [];
    const manifest = st.partitions.compilePartitionedDataset({
      projectId,
      authenticatedActorId: actorId,
      candidates: rawCandidates,
      ngramSize: typeof body.ngramSize === 'number' ? body.ngramSize : 5,
    });
    sendJson(res, { ok: true, manifest }, 201, req);
    return true;
  }

  if (path === '/api/forge/phase52/sources/withdraw' && method === 'POST') {
    const body = await deps.readBody();
    const sourceId = String(body.sourceId ?? '').trim();
    const reason = String(body.reason ?? 'operator_withdrawn_source').trim() || 'operator_withdrawn_source';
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
    const body = await deps.readBody();
    assertNoClientEvalScores(body);
    if (body.candidateSpec && typeof body.candidateSpec === 'object' && !Array.isArray(body.candidateSpec)) {
      assertNoClientEvalScores(body.candidateSpec as Record<string, unknown>);
    }
    const candidateSpec = parseCandidateSpec(body.candidateSpec);
    const report = await st.optimizer.evaluateCandidate({
      authenticatedActorId: actorId,
      candidateSpec,
    });
    sendJson(res, { ok: true, report }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/optimizer/activate' && method === 'POST') {
    const body = await deps.readBody();
    const evalReportId = String(body.evalReportId ?? '').trim();
    if (!evalReportId) throw new ForgeError('FORGE_INVALID_REQUEST', 'evalReportId is required.', 400);
    const result = st.optimizer.activateCandidate({
      evalReportId,
      authenticatedOperatorId: actorId,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    sendJson(res, { ok: true, ...result }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/optimizer/rollback' && method === 'POST') {
    const body = await deps.readBody();
    const result = st.optimizer.rollbackPolicy({
      targetVersionId: typeof body.targetVersionId === 'string' && body.targetVersionId.trim() ? body.targetVersionId.trim() : null,
      authenticatedOperatorId: actorId,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    sendJson(res, { ok: true, ...result }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/gpu-recipes/qualify-cpu' && method === 'POST') {
    await deps.readBody();
    const record = st.gpuLedger.qualifyNativeCpuBaseline();
    sendJson(res, { ok: true, record, gpuRecipes: st.gpuLedger.listRecords() }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/cache-benchmark' && method === 'POST') {
    const body = await deps.readBody();
    const report = runLocalCacheOffloadBenchmark({
      corpusFileCount: typeof body.corpusFileCount === 'number' ? body.corpusFileCount : 12,
      bytesPerFile: typeof body.bytesPerFile === 'number' ? body.bytesPerFile : 4096,
    });
    st.lastCacheBenchmark = report;
    sendJson(res, { ok: true, benchmark: report }, 200, req);
    return true;
  }

  if (path === '/api/forge/phase52/skill-recommendations/consent' && method === 'POST') {
    const body = await deps.readBody();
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
    const body = await deps.readBody();
    const failures = Array.isArray(body.failures) ? (body.failures as ReviewedFailureHistoryRecord[]) : [];
    const result = st.skills.analyzeReviewedFailures({
      failures,
      minRepeatedFailures: typeof body.minRepeatedFailures === 'number' ? body.minRepeatedFailures : 2,
    });
    sendJson(res, { ok: true, ...result }, 200, req);
    return true;
  }

  const decideMatch = matchRoute('/api/forge/phase52/skill-recommendations/:recommendationId/decide', path);
  if (decideMatch && method === 'POST') {
    const body = await deps.readBody();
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
