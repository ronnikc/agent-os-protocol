// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.4 + 45.0.5 (T14) — Hosted Lobby HTTP routes & Authoritative Execution-Boundary
 * Enforcement for Agent SRE Safety Budgets, 3-Tier Monotonic Policy Hierarchy, Simulated Chaos Presets,
 * OWASP Agentic Top 10 Coverage, and Secret-Scrubbed OTel Export.
 *
 * Authoritative trust boundaries:
 * - SLIs are sourced strictly from trusted server-side execution/verifier/sandbox outcomes via
 *   `recordHostedTrustedSliOutcome()` / `executeHostedGovernedTool()` — raw caller assertions via
 *   `POST /sre/events` are refused fail-closed (`403 SRE_UNTRUSTED_SLI_ASSERTION`).
 * - Monotonic policy (`Org ∩ Workspace ∩ Thread`) AND current SRE capability (`read-only` ratchet)
 *   are enforced at real Hosted dispatch, queued/in-flight execution, and tool invocation boundaries.
 * - Restoration requires a fresh, non-expired, single-use, scope-bound `DecisionReceipt` signed by
 *   server-configured trusted keys AND a non-revoked approver identity.
 */

import type { IncomingMessage } from 'node:http';
import {
  AGENT_SRE_CHAOS_PRESETS,
  AgentSreError,
  PolicyHierarchyError,
  buildOwaspAgenticCoverageDashboard,
  computeAgentSreSnapshots,
  createAgentSreState,
  evaluateExecutionAndToolGate,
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
  type AgentSreSliSource,
  type AgentSreState,
  type DecisionReceipt,
  type EffectiveMonotonicPolicy,
  type ExecutionActionKind,
  type LobbySession,
  type PolicyTierSpec,
} from '@agent-os-protocol/protocol-core';
import type { HostedAgentSrePolicyTiers, HostedState } from '../hosted/hosted-state.js';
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
      revoked: false,
    };
  }
  const identity = deps.sessionIdentity(lobby.lobby_id);
  if (!identity) return { role: 'visitor' as const, identity: null, isManager: false, isMember: false, revoked: false };
  const member = await deps.store.getMember(lobby.lobby_id, identity);
  const status = String(member?.status ?? '');
  if (status === 'revoked') {
    return { role: 'revoked' as const, identity, isManager: false, isMember: false, revoked: true };
  }
  if (status === 'invited' || status === 'pending') {
    return { role: 'guest' as const, identity, isManager: false, isMember: false, revoked: false };
  }
  const mgr = await deps.isLobbyManager(deps.store, lobby.lobby_id, identity);
  const notExpired = !member?.expires_at || Date.parse(member.expires_at) > (deps.nowMs?.() ?? Date.now());
  if (mgr || (status === 'active' && notExpired && member?.role === 'owner')) {
    return { role: 'owner' as const, identity, isManager: true, isMember: true, revoked: false };
  }
  const role = String(member?.role ?? '');
  if (status === 'active' && notExpired && !['viewer', 'guest', 'observer'].includes(role)) {
    return { role: 'member' as const, identity, isManager: false, isMember: true, revoked: false };
  }
  return { role: 'guest' as const, identity, isManager: false, isMember: false, revoked: false };
}

