// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Credential Model & Tool Proxy (Phase 37 / Sprint 37.3.0 / AO-37C).
 *
 * Mirrors NVIDIA NOCA's `:8090` router pattern inside Agent OS Protocol:
 * - Sandboxed agents, local CLI sub-processes, and container/VM workers NEVER
 *   receive raw LLM API keys, GitHub PATs, cloud credentials, or wallet keys.
 * - They receive only an ephemeral per-turn `AGENT_OS_SESSION_TOKEN` pointing
 *   at this loopback-only `CredentialIsolatingProxy`.
 * - The proxy verifies token validity/expiry/revocation in constant time,
 *   enforces target + action scope, host allowlists, SSRF/redirect blocking,
 *   and request budgets, and injects real upstream credentials strictly in
 *   host memory.
 * - Every issued and revoked session token is scrubbed from all audit logs,
 *   error messages, and exports (the token itself is treated as sensitive).
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';

export const SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE = 'SANDBOX_CREDENTIAL_LEAK_BLOCKED' as const;
export const SANDBOX_TOKEN_INVALID_CODE = 'SANDBOX_TOKEN_INVALID' as const;
export const SANDBOX_TOKEN_EXPIRED_CODE = 'SANDBOX_TOKEN_EXPIRED' as const;
export const SANDBOX_TOKEN_REVOKED_CODE = 'SANDBOX_TOKEN_REVOKED' as const;
export const SANDBOX_SCOPE_DENIED_CODE = 'SANDBOX_SCOPE_DENIED' as const;
export const SANDBOX_SSRF_BLOCKED_CODE = 'SANDBOX_SSRF_BLOCKED' as const;
export const SANDBOX_BUDGET_EXCEEDED_CODE = 'SANDBOX_BUDGET_EXCEEDED' as const;
export const SANDBOX_HOST_HEADER_INVALID_CODE = 'SANDBOX_HOST_HEADER_INVALID' as const;

export const ALLOWED_SANDBOX_BASE_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'TERM',
  'NODE_ENV',
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'WINDIR',
]);

const SENSITIVE_EXACT_KEYS: ReadonlySet<string> = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'XAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'HF_TOKEN',
  'AGENT_OS_FORGE_HF_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'NPM_TOKEN',
  'CARGO_REGISTRY_TOKEN',
]);

const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  /^CONCORDIUM_/i,
  /_PRIVATE_KEY$/i,
  /_API_KEY$/i,
  /_SECRET(?:_.*)?$/i,
  /_TOKEN$/i,
  /_PASSWORD$/i,
  /_PASSPHRASE$/i,
  /_CREDENTIAL$/i,
];

const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}/,
  /\bsk-ant-[A-Za-z0-9_-]{12,}/,
  /\bghp_[A-Za-z0-9]{16,}/,
  /\bgho_[A-Za-z0-9]{16,}/,
  /\bghu_[A-Za-z0-9]{16,}/,
  /\bghs_[A-Za-z0-9]{16,}/,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
];

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', 'fd00:ec2::254']);
const PRIVATE_IP_RE = /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|::1$|fc00:|fd00:|fe80:)/i;
const MAX_FORWARD_BODY_BYTES = 1024 * 1024;
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_REQUESTS = 64;

export class SandboxCredentialError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 403,
  ) {
    super(message);
    this.name = 'SandboxCredentialError';
  }
}

function isSensitiveKeyName(key: string): boolean {
  const upper = key.toUpperCase();
  if (upper === 'AGENT_OS_SESSION_TOKEN' || upper === 'AGENT_OS_PROXY_URL') return false;
  if (SENSITIVE_EXACT_KEYS.has(upper)) return true;
  return SENSITIVE_KEY_PATTERNS.some((re) => re.test(upper));
}

function hasSensitiveValueFormat(value: string): boolean {
  return SENSITIVE_VALUE_PATTERNS.some((re) => re.test(value));
}

