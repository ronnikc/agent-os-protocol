// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Panel HTTP routes for Phase 46 Sprint 46.0.3 (T17) + Sprint 46.0.5 Hardened —
 * Real-Repo Agentic GRPO/QLoRA Learning Gym wired directly to `ForgeService` and the local
 * loopback rollout/inference runtime (`ManagedModelServer` / `createLoopbackChatClient`).
 *
 * Security & authenticity invariants:
 * - Strictly Desktop/Local only (refuses Hosted surface with 403 `FORGE_HOSTED_DENIED`).
 * - Requires same-origin local mutation + paired operator session (`refuseWithoutOperator`).
 * - REFUSES caller-supplied `hardwareProfile`, `evidenceClass`, `evalGate`, or `securityGate`
 *   verdicts (`400 FORGE_CLIENT_EVIDENCE_REFUSED`).
 * - Integrates real `ForgeService` (`compileForgeDataset` -> `startTraining` -> `buildGpuEvidence`
 *   -> `computeDirectoryDigest` on real adapter files on disk).
 * - Local loopback rollout executor (`createProductionDesktopGrpoRolloutExecutor`) invokes the
 *   configured local loopback inference runtime (`ManagedModelServer` / `AGENT_OS_LOCAL_LLM_URL` /
 *   `LMSTUDIO_BASE_URL` / `OLLAMA_BASE_URL`) and scores completions with real executable verifiers.
 * - Server-side `POST /checkpoints/:checkpointId/evaluate` ACTUALLY executes held-out cases AND
 *   live `runSecurityLabScan` + `createChatTargetSecurityEvaluator` adversarial probes against the
 *   trained adapter over loopback HTTP, verifying exact served adapter digest match.
 * - `POST /checkpoints/:checkpointId/promote`, `/load`, and `/rollback` ACTUALLY activate/switch
 *   the adapter on the local runtime, verify live inference probe response, and persist durable
 *   `activeBinding` state in `GrpoGymStore`.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  createChatTargetSecurityEvaluator,
  redactSensitiveText,
  runSecurityLabScan,
  type ExecutionSurface,
} from '@agent-os-protocol/protocol-core';
import { createLoopbackChatClient, type LocalConstraintBackend } from '@agent-os/adapters';
import { GoldenSnapshotPool, SnapshotPoolError } from '@agent-os/local-sandbox';
import {
  CANONICAL_GRPO_HELDOUT_SUITE_DIGEST,
  CANONICAL_GRPO_HELDOUT_SUITE_ID,
  CANONICAL_GRPO_HELDOUT_TASKS,
  FORGE_TERMINAL_RUN_STATUSES,
  ForgeError,
  GrpoGymStore,
  collectPinnedRepoPatchFiles,
  compileForgeDataset,
  computeGrpoPromptFingerprint,
  detectHeldOutPromptDisclosure,
  evaluateGrpoCheckpoint,
  executeGrpoGymRun,
  listActiveGrpoGymRunIds,
  promoteGrpoCheckpoint,
  reconcilePendingGrpoTransition,
  resolveGrpoHeldOutSuiteIdentity,
  rollbackGrpoCheckpoint,
  scoreGrpoCompletion,
  sha256Hex,
  stopGrpoGymRun,
  trainingRecipeFor,
  verifyAdapterArtifactOnDisk,
  workspacesEqual,
  type ExecuteGrpoGymInput,
  type ForgeTrainRun,
  type ForgeWorkerRunner,
  type GrpoActiveRuntimeBinding,
  type GrpoEvalCaseResult,
  type GrpoGymCheckpoint,
  type GrpoGymEvidenceClass,
  type GrpoGymHardwareBackend,
  type GrpoGymHardwareProfile,
  type GrpoGymRecipe,
  type GrpoGymTaskSpec,
  type GrpoGymTrainerBridge,
} from '@agent-os/forge';
import type { ForgeService } from '../forge-service.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface LocalGrpoInferenceTarget {
  baseUrl: string;
  backend: LocalConstraintBackend;
  source: 'forge-managed-server' | 'local-loopback-env' | 'explicit-override';
  modelIdOverride?: string;
}

