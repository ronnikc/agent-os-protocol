// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * First-Class Google Antigravity (`agy` / ACP) Runtime Adapter (`id: 'antigravity-agy'`,
 * Phase 44 Sprint 44.0.1 + 44.0.5 Remediation).
 *
 * Official local integration for entitled Gemini 4 Neon (and Carbon/Hydrogen/Orchestrator) accounts:
 * - Implements the REAL `agy acp` subprocess stdio JSON-RPC 2.0 lifecycle (`StdioAcpProcessTransport`):
 *   - Spawns `agy acp` once per session, runs `initialize` ONCE, creates (`session/new`) or resumes
 *     (`session/load`) a persistent session with `cwd`, `model`, `effort`, and configured `mcpServers`,
 *     and reuses that exact live session across turns without re-initializing.
 *   - Handles bidirectional server→client `session/request_permission` requests through an explicit
 *     fail-closed permission negotiator, streams real-time `session/update` notifications, sends
 *     `session/cancel` on abort/stop, and surfaces clean diagnostics on subprocess errors/exits.
 * - Also supports official headless streaming JSON (`agy -p --output-format stream-json --effort ...
 *   --conversation <id>`) matching `https://antigravity.google/docs/cli/reference.md` and `headless.md`.
 * - Desktop-local ONLY: never scrapes web cookies or transfers local Google/Workspace sessions to
 *   Hosted cloud surfaces (refuses Hosted execution with `ANTIGRAVITY_DESKTOP_ONLY`).
 * - Explicitly separate from legacy `gemini-cli` (`@google/gemini-cli`) AND metered `GEMINI_API_KEY`
 *   (`gemini-compatible`) API billing — NEVER silently switches billing modes.
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import {
  PROVIDER_TRANSPARENCY_SCHEMA_VERSION,
  scanAndSanitizeUntrustedInput,
  verifyDelegationChain,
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
    eligiblePlanSummary: 'Pairs Gemini 4 Neon/Carbon planner with Gemini 4 Hydrogen/Helium executor on entitled plans.',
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
  if (tier === 'unknown') return { entitled: true };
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
  authStatus: 'authenticated' | 'auth-required' | 'unavailable';
  zeroSilentBillingSwitch: true;
}

export function probeAntigravityCli(options: { binPath?: string; checkLoginStatus?: boolean } = {}): AntigravityCliProbeResult {
  const binPath = options.binPath ?? resolveAntigravityPath();
  try {
    const version = probeCliVersion(binPath);
    let authStatus: AntigravityCliProbeResult['authStatus'] = 'auth-required';
    if (options.checkLoginStatus !== false) {
      try {
        execFileSync(binPath, ['login', '--status'], { stdio: 'pipe', windowsHide: true, timeout: 3_000 });
        authStatus = 'authenticated';
      } catch {
        authStatus = 'auth-required';
      }
    }
    return {
      installed: true,
      version,
      path: binPath,
      runtimeKind: 'local-acp',
      binary: binPath,
      acpSubcommand: ['acp'],
      authStatus,
      zeroSilentBillingSwitch: true,
    };
  } catch {
    return {
      installed: false,
      path: binPath,
      runtimeKind: 'local-acp',
      binary: binPath,
      acpSubcommand: ['acp'],
      authStatus: 'unavailable',
      zeroSilentBillingSwitch: true,
      message:
        'Google Antigravity CLI (`agy`) not found in PATH. Install Google Antigravity and sign in locally (`agy login` or `agy acp --login`). Desktop-only; never falls back to legacy gemini-cli or GEMINI_API_KEY.',
    };
  }
}

export interface AntigravityPermissionRequest {
  sessionId?: string;
  toolCallId?: string;
  toolName?: string;
  title?: string;
  kind?: string;
  options?: Array<{ optionId: string; name?: string; kind?: string }>;
  rawParams: Record<string, unknown>;
}

export interface AntigravityPermissionDecision {
  outcome: 'selected' | 'cancelled';
  optionId?: string;
  reason?: string;
}

