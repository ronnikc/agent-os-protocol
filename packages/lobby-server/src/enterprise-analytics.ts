// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Enterprise Governance Analytics, External Auditor Workspaces & Scheduled
 * Compliance Evidence Pack Exporter (`AO-28E`).
 *
 * Security invariants:
 * - Zero-PII KPI aggregation strictly scoped by `tenant_id` (`TENANT_ISOLATION_VIOLATION`).
 * - External Auditor Capability Tokens (`R28-06`) are strictly read-only
 *   (`AUDITOR_WRITE_FORBIDDEN`), tenant-scoped, short-lived (`AUDITOR_TOKEN_EXPIRED`),
 *   and immediately revocable via `KillSwitchController` (`AUDITOR_TOKEN_REVOKED`).
 * - Scheduled EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs carry the mandatory
 *   `TECHNICAL EVIDENCE ARTIFACT ONLY` disclaimer and deterministic SHA-256 digest.
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  canonicalDecisionJson,
  KillSwitchController,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  TENANT_ISOLATION_VIOLATION_CODE,
  type TenantContext,
} from './saas-multitenancy.js';

export const AUDITOR_WRITE_FORBIDDEN_CODE = 'AUDITOR_WRITE_FORBIDDEN' as const;
export const AUDITOR_TOKEN_EXPIRED_CODE = 'AUDITOR_TOKEN_EXPIRED' as const;
export const AUDITOR_TOKEN_REVOKED_CODE = 'AUDITOR_TOKEN_REVOKED' as const;
export const AUDITOR_TOKEN_INVALID_CODE = 'AUDITOR_TOKEN_INVALID' as const;

export interface GovernanceTelemetryRecord {
  tenantId: string;
  eventId: string;
  teamId: string;
  agentId: string;
  modelId: string;
  outcome: 'approved' | 'refused';
  refusalCode?: string;
  approvalLatencyMs: number;
  pqHybridVerified: boolean;
  costUsd: number;
  recordedAt: string;
}

export interface EnterpriseGovernanceKpiReport {
  tenantId: string;
  period: string;
  totalEvents: number;
  approvedCount: number;
  refusedCount: number;
  approvalLatencyMs: { p50: number; p95: number; mean: number };
  refusalBreakdown: Record<string, number>;
  hybridPqCoveragePct: number;
  finOpsSpendUsd: {
    total: number;
    byTeam: Record<string, number>;
    byAgent: Record<string, number>;
    byModel: Record<string, number>;
  };
  reportSha256: string;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export class EnterpriseGovernanceAnalyticsEngine {
  private readonly records: GovernanceTelemetryRecord[] = [];

  ingest(record: GovernanceTelemetryRecord): void {
    this.records.push({ ...record });
  }

  computeTenantReport(
    ctx: TenantContext,
    targetTenantId: string,
    period: string,
  ):
    | { ok: true; report: EnterpriseGovernanceKpiReport }
    | { ok: false; code: typeof TENANT_ISOLATION_VIOLATION_CODE; error: string } {
    if (ctx.tenantId !== ctx.jwtTenantClaim || ctx.tenantId !== targetTenantId) {
      return {
        ok: false,
        code: TENANT_ISOLATION_VIOLATION_CODE,
        error: `Cross-tenant analytics access denied (${ctx.tenantId} -> ${targetTenantId}).`,
      };
    }

    const matching = this.records.filter(
      (r) => r.tenantId === targetTenantId && r.recordedAt.startsWith(period),
    );
    const latencies = matching.map((m) => m.approvalLatencyMs).sort((a, b) => a - b);
    const mean =
      latencies.length > 0
        ? Number((latencies.reduce((acc, v) => acc + v, 0) / latencies.length).toFixed(2))
        : 0;

    let approvedCount = 0;
    let refusedCount = 0;
    let pqCount = 0;
    let totalCost = 0;
    const refusalBreakdown: Record<string, number> = {};
    const byTeam: Record<string, number> = {};
    const byAgent: Record<string, number> = {};
    const byModel: Record<string, number> = {};

    for (const r of matching) {
      if (r.outcome === 'approved') approvedCount += 1;
      else {
        refusedCount += 1;
        const code = r.refusalCode ?? 'UNSPECIFIED_REFUSAL';
        refusalBreakdown[code] = (refusalBreakdown[code] ?? 0) + 1;
      }
      if (r.pqHybridVerified) pqCount += 1;
      totalCost += r.costUsd;
      byTeam[r.teamId] = Number(((byTeam[r.teamId] ?? 0) + r.costUsd).toFixed(6));
      byAgent[r.agentId] = Number(((byAgent[r.agentId] ?? 0) + r.costUsd).toFixed(6));
      byModel[r.modelId] = Number(((byModel[r.modelId] ?? 0) + r.costUsd).toFixed(6));
    }

    const hybridPqCoveragePct =
      matching.length > 0 ? Number(((pqCount / matching.length) * 100).toFixed(2)) : 0;

    const base = {
      tenantId: targetTenantId,
      period,
      totalEvents: matching.length,
      approvedCount,
      refusedCount,
      approvalLatencyMs: {
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
        mean,
      },
      refusalBreakdown,
      hybridPqCoveragePct,
      finOpsSpendUsd: {
        total: Number(totalCost.toFixed(6)),
        byTeam,
        byAgent,
        byModel,
      },
    };

    const reportSha256 = createHash('sha256').update(canonicalDecisionJson(base), 'utf8').digest('hex');
    return {
      ok: true,
      report: { ...base, reportSha256 },
    };
  }
}

export interface ExternalAuditorTokenPayload {
  tokenId: string;
  tenantId: string;
  auditorLabel: string;
  scopes: ReadonlyArray<'read:audit-bundles' | 'read:execution-attestations' | 'read:compliance-packs'>;
  readOnly: true;
  issuedAtSec: number;
  expiresAtSec: number;
}

export interface IssuedExternalAuditorWorkspace {
  tokenId: string;
  token: string;
  tenantId: string;
  expiresAt: string;
  auditorPortalUrl: string;
}

/**
 * Issues and verifies strictly read-only, time-scoped, tenant-bound External Auditor
 * Capability Tokens with instant `KillSwitchController` revocation (`R28-06`).
 */
export class ExternalAuditorWorkspaceService {
  private readonly signingSecret: Buffer;
  private readonly revokedTokenIds = new Set<string>();
  private readonly killSwitch?: KillSwitchController;

