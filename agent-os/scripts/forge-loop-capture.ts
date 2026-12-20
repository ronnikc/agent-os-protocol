// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Loop Mode ↔ Forge background capture (Sprint 37.4.0 fix wave).
 *
 * The Panel's Loop runner and its verify suite share these pieces so the suite exercises the same
 * path the Panel runs:
 * - `evaluateLoopCriterion` runs ONE exit criterion in the loop's workspace and, when it passes,
 *   records which verifier decided it and the concrete assertion that held (`tests` →
 *   `command-exit-zero` with the real command, `gate` → `gate-skill-pass`, `assertion` →
 *   `assertion-expr-exit-zero`; `review` needs a human and never passes here).
 * - `buildLoopDelegatePrompt` is the exact task given to the delegate.
 * - `runLoopDelegateTurn` drives one delegate turn through any `AgentRuntimeAdapter` and returns
 *   its full output.
 * - `createLoopForgeCapture` turns a converged loop into capture events: one verifier-backed task per
 *   passing criterion (prompt = the converging iteration's delegate task, chosen = its output), and
 *   a retry pair when an earlier attempt of the SAME task produced output that failed verification
 *   (rejected = that failed output, chosen = the passing output). Nothing is captured without real
 *   delegate output or a real verifier; ForgeService still enforces the capture grant.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSensitiveText, type AgentRuntimeAdapter, type ExitCriterion } from '@agent-os-protocol/protocol-core';
import type { CriterionResult, LoopAttempt } from '@agent-os/loop';

const execFileAsync = promisify(execFile);

/** Max delegate output kept per iteration for capture (the capture queue caps events at 64 KB). */
export const LOOP_CAPTURE_MAX_OUTPUT_CHARS = 48 * 1024;

export interface LoopCriterionExec {
  (file: string, args: string[], opts: { cwd: string; timeout: number; maxBuffer: number; windowsVerbatimArguments?: boolean }): Promise<unknown>;
}

/** npm script names a `gate` criterion may run (they reach `cmd.exe` on Windows). */
const LOOP_GATE_SKILL_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

/**
 * `file` + `args` that run `command` through the platform shell. Windows uses `cmd.exe /d /s /c
 * "<command>"` with verbatim arguments, as Node's own `shell: true` does: passing the command as a
 * normal argument makes Node escape its inner quotes as `\"`, which cmd.exe does not understand,
 * so `node -e "…"` received mangled code and could exit 0 without evaluating anything.
 */
export function loopShellInvocation(command: string, platform: NodeJS.Platform = process.platform): {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
} {
  if (platform === 'win32') {
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true };
  }
  return { file: '/bin/sh', args: ['-c', command], windowsVerbatimArguments: false };
}

