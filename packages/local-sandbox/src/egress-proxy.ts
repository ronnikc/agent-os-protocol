// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Credential-Free Child Process Egress Proxy.
 *
 * Sandboxed agents NEVER receive raw BYOK API keys or owner tokens in `process.env`.
 * Instead, they send requests to this ephemeral `127.0.0.1:0` proxy with a short-lived
 * per-task token (`X-Sandbox-Token`). The proxy enforces:
 * - Strict task-token verification (`401`)
 * - Host allowlist + SSRF protection blocking private/metadata IPs (`403`)
 * - Request-count budget cap (`429`)
 * - Outbound credential header injection strictly in host memory
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { redactSensitiveText, type CapabilityRefusalRecord } from '@agent-os-protocol/protocol-core';

export interface EgressRoutePolicy {
  /** Allowed destination hostnames (exact or leading dot suffix, e.g. 'api.openai.com'). */
  allowedHosts: string[];
  /** Optional outbound headers injected per hostname in host memory (never exposed to child). */
  injectedHeadersByHost?: Record<string, Record<string, string>>;
  /** Max requests allowed for this task before failing closed with 429. */
  maxRequests?: number;
  /** Optional custom fetch implementation for deterministic fixture tests. */
  fetchImpl?: typeof fetch;
  /** Optional agent identifier attached to emitted SANDBOX_EGRESS_DENIED refusal records. */
  agentId?: string;
  /** Optional mandate grant reference attached to emitted refusal records. */
  mandateGrantId?: string;
  /** Optional callback receiving structured CapabilityRefusalRecords on egress denial. */
  onRefusal?: (refusal: CapabilityRefusalRecord) => void;
}

const PRIVATE_IP_RE = /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|::1$|fc00:|fd00:|fe80:)/i;

export function isHostAllowlisted(hostname: string, allowedHosts: string[]): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || PRIVATE_IP_RE.test(lower)) {
    // Only allow explicit localhost/127.0.0.1 if explicitly listed in allowedHosts (for local fixtures)
    return allowedHosts.some(h => h.toLowerCase() === lower);
  }
  return allowedHosts.some((rule) => {
    const r = rule.toLowerCase();
    return r.startsWith('.') ? lower.endsWith(r) : lower === r;
  });
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export interface EgressAuditEntry {
  ts: string;
  target: string;
  status: number;
  blocked?: string;
}

export class LocalEgressProxy {
  readonly taskToken: string;
  private server: Server | null = null;
  private port = 0;
  private requestCount = 0;
  private readonly auditLog: EgressAuditEntry[] = [];
  private readonly refusals: CapabilityRefusalRecord[] = [];

  constructor(private readonly policy: EgressRoutePolicy) {
    this.taskToken = randomBytes(24).toString('hex');
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  getRefusals(): CapabilityRefusalRecord[] {
    return [...this.refusals];
  }

  getStats(): { requests: number; maxRequests: number; audit: EgressAuditEntry[]; refusals: CapabilityRefusalRecord[] } {
    return {
      requests: this.requestCount,
      maxRequests: this.policy.maxRequests ?? 100,
      audit: [...this.auditLog],
      refusals: [...this.refusals],
    };
  }

  async start(): Promise<{ url: string; port: number; token: string }> {
    const server = createServer((req, res) => { void this.handle(req, res); });
    this.server = server;
    await new Promise<void>((resolveStart, rejectStart) => {
      server.once('error', rejectStart);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        this.port = addr && typeof addr === 'object' ? addr.port : 0;
        resolveStart();
      });
    });
    return { url: this.url, port: this.port, token: this.taskToken };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolveStop) => srv.close(() => resolveStop()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: Record<string, unknown>) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };

    const provided = typeof req.headers['x-sandbox-token'] === 'string' ? req.headers['x-sandbox-token'].trim() : '';
    if (!provided || !safeEqual(provided, this.taskToken)) {
      this.auditLog.push({ ts: new Date().toISOString(), target: 'unknown', status: 401, blocked: 'invalid_token' });
      send(401, { error: 'Invalid or missing sandbox egress token.' });
      return;
    }

    const maxReq = this.policy.maxRequests ?? 100;
    if (this.requestCount >= maxReq) {
      this.auditLog.push({ ts: new Date().toISOString(), target: 'budget', status: 429, blocked: 'budget_exceeded' });
      send(429, { error: `Sandbox egress request budget (${maxReq}) exceeded.` });
      return;
    }

    const targetRaw = typeof req.headers['x-target-url'] === 'string' ? req.headers['x-target-url'].trim() : '';
    let targetUrl: URL;
    try {
      targetUrl = new URL(targetRaw);
    } catch {
      send(400, { error: 'Missing or invalid X-Target-URL header.' });
      return;
    }

    if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') {
      send(403, { error: 'Only HTTP(S) egress targets are permitted.' });
      return;
    }

    if (!isHostAllowlisted(targetUrl.hostname, this.policy.allowedHosts)) {
      this.auditLog.push({ ts: new Date().toISOString(), target: targetUrl.hostname, status: 403, blocked: 'host_denied' });
      const refusal: CapabilityRefusalRecord = {
        refusalId: `ref_egr_${randomUUID().slice(0, 8)}`,
        agentId: this.policy.agentId ?? 'sandbox-child',
        action: 'network_egress',
        resource: targetUrl.hostname,
        reasonCode: 'SANDBOX_EGRESS_DENIED',
        reason: `Per-mandate egress allowlist denied host: ${targetUrl.hostname}`,
        ...(this.policy.mandateGrantId ? { mandateGrantId: this.policy.mandateGrantId } : {}),
        recordedAt: new Date().toISOString(),
      };
      this.refusals.push(refusal);
      this.policy.onRefusal?.(refusal);
      send(403, { error: `Egress host not allowlisted: ${targetUrl.hostname}`, refusalId: refusal.refusalId });
      return;
    }

    this.requestCount++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

    const outboundHeaders: Record<string, string> = {};
    if (typeof req.headers['content-type'] === 'string') {
      outboundHeaders['content-type'] = req.headers['content-type'];
    }
    const injected = this.policy.injectedHeadersByHost?.[targetUrl.hostname.toLowerCase()];
    if (injected) {
      for (const [k, v] of Object.entries(injected)) {
        outboundHeaders[k] = v;
      }
    }

    try {
      const fetchFn = this.policy.fetchImpl ?? fetch;
      const upstream = await fetchFn(targetUrl.toString(), {
        method: req.method ?? 'GET',
        headers: outboundHeaders,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
      });
      const text = await upstream.text();
      // Never echo injected secrets back to the sandboxed child process
      const sanitized = redactSensitiveText(text).text;
      this.auditLog.push({ ts: new Date().toISOString(), target: targetUrl.hostname, status: upstream.status });
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(sanitized);
    } catch (err) {
      this.auditLog.push({ ts: new Date().toISOString(), target: targetUrl.hostname, status: 502, blocked: 'upstream_error' });
      send(502, { error: err instanceof Error ? err.message : 'Upstream egress request failed.' });
    }
  }
}