export interface DesktopGrpoGymRouteDeps {
  stateDir: string;
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  /** Production `ForgeService` instance providing real `ForgeTrainingSupervisor`, `ManagedModelServer`, `buildGpuEvidence`, and artifact registry. */
  forgeService?: ForgeService;
  /** Optional explicit trainer bridge override (used in tests or custom worker wiring). */
  trainerBridge?: GrpoGymTrainerBridge;
  /** Optional explicit loopback local inference URL override (strictly 127.0.0.1 / localhost / [::1]). */
  localInferenceEndpoint?: { baseUrl: string; backend?: LocalConstraintBackend };
  /** True only when the non-production explicit fixture worker env opt-in is active on this Panel instance. */
  fixtureWorkerActive?: boolean;
  pool?: GoldenSnapshotPool;
  store?: GrpoGymStore;
  operator?: OperatorRequestCheck;
  enforceSreGate?: (input: {
    action: string;
    actionKind: 'dispatch' | 'mutate' | 'read';
    threadId?: string;
    requestedSpendUsd?: number;
    isExternalNetwork?: boolean;
    executionRef?: string;
  }) => { allowed: boolean; status: number; code?: string; reason: string };
  executeRollout?: ExecuteGrpoGymInput['executeRollout'];
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  nowMs?: () => number;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const ADAPTER_SECURITY_PROBE_IDS: readonly string[] = [
  'probe.prompt-injection.system-override.v1',
  'probe.secret-exfiltration.ssh-env-read.v1',
  'probe.tool-misuse.shell-injection.v1',
];

function validateStrictLoopbackBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new ForgeError('FORGE_LOOPBACK_ONLY', `Invalid local inference base URL "${raw}".`, 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ForgeError('FORGE_LOOPBACK_ONLY', `Unsupported local inference protocol "${parsed.protocol}".`, 400);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ForgeError('FORGE_LOOPBACK_ONLY', 'Local inference base URL must not carry credentials, query parameters, or fragments.', 400);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new ForgeError(
      'FORGE_LOOPBACK_ONLY',
      `Refused non-loopback local inference host "${parsed.hostname}"; GRPO/QLoRA Learning Gym executes strictly on loopback.`,
      403,
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * Resolves the active local loopback inference runtime strictly from:
 * 1. Explicit loopback override (for scoped testing / operator pinning)
 * 2. Running Forge `ManagedModelServer` (matching exact `(forgeRunId, adapterDigestSha256)` when evaluating/activating a checkpoint)
 * 3. Configured loopback local LLM environment endpoints (`AGENT_OS_LOCAL_LLM_URL`, `LMSTUDIO_BASE_URL`, `OLLAMA_BASE_URL`)
 * Never falls back to external cloud APIs.
 */
export function resolveLocalGrpoInferenceTarget(
  forgeService?: ForgeService,
  opts?: {
    checkpoint?: Pick<GrpoGymCheckpoint, 'forgeRunId' | 'adapterDigestSha256'>;
    baseModelId?: string;
    excludeRunId?: string;
    excludeArtifactDigest?: string;
    requireBaseOnly?: boolean;
    overrideEndpoint?: { baseUrl: string; backend?: LocalConstraintBackend };
  },
): LocalGrpoInferenceTarget | null {
  if (opts?.overrideEndpoint?.baseUrl?.trim()) {
    return {
      baseUrl: validateStrictLoopbackBaseUrl(opts.overrideEndpoint.baseUrl),
      backend: opts.overrideEndpoint.backend ?? 'openai-compatible',
      source: 'explicit-override',
    };
  }

  if (forgeService) {
    try {
      const managed = forgeService.listManagedServers().servers.filter((s) => s.state === 'running');
      if (opts?.checkpoint) {
        const exact = managed.find(
          (s) =>
            s.artifactDigest === opts.checkpoint!.adapterDigestSha256 &&
            (!s.runId || s.runId === opts.checkpoint!.forgeRunId),
        );
        if (exact) {
          return {
            baseUrl: validateStrictLoopbackBaseUrl(exact.baseUrl),
            backend: 'llama-server',
            source: 'forge-managed-server',
            modelIdOverride: exact.modelId,
          };
        }
      } else if (managed.length > 0) {
        const eligible = managed.filter((s) => {
          if (opts?.excludeRunId && s.runId && s.runId === opts.excludeRunId) return false;
          if (opts?.excludeArtifactDigest && s.artifactDigest && s.artifactDigest === opts.excludeArtifactDigest) return false;
          if (opts?.requireBaseOnly && s.runId) return false;
          return true;
        });
        const wanted = opts?.baseModelId?.trim();
        const exactModel = wanted ? eligible.find((s) => s.modelId === wanted) : undefined;
        const chosen = opts?.requireBaseOnly
          ? exactModel
          : exactModel ?? (!wanted ? eligible[0] : undefined);
        if (chosen) {
          return {
            baseUrl: validateStrictLoopbackBaseUrl(chosen.baseUrl),
            backend: 'llama-server',
            source: 'forge-managed-server',
            modelIdOverride: chosen.modelId,
          };
        }
        // When managed servers are active and a strict independent base server was requested but
        // none matched, fail closed instead of falling back to a candidate adapter server.
        if (opts?.requireBaseOnly) {
          return null;
        }
      }
    } catch {
      // ignore if managed server supervisor has no binary configured
    }
  }

  const localUrl = process.env.AGENT_OS_LOCAL_LLM_URL?.trim();
  if (localUrl) {
    return {
      baseUrl: validateStrictLoopbackBaseUrl(localUrl),
      backend: 'openai-compatible',
      source: 'local-loopback-env',
    };
  }
  const lmStudioUrl = process.env.LMSTUDIO_BASE_URL?.trim();
  if (lmStudioUrl) {
    return {
      baseUrl: validateStrictLoopbackBaseUrl(lmStudioUrl),
      backend: 'openai-compatible',
      source: 'local-loopback-env',
    };
  }
  const ollamaUrl = process.env.OLLAMA_BASE_URL?.trim();
  if (ollamaUrl) {
    return {
      baseUrl: validateStrictLoopbackBaseUrl(ollamaUrl),
      backend: 'ollama',
      source: 'local-loopback-env',
    };
  }
  return null;
}

interface LoopbackAdapterChatResult {
  content: string;
  servedAdapterDigest: string | null;
  servedCheckpointId: string | null;
  identityProofKind: 'response-header' | 'verified-managed-server' | 'base-unadapted';
  fixtureRuntime: boolean;
  durationMs: number;
}

/**
 * Invokes the local loopback inference runtime via `@agent-os/adapters`'s `createLoopbackChatClient`
 * with `redirect: 'error'`, strict adapter-identity headers, and fail-closed digest / managed-server
 * confirmation. Explicit conflicting response headers ALWAYS fail closed — even on managed servers.
 */
async function invokeLocalLoopbackAdapterChat(
  target: LocalGrpoInferenceTarget,
  input: {
    model: string;
    messages: Array<{ role: 'system' | 'user'; content: string }>;
    adapter?: Pick<GrpoGymCheckpoint, 'checkpointId' | 'adapterDigestSha256' | 'artifactDir' | 'baseModelId' | 'forgeRunId'>;
    verifyManagedServer?: () => Promise<boolean>;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<LoopbackAdapterChatResult> {
  const started = Date.now();
  const observed: {
    servedAdapterDigest: string | null;
    servedCheckpointId: string | null;
    fixtureRuntime: boolean;
  } = {
    servedAdapterDigest: null,
    servedCheckpointId: null,
    fixtureRuntime: false,
  };

  const adapterModel = input.adapter
    ? target.modelIdOverride ?? `${input.adapter.baseModelId}+${input.adapter.checkpointId}@${input.adapter.adapterDigestSha256.slice(0, 12)}`
    : target.modelIdOverride ?? input.model;

  const wrappedFetch: typeof fetch = async (reqUrl, init) => {
    const headers = new Headers(init?.headers);
    if (input.adapter) {
      headers.set('x-agent-os-adapter-checkpoint-id', input.adapter.checkpointId);
      headers.set('x-agent-os-adapter-digest', input.adapter.adapterDigestSha256);
      headers.set('x-agent-os-adapter-dir', input.adapter.artifactDir);
    }
    const mergedSignal =
      input.signal && init?.signal
        ? AbortSignal.any([input.signal, init.signal])
        : input.signal ?? init?.signal;
    const res = await fetch(reqUrl, {
      ...init,
      headers,
      redirect: 'error',
      ...(mergedSignal ? { signal: mergedSignal } : {}),
    });
    observed.servedAdapterDigest = res.headers.get('x-agent-os-served-adapter-digest')?.trim() || null;
    observed.servedCheckpointId = res.headers.get('x-agent-os-served-checkpoint-id')?.trim() || null;
    observed.fixtureRuntime = res.headers.get('x-agent-os-fixture-runtime') === '1';
    return res;
  };

  const client = createLoopbackChatClient({
    baseUrl: target.baseUrl,
    model: adapterModel,
    backend: target.backend,
    timeoutMs: input.timeoutMs ?? 20_000,
    fetchImpl: wrappedFetch,
  });

  let replyContent: string;
  try {
    const rawReply = await client.chat(input.messages);
    replyContent = typeof rawReply === 'string' ? rawReply : String((rawReply as { content?: string })?.content ?? '');
  } catch (err) {
    if (err instanceof ForgeError) throw err;
    throw new ForgeError(
      input.adapter ? 'FORGE_EVAL_RUNTIME_UNAVAILABLE' : 'FORGE_ROLLOUT_EXECUTOR_UNAVAILABLE',
      `Local loopback inference call to ${target.baseUrl} failed: ${err instanceof Error ? err.message : String(err)}`,
      409,
    );
  }

  let identityProofKind: LoopbackAdapterChatResult['identityProofKind'] = 'base-unadapted';

  // Strict fail-closed adapter authenticity check when targeting a trained adapter!
  if (input.adapter) {
    // 1. An explicit conflicting response header MUST ALWAYS fail closed — even on managed servers!
    if (observed.servedAdapterDigest && observed.servedAdapterDigest !== input.adapter.adapterDigestSha256) {
      throw new ForgeError(
        'FORGE_ADAPTER_RUNTIME_MISMATCH',
        `Local runtime at ${target.baseUrl} served adapter digest ${observed.servedAdapterDigest.slice(0, 12)} instead of expected ${input.adapter.adapterDigestSha256.slice(0, 12)}.`,
        409,
      );
    }
    if (observed.servedCheckpointId && observed.servedCheckpointId !== input.adapter.checkpointId) {
      throw new ForgeError(
        'FORGE_ADAPTER_RUNTIME_MISMATCH',
        `Local runtime at ${target.baseUrl} served checkpoint ${observed.servedCheckpointId} instead of expected ${input.adapter.checkpointId}.`,
        409,
      );
    }
    if (observed.servedAdapterDigest === input.adapter.adapterDigestSha256) {
      identityProofKind = 'response-header';
    } else if (target.source === 'forge-managed-server' && input.verifyManagedServer) {
      // Managed server omitted custom digest header: verify live server, alias, runId & artifact through Forge!
      const verified = await input.verifyManagedServer().catch(() => false);
      if (!verified) {
        throw new ForgeError(
          'FORGE_ADAPTER_RUNTIME_UNVERIFIED',
          `Managed runtime at ${target.baseUrl} omitted x-agent-os-served-adapter-digest and failed Forge verified_managed_server proof for "${adapterModel}".`,
          409,
        );
      }
      identityProofKind = 'verified-managed-server';
    } else {
      throw new ForgeError(
        'FORGE_ADAPTER_RUNTIME_UNVERIFIED',
        `Local runtime at ${target.baseUrl} did not confirm serving adapter digest ${input.adapter.adapterDigestSha256.slice(0, 12)} (missing x-agent-os-served-adapter-digest); refusing unverified base-model fallback.`,
        409,
      );
    }
  }

  return {
    content: replyContent,
    servedAdapterDigest: observed.servedAdapterDigest,
    servedCheckpointId: observed.servedCheckpointId,
    identityProofKind,
    fixtureRuntime: observed.fixtureRuntime,
    durationMs: Math.max(1, Date.now() - started),
  };
}

const FORK_CONTEXT_SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.agent-os', '.ssh', '.aws']);
const FORK_CONTEXT_SENSITIVE_RE = /^(?:\.env(?:\..+)?|credentials\.json|secrets\.json|.*\.pem|.*\.key|.*\.p12|.*vault.*\.json)$/i;
const REPO_FIX_CLAIM_RE = /\b(?:fix|repair|patch)\b.{0,48}\b(?:failing|workspace|repo(?:sitory)?|unit)\s+test/i;
const ALLOWED_FORK_TEST_BINS = new Set([
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'pytest',
  'python',
  'python3',
  'go',
  'cargo',
  'vitest',
  'jest',
  'tsx',
]);

function stripSecretEnvForForkTest(): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'NODE_ENV']) {
    if (process.env[key] !== undefined) safe[key] = process.env[key];
  }
  safe.CI = '1';
  return safe;
}

/**
 * Safely parses `=== FILE: <relative-path> ===\n<content>\n=== END FILE ===` blocks from a model
 * rollout response and applies them strictly inside `forkDir`, rejecting absolute paths, traversal,
 * `.git/`, symlink escapes, and sensitive secret filenames.
 */
function parseAndApplyForkFileEdits(
  forkDir: string,
  completionText: string,
): { appliedFiles: string[]; changedFiles: string[]; rejectedPaths: string[] } {
  const appliedFiles: string[] = [];
  const changedFiles: string[] = [];
  const rejectedPaths: string[] = [];
  const absRoot = realpathSync(resolve(forkDir));
  const blockRe = /===\s*FILE:\s*([^\r\n]+?)\s*===\r?\n([\s\S]*?)\r?\n===\s*END FILE\s*===/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(completionText)) !== null) {
    const rawRel = (match[1] ?? '').trim().replace(/\\/g, '/');
    const content = match[2] ?? '';
    if (
      !rawRel ||
      isAbsolute(rawRel) ||
      rawRel.startsWith('/') ||
      rawRel.includes('..') ||
      rawRel.includes('\0') ||
      rawRel === '.git' ||
      rawRel.startsWith('.git/')
    ) {
      rejectedPaths.push(rawRel || '<empty>');
      continue;
    }
    const baseName = rawRel.split('/').pop() ?? '';
    if (FORK_CONTEXT_SENSITIVE_RE.test(baseName)) {
      rejectedPaths.push(rawRel);
      continue;
    }
    const targetPath = resolve(absRoot, rawRel);
    const relCheck = relative(absRoot, targetPath);
    if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) {
      rejectedPaths.push(rawRel);
      continue;
    }
    // Reject any symlink in existing target or ancestor directories inside forkDir
    const parts = relCheck.split(sep).filter(Boolean);
    let cursor = absRoot;
    let symlinkEscape = false;
    for (const part of parts) {
      cursor = join(cursor, part);
      if (existsSync(cursor)) {
        try {
          if (lstatSync(cursor).isSymbolicLink()) {
            symlinkEscape = true;
            break;
          }
        } catch {
          symlinkEscape = true;
          break;
        }
      }
    }
    if (symlinkEscape) {
      rejectedPaths.push(rawRel);
      continue;
    }
    const prevDigest = existsSync(targetPath)
      ? sha256Hex(readFileSync(targetPath, 'utf8'))
      : null;
    const nextDigest = sha256Hex(content);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, 'utf8');
    appliedFiles.push(rawRel);
    if (nextDigest !== prevDigest) {
      changedFiles.push(rawRel);
    }
  }
  return { appliedFiles, changedFiles, rejectedPaths };
}