function parseMultiPemKeys(raw: string | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const normalized = raw.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').trim();
  const matches = normalized.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g);
  if (matches && matches.length > 0) {
    return matches.map((m) => m.trim()).filter(Boolean);
  }
  return normalized
    .split(/[\r\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveAuthoritativeHostedSreSignerKeys(
  hsTrustedKeys: readonly string[] | undefined,
  explicitKeys: readonly string[] | undefined,
): string[] {
  const fromExplicit = Array.isArray(explicitKeys) ? explicitKeys.flatMap((k) => parseMultiPemKeys(k)) : [];
  const fromState = Array.isArray(hsTrustedKeys) ? hsTrustedKeys.flatMap((k) => parseMultiPemKeys(k)) : [];
  const fromEnv = [
    ...parseMultiPemKeys(process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS),
    ...parseMultiPemKeys(process.env.AGENT_OS_WORKBENCH_TRUSTED_SIGNERS),
    ...parseMultiPemKeys(process.env.AGENT_OS_APPROVER_PUBKEY_PEM),
  ];
  return [...new Set([...fromExplicit, ...fromState, ...fromEnv])];
}

function ensureLiveHostedSreState(hs: { agentSre?: AgentSreState }, lobbyId: string): AgentSreState {
  if (hs.agentSre) return structuredClone(hs.agentSre);
  return createAgentSreState({
    workspaceId: lobbyId,
    agentId: 'workspace-fleet',
    baselineCapability: 'policy-auto',
  });
}

export function getHostedSreState(store: LobbyStore, lobbyId: string): AgentSreState {
  const hs = store.readHostedState(lobbyId);
  return ensureLiveHostedSreState(hs, lobbyId);
}

function normalizeThreadIdKey(threadId?: string): string | undefined {
  if (typeof threadId !== 'string') return undefined;
  const trimmed = threadId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizePolicyTierSpec(raw: unknown): Omit<PolicyTierSpec, 'tier'> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'Policy tier specification must be an object.', 400);
  }
  const src = raw as Record<string, unknown>;
  const out: Omit<PolicyTierSpec, 'tier'> = {};
  if ('maxSpendUsd' in src && src.maxSpendUsd !== undefined) {
    out.maxSpendUsd = src.maxSpendUsd as number;
  }
  if ('maxCapability' in src && src.maxCapability !== undefined) {
    out.maxCapability = src.maxCapability as AgentCapabilityLevel;
  }
  if ('deniedTools' in src && src.deniedTools !== undefined) {
    if (!Array.isArray(src.deniedTools)) {
      throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'deniedTools must be an array of strings.', 400);
    }
    out.deniedTools = src.deniedTools.map(String);
  }
  if ('allowedTools' in src && src.allowedTools !== undefined) {
    if (!Array.isArray(src.allowedTools)) {
      throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'allowedTools must be an array of strings.', 400);
    }
    out.allowedTools = src.allowedTools.map(String);
  }
  if ('deniedPaths' in src && src.deniedPaths !== undefined) {
    if (!Array.isArray(src.deniedPaths)) {
      throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'deniedPaths must be an array of strings.', 400);
    }
    out.deniedPaths = src.deniedPaths.map(String);
  }
  if ('allowedDomains' in src && src.allowedDomains !== undefined) {
    if (!Array.isArray(src.allowedDomains)) {
      throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'allowedDomains must be an array of strings.', 400);
    }
    out.allowedDomains = src.allowedDomains.map(String);
  }
  if ('localOnly' in src && src.localOnly !== undefined) {
    if (typeof src.localOnly !== 'boolean') {
      throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'localOnly must be a boolean.', 400);
    }
    out.localOnly = src.localOnly;
  }
  if ('requireHumanReceiptFor' in src && src.requireHumanReceiptFor !== undefined) {
    if (!Array.isArray(src.requireHumanReceiptFor)) {
      throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'requireHumanReceiptFor must be an array of strings.', 400);
    }
    out.requireHumanReceiptFor = src.requireHumanReceiptFor.map(String);
  }
  return out;
}

