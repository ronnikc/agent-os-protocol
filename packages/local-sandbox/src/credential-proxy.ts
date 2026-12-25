// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Credential Model & Tool Proxy (Phase 37 / Sprint 37.3.0 / AO-37C).
 *
 * Mirrors NVIDIA NOCA's `:8090` router pattern inside Agent OS Protocol:
 * - Sandboxed agents, local CLI sub-processes, and container/VM workers NEVER
 *   receive raw LLM API keys, GitHub PATs, cloud credentials, or wallet keys.
 *   The real spawn paths (`runSandboxedCommand`, `@agent-os/adapters`
 *   `spawnConfinedProcess` / `execConfinedProcess`) build the child env with the
 *   shared allowlist builder (`buildZeroCredentialChildEnv`, protocol-core),
 *   verify it immediately before spawn, and report the result here via
 *   {@link CredentialIsolatingProxy.recordSandboxEnvVerification}.
 * - They receive only an ephemeral per-turn `AGENT_OS_SESSION_TOKEN` (default TTL
 *   5 min, hard cap 15 min, revoked at turn end) pointing at this loopback-only proxy.
 * - The proxy verifies token validity/expiry/revocation, REQUIRES the target and
 *   action to match the token scope, enforces host allowlists, SSRF guards at
 *   connect time (resolved-address check), redirect blocking, request budgets,
 *   upstream deadline + response size caps, and injects real upstream credentials
 *   in host memory ONLY for the exact `https:` origin they were configured for.
 * - Every issued session token and injected secret is scrubbed from responses,
 *   audit records (every string field, length-capped) and exports.
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, unlinkSync, chmodSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import {
  ZERO_CREDENTIAL_BASE_ENV_ALLOWLIST,
  buildZeroCredentialChildEnv,
  inspectSandboxEnv,
  redactSensitiveText,
  type SandboxCredentialBroker,
  type SandboxEnvLeak,
  type SandboxEnvVerificationRecord,
} from '@agent-os-protocol/protocol-core';
import {
  classifyIpAddress,
  createGuardedLookup,
  isLoopbackHostname,
  isMetadataHostname,
  normalizeHostname,
  type NetGuardPolicy,
} from './net-guard.js';

export const SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE = 'SANDBOX_CREDENTIAL_LEAK_BLOCKED' as const;
export const SANDBOX_TOKEN_INVALID_CODE = 'SANDBOX_TOKEN_INVALID' as const;
export const SANDBOX_TOKEN_EXPIRED_CODE = 'SANDBOX_TOKEN_EXPIRED' as const;
export const SANDBOX_TOKEN_REVOKED_CODE = 'SANDBOX_TOKEN_REVOKED' as const;
export const SANDBOX_SCOPE_DENIED_CODE = 'SANDBOX_SCOPE_DENIED' as const;
export const SANDBOX_SSRF_BLOCKED_CODE = 'SANDBOX_SSRF_BLOCKED' as const;
export const SANDBOX_TLS_REQUIRED_CODE = 'SANDBOX_TLS_REQUIRED' as const;
export const SANDBOX_BUDGET_EXCEEDED_CODE = 'SANDBOX_BUDGET_EXCEEDED' as const;
export const SANDBOX_HOST_HEADER_INVALID_CODE = 'SANDBOX_HOST_HEADER_INVALID' as const;
export const SANDBOX_PROXY_NOT_STARTED_CODE = 'SANDBOX_PROXY_NOT_STARTED' as const;
export const SANDBOX_SESSION_LIMIT_CODE = 'SANDBOX_SESSION_LIMIT' as const;
export const SANDBOX_UPSTREAM_TIMEOUT_CODE = 'SANDBOX_UPSTREAM_TIMEOUT' as const;
export const SANDBOX_UPSTREAM_TOO_LARGE_CODE = 'SANDBOX_UPSTREAM_TOO_LARGE' as const;
export const SANDBOX_UPSTREAM_FAILED_CODE = 'SANDBOX_UPSTREAM_FAILED' as const;

/** Base env keys a sandboxed child may inherit (matched case-insensitively; values still checked). */
export const ALLOWED_SANDBOX_BASE_ENV_KEYS: ReadonlySet<string> = new Set(ZERO_CREDENTIAL_BASE_ENV_ALLOWLIST);

/** Exact default HTTPS provider origins permitted for zero-credential host-side key injection. */
export const DEFAULT_PROVIDER_PROXY_ORIGINS: readonly string[] = [
  'https://api.anthropic.com',
  'https://api.openai.com',
  'https://generativelanguage.googleapis.com',
  'https://api.x.ai',
  'https://api.meta.ai',
];

/** Refusal code when a provider credential is bound to an origin outside that provider's allowlist. */
export const SANDBOX_PROVIDER_ORIGIN_DENIED_CODE = 'SANDBOX_PROVIDER_ORIGIN_DENIED' as const;

/** Provider credential families the proxy recognises and pins to exact origins. */
export type ProviderCredentialFamily = 'xai' | 'meta' | 'anthropic' | 'gemini' | 'openai';

/** Exact default origin per provider family (bare `https://host`, port 443). */
export const PROVIDER_PROXY_ORIGINS_BY_FAMILY: Readonly<Record<ProviderCredentialFamily, readonly string[]>> = {
  xai: ['https://api.x.ai'],
  meta: ['https://api.meta.ai'],
  anthropic: ['https://api.anthropic.com'],
  gemini: ['https://generativelanguage.googleapis.com'],
  openai: ['https://api.openai.com'],
};

