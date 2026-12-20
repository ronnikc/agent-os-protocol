// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Cross-Platform Local Workspace Tool-Use Engine (`@agent-os/adapters`).
 *
 * Gives local `ApiRuntimeAdapter` agents (Unsloth Desktop, Ollama, LM Studio, or cloud APIs)
 * full sandboxed local development tools — workspace file CRUD/search/edit, cross-platform
 * shell execution (Windows PowerShell / Git Bash, macOS zsh/bash, Linux bash/sh) with
 * secret-scrubbed env, model-chosen timeouts & async job polling, local `git` helpers,
 * and a dynamic Local MCP Tool Bridge — with ZERO external vendor CLI required.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ExecutionGovernancePipeline,
  SANDBOX_GIT_PROTECTION_REFUSED_CODE,
  isBlockedWorkspacePath,
  redactSensitiveText,
  resolveWorkspaceSafePath,
  searchWorkspaceFiles,
  type CapabilityRefusalRecord,
  type DecisionReceipt,
  type OrgMemberRole,
  type TaskVerifierContract,
  type WorkspaceGitAuditResult,
} from '@agent-os-protocol/protocol-core';
import {
  PolicyScopedBrowserSession,
  runBrowserAssertVerifier,
  type BrowserSandboxPolicy,
  type BrowserTransport,
} from '@agent-os/browser-tools';
import {
  resolveOsSandboxExecution,
  type ConfinedCredentialScope,
  type OsSandboxCapabilities,
  type SandboxTier,
} from './os-process-sandbox.js';
import type { SandboxCredentialBroker } from '@agent-os-protocol/protocol-core';

export interface LocalToolDefinition {
  name: string;
  description: string;
  properties: Record<string, unknown>;
  required: string[];
}

export interface ResolvedLocalShell {
  id: 'pwsh' | 'powershell' | 'git-bash' | 'zsh' | 'bash' | 'sh';
  command: string;
  label: string;
  argsFor: (commandText: string) => string[];
}

export interface McpToolBridgeProvider {
  listTools(): Promise<LocalToolDefinition[]> | LocalToolDefinition[];
  callTool(name: string, args: Record<string, unknown>): Promise<string>;
  close?(): Promise<void> | void;
}

export interface LocalWorkspaceToolOptions {
  /** Workspace root (either `activeWorkspaceDir` or `LocalSnapshotSandbox.sandboxWorkDir`). */
  workspaceDir: string;
  /** Disable write/edit/mutating shell tools when true. */
  readOnly?: boolean;
  /** Optional explicit shell override (`pwsh` | `powershell` | `git-bash` | `zsh` | `bash` | `sh`). */
  preferredShell?: string;
  /** Maximum allowed shell timeout in milliseconds (default 120_000). */
  maxTimeoutMs?: number;
  /** Maximum returned output bytes per tool call (default 32_768). */
  maxOutputBytes?: number;
  /** Maximum number of concurrent background shell jobs allowed at once (default 8). */
  maxBackgroundJobs?: number;
  /** Optional MCP tool bridge exposing `lobby-mcp-server` or user-enabled local MCP servers. */
  mcpBridge?: McpToolBridgeProvider;
  /** Optional non-secret extra env vars injected into shell commands. */
  extraEnv?: Record<string, string>;
  /** Opt-in rootless OS process sandbox tier (`snapshot` | `os-native` | `os-native-strict` | `container`). */
  sandboxTier?: SandboxTier;
  /** Whether child shell commands may access outbound network when OS sandbox is active (default false). */
  allowNetwork?: boolean;
  /** Optional diagnostic probe override for deterministic sandbox testing. */
  sandboxProbeOverride?: Partial<Pick<OsSandboxCapabilities, 'nativeAvailable' | 'binaryPath'>>;
  /** Optional callback receiving structured refusal records when strict sandbox blocks execution. */
  onRefusal?: (refusal: CapabilityRefusalRecord) => void;
  /**
   * Zero-credential proxy for OS-sandboxed shell calls (`sandboxTier` other than `snapshot`): each
   * `run_shell` call gets its own per-turn token for `credentialScope` (revoked when the command
   * exits; redacted from captured output) instead of any raw key.
   */
  credentialBroker?: SandboxCredentialBroker;
  credentialScope?: ConfinedCredentialScope;
  /** Optional unified ExecutionGovernancePipeline enforcing mandate, policy, firewall, and DecisionReceipt gates. */
  governancePipeline?: ExecutionGovernancePipeline;
  /** When true and `governancePipeline` is set, mutating workspace tools require a verified DecisionReceipt. */
  mutatingToolsRequireApproval?: boolean;
  /** Optional pre-configured PolicyScopedBrowserSession enabling `browser_inspect`, `browser_submit`, and `browser_assert`. */
  browserSession?: PolicyScopedBrowserSession;
  /** Optional policy + transport used to construct a PolicyScopedBrowserSession (disabled unless `allowedOrigins` is non-empty). */
  browserPolicy?: BrowserSandboxPolicy;
  browserTransport?: BrowserTransport;
}

const SECRET_ENV_KEY_PATTERN =
  /(?:^|_)(?:API_KEY|AUTH_TOKEN|SECRET|SECRET_KEY|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CREDENTIAL|SIGNING_KEY|WEBHOOK_SECRET|ENCRYPTION_KEY|SESSION_TOKEN)$|^(?:ANTHROPIC|OPENAI|GEMINI|UNSLOTH|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GITHUB_APP_PRIVATE_KEY|INTEGRATION_SECRET_KEY|AGENT_OS_SECRET|AGENT_OS_DECISION_HOOK_TOKEN|AGENT_OS_OUTBOUND_WEBHOOK_SECRET)/i;

const MAX_FILE_READ_BYTES = 512 * 1024;
const DEFAULT_MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 32_768;

/**
 * Strips BYOK provider keys, cloud credentials, and Agent OS auth tokens from child
 * process environments while preserving OS execution essentials across Win/Mac/Linux.
 */
export function buildSanitizedToolEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val === undefined) continue;
    if (SECRET_ENV_KEY_PATTERN.test(key)) continue;
    out[key] = val;
  }
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (SECRET_ENV_KEY_PATTERN.test(key)) continue;
      out[key] = val;
    }
  }
  out.AGENT_OS_TOOL_SANDBOX = '1';
  return out;
}