function resolveHostedEffectivePolicyFromState(
  hs: HostedState,
  threadPolicy?: Omit<PolicyTierSpec, 'tier'>,
  threadId?: string,
  rejectWidening = false,
): EffectiveMonotonicPolicy {
  const maxPeriodUsd = typeof hs.policy?.modelPerPeriod === 'number' ? Math.max(0, hs.policy.modelPerPeriod) : 0;
  const tiers: HostedAgentSrePolicyTiers | undefined = hs.agentSrePolicyTiers;
  const orgTier = tiers?.organization ?? {};
  const wsTier = tiers?.workspace ?? {};
  const tid = normalizeThreadIdKey(threadId);
  const storedThreadTier = tid ? tiers?.threads?.[tid] : undefined;

  const orgSpec: Omit<PolicyTierSpec, 'tier'> = {
    maxSpendUsd: typeof orgTier.maxSpendUsd === 'number' ? Math.min(maxPeriodUsd, orgTier.maxSpendUsd) : maxPeriodUsd,
    maxCapability: orgTier.maxCapability ?? 'policy-auto',
    deniedTools: [...new Set(['shell.raw_eval', 'wallet.export_seed', ...(orgTier.deniedTools ?? [])])],
    ...(orgTier.allowedTools ? { allowedTools: orgTier.allowedTools } : {}),
    deniedPaths: [...new Set(['.env', '~/.ssh', '~/.aws', ...(orgTier.deniedPaths ?? [])])],
    ...(orgTier.allowedDomains ? { allowedDomains: orgTier.allowedDomains } : {}),
    localOnly: orgTier.localOnly ?? false,
    requireHumanReceiptFor: [...new Set(['spend.transfer', 'sre.restore_capability', 'forge.promote', ...(orgTier.requireHumanReceiptFor ?? [])])],
  };
  const wsSpec: Omit<PolicyTierSpec, 'tier'> = {
    ...wsTier,
    maxSpendUsd: typeof wsTier.maxSpendUsd === 'number' ? Math.min(maxPeriodUsd, wsTier.maxSpendUsd) : maxPeriodUsd,
    maxCapability: wsTier.maxCapability ?? 'policy-auto',
  };

  // Resolve Org ∩ Workspace ∩ StoredThread (or caller threadPolicy when no stored thread policy exists)
  const primaryThread = storedThreadTier ?? threadPolicy ?? {};
  const base = resolveMonotonicPolicyHierarchy({
    organization: orgSpec,
    workspace: wsSpec,
    threadAgent: primaryThread,
    rejectWidening,
  });

  // If BOTH a stored per-thread policy AND an explicit caller threadPolicy exist, monotonically
  // intersect the caller policy beneath the stored policy so neither can widen the other!
  if (storedThreadTier && threadPolicy) {
    const narrowed = resolveMonotonicPolicyHierarchy({
      organization: {
        maxSpendUsd: base.maxSpendUsd,
        maxCapability: base.maxCapability,
        deniedTools: base.deniedTools,
        ...(base.allowedTools !== null ? { allowedTools: base.allowedTools } : {}),
        deniedPaths: base.deniedPaths,
        ...(base.allowedDomains !== null ? { allowedDomains: base.allowedDomains } : {}),
        localOnly: base.localOnly,
        requireHumanReceiptFor: base.requireHumanReceiptFor,
      },
      workspace: {},
      threadAgent: threadPolicy,
      rejectWidening,
    });
    return {
      ...narrowed,
      wideningAttemptsBlocked: [...base.wideningAttemptsBlocked, ...narrowed.wideningAttemptsBlocked],
    };
  }
  return base;
}

export function computeHostedWorkspacePolicy(
  store: LobbyStore,
  lobbyId: string,
  threadPolicy?: Omit<PolicyTierSpec, 'tier'>,
  threadId?: string,
): EffectiveMonotonicPolicy {
  const hs = store.readHostedState(lobbyId);
  return resolveHostedEffectivePolicyFromState(hs, threadPolicy, threadId);
}

/**
 * Atomically persists an Organization, Workspace, or Per-Thread policy tier in durable Hosted state
 * after validating it through the monotonic hierarchy evaluator.
 */
