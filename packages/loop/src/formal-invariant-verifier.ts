// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Formal & Property-Based Invariant Verifier for GRPO Rewards
 * (Phase 37 / Sprint 37.4.0 / AO-37D).
 *
 * Runs deterministic property-based invariant checks plus optional user-installed Lean 4 / Z3
 * solver checks. Every check reports `passed | failed | skipped | timed_out | unknown`.
 *
 * Acceptance (fail closed):
 * - `accepted` is true ONLY when at least one check is `required` and EVERY required check
 *   `passed`. An empty check list, a list without required checks, or any required check that
 *   failed / timed out / is unknown / was skipped (for example because an optional solver CLI is
 *   not installed) blocks acceptance regardless of the aggregate reward.
 * - The reward is `Σ weight(passed) / Σ weight` in `[0, 1]`, rounded to 6 decimals, and is a
 *   pure function of the check outcomes (deterministic for deterministic checks).
 *
 * Solver checks:
 * - Solvers run as async child processes (never `spawnSync`), with no shell, in their own process
 *   group (POSIX `detached`), with a scrubbed zero-credential environment. On timeout the whole
 *   tree is killed (SIGTERM, then SIGKILL after a grace period; Windows `taskkill /T /F`).
 * - `specPath` must resolve (realpath) to a regular file inside `workspaceDir`; a leading `-` is
 *   refused, and the solver receives the absolute real path, so it can never be read as an option.
 * - Z3: the first non-empty stdout line must exactly equal the expected result (default `unsat`,
 *   i.e. the spec asserts the NEGATED invariant and expects no counterexample). `sat`, `unknown`,
 *   `(error …)` lines or a non-zero exit fail the check.
 * - Lean 4: errors, `declaration uses 'sorry'`, `sorry`/`admit`/`axiom` in the spec source, or —
 *   by default — any warning fail the check.
 *
 * Property checks:
 * - The property is an exported function in a module file. It runs inside a `worker_thread`, so a
 *   synchronous infinite loop is stopped by `worker.terminate()` at the timeout (the timer is
 *   always cleared). Inputs come from a seeded deterministic generator (mulberry32); the
 *   predicate must return a strict boolean (`true` / `false`, or a promise of one) for every run.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { buildZeroCredentialChildEnv } from '@agent-os-protocol/protocol-core';

export type InvariantCheckStatus = 'passed' | 'failed' | 'skipped' | 'timed_out' | 'unknown';
export type FormalSolverKind = 'lean4' | 'z3';

export interface PropertyCheckModuleSpec {
  /** Module file exporting the property predicate (absolute, or relative to `workspaceDir`). */
  modulePath: string;
  /** Export name (default `default`). The export must be `(gen, run) => boolean | Promise<boolean>`. */
  exportName?: string;
  /** Number of generated runs (default 100, max 10 000). */
  runs?: number;
  /** 32-bit seed. Defaults to a hash of the check id, so reruns are reproducible. */
  seed?: number;
}

export interface InvariantCheckSpec {
  id: string;
  description: string;
  required: boolean;
  kind: 'property' | FormalSolverKind;
  /** Weight in the aggregate `0.0..1.0` reward (finite, >= 0; default 1). */
  weight?: number;
  /** Property check (required when `kind === 'property'`). */
  property?: PropertyCheckModuleSpec;
  /** Solver spec file (for `kind === 'lean4' | 'z3'`), inside `workspaceDir`. */
  specPath?: string;
  /** Z3 only: expected first result line (default `unsat`, for negated-invariant specs). */
  expect?: 'unsat' | 'sat';
  /** Timeout in ms (default 10 000, clamped to 100..120 000). */
  timeoutMs?: number;
}

export interface InvariantCheckResult {
  id: string;
  required: boolean;
  kind: InvariantCheckSpec['kind'];
  status: InvariantCheckStatus;
  weight: number;
  detail: string;
  durationMs: number;
}

