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
   * cloud provider (also enforced by default unless `allowCrossBillingFailover` is explicitly true).
   */
  localOnly?: boolean;
  /** Explicit operator opt-in required to cross billing boundaries (e.g. `$0` local -> metered cloud). Default false. */
  allowCrossBillingFailover?: boolean;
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
  turnController: TurnLifecycleController;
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
      turnController: new TurnLifecycleController(),
    });
    return { id, runtime: this.id };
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
    const finishActiveTurn = () => s.turnController.finishTurn(activeTurn.turnId);
    if (!this.cfg.guardedCompletion && !hasTools) {
      // Normal streaming path when no repoClient or localTools is injected
      const messages: CompletionMessage[] = [
        ...(system ? [{ role: 'system' as const, content: system }] : []),
        ...s.messages,
        ...trailingDelta,
      ];
      let assistant = '';
      let streamFailed = false;
      try {
        for await (const ev of this.provider.stream({ messages, stream: true, signal: activeTurn.signal })) {
          if (s.aborted || activeTurn.signal.aborted) {
            s.messages.length = priorMessageCount;
            yield { type: 'error', content: 'aborted' };
            return;
          }
          if (ev.type === 'text' && ev.content) { assistant += ev.content; yield { type: 'output', content: ev.content }; }
          else if (ev.type === 'error') {
            streamFailed = true;
            if (!assistant) s.messages.length = priorMessageCount;
            yield { type: 'error', content: ev.content ?? 'provider error' };
          }
        }
        if (streamFailed && !assistant) {
          s.messages.length = priorMessageCount;
          if (this.fallbacks.length > 0) {
            const primaryIsLocal =
              this.cfg.provider.id === 'ollama-local' ||
              this.cfg.provider.id === 'lmstudio-local' ||
              this.cfg.provider.id === 'unsloth-local';
            for (const fb of this.fallbacks) {
              const fbIsLocal =
                fb.config.id === 'ollama-local' ||
                fb.config.id === 'lmstudio-local' ||
                fb.config.id === 'unsloth-local';
              if ((this.cfg.localOnly || primaryIsLocal) && !fbIsLocal && !this.cfg.allowCrossBillingFailover) {
                yield {
                  type: 'error',
                  content: `SILENT_BILLING_SWITCH_REFUSED: refusing silent failover from $0 local provider "${this.cfg.provider.id}" to metered cloud provider "${fb.config.id}".`,
                };
                break;
              }
            }
          }
        } else if (assistant) {
          s.messages.push({ role: 'assistant', content: assistant });
        }
        yield { type: 'done', content: assistant };
      } catch (err) {
        s.messages.length = priorMessageCount;
        const msg = err instanceof Error ? err.message : 'API runtime error';
        const primaryIsLocal =
          this.cfg.provider.id === 'ollama-local' ||
          this.cfg.provider.id === 'lmstudio-local' ||
          this.cfg.provider.id === 'unsloth-local';
        const blockedCloudFb =
          this.fallbacks.some(
            (fb) =>
              (this.cfg.localOnly || primaryIsLocal) &&
              fb.config.id !== 'ollama-local' &&
              fb.config.id !== 'lmstudio-local' &&
              fb.config.id !== 'unsloth-local' &&
              !this.cfg.allowCrossBillingFailover,
          );
        yield {
          type: 'error',
          content: blockedCloudFb
            ? `SILENT_BILLING_SWITCH_REFUSED: ${msg} (refusing silent failover from $0 local provider to metered cloud provider)`
            : msg,
        };
        yield { type: 'done' };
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
    const signal = this.cfg.workSignal?.();
    let assistantText = '';
    let loopCount = 0;
    const maxLoops = Math.max(1, this.cfg.maxToolTurns ?? 25);

    while (loopCount < maxLoops) {
      if (s.aborted || activeTurn.signal.aborted) {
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
      try {
        const request = { messages, tools };
        const runPrimary = () => this.cfg.guardedCompletion
          ? this.cfg.guardedCompletion(request, input => this.provider.complete(input))
          : this.provider.complete(request);
        try {
          result = await runPrimary();
        } catch (primaryErr) {
          if (!this.fallbacks.length || !isRetryableProviderError(primaryErr)) throw primaryErr;
          let recovered = false;
          let lastErr: unknown = primaryErr;
          const primaryIsLocal =
            this.cfg.provider.id === 'ollama-local' ||
            this.cfg.provider.id === 'lmstudio-local' ||
            this.cfg.provider.id === 'unsloth-local';
          for (const fb of this.fallbacks) {
            const fbIsLocal =
              fb.config.id === 'ollama-local' ||
              fb.config.id === 'lmstudio-local' ||
              fb.config.id === 'unsloth-local';
            if ((this.cfg.localOnly || primaryIsLocal) && !fbIsLocal && !this.cfg.allowCrossBillingFailover) {
              throw new Error(
                `SILENT_BILLING_SWITCH_REFUSED: refusing silent failover from $0 local provider "${this.cfg.provider.id}" to metered cloud provider "${fb.config.id}".`,
              );
            }
            yield { type: 'status', content: `Provider failover: ${this.cfg.provider.id} → ${fb.config.id} (${fb.config.model})` };
            const fbProfile = this.getResolvedHarnessProfile(fb.config.id);
            const fbTools = hasTools ? await buildToolsForProvider(this.cfg, fb.config.id, fbProfile, ctxMgr) : undefined;
            const fbReq = { messages, tools: fbTools };
            try {
              result = this.cfg.guardedCompletion
                ? await this.cfg.guardedCompletion(fbReq, input => fb.adapter.complete(input))
                : await fb.adapter.complete(fbReq);
              recovered = true;
              break;
            } catch (fbErr) {
              lastErr = fbErr;
            }
          }
          if (!recovered) throw lastErr;
        }
      } catch (err) {
        if (loopCount === 0) s.messages.length = priorMessageCount;
        finishActiveTurn();
        yield { type: 'error', content: err instanceof Error ? err.message : 'Provider execution error' };
        yield { type: 'done' };
        return;
      }

      if (s.aborted || signal?.aborted || activeTurn.signal.aborted) {
        finishActiveTurn();
        yield { type: 'error', content: 'aborted' };
        return;
      }

      s.meter.recordTurn(result?.usage);
      const meterLine = s.meter.formatLine();
      if (meterEnabled) {
        yield { type: 'status', content: meterLine };
      }

      const budgetCheck = s.meter.isOverBudget();
      if (budgetCheck.exceeded) {
        finishActiveTurn();
        yield { type: 'error', content: budgetCheck.reason ?? 'FinOps spend cap reached.' };
        yield { type: 'done', content: assistantText.trim() };
        return;
      }

      if (result.content) {
        assistantText += result.content;
        yield { type: 'output', content: result.content };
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
            signal: signal ?? activeTurn.signal,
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
