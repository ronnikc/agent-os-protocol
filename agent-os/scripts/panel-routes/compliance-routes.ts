// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Enterprise Compliance Evidence Packs & Policy-as-Code
 * (Phase 17 Sprint 17.0.0 / AO-17A):
 *
 *   GET  /api/compliance/export?framework=all|eu-ai-act|iso-27001|soc2
 *   POST /api/compliance/verify
 *   POST /api/compliance/policy/evaluate
 */

import {
  exportComplianceEvidencePack,
  exportOrgGovernanceAuditBundle,
  verifyComplianceEvidencePack,
  type ComplianceFramework,
  type ComplianceEvidencePack,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  evaluateLocalPolicyRuleSet,
  type PolicyEvaluationInput,
  type PolicyRuleSet,
  type UnifiedDecisionReceiptStore,
} from '@agent-os/lobby-server';
import type { PanelRouteContext } from './types.js';

export interface ComplianceRouteDeps {
  localLobbyId: string;
  unifiedReceiptStore: UnifiedDecisionReceiptStore;
  getActiveWorkspaceDir: () => string;
  onEvent?: (type: 'policy_evaluated' | 'capability_refused', payload: Record<string, unknown>) => void;
}

const VALID_FRAMEWORKS = new Set<ComplianceFramework>(['all', 'eu-ai-act', 'iso-27001', 'soc2']);

export async function handleComplianceRoutes(
  ctx: PanelRouteContext,
  deps: ComplianceRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson } = ctx;
  if (!path.startsWith('/api/compliance/')) return false;

  if (path === '/api/compliance/export' && method === 'GET') {
    const rawFw = (url.searchParams.get('framework') || 'all').trim().toLowerCase() as ComplianceFramework;
    const framework: ComplianceFramework = VALID_FRAMEWORKS.has(rawFw) ? rawFw : 'all';
    const workspaceName =
      deps.getActiveWorkspaceDir().split(/[\\/]/).filter(Boolean).pop() || 'agent-os-workspace';
    const receipts = deps.unifiedReceiptStore
      .list()
      .map((r) => r.decision_receipt)
      .filter((r): r is DecisionReceipt => Boolean(r));

    const auditBundle = exportOrgGovernanceAuditBundle({
      orgId: deps.localLobbyId,
      workspaceName,
      lobbyId: deps.localLobbyId,
      decisionReceipts: receipts,
    });

    const pack = exportComplianceEvidencePack({
      framework,
      organizationId: deps.localLobbyId,
      auditBundle,
    });
    if (url.searchParams.get('download') === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="agent-os-compliance-${framework}.json"`);
    }
    sendJson(res, { ok: true, pack }, 200, req);
    return true;
  }

  if (path === '/api/compliance/verify' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const rawPack = (body.pack && typeof body.pack === 'object' ? body.pack : body) as ComplianceEvidencePack;
    const result = verifyComplianceEvidencePack(rawPack);
    sendJson(res, { ok: result.valid, ...result }, result.valid ? 200 : 400, req);
    return true;
  }

  if (path === '/api/compliance/policy/evaluate' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const ruleSet = body.ruleSet as PolicyRuleSet | undefined;
    const context = body.context as PolicyEvaluationInput | undefined;
    if (!ruleSet || !context || typeof context.action !== 'string') {
      sendJson(res, { ok: false, error: 'ruleSet and context (with action) are required.' }, 400, req);
      return true;
    }
    const evaluation = evaluateLocalPolicyRuleSet(ruleSet, context);
    deps.onEvent?.('policy_evaluated', {
      ruleSetName: ruleSet.name,
      action: context.action,
      resource: context.resource,
      allowed: evaluation.allowed,
      matchedRuleId: evaluation.matchedRuleId,
      reason: evaluation.reason,
    });
    if (!evaluation.allowed && evaluation.refusal) {
      deps.onEvent?.('capability_refused', { ...evaluation.refusal });
    }
    sendJson(res, { ok: true, evaluation }, 200, req);
    return true;
  }

  return false;
}
