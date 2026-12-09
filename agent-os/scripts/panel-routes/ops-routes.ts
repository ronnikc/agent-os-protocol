// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Operations, Observability (OTLP/JSON), Governance Audit Bundle & Workspace Backup Routes
 * (Wave 2 Extraction).
 */

import {
  exportGovernanceAuditBundle,
  exportWorkspaceBundle,
  importWorkspaceBundle,
  type DecisionReceipt,
  type WorkspaceFinOpsGuard,
} from '@agent-os-protocol/protocol-core';
import {
  exportOpenTelemetryTraces,
  type AutomationRuleEngine,
  type AutomationTrigger,
  type LobbyCoordinator,
  type LobbyStore,
  type UnifiedDecisionReceiptStore,
} from '@agent-os/lobby-server';
import type { MemoryStore, OutcomeTelemetryStore } from '@agent-os/memory';
import { probeOsSandboxCapabilities } from '@agent-os/adapters';
import type { PanelRouteContext } from './types.js';

export interface OpsRouteDeps {
  localLobbyId: string;
  localLobbyStore: LobbyStore;
  coordinator: LobbyCoordinator;
  automationEngine: AutomationRuleEngine;
  workspaceFinOpsGuard: WorkspaceFinOpsGuard;
  unifiedReceiptStore: UnifiedDecisionReceiptStore;
  getActiveWorkspaceDir: () => string;
  getTelemetryStore: () => OutcomeTelemetryStore;
  getLivingMemoryStore: () => MemoryStore;
}