  constructor(options: { signingSecret?: string; killSwitch?: KillSwitchController } = {}) {
    this.signingSecret = options.signingSecret
      ? Buffer.from(options.signingSecret, 'utf8')
      : randomBytes(32);
    this.killSwitch = options.killSwitch;
  }

  issueReadOnlyToken(input: {
    ctx: TenantContext;
    auditorLabel: string;
    ttlSeconds: number;
    portalBaseUrl?: string;
    nowSec?: number;
  }):
    | { ok: true; workspace: IssuedExternalAuditorWorkspace }
    | { ok: false; code: string; error: string } {
    if (input.ctx.tenantId !== input.ctx.jwtTenantClaim) {
      return {
        ok: false,
        code: TENANT_ISOLATION_VIOLATION_CODE,
        error: 'Tenant context mismatch while issuing auditor token.',
      };
    }
    if (input.ctx.actorRole !== 'owner' && input.ctx.actorRole !== 'approver') {
      return {
        ok: false,
        code: 'AUDITOR_ISSUER_ROLE_REQUIRED',
        error: 'Only tenant owners or approvers may issue External Auditor Capability Tokens.',
      };
    }
    const clampedTtl = Math.min(Math.max(60, Math.floor(input.ttlSeconds)), 7 * 24 * 3600);
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    const tokenId = `aud_${randomUUID().slice(0, 12)}`;
    const payload: ExternalAuditorTokenPayload = {
      tokenId,
      tenantId: input.ctx.tenantId,
      auditorLabel: input.auditorLabel.trim() || 'external-auditor',
      scopes: ['read:audit-bundles', 'read:execution-attestations', 'read:compliance-packs'],
      readOnly: true,
      issuedAtSec: nowSec,
      expiresAtSec: nowSec + clampedTtl,
    };

    const bodyB64 = Buffer.from(canonicalDecisionJson(payload), 'utf8').toString('base64url');
    const sigB64 = createHmac('sha256', this.signingSecret).update(bodyB64, 'utf8').digest('base64url');
    const token = `aosaud1.${bodyB64}.${sigB64}`;
    const portalBase = (input.portalBaseUrl ?? 'https://agent-os-protocol.com/auditor-portal/').replace(/\/+$/, '');
    const auditorPortalUrl = `${portalBase}/#tenant=${encodeURIComponent(input.ctx.tenantId)}&auditorTokenId=${encodeURIComponent(tokenId)}`;

    return {
      ok: true,
      workspace: {
        tokenId,
        token,
        tenantId: input.ctx.tenantId,
        expiresAt: new Date(payload.expiresAtSec * 1000).toISOString(),
        auditorPortalUrl,
      },
    };
  }

  revokeToken(tokenId: string): void {
    this.revokedTokenIds.add(tokenId);
  }

