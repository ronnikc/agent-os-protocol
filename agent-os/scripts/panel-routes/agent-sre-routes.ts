// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Panel HTTP routes & Authoritative Local Execution Gate for Phase 45 Sprint 45.0.4 + 45.0.5 (T14):
 * - Durable atomic-file `DesktopAgentSreController` surviving Desktop Panel restarts
 * - Monotonic policy (`Org ∩ Workspace ∩ Thread`) & SRE capability enforced at actual Desktop
 *   dispatch, queued/in-flight run, and tool execution boundaries
 * - Trusted SLI ingestion strictly from actual local execution outcomes (raw caller assertions refused 403)
 * - Scope-bound fresh `DecisionReceipt` restoration with revocation & replay protection
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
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
  type PolicyTierSpec,
  type SecurityLabReport,
} from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface DesktopAgentSreDeps {
  stateDir: string;
  securityLabDir?: string;
  controller?: DesktopAgentSreController;
  getTrustedSignerKeys?: () => string[];
  isApproverRevoked?: (approverId: string) => Promise<boolean> | boolean;
  operator?: OperatorRequestCheck;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  nowMs?: () => number;
}

function writeAtomicSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, content, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function loadSreState(filePath: string): AgentSreState {
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as AgentSreState;
      if (parsed && typeof parsed.effectiveCapability === 'string' && Array.isArray(parsed.auditLog)) {
        return parsed;
      }
    } catch {
      // fall through
    }
  }
  return createAgentSreState({
    workspaceId: 'desktop-local',
    agentId: 'desktop-fleet',
    baselineCapability: 'policy-auto',
  });
}

function loadSecurityLabReports(securityLabDir?: string): SecurityLabReport[] {
  if (!securityLabDir) return [];
  const f = join(securityLabDir, 'security-lab-runs.json');
  if (!existsSync(f)) return [];
  try {
    const parsed = JSON.parse(readFileSync(f, 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as SecurityLabReport[]) : [];
  } catch {
    return [];
  }
}

interface PersistedDesktopPolicyTiers {
  organization?: Omit<PolicyTierSpec, 'tier'>;
  workspace?: Omit<PolicyTierSpec, 'tier'>;
  threads?: Record<string, Omit<PolicyTierSpec, 'tier'>>;
}

function normalizeDesktopThreadId(threadId?: string): string | undefined {
  if (typeof threadId !== 'string') return undefined;
  const trimmed = threadId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeDesktopPolicyTier(raw: unknown): Omit<PolicyTierSpec, 'tier'> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'Policy tier specification must be an object.', 400);
  }
  const src = raw as Record<string, unknown>;
  const out: Omit<PolicyTierSpec, 'tier'> = {};
  if ('maxSpendUsd' in src && src.maxSpendUsd !== undefined) out.maxSpendUsd = src.maxSpendUsd as number;
  if ('maxCapability' in src && src.maxCapability !== undefined) out.maxCapability = src.maxCapability as AgentCapabilityLevel;
  if ('deniedTools' in src && src.deniedTools !== undefined) {
    if (!Array.isArray(src.deniedTools)) throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'deniedTools must be an array.', 400);
    out.deniedTools = src.deniedTools.map(String);
  }
  if ('allowedTools' in src && src.allowedTools !== undefined) {
    if (!Array.isArray(src.allowedTools)) throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'allowedTools must be an array.', 400);
    out.allowedTools = src.allowedTools.map(String);
  }
  if ('deniedPaths' in src && src.deniedPaths !== undefined) {
    if (!Array.isArray(src.deniedPaths)) throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'deniedPaths must be an array.', 400);
    out.deniedPaths = src.deniedPaths.map(String);
  }
  if ('allowedDomains' in src && src.allowedDomains !== undefined) {
    if (!Array.isArray(src.allowedDomains)) throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'allowedDomains must be an array.', 400);
    out.allowedDomains = src.allowedDomains.map(String);
  }
  if ('localOnly' in src && src.localOnly !== undefined) {
    if (typeof src.localOnly !== 'boolean') throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'localOnly must be a boolean.', 400);
    out.localOnly = src.localOnly;
  }
  if ('requireHumanReceiptFor' in src && src.requireHumanReceiptFor !== undefined) {
    if (!Array.isArray(src.requireHumanReceiptFor)) throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'requireHumanReceiptFor must be an array.', 400);
    out.requireHumanReceiptFor = src.requireHumanReceiptFor.map(String);
  }
  return out;
}

