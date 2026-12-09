// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Git Worktree Manager — isolates parallel local agent task runs into dedicated per-task Git
 * worktrees under `<repoRoot>/.agent-os/worktrees/<taskId>` on branch `agent/<role>/<taskId>`.
 *
 * Uses `execFile('git', ...)` exclusively (zero shell interpolation), validates task/role IDs
 * strictly, enforces path containment under `.agent-os/worktrees/`, and redacts leaked secrets
 * from diff previews before returning them to the Panel.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';

const execFileAsync = promisify(execFile);

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_ROLE_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export interface TaskWorktreeInfo {
  taskId: string;
  role: string;
  branch: string;
  worktreePath: string;
  baseRef: string;
  created: boolean;
}

export interface TaskWorktreeStatus {
  exists: boolean;
  taskId: string;
  branch?: string;
  worktreePath: string;
  dirtyFiles: string[];
  aheadCommits: number;
  diffStat: string;
}

export interface TaskWorktreeDiff extends TaskWorktreeStatus {
  diff: string;
  truncated: boolean;
  redacted: boolean;
}

export interface MergeWorktreeResult {
  ok: boolean;
  branch?: string;
  mergedCommit?: string;
  cleanedUp?: boolean;
  error?: string;
}

export function worktreesRoot(repoRoot: string): string {
  return join(resolve(repoRoot), '.agent-os', 'worktrees');
}

export function resolveTaskWorktreePath(repoRoot: string, taskId: string): string {
  if (!SAFE_ID_RE.test(taskId) || taskId.includes('..')) {
    throw new Error(`Invalid taskId for worktree: ${taskId}`);
  }
  const root = worktreesRoot(repoRoot);
  const target = resolve(root, taskId);
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('Worktree path escapes .agent-os/worktrees');
  }
  return target;
}

function sanitizeRole(role?: string): string {
  const clean = String(role || 'agent').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return SAFE_ROLE_RE.test(clean) ? clean : 'agent';
}

async function git(cwd: string, args: string[], maxBuffer = 2 * 1024 * 1024): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer, windowsHide: true });
  return stdout;
}

async function gitOptional(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args);
  } catch {
    return null;
  }
}

