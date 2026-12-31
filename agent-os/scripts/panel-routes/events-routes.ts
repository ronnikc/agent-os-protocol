// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Panel Control Plane SSE Event Bus, Pair-Phone SVG QR Pairing, Eval Replay &
 * Sandbox Refusal Timeline routes (Phase 18 Sprint 18.3.0 / AO-18D):
 *
 *   GET  /api/events                  — Loopback-only Server-Sent Events stream (zero secrets)
 *   GET  /api/events/recent           — Recent redacted live events & subscriber telemetry
 *   POST /api/events/emit             — Record & broadcast a redacted control-plane event
 *   GET  /api/sandbox/refusals        — OS & Browser sandbox CapabilityRefusalRecord timeline
 *   GET  /api/eval/replay/latest      — Latest `.agent-os-eval.json` model comparison report
 *   POST /api/companion/pair          — Mint short-lived pairing token + inline SVG QR for Mobile Companion PWA
 *   GET  /api/companion/sessions      — List paired companion devices (zero secrets)
 *   POST /api/companion/cosign        — Record companion co-sign & broadcast live `companion_cosigned` SSE
 *   GET  /companion.html              — Serve Mobile Companion PWA locally for LAN/loopback pairing
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  redactSensitiveText,
  type CapabilityRefusalRecord,
} from '@agent-os-protocol/protocol-core';
import { renderCompanionQr, type CompanionPairingManager } from '@agent-os/lobby-server';
import type { PanelRouteContext } from './types.js';

export type PanelLiveEventType =
  | 'connected'
  | 'approval_updated'
  | 'companion_cosigned'
  | 'capability_refused'
  | 'escrow_updated'
  | 'background_run_updated'
  | 'eval_replay_completed'
  | 'policy_evaluated'
  | 'forge_updated'
  | 'process_flow_updated';

export interface PanelLiveEvent {
  id: string;
  type: PanelLiveEventType;
  payload: Record<string, unknown>;
  recordedAt: string;
}

const FORBIDDEN_SSE_KEY_RE =
  /(?:api[_-]?key|secret|password|passwd|private[_-]?key|mnemonic|seed[_-]?phrase|auth[_-]?token|access[_-]?token|refresh[_-]?token|vault[_-]?key)/i;

function scrubEventValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (typeof value === 'string') {
    return redactSensitiveText(value).text;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => scrubEventValue(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SSE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrubEventValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function isLoopbackRemoteAddress(req: IncomingMessage): boolean {
  const addr = String(req.socket?.remoteAddress ?? '').trim().toLowerCase();
  if (!addr) return true;
  return (
    addr === '127.0.0.1' ||
    addr === '::1' ||
    addr === '::ffff:127.0.0.1' ||
    addr === 'localhost'
  );
}

export const renderInlineQrSvg = renderCompanionQr;

export class PanelLiveEventBus {
  private readonly maxEvents: number;
  private readonly history: PanelLiveEvent[] = [];
  private readonly refusals: CapabilityRefusalRecord[] = [];
  private readonly clients = new Set<ServerResponse>();
  private seq = 0;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private latestEvalReport: Record<string, unknown> | null = null;

  constructor(maxEvents = 100) {
    this.maxEvents = Math.max(20, maxEvents);
  }

  publish(type: PanelLiveEventType, rawPayload: Record<string, unknown>): PanelLiveEvent {
    const event: PanelLiveEvent = {
      id: `evt_${++this.seq}_${randomUUID().slice(0, 6)}`,
      type,
      payload: scrubEventValue(rawPayload) as Record<string, unknown>,
      recordedAt: new Date().toISOString(),
    };
    this.history.push(event);
    if (this.history.length > this.maxEvents) {
      this.history.splice(0, this.history.length - this.maxEvents);
    }

    if (type === 'capability_refused') {
      const p = event.payload;
      const rec: CapabilityRefusalRecord = {
        refusalId: typeof p.refusalId === 'string' ? p.refusalId : `ref_sse_${randomUUID().slice(0, 8)}`,
        agentId: typeof p.agentId === 'string' ? p.agentId : 'local-agent',
        action: typeof p.action === 'string' ? p.action : 'unknown',
        resource: typeof p.resource === 'string' ? p.resource : 'workspace',
        reasonCode: (typeof p.reasonCode === 'string' ? p.reasonCode : 'POLICY_DENIED') as CapabilityRefusalRecord['reasonCode'],
        reason: typeof p.reason === 'string' ? p.reason : 'Action refused by governance policy.',
        recordedAt: event.recordedAt,
      };
      this.refusals.unshift(rec);
      if (this.refusals.length > this.maxEvents) {
        this.refusals.length = this.maxEvents;
      }
    }

    if (type === 'eval_replay_completed' && event.payload.report && typeof event.payload.report === 'object') {
      this.latestEvalReport = event.payload.report as Record<string, unknown>;
    }

    const frame = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of [...this.clients]) {
      try {
        if (!client.writableEnded && !client.destroyed) {
          client.write(frame);
        } else {
          this.clients.delete(client);
        }
      } catch {
        this.clients.delete(client);
      }
    }
    return event;
  }

  subscribe(req: IncomingMessage, res: ServerResponse, sinceId?: string): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const connectedEvent: PanelLiveEvent = {
      id: `evt_conn_${randomUUID().slice(0, 6)}`,
      type: 'connected',
      payload: {
        subscribers: this.clients.size + 1,
        recentEvents: this.history.length,
      },
      recordedAt: new Date().toISOString(),
    };
    res.write(`id: ${connectedEvent.id}\nevent: connected\ndata: ${JSON.stringify(connectedEvent)}\n\n`);

    if (sinceId) {
      const idx = this.history.findIndex((e) => e.id === sinceId);
      const replay = idx >= 0 ? this.history.slice(idx + 1) : this.history.slice(-10);
      for (const evt of replay) {
        res.write(`id: ${evt.id}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
      }
    }

    this.clients.add(res);
    if (!this.keepaliveTimer) {
      this.keepaliveTimer = setInterval(() => {
        for (const client of [...this.clients]) {
          try {
            if (!client.writableEnded && !client.destroyed) {
              client.write(': keepalive\n\n');
            } else {
              this.clients.delete(client);
            }
          } catch {
            this.clients.delete(client);
          }
        }
        if (this.clients.size === 0 && this.keepaliveTimer) {
          clearInterval(this.keepaliveTimer);
          this.keepaliveTimer = null;
        }
      }, 25_000);
      this.keepaliveTimer.unref();
    }

    req.on('close', () => {
      this.clients.delete(res);
    });
  }

  getRecent(limit = 50): PanelLiveEvent[] {
    return this.history.slice(-Math.max(1, Math.min(this.maxEvents, limit)));
  }

  getRefusals(limit = 50): CapabilityRefusalRecord[] {
    return this.refusals.slice(0, Math.max(1, Math.min(this.maxEvents, limit)));
  }

  getLatestEvalReport(): Record<string, unknown> | null {
    return this.latestEvalReport;
  }

  getSubscriberCount(): number {
    return this.clients.size;
  }

  closeAll(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const client of [...this.clients]) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}

/**
 * Strict CSP for the companion PWA served on the Panel origin. Its one inline script is allowed by
 * its SHA-256 hash (computed from the served file, so the policy follows the page); no other inline
 * script, inline handler, plugin, frame or cross-origin connection is allowed.
 */
export function companionContentSecurityPolicy(html: string): string {
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (m) => `'sha256-${createHash('sha256').update(m[1] ?? '', 'utf8').digest('base64')}'`,
  );
  return [
    "default-src 'self'",
    `script-src 'self' ${hashes.join(' ')}`.trim(),
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export interface PanelEventsRouteDeps {
  eventBus: PanelLiveEventBus;
  companionManager: CompanionPairingManager;
  localLobbyId: string;
  listPendingApprovals?: () => Promise<Array<{ id: string; title: string }>>;
  repoRoot: string;
  getActiveWorkspaceDir: () => string;
}

export async function handlePanelEventsAndCompanionRoutes(
  ctx: PanelRouteContext,
  deps: PanelEventsRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;

  // Serve Mobile Companion PWA locally so Pair-Phone QR works seamlessly without a remote lobby
  if (path === '/companion.html' && method === 'GET') {
    const companionFile = join(deps.repoRoot, 'apps', 'lobby-web', 'companion.html');
    if (existsSync(companionFile)) {
      const html = readFileSync(companionFile, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': companionContentSecurityPolicy(html),
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(html);
      return true;
    }
  }

  if (path === '/api/events' && method === 'GET') {
    if (!isLoopbackRemoteAddress(req)) {
      sendJson(res, { ok: false, error: 'Panel SSE event stream is restricted to loopback clients.' }, 403, req);
      return true;
    }
    const sinceId =
      (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : '') ||
      url.searchParams.get('since') ||
      undefined;
    deps.eventBus.subscribe(req, res, sinceId);
    return true;
  }

  if (path === '/api/events/recent' && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 40) || 40;
    sendJson(
      res,
      {
        ok: true,
        subscribers: deps.eventBus.getSubscriberCount(),
        events: deps.eventBus.getRecent(limit),
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/events/emit' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin event emit blocked.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const allowedTypes = new Set<PanelLiveEventType>([
      'approval_updated',
      'companion_cosigned',
      'capability_refused',
      'escrow_updated',
      'background_run_updated',
      'eval_replay_completed',
      'policy_evaluated',
    ]);
    const rawType = String(body.type ?? '').trim() as PanelLiveEventType;
    if (!allowedTypes.has(rawType)) {
      sendJson(res, { ok: false, error: `Unsupported event type: ${rawType}` }, 400, req);
      return true;
    }
    const payload =
      body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? (body.payload as Record<string, unknown>)
        : {};
    const event = deps.eventBus.publish(rawType, payload);
    sendJson(res, { ok: true, event }, 200, req);
    return true;
  }

  if (path === '/api/sandbox/refusals' && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 50) || 50;
    sendJson(
      res,
      {
        ok: true,
        refusals: deps.eventBus.getRefusals(limit),
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/eval/replay/latest' && method === 'GET') {
    const wsDir = deps.getActiveWorkspaceDir();
    const evalPath = join(wsDir, '.agent-os-eval.json');
    let report: Record<string, unknown> | null = deps.eventBus.getLatestEvalReport();
    let source: 'memory' | 'workspace_file' | 'empty' = report ? 'memory' : 'empty';
    if (!report && existsSync(evalPath)) {
      try {
        report = JSON.parse(readFileSync(evalPath, 'utf8')) as Record<string, unknown>;
        source = 'workspace_file';
      } catch {
        report = null;
      }
    }
    sendJson(res, { ok: true, source, evalFilePath: evalPath, report }, 200, req);
    return true;
  }

  // Local inspection uses this Panel's own pairing registry. A local device
  // session confers neither signing authority nor general access to lobby data.
  const mobile = '/api/v1/agent-lobby/' + encodeURIComponent(deps.localLobbyId) + '/companion/';
  if (path.startsWith(mobile)) {
    const action = path.slice(mobile.length);
    if (!isLoopbackRemoteAddress(req) || !isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Use the local Panel origin.' }, 403, req);
      return true;
    }
    if (action === 'claim' && method === 'POST') {
      const body = await parseBody(req);
      const result = deps.companionManager.claimPairingToken(String(body.token ?? ''), String(body.deviceLabel ?? ''));
      if (!result.ok) sendJson(res, result, result.status, req);
      else if (result.session.lobbyId !== deps.localLobbyId) {
        deps.companionManager.revokeSession(result.session.sessionToken);
        sendJson(res, { ok: false, error: 'Wrong lobby.' }, 403, req);
      } else sendJson(res, { ok: true, session: { ...result.session, canSign: false } }, 200, req);
      return true;
    }
    const token = String(req.headers['x-companion-session'] ?? '');
    const session = deps.companionManager.getSession(token);
    if (!session || session.lobbyId !== deps.localLobbyId) {
      sendJson(res, { ok: false, code: 'INVALID_COMPANION_SESSION' }, 401, req);
    } else if (action === 'revoke' && method === 'POST') {
      sendJson(res, { ok: deps.companionManager.revokeSession(token) }, 200, req);
    } else if (action === 'approvals' && method === 'GET' && deps.listPendingApprovals) {
      const approvals = await deps.listPendingApprovals();
      if (deps.companionManager.getSession(token) !== session) {
        sendJson(res, { ok: false, code: 'INVALID_COMPANION_SESSION' }, 401, req);
      } else sendJson(res, { ok: true, canSign: false, approvals }, 200, req);
    } else sendJson(res, { ok: false, error: 'Unavailable on the local companion.' }, 403, req);
    return true;
  }

  if ((path === '/api/companion/pair' || path === '/companion/pair') && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin companion pairing blocked.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const memberDid =
      typeof body.memberDid === 'string' && body.memberDid.trim()
        ? body.memberDid.trim()
        : typeof body.memberId === 'string' && body.memberId.trim()
          ? body.memberId.trim()
          : 'did:ccd:local:operator';
    const memberRole =
      body.memberRole === 'owner' || body.memberRole === 'approver' ? body.memberRole : 'owner';
    const ttlMs = Math.max(30_000, Math.min(600_000, Number(body.ttlMs ?? 120_000) || 120_000));
    const hostHeader = req.headers.host || '127.0.0.1:4190';
    const lobbyOrigin =
      typeof body.companionBaseUrl === 'string' && body.companionBaseUrl.trim()
        ? body.companionBaseUrl.trim().replace(/\/+$/, '')
        : `http://${hostHeader}`;

    const tokenRec = deps.companionManager.createPairingToken({
      lobbyId: deps.localLobbyId,
      memberDid,
      memberRole,
      lobbyOrigin,
      ttlMs,
    });
    const qrSvg = renderInlineQrSvg(tokenRec.qrUrl);

    sendJson(
      res,
      {
        ok: true,
        pairingId: tokenRec.pairingId,
        pairingToken: tokenRec.token,
        lobbyId: tokenRec.lobbyId,
        memberDid: tokenRec.memberDid,
        memberRole: tokenRec.memberRole,
        expiresAt: tokenRec.expiresAt,
        ttlSeconds: Math.round(ttlMs / 1000),
        pairUrl: tokenRec.qrUrl,
        qrSvg,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/companion/revoke' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Local operator required.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const session = deps.companionManager.listSessions(deps.localLobbyId).find(s => s.sessionId === body.sessionId);
    const ok = !!session && deps.companionManager.revokeSession(session.sessionId);
    sendJson(res, { ok }, ok ? 200 : 404, req);
    return true;
  }

  if ((path === '/api/companion/sessions' || path === '/companion/sessions') && method === 'GET') {
    const sessions = deps.companionManager.listSessions(deps.localLobbyId);
    sendJson(res, { ok: true, sessions }, 200, req);
    return true;
  }

  if ((path === '/api/companion/cosign' || path === '/companion/cosign') && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin companion cosign blocked.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const requestId = String(body.requestId ?? '').trim();
    const signerId = String(body.signerId ?? 'companion-device').trim();
    const decision = body.decision === 'rejected' ? 'rejected' : 'approved';
    if (!requestId) {
      sendJson(res, { ok: false, error: 'requestId is required.' }, 400, req);
      return true;
    }
    const event = deps.eventBus.publish('companion_cosigned', {
      requestId,
      signerId,
      decision,
      termsDigest: typeof body.termsDigest === 'string' ? body.termsDigest : undefined,
    });
    sendJson(res, { ok: true, event }, 200, req);
    return true;
  }

  return false;
}
