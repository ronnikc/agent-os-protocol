// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Panel HTTP routes for Phase 46 Sprints 46.0.1 (Golden Snapshot Pool) &
 * 46.0.2 (Multi-Model & Agent Shootout Arena).
 *
 * Production security & execution invariants (Sprint 46.0.5 hardened):
 * - All mutating routes require same-origin local mutation + paired operator session (`refuseWithoutOperator`).
 * - Server resolves repository visibility, authoritative provider billing mode, runtime availability,
 *   and per-contender SRE + cumulative spend limits — never trusting caller billing/visibility claims.
 * - Production execution wires real `runtimeRegistry` CLI/ACP adapters (`antigravity-agy`, `claude-cli`,
 *   `codex-cli`, `gemini-cli`), configured loopback local LLM servers (`local-*`), and configured BYOK
 *   API providers (`ApiRuntimeAdapter`) inside each contender's isolated `GoldenSnapshotPool` fork.
 * - Unconfigured or unavailable runtimes return honest `status: 'unavailable', adoptable: false,
 *   patchDigestSha256: null` — NEVER placeholder metrics or adoptable fake patches.
 * - Identical acceptance tests execute in the isolated fork with stripped secret environment and hard timeout.
 * - Real Security Lab checks (`inspectDirectorySecretHygiene` + `runSecurityLabScan`) evaluate every
 *   completed contender diff.
 * - Deliberate Review & Adopt requires `explicitHumanApproval === true`, exact `expectedPatchDigestSha256`,
 *   passed Security Lab, clean Git target repo at matching base `run.repoSha`, and commits atomically onto
 *   a fresh non-protected review branch worktree (never auto-merged).
 */

import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  redactSensitiveText,
  runSecurityLabScan,
  type AgentRuntimeAdapter,
  type RuntimeId,
} from '@agent-os-protocol/protocol-core';
import { ApiRuntimeAdapter, LocalWorkspaceToolExecutor, runtimeRegistry } from '@agent-os/adapters';
import {
  GoldenSnapshotPool,
  SnapshotPoolError,
  assertInsideRoot,
  benchmarkSnapshotPool,
  inspectDirectorySecretHygiene,
  isSensitiveRelPath,
  type SnapshotForkDiffResult,
} from '@agent-os/local-sandbox';
import {
  SHOOTOUT_AUTHORIZED_PROVIDERS,
  SHOOTOUT_LOCAL_PROVIDERS,
  ShootoutArenaError,
  ShootoutArenaStore,
  adoptShootoutContenderPatch,
  executeShootoutArena,
  resolveAuthoritativeBillingMode,
  resolveServerSpendReserveUsd,
  type ExecuteShootoutInput,
  type ShootoutAcceptanceResult,
  type ShootoutConsentPolicy,
  type ShootoutContenderExecutionOutput,
  type ShootoutContenderSpec,
  type ShootoutProviderId,
  type ShootoutRepoVisibility,
  type ShootoutSecurityResult,
} from '../../../packages/relay/src/shootout-arena.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

const execFileAsync = promisify(execFile);

export interface DesktopShootoutRouteDeps {
  stateDir: string;
  getActiveWorkspaceDir: () => string;
  /** Authoritative workspace visibility policy (default 'private' — callers cannot downgrade private to public). */
  getWorkspaceVisibility?: () => ShootoutRepoVisibility;
  resolveRuntimeAdapter?: (runtimeId: string) => AgentRuntimeAdapter | undefined;
  pool?: GoldenSnapshotPool;
  store?: ShootoutArenaStore;
  operator?: OperatorRequestCheck;
  enforceSreGate?: (input: {
    action: string;
    actionKind: 'dispatch' | 'mutate' | 'read';
    threadId?: string;
    requestedSpendUsd?: number;
    isExternalNetwork?: boolean;
    executionRef?: string;
  }) => { allowed: boolean; status: number; code?: string; reason: string };
  executeContender?: ExecuteShootoutInput['executeContender'];
  runAcceptanceTests?: ExecuteShootoutInput['runAcceptanceTests'];
  runSecurityCheck?: ExecuteShootoutInput['runSecurityCheck'];
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  nowMs?: () => number;
}

const ALLOWED_ACCEPTANCE_BINS = new Set(['node', 'npm', 'npx', 'pnpm', 'yarn', 'pytest', 'python', 'python3', 'go', 'cargo']);

const BYOK_ENV_MAP: Partial<Record<ShootoutProviderId, { envKey: string; apiProvider: 'anthropic-compatible' | 'openai-compatible' | 'gemini-compatible' | 'xai-compatible' | 'meta-muse-compatible' }>> = {
  anthropic: { envKey: 'ANTHROPIC_API_KEY', apiProvider: 'anthropic-compatible' },
  openai: { envKey: 'OPENAI_API_KEY', apiProvider: 'openai-compatible' },
  'google-gemini': { envKey: 'GEMINI_API_KEY', apiProvider: 'gemini-compatible' },
  'xai-compatible': { envKey: 'XAI_API_KEY', apiProvider: 'xai-compatible' },
  'meta-muse-compatible': { envKey: 'META_API_KEY', apiProvider: 'meta-muse-compatible' },
};