/** Create or reuse an isolated Git worktree for `taskId` on branch `agent/<role>/<taskId>`. */
export async function createTaskWorktree(
  repoRoot: string,
  taskId: string,
  role = 'agent',
  baseRef = 'HEAD',
): Promise<TaskWorktreeInfo> {
  const absRoot = resolve(repoRoot);
  const wtPath = resolveTaskWorktreePath(absRoot, taskId);
  const cleanRole = sanitizeRole(role);
  const branch = `agent/${cleanRole}/${taskId}`;

  if (existsSync(join(wtPath, '.git'))) {
    const existingBranch = (await gitOptional(wtPath, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || branch;
    return { taskId, role: cleanRole, branch: existingBranch, worktreePath: wtPath, baseRef, created: false };
  }

  mkdirSync(worktreesRoot(absRoot), { recursive: true });
  // If branch already exists (e.g. previous worktree pruned), attach it; otherwise create new branch from baseRef.
  const branchExists = (await gitOptional(absRoot, ['rev-parse', '--verify', `refs/heads/${branch}`])) !== null;
  if (branchExists) {
    await git(absRoot, ['worktree', 'add', wtPath, branch]);
  } else {
    await git(absRoot, ['worktree', 'add', '-b', branch, wtPath, baseRef]);
  }
  return { taskId, role: cleanRole, branch, worktreePath: wtPath, baseRef, created: true };
}

/** Inspect dirty files, ahead commit count, and diff stat for a task's worktree. */
export async function getTaskWorktreeStatus(repoRoot: string, taskId: string): Promise<TaskWorktreeStatus> {
  const absRoot = resolve(repoRoot);
  const wtPath = resolveTaskWorktreePath(absRoot, taskId);
  if (!existsSync(join(wtPath, '.git'))) {
    return { exists: false, taskId, worktreePath: wtPath, dirtyFiles: [], aheadCommits: 0, diffStat: '' };
  }
  const branch = (await gitOptional(wtPath, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || undefined;
  const statusOut = (await gitOptional(wtPath, ['status', '--porcelain'])) ?? '';
  const dirtyFiles = statusOut.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const mainHead = (await gitOptional(absRoot, ['rev-parse', 'HEAD']))?.trim();
  let aheadCommits = 0;
  let diffStat = '';
  if (mainHead) {
    const countRaw = (await gitOptional(wtPath, ['rev-list', '--count', `${mainHead}..HEAD`]))?.trim();
    aheadCommits = Number(countRaw) || 0;
    diffStat = ((await gitOptional(wtPath, ['diff', '--stat', mainHead])) ?? '').trim();
  }
  return { exists: true, taskId, branch, worktreePath: wtPath, dirtyFiles, aheadCommits, diffStat };
}

/** Compute bounded, secret-redacted unified diff for a task's worktree relative to the main HEAD. */
export async function getTaskWorktreeDiff(repoRoot: string, taskId: string, maxChars = 120_000): Promise<TaskWorktreeDiff> {
  const absRoot = resolve(repoRoot);
  const status = await getTaskWorktreeStatus(absRoot, taskId);
  if (!status.exists) {
    return { ...status, diff: '', truncated: false, redacted: false };
  }
  const mainHead = (await gitOptional(absRoot, ['rev-parse', 'HEAD']))?.trim() || 'HEAD';
  let rawDiff = (await gitOptional(status.worktreePath, ['diff', mainHead])) ?? '';
  // Include untracked filenames in summary if any exist
  const untracked = (await gitOptional(status.worktreePath, ['ls-files', '--others', '--exclude-standard']))?.trim();
  if (untracked) {
    rawDiff += `${rawDiff ? '\n\n' : ''}# Untracked files:\n${untracked.split(/\r?\n/).map(f => `+ ${f}`).join('\n')}\n`;
  }
  const truncated = rawDiff.length > maxChars;
  const clipped = truncated ? `${rawDiff.slice(0, maxChars)}\n... [diff truncated]` : rawDiff;
  const { text, redacted } = redactSensitiveText(clipped);
  return { ...status, diff: text, truncated, redacted };
}

/** Merge a task worktree's changes into the current branch of `repoRoot`, optionally cleaning up. */
export async function mergeTaskWorktree(
  repoRoot: string,
  taskId: string,
  opts: { squash?: boolean; commitMessage?: string; cleanup?: boolean } = {},
): Promise<MergeWorktreeResult> {
  const absRoot = resolve(repoRoot);
  const status = await getTaskWorktreeStatus(absRoot, taskId);
  if (!status.exists || !status.branch) {
    return { ok: false, error: `No active worktree found for task ${taskId}` };
  }

  // Commit any uncommitted work inside the worktree first so nothing is lost on merge.
  if (status.dirtyFiles.length > 0) {
    await git(status.worktreePath, ['add', '-A']);
    await git(status.worktreePath, ['commit', '-m', opts.commitMessage || `agent-os: worktree changes for ${taskId}`]);
  }

  // Ensure main working tree has no tracked modified/staged changes before merging
  // (ignoring untracked dirs such as `.agent-os/worktrees/` itself).
  const mainDirty = ((await gitOptional(absRoot, ['status', '--porcelain', '--untracked-files=no'])) ?? '').trim();
  if (mainDirty) {
    return { ok: false, branch: status.branch, error: 'Main working tree has uncommitted changes. Commit or stash before merging a worktree.' };
  }

  try {
    if (opts.squash) {
      await git(absRoot, ['merge', '--squash', status.branch]);
      await git(absRoot, ['commit', '-m', opts.commitMessage || `merge(${taskId}): squash worktree ${status.branch}`]);
    } else {
      await git(absRoot, ['merge', '--no-ff', status.branch, '-m', opts.commitMessage || `merge(${taskId}): ${status.branch}`]);
    }
  } catch (err) {
    await gitOptional(absRoot, ['merge', '--abort']);
    await gitOptional(absRoot, ['reset', '--merge']);
    return {
      ok: false,
      branch: status.branch,
      error: `Merge conflict merging ${status.branch}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const mergedCommit = (await gitOptional(absRoot, ['rev-parse', 'HEAD']))?.trim();
  let cleanedUp = false;
  if (opts.cleanup !== false) {
    await removeTaskWorktree(absRoot, taskId, { deleteBranch: true });
    cleanedUp = true;
  }
  return { ok: true, branch: status.branch, mergedCommit, cleanedUp };
}

/** Remove a task's worktree directory and optionally delete its branch. */
export async function removeTaskWorktree(
  repoRoot: string,
  taskId: string,
  opts: { deleteBranch?: boolean } = {},
): Promise<{ ok: boolean; removedBranch?: string }> {
  const absRoot = resolve(repoRoot);
  const wtPath = resolveTaskWorktreePath(absRoot, taskId);
  const branch = existsSync(join(wtPath, '.git'))
    ? ((await gitOptional(wtPath, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || undefined)
    : undefined;
  if (existsSync(wtPath)) {
    await gitOptional(absRoot, ['worktree', 'remove', '--force', wtPath]);
    if (existsSync(wtPath)) rmSync(wtPath, { recursive: true, force: true });
  }
  await gitOptional(absRoot, ['worktree', 'prune']);
  if (opts.deleteBranch && branch && branch.startsWith('agent/')) {
    await gitOptional(absRoot, ['branch', '-D', branch]);
  }
  return { ok: true, removedBranch: branch };
}

/** List all active managed task worktrees under `.agent-os/worktrees/`. */
export async function listTaskWorktrees(repoRoot: string): Promise<TaskWorktreeStatus[]> {
  const absRoot = resolve(repoRoot);
  const root = worktreesRoot(absRoot);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && SAFE_ID_RE.test(e.name));
  const out: TaskWorktreeStatus[] = [];
  for (const e of entries) {
    const st = await getTaskWorktreeStatus(absRoot, e.name);
    if (st.exists) out.push(st);
  }
  return out;
}
