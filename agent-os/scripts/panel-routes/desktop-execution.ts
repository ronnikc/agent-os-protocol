// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLoopbackChatClient, type LocalConstraintBackend } from '@agent-os/adapters';
import type { DesktopModelSelectionState, ScopedDesktopAgent } from './desktop-workspaces-routes.js';

export interface DesktopGrpoActiveBindingRef {
  checkpointId: string;
  generation: number;
  forgeRunId?: string;
  modelRef?: string;
  baseModelId?: string;
  adapterDigestSha256: string;
  runtimeEndpoint: string;
  runtimeBackend?: string;
  runtimeSource?: 'forge-managed-server' | 'local-loopback-env' | 'explicit-override';
}

export interface DesktopExecution {
  /** Never infer a binding from a name or a client-supplied revision. */
  boundGeneration?: (agentId: string) => string | undefined;
  /** Phase 46 (T17): Optional explicit GRPO/QLoRA active runtime binding for agents opting into `grpo-active`. */
  grpoActiveBinding?: (agentId?: string) => DesktopGrpoActiveBindingRef | null | undefined;
  /** Phase 46 (T17): Authoritative active checkpoint ID to block dispatch on checkpoint/binding disagreement. */
  grpoActiveCheckpointId?: () => string | null | undefined;
  /** Phase 46 (T17): Blocks GRPO dispatch while an interrupted promote/rollback transition awaits reconciliation. */
  grpoPendingOperation?: () => { operationId: string; kind: string; phase: string } | null | undefined;
  /** Optional managed-server verifier confirming the active GRPO endpoint serves the exact bound checkpoint when no digest header is returned. */
  verifyManagedGrpoBinding?: (active: DesktopGrpoActiveBindingRef) => Promise<boolean>;
  /** Optional runner override for executing an explicitly GRPO-bound Desktop agent job. */
  resolveGrpoRunner?: (agentId: string, active: DesktopGrpoActiveBindingRef) => Promise<{
    candidate: { candidateRevision: string; model: string };
    execute: (prompt: string, signal: AbortSignal, service: boolean) => Promise<{ content: string }>;
  }>;
  resolveRunner?: (agentId: string) => Promise<{
    candidate: { candidateRevision: string; model: string };
    execute: (prompt: string, signal: AbortSignal, service: boolean) => Promise<{ content: string }>;
  }>;
  refuseUnpaired?: () => boolean;
  /** Phase 45 (T14): Agent SRE + monotonic policy gate executed before running local Desktop work. */
  authorizeExecution?: (input: {
    action: string;
    actionKind: 'dispatch' | 'mutate' | 'read';
    phase?: 'new' | 'queued' | 'in_flight';
    executionRef?: string;
  }) => { allowed: boolean; status: number; code?: string; reason: string };
  /** Phase 45 (T14): Trusted execution outcome reporter feeding real Desktop outcomes into Agent SRE SLIs. */
  recordTrustedOutcome?: (input: {
    sli: 'tool_stability' | 'verifier_pass_rate';
    good: boolean;
    source: 'trusted_executor';
    executionRef: string;
    note?: string;
  }) => void;
}

export function readState<T>(path: string, initial: T): T {
  if (!existsSync(path)) return initial;
  // Never treat a damaged profile as empty and overwrite its only copy.
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data) !== Array.isArray(initial)) {
    throw new Error('Desktop state could not be read. Restore a verified profile copy.');
  }
  return data as T;
}

