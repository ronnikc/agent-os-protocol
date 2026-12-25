// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Model provider (API fuel) contract — for fueling agents directly via an
 * OpenAI-compatible or Anthropic-compatible API instead of a CLI. Separate from
 * AgentRuntimeAdapter. BYOK; keys stay local. See IMPLEMENTATION-PLAN.md §6 / charter §13.
 */

import { isMetaMuseProviderId, isXaiProviderId } from './provider-endpoint-guard.js';

export type ProviderId =
  | 'openai-compatible'
  | 'anthropic-compatible'
  | 'gemini-compatible'
  | 'xai-compatible'
  | 'meta-muse-compatible'
  | 'unsloth-local'
  | 'ollama-local'
  | 'lmstudio-local'
  | (string & {});

export type ModelTier = 'fast' | 'balanced' | 'deep';
export type ThinkingLevel = 'low' | 'medium' | 'high' | 'xhigh';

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
    fast: 'gemini-4-hydrogen',
    balanced: 'gemini-4-neon',
    deep: 'gemini-4-carbon',
  },
  'xai-compatible': {
    fast: 'grok-3-mini',
    balanced: 'grok-3',
    deep: 'grok-4',
  },
  'meta-muse-compatible': {
    fast: 'muse-ember-1.1',
    balanced: 'muse-spark-1.3',
    deep: 'muse-wonder-1.0',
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
          : isXaiProviderId(providerId)
            ? 'xai-compatible'
            : isMetaMuseProviderId(providerId)
              ? 'meta-muse-compatible'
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
  /** Optional reasoning depth for thinking-capable models (e.g. Gemini 4 Neon/Carbon/Hydrogen). */
  thinkingLevel?: ThinkingLevel;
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
  /** Opaque provider reasoning signature (e.g. Gemini 4 `thoughtSignature`) preserved verbatim across tool-call turns. */
  thoughtSignature?: string;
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
  /** Optional per-request reasoning depth override (e.g. Gemini 4 `thinkingConfig.thinkingLevel`). */
  thinkingLevel?: ThinkingLevel;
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
