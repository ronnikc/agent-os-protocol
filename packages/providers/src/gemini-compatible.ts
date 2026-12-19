// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Native Google Gemini API model provider — fuels an agent via the Gemini `generateContent` /
 * `streamGenerateContent` REST API (`POST {baseUrl}/models/{model}:generateContent`).
 *
 * Uses the `x-goog-api-key` HTTP header (never query string parameters) so credentials stay out of
 * URLs and access logs. Supports BYOK local env resolution (`GEMINI_API_KEY`) as well as direct
 * in-process key injection for Hosted Mode, plus optional custom `baseUrl` for Vertex AI gateways.
 */

import type {
  ModelProviderAdapter,
  ProviderConfig,
  CompletionMessage,
  AgentCompletionRequest,
  AgentCompletionResult,
  AgentCompletionEvent,
  ProviderValidationResult,
  ModelCapabilities,
  ToolCall,
} from '@agent-os-protocol/protocol-core';
import { randomUUID } from 'node:crypto';
import { resolveApiKey, hasApiKey } from './byok.js';
import { readSseData } from './sse.js';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export interface GeminiCompatibleOptions {
  /** Injected fetch for verification; defaults to global fetch. */
  fetchFn?: typeof fetch;
  /** Default max output tokens when the request does not specify one. */
  maxTokens?: number;
  /**
   * Directly-injected API key for HOSTED (server-side) execution, where the key comes from
   * wallet-scoped custody in-process. Local Mode leaves this unset (keys stay env-local).
   * Must stay in-process: never logged or serialized.
   */
  apiKey?: string;
}

/** Normalize OpenAI, Anthropic, or native Gemini tool definitions into Gemini `tools` format. */
function normalizeGeminiTools(tools: unknown[] | undefined): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  // Already in native Gemini `{ functionDeclarations: [...] }` format
  if (tools.some((t: any) => t && typeof t === 'object' && Array.isArray(t.functionDeclarations))) {
    return tools;
  }
  const declarations: any[] = [];
  for (const t of tools as any[]) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'function' && t.function?.name) {
      declarations.push({
        name: t.function.name,
        description: t.function.description ?? '',
        ...(t.function.parameters ? { parameters: t.function.parameters } : {}),
      });
    } else if (t.name) {
      declarations.push({
        name: t.name,
        description: t.description ?? '',
        ...(t.input_schema ? { parameters: t.input_schema } : (t.parameters ? { parameters: t.parameters } : {})),
      });
    }
  }
  return declarations.length > 0 ? [{ functionDeclarations: declarations }] : undefined;
}

export class GeminiCompatibleProvider implements ModelProviderAdapter {
  readonly id = 'gemini-compatible';
  readonly label = 'Google Gemini API';

  private config?: ProviderConfig;
  private readonly fetchFn: typeof fetch;
  private readonly maxTokens?: number;
  private readonly injectedKey?: string;

  constructor(options: GeminiCompatibleOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.maxTokens = options.maxTokens;
    this.injectedKey = options.apiKey;
  }

  async configure(config: ProviderConfig): Promise<void> {
    this.config = config;
  }

  async validateConfig(config: ProviderConfig): Promise<ProviderValidationResult> {
    if (!config.model) return { ok: false, message: 'no model configured' };
    const base = config.baseUrl ?? DEFAULT_BASE_URL;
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
    return { toolUse: true, functionCalling: true, streaming: true, jsonMode: true, vision: true, contextLength: 1_048_576 };
  }

  private endpoint(stream: boolean): { url: string; headers: Record<string, string> } {
    const config = this.requireConfig();
    const key = this.injectedKey ?? resolveApiKey(config);
    const base = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    const model = config.model.replace(/^models\//, '');
    const method = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    return {
      url: `${base}/models/${encodeURIComponent(model)}:${method}`,
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': key,
      },
    };
  }