/**
 * Inspects an environment record for leaked credentials by key name AND value format.
 * Never returns raw secret values — only the names of offending keys.
 */
export function inspectEnvForCredentialLeaks(
  env: Record<string, string | undefined>,
): { clean: boolean; leakedKeys: string[] } {
  const leakedKeys: string[] = [];
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined || val === '') continue;
    if (key === 'AGENT_OS_PROXY_URL') continue;
    if (key === 'AGENT_OS_SESSION_TOKEN') continue;
    if (isSensitiveKeyName(key) || hasSensitiveValueFormat(val)) {
      leakedKeys.push(key);
    }
  }
  return { clean: leakedKeys.length === 0, leakedKeys };
}

/**
 * Fails closed with `SANDBOX_CREDENTIAL_LEAK_BLOCKED` if any sensitive env key or value is found.
 */
export function assertZeroCredentialEnv(env: Record<string, string | undefined>): void {
  const inspection = inspectEnvForCredentialLeaks(env);
  if (!inspection.clean) {
    throw new SandboxCredentialError(
      SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE,
      `Sandbox environment contains prohibited credentials in keys: ${inspection.leakedKeys.join(', ')}`,
      403,
    );
  }
}

/**
 * Constructs a minimal, zero-credential child environment containing only safe base keys,
 * `AGENT_OS_PROXY_URL`, `AGENT_OS_SESSION_TOKEN`, and verified non-secret `extraSafeEnv`.
 */
export function buildZeroCredentialSandboxEnv(
  hostEnv: Record<string, string | undefined>,
  options: {
    proxyUrl: string;
    sessionToken: string;
    extraSafeEnv?: Record<string, string>;
  },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ALLOWED_SANDBOX_BASE_ENV_KEYS) {
    const val = hostEnv[key];
    if (typeof val === 'string' && val.length > 0 && !hasSensitiveValueFormat(val)) {
      out[key] = val;
    }
  }
  if (options.extraSafeEnv) {
    for (const [key, val] of Object.entries(options.extraSafeEnv)) {
      if (key === 'AGENT_OS_SESSION_TOKEN' || key === 'AGENT_OS_PROXY_URL') continue;
      if (isSensitiveKeyName(key) || hasSensitiveValueFormat(val)) {
        throw new SandboxCredentialError(
          SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE,
          `Refused to pass sensitive extraSafeEnv entry '${key}' into sandbox environment.`,
          403,
        );
      }
      out[key] = val;
    }
  }
  out.AGENT_OS_PROXY_URL = options.proxyUrl;
  out.AGENT_OS_SESSION_TOKEN = options.sessionToken;
  assertZeroCredentialEnv(out);
  return out;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function isLoopbackHostHeader(rawHostHeader: string | undefined): boolean {
  if (!rawHostHeader) return false;
  const trimmed = rawHostHeader.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end === -1) return false;
    const hostPart = trimmed.slice(0, end + 1);
    const rest = trimmed.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return false;
    return hostPart === '[::1]';
  }
  const colonIdx = trimmed.indexOf(':');
  const host = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
  const port = colonIdx === -1 ? '' : trimmed.slice(colonIdx + 1);
  if (port && !/^\d{1,5}$/.test(port)) return false;
  return LOOPBACK_HOSTS.has(host);
}

function isTargetHostAllowed(hostname: string, allowedHosts: readonly string[]): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return false;
  if (METADATA_HOSTS.has(lower)) return false;
  const isPrivateOrLoopback = lower === 'localhost' || PRIVATE_IP_RE.test(lower);
  if (isPrivateOrLoopback) {
    return allowedHosts.some((rule) => rule.toLowerCase().replace(/^\[|\]$/g, '') === lower);
  }
  // Reject non-loopback raw IPv4/IPv6 unless explicitly listed
  if (isIP(lower) !== 0 && !allowedHosts.some((rule) => rule.toLowerCase() === lower)) {
    return false;
  }
  return allowedHosts.some((rule) => {
    const r = rule.toLowerCase();
    return r.startsWith('.') ? lower.endsWith(r) : lower === r;
  });
}