const DEFAULT_PROVIDER_ORIGIN_SET = new Set(DEFAULT_PROVIDER_PROXY_ORIGINS.map((o) => canonicalOrigin(new URL(o))));

function parseStrictHttpsOrigin(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const port = parsed.port || '443';
  if (port !== '443') return null;
  return parsed;
}

/**
 * Returns true ONLY when `rawUrl` uses `https:` on an exact allowlisted provider host and default
 * port `443` (refuses `http://api.x.ai`, non-443 ports, credentials, and spoofed subdomains). With
 * `family`, only that provider's origin qualifies (an xAI key is never valid for api.openai.com).
 */
export function isAllowedProviderProxyOrigin(rawUrl: string, family?: ProviderCredentialFamily): boolean {
  const parsed = parseStrictHttpsOrigin(rawUrl);
  if (!parsed) return false;
  const origin = canonicalOrigin(parsed);
  if (!family) return DEFAULT_PROVIDER_ORIGIN_SET.has(origin);
  return PROVIDER_PROXY_ORIGINS_BY_FAMILY[family].some((o) => canonicalOrigin(new URL(o)) === origin);
}

const XAI_KEY_RE = /(?<![A-Za-z0-9])xai-[A-Za-z0-9]{20}/;
const ANTHROPIC_KEY_RE = /(?<![A-Za-z0-9_])sk-ant-[A-Za-z0-9_-]{12,}/;
const GOOGLE_KEY_RE = /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{20,}/;

/**
 * Classifies injected headers as a recognisable provider credential. `sk-` (non-`ant`) keys are
 * NOT auto-classified because OpenAI-compatible gateways share that shape; pin them with the
 * session's explicit `provider`.
 */
export function classifyProviderCredential(headers: Record<string, string>): ProviderCredentialFamily | null {
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (typeof value !== 'string') continue;
    if (XAI_KEY_RE.test(value)) return 'xai';
    if (ANTHROPIC_KEY_RE.test(value)) return 'anthropic';
    if (name.toLowerCase() === 'x-goog-api-key' || GOOGLE_KEY_RE.test(value)) return 'gemini';
  }
  return null;
}

/** Maps a provider id (`xai-compatible`, `grok`, `openai-compatible`, …) to a credential family. */
export function providerFamilyForId(providerId: string | undefined): ProviderCredentialFamily | null {
  const id = String(providerId ?? '').trim().toLowerCase();
  if (!id) return null;
  if (id === 'xai' || id === 'grok' || id.startsWith('xai-') || id.startsWith('grok-')) return 'xai';
  if (id === 'meta' || id === 'muse' || id === 'meta-muse' || id.startsWith('meta-muse-') || id.startsWith('muse-')) return 'meta';
  if (id === 'anthropic' || id.startsWith('anthropic-')) return 'anthropic';
  if (id === 'gemini' || id.startsWith('gemini-') || id === 'google') return 'gemini';
  if (id === 'openai' || id.startsWith('openai-')) return 'openai';
  return null;
}

const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const MAX_FORWARD_BODY_BYTES = 1024 * 1024;
/** Default per-turn token lifetime. */
export const DEFAULT_SESSION_TOKEN_TTL_MS = 5 * 60 * 1000;
/** Hard upper bound for any per-turn token lifetime (configurable lower via `maxTtlMs`). */
export const MAX_SESSION_TOKEN_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_REQUESTS = 64;
const MAX_LIVE_SESSIONS = 1024;
/** Dead (revoked/expired) sessions are kept this long so callers get REVOKED/EXPIRED, then pruned. */
const DEAD_SESSION_RETENTION_MS = 10 * 60 * 1000;
const PRUNED_REDACTION_RING = 1024;
const MAX_AUDIT_ENTRIES = 2000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const AUDIT_FIELD_CAPS: Record<string, number> = {
  sessionId: 64,
  agentId: 128,
  target: 128,
  action: 128,
  urlHost: 255,
  code: 64,
  detail: 400,
};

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

/**
 * Pure dry-run inspection of an env record for leaked credentials by key name AND value format
 * (shared protocol-core classifier). Never returns raw values; never mutates any counter.
 */
export function inspectEnvForCredentialLeaks(
  env: Record<string, string | undefined>,
): { clean: boolean; leakedKeys: string[]; leaks: SandboxEnvLeak[] } {
  return inspectSandboxEnv(env);
}

/**
 * Fails closed with `SANDBOX_CREDENTIAL_LEAK_BLOCKED` if any sensitive env key or value is found.
 */
export function assertZeroCredentialEnv(env: Record<string, string | undefined>): void {
  const inspection = inspectSandboxEnv(env);
  if (!inspection.clean) {
    throw new SandboxCredentialError(
      SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE,
      `Sandbox environment contains prohibited credentials in keys: ${inspection.leakedKeys.join(', ')}`,
      403,
    );
  }
}

/**
 * Constructs a minimal, zero-credential child environment containing only allowlisted base keys
 * (case-insensitive on Windows), `AGENT_OS_PROXY_URL`, `AGENT_OS_SESSION_TOKEN`, and verified
 * non-secret `extraSafeEnv`. Throws `SANDBOX_CREDENTIAL_LEAK_BLOCKED` for a sensitive extra entry.
 */
