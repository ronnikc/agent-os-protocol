// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * First-Class Meta Muse Standard Model Provider (`id: 'meta-muse-compatible'`, Phase 44 Sprint 44.0.1).
 *
 * Official Meta Model API Standard transport (`https://api.meta.ai/v1`, Bearer auth via
 * `META_API_KEY` with `MODEL_API_KEY` compatibility fallback):
 * - Supports `/v1/chat/completions` (via {@link OpenAICompatibleProvider}), `/v1/responses`
 *   (via {@link MetaMuseCompatibleProvider.respond}), and live `/v1/models` discovery
 *   ({@link listMetaMuseModels}).
 * - Curated official Standard model families: `muse-wonder-1.0`, `muse-spark-1.3`,
 *   `muse-ember-1.1`. Live `/v1/models` discovery wins over static curated Standard fallbacks.
 *   Retired Muse Contributor preview IDs are excluded everywhere.
 * - Destination guard (fail closed): keys only transmit to `https://api.meta.ai` (port 443,
 *   no userinfo) unless `META_ALLOW_CUSTOM_BASE_URL=1` AND https AND a verified public host.
 *   Keys are scrubbed from all errors, logs, and warnings.
 */

import { createHash } from 'node:crypto';
import type {
  AgentCompletionRequest,
  AgentCompletionResult,
  EndpointLookup,
  ProviderConfig,
  ProviderDiscoverySource,
  ProviderQuotaStatus,
  ProviderTransparencyMetadata,
  ProviderValidationResult,
} from '@agent-os-protocol/protocol-core';
import {
  META_ALLOW_CUSTOM_BASE_URL_ENV,
  META_BASE_URL_REFUSED_CODE,
  META_MUSE_DEFAULT_BASE_URL as CORE_META_MUSE_DEFAULT_BASE_URL,
  PROVIDER_TRANSPARENCY_SCHEMA_VERSION,
  checkMetaMuseBaseUrl,
  createPinnedHttpsFetch,
  isRetiredMuseContributorModelId,
  redactSensitiveText,
  resolveMetaMuseBaseUrlSafely,
  scrubSecretFromText,
} from '@agent-os-protocol/protocol-core';
import { OpenAICompatibleProvider, type OpenAICompatibleOptions } from './openai-compatible.js';
import { hasApiKey } from './byok.js';

export const META_MUSE_DEFAULT_BASE_URL = CORE_META_MUSE_DEFAULT_BASE_URL;
export const META_MUSE_DEFAULT_MODEL = 'muse-spark-1.3' as const;
export const META_API_KEY_ENV = 'META_API_KEY' as const;
export const META_API_KEY_FALLBACK_ENV = 'MODEL_API_KEY' as const;
export const META_MUSE_CURATED_FALLBACK_MODELS: readonly string[] = [
  'muse-wonder-1.0',
  'muse-spark-1.3',
  'muse-ember-1.1',
];
export const META_MUSE_DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;
export const META_MUSE_DISCOVERY_MAX_BYTES = 1024 * 1024;
export const META_MUSE_DISCOVERY_MAX_ENTRIES = 500;
export const META_MUSE_DISCOVERY_CACHE_TTL_MS = 10 * 60 * 1000;
export const META_MUSE_DISCOVERY_NEGATIVE_CACHE_TTL_MS = 30 * 1000;
export { META_ALLOW_CUSTOM_BASE_URL_ENV, META_BASE_URL_REFUSED_CODE };

export interface MetaMuseModelMetadata {
  id: string;
  family: 'wonder' | 'spark' | 'ember';
  tier: 'deep' | 'balanced' | 'fast';
  contextWindowTokens: number;
  supportsResponsesApi: boolean;
  supportsChatCompletions: boolean;
}

export const META_MUSE_VERIFIED_CURATED_METADATA: Readonly<Record<string, MetaMuseModelMetadata>> = {
  'muse-wonder-1.0': {
    id: 'muse-wonder-1.0',
    family: 'wonder',
    tier: 'deep',
    contextWindowTokens: 256_000,
    supportsResponsesApi: true,
    supportsChatCompletions: true,
  },
  'muse-spark-1.3': {
    id: 'muse-spark-1.3',
    family: 'spark',
    tier: 'balanced',
    contextWindowTokens: 256_000,
    supportsResponsesApi: true,
    supportsChatCompletions: true,
  },
  'muse-ember-1.1': {
    id: 'muse-ember-1.1',
    family: 'ember',
    tier: 'fast',
    contextWindowTokens: 128_000,
    supportsResponsesApi: true,
    supportsChatCompletions: true,
  },
};