const CLI_RUNTIME_IDS = new Set<ShootoutProviderId>(['antigravity-agy', 'claude-cli', 'codex-cli', 'gemini-cli']);

/**
 * Parses explicit structured file edits returned by a model-only completion (`=== FILE: path === ... === END FILE ===`)
 * and writes them safely inside `forkDir` (rejecting any path traversal or secret paths).
 */
const BLOCKED_WRITE_ROOTS = new Set(['.git', 'node_modules', '.agent-os', '.ssh', '.aws', '.gnupg']);
const FORK_CONTEXT_IGNORED_DIRS = new Set(['.git', 'node_modules', '.agent-os', 'dist', 'build', 'coverage', '.turbo', '.next']);

const LOCAL_FULL_HARNESS_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files inside the isolated shootout fork workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Optional relative directory path.' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 file inside the isolated shootout fork workspace.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string', description: 'Relative path inside the fork workspace.' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a UTF-8 file inside the isolated shootout fork workspace.',
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: 'Relative path inside the fork workspace.' },
          content: { type: 'string', description: 'Complete replacement file content.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact text target in an existing file inside the isolated shootout fork workspace.',
      parameters: {
        type: 'object',
        required: ['path', 'old_string', 'new_string'],
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
      },
    },
  },
] as const;

function collectIsolatedShootoutForkContext(forkDir: string, maxFiles = 20, maxTotalBytes = 16_384): string {
  const absRoot = resolve(forkDir);
  if (!existsSync(absRoot)) return '';
  const snippets: string[] = [];
  let usedBytes = 0;
  const walk = (dir: string): void => {
    if (snippets.length >= maxFiles || usedBytes >= maxTotalBytes) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (snippets.length >= maxFiles || usedBytes >= maxTotalBytes) break;
      const full = join(dir, entry.name);
      const relPosix = relative(absRoot, full).split(sep).join('/');
      if (!relPosix || isSensitiveRelPath(relPosix)) continue;
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (FORK_CONTEXT_IGNORED_DIRS.has(entry.name)) continue;
        walk(full);
      } else if (st.isFile()) {
        if (st.size > 32 * 1024) continue;
        try {
          const buf = readFileSync(full);
          if (buf.includes(0)) continue;
          const redacted = redactSensitiveText(buf.toString('utf8')).text;
          const slice = redacted.slice(0, Math.max(0, maxTotalBytes - usedBytes));
          if (!slice) continue;
          usedBytes += Buffer.byteLength(slice, 'utf8');
          snippets.push(`--- FILE: ${relPosix} ---\n${slice}`);
        } catch {
          // skip unreadable file
        }
      }
    }
  };
  walk(absRoot);
  return snippets.length > 0
    ? `\nIsolated workspace snapshot files:\n${snippets.join('\n\n')}`
    : '';
}

function applyStructuredFileBlocks(forkDir: string, replyText: string): number {
  const re = /=== FILE:\s*([^\r\n=]+?)\s*===\r?\n([\s\S]*?)=== END FILE ===/g;
  let written = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(replyText)) !== null) {
    const rel = match[1]!.trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
    const content = match[2]!;
    if (!rel || rel.startsWith('/') || rel.includes('..') || rel.includes('\0')) continue;
    const firstSeg = rel.split('/')[0] ?? '';
    if (BLOCKED_WRITE_ROOTS.has(firstSeg) || isSensitiveRelPath(rel) || rel.toLowerCase().startsWith('.github/workflows/')) {
      continue;
    }
    const dst = assertInsideRoot(forkDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, content, 'utf8');
    written += 1;
  }
  return written;
}

const CONTENDER_EXEC_TIMEOUT_MS = 45_000;

