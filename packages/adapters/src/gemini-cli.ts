// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Gemini CLI runtime adapter — drives Google's official Gemini CLI (`@google/gemini-cli`) in
 * non-interactive streaming JSON mode (`gemini -p "" --output-format stream-json`). Implements
 * the AgentRuntimeAdapter contract from @agent-os-protocol/protocol-core so the panel, relay, and
 * MultiplexedAgentHost drive Gemini alongside Claude CLI and Codex CLI through one interface.
 */

import { execSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type {
  AgentRuntimeAdapter,
  RuntimeDetectionResult,
  StartAgentConfig,
  AgentProcessHandle,
  RuntimeMessage,
  RuntimeEvent,
  McpServerConfig,
} from '@agent-os-protocol/protocol-core';
import type { ChildLike, SpawnFn } from './codex-cli.js';

/** Resolve the `gemini` executable (or fall back to the bare command on PATH). */
export function resolveGeminiPath(): string {
  const command = process.platform === 'win32' ? 'where gemini' : 'which gemini';
  try {
    return execSync(command, { encoding: 'utf8', stdio: 'pipe' }).trim().split(/\r?\n/)[0].trim();
  } catch {
    return process.platform === 'win32' ? 'gemini.cmd' : 'gemini';
  }
}

/** A top-level Gemini CLI `--output-format stream-json` NDJSON event. */
export interface GeminiCliEvent {
  type: string;
  session_id?: string;
  role?: 'user' | 'assistant' | 'model';
  content?: string;
  delta?: boolean;
  tool_name?: string;
  tool_id?: string;
  parameters?: unknown;
  status?: string;
  output?: string;
  message?: string;
  error?: { message?: string };
  stats?: unknown;
  [k: string]: unknown;
}

export interface MappedGeminiEvent {
  event: RuntimeEvent | null;
  sessionId?: string;
  terminal?: boolean;
}

/** Pure mapping from a Gemini CLI stream-json event to a runtime-agnostic RuntimeEvent. */
export function mapGeminiEvent(evt: GeminiCliEvent): MappedGeminiEvent {
  switch (evt.type) {
    case 'init':
      return {
        event: { type: 'status', content: 'session started', data: { session_id: evt.session_id } },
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
    case 'tool_result':
      if (evt.status === 'error') {
        return { event: { type: 'error', content: evt.output ?? evt.message ?? 'tool error' } };
      }
      return {
        event: {
          type: 'status',
          content: evt.tool_name ? `tool_result: ${evt.tool_name}` : 'tool_result',
          data: { tool_id: evt.tool_id, status: evt.status },
        },
      };
    case 'result':
      return {
        event: { type: 'status', content: 'turn complete', data: { usage: evt.stats } },
        terminal: true,
      };
    case 'error':
      return {
        event: { type: 'error', content: evt.error?.message ?? evt.message ?? 'gemini error' },
        terminal: true,
      };
    default:
      return { event: null };
  }
}

export interface GeminiAdapterOptions {
  /** Override the resolved `gemini` binary path (defaults to PATH lookup). */
  binPath?: string;
  /** Optional model override (`--model`, e.g. `gemini-2.5-pro`, `gemini-2.5-flash`). */
  model?: string;
  /** Approval mode passed to Gemini CLI (defaults to `auto_edit`). */
  approvalMode?: 'default' | 'auto_edit' | 'yolo';
  /** Enable Gemini CLI sandbox flag (`--sandbox`). */
  sandbox?: boolean;
  /** Injected spawn for verification without a real `gemini` binary. */
  spawnFn?: SpawnFn;
}

interface Session {
  cwd: string;
  systemPrompt?: string;
  env?: Record<string, string>;
  model?: string;
  mcpServers?: Record<string, McpServerConfig>;
  queue: string[];
  sessionId?: string;
  aborted: boolean;
  child?: ChildLike;
}

export class GeminiCliAdapter implements AgentRuntimeAdapter {
  readonly id = 'gemini-cli' as const;
  readonly label = 'Gemini CLI (Google)';
  readonly supportsInteractiveMode = true;
  readonly supportsHeadlessMode = true;
  readonly supportsJsonOutput = true;
  readonly supportsSessionResume = true;
  readonly supportsMcp = true;

  private sessions = new Map<string, Session>();

  constructor(private readonly options: GeminiAdapterOptions = {}) {}

  async detect(): Promise<RuntimeDetectionResult> {
    const path = this.options.binPath ?? resolveGeminiPath();
    try {
      const version = execSync(`${path} --version`, { encoding: 'utf8', stdio: 'pipe' }).trim();
      return { installed: true, version, path };
    } catch {
      return {
        installed: false,
        path,
        message:
          'Gemini CLI not found. Install with `npm install -g @google/gemini-cli`, then run `gemini` to sign in with Google (or set GEMINI_API_KEY).',
      };
    }
  }

  async startAgent(config: StartAgentConfig): Promise<AgentProcessHandle> {
    const id = randomUUID();
    this.sessions.set(id, {
      cwd: config.cwd,
      systemPrompt: config.systemPrompt,
      env: config.env,
      model: config.model,
      mcpServers: config.mcpServers,
      queue: [],
      sessionId: config.resumeSessionId,
      aborted: false,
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
    if (!s) throw new Error(`unknown session: ${handle.id}`);
    s.queue.push(message.content);
  }

  /** Build the `gemini` CLI argv for one headless turn (visible for verification). */
  buildArgs(session: { sessionId?: string; model?: string; mcpServers?: Record<string, McpServerConfig> }): string[] {
    const args = ['-p', '', '--output-format', 'stream-json'];
    const model = session.model ?? this.options.model;
    if (model) args.push('--model', model);
    if (this.options.approvalMode === 'yolo') {
      args.push('--yolo');
    } else if (this.options.approvalMode && this.options.approvalMode !== 'default') {
      args.push('--approval-mode', this.options.approvalMode);
    }
    if (this.options.sandbox) args.push('--sandbox');
    if (session.mcpServers) {
      const names = Object.keys(session.mcpServers).filter((n) => /^[a-zA-Z0-9_-]+$/.test(n));
      if (names.length > 0) args.push('--allowed-mcp-server-names', names.join(','));
    }
    if (session.sessionId) args.push('--resume', session.sessionId);
    return args;
  }

  async *readOutput(handle: AgentProcessHandle): AsyncIterable<RuntimeEvent> {
    const s = this.sessions.get(handle.id);
    if (!s) {
      yield { type: 'error', content: `unknown session: ${handle.id}` };
      return;
    }
    const next = s.queue.shift();
    if (next === undefined) {
      yield { type: 'done' };
      return;
    }

    const prompt = s.systemPrompt ? `${s.systemPrompt}\n\n${next}` : next;
    const bin = this.options.binPath ?? resolveGeminiPath();
    const args = this.buildArgs(s);
    const spawnFn: SpawnFn = this.options.spawnFn ?? (spawn as unknown as SpawnFn);
    const child = spawnFn(bin, args, {
      cwd: s.cwd,
      env: { ...process.env, ...s.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    s.child = child;

    // Stream prompt over stdin to avoid OS command-line length limits for large contexts.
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
          let evt: GeminiCliEvent;
          try {
            evt = JSON.parse(trimmed) as GeminiCliEvent;
          } catch {
            continue;
          }
          const mapped = mapGeminiEvent(evt);
          if (mapped.sessionId) s.sessionId = mapped.sessionId;
          if (mapped.event) {
            if (mapped.event.type === 'error') sawError = true;
            yield mapped.event;
          }
        }
      } finally {
        rl.close();
      }
    }

    const code = await waitForExit(child);
    s.child = undefined;
    if (code !== 0 && !sawError) {
      yield { type: 'error', content: stderr.trim() || `gemini cli exited with code ${code}` };
    }
    yield { type: 'done' };
  }
}

function waitForExit(child: ChildLike): Promise<number> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise<number>((res) => child.on('close', (c) => res(c ?? 0)));
}

export const geminiCliAdapter = new GeminiCliAdapter();