export interface FormalInvariantRewardReport {
  /** Aggregate GRPO reward strictly in [0.0, 1.0]. */
  reward: number;
  /** True ONLY when there is >= 1 required check and EVERY required check has status `passed`. */
  accepted: boolean;
  blockedBy: string[];
  checks: InvariantCheckResult[];
  requiredCount: number;
  /** SHA-256 over the ordered `(id, status, weight)` outcomes — stable across reruns. */
  outcomeDigest: string;
}

export interface SolverCommand {
  command: string;
  /** Arguments placed before the solver's own arguments (e.g. a script path for a wrapper). */
  prefixArgs?: readonly string[];
}

export interface FormalVerifierOptions {
  /** Workspace root that every solver `specPath` must resolve inside (required for solver checks). */
  workspaceDir?: string;
  /** Solver binaries. Defaults: `AGENT_OS_Z3_BIN` / `AGENT_OS_LEAN_BIN`, else `z3` / `lean` on PATH. */
  solvers?: Partial<Record<FormalSolverKind, SolverCommand>>;
  /** Injectable availability probe (tests). Defaults to an async `--version` probe. */
  isSolverAvailable?: (solver: FormalSolverKind) => boolean | Promise<boolean>;
  /** Lean: treat every warning as an error (default true). `sorry` always fails. */
  leanWarningsAsErrors?: boolean;
  /** Grace period between SIGTERM and SIGKILL on timeout (default 1000 ms). */
  killGraceMs?: number;
  /** Env passed (after zero-credential scrubbing) to solver processes. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const SOLVER_EXTENSIONS: Record<FormalSolverKind, readonly string[]> = {
  z3: ['.smt2', '.smt'],
  lean4: ['.lean'],
};

// ── Bounded async process runner with process-tree kill ─────────────────────

export interface BoundedProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputTruncated: boolean;
  spawnErrorCode?: string;
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => undefined);
    } catch {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
    return;
  }
  try {
    // Negative pid → the whole process group created by `detached: true`.
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Runs `command args` without a shell, in its own process group, with a hard timeout. On timeout
 * the process tree gets SIGTERM, then SIGKILL after `killGraceMs` (Windows: `taskkill /T /F`).
 * Never throws; never blocks the event loop.
 */
export function runBoundedProcess(params: {
  command: string;
  args: readonly string[];
  timeoutMs: number;
  cwd?: string;
  env?: Record<string, string>;
  killGraceMs?: number;
  maxOutputBytes?: number;
}): Promise<BoundedProcessResult> {
  const maxBytes = params.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const grace = Math.max(50, params.killGraceMs ?? 1000);
  return new Promise((resolveResult) => {
    let settled = false;
    let timedOut = false;
    let truncated = false;
    let outBytes = 0;
    let errBytes = 0;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let hardStop: NodeJS.Timeout | undefined;
    const finish = (r: Omit<BoundedProcessResult, 'stdout' | 'stderr' | 'timedOut' | 'outputTruncated'>) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (hardStop) clearTimeout(hardStop);
      resolveResult({
        ...r,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        outputTruncated: truncated,
      });
    };
    let child: ChildProcess;
    try {
      child = spawn(params.command, [...params.args], {
        cwd: params.cwd,
        env: params.env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      finish({ exitCode: null, signal: null, spawnErrorCode: (e as NodeJS.ErrnoException).code ?? 'SPAWN_FAILED' });
      return;
    }
    const collect = (target: Buffer[], which: 'out' | 'err') => (chunk: Buffer) => {
      const used = which === 'out' ? outBytes : errBytes;
      if (used >= maxBytes) {
        truncated = true;
        return;
      }
      const slice = chunk.subarray(0, maxBytes - used);
      if (slice.length < chunk.length) truncated = true;
      target.push(slice);
      if (which === 'out') outBytes += slice.length;
      else errBytes += slice.length;
    };
    child.stdout?.on('data', collect(out, 'out'));
    child.stderr?.on('data', collect(err, 'err'));
    child.on('error', (e: NodeJS.ErrnoException) => finish({ exitCode: null, signal: null, spawnErrorCode: e.code ?? 'SPAWN_FAILED' }));
    child.on('close', (code, signal) => finish({ exitCode: code, signal }));
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGTERM');
      killTimer = setTimeout(() => killTree(child, 'SIGKILL'), grace);
      // If the process never reports `close` (zombie / unkillable), resolve anyway.
      hardStop = setTimeout(() => finish({ exitCode: null, signal: 'SIGKILL' }), grace * 3);
    }, Math.max(1, params.timeoutMs));
  });
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function isWithinDir(baseReal: string, candidateReal: string): boolean {
  const ci = process.platform === 'win32' || process.platform === 'darwin';
  const base = ci ? baseReal.toLowerCase() : baseReal;
  const cand = ci ? candidateReal.toLowerCase() : candidateReal;
  if (cand === base) return false;
  const prefix = base.endsWith(sep) ? base : base + sep;
  return cand.startsWith(prefix);
}

/**
 * Resolves `specPath` to the realpath of a regular file inside `workspaceDir`, or throws with a
 * reason. Leading `-`, NUL bytes, escapes (`..`, symlinks) and non-files are refused.
 */
export function resolveSolverSpecPath(workspaceDir: string, specPath: string, solver: FormalSolverKind): string {
  if (typeof specPath !== 'string' || !specPath.trim()) throw new Error('specPath is required.');
  if (specPath.includes('\0')) throw new Error('specPath contains a NUL byte.');
  if (specPath.trimStart().startsWith('-')) throw new Error('specPath must not start with "-".');
  let wsReal: string;
  try {
    wsReal = realpathSync(resolve(workspaceDir));
  } catch {
    throw new Error('workspaceDir does not exist.');
  }
  const candidate = isAbsolute(specPath) ? resolve(specPath) : resolve(wsReal, specPath);
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    throw new Error('specPath does not exist.');
  }
  if (!isWithinDir(wsReal, real)) throw new Error('specPath resolves outside the workspace.');
  const st = statSync(real);
  if (!st.isFile()) throw new Error('specPath is not a regular file.');
  if (!SOLVER_EXTENSIONS[solver].includes(extname(real).toLowerCase())) {
    throw new Error(`specPath must end with ${SOLVER_EXTENSIONS[solver].join(' or ')} for ${solver}.`);
  }
  return real;
}