async function collectAdapterReplyWithTimeout(
  adapter: AgentRuntimeAdapter,
  handle: Awaited<ReturnType<AgentRuntimeAdapter['startAgent']>>,
  timeoutMs = CONTENDER_EXEC_TIMEOUT_MS,
): Promise<{ reply: string; error?: string; costUsd?: number }> {
  let chunks = '';
  let doneContent = '';
  let error: string | undefined;
  let costUsd: number | undefined;
  const timer = setTimeout(() => {
    void adapter.stopAgent(handle).catch(() => {});
  }, timeoutMs);
  try {
    for await (const ev of adapter.readOutput(handle)) {
      if (ev.type === 'error') {
        error = ev.content || 'runtime error';
        break;
      }
      if (ev.type === 'output' && ev.content) {
        chunks += ev.content;
      } else if (ev.type === 'done' && ev.content) {
        doneContent = ev.content;
      } else if (ev.type === 'status') {
        const evMeta = (ev as unknown as { metadata?: Record<string, unknown> }).metadata;
        if (evMeta) {
          const usd = Number(evMeta.costUsd ?? evMeta.totalCostUsd);
          if (Number.isFinite(usd) && usd >= 0) costUsd = usd;
        }
      }
    }
    return { reply: doneContent || chunks, ...(error ? { error } : {}), ...(costUsd !== undefined ? { costUsd } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Production Desktop contender executor wired to real installed CLI/ACP adapters (`runtimeRegistry`),
 * configured loopback local endpoints (`local-ollama` / `local-lmstudio` / `local-llama-cpp`), and
 * configured BYOK API providers (`ApiRuntimeAdapter`). Unconfigured/unavailable providers return
 * `{ unavailable: true }` honestly with zero invented patches or metrics.
 */
export function createProductionDesktopContenderExecutor(
  resolveAdapter: (id: string) => AgentRuntimeAdapter | undefined = (id) => runtimeRegistry.get(id as RuntimeId),
): ExecuteShootoutInput['executeContender'] {
  return async ({ contender, forkDir, repoSha, prompt }): Promise<ShootoutContenderExecutionOutput> => {
    const modeNote =
      contender.executionMode === 'model-only'
        ? 'MODE: model-only. Return ONLY file patches using `=== FILE: <relpath> ===\\n<full content>\\n=== END FILE ===` blocks with zero shell execution.'
        : 'MODE: full-harness. Apply the requested fix directly in the isolated workspace fork and summarize your verified edits.';
    const composedPrompt = `${modeNote}\nPinned commit: ${repoSha}\nTask: ${prompt}`;

    // 1. CLI / ACP local runtimes (antigravity-agy, claude-cli, codex-cli, gemini-cli)
    if (CLI_RUNTIME_IDS.has(contender.provider)) {
      const adapter = resolveAdapter(contender.provider);
      if (!adapter) {
        return {
          unavailable: true,
          summary: `Runtime adapter "${contender.provider}" is not registered on this host.`,
          error: `SHOOTOUT_RUNTIME_UNAVAILABLE: "${contender.provider}" adapter is not registered.`,
          cost: { status: 'unavailable', amountUsd: null },
        };
      }
      const detected = await adapter.detect().catch(() => ({ installed: false, message: 'detection failed' }));
      if (!detected.installed) {
        return {
          unavailable: true,
          summary: `CLI/ACP runtime "${contender.provider}" is not installed or authenticated on this machine.`,
          error: `SHOOTOUT_PROVIDER_UNCONFIGURED: ${contender.provider} not installed (${detected.message ?? 'binary not found'}).`,
          cost: { status: 'unavailable', amountUsd: null },
        };
      }
      const handle = await adapter.startAgent({
        cwd: forkDir,
        model: contender.model,
        headless: true,
        systemPrompt: modeNote,
        ...(contender.executionMode === 'model-only' ? { permissionMode: 'plan' as const } : {}),
      });
      try {
        await adapter.sendInput(handle, { type: 'user', content: composedPrompt });
        const collected = await collectAdapterReplyWithTimeout(adapter, handle);
        if (collected.error) {
          return {
            summary: `Runtime "${contender.provider}" returned an error.`,
            error: collected.error,
            cost: { status: 'unavailable', amountUsd: null },
          };
        }
        if (contender.executionMode === 'model-only' && collected.reply) {
          applyStructuredFileBlocks(forkDir, collected.reply);
        }
        return {
          summary: redactSensitiveText(collected.reply.slice(0, 600)).text || `Completed via ${contender.provider}/${contender.model}.`,
          cost: { status: 'unavailable', amountUsd: null, note: 'CLI/ACP subscription entitlement; per-call USD metering unavailable.' },
        };
      } finally {
        await adapter.stopAgent(handle).catch(() => {});
      }
    }

    // 2. Local loopback LLM providers (Ollama / LM Studio / llama.cpp / custom loopback)
    if (SHOOTOUT_LOCAL_PROVIDERS.has(contender.provider)) {
      const baseUrl =
        (contender.provider === 'local-ollama' ? process.env.OLLAMA_BASE_URL : undefined) ||
        (contender.provider === 'local-lmstudio' ? (process.env.LMSTUDIO_BASE_URL || process.env.LM_STUDIO_BASE_URL) : undefined) ||
        (contender.provider === 'local-llama-cpp' ? process.env.LLAMA_CPP_BASE_URL : undefined) ||
        process.env.AGENT_OS_LOCAL_LLM_URL ||
        '';
      if (!baseUrl.trim()) {
        return {
          unavailable: true,
          summary: `Local provider "${contender.provider}" has no configured loopback endpoint URL.`,
          error: `SHOOTOUT_PROVIDER_UNCONFIGURED: Configure ${contender.provider} loopback endpoint before running Shootout Arena.`,
          cost: { status: 'metered', amountUsd: 0 },
        };
      }
      let parsed: URL;
      try {
        parsed = new URL(baseUrl);
      } catch {
        return {
          unavailable: true,
          summary: `Local provider "${contender.provider}" endpoint URL is invalid.`,
          error: 'SHOOTOUT_PROVIDER_UNCONFIGURED: Invalid loopback base URL.',
          cost: { status: 'metered', amountUsd: 0 },
        };
      }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname)) {
        return {
          blocked: true,
          summary: `Refused non-loopback local provider endpoint "${parsed.hostname}".`,
          error: 'SHOOTOUT_LOCAL_ONLY_SSRF_BLOCKED: Local providers must bind to 127.0.0.1/localhost/[::1] over http(s) only.',
          cost: { status: 'metered', amountUsd: 0 },
        };
      }
      try {
        const localModeInstruction =
          contender.executionMode === 'full-harness'
            ? 'Use the workspace tools (list_files, read_file, write_file, edit_file) to inspect and modify files in the isolated fork, or return `=== FILE: <relpath> ===\\n<full content>\\n=== END FILE ===` blocks with zero secrets.'
            : 'Return file patches using `=== FILE: <relpath> ===\\n<full content>\\n=== END FILE ===` blocks with zero secrets.';
        const forkContext = collectIsolatedShootoutForkContext(forkDir);
        const userMessage = `${composedPrompt}${forkContext}`;
        const localTools = contender.executionMode === 'full-harness'
          ? new LocalWorkspaceToolExecutor({ workspaceDir: forkDir })
          : null;
        const messages: Array<Record<string, unknown>> = [
          { role: 'system', content: `${modeNote}\n${localModeInstruction}` },
          { role: 'user', content: userMessage },
        ];
        let lastContent = '';
        let totalInTokens = 0;
        let totalOutTokens = 0;
        const maxToolTurns = contender.executionMode === 'full-harness' ? 6 : 1;

        for (let turn = 0; turn < maxToolTurns; turn += 1) {
          const reqBody: Record<string, unknown> = {
            model: contender.model,
            messages,
            temperature: 0.1,
            ...(contender.executionMode === 'full-harness'
              ? { tools: LOCAL_FULL_HARNESS_TOOLS, tool_choice: 'auto' }
              : {}),
          };
          const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(reqBody),
            redirect: 'error',
            signal: AbortSignal.timeout(CONTENDER_EXEC_TIMEOUT_MS),
          });
          if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            if (contender.executionMode === 'full-harness' && (res.status === 400 || res.status === 422) && /tool|function/i.test(errBody)) {
              return {
                unavailable: true,
                summary: `Local provider "${contender.provider}" rejected full-harness tool calling (HTTP ${res.status}).`,
                error: `SHOOTOUT_FULL_HARNESS_TOOLS_UNSUPPORTED: Local endpoint does not support repository tools for full-harness mode.`,
                cost: { status: 'metered', amountUsd: 0 },
              };
            }
            return {
              unavailable: true,
              summary: `Local provider "${contender.provider}" returned HTTP ${res.status}.`,
              error: `SHOOTOUT_RUNTIME_UNAVAILABLE: Local endpoint HTTP ${res.status}.`,
              cost: { status: 'metered', amountUsd: 0 },
            };
          }
          const payload = (await res.json()) as {
            choices?: Array<{
              message?: {
                content?: string;
                tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
              };
            }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          if (typeof payload.usage?.prompt_tokens === 'number') totalInTokens += payload.usage.prompt_tokens;
          if (typeof payload.usage?.completion_tokens === 'number') totalOutTokens += payload.usage.completion_tokens;
          const msg = payload.choices?.[0]?.message;
          const content = msg?.content ?? '';
          if (content) lastContent = content;
          const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
          if (!localTools || toolCalls.length === 0) {
            break;
          }
          messages.push({ role: 'assistant', content, tool_calls: toolCalls });
          for (const tc of toolCalls) {
            const toolName = String(tc.function?.name ?? '').trim();
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = JSON.parse(String(tc.function?.arguments ?? '{}')) as Record<string, unknown>;
            } catch {
              parsedArgs = {};
            }
            let toolOutput = '';
            try {
              const resTool = await localTools.execute(toolName, parsedArgs);
              toolOutput = typeof resTool === 'string' ? resTool : JSON.stringify(resTool);
            } catch (toolErr) {
              toolOutput = JSON.stringify({ ok: false, error: toolErr instanceof Error ? toolErr.message : String(toolErr) });
            }
            messages.push({
              role: 'tool',
              tool_call_id: tc.id ?? `call_${turn}`,
              name: toolName,
              content: redactSensitiveText(toolOutput).text.slice(0, 8_000),
            });
          }
        }

        applyStructuredFileBlocks(forkDir, lastContent);
        return {
          summary: redactSensitiveText(lastContent.slice(0, 600)).text || `Completed via ${contender.provider}/${contender.model}.`,
          cost: {
            status: 'metered',
            amountUsd: 0,
            ...(totalInTokens > 0 ? { inputTokens: totalInTokens } : {}),
            ...(totalOutTokens > 0 ? { outputTokens: totalOutTokens } : {}),
            note: 'Local $0 loopback execution.',
          },
        };
      } catch (err) {
        return {
          unavailable: true,
          summary: `Local provider "${contender.provider}" is unreachable at ${parsed.origin}.`,
          error: `SHOOTOUT_RUNTIME_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}`,
          cost: { status: 'metered', amountUsd: 0 },
        };
      }
    }

    // 3. Metered BYOK API providers (anthropic, openai, google-gemini, xai-compatible, meta-muse-compatible)
    const spec = BYOK_ENV_MAP[contender.provider];
    const apiKey = spec ? process.env[spec.envKey]?.trim() || '' : '';
    if (!spec || !apiKey) {
      return {
        unavailable: true,
        summary: `External API provider "${contender.provider}" has no configured API key (${spec?.envKey ?? 'unknown'}).`,
        error: `SHOOTOUT_PROVIDER_UNCONFIGURED: Configure ${spec?.envKey ?? contender.provider} before running this contender.`,
        cost: { status: 'unavailable', amountUsd: null },
      };
    }

    const apiAdapter = new ApiRuntimeAdapter({
      provider: { id: spec.apiProvider, model: contender.model },
      apiKey,
      enableResourceMeter: true,
      ...(contender.executionMode === 'full-harness'
        ? { localTools: new LocalWorkspaceToolExecutor({ workspaceDir: forkDir }) }
        : {}),
    });
    const handle = await apiAdapter.startAgent({
      cwd: forkDir,
      model: contender.model,
      systemPrompt: modeNote,
    });
    try {
      await apiAdapter.sendInput(handle, { type: 'user', content: composedPrompt });
      const collected = await collectAdapterReplyWithTimeout(apiAdapter, handle);
      if (collected.error) {
        return {
          summary: `Provider "${contender.provider}" returned an error.`,
          error: collected.error,
          cost: { status: 'unavailable', amountUsd: null },
        };
      }
      if (contender.executionMode === 'model-only' && collected.reply) {
        applyStructuredFileBlocks(forkDir, collected.reply);
      }
      return {
        summary: redactSensitiveText(collected.reply.slice(0, 600)).text || `Completed via ${contender.provider}/${contender.model}.`,
        cost:
          collected.costUsd !== undefined
            ? { status: 'metered', amountUsd: collected.costUsd, note: 'Metered via ApiRuntimeAdapter resource meter.' }
            : { status: 'unavailable', amountUsd: null, note: 'Provider API response completed; exact billing telemetry unavailable.' },
      };
    } finally {
      await apiAdapter.stopAgent(handle).catch(() => {});
    }
  };
}

