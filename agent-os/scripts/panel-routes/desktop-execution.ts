// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopModelSelectionState, ScopedDesktopAgent } from './desktop-workspaces-routes.js';

export interface DesktopExecution {
  /** Never infer a binding from a name or a client-supplied revision. */
  boundGeneration?: (agentId: string) => string | undefined;
  resolveRunner?: (agentId: string) => Promise<{
    candidate: { candidateRevision: string; model: string };
    execute: (prompt: string, signal: AbortSignal, service: boolean) => Promise<{ content: string }>;
  }>;
  refuseUnpaired?: () => boolean;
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
  const generation = deps.boundGeneration?.(agentId);
  const local = selected.mode === 'local' && selected.backend === 'ollama' && selected.modelId && selected.modelDigest
    && agent.modelBinding === selected.modelId && agent.boundDigest === selected.modelDigest ? selected : null;
  if (!generation && !local) return null;
  const revision = createHash('sha256').update(JSON.stringify([agent, generation || [local?.modelId, local?.modelDigest, local?.updatedAt]])).digest('hex');
  return { revision, generation, agent, local };
}

export async function executeDesktop(dir: string, deps: DesktopExecution, id: string, agentId: string,
  revision: string, prompt: string, service: boolean) {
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
    if (current.generation) {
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
    return { content, source };
  } finally {
    running.delete(key);
  }
}
