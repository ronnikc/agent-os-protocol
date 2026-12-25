// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Build per-provider configs from conventional environment variables. This keeps the env-var
 * naming convention in one place (out of the generic registry) so the panel/relay can discover
 * "which providers are configured locally" without hardcoding it. Only env-var *names* and
 * non-secret fields are produced — never a key value (BYOK).
 */

import type { ProviderConfig } from '@agent-os-protocol/protocol-core';

interface ProviderEnvConvention {
  apiKeyEnv: string;
  baseUrlEnv: string;
  modelEnv: string;
  defaultModel: string;
  defaultBaseUrl?: string;
  authScheme?: 'x-api-key' | 'bearer' | 'none';
  allowKeylessLocal?: boolean;
}

const CONVENTIONS: Record<string, ProviderEnvConvention> = {
  'openai-compatible': {
    apiKeyEnv: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_BASE_URL',
    modelEnv: 'OPENAI_MODEL',
    defaultModel: 'gpt-4o-mini',
  },
  'anthropic-compatible': {
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    modelEnv: 'ANTHROPIC_MODEL',
    defaultModel: 'claude-sonnet-4-6',
  },
  'gemini-compatible': {
    apiKeyEnv: 'GEMINI_API_KEY',
    baseUrlEnv: 'GEMINI_BASE_URL',
    modelEnv: 'GEMINI_MODEL',
    defaultModel: 'gemini-2.5-flash',
  },
  'xai-compatible': {
    apiKeyEnv: 'XAI_API_KEY',
    baseUrlEnv: 'XAI_BASE_URL',
    modelEnv: 'XAI_MODEL',
    defaultModel: 'grok-4',
    defaultBaseUrl: 'https://api.x.ai/v1',
  },
  'meta-muse-compatible': {
    apiKeyEnv: 'META_API_KEY',
    baseUrlEnv: 'META_BASE_URL',
    modelEnv: 'META_MODEL',
    defaultModel: 'muse-spark-1.3',
    defaultBaseUrl: 'https://api.meta.ai/v1',
  },
  'unsloth-local': {
    apiKeyEnv: 'UNSLOTH_AUTH_TOKEN',
    baseUrlEnv: 'UNSLOTH_BASE_URL',
    modelEnv: 'UNSLOTH_MODEL',
    defaultModel: 'unsloth/local-model',
    defaultBaseUrl: 'http://127.0.0.1:8888',
    authScheme: 'bearer',
    allowKeylessLocal: true,
  },
  'ollama-local': {
    apiKeyEnv: '',
    baseUrlEnv: 'OLLAMA_BASE_URL',
    modelEnv: 'OLLAMA_MODEL',
    defaultModel: 'qwen2.5-coder:7b',
  },
  'lmstudio-local': {
    apiKeyEnv: '',
    baseUrlEnv: 'LMSTUDIO_BASE_URL',
    modelEnv: 'LMSTUDIO_MODEL',
    defaultModel: 'local-model',
  },
};

/** Resolve default `ProviderConfig`s (keyed by provider id) from the local environment. */
export function loadProviderConfigsFromEnv(env: NodeJS.ProcessEnv = process.env): Record<string, ProviderConfig> {
  const out: Record<string, ProviderConfig> = {};
  for (const [id, c] of Object.entries(CONVENTIONS)) {
    const baseUrl = env[c.baseUrlEnv] || c.defaultBaseUrl;
    const isAnthropicBearer =
      id === 'anthropic-compatible' && !env[c.apiKeyEnv] && Boolean(env.ANTHROPIC_AUTH_TOKEN);
    const effectiveApiKeyEnv = isAnthropicBearer
      ? 'ANTHROPIC_AUTH_TOKEN'
      : id === 'unsloth-local' && !env.UNSLOTH_AUTH_TOKEN && env.ANTHROPIC_AUTH_TOKEN
        ? 'ANTHROPIC_AUTH_TOKEN'
        : id === 'meta-muse-compatible' && !env.META_API_KEY && env.MODEL_API_KEY
          ? 'MODEL_API_KEY'
          : c.apiKeyEnv;
    const effectiveAuthScheme = isAnthropicBearer ? 'bearer' : c.authScheme;
    out[id] = {
      id,
      ...(effectiveApiKeyEnv ? { apiKeyEnv: effectiveApiKeyEnv } : {}),
      model: env[c.modelEnv] || (id === 'unsloth-local' && env.ANTHROPIC_MODEL ? env.ANTHROPIC_MODEL : c.defaultModel),
      ...(baseUrl ? { baseUrl } : {}),
      ...(effectiveAuthScheme ? { authScheme: effectiveAuthScheme } : {}),
      ...(c.allowKeylessLocal ? { allowKeylessLocal: c.allowKeylessLocal } : {}),
    };
  }
  return out;
}

/** The default provider id, from `AGENT_OS_PROVIDER` (falls back to openai-compatible). */
export function defaultProviderId(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_OS_PROVIDER || 'openai-compatible';
}