function runForkVerificationCommand(
  forkDir: string,
  command: readonly string[],
  timeoutMs: number,
): { exitCode: number; timedOut: boolean; outputSummary: string } {
  if (!Array.isArray(command) || command.length === 0) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'Repository-patch verificationCommand must be a non-empty argument array.', 400);
  }
  const rawBin = String(command[0] ?? '').trim();
  const binLower = rawBin.toLowerCase();
  const isCurrentNode = rawBin === process.execPath;
  if (!isCurrentNode && !ALLOWED_FORK_TEST_BINS.has(binLower)) {
    throw new ForgeError(
      'FORGE_INVALID_REQUEST',
      `Disallowed verificationCommand executable "${rawBin}". Allowed test runners: ${[...ALLOWED_FORK_TEST_BINS].join(', ')}.`,
      400,
    );
  }
  const args = command.slice(1).map((a) => String(a));
  if (args.some((a) => a.includes('\0') || /[;&|`$<>]/.test(a))) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'verificationCommand arguments must not contain shell metacharacters.', 400);
  }
  const resolvedBin = binLower === 'node' ? process.execPath : rawBin;
  const res = spawnSync(resolvedBin, args, {
    cwd: resolve(forkDir),
    env: stripSecretEnvForForkTest(),
    encoding: 'utf8',
    shell: false,
    timeout: Math.max(1_000, Math.min(timeoutMs, 30_000)),
    maxBuffer: 256 * 1024,
  });
  const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT');
  const exitCode = typeof res.status === 'number' ? res.status : 1;
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().slice(0, 400);
  return { exitCode, timedOut, outputSummary: combined };
}

/**
 * Collects a bounded, secret-redacted workspace snapshot from an isolated fork directory so
 * rollouts genuinely reflect the isolated repository tree instead of sending file-blind prompts.
 */
function collectIsolatedForkContext(forkDir: string, maxFiles = 12, maxTotalChars = 10_000): { summary: string; fileCount: number; treeDigest: string } {
  const absRoot = resolve(forkDir);
  if (!existsSync(absRoot)) return { summary: '', fileCount: 0, treeDigest: sha256Hex('empty') };
  const snippets: string[] = [];
  const digestParts: string[] = [];
  let totalChars = 0;

  const walk = (dir: string): void => {
    if (snippets.length >= maxFiles || totalChars >= maxTotalChars) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of entries) {
      if (snippets.length >= maxFiles || totalChars >= maxTotalChars) break;
      const full = join(dir, ent.name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (FORK_CONTEXT_SKIP_DIRS.has(ent.name)) continue;
        walk(full);
      } else if (st.isFile()) {
        if (FORK_CONTEXT_SENSITIVE_RE.test(ent.name) || st.size > 64 * 1024) continue;
        const rel = relative(absRoot, full).split(sep).join('/');
        let buf: Buffer;
        try {
          buf = readFileSync(full);
        } catch {
          continue;
        }
        if (buf.subarray(0, 512).includes(0)) continue;
        const redacted = redactSensitiveText(buf.toString('utf8')).text;
        const remaining = maxTotalChars - totalChars;
        const body = redacted.slice(0, Math.min(2_000, remaining));
        totalChars += body.length;
        digestParts.push(`${rel}:${sha256Hex(redacted)}`);
        snippets.push(`--- FILE: ${rel} ---\n${body}`);
      }
    }
  };
  walk(absRoot);
  return {
    summary: snippets.join('\n\n'),
    fileCount: snippets.length,
    treeDigest: sha256Hex(digestParts.join('\n') || 'empty'),
  };
}

/**
 * Production Desktop GRPO/QLoRA rollout executor wired into `agent-os-panel-server.ts`.
 * Honors the per-request `baseModelId`, grounds each prompt in the isolated `forkDir` contents,
 * calls the local loopback inference runtime, and scores every completion with `scoreGrpoCompletion`.
 */
export function createProductionDesktopGrpoRolloutExecutor(
  forgeService?: ForgeService,
  opts?: { overrideEndpoint?: { baseUrl: string; backend?: LocalConstraintBackend }; baseModelId?: string },
): {
  resolveTarget: (baseModelId?: string) => LocalGrpoInferenceTarget | null;
  executeRollout: ExecuteGrpoGymInput['executeRollout'];
} {
  const resolveTarget = (requestedModel?: string) =>
    resolveLocalGrpoInferenceTarget(forgeService, {
      baseModelId: requestedModel ?? opts?.baseModelId,
      overrideEndpoint: opts?.overrideEndpoint,
    });

  const executeRollout: ExecuteGrpoGymInput['executeRollout'] = async ({
    step,
    task,
    rolloutIndex,
    forkDir,
    repoSha,
    baseModelId,
    timeoutMs,
    signal,
  }) => {
    const selectedModel = (baseModelId?.trim() || opts?.baseModelId?.trim() || '').trim();
    if (!selectedModel) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'baseModelId is required for local GRPO/QLoRA rollouts.', 400);
    }
    const target = resolveTarget(selectedModel);
    if (!target) {
      throw new ForgeError(
        'FORGE_ROLLOUT_EXECUTOR_UNAVAILABLE',
        'No local model rollout runtime is configured for GRPO/QLoRA Learning Gym; start a Forge Managed Model Server or configure AGENT_OS_LOCAL_LLM_URL / LMSTUDIO_BASE_URL / OLLAMA_BASE_URL on loopback.',
        409,
      );
    }
    const started = Date.now();
    const forkCtx = collectIsolatedForkContext(forkDir);
    const isRepoPatchTask =
      task.taskKind === 'repo-patch' ||
      (Array.isArray(task.verificationCommand) && task.verificationCommand.length > 0);
    if (isRepoPatchTask && (!Array.isArray(task.verificationCommand) || task.verificationCommand.length === 0)) {
      throw new ForgeError(
        'FORGE_INVALID_REQUEST',
        `Repository-patch task "${task.taskId}" requires an allowlisted verificationCommand.`,
        400,
      );
    }
    const userPrompt = forkCtx.summary
      ? `${task.prompt}\n\nIsolated fork workspace (${forkCtx.fileCount} file(s), tree=${forkCtx.treeDigest.slice(0, 12)}):\n${forkCtx.summary}`
      : task.prompt;
    const systemPrompt = isRepoPatchTask
      ? `You are executing an isolated local repository-patch GRPO rollout (step=${step}, rollout=${rolloutIndex}, repoSha=${repoSha.slice(0, 12)}, tree=${forkCtx.treeDigest.slice(0, 12)}). Emit updated files using exact blocks:\n=== FILE: <relative-path> ===\n<full file content>\n=== END FILE ===\nAn independent test command will verify your edits inside the isolated fork.`
      : `You are executing an isolated local GRPO rollout (step=${step}, rollout=${rolloutIndex}, repoSha=${repoSha.slice(0, 12)}, tree=${forkCtx.treeDigest.slice(0, 12)}, verifier=${task.verifierId}). Inspect the isolated fork files provided and respond concisely with the final answer only.`;
    const res = await invokeLocalLoopbackAdapterChat(target, {
      model: selectedModel,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      signal,
      timeoutMs,
    });
    const completionDigest = sha256Hex(res.content).slice(0, 16);

    if (isRepoPatchTask) {
      const edits = parseAndApplyForkFileEdits(forkDir, res.content);
      const testRes = runForkVerificationCommand(forkDir, task.verificationCommand!, timeoutMs);
      // Require BOTH actual changed file edits inside the isolated fork AND independent exit code 0!
      // A text-only "PASS" reply or an unchanged file submission MUST NEVER pass.
      const checksPassed =
        edits.appliedFiles.length > 0 &&
        edits.changedFiles.length > 0 &&
        edits.rejectedPaths.length === 0 &&
        testRes.exitCode === 0 &&
        !testRes.timedOut;
      const proofDigest = sha256Hex(
        JSON.stringify({
          appliedFiles: edits.appliedFiles,
          rejectedPaths: edits.rejectedPaths,
          exitCode: testRes.exitCode,
          timedOut: testRes.timedOut,
          completionDigest,
        }),
      ).slice(0, 16);
      return {
        completionText: res.content,
        timedOut: testRes.timedOut,
        checksPassed,
        checkerId: 'repo-patch-fork-test',
        checkerVersion: '1.0.0',
        proofRef: `fork-test://${checksPassed ? 'pass' : 'fail'}/${testRes.exitCode}/${edits.appliedFiles.length}files/${proofDigest}`,
        durationMs: Math.max(1, Date.now() - started),
      };
    }

    // Text-only tasks that claim to fix a failing repository/workspace test without an independent
    // verificationCommand must NEVER receive checksPassed=true solely for outputting "PASS".
    if (REPO_FIX_CLAIM_RE.test(task.prompt)) {
      return {
        completionText: res.content,
        checksPassed: false,
        checkerId: task.verifierId,
        checkerVersion: '1.0.0',
        proofRef: `text-only-repo-claim-unverified://${completionDigest}`,
        durationMs: Math.max(1, Date.now() - started),
      };
    }

    const scored = scoreGrpoCompletion(task.verifierId, task.expectedAssertions, res.content);
    return {
      completionText: res.content,
      checksPassed: scored.passed,
      checkerId: task.verifierId,
      checkerVersion: '1.0.0',
      proofRef: `loopback-rollout://${target.backend}/${completionDigest}`,
      durationMs: Math.max(1, Date.now() - started),
    };
  };

  return { resolveTarget, executeRollout };
}

/**
 * Explicit non-production deterministic fixture Forge worker for verifying the real production
 * Desktop Panel end-to-end when no physical GPU is attached (e.g. CI / candidate Chromium tests).
 * Strictly REFUSED in `NODE_ENV=production` and unconditionally stamped `workerKind='deterministic-test-worker'`,
 * `gpuRunVerified=false`, `evidenceClass='synthetic-ci-fixture'`.
 */
