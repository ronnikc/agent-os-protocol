// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Read-only marketplace lobby proxy for the legacy Panel (Sprint 37.4.0 fix wave, R4 finding G).
 *
 * The legacy Panel's strict CSP keeps `connect-src` to the Panel origin and its own WebSockets, so
 * the Marketplace modal can no longer fetch `https://lobby.agent-os-protocol.com` from the browser.
 * `connect-src` is deliberately NOT widened: the hosted lobby accepts POSTs, so allowing its origin
 * would give injected markup an exfiltration channel. Instead the Panel fetches a FIXED allowlist of
 * read-only lobby documents server-side:
 *
 *   GET /api/marketplace/lobby/services   → GET <lobby>/api/v1/marketplace/services
 *
 * Guarantees:
 * - GET only (405 otherwise); loopback Host/Origin guard (403); hosted surface refused (403);
 * - the upstream URL is never caller-supplied: the path comes from the allowlist above, the origin
 *   from operator configuration (`AGENT_OS_MARKETPLACE_REGISTRY_URL`, else an http(s)/ws(s)
 *   `AGENT_OS_LOBBY_URL`, else the public lobby); any query parameter is refused (400) and nothing
 *   from the request (query, headers, cookies, operator header) is forwarded;
 * - `https:` upstreams only, or `http:` on a loopback host (local lobby / tests); no credentials in it;
 * - `redirect: 'error'`, a timeout (`AGENT_OS_MARKETPLACE_LOBBY_TIMEOUT_MS`, default 8000, clamped to
 *   500–30000), a 1 MiB response cap, and a JSON content type are all required;
 * - only the `services` array (at most 200 plain objects) is returned, never the raw upstream body.
 *
 * Errors are JSON `{ ok: false, code, error }`; the browser keeps its offline fallback on any error.
 */

import type { ExecutionSurface } from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';

export const MARKETPLACE_LOBBY_ROUTE_PREFIX = '/api/marketplace/lobby/' as const;
export const DEFAULT_MARKETPLACE_LOBBY_URL = 'https://lobby.agent-os-protocol.com' as const;

/** Panel route name → fixed upstream path. The ONLY upstream documents this proxy ever fetches. */
export const MARKETPLACE_LOBBY_PATHS: Readonly<Record<string, string>> = Object.freeze({
  services: '/api/v1/marketplace/services',
});

export const MARKETPLACE_LOBBY_MAX_BYTES = 1024 * 1024;
export const MARKETPLACE_LOBBY_MAX_SERVICES = 200;
const DEFAULT_TIMEOUT_MS = 8_000;

export interface MarketplaceLobbyRouteDeps {
  getSurface?: () => ExecutionSurface;
  /** Environment to read the configured lobby from (tests). Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

class LobbyProxyError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return /^(?:localhost|127\.0\.0\.1|\[::1\])$/i.test(hostname);
}

/**
 * The configured marketplace lobby base (origin plus optional path prefix, no trailing slash), from
 * operator configuration only. Throws `MARKETPLACE_LOBBY_MISCONFIGURED` for a non-https remote, a
 * URL with credentials, query or fragment, or an unparsable value.
 */
export function resolveMarketplaceLobbyBase(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AGENT_OS_MARKETPLACE_REGISTRY_URL?.trim();
  const lobby = env.AGENT_OS_LOBBY_URL?.trim();
  const raw = explicit || (lobby && /^(?:https?|wss?):\/\//i.test(lobby) ? lobby : '') || DEFAULT_MARKETPLACE_LOBBY_URL;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new LobbyProxyError('MARKETPLACE_LOBBY_MISCONFIGURED', 'The configured marketplace lobby URL is not a valid URL.', 502);
  }
  if (u.protocol === 'wss:') u.protocol = 'https:';
  else if (u.protocol === 'ws:') u.protocol = 'http:';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHostname(u.hostname))) {
    throw new LobbyProxyError(
      'MARKETPLACE_LOBBY_MISCONFIGURED',
      'The marketplace lobby must be an https:// URL (plain http:// only on a loopback host).',
      502,
    );
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new LobbyProxyError('MARKETPLACE_LOBBY_MISCONFIGURED', 'The marketplace lobby URL must not carry credentials, a query or a fragment.', 502);
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

function timeoutMs(env: NodeJS.ProcessEnv): number {
  const n = Number.parseInt(env.AGENT_OS_MARKETPLACE_LOBBY_TIMEOUT_MS ?? '', 10);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MS;
  return Math.min(30_000, Math.max(500, n));
}

async function readCapped(res: Response, cap: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => undefined);
    throw new LobbyProxyError('MARKETPLACE_LOBBY_TOO_LARGE', `The lobby response exceeds ${cap} bytes.`, 502);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      throw new LobbyProxyError('MARKETPLACE_LOBBY_TOO_LARGE', `The lobby response exceeds ${cap} bytes.`, 502);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Fetches one allowlisted lobby document and returns its parsed JSON object. */
async function fetchLobbyJson(upstreamPath: string, deps: MarketplaceLobbyRouteDeps): Promise<Record<string, unknown>> {
  const env = deps.env ?? process.env;
  const target = `${resolveMarketplaceLobbyBase(env)}${upstreamPath}`;
  const fetchFn = deps.fetchImpl ?? fetch;
  const ms = timeoutMs(env);
  let res: Response;
  try {
    res = await fetchFn(target, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(ms),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new LobbyProxyError('MARKETPLACE_LOBBY_TIMEOUT', `The marketplace lobby did not answer within ${ms} ms.`, 504);
    }
    throw new LobbyProxyError('MARKETPLACE_LOBBY_UNAVAILABLE', 'The marketplace lobby is unreachable (or it redirected, which is refused).', 502);
  }
  try {
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new LobbyProxyError('MARKETPLACE_LOBBY_HTTP_ERROR', `The marketplace lobby answered HTTP ${res.status}.`, 502);
    }
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json' && !/^application\/[a-z0-9.+-]+\+json$/.test(type)) {
      await res.body?.cancel().catch(() => undefined);
      throw new LobbyProxyError('MARKETPLACE_LOBBY_NOT_JSON', 'The marketplace lobby did not answer with JSON.', 502);
    }
    const text = await readCapped(res, MARKETPLACE_LOBBY_MAX_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new LobbyProxyError('MARKETPLACE_LOBBY_NOT_JSON', 'The marketplace lobby answered with invalid JSON.', 502);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LobbyProxyError('MARKETPLACE_LOBBY_NOT_JSON', 'The marketplace lobby answered with a non-object JSON document.', 502);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof LobbyProxyError) throw err;
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new LobbyProxyError('MARKETPLACE_LOBBY_TIMEOUT', `The marketplace lobby did not answer within ${ms} ms.`, 504);
    }
    throw new LobbyProxyError('MARKETPLACE_LOBBY_UNAVAILABLE', 'Reading the marketplace lobby response failed.', 502);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Handles `/api/marketplace/lobby/*`. Returns false for any other path. */
