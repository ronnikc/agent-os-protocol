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
 *   refused. The spec is scanned, and the solver checks a private copy of exactly the scanned text.
 * - Z3: only declarations, definitions, assertions, allowlisted options and exactly one
 *   `(check-sat)` are accepted (`echo`, `get-info`, `eval`, `simplify`, `display`, `include`, …
 *   are refused), and stdout must be exactly one line equal to the expected result (default
 *   `unsat`, i.e. the spec asserts the NEGATED invariant and expects no counterexample).
 * - Lean 4: a token-level pre-scan refuses `axiom` (whatever its modifiers or attributes),
 *   `sorry` / `admit`, metaprogramming (`elab`, `macro`, `syntax`, `run_cmd`, …), every `#`
 *   command and non-allowlisted imports / options. The spec must declare at least one named
 *   theorem; the verifier appends `#print axioms <thm>` for every required theorem, runs
 *   `lean --json`, attributes each answer by its source line and accepts only the standard
 *   axioms (`propext`, `Classical.choice`, `Quot.sound`). Errors, `sorry` and — by default — any
 *   warning fail the check.
 *
 * Property checks:
 * - The property is an exported function in a module file that must resolve (realpath, no
 *   symlink escape) inside `workspaceDir`. It runs in a separate child process inside the OS
 *   sandbox (`createOsTerminalSandbox`: Linux bubblewrap / macOS Seatbelt, no network, no host
 *   home), with a zero-credential env and a process-tree kill on timeout. Without a sandbox the
 *   check is `skipped` with code `unavailable` unless the operator sets
 *   `AGENT_OS_FORMAL_PROPERTY_UNSANDBOXED=1` (unsandboxed child process, still scrubbed and
 *   tree-killed). The property module and the workspace code it imports decide the verdict: the
 *   jail protects the host, not the verdict, so GRPO completion rewards use solver checks only.
 * - Inputs come from a seeded deterministic generator (mulberry32); the predicate must return a
 *   strict boolean (`true` / `false`, or a promise of one) for every run.
 *
 * GRPO: `scoreFormalInvariantCompletion` substitutes a sampled completion into a Lean / Z3 spec
 * template and scores it through `runFormalInvariantVerifier` (`@agent-os/forge` verifier
 * `formal-invariant`).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildZeroCredentialChildEnv } from '@agent-os-protocol/protocol-core';
import { createOsTerminalSandbox, type OsTerminalSandbox } from '@agent-os/local-sandbox';

export type InvariantCheckStatus = 'passed' | 'failed' | 'skipped' | 'timed_out' | 'unknown';
/** Machine-readable reason a check could not run here (`unavailable`: solver or sandbox absent). */
export type InvariantCheckCode = 'unavailable';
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
  /** Z3 only: expected result line (default `unsat`, for negated-invariant specs). */
  expect?: 'unsat' | 'sat';
  /** Lean only: theorems that must be proven (default: every `theorem` / `lemma` the spec declares). */
  theorems?: readonly string[];
  /** Timeout in ms (default 10 000, clamped to 100..120 000). */
  timeoutMs?: number;
}

export interface InvariantCheckResult {
  id: string;
  required: boolean;
  kind: InvariantCheckSpec['kind'];
  status: InvariantCheckStatus;
  /** Set when the check could not run on this host (missing solver or sandbox). */
  code?: InvariantCheckCode;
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
  /** OS sandbox for property checks. Default: `createOsTerminalSandbox()` (bwrap / Seatbelt). */
  propertySandbox?: OsTerminalSandbox;
  /**
   * Run property checks in an unsandboxed (but scrubbed, tree-killed) child process when no OS
   * sandbox is available. Default: `AGENT_OS_FORMAL_PROPERTY_UNSANDBOXED === '1'`.
   */
  allowUnsandboxedProperties?: boolean;
  /** Lean import roots a spec may use (default `LEAN_ALLOWED_IMPORT_ROOTS`). */
  leanAllowedImportRoots?: readonly string[];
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

// ── Spec scanners (fail closed before any solver runs) ──────────────────────

export type SpecScanResult = { ok: true; theorems: string[] } | { ok: false; reason: string };

const MAX_SPEC_BYTES = 1024 * 1024;

/**
 * Identifier components refused anywhere in a Lean spec. They either assume what must be proven
 * (`axiom`, `sorry`, `native_decide`, …) or run metaprograms that could print forged checker
 * output or override how `#print axioms` is elaborated (`elab`, `macro`, `syntax`, `run_cmd`,
 * elaborator attributes, …). Keywords are matched as whole identifier components, so legitimate
 * names such as `elab_as_elim` or `macro_inline` are unaffected.
 */
const LEAN_DENIED_COMPONENTS = new Set([
  'axiom', 'sorry', 'admit', 'sorryAx', 'native_decide', 'ofReduceBool', 'ofReduceNat', 'trustCompiler',
  'elab', 'elab_rules', 'macro', 'macro_rules', 'syntax', 'declare_syntax_cat', 'notation', 'infix', 'infixl',
  'infixr', 'prefix', 'postfix', 'binder_predicate', 'initialize', 'builtin_initialize', 'run_cmd', 'run_elab',
  'run_meta', 'run_tac', 'by_elab', 'unsafe', 'implemented_by', 'extern', 'command_elab', 'term_elab', 'tactic',
  'builtin_command_elab', 'builtin_term_elab', 'builtin_tactic', 'builtin_macro', 'delab', 'app_unexpander', 'meta',
]);
/** Import roots a Lean spec may use (toolchain + well-known libraries; never workspace modules). */
export const LEAN_ALLOWED_IMPORT_ROOTS: readonly string[] = ['Init', 'Std', 'Lean', 'Mathlib', 'Batteries', 'Aesop'];
const LEAN_ALLOWED_OPTIONS = new Set([
  'maxHeartbeats', 'maxRecDepth', 'synthInstance.maxHeartbeats', 'autoImplicit', 'relaxedAutoImplicit',
  'linter.unusedVariables', 'linter.unusedSectionVars',
]);
/** The only axioms a proof may depend on (Lean's standard axioms). */
export const LEAN_STANDARD_AXIOMS: readonly string[] = ['propext', 'Classical.choice', 'Quot.sound'];
const LEAN_THEOREM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_'!?]*(?:\.[A-Za-z_][A-Za-z0-9_'!?]*)*$/;
const LEAN_IDENT_RE = /#?[A-Za-z_\p{L}][A-Za-z0-9_'!?\p{L}\p{N}]*(?:\.[A-Za-z_\p{L}][A-Za-z0-9_'!?\p{L}\p{N}]*)*/gu;
const LEAN_CHAR_LIT_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]{1,6}\}|.)|[^\\'\n])'/;

function isLeanIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_'!?\p{L}\p{N}]/u.test(ch);
}