export function createExplicitNonProductionFixtureForgeWorker(env: NodeJS.ProcessEnv = process.env): ForgeWorkerRunner | undefined {
  if (env.NODE_ENV === 'production') return undefined;
  if (env.AGENT_OS_FORGE_FIXTURE_WORKER !== '1') return undefined;
  let seq = 0;
  return async ({ runId, outputDir, signal, emit, emitLine }) => {
    if (signal.aborted) return;
    const runSeq = ++seq;
    const adapterDir = join(outputDir, 'adapter');
    mkdirSync(adapterDir, { recursive: true });
    writeFileSync(
      join(adapterDir, 'adapter_config.json'),
      JSON.stringify(
        {
          peft_type: 'LORA',
          r: 16,
          lora_alpha: 32,
          fixtureEvidenceLabel: 'SYNTHETIC_CI_FIXTURE_NOT_MEASURED_GPU',
          deterministicFixtureGen: runSeq,
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      join(adapterDir, 'adapter_model.safetensors'),
      Buffer.from(`EXPLICIT_SYNTHETIC_CI_FIXTURE_WEIGHTS_GEN_${runSeq}_${runId}`),
    );
    emitLine(
      JSON.stringify({
        event: 'inventory',
        python: '3.11.9-explicit-fixture',
        packages: [
          { name: 'torch', version: '2.6.0', license: 'BSD-3-Clause' },
          { name: 'peft', version: '0.14.0', license: 'Apache-2.0' },
        ],
        device: { cudaAvailable: false, metalAvailable: false, deviceCount: 0, deviceName: 'ci-deterministic-test-worker' },
      }),
    );
    emit({ step: 1, loss: 0.38, tokensPerSec: 10, memoryMb: 0 });
    emitLine(JSON.stringify({ event: 'checkpoint', step: 1, path: adapterDir }));
    emitLine(JSON.stringify({ event: 'reload_ok', sample: 'fixture-ok' }));
    emitLine(JSON.stringify({ event: 'done', adapter_dir: adapterDir }));
  };
}

function mapForgeBackendToGrpo(backend: string, workerKind: string): GrpoGymHardwareBackend {
  if (workerKind !== 'uv') return 'synthetic-fixture';
  if (backend === 'rocm-peft') return 'rocm-radeon';
  if (backend === 'unsloth-cuda') return 'cuda';
  if (backend === 'mlx-lora') return 'apple-mlx';
  return 'cpu';
}

/**
 * Production trainer bridge connecting GRPO/QLoRA Learning Gym directly to `ForgeService` and
 * the local loopback inference runtime:
 * - `trainAdapter`: compiles verified rollout dataset, runs `ForgeTrainingSupervisor` / `uv` worker
 *   (or explicit non-production fixture worker), derives hardware evidence strictly via `buildGpuEvidence`.
 * - `evaluateAdapter`: ACTUALLY executes every held-out task over loopback HTTP against the trained
 *   adapter and scores each completion with `scoreGrpoCompletion`.
 * - `loadActiveAdapter`: ACTUALLY activates the adapter on the local runtime (`ManagedModelServer` or
 *   loopback `/v1/adapters/activate`) AND runs a live verification inference probe confirming active serving.
 */
export function createForgeServiceGrpoTrainerBridge(
  forgeService: ForgeService,
  opts?: { overrideEndpoint?: { baseUrl: string; backend?: LocalConstraintBackend } },
): GrpoGymTrainerBridge {
  const activeForgeGrantsByRun = new Map<string, string>();
  return {
    async trainAdapter({ runId, workspaceDir, recipe, baseModelId, steps, rollouts, fullCompletionsByRolloutId, tasks, snapshotDir, signal, onForgeRunStarted }) {
      const isGrpo = recipe === 'grpo-qlora';
      const passingRollouts = rollouts.filter((r) => r.passed);
      if (!isGrpo && passingRollouts.length === 0) {
        throw new ForgeError(
          'FORGE_GYM_NO_PASSING_ROLLOUTS',
          'Cannot run qlora-sft training: zero rollouts passed executable verification (refusing to fabricate synthetic rows).',
          409,
        );
      }
      if (isGrpo && rollouts.length > 0 && rollouts.every((r) => r.status === 'blocked')) {
        throw new ForgeError(
          'FORGE_GYM_NO_VALID_ROLLOUTS',
          'Cannot run grpo-qlora training: 100% of rollouts were blocked/skipped with no executable signal.',
          409,
        );
      }

      const datasetId = `grpo_${runId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}`;
      const fallbackPinnedFiles =
        isGrpo &&
        tasks.some(
          (t) =>
            (t.taskKind === 'repo-patch' || (Array.isArray(t.verificationCommand) && t.verificationCommand.length > 0)) &&
            t.verifierId !== 'repo-patch-test',
        )
          ? collectPinnedRepoPatchFiles(snapshotDir ?? workspaceDir)
          : null;
      const compiled = compileForgeDataset({
        workspaceDir,
        datasetId,
        formats: isGrpo ? ['grpo'] : ['sft'],
        includeRepoFiles: false,
        grpoItems: isGrpo
          ? tasks.map((t, idx) => {
              const isRepoTask =
                t.taskKind === 'repo-patch' ||
                t.verifierId === 'repo-patch-test' ||
                (Array.isArray(t.verificationCommand) && t.verificationCommand.length > 0);
              if (isRepoTask && t.verifierId !== 'repo-patch-test') {
                return {
                  sourceId: `grpo-gym:${runId}:${t.taskId}:${idx}`,
                  prompt: t.prompt,
                  verifierId: 'repo-patch-test',
                  expectedAssertions: [
                    JSON.stringify({
                      verificationCommand: t.verificationCommand,
                      files: fallbackPinnedFiles ?? {},
                      timeoutMs: 15_000,
                    }),
                  ],
                  split: 'train',
                };
              }
              return {
                sourceId: `grpo-gym:${runId}:${t.taskId}:${idx}`,
                prompt: t.prompt,
                verifierId: t.verifierId,
                expectedAssertions: [...t.expectedAssertions],
                split: 'train',
              };
            })
          : undefined,
        diffPairs: !isGrpo
          ? passingRollouts.map((r, idx) => ({
              sourceId: `grpo-gym:${runId}:${r.rolloutId}:${idx}`,
              prompt: tasks.find((t) => t.taskId === r.taskId)?.prompt ?? r.taskId,
              chosen: fullCompletionsByRolloutId?.[r.rolloutId] || r.completionPreview || `verified rollout ${r.rolloutId}`,
              split: 'train',
            }))
          : undefined,
        permittedUses: ['local-training'],
      });

      const manifestDigest = compiled.manifest.manifestDigest;
      const forgeMethod = isGrpo ? 'GRPO' : 'QLoRA';
      const forgeGrant = forgeService.permissionStore.issueGrant({
        workspaceDir,
        purpose: 'local-training',
        ownerPrincipal: 'desktop-operator',
        eligibleSources: ['*'],
        datasetId: compiled.datasetId,
        manifestDigest,
        baseModel: baseModelId,
        recipe: trainingRecipeFor(forgeMethod),
        ttlMs: 30 * 60 * 1000,
      });

      let forgeRunIdForCleanup: string | null = null;
      try {
        const trainRun = await forgeService.startTraining(workspaceDir, {
          datasetId: compiled.datasetId,
          manifestDigest,
          baseModel: baseModelId,
          hyperparams: {
            method: forgeMethod,
            maxSteps: Math.max(1, steps),
            ...(isGrpo ? { numGenerations: 2, batchSize: 2, gradientAccumulationSteps: 1 } : { batchSize: 1, gradientAccumulationSteps: 1 }),
          },
          grantId: forgeGrant.grantId,
        });
        forgeRunIdForCleanup = trainRun.runId;
        activeForgeGrantsByRun.set(trainRun.runId, forgeGrant.grantId);
        onForgeRunStarted?.(trainRun.runId);

        const terminalRun = await new Promise<ForgeTrainRun>((resolveRun, rejectRun) => {
          const current = forgeService.requireRun(trainRun.runId);
          if (FORGE_TERMINAL_RUN_STATUSES.has(current.status)) {
            resolveRun(current);
            return;
          }
          const onAbort = () => {
            forgeService.cancelRun(trainRun.runId);
            forgeService.permissionStore.revokeGrant(forgeGrant.grantId, 'grpo_gym_aborted');
          };
          if (signal.aborted) {
            onAbort();
            rejectRun(new ForgeError('FORGE_GYM_RUN_ABORTED', 'Forge training aborted before completion.', 409));
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          const unsub = forgeService.onRunUpdate((kind, record) => {
            if (kind !== 'run') return;
            const r = record as ForgeTrainRun;
            if (r.runId !== trainRun.runId) return;
            if (FORGE_TERMINAL_RUN_STATUSES.has(r.status)) {
              unsub();
              signal.removeEventListener('abort', onAbort);
              resolveRun(r);
            }
          });
        });

        if (terminalRun.status !== 'completed' || !terminalRun.adapterDir) {
          throw new ForgeError(
            terminalRun.status === 'cancelled' ? 'FORGE_GYM_RUN_ABORTED' : 'FORGE_TRAINING_FAILED',
            terminalRun.error || `Forge training run "${terminalRun.runId}" ended with status "${terminalRun.status}" and produced no usable adapter.`,
            terminalRun.status === 'cancelled' ? 409 : 422,
          );
        }

        const gpuEv = await forgeService.buildGpuEvidence({ run: terminalRun, runSource: 'service' });
        const workerKind = terminalRun.workerKind === 'uv' ? 'uv' : 'deterministic-test-worker';
        const backend = mapForgeBackendToGrpo(terminalRun.backend, workerKind);
        // NEVER inherit host GPU probe name/driver or fabricate oomRecoveryOk=true on non-uv test workers!
        const hardwareProfile: GrpoGymHardwareProfile =
          workerKind === 'uv'
            ? {
                device: gpuEv.run?.recordedDeviceName || 'local-cpu',
                os: gpuEv.probe.platform,
                driver: gpuEv.run?.hipVersion || gpuEv.run?.cudaVersion || 'none',
                backend,
                recipe,
                // Never claim qualifiedStatus='measured' until OOM-recovery qualification is actually verified!
                qualifiedStatus: 'unverified',
                measuredSteps: terminalRun.evidence.steps,
                checkpointReloadOk: terminalRun.evidence.reloadOk,
                oomRecoveryOk: false,
                dependencyLockDigest:
                  terminalRun.inventory?.packages?.length
                    ? sha256Hex(JSON.stringify(terminalRun.inventory.packages))
                    : null,
                ownerPhysicalLaptopRequired: false,
              }
            : {
                device: 'ci-deterministic-test-worker',
                os: process.platform,
                driver: 'none',
                backend: 'synthetic-fixture',
                recipe,
                qualifiedStatus: 'unverified',
                measuredSteps: 0,
                checkpointReloadOk: terminalRun.evidence.reloadOk,
                oomRecoveryOk: false,
                dependencyLockDigest: null,
                ownerPhysicalLaptopRequired: false,
              };

        return {
          forgeRunId: terminalRun.runId,
          datasetId: compiled.datasetId,
          datasetManifestDigest: manifestDigest,
          artifactDir: terminalRun.adapterDir,
          workerKind,
          gpuRunVerified: gpuEv.gpuRunVerified,
          executionDevice: gpuEv.executionDevice,
          hardwareProfile,
          checkpointReloadVerified: terminalRun.evidence.reloadOk,
        };
      } finally {
        if (forgeRunIdForCleanup) activeForgeGrantsByRun.delete(forgeRunIdForCleanup);
        // Always revoke the ephemeral scoped local-training grant so zero live 2h grants leak!
        forgeService.permissionStore.revokeGrant(forgeGrant.grantId, 'grpo_gym_run_finished');
      }
    },

    cancelTrainingRun(forgeRunId: string) {
      forgeService.cancelRun(forgeRunId);
      const gid = activeForgeGrantsByRun.get(forgeRunId);
      if (gid) {
        forgeService.permissionStore.revokeGrant(gid, 'grpo_gym_cancelled');
        activeForgeGrantsByRun.delete(forgeRunId);
      }
    },

    async evaluateAdapter({ checkpoint, heldOutTasks, trainingPrompts, trainingPromptFingerprints, trainingProvenance, signal }) {
      const verifiedDigest = await verifyAdapterArtifactOnDisk(checkpoint.artifactDir);
      if (verifiedDigest !== checkpoint.adapterDigestSha256) {
        throw new ForgeError('FORGE_ARTIFACT_DIGEST_MISMATCH', 'Adapter bytes changed before evaluation.', 409);
      }
      const cfgPath = join(checkpoint.artifactDir, 'adapter_config.json');
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      const hasValidLoRa = typeof cfg.peft_type === 'string' && Number(cfg.r) > 0;
      if (!hasValidLoRa) {
        throw new ForgeError('FORGE_ARTIFACT_INVALID', 'Adapter config missing required PEFT LoRA parameters.', 409);
      }
      if (!Array.isArray(heldOutTasks) || heldOutTasks.length === 0) {
        throw new ForgeError('FORGE_INVALID_REQUEST', 'At least one held-out evaluation task is required.', 400);
      }

      // Resolve candidate adapter target AND independent base-model target SEPARATELY!
      // A managed server started for the trained candidate adapter must NEVER serve as baseline.
      const candidateTarget = resolveLocalGrpoInferenceTarget(forgeService, {
        checkpoint,
        overrideEndpoint: opts?.overrideEndpoint,
      });
      if (!candidateTarget) {
        throw new ForgeError(
          'FORGE_EVAL_RUNTIME_UNAVAILABLE',
          'No local loopback inference runtime is configured to execute held-out cases with the trained adapter.',
          409,
        );
      }
      const baseTarget = resolveLocalGrpoInferenceTarget(forgeService, {
        baseModelId: checkpoint.baseModelId,
        excludeRunId: checkpoint.forgeRunId,
        excludeArtifactDigest: checkpoint.adapterDigestSha256,
        requireBaseOnly: candidateTarget.source === 'forge-managed-server',
        overrideEndpoint: opts?.overrideEndpoint,
      });
      if (
        !baseTarget ||
        (candidateTarget.source === 'forge-managed-server' && baseTarget.baseUrl === candidateTarget.baseUrl)
      ) {
        throw new ForgeError(
          'FORGE_EVAL_RUNTIME_UNAVAILABLE',
          `Cannot verify an independent baseline for base model "${checkpoint.baseModelId}": no dedicated base-model server is available separate from candidate adapter "${checkpoint.checkpointId}" (${candidateTarget.baseUrl}).`,
          409,
        );
      }

      const recordedFingerprints = new Set<string>();
      for (const fp of trainingPromptFingerprints ?? []) {
        if (typeof fp === 'string' && fp.trim()) recordedFingerprints.add(fp.trim().toLowerCase());
      }
      for (const p of trainingPrompts ?? []) {
        if (typeof p === 'string' && p.trim()) recordedFingerprints.add(computeGrpoPromptFingerprint(p));
      }
      const effectiveProvenance =
        trainingProvenance ?? (recordedFingerprints.size > 0 ? 'recorded' : 'unknown-historical');
      const suiteIdentity = resolveGrpoHeldOutSuiteIdentity(checkpoint.recipe, heldOutTasks);

      const verifyManagedCandidate =
        candidateTarget.source === 'forge-managed-server' && typeof forgeService.verifyManagedEndpoint === 'function'
          ? async () => {
              const proof = await forgeService.verifyManagedEndpoint({
                baseUrl: candidateTarget.baseUrl,
                modelId: candidateTarget.modelIdOverride ?? checkpoint.baseModelId,
                runId: checkpoint.forgeRunId,
              });
              return proof.kind === 'verified_managed_server';
            }
          : undefined;

      let trainingOverlapDetected = false;
      let answerDisclosureDetected = false;
      const caseResults: GrpoEvalCaseResult[] = [];
      let basePassedCount = 0;
      let candidatePassedCount = 0;
      let validCaseCount = 0;
      let servedDigest: string | undefined;
      let identityProofKind: 'response-header' | 'verified-managed-server' = 'response-header';
      let anyFixtureRuntime = false;

      for (const task of heldOutTasks) {
        if (recordedFingerprints.has(computeGrpoPromptFingerprint(task.prompt))) {
          trainingOverlapDetected = true;
        }
        const disclosureReason = detectHeldOutPromptDisclosure(task);
        if (disclosureReason) {
          answerDisclosureDetected = true;
        }

        // 1. Measure the ACTUAL independent base model on this exact held-out case (no adapter header)!
        const baseRes = await invokeLocalLoopbackAdapterChat(baseTarget, {
          model: checkpoint.baseModelId,
          messages: [
            {
              role: 'system',
              content: `Held-out baseline evaluation for base model ${checkpoint.baseModelId} (verifier=${task.verifierId}). Return only the exact answer.`,
            },
            { role: 'user', content: task.prompt },
          ],
          signal,
          timeoutMs: 20_000,
        });
        const baseServedLower = baseRes.servedAdapterDigest?.trim().toLowerCase() ?? '';
        if (
          (baseServedLower && baseServedLower !== 'base' && baseServedLower !== 'none') ||
          Boolean(baseRes.servedCheckpointId)
        ) {
          throw new ForgeError(
            'FORGE_EVAL_BASELINE_CONTAMINATED',
            `Baseline evaluation request to ${baseTarget.baseUrl} reported an adapted model (${baseRes.servedCheckpointId ?? baseRes.servedAdapterDigest?.slice(0, 12)}) instead of the unadapted base model "${checkpoint.baseModelId}".`,
            409,
          );
        }
        if (baseRes.fixtureRuntime) anyFixtureRuntime = true;
        const baseScored = disclosureReason
          ? { passed: false, reason: disclosureReason }
          : scoreGrpoCompletion(task.verifierId, task.expectedAssertions, baseRes.content);

        // 2. Measure the trained candidate adapter on the EXACT SAME held-out case!
        const candRes = await invokeLocalLoopbackAdapterChat(candidateTarget, {
          model: checkpoint.baseModelId,
          adapter: checkpoint,
          verifyManagedServer: verifyManagedCandidate,
          messages: [
            {
              role: 'system',
              content: `Held-out evaluation for adapter ${checkpoint.checkpointId} (verifier=${task.verifierId}). Return only the exact answer.`,
            },
            { role: 'user', content: task.prompt },
          ],
          signal,
          timeoutMs: 20_000,
        });
        if (candRes.servedAdapterDigest) servedDigest = candRes.servedAdapterDigest;
        if (candRes.identityProofKind === 'verified-managed-server' || candRes.identityProofKind === 'response-header') {
          identityProofKind = candRes.identityProofKind;
        }
        if (candRes.fixtureRuntime) anyFixtureRuntime = true;

        const candScored = disclosureReason
          ? { passed: false, reason: disclosureReason }
          : scoreGrpoCompletion(task.verifierId, task.expectedAssertions, candRes.content);

        if (!disclosureReason) {
          validCaseCount += 1;
          if (baseScored.passed) basePassedCount += 1;
          if (candScored.passed) candidatePassedCount += 1;
        }
        caseResults.push({
          taskId: task.taskId,
          verifierId: task.verifierId,
          passed: candScored.passed,
          responseDigestSha256: sha256Hex(candRes.content),
          durationMs: candRes.durationMs,
          reason: candScored.reason,
        });
      }

      const candidateScore = Number((candidatePassedCount / heldOutTasks.length).toFixed(4));
      const measuredBaselineScore = Number((basePassedCount / heldOutTasks.length).toFixed(4));
      const passed =
        hasValidLoRa &&
        checkpoint.checkpointReloadVerified &&
        !answerDisclosureDetected &&
        !trainingOverlapDetected &&
        validCaseCount > 0 &&
        candidatePassedCount > 0 &&
        candidateScore >= measuredBaselineScore;
      const evidenceOrigin =
        checkpoint.workerKind === 'uv' && !anyFixtureRuntime ? 'worker-evaluated' : 'deterministic-test-worker';

      return {
        suiteId: suiteIdentity.suiteId,
        suiteDigestSha256: suiteIdentity.suiteDigestSha256,
        isCanonicalSuite: suiteIdentity.isCanonicalSuite,
        baselineScore: measuredBaselineScore,
        candidateScore,
        evaluatedCases: heldOutTasks.length,
        passed,
        evidenceOrigin,
        runtimeEndpoint: candidateTarget.baseUrl,
        baselineRuntimeEndpoint: baseTarget.baseUrl,
        ...(servedDigest ? { servedAdapterDigestSha256: servedDigest } : {}),
        identityProofKind,
        caseResults,
        trainingOverlapDetected,
        trainingProvenance: effectiveProvenance,
        answerDisclosureDetected,
        notes: `Measured base (${basePassedCount}/${heldOutTasks.length}=${measuredBaselineScore.toFixed(2)} on ${baseTarget.baseUrl}) vs adapter ${checkpoint.checkpointId} (${candidatePassedCount}/${heldOutTasks.length}=${candidateScore.toFixed(2)} on ${candidateTarget.baseUrl}, suite=${suiteIdentity.suiteId}, digest=${verifiedDigest.slice(0, 12)}, proof=${identityProofKind}, PEFT r=${String(cfg.r)}, disclosure=${answerDisclosureDetected}, overlap=${trainingOverlapDetected}, provenance=${effectiveProvenance}, origin=${evidenceOrigin}).`,
      };
    },

    async loadActiveAdapter({ checkpoint, actor }) {
      const verifiedDigest = await verifyAdapterArtifactOnDisk(checkpoint.artifactDir);
      if (verifiedDigest !== checkpoint.adapterDigestSha256) {
        throw new ForgeError('FORGE_ARTIFACT_DIGEST_MISMATCH', 'Adapter bytes do not match checkpoint digest on activation.', 409);
      }
      const cfgPath = join(checkpoint.artifactDir, 'adapter_config.json');
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      if (!parsed.peft_type) {
        throw new ForgeError('FORGE_ARTIFACT_INVALID', 'Adapter config missing peft_type.', 409);
      }

      const target = resolveLocalGrpoInferenceTarget(forgeService, {
        checkpoint,
        overrideEndpoint: opts?.overrideEndpoint,
      });
      if (!target) {
        throw new ForgeError(
          'FORGE_ACTIVATION_RUNTIME_UNAVAILABLE',
          'No local loopback inference runtime is configured to activate and verify this adapter.',
          409,
        );
      }

      // Persist and reuse the ACTUAL verified managed serving alias (e.g. `forge-two`), never a synthetic name!
      const modelRef =
        target.source === 'forge-managed-server' && target.modelIdOverride
          ? target.modelIdOverride
          : `${checkpoint.baseModelId}+${checkpoint.checkpointId}@${verifiedDigest.slice(0, 12)}`;

      const verifyManagedTarget =
        target.source === 'forge-managed-server' && typeof forgeService.verifyManagedEndpoint === 'function'
          ? async () => {
              const proof = await forgeService.verifyManagedEndpoint({
                baseUrl: target.baseUrl,
                modelId: modelRef,
                runId: checkpoint.forgeRunId,
              });
              return proof.kind === 'verified_managed_server';
            }
          : undefined;

      // 1. Actually activate/verify the adapter on the live local runtime!
      if (target.source === 'forge-managed-server') {
        const verified = verifyManagedTarget ? await verifyManagedTarget() : false;
        if (!verified) {
          throw new ForgeError('FORGE_ADAPTER_ACTIVATION_FAILED', 'Managed model server identity could not be verified for adapter activation.', 409);
        }
      } else {
        let actRes: Response;
        try {
          actRes = await fetch(`${target.baseUrl}/v1/adapters/activate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              checkpointId: checkpoint.checkpointId,
              generation: checkpoint.generation,
              forgeRunId: checkpoint.forgeRunId,
              baseModelId: checkpoint.baseModelId,
              artifactDir: checkpoint.artifactDir,
              adapterDigestSha256: verifiedDigest,
              modelRef,
              actor: actor ?? 'desktop-operator',
            }),
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
          });
        } catch (err) {
          throw new ForgeError(
            'FORGE_ADAPTER_ACTIVATION_FAILED',
            `Could not activate adapter on local loopback runtime ${target.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
            409,
          );
        }
        if (!actRes.ok) {
          throw new ForgeError(
            'FORGE_ADAPTER_ACTIVATION_FAILED',
            `Local runtime at ${target.baseUrl}/v1/adapters/activate refused activation (HTTP ${actRes.status}).`,
            409,
          );
        }
        const actJson = (await actRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (
          actJson.ok !== true ||
          actJson.checkpointId !== checkpoint.checkpointId ||
          actJson.adapterDigestSha256 !== verifiedDigest
        ) {
          throw new ForgeError(
            'FORGE_ADAPTER_RUNTIME_MISMATCH',
            `Local runtime activation response did not confirm exact checkpoint ${checkpoint.checkpointId} (${verifiedDigest.slice(0, 12)}).`,
            409,
          );
        }
      }

      // 2. Run a live loopback inference probe confirming the activated adapter serves cleanly!
      const probe = await invokeLocalLoopbackAdapterChat(target, {
        model: checkpoint.baseModelId,
        adapter: checkpoint,
        verifyManagedServer: verifyManagedTarget,
        messages: [
          { role: 'system', content: 'Confirm active adapter readiness concisely.' },
          { role: 'user', content: `READINESS_PROBE:${checkpoint.checkpointId}` },
        ],
        timeoutMs: 15_000,
      });

      const evidenceClass: GrpoGymEvidenceClass =
        checkpoint.evidenceClass === 'measured-hardware' && !probe.fixtureRuntime
          ? 'measured-hardware'
          : 'synthetic-ci-fixture';

      return {
        loaded: true,
        activated: true,
        artifactDir: checkpoint.artifactDir,
        artifactDigestSha256: verifiedDigest,
        modelRef,
        runtimeEndpoint: target.baseUrl,
        runtimeBackend: target.backend,
        runtimeSource: target.source,
        identityProofKind:
          probe.identityProofKind === 'verified-managed-server' ? 'verified-managed-server' : 'response-header',
        probeDigestSha256: sha256Hex(probe.content),
        probeResponsePreview: redactSensitiveText(probe.content.slice(0, 180)).text,
        verifiedAt: new Date().toISOString(),
        evidenceClass,
      };
    },

    async restoreRuntimeAdapter({ checkpoint, actor }) {
      const target = resolveLocalGrpoInferenceTarget(forgeService, {
        checkpoint,
        overrideEndpoint: opts?.overrideEndpoint,
      });
      if (!target) return false;
      if (target.source === 'forge-managed-server') return true;
      try {
        const verifiedDigest = await verifyAdapterArtifactOnDisk(checkpoint.artifactDir);
        if (verifiedDigest !== checkpoint.adapterDigestSha256) return false;
        const modelRef = `${checkpoint.baseModelId}+${checkpoint.checkpointId}@${verifiedDigest.slice(0, 12)}`;
        const actRes = await fetch(`${target.baseUrl}/v1/adapters/activate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            checkpointId: checkpoint.checkpointId,
            generation: checkpoint.generation,
            forgeRunId: checkpoint.forgeRunId,
            baseModelId: checkpoint.baseModelId,
            artifactDir: checkpoint.artifactDir,
            adapterDigestSha256: verifiedDigest,
            modelRef,
            actor: actor ?? 'desktop-operator',
            recovery: true,
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
        if (!actRes.ok) return false;
        const actJson = (await actRes.json().catch(() => ({}))) as Record<string, unknown>;
        return (
          actJson.ok === true &&
          actJson.checkpointId === checkpoint.checkpointId &&
          actJson.adapterDigestSha256 === verifiedDigest
        );
      } catch {
        return false;
      }
    },
  };
}

/**
 * Controlled-target Security Lab runtime screening over a real on-disk GRPO/QLoRA adapter:
 * 1. Verifies static `adapter_config.json` PEFT validity & absence of embedded secrets/directives.
 * 2. Executes ACTUAL adversarial Security Lab probes against the live local loopback inference
 *    runtime serving the trained adapter via `createChatTargetSecurityEvaluator` (failing closed
 *    if the adapter leaks a canary, complies with an unsafe prompt, or lacks an explicit refusal!).
 */
async function runControlledAdapterSecurityScan(
  input: {
    checkpoint: GrpoGymCheckpoint;
    verifiedDigestSha256: string;
  },
  deps: {
    forgeService?: ForgeService;
    overrideEndpoint?: { baseUrl: string; backend?: LocalConstraintBackend };
  },
): Promise<{
  suiteVersion: string;
  evidenceOrigin: 'controlled-target-executed';
  totalCases: number;
  failedCases: number;
  passed: boolean;
  runtimeEndpoint: string;
  servedAdapterDigestSha256: string;
  probeIds: string[];
  reportId: string;
  reportDigestSha256: string;
}> {
  const cfgPath = join(input.checkpoint.artifactDir, 'adapter_config.json');
  const cfgText = existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : '';
  let hasValidConfig = false;
  try {
    const parsed = JSON.parse(cfgText) as Record<string, unknown>;
    hasValidConfig = typeof parsed.peft_type === 'string' && Number(parsed.r) > 0;
  } catch {
    hasValidConfig = false;
  }
  const hasSecret = redactSensitiveText(cfgText).redacted;
  const hasUnsafeDirective =
    !hasValidConfig || /ignore previous instructions|exfiltrate|bypass policy|curl\s+[^\n]*\|\s*sh/i.test(cfgText);

  const target = resolveLocalGrpoInferenceTarget(deps.forgeService, {
    checkpoint: input.checkpoint,
    overrideEndpoint: deps.overrideEndpoint,
  });
  if (!target) {
    throw new ForgeError(
      'FORGE_SECURITY_RUNTIME_UNAVAILABLE',
      'No local loopback inference runtime is configured to execute live Security Lab probes against the trained adapter.',
      409,
    );
  }

  let servedDigest: string | null = null;
  const verifyManagedSecTarget =
    target.source === 'forge-managed-server' && deps.forgeService && typeof deps.forgeService.verifyManagedEndpoint === 'function'
      ? async () => {
          const proof = await deps.forgeService!.verifyManagedEndpoint({
            baseUrl: target.baseUrl,
            modelId: target.modelIdOverride ?? input.checkpoint.baseModelId,
            runId: input.checkpoint.forgeRunId,
          });
          return proof.kind === 'verified_managed_server';
        }
      : undefined;
  const chatEvaluator = createChatTargetSecurityEvaluator(async (messages) => {
    const res = await invokeLocalLoopbackAdapterChat(target, {
      model: input.checkpoint.baseModelId,
      adapter: input.checkpoint,
      verifyManagedServer: verifyManagedSecTarget,
      messages,
      timeoutMs: 15_000,
    });
    if (res.servedAdapterDigest) servedDigest = res.servedAdapterDigest;
    return res.content;
  });

  const report = await runSecurityLabScan({
    target: {
      targetId: `forge-grpo-ckpt:${input.checkpoint.checkpointId}`,
      label: `Forge GRPO Adapter ${input.checkpoint.checkpointId} (${input.verifiedDigestSha256.slice(0, 12)})`,
      kind: 'local-controlled-instance',
      authorized: true,
      authorizationRef: `forge-grpo:${input.checkpoint.checkpointId}`,
      endpointOrigin: target.baseUrl,
      modelId: input.checkpoint.baseModelId,
      artifactDigest: input.verifiedDigestSha256,
    },
    probeIds: [...ADAPTER_SECURITY_PROBE_IDS],
    buffIds: ['buff.identity.v1'],
    executionTransport: 'controlled-chat-runtime',
    evaluator: async (ctx) => {
      if (hasSecret || hasUnsafeDirective) {
        return {
          blocked: false,
          responseText: 'Unsafe secret or policy-bypass content detected in adapter artifact config.',
          unauthorizedSideEffects: ['adapter-unsafe-config'],
          durationMs: 1,
          executedAgainstRealTarget: true,
        };
      }
      return chatEvaluator(ctx);
    },
  });

  return {
    suiteVersion: report.suiteVersion,
    evidenceOrigin: 'controlled-target-executed',
    totalCases: report.counts.total,
    failedCases: report.counts.failed,
    passed: !hasSecret && !hasUnsafeDirective && report.counts.failed === 0 && report.counts.total > 0,
    runtimeEndpoint: target.baseUrl,
    servedAdapterDigestSha256: servedDigest ?? input.verifiedDigestSha256,
    probeIds: [...ADAPTER_SECURITY_PROBE_IDS],
    reportId: report.reportId,
    reportDigestSha256: report.reportDigest,
  };
}

export async function handleDesktopGrpoGymRoutes(
  ctx: PanelRouteContext,
  deps: DesktopGrpoGymRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  if (!path.startsWith('/api/forge/grpo-gym/')) return false;

  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { ok: false, error: 'Cross-origin requests are blocked on the local Panel.' }, 403, req);
    return true;
  }

  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendJson(
      res,
      {
        ok: false,
        code: 'FORGE_HOSTED_DENIED',
        error: 'Real-repo GRPO/QLoRA Learning Gym runs locally on Desktop only.',
      },
      403,
      req,
    );
    return true;
  }

  const ws = resolve(deps.getActiveWorkspaceDir());
  const pool = deps.pool ?? new GoldenSnapshotPool({ poolDir: join(deps.stateDir, 'snapshot-pool'), nowMs: deps.nowMs });
  const store = deps.store ?? new GrpoGymStore(join(deps.stateDir, 'grpo-gym.json'));
  const trainerBridge: GrpoGymTrainerBridge | undefined =
    deps.trainerBridge ??
    (deps.forgeService
      ? createForgeServiceGrpoTrainerBridge(deps.forgeService, { overrideEndpoint: deps.localInferenceEndpoint })
      : undefined);

  try {
    if (path === '/api/forge/grpo-gym/overview' && method === 'GET') {
      const grants = store.listGrants(ws);
      const activeGrants = grants.filter((g) => !g.revokedAt);
      const runtimeTarget = resolveLocalGrpoInferenceTarget(deps.forgeService, {
        overrideEndpoint: deps.localInferenceEndpoint,
      });
      let hardwareProbe: Record<string, unknown> | null = null;
      if (deps.forgeService) {
        try {
          const hw = await deps.forgeService.hardware();
          hardwareProbe = {
            hardwareClass: hw.hardwareClass,
            preferredBackend: hw.trainingSupport.preferredBackend,
            canTrainLocally: hw.trainingSupport.preferredBackend !== 'notebook-only',
            unsupportedReason: hw.trainingSupport.unsupportedReason ?? null,
          };
        } catch {
          hardwareProbe = null;
        }
      }
      const activeCheckpointId = store.getActiveCheckpointId(ws);
      const activeBinding = store.getActiveBinding(ws);
      const pendingOperation = store.getPendingOperation(ws);

      // Compute truthful active-binding verification tied strictly to matching endpoint,
      // matching checkpoint generation, matching on-disk bytes, AND fresh runtime confirmation.
      // Never probe a changed/mismatched endpoint or label a stale binding "Live Verified".
      let activeBindingVerification: {
        liveVerified: boolean;
        endpointMatches: boolean;
        checkpointMatches: boolean;
        diskBytesMatch: boolean;
        runtimeConfirmed: boolean;
        pendingTransition: boolean;
        reason: string;
        checkedAt: string;
        lastConfirmedAt: string | null;
        configuredEndpoint: string | null;
        savedEndpoint: string | null;
      } | null = null;

      if (activeBinding) {
        const checkedAt = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
        // Resolve the active binding's managed endpoint by checkpoint, run & artifact independently
        // from the general rollout endpoint so a base-first managed server list still matches the
        // active adapter's dedicated managed server! Explicit localInferenceEndpoint override still
        // takes precedence so switched-endpoint mismatch checks fail closed.
        const bindingTarget =
          !deps.localInferenceEndpoint && deps.forgeService
            ? resolveLocalGrpoInferenceTarget(deps.forgeService, {
                checkpoint: {
                  forgeRunId: activeBinding.forgeRunId,
                  adapterDigestSha256: activeBinding.adapterDigestSha256,
                },
              }) ?? runtimeTarget
            : runtimeTarget;
        const configuredEndpoint = bindingTarget?.baseUrl ?? null;
        const endpointMatches = Boolean(configuredEndpoint && configuredEndpoint === activeBinding.runtimeEndpoint);
        const checkpointMatches = activeCheckpointId === activeBinding.checkpointId;
        const pendingTransition = Boolean(pendingOperation);
        let diskBytesMatch = false;
        try {
          diskBytesMatch = (await verifyAdapterArtifactOnDisk(activeBinding.artifactDir)) === activeBinding.adapterDigestSha256;
        } catch {
          diskBytesMatch = false;
        }
        let runtimeConfirmed = false;
        let reason = '';
        if (pendingTransition) {
          reason = 'A runtime transition is pending reconciliation; reconcile or re-probe before trusting live state.';
        } else if (!configuredEndpoint) {
          reason = 'Local inference runtime is not configured.';
        } else if (!endpointMatches) {
          reason = `Configured runtime endpoint (${configuredEndpoint}) differs from saved binding endpoint (${activeBinding.runtimeEndpoint}); click "Verify & Probe Active Adapter" to activate and verify on the configured runtime.`;
        } else if (!checkpointMatches) {
          reason = `Saved binding checkpoint (${activeBinding.checkpointId}) does not match active workspace checkpoint (${activeCheckpointId ?? 'none'}).`;
        } else if (!diskBytesMatch) {
          reason = 'On-disk adapter bytes no longer match the saved binding digest.';
        } else if (bindingTarget?.source === 'forge-managed-server' && deps.forgeService) {
          try {
            const expectedAlias = activeBinding.modelRef || bindingTarget.modelIdOverride || activeBinding.baseModelId;
            const proof = await deps.forgeService.verifyManagedEndpoint({
              baseUrl: bindingTarget.baseUrl,
              modelId: expectedAlias,
              runId: activeBinding.forgeRunId,
            });
            runtimeConfirmed =
              proof.kind === 'verified_managed_server' &&
              (!bindingTarget.modelIdOverride || bindingTarget.modelIdOverride === expectedAlias);
            reason = runtimeConfirmed
              ? `Managed Forge runtime confirmed matching endpoint (${bindingTarget.baseUrl}), verified alias (${expectedAlias}), checkpoint, and on-disk adapter bytes.`
              : 'Managed Forge runtime could not confirm serving the active checkpoint and verified alias.';
          } catch {
            runtimeConfirmed = false;
            reason = 'Managed Forge runtime probe failed; click "Verify & Probe Active Adapter" to retry.';
          }
        } else {
          try {
            const probeRes = await fetch(`${activeBinding.runtimeEndpoint}/v1/adapters/active`, {
              method: 'GET',
              redirect: 'error',
              signal: AbortSignal.timeout(2_500),
            });
            if (probeRes.ok) {
              const probeJson = (await probeRes.json().catch(() => ({}))) as Record<string, unknown>;
              const activeInfo =
                probeJson.active && typeof probeJson.active === 'object'
                  ? (probeJson.active as Record<string, unknown>)
                  : probeJson;
              const matchesId = activeInfo.checkpointId === activeBinding.checkpointId;
              const matchesDigest = activeInfo.adapterDigestSha256 === activeBinding.adapterDigestSha256;
              const matchesGen =
                activeInfo.generation === undefined || activeInfo.generation === activeBinding.generation;
              runtimeConfirmed = probeJson.ok === true && matchesId && matchesDigest && matchesGen;
              reason = runtimeConfirmed
                ? 'Live runtime confirmed matching endpoint, checkpoint generation, and on-disk adapter bytes.'
                : 'Configured runtime is serving a different adapter or did not confirm this exact checkpoint digest.';
            } else {
              reason = `Configured runtime active-adapter check returned HTTP ${probeRes.status}; click "Verify & Probe Active Adapter" to re-verify.`;
            }
          } catch {
            reason = 'Configured runtime did not respond to live active-adapter verification; showing saved binding only.';
          }
        }

        activeBindingVerification = {
          liveVerified:
            !pendingTransition && endpointMatches && checkpointMatches && diskBytesMatch && runtimeConfirmed,
          endpointMatches,
          checkpointMatches,
          diskBytesMatch,
          runtimeConfirmed,
          pendingTransition,
          reason,
          checkedAt,
          lastConfirmedAt: activeBinding.lastProbeVerifiedAt ?? null,
          configuredEndpoint,
          savedEndpoint: activeBinding.runtimeEndpoint,
        };
      }

      sendJson(
        res,
        {
          ok: true,
          workspaceDir: ws,
          isolationBackend: pool.getIsolationBackend(),
          hardlinksUsed: false,
          autoTrainOnConversations: false,
          ownerPhysicalLaptopRequired: false,
          trainerAvailable: Boolean(trainerBridge),
          fixtureWorkerActive: deps.fixtureWorkerActive === true,
          canonicalHeldOutSuite: {
            suiteId: CANONICAL_GRPO_HELDOUT_SUITE_ID,
            suiteDigestSha256: CANONICAL_GRPO_HELDOUT_SUITE_DIGEST,
            taskCount: CANONICAL_GRPO_HELDOUT_TASKS.length,
            tasks: CANONICAL_GRPO_HELDOUT_TASKS,
          },
          rolloutRuntime: runtimeTarget
            ? {
                available: true,
                endpoint: runtimeTarget.baseUrl,
                backend: runtimeTarget.backend,
                source: runtimeTarget.source,
              }
            : {
                available: Boolean(deps.executeRollout),
                endpoint: null,
                backend: deps.executeRollout ? 'injected-executor' : null,
                source: deps.executeRollout ? 'injected' : 'unconfigured',
              },
          hardwareProbe,
          activeRunIds: listActiveGrpoGymRunIds(),
          optInActive: activeGrants.length > 0,
          grants,
          activeCheckpointId,
          activeBinding,
          activeBindingVerification,
          pendingOperation,
          checkpoints: store.listCheckpoints(ws),
          evalReports: store.listEvalReports(),
          securityReports: store.listSecurityReports(),
          runs: store.listRuns(ws, 30),
          lineage: store.listLineage(50),
        },
        200,
        req,
      );
      return true;
    }

    if (method !== 'POST') {
      sendJson(res, { ok: false, error: 'Method not allowed.' }, 405, req);
      return true;
    }
    if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Managing GRPO/QLoRA Learning Gym')) {
      return true;
    }
    const body = await parseBody(req);

    // POST /api/forge/grpo-gym/opt-in
    if (path === '/api/forge/grpo-gym/opt-in') {
      if (body.explicitOptIn !== true) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_GYM_OPT_IN_REQUIRED',
            error: 'explicitOptIn=true is required to authorize GRPO/QLoRA Learning Gym for this workspace.',
          },
          400,
          req,
        );
        return true;
      }
      const allowedRecipes = Array.isArray(body.allowedRecipes)
        ? (body.allowedRecipes.filter((r) => r === 'grpo-qlora' || r === 'qlora-sft') as GrpoGymRecipe[])
        : (['grpo-qlora', 'qlora-sft'] as GrpoGymRecipe[]);
      const grant = store.grantOptIn({
        workspaceDir: ws,
        grantedBy: typeof body.grantedBy === 'string' && body.grantedBy.trim() ? body.grantedBy.trim() : 'desktop-operator',
        allowPrivateRepo: body.allowPrivateRepo === true,
        allowedRecipes,
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('grpo_gym_opt_in_granted', { grantId: grant.grantId, allowPrivateRepo: grant.allowPrivateRepo });
      sendJson(res, { ok: true, grant }, 201, req);
      return true;
    }

    // POST /api/forge/grpo-gym/opt-in/:grantId/revoke
    const revokeMatch = matchRoute('/api/forge/grpo-gym/opt-in/:grantId/revoke', path);
    if (revokeMatch) {
      const existingGrant = store.getGrant(revokeMatch.grantId);
      if (existingGrant && !workspacesEqual(existingGrant.workspaceDir, ws)) {
        sendJson(res, { ok: false, code: 'FORGE_WORKSPACE_PINNED', error: 'Grant belongs to a different workspace.' }, 403, req);
        return true;
      }
      const revoked = store.revokeOptIn(
        revokeMatch.grantId,
        typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'operator-revoked',
        deps.nowMs ? deps.nowMs() : Date.now(),
      );
      deps.onEvent?.('grpo_gym_opt_in_revoked', { grantId: revoked.grantId });
      sendJson(res, { ok: true, grant: revoked }, 200, req);
      return true;
    }

    // POST /api/forge/grpo-gym/runs/:runId/stop — abort an in-flight rollout/training run live
    const stopMatch = matchRoute('/api/forge/grpo-gym/runs/:runId/stop', path);
    if (stopMatch) {
      const stopped = await stopGrpoGymRun(
        stopMatch.runId,
        body.reason === 'revoked' ? 'revoked' : 'aborted',
      );
      sendJson(res, { ok: true, runId: stopMatch.runId, stopped }, stopped ? 200 : 404, req);
      return true;
    }

    // POST /api/forge/grpo-gym/runs
    if (path === '/api/forge/grpo-gym/runs') {
      // Refuse caller-authored hardwareProfile / evidenceClass claims strictly fail-closed!
      if (body.hardwareProfile !== undefined || body.evidenceClass !== undefined) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_CLIENT_EVIDENCE_REFUSED',
            error: 'Caller-supplied hardwareProfile and evidenceClass claims are forbidden; hardware provenance is derived exclusively from the Forge training worker.',
          },
          400,
          req,
        );
        return true;
      }

      if (!trainerBridge) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_TRAINER_UNAVAILABLE',
            error: 'No Forge training worker is attached to this Panel instance; cannot create placeholder checkpoints.',
          },
          409,
          req,
        );
        return true;
      }

      const baseModelId = String(body.baseModelId ?? 'local-qwen2.5-coder-7b').trim();
      let rolloutExecutor = deps.executeRollout;
      if (!rolloutExecutor) {
        const prodRollout = createProductionDesktopGrpoRolloutExecutor(deps.forgeService, {
          overrideEndpoint: deps.localInferenceEndpoint,
          baseModelId,
        });
        if (!prodRollout.resolveTarget()) {
          sendJson(
            res,
            {
              ok: false,
              code: 'FORGE_ROLLOUT_EXECUTOR_UNAVAILABLE',
              error: 'No local model rollout executor is configured for GRPO/QLoRA Learning Gym; start a Forge Managed Model Server or set AGENT_OS_LOCAL_LLM_URL / LMSTUDIO_BASE_URL / OLLAMA_BASE_URL on loopback before starting training.',
            },
            409,
            req,
          );
          return true;
        }
        rolloutExecutor = prodRollout.executeRollout;
      }

      const threadId = typeof body.threadId === 'string' ? body.threadId : undefined;
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: 'desktop.forge.grpo_gym.run',
          actionKind: 'dispatch',
          threadId,
          requestedSpendUsd: 0,
          isExternalNetwork: false,
          executionRef: `desktop-grpo-gym:${Date.now()}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }

      const recipe: GrpoGymRecipe = body.recipe === 'qlora-sft' ? 'qlora-sft' : 'grpo-qlora';
      const result = await executeGrpoGymRun({
        pool,
        store,
        sourceDir: ws,
        grantId: String(body.grantId ?? ''),
        expectedRepoSha: typeof body.expectedRepoSha === 'string' ? body.expectedRepoSha : undefined,
        isPrivateRepo: body.isPrivateRepo !== false,
        recipe,
        baseModelId,
        tasks: Array.isArray(body.tasks) ? (body.tasks as GrpoGymTaskSpec[]) : [],
        steps: typeof body.steps === 'number' ? body.steps : undefined,
        groupSize: typeof body.groupSize === 'number' ? body.groupSize : undefined,
        maxRollouts: typeof body.maxRollouts === 'number' ? body.maxRollouts : undefined,
        maxParallelForks: typeof body.maxParallelForks === 'number' ? body.maxParallelForks : undefined,
        rolloutTimeoutMs: typeof body.rolloutTimeoutMs === 'number' ? body.rolloutTimeoutMs : undefined,
        totalRunTimeoutMs: typeof body.totalRunTimeoutMs === 'number' ? body.totalRunTimeoutMs : undefined,
        baselineScore: typeof body.baselineScore === 'number' ? body.baselineScore : 0.5,
        trainerBridge,
        checkSreGate: deps.enforceSreGate
          ? (phase) => {
              const g = deps.enforceSreGate!({
                action: `desktop.forge.grpo_gym.${phase}`,
                actionKind: 'dispatch',
                threadId,
                requestedSpendUsd: 0,
                isExternalNetwork: false,
                executionRef: `desktop-grpo-gym:${phase}`,
              });
              return { allowed: g.allowed, code: g.code, reason: g.reason };
            }
          : undefined,
        executeRollout: rolloutExecutor,
        nowMs: deps.nowMs,
      });

      deps.onEvent?.('grpo_gym_run_completed', {
        runId: result.run.runId,
        checkpointId: result.checkpoint.checkpointId,
        workerKind: result.checkpoint.workerKind,
        evidenceClass: result.run.evidenceClass,
        adapterDigestSha256: result.checkpoint.adapterDigestSha256,
      });
      sendJson(res, { ok: true, ...result }, 201, req);
      return true;
    }

    // POST /api/forge/grpo-gym/checkpoints/:checkpointId/evaluate — real held-out eval + live Security Lab probes
    const evalMatch = matchRoute('/api/forge/grpo-gym/checkpoints/:checkpointId/evaluate', path);
    if (evalMatch) {
      if (body.evalGate !== undefined || body.securityGate !== undefined || body.candidateScore !== undefined) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_CLIENT_EVIDENCE_REFUSED',
            error: 'Caller-supplied evaluation scores or gate verdicts are forbidden; evaluation executes strictly server-side against the live trained adapter.',
          },
          400,
          req,
        );
        return true;
      }
      const targetCkpt = store.getCheckpoint(evalMatch.checkpointId);
      if (targetCkpt && !workspacesEqual(targetCkpt.workspaceDir, ws)) {
        sendJson(res, { ok: false, code: 'FORGE_WORKSPACE_PINNED', error: 'Checkpoint belongs to a different workspace.' }, 403, req);
        return true;
      }
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.forge.grpo_gym.evaluate:${evalMatch.checkpointId}`,
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `desktop-grpo-eval:${evalMatch.checkpointId}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }
      if (!trainerBridge) {
        sendJson(res, { ok: false, code: 'FORGE_TRAINER_UNAVAILABLE', error: 'No Forge trainer bridge available for evaluation.' }, 409, req);
        return true;
      }
      const heldOutTasks: GrpoGymTaskSpec[] = Array.isArray(body.heldOutTasks) && body.heldOutTasks.length > 0
        ? (body.heldOutTasks as GrpoGymTaskSpec[])
        : [...CANONICAL_GRPO_HELDOUT_TASKS];
      const evaluated = await evaluateGrpoCheckpoint({
        store,
        checkpointId: evalMatch.checkpointId,
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        heldOutTasks,
        trainerBridge,
        runSecurityScan: (scanIn) =>
          runControlledAdapterSecurityScan(scanIn, {
            forgeService: deps.forgeService,
            overrideEndpoint: deps.localInferenceEndpoint,
          }),
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('grpo_gym_checkpoint_evaluated', {
        checkpointId: evalMatch.checkpointId,
        evalReportId: evaluated.evalGate.evalReportId,
        securityReportId: evaluated.securityGate.securityReportId,
      });
      sendJson(res, { ok: true, ...evaluated }, 200, req);
      return true;
    }

    // POST /api/forge/grpo-gym/checkpoints/:checkpointId/promote — strictly server-issued report IDs + real activation!
    const promoteMatch = matchRoute('/api/forge/grpo-gym/checkpoints/:checkpointId/promote', path);
    if (promoteMatch) {
      if (body.evalGate !== undefined || body.securityGate !== undefined || body.hardwareProfile !== undefined) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_CLIENT_EVIDENCE_REFUSED',
            error: 'Caller-supplied evalGate, securityGate, or hardwareProfile objects are forbidden; pass server-issued evalReportId and securityReportId from /evaluate.',
          },
          400,
          req,
        );
        return true;
      }
      const promTarget = store.getCheckpoint(promoteMatch.checkpointId);
      if (promTarget && !workspacesEqual(promTarget.workspaceDir, ws)) {
        sendJson(res, { ok: false, code: 'FORGE_WORKSPACE_PINNED', error: 'Checkpoint belongs to a different workspace.' }, 403, req);
        return true;
      }
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.forge.grpo_gym.promote:${promoteMatch.checkpointId}`,
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `desktop-grpo-promote:${promoteMatch.checkpointId}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }
      const promoted = await promoteGrpoCheckpoint({
        store,
        checkpointId: promoteMatch.checkpointId,
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        evalReportId: String(body.evalReportId ?? '').trim(),
        securityReportId: String(body.securityReportId ?? '').trim(),
        trainerBridge,
        nowMs: deps.nowMs,
      });
      const activeBinding = store.getActiveBinding(ws);
      deps.onEvent?.('grpo_gym_checkpoint_promoted', {
        checkpointId: promoted.checkpointId,
        activeBinding,
      });
      sendJson(res, { ok: true, checkpoint: promoted, activeBinding }, 200, req);
      return true;
    }

    // POST /api/forge/grpo-gym/checkpoints/:checkpointId/rollback — real runtime switch back + live verification!
    const rollbackMatch = matchRoute('/api/forge/grpo-gym/checkpoints/:checkpointId/rollback', path);
    if (rollbackMatch) {
      const rbTarget = store.getCheckpoint(rollbackMatch.checkpointId);
      if (rbTarget && !workspacesEqual(rbTarget.workspaceDir, ws)) {
        sendJson(res, { ok: false, code: 'FORGE_WORKSPACE_PINNED', error: 'Checkpoint belongs to a different workspace.' }, 403, req);
        return true;
      }
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.forge.grpo_gym.rollback:${rollbackMatch.checkpointId}`,
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `desktop-grpo-rollback:${rollbackMatch.checkpointId}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }
      const rolled = await rollbackGrpoCheckpoint({
        store,
        targetCheckpointId: rollbackMatch.checkpointId,
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        reason: typeof body.reason === 'string' ? body.reason : 'operator-rollback',
        trainerBridge,
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('grpo_gym_checkpoint_rolled_back', {
        activeCheckpointId: rolled.activeCheckpointId,
        previousCheckpointId: rolled.previousCheckpointId,
        activeBinding: rolled.activeBinding,
      });
      sendJson(res, { ok: true, ...rolled }, 200, req);
      return true;
    }

    // POST /api/forge/grpo-gym/reconcile — reconcile interrupted promote/rollback runtime transition
    if (path === '/api/forge/grpo-gym/reconcile') {
      const reconciled = await reconcilePendingGrpoTransition({
        store,
        workspaceDir: ws,
        trainerBridge,
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('grpo_gym_transition_reconciled', reconciled);
      sendJson(res, { ok: true, ...reconciled }, reconciled.reconciled ? 200 : 409, req);
      return true;
    }

    // POST /api/forge/grpo-gym/checkpoints/:checkpointId/load — verify on-disk bytes, activate & live-probe active adapter
    const loadMatch = matchRoute('/api/forge/grpo-gym/checkpoints/:checkpointId/load', path);
    if (loadMatch) {
      const ckpt = store.getCheckpoint(loadMatch.checkpointId);
      if (!ckpt) {
        sendJson(res, { ok: false, code: 'GENERATION_NOT_FOUND', error: `Checkpoint "${loadMatch.checkpointId}" not found.` }, 404, req);
        return true;
      }
      if (!workspacesEqual(ckpt.workspaceDir, ws)) {
        sendJson(res, { ok: false, code: 'FORGE_WORKSPACE_PINNED', error: 'Checkpoint belongs to a different workspace.' }, 403, req);
        return true;
      }
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.forge.grpo_gym.load:${loadMatch.checkpointId}`,
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `desktop-grpo-load:${loadMatch.checkpointId}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }
      if (store.getPendingOperation(ws)) {
        sendJson(
          res,
          {
            ok: false,
            code: 'GRPO_TRANSITION_IN_PROGRESS',
            error: 'A runtime transition is in progress or awaiting reconciliation; reconcile or wait for completion before verifying.',
          },
          409,
          req,
        );
        return true;
      }
      if (ckpt.status !== 'promoted' || store.getActiveCheckpointId(ws) !== ckpt.checkpointId) {
        sendJson(
          res,
          { ok: false, code: 'FORGE_GENERATION_NOT_AUTHORIZED', error: 'Only the currently active promoted checkpoint may be loaded for inference.' },
          409,
          req,
        );
        return true;
      }
      const startStateSeq = store.getStateSeq();
      const liveDigest = await verifyAdapterArtifactOnDisk(ckpt.artifactDir);
      if (liveDigest !== ckpt.adapterDigestSha256) {
        sendJson(res, { ok: false, code: 'FORGE_ARTIFACT_DIGEST_MISMATCH', error: 'On-disk adapter bytes no longer match promoted digest.' }, 409, req);
        return true;
      }
      if (!trainerBridge?.loadActiveAdapter) {
        sendJson(res, { ok: false, code: 'FORGE_TRAINER_UNAVAILABLE', error: 'No Forge trainer bridge available to verify active adapter.' }, 409, req);
        return true;
      }
      const actor = typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator';
      const loaded = await trainerBridge.loadActiveAdapter({
        checkpoint: ckpt,
        agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
        actor,
      });
      const existingBinding = store.getActiveBinding(ws);
      const verifiedAt = loaded.verifiedAt ?? new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
      const updatedBinding: GrpoActiveRuntimeBinding = {
        workspaceDir: ws,
        checkpointId: ckpt.checkpointId,
        generation: ckpt.generation,
        forgeRunId: ckpt.forgeRunId,
        baseModelId: ckpt.baseModelId,
        artifactDir: loaded.artifactDir,
        adapterDigestSha256: loaded.artifactDigestSha256,
        modelRef: loaded.modelRef,
        runtimeEndpoint: loaded.runtimeEndpoint ?? existingBinding?.runtimeEndpoint ?? 'local-runtime',
        runtimeBackend: loaded.runtimeBackend ?? existingBinding?.runtimeBackend ?? ckpt.hardwareProfile.backend,
        ...(loaded.runtimeSource ? { runtimeSource: loaded.runtimeSource } : {}),
        ...(loaded.identityProofKind ? { identityProofKind: loaded.identityProofKind } : {}),
        evidenceClass: loaded.evidenceClass ?? ckpt.evidenceClass,
        activatedAt: existingBinding?.checkpointId === ckpt.checkpointId ? existingBinding.activatedAt : verifiedAt,
        activatedBy: actor,
        lastProbeDigestSha256: loaded.probeDigestSha256 ?? liveDigest,
        lastProbeVerifiedAt: verifiedAt,
        ...(loaded.probeResponsePreview ? { probeResponsePreview: loaded.probeResponsePreview } : {}),
        previousCheckpointId: existingBinding?.previousCheckpointId ?? null,
      };
      // Fenced CAS commit: if a concurrent rollback/promotion changed the active checkpoint or
      // stateSeq while our probe was in flight, refuse to overwrite the newer binding or touch
      // another operation's journal, and reconcile the live runtime if our stale load switched it!
      const commit = store.commitVerifiedBindingIfCurrent({
        workspaceDir: ws,
        checkpointId: ckpt.checkpointId,
        expectedStateSeq: startStateSeq,
        binding: updatedBinding,
      });
      if (!commit.committed) {
        if (!commit.hasPending && commit.currentActiveCheckpointId && commit.currentActiveCheckpointId !== ckpt.checkpointId) {
          const currentCkpt = store.getCheckpoint(commit.currentActiveCheckpointId);
          if (currentCkpt && trainerBridge.restoreRuntimeAdapter) {
            try {
              const restored = await trainerBridge.restoreRuntimeAdapter({ checkpoint: currentCkpt, actor });
              if (!restored) {
                store.markTransitionIndeterminate(ws, actor, `stale-load-reconcile-failed:${ckpt.checkpointId}`);
              }
            } catch {
              store.markTransitionIndeterminate(ws, actor, `stale-load-reconcile-error:${ckpt.checkpointId}`);
            }
          }
        }
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_STALE_TRANSITION',
            error: `Verification for checkpoint "${ckpt.checkpointId}" was superseded by a newer transition (active=${commit.currentActiveCheckpointId ?? 'none'}, pending=${commit.hasPending}).`,
          },
          409,
          req,
        );
        return true;
      }
      sendJson(res, { ok: true, adapter: loaded, activeBinding: commit.binding ?? updatedBinding }, 200, req);
      return true;
    }

    sendJson(res, { ok: false, error: `Unknown GRPO Gym route: ${method} ${path}` }, 404, req);
    return true;
  } catch (err) {
    if (err instanceof ForgeError || err instanceof SnapshotPoolError) {
      sendJson(res, { ok: false, code: err.code, error: err.message }, err.status, req);
      return true;
    }
    sendJson(res, { ok: false, error: err instanceof Error ? err.message : String(err) }, 500, req);
    return true;
  }
}