export async function handleMarketplaceLobbyRoutes(ctx: PanelRouteContext, deps: MarketplaceLobbyRouteDeps = {}): Promise<boolean> {
  const { req, res, url, path, method, sendJson, isAllowedLocalMutation } = ctx;
  if (!path.startsWith(MARKETPLACE_LOBBY_ROUTE_PREFIX)) return false;

  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { ok: false, code: 'MARKETPLACE_LOBBY_FORBIDDEN', error: 'Cross-origin requests are blocked on the local Panel.' }, 403, req);
    return true;
  }
  if ((deps.getSurface?.() ?? 'local') === 'hosted') {
    sendJson(res, { ok: false, code: 'MARKETPLACE_LOBBY_HOSTED_DENIED', error: 'The marketplace lobby proxy is local-only; hosted pages read the lobby same-origin.' }, 403, req);
    return true;
  }
  const name = path.slice(MARKETPLACE_LOBBY_ROUTE_PREFIX.length);
  const upstreamPath = Object.prototype.hasOwnProperty.call(MARKETPLACE_LOBBY_PATHS, name) ? MARKETPLACE_LOBBY_PATHS[name] : undefined;
  if (!upstreamPath) {
    sendJson(res, { ok: false, code: 'MARKETPLACE_LOBBY_PATH_NOT_ALLOWED', error: `Only these lobby documents can be read: ${Object.keys(MARKETPLACE_LOBBY_PATHS).join(', ')}.` }, 404, req);
    return true;
  }
  if (method !== 'GET') {
    res.setHeader('Allow', 'GET');
    sendJson(res, { ok: false, code: 'MARKETPLACE_LOBBY_METHOD_NOT_ALLOWED', error: 'The marketplace lobby proxy is read-only (GET).' }, 405, req);
    return true;
  }
  if (url.search !== '') {
    sendJson(res, { ok: false, code: 'MARKETPLACE_LOBBY_INVALID_REQUEST', error: 'The marketplace lobby proxy takes no parameters.' }, 400, req);
    return true;
  }

  try {
    const doc = await fetchLobbyJson(upstreamPath, deps);
    const services = (Array.isArray(doc.services) ? doc.services : []).filter(isPlainObject).slice(0, MARKETPLACE_LOBBY_MAX_SERVICES);
    sendJson(res, { ok: true, services }, 200, req);
  } catch (err) {
    if (err instanceof LobbyProxyError) {
      sendJson(res, { ok: false, code: err.code, error: err.message }, err.status, req);
    } else {
      sendJson(res, { ok: false, code: 'MARKETPLACE_LOBBY_UNAVAILABLE', error: 'The marketplace lobby could not be read.' }, 502, req);
    }
  }
  return true;
}
