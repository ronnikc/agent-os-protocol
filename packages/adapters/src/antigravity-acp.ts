// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * First-Class Google Antigravity (`agy` / ACP) Runtime Adapter (`id: 'antigravity-agy'`,
 * Phase 44 Sprint 44.0.1).
 *
 * Official local integration for entitled Gemini 4 Neon (and Carbon/Hydrogen) accounts:
 * - Invokes the user's own local Google Antigravity CLI via official JSON-RPC 2.0 stdio ACP
 *   (`agy acp`) or headless streaming JSON (`agy -p --output-format stream-json`).
 * - Desktop-local ONLY: never scrapes web cookies or transfers local Google/Workspace sessions
 *   to Hosted cloud surfaces (refuses Hosted execution with `ANTIGRAVITY_DESKTOP_ONLY`).
 * - Explicitly separate from legacy `gemini-cli` (`@google/gemini-cli`) AND metered
 *   `GEMINI_API_KEY` (`gemini-compatible`) API billing — NEVER silently switches billing modes.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  PROVIDER_TRANSPARENCY_SCHEMA_VERSION,
  scanAndSanitizeUntrustedInput,
  type AgentProcessHandle,
  type AgentRuntimeAdapter,
  type DelegationChain,
  type DelegationRevocationRegistry,
  type ExecutionSurface,
  type McpServerConfig,
  type ProviderQuotaStatus,
  type ProviderTransparencyMetadata,
  type RuntimeDetectionResult,
  type RuntimeEvent,
  type RuntimeMessage,
  type StartAgentConfig,
  type ThinkingLevel,
} from '@agent-os-protocol/protocol-core';
import { AcpClientRuntimeAdapter, type AcpClientTransport, type AcpDelegatedTaskResult } from './acp-client-adapter.js';
import { probeCliVersion, resolveCliBinary } from './cli-probe.js';
import type { ChildLike, SpawnFn } from './codex-cli.js';
import { buildSanitizedToolEnv } from './local-tools.js';

export const ANTIGRAVITY_DESKTOP_ONLY_CODE = 'ANTIGRAVITY_DESKTOP_ONLY' as const;
export const ANTIGRAVITY_ENTITLEMENT_REQUIRED_CODE = 'ANTIGRAVITY_ENTITLEMENT_REQUIRED' as const;
export const ANTIGRAVITY_AUTH_REQUIRED_CODE = 'ANTIGRAVITY_AUTH_REQUIRED' as const;
export const ANTIGRAVITY_RATE_LIMITED_CODE = 'ANTIGRAVITY_RATE_LIMITED' as const;
export const ANTIGRAVITY_SILENT_FAILOVER_FORBIDDEN_CODE = 'SILENT_BILLING_SWITCH_REFUSED' as const;

export type AntigravityAccountTier =
  | 'personal-free-plus'
  | 'personal-ai-pro'
  | 'personal-ai-ultra'
  | 'workspace-starter'
  | 'workspace-team-standard'
  | 'workspace-team-premium'
  | 'workspace-payg'
  | 'enterprise-sso'
  | 'gcp-payg-enterprise'
  | 'unknown';

export interface AntigravityModelSpec {
  id: 'gemini-4-neon' | 'gemini-4-carbon' | 'gemini-4-hydrogen' | 'orchestrator';
  displayName: string;
  supportsThinkingLevels: readonly ThinkingLevel[];
  requiresPaidOrEntitledPlan: boolean;
  eligiblePlanSummary: string;
}

