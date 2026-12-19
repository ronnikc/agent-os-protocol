// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * xAI / Grok model provider (Sprint 37.4.0 / `v5.4.0`).
 *
 * Uses xAI's OpenAI-compatible API (`https://api.x.ai/v1`) with BYOK env resolution
 * (`XAI_API_KEY`, `XAI_BASE_URL`, `XAI_MODEL`), exact-origin HTTPS guard, and live model
 * discovery with an explicit timeout and curated fallback list.
 */

import type {
  AgentCompletionEvent,
  AgentCompletionRequest,
  AgentCompletionResult,
  ModelCapabilities,
  ModelProviderAdapter,
  ProviderConfig,
  ProviderValidationResult,
} from '@agent-os-protocol/protocol-core';
import { OpenAICompatibleProvider, type OpenAICompatibleOptions } from './openai-compatible.js';
import { hasApiKey } from './byok.js';

export const XAI_DEFAULT_BASE_URL = 'https://api.x.ai/v1' as const;
export const XAI_DEFAULT_MODEL = 'grok-4' as const;
export const XAI_CURATED_FALLBACK_MODELS: readonly string[] = ['grok-4', 'grok-3', 'grok-3-mini'];
export const XAI_DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;

export interface XaiModelDiscoveryResult {
  models: string[];
  source: 'live' | 'fallback';
  warning?: string;
}

/**
 * Discovers live models from xAI (`GET {baseUrl}/models`) using Bearer auth with an explicit
 * `AbortController` timeout. Falls back deterministically to curated Grok models on missing key,
 * timeout, network error, or non-200 response.
 */
export async function listXaiModels(options: {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<XaiModelDiscoveryResult> {
  const env = options.env ?? process.env;
  const apiKey = options.apiKey ?? env.XAI_API_KEY;
  if (!apiKey) {
    return {
      models: [...XAI_CURATED_FALLBACK_MODELS],
      source: 'fallback',
      warning: 'XAI_API_KEY is not configured; returning curated fallback Grok models.',
    };
  }
  const baseUrl = (options.baseUrl ?? env.XAI_BASE_URL ?? XAI_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = Math.max(50, Math.min(30_000, options.timeoutMs ?? XAI_DEFAULT_DISCOVERY_TIMEOUT_MS));
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${baseUrl}/models`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        models: [...XAI_CURATED_FALLBACK_MODELS],
        source: 'fallback',
        warning: `xAI model discovery returned HTTP ${res.status}; using curated fallback.`,
      };
    }
    const json = (await res.json()) as { data?: Array<{ id?: unknown }> };
    const discovered = Array.isArray(json.data)
      ? json.data
          .map((m) => (typeof m?.id === 'string' ? m.id.trim() : ''))
          .filter((id) => id.length > 0 && id.length <= 128)
      : [];
    if (discovered.length === 0) {
      return {
        models: [...XAI_CURATED_FALLBACK_MODELS],
        source: 'fallback',
        warning: 'xAI model discovery returned an empty list; using curated fallback.',
      };
    }
    return { models: [...new Set(discovered)], source: 'live' };
  } catch (err) {
    const msg = err instanceof Error && err.name === 'AbortError'
      ? `xAI model discovery timed out after ${timeoutMs} ms`
      : `xAI model discovery failed: ${err instanceof Error ? err.message : String(err)}`;
    return {
      models: [...XAI_CURATED_FALLBACK_MODELS],
      source: 'fallback',
      warning: `${msg}; using curated fallback.`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export class XaiCompatibleProvider implements ModelProviderAdapter {
  readonly id = 'xai-compatible';
  readonly label = 'xAI Grok API';

  private readonly inner: OpenAICompatibleProvider;
  private readonly injectedKey?: string;

  constructor(options: OpenAICompatibleOptions = {}) {
    this.inner = new OpenAICompatibleProvider(options);
    this.injectedKey = options.apiKey;
  }

  async configure(config: ProviderConfig): Promise<void> {
    await this.inner.configure({
      ...config,
      apiKeyEnv: config.apiKeyEnv ?? 'XAI_API_KEY',
      baseUrl: config.baseUrl ?? XAI_DEFAULT_BASE_URL,
      model: config.model || XAI_DEFAULT_MODEL,
    });
  }

  async validateConfig(config: ProviderConfig): Promise<ProviderValidationResult> {
    const effective: ProviderConfig = {
      ...config,
      apiKeyEnv: config.apiKeyEnv ?? 'XAI_API_KEY',
      baseUrl: config.baseUrl ?? XAI_DEFAULT_BASE_URL,
      model: config.model || XAI_DEFAULT_MODEL,
    };
    if (!this.injectedKey && !hasApiKey(effective)) {
      return { ok: false, message: `BYOK key env ${effective.apiKeyEnv} not present locally` };
    }
    return this.inner.validateConfig(effective);
  }

  capabilities(): ModelCapabilities {
    return { toolUse: true, functionCalling: true, streaming: true, jsonMode: true, vision: true };
  }

  complete(request: AgentCompletionRequest): Promise<AgentCompletionResult> {
    return this.inner.complete(request);
  }

  stream(request: AgentCompletionRequest): AsyncIterable<AgentCompletionEvent> {
    return this.inner.stream(request);
  }
}

export const xaiCompatibleProvider = new XaiCompatibleProvider();
