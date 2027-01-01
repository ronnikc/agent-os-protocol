// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Offline Model Providers — Ollama (`ollama-local`) & LM Studio (`lmstudio-local`).
 *
 * Enables 100% free, private, zero-API-key local AI execution in the Desktop App and CLI
 * using standard OpenAI-compatible `/v1/chat/completions` streaming over loopback, with
 * SSRF protection blocking cloud metadata IPs (`169.254.169.254`, etc.).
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
import { readSseData } from './sse.js';

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434/v1';
export const DEFAULT_LMSTUDIO_BASE_URL = 'http://127.0.0.1:1234/v1';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isSafeLocalBaseUrl(rawUrl: string, allowLan = false): { ok: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `invalid baseUrl: ${rawUrl}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `unsupported protocol: ${parsed.protocol}` };
  }
  const host = parsed.hostname.toLowerCase();
  // Always block cloud metadata / link-local addresses (SSRF defense R7-01)
  if (host.startsWith('169.254.') || host === 'metadata.google.internal' || host.startsWith('100.100.')) {
    return { ok: false, reason: `blocked metadata/link-local host: ${host}` };
  }
  if (LOOPBACK_HOSTS.has(host)) return { ok: true };
  if (allowLan && (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) || host.endsWith('.local'))) {
    return { ok: true };
  }
  return { ok: false, reason: `local provider baseUrl must target loopback (got ${host})` };
}

// Supply the local-only token solely to the explicitly configured numeric loopback gateway.
function compositorHeaders(base: string): Record<string, string> {
  const token = process.env.AGENT_OS_SERVE_LOCAL_TOKEN?.trim();
  const port = Number(process.env.AGENT_OS_SERVE_LOCAL_PORT ?? 11435);
  if (!token || !Number.isInteger(port) || port < 1 || port > 65535 || base !== `http://127.0.0.1:${port}/v1`) return {};
  return { authorization: `Bearer ${token}`, 'x-agent-os-project-policy': 'local_only' };
}

export interface LocalOfflineProviderOptions {
  id: 'ollama-local' | 'lmstudio-local';
  label: string;
  defaultBaseUrl: string;
  fetchFn?: typeof fetch;
  allowLan?: boolean;
}

export class LocalOfflineProvider implements ModelProviderAdapter {
  readonly id: 'ollama-local' | 'lmstudio-local';
  readonly label: string;
  private readonly defaultBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly allowLan: boolean;
  private config?: ProviderConfig;

  constructor(opts: LocalOfflineProviderOptions) {
    this.id = opts.id;
    this.label = opts.label;
    this.defaultBaseUrl = opts.defaultBaseUrl;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch;
    this.allowLan = opts.allowLan ?? false;
  }

  async configure(config: ProviderConfig): Promise<void> {
    this.config = config;
  }

  /** Zero-key offline validation: checks model presence and loopback-safe baseUrl. */
  async validateConfig(config: ProviderConfig): Promise<ProviderValidationResult> {
    if (!config.model || !config.model.trim()) {
      return { ok: false, message: 'no local model configured' };
    }
    const base = config.baseUrl ?? this.defaultBaseUrl;
    const check = isSafeLocalBaseUrl(base, this.allowLan);
    if (!check.ok) {
      return { ok: false, message: check.reason };
    }
    return { ok: true, capabilities: this.capabilities() };
  }

  capabilities(): ModelCapabilities {
    return { toolUse: true, functionCalling: true, streaming: true, jsonMode: true, vision: false };
  }

  private requireConfig(): ProviderConfig {
    if (!this.config) throw new Error(`${this.id}: call configure() before complete()/stream()`);
    return this.config;
  }

