// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Mode API Runtime Adapter (`id: 'api'`).
 *
 * Enables Agent OS Local Mode & Desktop App to run full agent teams directly against
 * a local LLM (Unsloth Desktop `:8888`, Ollama `:11434`, LM Studio `:1234`) or a BYOK
 * cloud API (Anthropic, OpenAI, Gemini, xAI) with ZERO external vendor CLI required.
 */

import type {
  AgentProcessHandle,
  AgentRuntimeAdapter,
  ExecutionGovernancePipeline,
  ProviderConfig,
  RuntimeDetectionResult,
  RuntimeEvent,
  RuntimeMessage,
  StartAgentConfig,
} from '@agent-os-protocol/protocol-core';
import { isMetaMuseProviderId, isXaiProviderId } from '@agent-os-protocol/protocol-core';
import {
  discoverLocalModels,
  loadProviderConfigsFromEnv,
} from '@agent-os/providers';
import { ApiRuntimeAdapter, type ApiRuntimeConfig } from './api-runtime.js';
import { LocalWorkspaceToolExecutor, type McpToolBridgeProvider } from './local-tools.js';
import { parseHarnessProfile, type HarnessProfile } from './harness-profiles.js';

export interface LocalApiRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  /** Disable automatic LocalWorkspaceToolExecutor attachment (default false = local tools enabled). */
  disableLocalTools?: boolean;
  /** Optional MCP tool bridge attached to every started local API session. */
  mcpBridge?: McpToolBridgeProvider;
  /** Adaptive harness profile override (`structured` | `minimal-shell` | `auto`). Defaults to AGENT_OS_HARNESS_PROFILE or `auto`. */
  harnessProfile?: HarnessProfile;
  /** Max tool turns per user prompt (default 25). */
  maxToolTurns?: number;
  /** Optional FinOps spend cap in USD for cloud providers. */
  spendCapUsd?: number;
  /** Optional factory to inject workspace/MCP/harness options per started session (wired in Sprint 11.1+). */
  sessionConfigFactory?: (
    startConfig: StartAgentConfig,
    resolved: ResolvedLocalApiProvider,
  ) => Partial<ApiRuntimeConfig>;
  /** Allow probing localhost daemons (Unsloth/Ollama/LM Studio) during detect() when no env var is set. */
  probeLocalDaemons?: boolean;
  /** Optional unified ExecutionGovernancePipeline wired into attached LocalWorkspaceToolExecutor instances. */
  governancePipeline?: ExecutionGovernancePipeline;
  /** When true, strictly refuses falling back to any metered cloud API even when cloud env keys exist. */
  localOnly?: boolean;
  /** When true and `governancePipeline` is set, mutating workspace tools require verified DecisionReceipts. */
  mutatingToolsRequireApproval?: boolean;
}

export interface ResolvedLocalApiProvider {
  provider: ProviderConfig;
  apiKey: string;
  source: 'env' | 'discovered';
}

const LOCAL_PROVIDER_PRIORITY = [
  'unsloth-local',
  'anthropic-compatible',
  'openai-compatible',
  'gemini-compatible',
  'xai-compatible',
  'meta-muse-compatible',
  'ollama-local',
  'lmstudio-local',
] as const;

const LOCAL_ONLY_PROVIDER_IDS = new Set(['unsloth-local', 'ollama-local', 'lmstudio-local']);