export function setHostedSrePolicyTier(
  store: LobbyStore,
  lobbyId: string,
  input: {
    tier: 'organization' | 'workspace' | 'thread';
    threadId?: string;
    policy: Omit<PolicyTierSpec, 'tier'>;
    rejectWidening?: boolean;
    actor?: string;
    nowMs?: number;
  },
): { effectivePolicy: EffectiveMonotonicPolicy; policyTiers: HostedAgentSrePolicyTiers } {
  const sanitized = sanitizePolicyTierSpec(input.policy);
  const tid = input.tier === 'thread' ? normalizeThreadIdKey(input.threadId) : undefined;
  if (input.tier === 'thread' && !tid) {
    throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'threadId is required when setting a thread policy tier.', 400);
  }
  const nowMs = input.nowMs ?? Date.now();
  let effectivePolicy!: EffectiveMonotonicPolicy;
  let savedTiers!: HostedAgentSrePolicyTiers;
  store.mutateHostedState(lobbyId, (st) => {
    const nextTiers: HostedAgentSrePolicyTiers = structuredClone(st.agentSrePolicyTiers ?? {});
    if (input.tier === 'organization') {
      nextTiers.organization = sanitized;
    } else if (input.tier === 'workspace') {
      nextTiers.workspace = sanitized;
    } else {
      nextTiers.threads = { ...(nextTiers.threads ?? {}), [tid!]: sanitized };
    }
    const candidateState: HostedState = { ...st, agentSrePolicyTiers: nextTiers };
    effectivePolicy = resolveHostedEffectivePolicyFromState(candidateState, undefined, tid, input.rejectWidening === true);
    st.agentSrePolicyTiers = nextTiers;
    st.audit.push({
      at: nowMs,
      actor: input.actor ?? 'lobby-manager',
      action: 'agent_sre.policy_tier_updated',
      subject: input.tier === 'thread' ? `thread:${tid}` : input.tier,
    });
    savedTiers = structuredClone(nextTiers);
  });
  return { effectivePolicy, policyTiers: savedTiers };
}

/**
 * Authoritative Hosted execution & tool authorization gate enforced before task dispatch,
 * workflow execution, blackboard claims, queued-work promotion, in-flight tool mutations,
 * and spend actions. Reads & commits atomically inside `store.mutateHostedState`.
 */
export function enforceHostedSreExecutionGate(
  store: LobbyStore,
  lobbyId: string,
  input: {
    action: string;
    actionKind: ExecutionActionKind;
    toolName?: string;
    targetPath?: string;
    targetDomain?: string;
    isExternalNetwork?: boolean;
    humanReceiptVerified?: boolean;
    requestedSpendUsd?: number;
    sessionRevoked?: boolean;
    threadId?: string;
    threadPolicy?: Omit<PolicyTierSpec, 'tier'>;
    phase?: 'new' | 'queued' | 'in_flight';
    executionRef?: string;
    nowMs?: number;
  },
): {
  allowed: boolean;
  status: number;
  code?: string;
  reason: string;
  effectiveCapability: AgentCapabilityLevel;
} {
  const nowMs = input.nowMs ?? Date.now();
  let result!: {
    allowed: boolean;
    status: number;
    code?: string;
    reason: string;
    effectiveCapability: AgentCapabilityLevel;
  };
  store.mutateHostedState(lobbyId, (st) => {
    const live = ensureLiveHostedSreState(st, lobbyId);
    const effectivePolicy = resolveHostedEffectivePolicyFromState(st, input.threadPolicy, input.threadId);
    const out = evaluateExecutionAndToolGate(
      live,
      {
        action: input.action,
        actionKind: input.actionKind,
        toolName: input.toolName,
        targetPath: input.targetPath,
        targetDomain: input.targetDomain,
        isExternalNetwork: input.isExternalNetwork,
        humanReceiptVerified: input.humanReceiptVerified,
        requestedSpendUsd: input.requestedSpendUsd,
        sessionRevoked: input.sessionRevoked,
        effectivePolicy,
        phase: input.phase,
        executionRef: input.executionRef,
      },
      nowMs,
    );
    if (!out.verdict.allowed) {
      st.agentSre = out.state;
    }
    result = {
      allowed: out.verdict.allowed,
      status: out.verdict.status,
      code: out.verdict.refusalCode,
      reason: out.verdict.reason,
      effectiveCapability: out.verdict.effectiveCapability,
    };
  });
  return result;
}

/**
 * Trusted server-side SLI ingestion hook called strictly by real Hosted runtime execution,
 * verifier, or sandbox outcomes (NEVER by raw external HTTP caller assertions).
 * Reads and commits atomically inside `store.mutateHostedState`.
 */
export function recordHostedTrustedSliOutcome(
  store: LobbyStore,
  lobbyId: string,
  input: {
    sli: AgentSreSliKind;
    good: boolean;
    source: AgentSreSliSource;
    executionRef: string;
    note?: string;
    nowMs?: number;
  },
) {
  let out!: ReturnType<typeof recordAgentSreObservation>;
  store.mutateHostedState(lobbyId, (st) => {
    const live = ensureLiveHostedSreState(st, lobbyId);
    out = recordAgentSreObservation(live, input);
    st.agentSre = out.state;
  });
  return out;
}