export interface ProviderRateLimitInfo {
  limited: boolean;
  statusCode?: number;
  remainingRequests?: number;
  limitRequests?: number;
  retryAfterSeconds?: number;
  retryAtIso?: string;
  quotaStatus: ProviderQuotaStatus;
}

export function parseProviderRateLimitHeaders(
  headers: Headers | Record<string, string | undefined>,
  statusCode?: number,
  nowMs: number = Date.now(),
): ProviderRateLimitInfo {
  const get = (name: string): string | null => {
    if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name);
    const rec = headers as Record<string, string | undefined>;
    const key = Object.keys(rec).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? (rec[key] ?? null) : null;
  };

  const remRaw = get('x-ratelimit-remaining-requests') ?? get('x-ratelimit-remaining');
  const limRaw = get('x-ratelimit-limit-requests') ?? get('x-ratelimit-limit');
  const retryRaw = get('retry-after') ?? get('x-ratelimit-reset-requests');
  const remainingRequests = remRaw !== null && Number.isFinite(Number(remRaw)) ? Number(remRaw) : undefined;
  const limitRequests = limRaw !== null && Number.isFinite(Number(limRaw)) ? Number(limRaw) : undefined;
  let retryAfterSeconds: number | undefined;
  let retryAtIso: string | undefined;

  if (retryRaw) {
    const num = Number(retryRaw.replace(/s$/i, ''));
    if (Number.isFinite(num) && num >= 0) {
      retryAfterSeconds = Math.ceil(num);
      retryAtIso = new Date(nowMs + retryAfterSeconds * 1000).toISOString();
    } else {
      const parsed = Date.parse(retryRaw);
      if (Number.isFinite(parsed)) {
        retryAtIso = new Date(parsed).toISOString();
        retryAfterSeconds = Math.max(0, Math.ceil((parsed - nowMs) / 1000));
      }
    }
  }

  const limited = statusCode === 429 || remainingRequests === 0;
  const quotaStatus: ProviderQuotaStatus = limited
    ? `rate-limited (retry at ${retryAtIso ?? new Date(nowMs + 60_000).toISOString()})`
    : 'ready';

  return {
    limited,
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(remainingRequests !== undefined ? { remainingRequests } : {}),
    ...(limitRequests !== undefined ? { limitRequests } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(retryAtIso ? { retryAtIso } : {}),
    quotaStatus,
  };
}

export type MetaMuseDiscoveryCode =
  | 'META_KEY_MISSING'
  | typeof META_BASE_URL_REFUSED_CODE
  | 'META_DISCOVERY_TIMEOUT'
  | 'META_DISCOVERY_HTTP_ERROR'
  | 'META_DISCOVERY_RATE_LIMITED'
  | 'META_DISCOVERY_TOO_LARGE'
  | 'META_DISCOVERY_SCHEMA_INVALID'
  | 'META_DISCOVERY_EMPTY'
  | 'META_DISCOVERY_NETWORK_ERROR';

export interface MetaMuseModelDiscoveryResult {
  models: string[];
  source: 'live' | 'fallback';
  discoverySource: ProviderDiscoverySource;
  warning?: string;
  code?: MetaMuseDiscoveryCode | 'META_DISCOVERY_TRUNCATED';
  cached?: boolean;
  rateLimit?: ProviderRateLimitInfo;
}

export interface ListMetaMuseModelsOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  lookup?: EndpointLookup;
  maxBytes?: number;
  maxEntries?: number;
  cacheTtlMs?: number;
  bypassCache?: boolean;
  now?: () => number;
  /** Marks simulated CI fixture discovery honestly instead of claiming live external discovery. */
  simulatedFixture?: boolean;
}

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

interface CacheEntry {
  expiresAt: number;
  result: MetaMuseModelDiscoveryResult;
}
const discoveryCache = new Map<string, CacheEntry>();
const MAX_CACHE_ENTRIES = 64;

