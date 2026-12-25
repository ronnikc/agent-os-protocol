// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * OpenAI-compatible model provider — fuels an agent via the Chat Completions API
 * (`POST {baseUrl}/chat/completions`). Works with OpenAI and any compatible gateway/local server
 * (OpenRouter, Together, vLLM, LM Studio, Ollama's OpenAI shim, …) by pointing `baseUrl` at it.
 * BYOK: the key is resolved from the local env at call time and never stored in the config.
 */

import type {
  ModelProviderAdapter,
  ProviderConfig,
  ProviderId,
  AgentCompletionRequest,
  AgentCompletionResult,
  AgentCompletionEvent,
  ProviderValidationResult,
  ModelCapabilities,
  ToolCall,
} from '@agent-os-protocol/protocol-core';
import { redactSensitiveText, scrubSecretFromText } from '@agent-os-protocol/protocol-core';
import { resolveApiKey, hasApiKey } from './byok.js';
import { readSseData } from './sse.js';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

export interface OpenAICompatibleOptions {
  /** Injected fetch for verification; defaults to the global fetch. */
  fetchFn?: typeof fetch;
  /**
   * Directly-injected API key for HOSTED (server-side) execution, where the key comes from
   * wallet-scoped custody in-process. When set, it overrides the BYOK env lookup. Local Mode
   * leaves this unset (keys stay env-local). Must stay in-process: never logged or serialized.
   */
  apiKey?: string;
}

/** Wire identity for an OpenAI-wire provider (subclasses such as xAI reuse the same wire). */
export interface OpenAIWireIdentity {
  id: ProviderId;
  label: string;
  defaultBaseUrl: string;
}

const OPENAI_IDENTITY: OpenAIWireIdentity = {
  id: 'openai-compatible',
  label: 'OpenAI-compatible API',
  defaultBaseUrl: DEFAULT_BASE_URL,
};

/** A streamed `delta.tool_calls[]` fragment, accumulated by `index` until the stream ends. */
interface PendingToolCall {
  id: string;
  name: string;
  args: string;
}

export class OpenAICompatibleProvider implements ModelProviderAdapter {
  readonly id: ProviderId;
  readonly label: string;

  protected config?: ProviderConfig;
  protected readonly fetchFn: typeof fetch;
  protected readonly hasInjectedFetch: boolean;
  protected readonly injectedKey?: string;
  private readonly defaultBaseUrl: string;

  constructor(options: OpenAICompatibleOptions = {}, identity: OpenAIWireIdentity = OPENAI_IDENTITY) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.hasInjectedFetch = typeof options.fetchFn === 'function';
    this.injectedKey = options.apiKey;
    this.id = identity.id;
    this.label = identity.label;
    this.defaultBaseUrl = identity.defaultBaseUrl;
  }

  async configure(config: ProviderConfig): Promise<void> {
    this.config = config;
  }

  /**
   * Destination hook run immediately before every request (after key resolution, before fetch).
   * Returns the base URL to use, or throws to refuse. The OpenAI wire applies no extra policy;
   * subclasses (xAI) enforce an exact-origin / SSRF guard here.
   */
  protected async resolveRequestBaseUrl(base: string): Promise<string> {
    return base;
  }

  /**
   * Transport hook allowing subclasses (Meta Muse, xAI) to bind the actual connect-time socket
   * lookup to validated public IP addresses for opted-in custom gateways.
   */
  protected async resolveRequestTransport(base: string): Promise<{ baseUrl: string; fetchFn: typeof fetch }> {
    return { baseUrl: await this.resolveRequestBaseUrl(base), fetchFn: this.fetchFn };
  }

  /** Error text with the provider id prefix and every secret (the resolved key + generic formats) redacted. */
  protected errorText(detail: string, key?: string): string {
    return `${this.id}: ${redactSensitiveText(scrubSecretFromText(detail, key)).text}`;
  }

  /** Static, offline validation: model set, baseUrl well-formed, and the BYOK key present locally. */
  async validateConfig(config: ProviderConfig): Promise<ProviderValidationResult> {
    if (!config.model) return { ok: false, message: 'no model configured' };
    const base = config.baseUrl ?? this.defaultBaseUrl;
    try {
      // eslint-disable-next-line no-new
      new URL(base);
    } catch {
      return { ok: false, message: `invalid baseUrl: ${base}` };
    }
    if (!this.injectedKey && !hasApiKey(config)) {
      return { ok: false, message: `BYOK key env ${config.apiKeyEnv ?? '(unset)'} not present locally` };
    }
    return { ok: true, capabilities: this.capabilities() };
  }

  capabilities(): ModelCapabilities {
    return { toolUse: true, functionCalling: true, streaming: true, jsonMode: true, vision: true };
  }

  protected resolveKey(config: ProviderConfig): string {
    return this.injectedKey ?? resolveApiKey(config);
  }

  private async endpoint(): Promise<{ url: string; headers: Record<string, string>; key: string; fetchFn: typeof fetch }> {
    const config = this.requireConfig();
    // Hosted: use the directly-injected key; Local BYOK: resolve from the env var by name.
    const key = this.resolveKey(config); // throws when absent
    const transport = await this.resolveRequestTransport(config.baseUrl ?? this.defaultBaseUrl);
    const base = transport.baseUrl.replace(/\/$/, '');
    return {
      url: `${base}/chat/completions`,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      key,
      fetchFn: transport.fetchFn,
    };
  }

  private body(request: AgentCompletionRequest, stream: boolean): string {
    const config = this.requireConfig();
    const messages = request.messages.map((m) => {
      const msg: any = { role: m.role, content: m.content };
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        msg.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments),
          },
        }));
      }
      if (m.role === 'tool') {
        msg.tool_call_id = m.tool_call_id;
        msg.name = m.name;
      }
      return msg;
    });

    return JSON.stringify({
      model: config.model,
      messages,
      ...(request.tools ? { tools: request.tools } : {}),
      ...(request.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      ...(request.maxOutputTokens ? { max_completion_tokens: request.maxOutputTokens } : {}),
      stream,
    });
  }

  async complete(request: AgentCompletionRequest): Promise<AgentCompletionResult> {
    const { url, headers, key, fetchFn } = await this.endpoint();
    let res: Response;
    try {
      res = await fetchFn(url, { method: 'POST', headers, body: this.body(request, false), signal: request.signal, redirect: 'error' });
    } catch (err) {
      throw new Error(this.errorText(err instanceof Error ? err.message : String(err), key));
    }
    if (!res.ok) throw new Error(this.errorText(`${res.status} ${await safeText(res)}`, key));
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string; tool_calls?: any[] } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = data.choices?.[0]?.message;
    const content = choice?.content ?? '';
    const toolCalls = choice?.tool_calls?.map((tc) => {
      let args = {};
      try {
        args = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments;
      } catch {}
      return {
        id: tc.id,
        name: tc.function.name,
        arguments: args,
      };
    });
    return {
      content,
      usage: { inputTokens: data.usage?.prompt_tokens, outputTokens: data.usage?.completion_tokens },
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  async *stream(request: AgentCompletionRequest): AsyncIterable<AgentCompletionEvent> {
    const signal = request.signal;
    if (signal?.aborted) {
      yield { type: 'error', content: `${this.id}: aborted` };
      return;
    }
    let endpoint: { url: string; headers: Record<string, string>; key: string; fetchFn: typeof fetch };
    try {
      endpoint = await this.endpoint();
    } catch (err) {
      yield { type: 'error', content: this.errorText(err instanceof Error ? err.message : String(err)) };
      return;
    }
    const { url, headers, key, fetchFn } = endpoint;
    let res: Response;
    try {
      res = await fetchFn(url, { method: 'POST', headers, body: this.body(request, true), ...(signal ? { signal } : {}), redirect: 'error' });
    } catch (err) {
      yield { type: 'error', content: signal?.aborted ? `${this.id}: aborted` : this.errorText(err instanceof Error ? err.message : String(err), key) };
      return;
    }
    if (!res.ok) {
      yield { type: 'error', content: this.errorText(`${res.status} ${await safeText(res)}`, key) };
      return;
    }
    // Streamed tool calls arrive as `delta.tool_calls[]` fragments keyed by `index`: the first
    // fragment carries `id` + `function.name`, later ones append to `function.arguments`.
    const pending = new Map<number, PendingToolCall>();
    try {
      for await (const payload of readSseData(res.body, signal)) {
        if (signal?.aborted) break;
        if (payload === '[DONE]') break;
        let evt: {
          choices?: Array<{
            delta?: {
              content?: string;
              tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
            };
          }>;
        };
        try {
          evt = JSON.parse(payload);
        } catch {
          continue;
        }
        const d = evt.choices?.[0]?.delta;
        const delta = d?.content;
        if (delta) yield { type: 'text', content: delta };
        if (Array.isArray(d?.tool_calls)) {
          for (const frag of d!.tool_calls!) {
            const index = typeof frag?.index === 'number' && Number.isInteger(frag.index) ? frag.index : pending.size;
            const entry = pending.get(index) ?? { id: '', name: '', args: '' };
            if (typeof frag?.id === 'string' && frag.id) entry.id = frag.id;
            if (typeof frag?.function?.name === 'string' && frag.function.name) entry.name += frag.function.name;
            if (typeof frag?.function?.arguments === 'string') entry.args += frag.function.arguments;
            pending.set(index, entry);
          }
        }
      }
    } catch (err) {
      yield { type: 'error', content: signal?.aborted ? `${this.id}: aborted` : this.errorText(err instanceof Error ? err.message : String(err), key) };
      return;
    }
    if (signal?.aborted) {
      yield { type: 'error', content: `${this.id}: aborted` };
      return;
    }
    for (const index of [...pending.keys()].sort((a, b) => a - b)) {
      const tc = pending.get(index)!;
      if (!tc.name) continue;
      yield { type: 'tool_call', toolCall: toToolCall(tc, index) };
    }
    yield { type: 'done' };
  }

  protected requireConfig(): ProviderConfig {
    if (!this.config) throw new Error(`${this.id}: configure() not called`);
    return this.config;
  }
}

function toToolCall(tc: PendingToolCall, index: number): ToolCall {
  let args: unknown = {};
  if (tc.args.trim()) {
    try {
      args = JSON.parse(tc.args);
    } catch {
      args = {};
    }
  }
  return { id: tc.id || `call_${index}`, name: tc.name, arguments: args };
}

async function safeText(res: { text(): Promise<string> }): Promise<string> {
  try {
    return (await res.text()).slice(0, 500);
  } catch {
    return '';
  }
}

export const openAICompatibleProvider = new OpenAICompatibleProvider();
