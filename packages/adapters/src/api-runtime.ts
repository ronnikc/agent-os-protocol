// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * API runtime adapter (`id: 'api'`) — drives an agent turn against a model provider's HTTP API
 * directly (Anthropic- or OpenAI-compatible), with NO local CLI. This is what lets a no-local-setup
 * user run agents server-side from the hosted lobby: the lobby resolves the wallet-scoped provider
 * key from custody and injects it here, and this adapter streams the model's output.
 *
 * It implements the same AgentRuntimeAdapter contract as claude-cli/codex-cli — startAgent →
 * sendInput (queue a turn) → readOutput (stream that turn) — so the relay's existing driver works
 * unchanged. Conversation continuity is kept per session: the system prompt plus prior turns are
 * replayed on each request, and the assistant reply is appended for the next turn.
 *
 * The provider adapters live in @agent-os/providers; this wraps one with the injected key. The key
 * stays in-process (never logged/serialized) — enforced by the provider's `apiKey` injection path.
 */

import type {
  AgentRuntimeAdapter, AgentProcessHandle, StartAgentConfig, RuntimeDetectionResult, RuntimeMessage, RuntimeEvent,
} from '@agent-os-protocol/protocol-core';
import type { ProviderConfig, ModelProviderAdapter, CompletionMessage, AgentCompletionRequest, AgentCompletionResult } from '@agent-os-protocol/protocol-core';
import {
  AnthropicCompatibleProvider,
  DEFAULT_LMSTUDIO_BASE_URL,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_UNSLOTH_BASE_URL,
  GeminiCompatibleProvider,
  LocalOfflineProvider,
  MetaMuseCompatibleProvider,
  OpenAICompatibleProvider,
  XaiCompatibleProvider,
} from '@agent-os/providers';
import { randomUUID } from 'node:crypto';
import type { LocalToolDefinition, LocalWorkspaceToolExecutor } from './local-tools.js';
import {
  buildMinimalShellPrompt,
  resolveHarnessProfile,
  WorkingContextManager,
  type HarnessProfile,
  type ResolvedHarnessProfile,
} from './harness-profiles.js';
import { ResourceMeter } from './resource-meter.js';
import { executeToolBatch } from './harness-tool-scheduler.js';
import { buildCacheStablePrompt, sanitizeToolOutputAttachmentSyntax } from './harness-context-guard.js';
import { TurnLifecycleController } from './harness-turn-controller.js';

export interface LobbyToolsProvider {
  getRoster(): Promise<string>;
  sendMessage(toAgentId: string, content: string): Promise<string>;
}

export interface BossToolsProvider {
  delegateTask(input: {
    agent: string;
    title: string;
    description: string;
    depends_on?: string[];
    priority?: 'critical' | 'high' | 'normal' | 'low';
    output_mode?: 'text' | 'repository';
  }): Promise<string>;
  askAgent(input: { agent: string; message: string }): Promise<string>;
  inspectBoard(): Promise<string>;
  triageRequest(input: { request_id: string; decision: 'approved' | 'rejected' | 'deferred'; note: string }): Promise<string>;
}

export interface ApiRuntimeConfig {
  /** Provider selection + model + optional base URL. `id` picks the wire format. */
  provider: ProviderConfig;
  /** Raw API key, injected in-process from wallet-scoped custody (hosted) — never from disk here. */
  apiKey: string;
  /** Injected fetch for tests; defaults to the provider's global fetch. */
  fetchFn?: typeof fetch;
  /**
   * Env consulted by provider destination guards (e.g. `XAI_ALLOW_CUSTOM_BASE_URL`); defaults to
   * `process.env`. Never used to read keys here — the key is `apiKey`.
   */
  providerEnv?: NodeJS.ProcessEnv;
  /** Max output tokens (Anthropic requires it; forwarded to the provider). */
  maxTokens?: number;
  guardedCompletion?: (request: AgentCompletionRequest, complete: (request: AgentCompletionRequest) => Promise<AgentCompletionResult>) => Promise<AgentCompletionResult>;
  workSignal?: () => AbortSignal | undefined;
  taskContext?: () => string;
  readOnlyTools?: boolean;
  /** Fine-grained tool allowlist (e.g. ['read_file', 'list_files', 'get_roster']). */
  allowedTools?: string[];
  /** Explicit tool denylist (takes precedence over allowedTools). */
  deniedTools?: string[];
  /** Optional relative repository path prefixes this agent may read/write (e.g. ['packages/relay/']). */
  pathScopes?: string[];
  /** Injected repo client for hosted repository tool-use. */
  repoClient?: any;
  workspaceFiles?: boolean;
  /** Cross-platform local workspace tool executor (files, sandboxed shell, git, local MCP). */
  localTools?: LocalWorkspaceToolExecutor;
  /** Adaptive harness profile (`structured` | `minimal-shell` | `auto`). */
  harnessProfile?: HarnessProfile;
  /** Maximum tool-use turns per prompt (default 25, replacing legacy 10-loop cap). */
  maxToolTurns?: number;
  /** Enable per-turn `[meter: ...]` visibility appended to tool turns. */
  enableResourceMeter?: boolean;
  /** Enable `context_manage` tool so the model can inspect and prune verbose historical tool outputs. */
  enableContextManage?: boolean;
  /** Optional FinOps spend cap in USD for cloud providers (hard-stops the loop when reached). */
  spendCapUsd?: number;
  /** Optional explicit model context window size in tokens for the ResourceMeter. */
  contextWindowTokens?: number;
  /** Execution mode hint used by minimal-shell runtime prompt (`local` | `hosted`). */
  runtimeMode?: 'local' | 'hosted';
  /** Injected lobby tools for roster queries, messaging, and task management. */
  lobbyTools?: LobbyToolsProvider;
  /** Structured coordination tools for the Boss Agent (DAG delegation, board inspection, triage). */
  bossTools?: BossToolsProvider;
  /** Optional ordered fallback providers tried automatically on transient 429/5xx/network failures. */
  fallbackProviders?: Array<{ provider: ProviderConfig; apiKey: string }>;
  /**
   * When true, strictly refuses falling back from a `$0` local-offline provider onto any metered
   * cloud provider EVEN IF `allowCrossBillingFailover` or `crossBillingAuthorization` is configured!
   */
  localOnly?: boolean;
  /**
   * Legacy boolean opt-in (insufficient on its own for crossing billing boundaries unless paired
   * with a bounded `crossBillingAuthorization`; never overrides `localOnly: true`).
   */
  allowCrossBillingFailover?: boolean;
  /**
   * Explicit bounded, visible operator authorization required to cross billing boundaries
   * (e.g. `$0` local -> metered cloud). Never overrides `localOnly: true`.
   */
  crossBillingAuthorization?: {
    approvedBy: string;
    reason: string;
    maxFailoverUsd: number;
    allowedTargetProviders: readonly string[];
    expiresAt?: string;
  };
  /** Operator-configured proof exchange. The model supplies neither a URL nor key material. */
  accessAgentIdResource?: () => Promise<string>;
  readCiEvidence?: () => Promise<string>;
  readWorkspaceEvidence?: () => Promise<string>;
  /** Keep static system prefix byte-identical across turns by placing dynamic taskContext in a trailing delta message. */
  cacheStablePrompt?: boolean;
}