function resolveSolverCommand(solver: FormalSolverKind, options: FormalVerifierOptions): SolverCommand {
  const explicit = options.solvers?.[solver];
  if (explicit?.command) return explicit;
  const envBin = solver === 'z3' ? process.env.AGENT_OS_Z3_BIN : process.env.AGENT_OS_LEAN_BIN;
  if (envBin && envBin.trim()) return { command: envBin.trim() };
  return { command: solver === 'z3' ? 'z3' : 'lean' };
}

function solverEnv(options: FormalVerifierOptions): Record<string, string> {
  // Solvers need PATH/HOME (elan / lake toolchains) but never credentials.
  return buildZeroCredentialChildEnv(options.env ?? process.env, {
    allowPrefixes: ['ELAN_', 'LEAN_', 'LAKE_', 'Z3_'],
  }).env;
}

function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function clip(text: string, max = 300): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function seedFromId(id: string): number {
  return createHash('sha256').update(id, 'utf8').digest().readUInt32BE(0);
}

// ── Solver checks ───────────────────────────────────────────────────────────

async function runZ3(
  specReal: string,
  expect: 'unsat' | 'sat',
  timeoutMs: number,
  options: FormalVerifierOptions,
): Promise<{ status: InvariantCheckStatus; detail: string }> {
  const cmd = resolveSolverCommand('z3', options);
  const res = await runBoundedProcess({
    command: cmd.command,
    args: [...(cmd.prefixArgs ?? []), '-smt2', specReal],
    timeoutMs,
    env: solverEnv(options),
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
  });
  if (res.timedOut) return { status: 'timed_out', detail: `z3 timed out after ${timeoutMs} ms (process tree killed).` };
  if (res.spawnErrorCode) return { status: 'unknown', detail: `z3 could not be started (${res.spawnErrorCode}).` };
  const lines = nonEmptyLines(res.stdout);
  const errorLine = [...lines, ...nonEmptyLines(res.stderr)].find((l) => l.startsWith('(error'));
  if (errorLine) return { status: 'failed', detail: `z3 reported an error: ${clip(errorLine)}` };
  if (res.exitCode !== 0) return { status: 'failed', detail: `z3 exited ${String(res.exitCode)}: ${clip(res.stderr || res.stdout)}` };
  const first = lines[0];
  if (first === undefined) return { status: 'failed', detail: 'z3 produced no result line.' };
  if (first === 'timeout') return { status: 'timed_out', detail: 'z3 reported timeout.' };
  if (first === expect) return { status: 'passed', detail: `z3 returned '${first}' as expected.` };
  if (first === 'unknown') return { status: 'failed', detail: `z3 returned 'unknown' (expected '${expect}'); an undecided proof is not a pass.` };
  if (first === 'sat' || first === 'unsat') {
    return {
      status: 'failed',
      detail: `z3 returned '${first}' but the spec expects '${expect}'${first === 'sat' ? ' (a counterexample to the invariant exists)' : ''}.`,
    };
  }
  return { status: 'failed', detail: `Unrecognised z3 result line '${clip(first, 80)}' (expected '${expect}').` };
}