/** Lean source with comments, strings and char literals blanked (newlines kept), or a refusal. */
function stripLeanNonCode(src: string): { ok: true; code: string } | { ok: false; reason: string } {
  const out: string[] = [];
  const blank = (s: string): string => s.replace(/[^\n]/g, ' ');
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === '«' || ch === '»') return { ok: false, reason: 'Lean spec uses «guillemet» identifiers, which the verifier does not accept.' };
    if (ch === '-' && next === '-') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? src.length : end;
      out.push(blank(src.slice(i, stop)));
      i = stop;
      continue;
    }
    if (ch === '/' && next === '-') {
      let depth = 1;
      let j = i + 2;
      while (j < src.length && depth > 0) {
        if (src[j] === '/' && src[j + 1] === '-') {
          depth++;
          j += 2;
        } else if (src[j] === '-' && src[j + 1] === '/') {
          depth--;
          j += 2;
        } else j++;
      }
      if (depth > 0) return { ok: false, reason: 'Lean spec has an unterminated block comment.' };
      out.push(blank(src.slice(i, j)));
      i = j;
      continue;
    }
    if (ch === '"') {
      if (src[i - 1] === '!') return { ok: false, reason: 'Lean spec uses an interpolated string (s!/m!/f!), which the verifier does not accept.' };
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      if (j >= src.length) return { ok: false, reason: 'Lean spec has an unterminated string literal.' };
      out.push(blank(src.slice(i, j + 1)));
      i = j + 1;
      continue;
    }
    if (ch === 'r' && !isLeanIdentChar(src[i - 1]) && /^r#*"/.test(src.slice(i, i + 64))) {
      const hashes = /^r(#*)"/.exec(src.slice(i, i + 64))![1]!;
      const close = `"${hashes}`;
      const end = src.indexOf(close, i + 2 + hashes.length);
      if (end === -1) return { ok: false, reason: 'Lean spec has an unterminated raw string literal.' };
      out.push(blank(src.slice(i, end + close.length)));
      i = end + close.length;
      continue;
    }
    if (ch === "'" && !isLeanIdentChar(src[i - 1])) {
      const m = LEAN_CHAR_LIT_RE.exec(src.slice(i, i + 16));
      if (m) {
        out.push(blank(m[0]));
        i += m[0].length;
        continue;
      }
    }
    out.push(ch);
    i++;
  }
  return { ok: true, code: out.join('') };
}

/**
 * Token-level pre-scan of a Lean 4 spec. Refuses axioms (with any modifiers or attributes),
 * `sorry` / `admit`, metaprogramming, every `#` command, non-allowlisted imports and options.
 * Returns the fully qualified names of the declared `theorem` / `lemma`s.
 */
export function scanLeanSpec(source: string, opts: { allowedImportRoots?: readonly string[] } = {}): SpecScanResult {
  if (typeof source !== 'string') return { ok: false, reason: 'Lean spec is not text.' };
  if (Buffer.byteLength(source, 'utf8') > MAX_SPEC_BYTES) return { ok: false, reason: `Lean spec exceeds ${MAX_SPEC_BYTES} bytes.` };
  const stripped = stripLeanNonCode(source);
  if (!stripped.ok) return stripped;
  // λ / Π / Σ are tokens in Lean, never identifier characters.
  const code = stripped.code.replace(/[λΠΣ]/g, ' ');
  const tokens = code.match(LEAN_IDENT_RE) ?? [];
  const importRoots = new Set(opts.allowedImportRoots ?? LEAN_ALLOWED_IMPORT_ROOTS);
  for (const tok of tokens) {
    if (tok.startsWith('#')) return { ok: false, reason: `Lean spec uses the command '${tok.slice(0, 40)}'; '#' commands are not accepted (they can print forged checker output).` };
    for (const comp of tok.split('.')) {
      if (LEAN_DENIED_COMPONENTS.has(comp)) {
        return {
          ok: false,
          reason:
            comp === 'axiom' ? 'Lean spec declares an axiom (unproven assumption).'
              : comp === 'sorry' || comp === 'admit' || comp === 'sorryAx' ? `Lean spec uses '${comp}' (absent proof).`
                : `Lean spec uses '${comp}', which is not accepted in a verified spec (unproven assumption or metaprogramming).`,
        };
      }
    }
  }
  const theorems: string[] = [];
  const scopes: string[][] = [];
  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k]!;
    const nxt = tokens[k + 1];
    if (tok === 'import') {
      const root = (nxt ?? '').split('.')[0] ?? '';
      if (!importRoots.has(root)) return { ok: false, reason: `Lean spec imports '${(nxt ?? '').slice(0, 80)}'; only ${[...importRoots].join(', ')} may be imported.` };
    } else if (tok === 'set_option') {
      if (!nxt || !LEAN_ALLOWED_OPTIONS.has(nxt)) return { ok: false, reason: `Lean spec sets option '${(nxt ?? '').slice(0, 80)}', which is not allowlisted.` };
    } else if (tok === 'namespace' && nxt) {
      scopes.push(nxt.split('.'));
      k++;
    } else if (tok === 'section' || tok === 'mutual') {
      scopes.push([]);
    } else if (tok === 'end') {
      scopes.pop();
    } else if ((tok === 'theorem' || tok === 'lemma') && nxt) {
      const ns = scopes.flat();
      const name = nxt.startsWith('_root_.') ? nxt.slice('_root_.'.length) : [...ns, nxt].join('.');
      if (!theorems.includes(name)) theorems.push(name);
      k++;
    }
  }
  return { ok: true, theorems };
}