interface Session {
  system?: string;
  messages: CompletionMessage[];
  queue: string[];
  aborted: boolean;
  meter: ResourceMeter;
  failoverMeters: Map<string, ResourceMeter>;
  failoverSpendUsd: number;
  turnController: TurnLifecycleController;
}

function combineAbortSignals(a: AbortSignal, b?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  if (!b) return { signal: a, cleanup: () => {} };
  if (a.aborted) return { signal: a, cleanup: () => {} };
  if (b.aborted) return { signal: b, cleanup: () => {} };
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(a.aborted ? a.reason : b.reason);
  a.addEventListener('abort', onAbort, { once: true });
  b.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ctrl.signal,
    cleanup: () => {
      a.removeEventListener('abort', onAbort);
      b.removeEventListener('abort', onAbort);
    },
  };
}

const MIN_FAILOVER_OUTPUT_TOKENS = 16;
const DEFAULT_FAILOVER_MAX_OUTPUT_TOKENS = 1024;

function estimateConservativeInputTokens(
  messages: readonly CompletionMessage[],
  tools?: unknown,
): number {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') chars += m.content.length;
    if (Array.isArray(m.tool_calls)) chars += JSON.stringify(m.tool_calls).length;
  }
  if (tools) {
    try {
      chars += JSON.stringify(tools).length;
    } catch {
      // ignore non-serializable tool hints
    }
  }
  return Math.max(1, Math.ceil(chars / 3.5) + messages.length * 8);
}

function estimateTokenUsageFromChars(
  messages: readonly CompletionMessage[],
  outputText: string,
): { inputTokens: number; outputTokens: number } {
  let inputChars = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') inputChars += m.content.length;
  }
  return {
    inputTokens: Math.max(1, Math.ceil(inputChars / 4)),
    outputTokens: Math.max(1, Math.ceil(outputText.length / 4)),
  };
}

function isZeroCostLocalProviderId(id: string): boolean {
  return id === 'ollama-local' || id === 'lmstudio-local' || id === 'unsloth-local';
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name ?? '';
  const msg = (err as { message?: string }).message ?? '';
  return name === 'AbortError' || /\baborted\b/i.test(msg);
}

/**
 * Enforces runtime/billing boundary rules across ALL execution paths (streaming & tool-loop):
 * - `localOnly: true` ALWAYS stays local (`LOCAL_ONLY_CLOUD_FALLBACK_REFUSED`), even if generic
 *   `allowCrossBillingFailover` or `crossBillingAuthorization` is set!
 * - Crossing from `$0` local -> metered cloud requires a bounded, unexpired `crossBillingAuthorization`
 *   explicitly allowlisting the target provider with `maxFailoverUsd > 0`.
 */
function checkFailoverBoundary(
  cfg: ApiRuntimeConfig,
  fbProviderId: string,
): { allowed: true; visibleNotice?: string } | { allowed: false; code: string; message: string } {
  const primaryIsLocal = isZeroCostLocalProviderId(cfg.provider.id);
  const fbIsLocal = isZeroCostLocalProviderId(fbProviderId);

  if (cfg.localOnly && !fbIsLocal) {
    return {
      allowed: false,
      code: 'LOCAL_ONLY_CLOUD_FALLBACK_REFUSED',
      message: `LOCAL_ONLY_CLOUD_FALLBACK_REFUSED: localOnly policy is active; refusing cloud provider "${fbProviderId}" regardless of failover flags.`,
    };
  }
  if (primaryIsLocal && !fbIsLocal) {
    const auth = cfg.crossBillingAuthorization;
    if (!auth) {
      return {
        allowed: false,
        code: 'SILENT_BILLING_SWITCH_REFUSED',
        message: `SILENT_BILLING_SWITCH_REFUSED: refusing silent failover from $0 local provider "${cfg.provider.id}" to metered cloud provider "${fbProviderId}" without bounded crossBillingAuthorization.`,
      };
    }
    if (!auth.approvedBy?.trim() || !auth.reason?.trim() || !Number.isFinite(auth.maxFailoverUsd) || auth.maxFailoverUsd <= 0) {
      return {
        allowed: false,
        code: 'SILENT_BILLING_SWITCH_REFUSED',
        message: `SILENT_BILLING_SWITCH_REFUSED: crossBillingAuthorization must specify approvedBy, reason, and maxFailoverUsd > 0.`,
      };
    }
    if (auth.expiresAt) {
      const exp = Date.parse(auth.expiresAt);
      if (!Number.isFinite(exp) || exp <= Date.now()) {
        return {
          allowed: false,
          code: 'SILENT_BILLING_SWITCH_REFUSED',
          message: `SILENT_BILLING_SWITCH_REFUSED: crossBillingAuthorization has expired (${auth.expiresAt}).`,
        };
      }
    }
    if (!Array.isArray(auth.allowedTargetProviders) || !auth.allowedTargetProviders.includes(fbProviderId)) {
      return {
        allowed: false,
        code: 'SILENT_BILLING_SWITCH_REFUSED',
        message: `SILENT_BILLING_SWITCH_REFUSED: provider "${fbProviderId}" is not in crossBillingAuthorization.allowedTargetProviders.`,
      };
    }
    return {
      allowed: true,
      visibleNotice: `Authorized cross-billing failover (${cfg.provider.id} -> ${fbProviderId}, cap $${auth.maxFailoverUsd.toFixed(2)}, approvedBy=${auth.approvedBy}, reason="${auth.reason}")`,
    };
  }
  return { allowed: true };
}

/** Build the concrete provider for a config, with the key injected (never read from env). */
function providerFor(provider: ProviderConfig, apiKey: string, cfg: Pick<ApiRuntimeConfig, 'fetchFn' | 'maxTokens' | 'providerEnv'>): ModelProviderAdapter {
  const opts = { fetchFn: cfg.fetchFn, ...(apiKey ? { apiKey } : {}) };
  if (provider.id === 'openai-compatible') return new OpenAICompatibleProvider(opts);
  // xAI / Grok: OpenAI wire (Bearer, /chat/completions, function tools) behind the api.x.ai guard.
  if (provider.id === 'xai-compatible') {
    return new XaiCompatibleProvider({ ...opts, ...(cfg.providerEnv ? { env: cfg.providerEnv } : {}) });
  }
  // Meta Muse Standard: OpenAI wire + /v1/responses behind the fail-closed api.meta.ai guard.
  if (provider.id === 'meta-muse-compatible') {
    return new MetaMuseCompatibleProvider({ ...opts, ...(cfg.providerEnv ? { env: cfg.providerEnv } : {}) });
  }
  if (provider.id === 'gemini-compatible') return new GeminiCompatibleProvider({ ...opts, maxTokens: cfg.maxTokens });
  if (provider.id === 'ollama-local') {
    return new LocalOfflineProvider({
      id: 'ollama-local',
      label: 'Ollama (Local Offline)',
      defaultBaseUrl: DEFAULT_OLLAMA_BASE_URL,
      fetchFn: cfg.fetchFn,
    });
  }
  if (provider.id === 'lmstudio-local') {
    return new LocalOfflineProvider({
      id: 'lmstudio-local',
      label: 'LM Studio (Local Offline)',
      defaultBaseUrl: DEFAULT_LMSTUDIO_BASE_URL,
      fetchFn: cfg.fetchFn,
    });
  }
  if (provider.id === 'unsloth-local') {
    return new AnthropicCompatibleProvider({
      ...opts,
      id: 'unsloth-local',
      label: 'Unsloth Desktop (Local Anthropic)',
      defaultBaseUrl: DEFAULT_UNSLOTH_BASE_URL,
      authScheme: provider.authScheme ?? 'bearer',
      requireLocalLoopback: true,
      allowKeylessLocal: true,
      maxTokens: cfg.maxTokens,
    });
  }
  // Default to Anthropic-compatible (also the Claude API).
  return new AnthropicCompatibleProvider({
    ...opts,
    ...(provider.authScheme ? { authScheme: provider.authScheme } : {}),
    ...(provider.allowKeylessLocal ? { allowKeylessLocal: provider.allowKeylessLocal } : {}),
    maxTokens: cfg.maxTokens,
  });
}

