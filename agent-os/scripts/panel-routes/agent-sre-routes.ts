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

  private loadPersistedPolicyTiers(): {
    organization?: Omit<PolicyTierSpec, 'tier'>;
    workspace?: Omit<PolicyTierSpec, 'tier'>;
  } {
    if (!existsSync(this.policyFile)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.policyFile, 'utf8')) as {
        organization?: Omit<PolicyTierSpec, 'tier'>;
        workspace?: Omit<PolicyTierSpec, 'tier'>;
      };
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  public getEffectivePolicy(threadPolicy?: Omit<PolicyTierSpec, 'tier'>): EffectiveMonotonicPolicy {
    const persisted = this.loadPersistedPolicyTiers();
    const orgTier = persisted.organization ?? {};
    const wsTier = persisted.workspace ?? {};
    return resolveMonotonicPolicyHierarchy({
      organization: {
        ...this.orgPolicy,
        ...orgTier,
        maxSpendUsd:
          typeof orgTier.maxSpendUsd === 'number' && typeof this.orgPolicy.maxSpendUsd === 'number'
            ? Math.min(this.orgPolicy.maxSpendUsd, orgTier.maxSpendUsd)
            : (orgTier.maxSpendUsd ?? this.orgPolicy.maxSpendUsd),
        deniedTools: [...new Set([...(this.orgPolicy.deniedTools ?? []), ...(orgTier.deniedTools ?? [])])],
        deniedPaths: [...new Set([...(this.orgPolicy.deniedPaths ?? []), ...(orgTier.deniedPaths ?? [])])],
        requireHumanReceiptFor: [...new Set([...(this.orgPolicy.requireHumanReceiptFor ?? []), ...(orgTier.requireHumanReceiptFor ?? [])])],
      },
      workspace: {
        ...this.workspacePolicy,
        ...wsTier,
      },
      threadAgent: threadPolicy ?? {},
    });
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
    const effectivePolicy = this.getEffectivePolicy(input.threadPolicy);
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
  }) {
    const state = this.getState();
    const effectivePolicy = this.getEffectivePolicy();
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
    const effectivePolicy = this.getEffectivePolicy();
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
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  if (!path.startsWith('/api/agent-sre/')) return false;

  const controller = deps.controller ?? new DesktopAgentSreController(deps.stateDir, { nowMs: deps.nowMs });
  const nowMs = deps.nowMs?.() ?? Date.now();
  const state = controller.getState();
  const effectivePolicy = controller.getEffectivePolicy();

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
          restorePreview: previewCapabilityRestoreTerms(state, effectivePolicy.maxCapability, 'workspace'),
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

    if (path === '/api/agent-sre/events') {
      if (body.kind === 'hard_control_check') {
        const out = controller.evaluateHardControl({
          action: String(body.action ?? 'tool.exec'),
          toolName: typeof body.toolName === 'string' ? body.toolName : undefined,
          targetPath: typeof body.targetPath === 'string' ? body.targetPath : undefined,
          requestedSpendUsd: body.requestedSpendUsd !== undefined ? Number(body.requestedSpendUsd) : 0,
          sessionRevoked: body.sessionRevoked === true,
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
    if (err instanceof AgentSreError) {
      sendJson(res, { ok: false, code: err.code, error: err.message }, err.status, req);
      return true;
    }
    sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Agent SRE error.' }, 500, req);
    return true;
  }
}