/**
 * Durable Desktop Agent SRE & Monotonic Policy Controller enforced at actual local execution,
 * queued/in-flight task run, and tool authorization boundaries.
 */
export class DesktopAgentSreController {
  private readonly stateFile: string;
  private readonly policyFile: string;
  private readonly nowMs: () => number;
  private readonly orgPolicy: Omit<PolicyTierSpec, 'tier'>;
  private readonly workspacePolicy: Omit<PolicyTierSpec, 'tier'>;
  private lastKnownSeq: number | null = null;

  constructor(
    stateDir: string,
    options: {
      nowMs?: () => number;
      orgPolicy?: Omit<PolicyTierSpec, 'tier'>;
      workspacePolicy?: Omit<PolicyTierSpec, 'tier'>;
    } = {},
  ) {
    this.stateFile = join(stateDir, 'agent-sre-state.json');
    this.policyFile = join(stateDir, 'agent-sre-policy-tiers.json');
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.orgPolicy = options.orgPolicy ?? {
      maxSpendUsd: 0,
      maxCapability: 'policy-auto',
      deniedTools: ['shell.raw_eval', 'wallet.export_seed'],
      deniedPaths: ['.env', '~/.ssh', '~/.aws'],
      requireHumanReceiptFor: ['spend.transfer', 'sre.restore_capability', 'forge.promote'],
    };
    this.workspacePolicy = options.workspacePolicy ?? {
      maxSpendUsd: 0,
      maxCapability: 'policy-auto',
    };
  }

  public getState(): AgentSreState {
    const loaded = loadSreState(this.stateFile);
    this.lastKnownSeq = loaded.stateSeq;
    return loaded;
  }

  private saveStateCas(expectedSeq: number, state: AgentSreState): void {
    const currentOnDisk = loadSreState(this.stateFile);
    if (existsSync(this.stateFile) && currentOnDisk.stateSeq !== expectedSeq) {
      throw new AgentSreError(
        'SRE_INVALID_INPUT',
        `Concurrent Desktop Agent SRE state conflict (expected stateSeq=${expectedSeq}, on-disk stateSeq=${currentOnDisk.stateSeq}). Retry operation.`,
        409,
      );
    }
    writeAtomicSync(this.stateFile, `${JSON.stringify(state, null, 2)}\n`);
    this.lastKnownSeq = state.stateSeq;
  }