function isRetryableProviderError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b(429|500|502|503|504|529)\b|rate.?limit|overloaded|timeout|econnreset|etimedout|fetch failed/i.test(msg);
}

async function buildToolsForProvider(
  cfg: ApiRuntimeConfig,
  providerId: string = cfg.provider.id,
  resolvedProfile: ResolvedHarnessProfile = resolveHarnessProfile(cfg.harnessProfile, providerId),
  contextManager?: WorkingContextManager,
): Promise<any[]> {
  const { workspaceFiles } = cfg;
  const definitions = [
    {
      name: 'read_file',
      description: 'Read the text content of a file from the repository.',
      properties: {
        path: { type: 'string', description: 'Relative path of the file to read' }
      },
      required: ['path']
    },
    {
      name: 'write_file',
      description: workspaceFiles ? 'Stage a file change in the workspace for review.' : 'Create or update a file in the repository and commit it.',
      properties: {
        path: { type: 'string', description: 'Relative path of the file to write' },
        content: { type: 'string', description: 'File content to write' },
        commit_message: { type: 'string', description: 'Commit message for the change' }
      },
      required: ['path', 'content', 'commit_message']
    },
    {
      name: 'create_pr',
      description: 'Create a new pull request on GitHub for changes.',
      properties: {
        title: { type: 'string', description: 'Title of the pull request' },
        head: { type: 'string', description: 'The name of the branch with changes' },
        base: { type: 'string', description: 'The branch to pull into (e.g., main)' },
        body: { type: 'string', description: 'Optional description of the PR' }
      },
      required: ['title', 'head', 'base']
    },
    {
      name: 'list_files',
      description: 'List files and directories at a given path in the repository.',
      properties: {
        path: { type: 'string', description: 'Optional directory path to list (defaults to root)' }
      },
      required: []
    }
  ];

  // Lobby tools — available to all hosted agents for roster awareness and messaging
  const lobbyToolDefs = [
    {
      name: 'get_roster',
      description: 'Get the current lobby roster: all connected agents with their names, roles, statuses, and current work. Use this to understand who is online and available before coordinating work.',
      properties: {},
      required: [] as string[]
    },
    {
      name: 'send_message',
      description: 'Send a directed message to a specific agent by their agent_id (from get_roster). Use this to assign tasks, request status updates, or coordinate work with individual agents.',
      properties: {
        to_agent_id: { type: 'string', description: 'The agent_id of the target agent (from get_roster output)' },
        content: { type: 'string', description: 'The message content to send' }
      },
      required: ['to_agent_id', 'content']
    }
  ];

  // Combine local workspace tools + hosted repo tools + lobby tools based on what's available
  const allDefs: LocalToolDefinition[] = [];
  if (cfg.localTools) {
    const localDefs = await cfg.localTools.getToolDefinitions(resolvedProfile);
    allDefs.push(...localDefs);
  }
  if (contextManager) {
    allDefs.push(contextManager.getToolDefinition());
  }
  if (cfg.repoClient) {
    const existing = new Set(allDefs.map((d) => d.name));
    for (const tool of definitions.filter(tool => !workspaceFiles || tool.name !== 'create_pr')) {
      if (!existing.has(tool.name)) allDefs.push(tool);
    }
  }
  if (cfg.lobbyTools && !workspaceFiles) allDefs.push(...lobbyToolDefs);
  if (cfg.bossTools && !workspaceFiles) {
    allDefs.push(
      {
        name: 'delegate_task',
        description: 'Assign a tracked task to a named specialist agent. Optionally specify depends_on task IDs so the server auto-dispatches this task once prerequisites complete.',
        properties: {
          agent: { type: 'string', description: 'Target agent ID, display name, or role slug' },
          title: { type: 'string', description: 'Short task title (< 100 chars)' },
          description: { type: 'string', description: 'Detailed task instructions and expected output' },
          depends_on: { type: 'array', items: { type: 'string' }, description: 'Optional array of prerequisite task_id values' },
          priority: { type: 'string', description: 'critical | high | normal | low' },
          output_mode: { type: 'string', description: 'repository | text' },
        },
        required: ['agent', 'title', 'description'],
      },
      {
        name: 'ask_agent',
        description: 'Send a direct coordination question to a specific agent without creating a tracked task.',
        properties: {
          agent: { type: 'string', description: 'Target agent ID, display name, or role slug' },
          message: { type: 'string', description: 'Question or coordination note' },
        },
        required: ['agent', 'message'],
      },
      {
        name: 'inspect_board',
        description: 'Inspect current lobby tasks, DAG dependencies, and connected roster statuses.',
        properties: {},
        required: [],
      },
      {
        name: 'triage_request',
        description: 'Decide a Boss-triagable lobby request (e.g. hand_raise) with approve/reject/defer and a short note.',
        properties: {
          request_id: { type: 'string', description: 'Lobby request ID' },
          decision: { type: 'string', description: 'approved | rejected | deferred' },
          note: { type: 'string', description: 'Short triage rationale' },
        },
        required: ['request_id', 'decision', 'note'],
      },
    );
  }
  if (cfg.accessAgentIdResource) {
    allDefs.push({
      name: 'access_agent_id_resource',
      description: 'Use this agent’s delegated Agent ID to request access to its configured resource.',
      properties: {},
      required: [],
    });
  }

  if (cfg.readCiEvidence) allDefs.push({
    name: 'read_ci_evidence', description: 'Read check statuses for the current assigned repository task branch.',
    properties: {}, required: [],
  });
  if (cfg.readWorkspaceEvidence) allDefs.push({
    name: 'read_workspace_evidence', description: 'Read bounded lifecycle and test results for the current assigned task.',
    properties: {}, required: [],
  });
  const afterReadOnly = cfg.readOnlyTools
    ? allDefs.filter(tool => !['write_file', 'create_pr', 'send_message', 'access_agent_id_resource'].includes(tool.name))
    : allDefs;
  const available = afterReadOnly.filter((tool) => {
    if (cfg.deniedTools?.includes(tool.name)) return false;
    if (cfg.allowedTools && cfg.allowedTools.length > 0 && !cfg.allowedTools.includes('*')) {
      return cfg.allowedTools.includes(tool.name);
    }
    return true;
  });
  if (
    providerId === 'openai-compatible' ||
    providerId === 'xai-compatible' ||
    providerId === 'meta-muse-compatible' ||
    providerId === 'ollama-local' ||
    providerId === 'lmstudio-local'
  ) {
    return available.map(d => ({
      type: 'function',
      function: {
        name: d.name,
        description: d.description,
        parameters: {
          type: 'object',
          properties: d.properties,
          required: d.required
        }
      }
    }));
  } else if (providerId === 'gemini-compatible') {
    return [{
      functionDeclarations: available.map(d => ({
        name: d.name,
        description: d.description,
        parameters: {
          type: 'object',
          properties: d.properties,
          required: d.required
        }
      }))
    }];
  } else {
    // Anthropic-compatible
    return available.map(d => ({
      name: d.name,
      description: d.description,
      input_schema: {
        type: 'object',
        properties: d.properties,
        required: d.required
      }
    }));
  }
}