function stripHeaderSecrets(rawHeaders: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (lower === 'authorization' || lower === 'x-api-key' || lower === 'x-sandbox-token' || lower === 'proxy-authorization' || lower === 'cookie' || lower === 'set-cookie') {
      continue;
    }
    out[k] = v;
  }
  return out;
}

export interface CredentialProxySessionSpec {
  principalId: string;
  agentId: string;
  target: string;
  allowedHosts: string[];
  allowedActions: string[];
  ttlMs?: number;
  maxRequests?: number;
  injectedHeadersByHost?: Record<string, Record<string, string>>;
}

export interface IssuedCredentialProxyToken {
  sessionId: string;
  token: string;
  expiresAt: string;
  proxyUrl: string;
}

export interface CredentialProxyAuditEntry {
  auditId: string;
  ts: string;
  sessionId?: string;
  agentId?: string;
  target?: string;
  action?: string;
  urlHost?: string;
  status: number;
  code?: string;
  detail?: string;
}

export interface CredentialProxyStatus {
  active: boolean;
  listenUrl: string | null;
  activeSessions: number;
  totalIssuedSessions: number;
  revokedSessions: number;
  blockedCredentialLeaks: number;
  zeroSecretEnvVerified: boolean;
}

interface InternalProxySession {
  sessionId: string;
  token: string;
  principalId: string;
  agentId: string;
  target: string;
  allowedHosts: string[];
  allowedActions: string[];
  issuedAtMs: number;
  expiresAtMs: number;
  maxRequests: number;
  requestCount: number;
  revoked: boolean;
  revocationReason?: string;
  injectedHeadersByHost: Record<string, Record<string, string>>;
}

export interface CredentialIsolatingProxyOptions {
  bindHost?: string;
  port?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Loopback-only zero-credential proxy server implementing NOCA's `:8090` isolation pattern.
 */
export class CredentialIsolatingProxy {
  private readonly bindHost: string;
  private readonly requestedPort: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private server: Server | null = null;
  private port = 0;
  private readonly sessionsById = new Map<string, InternalProxySession>();
  private readonly allTokens = new Set<string>();
  private readonly allInjectedSecrets = new Set<string>();
  private readonly auditLog: CredentialProxyAuditEntry[] = [];
  private blockedCredentialLeaks = 0;

  constructor(options: CredentialIsolatingProxyOptions = {}) {
    const bindHost = (options.bindHost ?? '127.0.0.1').trim();
    if (!LOOPBACK_HOSTS.has(bindHost.toLowerCase())) {
      throw new SandboxCredentialError(
        SANDBOX_SSRF_BLOCKED_CODE,
        `CredentialIsolatingProxy must bind strictly to loopback (got '${bindHost}').`,
        403,
      );
    }
    this.bindHost = bindHost;
    this.requestedPort = options.port ?? 0;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
  }

  get listenUrl(): string | null {
    return this.server && this.port > 0 ? `http://${this.bindHost}:${this.port}` : null;
  }

  async start(): Promise<{ url: string; port: number }> {
    if (this.server && this.port > 0) {
      return { url: this.listenUrl!, port: this.port };
    }
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;
    await new Promise<void>((resolveStart, rejectStart) => {
      server.once('error', rejectStart);
      server.listen(this.requestedPort, this.bindHost, () => {
        const addr = server.address();
        this.port = addr && typeof addr === 'object' ? addr.port : 0;
        resolveStart();
      });
    });
    return { url: this.listenUrl!, port: this.port };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    await new Promise<void>((resolveStop) => srv.close(() => resolveStop()));
  }