export function resolveLocalApiProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: { localOnly?: boolean } = {},
): ResolvedLocalApiProvider | undefined {
  const configs = loadProviderConfigsFromEnv(env);
  const rawExplicit = env.AGENT_OS_PROVIDER?.trim();
  const explicitProvider = rawExplicit
    ? isMetaMuseProviderId(rawExplicit)
      ? 'meta-muse-compatible'
      : isXaiProviderId(rawExplicit)
        ? 'xai-compatible'
        : rawExplicit
    : undefined;

  const tryBuild = (id: string): ResolvedLocalApiProvider | undefined => {
    if (options.localOnly && !LOCAL_ONLY_PROVIDER_IDS.has(id)) return undefined;
    const cfg = configs[id];
    if (!cfg) return undefined;
    if (id === 'unsloth-local') {
      const hasExplicitUnsloth =
        explicitProvider === 'unsloth-local' ||
        Boolean(env.UNSLOTH_BASE_URL || env.UNSLOTH_AUTH_TOKEN || env.UNSLOTH_MODEL);
      if (!hasExplicitUnsloth) return undefined;
      const key = env.UNSLOTH_AUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN || '';
      return { provider: cfg, apiKey: key, source: 'env' };
    }
    if (id === 'ollama-local') {
      if (explicitProvider !== 'ollama-local' && !env.OLLAMA_BASE_URL && !env.OLLAMA_MODEL) return undefined;
      return { provider: cfg, apiKey: '', source: 'env' };
    }
    if (id === 'lmstudio-local') {
      if (explicitProvider !== 'lmstudio-local' && !env.LMSTUDIO_BASE_URL && !env.LMSTUDIO_MODEL) return undefined;
      return { provider: cfg, apiKey: '', source: 'env' };
    }
    if (id === 'anthropic-compatible') {
      const key = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || '';
      if (!key) return undefined;
      return {
        provider: {
          ...cfg,
          authScheme: !env.ANTHROPIC_API_KEY && env.ANTHROPIC_AUTH_TOKEN ? 'bearer' : cfg.authScheme,
        },
        apiKey: key,
        source: 'env',
      };
    }
    if (id === 'openai-compatible') {
      const key = env.OPENAI_API_KEY || '';
      if (!key) return undefined;
      return { provider: cfg, apiKey: key, source: 'env' };
    }
    if (id === 'gemini-compatible') {
      const key = env.GEMINI_API_KEY || '';
      if (!key) return undefined;
      return { provider: cfg, apiKey: key, source: 'env' };
    }
    if (id === 'xai-compatible') {
      // XAI_API_KEY (+ optional XAI_BASE_URL / XAI_MODEL). The base URL is guarded by the
      // provider itself: only https://api.x.ai unless XAI_ALLOW_CUSTOM_BASE_URL=1 (https, public).
      const key = env.XAI_API_KEY || '';
      if (!key) return undefined;
      return { provider: cfg, apiKey: key, source: 'env' };
    }
    if (id === 'meta-muse-compatible') {
      // META_API_KEY (or MODEL_API_KEY compatibility fallback) behind fail-closed https://api.meta.ai guard.
      const key = env.META_API_KEY || env.MODEL_API_KEY || '';
      if (!key) return undefined;
      return { provider: cfg, apiKey: key, source: 'env' };
    }
    return undefined;
  };

  if (explicitProvider) {
    const picked = tryBuild(explicitProvider);
    if (picked) return picked;
  }

  for (const id of LOCAL_PROVIDER_PRIORITY) {
    const picked = tryBuild(id);
    if (picked) return picked;
  }

  return undefined;
}

export class LocalApiRuntimeAdapter implements AgentRuntimeAdapter {
  readonly id = 'api' as const;
  readonly label = 'Local / Cloud API Runtime';
  readonly supportsInteractiveMode = true;
  readonly supportsHeadlessMode = true;
  readonly supportsJsonOutput = true;
  readonly supportsSessionResume = true;
  readonly supportsMcp = true;

  private readonly sessions = new Map<string, { inner: ApiRuntimeAdapter; innerHandle: AgentProcessHandle }>();

  constructor(private readonly opts: LocalApiRuntimeOptions = {}) {}