export function clearMetaMuseModelDiscoveryCache(): void {
  discoveryCache.clear();
}

export function resolveMetaMuseApiKey(
  explicitKey?: string,
  env: NodeJS.ProcessEnv = process.env,
): { apiKey: string; envVar: string | null } {
  const direct = (explicitKey ?? '').trim();
  if (direct) return { apiKey: direct, envVar: null };
  const primary = (env[META_API_KEY_ENV] ?? '').trim();
  if (primary) return { apiKey: primary, envVar: META_API_KEY_ENV };
  const compat = (env[META_API_KEY_FALLBACK_ENV] ?? '').trim();
  if (compat) return { apiKey: compat, envVar: META_API_KEY_FALLBACK_ENV };
  return { apiKey: '', envVar: null };
}

function cacheKey(baseUrl: string, apiKey: string): string {
  const keyHash = createHash('sha256').update(apiKey, 'utf8').digest('hex');
  return createHash('sha256').update(`${baseUrl}\u0000${keyHash}`, 'utf8').digest('hex');
}

function fallback(
  code: MetaMuseDiscoveryCode,
  warning: string,
  rateLimit?: ProviderRateLimitInfo,
): MetaMuseModelDiscoveryResult {
  return {
    models: [...META_MUSE_CURATED_FALLBACK_MODELS],
    source: 'fallback',
    discoverySource: 'curated-fallback',
    code,
    warning: `${warning}; using curated Meta Muse Standard fallback models.`,
    ...(rateLimit ? { rateLimit } : {}),
  };
}

class MetaDiscoveryError extends Error {
  constructor(
    readonly code: MetaMuseDiscoveryCode,
    message: string,
    readonly rateLimit?: ProviderRateLimitInfo,
  ) {
    super(message);
  }
}