export async function handleOpsRoutes(
  ctx: PanelRouteContext,
  deps: OpsRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  const {
    localLobbyId,
    localLobbyStore,
    coordinator,
    automationEngine,
    workspaceFinOpsGuard,
    unifiedReceiptStore,
    getActiveWorkspaceDir,
    getTelemetryStore,
    getLivingMemoryStore,
  } = deps;
  const activeWorkspaceDir = getActiveWorkspaceDir();
  const workspaceName = activeWorkspaceDir.split(/[\\/]/).filter(Boolean).pop() || 'agent-os-workspace';

  if (path === '/api/ops/sandbox-status' && method === 'GET') {
    const sandbox = probeOsSandboxCapabilities();
    sendJson(
      res,
      {
        ok: true,
        sandbox,
        workspaceRoot: activeWorkspaceDir,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/otel' && method === 'GET') {
    const telemetry = getTelemetryStore();
    const outcomes = telemetry.listOutcomes(200).map((o) => ({
      id: o.id,
      taskId: o.taskId,
      agentSlug: o.agentSlug,
      skillSlugs: o.skillRefs,
      model: o.model,
      provider: o.runtime,
      status: o.status,
      tokensUsed: o.tokensUsed,
      costUsd: o.costUsd,
      latencyMs: o.durationMs,
      createdAt: o.createdAt,
    }));
    const decisionReceipts = unifiedReceiptStore
      .list()
      .map((r) => r.decision_receipt)
      .filter((r): r is DecisionReceipt => Boolean(r));
    const payload = exportOpenTelemetryTraces({
      serviceName: 'agent-os-protocol',
      serviceVersion: '2.5.1',
      workspaceName,
      outcomes,
      automations: automationEngine.listHistory(100),
      decisionReceipts,
    });
    if (url.searchParams.get('download') === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="agent-os-otel-traces.json"');
    }
    sendJson(res, payload, 200, req);
    return true;
  }

  if (path === '/api/ops/audit-bundle' && method === 'GET') {
    const events = await localLobbyStore.listEvents(localLobbyId);
    const receiptsByDigest = new Map<string, DecisionReceipt>();
    for (const r of unifiedReceiptStore.list()) {
      if (r.decision_receipt) {
        receiptsByDigest.set(r.decision_receipt.payload_digest, r.decision_receipt);
      }
    }
    for (const reqItem of await localLobbyStore.listLobbyRequests(localLobbyId)) {
      if (reqItem.decision_receipt) {
        receiptsByDigest.set(reqItem.decision_receipt.payload_digest, reqItem.decision_receipt);
      }
    }
    const bundle = exportGovernanceAuditBundle({
      workspaceName,
      protocolVersion: '2.5.1',
      lobbyId: localLobbyId,
      events,
      decisionReceipts: [...receiptsByDigest.values()],
    });
    if (url.searchParams.get('download') === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="governance.agent-os-audit.json"');
    }
    sendJson(res, { ok: true, bundle }, 200, req);
    return true;
  }

  if (path === '/api/ops/workspace-export' && method === 'GET') {
    const memStore = getLivingMemoryStore();
    const pinnedMemories = memStore.listMemories({ pinnedOnly: true, limit: 200 }).map((m) => ({
      id: m.id,
      scope: m.scopePath,
      agentSlug: m.agentSlug,
      title: m.title,
      content: m.content,
      pinned: true,
    }));
    const blackboards = coordinator.blackboards.list().map((b) => ({
      id: b.goalId,
      goalTitle: b.title,
      status: 'active',
      decisions: [...b.decisions],
      openQuestions: [...b.openQuestions],
      artifacts: b.contracts.map((c) => c.name),
    }));
    const automationRules = automationEngine.listRules().map((r) => ({
      id: r.id,
      name: r.name,
      enabled: r.enabled,
      trigger: r.trigger,
      targetAgent: r.targetAgent,
      promptTemplate: r.promptTemplate,
      cooldownMs: r.cooldownMs,
      maxBudgetUsd: r.maxBudgetUsd,
    }));
    const finopsSummary = workspaceFinOpsGuard.getSummary();
    const exported = exportWorkspaceBundle({
      workspaceName,
      protocolVersion: '2.5.1',
      pinnedMemories,
      blackboards,
      automationRules,
      finopsPolicy: finopsSummary.policy as unknown as Record<string, unknown>,
    });
    if (url.searchParams.get('download') === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="workspace.agent-os-bundle.json"');
    }
    sendJson(
      res,
      {
        ok: true,
        bundle: exported.bundle,
        strippedSecretFields: exported.strippedSecretFields,
        redactedStrings: exported.redactedStrings,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/workspace-import' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const rawBundle = body.bundle && typeof body.bundle === 'object' ? body.bundle : body;
    const imported = importWorkspaceBundle(rawBundle);
    if (!imported.ok || !imported.bundle) {
      sendJson(
        res,
        { ok: false, error: 'Bundle rejected by security or integrity checks.', rejectedReasons: imported.rejectedReasons },
        400,
        req,
      );
      return true;
    }
    const memStore = getLivingMemoryStore();
    let restoredMemories = 0;
    for (const mem of imported.bundle.pinnedMemories) {
      if (mem.content) {
        memStore.addMemory({
          title: mem.title || 'Imported memory',
          content: mem.content,
          agentSlug: mem.agentSlug || '',
          scopePath: mem.scope || '',
          pinned: true,
        });
        restoredMemories += 1;
      }
    }
    let restoredAutomations = 0;
    for (const rule of imported.bundle.automationRules) {
      if (rule.name && rule.promptTemplate && (rule.trigger?.kind === 'cron' || rule.trigger?.kind === 'event')) {
        try {
          automationEngine.addRule({
            name: rule.name,
            enabled: rule.enabled,
            trigger: rule.trigger as AutomationTrigger,
            targetAgent: rule.targetAgent || 'backend',
            promptTemplate: rule.promptTemplate,
            cooldownMs: rule.cooldownMs ?? 60_000,
            maxBudgetUsd: rule.maxBudgetUsd ?? 1.0,
          });
          restoredAutomations += 1;
        } catch {
          // Skip invalid cron/event rules on import
        }
      }
    }
    if (imported.bundle.finopsPolicy && typeof imported.bundle.finopsPolicy === 'object') {
      const fp = imported.bundle.finopsPolicy;
      workspaceFinOpsGuard.updatePolicy({
        ...(typeof fp.dailyBudgetUsd === 'number' ? { dailyBudgetUsd: fp.dailyBudgetUsd } : {}),
        ...(typeof fp.monthlyBudgetUsd === 'number' ? { monthlyBudgetUsd: fp.monthlyBudgetUsd } : {}),
        ...(typeof fp.maxSingleCallUsd === 'number' ? { maxSingleCallUsd: fp.maxSingleCallUsd } : {}),
        ...(typeof fp.requireLocalForSensitive === 'boolean'
          ? { requireLocalForSensitive: fp.requireLocalForSensitive }
          : {}),
      });
    }
    sendJson(
      res,
      {
        ok: true,
        summary: imported.summary,
        restored: { memories: restoredMemories, automations: restoredAutomations },
      },
      200,
      req,
    );
    return true;
  }

  return false;
}
