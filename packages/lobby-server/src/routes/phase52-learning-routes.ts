// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 52 (Sprint 52.0.3 / P18 + P19 + P02) — Hosted Learning & Harness Optimizer
 * Governance Routes (`/api/v1/agent-lobby/lobbies/:lobbyId/learning-optimizer*`).
 *
 * Security & honesty invariants:
 * - Enforces live 6-role RBAC via `resolveLiveLobbyActor` BOTH before reading body and
 *   immediately before every mutation:
 *   - Unauthenticated / non-member / viewer / invited / revoked -> 401/403.
 *   - Active contributor -> redacted read-only summary (`canManageOptimizer: false`, zero
 *     prompt/policy contents or private failure details), 403 FORBIDDEN on all mutations.
 *   - Active Owner / Admin / Manager (`isManager === true`) -> full governance metadata,
 *     weight-free Harness Optimizer evaluation/activation/rollback, source withdrawal, and
 *     `history_inspection` consent management.
 * - Rejects client-supplied eval scores/verdicts (`400 CLIENT_EVAL_SCORE_FORBIDDEN`).
 * - Explicitly discloses `localTrainingSupportedOnHosted: false` and never claims access to
 *   Desktop GPU hardware or local workspace filesystems.
 * - Optional durable private storage via `AGENT_OS_PHASE52_STATE_DIR`.
 */

import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { LobbySession } from '@agent-os-protocol/protocol-core';
import {
  ForgeError,
  GpuRecipeQualificationLedger,
  HarnessOptimizerStore,
  PartitionedDatasetStore,
  SkillRecommendationStore,
  assertNoClientEvalScores,
  sha256Hex,
  type HarnessPolicySpec,
  type ReviewedFailureHistoryRecord,
} from '@agent-os/forge';
import type { LobbyStore } from '../store.js';
import { resolveLiveLobbyActor } from './project-scope.js';

export interface HostedPhase52LobbyState {
  partitions: PartitionedDatasetStore;
  optimizer: HarnessOptimizerStore;
  skills: SkillRecommendationStore;
  gpuLedger: GpuRecipeQualificationLedger;
}

export interface HostedPhase52LearningRouteContext {
  path: string;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  stateByLobby: Map<string, HostedPhase52LobbyState>;
}

function getLobbyPhase52State(
  map: Map<string, HostedPhase52LobbyState>,
  lobbyId: string,
): HostedPhase52LobbyState {
  let entry = map.get(lobbyId);
  if (!entry) {
    const root = process.env.AGENT_OS_PHASE52_STATE_DIR?.trim() || null;
    const lobbyDir = root ? join(root, sha256Hex(lobbyId)) : null;
    entry = {
      partitions: new PartitionedDatasetStore({
        stateFile: lobbyDir ? join(lobbyDir, 'partitions.json') : null,
      }),
      optimizer: new HarnessOptimizerStore({
        stateFile: lobbyDir ? join(lobbyDir, 'harness-optimizer.json') : null,
      }),
      skills: new SkillRecommendationStore({
        workspaceDir: process.cwd(),
        stateFile: lobbyDir ? join(lobbyDir, 'skill-recommendations.json') : null,
      }),
      gpuLedger: new GpuRecipeQualificationLedger(),
    };
    map.set(lobbyId, entry);
  }
  return entry;
}

function parseHostedCandidateSpec(raw: unknown): HarnessPolicySpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'candidateSpec object is required.', 400);
  }
  const obj = raw as Record<string, unknown>;
  const rp = (obj.routingPolicy && typeof obj.routingPolicy === 'object' ? obj.routingPolicy : {}) as Record<string, unknown>;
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
      primaryProfile: String(rp.primaryProfile ?? 'hosted-policy-default').trim(),
      fallbackProfile: String(rp.fallbackProfile ?? 'operator-approved-secondary').trim(),
      escalationConfidenceThreshold: threshold,
      maxCostPerTaskUsd: maxCost,
      localOnlyPreferred: rp.localOnlyPreferred === true,
    },
    ...(Array.isArray(obj.derivedFromSourceIds) ? { derivedFromSourceIds: obj.derivedFromSourceIds.map(String).filter(Boolean) } : {}),
  };
}

