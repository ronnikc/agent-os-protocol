// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * xAI / Grok model provider (Sprint 37.4.0 / `v5.4.0`).
 *
 * Speaks xAI's OpenAI-compatible wire (`POST https://api.x.ai/v1/chat/completions`, Bearer auth,
 * OpenAI function-tool format) by reusing {@link OpenAICompatibleProvider} with the
 * `xai-compatible` identity, so errors are prefixed `xai-compatible:` and streamed
 * `delta.tool_calls` / abort handling are shared with the OpenAI wire.
 *
 * Destination guard (fail closed): the xAI key is only ever sent to `https://api.x.ai` (port 443,
 * no userinfo). A custom base URL needs `XAI_ALLOW_CUSTOM_BASE_URL=1` AND https AND a public host
 * (IP literals and resolved addresses are checked; loopback / private / link-local / metadata are
 * refused). The guard runs in `configure`, `validateConfig`, before every `complete` / `stream`
 * request, and in {@link listXaiModels}. Keys never appear in errors or warnings.
 */

import { createHash } from 'node:crypto';
import type {
  ProviderConfig,
  ProviderDiscoverySource,
  ProviderQuotaStatus,
  ProviderTransparencyMetadata,
  ProviderValidationResult,
  EndpointLookup,
} from '@agent-os-protocol/protocol-core';
import {
  PROVIDER_TRANSPARENCY_SCHEMA_VERSION,
  XAI_ALLOW_CUSTOM_BASE_URL_ENV,
  XAI_BASE_URL_REFUSED_CODE,
  XAI_DEFAULT_BASE_URL as CORE_XAI_DEFAULT_BASE_URL,
  checkXaiBaseUrl,
  createPinnedHttpsFetch,
  redactSensitiveText,
  resolveXaiBaseUrlSafely,
  scrubSecretFromText,
} from '@agent-os-protocol/protocol-core';
import { OpenAICompatibleProvider, type OpenAICompatibleOptions } from './openai-compatible.js';
import { hasApiKey } from './byok.js';
import { parseProviderRateLimitHeaders, type ProviderRateLimitInfo } from './meta-muse-compatible.js';

export const XAI_DEFAULT_BASE_URL = CORE_XAI_DEFAULT_BASE_URL;
export const XAI_DEFAULT_MODEL = 'grok-4' as const;
export const XAI_API_KEY_ENV = 'XAI_API_KEY' as const;
export const XAI_CURATED_FALLBACK_MODELS: readonly string[] = ['grok-4', 'grok-3', 'grok-3-mini'];
export const XAI_VERIFIED_CURATED_METADATA: Readonly<Record<string, { id: string; tier: 'deep' | 'balanced' | 'fast'; contextWindowTokens: number }>> = {
  'grok-4': { id: 'grok-4', tier: 'deep', contextWindowTokens: 256_000 },
  'grok-3': { id: 'grok-3', tier: 'balanced', contextWindowTokens: 131_072 },
  'grok-3-mini': { id: 'grok-3-mini', tier: 'fast', contextWindowTokens: 131_072 },
};
export const XAI_DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;
/** Max bytes read from `GET /models` before the response is refused. */
export const XAI_DISCOVERY_MAX_BYTES = 1024 * 1024;
/** Max model entries accepted from `GET /models` (extra entries are dropped with a warning). */
export const XAI_DISCOVERY_MAX_ENTRIES = 500;
/** Live discovery results are cached in memory for this long (keyed by base URL + key hash). */
export const XAI_DISCOVERY_CACHE_TTL_MS = 10 * 60 * 1000;
/** Failed discoveries are remembered briefly so a flapping UI does not hammer the API. */
export const XAI_DISCOVERY_NEGATIVE_CACHE_TTL_MS = 30 * 1000;
export { XAI_ALLOW_CUSTOM_BASE_URL_ENV, XAI_BASE_URL_REFUSED_CODE };

export type XaiDiscoveryCode =
  | 'XAI_KEY_MISSING'
  | typeof XAI_BASE_URL_REFUSED_CODE
  | 'XAI_DISCOVERY_TIMEOUT'
  | 'XAI_DISCOVERY_HTTP_ERROR'
  | 'XAI_DISCOVERY_TOO_LARGE'
  | 'XAI_DISCOVERY_SCHEMA_INVALID'
  | 'XAI_DISCOVERY_EMPTY'
  | 'XAI_DISCOVERY_NETWORK_ERROR';