export const ANTIGRAVITY_OFFICIAL_MODELS: readonly AntigravityModelSpec[] = [
  {
    id: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    supportsThinkingLevels: ['low', 'medium', 'high', 'xhigh'],
    requiresPaidOrEntitledPlan: true,
    eligiblePlanSummary:
      'Paid Google AI Pro/Ultra, Google Workspace Team Standard/Premium, Workspace PAYG (gemini.admin.google.com), Enterprise SSO, or GCP PAYG / Gemini Enterprise.',
  },
  {
    id: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    supportsThinkingLevels: ['low', 'medium', 'high', 'xhigh'],
    requiresPaidOrEntitledPlan: true,
    eligiblePlanSummary:
      'Paid Google AI Pro/Ultra, Google Workspace Team Standard/Premium, Workspace PAYG, Enterprise SSO, or GCP PAYG / Gemini Enterprise.',
  },
  {
    id: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    supportsThinkingLevels: ['low', 'medium', 'high'],
    requiresPaidOrEntitledPlan: false,
    eligiblePlanSummary: 'Available on all Antigravity plans (including Free, Plus, and Starter Quota).',
  },
  {
    id: 'orchestrator',
    displayName: 'Antigravity Orchestrator',
    supportsThinkingLevels: ['low', 'medium', 'high', 'xhigh'],
    requiresPaidOrEntitledPlan: true,
    eligiblePlanSummary: 'Pairs Gemini 4 Neon/Carbon planner with Gemini 4 Hydrogen executor on entitled plans.',
  },
];

const ENTITLED_TIERS = new Set<AntigravityAccountTier>([
  'personal-ai-pro',
  'personal-ai-ultra',
  'workspace-team-standard',
  'workspace-team-premium',
  'workspace-payg',
  'enterprise-sso',
  'gcp-payg-enterprise',
]);

export function isAntigravityModelEntitledForTier(
  modelId: string,
  tier: AntigravityAccountTier,
): { entitled: boolean; reason?: string } {
  const spec = ANTIGRAVITY_OFFICIAL_MODELS.find((m) => m.id === modelId);
  if (!spec || !spec.requiresPaidOrEntitledPlan) return { entitled: true };
  if (tier === 'unknown') return { entitled: true }; // Verified at live `agy acp` session handshake
  if (ENTITLED_TIERS.has(tier)) return { entitled: true };
  return {
    entitled: false,
    reason: `${ANTIGRAVITY_ENTITLEMENT_REQUIRED_CODE}: "${modelId}" requires an entitled Antigravity plan (${spec.eligiblePlanSummary}). Current account tier "${tier}" receives Gemini 4 Hydrogen; never silently falling back to metered GEMINI_API_KEY or legacy gemini-cli.`,
  };
}

/** Resolve the official `agy` binary path. */
export function resolveAntigravityPath(): string {
  return resolveCliBinary('agy', 'agy.cmd');
}

export interface AntigravityCliProbeResult extends RuntimeDetectionResult {
  runtimeKind: 'local-acp';
  binary: string;
  acpSubcommand: readonly ['acp'];
  zeroSilentBillingSwitch: true;
}

export function probeAntigravityCli(options: { binPath?: string } = {}): AntigravityCliProbeResult {
  const path = options.binPath ?? resolveAntigravityPath();
  try {
    const version = probeCliVersion(path);
    return {
      installed: true,
      version,
      path,
      runtimeKind: 'local-acp',
      binary: path,
      acpSubcommand: ['acp'],
      zeroSilentBillingSwitch: true,
    };
  } catch {
    return {
      installed: false,
      path,
      runtimeKind: 'local-acp',
      binary: path,
      acpSubcommand: ['acp'],
      zeroSilentBillingSwitch: true,
      message:
        'Google Antigravity CLI (`agy`) not found in PATH. Install Google Antigravity and sign in locally (`agy acp --login`). Desktop-only; never falls back to legacy gemini-cli or GEMINI_API_KEY.',
    };
  }
}

export interface AntigravityStreamEvent {
  type?: string;
  session_id?: string;
  role?: 'user' | 'assistant' | 'model';
  content?: string;
  model?: string;
  tool_name?: string;
  tool_id?: string;
  parameters?: unknown;
  status?: string;
  output?: string;
  message?: string;
  code?: string;
  retry_after_iso?: string;
  error?: { code?: string; message?: string; retry_after_iso?: string };
  stats?: unknown;
}

