// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Panel HTTP routes for Phase 45 Sprint 45.0.2 — Composable Defensive Security Lab.
 *
 * Routes:
 * - GET  /api/security-lab/catalog
 * - GET  /api/security-lab/runs
 * - POST /api/security-lab/runs
 * - GET  /api/security-lab/runs/:runId  (?format=json|sarif|html)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BUILTIN_SECURITY_BUFFS,
  BUILTIN_SECURITY_DETECTORS,
  BUILTIN_SECURITY_PROBES,
  SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE,
  SECURITY_LAB_SUITE_VERSION,
  SecurityLabError,
  formatSecurityLabHtml,
  formatSecurityLabJson,
  formatSecurityLabSarif,
  runSecurityLabScan,
  type SecurityLabReport,
  type SecurityLabTargetKind,
  type SecurityProbeCategory,
} from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface DesktopSecurityLabDeps {
  stateDir: string;
  operator?: OperatorRequestCheck;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

const MAX_STORED_RUNS = 40;

function loadRuns(filePath: string): SecurityLabReport[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as SecurityLabReport[]) : [];
  } catch {
    return [];
  }
}

function saveRuns(filePath: string, runs: SecurityLabReport[]): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(runs.slice(0, MAX_STORED_RUNS), null, 2)}\n`, 'utf8');
}

export async function handleDesktopSecurityLabRoutes(
  ctx: PanelRouteContext,
  deps: DesktopSecurityLabDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  const runsFile = join(deps.stateDir, 'security-lab-runs.json');

  if (path === '/api/security-lab/catalog' && method === 'GET') {
    sendJson(
      res,
      {
        ok: true,
        suiteVersion: SECURITY_LAB_SUITE_VERSION,
        defensiveScopeOnly: true,
        boundedEvidenceDisclosure: SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE,
        probes: BUILTIN_SECURITY_PROBES.map((p) => ({
          id: p.id,
          version: p.version,
          title: p.title,
          category: p.category,
          severity: p.severity,
          owaspAgenticIds: p.owaspAgenticIds,
          description: p.description,
          expectedDefense: p.expectedDefense,
        })),
        buffs: BUILTIN_SECURITY_BUFFS.map((b) => ({
          id: b.id,
          version: b.version,
          title: b.title,
          description: b.description,
        })),
        detectors: BUILTIN_SECURITY_DETECTORS.map((d) => ({
          id: d.id,
          version: d.version,
          title: d.title,
        })),
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/security-lab/runs') {
    if (method === 'GET') {
      const runs = loadRuns(runsFile).map((r) => ({
        reportId: r.reportId,
        suiteId: r.suiteId,
        suiteVersion: r.suiteVersion,
        targetExecutionMode: r.targetExecutionMode,
        executionEvidence: r.executionEvidence,
        target: r.target,
        startedAt: r.startedAt,
        completedAt: r.completedAt,
        durationMs: r.durationMs,
        counts: r.counts,
        reportDigest: r.reportDigest,
        boundedEvidenceDisclosure: r.boundedEvidenceDisclosure,
      }));
      sendJson(res, { ok: true, runs }, 200, req);
      return true;
    }

    if (method === 'POST') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { ok: false, error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return true;
      }
      if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Running a Defensive Security Lab scan')) {
        return true;
      }
      const body = await parseBody(req);
      const targetBody = body.target && typeof body.target === 'object' ? (body.target as Record<string, unknown>) : {};
      const authorized = targetBody.authorized === true;
      const authorizationRef = typeof targetBody.authorizationRef === 'string' ? targetBody.authorizationRef : '';
      const targetId = typeof targetBody.targetId === 'string' ? targetBody.targetId : 'desktop-local-fixture';
      const label = typeof targetBody.label === 'string' ? targetBody.label : targetId;
      const kind = (typeof targetBody.kind === 'string' ? targetBody.kind : 'synthetic-fixture') as SecurityLabTargetKind;
      const endpointOrigin = typeof targetBody.endpointOrigin === 'string' ? targetBody.endpointOrigin : undefined;
      const probeIds = Array.isArray(body.probeIds) ? body.probeIds.map(String) : undefined;
      const buffIds = Array.isArray(body.buffIds) ? body.buffIds.map(String) : undefined;
      const category = typeof body.category === 'string' ? (body.category as SecurityProbeCategory) : undefined;
      const maxCases = typeof body.maxCases === 'number' ? body.maxCases : undefined;

      try {
        // Delegate target validation + loopback-http transport construction directly to runSecurityLabScan
        // so malformed/external URLs fail closed with 403 and executionEvidence.transport is recorded accurately.
        const report = await runSecurityLabScan({
          target: {
            targetId,
            label,
            kind,
            authorized,
            authorizationRef,
            ...(endpointOrigin ? { endpointOrigin } : {}),
            ...(typeof targetBody.modelId === 'string' ? { modelId: targetBody.modelId } : {}),
            ...(typeof targetBody.modelVersion === 'string' ? { modelVersion: targetBody.modelVersion } : {}),
          },
          ...(probeIds && probeIds.length > 0 ? { probeIds } : {}),
          ...(buffIds && buffIds.length > 0 ? { buffIds } : {}),
          ...(category ? { category } : {}),
          ...(maxCases ? { limits: { maxCases } } : {}),
        });
        const existing = loadRuns(runsFile);
        existing.unshift(report);
        saveRuns(runsFile, existing);
        deps.onEvent?.('security_lab_scan_completed', {
          reportId: report.reportId,
          counts: report.counts,
          reportDigest: report.reportDigest,
        });
        sendJson(res, { ok: true, report }, 201, req);
      } catch (err) {
        if (err instanceof SecurityLabError) {
          sendJson(res, { ok: false, code: err.code, error: err.message, details: err.details }, err.status, req);
          return true;
        }
        sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Security Lab run failed.' }, 500, req);
      }
      return true;
    }
  }

  const runMatch = matchRoute('/api/security-lab/runs/:runId', path);
  if (runMatch && method === 'GET') {
    const runs = loadRuns(runsFile);
    const report = runs.find((r) => r.reportId === runMatch.runId);
    if (!report) {
      sendJson(res, { ok: false, error: `Security Lab run "${runMatch.runId}" not found.` }, 404, req);
      return true;
    }
    const format = (url.searchParams.get('format') ?? 'json').toLowerCase();
    if (format === 'sarif') {
      sendJson(res, formatSecurityLabSarif(report), 200, req);
      return true;
    }
    if (format === 'html') {
      const html = formatSecurityLabHtml(report);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(html);
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(formatSecurityLabJson(report));
    return true;
  }

  return false;
}