const SMT_ALLOWED_COMMANDS = new Set([
  'set-logic', 'set-option', 'set-info', 'declare-sort', 'define-sort', 'declare-const', 'declare-fun', 'define-fun',
  'define-fun-rec', 'define-funs-rec', 'declare-datatype', 'declare-datatypes', 'assert', 'check-sat', 'push', 'pop', 'exit',
]);
const SMT_ALLOWED_OPTIONS = new Set([
  ':produce-models', ':produce-unsat-cores', ':produce-proofs', ':produce-assignments', ':random-seed', ':smt.random_seed',
  ':timeout', ':rlimit', ':auto-config', ':smt.mbqi', ':model.completion',
]);
const SMT_ALLOWED_INFO = new Set([':smt-lib-version', ':source', ':license', ':category', ':notes']);

type SmtDatum = { atom: string; quoted: boolean } | SmtDatum[];

/** Parses SMT-LIB 2 text into top-level datums (comments, strings and |quoted| symbols aware). */
export function parseSmtDatums(source: string): { ok: true; datums: SmtDatum[] } | { ok: false; reason: string } {
  const stack: SmtDatum[][] = [[]];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === ';') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end;
    } else if (ch === '(') {
      if (stack.length > 512) return { ok: false, reason: 'SMT spec nests too deeply.' };
      stack.push([]);
      i++;
    } else if (ch === ')') {
      if (stack.length === 1) return { ok: false, reason: "SMT spec has an unbalanced ')'." };
      const list = stack.pop()!;
      stack[stack.length - 1]!.push(list);
      i++;
    } else if (ch === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= source.length) return { ok: false, reason: 'SMT spec has an unterminated string literal.' };
        if (source[j] === '"') {
          if (source[j + 1] === '"') j += 2;
          else break;
        } else j++;
      }
      stack[stack.length - 1]!.push({ atom: source.slice(i, j + 1), quoted: true });
      i = j + 1;
    } else if (ch === '|') {
      const end = source.indexOf('|', i + 1);
      if (end === -1) return { ok: false, reason: 'SMT spec has an unterminated |quoted symbol|.' };
      stack[stack.length - 1]!.push({ atom: source.slice(i, end + 1), quoted: true });
      i = end + 1;
    } else {
      let j = i;
      while (j < source.length && !/[\s();"|]/.test(source[j]!)) j++;
      stack[stack.length - 1]!.push({ atom: source.slice(i, j), quoted: false });
      i = j;
    }
  }
  if (stack.length !== 1) return { ok: false, reason: "SMT spec has an unbalanced '('." };
  return { ok: true, datums: stack[0]! };
}

function smtHead(d: SmtDatum): string | null {
  if (!Array.isArray(d) || d.length === 0) return null;
  const h = d[0]!;
  return !Array.isArray(h) && !h.quoted ? h.atom : null;
}

/**
 * Allowlist scan of an SMT-LIB 2 spec: only declarations, definitions, assertions, logic/option
 * settings and exactly one `(check-sat)`. Output-producing commands (`echo`, `get-info`, `eval`,
 * `simplify`, `display`, `get-model`, …), `include`, extra checks and output redirection are
 * refused, so the solver's single result line cannot be forged by the spec.
 */
export function scanSmtSpec(source: string): { ok: true } | { ok: false; reason: string } {
  if (typeof source !== 'string') return { ok: false, reason: 'SMT spec is not text.' };
  if (Buffer.byteLength(source, 'utf8') > MAX_SPEC_BYTES) return { ok: false, reason: `SMT spec exceeds ${MAX_SPEC_BYTES} bytes.` };
  const parsed = parseSmtDatums(source);
  if (!parsed.ok) return parsed;
  let checks = 0;
  let exited = false;
  for (const d of parsed.datums) {
    const head = smtHead(d);
    if (!head) return { ok: false, reason: 'SMT spec contains a top-level item that is not a command.' };
    if (!SMT_ALLOWED_COMMANDS.has(head)) return { ok: false, reason: `SMT spec uses '(${head.slice(0, 40)} …)', which is not accepted (only declarations, assertions and one check-sat).` };
    if (exited) return { ok: false, reason: 'SMT spec has commands after (exit).' };
    const list = d as SmtDatum[];
    if (head === 'set-option' || head === 'set-info') {
      const key = list[1];
      const allowed = head === 'set-option' ? SMT_ALLOWED_OPTIONS : SMT_ALLOWED_INFO;
      if (!key || Array.isArray(key) || key.quoted || !allowed.has(key.atom)) {
        return { ok: false, reason: `SMT spec uses (${head} ${!key || Array.isArray(key) ? '…' : key.atom.slice(0, 40)}), which is not allowlisted.` };
      }
    }
    if (head === 'check-sat') {
      if (list.length !== 1) return { ok: false, reason: '(check-sat) takes no arguments.' };
      checks++;
    }
    if (head === 'exit') exited = true;
  }
  if (checks !== 1) return { ok: false, reason: `SMT spec must contain exactly one (check-sat); found ${checks}.` };
  return { ok: true };
}