export interface MappedAntigravityEvent {
  event: RuntimeEvent | null;
  sessionId?: string;
  quotaStatus?: ProviderQuotaStatus;
  terminal?: boolean;
}

export function classifyAntigravityQuotaStatus(
  codeOrMessage: string,
  retryAtIso?: string,
): ProviderQuotaStatus {
  const text = String(codeOrMessage ?? '').toLowerCase();
  if (/entitle|plan|upgrade|neon.*not available|quota.*starter/i.test(text)) {
    return 'entitlement-required';
  }
  if (/unauth|login|sign.?in|401|credential/i.test(text)) {
    return 'auth-required';
  }
  if (/rate.?limit|429|quota.?exceeded|resource_exhausted|too many requests/i.test(text)) {
    return `rate-limited (retry at ${retryAtIso ?? new Date(Date.now() + 60_000).toISOString()})`;
  }
  return 'unavailable';
}

export function mapAntigravityStreamEvent(evt: AntigravityStreamEvent): MappedAntigravityEvent {
  switch (evt.type) {
    case 'init':
      return {
        event: {
          type: 'status',
          content: 'antigravity session started',
          data: { session_id: evt.session_id, model: evt.model, zeroSilentBillingSwitch: true },
        },
        sessionId: evt.session_id,
      };
    case 'message':
      if (evt.role === 'user') return { event: null };
      if (typeof evt.content === 'string' && evt.content.length > 0) {
        return { event: { type: 'output', content: evt.content } };
      }
      return { event: null };
    case 'thought':
    case 'thinking':
      return typeof evt.content === 'string' && evt.content
        ? { event: { type: 'thinking', content: evt.content } }
        : { event: null };
    case 'tool_use':
      return {
        event: {
          type: 'tool_call',
          content: evt.tool_name ?? 'tool',
          data: { tool_id: evt.tool_id, tool_name: evt.tool_name, parameters: evt.parameters },
        },
      };
    case 'result':
      return {
        event: { type: 'status', content: 'turn complete', data: { usage: evt.stats } },
        terminal: true,
      };
    case 'error': {
      const rawMsg = evt.error?.message ?? evt.message ?? 'antigravity error';
      const rawCode = evt.error?.code ?? evt.code ?? '';
      const retryIso = evt.error?.retry_after_iso ?? evt.retry_after_iso;
      const quotaStatus = classifyAntigravityQuotaStatus(`${rawCode} ${rawMsg}`, retryIso);
      return {
        event: {
          type: 'error',
          content: rawMsg,
          data: { code: rawCode || undefined, quota_status: quotaStatus, zeroSilentBillingSwitch: true },
        },
        quotaStatus,
        terminal: true,
      };
    }
    default:
      return { event: null };
  }
}

export interface AntigravityAdapterOptions {
  binPath?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  transportMode?: 'acp' | 'headless-stream-json';
  surface?: ExecutionSurface;
  accountTier?: AntigravityAccountTier;
  /** Optional JSON-RPC 2.0 ACP transport (used by live `agy acp` stdio bridge or `[CI-FIXTURE]` tests). */
  acpTransport?: AcpClientTransport;
  /** Injected spawn for headless/CLI tests without requiring a global `agy` binary. */
  spawnFn?: SpawnFn;
}

interface AntigravitySession {
  cwd: string;
  systemPrompt?: string;
  env?: Record<string, string>;
  model: string;
  mcpServers?: Record<string, McpServerConfig>;
  queue: string[];
  sessionId?: string;
  aborted: boolean;
  child?: ChildLike;
  lastQuotaStatus: ProviderQuotaStatus;
}

export class AntigravityAcpAdapter implements AgentRuntimeAdapter {
  readonly id = 'antigravity-agy' as const;
  readonly label = 'Google Antigravity (agy / ACP)';
  readonly supportsInteractiveMode = true;
  readonly supportsHeadlessMode = true;
  readonly supportsJsonOutput = true;
  readonly supportsSessionResume = true;
  readonly supportsMcp = true;
  readonly zeroSilentBillingSwitch = true as const;

