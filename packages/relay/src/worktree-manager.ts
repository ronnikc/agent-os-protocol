// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Git Worktree Manager — isolates parallel local agent task runs into dedicated per-task Git
 * worktrees under `<repoRoot>/.agent-os/worktrees/<taskId>` on branch `agent/<role>/<taskId>`.
 *
 * Uses `execFile('git', ...)` exclusively (zero shell interpolation), validates task/role IDs
 * strictly, enforces path containment under `.agent-os/worktrees/`, and redacts leaked secrets
 * from diff previews before returning them to the Panel.
 *
 * It never deletes a directory recursively on its own: a worktree is removed only through
 * `git worktree remove` when git has it registered for THIS repository (and, unless the caller
 * explicitly discards changes, only when it is clean). A task path that holds anything else is
 * reported as occupied and left untouched.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync } from 'node:fs';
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

/** Codes of the typed refusals this module throws (the caller maps them to HTTP errors). */
export const WORKTREE_ERROR_CODES = {
  /** The task path exists, is not empty, and is not a registered worktree of this repository. */
  PATH_OCCUPIED: 'WORKTREE_PATH_OCCUPIED',
  /** Removal refused: the worktree has uncommitted or untracked changes. */
  DIRTY: 'WORKTREE_DIRTY',
} as const;

export class WorktreeSafetyError extends Error {
  constructor(
    public readonly code: (typeof WORKTREE_ERROR_CODES)[keyof typeof WORKTREE_ERROR_CODES],
    message: string,
    public readonly worktreePath: string,
  ) {
    super(message);
    this.name = 'WorktreeSafetyError';
  }
}

/**
 * What is on disk at a task's worktree path:
 * - `absent`: nothing there (git may still list a stale registration; `git worktree prune` drops it);
 * - `empty`: an empty directory (safe to create the worktree into);
 * - `valid`: a worktree git has registered for THIS repository, rooted exactly at the path;
 * - `occupied`: anything else (a folder whose `.git` link is gone or damaged, another repository,
 *   stray files). Such a path is never written to or deleted.
 */
export type TaskWorktreePathState =
  | { state: 'absent'; worktreePath: string }
  | { state: 'empty'; worktreePath: string }
  | { state: 'valid'; worktreePath: string; branch: string | null }
  | { state: 'occupied'; worktreePath: string; reason: string };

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