export function writeState(path: string, data: unknown): void {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

const running = new Map<string, { controller: AbortController; agentId: string }>();
export function paused(dir: string): boolean {
  return readState(join(dir, 'pause.json'), { paused: false }).paused;
}
// Share the emergency stop and per-agent revocation registry with isolated commands.
export function trackProjectRun(dir: string | undefined, id: string, agentId: string, controller: AbortController) {
  if (!dir) return () => {};
  const key = join(dir, id);
  running.set(key, { controller, agentId });
  return () => { if (running.get(key)?.controller === controller) running.delete(key); };
}
export function stopRuns(dir: string, id?: string, agentId?: string) {
  for (const [key, { controller, agentId: owner }] of running) {
    if (agentId && owner !== agentId) continue;
    if (id ? key === join(dir, id) : key.startsWith(join(dir, '/'))) controller.abort();
  }
}
export function isRunning(dir: string, id: string) {
  return running.has(join(dir, id));
}

// The workbench accepts a locally installed Ollama model name, never a URL.
// Check local inventory and content identity both before and after each run.
async function localRequest(route: 'tags' | 'show' | 'generate', signal: AbortSignal, body?: unknown) {
  const response = await fetch('http://127.0.0.1:11434/api/' + route, {
    signal, redirect: 'error',
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error('Local runtime unavailable');
  return await response.json() as Record<string, unknown>;
}
async function installed(model: string, signal: AbortSignal): Promise<string> {
  if (!model || !/^[\w./:-]+$/.test(model) || /cloud|:latest:|:\/\//i.test(model)) throw new Error('Local model required');
  const { models } = await localRequest('tags', signal);
  const tag = model.includes(':') ? model : model + ':latest';
  const match = Array.isArray(models) && models.find(m => m?.name === tag || m?.name === model);
  if (!match || typeof match.digest !== 'string' || !/^[a-f0-9]{64}$/i.test(match.digest) || match.remote_host || match.remote_model) {
    throw new Error('Install a local model first');
  }
  const details = await localRequest('show', signal, { model });
  if (details.remote_host || details.remote_model || !details.details) throw new Error('Local weights required');
  return match.digest;
}
export async function generateLocal(model: string, prompt: string, signal: AbortSignal, expected?: string) {
  const digest = await installed(model, signal);
  if (expected && digest !== expected) throw new Error('Model changed');
  const reply = await localRequest('generate', signal, {
    model, prompt, stream: false, options: { num_predict: expected ? 2048 : 24 },
  });
  if (reply.done !== true || reply.done_reason === 'length' || typeof reply.response !== 'string' || !reply.response.trim()
      || (reply.model !== model && reply.model !== model + ':latest') || digest !== await installed(model, signal)) {
    throw new Error('No complete, verified local result');
  }
  return { digest, content: reply.response.trim() };
}

export function binding(dir: string, agentId: string, deps: DesktopExecution) {
  const agent = readState<ScopedDesktopAgent[]>(join(dir, 'desktop-agents.json'), []).find(a => a.id === agentId);
  if (!agent) return null;
  const selected = readState<Partial<DesktopModelSelectionState>>(join(dir, 'model-selection.json'), {});
  // Preserve unrelated agents' existing Forge or Ollama selections; ONLY opt-in `grpo-active` agents bind to GRPO!
  const wantsGrpo = agent.modelBinding === 'grpo-active' || Boolean(agent.modelBinding?.startsWith('grpo:'));
  if (wantsGrpo && deps.grpoPendingOperation?.()) return null;
  const grpo = wantsGrpo ? (deps.grpoActiveBinding?.(agentId) ?? null) : null;
  if (wantsGrpo && !grpo) return null;
  if (wantsGrpo && grpo && deps.grpoActiveCheckpointId) {
    const activeCkptId = deps.grpoActiveCheckpointId();
    if (!activeCkptId || activeCkptId !== grpo.checkpointId) return null;
  }
  const generation = wantsGrpo ? undefined : deps.boundGeneration?.(agentId);
  const local = !wantsGrpo && selected.mode === 'local' && selected.backend === 'ollama' && selected.modelId && selected.modelDigest
    && agent.modelBinding === selected.modelId && agent.boundDigest === selected.modelDigest ? selected : null;
  if (!grpo && !generation && !local) return null;
  const revision = createHash('sha256')
    .update(JSON.stringify([
      agent,
      grpo
        ? ['grpo', grpo.checkpointId, grpo.adapterDigestSha256, grpo.runtimeEndpoint]
        : (generation || [local?.modelId, local?.modelDigest, local?.updatedAt]),
    ]))
    .digest('hex');
  return { revision, grpo, generation, agent, local };
}

export async function executeDesktop(dir: string, deps: DesktopExecution, id: string, agentId: string,
  revision: string, prompt: string, service: boolean) {
  if (deps.authorizeExecution) {
    const gate = deps.authorizeExecution({
      action: service ? `desktop.service.run:${id}` : `desktop.job.run:${id}`,
      actionKind: 'dispatch',
      phase: 'new',
      executionRef: `desktop-exec:${id}:${agentId}`,
    });
    if (!gate.allowed) {
      throw new Error(`${gate.code ?? 'SRE_CAPABILITY_BLOCKED'}: ${gate.reason}`);
    }
  }
  const key = join(dir, id);
  const current = binding(dir, agentId, deps);
  if (!current || current.revision !== revision || paused(dir) || running.has(key)) throw new Error('Run unavailable');
  const controller = new AbortController();
  running.set(key, { controller, agentId });
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
  try {
    const text = [current.agent.purpose, 'Text only. No tools, files, network actions or spending.', prompt].join('\n');
    let content: string;
    let source: string;
    if (current.grpo) {
      const grpo = current.grpo;
      if (deps.resolveGrpoRunner) {
        const runner = await deps.resolveGrpoRunner(agentId, grpo);
        signal.throwIfAborted();
        if (!runner || runner.candidate.candidateRevision !== grpo.checkpointId) throw new Error('GRPO adapter binding changed');
        content = (await runner.execute(text, signal, service)).content;
        source = 'GRPO · ' + runner.candidate.model + ' · ' + grpo.checkpointId;
      } else {
        const backend: LocalConstraintBackend =
          grpo.runtimeBackend === 'ollama' || grpo.runtimeBackend === 'llama-server'
            ? grpo.runtimeBackend
            : 'openai-compatible';
        let servedDigest: string | null = null;
        let servedCheckpointId: string | null = null;
        const effectiveModel = (grpo.modelRef || grpo.baseModelId || '').trim();
        if (!effectiveModel) throw new Error('GRPO active binding missing base model identifier');
        const client = createLoopbackChatClient({
          baseUrl: grpo.runtimeEndpoint,
          model: effectiveModel,
          backend,
          timeoutMs: 60_000,
          fetchImpl: async (reqUrl, init) => {
            const headers = new Headers(init?.headers);
            headers.set('x-agent-os-adapter-checkpoint-id', grpo.checkpointId);
            headers.set('x-agent-os-adapter-digest', grpo.adapterDigestSha256);
            const res = await fetch(reqUrl, { ...init, headers, redirect: 'error', signal });
            servedDigest = res.headers.get('x-agent-os-served-adapter-digest')?.trim() || null;
            servedCheckpointId = res.headers.get('x-agent-os-served-checkpoint-id')?.trim() || null;
            return res;
          },
        });
        const reply = await client.chat([{ role: 'user', content: text }]);
        content = typeof reply === 'string' ? reply : String((reply as { content?: string })?.content ?? '');
        // Explicit conflicting response digest or checkpoint ID ALWAYS fails closed before any managed fallback!
        if (servedDigest && servedDigest !== grpo.adapterDigestSha256) {
          throw new Error(
            'FORGE_ADAPTER_RUNTIME_MISMATCH: GRPO runtime served mismatched adapter digest.',
          );
        }
        if (servedCheckpointId && servedCheckpointId !== grpo.checkpointId) {
          throw new Error(
            'FORGE_ADAPTER_RUNTIME_MISMATCH: GRPO runtime served mismatched checkpoint id.',
          );
        }
        if (!servedDigest) {
          const managedVerified = deps.verifyManagedGrpoBinding
            ? await deps.verifyManagedGrpoBinding(grpo).catch(() => false)
            : false;
          if (!managedVerified) {
            throw new Error(
              'FORGE_ADAPTER_RUNTIME_UNVERIFIED: GRPO runtime did not confirm serving the expected adapter digest (missing x-agent-os-served-adapter-digest).',
            );
          }
        }
        source = 'GRPO · ' + effectiveModel + ' · ' + grpo.checkpointId;
      }
    } else if (current.generation) {
      const runner = await deps.resolveRunner?.(agentId);
      signal.throwIfAborted();
      if (!runner || runner.candidate.candidateRevision !== current.generation) throw new Error('Forge binding changed');
      content = (await runner.execute(text, signal, service)).content;
      source = 'Forge · ' + runner.candidate.model + ' · ' + current.generation;
    } else {
      const model = current.local!;
      content = (await generateLocal(model.modelId!, text, signal, model.modelDigest)).content;
      source = 'Ollama · ' + model.modelId + ' · ' + model.modelDigest;
    }
    signal.throwIfAborted();
    if (!content.trim() || paused(dir) || binding(dir, agentId, deps)?.revision !== revision) throw new Error('Run invalidated');
    deps.recordTrustedOutcome?.({
      sli: 'tool_stability',
      good: true,
      source: 'trusted_executor',
      executionRef: `desktop-exec:${id}:${agentId}`,
      note: `Desktop ${service ? 'service' : 'job'} ${id} completed cleanly.`,
    });
    return { content, source };
  } catch (err) {
    deps.recordTrustedOutcome?.({
      sli: 'tool_stability',
      good: false,
      source: 'trusted_executor',
      executionRef: `desktop-exec:${id}:${agentId}`,
      note: `Desktop ${service ? 'service' : 'job'} ${id} failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    throw err;
  } finally {
    running.delete(key);
  }
}