async function readCappedText(res: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new MetaDiscoveryError('META_DISCOVERY_TOO_LARGE', `Meta Muse model discovery response exceeds ${maxBytes} bytes`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new MetaDiscoveryError('META_DISCOVERY_TIMEOUT', 'Meta Muse model discovery timed out'));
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
        throw new MetaDiscoveryError('META_DISCOVERY_TOO_LARGE', `Meta Muse model discovery response exceeds ${maxBytes} bytes`);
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
 * Discovers live models from Meta Model API Standard (`GET {baseUrl}/models`, Bearer auth)
 * behind the fail-closed `api.meta.ai` destination guard. Live results always take precedence
 * over curated Standard fallbacks; retired Muse Contributor IDs are filtered out.
 */
export async function listMetaMuseModels(
  options: ListMetaMuseModelsOptions = {},
): Promise<MetaMuseModelDiscoveryResult> {
  const env = options.env ?? process.env;
  const { apiKey } = resolveMetaMuseApiKey(options.apiKey, env);
  if (!apiKey) {
    return fallback('META_KEY_MISSING', `${META_API_KEY_ENV} (or ${META_API_KEY_FALLBACK_ENV}) is not configured`);
  }

  const guard = await resolveMetaMuseBaseUrlSafely(options.baseUrl ?? env.META_BASE_URL, {
    env,
    lookup: options.lookup,
  });
  if (!guard.ok) return fallback(META_BASE_URL_REFUSED_CODE, `Meta Muse model discovery refused: ${guard.reason}`);
  const baseUrl = guard.baseUrl.replace(/\/+$/, '');

  const now = options.now ?? Date.now;
  const key = cacheKey(baseUrl, apiKey);
  if (!options.bypassCache) {
    const hit = discoveryCache.get(key);
    if (hit && hit.expiresAt > now()) {
      return { ...hit.result, models: [...hit.result.models], cached: true };
    }
  }

  const timeoutMs = Math.max(50, Math.min(30_000, options.timeoutMs ?? META_MUSE_DEFAULT_DISCOVERY_TIMEOUT_MS));
  const maxBytes = Math.max(1024, options.maxBytes ?? META_MUSE_DISCOVERY_MAX_BYTES);
  const maxEntries = Math.max(1, options.maxEntries ?? META_MUSE_DISCOVERY_MAX_ENTRIES);
  const fetchFn =
    options.fetchFn ??
    (!guard.official && guard.resolvedAddresses?.length
      ? createPinnedHttpsFetch({ hostname: guard.host, addresses: guard.resolvedAddresses })
      : globalThis.fetch);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('Meta Muse model discovery timed out', 'TimeoutError')),
    timeoutMs,
  );
  const signal = controller.signal;

  let result: MetaMuseModelDiscoveryResult;
  let ttl = options.cacheTtlMs ?? META_MUSE_DISCOVERY_CACHE_TTL_MS;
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
      if (res.status === 429) {
        throw new MetaDiscoveryError(
          'META_DISCOVERY_RATE_LIMITED',
          `Meta Muse model discovery rate-limited (HTTP 429${rateLimit.retryAtIso ? `, retry at ${rateLimit.retryAtIso}` : ''})`,
          rateLimit,
        );
      }
      throw new MetaDiscoveryError('META_DISCOVERY_HTTP_ERROR', `Meta Muse model discovery returned HTTP ${res.status}`, rateLimit);
    }
    const text = await readCappedText(res, maxBytes, signal);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new MetaDiscoveryError('META_DISCOVERY_SCHEMA_INVALID', 'Meta Muse model discovery returned invalid JSON');
    }
    const data = (json as { data?: unknown })?.data;
    if (!json || typeof json !== 'object' || !Array.isArray(data)) {
      throw new MetaDiscoveryError('META_DISCOVERY_SCHEMA_INVALID', 'Meta Muse model discovery response has no data[] array');
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    let truncated = false;
    for (const entry of data) {
      const id =
        entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string'
          ? (entry as { id: string }).id.trim()
          : '';
      if (!MODEL_ID_RE.test(id) || seen.has(id) || isRetiredMuseContributorModelId(id)) continue;
      if (ids.length >= maxEntries) {
        truncated = true;
        break;
      }
      seen.add(id);
      ids.push(id);
    }
    if (ids.length === 0) {
      throw new MetaDiscoveryError('META_DISCOVERY_EMPTY', 'Meta Muse model discovery returned no valid Standard model ids');
    }
    const discoverySource: ProviderDiscoverySource = options.simulatedFixture ? 'simulated-fixture' : 'live';
    result = truncated
      ? {
          models: ids,
          source: 'live',
          discoverySource,
          code: 'META_DISCOVERY_TRUNCATED',
          warning: `Meta Muse model list truncated to ${maxEntries} entries.`,
          rateLimit,
        }
      : { models: ids, source: 'live', discoverySource, rateLimit };
  } catch (err) {
    ttl = Math.min(ttl, META_MUSE_DISCOVERY_NEGATIVE_CACHE_TTL_MS);
    if (err instanceof MetaDiscoveryError) {
      result = fallback(err.code, err.message, err.rateLimit);
    } else if (signal.aborted || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
      result = fallback('META_DISCOVERY_TIMEOUT', `Meta Muse model discovery timed out after ${timeoutMs} ms`);
    } else {
      const detail = err instanceof Error ? err.message : String(err);
      const safe = redactSensitiveText(scrubSecretFromText(detail, apiKey)).text.slice(0, 200);
      result = fallback('META_DISCOVERY_NETWORK_ERROR', `Meta Muse model discovery failed: ${safe}`);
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

export interface MetaMuseCompatibleOptions extends OpenAICompatibleOptions {
  env?: NodeJS.ProcessEnv;
  lookup?: EndpointLookup;
}

export class MetaMuseBaseUrlRefusedError extends Error {
  readonly code = META_BASE_URL_REFUSED_CODE;
  constructor(reason: string) {
    super(`meta-muse-compatible: ${META_BASE_URL_REFUSED_CODE}: ${reason}`);
    this.name = 'MetaMuseBaseUrlRefusedError';
  }
}

export class MetaMuseCompatibleProvider extends OpenAICompatibleProvider {
  private readonly env?: NodeJS.ProcessEnv;
  private readonly lookup?: EndpointLookup;
  private refusal?: string;
  private lastRateLimit?: ProviderRateLimitInfo;

  constructor(options: MetaMuseCompatibleOptions = {}) {
    super(options, {
      id: 'meta-muse-compatible',
      label: 'Meta Muse Standard API',
      defaultBaseUrl: META_MUSE_DEFAULT_BASE_URL,
    });
    this.env = options.env;
    this.lookup = options.lookup;
  }

  getLastRateLimit(): ProviderRateLimitInfo | undefined {
    return this.lastRateLimit;
  }

  private effective(config: ProviderConfig): ProviderConfig {
    const env = this.env ?? process.env;
    const apiKeyEnv =
      config.apiKeyEnv ??
      (env[META_API_KEY_ENV]?.trim()
        ? META_API_KEY_ENV
        : env[META_API_KEY_FALLBACK_ENV]?.trim()
          ? META_API_KEY_FALLBACK_ENV
          : META_API_KEY_ENV);
    return {
      ...config,
      id: 'meta-muse-compatible',
      apiKeyEnv,
      baseUrl: config.baseUrl ?? META_MUSE_DEFAULT_BASE_URL,
      model: config.model || META_MUSE_DEFAULT_MODEL,
    };
  }

  async configure(config: ProviderConfig): Promise<void> {
    const eff = this.effective(config);
    if (isRetiredMuseContributorModelId(eff.model)) {
      this.refusal = `Retired Muse Contributor model id "${eff.model}" is unsupported; use official Meta Muse Standard models (${META_MUSE_CURATED_FALLBACK_MODELS.join(', ')}).`;
      await super.configure({ ...eff, baseUrl: META_MUSE_DEFAULT_BASE_URL });
      return;
    }
    const checked = checkMetaMuseBaseUrl(eff.baseUrl, this.env ?? process.env);
    this.refusal = checked.ok ? undefined : checked.reason;
    await super.configure(
      checked.ok ? { ...eff, baseUrl: checked.baseUrl } : { ...eff, baseUrl: META_MUSE_DEFAULT_BASE_URL },
    );
  }

  async validateConfig(config: ProviderConfig): Promise<ProviderValidationResult> {
    const eff = this.effective(config);
    if (isRetiredMuseContributorModelId(eff.model)) {
      return {
        ok: false,
        message: `META_RETIRED_MODEL_ID: "${eff.model}" is a retired Muse Contributor ID. Use official Standard models (${META_MUSE_CURATED_FALLBACK_MODELS.join(', ')}).`,
      };
    }
    const checked = checkMetaMuseBaseUrl(eff.baseUrl, this.env ?? process.env);
    if (!checked.ok) return { ok: false, message: `${META_BASE_URL_REFUSED_CODE}: ${checked.reason}` };
    const env = this.env ?? process.env;
    const hasKey = Boolean(this.injectedKey) || hasApiKey(eff, env) || Boolean(resolveMetaMuseApiKey(undefined, env).apiKey);
    if (!hasKey) {
      return { ok: false, message: `BYOK key env ${META_API_KEY_ENV} (or ${META_API_KEY_FALLBACK_ENV}) not present locally` };
    }
    return { ok: true, capabilities: this.capabilities() };
  }

  protected override resolveKey(_config: ProviderConfig): string {
    const env = this.env ?? process.env;
    const key = this.injectedKey ?? resolveMetaMuseApiKey(undefined, env).apiKey;
    if (!key) {
      throw new Error(`BYOK: env var ${META_API_KEY_ENV} (or ${META_API_KEY_FALLBACK_ENV}) is not set — the provider key stays local.`);
    }
    return key;
  }

  protected override async resolveRequestBaseUrl(base: string): Promise<string> {
    if (this.refusal) throw new MetaMuseBaseUrlRefusedError(this.refusal);
    const checked = await resolveMetaMuseBaseUrlSafely(base, {
      env: this.env ?? process.env,
      lookup: this.lookup,
    });
    if (!checked.ok) throw new MetaMuseBaseUrlRefusedError(checked.reason);
    return checked.baseUrl;
  }

  protected override async resolveRequestTransport(base: string): Promise<{ baseUrl: string; fetchFn: typeof fetch }> {
    if (this.refusal) throw new MetaMuseBaseUrlRefusedError(this.refusal);
    const checked = await resolveMetaMuseBaseUrlSafely(base, {
      env: this.env ?? process.env,
      lookup: this.lookup,
    });
    if (!checked.ok) throw new MetaMuseBaseUrlRefusedError(checked.reason);
    const fetchFn =
      !this.hasInjectedFetch && !checked.official && checked.resolvedAddresses?.length
        ? createPinnedHttpsFetch({ hostname: checked.host, addresses: checked.resolvedAddresses })
        : this.fetchFn;
    return { baseUrl: checked.baseUrl, fetchFn };
  }

  protected override errorText(detail: string, key?: string): string {
    const stripped = detail.startsWith('meta-muse-compatible: ')
      ? detail.slice('meta-muse-compatible: '.length)
      : detail;
    return super.errorText(stripped, key);
  }

  /**
   * Calls Meta Model API Standard `/v1/responses` endpoint with Bearer auth behind the fail-closed
   * destination guard, supporting abort/cancellation and rate-limit visibility.
   */
  async respond(request: AgentCompletionRequest): Promise<AgentCompletionResult & { responseId?: string; rateLimit?: ProviderRateLimitInfo }> {
    const cfg = this.requireConfig();
    const env = this.env ?? process.env;
    const key = this.injectedKey ?? resolveMetaMuseApiKey(undefined, env).apiKey;
    if (!key) {
      throw new Error(this.errorText(`BYOK key env ${META_API_KEY_ENV} (or ${META_API_KEY_FALLBACK_ENV}) is not configured`));
    }
    const transport = await this.resolveRequestTransport(cfg.baseUrl ?? META_MUSE_DEFAULT_BASE_URL);
    const base = transport.baseUrl.replace(/\/+$/, '');
    const input = request.messages.map((m) => ({
      role: m.role === 'tool' ? 'user' : m.role,
      content: m.content,
    }));
    const body = JSON.stringify({
      model: cfg.model,
      input,
      ...(request.maxOutputTokens ? { max_output_tokens: request.maxOutputTokens } : {}),
    });

    let res: Response;
    try {
      res = await transport.fetchFn(`${base}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body,
        signal: request.signal,
        redirect: 'error',
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const wrapped = new Error(this.errorText(detail, key));
      if (err instanceof Error && err.name === 'AbortError') wrapped.name = 'AbortError';
      throw wrapped;
    }
    const rateLimit = parseProviderRateLimitHeaders(res.headers, res.status);
    this.lastRateLimit = rateLimit;
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(this.errorText(`${res.status} ${errBody.slice(0, 500)}`, key));
    }
    const data = (await res.json()) as {
      id?: string;
      output_text?: string;
      output?: Array<{ content?: Array<{ type?: string; text?: string }> }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const extracted =
      typeof data.output_text === 'string' && data.output_text.length > 0
        ? data.output_text
        : (data.output ?? [])
            .flatMap((item) => item.content ?? [])
            .map((part) => (typeof part.text === 'string' ? part.text : ''))
            .join('');
    return {
      content: extracted,
      ...(data.id ? { responseId: data.id } : {}),
      usage: {
        inputTokens: data.usage?.input_tokens,
        outputTokens: data.usage?.output_tokens,
      },
      rateLimit,
    };
  }
}

export function getMetaMuseProviderTransparency(options: {
  modelId?: string;
  configured?: boolean;
  discoverySource?: ProviderDiscoverySource;
  baseUrl?: string;
  quotaStatus?: ProviderQuotaStatus;
} = {}): ProviderTransparencyMetadata {
  let host = 'api.meta.ai';
  if (options.baseUrl) {
    try {
      host = new URL(options.baseUrl).hostname || host;
    } catch {
      /* keep official host */
    }
  }
  return {
    schemaVersion: PROVIDER_TRANSPARENCY_SCHEMA_VERSION,
    provider_id: 'meta-muse-compatible',
    runtime_kind: 'api',
    auth_mode: options.configured === false ? 'unavailable (not configured)' : 'byok-api-key (metered)',
    billing_mode: 'byok-api-key (metered)',
    model_id: options.modelId || META_MUSE_DEFAULT_MODEL,
    discovery_source: options.discoverySource ?? 'curated-fallback',
    data_boundary: `external-provider-api (${host})`,
    quota_status: options.quotaStatus ?? (options.configured === false ? 'auth-required' : 'ready'),
    hosted_supported: true,
    desktop_supported: true,
    zero_silent_billing_switch: true,
  };
}

export const metaMuseCompatibleProvider = new MetaMuseCompatibleProvider();
