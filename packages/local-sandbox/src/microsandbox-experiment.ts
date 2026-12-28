// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprint 51.0.2 / P12) — Time-Boxed Non-Blocking Micro-Sandbox Evaluation Experiment.
 *
 * Profiles ONE repeated pure verification task (`verify_budget(capCents, spendCents) -> 1 | 0`)
 * inside a zero-import WebAssembly micro-sandbox (`WebAssembly.Module.imports(mod).length === 0`,
 * zero filesystem/network/env capabilities) vs. spawning a stripped-env OS child process.
 *
 * Honest disclosure:
 * - Strictly an experiment (`experimentOnly: true`, `blocking: false`).
 * - Separates startup latency from warm evaluation latency (`p50` / `p95`).
 * - Explicitly reports `isolationParityStatus: 'pure_compute_only_not_general_os_parity'` because
 *   zero-import WASM cannot replace Linux `bwrap`, macOS Seatbelt, or Windows AppContainer for
 *   arbitrary filesystem/CLI verifiers.
 */

import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

export interface LatencyStats {
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
  samplesMs: number[];
}

export interface MicroSandboxExperimentReport {
  schema: 'agent-os-microsandbox-experiment/v1';
  experimentOnly: true;
  blocking: false;
  hostPlatform: NodeJS.Platform;
  hostArch: string;
  taskDescription: string;
  iterations: number;
  wasm: {
    moduleBytes: number;
    importCount: number;
    zeroAmbientCapabilities: boolean;
    startupLatencyMs: number;
    warmEval: LatencyStats;
    correctnessVerified: boolean;
  };
  osChildProcess: {
    startupLatencyMs: number;
    warmEval: LatencyStats;
    correctnessVerified: boolean;
  };
  warmSpeedupRatio: number;
  isolationParityStatus: 'pure_compute_only_not_general_os_parity';
  recommendation: 'candidate_for_pure_verifiers_only' | 'keep_as_experiment_only';
  disclosure: string;
  measuredAt: string;
}

/**
 * Minimal deterministic WebAssembly binary (zero imports, zero WASI):
 *   (module
 *     (func (export "verify_budget") (param $cap i32) (param $spend i32) (result i32)
 *       ;; returns 1 iff spend >= 0 && spend <= cap, else 0
 *       (i32.and
 *         (i32.ge_s (local.get $spend) (i32.const 0))
 *         (i32.le_s (local.get $spend) (local.get $cap)))))
 */
const VERIFY_BUDGET_WASM_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, // magic \0asm
  0x01, 0x00, 0x00, 0x00, // version 1
  // Type section (1): 1 type: (i32, i32) -> i32
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  // Function section (3): 1 function of type 0
  0x03, 0x02, 0x01, 0x00,
  // Export section (7): export "verify_budget" -> func 0
  0x07, 0x11, 0x01, 0x0d,
  0x76, 0x65, 0x72, 0x69, 0x66, 0x79, 0x5f, 0x62, 0x75, 0x64, 0x67, 0x65, 0x74,
  0x00, 0x00,
  // Code section (10): 1 body (15 bytes section = 1 count + 1 bodyLen(13) + 13 body bytes)
  0x0a, 0x0f, 0x01, 0x0d, 0x00,
  0x20, 0x01, // local.get 1 (spend)
  0x41, 0x00, // i32.const 0
  0x4e,       // i32.ge_s
  0x20, 0x01, // local.get 1 (spend)
  0x20, 0x00, // local.get 0 (cap)
  0x4c,       // i32.le_s
  0x71,       // i32.and
  0x0b,       // end
]);

function summarizeLatencies(samples: number[]): LatencyStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (v: number) => Math.round(v * 1000) / 1000;
  const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))] ?? 0;
  const mean = sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length);
  return {
    minMs: round(sorted[0] ?? 0),
    p50Ms: round(pick(0.5)),
    p95Ms: round(pick(0.95)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
    meanMs: round(mean),
    samplesMs: sorted.map(round),
  };
}