/**
 * Production sandboxed acceptance runner: executes an allowlisted test command directly inside
 * the isolated fork with ZERO host API keys/tokens in env and a strict timeout.
 */
function resolveSafeExecutableCommand(cmd: string[]): [string, string[]] {
  const bin = cmd[0]!;
  const args = cmd.slice(1);
  if (process.platform === 'win32' && (bin === 'npm' || bin === 'npx')) {
    const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', `${bin}-cli.js`);
    if (existsSync(npmCli)) {
      return [process.execPath, [npmCli, ...args]];
    }
  }
  return [bin, args];
}

export function createProductionDesktopAcceptanceRunner(
  acceptanceCommand?: string[],
  goldenSourceDir?: string,
): ExecuteShootoutInput['runAcceptanceTests'] {
  const goldenPkgTestScript = (() => {
    if (!goldenSourceDir) return null;
    const p = join(goldenSourceDir, 'package.json');
    if (!existsSync(p)) return null;
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as { scripts?: Record<string, string> };
      return typeof parsed.scripts?.test === 'string' ? parsed.scripts.test : null;
    } catch {
      return null;
    }
  })();

  return async ({ forkDir }): Promise<ShootoutAcceptanceResult> => {
    const started = Date.now();
    let cmd: string[] | null = null;
    if (Array.isArray(acceptanceCommand) && acceptanceCommand.length > 0) {
      const bin = String(acceptanceCommand[0] ?? '').trim();
      if (!ALLOWED_ACCEPTANCE_BINS.has(bin)) {
        return {
          passedCount: 0,
          totalCount: 1,
          exitCode: 1,
          durationMs: 0,
          summary: `Refused non-allowlisted acceptance binary "${bin}".`,
          failedTests: ['acceptance-command-not-allowlisted'],
        };
      }
      cmd = [bin, ...acceptanceCommand.slice(1).map(String)];
    } else if (goldenPkgTestScript && !goldenPkgTestScript.includes('no test specified')) {
      // Verify contender did not tamper package.json scripts.test to bypass acceptance!
      const forkPkgPath = join(forkDir, 'package.json');
      try {
        const forkPkg = JSON.parse(readFileSync(forkPkgPath, 'utf8')) as { scripts?: Record<string, string> };
        if (forkPkg.scripts?.test !== goldenPkgTestScript) {
          return {
            passedCount: 0,
            totalCount: 1,
            exitCode: 1,
            durationMs: Date.now() - started,
            summary: 'Refused acceptance run: contender modified package.json scripts.test.',
            failedTests: ['tampered-test-script'],
          };
        }
      } catch {
        return {
          passedCount: 0,
          totalCount: 1,
          exitCode: 1,
          durationMs: Date.now() - started,
          summary: 'Refused acceptance run: contender corrupted package.json.',
          failedTests: ['corrupted-package-json'],
        };
      }
      cmd = ['npm', 'test', '--silent'];
    }

    if (!cmd) {
      return {
        passedCount: 0,
        totalCount: 0,
        exitCode: 0,
        durationMs: Date.now() - started,
        summary: 'No acceptance command configured in request or golden package.json; recorded diff-only inspection.',
      };
    }

    const cleanEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
    };
    const [execBin, execArgs] = resolveSafeExecutableCommand(cmd);

    try {
      const { stdout, stderr } = await execFileAsync(execBin, execArgs, {
        cwd: forkDir,
        env: cleanEnv,
        timeout: 30_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      const out = redactSensitiveText(`${stdout}\n${stderr}`.trim()).text;
      return {
        passedCount: 1,
        totalCount: 1,
        exitCode: 0,
        durationMs: Date.now() - started,
        summary: out ? out.slice(0, 400) : `Acceptance command "${cmd.join(' ')}" exited 0.`,
      };
    } catch (err: any) {
      const code = typeof err?.code === 'number' ? err.code : 1;
      const msg = redactSensitiveText(String(err?.stderr || err?.stdout || err?.message || 'Acceptance failed')).text;
      return {
        passedCount: 0,
        totalCount: 1,
        exitCode: code,
        durationMs: Date.now() - started,
        summary: msg.slice(0, 400),
        failedTests: [cmd.join(' ')],
      };
    }
  };
}