async function runLean(
  specReal: string,
  timeoutMs: number,
  options: FormalVerifierOptions,
): Promise<{ status: InvariantCheckStatus; detail: string }> {
  let source = '';
  try {
    source = readFileSync(specReal, 'utf8');
  } catch {
    return { status: 'unknown', detail: 'Lean spec could not be read.' };
  }
  const stripped = source.replace(/\/-[\s\S]*?-\//g, '').replace(/--.*$/gm, '');
  if (/\bsorry\b|\badmit\b/.test(stripped)) return { status: 'failed', detail: "Lean spec uses 'sorry' / 'admit' (absent proof)." };
  if (/^\s*axiom\s/m.test(stripped)) return { status: 'failed', detail: 'Lean spec declares an axiom (unproven assumption).' };
  const cmd = resolveSolverCommand('lean4', options);
  const res = await runBoundedProcess({
    command: cmd.command,
    args: [...(cmd.prefixArgs ?? []), specReal],
    timeoutMs,
    env: solverEnv(options),
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
  });
  if (res.timedOut) return { status: 'timed_out', detail: `lean timed out after ${timeoutMs} ms (process tree killed).` };
  if (res.spawnErrorCode) return { status: 'unknown', detail: `lean could not be started (${res.spawnErrorCode}).` };
  const output = `${res.stdout}\n${res.stderr}`;
  if (/declaration uses 'sorry'/i.test(output)) return { status: 'failed', detail: "Lean reported: declaration uses 'sorry'." };
  const errLine = nonEmptyLines(output).find((l) => /\berror\b\s*:/i.test(l));
  if (errLine) return { status: 'failed', detail: `Lean error: ${clip(errLine)}` };
  if (res.exitCode !== 0) return { status: 'failed', detail: `lean exited ${String(res.exitCode)}.` };
  const warnLine = nonEmptyLines(output).find((l) => /\bwarning\b\s*:/i.test(l));
  if (warnLine && options.leanWarningsAsErrors !== false) return { status: 'failed', detail: `Lean warning treated as error: ${clip(warnLine)}` };
  return { status: 'passed', detail: 'Lean checked the spec with no errors, warnings or sorry.' };
}

async function defaultSolverAvailable(solver: FormalSolverKind, options: FormalVerifierOptions): Promise<boolean> {
  const cmd = resolveSolverCommand(solver, options);
  const res = await runBoundedProcess({
    command: cmd.command,
    args: [...(cmd.prefixArgs ?? []), '--version'],
    timeoutMs: 5_000,
    env: solverEnv(options),
    killGraceMs: 200,
  });
  return !res.timedOut && !res.spawnErrorCode && res.exitCode === 0;
}

// ── Property checks (worker_thread, seeded deterministic generator) ─────────

const PROPERTY_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function makeGen(seed) {
  const next = mulberry32(seed >>> 0);
  const trace = [];
  const rec = (v) => { if (trace.length < 16) trace.push(v); return v; };
  const int = (min, max) => {
    if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) throw new RangeError('gen.int(min, max) needs integers with min <= max');
    return rec(min + Math.floor(next() * (max - min + 1)));
  };
  const gen = {
    seed: seed >>> 0,
    int,
    nat: (max = 1000) => int(0, max),
    float: (min = 0, max = 1) => rec(min + next() * (max - min)),
    bool: () => rec(next() < 0.5),
    pick: (arr) => { if (!Array.isArray(arr) || arr.length === 0) throw new RangeError('gen.pick needs a non-empty array'); return rec(arr[Math.floor(next() * arr.length)]); },
    string: (maxLen = 16, alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789-_') => {
      const len = Math.floor(next() * (maxLen + 1));
      let s = '';
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(next() * alphabet.length)];
      return rec(s);
    },
    array: (len, fn) => { const out = []; for (let i = 0; i < len; i++) out.push(fn(i)); return out; },
    trace: () => trace.map((v) => { try { return JSON.stringify(v).slice(0, 120); } catch { return String(v).slice(0, 120); } }),
  };
  return gen;
}
(async () => {
  let fn;
  try {
    const mod = await import(workerData.moduleUrl);
    fn = workerData.exportName === 'default' ? (mod.default ?? mod['module.exports']) : mod[workerData.exportName];
  } catch (e) {
    parentPort.postMessage({ status: 'unknown', detail: 'Property module failed to load: ' + String(e && e.message || e).slice(0, 300) });
    return;
  }
  if (typeof fn !== 'function') {
    parentPort.postMessage({ status: 'unknown', detail: 'Property export "' + workerData.exportName + '" is not a function.' });
    return;
  }
  for (let run = 0; run < workerData.runs; run++) {
    const gen = makeGen((workerData.seed + run) >>> 0);
    let out;
    try {
      out = fn(gen, run);
      if (out && typeof out.then === 'function') out = await out;
    } catch (e) {
      parentPort.postMessage({ status: 'failed', detail: 'Property threw at run ' + run + ' (seed ' + gen.seed + '): ' + String(e && e.message || e).slice(0, 300), sample: gen.trace() });
      return;
    }
    if (out !== true && out !== false) {
      parentPort.postMessage({ status: 'failed', detail: 'Property returned a non-boolean (' + (out === null ? 'null' : typeof out) + ') at run ' + run + '; strict boolean required.' });
      return;
    }
    if (out === false) {
      parentPort.postMessage({ status: 'failed', detail: 'Counterexample at run ' + run + ' (seed ' + gen.seed + ').', sample: gen.trace() });
      return;
    }
  }
  parentPort.postMessage({ status: 'passed', detail: 'Property held for ' + workerData.runs + ' seeded runs (base seed ' + workerData.seed + ').' });
})();
`;

function runPropertyInWorker(
  moduleUrl: string,
  exportName: string,
  runs: number,
  seed: number,
  timeoutMs: number,
): Promise<{ status: InvariantCheckStatus; detail: string }> {
  return new Promise((resolveResult) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(PROPERTY_WORKER_SOURCE, {
        eval: true,
        workerData: { moduleUrl, exportName, runs, seed },
        resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 64 },
        stdout: true,
        stderr: true,
      });
    } catch (e) {
      resolveResult({ status: 'unknown', detail: `Worker could not start: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    // Drain (and discard) property console output so a chatty predicate cannot grow buffers.
    worker.stdout?.resume();
    worker.stderr?.resume();
    const done = (r: { status: InvariantCheckStatus; detail: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => undefined);
      resolveResult(r);
    };
    const timer = setTimeout(
      () => done({ status: 'timed_out', detail: `Property did not finish within ${timeoutMs} ms; worker terminated.` }),
      timeoutMs,
    );
    worker.on('message', (msg: { status?: unknown; detail?: unknown; sample?: unknown }) => {
      const status = msg?.status;
      const valid: InvariantCheckStatus[] = ['passed', 'failed', 'unknown'];
      if (typeof status !== 'string' || !valid.includes(status as InvariantCheckStatus)) {
        done({ status: 'unknown', detail: 'Malformed result from property worker.' });
        return;
      }
      const sample = Array.isArray(msg.sample) && msg.sample.length ? ` Sample: ${msg.sample.join(', ')}` : '';
      done({ status: status as InvariantCheckStatus, detail: `${String(msg.detail ?? '')}${sample}`.slice(0, 600) });
    });
    worker.on('error', (e) => done({ status: 'failed', detail: `Property worker crashed: ${e instanceof Error ? e.message : String(e)}` }));
    worker.on('exit', (code) => done({ status: 'unknown', detail: `Property worker exited (${code}) without a result.` }));
  });
}