/** Comparable form of a filesystem path (real path when it exists; case-folded on Windows/macOS). */
function samePathKey(p: string): string {
  let out = resolve(p);
  try {
    out = realpathSync.native(out);
  } catch {
    // keep the resolved form for paths that do not exist
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? out.toLowerCase() : out;
}

/** Worktrees git has registered for `repoRoot` (path -> branch ref, or null when detached). */
async function registeredWorktrees(repoRoot: string): Promise<Map<string, string | null>> {
  const out = (await gitOptional(repoRoot, ['worktree', 'list', '--porcelain'])) ?? '';
  const map = new Map<string, string | null>();
  let current: string | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = samePathKey(line.slice('worktree '.length));
      map.set(current, null);
    } else if (current && line.startsWith('branch ')) {
      map.set(current, line.slice('branch '.length).replace(/^refs\/heads\//, ''));
    } else if (!line.trim()) {
      current = null;
    }
  }
  return map;
}

/** Classify a task's worktree path without changing anything on disk. */
export async function inspectTaskWorktree(repoRoot: string, taskId: string): Promise<TaskWorktreePathState> {
  const absRoot = resolve(repoRoot);
  const wtPath = resolveTaskWorktreePath(absRoot, taskId);
  if (!existsSync(wtPath)) return { state: 'absent', worktreePath: wtPath };
  let isDir = false;
  try {
    isDir = statSync(wtPath).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return { state: 'occupied', worktreePath: wtPath, reason: 'the path is a file, not a directory' };
  if (readdirSync(wtPath).length === 0) return { state: 'empty', worktreePath: wtPath };
  if (!existsSync(join(wtPath, '.git'))) {
    return { state: 'occupied', worktreePath: wtPath, reason: 'the folder has files but no .git link, so it is not a Git worktree any more' };
  }
  const key = samePathKey(wtPath);
  const registered = await registeredWorktrees(absRoot);
  if (!registered.has(key)) {
    return { state: 'occupied', worktreePath: wtPath, reason: 'the folder is not a worktree registered for this repository' };
  }
  const top = (await gitOptional(wtPath, ['rev-parse', '--show-toplevel']))?.trim();
  if (!top || samePathKey(top) !== key) {
    return { state: 'occupied', worktreePath: wtPath, reason: 'the .git link in the folder is damaged or points elsewhere' };
  }
  // A nested `git init` (or a link to another repository) keeps git's registration alive but is not ours.
  const commonDir = async (cwd: string) => {
    const raw = (await gitOptional(cwd, ['rev-parse', '--git-common-dir']))?.trim();
    return raw ? samePathKey(resolve(cwd, raw)) : null;
  };
  const [wtCommon, repoCommon] = [await commonDir(wtPath), await commonDir(absRoot)];
  if (!wtCommon || wtCommon !== repoCommon) {
    return { state: 'occupied', worktreePath: wtPath, reason: 'the folder belongs to a different Git repository' };
  }
  return { state: 'valid', worktreePath: wtPath, branch: registered.get(key) ?? null };
}

function occupiedError(st: { worktreePath: string; reason: string }): WorktreeSafetyError {
  return new WorktreeSafetyError(
    WORKTREE_ERROR_CODES.PATH_OCCUPIED,
    `${st.worktreePath} already exists and ${st.reason}. Nothing in it was changed. `
      + 'Move any files you want to keep out of that folder, delete the folder, then try again.',
    st.worktreePath,
  );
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

  // Drop registrations whose folder is gone (e.g. the user deleted it by hand), so `worktree add`
  // can reuse the path and the branch on the first try.
  await gitOptional(absRoot, ['worktree', 'prune']);
  const st = await inspectTaskWorktree(absRoot, taskId);
  if (st.state === 'valid') {
    const existingBranch = (await gitOptional(wtPath, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || st.branch || branch;
    return { taskId, role: cleanRole, branch: existingBranch, worktreePath: wtPath, baseRef, created: false };
  }
  if (st.state === 'occupied') throw occupiedError(st);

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
    // Everything was committed above, so the worktree is clean; a refusal leaves it in place.
    cleanedUp = await removeTaskWorktree(absRoot, taskId, { deleteBranch: true }).then(() => true, () => false);
  }
  return { ok: true, branch: status.branch, mergedCommit, cleanedUp };
}

/**
 * Remove a task's worktree and optionally delete its `agent/*` branch.
 *
 * Only a worktree git has registered for this repository is removed, and only through
 * `git worktree remove` (which refuses a worktree with uncommitted or untracked changes unless
 * `discardUncommitted` is set by an explicit, user-confirmed discard). A path holding anything else
 * throws `WORKTREE_PATH_OCCUPIED` and is left untouched; an empty leftover folder is removed with a
 * non-recursive rmdir. Nothing here deletes a directory tree by itself.
 */
export async function removeTaskWorktree(
  repoRoot: string,
  taskId: string,
  opts: { deleteBranch?: boolean; discardUncommitted?: boolean } = {},
): Promise<{ ok: boolean; removedBranch?: string }> {
  const absRoot = resolve(repoRoot);
  const wtPath = resolveTaskWorktreePath(absRoot, taskId);
  await gitOptional(absRoot, ['worktree', 'prune']);
  const st = await inspectTaskWorktree(absRoot, taskId);
  let branch: string | undefined;
  if (st.state === 'occupied') throw occupiedError(st);
  if (st.state === 'empty') {
    rmdirSync(wtPath);
  } else if (st.state === 'valid') {
    branch = st.branch ?? undefined;
    try {
      await git(absRoot, ['worktree', 'remove', ...(opts.discardUncommitted ? ['--force'] : []), wtPath]);
    } catch (err) {
      throw new WorktreeSafetyError(
        WORKTREE_ERROR_CODES.DIRTY,
        `The worktree ${wtPath} has uncommitted or untracked changes, so it was kept. Commit or move them first. `
          + `(${err instanceof Error ? err.message.split('\n')[0].slice(0, 200) : String(err)})`,
        wtPath,
      );
    }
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
