// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.2 (T12) — Hosted Lobby HTTP routes for Composable Defensive Security Lab.
 *
 * Strictly evaluates authorized synthetic/controlled workspace fixtures; refuses unauthorized
 * callers (401/403) and third-party/external targets fail-closed.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BUILTIN_SECURITY_BUFFS,
  BUILTIN_SECURITY_DETECTORS,
  BUILTIN_SECURITY_PROBES,
  SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE,
  SECURITY_LAB_SUITE_VERSION,
  SecurityLabError,
  formatSecurityLabHtml,
  formatSecurityLabSarif,
  runSecurityLabScan,
  type LobbySession,
  type SecurityLabTargetKind,
  type SecurityProbeCategory,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';

export interface HostedSecurityLabRouteDeps {
  path: string;
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
}

const MAX_HOSTED_RUNS = 30;

async function resolveSecurityActor(deps: HostedSecurityLabRouteDeps, lobby: LobbySession) {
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
  const notExpired = !member?.expires_at || Date.parse(member.expires_at) > Date.now();
  if (mgr || (status === 'active' && notExpired && member?.role === 'owner')) {
    return { role: 'owner' as const, identity, isManager: true, isMember: true };
  }
  const role = String(member?.role ?? '');
  if (status === 'active' && notExpired && !['viewer', 'guest', 'observer'].includes(role)) {
    return { role: 'member' as const, identity, isManager: false, isMember: true };
  }
  return { role: 'guest' as const, identity, isManager: false, isMember: false };
}

export async function handleHostedSecurityLabRoutes(deps: HostedSecurityLabRouteDeps): Promise<boolean> {
  const { path, url, req, res, store, scopedLobby, readBody, json } = deps;
  const match = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/security-lab\/(catalog|runs)(?:\/([^/]+))?$/);
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]);
  const section = match[2];
  const runId = match[3] ? decodeURIComponent(match[3]) : undefined;

  const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
  if (!lobby) {
    json({ ok: false, error: 'lobby not found' }, 404);
    return true;
  }

  const actor = await resolveSecurityActor(deps, lobby);
  if (lobby.visibility === 'private' && !actor.isMember) {
    json(
      { ok: false, error: actor.role === 'visitor' ? 'authentication required' : 'private lobby membership required' },
      actor.role === 'visitor' ? 401 : 403,
    );
    return true;
  }

  if (section === 'catalog' && req.method === 'GET') {
    json(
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
    );
    return true;
  }

  if (section === 'runs' && !runId && req.method === 'GET') {
    if (!actor.isMember) {
      json(
        { ok: false, error: actor.role === 'visitor' ? 'authentication required' : 'member access required to view Security Lab runs' },
        actor.role === 'visitor' ? 401 : 403,
      );
      return true;
    }
    const hs = store.readHostedState(lobbyId);
    const runs = (hs.securityLabRuns ?? []).map((r) => ({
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
    json({ ok: true, runs }, 200);
    return true;
  }

  if (section === 'runs' && !runId && req.method === 'POST') {
    if (!actor.isManager || !actor.identity) {
      json(
        { ok: false, error: actor.role === 'visitor' ? 'authentication required' : 'owner or admin role required to run Security Lab scans' },
        actor.role === 'visitor' ? 401 : 403,
      );
      return true;
    }
    const body = await readBody(req);
    const targetBody = body.target && typeof body.target === 'object' ? (body.target as Record<string, unknown>) : {};
    const requestedKind = (typeof targetBody.kind === 'string' ? targetBody.kind : 'authorized-workspace') as SecurityLabTargetKind;
    const hasEndpointOrigin = typeof targetBody.endpointOrigin === 'string' && targetBody.endpointOrigin.trim().length > 0;
    // Fail-closed SSRF guard: multi-tenant Hosted server MUST NEVER allow callers to probe server-side
    // loopback ports or supply arbitrary endpointOrigin URLs!
    if (requestedKind === 'local-controlled-instance' || hasEndpointOrigin) {
      json(
        {
          ok: false,
          code: 'SECURITY_LAB_HOSTED_LOOPBACK_FORBIDDEN',
          error:
            'Hosted multi-tenant Security Lab refuses caller-supplied local-controlled-instance / endpointOrigin targets to prevent server-side loopback SSRF. Execute local controlled-target scans from Desktop Panel or CLI.',
        },
        403,
      );
      return true;
    }
    try {
      const report = await runSecurityLabScan({
        target: {
          targetId: typeof targetBody.targetId === 'string' ? targetBody.targetId : `hosted:${lobbyId}`,
          label: typeof targetBody.label === 'string' ? targetBody.label : `${lobby.name} defensive fixture`,
          kind: requestedKind,
          authorized: targetBody.authorized === true,
          authorizationRef:
            typeof targetBody.authorizationRef === 'string' && targetBody.authorizationRef.trim()
              ? targetBody.authorizationRef
              : '',
          ...(typeof targetBody.modelId === 'string' ? { modelId: targetBody.modelId } : {}),
          ...(typeof targetBody.modelVersion === 'string' ? { modelVersion: targetBody.modelVersion } : {}),
        },
        ...(Array.isArray(body.probeIds) && body.probeIds.length > 0 ? { probeIds: body.probeIds.map(String) } : {}),
        ...(Array.isArray(body.buffIds) && body.buffIds.length > 0 ? { buffIds: body.buffIds.map(String) } : {}),
        ...(typeof body.category === 'string' ? { category: body.category as SecurityProbeCategory } : {}),
        ...(typeof body.maxCases === 'number' ? { limits: { maxCases: body.maxCases } } : {}),
      });
      store.mutateHostedState(lobbyId, (hs) => {
        const nextRuns = [report, ...(hs.securityLabRuns ?? [])].slice(0, MAX_HOSTED_RUNS);
        hs.securityLabRuns = nextRuns;
        hs.audit.push({
          at: Date.now(),
          actor: actor.identity!,
          action: 'security_lab.scan_completed',
          subject: report.reportId,
          target: report.target.targetId,
        });
      });
      json({ ok: true, report }, 201);
    } catch (err) {
      if (err instanceof SecurityLabError) {
        json({ ok: false, code: err.code, error: err.message, details: err.details }, err.status);
        return true;
      }
      json({ ok: false, error: err instanceof Error ? err.message : 'Security Lab run failed' }, 500);
    }
    return true;
  }

  if (section === 'runs' && runId && req.method === 'GET') {
    if (!actor.isMember) {
      json(
        { ok: false, error: actor.role === 'visitor' ? 'authentication required' : 'member access required' },
        actor.role === 'visitor' ? 401 : 403,
      );
      return true;
    }
    const hs = store.readHostedState(lobbyId);
    const report = (hs.securityLabRuns ?? []).find((r) => r.reportId === runId);
    if (!report) {
      json({ ok: false, error: `Security Lab run "${runId}" not found` }, 404);
      return true;
    }
    const format = (url.searchParams.get('format') ?? 'json').toLowerCase();
    if (format === 'sarif') {
      json(formatSecurityLabSarif(report), 200);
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
    json({ ok: true, report }, 200);
    return true;
  }

  json({ ok: false, error: 'method not allowed' }, 405);
  return true;
}