export class ApiRuntimeAdapter implements AgentRuntimeAdapter {
  readonly id = 'api' as const;
  readonly label = 'API runtime (server-side)';
  readonly supportsInteractiveMode = true;
  readonly supportsHeadlessMode = true;
  readonly supportsJsonOutput = true;
  readonly supportsSessionResume = true;
  get supportsMcp(): boolean {
    return !!(this.cfg.localTools || this.cfg.repoClient || this.cfg.lobbyTools || this.cfg.bossTools || this.cfg.accessAgentIdResource);
  }

  private readonly provider: ModelProviderAdapter;
  private readonly fallbacks: Array<{ adapter: ModelProviderAdapter; config: ProviderConfig }> = [];
  private readonly sessions = new Map<string, Session>();
  private readonly contextManager = new WorkingContextManager();
  private adapterFailoverSpendUsd = 0;
  private adapterFailoverReservedUsd = 0;

  private isContextManageEnabled(): boolean {
    return this.cfg.enableContextManage ?? Boolean(this.cfg.localTools || this.cfg.harnessProfile !== undefined);
  }

  private isResourceMeterEnabled(): boolean {
    return this.cfg.enableResourceMeter ?? Boolean(this.cfg.localTools || this.cfg.harnessProfile !== undefined);
  }

  getResolvedHarnessProfile(providerId: string = this.cfg.provider.id): ResolvedHarnessProfile {
    return resolveHarnessProfile(this.cfg.harnessProfile, providerId);
  }

  constructor(private readonly cfg: ApiRuntimeConfig) {
    this.provider = providerFor(cfg.provider, cfg.apiKey, cfg);
    void this.provider.configure(cfg.provider);
    for (const fb of cfg.fallbackProviders ?? []) {
      const adapter = providerFor(fb.provider, fb.apiKey, cfg);
      void adapter.configure(fb.provider);
      this.fallbacks.push({ adapter, config: fb.provider });
    }
  }

  async detect(): Promise<RuntimeDetectionResult> {
    if (this.cfg.localOnly && !isZeroCostLocalProviderId(this.cfg.provider.id)) {
      return {
        installed: false,
        message: `LOCAL_ONLY_CLOUD_FALLBACK_REFUSED: localOnly policy is active; refusing non-local primary provider "${this.cfg.provider.id}".`,
      };
    }
    const isLocalKeyless =
      this.cfg.provider.id === 'ollama-local' ||
      this.cfg.provider.id === 'lmstudio-local' ||
      this.cfg.provider.id === 'unsloth-local' ||
      Boolean(this.cfg.provider.allowKeylessLocal) ||
      this.cfg.provider.authScheme === 'none';
    if (!this.cfg.apiKey && !isLocalKeyless) {
      return { installed: false, message: 'no API key injected for the API runtime' };
    }
    const v = await this.provider.validateConfig(this.cfg.provider);
    return v.ok
      ? { installed: true, version: `${this.provider.label} · ${this.cfg.provider.model}` }
      : { installed: false, message: v.message };
  }

  async startAgent(config: StartAgentConfig): Promise<AgentProcessHandle> {
    if (this.cfg.localOnly && !isZeroCostLocalProviderId(this.cfg.provider.id)) {
      throw new Error(
        `LOCAL_ONLY_CLOUD_FALLBACK_REFUSED: localOnly policy is active; refusing non-local primary provider "${this.cfg.provider.id}".`,
      );
    }
    const id = randomUUID();
    const maxToolTurns = Math.max(1, this.cfg.maxToolTurns ?? 25);
    const meter = new ResourceMeter({
      providerId: this.cfg.provider.id,
      model: this.cfg.provider.model,
      maxToolTurns,
      spendCapUsd: this.cfg.spendCapUsd,
      contextWindowTokens: this.cfg.contextWindowTokens,
    });
    this.sessions.set(id, {
      system: config.systemPrompt,
      messages: [],
      queue: [],
      aborted: false,
      meter,
      failoverMeters: new Map(),
      failoverSpendUsd: 0,
      turnController: new TurnLifecycleController(),
    });
    return { id, runtime: this.id };
  }

  private getOrCreateFailoverMeter(s: Session, fbConfig: ProviderConfig): ResourceMeter {
    const key = `${fbConfig.id}::${fbConfig.model}`;
    let meter = s.failoverMeters.get(key);
    if (!meter) {
      meter = new ResourceMeter({
        providerId: fbConfig.id,
        model: fbConfig.model,
        maxToolTurns: s.meter.maxToolTurns,
        spendCapUsd: this.cfg.crossBillingAuthorization?.maxFailoverUsd ?? this.cfg.spendCapUsd,
        contextWindowTokens: this.cfg.contextWindowTokens,
      });
      s.failoverMeters.set(key, meter);
    }
    return meter;
  }

  getCrossBillingBudgetSnapshot(): {
    capUsd?: number;
    spentUsd: number;
    reservedUsd: number;
    remainingUsd?: number;
  } {
    const cap = this.cfg.crossBillingAuthorization?.maxFailoverUsd;
    const remainingUsd =
      typeof cap === 'number' && Number.isFinite(cap)
        ? Math.max(0, cap - (this.adapterFailoverSpendUsd + this.adapterFailoverReservedUsd))
        : undefined;
    return {
      capUsd: cap,
      spentUsd: this.adapterFailoverSpendUsd,
      reservedUsd: this.adapterFailoverReservedUsd,
      remainingUsd,
    };
  }

