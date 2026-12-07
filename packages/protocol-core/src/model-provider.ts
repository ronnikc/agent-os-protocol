// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Model provider (API fuel) contract — for fueling agents directly via an
 * OpenAI-compatible or Anthropic-compatible API instead of a CLI. Separate from
 * AgentRuntimeAdapter. BYOK; keys stay local. See IMPLEMENTATION-PLAN.md §6 / charter §13.
 */

export type ProviderId =
  | 'openai-compatible'
  | 'anthropic-compatible'
  | 'gemini-compatible'
  | 'unsloth-local'
  | 'ollama-local'
  | 'lmstudio-local'
  | (string & {});

export type ModelTier = 'fast' | 'balanced' | 'deep';

const TIER_MODELS: Record<string, Record<ModelTier, string>> = {
  'anthropic-compatible': {
    fast: 'claude-haiku-4-5',
    balanced: 'claude-sonnet-4-6',
    deep: 'claude-opus-4-6',
  },
  'openai-compatible': {
    fast: 'gpt-4o-mini',
    balanced: 'gpt-4o',
    deep: 'o3',
  },
  'gemini-compatible': {
    fast: 'gemini-2.5-flash',
    balanced: 'gemini-2.5-pro',
    deep: 'gemini-2.5-pro',
  },
  'unsloth-local': {
    fast: 'unsloth/local-model',
    balanced: 'unsloth/local-model',
    deep: 'unsloth/local-model',
  },
  'ollama-local': {
    fast: 'qwen2.5-coder:7b',
    balanced: 'qwen2.5-coder:14b',
    deep: 'qwen2.5-coder:32b',
  },
  'lmstudio-local': {
    fast: 'local-model',
    balanced: 'local-model',
    deep: 'local-model',
  },
};

/** Resolve a sensible default model for a capability tier + provider id. */
export function resolveModelForTier(tier: ModelTier, providerId: string): string {
  const key = providerId.includes('unsloth')
    ? 'unsloth-local'
    : providerId.includes('ollama')
      ? 'ollama-local'
      : providerId.includes('lmstudio')
        ? 'lmstudio-local'
        : providerId.includes('gemini') || providerId.includes('google')
          ? 'gemini-compatible'
          : (providerId.includes('openai') || providerId === 'gpt' ? 'openai-compatible' : 'anthropic-compatible');
  return TIER_MODELS[key][tier];
}

export type ProviderAuthScheme = 'x-api-key' | 'bearer' | 'none';

export interface ProviderConfig {
  id: ProviderId;
  /** Base URL of the API (for local models / gateways). */
  baseUrl?: string;
  /** Name of the env var holding the key — the key itself never leaves the local machine. */
  apiKeyEnv?: string;
  /** Authentication header convention ('x-api-key' default for Anthropic, 'bearer' for Unsloth/OpenAI, 'none' for keyless loopback). */
  authScheme?: ProviderAuthScheme;
  /** When true and `baseUrl` is loopback-safe, allows requests without an API key. Never permitted for remote hosts. */
  allowKeylessLocal?: boolean;
  model: string;
}

export interface ModelCapabilities {
  toolUse?: boolean;
  functionCalling?: boolean;
  contextLength?: number;
  streaming?: boolean;
  jsonMode?: boolean;
  vision?: boolean;
  codeExecution?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: any;
}

export interface CompletionMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface AgentCompletionRequest {
  messages: CompletionMessage[];
  tools?: unknown[];
  jsonMode?: boolean;
  stream?: boolean;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export interface AgentCompletionResult {
  content: string;
  usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number };
  toolCalls?: ToolCall[];
}

export interface AgentCompletionEvent {
  type: 'text' | 'tool_call' | 'done' | 'error';
  content?: string;
  toolCall?: ToolCall;
}

export interface ProviderValidationResult {
  ok: boolean;
  message?: string;
  capabilities?: ModelCapabilities;
}

/** The contract every model-provider adapter implements. */
export interface ModelProviderAdapter {
  id: ProviderId;
  label: string;
  configure(config: ProviderConfig): Promise<void>;
  complete(request: AgentCompletionRequest): Promise<AgentCompletionResult>;
  stream(request: AgentCompletionRequest): AsyncIterable<AgentCompletionEvent>;
  validateConfig(config: ProviderConfig): Promise<ProviderValidationResult>;
}