export function buildZeroCredentialSandboxEnv(
  hostEnv: Record<string, string | undefined>,
  options: {
    proxyUrl: string;
    sessionToken: string;
    proxySocketPath?: string;
    extraSafeEnv?: Record<string, string>;
    overrides?: Record<string, string>;
    platform?: NodeJS.Platform | string;
  },
): Record<string, string> {
  const built = buildZeroCredentialChildEnv(hostEnv, {
    platform: options.platform,
    overrides: options.overrides,
    extraSafeEnv: options.extraSafeEnv,
    proxySession: {
      proxyUrl: options.proxyUrl,
      sessionToken: options.sessionToken,
      ...(options.proxySocketPath ? { proxySocketPath: options.proxySocketPath } : {}),
    },
  });
  if (built.refusedExtraKeys.length > 0) {
    throw new SandboxCredentialError(
      SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE,
      `Refused to pass sensitive extraSafeEnv entries into sandbox environment: ${built.refusedExtraKeys.join(', ')}.`,
      403,
    );
  }
  assertZeroCredentialEnv(built.env);
  return built.env;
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
  return host === '127.0.0.1' || host === 'localhost';
}

/** Canonical origin `scheme://host:port` (explicit default port) for exact credential binding. */
export function canonicalOrigin(url: URL): string {
  const port = url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '');
  const host = url.hostname.toLowerCase();
  return `${url.protocol}//${host}:${port}`;
}

/**
 * Normalises an `injectedHeadersByHost` key to a canonical origin. A bare host
 * (`api.openai.com`) means exactly `https://api.openai.com:443`; a full origin keeps its scheme
 * and port. `http:` origins are only accepted for loopback literals.
 */
function normalizeInjectionKey(key: string): string {
  const trimmed = key.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new SandboxCredentialError(SANDBOX_SCOPE_DENIED_CODE, 'injectedHeadersByHost contains a malformed host/origin key.', 400);
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && classifyIpAddress(parsed.hostname) === 'loopback')) {
    throw new SandboxCredentialError(
      SANDBOX_TLS_REQUIRED_CODE,
      'Credentials may only be injected for https: origins (or an explicit loopback http: origin).',
      400,
    );
  }
  if (parsed.username || parsed.password || (parsed.pathname && parsed.pathname !== '/') || parsed.search) {
    throw new SandboxCredentialError(SANDBOX_SCOPE_DENIED_CODE, 'injectedHeadersByHost keys must be a host or bare origin.', 400);
  }
  return canonicalOrigin(parsed);
}

function hostMatchesRule(host: string, rule: string): boolean {
  const r = normalizeHostname(rule);
  if (!r) return false;
  return r.startsWith('.') ? host.endsWith(r) && host.length > r.length : host === r;
}

const HOP_BY_HOP_OR_SECRET_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'x-sandbox-token',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
]);

export interface CredentialProxySessionSpec {
  principalId: string;
  agentId: string;
  /** Target the token is bound to; every request MUST name exactly this target. */
  target: string;
  allowedHosts: string[];
  allowedActions: string[];
  /** Token lifetime (default 5 min, clamped to the proxy's `maxTtlMs` ≤ 15 min). */
  ttlMs?: number;
  maxRequests?: number;
  /**
   * Headers injected host-side, keyed by host (`api.openai.com` ⇒ exactly
   * `https://api.openai.com:443`) or by explicit origin (`https://host:8443`,
   * loopback-only `http://127.0.0.1:port`).
   */
  injectedHeadersByHost?: Record<string, Record<string, string>>;
  /**
   * Provider whose credential is injected (`xai-compatible`, `openai-compatible`, …). When set,
   * EVERY injection origin must be one of that provider's allowlisted origins. Recognisable key
   * shapes (xAI, Anthropic, Google) are pinned to their provider's origins even without it.
   */
  provider?: string;
}

export interface IssuedCredentialProxyToken {
  sessionId: string;
  token: string;
  expiresAt: string;
  proxyUrl: string;
  /** Host path of the proxy's unix socket (for network-isolated sandboxes), when configured. */
  proxySocketPath?: string;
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
  /**
   * True ONLY when a real sandbox child env was verified clean immediately before spawn
   * (`lastVerification.leakCount === 0`). False when never verified or the last check leaked.
   */
  zeroSecretEnvVerified: boolean;
  lastVerification: SandboxEnvVerificationRecord | null;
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
  revokedAtMs?: number;
  revocationReason?: string;
  /** canonical origin → headers */
  injectedHeadersByOrigin: Record<string, Record<string, string>>;
  secrets: string[];
}

export interface UpstreamResult {
  status: number;
  contentType: string | null;
  body: Buffer;
}

export interface CredentialIsolatingProxyOptions {
  bindHost?: string;
  port?: number;
  /**
   * Also listen on this unix-domain socket path (mode 0600). Network-isolated sandboxes
   * (bwrap `--unshare-net`) reach the proxy through a bind mount of this socket.
   */
  socketPath?: string;
  /**
   * Test seam: fetch-compatible upstream. When set, the connect-time resolved-address SSRF
   * check is NOT applied (the default transport applies it); scheme/host/port policy still is.
   */
  fetchImpl?: typeof fetch;
  /** Test seam for DNS resolution used by the connect-time SSRF guard. */
  lookupImpl?: typeof import('node:dns').lookup;
  /** Extra CA bundle (PEM) trusted for upstream TLS (e.g. a private model gateway). */
  upstreamCa?: string;
  /** Permit plaintext `http:` upstreams on explicitly allowlisted loopback literals. Default false. */
  allowLoopbackHttp?: boolean;
  /** Allowlisted hostnames allowed to RESOLVE to private / CGNAT / ULA addresses. Default none. */
  privateResolutionAllowedHosts?: string[];
  /** Total upstream deadline (connect + headers + body). Default 60 s. */
  upstreamTimeoutMs?: number;
  /** Upstream response size cap; larger responses fail with 502 `SANDBOX_UPSTREAM_TOO_LARGE`. Default 8 MiB. */
  maxResponseBytes?: number;
  /** Upper bound for per-turn token TTL (≤ 15 min). */
  maxTtlMs?: number;
  now?: () => number;
  /**
   * Operator-approved extra https origins per provider family (e.g. an enterprise xAI gateway).
   * Must be bare `https://host[:port]` origins. Default none: a recognised provider credential is
   * only ever injected for that provider's official origin.
   */
  additionalProviderOrigins?: Partial<Record<ProviderCredentialFamily, string[]>>;
}

