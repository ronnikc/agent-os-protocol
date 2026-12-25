// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Panel HTTP routes for Phase 45 Sprint 45.0.4 — Agent SRE Safety Budgets,
 * Monotonic Policy Hierarchy, Simulated Chaos Presets, OWASP Agentic Top 10 Coverage & OTel Export.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
  type SecurityLabReport,
} from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface DesktopAgentSreDeps {
  stateDir: string;
  securityLabDir?: string;
  getTrustedSignerKeys?: () => string[];
  operator?: OperatorRequestCheck;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  nowMs?: () => number;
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

function saveSreState(filePath: string, state: AgentSreState): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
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

export async function handleDesktopAgentSreRoutes(
  ctx: PanelRouteContext,
  deps: DesktopAgentSreDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  if (!path.startsWith('/api/agent-sre/')) return false;

  const stateFile = join(deps.stateDir, 'agent-sre-state.json');
  const nowMs = deps.nowMs?.() ?? Date.now();
  const state = loadSreState(stateFile);
  const effectivePolicy = resolveMonotonicPolicyHierarchy({
    organization: {
      maxSpendUsd: 0,
      maxCapability: 'policy-auto',
      deniedTools: ['shell.raw_eval', 'wallet.export_seed'],
      deniedPaths: ['.env', '~/.ssh', '~/.aws'],
      requireHumanReceiptFor: ['spend.transfer', 'sre.restore_capability', 'forge.promote'],
    },
    workspace: { maxSpendUsd: 0, maxCapability: 'policy-auto' },
    threadAgent: {},
  });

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
          restorePreview: previewCapabilityRestoreTerms(state, effectivePolicy.maxCapability),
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
        const out = evaluateHardControlBeforeSli(
          state,
          {
            action: String(body.action ?? 'tool.exec'),
            toolName: typeof body.toolName === 'string' ? body.toolName : undefined,
            requestedSpendUsd: body.requestedSpendUsd !== undefined ? Number(body.requestedSpendUsd) : 0,
            sessionRevoked: body.sessionRevoked === true,
            effectivePolicy,
          },
          nowMs,
        );
        saveSreState(stateFile, out.state);
        sendJson(res, { ok: out.verdict.allowed, verdict: out.verdict, effectiveCapability: out.state.effectiveCapability }, out.verdict.allowed ? 200 : 403, req);
        return true;
      }
      const sli = String(body.sli ?? '') as AgentSreSliKind;
      if (!['policy_adherence', 'sandbox_containment', 'verifier_pass_rate', 'tool_stability'].includes(sli)) {
        sendJson(res, { ok: false, error: `Invalid SLI "${sli}".` }, 400, req);
        return true;
      }
      const out = recordAgentSreObservation(state, {
        sli,
        good: Boolean(body.good),
        note: typeof body.note === 'string' ? body.note : undefined,
        nowMs,
      });
      saveSreState(stateFile, out.state);
      deps.onEvent?.('agent_sre_updated', {
        effectiveCapability: out.state.effectiveCapability,
        narrowed: out.narrowed,
      });
      sendJson(res, { ok: true, narrowed: out.narrowed, effectiveCapability: out.state.effectiveCapability, auditEvent: out.auditEvent ?? null, snapshots: out.snapshots }, 200, req);
      return true;
    }

    if (path === '/api/agent-sre/restore') {
      const toCapability = String(body.toCapability ?? '') as AgentCapabilityLevel;
      const receipt = body.decisionReceipt as DecisionReceipt | undefined;
      const trustedKeys = deps.getTrustedSignerKeys ? deps.getTrustedSignerKeys() : [];
      const restored = restoreCapabilityWithReceipt(state, {
        toCapability,
        policyCeiling: effectivePolicy.maxCapability,
        decisionReceipt: receipt,
        trustedPublicKeys: trustedKeys,
        nowMs,
      });
      saveSreState(stateFile, restored.state);
      sendJson(res, { ok: true, effectiveCapability: restored.state.effectiveCapability, auditEvent: restored.auditEvent }, 200, req);
      return true;
    }

    if (path === '/api/agent-sre/chaos') {
      const presetId = String(body.presetId ?? '') as AgentSreChaosPresetId;
      const out = runAgentSreChaosPreset(state, presetId, nowMs);
      saveSreState(stateFile, out.state);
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