// ── Solver checks ───────────────────────────────────────────────────────────

type CheckOutcome = { status: InvariantCheckStatus; detail: string; code?: InvariantCheckCode };

function readSpec(specReal: string): string | null {
  try {
    return readFileSync(specReal, 'utf8');
  } catch {
    return null;
  }
}

/** Writes the already-scanned spec text to a private temp dir, so the solver checks exactly what was scanned. */
async function withSpecCopy<T>(fileName: string, content: string, fn: (path: string, dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'aos-formal-spec-'));
  try {
    const p = join(dir, fileName);
    writeFileSync(p, content, { encoding: 'utf8', mode: 0o600 });
    return await fn(p, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runZ3(
  specReal: string,
  expect: 'unsat' | 'sat',
  timeoutMs: number,
  options: FormalVerifierOptions,
): Promise<CheckOutcome> {
  const source = readSpec(specReal);
  if (source === null) return { status: 'unknown', detail: 'z3 spec could not be read.' };
  const scan = scanSmtSpec(source);
  if (!scan.ok) return { status: 'failed', detail: scan.reason };
  const cmd = resolveSolverCommand('z3', options);
  const res = await withSpecCopy('spec.smt2', source, (path) =>
    runBoundedProcess({
      command: cmd.command,
      args: [...(cmd.prefixArgs ?? []), '-smt2', path],
      timeoutMs,
      env: solverEnv(options),
      ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    }),
  );
  if (res.timedOut) return { status: 'timed_out', detail: `z3 timed out after ${timeoutMs} ms (process tree killed).` };
  if (res.spawnErrorCode) return { status: 'unknown', detail: `z3 could not be started (${res.spawnErrorCode}).` };
  const lines = nonEmptyLines(res.stdout);
  const errorLine = [...lines, ...nonEmptyLines(res.stderr)].find((l) => l.startsWith('(error'));
  if (errorLine) return { status: 'failed', detail: `z3 reported an error: ${clip(errorLine)}` };
  if (res.exitCode !== 0) return { status: 'failed', detail: `z3 exited ${String(res.exitCode)}: ${clip(res.stderr || res.stdout)}` };
  if (lines.length === 0) return { status: 'failed', detail: 'z3 produced no result line.' };
  if (lines.length !== 1) return { status: 'failed', detail: `z3 printed ${lines.length} output lines; exactly one result line is expected.` };
  const first = lines[0]!;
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

interface LeanJsonMessage {
  severity: string;
  line: number;
  data: string;
}

function parseLeanJsonLines(stdout: string): LeanJsonMessage[] | null {
  const out: LeanJsonMessage[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let m: unknown;
    try {
      m = JSON.parse(line);
    } catch {
      return null;
    }
    if (!m || typeof m !== 'object') return null;
    const o = m as { severity?: unknown; pos?: { line?: unknown }; data?: unknown };
    if (typeof o.severity !== 'string' || typeof o.data !== 'string' || typeof o.pos?.line !== 'number') return null;
    out.push({ severity: o.severity, line: o.pos.line, data: o.data });
  }
  return out;
}

const LEAN_AXIOMS_RE = /^'([^']+)' (?:does not depend on any axioms|depends on axioms: \[(.*)\])$/;

function leanPrintedNameMatches(printed: string, wanted: string): boolean {
  if (printed === wanted) return true;
  // Private declarations print as `_private.<module>.0.<name>`.
  return printed.startsWith('_private.') && printed.endsWith(`.0.${wanted}`) && !printed.slice('_private.'.length).includes("'");
}

async function runLean(
  specReal: string,
  timeoutMs: number,
  options: FormalVerifierOptions,
  wantedTheorems: readonly string[] | undefined,
): Promise<CheckOutcome> {
  const source = readSpec(specReal);
  if (source === null) return { status: 'unknown', detail: 'Lean spec could not be read.' };
  const scan = scanLeanSpec(source, options.leanAllowedImportRoots ? { allowedImportRoots: options.leanAllowedImportRoots } : {});
  if (!scan.ok) return { status: 'failed', detail: scan.reason };
  const required = wantedTheorems && wantedTheorems.length ? [...wantedTheorems] : scan.theorems;
  if (required.length === 0) return { status: 'failed', detail: 'Lean spec declares no named theorem to check (an empty spec proves nothing).' };
  for (const t of required) {
    if (!LEAN_THEOREM_NAME_RE.test(t)) return { status: 'failed', detail: `Required theorem name '${clip(t, 80)}' is not a plain Lean identifier.` };
    if (!scan.theorems.includes(t)) return { status: 'failed', detail: `Required theorem '${t}' is not declared in the spec.` };
  }
  // Append one `#print axioms` per required theorem and attribute each answer by its line.
  const body = source.endsWith('\n') ? source : `${source}\n`;
  const prefix = `${body}\n`;
  const firstLine = (prefix.match(/\n/g)?.length ?? 0) + 1;
  const content = `${prefix}${required.map((t) => `#print axioms ${t}`).join('\n')}\n`;
  const cmd = resolveSolverCommand('lean4', options);
  const res = await withSpecCopy('Spec.lean', content, (path, dir) =>
    runBoundedProcess({
      command: cmd.command,
      args: [...(cmd.prefixArgs ?? []), '--json', path],
      timeoutMs,
      cwd: dir,
      env: solverEnv(options),
      ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    }),
  );
  if (res.timedOut) return { status: 'timed_out', detail: `lean timed out after ${timeoutMs} ms (process tree killed).` };
  if (res.spawnErrorCode) return { status: 'unknown', detail: `lean could not be started (${res.spawnErrorCode}).` };
  const messages = parseLeanJsonLines(res.stdout);
  if (!messages) return { status: 'failed', detail: 'Lean output is not the expected JSON message stream (lean --json).' };
  const err = messages.find((m) => m.severity === 'error');
  if (err) return { status: 'failed', detail: `Lean error (line ${err.line}): ${clip(err.data)}` };
  if (messages.some((m) => /declaration uses 'sorry'/i.test(m.data))) return { status: 'failed', detail: "Lean reported: declaration uses 'sorry'." };
  if (res.exitCode !== 0) return { status: 'failed', detail: `lean exited ${String(res.exitCode)}: ${clip(res.stderr)}` };
  const warn = messages.find((m) => m.severity === 'warning');
  if (warn && options.leanWarningsAsErrors !== false) return { status: 'failed', detail: `Lean warning treated as error (line ${warn.line}): ${clip(warn.data)}` };
  const standard = new Set(LEAN_STANDARD_AXIOMS);
  const used = new Set<string>();
  for (let idx = 0; idx < required.length; idx++) {
    const thm = required[idx]!;
    const at = messages.filter((m) => m.line === firstLine + idx);
    if (at.length !== 1 || at[0]!.severity !== 'information') {
      return { status: 'failed', detail: `Lean gave no unambiguous '#print axioms ${thm}' answer.` };
    }
    const m = LEAN_AXIOMS_RE.exec(at[0]!.data.trim());
    if (!m || !leanPrintedNameMatches(m[1]!, thm)) return { status: 'failed', detail: `Unexpected '#print axioms ${thm}' answer: ${clip(at[0]!.data, 160)}` };
    const axioms = (m[2] ?? '').split(',').map((a) => a.trim()).filter(Boolean);
    if (axioms.includes('sorryAx')) return { status: 'failed', detail: `Theorem '${thm}' depends on sorryAx (absent proof).` };
    const extra = axioms.filter((a) => !standard.has(a));
    if (extra.length) return { status: 'failed', detail: `Theorem '${thm}' depends on non-standard axiom(s) ${extra.join(', ')}.` };
    axioms.forEach((a) => used.add(a));
  }
  if (messages.some((m) => m.line >= firstLine + required.length)) return { status: 'failed', detail: 'Lean reported unexpected messages after the axiom checks.' };
  return {
    status: 'passed',
    detail: `Lean checked ${required.join(', ')} with no errors, warnings or sorry; axioms used: ${used.size ? [...used].join(', ') : 'none'}.`,
  };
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

// ── Property checks (jailed child process, seeded deterministic generator) ──

/** Env var: run property checks in an UNSANDBOXED child process when no OS sandbox is available. */
export const FORMAL_PROPERTY_UNSANDBOXED_ENV = 'AGENT_OS_FORMAL_PROPERTY_UNSANDBOXED' as const;
const PROPERTY_EXTENSIONS = ['.mjs', '.js', '.cjs'];
const PROPERTY_RESULT_TAG = 'AOS_PROPERTY_RESULT';

const PROPERTY_CHILD_SOURCE = String.raw`
const cfg = JSON.parse(process.argv[process.argv.length - 1]);
const out = (o) => { process.stdout.write('${PROPERTY_RESULT_TAG} ' + cfg.nonce + ' ' + JSON.stringify(o) + '\n'); };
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
  return {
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
    array: (len, fn) => { const o = []; for (let i = 0; i < len; i++) o.push(fn(i)); return o; },
    trace: () => trace.map((v) => { try { return JSON.stringify(v).slice(0, 120); } catch { return String(v).slice(0, 120); } }),
  };
}
let fn;
try {
  const mod = await import(cfg.moduleUrl);
  fn = cfg.exportName === 'default' ? (mod.default ?? mod['module.exports']) : mod[cfg.exportName];
} catch (e) {
  out({ status: 'unknown', detail: 'Property module failed to load: ' + String((e && e.message) || e).slice(0, 300) });
  process.exit(0);
}
if (typeof fn !== 'function') {
  out({ status: 'unknown', detail: 'Property export "' + cfg.exportName + '" is not a function.' });
  process.exit(0);
}
for (let run = 0; run < cfg.runs; run++) {
  const gen = makeGen((cfg.seed + run) >>> 0);
  let r;
  try {
    r = fn(gen, run);
    if (r && typeof r.then === 'function') r = await r;
  } catch (e) {
    out({ status: 'failed', detail: 'Property threw at run ' + run + ' (seed ' + gen.seed + '): ' + String((e && e.message) || e).slice(0, 300), sample: gen.trace() });
    process.exit(0);
  }
  if (r !== true && r !== false) {
    out({ status: 'failed', detail: 'Property returned a non-boolean (' + (r === null ? 'null' : typeof r) + ') at run ' + run + '; strict boolean required.' });
    process.exit(0);
  }
  if (r === false) {
    out({ status: 'failed', detail: 'Counterexample at run ' + run + ' (seed ' + gen.seed + ').', sample: gen.trace() });
    process.exit(0);
  }
}
out({ status: 'passed', detail: 'Property held for ' + cfg.runs + ' seeded runs (base seed ' + cfg.seed + ').' });
process.exit(0);
`;

let defaultPropertySandbox: OsTerminalSandbox | null = null;

function propertySandbox(options: FormalVerifierOptions): OsTerminalSandbox {
  if (options.propertySandbox) return options.propertySandbox;
  defaultPropertySandbox ??= createOsTerminalSandbox();
  return defaultPropertySandbox;
}

function propertyChildEnv(options: FormalVerifierOptions): Record<string, string> {
  // Zero credentials, no NODE_OPTIONS (it could preload code), PATH and locale only.
  const base = buildZeroCredentialChildEnv(options.env ?? process.env).env;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^(PATH|LANG|LC_ALL|SYSTEMROOT|SystemRoot|WINDIR|TZ)$/i.test(k)) env[k] = v;
  }
  return env;
}