class UpstreamError extends Error {
  constructor(public readonly code: string, message: string, public readonly statusCode: number) {
    super(message);
  }
}

/**
 * Loopback-only zero-credential proxy server implementing NOCA's `:8090` isolation pattern.
 */
export class CredentialIsolatingProxy implements SandboxCredentialBroker {
  private readonly bindHost: string;
  private readonly requestedPort: number;
  private readonly options: CredentialIsolatingProxyOptions;
  private readonly now: () => number;
  private readonly maxTtlMs: number;
  private server: Server | null = null;
  private socketServer: Server | null = null;
  private port = 0;
  private readonly sessionsById = new Map<string, InternalProxySession>();
  private readonly prunedTokens: string[] = [];
  private readonly prunedSecrets: string[] = [];
  private readonly auditLog: CredentialProxyAuditEntry[] = [];
  private blockedCredentialLeaks = 0;
  private totalIssued = 0;
  private totalRevoked = 0;
  private lastVerification: SandboxEnvVerificationRecord | null = null;

  constructor(options: CredentialIsolatingProxyOptions = {}) {
    const rawBind = (options.bindHost ?? '127.0.0.1').trim().toLowerCase();
    if (!LOOPBACK_BIND_HOSTS.has(rawBind)) {
      throw new SandboxCredentialError(
        SANDBOX_SSRF_BLOCKED_CODE,
        `CredentialIsolatingProxy must bind strictly to loopback (got '${rawBind.slice(0, 64)}').`,
        403,
      );
    }
    this.bindHost = rawBind === '[::1]' ? '::1' : rawBind;
    this.requestedPort = options.port ?? 0;
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    const requestedMax = typeof options.maxTtlMs === 'number' && Number.isFinite(options.maxTtlMs) && options.maxTtlMs > 0
      ? options.maxTtlMs
      : MAX_SESSION_TOKEN_TTL_MS;
    this.maxTtlMs = Math.min(requestedMax, MAX_SESSION_TOKEN_TTL_MS);
  }