  authorizeRequest(input: {
    token: string;
    targetTenantId: string;
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    nowSec?: number;
  }):
    | { ok: true; payload: ExternalAuditorTokenPayload }
    | {
        ok: false;
        code:
          | typeof AUDITOR_WRITE_FORBIDDEN_CODE
          | typeof AUDITOR_TOKEN_EXPIRED_CODE
          | typeof AUDITOR_TOKEN_REVOKED_CODE
          | typeof AUDITOR_TOKEN_INVALID_CODE
          | typeof TENANT_ISOLATION_VIOLATION_CODE;
        error: string;
      } {
    if (input.method !== 'GET') {
      return {
        ok: false,
        code: AUDITOR_WRITE_FORBIDDEN_CODE,
        error: `External Auditor Capability Tokens are strictly read-only (${input.method} denied).`,
      };
    }

    const parts = String(input.token ?? '').split('.');
    if (parts.length !== 3 || parts[0] !== 'aosaud1') {
      return { ok: false, code: AUDITOR_TOKEN_INVALID_CODE, error: 'Malformed auditor token.' };
    }
    const [, bodyB64, sigB64] = parts;
    const expectedSig = createHmac('sha256', this.signingSecret).update(bodyB64, 'utf8').digest();
    const suppliedSig = Buffer.from(sigB64, 'base64url');
    if (suppliedSig.length !== expectedSig.length || !timingSafeEqual(suppliedSig, expectedSig)) {
      return { ok: false, code: AUDITOR_TOKEN_INVALID_CODE, error: 'Invalid auditor token signature.' };
    }

    let payload: ExternalAuditorTokenPayload;
    try {
      payload = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8')) as ExternalAuditorTokenPayload;
    } catch {
      return { ok: false, code: AUDITOR_TOKEN_INVALID_CODE, error: 'Invalid auditor token JSON.' };
    }

    if (payload.tenantId !== input.targetTenantId) {
      return {
        ok: false,
        code: TENANT_ISOLATION_VIOLATION_CODE,
        error: `Auditor token for "${payload.tenantId}" cannot read tenant "${input.targetTenantId}".`,
      };
    }

    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    if (nowSec > payload.expiresAtSec) {
      return { ok: false, code: AUDITOR_TOKEN_EXPIRED_CODE, error: 'External auditor token expired.' };
    }

    if (this.revokedTokenIds.has(payload.tokenId)) {
      return { ok: false, code: AUDITOR_TOKEN_REVOKED_CODE, error: 'External auditor token has been revoked.' };
    }

    if (this.killSwitch) {
      const ksCheck = this.killSwitch.check({
        agentId: payload.tokenId,
        mandateRef: payload.tenantId,
      });
      if (!ksCheck.allowed) {
        return {
          ok: false,
          code: AUDITOR_TOKEN_REVOKED_CODE,
          error: `External auditor access halted via KillSwitchController (${ksCheck.reason ?? ksCheck.code}).`,
        };
      }
    }

    return { ok: true, payload };
  }
}

export type ComplianceFrameworkId = 'eu-ai-act' | 'iso-27001' | 'soc-2';

export interface ScheduledComplianceDrop {
  schema: 'agent-os-scheduled-compliance-drop/v1';
  dropId: string;
  tenantId: string;
  schedule: 'weekly' | 'monthly';
  frameworks: ComplianceFrameworkId[];
  period: string;
  disclaimer: string;
  kpiReport: EnterpriseGovernanceKpiReport;
  decisionReceiptDigests: string[];
  executionAttestationDigests: string[];
  generatedAt: string;
  dropSha256: string;
}

export class ScheduledComplianceDropExporter {
  exportDrop(input: {
    tenantId: string;
    schedule: 'weekly' | 'monthly';
    frameworks: ComplianceFrameworkId[];
    period: string;
    kpiReport: EnterpriseGovernanceKpiReport;
    receipts: DecisionReceipt[];
    executionAttestationDigests: string[];
    generatedAt?: string;
  }): ScheduledComplianceDrop {
    const base = {
      schema: 'agent-os-scheduled-compliance-drop/v1' as const,
      dropId: `drop_${input.tenantId}_${input.period}_${input.schedule}`,
      tenantId: input.tenantId,
      schedule: input.schedule,
      frameworks: [...input.frameworks],
      period: input.period,
      disclaimer:
        'TECHNICAL EVIDENCE ARTIFACT ONLY — Cryptographically verifiable governance telemetry supporting EU AI Act / ISO 27001 / SOC 2 assessments; does not constitute legal certification.',
      kpiReport: input.kpiReport,
      decisionReceiptDigests: input.receipts.map((r) => r.payload_digest),
      executionAttestationDigests: [...input.executionAttestationDigests],
      generatedAt: input.generatedAt ?? new Date().toISOString(),
    };

    const dropSha256 = createHash('sha256')
      .update(`agent-os-scheduled-compliance-drop-v1:${canonicalDecisionJson(base)}`, 'utf8')
      .digest('hex');

    return { ...base, dropSha256 };
  }
}