function resolvePropertyModule(spec: PropertyCheckModuleSpec, workspaceDir: string | undefined): { real: string; workspaceReal: string } {
  if (!workspaceDir) throw new Error('No workspaceDir configured; property modules must live inside the workspace.');
  if (typeof spec.modulePath !== 'string' || !spec.modulePath.trim()) throw new Error('property.modulePath is required.');
  if (spec.modulePath.includes('\0')) throw new Error('property.modulePath contains a NUL byte.');
  let workspaceReal: string;
  try {
    workspaceReal = realpathSync(resolve(workspaceDir));
  } catch {
    throw new Error('workspaceDir does not exist.');
  }
  const abs = isAbsolute(spec.modulePath) ? resolve(spec.modulePath) : resolve(workspaceReal, spec.modulePath);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    throw new Error('property.modulePath does not exist.');
  }
  if (!isWithinDir(workspaceReal, real)) throw new Error('property.modulePath resolves outside the workspace (symlinks included).');
  if (!statSync(real).isFile()) throw new Error('property.modulePath is not a regular file.');
  if (!PROPERTY_EXTENSIONS.includes(extname(real).toLowerCase())) throw new Error(`property.modulePath must end with ${PROPERTY_EXTENSIONS.join(', ')}.`);
  return { real, workspaceReal };
}