  private readonly sessions = new Map<string, AntigravitySession>();

  constructor(private readonly options: AntigravityAdapterOptions = {}) {}

  private assertDesktopSurface(): void {
    if (this.options.surface === 'hosted') {
      throw new Error(
        `${ANTIGRAVITY_DESKTOP_ONLY_CODE}: Google Antigravity (agy / ACP) runs strictly on Desktop using your local agy session. Hosted Web Panel uses owner-supplied BYOK API keys and never transfers Google/Workspace sessions to cloud.`,
      );
    }
  }

  async detect(): Promise<RuntimeDetectionResult> {
    if (this.options.surface === 'hosted') {
      return {
        installed: false,
        message: `${ANTIGRAVITY_DESKTOP_ONLY_CODE}: Desktop-only runtime (unavailable in Hosted Web Panel).`,
      };
    }
    return probeAntigravityCli({ binPath: this.options.binPath });
  }

  /** Build official `agy acp` stdio args or headless `agy -p --output-format stream-json` args. */
  buildArgs(session: { sessionId?: string; model?: string; mode?: 'acp' | 'headless-stream-json' }): string[] {
    const mode = session.mode ?? this.options.transportMode ?? 'headless-stream-json';
    if (mode === 'acp') {
      return ['acp'];
    }
    const args = ['-p', '', '--output-format', 'stream-json'];
    const model = session.model ?? this.options.model;
    if (model) args.push('--model', model);
    if (this.options.thinkingLevel) args.push('--thinking-level', this.options.thinkingLevel);
    if (session.sessionId) args.push('--resume', session.sessionId);
    return args;
  }

  async startAgent(config: StartAgentConfig): Promise<AgentProcessHandle> {
    this.assertDesktopSurface();
    const model = config.model ?? this.options.model ?? 'gemini-4-neon';
    if (this.options.accountTier) {
      const check = isAntigravityModelEntitledForTier(model, this.options.accountTier);
      if (!check.entitled) {
        throw new Error(check.reason);
      }
    }
    const id = randomUUID();
    this.sessions.set(id, {
      cwd: config.cwd,
      systemPrompt: config.systemPrompt,
      env: config.env,
      model,
      mcpServers: config.mcpServers,
      queue: [],
      sessionId: config.resumeSessionId,
      aborted: false,
      lastQuotaStatus: 'ready',
    });
    return { id, runtime: this.id };
  }

  async stopAgent(handle: AgentProcessHandle): Promise<void> {
    const s = this.sessions.get(handle.id);
    if (s) {
      s.aborted = true;
      if (s.child?.exitCode === null) s.child.kill('SIGTERM');
    }
    this.sessions.delete(handle.id);
  }

  async sendInput(handle: AgentProcessHandle, message: RuntimeMessage): Promise<void> {
    const s = this.sessions.get(handle.id);
    if (!s) throw new Error(`unknown antigravity session: ${handle.id}`);
    s.queue.push(message.content);
  }