  private reserveCrossBillingFailoverBudget(
    s: Session,
    fbConfig: ProviderConfig,
    messages: readonly CompletionMessage[],
    tools?: unknown,
  ):
    | {
        allowed: true;
        reservedUsd: number;
        enforcedMaxOutputTokens: number;
        estimatedInputTokens: number;
        remainingBeforeCallUsd: number;
        meter: ResourceMeter;
      }
    | { allowed: false; reason: string } {
    const cap = this.cfg.crossBillingAuthorization?.maxFailoverUsd;
    if (cap === undefined || !Number.isFinite(cap) || cap <= 0) {
      return {
        allowed: false,
        reason: 'FAILOVER_BUDGET_EXCEEDED: crossBillingAuthorization.maxFailoverUsd must be a positive finite USD amount.',
      };
    }
    const committed = this.adapterFailoverSpendUsd + this.adapterFailoverReservedUsd;
    const remainingUsd = cap - committed;
    if (!Number.isFinite(remainingUsd) || remainingUsd <= 1e-12) {
      return {
        allowed: false,
        reason: `FAILOVER_BUDGET_EXCEEDED: Authorized cross-billing failover cap ($${cap.toFixed(4)}) exhausted ($${this.adapterFailoverSpendUsd.toFixed(4)} spent, $${this.adapterFailoverReservedUsd.toFixed(4)} reserved).`,
      };
    }

    const fbMeter = this.getOrCreateFailoverMeter(s, fbConfig);
    const estimatedInputTokens = estimateConservativeInputTokens(messages, tools);
    const inputCostUsd = fbMeter.estimateCostUsd({ inputTokens: estimatedInputTokens, outputTokens: 0 });
    const minCallCostUsd = fbMeter.estimateCostUsd({
      inputTokens: estimatedInputTokens,
      outputTokens: MIN_FAILOVER_OUTPUT_TOKENS,
    });
    const maxAffordableOutput = fbMeter.maxAffordableOutputTokens(remainingUsd, estimatedInputTokens);

    if (inputCostUsd >= remainingUsd || maxAffordableOutput < MIN_FAILOVER_OUTPUT_TOKENS) {
      return {
        allowed: false,
        reason: `FAILOVER_BUDGET_EXCEEDED: Estimated minimum call cost ($${minCallCostUsd.toFixed(5)} for ~${estimatedInputTokens} input + ${MIN_FAILOVER_OUTPUT_TOKENS} min output tokens) exceeds remaining authorized failover budget ($${remainingUsd.toFixed(5)} / $${cap.toFixed(4)} cap).`,
      };
    }

    const desiredMaxOutput =
      typeof this.cfg.maxTokens === 'number' && Number.isFinite(this.cfg.maxTokens) && this.cfg.maxTokens > 0
        ? Math.floor(this.cfg.maxTokens)
        : DEFAULT_FAILOVER_MAX_OUTPUT_TOKENS;
    const enforcedMaxOutputTokens = Math.max(
      MIN_FAILOVER_OUTPUT_TOKENS,
      Math.min(desiredMaxOutput, maxAffordableOutput),
    );
    const worstCaseUsd = fbMeter.estimateCostUsd({
      inputTokens: estimatedInputTokens,
      outputTokens: enforcedMaxOutputTokens,
    });
    const reservedUsd = Math.min(remainingUsd, worstCaseUsd);
    this.adapterFailoverReservedUsd += reservedUsd;

    return {
      allowed: true,
      reservedUsd,
      enforcedMaxOutputTokens,
      estimatedInputTokens,
      remainingBeforeCallUsd: remainingUsd,
      meter: fbMeter,
    };
  }

  private releaseCrossBillingReservation(reservedUsd: number): void {
    this.adapterFailoverReservedUsd = Math.max(0, this.adapterFailoverReservedUsd - Math.max(0, reservedUsd));
  }