async function runPropertyInChild(
  moduleReal: string,
  workspaceReal: string,
  exportName: string,
  runs: number,
  seed: number,
  timeoutMs: number,
  options: FormalVerifierOptions,
): Promise<CheckOutcome> {
  const nonce = randomBytes(12).toString('hex');
  const payload = JSON.stringify({ moduleUrl: pathToFileURL(moduleReal).href, exportName, runs, seed, nonce });
  const nodeArgs = ['--max-old-space-size=256', '--input-type=module', '-e', PROPERTY_CHILD_SOURCE, payload];
  const env = propertyChildEnv(options);
  const sandbox = propertySandbox(options);
  const allowUnsandboxed = options.allowUnsandboxedProperties ?? (options.env ?? process.env)[FORMAL_PROPERTY_UNSANDBOXED_ENV] === '1';
  const confined = sandbox.status.available && sandbox.status.filesystemConfined && sandbox.status.networkConfined;
  let launch: { command: string; args: string[]; cwd: string; env: Record<string, string>; cleanup?: () => void };
  let jail: string;
  if (confined) {
    try {
      launch = sandbox.prepare({ command: process.execPath, args: nodeArgs, cwd: workspaceReal, root: workspaceReal, env, network: { mode: 'isolated' } });
      jail = sandbox.status.driver;
    } catch (err) {
      return { status: 'skipped', code: 'unavailable', detail: `The property sandbox refused the launch: ${clip(err instanceof Error ? err.message : String(err))} The property was NOT run on the host.` };
    }
  } else if (allowUnsandboxed) {
    launch = { command: process.execPath, args: nodeArgs, cwd: workspaceReal, env };
    jail = 'unsandboxed child process (operator opt-in)';
  } else {
    return {
      status: 'skipped',
      code: 'unavailable',
      detail: `No OS sandbox is available for property checks on this host (${clip(sandbox.status.detail, 200)}). The property was NOT run on the host; set ${FORMAL_PROPERTY_UNSANDBOXED_ENV}=1 to run it in an unsandboxed child process.`,
    };
  }
  let res: BoundedProcessResult;
  try {
    res = await runBoundedProcess({
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      env: launch.env,
      timeoutMs,
      maxOutputBytes: 256 * 1024,
      ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    });
  } finally {
    launch.cleanup?.();
  }
  if (res.timedOut) return { status: 'timed_out', detail: `Property did not finish within ${timeoutMs} ms; process tree killed (${jail}).` };
  if (res.spawnErrorCode) return { status: 'skipped', code: 'unavailable', detail: `The property process could not be started (${res.spawnErrorCode}).` };
  const prefix = `${PROPERTY_RESULT_TAG} ${nonce} `;
  const line = res.stdout.split(/\r?\n/).reverse().find((l) => l.startsWith(prefix));
  if (!line) {
    if (confined && /^bwrap:/m.test(res.stderr)) {
      return { status: 'skipped', code: 'unavailable', detail: `The property sandbox could not be set up: ${clip(res.stderr, 200)}` };
    }
    return { status: 'unknown', detail: `Property process exited (${String(res.exitCode ?? res.signal)}) without a result: ${clip(res.stderr, 200)}` };
  }
  let msg: { status?: unknown; detail?: unknown; sample?: unknown };
  try {
    msg = JSON.parse(line.slice(prefix.length)) as typeof msg;
  } catch {
    return { status: 'unknown', detail: 'Malformed result from the property process.' };
  }
  const valid: InvariantCheckStatus[] = ['passed', 'failed', 'unknown'];
  if (typeof msg.status !== 'string' || !valid.includes(msg.status as InvariantCheckStatus)) {
    return { status: 'unknown', detail: 'Malformed result from the property process.' };
  }
  const sample = Array.isArray(msg.sample) && msg.sample.length ? ` Sample: ${msg.sample.map((s) => String(s)).join(', ')}` : '';
  return { status: msg.status as InvariantCheckStatus, detail: `${String(msg.detail ?? '')}${sample} [${jail}]`.slice(0, 600) };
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
    if (s.theorems !== undefined && (!Array.isArray(s.theorems) || (s.theorems as readonly unknown[]).some((t) => typeof t !== 'string'))) {
      throw new TypeError(`Check '${s.id}': theorems must be an array of strings.`);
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
    let outcome: CheckOutcome;

    if (spec.kind === 'property') {
      if (!spec.property) {
        outcome = { status: 'unknown', detail: 'No property module supplied (in-thread functions are not accepted).' };
      } else {
        let resolved: { real: string; workspaceReal: string } | null = null;
        let refusal = '';
        try {
          resolved = resolvePropertyModule(spec.property, options.workspaceDir);
        } catch (err) {
          refusal = err instanceof Error ? err.message : String(err);
        }
        if (resolved) {
          const runsRaw = spec.property.runs ?? 100;
          const runs = Number.isInteger(runsRaw) ? Math.max(1, Math.min(10_000, runsRaw)) : 100;
          const seed = Number.isInteger(spec.property.seed) ? (spec.property.seed! >>> 0) : seedFromId(spec.id);
          const exportName = typeof spec.property.exportName === 'string' && spec.property.exportName ? spec.property.exportName : 'default';
          outcome = await runPropertyInChild(resolved.real, resolved.workspaceReal, exportName, runs, seed, timeoutMs, options);
        } else {
          outcome = { status: 'unknown', detail: `Refused property module: ${refusal}` };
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
          outcome = { status: 'skipped', code: 'unavailable', detail: `Optional solver '${solver}' is not installed on this host.` };
        } else {
          outcome =
            solver === 'z3'
              ? await runZ3(specReal, spec.expect ?? 'unsat', timeoutMs, options)
              : await runLean(specReal, timeoutMs, options, spec.theorems);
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
      ...(outcome.code ? { code: outcome.code } : {}),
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

// ── GRPO completion rewards (`@agent-os/forge` verifier `formal-invariant`) ──

/** Placeholder a GRPO formal reward template must contain exactly once. */
export const FORMAL_COMPLETION_PLACEHOLDER = '{{completion}}' as const;
const MAX_TEMPLATE_CHARS = 64 * 1024;
const MAX_COMPLETION_CHARS = 64 * 1024;

/** GRPO reward spec (`expectedAssertions[0]` of a `formal-invariant` row, as JSON). */
export interface FormalCompletionRewardSpec {
  kind: FormalSolverKind;
  /** Spec text with exactly one `{{completion}}` placeholder. */
  template: string;
  /** Lean only: theorems that must be proven (default: every theorem declared in the template). */
  theorems?: string[];
  /** Z3 only: expected result (default `unsat`). */
  expect?: 'unsat' | 'sat';
  /** Per-completion solver timeout (default 10 000 ms, 100..120 000). */
  timeoutMs?: number;
}

export interface FormalCompletionReward {
  /** 1 only when the single required check passed; 0 otherwise (never a partial pass). */
  reward: number;
  accepted: boolean;
  status: InvariantCheckStatus;
  code?: InvariantCheckCode;
  detail: string;
  outcomeDigest: string;
}

/**
 * Strict parse of a GRPO formal reward spec (a JSON string or object). Unknown keys, property
 * checks (the completion would share a process with the predicate), templates that do not scan,
 * and Lean templates without a named theorem are refused.
 */
export function parseFormalCompletionRewardSpec(raw: unknown): { ok: true; spec: FormalCompletionRewardSpec; theorems: string[] } | { ok: false; reason: string } {
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      return { ok: false, reason: 'formal-invariant spec is not valid JSON.' };
    }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, reason: 'formal-invariant spec must be a JSON object.' };
  const o = v as Record<string, unknown>;
  const allowed = new Set(['kind', 'template', 'theorems', 'expect', 'timeoutMs']);
  const unknownKey = Object.keys(o).find((k) => !allowed.has(k));
  if (unknownKey) return { ok: false, reason: `formal-invariant spec has an unknown field '${unknownKey.slice(0, 40)}'.` };
  if (o.kind !== 'lean4' && o.kind !== 'z3') {
    return { ok: false, reason: "formal-invariant spec kind must be 'lean4' or 'z3' (property checks cannot score a completion: it would share a process with the predicate)." };
  }
  if (typeof o.template !== 'string' || !o.template.trim() || o.template.length > MAX_TEMPLATE_CHARS) {
    return { ok: false, reason: `formal-invariant template must be a non-empty string of at most ${MAX_TEMPLATE_CHARS} characters.` };
  }
  if (o.template.split(FORMAL_COMPLETION_PLACEHOLDER).length !== 2) return { ok: false, reason: `formal-invariant template needs exactly one ${FORMAL_COMPLETION_PLACEHOLDER} placeholder.` };
  if (o.timeoutMs !== undefined && (typeof o.timeoutMs !== 'number' || !Number.isInteger(o.timeoutMs) || o.timeoutMs < 100 || o.timeoutMs > 120_000)) {
    return { ok: false, reason: 'formal-invariant timeoutMs must be an integer in 100..120000.' };
  }
  const spec: FormalCompletionRewardSpec = { kind: o.kind, template: o.template, ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs as number } : {}) };
  if (o.kind === 'z3') {
    if (o.theorems !== undefined) return { ok: false, reason: 'theorems applies to lean4 specs only.' };
    if (o.expect !== undefined && o.expect !== 'unsat' && o.expect !== 'sat') return { ok: false, reason: "expect must be 'unsat' or 'sat'." };
    if (o.expect !== undefined) spec.expect = o.expect as 'unsat' | 'sat';
    const scan = scanSmtSpec(o.template.replace(FORMAL_COMPLETION_PLACEHOLDER, () => 'true'));
    if (!scan.ok) return { ok: false, reason: `formal-invariant z3 template: ${scan.reason}` };
    return { ok: true, spec, theorems: [] };
  }
  if (o.expect !== undefined) return { ok: false, reason: 'expect applies to z3 specs only.' };
  const scan = scanLeanSpec(o.template.replace(FORMAL_COMPLETION_PLACEHOLDER, () => 'trivial'));
  if (!scan.ok) return { ok: false, reason: `formal-invariant lean4 template: ${scan.reason}` };
  let theorems = scan.theorems;
  if (o.theorems !== undefined) {
    if (!Array.isArray(o.theorems) || o.theorems.length === 0 || o.theorems.length > 32 || o.theorems.some((t) => typeof t !== 'string' || !LEAN_THEOREM_NAME_RE.test(t))) {
      return { ok: false, reason: 'theorems must be 1..32 plain Lean identifiers.' };
    }
    const missing = (o.theorems as string[]).filter((t) => !scan.theorems.includes(t));
    if (missing.length) return { ok: false, reason: `theorem(s) ${missing.join(', ')} are not declared in the template.` };
    theorems = [...(o.theorems as string[])];
    spec.theorems = theorems;
  }
  if (theorems.length === 0) return { ok: false, reason: 'formal-invariant lean4 template declares no named theorem.' };
  return { ok: true, spec, theorems };
}

/** The completion's first fenced code block (```lean / ```smt2 …), else the whole text. */
function completionBody(completion: string): string {
  const m = /```[A-Za-z0-9_+-]*[ \t]*\r?\n([\s\S]*?)```/.exec(completion);
  return (m ? m[1]! : completion).trim();
}

/**
 * Scores one GRPO completion: substitutes it into the spec template and runs the single required
 * Lean / Z3 check through `runFormalInvariantVerifier` in a private temp workspace. Z3 completions
 * must be exactly one SMT-LIB term (no injected commands); Lean completions are checked as part of
 * the whole file (axiom/metaprogramming scan, `#print axioms` on the template's theorems). Throws
 * `TypeError` for an invalid spec.
 */
export async function scoreFormalInvariantCompletion(
  rawSpec: unknown,
  completion: string,
  options: Omit<FormalVerifierOptions, 'workspaceDir'> = {},
): Promise<FormalCompletionReward> {
  const parsed = parseFormalCompletionRewardSpec(rawSpec);
  if (!parsed.ok) throw new TypeError(parsed.reason);
  const { spec, theorems } = parsed;
  const zero = (status: InvariantCheckStatus, detail: string): FormalCompletionReward => ({
    reward: 0,
    accepted: false,
    status,
    detail,
    outcomeDigest: createHash('sha256').update(JSON.stringify([['completion', status, 1, true]]), 'utf8').digest('hex'),
  });
  if (typeof completion !== 'string' || completion.length > MAX_COMPLETION_CHARS) return zero('failed', 'Completion is not text or is too long.');
  const body = completionBody(completion);
  if (!body) return zero('failed', 'Completion is empty.');
  if (body.includes(FORMAL_COMPLETION_PLACEHOLDER)) return zero('failed', 'Completion contains the template placeholder.');
  if (spec.kind === 'z3') {
    const term = parseSmtDatums(body);
    if (!term.ok || term.datums.length !== 1) return zero('failed', 'Completion is not exactly one SMT-LIB term.');
  }
  const text = spec.template.replace(FORMAL_COMPLETION_PLACEHOLDER, () => body);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aos-formal-grpo-')));
  try {
    const specPath = spec.kind === 'z3' ? 'spec.smt2' : 'Spec.lean';
    writeFileSync(join(dir, specPath), text, { encoding: 'utf8', mode: 0o600 });
    const report = await runFormalInvariantVerifier(
      [
        {
          id: 'completion',
          description: 'GRPO completion formal check',
          required: true,
          kind: spec.kind,
          specPath,
          ...(spec.kind === 'lean4' ? { theorems } : {}),
          ...(spec.expect ? { expect: spec.expect } : {}),
          ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
        },
      ],
      { ...options, workspaceDir: dir },
    );
    const check = report.checks[0]!;
    return {
      reward: report.accepted ? report.reward : 0,
      accepted: report.accepted,
      status: check.status,
      ...(check.code ? { code: check.code } : {}),
      detail: check.detail,
      outcomeDigest: report.outcomeDigest,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