  redactSensitiveAndSessionTokens(text: string): string {
    let out = String(text ?? '');
    for (const token of this.allTokens) {
      if (token && out.includes(token)) {
        out = out.split(token).join('[REDACTED_SESSION_TOKEN]');
      }
    }
    for (const secret of this.allInjectedSecrets) {
      if (secret && secret.length >= 6 && out.includes(secret)) {
        out = out.split(secret).join('[REDACTED_SECRET]');
      }
    }
    return redactSensitiveText(out).text;
  }

  private recordAudit(entry: Omit<CredentialProxyAuditEntry, 'auditId' | 'ts'>): void {
    this.auditLog.push({
      auditId: `pxa_${randomUUID().slice(0, 12)}`,
      ts: new Date(this.now()).toISOString(),
      ...entry,
      ...(entry.detail ? { detail: this.redactSensitiveAndSessionTokens(entry.detail).slice(0, 400) } : {}),
    });
    if (this.auditLog.length > 2000) {
      this.auditLog.splice(0, this.auditLog.length - 2000);
    }
  }

  issueSessionToken(spec: CredentialProxySessionSpec): IssuedCredentialProxyToken {
    if (!spec.principalId.trim() || !spec.agentId.trim() || !spec.target.trim()) {
      throw new SandboxCredentialError(SANDBOX_SCOPE_DENIED_CODE, 'principalId, agentId, and target are required.', 400);
    }
    const nowMs = this.now();
    const ttlMs = typeof spec.ttlMs === 'number' && Number.isFinite(spec.ttlMs) && spec.ttlMs > 0
      ? Math.min(spec.ttlMs, 24 * 60 * 60 * 1000)
      : DEFAULT_TTL_MS;
    const maxRequests = typeof spec.maxRequests === 'number' && Number.isInteger(spec.maxRequests) && spec.maxRequests > 0
      ? spec.maxRequests
      : DEFAULT_MAX_REQUESTS;
    const sessionId = `pxs_${randomUUID().slice(0, 12)}`;
    const token = randomBytes(32).toString('hex');
    const injectedHeadersByHost: Record<string, Record<string, string>> = {};
    if (spec.injectedHeadersByHost) {
      for (const [host, headers] of Object.entries(spec.injectedHeadersByHost)) {
        const normalizedHost = host.toLowerCase();
        injectedHeadersByHost[normalizedHost] = {};
        for (const [hk, hv] of Object.entries(headers)) {
          injectedHeadersByHost[normalizedHost][hk] = hv;
          this.allInjectedSecrets.add(hv);
          // Also track raw token after "Bearer " prefix if present
          const bearerMatch = /^Bearer\s+(.+)$/i.exec(hv);
          if (bearerMatch && bearerMatch[1]) {
            this.allInjectedSecrets.add(bearerMatch[1].trim());
          }
        }
      }
    }
    const session: InternalProxySession = {
      sessionId,
      token,
      principalId: spec.principalId,
      agentId: spec.agentId,
      target: spec.target,
      allowedHosts: spec.allowedHosts.map((h) => h.toLowerCase()),
      allowedActions: [...spec.allowedActions],
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      maxRequests,
      requestCount: 0,
      revoked: false,
      injectedHeadersByHost,
    };
    this.sessionsById.set(sessionId, session);
    this.allTokens.add(token);
    this.recordAudit({
      sessionId,
      agentId: session.agentId,
      target: session.target,
      action: 'session_issued',
      status: 201,
    });
    return {
      sessionId,
      token,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      proxyUrl: this.listenUrl ?? `http://${this.bindHost}:${this.requestedPort}`,
    };
  }

  revokeSessionToken(sessionIdOrToken: string, reason = 'revoked'): boolean {
    let target: InternalProxySession | undefined = this.sessionsById.get(sessionIdOrToken);
    if (!target) {
      for (const s of this.sessionsById.values()) {
        if (safeEqual(s.token, sessionIdOrToken)) {
          target = s;
          break;
        }
      }
    }
    if (!target) return false;
    target.revoked = true;
    target.revocationReason = this.redactSensitiveAndSessionTokens(reason);
    this.recordAudit({
      sessionId: target.sessionId,
      agentId: target.agentId,
      target: target.target,
      action: 'session_revoked',
      status: 200,
      detail: target.revocationReason,
    });
    return true;
  }