  private getEnv(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  async resolveActiveProvider(modelOverride?: string): Promise<ResolvedLocalApiProvider | undefined> {
    const env = this.getEnv();
    const fromEnv = resolveLocalApiProviderFromEnv(env, { localOnly: this.opts.localOnly });
    if (fromEnv) {
      return modelOverride
        ? { ...fromEnv, provider: { ...fromEnv.provider, model: modelOverride } }
        : fromEnv;
    }

    if (this.opts.probeLocalDaemons === false) return undefined;
    const discovered = await discoverLocalModels({
      fetchFn: this.opts.fetchFn,
      timeoutMs: 800,
    }).catch(() => null);
    if (!discovered) return undefined;

    if (discovered.unsloth.reachable) {
      return {
        provider: {
          id: 'unsloth-local',
          baseUrl: discovered.unsloth.baseUrl,
          model: modelOverride || discovered.unsloth.models[0] || 'unsloth/local-model',
          authScheme: 'bearer',
          allowKeylessLocal: true,
        },
        apiKey: env.UNSLOTH_AUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN || '',
        source: 'discovered',
      };
    }
    if (discovered.ollama.reachable && discovered.ollama.models.length > 0) {
      return {
        provider: {
          id: 'ollama-local',
          baseUrl: discovered.ollama.baseUrl,
          model: modelOverride || discovered.ollama.models[0],
          allowKeylessLocal: true,
        },
        apiKey: '',
        source: 'discovered',
      };
    }
    if (discovered.lmstudio.reachable && discovered.lmstudio.models.length > 0) {
      return {
        provider: {
          id: 'lmstudio-local',
          baseUrl: discovered.lmstudio.baseUrl,
          model: modelOverride || discovered.lmstudio.models[0],
          allowKeylessLocal: true,
        },
        apiKey: '',
        source: 'discovered',
      };
    }
    return undefined;
  }

  async detect(): Promise<RuntimeDetectionResult> {
    const resolved = await this.resolveActiveProvider();
    if (!resolved) {
      return {
        installed: false,
        message:
          'No local LLM (Unsloth :8888, Ollama :11434, LM Studio :1234) or cloud API key configured. Run `agent-os setup` or set UNSLOTH_BASE_URL / ANTHROPIC_API_KEY / OPENAI_API_KEY.',
      };
    }
    return {
      installed: true,
      version: `${resolved.provider.id} · ${resolved.provider.model} (${resolved.source})`,
    };
  }

  async startAgent(config: StartAgentConfig): Promise<AgentProcessHandle> {
    const resolved = await this.resolveActiveProvider(config.model);
    if (!resolved) {
      if (this.opts.localOnly) {
        throw new Error(
          'LOCAL_ONLY_CLOUD_FALLBACK_REFUSED: local-only mode is active and no local LLM daemon (Unsloth/Ollama/LM Studio) is reachable; refusing silent cloud API fallback.',
        );
      }
      throw new Error(
        'Local API runtime cannot start: no local LLM server detected and no API provider env var configured.',
      );
    }
    const env = this.getEnv();
    const extraCfg = this.opts.sessionConfigFactory?.(config, resolved) ?? {};
    const localTools =
      extraCfg.localTools ??
      (this.opts.disableLocalTools
        ? undefined
        : new LocalWorkspaceToolExecutor({
            workspaceDir: config.cwd || process.cwd(),
            preferredShell: env.AGENT_OS_SHELL,
            mcpBridge: this.opts.mcpBridge,
            governancePipeline: this.opts.governancePipeline,
            mutatingToolsRequireApproval: this.opts.mutatingToolsRequireApproval,
          }));
    const harnessProfile =
      extraCfg.harnessProfile ??
      this.opts.harnessProfile ??
      (localTools ? parseHarnessProfile(env.AGENT_OS_HARNESS_PROFILE) : undefined);
    const inner = new ApiRuntimeAdapter({
      ...extraCfg,
      // When localOnly is active, extraCfg may NEVER swap the primary provider to a cloud provider
      // or disable localOnly!
      ...(this.opts.localOnly
        ? { provider: resolved.provider, apiKey: resolved.apiKey, localOnly: true }
        : {
            provider: extraCfg.provider ?? resolved.provider,
            apiKey: extraCfg.apiKey ?? resolved.apiKey,
          }),
      fetchFn: extraCfg.fetchFn ?? this.opts.fetchFn,
      providerEnv: extraCfg.providerEnv ?? env,
      runtimeMode: extraCfg.runtimeMode ?? 'local',
      ...(harnessProfile ? { harnessProfile } : {}),
      ...(extraCfg.maxToolTurns ?? this.opts.maxToolTurns ? { maxToolTurns: extraCfg.maxToolTurns ?? this.opts.maxToolTurns } : {}),
      ...(extraCfg.spendCapUsd ?? this.opts.spendCapUsd ? { spendCapUsd: extraCfg.spendCapUsd ?? this.opts.spendCapUsd } : {}),
      ...(localTools ? { localTools } : {}),
    });
    const innerHandle = await inner.startAgent(config);
    this.sessions.set(innerHandle.id, { inner, innerHandle });
    return innerHandle;
  }

  async stopAgent(handle: AgentProcessHandle): Promise<void> {
    const entry = this.sessions.get(handle.id);
    if (!entry) return;
    this.sessions.delete(handle.id);
    await entry.inner.stopAgent(entry.innerHandle);
  }

  async sendInput(handle: AgentProcessHandle, message: RuntimeMessage): Promise<void> {
    const entry = this.sessions.get(handle.id);
    if (!entry) throw new Error(`unknown local API session: ${handle.id}`);
    await entry.inner.sendInput(entry.innerHandle, message);
  }

  async *readOutput(handle: AgentProcessHandle): AsyncIterable<RuntimeEvent> {
    const entry = this.sessions.get(handle.id);
    if (!entry) {
      yield { type: 'error', content: `unknown local API session: ${handle.id}` };
      return;
    }
    yield* entry.inner.readOutput(entry.innerHandle);
  }
}

export function createLocalApiRuntimeAdapter(opts?: LocalApiRuntimeOptions): LocalApiRuntimeAdapter {
  return new LocalApiRuntimeAdapter(opts);
}

export const localApiRuntimeAdapter = new LocalApiRuntimeAdapter();