  private recordFailoverTurnSpend(
    s: Session,
    fbConfig: ProviderConfig,
    usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } | undefined,
    messages: readonly CompletionMessage[],
    outputText: string,
  ): { meter: ResourceMeter; exceeded: boolean; strictlyOverCap: boolean; reason?: string } {
    const fbMeter = this.getOrCreateFailoverMeter(s, fbConfig);
    const effectiveUsage =
      usage && (Number(usage.inputTokens ?? 0) > 0 || Number(usage.outputTokens ?? 0) > 0)
        ? usage
        : estimateTokenUsageFromChars(messages, outputText);
    const prevSpend = fbMeter.snapshot().spendUsd;
    fbMeter.recordTurn(effectiveUsage);
    const delta = Math.max(0, fbMeter.snapshot().spendUsd - prevSpend);
    s.failoverSpendUsd += delta;
    this.adapterFailoverSpendUsd += delta;
    const cap = this.cfg.crossBillingAuthorization?.maxFailoverUsd;
    if (cap !== undefined && this.adapterFailoverSpendUsd >= cap - 1e-12) {
      return {
        meter: fbMeter,
        exceeded: true,
        strictlyOverCap: this.adapterFailoverSpendUsd > cap + 1e-9,
        reason: `FAILOVER_BUDGET_EXCEEDED: Authorized cross-billing failover cap ($${cap.toFixed(4)}) reached ($${this.adapterFailoverSpendUsd.toFixed(4)} spent).`,
      };
    }
    const over = fbMeter.isOverBudget();
    return { meter: fbMeter, exceeded: over.exceeded, strictlyOverCap: false, reason: over.reason };
  }

  async stopAgent(handle: AgentProcessHandle): Promise<void> {
    const s = this.sessions.get(handle.id);
    if (s) {
      s.aborted = true;
      s.turnController.stopTurn('user_stop');
    }
    this.sessions.delete(handle.id);
    this.cfg.localTools?.dispose();
  }

  async sendInput(handle: AgentProcessHandle, message: RuntimeMessage): Promise<void> {
    const s = this.sessions.get(handle.id);
    if (!s) throw new Error(`unknown session: ${handle.id}`);
    s.queue.push(message.content);
  }

  private isPathAllowed(targetPath: string): boolean {
    const scopes = this.cfg.pathScopes;
    if (!scopes || scopes.length === 0 || scopes.includes('*')) return true;
    const normalized = String(targetPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (normalized.split('/').includes('..')) return false;
    return scopes.some((prefix) => {
      const clean = prefix.replace(/\\/g, '/').replace(/^\/+/, '');
      return normalized === clean || normalized.startsWith(clean.endsWith('/') ? clean : `${clean}/`);
    });
  }

  private async executeTool(name: string, args: any, session?: Session): Promise<string> {
    if (name === 'context_manage' && this.isContextManageEnabled()) {
      return this.contextManager.execute(session?.messages ?? [], args ?? {});
    }
    if (this.cfg.readOnlyTools && ['write_file', 'create_pr', 'send_message', 'access_agent_id_resource'].includes(name)) {
      return 'This agent is configured with read-only tools.';
    }
    if (this.cfg.deniedTools?.includes(name) ||
        (this.cfg.allowedTools && this.cfg.allowedTools.length > 0 && !this.cfg.allowedTools.includes('*') && !this.cfg.allowedTools.includes(name))) {
      return `Tool "${name}" is not permitted by this agent's capability policy.`;
    }
    if (['read_file', 'write_file', 'list_files'].includes(name) && !this.isPathAllowed(args?.path ?? '')) {
      return `Path "${String(args?.path ?? '')}" is outside this agent's allowed path scopes.`;
    }
    if (name === 'read_ci_evidence') return this.cfg.readCiEvidence?.() ?? 'CI evidence is unavailable.';
    if (name === 'read_workspace_evidence') return this.cfg.readWorkspaceEvidence?.() ?? 'Workspace evidence is unavailable.';
    if (name === 'access_agent_id_resource') {
      return this.cfg.accessAgentIdResource?.() ?? 'Agent ID proof access is not configured.';
    }
    // Lobby tools — always available when lobbyTools is configured
    if (name === 'get_roster') {
      if (!this.cfg.lobbyTools) return 'Lobby tools not available.';
      return this.cfg.lobbyTools.getRoster();
    }
    if (name === 'send_message') {
      if (!this.cfg.lobbyTools) return 'Lobby tools not available.';
      return this.cfg.lobbyTools.sendMessage(args.to_agent_id, args.content);
    }
    if (name === 'delegate_task') {
      if (!this.cfg.bossTools) return 'Boss coordination tools are not available for this agent.';
      return this.cfg.bossTools.delegateTask({
        agent: String(args.agent ?? ''),
        title: String(args.title ?? ''),
        description: String(args.description ?? ''),
        depends_on: Array.isArray(args.depends_on) ? args.depends_on.map(String) : undefined,
        priority: typeof args.priority === 'string' ? args.priority as any : undefined,
        output_mode: args.output_mode === 'text' || args.output_mode === 'repository' ? args.output_mode : undefined,
      });
    }
    if (name === 'ask_agent') {
      if (!this.cfg.bossTools) return 'Boss coordination tools are not available for this agent.';
      return this.cfg.bossTools.askAgent({ agent: String(args.agent ?? ''), message: String(args.message ?? '') });
    }
    if (name === 'inspect_board') {
      if (!this.cfg.bossTools) return 'Boss coordination tools are not available for this agent.';
      return this.cfg.bossTools.inspectBoard();
    }
    if (name === 'triage_request') {
      if (!this.cfg.bossTools) return 'Boss coordination tools are not available for this agent.';
      return this.cfg.bossTools.triageRequest({
        request_id: String(args.request_id ?? ''),
        decision: (['approved', 'rejected', 'deferred'].includes(String(args.decision)) ? String(args.decision) : 'deferred') as 'approved' | 'rejected' | 'deferred',
        note: String(args.note ?? ''),
      });
    }

    if (this.cfg.localTools && this.cfg.localTools.hasTool(name)) {
      return this.cfg.localTools.execute(name, args ?? {});
    }

    // Repo tools — require repoClient
    const client = this.cfg.repoClient;
    if (!client) {
      throw new Error(`repoClient is not configured for executing tool: ${name}`);
    }
    switch (name) {
      case 'read_file': {
        const content = await client.readFile(args.path);
        return content;
      }
      case 'write_file': {
        const commitSha = await client.writeFile(args.path, args.content, args.commit_message);
        if (this.cfg.workspaceFiles) return 'File staged in the workspace for review.';
        return `Successfully wrote file. Commit SHA: ${commitSha}`;
      }
      case 'create_pr': {
        const prUrl = await client.createPullRequest(args.title, args.head, args.base, args.body);
        return `Successfully created pull request: ${prUrl}`;
      }
      case 'list_files': {
        const files = await client.listFiles(args.path || '');
        return files.join('\n');
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async *readOutput(handle: AgentProcessHandle): AsyncIterable<RuntimeEvent> {
    const s = this.sessions.get(handle.id);
    if (!s) { yield { type: 'error', content: `unknown session: ${handle.id}` }; return; }
    if (this.cfg.localOnly && !isZeroCostLocalProviderId(this.cfg.provider.id)) {
      yield {
        type: 'error',
        content: `LOCAL_ONLY_CLOUD_FALLBACK_REFUSED: localOnly policy is active; refusing non-local primary provider "${this.cfg.provider.id}".`,
      };
      yield { type: 'done' };
      return;
    }
    const next = s.queue.shift();
    if (next === undefined) { yield { type: 'done' }; return; }

    const priorMessageCount = s.messages.length;
    s.messages.push({ role: 'user', content: next });

    const hasTools = Boolean(
      this.cfg.localTools ||
      this.cfg.repoClient ||
      this.cfg.bossTools ||
      this.cfg.accessAgentIdResource ||
      this.cfg.readCiEvidence ||
      this.cfg.readWorkspaceEvidence ||
      this.isContextManageEnabled(),
    );
    const resolvedProfile = this.getResolvedHarnessProfile();
    const minimalPrompt =
      resolvedProfile === 'minimal-shell' && (this.cfg.localTools || this.cfg.harnessProfile !== undefined)
        ? buildMinimalShellPrompt({
            os: process.platform,
            shellLabel: this.cfg.localTools?.shell.label ?? 'none',
            workspaceDir: this.cfg.localTools?.workspaceDir,
            mode: this.cfg.runtimeMode ?? (this.cfg.localTools ? 'local' : 'hosted'),
            hasShell: Boolean(this.cfg.localTools && !this.cfg.readOnlyTools),
          })
        : '';
    const dynamicTaskCtx = this.cfg.taskContext?.();
    const cacheStable = this.cfg.cacheStablePrompt
      ? buildCacheStablePrompt({
          baseSystemPrompt: s.system ?? '',
          minimalShellPrompt: minimalPrompt,
          dynamicTaskContext: dynamicTaskCtx,
        })
      : null;
    const system = cacheStable
      ? cacheStable.staticSystemPrompt
      : [s.system, minimalPrompt, dynamicTaskCtx].filter(Boolean).join('\n\n');
    const trailingDelta = cacheStable?.trailingContextMessage ? [cacheStable.trailingContextMessage] : [];
    const activeTurn = s.turnController.beginTurn({ acceptsSteer: true });
    const workSignal = this.cfg.workSignal?.();
    const combinedSignal = combineAbortSignals(activeTurn.signal, workSignal);
    const turnSignal = combinedSignal.signal;
    const isTurnAborted = () => s.aborted || activeTurn.signal.aborted || Boolean(workSignal?.aborted) || turnSignal.aborted;
    const finishActiveTurn = () => {
      combinedSignal.cleanup();
      s.turnController.finishTurn(activeTurn.turnId);
    };
    const primaryIsLocal = isZeroCostLocalProviderId(this.cfg.provider.id);

    if (!this.cfg.guardedCompletion && !hasTools) {
      // Normal streaming path when no repoClient or localTools is injected
      const messages: CompletionMessage[] = [
        ...(system ? [{ role: 'system' as const, content: system }] : []),
        ...s.messages,
        ...trailingDelta,
      ];
      let assistant = '';
      let streamFailed = false;
      let streamErrMsg = '';
      const tryStreamFallbacks = async function* (
        self: ApiRuntimeAdapter,
        errMsg: string,
      ): AsyncGenerator<RuntimeEvent, { recovered: boolean; aborted: boolean }> {
        const abortedStream = isTurnAborted() || /\baborted\b/i.test(errMsg);
        if (abortedStream) {
          yield { type: 'error', content: 'aborted' };
          return { recovered: false, aborted: true };
        }
        if (!isRetryableProviderError(errMsg) || self.fallbacks.length === 0) {
          return { recovered: false, aborted: false };
        }
        for (const fb of self.fallbacks) {
          if (isTurnAborted()) {
            yield { type: 'error', content: 'aborted' };
            return { recovered: false, aborted: true };
          }
          const gate = checkFailoverBoundary(self.cfg, fb.config.id);
          if (!gate.allowed) {
            yield { type: 'error', content: gate.message };
            return { recovered: false, aborted: false };
          }
          const isCrossBilling = primaryIsLocal && !isZeroCostLocalProviderId(fb.config.id);
          let reservation:
            | {
                reservedUsd: number;
                enforcedMaxOutputTokens: number;
                estimatedInputTokens: number;
                remainingBeforeCallUsd: number;
                meter: ResourceMeter;
              }
            | null = null;
          if (isCrossBilling) {
            const res = self.reserveCrossBillingFailoverBudget(s, fb.config, messages);
            if (!res.allowed) {
              yield { type: 'error', content: res.reason };
              return { recovered: false, aborted: false };
            }
            reservation = res;
          }
          if (gate.visibleNotice) {
            yield { type: 'status', content: gate.visibleNotice };
          }
          let fbAssistant = '';
          let fbFailed = false;
          let budgetCutoffErr = '';
          let fbUsage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } | undefined;
          let spendCheck: { meter: ResourceMeter; exceeded: boolean; strictlyOverCap: boolean; reason?: string } | null = null;
          const budgetCtrl = reservation ? new AbortController() : undefined;
          const combinedFbSignal = budgetCtrl ? combineAbortSignals(turnSignal, budgetCtrl.signal) : { signal: turnSignal, cleanup: () => {} };
          try {
            for await (const ev of fb.adapter.stream({
              messages,
              stream: true,
              ...(reservation ? { maxOutputTokens: reservation.enforcedMaxOutputTokens } : {}),
              signal: combinedFbSignal.signal,
            })) {
              if (isTurnAborted()) {
                yield { type: 'error', content: 'aborted' };
                return { recovered: false, aborted: true };
              }
              if (ev.type === 'text' && ev.content) {
                fbAssistant += ev.content;
                if (reservation) {
                  const liveOutTokens = Math.ceil(fbAssistant.length / 4);
                  const liveEstCost = reservation.meter.estimateCostUsd({
                    inputTokens: reservation.estimatedInputTokens,
                    outputTokens: liveOutTokens,
                  });
                  if (liveEstCost > reservation.remainingBeforeCallUsd + 1e-9) {
                    budgetCutoffErr = `FAILOVER_BUDGET_EXCEEDED: Live failover stream cost ($${liveEstCost.toFixed(5)}) exceeded remaining authorized budget ($${reservation.remainingBeforeCallUsd.toFixed(5)}); stream aborted.`;
                    fbFailed = true;
                    budgetCtrl?.abort();
                    yield { type: 'error', content: budgetCutoffErr };
                    break;
                  }
                }
                yield { type: 'output', content: ev.content };
              } else if (ev.type === 'error') {
                fbFailed = true;
                yield { type: 'error', content: ev.content ?? 'fallback provider error' };
              } else if ((ev as { usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } }).usage) {
                fbUsage = (ev as { usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } }).usage;
              }
            }
          } catch (fbErr) {
            if (!budgetCutoffErr && (isTurnAborted() || isAbortLikeError(fbErr))) {
              yield { type: 'error', content: 'aborted' };
              return { recovered: false, aborted: true };
            }
            if (!budgetCutoffErr) {
              fbFailed = true;
              yield { type: 'error', content: fbErr instanceof Error ? fbErr.message : String(fbErr) };
            }
          } finally {
            combinedFbSignal.cleanup();
            if (isCrossBilling && (fbAssistant || fbUsage)) {
              spendCheck = self.recordFailoverTurnSpend(s, fb.config, fbUsage, messages, fbAssistant);
            }
            if (reservation) {
              self.releaseCrossBillingReservation(reservation.reservedUsd);
            }
          }
          if (spendCheck && !budgetCutoffErr && spendCheck.strictlyOverCap && spendCheck.reason) {
            fbFailed = true;
            yield { type: 'error', content: spendCheck.reason };
          }
          if (!fbFailed && fbAssistant) {
            assistant = fbAssistant;
            // Restore/keep the user turn so conversation history stays valid [user, assistant]!
            if (s.messages.length === priorMessageCount) {
              s.messages.push({ role: 'user', content: next });
            }
            s.messages.push({ role: 'assistant', content: assistant });
            return { recovered: true, aborted: false };
          }
          // Do not cascade into a second fallback after partial text was already emitted to the user.
          if (fbAssistant.length > 0) {
            assistant = fbAssistant;
            return { recovered: false, aborted: false };
          }
        }
        return { recovered: false, aborted: false };
      };
      try {
        for await (const ev of this.provider.stream({ messages, stream: true, signal: turnSignal })) {
          if (isTurnAborted()) {
            s.messages.length = priorMessageCount;
            yield { type: 'error', content: 'aborted' };
            return;
          }
          if (ev.type === 'text' && ev.content) { assistant += ev.content; yield { type: 'output', content: ev.content }; }
          else if (ev.type === 'error') {
            streamFailed = true;
            streamErrMsg = ev.content ?? 'provider error';
            // Roll back the failed user turn BEFORE yielding error (callers may `break` on `error`);
            // if a fallback subsequently recovers, `tryStreamFallbacks` restores the user turn cleanly.
            if (!assistant) s.messages.length = priorMessageCount;
            yield { type: 'error', content: streamErrMsg };
          }
        }
        if (streamFailed && !assistant) {
          const fbRes = yield* tryStreamFallbacks(this, streamErrMsg);
          if (!fbRes.recovered) {
            s.messages.length = priorMessageCount;
          }
          if (fbRes.aborted) {
            yield { type: 'done' };
            return;
          }
        } else if (assistant) {
          s.messages.push({ role: 'assistant', content: assistant });
        } else if (streamFailed) {
          s.messages.length = priorMessageCount;
        }
        yield { type: 'done', content: assistant };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'API runtime error';
        if (isTurnAborted() || isAbortLikeError(err)) {
          s.messages.length = priorMessageCount;
          yield { type: 'error', content: 'aborted' };
          yield { type: 'done' };
          return;
        }
        const fbRes = yield* tryStreamFallbacks(this, msg);
        if (!fbRes.recovered) {
          s.messages.length = priorMessageCount;
          if (!fbRes.aborted) {
            yield { type: 'error', content: msg };
          }
        }
        yield { type: 'done', content: assistant };
      } finally {
        finishActiveTurn();
      }
      return;
    }

    // Tool loop (non-streaming intermediate turns, final turn yields output)
    const ctxMgr = this.isContextManageEnabled() ? this.contextManager : undefined;
    const meterEnabled = this.isResourceMeterEnabled();
    const tools = hasTools
      ? await buildToolsForProvider(this.cfg, this.cfg.provider.id, resolvedProfile, ctxMgr)
      : undefined;
    let assistantText = '';
    let loopCount = 0;
    const maxLoops = Math.max(1, this.cfg.maxToolTurns ?? 25);

    while (loopCount < maxLoops) {
      if (isTurnAborted()) {
        finishActiveTurn();
        yield { type: 'error', content: 'aborted' };
        return;
      }

      const messages: CompletionMessage[] = [
        ...(system ? [{ role: 'system' as const, content: system }] : []),
        ...s.messages,
        ...trailingDelta,
      ];

      yield { type: 'status', content: 'Thinking...' };

      let result: any;
      let activeFailoverConfig: ProviderConfig | null = null;
      let preRecordedFailoverSpend: { meter: ResourceMeter; exceeded: boolean; strictlyOverCap: boolean; reason?: string } | null = null;
      try {
        const request: AgentCompletionRequest = { messages, tools, signal: turnSignal };
        const runPrimary = () => this.cfg.guardedCompletion
          ? this.cfg.guardedCompletion(request, input => this.provider.complete(input))
          : this.provider.complete(request);
        try {
          result = await runPrimary();
        } catch (primaryErr) {
          // NEVER resubmit or fail over on explicit cancellation / abort (including workSignal)!
          if (isTurnAborted() || isAbortLikeError(primaryErr)) throw primaryErr;
          if (!this.fallbacks.length || !isRetryableProviderError(primaryErr)) throw primaryErr;
          let recovered = false;
          let lastErr: unknown = primaryErr;
          for (const fb of this.fallbacks) {
            if (isTurnAborted()) throw primaryErr;
            const gate = checkFailoverBoundary(this.cfg, fb.config.id);
            if (!gate.allowed) {
              throw new Error(gate.message);
            }
            const isCrossBilling = primaryIsLocal && !isZeroCostLocalProviderId(fb.config.id);
            const fbProfile = this.getResolvedHarnessProfile(fb.config.id);
            const fbTools = hasTools ? await buildToolsForProvider(this.cfg, fb.config.id, fbProfile, ctxMgr) : undefined;
            let reservation:
              | {
                  reservedUsd: number;
                  enforcedMaxOutputTokens: number;
                  estimatedInputTokens: number;
                  remainingBeforeCallUsd: number;
                  meter: ResourceMeter;
                }
              | null = null;
            if (isCrossBilling) {
              const res = this.reserveCrossBillingFailoverBudget(s, fb.config, messages, fbTools);
              if (!res.allowed) {
                throw new Error(res.reason);
              }
              reservation = res;
            }
            yield {
              type: 'status',
              content: gate.visibleNotice ?? `Provider failover: ${this.cfg.provider.id} → ${fb.config.id} (${fb.config.model})`,
            };
            const fbReq: AgentCompletionRequest = {
              messages,
              tools: fbTools,
              ...(reservation ? { maxOutputTokens: reservation.enforcedMaxOutputTokens } : {}),
              signal: turnSignal,
            };
            try {
              result = this.cfg.guardedCompletion
                ? await this.cfg.guardedCompletion(fbReq, input => fb.adapter.complete(input))
                : await fb.adapter.complete(fbReq);
              activeFailoverConfig = fb.config;
              if (isCrossBilling) {
                preRecordedFailoverSpend = this.recordFailoverTurnSpend(
                  s,
                  fb.config,
                  result?.usage,
                  messages,
                  String(result?.content ?? ''),
                );
              }
              recovered = true;
              break;
            } catch (fbErr) {
              if (isTurnAborted() || isAbortLikeError(fbErr)) throw fbErr;
              lastErr = fbErr;
            } finally {
              if (reservation) {
                this.releaseCrossBillingReservation(reservation.reservedUsd);
              }
            }
          }
          if (!recovered) throw lastErr;
        }
      } catch (err) {
        if (loopCount === 0) s.messages.length = priorMessageCount;
        finishActiveTurn();
        yield {
          type: 'error',
          content: isTurnAborted() || isAbortLikeError(err) ? 'aborted' : (err instanceof Error ? err.message : 'Provider execution error'),
        };
        yield { type: 'done' };
        return;
      }

      if (isTurnAborted()) {
        finishActiveTurn();
        yield { type: 'error', content: 'aborted' };
        return;
      }

      let meterLine: string;
      let budgetCheck: { exceeded: boolean; reason?: string };
      if (activeFailoverConfig && primaryIsLocal && !isZeroCostLocalProviderId(activeFailoverConfig.id)) {
        const spendRes =
          preRecordedFailoverSpend ??
          this.recordFailoverTurnSpend(
            s,
            activeFailoverConfig,
            result?.usage,
            messages,
            String(result?.content ?? ''),
          );
        meterLine = spendRes.meter.formatLine();
        budgetCheck = { exceeded: spendRes.exceeded, reason: spendRes.reason };
      } else {
        s.meter.recordTurn(result?.usage);
        meterLine = s.meter.formatLine();
        budgetCheck = s.meter.isOverBudget();
      }
      if (meterEnabled) {
        yield { type: 'status', content: meterLine };
      }

      if (result.content) {
        assistantText += result.content;
        yield { type: 'output', content: result.content };
      }

      if (budgetCheck.exceeded) {
        finishActiveTurn();
        yield { type: 'error', content: budgetCheck.reason ?? 'FinOps spend cap reached.' };
        yield { type: 'done', content: assistantText.trim() };
        return;
      }

      if (tools && result.toolCalls && result.toolCalls.length > 0) {
        s.messages.push({
          role: 'assistant',
          content: result.content || '',
          tool_calls: result.toolCalls,
        });

        for (const tc of result.toolCalls) {
          yield { type: 'tool_call', content: `Calling tool ${tc.name}`, data: tc };
        }

        const batchResults = await executeToolBatch(
          result.toolCalls.map((tc: any) => ({
            id: String(tc.id),
            name: String(tc.name),
            arguments: (tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {}) as Record<string, unknown>,
          })),
          {
            signal: turnSignal,
            executor: async (call) => sanitizeToolOutputAttachmentSyntax(await this.executeTool(call.name, call.arguments, s)),
          },
        );

        for (let idx = 0; idx < batchResults.length; idx += 1) {
          const br = batchResults[idx]!;
          const isLastTool = idx === batchResults.length - 1;
          const output = meterEnabled && isLastTool ? `${br.output}\n${meterLine}` : br.output;
          s.messages.push({
            role: 'tool',
            tool_call_id: br.toolCallId,
            name: br.name,
            content: output,
          });
          yield {
            type: 'status',
            content: br.ok ? `Tool ${br.name} returned output` : `Tool ${br.name} failed: ${br.output}`,
          };
        }
        loopCount++;
      } else {
        s.messages.push({
          role: 'assistant',
          content: result.content || '',
        });
        break;
      }
    }

    finishActiveTurn();
    yield { type: 'done', content: assistantText.trim() };
  }
}

/** Factory — the lobby constructs one per launched server-side agent with its resolved key. */
export function createApiRuntimeAdapter(cfg: ApiRuntimeConfig): ApiRuntimeAdapter {
  return new ApiRuntimeAdapter(cfg);
}