  recordBlockedCredentialLeak(detail: string): void {
    this.blockedCredentialLeaks += 1;
    this.recordAudit({
      action: 'credential_leak_blocked',
      status: 403,
      code: SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE,
      detail,
    });
  }

  getStatus(): CredentialProxyStatus {
    const nowMs = this.now();
    let activeSessions = 0;
    let revokedSessions = 0;
    for (const s of this.sessionsById.values()) {
      if (s.revoked) revokedSessions += 1;
      else if (s.expiresAtMs > nowMs) activeSessions += 1;
    }
    return {
      active: Boolean(this.server && this.port > 0),
      listenUrl: this.listenUrl,
      activeSessions,
      totalIssuedSessions: this.sessionsById.size,
      revokedSessions,
      blockedCredentialLeaks: this.blockedCredentialLeaks,
      zeroSecretEnvVerified: this.blockedCredentialLeaks === 0,
    };
  }

  getAuditLog(): CredentialProxyAuditEntry[] {
    return this.auditLog.map((e) => ({ ...e }));
  }

  exportAudit(): {
    schemaVersion: '1.0';
    exportedAt: string;
    status: CredentialProxyStatus;
    entries: CredentialProxyAuditEntry[];
  } {
    return {
      schemaVersion: '1.0',
      exportedAt: new Date(this.now()).toISOString(),
      status: this.getStatus(),
      entries: this.getAuditLog().map((e) => ({
        ...e,
        ...(e.detail ? { detail: this.redactSensitiveAndSessionTokens(e.detail) } : {}),
      })),
    };
  }

  private findSessionByToken(rawToken: string): InternalProxySession | null {
    for (const s of this.sessionsById.values()) {
      if (safeEqual(s.token, rawToken)) return s;
    }
    return null;
  }

  private async readBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_FORWARD_BODY_BYTES) {
        throw new SandboxCredentialError('SANDBOX_BODY_TOO_LARGE', 'Request body exceeds 1 MiB limit.', 413);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: Record<string, unknown>) => {
      const sanitized = this.redactSensitiveAndSessionTokens(JSON.stringify(body));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(sanitized);
    };

    if (!isLoopbackHostHeader(req.headers.host)) {
      this.recordAudit({ status: 403, code: SANDBOX_HOST_HEADER_INVALID_CODE, detail: 'Non-loopback Host header rejected.' });
      send(403, { error: SANDBOX_HOST_HEADER_INVALID_CODE, message: 'Host header must be loopback.' });
      return;
    }

    const reqUrl = req.url ?? '/';
    if (req.method === 'GET' && reqUrl === '/proxy/status') {
      send(200, { ok: true, ...this.getStatus() });
      return;
    }

    const tokenHeader = Array.isArray(req.headers['x-sandbox-token'])
      ? req.headers['x-sandbox-token'][0]
      : req.headers['x-sandbox-token'];

    if (!tokenHeader || typeof tokenHeader !== 'string') {
      this.recordAudit({ status: 401, code: SANDBOX_TOKEN_INVALID_CODE, detail: 'Missing X-Sandbox-Token header.' });
      send(401, { error: SANDBOX_TOKEN_INVALID_CODE, message: 'Missing sandbox session token.' });
      return;
    }

