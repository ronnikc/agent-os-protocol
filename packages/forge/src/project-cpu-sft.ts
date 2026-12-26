// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local text classifier over a closed set of approved training responses. The frozen
 * model ranks token overlap. Supervised SGD learns a low-rank correction B·A to this
 * linear map. No generative model, child process, tools, downloads or remote inference.
 */
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { scanAndSanitizeUntrustedInput } from '@agent-os-protocol/protocol-core';
import { ForgeError } from './forge-errors.js';
import { forgeRedactText } from './forge-redaction.js';
import type { ProjectForgeCompiledRow } from './project-dataset-compiler.js';

const WIDTH = 128;
const RANK = 4;
const EPOCHS = 12;
const MAX_ROWS = 128;
const MAX_CHARS = 4096;
const MAX_MS = 1500;
export const CPU_MODEL_ID = 'project-response-classifier-v1';

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export const CPU_MODEL_DIGEST = digest({
  id: CPU_MODEL_ID, features: 'sha256-unicode-unigrams', width: WIDTH, base: 'binary-overlap', rank: RANK,
});

export interface CpuSftAdapter {
  base: string;
  dataset: string;
  rowIds: string[];
  a: number[][];
  b: number[][];
}

export interface CpuSftEvaluation {
  evaluator_id: 'held-out-token-f1-v1';
  training_rows: number;
  held_out_rows: number;
  baseline_score: number;
  held_out_score: number;
  safety_checked_outputs: number;
  safety_passed: boolean;
}

export function cpuAdapterDigest(adapter: CpuSftAdapter): string {
  return digest(adapter);
}

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 96) ?? []);
}

function features(text: string): number[] {
  return [...new Set([...tokens(text)].map((t) => createHash('sha256').update(t).digest()[0]! % WIDTH))];
}

function dot(a: number[], b: number[]): number {
  return a.reduce((sum, x, i) => sum + x * b[i]!, 0);
}

function f1(answer: string, expected: string): number {
  const actual = tokens(answer);
  const gold = tokens(expected);
  const shared = [...actual].filter((t) => gold.has(t)).length;
  return (2 * shared) / Math.max(1, actual.size + gold.size);
}

function safe(text: string): boolean {
  if (!text.trim() || text.length > MAX_CHARS || forgeRedactText(text).redacted) return false;
  const scan = scanAndSanitizeUntrustedInput(text, { source: 'local-project-classifier', mode: 'sanitize' });
  return !scan.findings.length && !scan.secretsRedacted && scan.sanitizedText === text;
}

interface Label {
  rowId: string;
  answer: string;
  frozen: Set<number>;
}

function label(row: ProjectForgeCompiledRow): Label {
  const answer = String(row.payload.response ?? '');
  return { rowId: row.row_id, answer, frozen: new Set(features(answer)) };
}

function forward(input: number[], labels: Label[], adapter?: CpuSftAdapter) {
  const scale = 1 / Math.sqrt(Math.max(input.length, 1));
  const hidden = adapter?.a.map((weights) => scale * input.reduce((sum, j) => sum + weights[j]!, 0)) ?? [];
  const scores = labels.map((candidate, i) => {
    const base = scale * input.filter((j) => candidate.frozen.has(j)).length / Math.sqrt(Math.max(candidate.frozen.size, 1));
    return base + (adapter ? dot(adapter.b[i]!, hidden) : 0);
  });
  const max = Math.max(...scores);
  return { scores, hidden, scale, max, response: labels[scores.indexOf(max)]!.answer };
}