  private loadPersistedPolicyTiers(): PersistedDesktopPolicyTiers {
    if (!existsSync(this.policyFile)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.policyFile, 'utf8')) as PersistedDesktopPolicyTiers;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private resolveEffectivePolicyFromTiers(
    persisted: PersistedDesktopPolicyTiers,
    threadPolicy?: Omit<PolicyTierSpec, 'tier'>,
    threadId?: string,
    rejectWidening = false,
  ): EffectiveMonotonicPolicy {
    const orgTier = persisted.organization ?? {};
    const wsTier = persisted.workspace ?? {};
    const tid = normalizeDesktopThreadId(threadId);
    const storedThreadTier = tid ? persisted.threads?.[tid] : undefined;

    const orgSpec: Omit<PolicyTierSpec, 'tier'> = {
      ...this.orgPolicy,
      ...orgTier,
      maxSpendUsd:
        typeof orgTier.maxSpendUsd === 'number' && typeof this.orgPolicy.maxSpendUsd === 'number'
          ? Math.min(this.orgPolicy.maxSpendUsd, orgTier.maxSpendUsd)
          : (orgTier.maxSpendUsd ?? this.orgPolicy.maxSpendUsd),
      deniedTools: [...new Set([...(this.orgPolicy.deniedTools ?? []), ...(orgTier.deniedTools ?? [])])],
      deniedPaths: [...new Set([...(this.orgPolicy.deniedPaths ?? []), ...(orgTier.deniedPaths ?? [])])],
      requireHumanReceiptFor: [...new Set([...(this.orgPolicy.requireHumanReceiptFor ?? []), ...(orgTier.requireHumanReceiptFor ?? [])])],
    };
    const wsSpec: Omit<PolicyTierSpec, 'tier'> = {
      ...this.workspacePolicy,
      ...wsTier,
    };

    const base = resolveMonotonicPolicyHierarchy({
      organization: orgSpec,
      workspace: wsSpec,
      threadAgent: storedThreadTier ?? threadPolicy ?? {},
      rejectWidening,
    });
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

  public setPolicyTier(input: {
    tier: 'organization' | 'workspace' | 'thread';
    threadId?: string;
    policy: Omit<PolicyTierSpec, 'tier'>;
    rejectWidening?: boolean;
  }): { effectivePolicy: EffectiveMonotonicPolicy; policyTiers: PersistedDesktopPolicyTiers } {
    const sanitized = sanitizeDesktopPolicyTier(input.policy);
    const tid = input.tier === 'thread' ? normalizeDesktopThreadId(input.threadId) : undefined;
    if (input.tier === 'thread' && !tid) {
      throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', 'threadId is required when setting a thread policy tier.', 400);
    }
    const next = structuredClone(this.loadPersistedPolicyTiers());
    if (input.tier === 'organization') {
      next.organization = sanitized;
    } else if (input.tier === 'workspace') {
      next.workspace = sanitized;
    } else {
      next.threads = { ...(next.threads ?? {}), [tid!]: sanitized };
    }
    const effectivePolicy = this.resolveEffectivePolicyFromTiers(next, undefined, tid, input.rejectWidening === true);
    writeAtomicSync(this.policyFile, `${JSON.stringify(next, null, 2)}\n`);
    return { effectivePolicy, policyTiers: next };
  }

  public listStoredThreadPolicyIds(): string[] {
    const persisted = this.loadPersistedPolicyTiers();
    return Object.keys(persisted.threads ?? {}).sort();
  }

  public getEffectivePolicy(threadPolicy?: Omit<PolicyTierSpec, 'tier'>, threadId?: string): EffectiveMonotonicPolicy {
    return this.resolveEffectivePolicyFromTiers(this.loadPersistedPolicyTiers(), threadPolicy, threadId);
  }

  public authorizeExecution(input: {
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
  }): {
    allowed: boolean;
    status: number;
    code?: string;
    reason: string;
    effectiveCapability: AgentCapabilityLevel;
  } {
    const state = this.getState();
    const effectivePolicy = this.getEffectivePolicy(input.threadPolicy, input.threadId);
    const out = evaluateExecutionAndToolGate(
      state,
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
      this.nowMs(),
    );
    if (!out.verdict.allowed) {
      this.saveStateCas(state.stateSeq, out.state);
    }
    return {
      allowed: out.verdict.allowed,
      status: out.verdict.status,
      code: out.verdict.refusalCode,
      reason: out.verdict.reason,
      effectiveCapability: out.verdict.effectiveCapability,
    };
  }

  public recordTrustedOutcome(input: {
    sli: AgentSreSliKind;
    good: boolean;
    source: AgentSreSliSource;
    executionRef: string;
    note?: string;
  }) {
    const state = this.getState();
    const out = recordAgentSreObservation(state, { ...input, nowMs: this.nowMs() });
    this.saveStateCas(state.stateSeq, out.state);
    return out;
  }

  public async executeGovernedTool<T>(input: {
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
    handler: () => Promise<T> | T;
  }): Promise<
    | { allowed: true; value: T; effectiveCapability: AgentCapabilityLevel }
    | { allowed: false; status: number; code?: string; reason: string; effectiveCapability: AgentCapabilityLevel }
  > {
    const gate = this.authorizeExecution({
      action: `desktop.tool.${input.toolName}`,
      actionKind: input.actionKind,
      toolName: input.toolName,
      targetPath: input.targetPath,
      requestedSpendUsd: input.requestedSpendUsd,
      sessionRevoked: input.sessionRevoked,
      threadId: input.threadId,
      threadPolicy: input.threadPolicy,
      phase: input.phase,
      executionRef: input.executionRef,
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
      const after = this.recordTrustedOutcome({
        sli: sliKind,
        good: true,
        source: 'trusted_executor',
        executionRef: input.executionRef,
        note: `Desktop tool "${input.toolName}" completed cleanly.`,
      });
      return { allowed: true, value, effectiveCapability: after.state.effectiveCapability };
    } catch (err) {
      this.recordTrustedOutcome({
        sli: sliKind,
        good: false,
        source: 'trusted_executor',
        executionRef: input.executionRef,
        note: `Desktop tool "${input.toolName}" failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      throw err;
    }
  }

  public evaluateHardControl(input: {
    action: string;
    toolName?: string;
    targetPath?: string;
    targetDomain?: string;
    isExternalNetwork?: boolean;
    requestedSpendUsd?: number;
    sessionRevoked?: boolean;
    threadId?: string;
    threadPolicy?: Omit<PolicyTierSpec, 'tier'>;
  }) {
    const state = this.getState();
    const effectivePolicy = this.getEffectivePolicy(input.threadPolicy, input.threadId);
    const out = evaluateHardControlBeforeSli(state, { ...input, effectivePolicy }, this.nowMs());
    this.saveStateCas(state.stateSeq, out.state);
    return out;
  }

  public restoreWithReceipt(input: {
    toCapability: AgentCapabilityLevel;
    threadId?: string;
    approverRevoked?: boolean;
    decisionReceipt: DecisionReceipt | undefined;
    trustedPublicKeys: string[];
  }) {
    const state = this.getState();
    const threadKey = input.threadId && input.threadId !== 'workspace' ? input.threadId : undefined;
    const effectivePolicy = this.getEffectivePolicy(undefined, threadKey);
    const restored = restoreCapabilityWithReceipt(state, {
      toCapability: input.toCapability,
      policyCeiling: effectivePolicy.maxCapability,
      threadId: input.threadId ?? 'workspace',
      approverRevoked: input.approverRevoked,
      decisionReceipt: input.decisionReceipt,
      trustedPublicKeys: input.trustedPublicKeys,
      nowMs: this.nowMs(),
    });
    this.saveStateCas(state.stateSeq, restored.state);
    return restored;
  }

  public runChaosPreset(presetId: AgentSreChaosPresetId) {
    const state = this.getState();
    const effectivePolicy = this.getEffectivePolicy();
    const out = runAgentSreChaosPreset(state, presetId, this.nowMs(), effectivePolicy);
    this.saveStateCas(state.stateSeq, out.state);
    return out;
  }
}

export async function handleDesktopAgentSreRoutes(
  ctx: PanelRouteContext,
  deps: DesktopAgentSreDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  if (!path.startsWith('/api/agent-sre/')) return false;

  const controller = deps.controller ?? new DesktopAgentSreController(deps.stateDir, { nowMs: deps.nowMs });
  const nowMs = deps.nowMs?.() ?? Date.now();
  const state = controller.getState();
  const queryThreadId = normalizeDesktopThreadId(url.searchParams.get('threadId') ?? undefined);
  const effectivePolicy = controller.getEffectivePolicy(undefined, queryThreadId);

  try {
    if (path === '/api/agent-sre/overview' && method === 'GET') {
      const snapshots = computeAgentSreSnapshots(state);
      const owasp = buildOwaspAgenticCoverageDashboard({
        securityLabReports: loadSecurityLabReports(deps.securityLabDir),
        nowMs,
      });
      sendJson(
        res,
        {
          ok: true,
          threadId: queryThreadId ?? null,
          storedThreadPolicyIds: controller.listStoredThreadPolicyIds(),
          state: {
            workspaceId: state.workspaceId,
            agentId: state.agentId,
            baselineCapability: state.baselineCapability,
            effectiveCapability: state.effectiveCapability,
            stateSeq: state.stateSeq,
            auditChainValid: verifyAgentSreAuditChain(state.auditLog),
            auditLog: state.auditLog.slice(-30),
            chaosRuns: state.chaosRuns.slice(0, 15),
          },
          snapshots,
          effectivePolicy,
          restorePreview: previewCapabilityRestoreTerms(state, effectivePolicy.maxCapability, queryThreadId ?? 'workspace'),
          chaosPresets: AGENT_SRE_CHAOS_PRESETS,
          owasp,
        },
        200,
        req,
      );
      return true;
    }

    if (path === '/api/agent-sre/otel' && method === 'GET') {
      sendJson(res, { ok: true, otlp: exportAgentSreOtel(state) }, 200, req);
      return true;
    }

    if (method !== 'POST') {
      sendJson(res, { ok: false, error: 'Method not allowed.' }, 405, req);
      return true;
    }
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Modifying Agent SRE state')) {
      return true;
    }

    const body = await parseBody(req);

    if (path === '/api/agent-sre/policy') {
      const tier = String(body.tier ?? '').trim() as 'organization' | 'workspace' | 'thread';
      if (!['organization', 'workspace', 'thread'].includes(tier)) {
        sendJson(res, { ok: false, code: 'POLICY_HIERARCHY_INVALID_INPUT', error: 'tier must be "organization", "workspace", or "thread".' }, 400, req);
        return true;
      }
      const reqThreadId = typeof body.threadId === 'string' ? body.threadId.trim() : undefined;
      const updated = controller.setPolicyTier({
        tier,
        threadId: reqThreadId,
        policy: body.policy as Omit<PolicyTierSpec, 'tier'>,
        rejectWidening: body.rejectWidening === true,
      });
      deps.onEvent?.('agent_sre_policy_updated', { tier, threadId: reqThreadId ?? null });
      sendJson(res, { ok: true, tier, threadId: reqThreadId ?? null, effectivePolicy: updated.effectivePolicy }, 200, req);
      return true;
    }

    if (path === '/api/agent-sre/events') {
      if (body.kind === 'hard_control_check') {
        const out = controller.evaluateHardControl({
          action: String(body.action ?? 'tool.exec'),
          toolName: typeof body.toolName === 'string' ? body.toolName : undefined,
          targetPath: typeof body.targetPath === 'string' ? body.targetPath : undefined,
          targetDomain: typeof body.targetDomain === 'string' ? body.targetDomain : undefined,
          isExternalNetwork: body.isExternalNetwork === true,
          requestedSpendUsd: body.requestedSpendUsd !== undefined ? Number(body.requestedSpendUsd) : 0,
          sessionRevoked: body.sessionRevoked === true,
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
        });
        sendJson(res, { ok: out.verdict.allowed, verdict: out.verdict, effectiveCapability: out.state.effectiveCapability }, out.verdict.allowed ? 200 : 403, req);
        return true;
      }
      // Arbitrary caller SLI assertions are strictly forbidden — SLIs come ONLY from trusted local executions!
      sendJson(
        res,
        {
          ok: false,
          code: 'SRE_UNTRUSTED_SLI_ASSERTION',
          error: 'Arbitrary caller SLI assertions are forbidden; Desktop Agent SRE SLIs are sourced strictly from trusted local execution, verifier, and sandbox outcomes.',
        },
        403,
        req,
      );
      return true;
    }

    if (path === '/api/agent-sre/restore') {
      const toCapability = String(body.toCapability ?? '') as AgentCapabilityLevel;
      const threadId = typeof body.threadId === 'string' && body.threadId.trim() ? body.threadId.trim() : 'workspace';
      const receipt = body.decisionReceipt as DecisionReceipt | undefined;
      const decidedBy = typeof receipt?.payload?.decided_by === 'string' ? receipt.payload.decided_by.trim() : '';
      const signerId = typeof receipt?.signer?.id === 'string' ? receipt.signer.id.trim() : '';
      const decidedByRevoked = Boolean(decidedBy && (await deps.isApproverRevoked?.(decidedBy)));
      const signerRevoked = Boolean(signerId && signerId !== decidedBy && (await deps.isApproverRevoked?.(signerId)));
      const approverRevoked = decidedByRevoked || signerRevoked;
      const trustedKeys = deps.getTrustedSignerKeys ? deps.getTrustedSignerKeys() : [];
      const restored = controller.restoreWithReceipt({
        toCapability,
        threadId,
        approverRevoked,
        decisionReceipt: receipt,
        trustedPublicKeys: trustedKeys,
      });
      deps.onEvent?.('agent_sre_updated', {
        effectiveCapability: restored.state.effectiveCapability,
        restored: true,
      });
      sendJson(res, { ok: true, effectiveCapability: restored.state.effectiveCapability, auditEvent: restored.auditEvent }, 200, req);
      return true;
    }

    if (path === '/api/agent-sre/chaos') {
      const presetId = String(body.presetId ?? '') as AgentSreChaosPresetId;
      const out = controller.runChaosPreset(presetId);
      sendJson(res, { ok: true, result: out.result, effectiveCapability: out.state.effectiveCapability }, 200, req);
      return true;
    }

    sendJson(res, { ok: false, error: 'Unknown Agent SRE route.' }, 404, req);
    return true;
  } catch (err) {
    if (err instanceof AgentSreError || err instanceof PolicyHierarchyError) {
      sendJson(res, { ok: false, code: err.code, error: err.message }, err.status, req);
      return true;
    }
    sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Agent SRE error.' }, 500, req);
    return true;
  }
}
