// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Formal & Property-Based Invariant Verifier for GRPO Rewards
 * (Phase 37 / Sprint 37.4.0 / AO-37D).
 *
 * Executes deterministic property-based invariant checks plus optional user-installed Lean 4 / Z3
 * solver checks. Every check distinguishes `passed | failed | skipped | timed_out | unknown`.
 *
 * Critical Acceptance Invariant:
 * A required check that fails, times out, is unknown, OR is `skipped` (for example because an
 * optional solver CLI is not installed) ALWAYS blocks acceptance (`accepted: false`), regardless
 * of aggregate reward!
 */

import { spawnSync } from 'node:child_process';

export type InvariantCheckStatus = 'passed' | 'failed' | 'skipped' | 'timed_out' | 'unknown';

export interface InvariantCheckSpec {
  id: string;
  description: string;
  required: boolean;
  kind: 'property' | 'lean4' | 'z3';
  /** Weight in aggregate `0.0..1.0` reward calculation. */
  weight?: number;
  /** Property check runner (required when `kind === 'property'`). */
  checkFn?: () => boolean | Promise<boolean>;
  /** Solver file path (for `kind === 'lean4' | 'z3'`). */
  specPath?: string;
  /** Timeout in ms (default 10_000). */
  timeoutMs?: number;
}

export interface InvariantCheckResult {
  id: string;
  required: boolean;
  kind: InvariantCheckSpec['kind'];
  status: InvariantCheckStatus;
  weight: number;
  detail: string;
}

export interface FormalInvariantRewardReport {
  /** Aggregate GRPO reward strictly in [0.0, 1.0]. */
  reward: number;
  /** True ONLY when EVERY required check has status `'passed'`. */
  accepted: boolean;
  blockedBy: string[];
  checks: InvariantCheckResult[];
}

export interface FormalVerifierOptions {
  /** Injectable solver availability probe (tests). Defaults to `which` / `--version`. */
  isSolverAvailable?: (solver: 'lean4' | 'z3') => boolean;
  /** Injectable solver execution hook (tests). */
  runSolver?: (solver: 'lean4' | 'z3', specPath: string, timeoutMs: number) => InvariantCheckStatus;
}

function defaultSolverAvailable(solver: 'lean4' | 'z3'): boolean {
  const bin = solver === 'lean4' ? 'lean' : 'z3';
  try {
    const res = spawnSync(bin, ['--version'], { timeout: 3000, stdio: 'ignore' });
    return res.status === 0;
  } catch {
    return false;
  }
}

export async function runFormalInvariantVerifier(
  specs: readonly InvariantCheckSpec[],
  options: FormalVerifierOptions = {},
): Promise<FormalInvariantRewardReport> {
  const isAvailable = options.isSolverAvailable ?? defaultSolverAvailable;
  const checks: InvariantCheckResult[] = [];
  let totalWeight = 0;
  let passedWeight = 0;
  const blockedBy: string[] = [];

  for (const spec of specs) {
    const weight = Math.max(0, Number.isFinite(spec.weight) ? Number(spec.weight) : 1);
    totalWeight += weight;
    const timeoutMs = Math.max(100, Math.min(120_000, spec.timeoutMs ?? 10_000));
    let status: InvariantCheckStatus = 'unknown';
    let detail = '';

    if (spec.kind === 'property') {
      if (!spec.checkFn) {
        status = 'unknown';
        detail = 'No property check function supplied.';
      } else {
        try {
          const ok = await Promise.race([
            Promise.resolve(spec.checkFn()),
            new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), timeoutMs)),
          ]);
          if (ok === 'timeout') {
            status = 'timed_out';
            detail = `Timed out after ${timeoutMs} ms.`;
          } else {
            status = ok ? 'passed' : 'failed';
            detail = ok ? 'Property invariant held.' : 'Property invariant violated.';
          }
        } catch (err) {
          status = 'failed';
          detail = err instanceof Error ? err.message : String(err);
        }
      }
    } else {
      const solver = spec.kind;
      if (!isAvailable(solver)) {
        status = 'skipped';
        detail = `Optional solver '${solver}' is not installed on this host.`;
      } else if (options.runSolver && spec.specPath) {
        status = options.runSolver(solver, spec.specPath, timeoutMs);
        detail = `Solver '${solver}' finished with status '${status}'.`;
      } else if (!spec.specPath) {
        status = 'unknown';
        detail = `No specPath provided for '${solver}'.`;
      } else {
        const bin = solver === 'lean4' ? 'lean' : 'z3';
        try {
          const res = spawnSync(bin, [spec.specPath], { timeout: timeoutMs, stdio: 'pipe' });
          if (res.error && (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
            status = 'timed_out';
            detail = `Solver '${solver}' timed out after ${timeoutMs} ms.`;
          } else if (res.status === 0) {
            status = 'passed';
            detail = `Solver '${solver}' exited 0.`;
          } else {
            status = 'failed';
            detail = `Solver '${solver}' exited ${String(res.status)}.`;
          }
        } catch (err) {
          status = 'unknown';
          detail = err instanceof Error ? err.message : String(err);
        }
      }
    }

    if (status === 'passed') passedWeight += weight;
    if (spec.required && status !== 'passed') {
      blockedBy.push(`${spec.id}:${status}`);
    }
    checks.push({ id: spec.id, required: spec.required, kind: spec.kind, status, weight, detail });
  }

  const reward = totalWeight > 0 ? Number((passedWeight / totalWeight).toFixed(6)) : 0;
  return {
    reward,
    accepted: blockedBy.length === 0,
    blockedBy,
    checks,
  };
}