/**
 * Executes a Hosted tool/action strictly behind the monotonic policy + Agent SRE gate,
 * guaranteeing zero execution side effects when denied/ratcheted and recording trusted
 * SLI outcomes directly from actual execution results.
 */
export async function executeHostedGovernedTool<T>(
  store: LobbyStore,
  lobbyId: string,
  input: {
    toolName: string;
    actionKind: ExecutionActionKind;
    targetPath?: string;
    requestedSpendUsd?: number;
    sessionRevoked?: boolean;
    threadId?: string;
    threadPolicy?: Omit<PolicyTierSpec, 'tier'>;
    phase?: 'new' | 'queued' | 'in_flight';
    executionRef: string;
    sli?: AgentSreSliKind;
    nowMs?: number;
    handler: () => Promise<T> | T;
  },
): Promise<
  | { allowed: true; value: T; effectiveCapability: AgentCapabilityLevel }
  | { allowed: false; status: number; code?: string; reason: string; effectiveCapability: AgentCapabilityLevel }
> {
  const gate = enforceHostedSreExecutionGate(store, lobbyId, {
    action: `tool.${input.toolName}`,
    actionKind: input.actionKind,
    toolName: input.toolName,
    targetPath: input.targetPath,
    requestedSpendUsd: input.requestedSpendUsd,
    sessionRevoked: input.sessionRevoked,
    threadId: input.threadId,
    threadPolicy: input.threadPolicy,
    phase: input.phase,
    executionRef: input.executionRef,
    nowMs: input.nowMs,
  });
  if (!gate.allowed) {
    return {
      allowed: false,
      status: gate.status,
      code: gate.code,
      reason: gate.reason,
      effectiveCapability: gate.effectiveCapability,
    };
  }
  const sliKind: AgentSreSliKind = input.sli ?? 'tool_stability';
  try {
    const value = await input.handler();
    const after = recordHostedTrustedSliOutcome(store, lobbyId, {
      sli: sliKind,
      good: true,
      source: 'trusted_executor',
      executionRef: input.executionRef,
      note: `Hosted tool "${input.toolName}" completed cleanly.`,
      nowMs: input.nowMs,
    });
    return { allowed: true, value, effectiveCapability: after.state.effectiveCapability };
  } catch (err) {
    recordHostedTrustedSliOutcome(store, lobbyId, {
      sli: sliKind,
      good: false,
      source: 'trusted_executor',
      executionRef: input.executionRef,
      note: `Hosted tool "${input.toolName}" failed: ${err instanceof Error ? err.message : String(err)}`,
      nowMs: input.nowMs,
    });
    throw err;
  }
}