  private buildContents(messages: CompletionMessage[]): { systemInstruction?: { parts: Array<{ text: string }> }; contents: any[] } {
    const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).filter(Boolean).join('\n\n');
    const contents: any[] = [];
    for (const msg of messages) {
      if (msg.role === 'system') continue;
      if (msg.role === 'user') {
        contents.push({ role: 'user', parts: [{ text: msg.content }] });
      } else if (msg.role === 'assistant') {
        const parts: any[] = [];
        if (msg.content) parts.push({ text: msg.content });
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          for (const tc of msg.tool_calls) {
            parts.push({
              functionCall: {
                name: tc.name,
                args: typeof tc.arguments === 'string' ? safeParseObj(tc.arguments) : (tc.arguments ?? {}),
              },
              ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
            });
          }
        }
        if (parts.length > 0) contents.push({ role: 'model', parts });
      } else if (msg.role === 'tool') {
        const responsePart = {
          functionResponse: {
            name: msg.name || 'tool',
            response: { output: msg.content },
          },
        };
        const last = contents[contents.length - 1];
        if (last && last.role === 'user' && Array.isArray(last.parts) && last.parts[0]?.functionResponse) {
          last.parts.push(responsePart);
        } else {
          contents.push({ role: 'user', parts: [responsePart] });
        }
      }
    }
    return {
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents,
    };
  }

  private body(request: AgentCompletionRequest): string {
    const { systemInstruction, contents } = this.buildContents(request.messages);
    const config = this.requireConfig();
    const generationConfig: Record<string, unknown> = {};
    const maxOutputTokens = request.maxOutputTokens ?? this.maxTokens;
    if (maxOutputTokens) generationConfig.maxOutputTokens = maxOutputTokens;
    if (request.jsonMode) generationConfig.responseMimeType = 'application/json';
    const thinkingLevel = request.thinkingLevel ?? config.thinkingLevel;
    if (thinkingLevel) {
      generationConfig.thinkingConfig = { thinkingLevel };
    }
    const tools = normalizeGeminiTools(request.tools);
    return JSON.stringify({
      ...(systemInstruction ? { systemInstruction } : {}),
      contents,
      ...(tools ? { tools } : {}),
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    });
  }

  async complete(request: AgentCompletionRequest): Promise<AgentCompletionResult> {
    const { url, headers } = this.endpoint(false);
    const res = await this.fetchFn(url, { method: 'POST', headers, body: this.body(request), signal: request.signal, redirect: 'error' });
    if (!res.ok) throw new Error(`gemini-compatible: ${res.status} ${await safeText(res)}`);
    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            thought?: boolean;
            thoughtSignature?: string;
            thought_signature?: string;
            functionCall?: { name?: string; args?: any };
          }>;
        };
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        cachedContentTokenCount?: number;
      };
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const content = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('');
    const toolCalls: ToolCall[] = parts
      .filter((p) => p.functionCall && typeof p.functionCall.name === 'string')
      .map((p) => {
        const sig = p.thoughtSignature ?? p.thought_signature;
        return {
          id: `call_${randomUUID().slice(0, 12)}`,
          name: p.functionCall!.name!,
          arguments: p.functionCall!.args ?? {},
          ...(typeof sig === 'string' && sig.length > 0 ? { thoughtSignature: sig } : {}),
        };
      });
    return {
      content,
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount,
        outputTokens: data.usageMetadata?.candidatesTokenCount,
        ...(typeof data.usageMetadata?.cachedContentTokenCount === 'number'
          ? { cachedInputTokens: data.usageMetadata.cachedContentTokenCount }
          : {}),
      },
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  async *stream(request: AgentCompletionRequest): AsyncIterable<AgentCompletionEvent> {
    const { url, headers } = this.endpoint(true);
    const res = await this.fetchFn(url, { method: 'POST', headers, body: this.body(request), signal: request.signal, redirect: 'error' });
    if (!res.ok) {
      yield { type: 'error', content: `gemini-compatible: ${res.status} ${await safeText(res)}` };
      return;
    }
    for await (const payload of readSseData(res.body)) {
      let chunk: {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              thought?: boolean;
              thoughtSignature?: string;
              thought_signature?: string;
              functionCall?: { name?: string; args?: any };
            }>;
          };
        }>;
      };
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue;
      }
      const parts = chunk.candidates?.[0]?.content?.parts ?? [];
      for (const p of parts) {
        if (typeof p.text === 'string' && p.text && !p.thought) {
          yield { type: 'text', content: p.text };
        }
        if (p.functionCall?.name) {
          const sig = p.thoughtSignature ?? p.thought_signature;
          yield {
            type: 'tool_call',
            toolCall: {
              id: `call_${randomUUID().slice(0, 12)}`,
              name: p.functionCall.name,
              arguments: p.functionCall.args ?? {},
              ...(typeof sig === 'string' && sig.length > 0 ? { thoughtSignature: sig } : {}),
            },
          };
        }
      }
    }
    yield { type: 'done' };
  }

  private requireConfig(): ProviderConfig {
    if (!this.config) throw new Error('gemini-compatible: configure() not called');
    return this.config;
  }
}

function safeParseObj(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
  } catch {
    return { raw };
  }
}

async function safeText(res: { text(): Promise<string> }): Promise<string> {
  try {
    return (await res.text()).slice(0, 500);
  } catch {
    return '';
  }
}

export const geminiCompatibleProvider = new GeminiCompatibleProvider();
