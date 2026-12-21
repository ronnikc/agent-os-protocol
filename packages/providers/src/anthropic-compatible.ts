// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Anthropic-compatible model provider — fuels an agent via the Messages API
 * (`POST {baseUrl}/v1/messages`). Works with the Anthropic API and any compatible gateway by
 * pointing `baseUrl` at it. BYOK: the key is resolved from the local env at call time and never
 * stored in the config. System turns are hoisted to the top-level `system` field per the API.
 */

import type {
  ModelProviderAdapter,
  ProviderAuthScheme,
  ProviderConfig,
  ProviderId,
  CompletionMessage,
  AgentCompletionRequest,
  AgentCompletionResult,
  AgentCompletionEvent,
  ProviderValidationResult,
  ModelCapabilities,
} from '@agent-os-protocol/protocol-core';
import { resolveApiKey, hasApiKey } from './byok.js';
import { isSafeLocalBaseUrl } from './local-offline.js';
import { readSseData } from './sse.js';

const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;

export interface AnthropicCompatibleOptions {
  /** Override provider id (e.g. 'unsloth-local'). Defaults to 'anthropic-compatible'. */
  id?: ProviderId;
  /** Override human-readable label. */
  label?: string;
  /** Override default base URL (e.g. 'http://127.0.0.1:8888' for Unsloth Desktop). */
  defaultBaseUrl?: string;
  /** Default auth header convention ('x-api-key' or 'bearer' or 'none'). */
  authScheme?: ProviderAuthScheme;
  /** Restrict baseUrl to loopback-safe hosts only (used by local presets like Unsloth Desktop). */
  requireLocalLoopback?: boolean;
  /** Allow keyless requests when targeting a loopback-safe baseUrl. */
  allowKeylessLocal?: boolean;
  /** Injected fetch for verification; defaults to the global fetch. */
  fetchFn?: typeof fetch;
  /** `anthropic-version` header (defaults to a known-stable value). */
  anthropicVersion?: string;
  /** Default max output tokens when the request does not constrain it. */
  maxTokens?: number;
  /**
   * Directly-injected API key for HOSTED (server-side) execution, where the key comes from
   * wallet-scoped custody in-process — not from a local env var. When set, it overrides the BYOK
   * env lookup. Local Mode leaves this unset and keeps keys env-local (charter §13). The value
   * must stay in-process: never logged or serialized.
   */
  apiKey?: string;
  /** Optional env map override for deterministic testing. */
  env?: NodeJS.ProcessEnv;
}

export class AnthropicCompatibleProvider implements ModelProviderAdapter {
  readonly id: ProviderId;
  readonly label: string;