function resolvePropertyModule(spec: PropertyCheckModuleSpec, workspaceDir?: string): string {
  if (typeof spec.modulePath !== 'string' || !spec.modulePath.trim()) throw new Error('property.modulePath is required.');
  if (spec.modulePath.includes('\0')) throw new Error('property.modulePath contains a NUL byte.');
  const abs = isAbsolute(spec.modulePath) ? resolve(spec.modulePath) : resolve(workspaceDir ?? process.cwd(), spec.modulePath);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    throw new Error('property.modulePath does not exist.');
  }
  if (!statSync(real).isFile()) throw new Error('property.modulePath is not a regular file.');
  return pathToFileURL(real).href;
}

// ── Main entry ──────────────────────────────────────────────────────────────

function validateSpecs(specs: readonly InvariantCheckSpec[]): void {
  if (!Array.isArray(specs)) throw new TypeError('specs must be an array.');
  const ids = new Set<string>();
  for (const s of specs) {
    if (!s || typeof s !== 'object') throw new TypeError('Each invariant check must be an object.');
    if (typeof s.id !== 'string' || !s.id.trim()) throw new TypeError('Each invariant check needs a non-empty id.');
    if (ids.has(s.id)) throw new TypeError(`Duplicate invariant check id '${s.id}'.`);
    ids.add(s.id);
    if (typeof s.required !== 'boolean') throw new TypeError(`Check '${s.id}': required must be a boolean.`);
    if (s.kind !== 'property' && s.kind !== 'lean4' && s.kind !== 'z3') throw new TypeError(`Check '${s.id}': unknown kind.`);
    if (s.weight !== undefined && (typeof s.weight !== 'number' || !Number.isFinite(s.weight) || s.weight < 0)) {
      throw new TypeError(`Check '${s.id}': weight must be a finite number >= 0.`);
    }
    if (s.expect !== undefined && s.expect !== 'unsat' && s.expect !== 'sat') {
      throw new TypeError(`Check '${s.id}': expect must be 'unsat' or 'sat'.`);
    }
  }
}