function defaultCheckBinary(bin: string, platform: NodeJS.Platform): boolean {
  try {
    const probe = platform === 'win32' ? 'where' : 'which';
    execFileSync(probe, [bin], { stdio: 'pipe', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-platform shell resolver supporting Windows (`pwsh` → `powershell.exe` / `git-bash`),
 * macOS (`zsh` → `bash` → `sh`, optional `pwsh`), and Linux (`bash` → `sh`, optional `pwsh`).
 */
export function resolveLocalShell(opts: {
  preferredShell?: string;
  platform?: NodeJS.Platform;
  checkBinary?: (bin: string) => boolean;
} = {}): ResolvedLocalShell {
  const platform = opts.platform ?? process.platform;
  const check = opts.checkBinary ?? ((bin: string) => defaultCheckBinary(bin, platform));
  const preferred = (opts.preferredShell ?? process.env.AGENT_OS_SHELL ?? '').trim().toLowerCase();

  const makePwsh = (cmd: string, id: 'pwsh' | 'powershell', label: string): ResolvedLocalShell => ({
    id,
    command: cmd,
    label,
    argsFor: (text) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', text],
  });

  const makePosix = (cmd: string, id: 'git-bash' | 'zsh' | 'bash' | 'sh', label: string): ResolvedLocalShell => ({
    id,
    command: cmd,
    label,
    argsFor: (text) => ['-c', text],
  });

  if (preferred === 'pwsh' && check('pwsh')) {
    return makePwsh('pwsh', 'pwsh', 'PowerShell 7 (pwsh)');
  }
  if (preferred === 'powershell' && platform === 'win32') {
    return makePwsh('powershell.exe', 'powershell', 'Windows PowerShell 5.1');
  }
  if ((preferred === 'git-bash' || preferred === 'bash') && check('bash')) {
    return makePosix('bash', platform === 'win32' ? 'git-bash' : 'bash', platform === 'win32' ? 'Git Bash' : 'Bash');
  }
  if (preferred === 'zsh' && check('zsh')) {
    return makePosix('zsh', 'zsh', 'Zsh');
  }

  if (platform === 'win32') {
    if (check('pwsh')) return makePwsh('pwsh', 'pwsh', 'PowerShell 7 (pwsh)');
    return makePwsh('powershell.exe', 'powershell', 'Windows PowerShell 5.1');
  }
  if (platform === 'darwin') {
    if (check('zsh')) return makePosix('zsh', 'zsh', 'Zsh');
    if (check('bash')) return makePosix('bash', 'bash', 'Bash');
    return makePosix('/bin/sh', 'sh', 'POSIX sh');
  }
  if (check('bash')) return makePosix('bash', 'bash', 'Bash');
  return makePosix('/bin/sh', 'sh', 'POSIX sh');
}

export type ShellExitStatus = 'running' | 'exited' | 'signaled' | 'lost' | 'timed_out';

export interface TruncatedOutputResult {
  text: string;
  truncated: boolean;
  originalBytes: number;
  returnedBytes: number;
  bytesOverLimit: number;
}

interface BackgroundJob {
  id: string;
  command: string;
  proc: ChildProcess;
  startedAt: number;
  stdout: string;
  stderr: string;
  exited: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  exitStatus: ShellExitStatus;
  waiters: Array<() => void>;
}

export function truncateAndRedactDetailed(raw: string, maxBytes: number): TruncatedOutputResult {
  const safe = redactSensitiveText(raw).text;
  const originalBytes = Buffer.byteLength(safe, 'utf8');
  if (originalBytes <= maxBytes) {
    return {
      text: safe,
      truncated: false,
      originalBytes,
      returnedBytes: originalBytes,
      bytesOverLimit: 0,
    };
  }
  const bytesOverLimit = originalBytes - maxBytes;
  const slice = Buffer.from(safe, 'utf8').subarray(0, maxBytes).toString('utf8');
  return {
    text: `${slice}\n...[output truncated at ${maxBytes} bytes; ${bytesOverLimit} bytes over limit (original=${originalBytes} bytes)]`,
    truncated: true,
    originalBytes,
    returnedBytes: maxBytes,
    bytesOverLimit,
  };
}

function truncateAndRedact(raw: string, maxBytes: number): string {
  return truncateAndRedactDetailed(raw, maxBytes).text;
}

/**
 * Lightweight stdio JSON-RPC 2.0 MCP client bridge so local `ApiRuntimeAdapter` agents
 * can invoke tools from `lobby-mcp-server` or any local stdio MCP server.
 */
export class StdioMcpToolBridge implements McpToolBridgeProvider {
  private proc?: ChildProcess;
  private reqId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private buffer = '';
  private initialized = false;
  private cachedTools: LocalToolDefinition[] | null = null;

  constructor(
    private readonly opts: {
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
    },
  ) {}

  private ensureStarted(): void {
    if (this.proc) return;
    this.proc = spawn(this.opts.command, this.opts.args ?? [], {
      cwd: this.opts.cwd ?? process.cwd(),
      env: buildSanitizedToolEnv(process.env, this.opts.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      let nl = this.buffer.indexOf('\n');
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
            if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
              const slot = this.pending.get(msg.id)!;
              this.pending.delete(msg.id);
              if (msg.error) slot.reject(new Error(msg.error.message || 'MCP error'));
              else slot.resolve(msg.result);
            }
          } catch {
            // Ignore non-JSON-RPC line
          }
        }
        nl = this.buffer.indexOf('\n');
      }
    });
    this.proc.on('exit', () => {
      for (const slot of this.pending.values()) {
        slot.reject(new Error('MCP server exited'));
      }
      this.pending.clear();
      this.proc = undefined;
      this.initialized = false;
    });
  }

  private rpc(method: string, params?: Record<string, unknown>): Promise<any> {
    this.ensureStarted();
    const id = this.reqId++;
    const timeoutMs = this.opts.timeoutMs ?? 15_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP RPC timeout calling ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      const frame = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
      this.proc!.stdin?.write(`${frame}\n`);
    });
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await this.rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'agent-os-local-api', version: '1.9.0' },
    });
    this.initialized = true;
  }

  async listTools(): Promise<LocalToolDefinition[]> {
    if (this.cachedTools) return this.cachedTools;
    await this.ensureInitialized();
    const res = (await this.rpc('tools/list', {})) as {
      tools?: Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, unknown>; required?: string[] } }>;
    };
    this.cachedTools = (res.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description || `MCP tool ${t.name}`,
      properties: t.inputSchema?.properties ?? {},
      required: Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : [],
    }));
    return this.cachedTools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    await this.ensureInitialized();
    const res = (await this.rpc('tools/call', { name, arguments: args })) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };
    const text = (res.content ?? [])
      .map((c) => (typeof c.text === 'string' ? c.text : JSON.stringify(c)))
      .join('\n');
    return redactSensitiveText(text || JSON.stringify(res)).text;
  }

  close(): void {
    if (this.proc) {
      try { this.proc.kill('SIGTERM'); } catch {}
      this.proc = undefined;
    }
    this.initialized = false;
  }
}