export interface XaiModelDiscoveryResult {
  models: string[];
  source: 'live' | 'fallback';
  /** Structured transparency discovery source (live, simulated-fixture, or curated-fallback). */
  discoverySource?: ProviderDiscoverySource;
  warning?: string;
  /** Stable machine-readable reason when `source` is `fallback` (or the live list was truncated). */
  code?: XaiDiscoveryCode | 'XAI_DISCOVERY_TRUNCATED';
  /** True when this result was served from the in-memory discovery cache. */
  cached?: boolean;
  /** Parsed xAI rate-limit headers when present. */
  rateLimit?: ProviderRateLimitInfo;
}

export interface ListXaiModelsOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** DNS seam for the custom-base-URL resolution check. */
  lookup?: EndpointLookup;
  maxBytes?: number;
  maxEntries?: number;
  cacheTtlMs?: number;
  /** Skip the cache read (the result is still written). */
  bypassCache?: boolean;
  /** Clock seam for cache tests. */
  now?: () => number;
  /** Marks simulated CI fixture discovery honestly instead of claiming live external discovery. */
  simulatedFixture?: boolean;
}

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

interface CacheEntry {
  expiresAt: number;
  result: XaiModelDiscoveryResult;
}
const discoveryCache = new Map<string, CacheEntry>();
const MAX_CACHE_ENTRIES = 64;

/** Clears the in-memory xAI discovery cache (tests / key rotation). */
export function clearXaiModelDiscoveryCache(): void {
  discoveryCache.clear();
}

function cacheKey(baseUrl: string, apiKey: string): string {
  const keyHash = createHash('sha256').update(apiKey, 'utf8').digest('hex');
  return createHash('sha256').update(`${baseUrl}\u0000${keyHash}`, 'utf8').digest('hex');
}

function fallback(code: XaiDiscoveryCode, warning: string, rateLimit?: ProviderRateLimitInfo): XaiModelDiscoveryResult {
  return {
    models: [...XAI_CURATED_FALLBACK_MODELS],
    source: 'fallback',
    discoverySource: 'curated-fallback',
    code,
    warning: `${warning}; using curated fallback Grok models.`,
    ...(rateLimit ? { rateLimit } : {}),
  };
}

class DiscoveryError extends Error {
  constructor(readonly code: XaiDiscoveryCode, message: string) {
    super(message);
  }
}