export async function handleHostedPhase52LearningRoutes(
  ctx: HostedPhase52LearningRouteContext,
): Promise<boolean> {
  const match = ctx.path.match(
    /^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/learning-optimizer(?:\/(evaluate|activate|rollback|withdraw|consent|analyze))?$/,
  );
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]!);
  const sub = match[2];

  const lobby = ctx.scopedLobby?.lobby_id === lobbyId ? ctx.scopedLobby : await ctx.store.getLobby(lobbyId);
  if (!lobby) {
    ctx.json({ ok: false, code: 'LOBBY_NOT_FOUND', error: `Lobby "${lobbyId}" not found.` }, 404);
    return true;
  }

  const actor = await resolveLiveLobbyActor(
    {
      store: ctx.store,
      scopedLobby: lobby,
      isVerifiedPlatformAdminReq: ctx.isVerifiedPlatformAdminReq,
      verifiedAdminIdentity: ctx.verifiedAdminIdentity,
      sessionIdentity: ctx.sessionIdentity,
      isLobbyManager: ctx.isLobbyManager,
    },
    lobby,
  );

  if (!actor.identity) {
    ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required to access Learning Optimizer.' }, 401);
    return true;
  }
  if (!actor.isMember && !actor.isManager) {
    ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Active Lobby membership is required.' }, 403);
    return true;
  }
  if ((sub && ctx.req.method !== 'POST') || (!sub && ctx.req.method !== 'GET')) {
    ctx.json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' }, 405);
    return true;
  }

  let st: HostedPhase52LobbyState;
  try {
    st = getLobbyPhase52State(ctx.stateByLobby, lobbyId);
  } catch {
    ctx.json({ ok: false, code: 'PHASE52_STATE_UNAVAILABLE', error: 'Learning optimizer state unavailable.' }, 503);
    return true;
  }

  if (!sub && ctx.req.method === 'GET') {
    const canManageOptimizer = Boolean(actor.isManager);
    const active = st.optimizer.getActiveVersion();
    const consent = st.skills.getConsentStatus();
    if (!canManageOptimizer) {
      ctx.json(
        {
          ok: true,
          lobbyId,
          canManageOptimizer: false,
          redacted: true,
          localTrainingSupportedOnHosted: false,
          localDiskCacheBenchmarkOnHosted: false,
          activePolicySummary: {
            versionId: active.versionId,
            label: active.spec.label,
            weightFree: true,
            status: active.status,
          },
          historyInspectionEnabled: consent.enabled,
          guardrails: {
            lockedTestInaccessibleToOptimizer: true,
            clientEvalScoresForbidden: true,
            historyInspectionDefaultOff: true,
            noUniversalFlatMemoryClaim: true,
          },
        },
        200,
      );
      return true;
    }
    ctx.json(
      {
        ok: true,
        lobbyId,
        canManageOptimizer: true,
        redacted: false,
        localTrainingSupportedOnHosted: false,
        localDiskCacheBenchmarkOnHosted: false,
        persistence: process.env.AGENT_OS_PHASE52_STATE_DIR ? 'private_state' : 'server_session',
        activePolicy: active,
        baselinePolicy: st.optimizer.getBaselineVersion(),
        reports: st.optimizer.listReports().slice(-10).reverse(),
        auditLog: st.optimizer.listAuditLog().slice(-15).reverse(),
        gpuRecipesSummary: st.gpuLedger.listRecords().map((r) => ({
          recordId: r.recordId,
          device: r.device,
          recipe: r.recipe,
          status: r.status,
          ownerHardwarePending: r.ownerHardwarePending,
        })),
        skillRecommendations: {
          consent,
          recommendations: st.skills.listRecommendations(),
        },
        guardrails: {
          lockedTestInaccessibleToOptimizer: true,
          clientEvalScoresForbidden: true,
          historyInspectionDefaultOff: true,
          noUniversalFlatMemoryClaim: true,
        },
      },
      200,
    );
    return true;
  }

  // All mutations strictly require live Owner / Admin / Manager (`actor.isManager === true`)
  if (!actor.isManager) {
    ctx.json(
      { ok: false, code: 'FORBIDDEN', error: 'Only Lobby Owners/Admins/Managers can mutate Learning Optimizer policies or consent.' },
      403,
    );
    return true;
  }

  try {
    const body = await ctx.readBody(ctx.req, 32_768);
    // Live permission re-verification after reading body (prevents stale/revoked race!)
    const live = await resolveLiveLobbyActor(
      {
        store: ctx.store,
        scopedLobby: lobby,
        isVerifiedPlatformAdminReq: ctx.isVerifiedPlatformAdminReq,
        verifiedAdminIdentity: ctx.verifiedAdminIdentity,
        sessionIdentity: ctx.sessionIdentity,
        isLobbyManager: ctx.isLobbyManager,
      },
      lobby,
    );
    if (!live.isManager || live.identity !== actor.identity) {
      ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Live manager permission check failed.' }, 403);
      return true;
    }

    if (sub === 'evaluate') {
      assertNoClientEvalScores(body);
      if (body?.candidateSpec && typeof body.candidateSpec === 'object' && !Array.isArray(body.candidateSpec)) {
        assertNoClientEvalScores(body.candidateSpec as Record<string, unknown>);
      }
      const report = await st.optimizer.evaluateCandidate({
        authenticatedActorId: live.identity,
        candidateSpec: parseHostedCandidateSpec(body?.candidateSpec),
      });
      ctx.json({ ok: true, report }, 200);
      return true;
    }

    if (sub === 'activate') {
      const result = st.optimizer.activateCandidate({
        evalReportId: String(body?.evalReportId ?? '').trim(),
        authenticatedOperatorId: live.identity,
        reason: typeof body?.reason === 'string' ? body.reason : undefined,
      });
      ctx.json({ ok: true, ...result }, 200);
      return true;
    }

    if (sub === 'rollback') {
      const result = st.optimizer.rollbackPolicy({
        targetVersionId: typeof body?.targetVersionId === 'string' && body.targetVersionId.trim() ? body.targetVersionId.trim() : null,
        authenticatedOperatorId: live.identity,
        reason: typeof body?.reason === 'string' ? body.reason : undefined,
      });
      ctx.json({ ok: true, ...result }, 200);
      return true;
    }

    if (sub === 'withdraw') {
      const sourceId = String(body?.sourceId ?? '').trim();
      const reason = String(body?.reason ?? 'hosted_manager_withdrawn').trim() || 'hosted_manager_withdrawn';
      const withdrawal = st.partitions.withdrawSource({ sourceId, authenticatedActorId: live.identity, reason });
      const optimizerQuarantine = st.optimizer.quarantineByLineage({ sourceId, authenticatedActorId: live.identity, reason });
      ctx.json({ ok: true, withdrawal, optimizerQuarantine }, 200);
      return true;
    }

    if (sub === 'consent') {
      if (typeof body?.enabled !== 'boolean') {
        throw new ForgeError('FORGE_INVALID_REQUEST', 'enabled (boolean) is required.', 400);
      }
      if (body.enabled) {
        const consent = st.skills.grantHistoryInspectionConsent({
          authenticatedOwnerId: live.identity,
          reason: typeof body?.reason === 'string' ? body.reason : undefined,
        });
        ctx.json({ ok: true, consent }, 200);
      } else {
        const rev = st.skills.revokeHistoryInspectionConsent({
          authenticatedOwnerId: live.identity,
          reason: typeof body?.reason === 'string' ? body.reason : undefined,
        });
        ctx.json({ ok: true, ...rev }, 200);
      }
      return true;
    }

    if (sub === 'analyze') {
      const failures = Array.isArray(body?.failures) ? (body.failures as ReviewedFailureHistoryRecord[]) : [];
      const result = st.skills.analyzeReviewedFailures({
        failures,
        minRepeatedFailures: typeof body?.minRepeatedFailures === 'number' ? body.minRepeatedFailures : 2,
      });
      ctx.json({ ok: true, ...result }, 200);
      return true;
    }
  } catch (err) {
    if (err instanceof ForgeError) {
      ctx.json({ ok: false, code: err.code, error: err.message }, err.status);
      return true;
    }
    ctx.json({ ok: false, code: 'PHASE52_HOSTED_ERROR', error: 'Unable to process learning optimizer request.' }, 500);
    return true;
  }

  return false;
}