export class LocalWorkspaceToolExecutor {
  readonly workspaceDir: string;
  readonly shell: ResolvedLocalShell;
  private readonly readOnly: boolean;
  private readonly maxTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly maxBackgroundJobs: number;
  private readonly mcpBridge?: McpToolBridgeProvider;
  private readonly extraEnv?: Record<string, string>;
  private readonly sandboxTier?: SandboxTier;
  private readonly allowNetwork: boolean;
  private readonly sandboxProbeOverride?: Partial<Pick<OsSandboxCapabilities, 'nativeAvailable' | 'binaryPath'>>;
  private readonly onRefusal?: (refusal: CapabilityRefusalRecord) => void;
  private readonly credentialBroker?: SandboxCredentialBroker;
  private readonly credentialScope?: ConfinedCredentialScope;
  private readonly governancePipeline?: ExecutionGovernancePipeline;
  private readonly mutatingToolsRequireApproval: boolean;
  private readonly browserSession?: PolicyScopedBrowserSession;
  private readonly jobs = new Map<string, BackgroundJob>();
  private mcpToolNames = new Set<string>();

  constructor(opts: LocalWorkspaceToolOptions) {
    this.workspaceDir = opts.workspaceDir;
    this.readOnly = opts.readOnly ?? false;
    this.maxTimeoutMs = Math.max(1_000, opts.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS);
    this.maxOutputBytes = Math.max(1_024, opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
    this.maxBackgroundJobs = Math.max(1, Math.floor(opts.maxBackgroundJobs ?? 8));
    this.shell = resolveLocalShell({ preferredShell: opts.preferredShell });
    this.mcpBridge = opts.mcpBridge;
    this.extraEnv = opts.extraEnv;
    this.sandboxTier = opts.sandboxTier;
    this.allowNetwork = opts.allowNetwork ?? false;
    this.sandboxProbeOverride = opts.sandboxProbeOverride;
    this.onRefusal = opts.onRefusal;
    this.credentialBroker = opts.credentialBroker;
    this.credentialScope = opts.credentialScope;
    this.governancePipeline = opts.governancePipeline;
    this.mutatingToolsRequireApproval = opts.mutatingToolsRequireApproval ?? false;
    if (opts.browserSession) {
      this.browserSession = opts.browserSession;
    } else if (opts.browserPolicy && opts.browserPolicy.allowedOrigins.length > 0) {
      this.browserSession = new PolicyScopedBrowserSession(opts.browserPolicy, opts.browserTransport);
    }
  }

  async getToolDefinitions(mode: 'structured' | 'minimal-shell' = 'structured'): Promise<LocalToolDefinition[]> {
    const shellDefs: LocalToolDefinition[] = [
      {
        name: 'run_shell',
        description: `Execute a command in the local workspace using ${this.shell.label}. Choose an appropriate timeout_ms, set background=true for long-running servers/builds, or set promote_on_timeout=true to convert timed-out commands into background jobs.`,
        properties: {
          command: { type: 'string', description: 'Shell command to execute inside the workspace directory' },
          timeout_ms: { type: 'number', description: `Optional timeout in ms (100..${this.maxTimeoutMs}, default 30000)` },
          background: { type: 'boolean', description: 'Run detached in background and return a job_id for wait_shell_job/poll_shell_job' },
          promote_on_timeout: { type: 'boolean', description: 'Convert a timed-out foreground command into a background job instead of killing it' },
        },
        required: ['command'],
      },
      {
        name: 'poll_shell_job',
        description: 'Check status and buffered output of a background shell job started with run_shell(background=true) or promoted on timeout, or terminate it.',
        properties: {
          job_id: { type: 'string', description: 'Background job ID returned by run_shell' },
          kill: { type: 'boolean', description: 'Set true to terminate the background job' },
        },
        required: ['job_id'],
      },
      {
        name: 'wait_shell_job',
        description: 'Wait for a background shell job to exit (up to timeout_ms) without polling in a loop, returning honest exit_code, signal, exit_status, and truncation flags.',
        properties: {
          job_id: { type: 'string', description: 'Background job ID returned by run_shell' },
          timeout_ms: { type: 'number', description: `Max wait duration in ms (100..${this.maxTimeoutMs}, default 15000)` },
        },
        required: ['job_id'],
      },
    ];

    const structuredDefs: LocalToolDefinition[] = [
      {
        name: 'read_file',
        description: 'Read a text file inside the local workspace (optionally by 1-based line range). Secret files (.env, private keys) are blocked.',
        properties: {
          path: { type: 'string', description: 'Relative file path inside the workspace' },
          start_line: { type: 'number', description: 'Optional 1-based start line' },
          end_line: { type: 'number', description: 'Optional 1-based end line (inclusive)' },
        },
        required: ['path'],
      },
      {
        name: 'write_file',
        description: 'Create or overwrite a text file inside the local workspace (or active sandbox).',
        properties: {
          path: { type: 'string', description: 'Relative file path inside the workspace' },
          content: { type: 'string', description: 'Full text content to write' },
        },
        required: ['path', 'content'],
      },
      {
        name: 'edit_file',
        description: 'Replace an exact text target in an existing workspace file. Optionally supply expected_sha256 for compare-and-swap concurrency protection.',
        properties: {
          path: { type: 'string', description: 'Relative file path inside the workspace' },
          target: { type: 'string', description: 'Exact existing text to replace' },
          replacement: { type: 'string', description: 'Replacement text' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence if true (default false requires unique match)' },
          expected_sha256: { type: 'string', description: 'Optional SHA-256 hex of expected current file content; fails closed with CONCURRENT_EDIT_CONFLICT if file changed' },
        },
        required: ['path', 'target', 'replacement'],
      },
      {
        name: 'list_files',
        description: 'List files and subdirectories at a relative path inside the workspace.',
        properties: {
          path: { type: 'string', description: 'Optional relative directory path (defaults to workspace root)' },
        },
        required: [],
      },
      {
        name: 'search_files',
        description: 'Search filenames and text contents across the workspace (blocked secret files are excluded).',
        properties: {
          query: { type: 'string', description: 'Substring search query' },
          limit: { type: 'number', description: 'Maximum results (1..100, default 30)' },
        },
        required: ['query'],
      },
      {
        name: 'git_status',
        description: 'Inspect short git status and current branch in the local workspace.',
        properties: {},
        required: [],
      },
      {
        name: 'git_diff',
        description: 'Inspect unstaged git diff in the local workspace (optionally scoped to one file path).',
        properties: {
          path: { type: 'string', description: 'Optional relative file path' },
        },
        required: [],
      },
      ...shellDefs,
    ];

    const baseDefs = mode === 'minimal-shell' ? shellDefs : structuredDefs;
    const filtered = this.readOnly
      ? baseDefs.filter((d) => !['write_file', 'edit_file', 'run_shell', 'poll_shell_job', 'wait_shell_job'].includes(d.name))
      : baseDefs;

    const mcpDefs: LocalToolDefinition[] = [];
    this.mcpToolNames.clear();
    if (this.mcpBridge) {
      try {
        const discovered = await this.mcpBridge.listTools();
        for (const t of discovered) {
          this.mcpToolNames.add(t.name);
          mcpDefs.push(t);
        }
      } catch {
        // Degrade cleanly if an optional MCP bridge is unreachable
      }
    }

    const browserDefs: LocalToolDefinition[] = this.browserSession
      ? [
          {
            name: 'browser_inspect',
            description: 'Navigate to an allowed origin and return a prompt-firewall-sanitized DOM snapshot (optionally capturing a password/PII-masked screenshot digest).',
            properties: {
              url: { type: 'string', description: 'Allowed target URL' },
              capture_screenshot: { type: 'boolean', description: 'Optional: capture password/PII-masked PNG screenshot digest' },
            },
            required: ['url'],
          },
          ...(!this.readOnly
            ? [
                {
                  name: 'browser_submit',
                  description: 'Submit a form on an allowed origin (fail-closed: requires verified human DecisionReceipt bound to canonical browser mutation terms_digest).',
                  properties: {
                    url: { type: 'string', description: 'Allowed target URL' },
                    selector: { type: 'string', description: 'CSS selector of form to submit' },
                    fields: { type: 'object', description: 'Key/value fields to submit' },
                    summary: { type: 'string', description: 'Human-readable summary of submission' },
                  },
                  required: ['url', 'selector', 'fields'],
                },
              ]
            : []),
          {
            name: 'browser_assert',
            description: 'Navigate to an allowed origin and run deterministic browser-assert DOM & visual regression checks, returning a VerificationVerdict.',
            properties: {
              url: { type: 'string', description: 'Allowed target URL' },
              id: { type: 'string', description: 'Verifier ID' },
              description: { type: 'string', description: 'Human-readable assertion description' },
              expected_selector: { type: 'string', description: 'Expected CSS selector (#id, .class, [data-testid=...], tag)' },
              expected_text: { type: 'string', description: 'Expected visible text substring' },
              forbidden_text: { type: 'string', description: 'Forbidden visible text substring' },
              baseline_snapshot_sha256: { type: 'string', description: 'Optional exact baseline snapshot SHA-256' },
              baseline_text: { type: 'string', description: 'Optional baseline text for drift comparison' },
              max_dom_drift_ratio: { type: 'number', description: 'Maximum permitted DOM drift ratio (0..1)' },
            },
            required: ['url', 'description'],
          },
        ]
      : [];

    return [...filtered, ...browserDefs, ...mcpDefs];
  }

  hasTool(name: string): boolean {
    if (this.browserSession && ['browser_inspect', 'browser_submit', 'browser_assert'].includes(name)) {
      return !this.readOnly || name !== 'browser_submit';
    }
    return (
      [
        'read_file',
        'write_file',
        'edit_file',
        'list_files',
        'search_files',
        'run_shell',
        'poll_shell_job',
        'wait_shell_job',
        'git_status',
        'git_diff',
      ].includes(name) || this.mcpToolNames.has(name)
    );
  }

  async execute(
    name: string,
    args: Record<string, unknown> = {},
    meta?: {
      decisionReceipt?: DecisionReceipt;
      quorumReceipts?: Array<{ receipt: DecisionReceipt; signerRole: OrgMemberRole }>;
      inputSource?: string;
      untrustedText?: string;
      verifierContract?: TaskVerifierContract;
      requestId?: string;
    },
  ): Promise<string> {
    const runDirect = async (): Promise<string> => {
      if (this.mcpBridge && this.mcpToolNames.has(name)) {
        return this.mcpBridge.callTool(name, args);
      }
      if (this.readOnly && ['write_file', 'edit_file', 'run_shell', 'poll_shell_job', 'wait_shell_job'].includes(name)) {
        return `Error: tool "${name}" is disabled in read-only mode.`;
      }

      switch (name) {
        case 'read_file':
          return this.execReadFile(args);
        case 'write_file':
          return this.execWriteFile(args);
        case 'edit_file':
          return this.execEditFile(args);
        case 'list_files':
          return this.execListFiles(args);
        case 'search_files':
          return this.execSearchFiles(args);
        case 'git_status':
          return this.execGit(['status', '-sb']);
        case 'git_diff': {
          const rel = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '';
          if (rel) {
            const safe = resolveWorkspaceSafePath(this.workspaceDir, rel);
            if (!safe.ok) return `Error: ${safe.error}`;
            return this.execGit(['diff', '--', safe.relPath]);
          }
          return this.execGit(['diff']);
        }
        case 'run_shell':
          return this.execRunShell(args);
        case 'poll_shell_job':
          return this.execPollJob(args);
        case 'wait_shell_job':
          return this.execWaitJob(args);
        case 'browser_inspect':
          return this.execBrowserInspect(args);
        case 'browser_submit':
          return this.execBrowserSubmit(args, meta?.decisionReceipt);
        case 'browser_assert':
          return this.execBrowserAssert(args);
        default:
          throw new Error(`Unknown local workspace tool: ${name}`);
      }
    };

    if (!this.governancePipeline) {
      return runDirect();
    }

    const isBrowserTool = ['browser_inspect', 'browser_submit', 'browser_assert'].includes(name);
    const isMutating =
      ['write_file', 'edit_file', 'run_shell', 'poll_shell_job', 'wait_shell_job', 'browser_submit'].includes(name) ||
      this.mcpToolNames.has(name);
    const resource =
      typeof args.url === 'string' && args.url.trim()
        ? args.url.trim()
        : typeof args.path === 'string' && args.path.trim()
          ? args.path.trim()
          : typeof args.command === 'string' && args.command.trim()
            ? args.command.trim().slice(0, 120)
            : `workspace://${name}`;

    const outcome = await this.governancePipeline.execute<string>({
      callerKind: 'local-tool',
      action: name,
      resource,
      title: `Workspace tool ${name}`,
      category: isMutating ? 'workspace_mutation' : 'workspace_read',
      requestId: meta?.requestId,
      inputSource: meta?.inputSource,
      untrustedText: meta?.untrustedText,
      terms: { tool: name, args },
      // `browser_submit` enforces its own canonical `BROWSER_MUTATION_RECEIPT_REQUIRED` check inside PolicyScopedBrowserSession
      requireApproval: isMutating && !isBrowserTool && this.mutatingToolsRequireApproval,
      decisionReceipt: meta?.decisionReceipt,
      quorumReceipts: meta?.quorumReceipts,
      verifierContract: meta?.verifierContract,
      workspaceDir: this.workspaceDir,
      execute: () => runDirect(),
    });

    if (!outcome.ok) {
      if (outcome.refusal) this.onRefusal?.(outcome.refusal);
      return `Error [${outcome.code}]: ${outcome.error} (terms_digest=${outcome.termsDigest})`;
    }
    return outcome.result;
  }

  private execReadFile(args: Record<string, unknown>): string {
    const rel = String(args.path ?? '');
    const safe = resolveWorkspaceSafePath(this.workspaceDir, rel);
    if (!safe.ok) return `Error: ${safe.error}`;
    if (!safe.relPath || !existsSync(safe.fullPath)) return `Error: file not found (${rel}).`;
    const st = statSync(safe.fullPath);
    if (st.isDirectory()) return `Error: "${safe.relPath}" is a directory; use list_files.`;
    if (st.size > MAX_FILE_READ_BYTES) {
      return `Error: file exceeds ${MAX_FILE_READ_BYTES} bytes limit (${st.size} bytes).`;
    }
    const raw = readFileSync(safe.fullPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const start = Math.max(1, Number(args.start_line ?? 1) || 1);
    const end = Math.min(lines.length, Number(args.end_line ?? lines.length) || lines.length);
    const sliced = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join('\n');
    return truncateAndRedact(sliced, this.maxOutputBytes);
  }

  private execWriteFile(args: Record<string, unknown>): string {
    const rel = String(args.path ?? '');
    const safe = resolveWorkspaceSafePath(this.workspaceDir, rel);
    if (!safe.ok) return `Error: ${safe.error}`;
    if (!safe.relPath) return 'Error: path is required.';
    if (typeof args.content !== 'string') return 'Error: content must be a string.';
    mkdirSync(dirname(safe.fullPath), { recursive: true });
    writeFileSync(safe.fullPath, args.content, 'utf8');
    return `Wrote ${safe.relPath} (${Buffer.byteLength(args.content, 'utf8')} bytes).`;
  }

  private execEditFile(args: Record<string, unknown>): string {
    const rel = String(args.path ?? '');
    const target = String(args.target ?? '');
    const replacement = String(args.replacement ?? '');
    const expectedSha256 =
      typeof args.expected_sha256 === 'string' && args.expected_sha256.trim()
        ? args.expected_sha256.trim().toLowerCase()
        : undefined;
    if (!target) return 'Error: target text must be non-empty.';
    const safe = resolveWorkspaceSafePath(this.workspaceDir, rel);
    if (!safe.ok) return `Error: ${safe.error}`;
    if (!safe.relPath || !existsSync(safe.fullPath)) return `Error: file not found (${rel}).`;
    const current = readFileSync(safe.fullPath, 'utf8');
    const currentSha256 = createHash('sha256').update(current, 'utf8').digest('hex');
    if (expectedSha256 && expectedSha256 !== currentSha256) {
      return `Error [CONCURRENT_EDIT_CONFLICT]: ${safe.relPath} changed since read (expected_sha256=${expectedSha256}, actual_sha256=${currentSha256}). Re-read before retrying.`;
    }
    const count = current.split(target).length - 1;
    if (count === 0) return `Error: target text not found in ${safe.relPath}.`;
    if (count > 1 && !args.replace_all) {
      return `Error: target text matched ${count} times in ${safe.relPath}; supply more surrounding context or set replace_all=true.`;
    }
    const updated = args.replace_all ? current.split(target).join(replacement) : current.replace(target, replacement);
    writeFileSync(safe.fullPath, updated, 'utf8');
    const updatedSha256 = createHash('sha256').update(updated, 'utf8').digest('hex');
    return `Updated ${safe.relPath} (${args.replace_all ? count : 1} replacement(s), sha256=${updatedSha256}).`;
  }

  private execListFiles(args: Record<string, unknown>): string {
    const rawRel = typeof args.path === 'string' ? args.path.trim() : '';
    const rel = rawRel === '.' || rawRel === './' ? '' : rawRel;
    const safe = resolveWorkspaceSafePath(this.workspaceDir, rel);
    if (!safe.ok) return `Error: ${safe.error}`;
    if (!existsSync(safe.fullPath)) return `Error: directory not found (${rel || '.'}).`;
    const st = statSync(safe.fullPath);
    if (!st.isDirectory()) return `Error: "${safe.relPath}" is a file, not a directory.`;
    const entries = readdirSync(safe.fullPath)
      .filter((name) => !isBlockedWorkspacePath(safe.relPath ? `${safe.relPath}/${name}` : name).blocked)
      .map((name) => {
        try {
          const entryStat = statSync(join(safe.fullPath, name));
          return entryStat.isDirectory() ? `${name}/` : `${name} (${entryStat.size}B)`;
        } catch {
          return name;
        }
      })
      .sort();
    return entries.length > 0 ? entries.join('\n') : '(empty directory)';
  }

  private execSearchFiles(args: Record<string, unknown>): string {
    const query = String(args.query ?? '').trim();
    if (!query) return 'Error: query is required.';
    const limit = Math.min(100, Math.max(1, Number(args.limit ?? 30) || 30));
    const res = searchWorkspaceFiles(this.workspaceDir, query, { maxResults: limit });
    if (res.matches.length === 0) return `No matches for "${query}".`;
    return truncateAndRedact(
      res.matches
        .map((r) => (r.line ? `${r.path}:${r.line}: ${r.snippet ?? ''}` : r.path))
        .join('\n'),
      this.maxOutputBytes,
    );
  }

  private execGit(gitArgs: string[]): string {
    try {
      const out = execFileSync('git', gitArgs, {
        cwd: this.workspaceDir,
        env: buildSanitizedToolEnv(process.env, this.extraEnv),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
        windowsHide: true,
      });
      return truncateAndRedact(out.trim() || '(clean)', this.maxOutputBytes);
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      return truncateAndRedact(`git error: ${e.stderr || e.message || String(err)}`, this.maxOutputBytes);
    }
  }

  getActiveBackgroundJobCount(): number {
    let active = 0;
    for (const job of this.jobs.values()) {
      if (!job.exited) active += 1;
    }
    return active;
  }

  private finalizeBackgroundJob(job: BackgroundJob, code: number | null, signal: NodeJS.Signals | null): void {
    if (job.exited) return;
    job.exited = true;
    job.exitCode = code;
    job.signal = signal;
    job.exitStatus = code !== null ? 'exited' : signal ? 'signaled' : 'lost';
    const waiters = job.waiters.splice(0, job.waiters.length);
    for (const wake of waiters) {
      try {
        wake();
      } catch {
        // Ignore waiter errors
      }
    }
  }

  private execRunShell(args: Record<string, unknown>): Promise<string> {
    const command = String(args.command ?? '').trim();
    if (!command) return Promise.resolve('Error: command is required.');
    const requestedTimeout = Number(args.timeout_ms ?? 30_000);
    const timeoutMs = Math.min(this.maxTimeoutMs, Math.max(100, Number.isFinite(requestedTimeout) ? requestedTimeout : 30_000));
    const background = Boolean(args.background);
    const promoteOnTimeout = Boolean(args.promote_on_timeout);

    if (background && this.getActiveBackgroundJobCount() >= this.maxBackgroundJobs) {
      return Promise.resolve(
        `Error [MAX_BACKGROUND_JOBS_EXCEEDED]: ${this.getActiveBackgroundJobCount()} active background jobs already running (max=${this.maxBackgroundJobs}). Wait for or kill an existing job first.`,
      );
    }

    let spawnCmd = this.shell.command;
    let spawnArgs = this.shell.argsFor(command);
    let env = buildSanitizedToolEnv(process.env, this.extraEnv);
    let endTurn: (() => void) | null = null;
    let gitAfterRun: (() => WorkspaceGitAuditResult) | undefined;
    let brokerRedact: ((text: string) => string) | null = null;

    if (this.sandboxTier && this.sandboxTier !== 'snapshot') {
      const broker = this.credentialBroker && this.credentialScope ? this.credentialBroker : undefined;
      const issued = broker ? broker.issueSessionToken(this.credentialScope!) : null;
      if (broker && issued) {
        let ended = false;
        endTurn = () => {
          if (ended) return;
          ended = true;
          broker.revokeSessionToken(issued.sessionId, 'turn_ended');
        };
        brokerRedact = (text: string) => broker.redactSensitiveAndSessionTokens(text);
      }
      const plan = resolveOsSandboxExecution({
        workspaceRoot: this.workspaceDir,
        command: spawnCmd,
        args: spawnArgs,
        tier: this.sandboxTier,
        allowNetwork: this.allowNetwork,
        env,
        probeOverride: this.sandboxProbeOverride,
        ...(issued
          ? { proxySession: { proxyUrl: issued.proxyUrl, sessionToken: issued.token, ...(issued.proxySocketPath ? { proxySocketPath: issued.proxySocketPath } : {}) } }
          : {}),
      });
      if (broker) {
        broker.recordSandboxEnvVerification(
          plan.ok
            ? { ...plan.zeroCredentialVerification, source: 'adapters:LocalWorkspaceTools.run_shell' }
            : { verifiedAt: new Date().toISOString(), leakCount: plan.errorCode === 'SANDBOX_CREDENTIAL_LEAK_BLOCKED' ? Math.max(1, plan.leakCount ?? 1) : 0, source: 'adapters:LocalWorkspaceTools.run_shell' },
        );
      }
      if (!plan.ok) {
        endTurn?.();
        this.onRefusal?.({
          refusalId: `ref_sbx_${randomUUID().slice(0, 8)}`,
          agentId: 'local-workspace-tools',
          action: 'run_shell',
          resource: command.slice(0, 120),
          reasonCode: plan.errorCode === 'SANDBOX_CREDENTIAL_LEAK_BLOCKED' || plan.errorCode === SANDBOX_GIT_PROTECTION_REFUSED_CODE ? 'POLICY_DENIED' : 'SANDBOX_BACKEND_UNAVAILABLE',
          reason: plan.error,
          recordedAt: new Date().toISOString(),
        });
        return Promise.resolve(`Error [${plan.errorCode}]: ${plan.error}`);
      }
      spawnCmd = plan.executable;
      spawnArgs = plan.args;
      env = plan.env;
      gitAfterRun = plan.afterRun;
    }

    const proc = spawn(spawnCmd, spawnArgs, {
      cwd: this.workspaceDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (endTurn) {
      proc.once('close', endTurn);
      proc.once('error', endTurn);
    }
    if (gitAfterRun) {
      // Temp files removed and new git metadata quarantined once the child is gone (idempotent).
      const run = gitAfterRun;
      proc.once('close', () => run());
      proc.once('error', () => run());
    }

    const appendCapped = (cur: string, chunk: Buffer) => {
      // The per-turn session token is redacted from captured output as it accumulates.
      const joined = cur + chunk.toString('utf8');
      const next = brokerRedact ? brokerRedact(joined) : joined;
      return next.length > this.maxOutputBytes * 2 ? next.slice(-this.maxOutputBytes * 2) : next;
    };

    if (background) {
      const id = `job_${randomUUID().slice(0, 8)}`;
      const job: BackgroundJob = {
        id,
        command,
        proc,
        startedAt: Date.now(),
        stdout: '',
        stderr: '',
        exited: false,
        exitCode: null,
        signal: null,
        exitStatus: 'running',
        waiters: [],
      };
      proc.stdout?.on('data', (c: Buffer) => {
        job.stdout = appendCapped(job.stdout, c);
      });
      proc.stderr?.on('data', (c: Buffer) => {
        job.stderr = appendCapped(job.stderr, c);
      });
      proc.on('close', (code, signal) => {
        this.finalizeBackgroundJob(job, code, signal);
      });
      proc.on('error', () => {
        this.finalizeBackgroundJob(job, null, null);
      });
      this.jobs.set(id, job);
      return Promise.resolve(
        JSON.stringify({
          job_id: id,
          status: 'running',
          active_background_jobs: this.getActiveBackgroundJobCount(),
          max_background_jobs: this.maxBackgroundJobs,
          shell: this.shell.id,
        }),
      );
    }

    const startedAt = Date.now();
    return new Promise((resolveOut) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let promotedJob: BackgroundJob | null = null;
      let promotionDenied = false;

      const timer = setTimeout(() => {
        if (promoteOnTimeout) {
          if (this.getActiveBackgroundJobCount() < this.maxBackgroundJobs) {
            const id = `job_${randomUUID().slice(0, 8)}`;
            promotedJob = {
              id,
              command,
              proc,
              startedAt,
              stdout,
              stderr,
              exited: false,
              exitCode: null,
              signal: null,
              exitStatus: 'running',
              waiters: [],
            };
            this.jobs.set(id, promotedJob);
            const stdoutDet = truncateAndRedactDetailed(stdout.trim(), Math.floor(this.maxOutputBytes / 2));
            const stderrDet = truncateAndRedactDetailed(stderr.trim(), Math.floor(this.maxOutputBytes / 4));
            resolveOut(
              JSON.stringify(
                {
                  job_id: id,
                  status: 'promoted_to_background',
                  shell: this.shell.id,
                  elapsed_ms: Date.now() - startedAt,
                  active_background_jobs: this.getActiveBackgroundJobCount(),
                  max_background_jobs: this.maxBackgroundJobs,
                  stdout: stdoutDet.text,
                  stdout_truncated: stdoutDet.truncated,
                  stderr: stderrDet.text,
                  stderr_truncated: stderrDet.truncated,
                  note: 'Command exceeded timeout_ms and was promoted to a background job; use wait_shell_job(job_id) to await completion.',
                },
                null,
                2,
              ),
            );
            return;
          }
          promotionDenied = true;
        }
        timedOut = true;
        try {
          proc.kill('SIGTERM');
        } catch {}
        setTimeout(() => {
          try {
            if (!proc.killed) proc.kill('SIGKILL');
          } catch {}
        }, 1000).unref();
      }, timeoutMs);

      proc.stdout?.on('data', (c: Buffer) => {
        if (promotedJob) {
          promotedJob.stdout = appendCapped(promotedJob.stdout, c);
        } else if (stdout.length < this.maxOutputBytes * 2) {
          stdout += c.toString('utf8');
        }
      });
      proc.stderr?.on('data', (c: Buffer) => {
        if (promotedJob) {
          promotedJob.stderr = appendCapped(promotedJob.stderr, c);
        } else if (stderr.length < this.maxOutputBytes * 2) {
          stderr += c.toString('utf8');
        }
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        if (promotedJob) {
          this.finalizeBackgroundJob(promotedJob, null, null);
          return;
        }
        resolveOut(`Shell spawn error (${this.shell.command}): ${err.message}`);
      });
      proc.on('close', (code, signal) => {
        clearTimeout(timer);
        if (promotedJob) {
          this.finalizeBackgroundJob(promotedJob, code, signal);
          return;
        }
        const elapsedMs = Date.now() - startedAt;
        const gitAudit = gitAfterRun?.();
        const exitStatus: ShellExitStatus = timedOut
          ? 'timed_out'
          : code !== null
            ? 'exited'
            : signal
              ? 'signaled'
              : 'lost';
        const exitCodeLabel = code === null ? 'unknown' : String(code);
        const bodyRaw = [
          stdout.trim() ? `--- stdout ---\n${stdout.trim()}` : '',
          stderr.trim() ? `--- stderr ---\n${stderr.trim()}` : '',
          gitAudit && (gitAudit.quarantined.length > 0 || gitAudit.problems.length > 0)
            ? `--- sandbox git audit ---\n${[
                ...gitAudit.quarantined.map((q) => `quarantined ${q.path} -> ${q.movedTo} (${q.reason})`),
                ...gitAudit.problems,
              ].join('\n')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n');
        const bodyDet = truncateAndRedactDetailed(bodyRaw, this.maxOutputBytes);
        const header = [
          `exit_code=${exitCodeLabel}`,
          `exit_status=${exitStatus}`,
          signal ? `signal=${signal}` : '',
          `elapsed_ms=${elapsedMs}`,
          timedOut ? 'TIMED_OUT=true' : '',
          promotionDenied ? 'PROMOTION_DENIED=MAX_BACKGROUND_JOBS_EXCEEDED' : '',
          `output_truncated=${bodyDet.truncated}`,
          bodyDet.truncated ? `bytes_over_limit=${bodyDet.bytesOverLimit}` : '',
          `shell=${this.shell.id}`,
          gitAudit?.quarantined.length ? `git_quarantined=${gitAudit.quarantined.length}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        resolveOut(bodyDet.text ? `${header}\n${bodyDet.text}` : header);
      });
    });
  }

  private formatJobSummary(job: BackgroundJob, waitedMs?: number): Record<string, unknown> {
    const stdoutDet = truncateAndRedactDetailed(job.stdout.trim(), Math.floor(this.maxOutputBytes / 2));
    const stderrDet = truncateAndRedactDetailed(job.stderr.trim(), Math.floor(this.maxOutputBytes / 4));
    return {
      job_id: job.id,
      status: job.exited ? job.exitStatus : 'running',
      exit_status: job.exitStatus,
      exit_code: job.exitCode,
      signal: job.signal,
      ...(waitedMs !== undefined ? { waited_ms: waitedMs } : {}),
      elapsed_ms: Date.now() - job.startedAt,
      stdout: stdoutDet.text,
      stdout_truncated: stdoutDet.truncated,
      stdout_bytes_over_limit: stdoutDet.bytesOverLimit,
      stderr: stderrDet.text,
      stderr_truncated: stderrDet.truncated,
      stderr_bytes_over_limit: stderrDet.bytesOverLimit,
    };
  }

  private execPollJob(args: Record<string, unknown>): string {
    const id = String(args.job_id ?? '').trim();
    const job = this.jobs.get(id);
    if (!job) return `Error: unknown background job "${id}".`;
    if (args.kill && !job.exited) {
      try {
        job.proc.kill('SIGTERM');
      } catch {}
      this.finalizeBackgroundJob(job, null, 'SIGTERM');
    }
    const summary = this.formatJobSummary(job);
    if (job.exited) this.jobs.delete(id);
    return JSON.stringify(summary, null, 2);
  }

  private async execWaitJob(args: Record<string, unknown>): Promise<string> {
    const id = String(args.job_id ?? '').trim();
    const job = this.jobs.get(id);
    if (!job) return `Error: unknown background job "${id}".`;
    const requestedTimeout = Number(args.timeout_ms ?? 15_000);
    const waitMs = Math.min(this.maxTimeoutMs, Math.max(100, Number.isFinite(requestedTimeout) ? requestedTimeout : 15_000));
    const waitStart = Date.now();
    if (!job.exited) {
      await new Promise<void>((resolveWait) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveWait();
        };
        const timer = setTimeout(() => {
          const idx = job.waiters.indexOf(done);
          if (idx >= 0) job.waiters.splice(idx, 1);
          done();
        }, waitMs);
        job.waiters.push(done);
      });
    }
    const summary = this.formatJobSummary(job, Date.now() - waitStart);
    if (job.exited) this.jobs.delete(id);
    return JSON.stringify(summary, null, 2);
  }

  private async execBrowserInspect(args: Record<string, unknown>): Promise<string> {
    if (!this.browserSession) {
      return 'Error [BROWSER_DISABLED]: browser tools are disabled unless allowedOrigins are explicitly configured.';
    }
    const url = String(args.url ?? '').trim();
    const res = await this.browserSession.navigateAndInspect(url);
    if (!res.ok) {
      this.onRefusal?.(res.refusal);
      this.governancePipeline?.recordRefusal({
        action: 'browser_inspect',
        resource: url,
        reasonCode: res.reasonCode,
        reason: res.error,
      });
      return `Error [${res.reasonCode}]: ${res.error}`;
    }
    let screenshotSummary: { pngSha256: string; maskedElementsCount: number } | undefined;
    if (args.capture_screenshot) {
      const shot = await this.browserSession.captureRedactedScreenshot();
      if (shot.ok) {
        screenshotSummary = {
          pngSha256: shot.screenshot.pngSha256,
          maskedElementsCount: shot.screenshot.maskedElementsCount,
        };
      }
    }
    return JSON.stringify(
      {
        ok: true,
        url: res.snapshot.url,
        title: res.snapshot.title,
        snapshotSha256: res.snapshot.snapshotSha256,
        secretsOrPiiRedacted: res.snapshot.secretsOrPiiRedacted,
        firewallRisk: res.snapshot.promptFirewall.risk,
        sanitizedText: truncateAndRedact(res.snapshot.sanitizedText, Math.floor(this.maxOutputBytes / 2)),
        ...(screenshotSummary ? { screenshot: screenshotSummary } : {}),
      },
      null,
      2,
    );
  }

  private async execBrowserSubmit(args: Record<string, unknown>, decisionReceipt?: DecisionReceipt): Promise<string> {
    if (!this.browserSession) {
      return 'Error [BROWSER_DISABLED]: browser tools are disabled unless allowedOrigins are explicitly configured.';
    }
    if (this.readOnly) {
      return 'Error: tool "browser_submit" is disabled in read-only mode.';
    }
    const url = String(args.url ?? '').trim();
    const selector = String(args.selector ?? '').trim();
    const fields =
      args.fields && typeof args.fields === 'object' && !Array.isArray(args.fields)
        ? Object.fromEntries(Object.entries(args.fields as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]))
        : {};
    const summary = typeof args.summary === 'string' ? args.summary : undefined;

    const res = await this.browserSession.submitForm({
      url,
      selector,
      fields,
      summary,
      decisionReceipt,
    });
    if (!res.ok) {
      this.onRefusal?.(res.refusal);
      this.governancePipeline?.recordRefusal({
        action: 'browser_submit',
        resource: `${url}#${selector}`,
        reasonCode: res.reasonCode,
        reason: res.error,
      });
      return `Error [${res.reasonCode}]: ${res.error}`;
    }
    if (decisionReceipt) {
      this.governancePipeline?.recordReceipt(decisionReceipt);
    }
    return JSON.stringify(
      {
        ok: true,
        url: res.snapshot.url,
        receiptDigest: res.receiptDigest,
        snapshotSha256: res.snapshot.snapshotSha256,
        sanitizedText: truncateAndRedact(res.snapshot.sanitizedText, Math.floor(this.maxOutputBytes / 2)),
      },
      null,
      2,
    );
  }

  private async execBrowserAssert(args: Record<string, unknown>): Promise<string> {
    if (!this.browserSession) {
      return 'Error [BROWSER_DISABLED]: browser tools are disabled unless allowedOrigins are explicitly configured.';
    }
    const url = String(args.url ?? '').trim();
    const res = await this.browserSession.navigateAndInspect(url);
    if (!res.ok) {
      this.onRefusal?.(res.refusal);
      return `Error [${res.reasonCode}]: ${res.error}`;
    }
    const verdict = runBrowserAssertVerifier(
      {
        id: String(args.id ?? `brw_assert_${randomUUID().slice(0, 6)}`),
        taskId: String(args.task_id ?? `task_${randomUUID().slice(0, 8)}`),
        description: String(args.description ?? 'Browser assertion'),
        ...(typeof args.expected_selector === 'string' ? { expectedSelector: args.expected_selector } : {}),
        ...(typeof args.expected_text === 'string' ? { expectedText: args.expected_text } : {}),
        ...(typeof args.forbidden_text === 'string' ? { forbiddenText: args.forbidden_text } : {}),
        ...(typeof args.baseline_snapshot_sha256 === 'string'
          ? { baselineSnapshotSha256: args.baseline_snapshot_sha256 }
          : {}),
        ...(typeof args.baseline_text === 'string' ? { baselineText: args.baseline_text } : {}),
        ...(typeof args.max_dom_drift_ratio === 'number' ? { maxDomDriftRatio: args.max_dom_drift_ratio } : {}),
      },
      res.snapshot,
    );
    this.governancePipeline?.recordVerdict(verdict);
    return JSON.stringify({ ok: verdict.passed, verdict }, null, 2);
  }

  dispose(): void {
    for (const job of this.jobs.values()) {
      if (!job.exited) {
        try { job.proc.kill('SIGTERM'); } catch {}
      }
    }
    this.jobs.clear();
    void this.mcpBridge?.close?.();
  }
}
