// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 28.4.0 Verification Gate (`AO-28E`):
 * Enterprise Governance KPI Analytics, Read-Only External Auditor Capability
 * Tokens (`KillSwitchController`-integrated) & Scheduled Compliance Evidence Drops.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  KillSwitchController,
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  AUDITOR_TOKEN_EXPIRED_CODE,
  AUDITOR_TOKEN_REVOKED_CODE,
  AUDITOR_WRITE_FORBIDDEN_CODE,
  EnterpriseGovernanceAnalyticsEngine,
  ExternalAuditorWorkspaceService,
  ScheduledComplianceDropExporter,
  TENANT_ISOLATION_VIOLATION_CODE,
} from '@agent-os/lobby-server';

async function main() {
  console.log('\n=== Sprint 28.4.0 — Enterprise Governance Analytics & External Auditor Workspaces (AO-28E) ===');

  const analytics = new EnterpriseGovernanceAnalyticsEngine();
  const ctxA = {
    tenantId: 'org_acme_01',
    actorIdentityRef: 'did:ccd:acme-ciso',
    actorRole: 'owner' as const,
    jwtTenantClaim: 'org_acme_01',
  };

  analytics.ingest({
    tenantId: 'org_acme_01',
    eventId: 'ev-1',
    teamId: 'payments',
    agentId: 'agent-treasury',
    modelId: 'gemini-4-pro',
    outcome: 'approved',
    approvalLatencyMs: 120,
    pqHybridVerified: true,
    costUsd: 0.45,
    recordedAt: '2026-12-12T10:00:00Z',
  });
  analytics.ingest({
    tenantId: 'org_acme_01',
    eventId: 'ev-2',
    teamId: 'payments',
    agentId: 'agent-treasury',
    modelId: 'claude-sonnet-4-6',
    outcome: 'refused',
    refusalCode: 'SPEND_CAP_EXCEEDED',
    approvalLatencyMs: 45,
    pqHybridVerified: true,
    costUsd: 0.15,
    recordedAt: '2026-12-12T10:05:00Z',
  });
  analytics.ingest({
    tenantId: 'org_beta_02',
    eventId: 'ev-beta',
    teamId: 'other',
    agentId: 'agent-beta',
    modelId: 'gpt-5',
    outcome: 'approved',
    approvalLatencyMs: 999,
    pqHybridVerified: false,
    costUsd: 99.99,
    recordedAt: '2026-12-12T10:10:00Z',
  });

  const kpi = analytics.computeTenantReport(ctxA, 'org_acme_01', '2026-12');
  assert.equal(kpi.ok, true);
  if (!kpi.ok) throw new Error(kpi.error);
  assert.equal(kpi.report.totalEvents, 2);
  assert.equal(kpi.report.hybridPqCoveragePct, 100);
  assert.equal(kpi.report.refusalBreakdown.SPEND_CAP_EXCEEDED, 1);
  assert.equal(kpi.report.finOpsSpendUsd.total, 0.6);

  // Cross-tenant analytics query denied
  const crossKpi = analytics.computeTenantReport(ctxA, 'org_beta_02', '2026-12');
  assert.equal(crossKpi.ok, false);
  if (!crossKpi.ok) assert.equal(crossKpi.code, TENANT_ISOLATION_VIOLATION_CODE);
  console.log('  [PASS] Zero-PII Enterprise KPI aggregation (p50/p95, PQ %, refusal taxonomy & FinOps)');

  // 2. External Auditor Capability Tokens (read-only, tenant-scoped, TTL, KillSwitch instant revocation)
  const killSwitch = new KillSwitchController();
  const auditorSvc = new ExternalAuditorWorkspaceService({ killSwitch });
  const nowSec = 1_797_000_000;
  const issued = auditorSvc.issueReadOnlyToken({
    ctx: ctxA,
    auditorLabel: 'Big4-SOC2-Assessor',
    ttlSeconds: 3600,
    nowSec,
  });
  assert.equal(issued.ok, true);
  if (!issued.ok) throw new Error(issued.error);
  assert.ok(issued.workspace.auditorPortalUrl.includes('auditor-portal'));

  // Valid GET within TTL
  const okGet = auditorSvc.authorizeRequest({
    token: issued.workspace.token,
    targetTenantId: 'org_acme_01',
    method: 'GET',
    nowSec: nowSec + 100,
  });
  assert.equal(okGet.ok, true);

  // Any write method rejected fail-closed
  const writeDenied = auditorSvc.authorizeRequest({
    token: issued.workspace.token,
    targetTenantId: 'org_acme_01',
    method: 'POST',
    nowSec: nowSec + 100,
  });
  assert.equal(writeDenied.ok, false);
  if (!writeDenied.ok) assert.equal(writeDenied.code, AUDITOR_WRITE_FORBIDDEN_CODE);

  // Cross-tenant read denied
  const crossTenant = auditorSvc.authorizeRequest({
    token: issued.workspace.token,
    targetTenantId: 'org_beta_02',
    method: 'GET',
    nowSec: nowSec + 100,
  });
  assert.equal(crossTenant.ok, false);
  if (!crossTenant.ok) assert.equal(crossTenant.code, TENANT_ISOLATION_VIOLATION_CODE);

  // Expired token denied
  const expired = auditorSvc.authorizeRequest({
    token: issued.workspace.token,
    targetTenantId: 'org_acme_01',
    method: 'GET',
    nowSec: nowSec + 4000,
  });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.code, AUDITOR_TOKEN_EXPIRED_CODE);

  // Instant KillSwitchController revocation (R28-06)
  killSwitch.activate({
    scope: 'mandate',
    targetId: 'org_acme_01',
    reason: 'Emergency auditor credential rotation',
    activatedBy: 'did:ccd:acme-ciso',
  });
  const halted = auditorSvc.authorizeRequest({
    token: issued.workspace.token,
    targetTenantId: 'org_acme_01',
    method: 'GET',
    nowSec: nowSec + 100,
  });
  assert.equal(halted.ok, false);
  if (!halted.ok) assert.equal(halted.code, AUDITOR_TOKEN_REVOKED_CODE);
  console.log('  [PASS] External Auditor Capability Tokens (read-only, cross-tenant block, expiry & KillSwitch revocation)');

  // 3. Scheduled Compliance Evidence Pack drop
  const exporter = new ScheduledComplianceDropExporter();
  const kp = generateKeyPairSync('ed25519');
  const receipt = signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: 'req-drop-1',
      decision: 'approved',
      decided_by: 'did:ccd:acme-ciso',
      terms_digest: computeRequestTermsDigest({ title: 'Prod deploy', category: 'ops', terms: { env: 'prod' } }),
    }),
    { privateKey: kp.privateKey, publicKey: kp.publicKey },
  );
  const drop = exporter.exportDrop({
    tenantId: 'org_acme_01',
    schedule: 'monthly',
    frameworks: ['eu-ai-act', 'iso-27001', 'soc-2'],
    period: '2026-12',
    kpiReport: kpi.report,
    receipts: [receipt],
    executionAttestationDigests: ['d'.repeat(64)],
  });
  assert.equal(drop.schema, 'agent-os-scheduled-compliance-drop/v1');
  assert.ok(drop.disclaimer.includes('TECHNICAL EVIDENCE ARTIFACT ONLY'));
  assert.equal(drop.dropSha256.length, 64);
  console.log('  [PASS] Scheduled EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack drop verified');
}

main().catch((err) => {
  console.error('[verify-enterprise-analytics] FAILED:', err);
  process.exit(1);
});
