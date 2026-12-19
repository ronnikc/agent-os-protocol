// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Panel-side producers for Forge background capture (Sprint 37.2.0 / `AO-37B`).
 *
 * Turns verified outcomes the Panel already sees into `ForgeCaptureEvent`s:
 * - a sandbox change applied under a verified DecisionReceipt and never undone → `verified_diff`
 *   (emitted when the sandbox is finalized, so an undo can still cancel it);
 * - a sandbox change that was undone, then a later verified apply for the same task →
 *   `sandbox_undo_fixed` (DPO: the undone diff is `rejected`, the verified fix is `chosen`);
 * - a Workbench PR published from a receipt-approved exact tree → `verified_diff`;
 * - an approved skill-patch proposal → `skill_approved`; a memory entry added in the Panel →
 *   `memory_update`.
 *
 * Every hook is synchronous, bounded and never throws. `ForgeService.capture` does nothing unless
 * capture is enabled for the workspace (default OFF) with an active `background-capture` grant;
 * redaction, held-out exclusion and permission checks run at flush.
 */

import { execFile } from 'node:child_process';
import type { ForgeCaptureEvent } from '@agent-os/forge';

/** Max diff text per event (the capture queue's per-event cap is 64 KB). */
export const FORGE_CAPTURE_MAX_DIFF_CHARS = 48 * 1024;
const MAX_PENDING = 256;

export interface SandboxChangeLike {
  relPath: string;
  kind: string;
  binary: boolean;
  diff?: string;
  redacted?: boolean;
}

/** Unified diff text for the applied, text, non-redacted changes; `null` when nothing is usable. */
export function sandboxChangesToDiff(changes: readonly SandboxChangeLike[], appliedPaths?: readonly string[]): string | null {
  const allow = appliedPaths ? new Set(appliedPaths.map((p) => p.replace(/\\/g, '/'))) : null;
  const parts: string[] = [];
  let total = 0;
  for (const c of changes) {
    if (allow && !allow.has(c.relPath.replace(/\\/g, '/'))) continue;
    if (c.binary || c.redacted || typeof c.diff !== 'string' || !c.diff.trim()) continue;
    const block = `--- a/${c.relPath}\n+++ b/${c.relPath}\n${c.diff.endsWith('\n') ? c.diff : `${c.diff}\n`}`;
    if (total + block.length > FORGE_CAPTURE_MAX_DIFF_CHARS) return null;
    parts.push(block);
    total += block.length;
  }
  return parts.length ? parts.join('') : null;
}

interface PendingApply {
  taskId: string;
  workspaceDir: string;
  prompt: string;
  diff: string;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_PENDING) {
    const oldest = map.keys().next().value as K;
    map.delete(oldest);
  }
}

export class ForgeCaptureHooks {
  /** undoId → applied change not yet finalized. */
  private readonly applied = new Map<string, PendingApply>();
  /** taskId → most recent undone change, waiting for a verified fix. */
  private readonly undone = new Map<string, PendingApply>();

  constructor(private readonly sink: (event: ForgeCaptureEvent) => void) {}

  private emit(event: ForgeCaptureEvent): void {
    try {
      this.sink(event);
    } catch {
      // capture never breaks the request that produced it
    }
  }

  /** A sandbox change was applied after the signed-execution gate passed. */
  sandboxApplied(input: { taskId: string; undoId: string; workspaceDir: string; prompt: string; diff: string | null }): void {
    if (!input.diff) return;
    const failed = this.undone.get(input.taskId);
    if (failed && failed.workspaceDir === input.workspaceDir) {
      this.undone.delete(input.taskId);
      this.emit({
        sourceId: `sandbox:${input.taskId}:${input.undoId}`,
        kind: 'sandbox_undo_fixed',
        workspaceDir: input.workspaceDir,
        prompt: input.prompt,
        chosen: input.diff,
        rejected: failed.diff,
        outcomePassed: true,
      });
      return;
    }
    remember(this.applied, input.undoId, {
      taskId: input.taskId,
      workspaceDir: input.workspaceDir,
      prompt: input.prompt,
      diff: input.diff,
    });
  }

  /** The human undid an applied change: it becomes the rejected side of a future fix. */
  sandboxUndone(undoId: string): void {
    const a = this.applied.get(undoId);
    if (!a) return;
    this.applied.delete(undoId);
    remember(this.undone, a.taskId, a);
  }

  /** The sandbox was discarded: applied changes that survived (never undone) are verified diffs. */
  sandboxFinalized(taskId: string): void {
    for (const [undoId, a] of [...this.applied]) {
      if (a.taskId !== taskId) continue;
      this.applied.delete(undoId);
      this.emit({
        sourceId: `sandbox:${taskId}:${undoId}`,
        kind: 'verified_diff',
        workspaceDir: a.workspaceDir,
        prompt: a.prompt,
        chosen: a.diff,
        outcomePassed: true,
      });
    }
    this.undone.delete(taskId);
  }

  /** A skill-patch proposal was approved by the operator. */
  skillApproved(input: { workspaceDir: string; proposalId: string; skillSlug: string; rationale: string; ruleMarkdown: string }): void {
    if (!input.ruleMarkdown.trim()) return;
    this.emit({
      sourceId: `skill-proposal:${input.proposalId}`,
      kind: 'skill_approved',
      workspaceDir: input.workspaceDir,
      prompt: `Skill ${input.skillSlug}: ${input.rationale}`.slice(0, 4000),
      chosen: input.ruleMarkdown,
      outcomePassed: true,
    });
  }

  /** A memory entry was added by the operator in the Panel. */
  memoryAdded(input: { workspaceDir: string; entryId: string; title: string; content: string }): void {
    this.emit({
      sourceId: `memory:${input.entryId}`,
      kind: 'memory_update',
      workspaceDir: input.workspaceDir,
      prompt: input.title,
      chosen: input.content,
      outcomePassed: true,
    });
  }

  /**
   * A Workbench PR was published from a receipt-approved exact tree. Reads the commit's diff with
   * `git show` (execFile, 10 s timeout, bounded output) off the request path.
   */
  prPublished(input: { workspaceDir: string; repoDir: string; commitSha: string; operationId: string; commitMessage: string; isEnabled: () => boolean }): void {
    if (!/^[0-9a-f]{40,64}$/i.test(input.commitSha)) return;
    try {
      if (!input.isEnabled()) return;
    } catch {
      return;
    }
    execFile(
      'git',
      ['-c', 'core.quotepath=off', 'show', '--no-color', '--no-ext-diff', '--format=', input.commitSha],
      { cwd: input.repoDir, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err || typeof stdout !== 'string' || !stdout.trim() || stdout.length > FORGE_CAPTURE_MAX_DIFF_CHARS) return;
        this.emit({
          sourceId: `workbench-pr:${input.operationId}`,
          kind: 'verified_diff',
          workspaceDir: input.workspaceDir,
          prompt: input.commitMessage,
          chosen: stdout,
          outcomePassed: true,
        });
      },
    );
  }

  /** Test / diagnostics view of pending state. */
  pendingCounts(): { applied: number; undone: number } {
    return { applied: this.applied.size, undone: this.undone.size };
  }
}