  /** True when `origin` (canonical) is allowed to receive a `family` provider credential. */
  private isProviderOriginAllowed(origin: string, family: ProviderCredentialFamily): boolean {
    if (isAllowedProviderProxyOrigin(origin, family)) return true;
    for (const extra of this.options.additionalProviderOrigins?.[family] ?? []) {
      const parsed = (() => {
        try {
          return new URL(String(extra).trim());
        } catch {
          return null;
        }
      })();
      if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) continue;
      if (canonicalOrigin(parsed) === origin) return true;
    }
    return false;
  }

  get listenUrl(): string | null {
    if (!this.server || this.port <= 0) return null;
    const host = isIP(this.bindHost) === 6 ? `[${this.bindHost}]` : this.bindHost;
    return `http://${host}:${this.port}`;
  }

  get socketPath(): string | null {
    return this.socketServer ? this.options.socketPath ?? null : null;
  }

  async start(): Promise<{ url: string; port: number; socketPath?: string }> {
    if (this.server && this.port > 0) {
      return { url: this.listenUrl!, port: this.port, ...(this.socketPath ? { socketPath: this.socketPath } : {}) };
    }
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolveStart, rejectStart) => {
      server.once('error', rejectStart);
      server.listen(this.requestedPort, this.bindHost, () => {
        const addr = server.address();
        this.port = addr && typeof addr === 'object' ? addr.port : 0;
        resolveStart();
      });
    });
    this.server = server;
    if (this.options.socketPath) {
      const sockPath = this.options.socketPath;
      if (existsSync(sockPath)) unlinkSync(sockPath);
      const sockServer = createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      await new Promise<void>((resolveStart, rejectStart) => {
        sockServer.once('error', rejectStart);
        sockServer.listen(sockPath, () => resolveStart());
      });
      try {
        chmodSync(sockPath, 0o600);
      } catch {
        // best effort (Windows named pipes have no mode)
      }
      this.socketServer = sockServer;
    }
    return { url: this.listenUrl!, port: this.port, ...(this.socketPath ? { socketPath: this.socketPath } : {}) };
  }

  async stop(): Promise<void> {
    const servers = [this.server, this.socketServer].filter((s): s is Server => Boolean(s));
    this.server = null;
    this.socketServer = null;
    this.port = 0;
    await Promise.all(servers.map((srv) => new Promise<void>((resolveStop) => {
      srv.closeAllConnections?.();
      srv.close(() => resolveStop());
    })));
  }

  private redactionTokens(): string[] {
    const out: string[] = [];
    for (const s of this.sessionsById.values()) out.push(s.token);
    return out.concat(this.prunedTokens);
  }

  private redactionSecrets(): string[] {
    const out: string[] = [];
    for (const s of this.sessionsById.values()) out.push(...s.secrets);
    return out.concat(this.prunedSecrets);
  }

  /** Redacts every issued session token and injected upstream secret (plus generic secret formats). */
  redactSensitiveAndSessionTokens(text: string): string {
    let out = String(text ?? '');
    for (const token of this.redactionTokens()) {
      if (token && out.includes(token)) out = out.split(token).join('[REDACTED_SESSION_TOKEN]');
    }
    for (const secret of this.redactionSecrets()) {
      if (secret && secret.length >= 6 && out.includes(secret)) out = out.split(secret).join('[REDACTED_SECRET]');
    }
    return redactSensitiveText(out).text;
  }

  private sanitizeField(value: string, max: number): string {
    // Truncate BEFORE redaction (bounded work), then redact, then cap again (markers may grow it).
    const pre = String(value).slice(0, max * 4).replace(/[\u0000-\u001f\u007f]/g, ' ');
    const redacted = this.redactSensitiveAndSessionTokens(pre);
    return redacted.length > max ? `${redacted.slice(0, max - 1)}…` : redacted;
  }

  private recordAudit(entry: Omit<CredentialProxyAuditEntry, 'auditId' | 'ts'>): void {
    const clean: CredentialProxyAuditEntry = {
      auditId: `pxa_${randomUUID().slice(0, 12)}`,
      ts: new Date(this.now()).toISOString(),
      status: Number.isInteger(entry.status) ? entry.status : 0,
    };
    for (const [field, max] of Object.entries(AUDIT_FIELD_CAPS)) {
      const v = (entry as Record<string, unknown>)[field];
      if (typeof v === 'string' && v.length > 0) {
        (clean as unknown as Record<string, unknown>)[field] = this.sanitizeField(v, max);
      }
    }
    this.auditLog.push(clean);
    if (this.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.auditLog.splice(0, this.auditLog.length - MAX_AUDIT_ENTRIES);
    }
  }

  private isDead(s: InternalProxySession, nowMs: number): boolean {
    return s.revoked || nowMs >= s.expiresAtMs;
  }

  /** Drops dead sessions past retention; their tokens/secrets move to a bounded redaction ring. */
  private prune(nowMs = this.now()): void {
    for (const [id, s] of this.sessionsById) {
      const deadSince = s.revoked ? (s.revokedAtMs ?? nowMs) : s.expiresAtMs;
      if (this.isDead(s, nowMs) && nowMs - deadSince >= DEAD_SESSION_RETENTION_MS) {
        this.sessionsById.delete(id);
        this.prunedTokens.push(s.token);
        this.prunedSecrets.push(...s.secrets);
      }
    }
    if (this.prunedTokens.length > PRUNED_REDACTION_RING) this.prunedTokens.splice(0, this.prunedTokens.length - PRUNED_REDACTION_RING);
    if (this.prunedSecrets.length > PRUNED_REDACTION_RING) this.prunedSecrets.splice(0, this.prunedSecrets.length - PRUNED_REDACTION_RING);
  }

  /** Number of session records currently held in memory (bounded; exposed for diagnostics/tests). */
  get trackedSessionCount(): number {
    return this.sessionsById.size;
  }

  issueSessionToken(spec: CredentialProxySessionSpec): IssuedCredentialProxyToken {
    const listenUrl = this.listenUrl;
    if (!listenUrl) {
      throw new SandboxCredentialError(
        SANDBOX_PROXY_NOT_STARTED_CODE,
        'CredentialIsolatingProxy must be started before issuing session tokens (no usable proxy URL yet).',
        409,
      );
    }
    const str = (v: unknown, name: string, max: number): string => {
      const s = typeof v === 'string' ? v.trim() : '';
      if (!s || s.length > max || /[\u0000-\u001f]/.test(s)) {
        throw new SandboxCredentialError(SANDBOX_SCOPE_DENIED_CODE, `${name} is required (max ${max} characters).`, 400);
      }
      return s;
    };
    const principalId = str(spec.principalId, 'principalId', 128);
    const agentId = str(spec.agentId, 'agentId', 128);
    const target = str(spec.target, 'target', 128);
    if (!Array.isArray(spec.allowedHosts) || !Array.isArray(spec.allowedActions) || spec.allowedHosts.length > 64 || spec.allowedActions.length > 64) {
      throw new SandboxCredentialError(SANDBOX_SCOPE_DENIED_CODE, 'allowedHosts and allowedActions must be arrays (max 64 entries).', 400);
    }
    const allowedHosts = spec.allowedHosts.map((h) => str(h, 'allowedHosts[]', 255).toLowerCase());
    const allowedActions = spec.allowedActions.map((a) => str(a, 'allowedActions[]', 128));

    const nowMs = this.now();
    this.prune(nowMs);
    let live = 0;
    for (const s of this.sessionsById.values()) if (!this.isDead(s, nowMs)) live += 1;
    if (live >= MAX_LIVE_SESSIONS) {
      throw new SandboxCredentialError(SANDBOX_SESSION_LIMIT_CODE, `Too many live sandbox sessions (max ${MAX_LIVE_SESSIONS}).`, 429);
    }

    const ttlMs = typeof spec.ttlMs === 'number' && Number.isFinite(spec.ttlMs) && spec.ttlMs > 0
      ? Math.min(spec.ttlMs, this.maxTtlMs)
      : Math.min(DEFAULT_SESSION_TOKEN_TTL_MS, this.maxTtlMs);
    const maxRequests = typeof spec.maxRequests === 'number' && Number.isInteger(spec.maxRequests) && spec.maxRequests > 0
      ? Math.min(spec.maxRequests, 10_000)
      : DEFAULT_MAX_REQUESTS;

    const injectedHeadersByOrigin: Record<string, Record<string, string>> = {};
    const secrets: string[] = [];
    const declaredFamily = spec.provider !== undefined ? providerFamilyForId(spec.provider) : null;
    if (spec.provider !== undefined && !declaredFamily) {
      throw new SandboxCredentialError(SANDBOX_SCOPE_DENIED_CODE, 'Unknown provider for credential injection.', 400);
    }
    for (const [key, headers] of Object.entries(spec.injectedHeadersByHost ?? {})) {
      const origin = normalizeInjectionKey(key);
      // Provider-credential origin pinning: the real enforcement point for "an xAI key is only
      // ever injected for https://api.x.ai". Refused BEFORE any session/token exists.
      const family = declaredFamily ?? classifyProviderCredential(headers ?? {});
      if (family && !this.isProviderOriginAllowed(origin, family)) {
        this.recordAudit({
          sessionId: '-',
          agentId,
          target,
          action: 'session_refused',
          status: 403,
          code: SANDBOX_PROVIDER_ORIGIN_DENIED_CODE,
          detail: `Refused ${family} credential injection for non-allowlisted origin.`,
        });
        throw new SandboxCredentialError(
          SANDBOX_PROVIDER_ORIGIN_DENIED_CODE,
          `A ${family} provider credential may only be injected for its allowlisted https origin.`,
          403,
        );
      }
      injectedHeadersByOrigin[origin] = {};
      for (const [hk, hv] of Object.entries(headers ?? {})) {
        if (typeof hv !== 'string') continue;
        injectedHeadersByOrigin[origin][hk] = hv;
        secrets.push(hv);
        const bearerMatch = /^(?:Bearer|Token|Basic)\s+(.+)$/i.exec(hv);
        if (bearerMatch && bearerMatch[1]) secrets.push(bearerMatch[1].trim());
      }
    }

    const sessionId = `pxs_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const token = randomBytes(32).toString('hex');
    const session: InternalProxySession = {
      sessionId,
      token,
      principalId,
      agentId,
      target,
      allowedHosts,
      allowedActions,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      maxRequests,
      requestCount: 0,
      revoked: false,
      injectedHeadersByOrigin,
      secrets,
    };
    this.sessionsById.set(sessionId, session);
    this.totalIssued += 1;
    this.recordAudit({ sessionId, agentId, target, action: 'session_issued', status: 201 });
    return {
      sessionId,
      token,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      proxyUrl: listenUrl,
      ...(this.socketPath ? { proxySocketPath: this.socketPath } : {}),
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
    if (!target.revoked) {
      target.revoked = true;
      target.revokedAtMs = this.now();
      this.totalRevoked += 1;
    }
    target.revocationReason = this.sanitizeField(reason, 200);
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

  /** Explicit end-of-turn revocation: the per-turn token is dead the moment the turn ends. */
  endTurn(sessionIdOrToken: string): boolean {
    return this.revokeSessionToken(sessionIdOrToken, 'turn_ended');
  }

  /** Immediately revokes every currently active session token (used by live kill-switch / shutdown). */
  revokeAllActiveSessions(reason = 'revoked_all'): number {
    const nowMs = this.now();
    let count = 0;
    for (const s of this.sessionsById.values()) {
      if (!this.isDead(s, nowMs)) {
        if (this.revokeSessionToken(s.sessionId, reason)) count += 1;
      }
    }
    return count;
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

  /**
   * Records the verification of a REAL sandbox child env performed immediately before spawn.
   * A leak (`leakCount > 0`) means the spawn was blocked; it is counted as a blocked leak.
   */
  recordSandboxEnvVerification(record: SandboxEnvVerificationRecord): void {
    const leakCount = Number.isInteger(record.leakCount) && record.leakCount >= 0 ? record.leakCount : 1;
    const verifiedAt = typeof record.verifiedAt === 'string' && !Number.isNaN(Date.parse(record.verifiedAt))
      ? new Date(record.verifiedAt).toISOString()
      : new Date(this.now()).toISOString();
    this.lastVerification = { verifiedAt, leakCount, source: this.sanitizeField(record.source || 'unknown', 128) };
    if (leakCount > 0) {
      this.recordBlockedCredentialLeak(`sandbox spawn blocked: ${leakCount} credential leak(s) in child env (${this.lastVerification.source})`);
    } else {
      this.recordAudit({ action: 'sandbox_env_verified', status: 200, detail: this.lastVerification.source });
    }
  }

  getStatus(): CredentialProxyStatus {
    const nowMs = this.now();
    this.prune(nowMs);
    let activeSessions = 0;
    for (const s of this.sessionsById.values()) {
      if (!this.isDead(s, nowMs)) activeSessions += 1;
    }
    return {
      active: Boolean(this.server && this.port > 0),
      listenUrl: this.listenUrl,
      activeSessions,
      totalIssuedSessions: this.totalIssued,
      revokedSessions: this.totalRevoked,
      blockedCredentialLeaks: this.blockedCredentialLeaks,
      zeroSecretEnvVerified: this.lastVerification !== null && this.lastVerification.leakCount === 0,
      lastVerification: this.lastVerification ? { ...this.lastVerification } : null,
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
      // Fields were sanitized at write time; re-redact every string field (tokens issued later).
      entries: this.getAuditLog().map((e) => {
        const out: Record<string, unknown> = { ...e };
        for (const [k, v] of Object.entries(out)) {
          if (typeof v === 'string' && k !== 'auditId' && k !== 'ts') out[k] = this.redactSensitiveAndSessionTokens(v);
        }
        return out as unknown as CredentialProxyAuditEntry;
      }),
    };
  }

  private findSessionByToken(rawToken: string): InternalProxySession | null {
    let found: InternalProxySession | null = null;
    for (const s of this.sessionsById.values()) {
      if (safeEqual(s.token, rawToken)) found = s;
    }
    return found;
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

  /** Upstream call with a TOTAL deadline and a response size cap (errors, never silently truncates). */
  private async callUpstream(
    target: URL,
    init: { method: string; headers: Record<string, string>; body?: string },
    guard: NetGuardPolicy,
  ): Promise<UpstreamResult> {
    const timeoutMs = Math.max(100, this.options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS);
    const maxBytes = Math.max(1024, this.options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
    const hasBody = init.body !== undefined && init.method !== 'GET' && init.method !== 'HEAD';

    if (this.options.fetchImpl) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this.options.fetchImpl(target.toString(), {
          method: init.method,
          headers: init.headers,
          ...(hasBody ? { body: init.body } : {}),
          redirect: 'manual',
          signal: controller.signal,
        });
        const chunks: Buffer[] = [];
        let size = 0;
        if (res.body) {
          const reader = res.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxBytes) {
              await reader.cancel().catch(() => undefined);
              throw new UpstreamError(SANDBOX_UPSTREAM_TOO_LARGE_CODE, `Upstream response exceeds ${maxBytes} bytes.`, 502);
            }
            chunks.push(Buffer.from(value));
          }
        }
        return { status: res.status, contentType: res.headers.get('content-type'), body: Buffer.concat(chunks) };
      } catch (err) {
        if (err instanceof UpstreamError) throw err;
        if (controller.signal.aborted) {
          throw new UpstreamError(SANDBOX_UPSTREAM_TIMEOUT_CODE, `Upstream exceeded ${timeoutMs} ms deadline.`, 504);
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    const lookup: LookupFunction = createGuardedLookup(guard, this.options.lookupImpl);
    const isHttps = target.protocol === 'https:';
    return await new Promise<UpstreamResult>((resolveUp, rejectUp) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        fn();
      };
      const reqFn = isHttps ? httpsRequest : httpRequest;
      const upstreamReq = reqFn(
        target,
        {
          method: init.method,
          headers: { ...init.headers, ...(hasBody ? { 'content-length': String(Buffer.byteLength(init.body!)) } : {}) },
          lookup,
          ...(isHttps ? { rejectUnauthorized: true, ...(this.options.upstreamCa ? { ca: this.options.upstreamCa } : {}) } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > maxBytes) {
              res.destroy();
              upstreamReq.destroy();
              finish(() => rejectUp(new UpstreamError(SANDBOX_UPSTREAM_TOO_LARGE_CODE, `Upstream response exceeds ${maxBytes} bytes.`, 502)));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            const ct = res.headers['content-type'];
            finish(() => resolveUp({ status: res.statusCode ?? 0, contentType: typeof ct === 'string' ? ct : null, body: Buffer.concat(chunks) }));
          });
          res.on('error', (e) => finish(() => rejectUp(e)));
        },
      );
      const deadline = setTimeout(() => {
        upstreamReq.destroy();
        finish(() => rejectUp(new UpstreamError(SANDBOX_UPSTREAM_TIMEOUT_CODE, `Upstream exceeded ${timeoutMs} ms deadline.`, 504)));
      }, timeoutMs);
      upstreamReq.on('error', (e) => finish(() => rejectUp(e)));
      if (hasBody) upstreamReq.write(init.body);
      upstreamReq.end();
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: Record<string, unknown>) => {
      if (res.headersSent) return;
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

    const header = (name: string): string | undefined => {
      const v = req.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };

    const tokenHeader = header('x-sandbox-token');
    if (!tokenHeader) {
      this.recordAudit({ status: 401, code: SANDBOX_TOKEN_INVALID_CODE, detail: 'Missing X-Sandbox-Token header.' });
      send(401, { error: SANDBOX_TOKEN_INVALID_CODE, message: 'Missing sandbox session token.' });
      return;
    }

    const nowMs = this.now();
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
    if (nowMs >= session.expiresAtMs) {
      this.recordAudit({ sessionId: session.sessionId, agentId: session.agentId, status: 401, code: SANDBOX_TOKEN_EXPIRED_CODE });
      send(401, { error: SANDBOX_TOKEN_EXPIRED_CODE, message: 'Sandbox session token has expired.' });
      return;
    }

    let targetUrlRaw = header('x-target-url');
    let targetAction = header('x-target-action');
    let targetName = header('x-target-name');
    let upstreamMethod = (req.method ?? 'GET').toUpperCase();
    let upstreamBody: string | undefined;
    const extraHeaders: Record<string, string> = {};

    try {
      const rawBody = await this.readBody(req);
      if (req.method === 'POST' && reqUrl.startsWith('/proxy/forward')) {
        const parsed = rawBody.length > 0 ? (JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('payload must be an object');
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

    const base = { sessionId: session.sessionId, agentId: session.agentId, target: session.target, action: targetAction };

    // Target is REQUIRED and must match the token's bound target (never skipped when omitted).
    if (!targetName || targetName !== session.target) {
      this.recordAudit({
        ...base,
        target: targetName ?? '',
        status: 403,
        code: SANDBOX_SCOPE_DENIED_CODE,
        detail: targetName ? 'Target outside token scope.' : 'Target missing; every request must name the token-bound target.',
      });
      send(403, { error: SANDBOX_SCOPE_DENIED_CODE, message: 'Target is required and must match the session token scope.' });
      return;
    }

    if (!targetAction || (!session.allowedActions.includes('*') && !session.allowedActions.includes(targetAction))) {
      this.recordAudit({ ...base, status: 403, code: SANDBOX_SCOPE_DENIED_CODE, detail: 'Action outside token scope.' });
      send(403, { error: SANDBOX_SCOPE_DENIED_CODE, message: 'Action is outside session token scope.' });
      return;
    }

    if (!/^[A-Z]{3,10}$/.test(upstreamMethod)) {
      send(400, { error: 'SANDBOX_INVALID_REQUEST', message: 'Invalid upstream method.' });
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

    const hostname = normalizeHostname(parsedTarget.hostname);
    if (parsedTarget.username || parsedTarget.password || (parsedTarget.protocol !== 'https:' && parsedTarget.protocol !== 'http:')) {
      this.recordAudit({ ...base, urlHost: hostname, status: 403, code: SANDBOX_SSRF_BLOCKED_CODE, detail: 'Protocol or userinfo blocked.' });
      send(403, { error: SANDBOX_SSRF_BLOCKED_CODE, message: 'Target URL protocol or userinfo is blocked.' });
      return;
    }

    const ipClass = classifyIpAddress(hostname);
    const explicitlyListed = session.allowedHosts.some((r) => normalizeHostname(r) === hostname);
    const isLoopbackTarget = isLoopbackHostname(hostname);

    let hostAllowed: boolean;
    if (!hostname || isMetadataHostname(hostname)) {
      hostAllowed = false;
    } else if (ipClass !== null || isLoopbackTarget) {
      // IP literals and loopback names: only when listed EXACTLY, and never metadata/unspecified/multicast.
      hostAllowed = explicitlyListed && (ipClass === null || !['metadata', 'unspecified', 'multicast', 'reserved'].includes(ipClass));
    } else {
      hostAllowed = session.allowedHosts.some((rule) => hostMatchesRule(hostname, rule));
    }
    if (!hostAllowed) {
      this.recordAudit({ ...base, urlHost: hostname, status: 403, code: SANDBOX_SSRF_BLOCKED_CODE, detail: 'Host blocked by allowlist/SSRF guard.' });
      send(403, { error: SANDBOX_SSRF_BLOCKED_CODE, message: 'Target host is blocked by egress allowlist.' });
      return;
    }

    if (parsedTarget.protocol === 'http:' && !(this.options.allowLoopbackHttp && isLoopbackTarget && explicitlyListed)) {
      this.recordAudit({ ...base, urlHost: hostname, status: 403, code: SANDBOX_TLS_REQUIRED_CODE, detail: 'Plaintext http upstream refused.' });
      send(403, { error: SANDBOX_TLS_REQUIRED_CODE, message: 'Upstream must use https: (loopback http only with explicit opt-in).' });
      return;
    }

    if (session.requestCount >= session.maxRequests) {
      this.recordAudit({ ...base, urlHost: hostname, status: 429, code: SANDBOX_BUDGET_EXCEEDED_CODE });
      send(429, { error: SANDBOX_BUDGET_EXCEEDED_CODE, message: 'Session request budget exceeded.' });
      return;
    }
    session.requestCount += 1;

    const outboundHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (HOP_BY_HOP_OR_SECRET_HEADERS.has(k.toLowerCase())) continue;
      if (this.redactionTokens().some((t) => t && v.includes(t))) continue; // never forward the session token upstream
      outboundHeaders[k] = v;
    }
    // Credentials are bound to the EXACT origin (scheme + host + port) they were configured for.
    const injected = session.injectedHeadersByOrigin[canonicalOrigin(parsedTarget)] ?? {};
    for (const [k, v] of Object.entries(injected)) outboundHeaders[k] = v;

    // Connect-time guard: the resolved address must be public unless the target is an explicitly
    // listed loopback/private literal, or the hostname is explicitly allowed to resolve privately.
    const privateResolutionOk = (this.options.privateResolutionAllowedHosts ?? []).some((h) => normalizeHostname(h) === hostname);
    const guard: NetGuardPolicy = {
      allowLoopback: explicitlyListed && (isLoopbackTarget || privateResolutionOk),
      allowPrivate: (explicitlyListed && ipClass !== null && ipClass !== 'public') || privateResolutionOk,
    };

    try {
      const upstreamRes = await this.callUpstream(parsedTarget, { method: upstreamMethod, headers: outboundHeaders, ...(upstreamBody !== undefined ? { body: upstreamBody } : {}) }, guard);

      if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
        this.recordAudit({ ...base, urlHost: hostname, status: 403, code: SANDBOX_SSRF_BLOCKED_CODE, detail: 'Upstream redirect blocked.' });
        send(403, { error: SANDBOX_SSRF_BLOCKED_CODE, message: 'Upstream redirects are blocked by SSRF policy.' });
        return;
      }

      const sanitizedText = this.redactSensitiveAndSessionTokens(upstreamRes.body.toString('utf8'));
      this.recordAudit({ ...base, urlHost: hostname, status: upstreamRes.status });
      res.writeHead(upstreamRes.status, {
        'Content-Type': upstreamRes.contentType ?? 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(sanitizedText);
    } catch (err) {
      const isGuard = err instanceof Error && err.name === 'NetGuardError';
      const code = err instanceof UpstreamError ? err.code : isGuard ? SANDBOX_SSRF_BLOCKED_CODE : SANDBOX_UPSTREAM_FAILED_CODE;
      const status = err instanceof UpstreamError ? err.statusCode : isGuard ? 403 : 502;
      const msg = this.redactSensitiveAndSessionTokens(err instanceof Error ? err.message : String(err));
      this.recordAudit({ ...base, urlHost: hostname, status, code, detail: msg });
      send(status, { error: code, message: msg });
    }
  }
}