/** Reads at most `maxBytes` of a response body, honouring `signal` even if the body never ends. */
async function readCappedText(res: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new DiscoveryError('XAI_DISCOVERY_TOO_LARGE', `xAI model discovery response exceeds ${maxBytes} bytes`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DiscoveryError('XAI_DISCOVERY_TIMEOUT', 'xAI model discovery timed out'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new DiscoveryError('XAI_DISCOVERY_TOO_LARGE', `xAI model discovery response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* pending read already rejected */
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/**
 * Discovers live models from xAI (`GET {baseUrl}/models`, Bearer auth) behind the xAI base-URL
 * guard, with a timeout (abort signal, default 5 s, covering headers AND body), a 1 MiB
 * response cap, a 500-entry cap, schema validation, and a 10-minute in-memory cache keyed by base
 * URL + SHA-256 of the key. Any failure returns the curated fallback list with `source: 'fallback'`
 * and a stable `code`; warnings never contain the key.
 */
export async function listXaiModels(options: ListXaiModelsOptions = {}): Promise<XaiModelDiscoveryResult> {
  const env = options.env ?? process.env;
  const apiKey = (options.apiKey ?? env[XAI_API_KEY_ENV] ?? '').trim();
  if (!apiKey) return fallback('XAI_KEY_MISSING', `${XAI_API_KEY_ENV} is not configured`);

  const guard = await resolveXaiBaseUrlSafely(options.baseUrl ?? env.XAI_BASE_URL, { env, lookup: options.lookup });
  if (!guard.ok) return fallback(XAI_BASE_URL_REFUSED_CODE, `xAI model discovery refused: ${guard.reason}`);
  const baseUrl = guard.baseUrl.replace(/\/+$/, '');

  const now = options.now ?? Date.now;
  const key = cacheKey(baseUrl, apiKey);
  if (!options.bypassCache) {
    const hit = discoveryCache.get(key);
    if (hit && hit.expiresAt > now()) return { ...hit.result, models: [...hit.result.models], cached: true };
  }

  const timeoutMs = Math.max(50, Math.min(30_000, options.timeoutMs ?? XAI_DEFAULT_DISCOVERY_TIMEOUT_MS));
  const maxBytes = Math.max(1024, options.maxBytes ?? XAI_DISCOVERY_MAX_BYTES);
  const maxEntries = Math.max(1, options.maxEntries ?? XAI_DISCOVERY_MAX_ENTRIES);
  const fetchFn =
    options.fetchFn ??
    (!guard.official && guard.resolvedAddresses?.length
      ? createPinnedHttpsFetch({ hostname: guard.host, addresses: guard.resolvedAddresses })
      : globalThis.fetch);
  // A ref'd timer (AbortSignal.timeout's timer is unref'd, which would let a process with only a
  // stalled discovery pending exit instead of falling back).
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('xAI model discovery timed out', 'TimeoutError')), timeoutMs);
  const signal = controller.signal;

  let result: XaiModelDiscoveryResult;
  let ttl = options.cacheTtlMs ?? XAI_DISCOVERY_CACHE_TTL_MS;
  try {
    const res = await fetchFn(`${baseUrl}/models`, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      redirect: 'error',
      signal,
    });
    const rateLimit = parseProviderRateLimitHeaders(res.headers, res.status, now());
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new DiscoveryError('XAI_DISCOVERY_HTTP_ERROR', `xAI model discovery returned HTTP ${res.status}`);
    }
    const text = await readCappedText(res, maxBytes, signal);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new DiscoveryError('XAI_DISCOVERY_SCHEMA_INVALID', 'xAI model discovery returned invalid JSON');
    }
    const data = (json as { data?: unknown })?.data;
    if (!json || typeof json !== 'object' || !Array.isArray(data)) {
      throw new DiscoveryError('XAI_DISCOVERY_SCHEMA_INVALID', 'xAI model discovery response has no data[] array');
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    let truncated = false;
    for (const entry of data) {
      const id = entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string'
        ? (entry as { id: string }).id.trim()
        : '';
      if (!MODEL_ID_RE.test(id) || seen.has(id)) continue;
      if (ids.length >= maxEntries) {
        truncated = true;
        break;
      }
      seen.add(id);
      ids.push(id);
    }
    if (ids.length === 0) throw new DiscoveryError('XAI_DISCOVERY_EMPTY', 'xAI model discovery returned no valid model ids');
    const discoverySource: ProviderDiscoverySource = options.simulatedFixture ? 'simulated-fixture' : 'live';
    result = truncated
      ? { models: ids, source: 'live', discoverySource, code: 'XAI_DISCOVERY_TRUNCATED', warning: `xAI model list truncated to ${maxEntries} entries.`, rateLimit }
      : { models: ids, source: 'live', discoverySource, rateLimit };
  } catch (err) {
    ttl = Math.min(ttl, XAI_DISCOVERY_NEGATIVE_CACHE_TTL_MS);
    if (err instanceof DiscoveryError) {
      result = fallback(err.code, err.message);
    } else if (signal.aborted || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
      result = fallback('XAI_DISCOVERY_TIMEOUT', `xAI model discovery timed out after ${timeoutMs} ms`);
    } else {
      const detail = err instanceof Error ? err.message : String(err);
      const safe = redactSensitiveText(scrubSecretFromText(detail, apiKey)).text.slice(0, 200);
      result = fallback('XAI_DISCOVERY_NETWORK_ERROR', `xAI model discovery failed: ${safe}`);
    }
  } finally {
    clearTimeout(timer);
  }

  if (ttl > 0) {
    if (discoveryCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = discoveryCache.keys().next().value;
      if (oldest !== undefined) discoveryCache.delete(oldest);
    }
    discoveryCache.set(key, { expiresAt: now() + ttl, result: { ...result, models: [...result.models] } });
  }
  return result;
}

export interface XaiCompatibleOptions extends OpenAICompatibleOptions {
  /** Env used for the custom-base-URL opt-in (`XAI_ALLOW_CUSTOM_BASE_URL`); defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** DNS seam for the custom-base-URL resolution check. */
  lookup?: EndpointLookup;
}

/** Thrown (or reported) when the xAI base URL guard refuses a destination. */
export class XaiBaseUrlRefusedError extends Error {
  readonly code = XAI_BASE_URL_REFUSED_CODE;
  constructor(reason: string) {
    super(`xai-compatible: ${XAI_BASE_URL_REFUSED_CODE}: ${reason}`);
    this.name = 'XaiBaseUrlRefusedError';
  }
}

export class XaiCompatibleProvider extends OpenAICompatibleProvider {
  private readonly env?: NodeJS.ProcessEnv;
  private readonly lookup?: EndpointLookup;
  /** Set by `configure` when the configured base URL is refused; every request then fails closed. */
  private refusal?: string;

  constructor(options: XaiCompatibleOptions = {}) {
    super(options, { id: 'xai-compatible', label: 'xAI Grok API', defaultBaseUrl: XAI_DEFAULT_BASE_URL });
    this.env = options.env;
    this.lookup = options.lookup;
  }

  private effective(config: ProviderConfig): ProviderConfig {
    return {
      ...config,
      id: 'xai-compatible',
      apiKeyEnv: config.apiKeyEnv ?? XAI_API_KEY_ENV,
      baseUrl: config.baseUrl ?? XAI_DEFAULT_BASE_URL,
      model: config.model || XAI_DEFAULT_MODEL,
    };
  }

  /**
   * Stores the config with the guard applied. A refused base URL does NOT reject (callers such as
   * the API runtime call `configure` fire-and-forget); instead the refusal is recorded and
   * `validateConfig` / `complete` / `stream` fail closed without sending the key anywhere.
   */
  async configure(config: ProviderConfig): Promise<void> {
    const eff = this.effective(config);
    const checked = checkXaiBaseUrl(eff.baseUrl, this.env ?? process.env);
    this.refusal = checked.ok ? undefined : checked.reason;
    await super.configure(checked.ok ? { ...eff, baseUrl: checked.baseUrl } : { ...eff, baseUrl: XAI_DEFAULT_BASE_URL });
  }

  async validateConfig(config: ProviderConfig): Promise<ProviderValidationResult> {
    const eff = this.effective(config);
    const checked = checkXaiBaseUrl(eff.baseUrl, this.env ?? process.env);
    if (!checked.ok) return { ok: false, message: `${XAI_BASE_URL_REFUSED_CODE}: ${checked.reason}` };
    if (!this.injectedKey && !hasApiKey(eff)) {
      return { ok: false, message: `BYOK key env ${eff.apiKeyEnv} not present locally` };
    }
    return super.validateConfig({ ...eff, baseUrl: checked.baseUrl });
  }

  protected override async resolveRequestBaseUrl(base: string): Promise<string> {
    if (this.refusal) throw new XaiBaseUrlRefusedError(this.refusal);
    const checked = await resolveXaiBaseUrlSafely(base, { env: this.env ?? process.env, lookup: this.lookup });
    if (!checked.ok) throw new XaiBaseUrlRefusedError(checked.reason);
    return checked.baseUrl;
  }

  protected override async resolveRequestTransport(base: string): Promise<{ baseUrl: string; fetchFn: typeof fetch }> {
    if (this.refusal) throw new XaiBaseUrlRefusedError(this.refusal);
    const checked = await resolveXaiBaseUrlSafely(base, { env: this.env ?? process.env, lookup: this.lookup });
    if (!checked.ok) throw new XaiBaseUrlRefusedError(checked.reason);
    const fetchFn =
      !this.hasInjectedFetch && !checked.official && checked.resolvedAddresses?.length
        ? createPinnedHttpsFetch({ hostname: checked.host, addresses: checked.resolvedAddresses })
        : this.fetchFn;
    return { baseUrl: checked.baseUrl, fetchFn };
  }

  protected override errorText(detail: string, key?: string): string {
    // The refusal error already carries the provider prefix.
    const stripped = detail.startsWith('xai-compatible: ') ? detail.slice('xai-compatible: '.length) : detail;
    return super.errorText(stripped, key);
  }
}

export function getXaiProviderTransparency(options: {
  modelId?: string;
  configured?: boolean;
  discoverySource?: ProviderDiscoverySource;
  baseUrl?: string;
  quotaStatus?: ProviderQuotaStatus;
} = {}): ProviderTransparencyMetadata {
  let host = 'api.x.ai';
  if (options.baseUrl) {
    try {
      host = new URL(options.baseUrl).hostname || host;
    } catch {
      /* keep official host */
    }
  }
  return {
    schemaVersion: PROVIDER_TRANSPARENCY_SCHEMA_VERSION,
    provider_id: 'xai-compatible',
    runtime_kind: 'api',
    auth_mode: options.configured === false ? 'unavailable (not configured)' : 'byok-api-key (metered)',
    billing_mode: 'byok-api-key (metered)',
    model_id: options.modelId || XAI_DEFAULT_MODEL,
    discovery_source: options.discoverySource ?? 'curated-fallback',
    data_boundary: `external-provider-api (${host})`,
    quota_status: options.quotaStatus ?? (options.configured === false ? 'auth-required' : 'ready'),
    hosted_supported: true,
    desktop_supported: true,
    zero_silent_billing_switch: true,
  };
}

export const xaiCompatibleProvider = new XaiCompatibleProvider();