    const session = this.findSessionByToken(tokenHeader);
    if (!session) {
      this.recordAudit({ status: 401, code: SANDBOX_TOKEN_INVALID_CODE, detail: 'Unknown sandbox session token.' });
      send(401, { error: SANDBOX_TOKEN_INVALID_CODE, message: 'Invalid sandbox session token.' });
      return;
    }
    if (session.revoked) {
      this.recordAudit({ sessionId: session.sessionId, agentId: session.agentId, status: 401, code: SANDBOX_TOKEN_REVOKED_CODE });
      send(401, { error: SANDBOX_TOKEN_REVOKED_CODE, message: 'Sandbox session token has been revoked.' });
      return;
    }
    if (this.now() >= session.expiresAtMs) {
      this.recordAudit({ sessionId: session.sessionId, agentId: session.agentId, status: 401, code: SANDBOX_TOKEN_EXPIRED_CODE });
      send(401, { error: SANDBOX_TOKEN_EXPIRED_CODE, message: 'Sandbox session token has expired.' });
      return;
    }

    let targetUrlRaw = Array.isArray(req.headers['x-target-url']) ? req.headers['x-target-url'][0] : req.headers['x-target-url'];
    let targetAction = Array.isArray(req.headers['x-target-action']) ? req.headers['x-target-action'][0] : req.headers['x-target-action'];
    let targetName = Array.isArray(req.headers['x-target-name']) ? req.headers['x-target-name'][0] : req.headers['x-target-name'];
    let upstreamMethod = req.method ?? 'GET';
    let upstreamBody: string | undefined;
    let extraHeaders: Record<string, string> = {};

    try {
      const rawBody = await this.readBody(req);
      if (req.method === 'POST' && reqUrl.startsWith('/proxy/forward')) {
        const parsed = rawBody.length > 0 ? (JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>) : {};
        if (typeof parsed.url === 'string') targetUrlRaw = parsed.url;
        if (typeof parsed.action === 'string') targetAction = parsed.action;
        if (typeof parsed.target === 'string') targetName = parsed.target;
        if (typeof parsed.method === 'string') upstreamMethod = parsed.method.toUpperCase();
        if (typeof parsed.body === 'string') upstreamBody = parsed.body;
        else if (parsed.body !== undefined) upstreamBody = JSON.stringify(parsed.body);
        if (parsed.headers && typeof parsed.headers === 'object' && !Array.isArray(parsed.headers)) {
          for (const [k, v] of Object.entries(parsed.headers as Record<string, unknown>)) {
            if (typeof v === 'string') extraHeaders[k] = v;
          }
        }
      } else if (rawBody.length > 0) {
        upstreamBody = rawBody.toString('utf8');
      }
    } catch (err) {
      const msg = err instanceof SandboxCredentialError ? err.message : 'Invalid request payload.';
      const status = err instanceof SandboxCredentialError ? err.statusCode : 400;
      const code = err instanceof SandboxCredentialError ? err.code : 'SANDBOX_INVALID_REQUEST';
      send(status, { error: code, message: msg });
      return;
    }

    if (targetName && targetName !== session.target) {
      this.recordAudit({
        sessionId: session.sessionId,
        agentId: session.agentId,
        target: targetName,
        action: targetAction,
        status: 403,
        code: SANDBOX_SCOPE_DENIED_CODE,
        detail: `Target '${targetName}' outside token scope.`,
      });
      send(403, { error: SANDBOX_SCOPE_DENIED_CODE, message: 'Target is outside session token scope.' });
      return;
    }

    if (!targetAction || (!session.allowedActions.includes('*') && !session.allowedActions.includes(targetAction))) {
      this.recordAudit({
        sessionId: session.sessionId,
        agentId: session.agentId,
        target: session.target,
        action: targetAction,
        status: 403,
        code: SANDBOX_SCOPE_DENIED_CODE,
        detail: `Action '${targetAction ?? ''}' outside token scope.`,
      });
      send(403, { error: SANDBOX_SCOPE_DENIED_CODE, message: 'Action is outside session token scope.' });
      return;
    }

    if (!targetUrlRaw) {
      send(400, { error: 'SANDBOX_INVALID_REQUEST', message: 'Target URL is required.' });
      return;
    }

    let parsedTarget: URL;
    try {
      parsedTarget = new URL(targetUrlRaw);
    } catch {
      send(400, { error: SANDBOX_SSRF_BLOCKED_CODE, message: 'Malformed target URL.' });
      return;
    }