export interface EvaluateLoopCriterionOptions {
  /** Override process execution (tests); defaults to `execFile`. */
  exec?: LoopCriterionExec;
  testsTimeoutMs?: number;
  assertionTimeoutMs?: number;
  /** Platform whose shell rules apply (tests); defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

/** Runs one exit criterion in `cwd` (the loop's workspace). */
export async function evaluateLoopCriterion(
  c: ExitCriterion,
  cwd: string,
  options: EvaluateLoopCriterionOptions = {},
): Promise<CriterionResult> {
  const exec: LoopCriterionExec = options.exec ?? ((file, args, opts) => execFileAsync(file, args, opts));
  const platform = options.platform ?? process.platform;
  const testsTimeout = options.testsTimeoutMs ?? 10 * 60_000;
  const assertionTimeout = options.assertionTimeoutMs ?? 5 * 60_000;
  // npm is a .cmd shim on Windows, which execFile refuses without a shell (Node >= 20.12), so
  // Windows runs it through cmd.exe; POSIX runs npm directly.
  const runNpm = (script: string, timeout: number) => {
    if (platform !== 'win32') return exec('npm', ['run', script], { cwd, timeout, maxBuffer: 4 * 1024 * 1024 });
    const sh = loopShellInvocation(`npm run ${script}`, platform);
    return exec(sh.file, sh.args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024, windowsVerbatimArguments: true });
  };
  try {
    if (c.type === 'tests') {
      await runNpm('verify-all', testsTimeout);
      return { criterion: c, passed: true, verifierId: 'command-exit-zero', evidence: 'command exited 0: npm run verify-all' };
    }
    if (c.type === 'gate' && c.skill) {
      if (!LOOP_GATE_SKILL_RE.test(c.skill)) {
        return { criterion: c, passed: false, detail: 'Gate skill must be a plain npm script name.' };
      }
      await runNpm(c.skill, testsTimeout);
      return { criterion: c, passed: true, verifierId: 'gate-skill-pass', evidence: `gate ${c.skill} exited 0: npm run ${c.skill}` };
    }
    if (c.type === 'assertion' && c.expr) {
      const sh = loopShellInvocation(c.expr, platform);
      await exec(sh.file, sh.args, {
        cwd,
        timeout: assertionTimeout,
        maxBuffer: 2 * 1024 * 1024,
        ...(sh.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      return { criterion: c, passed: true, verifierId: 'assertion-expr-exit-zero', evidence: `assertion exited 0: ${c.expr}` };
    }
    if (c.type === 'review') {
      return { criterion: c, passed: false, detail: 'Awaiting human review approval' };
    }
    return { criterion: c, passed: false, detail: 'Criterion is incomplete (no skill / expr).' };
  } catch (err) {
    const execErr = err as { stderr?: string; message?: string; code?: number | string };
    const detail = redactSensitiveText((execErr.stderr?.trim() || execErr.message || `exit ${execErr.code ?? 'error'}`).slice(0, 400)).text;
    return { criterion: c, passed: false, detail };
  }
}

/** The exact task the Loop gives its delegate for the current gap. */
export function buildLoopDelegatePrompt(goal: string, gap: readonly ExitCriterion[]): string {
  return `You are UI Assist in Loop Mode.
Goal: ${goal}

Please resolve the following exit criteria gaps:
${gap.map((g) => `- Type: ${g.type}, Detail: ${JSON.stringify(g)}`).join('\n')}

Fix the issues in the workspace files directly and exit once resolved.`;
}

export interface LoopDelegateTurnResult {
  output: string;
  tokensUsed: number;
  costUSD: number;
  /** Runtime errors seen during the turn (redacted). */
  errors: string[];
}

export interface RunLoopDelegateTurnOptions {
  cwd: string;
  systemPrompt: string;
  userMessage?: string;
  isKilled?: () => boolean;
  /** Awaited before each runtime event (e.g. the Panel's pause gate). */
  beforeEvent?: () => Promise<void>;
  /** Receives the stop function so the caller can kill the delegate mid-turn. */
  registerStop?: (stop: () => Promise<void>) => void;
}

/** One delegate turn through a runtime adapter; returns the full output (bounded) and usage. */
export async function runLoopDelegateTurn(adapter: AgentRuntimeAdapter, opts: RunLoopDelegateTurnOptions): Promise<LoopDelegateTurnResult> {
  let output = '';
  let tokensUsed = 0;
  let costUSD = 0;
  const errors: string[] = [];
  const handle = await adapter.startAgent({ cwd: opts.cwd, systemPrompt: opts.systemPrompt });
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => (stopping ??= adapter.stopAgent(handle).then(() => undefined, () => undefined));
  opts.registerStop?.(stop);
  try {
    if (!opts.isKilled?.()) {
      await adapter.sendInput(handle, { type: 'user', content: opts.userMessage ?? '' });
      for await (const message of adapter.readOutput(handle)) {
        await opts.beforeEvent?.();
        if (opts.isKilled?.()) break;
        if (message.type === 'output' && message.content) {
          if (output.length < LOOP_CAPTURE_MAX_OUTPUT_CHARS) output += message.content;
        } else if (message.type === 'error' && message.content) {
          errors.push(redactSensitiveText(message.content.slice(0, 400)).text);
        } else if (message.type === 'status' && message.data && typeof message.data === 'object') {
          const usage = (message.data as { usage?: { inputTokens?: number; outputTokens?: number; input_tokens?: number; output_tokens?: number; costUSD?: number } }).usage;
          if (usage) {
            const inp = usage.inputTokens ?? usage.input_tokens ?? 0;
            const out = usage.outputTokens ?? usage.output_tokens ?? 0;
            if (Number.isFinite(inp) && inp > 0) tokensUsed += inp;
            if (Number.isFinite(out) && out > 0) tokensUsed += out;
            if (typeof usage.costUSD === 'number' && Number.isFinite(usage.costUSD) && usage.costUSD > 0) costUSD += usage.costUSD;
          }
        }
      }
    }
  } finally {
    await stop();
  }
  return { output: output.slice(0, LOOP_CAPTURE_MAX_OUTPUT_CHARS), tokensUsed, costUSD, errors };
}

/** The ForgeService capture producers this module feeds. */
export interface LoopCaptureSink {
  captureVerifiedLoopTask(input: {
    workspaceDir: string;
    sourceId: string;
    prompt: string;
    chosen: string;
    verifierId: string;
    expectedAssertions: readonly string[];
    outcomePassed: boolean;
  }): void;
  captureRetryResolved(input: {
    workspaceDir: string;
    sourceId: string;
    prompt: string;
    rejected: string;
    chosen: string;
    outcomePassed: boolean;
  }): void;
}

export interface LoopConvergedInfo {
  iteration: number;
  results: CriterionResult[];
  prompt: string;
  output: string;
  previousAttempts: LoopAttempt[];
}

/**
 * Capture handler for `LoopOrchestrator`'s `onVerifiedTask`. `workspaceDir` is the workspace the
 * loop evaluated and delegated in (fixed when the loop started).
 */
export function createLoopForgeCapture(sink: LoopCaptureSink, workspaceDir: string, loopId: string): (info: LoopConvergedInfo) => void {
  return (info) => {
    if (info.iteration < 1 || !info.output.trim() || !info.prompt.trim()) return;
    const passing = info.results.filter((r) => r.passed);
    if (passing.length === 0 || passing.length !== info.results.length) return;
    info.results.forEach((r, i) => {
      if (!r.verifierId || !r.evidence) return; // only criteria a real verifier decided
      sink.captureVerifiedLoopTask({
        workspaceDir,
        sourceId: `loop:${loopId}:iter:${info.iteration}:criterion:${i}`,
        prompt: info.prompt,
        chosen: info.output,
        verifierId: r.verifierId,
        expectedAssertions: [r.evidence],
        outcomePassed: true,
      });
    });
    // Retry pair: the most recent earlier attempt at the same task whose output failed verification.
    const failed = [...info.previousAttempts]
      .reverse()
      .find((a) => !a.passedAll && a.prompt === info.prompt && a.output.trim() && a.output.trim() !== info.output.trim());
    if (failed) {
      sink.captureRetryResolved({
        workspaceDir,
        sourceId: `loop:${loopId}:retry:${failed.iteration}->${info.iteration}`,
        prompt: info.prompt,
        rejected: failed.output,
        chosen: info.output,
        outcomePassed: true,
      });
    }
  };
}