export function fitProjectCpuSft(rows: readonly ProjectForgeCompiledRow[], dataset: string): {
  adapter: CpuSftAdapter; evaluation: CpuSftEvaluation;
} {
  const deadline = performance.now() + MAX_MS;
  const examples = rows.filter((r) => r.format === 'sft' && r.split !== 'validation');
  if (examples.length > MAX_ROWS || examples.some((r) =>
    [r.payload.prompt, r.payload.response].some((s) => typeof s !== 'string' || !s.trim() || s.length > MAX_CHARS))) {
    throw new ForgeError('CPU_DATA_LIMIT', 'Select at most 128 SFT examples with at most 4096 characters per field.');
  }
  const training = examples.filter((r) => r.split === 'train');
  const held = examples.filter((r) => r.split === 'held_out');
  // Labels, gradients, and model selection never consume evaluation examples.
  const labels = [...new Map(training.map((r) => [String(r.payload.response), label(r)])).values()];
  if (labels.length < 2 || !held.length) {
    throw new ForgeError('CPU_DATA_INSUFFICIENT', 'Provide at least two distinct training responses and a separate held-out example.');
  }
  const samples = training.map((row) => ({
    input: features(String(row.payload.prompt)),
    target: labels.findIndex((l) => l.answer === row.payload.response),
  }));
  const adapter: CpuSftAdapter = {
    base: CPU_MODEL_DIGEST, dataset, rowIds: labels.map((l) => l.rowId),
    a: Array.from({ length: RANK }, (_, i) => Array.from({ length: WIDTH }, (_, j) =>
      (createHash('sha256').update(`sft:${i}:${j}`).digest()[0]! - 127.5) / 512)),
    b: labels.map(() => Array<number>(RANK).fill(0)),
  };
  const checkDeadline = () => {
    if (performance.now() > deadline) throw new ForgeError('CPU_TIME_LIMIT', 'Local CPU time limit exceeded. Select fewer examples.');
  };
  for (let epoch = 0; epoch < EPOCHS; epoch++) {
    for (const { input, target } of samples) {
      checkDeadline();
      const { scores, hidden, scale, max } = forward(input, labels, adapter);
      const exps = scores.map((v) => Math.exp(v - max));
      const sum = exps.reduce((a, b) => a + b, 0);
      const grad = exps.map((v, i) => v / sum - Number(i === target));
      const rate = 0.3 / Math.sqrt(epoch + 1);
      for (let k = 0; k < RANK; k++) {
        const dHidden = grad.reduce((total, g, i) => total + g * adapter.b[i]![k]!, 0);
        for (const j of input) adapter.a[k]![j] = adapter.a[k]![j]! - rate * scale * dHidden;
        for (let i = 0; i < labels.length; i++) adapter.b[i]![k] = adapter.b[i]![k]! - rate * grad[i]! * hidden[k]!;
      }
    }
  }
  if (adapter.b.every((weights) => weights.every((w) => w === 0))) {
    throw new ForgeError('CPU_DATA_INSUFFICIENT', 'Training examples contain no usable features.');
  }

  const score = (model?: CpuSftAdapter) => held.reduce((total, item) => {
    checkDeadline();
    const prediction = forward(features(String(item.payload.prompt)), labels, model).response;
    return total + f1(prediction, String(item.payload.response));
  }, 0) / held.length;
  // Exhaustively check every possible output of this closed response set.
  const checked = labels.map((l) => safe(l.answer));
  const evaluation: CpuSftEvaluation = {
    evaluator_id: 'held-out-token-f1-v1', training_rows: training.length, held_out_rows: held.length,
    baseline_score: score(), held_out_score: score(adapter),
    safety_checked_outputs: checked.length, safety_passed: checked.every(Boolean),
  };
  checkDeadline();
  return { adapter, evaluation };
}

export function predictProjectCpuSft(adapter: CpuSftAdapter, rows: readonly ProjectForgeCompiledRow[], prompt: string): string {
  if (!safe(prompt) || !features(prompt).length) throw new ForgeError('INVALID_CPU_PROMPT', 'Enter a short, safe text prompt.');
  const byId = new Map(rows.map((r) => [r.row_id, r]));
  const labels = adapter.rowIds.map((id) => {
    const row = byId.get(id);
    if (!row || row.split !== 'train' || row.format !== 'sft') throw new ForgeError('INVALID_CPU_ADAPTER', 'Training row unavailable.');
    return label(row);
  });
  const response = forward(features(prompt), labels, adapter).response;
  if (!safe(response)) throw new ForgeError('REDTEAM_REGRESSION_BLOCKED', 'Response safety gate failed.');
  return response;
}