    if ((parsedTarget.protocol !== 'https:' && parsedTarget.protocol !== 'http:') || parsedTarget.username || parsedTarget.password) {
      this.recordAudit({
        sessionId: session.sessionId,
        agentId: session.agentId,
        target: session.target,
        action: targetAction,
        urlHost: parsedTarget.hostname,
        status: 403,
        code: SANDBOX_SSRF_BLOCKED_CODE,
      });
      send(403, { error: SANDBOX_SSRF_BLOCKED_CODE, message: 'Target URL protocol or userinfo is blocked.' });
      return;
    }

    const hostname = parsedTarget.hostname.toLowerCase();
    if (!isTargetHostAllowed(hostname, session.allowedHosts)) {
      this.recordAudit({
        sessionId: session.sessionId,
        agentId: session.agentId,
        target: session.target,
        action: targetAction,
        urlHost: hostname,
        status: 403,
        code: SANDBOX_SSRF_BLOCKED_CODE,
        detail: `Host '${hostname}' blocked by allowlist/SSRF guard.`,
      });
      send(403, { error: SANDBOX_SSRF_BLOCKED_CODE, message: 'Target host is blocked by egress allowlist.' });
      return;
    }

    if (session.requestCount >= session.maxRequests) {
      this.recordAudit({
        sessionId: session.sessionId,
        agentId: session.agentId,
        target: session.target,
        action: targetAction,
        urlHost: hostname,
        status: 429,
        code: SANDBOX_BUDGET_EXCEEDED_CODE,
      });
      send(429, { error: SANDBOX_BUDGET_EXCEEDED_CODE, message: 'Session request budget exceeded.' });
      return;
    }
    session.requestCount += 1;

    const outboundHeaders = stripHeaderSecrets(extraHeaders);
    const injected = session.injectedHeadersByHost[hostname] ?? {};
    for (const [k, v] of Object.entries(injected)) {
      outboundHeaders[k] = v;
    }

    try {
      const upstreamRes = await this.fetchImpl(parsedTarget.toString(), {
        method: upstreamMethod,
        headers: outboundHeaders,
        ...(upstreamBody !== undefined && upstreamMethod !== 'GET' && upstreamMethod !== 'HEAD' ? { body: upstreamBody } : {}),
        redirect: 'manual',
      });

      if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
        this.recordAudit({
          sessionId: session.sessionId,
          agentId: session.agentId,
          target: session.target,
          action: targetAction,
          urlHost: hostname,
          status: 403,
          code: SANDBOX_SSRF_BLOCKED_CODE,
          detail: 'Upstream redirect blocked.',
        });
        send(403, { error: SANDBOX_SSRF_BLOCKED_CODE, message: 'Upstream redirects are blocked by SSRF policy.' });
        return;
      }

      const rawText = await upstreamRes.text();
      const sanitizedText = this.redactSensitiveAndSessionTokens(rawText);
      const safeRespHeaders: Record<string, string> = {
        'Content-Type': upstreamRes.headers.get('content-type') ?? 'application/json',
        'Cache-Control': 'no-store',
      };

      this.recordAudit({
        sessionId: session.sessionId,
        agentId: session.agentId,
        target: session.target,
        action: targetAction,
        urlHost: hostname,
        status: upstreamRes.status,
      });
      res.writeHead(upstreamRes.status, safeRespHeaders);
      res.end(sanitizedText);
    } catch (err) {
      const msg = this.redactSensitiveAndSessionTokens(err instanceof Error ? err.message : String(err));
      this.recordAudit({
        sessionId: session.sessionId,
        agentId: session.agentId,
        target: session.target,
        action: targetAction,
        urlHost: hostname,
        status: 502,
        detail: msg,
      });
      send(502, { error: 'SANDBOX_UPSTREAM_FAILED', message: msg });
    }
  }
}