  /**
   * Governed JSON-RPC 2.0 ACP delegation via `agy acp` reusing {@link AcpClientRuntimeAdapter}
   * (enforces DelegationChain scope/spend/revocation, sanitized env, and InboundPromptFirewall).
   */
  async delegateViaAcp(params: {
    agentDid: string;
    action: string;
    resource: string;
    prompt: string;
    model?: string;
    amountUsd?: number;
    delegationChain: DelegationChain;
    revocations?: DelegationRevocationRegistry;
    extraEnv?: Record<string, string | undefined>;
    transport?: AcpClientTransport;
  }): Promise<AcpDelegatedTaskResult & { quotaStatus: ProviderQuotaStatus; zeroSilentBillingSwitch: true }> {
    this.assertDesktopSurface();
    const model = params.model ?? this.options.model ?? 'gemini-4-neon';
    if (this.options.accountTier) {
      const ent = isAntigravityModelEntitledForTier(model, this.options.accountTier);
      if (!ent.entitled) {
        return {
          ok: false,
          code: ANTIGRAVITY_ENTITLEMENT_REQUIRED_CODE,
          error: ent.reason,
          quotaStatus: 'entitlement-required',
          zeroSilentBillingSwitch: true,
        };
      }
    }
    const transport = params.transport ?? this.options.acpTransport;
    if (!transport) {
      return {
        ok: false,
        code: 'ANTIGRAVITY_ACP_TRANSPORT_UNAVAILABLE',
        error: 'No active `agy acp` stdio transport supplied.',
        quotaStatus: 'unavailable',
        zeroSilentBillingSwitch: true,
      };
    }

    const wrappedTransport: AcpClientTransport = {
      async send(method, reqParams) {
        return transport.send(method, {
          ...reqParams,
          ...(method === 'session/new' || method === 'session/prompt' ? { model } : {}),
        });
      },
    };
    const acp = new AcpClientRuntimeAdapter({ agentDid: params.agentDid, transport: wrappedTransport });
    try {
      const res = await acp.delegateTask({
        action: params.action,
        resource: params.resource,
        prompt: params.prompt,
        amountUsd: params.amountUsd,
        delegationChain: params.delegationChain,
        revocations: params.revocations,
        extraEnv: params.extraEnv,
      });
      return { ...res, quotaStatus: res.ok ? 'ready' : 'unavailable', zeroSilentBillingSwitch: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const retryMatch = msg.match(/retry.?at[:=\s]+([0-9TZ:.-]+)/i);
      const quotaStatus = classifyAntigravityQuotaStatus(msg, retryMatch?.[1]);
      return {
        ok: false,
        code:
          quotaStatus === 'entitlement-required'
            ? ANTIGRAVITY_ENTITLEMENT_REQUIRED_CODE
            : quotaStatus === 'auth-required'
              ? ANTIGRAVITY_AUTH_REQUIRED_CODE
              : quotaStatus.startsWith('rate-limited')
                ? ANTIGRAVITY_RATE_LIMITED_CODE
                : 'ANTIGRAVITY_ACP_ERROR',
        error: `${msg} (No silent fallback to legacy gemini-cli or metered GEMINI_API_KEY.)`,
        quotaStatus,
        zeroSilentBillingSwitch: true,
      };
    }
  }

  async *readOutput(handle: AgentProcessHandle): AsyncIterable<RuntimeEvent> {
    const s = this.sessions.get(handle.id);
    if (!s) {
      yield { type: 'error', content: `unknown antigravity session: ${handle.id}` };
      return;
    }
    const next = s.queue.shift();
    if (next === undefined) {
      yield { type: 'done' };
      return;
    }

    const prompt = s.systemPrompt ? `${s.systemPrompt}\n\n${next}` : next;

    // Path 1: Direct JSON-RPC 2.0 ACP transport (`agy acp`)
    if (this.options.acpTransport) {
      try {
        await this.options.acpTransport.send('initialize', {
          clientInfo: { name: 'agent-os-protocol', version: '6.6.0' },
          protocolVersion: '2025-03-01',
        });
        const created = await this.options.acpTransport.send('session/new', {
          model: s.model,
          ...(this.options.thinkingLevel ? { thinkingLevel: this.options.thinkingLevel } : {}),
        });
        s.sessionId = String(created.sessionId ?? s.sessionId ?? `agy_${randomUUID().slice(0, 8)}`);
        yield {
          type: 'status',
          content: 'antigravity acp session started',
          data: { session_id: s.sessionId, model: s.model, zeroSilentBillingSwitch: true },
        };
        const response = await this.options.acpTransport.send('session/prompt', {
          sessionId: s.sessionId,
          model: s.model,
          prompt,
        });
        if (s.aborted) {
          yield { type: 'error', content: 'aborted' };
          return;
        }
        const rawText = typeof response.output === 'string' ? response.output : JSON.stringify(response.output ?? response);
        const sanitized = scanAndSanitizeUntrustedInput(rawText, { source: 'antigravity-agy:acp' });
        yield { type: 'output', content: sanitized.sanitizedText };
        yield { type: 'done', content: sanitized.sanitizedText };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const quotaStatus = classifyAntigravityQuotaStatus(msg);
        s.lastQuotaStatus = quotaStatus;
        yield {
          type: 'error',
          content: msg,
          data: { quota_status: quotaStatus, zeroSilentBillingSwitch: true },
        };
        yield { type: 'done' };
      }
      return;
    }

    // Path 2: Official headless `agy -p --output-format stream-json`
    const bin = this.options.binPath ?? resolveAntigravityPath();
    const args = this.buildArgs({ sessionId: s.sessionId, model: s.model, mode: 'headless-stream-json' });
    const spawnFn: SpawnFn = this.options.spawnFn ?? (spawn as unknown as SpawnFn);
    const sanitizedEnv = buildSanitizedToolEnv({ ...process.env, ...s.env });
    const child = spawnFn(bin, args, {
      cwd: s.cwd,
      env: sanitizedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    s.child = child;
    child.stdin?.write(prompt);
    child.stdin?.end();

    let stderr = '';
    child.stderr?.on('data', (d: Buffer | string) => {
      stderr += d.toString();
    });

    let sawError = false;
    if (child.stdout) {
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      try {
        for await (const line of rl) {
          if (s.aborted) {
            yield { type: 'error', content: 'aborted' };
            return;
          }
          const trimmed = line.trim();
          if (!trimmed) continue;
          let evt: AntigravityStreamEvent;
          try {
            evt = JSON.parse(trimmed) as AntigravityStreamEvent;
          } catch {
            continue;
          }
          const mapped = mapAntigravityStreamEvent(evt);
          if (mapped.sessionId) s.sessionId = mapped.sessionId;
          if (mapped.quotaStatus) s.lastQuotaStatus = mapped.quotaStatus;
          if (mapped.event) {
            if (mapped.event.type === 'error') sawError = true;
            yield mapped.event;
          }
        }
      } finally {
        rl.close();
      }
    }

    const code = child.exitCode !== null ? child.exitCode : await new Promise<number>((r) => child.on('close', (c) => r(c ?? 0)));
    s.child = undefined;
    if (code !== 0 && !sawError) {
      const errText = stderr.trim() || `agy exited with code ${code}`;
      const quotaStatus = classifyAntigravityQuotaStatus(errText);
      s.lastQuotaStatus = quotaStatus;
      yield {
        type: 'error',
        content: errText,
        data: { quota_status: quotaStatus, zeroSilentBillingSwitch: true },
      };
    }
    yield { type: 'done' };
  }
}

export function getAntigravityTransparency(options: {
  installed?: boolean;
  modelId?: string;
  quotaStatus?: ProviderQuotaStatus;
  surface?: ExecutionSurface;
} = {}): ProviderTransparencyMetadata {
  const hosted = options.surface === 'hosted';
  return {
    schemaVersion: PROVIDER_TRANSPARENCY_SCHEMA_VERSION,
    provider_id: 'antigravity-agy',
    runtime_kind: 'local-acp',
    auth_mode: hosted || options.installed === false ? 'unavailable (not configured)' : 'antigravity-account (entitled-plan)',
    billing_mode: 'antigravity-account (entitled-plan · Pro/Ultra/Workspace Team/PAYG/Enterprise)',
    model_id: options.modelId || 'gemini-4-neon',
    discovery_source: 'local-probe',
    data_boundary: 'local-device-only',
    quota_status: hosted ? 'unavailable' : (options.quotaStatus ?? (options.installed ? 'ready' : 'unavailable')),
    hosted_supported: false,
    desktop_supported: true,
    zero_silent_billing_switch: true,
  };
}

export const antigravityAcpAdapter = new AntigravityAcpAdapter();