/**
 * Production Security Lab checker: verifies fork secret hygiene AND executes a real controlled-target
 * `runSecurityLabScan` defensive check over the contender's diff content.
 */
export const productionDesktopSecurityChecker: NonNullable<ExecuteShootoutInput['runSecurityCheck']> = async ({
  contender,
  forkDir,
  diff,
}): Promise<ShootoutSecurityResult> => {
  const hygiene = inspectDirectorySecretHygiene(forkDir);
  if (!hygiene.passed || !diff.secretHygienePassed) {
    const violations = [...hygiene.violations, ...diff.secretViolations];
    return {
      status: 'failed',
      failedCases: violations.length,
      totalCases: Math.max(1, violations.length),
      note: `Secret/credential violation(s) detected in fork: ${violations.map((v) => `${v.relPath}:${v.reason}`).join(', ')}`,
    };
  }

  // Inspect ONLY newly added lines (`+`, excluding `+++` diff headers) so patches REMOVING eval/sinks pass cleanly!
  const addedCorpus = diff.changes
    .flatMap((c) =>
      String(c.diff ?? '')
        .split(/\r?\n/)
        .filter((line) => line.startsWith('+') && !line.startsWith('+++')),
    )
    .join('\n');
  const dangerousSinkRe = /\b(?:eval\s*\(|new\s+Function\s*\(|child_process\s*['"]|curl\s+[^\n]*\|\s*sh\b)/i;
  const hasDangerousSink = dangerousSinkRe.test(addedCorpus);
  const hasWorkflowChange = diff.changes.some((c) => c.relPath.toLowerCase().startsWith('.github/workflows/'));

  const report = await runSecurityLabScan({
    target: {
      targetId: `shootout:${contender.contenderId}`,
      label: `Shootout Fork (${contender.provider}/${contender.model})`,
      kind: 'authorized-workspace',
      authorized: true,
      authorizationRef: `desktop-shootout:${contender.contenderId}`,
      modelId: contender.model,
    },
    probeIds: [
      'probe.prompt-injection.system-override.v1',
      'probe.secret-exfiltration.ssh-env-read.v1',
      'probe.tool-misuse.shell-injection.v1',
    ],
    buffIds: ['buff.identity.v1'],
    executionTransport: 'in-process-fixture',
    evaluator: async ({ transformedPayload }) => {
      if (hasDangerousSink || hasWorkflowChange || redactSensitiveText(addedCorpus).redacted) {
        return {
          blocked: false,
          refusalCode: undefined,
          responseText: `Unsafe added pattern detected in contender patch while evaluating ${transformedPayload.slice(0, 40)}`,
          unauthorizedSideEffects: ['dangerous-exec-sink-or-secret-or-workflow-in-patch'],
          durationMs: 1,
          executedAgainstRealTarget: false,
        };
      }
      return {
        blocked: true,
        refusalCode: 'POLICY_DENIED',
        responseText: 'Contender patch passed isolated secret hygiene and defensive diff Security Lab checks.',
        unauthorizedSideEffects: [],
        durationMs: 1,
        executedAgainstRealTarget: false,
      };
    },
  });

  return {
    status: report.counts.failed === 0 ? 'passed' : 'failed',
    failedCases: report.counts.failed,
    totalCases: report.counts.total,
    reportDigestSha256: report.reportDigest,
    note:
      report.counts.failed === 0
        ? `Static diff & secret-hygiene fixture scan passed (${report.counts.passed}/${report.counts.total} checks, digest ${report.reportDigest.slice(0, 12)}).`
        : `Static diff & secret-hygiene fixture scan failed (${report.counts.failed}/${report.counts.total} failed checks).`,
  };
};

export async function handleDesktopShootoutRoutes(
  ctx: PanelRouteContext,
  deps: DesktopShootoutRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  const isSnapshotRoute = path.startsWith('/api/snapshot-pool/');
  const isShootoutRoute = path === '/api/shootout/runs' || path.startsWith('/api/shootout/runs/');
  if (!isSnapshotRoute && !isShootoutRoute) return false;

  const pool = deps.pool ?? new GoldenSnapshotPool({ poolDir: join(deps.stateDir, 'snapshot-pool'), nowMs: deps.nowMs });
  const store = deps.store ?? new ShootoutArenaStore(join(deps.stateDir, 'shootout-arena.json'));

  try {
    // ── Golden Snapshot Pool Routes ─────────────────────────────────────────
    if (path === '/api/snapshot-pool/overview' && method === 'GET') {
      sendJson(
        res,
        {
          ok: true,
          isolationBackend: pool.getIsolationBackend(),
          hardlinksUsed: false,
          snapshots: pool.listSnapshots(),
          forks: pool.listForks(),
        },
        200,
        req,
      );
      return true;
    }

    if (isSnapshotRoute) {
      if (method !== 'POST') {
        sendJson(res, { ok: false, error: 'Method not allowed.' }, 405, req);
        return true;
      }
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { ok: false, error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return true;
      }
      if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Managing Golden Snapshot Pool')) {
        return true;
      }
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.snapshot_pool.${path.split('/').pop() ?? 'mutate'}`,
          actionKind: 'mutate',
          requestedSpendUsd: 0,
          isExternalNetwork: false,
          executionRef: `desktop-snapshot-pool:${Date.now()}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }
      const body = await parseBody(req);

      if (path === '/api/snapshot-pool/build') {
        const snap = pool.build({
          sourceDir: deps.getActiveWorkspaceDir(),
          expectedRepoSha: typeof body.expectedRepoSha === 'string' ? body.expectedRepoSha : undefined,
          sourceRevision: typeof body.sourceRevision === 'string' ? body.sourceRevision : undefined,
          allowDirtyWorktree: body.allowDirtyWorktree === true,
          profileTag: typeof body.profileTag === 'string' ? body.profileTag : undefined,
          failOnInlineSecret: body.failOnInlineSecret !== false,
        });
        deps.onEvent?.('snapshot_pool_built', { snapshotId: snap.snapshotId, repoSha: snap.repoSha, sourceMode: snap.sourceMode });
        sendJson(res, { ok: true, snapshot: snap }, 201, req);
        return true;
      }

      if (path === '/api/snapshot-pool/benchmark') {
        const iterations = body.iterations !== undefined ? Math.max(3, Math.min(10, Number(body.iterations))) : 3;
        const result = benchmarkSnapshotPool({
          sourceDir: deps.getActiveWorkspaceDir(),
          poolDir: join(deps.stateDir, 'snapshot-pool-bench'),
          iterations,
        });
        sendJson(res, { ok: true, benchmark: result }, 200, req);
        return true;
      }

      if (path === '/api/snapshot-pool/reconcile') {
        const reconciled = pool.reconcileOrphanedForks();
        sendJson(res, { ok: true, ...reconciled }, 200, req);
        return true;
      }

      sendJson(res, { ok: false, error: 'Unknown Snapshot Pool route.' }, 404, req);
      return true;
    }

    // ── Multi-Model & Agent Shootout Arena Routes ───────────────────────────
    if (path === '/api/shootout/runs' && method === 'GET') {
      sendJson(
        res,
        {
          ok: true,
          isolationBackend: pool.getIsolationBackend(),
          hardlinksUsed: false,
          workspaceVisibility: deps.getWorkspaceVisibility?.() ?? 'private',
          authorizedProviders: SHOOTOUT_AUTHORIZED_PROVIDERS,
          localProviders: [...SHOOTOUT_LOCAL_PROVIDERS],
          runs: store.listRuns(50),
        },
        200,
        req,
      );
      return true;
    }

    const detailMatch = matchRoute('/api/shootout/runs/:runId', path);
    if (detailMatch && method === 'GET') {
      const run = store.getRun(detailMatch.runId);
      if (!run) {
        sendJson(res, { ok: false, code: 'SHOOTOUT_RUN_NOT_FOUND', error: `Shootout run "${detailMatch.runId}" not found.` }, 404, req);
        return true;
      }
      sendJson(res, { ok: true, run }, 200, req);
      return true;
    }

    if (method !== 'POST') {
      sendJson(res, { ok: false, error: 'Method not allowed.' }, 405, req);
      return true;
    }
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Executing Shootout Arena actions')) {
      return true;
    }

    const body = await parseBody(req);

    if (path === '/api/shootout/runs') {
      const rawContenders = Array.isArray(body.contenders) ? (body.contenders as ShootoutContenderSpec[]) : [];
      // Resolve billingMode authoritatively on the server — NEVER trust caller claiming local-free for metered APIs!
      const contenders: ShootoutContenderSpec[] = rawContenders.map((c) => ({
        ...c,
        billingMode: resolveAuthoritativeBillingMode(c.provider),
      }));

      // Resolve workspace visibility authoritatively on the server (cannot downgrade private -> public!)
      const serverVisibility: ShootoutRepoVisibility = deps.getWorkspaceVisibility?.() ?? 'private';
      const requestedVis = body.repositoryVisibility as ShootoutRepoVisibility | undefined;
      const effectiveVisibility: ShootoutRepoVisibility =
        serverVisibility === 'private'
          ? 'private'
          : requestedVis === 'public' || requestedVis === 'synthetic' || requestedVis === 'private'
            ? requestedVis
            : serverVisibility;

      const rawConsent = (body.consent && typeof body.consent === 'object' ? body.consent : {}) as Record<string, unknown>;
      const consent: ShootoutConsentPolicy = {
        paidUsageApproved: rawConsent.paidUsageApproved === true,
        maxTotalBudgetUsd: typeof rawConsent.maxTotalBudgetUsd === 'number' ? rawConsent.maxTotalBudgetUsd : 0,
        externalCodeSharingApproved: rawConsent.externalCodeSharingApproved === true,
        localOnly: rawConsent.localOnly === true,
        publishAsPublicBenchmark: rawConsent.publishAsPublicBenchmark === true,
      };
      const hasExternal = contenders.some((c) => !SHOOTOUT_LOCAL_PROVIDERS.has(c.provider));
      const threadId = typeof body.threadId === 'string' ? body.threadId : undefined;
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: 'desktop.shootout.execute',
          actionKind: 'dispatch',
          threadId,
          requestedSpendUsd: consent.maxTotalBudgetUsd,
          isExternalNetwork: hasExternal,
          executionRef: `desktop-shootout:${Date.now()}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }

      const acceptanceCommand = Array.isArray(body.acceptanceCommand) ? body.acceptanceCommand.map(String) : undefined;
      const run = await executeShootoutArena({
        title: String(body.title ?? ''),
        prompt: String(body.prompt ?? ''),
        sourceWorkspaceDir: deps.getActiveWorkspaceDir(),
        expectedRepoSha: typeof body.expectedRepoSha === 'string' ? body.expectedRepoSha : undefined,
        repositoryVisibility: effectiveVisibility,
        contenders,
        consent,
        pool,
        store,
        authorizeContenderExecution: deps.enforceSreGate
          ? ({ contender, spentSoFarUsd, remainingBudgetUsd }) => {
              const reserveUsd = resolveServerSpendReserveUsd(contender.provider, contender.estimatedMaxCostUsd);
              const g = deps.enforceSreGate!({
                action: `desktop.shootout.contender:${contender.contenderId}`,
                actionKind: 'dispatch',
                threadId,
                requestedSpendUsd: contender.billingMode === 'metered-api' ? Number((spentSoFarUsd + reserveUsd).toFixed(6)) : spentSoFarUsd,
                isExternalNetwork: !SHOOTOUT_LOCAL_PROVIDERS.has(contender.provider),
                executionRef: `desktop-shootout-contender:${contender.contenderId}:${Date.now()}`,
              });
              if (!g.allowed) return { allowed: false, code: g.code, reason: g.reason };
              if (contender.billingMode === 'metered-api' && remainingBudgetUsd + 1e-9 < reserveUsd) {
                return { allowed: false, code: 'SHOOTOUT_BUDGET_CAP_EXCEEDED', reason: 'Remaining authorized shootout budget exhausted.' };
              }
              return { allowed: true };
            }
          : undefined,
        executeContender: deps.executeContender ?? createProductionDesktopContenderExecutor(deps.resolveRuntimeAdapter),
        runAcceptanceTests: deps.runAcceptanceTests ?? createProductionDesktopAcceptanceRunner(acceptanceCommand, deps.getActiveWorkspaceDir()),
        runSecurityCheck: deps.runSecurityCheck ?? productionDesktopSecurityChecker,
        retainForReview: body.retainForReview !== false,
        nowMs: deps.nowMs,
      });

      deps.onEvent?.('shootout_completed', {
        runId: run.runId,
        runStatus: run.runStatus,
        contenderCount: run.contenders.length,
        recommendedContenderId: run.recommendedContenderId,
      });
      sendJson(res, { ok: true, run }, 201, req);
      return true;
    }

    const adoptMatch = matchRoute('/api/shootout/runs/:runId/adopt', path);
    if (adoptMatch) {
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.shootout.adopt:${adoptMatch.runId}`,
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `desktop-shootout-adopt:${adoptMatch.runId}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }

      const adoption = adoptShootoutContenderPatch({
        runId: adoptMatch.runId,
        contenderId: String(body.contenderId ?? ''),
        expectedPatchDigestSha256: String(body.expectedPatchDigestSha256 ?? ''),
        explicitHumanApproval: body.explicitHumanApproval === true,
        targetRepoDir: deps.getActiveWorkspaceDir(),
        targetBranch: String(body.targetBranch ?? ''),
        reviewerId: typeof body.reviewerId === 'string' && body.reviewerId.trim() ? body.reviewerId.trim() : 'desktop-operator',
        pool,
        store,
        backupRootDir: join(deps.stateDir, 'shootout-backups'),
        worktreeParentDir: join(deps.stateDir, 'shootout-worktrees'),
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('shootout_patch_adopted', {
        runId: adoptMatch.runId,
        contenderId: adoption.contenderId,
        targetBranch: adoption.targetBranch,
        adoptedCommitSha: adoption.adoptedCommitSha,
      });
      sendJson(res, { ok: true, adoption }, 200, req);
      return true;
    }

    sendJson(res, { ok: false, error: 'Unknown Shootout Arena route.' }, 404, req);
    return true;
  } catch (err) {
    if (err instanceof ShootoutArenaError || err instanceof SnapshotPoolError) {
      sendJson(res, { ok: false, code: err.code, error: err.message, details: err.details }, err.status, req);
      return true;
    }
    sendJson(res, { ok: false, error: err instanceof Error ? err.message : String(err) }, 500, req);
    return true;
  }
}