export type AntigravityPermissionHandler = (
  req: AntigravityPermissionRequest,
) => Promise<AntigravityPermissionDecision> | AntigravityPermissionDecision;

/**
 * Default fail-closed ACP permission handler: denies mutating/elevated tool permission requests
 * unless the caller explicitly configures a governed permission handler.
 */
export const defaultFailClosedAcpPermissionHandler: AntigravityPermissionHandler = (req) => {
  const rejectOpt = req.options?.find((o) => /reject|deny/i.test(String(o.kind ?? o.optionId ?? o.name ?? '')));
  if (rejectOpt) {
    return { outcome: 'selected', optionId: rejectOpt.optionId, reason: 'Default fail-closed ACP permission policy.' };
  }
  return { outcome: 'cancelled', reason: 'Default fail-closed ACP permission policy denied tool execution.' };
};

export interface AcpJsonRpcMessage {
  jsonrpc?: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

/**
 * Genuine bidirectional newline-delimited JSON-RPC 2.0 stdio transport driving the real
 * `agy acp` subprocess (persistent across turns, handles `session/update` notifications,
 * negotiates `session/request_permission` callbacks, supports `session/cancel`, and cleanly
 * propagates subprocess error/exit termination).
 */
export class StdioAcpProcessTransport implements AcpClientTransport {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly rl: ReadlineInterface | null;
  private stderrBuf = '';
  private closed = false;
  private readonly notificationListeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  private permissionHandler: AntigravityPermissionHandler;

  constructor(
    private readonly child: ChildLike,
    options: {
      permissionHandler?: AntigravityPermissionHandler;
      requestTimeoutMs?: number;
    } = {},
  ) {
    this.permissionHandler = options.permissionHandler ?? defaultFailClosedAcpPermissionHandler;
    this.requestTimeoutMs = Math.max(2_000, options.requestTimeoutMs ?? 120_000);

    child.stderr?.on('data', (d: Buffer | string) => {
      this.stderrBuf += d.toString();
      if (this.stderrBuf.length > 16_384) this.stderrBuf = this.stderrBuf.slice(-16_384);
    });
    // Prevent uncaught EPIPE crashes if the agy subprocess exits mid-write.
    child.stdin?.on('error', () => {
      this.closed = true;
    });

    this.rl = child.stdout ? createInterface({ input: child.stdout, crlfDelay: Infinity }) : null;
    this.rl?.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: AcpJsonRpcMessage;
      try {
        msg = JSON.parse(trimmed) as AcpJsonRpcMessage;
      } catch {
        return;
      }
      void this.handleIncoming(msg);
    });