  private endpoint(): { url: string; headers: Record<string, string> } {
    const config = this.requireConfig();
    const base = (config.baseUrl ?? this.defaultBaseUrl).replace(/\/$/, '');
    const safe = isSafeLocalBaseUrl(base, this.allowLan);
    if (!safe.ok) throw new Error(`${this.id}: ${safe.reason}`);
    return {
      url: `${base}/chat/completions`,
      headers: { 'content-type': 'application/json', ...compositorHeaders(base) },
    };
  }

  private buildBody(request: AgentCompletionRequest, stream: boolean): string {
    const config = this.requireConfig();
    const messages = request.messages.map((m) => {
      const msg: Record<string, unknown> = { role: m.role, content: m.content };
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        msg.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
          },
        }));
      }
      if (m.role === 'tool') {
        msg.tool_call_id = m.tool_call_id;
        if (m.name) msg.name = m.name;
      }
      return msg;
    });
    const body: Record<string, unknown> = {
      model: config.model,
      messages,
      stream,
    };
    if (request.maxOutputTokens) body.max_tokens = request.maxOutputTokens;
    if (request.jsonMode) body.response_format = { type: 'json_object' };
    if (request.tools?.length) body.tools = request.tools;
    return JSON.stringify(body);
  }

  async complete(request: AgentCompletionRequest): Promise<AgentCompletionResult> {
    const { url, headers } = this.endpoint();
    const res = await this.fetchFn(url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: this.buildBody(request, false),
      signal: request.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`${this.id} HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      model?: string;
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string | Record<string, unknown> };
          }>;
        };
        finish_reason?: string;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const msg = data.choices?.[0]?.message;
    const toolCalls = msg?.tool_calls
      ?.filter((tc) => tc?.function?.name)
      .map((tc, idx) => {
        let parsedArgs: Record<string, unknown> = {};
        const rawArgs = tc.function?.arguments;
        if (typeof rawArgs === 'string') {
          try {
            parsedArgs = JSON.parse(rawArgs) as Record<string, unknown>;
          } catch {
            parsedArgs = {};
          }
        } else if (rawArgs && typeof rawArgs === 'object') {
          parsedArgs = rawArgs;
        }
        return {
          id: tc.id || `call_${idx}`,
          name: tc.function!.name!,
          arguments: parsedArgs,
        };
      });
    return {
      content: msg?.content ?? '',
      usage: data.usage
        ? {
            inputTokens: data.usage.prompt_tokens,
            outputTokens: data.usage.completion_tokens,
          }
        : undefined,
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  async *stream(request: AgentCompletionRequest): AsyncIterable<AgentCompletionEvent> {
    const { url, headers } = this.endpoint();
    const res = await this.fetchFn(url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: this.buildBody(request, true),
      signal: request.signal,
    });
    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => '');
      yield { type: 'error', content: `${this.id} HTTP ${res.status}: ${txt.slice(0, 200)}` };
      return;
    }
    let fullText = '';
    for await (const raw of readSseData(res.body)) {
      if (raw === '[DONE]') break;
      try {
        const chunk = JSON.parse(raw) as {
          error?: { code?: string };
          choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
        };
        if (chunk.error) {
          yield { type: 'error', content: chunk.error.code ?? 'Local stream failed' };
          return;
        }
        const delta = chunk.choices?.[0]?.delta?.content;
        if (delta) {
          fullText += delta;
          yield { type: 'text', content: delta };
        }
      } catch {
        /* ignore keepalive chunk */
      }
    }
    yield { type: 'done', content: fullText };
  }
}

export const ollamaLocalProvider = new LocalOfflineProvider({
  id: 'ollama-local',
  label: 'Ollama (Local Offline)',
  defaultBaseUrl: DEFAULT_OLLAMA_BASE_URL,
});

export const lmStudioLocalProvider = new LocalOfflineProvider({
  id: 'lmstudio-local',
  label: 'LM Studio (Local Offline)',
  defaultBaseUrl: DEFAULT_LMSTUDIO_BASE_URL,
});

export interface LocalModelDiscoveryResult {
  ollama: { reachable: boolean; baseUrl: string; models: string[] };
  lmstudio: { reachable: boolean; baseUrl: string; models: string[] };
  unsloth: { reachable: boolean; baseUrl: string; models: string[] };
  allModels: Array<{ provider: 'ollama-local' | 'lmstudio-local' | 'unsloth-local'; model: string }>;
}

/**
 * Offline-safe probe for running local Ollama, LM Studio, and Unsloth Desktop servers on loopback.
 * Never throws if local daemons are stopped.
 */
export async function discoverLocalModels(opts: {
  ollamaBaseUrl?: string;
  lmstudioBaseUrl?: string;
  unslothBaseUrl?: string;
  unslothAuthToken?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
} = {}): Promise<LocalModelDiscoveryResult> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 1200;
  const ollamaRoot = (opts.ollamaBaseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434')
    .replace(/\/v1\/?$/, '')
    .replace(/\/$/, '');
  const lmBase = (opts.lmstudioBaseUrl ?? process.env.LMSTUDIO_BASE_URL ?? DEFAULT_LMSTUDIO_BASE_URL).replace(/\/$/, '');
  const unslothRoot = (opts.unslothBaseUrl ?? process.env.UNSLOTH_BASE_URL ?? 'http://127.0.0.1:8888')
    .replace(/\/v1(?:\/messages)?\/?$/, '')
    .replace(/\/$/, '');
  const unslothToken =
    opts.unslothAuthToken ?? process.env.UNSLOTH_AUTH_TOKEN ?? process.env.ANTHROPIC_AUTH_TOKEN;

  const fetchJsonQuick = async (
    url: string,
    headers?: Record<string, string>,
  ): Promise<Record<string, unknown> | null> => {
    const safe = isSafeLocalBaseUrl(url);
    if (!safe.ok) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, { signal: ctrl.signal, redirect: 'error', ...(headers ? { headers } : {}) });
      if (!res.ok) return null;
      return (await res.json()) as Record<string, unknown>;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const unslothHeaders = unslothToken ? { authorization: `Bearer ${unslothToken}` } : undefined;

  const [ollamaJson, lmJson, unslothJson] = await Promise.all([
    fetchJsonQuick(`${ollamaRoot}/api/tags`),
    fetchJsonQuick(`${lmBase}/models`, compositorHeaders(lmBase)),
    fetchJsonQuick(`${unslothRoot}/v1/models`, unslothHeaders),
  ]);

  const ollamaModels = Array.isArray(ollamaJson?.models)
    ? (ollamaJson.models as Array<{ name?: string }>).map((m) => String(m.name ?? '')).filter(Boolean)
    : [];
  const lmModels = Array.isArray(lmJson?.data)
    ? (lmJson.data as Array<{ id?: string }>).map((m) => String(m.id ?? '')).filter(Boolean)
    : [];
  const unslothRaw = Array.isArray(unslothJson?.data)
    ? (unslothJson.data as Array<{ id?: string; name?: string }>)
    : Array.isArray(unslothJson?.models)
      ? (unslothJson.models as Array<{ id?: string; name?: string }>)
      : [];
  const unslothModels = unslothRaw.map((m) => String(m.id ?? m.name ?? '')).filter(Boolean);

  return {
    ollama: { reachable: ollamaJson !== null, baseUrl: `${ollamaRoot}/v1`, models: ollamaModels },
    lmstudio: { reachable: lmJson !== null, baseUrl: lmBase, models: lmModels },
    unsloth: { reachable: unslothJson !== null, baseUrl: unslothRoot, models: unslothModels },
    allModels: [
      ...unslothModels.map((model) => ({ provider: 'unsloth-local' as const, model })),
      ...ollamaModels.map((model) => ({ provider: 'ollama-local' as const, model })),
      ...lmModels.map((model) => ({ provider: 'lmstudio-local' as const, model })),
    ],
  };
}
