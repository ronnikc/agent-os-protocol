// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Sandboxed Loop Driver (`@agent-os/loop` + `@agent-os/local-sandbox`).
 *
 * Bridges `LoopOrchestrator` to real runnable exit criteria inside a `LocalSnapshotSandbox`:
 *  - Pre-iteration speculative checkpoint of `sandboxWorkDir`
 *  - Automatic byte-for-byte rollback on `regression_blocked`
 *  - Real sandboxed command evaluators (`tests`, `assertion`, `gate`) with scrubbed env & timeout
 *  - Independent cross-model / cross-agent `review` evaluator (`reviewer !== author`)
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { ExitCriterion } from '@agent-os-protocol/protocol-core';
import { LocalSnapshotSandbox, runSandboxedCommand } from '@agent-os/local-sandbox';
import type { CriterionResult, IterationWork, LoopContext, LoopSeams } from './orchestrator.js';

export interface CommandEvaluationSpec {
  command: string;
  args: string[];
  timeoutMs?: number;
}

export interface ReviewEvaluationOutcome {
  reviewer: string;
  author: string;
  approved: boolean;
  detail?: string;
}

export interface LiveSandboxLoopDriverOptions {
  sandbox: LocalSnapshotSandbox;
  /** Resolve a shell-free executable + args for a `tests`, `gate`, or `assertion` criterion. */
  resolveCommand?: (criterion: ExitCriterion, sandboxWorkDir: string) => CommandEvaluationSpec | null;
  /** Independent reviewer seam for `review` criteria. Must enforce `reviewer !== author`. */
  evaluateReview?: (criterion: ExitCriterion, sandboxWorkDir: string) => Promise<ReviewEvaluationOutcome> | ReviewEvaluationOutcome;
  /** Delegate work inside the sandbox to close the failing criteria. */
  delegateInSandbox: (ctx: LoopContext, gap: ExitCriterion[], sandboxWorkDir: string) => Promise<IterationWork> | IterationWork;
  /** Optional adaptive stall recovery hook. */
  onStallAdapt?: LoopSeams['onStallAdapt'];
  /** Default command timeout in ms (default 30_000). */
  defaultTimeoutMs?: number;
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.agent-os', 'dist', 'target']);

function copyDirTree(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyDirTree(srcPath, dstPath);
    } else if (st.isFile()) {
      mkdirSync(dirname(dstPath), { recursive: true });
      copyFileSync(srcPath, dstPath);
    }
  }
}

function listTreeFiles(rootDir: string): string[] {
  const out: string[] = [];
  const absRoot = resolve(rootDir);
  function walk(dir: string): void {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(relative(absRoot, full));
    }
  }
  walk(absRoot);
  return out;
}

function restoreDirTree(backupDir: string, targetDir: string): void {
  // Remove files added in targetDir that aren't in backupDir
  const backupFiles = new Set(listTreeFiles(backupDir));
  const currentFiles = listTreeFiles(targetDir);
  for (const rel of currentFiles) {
    if (!backupFiles.has(rel)) {
      rmSync(join(targetDir, rel), { force: true });
    }
  }
  // Restore every file from backupDir byte-for-byte
  for (const rel of backupFiles) {
    const dst = join(targetDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(join(backupDir, rel), dst);
  }
}

export class LiveSandboxLoopDriver {
  private readonly baselineBackupDir: string;
  public rollbackCount = 0;

  constructor(private readonly opts: LiveSandboxLoopDriverOptions) {
    this.baselineBackupDir = join(opts.sandbox.sandboxRootDir, 'iter-baseline');
  }

  public captureIterationBaseline(): void {
    rmSync(this.baselineBackupDir, { recursive: true, force: true });
    copyDirTree(this.opts.sandbox.sandboxWorkDir, this.baselineBackupDir);
  }

  public rollbackToBaseline(): void {
    if (!existsSync(this.baselineBackupDir)) return;
    restoreDirTree(this.baselineBackupDir, this.opts.sandbox.sandboxWorkDir);
    this.rollbackCount += 1;
  }

  public async evaluateCriterion(criterion: ExitCriterion): Promise<CriterionResult> {
    const workDir = this.opts.sandbox.sandboxWorkDir;

    if (criterion.type === 'review') {
      if (!this.opts.evaluateReview) {
        return { criterion, passed: false, detail: 'no independent reviewer configured' };
      }
      const outcome = await this.opts.evaluateReview(criterion, workDir);
      if (outcome.reviewer.trim().toLowerCase() === outcome.author.trim().toLowerCase()) {
        return {
          criterion,
          passed: false,
          detail: `self-approval rejected: reviewer (${outcome.reviewer}) must differ from author (${outcome.author})`,
        };
      }
      return {
        criterion,
        passed: outcome.approved,
        detail: outcome.detail || `reviewed by ${outcome.reviewer}`,
      };
    }

    const cmdSpec = this.opts.resolveCommand?.(criterion, workDir);
    if (!cmdSpec) {
      return { criterion, passed: false, detail: `no evaluator command mapped for ${criterion.type}` };
    }

    const timeoutMs = cmdSpec.timeoutMs ?? this.opts.defaultTimeoutMs ?? 30_000;
    const res = await runSandboxedCommand({
      command: cmdSpec.command,
      args: cmdSpec.args,
      sandboxWorkDir: workDir,
      timeoutMs,
    });
    return {
      criterion,
      passed: res.exitCode === 0 && !res.timedOut,
      detail: res.timedOut
        ? `timed out after ${timeoutMs}ms`
        : (res.stderr || res.stdout || `exitCode=${res.exitCode}`).trim().slice(0, 240),
    };
  }

  public createSeams(): Pick<
    LoopSeams,
    'evaluate' | 'delegate' | 'onBeforeIteration' | 'onRegressionRollback' | 'onStallAdapt'
  > {
    return {
      onBeforeIteration: () => {
        this.captureIterationBaseline();
      },
      onRegressionRollback: () => {
        this.rollbackToBaseline();
      },
      ...(this.opts.onStallAdapt ? { onStallAdapt: this.opts.onStallAdapt } : {}),
      evaluate: async (ctx: LoopContext): Promise<CriterionResult[]> => {
        const out: CriterionResult[] = [];
        for (const c of ctx.spec.exitCriteria) {
          out.push(await this.evaluateCriterion(c));
        }
        return out;
      },
      delegate: async (ctx: LoopContext, gap: ExitCriterion[]): Promise<IterationWork> => {
        return this.opts.delegateInSandbox(ctx, gap, this.opts.sandbox.sandboxWorkDir);
      },
    };
  }
}
