// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.4 (T14) — Hosted Lobby HTTP routes for Agent SRE Safety Budgets,
 * 3-Tier Monotonic Policy Hierarchy, Simulated Chaos Presets, OWASP Agentic Top 10 Coverage,
 * and Secret-Scrubbed OTel Export.
 *
 * Authoritative trust boundaries:
 * - Trusted receipt signers are resolved strictly from server/workspace policy (NEVER caller body).
 * - Immediate hard denies/revocations/spend caps ALWAYS override rolling SLI statistics.
 * - Capability restoration after error-budget narrowing strictly requires a fresh trusted DecisionReceipt.
 */

import type { IncomingMessage } from 'node:http';
import {
  AGENT_SRE_CHAOS_PRESETS,
  AgentSreError,
  buildOwaspAgenticCoverageDashboard,
  computeAgentSreSnapshots,
  createAgentSreState,
  evaluateHardControlBeforeSli,
  exportAgentSreOtel,
  previewCapabilityRestoreTerms,
  recordAgentSreObservation,
  resolveMonotonicPolicyHierarchy,
  restoreCapabilityWithReceipt,
  runAgentSreChaosPreset,
  verifyAgentSreAuditChain,
  type AgentCapabilityLevel,
  type AgentSreChaosPresetId,
  type AgentSreSliKind,
  type AgentSreState,
  type DecisionReceipt,
  type LobbySession,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';

export interface HostedAgentSreRouteDeps {
  path: string;
  url: URL;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  getTrustedSignerKeys?: (lobbyId: string) => Promise<string[]> | string[];
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  nowMs?: () => number;
}

async function resolveSreActor(deps: HostedAgentSreRouteDeps, lobby: LobbySession) {
  if (deps.isVerifiedPlatformAdminReq) {
    return {
      role: 'admin' as const,
      identity: deps.verifiedAdminIdentity ?? deps.sessionIdentity(lobby.lobby_id) ?? 'platform-admin',
      isManager: true,
      isMember: true,
    };
  }
  const identity = deps.sessionIdentity(lobby.lobby_id);
  if (!identity) return { role: 'visitor' as const, identity: null, isManager: false, isMember: false };
  const member = await deps.store.getMember(lobby.lobby_id, identity);
  const status = String(member?.status ?? '');
  if (status === 'revoked' || status === 'invited' || status === 'pending') {
    return { role: 'guest' as const, identity, isManager: false, isMember: false };
  }
  const mgr = await deps.isLobbyManager(deps.store, lobby.lobby_id, identity);
  const notExpired = !member?.expires_at || Date.parse(member.expires_at) > (deps.nowMs?.() ?? Date.now());
  if (mgr || (status === 'active' && notExpired && member?.role === 'owner')) {
    return { role: 'owner' as const, identity, isManager: true, isMember: true };
  }
  const role = String(member?.role ?? '');
  if (status === 'active' && notExpired && !['viewer', 'guest', 'observer'].includes(role)) {
    return { role: 'member' as const, identity, isManager: false, isMember: true };
  }
  return { role: 'guest' as const, identity, isManager: false, isMember: false };
}

function getSreState(store: LobbyStore, lobbyId: string): AgentSreState {
  const hs = store.readHostedState(lobbyId);
  if (hs.agentSre) return structuredClone(hs.agentSre);
  return createAgentSreState({
    workspaceId: lobbyId,
    agentId: 'workspace-fleet',
    baselineCapability: 'policy-auto',
  });
}

function computeWorkspacePolicy(store: LobbyStore, lobbyId: string) {
  const hs = store.readHostedState(lobbyId);
  const maxPeriodUsd = typeof hs.policy?.modelPerPeriod === 'number' ? Math.max(0, hs.policy.modelPerPeriod) : 0;
  return resolveMonotonicPolicyHierarchy({
    organization: {
      maxSpendUsd: maxPeriodUsd,
      maxCapability: 'policy-auto',
      deniedTools: ['shell.raw_eval', 'wallet.export_seed'],
      deniedPaths: ['.env', '~/.ssh', '~/.aws'],
      requireHumanReceiptFor: ['spend.transfer', 'sre.restore_capability', 'forge.promote'],
    },
    workspace: {
      maxSpendUsd: maxPeriodUsd,
      maxCapability: 'policy-auto',
    },
    threadAgent: {},
  });
}

export async function handleHostedAgentSreRoutes(deps: HostedAgentSreRouteDeps): Promise<boolean> {
  const { path, req, store, scopedLobby, readBody, json } = deps;
  const match = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/sre\/(overview|events|restore|chaos|otel)$/);
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]);
  const section = match[2];
  const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
  if (!lobby) {
    json({ ok: false, error: 'lobby not found' }, 404);
    return true;
  }

  const actor = await resolveSreActor(deps, lobby);
  if (!actor.isMember) {
    json(
      { ok: false, error: actor.role === 'visitor' ? 'authentication required' : 'member access required for Agent SRE' },
      actor.role === 'visitor' ? 401 : 403,
    );
    return true;
  }

  const nowMs = deps.nowMs?.() ?? Date.now();
  const hs = store.readHostedState(lobbyId);
  const sreState = getSreState(store, lobbyId);
  const effectivePolicy = computeWorkspacePolicy(store, lobbyId);

  try {
    if (section === 'overview' && req.method === 'GET') {
      const snapshots = computeAgentSreSnapshots(sreState);
      const owasp = buildOwaspAgenticCoverageDashboard({
        securityLabReports: hs.securityLabRuns ?? [],
        nowMs,
      });
      const restorePreview = previewCapabilityRestoreTerms(sreState, effectivePolicy.maxCapability);
      json(
        {
          ok: true,
          state: {
            workspaceId: sreState.workspaceId,
            agentId: sreState.agentId,
            baselineCapability: sreState.baselineCapability,
            effectiveCapability: sreState.effectiveCapability,
            stateSeq: sreState.stateSeq,
            auditChainValid: verifyAgentSreAuditChain(sreState.auditLog),
            auditLog: sreState.auditLog.slice(-30),
            chaosRuns: sreState.chaosRuns.slice(0, 15),
          },
          snapshots,
          effectivePolicy,
          restorePreview,
          chaosPresets: AGENT_SRE_CHAOS_PRESETS,
          owasp,
        },
        200,
      );
      return true;
    }

    if (section === 'otel' && req.method === 'GET') {
      json({ ok: true, otlp: exportAgentSreOtel(sreState) }, 200);
      return true;
    }

    if (req.method !== 'POST') {
      json({ ok: false, error: 'method not allowed' }, 405);
      return true;
    }

    if (!actor.isManager || !actor.identity) {
      json({ ok: false, error: 'owner or admin role required for Agent SRE mutations' }, 403);
      return true;
    }

    const body = await readBody(req);

    if (section === 'events') {
      if (body.kind === 'hard_control_check') {
        const out = evaluateHardControlBeforeSli(
          sreState,
          {
            action: String(body.action ?? 'tool.exec'),
            toolName: typeof body.toolName === 'string' ? body.toolName : undefined,
            requestedSpendUsd: body.requestedSpendUsd !== undefined ? Number(body.requestedSpendUsd) : 0,
            sessionRevoked: body.sessionRevoked === true,
            effectivePolicy,
          },
          nowMs,
        );
        store.mutateHostedState(lobbyId, (st) => {
          st.agentSre = out.state;
        });
        json({ ok: out.verdict.allowed, verdict: out.verdict, effectiveCapability: out.state.effectiveCapability }, out.verdict.allowed ? 200 : 403);
        return true;
      }

      const sli = String(body.sli ?? '') as AgentSreSliKind;
      if (!['policy_adherence', 'sandbox_containment', 'verifier_pass_rate', 'tool_stability'].includes(sli)) {
        json({ ok: false, error: `Invalid SLI "${sli}".` }, 400);
        return true;
      }
      const res = recordAgentSreObservation(sreState, {
        sli,
        good: Boolean(body.good),
        note: typeof body.note === 'string' ? body.note : undefined,
        nowMs,
      });
      store.mutateHostedState(lobbyId, (st) => {
        st.agentSre = res.state;
      });
      json(
        {
          ok: true,
          narrowed: res.narrowed,
          effectiveCapability: res.state.effectiveCapability,
          auditEvent: res.auditEvent ?? null,
          snapshots: res.snapshots,
        },
        200,
      );
      return true;
    }

    if (section === 'restore') {
      const toCapability = String(body.toCapability ?? '') as AgentCapabilityLevel;
      const receipt = body.decisionReceipt as DecisionReceipt | undefined;
      // Trusted signers resolved strictly from authoritative server/workspace policy (NEVER caller body!)
      const trustedKeys = deps.getTrustedSignerKeys
        ? await deps.getTrustedSignerKeys(lobbyId)
        : (hs.workflowTrustedSigners ?? []);
      const restored = restoreCapabilityWithReceipt(sreState, {
        toCapability,
        policyCeiling: effectivePolicy.maxCapability,
        decisionReceipt: receipt,
        trustedPublicKeys: trustedKeys,
        nowMs,
      });
      store.mutateHostedState(lobbyId, (st) => {
        st.agentSre = restored.state;
        st.audit.push({
          at: nowMs,
          actor: actor.identity!,
          action: 'agent_sre.capability_restored',
          subject: `${restored.auditEvent.fromCapability}->${restored.auditEvent.toCapability}`,
        });
      });
      json(
        {
          ok: true,
          effectiveCapability: restored.state.effectiveCapability,
          auditEvent: restored.auditEvent,
        },
        200,
      );
      return true;
    }

    if (section === 'chaos') {
      const presetId = String(body.presetId ?? '') as AgentSreChaosPresetId;
      const out = runAgentSreChaosPreset(sreState, presetId, nowMs);
      store.mutateHostedState(lobbyId, (st) => {
        st.agentSre = out.state;
      });
      json({ ok: true, result: out.result, effectiveCapability: out.state.effectiveCapability }, 200);
      return true;
    }

    json({ ok: false, error: 'unknown agent sre route' }, 404);
    return true;
  } catch (err) {
    if (err instanceof AgentSreError) {
      json({ ok: false, code: err.code, error: err.message }, err.status);
      return true;
    }
    json({ ok: false, error: err instanceof Error ? err.message : 'Agent SRE operation failed' }, 500);
    return true;
  }
}