  private config?: ProviderConfig;
  private readonly defaultBaseUrl: string;
  private readonly defaultAuthScheme?: ProviderAuthScheme;
  private readonly requireLocalLoopback: boolean;
  private readonly allowKeylessLocal: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly version: string;
  private readonly maxTokens: number;
  private readonly injectedKey?: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: AnthropicCompatibleOptions = {}) {
    this.id = options.id ?? 'anthropic-compatible';
    this.label = options.label ?? 'Anthropic-compatible API';
    this.defaultBaseUrl = options.defaultBaseUrl ?? DEFAULT_BASE_URL;
    this.defaultAuthScheme = options.authScheme;
    this.requireLocalLoopback = options.requireLocalLoopback ?? false;
    this.allowKeylessLocal = options.allowKeylessLocal ?? false;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.version = options.anthropicVersion ?? DEFAULT_VERSION;
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.injectedKey = options.apiKey;
    this.env = options.env ?? process.env;
  }

  async configure(config: ProviderConfig): Promise<void> {
    this.config = config;
  }

  private resolveAuthMaterial(config: ProviderConfig, base: string): { scheme: ProviderAuthScheme; token?: string } {
    const requestedScheme = config.authScheme ?? this.defaultAuthScheme;
    const localSafe = isSafeLocalBaseUrl(base).ok;

    if (this.injectedKey) {
      return {
        scheme: requestedScheme === 'bearer' ? 'bearer' : 'x-api-key',
        token: this.injectedKey,
      };
    }

    // 1. Explicit env var configured on ProviderConfig
    if (config.apiKeyEnv && this.env[config.apiKeyEnv]) {
      const inferBearer =
        requestedScheme === 'bearer' || config.apiKeyEnv.toUpperCase().endsWith('_AUTH_TOKEN');
      return {
        scheme: inferBearer ? 'bearer' : 'x-api-key',
        token: this.env[config.apiKeyEnv],
      };
    }

    // 2. Standard Anthropic/Unsloth fallback: ANTHROPIC_AUTH_TOKEN (Authorization: Bearer)
    if (
      (!config.apiKeyEnv ||
        config.apiKeyEnv === 'ANTHROPIC_API_KEY' ||
        config.apiKeyEnv === 'UNSLOTH_AUTH_TOKEN') &&
      this.env.ANTHROPIC_AUTH_TOKEN
    ) {
      return {
        scheme: 'bearer',
        token: this.env.ANTHROPIC_AUTH_TOKEN,
      };
    }

    // 3. Keyless loopback-only local gateway (e.g. local Unsloth/llama.cpp without token enabled)
    if ((this.allowKeylessLocal || config.allowKeylessLocal || requestedScheme === 'none') && localSafe) {
      return { scheme: 'none' };
    }

    // Throws MissingApiKeyError with helpful BYOK diagnostic
    const key = resolveApiKey(config, this.env);
    return {
      scheme: requestedScheme === 'bearer' ? 'bearer' : 'x-api-key',
      token: key,
    };
  }

  async validateConfig(config: ProviderConfig): Promise<ProviderValidationResult> {
    if (!config.model) return { ok: false, message: 'no model configured' };
    const base = config.baseUrl ?? this.defaultBaseUrl;
    try {
      // eslint-disable-next-line no-new
      new URL(base);
    } catch {
      return { ok: false, message: `invalid baseUrl: ${base}` };
    }
    if (this.requireLocalLoopback) {
      const safe = isSafeLocalBaseUrl(base);
      if (!safe.ok) return { ok: false, message: safe.reason };
    }
    const localSafe = isSafeLocalBaseUrl(base).ok;
    const canBeKeyless = (this.allowKeylessLocal || config.allowKeylessLocal || config.authScheme === 'none') && localSafe;
    const hasToken =
      Boolean(this.injectedKey) ||
      hasApiKey(config, this.env) ||
      Boolean(
        (!config.apiKeyEnv ||
          config.apiKeyEnv === 'ANTHROPIC_API_KEY' ||
          config.apiKeyEnv === 'UNSLOTH_AUTH_TOKEN') &&
          this.env.ANTHROPIC_AUTH_TOKEN,
      );
    if (!hasToken && !canBeKeyless) {
      return {
        ok: false,
        message: `BYOK key env ${config.apiKeyEnv ?? 'ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN'} not present locally`,
      };
    }
    return { ok: true, capabilities: this.capabilities() };
  }

  capabilities(): ModelCapabilities {
    return { toolUse: true, functionCalling: true, streaming: true, jsonMode: false, vision: true };
  }

  private endpoint(): { url: string; headers: Record<string, string> } {
    const config = this.requireConfig();
    const base = (config.baseUrl ?? this.defaultBaseUrl).replace(/\/$/, '').replace(/\/v1\/messages$/, '').replace(/\/v1$/, '');
    if (this.requireLocalLoopback) {
      const safe = isSafeLocalBaseUrl(base);
      if (!safe.ok) throw new Error(`${this.id}: ${safe.reason}`);
    }
    const auth = this.resolveAuthMaterial(config, base);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': this.version,
    };
    if (auth.scheme === 'bearer' && auth.token) {
      headers.authorization = `Bearer ${auth.token}`;
    } else if (auth.scheme === 'x-api-key' && auth.token) {
      headers['x-api-key'] = auth.token;
    }
    return {
      url: `${base}/v1/messages`,
      headers,
    };
  }

  /** Split system turns (hoisted to `system`) from the user/assistant/tool turn list, grouping tool results. */
  private splitMessages(messages: CompletionMessage[]): { system?: string; turns: any[] } {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const turns: any[] = [];
    for (const msg of messages) {
      if (msg.role === 'system') continue;
      if (msg.role === 'user') {
        turns.push({ role: 'user', content: msg.content });
      } else if (msg.role === 'assistant') {
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          const content: any[] = [];
          if (msg.content) {
            content.push({ type: 'text', text: msg.content });
          }
          for (const tc of msg.tool_calls) {
            content.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: tc.arguments,
            });
          }
          turns.push({ role: 'assistant', content });
        } else {
          turns.push({ role: 'assistant', content: msg.content });
        }
      } else if (msg.role === 'tool') {
        const last = turns[turns.length - 1];
        const block = {
          type: 'tool_result',
          tool_use_id: msg.tool_call_id,
          content: msg.content,
        };
        if (last && last.role === 'user' && Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
          last.content.push(block);
        } else {
          turns.push({ role: 'user', content: [block] });
        }
      }
    }
    return { ...(system ? { system } : {}), turns };
  }

  private body(request: AgentCompletionRequest, stream: boolean): string {
    const config = this.requireConfig();
    const { system, turns } = this.splitMessages(request.messages);
    return JSON.stringify({
      model: config.model,
      max_tokens: request.maxOutputTokens ?? this.maxTokens,
      ...(system ? { system } : {}),
      messages: turns,
      ...(request.tools ? { tools: request.tools } : {}),
      stream,
    });
  }

  async complete(request: AgentCompletionRequest): Promise<AgentCompletionResult> {
    const { url, headers } = this.endpoint();
    const res = await this.fetchFn(url, { method: 'POST', headers, body: this.body(request, false), signal: request.signal, redirect: 'error' });
    if (!res.ok) throw new Error(`anthropic-compatible: ${res.status} ${await safeText(res)}`);
    const data = (await res.json()) as {
      content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: any }>;
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number };
    };
    const content = (data.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
    const toolCalls = (data.content ?? [])
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({
        id: b.id!,
        name: b.name!,
        arguments: b.input || {},
      }));
    return {
      content,
      usage: {
        inputTokens: data.usage?.input_tokens,
        outputTokens: data.usage?.output_tokens,
        ...(typeof data.usage?.cache_read_input_tokens === 'number'
          ? { cachedInputTokens: data.usage.cache_read_input_tokens }
          : {}),
      },
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  async *stream(request: AgentCompletionRequest): AsyncIterable<AgentCompletionEvent> {
    const { url, headers } = this.endpoint();
    const res = await this.fetchFn(url, { method: 'POST', headers, body: this.body(request, true), redirect: 'error' });
    if (!res.ok) {
      yield { type: 'error', content: `anthropic-compatible: ${res.status} ${await safeText(res)}` };
      return;
    }
    for await (const payload of readSseData(res.body)) {
      let evt: { type?: string; delta?: { type?: string; text?: string } };
      try {
        evt = JSON.parse(payload);
      } catch {
        continue;
      }
      if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta' && evt.delta.text) {
        yield { type: 'text', content: evt.delta.text };
      } else if (evt.type === 'message_stop') {
        break;
      }
    }
    yield { type: 'done' };
  }

  private requireConfig(): ProviderConfig {
    if (!this.config) throw new Error('anthropic-compatible: configure() not called');
    return this.config;
  }
}

async function safeText(res: { text(): Promise<string> }): Promise<string> {
  try {
    return (await res.text()).slice(0, 500);
  } catch {
    return '';
  }
}

export const DEFAULT_UNSLOTH_BASE_URL = 'http://127.0.0.1:8888';

export const anthropicCompatibleProvider = new AnthropicCompatibleProvider();

/**
 * Unsloth Desktop / Studio local Anthropic-compatible provider (`POST http://127.0.0.1:8888/v1/messages`).
 * Uses `Authorization: Bearer` (`UNSLOTH_AUTH_TOKEN` / `ANTHROPIC_AUTH_TOKEN`) when set, or keyless
 * loopback when Unsloth runs without auth, while strictly enforcing loopback-only SSRF protection.
 */
export const unslothLocalProvider = new AnthropicCompatibleProvider({
  id: 'unsloth-local',
  label: 'Unsloth Desktop (Local Anthropic)',
  defaultBaseUrl: DEFAULT_UNSLOTH_BASE_URL,
  authScheme: 'bearer',
  requireLocalLoopback: true,
  allowKeylessLocal: true,
});