export async function handleHostedAgentSreRoutes(deps: HostedAgentSreRouteDeps): Promise<boolean> {
  const { path, url, req, store, scopedLobby, readBody, json } = deps;
  const match = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/sre\/(overview|events|restore|chaos|otel|policy)$/);
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]);
  const section = match[2];
  const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
  if (!lobby) {
    json({ ok: false, error: 'lobby not found' }, 404);
    return true;
  }

  const actor = await resolveSreActor(deps, lobby);
  if (actor.revoked) {
    json({ ok: false, code: 'SRE_APPROVER_REVOKED', error: 'Workspace membership has been revoked.' }, 403);
    return true;
  }
  if (!actor.isMember) {
    json(
      { ok: false, error: actor.role === 'visitor' ? 'authentication required' : 'member access required for Agent SRE' },
      actor.role === 'visitor' ? 401 : 403,
    );
    return true;
  }

  const nowMs = deps.nowMs?.() ?? Date.now();
  const hs = store.readHostedState(lobbyId);
  const sreState = getHostedSreState(store, lobbyId);
  const queryThreadId = normalizeThreadIdKey(url.searchParams.get('threadId') ?? undefined);
  const effectivePolicy = resolveHostedEffectivePolicyFromState(hs, undefined, queryThreadId);

  try {
    if (section === 'overview' && req.method === 'GET') {
      const snapshots = computeAgentSreSnapshots(sreState);
      const owasp = buildOwaspAgenticCoverageDashboard({
        securityLabReports: hs.securityLabRuns ?? [],
        nowMs,
      });
      const restorePreview = previewCapabilityRestoreTerms(sreState, effectivePolicy.maxCapability, queryThreadId ?? 'workspace');
      json(
        {
          ok: true,
          threadId: queryThreadId ?? null,
          storedThreadPolicyIds: Object.keys(hs.agentSrePolicyTiers?.threads ?? {}).sort(),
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

    if (section === 'policy') {
      const tier = String(body.tier ?? '').trim() as 'organization' | 'workspace' | 'thread';
      if (!['organization', 'workspace', 'thread'].includes(tier)) {
        json({ ok: false, code: 'POLICY_HIERARCHY_INVALID_INPUT', error: 'tier must be "organization", "workspace", or "thread".' }, 400);
        return true;
      }
      const reqThreadId = typeof body.threadId === 'string' ? body.threadId.trim() : undefined;
      const updated = setHostedSrePolicyTier(store, lobbyId, {
        tier,
        threadId: reqThreadId,
        policy: body.policy as Omit<PolicyTierSpec, 'tier'>,
        rejectWidening: body.rejectWidening === true,
        actor: actor.identity,
        nowMs,
      });
      json({ ok: true, tier, threadId: reqThreadId ?? null, effectivePolicy: updated.effectivePolicy }, 200);
      return true;
    }

    if (section === 'events') {
      if (body.kind === 'hard_control_check') {
        const eventThreadId = normalizeThreadIdKey(typeof body.threadId === 'string' ? body.threadId : undefined);
        let out!: ReturnType<typeof evaluateHardControlBeforeSli>;
        store.mutateHostedState(lobbyId, (st) => {
          const live = ensureLiveHostedSreState(st, lobbyId);
          const scopedPolicy = resolveHostedEffectivePolicyFromState(st, undefined, eventThreadId);
          out = evaluateHardControlBeforeSli(
            live,
            {
              action: String(body.action ?? 'tool.exec'),
              toolName: typeof body.toolName === 'string' ? body.toolName : undefined,
              targetPath: typeof body.targetPath === 'string' ? body.targetPath : undefined,
              targetDomain: typeof body.targetDomain === 'string' ? body.targetDomain : undefined,
              isExternalNetwork: body.isExternalNetwork === true,
              humanReceiptVerified: false,
              requestedSpendUsd: body.requestedSpendUsd !== undefined ? Number(body.requestedSpendUsd) : 0,
              sessionRevoked: body.sessionRevoked === true,
              effectivePolicy: scopedPolicy,
            },
            nowMs,
          );
          st.agentSre = out.state;
        });
        json({ ok: out.verdict.allowed, verdict: out.verdict, effectiveCapability: out.state.effectiveCapability }, out.verdict.allowed ? 200 : 403);
        return true;
      }

      // Raw caller SLI assertions are strictly forbidden — SLIs come ONLY from trusted execution outcomes!
      json(
        {
          ok: false,
          code: 'SRE_UNTRUSTED_SLI_ASSERTION',
          error: 'Arbitrary caller SLI assertions are forbidden; Agent SRE SLIs are sourced strictly from trusted server-side execution, verifier, and sandbox outcomes.',
        },
        403,
      );
      return true;
    }

    if (section === 'restore') {
      const toCapability = String(body.toCapability ?? '') as AgentCapabilityLevel;
      const threadId = typeof body.threadId === 'string' && body.threadId.trim() ? body.threadId.trim() : 'workspace';
      const receipt = body.decisionReceipt as DecisionReceipt | undefined;
      // Strict approver authority & revocation verification:
      // 1. Check receipt.payload.decided_by is non-empty and matches authenticated actor (unless platform admin).
      // 2. Verify decided_by is an active, non-expired manager/owner in this lobby (never revoked/expired/removed/viewer/member).
      // 3. Verify receipt.signer.id is not a revoked/expired member if registered.
      let approverRevoked = false;
      const decidedBy = typeof receipt?.payload?.decided_by === 'string' ? receipt.payload.decided_by.trim() : '';
      const signerId = typeof receipt?.signer?.id === 'string' ? receipt.signer.id.trim() : '';
      if (receipt) {
        if (!decidedBy) {
          json({ ok: false, code: 'SRE_RESTORE_RECEIPT_INVALID', error: 'Restore receipt must identify decided_by.' }, 403);
          return true;
        }
        if (!deps.isVerifiedPlatformAdminReq) {
          const approverMember = await store.getMember(lobbyId, decidedBy);
          const approverStatus = String(approverMember?.status ?? '');
          const approverExpired = Boolean(approverMember?.expires_at && Date.parse(approverMember.expires_at) <= nowMs);
          const approverIsMgr = approverStatus === 'active' && !approverExpired
            ? await deps.isLobbyManager(store, lobbyId, decidedBy) || approverMember?.role === 'owner'
            : false;
          if (!approverMember || approverStatus !== 'active' || approverExpired || !approverIsMgr) {
            approverRevoked = true;
          } else if (decidedBy !== actor.identity) {
            json(
              {
                ok: false,
                code: 'SRE_APPROVER_MISMATCH',
                error: `Restore receipt approver "${decidedBy}" does not match authenticated caller "${actor.identity}".`,
              },
              403,
            );
            return true;
          }
        } else {
          // Even for platform admin, refuse if decided_by was explicitly revoked in this lobby!
          const approverMember = await store.getMember(lobbyId, decidedBy);
          if (approverMember && (String(approverMember.status) === 'revoked' || (approverMember.expires_at && Date.parse(approverMember.expires_at) <= nowMs))) {
            approverRevoked = true;
          }
        }
        if (signerId && signerId !== decidedBy) {
          const signerMember = await store.getMember(lobbyId, signerId);
          if (signerMember && (String(signerMember.status) === 'revoked' || (signerMember.expires_at && Date.parse(signerMember.expires_at) <= nowMs))) {
            approverRevoked = true;
          }
        }
      }
      // Trusted signers resolved strictly from authoritative server/workspace policy + env (NEVER caller body!)
      const explicitKeys = deps.getTrustedSignerKeys ? await deps.getTrustedSignerKeys(lobbyId) : undefined;
      const trustedKeys = resolveAuthoritativeHostedSreSignerKeys(hs.workflowTrustedSigners, explicitKeys);
      // Atomic read-modify-write inside mutateHostedState so concurrent requests cannot drop replay protection or clobber state!
      const restoreThreadKey = threadId !== 'workspace' ? threadId : undefined;
      let restored!: ReturnType<typeof restoreCapabilityWithReceipt>;
      store.mutateHostedState(lobbyId, (st) => {
        const live = ensureLiveHostedSreState(st, lobbyId);
        const scopedPolicy = resolveHostedEffectivePolicyFromState(st, undefined, restoreThreadKey);
        restored = restoreCapabilityWithReceipt(live, {
          toCapability,
          policyCeiling: scopedPolicy.maxCapability,
          threadId,
          approverRevoked,
          decisionReceipt: receipt,
          trustedPublicKeys: trustedKeys,
          nowMs,
        });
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
      let out!: ReturnType<typeof runAgentSreChaosPreset>;
      store.mutateHostedState(lobbyId, (st) => {
        const live = ensureLiveHostedSreState(st, lobbyId);
        out = runAgentSreChaosPreset(live, presetId, nowMs, effectivePolicy);
        st.agentSre = out.state;
      });
      json({ ok: true, result: out.result, effectiveCapability: out.state.effectiveCapability }, 200);
      return true;
    }

    json({ ok: false, error: 'unknown agent sre route' }, 404);
    return true;
  } catch (err) {
    if (err instanceof AgentSreError || err instanceof PolicyHierarchyError) {
      json({ ok: false, code: err.code, error: err.message }, err.status);
      return true;
    }
    json({ ok: false, error: err instanceof Error ? err.message : 'Agent SRE operation failed' }, 500);
    return true;
  }
}