export async function runFormalInvariantVerifier(
  specs: readonly InvariantCheckSpec[],
  options: FormalVerifierOptions = {},
): Promise<FormalInvariantRewardReport> {
  validateSpecs(specs);
  const availability = new Map<FormalSolverKind, boolean>();
  const isAvailable = async (solver: FormalSolverKind): Promise<boolean> => {
    if (!availability.has(solver)) {
      let ok = false;
      try {
        ok = options.isSolverAvailable ? (await options.isSolverAvailable(solver)) === true : await defaultSolverAvailable(solver, options);
      } catch {
        ok = false;
      }
      availability.set(solver, ok);
    }
    return availability.get(solver) === true;
  };

  const checks: InvariantCheckResult[] = [];
  let totalWeight = 0;
  let passedWeight = 0;
  const blockedBy: string[] = [];

  for (const spec of specs) {
    const weight = spec.weight ?? 1;
    totalWeight += weight;
    const timeoutMs = Math.max(
      100,
      Math.min(120_000, typeof spec.timeoutMs === 'number' && Number.isFinite(spec.timeoutMs) ? spec.timeoutMs : DEFAULT_TIMEOUT_MS),
    );
    const started = Date.now();
    let outcome: { status: InvariantCheckStatus; detail: string };

    if (spec.kind === 'property') {
      if (!spec.property) {
        outcome = { status: 'unknown', detail: 'No property module supplied (in-thread functions are not accepted).' };
      } else {
        try {
          const url = resolvePropertyModule(spec.property, options.workspaceDir);
          const runsRaw = spec.property.runs ?? 100;
          const runs = Number.isInteger(runsRaw) ? Math.max(1, Math.min(10_000, runsRaw)) : 100;
          const seed = Number.isInteger(spec.property.seed) ? (spec.property.seed! >>> 0) : seedFromId(spec.id);
          outcome = await runPropertyInWorker(url, spec.property.exportName ?? 'default', runs, seed, timeoutMs);
        } catch (err) {
          outcome = { status: 'unknown', detail: err instanceof Error ? err.message : String(err) };
        }
      }
    } else {
      const solver = spec.kind;
      let specReal: string | null = null;
      outcome = { status: 'unknown', detail: '' };
      if (!options.workspaceDir) {
        outcome = { status: 'unknown', detail: `No workspaceDir configured; ${solver} spec cannot be resolved safely.` };
      } else if (!spec.specPath) {
        outcome = { status: 'unknown', detail: `No specPath provided for '${solver}'.` };
      } else {
        try {
          specReal = resolveSolverSpecPath(options.workspaceDir, spec.specPath, solver);
        } catch (err) {
          outcome = { status: 'unknown', detail: `Refused specPath: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
      if (specReal) {
        if (!(await isAvailable(solver))) {
          outcome = { status: 'skipped', detail: `Optional solver '${solver}' is not installed on this host.` };
        } else {
          outcome =
            solver === 'z3'
              ? await runZ3(specReal, spec.expect ?? 'unsat', timeoutMs, options)
              : await runLean(specReal, timeoutMs, options);
          const rel = relative(realpathSync(resolve(options.workspaceDir!)), specReal).split(sep).join('/');
          outcome = { ...outcome, detail: `${rel}: ${outcome.detail}` };
        }
      }
    }

    if (outcome.status === 'passed') passedWeight += weight;
    if (spec.required && outcome.status !== 'passed') blockedBy.push(`${spec.id}:${outcome.status}`);
    checks.push({
      id: spec.id,
      required: spec.required,
      kind: spec.kind,
      status: outcome.status,
      weight,
      detail: outcome.detail,
      durationMs: Date.now() - started,
    });
  }

  const requiredCount = checks.filter((c) => c.required).length;
  if (checks.length === 0) blockedBy.push('no_checks');
  else if (requiredCount === 0) blockedBy.push('no_required_checks');
  const reward = totalWeight > 0 ? Math.min(1, Math.max(0, Number((passedWeight / totalWeight).toFixed(6)))) : 0;
  const outcomeDigest = createHash('sha256')
    .update(JSON.stringify(checks.map((c) => [c.id, c.status, c.weight, c.required])), 'utf8')
    .digest('hex');
  return {
    reward,
    accepted: blockedBy.length === 0,
    blockedBy,
    checks,
    requiredCount,
    outcomeDigest,
  };
}