function runOsChildBudgetCheck(cap: number, spend: number): number {
  const out = execFileSync(
    process.execPath,
    ['-e', 'const c=Number(process.argv[1]), s=Number(process.argv[2]); process.stdout.write(s>=0 && s<=c ? "1" : "0");', String(cap), String(spend)],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' },
      windowsHide: true,
      timeout: 15_000,
    },
  );
  return Number(out.trim());
}

export function runMicroSandboxExperiment(opts?: {
  wasmIterations?: number;
  osIterations?: number;
}): MicroSandboxExperimentReport {
  const wasmIterations = Math.max(10, Math.min(200, Math.round(opts?.wasmIterations ?? 50)));
  const osIterations = Math.max(3, Math.min(12, Math.round(opts?.osIterations ?? 5)));

  // 1. WASM startup (compile + instantiate)
  const wasmStart = performance.now();
  const mod = new WebAssembly.Module(VERIFY_BUDGET_WASM_BYTES);
  const imports = WebAssembly.Module.imports(mod);
  const instance = new WebAssembly.Instance(mod, {});
  const verifyBudget = instance.exports.verify_budget as (cap: number, spend: number) => number;
  const wasmStartupMs = Math.round((performance.now() - wasmStart) * 1000) / 1000;

  // Verify correctness on positive & negative cases
  const wasmCorrect =
    verifyBudget(100, 50) === 1 &&
    verifyBudget(100, 100) === 1 &&
    verifyBudget(100, 101) === 0 &&
    verifyBudget(100, -1) === 0;

  const wasmSamples: number[] = [];
  for (let i = 0; i < wasmIterations; i++) {
    const t0 = performance.now();
    const res = verifyBudget(1000, i * 10);
    if (res !== (i * 10 <= 1000 ? 1 : 0)) throw new Error('WASM verifier mismatch');
    wasmSamples.push(performance.now() - t0);
  }

  // 2. OS child process cold startup + repeated invocations
  const osColdStart = performance.now();
  const osFirst = runOsChildBudgetCheck(100, 50);
  const osStartupMs = Math.round((performance.now() - osColdStart) * 1000) / 1000;
  const osCorrect = osFirst === 1 && runOsChildBudgetCheck(100, 101) === 0;

  const osSamples: number[] = [];
  for (let i = 0; i < osIterations; i++) {
    const t0 = performance.now();
    const r = runOsChildBudgetCheck(1000, i * 100);
    if (r !== 1) throw new Error('OS child verifier mismatch');
    osSamples.push(performance.now() - t0);
  }

  const wasmWarm = summarizeLatencies(wasmSamples);
  const osWarm = summarizeLatencies(osSamples);
  const denom = Math.max(0.001, wasmWarm.p50Ms);
  const warmSpeedupRatio = Math.round((osWarm.p50Ms / denom) * 10) / 10;
  const zeroAmbientCapabilities = imports.length === 0;
  const recommendation =
    zeroAmbientCapabilities && wasmCorrect && warmSpeedupRatio >= 5
      ? 'candidate_for_pure_verifiers_only'
      : 'keep_as_experiment_only';

  return {
    schema: 'agent-os-microsandbox-experiment/v1',
    experimentOnly: true,
    blocking: false,
    hostPlatform: process.platform,
    hostArch: process.arch,
    taskDescription: 'Pure deterministic budget-cap verification verify_budget(capCents, spendCents)',
    iterations: wasmIterations,
    wasm: {
      moduleBytes: VERIFY_BUDGET_WASM_BYTES.byteLength,
      importCount: imports.length,
      zeroAmbientCapabilities,
      startupLatencyMs: wasmStartupMs,
      warmEval: wasmWarm,
      correctnessVerified: wasmCorrect,
    },
    osChildProcess: {
      startupLatencyMs: osStartupMs,
      warmEval: osWarm,
      correctnessVerified: osCorrect,
    },
    warmSpeedupRatio,
    isolationParityStatus: 'pure_compute_only_not_general_os_parity',
    recommendation,
    disclosure:
      'Time-boxed P12 experiment only: zero-import WebAssembly isolates pure numeric/policy checks with sub-millisecond warm latency but does NOT provide general OS filesystem/process parity with Linux bwrap, macOS Seatbelt, or Windows AppContainer.',
    measuredAt: new Date().toISOString(),
  };
}