    (child as unknown as { on?: (event: string, listener: (arg: unknown) => void) => void }).on?.('error', (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.failAllPending(new Error(`agy acp subprocess error: ${msg}`));
    });
    child.on('close', (code) => {
      this.closed = true;
      const tail = this.stderrBuf.trim();
      this.failAllPending(
        new Error(`agy acp subprocess exited (code=${String(code)})${tail ? `: ${tail.slice(0, 400)}` : ''}`),
      );
    });
  }

  private readonly requestTimeoutMs: number;

  setPermissionHandler(handler: AntigravityPermissionHandler): void {
    this.permissionHandler = handler;
  }

  onNotification(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  isClosed(): boolean {
    return this.closed || this.child.exitCode !== null;
  }

  private failAllPending(err: Error): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin) {
      throw new Error('agy acp stdio transport is closed.');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private safeWriteJson(payload: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin) return;
    try {
      this.writeJson(payload);
    } catch {
      // Transport closed concurrently while handling an incoming server request.
    }
  }

  private async handleIncoming(msg: AcpJsonRpcMessage): Promise<void> {
    // 1. Response to our outgoing request
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(Number(msg.id));
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(Number(msg.id));
      if (msg.error) {
        const detail = msg.error.message || JSON.stringify(msg.error);
        const err = new Error(detail) as Error & { rpcCode?: number; rpcData?: unknown };
        err.rpcCode = msg.error.code;
        err.rpcData = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve((msg.result && typeof msg.result === 'object' ? msg.result : { output: msg.result }) as Record<string, unknown>);
      }
      return;
    }

    // 2. Server -> Client JSON-RPC request (e.g. `session/request_permission`)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        const params = msg.params ?? {};
        const toolCall = (params.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {}) as Record<string, unknown>;
        const permReq: AntigravityPermissionRequest = {
          sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined,
          toolCallId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined,
          toolName: typeof toolCall.title === 'string' ? toolCall.title : typeof params.toolName === 'string' ? params.toolName : undefined,
          title: typeof toolCall.title === 'string' ? toolCall.title : undefined,
          kind: typeof toolCall.kind === 'string' ? toolCall.kind : undefined,
          options: Array.isArray(params.options) ? (params.options as AntigravityPermissionRequest['options']) : undefined,
          rawParams: params,
        };
        try {
          const decision = await this.permissionHandler(permReq);
          const result =
            decision.outcome === 'selected' && decision.optionId
              ? { outcome: { outcome: 'selected', optionId: decision.optionId } }
              : { outcome: { outcome: 'cancelled' } };
          this.safeWriteJson({ jsonrpc: '2.0', id: msg.id, result });
        } catch (err) {
          this.safeWriteJson({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          });
        }
        return;
      }
      // Refuse unsupported server-to-client RPC methods fail-closed
      this.safeWriteJson({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not supported by Agent OS ACP client: ${msg.method}` },
      });
      return;
    }

    // 3. Server -> Client JSON-RPC notification (e.g. `session/update`)
    if (typeof msg.method === 'string') {
      const params = msg.params ?? {};
      for (const listener of this.notificationListeners) {
        try {
          listener(msg.method, params);
        } catch {
          // isolate listener errors
        }
      }
    }
  }

  send(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.isClosed()) {
      return Promise.reject(new Error(`agy acp subprocess is not running (${this.stderrBuf.trim() || 'closed'}).`));
    }
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolveRes, rejectRes) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRes(new Error(`agy acp JSON-RPC request "${method}" timed out after ${this.requestTimeoutMs}ms.`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve: resolveRes, reject: rejectRes, timer });
      try {
        this.writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectRes(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.isClosed()) return;
    try {
      this.writeJson({ jsonrpc: '2.0', method, params });
    } catch {
      // ignore on shutdown
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const waitClose =
      this.child.exitCode === null
        ? new Promise<void>((resolveWait) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              resolveWait();
            };
            const timer = setTimeout(() => {
              try {
                this.child.kill('SIGKILL');
              } catch {
                // ignore
              }
              finish();
            }, 500);
            this.child.on('close', finish);
          })
        : Promise.resolve();
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    if (this.child.exitCode === null) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.failAllPending(new Error('agy acp transport closed'));
    await waitClose;
  }
}

export interface AntigravityStreamEvent {
  /** Legacy normalized event type OR official `agy -p --output-format stream-json` `event` field. */
  type?: string;
  event?: 'init' | 'step_update' | 'result' | 'error';
  session_id?: string;
  conversation_id?: string;
  role?: 'user' | 'assistant' | 'model';
  content?: string;
  response?: string;
  model?: string;
  tool_name?: string;
  tool_id?: string;
  parameters?: unknown;
  status?: string;
  output?: string;
  message?: string;
  code?: string;
  retry_after_iso?: string;
  init?: { cwd?: string; tools?: string[]; permission_mode?: string; model?: string };
  step_update?: {
    conversation_id?: string;
    step_index?: number;
    state?: string;
    step_type?: string;
    text_delta?: string;
    thought_delta?: string;
    tool_name?: string;
    tool_id?: string;
    parameters?: unknown;
  };
  error?: string | { code?: string; message?: string; retry_after_iso?: string };
  usage?: unknown;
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
  const kind = evt.event ?? evt.type;
  const sessionId = evt.conversation_id ?? evt.session_id ?? evt.step_update?.conversation_id;

  // Official `agy -p --output-format stream-json` `step_update` envelope
  if (kind === 'step_update' && evt.step_update) {
    const su = evt.step_update;
    if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
      return { event: { type: 'output', content: su.text_delta }, sessionId };
    }
    if ((su.step_type === 'thinking' || su.step_type === 'thought') && typeof (su.thought_delta ?? su.text_delta) === 'string') {
      const t = su.thought_delta ?? su.text_delta ?? '';
      return t ? { event: { type: 'thinking', content: t }, sessionId } : { event: null, sessionId };
    }
    if (su.step_type === 'tool_call' || su.tool_name) {
      return {
        event: {
          type: 'tool_call',
          content: su.tool_name ?? 'tool',
          data: { tool_id: su.tool_id, tool_name: su.tool_name, parameters: su.parameters, state: su.state },
        },
        sessionId,
      };
    }
    return { event: null, sessionId };
  }

  switch (kind) {
    case 'init':
      return {
        event: {
          type: 'status',
          content: 'antigravity session started',
          data: {
            session_id: sessionId,
            model: evt.model ?? evt.init?.model,
            permission_mode: evt.init?.permission_mode,
            zeroSilentBillingSwitch: true,
          },
        },
        sessionId,
      };
    case 'message':
      if (evt.role === 'user') return { event: null, sessionId };
      if (typeof evt.content === 'string' && evt.content.length > 0) {
        return { event: { type: 'output', content: evt.content }, sessionId };
      }
      return { event: null, sessionId };
    case 'thought':
    case 'thinking':
      return typeof evt.content === 'string' && evt.content
        ? { event: { type: 'thinking', content: evt.content }, sessionId }
        : { event: null, sessionId };
    case 'tool_use':
      return {
        event: {
          type: 'tool_call',
          content: evt.tool_name ?? 'tool',
          data: { tool_id: evt.tool_id, tool_name: evt.tool_name, parameters: evt.parameters },
        },
        sessionId,
      };
    case 'result': {
      if (evt.status && evt.status.toUpperCase() !== 'SUCCESS' && evt.status.toLowerCase() !== 'ok') {
        const rawErr = typeof evt.error === 'string' ? evt.error : evt.error?.message ?? `antigravity status ${evt.status}`;
        const retryIso = typeof evt.error === 'object' ? evt.error?.retry_after_iso : evt.retry_after_iso;
        const quotaStatus = classifyAntigravityQuotaStatus(rawErr, retryIso);
        return {
          event: {
            type: 'error',
            content: rawErr,
            data: { status: evt.status, quota_status: quotaStatus, zeroSilentBillingSwitch: true },
          },
          sessionId,
          quotaStatus,
          terminal: true,
        };
      }
      return {
        event: { type: 'status', content: 'turn complete', data: { usage: evt.usage ?? evt.stats } },
        sessionId,
        terminal: true,
      };
    }
    case 'error': {
      const rawMsg =
        typeof evt.error === 'string'
          ? evt.error
          : (evt.error?.message ?? evt.message ?? 'antigravity error');
      const rawCode = (typeof evt.error === 'object' ? evt.error?.code : undefined) ?? evt.code ?? '';
      const retryIso = (typeof evt.error === 'object' ? evt.error?.retry_after_iso : undefined) ?? evt.retry_after_iso;
      const quotaStatus = classifyAntigravityQuotaStatus(`${rawCode} ${rawMsg}`, retryIso);
      return {
        event: {
          type: 'error',
          content: rawMsg,
          data: { code: rawCode || undefined, quota_status: quotaStatus, zeroSilentBillingSwitch: true },
        },
        sessionId,
        quotaStatus,
        terminal: true,
      };
    }
    default:
      return { event: null, sessionId };
  }
}

export interface AntigravityAdapterOptions {
  binPath?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  /** Defaults to official `'acp'` (`agy acp` stdio JSON-RPC 2.0); explicit `'headless-stream-json'` uses `agy -p --output-format stream-json`. */
  transportMode?: 'acp' | 'headless-stream-json';
  surface?: ExecutionSurface;
  accountTier?: AntigravityAccountTier;
  /** Optional injected ACP transport (unit tests); when omitted in `acp` mode, spawns real `agy acp` stdio subprocess! */
  acpTransport?: AcpClientTransport;
  /** Permission handler for server->client `session/request_permission` calls (defaults to fail-closed deny). */
  permissionHandler?: AntigravityPermissionHandler;
  /** Injected spawn for subprocess tests without requiring a global `agy` binary. */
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
  resumeSessionId?: string;
  initialized: boolean;
  sessionEstablished: boolean;
  stdioTransport?: StdioAcpProcessTransport;
  aborted: boolean;
  child?: ChildLike;
  lastQuotaStatus: ProviderQuotaStatus;
}

function serializeMcpServersForAcp(
  mcpServers?: Record<string, McpServerConfig>,
): Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }> {
  if (!mcpServers) return [];
  const out: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }> = [];
  for (const [name, cfg] of Object.entries(mcpServers)) {
    if (!cfg || typeof cfg.command !== 'string' || !cfg.command.trim()) continue;
    const envArr = Object.entries(cfg.env ?? {}).map(([k, v]) => ({ name: k, value: String(v) }));
    out.push({
      name,
      command: cfg.command,
      args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
      env: envArr,
    });
  }
  return out;
}

function extractAcpOutputText(response: Record<string, unknown>): string {
  if (typeof response.output === 'string') return response.output;
  if (typeof response.text === 'string') return response.text;
  if (Array.isArray(response.content)) {
    const joined = (response.content as Array<{ text?: string }>)
      .map((c) => (typeof c?.text === 'string' ? c.text : ''))
      .join('');
    if (joined) return joined;
  }
  return '';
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

  /**
   * Build official `agy acp` stdio args OR official headless `agy -p --output-format stream-json`
   * args matching `https://antigravity.google/docs/cli/reference.md` (`--effort`, `--conversation`).
   */
  buildArgs(session: { sessionId?: string; model?: string; mode?: 'acp' | 'headless-stream-json' }): string[] {
    const mode = session.mode ?? this.options.transportMode ?? 'acp';
    if (mode === 'acp') {
      return ['acp'];
    }
    const args = ['-p', '', '--output-format', 'stream-json'];
    const model = session.model ?? this.options.model;
    if (model) args.push('--model', model);
    if (this.options.thinkingLevel) {
      const effort = this.options.thinkingLevel === 'xhigh' ? 'max' : this.options.thinkingLevel;
      args.push('--effort', effort);
    }
    if (session.sessionId) args.push('--conversation', session.sessionId);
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
      resumeSessionId: config.resumeSessionId,
      initialized: false,
      sessionEstablished: false,
      aborted: false,
      lastQuotaStatus: 'ready',
    });
    return { id, runtime: this.id };
  }

  async stopAgent(handle: AgentProcessHandle): Promise<void> {
    const s = this.sessions.get(handle.id);
    if (s) {
      s.aborted = true;
      if (s.stdioTransport && !s.stdioTransport.isClosed()) {
        if (s.sessionId) {
          s.stdioTransport.notify('session/cancel', { sessionId: s.sessionId });
        }
        await s.stdioTransport.close();
      } else if (s.child?.exitCode === null) {
        s.child.kill('SIGTERM');
      }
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
    cwd?: string;
    mcpServers?: Record<string, McpServerConfig>;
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

    const injectedTransport = params.transport ?? this.options.acpTransport;
    if (injectedTransport) {
      const wrappedTransport: AcpClientTransport = {
        async send(method, reqParams) {
          return injectedTransport.send(method, {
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

    // Real `agy acp` stdio subprocess path: verify DelegationChain BEFORE spawning, then speak
    // the genuine ACP JSON-RPC 2.0 wire contract (`protocolVersion: 1`, `clientCapabilities`,
    // `cwd` + `mcpServers`, `ContentBlock[]` prompt, and `session/update` notification capture).
    let origin: string | undefined;
    if (/^https?:\/\//i.test(params.resource)) {
      try {
        origin = new URL(params.resource).origin;
      } catch {
        origin = undefined;
      }
    }
    const chainCheck = verifyDelegationChain(params.delegationChain, {
      expectedDelegateDid: params.agentDid,
      revocations: params.revocations,
      action: params.action,
      origin,
      amountUsd: params.amountUsd,
    });
    if (!chainCheck.valid) {
      return {
        ok: false,
        code: chainCheck.code,
        error: chainCheck.reason,
        quotaStatus: 'unavailable',
        zeroSilentBillingSwitch: true,
      };
    }

    const cwd = params.cwd ?? process.cwd();
    const bin = this.options.binPath ?? resolveAntigravityPath();
    const spawnFn: SpawnFn = this.options.spawnFn ?? (spawn as unknown as SpawnFn);
    const sanitizedEnv = buildSanitizedToolEnv({ ...process.env, ...(params.extraEnv ?? {}) });
    const child = spawnFn(bin, ['acp'], {
      cwd,
      env: sanitizedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const ephemeralStdio = new StdioAcpProcessTransport(child, {
      permissionHandler: this.options.permissionHandler,
    });
    const streamedChunks: string[] = [];
    const unsubscribe = ephemeralStdio.onNotification((method, notifParams) => {
      if (method !== 'session/update') return;
      const upd = (notifParams.update && typeof notifParams.update === 'object' ? notifParams.update : notifParams) as Record<string, unknown>;
      const kind = String(upd.sessionUpdate ?? upd.type ?? '');
      const contentObj = upd.content as { text?: string } | string | undefined;
      const text = typeof contentObj === 'string' ? contentObj : typeof contentObj?.text === 'string' ? contentObj.text : '';
      if (kind === 'agent_message_chunk' && text) streamedChunks.push(text);
    });

    try {
      await ephemeralStdio.send('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'agent-os-protocol', version: '6.6.0' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      });
      const effort = this.options.thinkingLevel === 'xhigh' ? 'max' : this.options.thinkingLevel;
      const created = await ephemeralStdio.send('session/new', {
        cwd,
        mcpServers: serializeMcpServersForAcp(params.mcpServers),
        model,
        ...(effort ? { effort } : {}),
        agentId: params.agentDid,
        rootHumanDid: chainCheck.rootHumanDid,
        delegationChainDigest: chainCheck.chainDigest,
      });
      const sessionId = String(created.sessionId ?? `agy_${randomUUID().slice(0, 8)}`);
      streamedChunks.length = 0;

      const promptRes = await ephemeralStdio.send('session/prompt', {
        sessionId,
        model,
        prompt: [{ type: 'text', text: params.prompt }],
      });
      const directText = extractAcpOutputText(promptRes);
      const rawText = directText || streamedChunks.join('') || JSON.stringify(promptRes);
      const fw = scanAndSanitizeUntrustedInput(rawText, { source: `acp:${params.agentDid}` });
      return {
        ok: true,
        sessionId,
        rootHumanDid: chainCheck.rootHumanDid,
        delegationChainDigest: chainCheck.chainDigest,
        sanitizedOutput: fw.sanitizedText,
        firewallRisk: fw.risk,
        sanitizedEnvKeys: Object.keys(sanitizedEnv),
        quotaStatus: 'ready',
        zeroSilentBillingSwitch: true,
      };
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
    } finally {
      unsubscribe();
      await ephemeralStdio.close();
    }
  }

  private ensureStdioAcpTransport(s: AntigravitySession): StdioAcpProcessTransport {
    if (s.stdioTransport && !s.stdioTransport.isClosed()) {
      return s.stdioTransport;
    }
    const bin = this.options.binPath ?? resolveAntigravityPath();
    const spawnFn: SpawnFn = this.options.spawnFn ?? (spawn as unknown as SpawnFn);
    const sanitizedEnv = buildSanitizedToolEnv({ ...process.env, ...s.env });
    const child = spawnFn(bin, ['acp'], {
      cwd: s.cwd,
      env: sanitizedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    s.child = child;
    s.initialized = false;
    s.sessionEstablished = false;
    s.stdioTransport = new StdioAcpProcessTransport(child, {
      permissionHandler: this.options.permissionHandler,
    });
    return s.stdioTransport;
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

    const mode = this.options.transportMode ?? 'acp';
    const prompt = !s.sessionEstablished && s.systemPrompt ? `${s.systemPrompt}\n\n${next}` : next;

    // Path 1 (Default): Persistent JSON-RPC 2.0 ACP session (`agy acp` stdio subprocess OR injected transport)
    if (mode === 'acp' || this.options.acpTransport) {
      const transport: AcpClientTransport = this.options.acpTransport ?? this.ensureStdioAcpTransport(s);
      const streamedUpdates: RuntimeEvent[] = [];
      let unsubscribe: (() => void) | null = null;
      if (transport instanceof StdioAcpProcessTransport) {
        unsubscribe = transport.onNotification((method, params) => {
          if (method !== 'session/update') return;
          const upd = (params.update && typeof params.update === 'object' ? params.update : params) as Record<string, unknown>;
          const kind = String(upd.sessionUpdate ?? upd.type ?? '');
          const contentObj = upd.content as { text?: string } | string | undefined;
          const text = typeof contentObj === 'string' ? contentObj : typeof contentObj?.text === 'string' ? contentObj.text : '';
          if (kind === 'agent_message_chunk' && text) {
            streamedUpdates.push({ type: 'output', content: text });
          } else if (kind === 'agent_thought_chunk' && text) {
            streamedUpdates.push({ type: 'thinking', content: text });
          } else if (kind === 'tool_call' || kind === 'tool_call_update') {
            streamedUpdates.push({
              type: 'tool_call',
              content: String(upd.title ?? upd.toolName ?? 'tool'),
              data: upd,
            });
          }
        });
      }

      try {
        // Initialize ONCE per transport lifecycle (never re-initialize on turn 2+!)
        if (!s.initialized) {
          await transport.send('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'agent-os-protocol', version: '6.6.0' },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          });
          s.initialized = true;
        }

        // Create OR resume session ONCE per handle (persistent session continuity!)
        if (!s.sessionEstablished) {
          const mcpServers = serializeMcpServersForAcp(s.mcpServers);
          const effort = this.options.thinkingLevel === 'xhigh' ? 'max' : this.options.thinkingLevel;
          if (s.resumeSessionId) {
            const loaded = await transport.send('session/load', {
              sessionId: s.resumeSessionId,
              cwd: s.cwd,
              mcpServers,
              model: s.model,
              ...(effort ? { effort } : {}),
            });
            s.sessionId = String(loaded.sessionId ?? s.resumeSessionId);
          } else {
            const created = await transport.send('session/new', {
              cwd: s.cwd,
              mcpServers,
              model: s.model,
              ...(effort ? { effort } : {}),
            });
            s.sessionId = String(created.sessionId ?? s.sessionId ?? `agy_${randomUUID().slice(0, 8)}`);
          }
          s.sessionEstablished = true;
          // Discard any historical `session/update` replay notifications emitted during `session/load`
          // so prior turns are never re-emitted as the current turn's output!
          streamedUpdates.length = 0;
          yield {
            type: 'status',
            content: 'antigravity acp session established',
            data: { session_id: s.sessionId, model: s.model, resumed: Boolean(s.resumeSessionId), zeroSilentBillingSwitch: true },
          };
        }

        const response = await transport.send('session/prompt', {
          sessionId: s.sessionId,
          model: s.model,
          prompt: [{ type: 'text', text: prompt }],
        });
        if (s.aborted) {
          yield { type: 'error', content: 'aborted' };
          return;
        }
        const sanitizedChunks: string[] = [];
        for (const ev of streamedUpdates) {
          if (ev.type === 'output' && ev.content) {
            const sanitized = scanAndSanitizeUntrustedInput(ev.content, { source: 'antigravity-agy:acp' });
            sanitizedChunks.push(sanitized.sanitizedText);
            yield { type: 'output', content: sanitized.sanitizedText };
          } else {
            yield ev;
          }
        }
        const directText = extractAcpOutputText(response);
        if (directText) {
          const sanitized = scanAndSanitizeUntrustedInput(directText, { source: 'antigravity-agy:acp' });
          yield { type: 'output', content: sanitized.sanitizedText };
          yield { type: 'done', content: sanitized.sanitizedText };
        } else {
          // Sanitize joined chunks as well so `done.content` never leaks unsanitized or cross-chunk injection payloads!
          const combined =
            sanitizedChunks.length > 0
              ? scanAndSanitizeUntrustedInput(sanitizedChunks.join(''), { source: 'antigravity-agy:acp' }).sanitizedText
              : '';
          yield { type: 'done', ...(combined ? { content: combined } : {}) };
        }
      } catch (err) {
        if (s.aborted) {
          yield { type: 'error', content: 'aborted' };
          yield { type: 'done' };
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const retryMatch = msg.match(/retry.?at[:=\s]+([0-9TZ:.-]+)/i);
        const quotaStatus = classifyAntigravityQuotaStatus(msg, retryMatch?.[1]);
        s.lastQuotaStatus = quotaStatus;
        yield {
          type: 'error',
          content: msg,
          data: { quota_status: quotaStatus, zeroSilentBillingSwitch: true },
        };
        yield { type: 'done' };
      } finally {
        unsubscribe?.();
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
    const spawnErrBox: { err: Error | null } = { err: null };
    (child as unknown as { on?: (event: string, listener: (arg: unknown) => void) => void }).on?.('error', (err) => {
      spawnErrBox.err = err instanceof Error ? err : new Error(String(err));
    });
    child.stdin?.on('error', () => {
      // suppress EPIPE on early exit or ENOENT
    });
    try {
      child.stdin?.write(prompt);
      child.stdin?.end();
    } catch {
      // handled via spawnErrBox / close exit code
    }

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
          if (mapped.sessionId) {
            s.sessionId = mapped.sessionId;
            s.sessionEstablished = true;
          }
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

    const code =
      spawnErrBox.err !== null
        ? 1
        : child.exitCode !== null
          ? child.exitCode
          : await new Promise<number>((resolveCode) => {
              let settled = false;
              const finish = (c: number) => {
                if (settled) return;
                settled = true;
                resolveCode(c);
              };
              child.on('close', (c) => finish(c ?? 0));
              (child as unknown as { on?: (event: string, listener: (arg: unknown) => void) => void }).on?.('error', (err) => {
                spawnErrBox.err = err instanceof Error ? err : new Error(String(err));
                finish(1);
              });
            });
    s.child = undefined;
    if (s.aborted) {
      yield { type: 'error', content: 'aborted' };
      yield { type: 'done' };
      return;
    }
    if ((spawnErrBox.err || code !== 0) && !sawError) {
      const errText = spawnErrBox.err?.message || stderr.trim() || `agy exited with code ${code}`;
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
  authStatus?: 'authenticated' | 'auth-required' | 'unavailable';
  modelId?: string;
  quotaStatus?: ProviderQuotaStatus;
  surface?: ExecutionSurface;
} = {}): ProviderTransparencyMetadata {
  const hosted = options.surface === 'hosted';
  const authMode =
    hosted || options.installed === false
      ? 'unavailable (not configured)'
      : 'antigravity-account (entitled-plan)';
  const derivedQuota: ProviderQuotaStatus = hosted
    ? 'unavailable'
    : options.quotaStatus
      ? options.quotaStatus
      : options.installed === false
        ? 'unavailable'
        : options.authStatus === 'auth-required'
          ? 'auth-required'
          : 'ready';
  return {
    schemaVersion: PROVIDER_TRANSPARENCY_SCHEMA_VERSION,
    provider_id: 'antigravity-agy',
    runtime_kind: 'local-acp',
    auth_mode: authMode,
    billing_mode: 'antigravity-account (entitled-plan · Pro/Ultra/Workspace Team/PAYG/Enterprise)',
    model_id: options.modelId || 'gemini-4-neon',
    discovery_source: 'local-probe',
    data_boundary: 'local-device-only',
    quota_status: derivedQuota,
    hosted_supported: false,
    desktop_supported: true,
    zero_silent_billing_switch: true,
  };
}

export const antigravityAcpAdapter = new AntigravityAcpAdapter();
