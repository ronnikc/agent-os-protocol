// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Git history ingestion for the Forge dataset compiler
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Runs `git` via `execFileSync` with an argument array (no shell), `--no-pager`,
 * `-c core.quotepath=false`, external diff / textconv disabled, a timeout and a
 * `maxBuffer`. Collects commit messages and per-file diffs limited to the workspace
 * (`--relative`), filtered through the forgeignore matcher + credential denylist.
 * Redaction is applied by the compiler. Author names / emails are never read.
 */

import { execFileSync } from 'node:child_process';
import type { ForgeIgnoreMatcher } from './forgeignore.js';

export interface GitHistoryOptions {
  maxCommits: number;
  maxFilesPerCommit?: number;
  maxDiffBytesPerFile?: number;
  timeoutMs?: number;
}

export interface GitHistoryFileDiff {
  path: string;
  diff: string;
}

export interface GitHistoryCommit {
  sha: string;
  subject: string;
  body: string;
  files: GitHistoryFileDiff[];
}

export interface GitHistoryResult {
  commits: GitHistoryCommit[];
  skipped: Array<{ sourceId: string; reason: string }>;
  error?: string;
}

const SAFE_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'LANG', 'LC_ALL'];

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of SAFE_ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_PAGER = 'cat';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  return env;
}

function runGit(cwd: string, args: string[], timeoutMs: number, maxBuffer: number): string {
  return execFileSync(
    'git',
    ['--no-pager', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args],
    {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer,
      env: gitEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
}

/** Collects up to `maxCommits` non-merge commits (newest first) with per-file diffs. */
export function collectGitHistory(
  workspaceDir: string,
  matcher: ForgeIgnoreMatcher,
  opts: GitHistoryOptions,
): GitHistoryResult {
  const maxCommits = Math.max(0, Math.min(500, Math.floor(Number(opts.maxCommits) || 0)));
  const maxFiles = Math.max(1, Math.min(100, opts.maxFilesPerCommit ?? 20));
  const maxDiffBytes = Math.max(256, Math.min(1024 * 1024, opts.maxDiffBytesPerFile ?? 32 * 1024));
  const timeoutMs = Math.max(1000, Math.min(120_000, opts.timeoutMs ?? 15_000));
  const result: GitHistoryResult = { commits: [], skipped: [] };
  if (maxCommits === 0) return result;

  try {
    const inside = runGit(workspaceDir, ['rev-parse', '--is-inside-work-tree'], timeoutMs, 64 * 1024).trim();
    if (inside !== 'true') return { ...result, error: 'not_a_git_work_tree' };
  } catch {
    return { ...result, error: 'not_a_git_work_tree' };
  }

  let log: string;
  try {
    log = runGit(
      workspaceDir,
      ['log', '--no-color', '--no-merges', `-n${maxCommits}`, '--format=%H%x1f%s%x1f%b%x1e', '--', '.'],
      timeoutMs,
      16 * 1024 * 1024,
    );
  } catch {
    return { ...result, error: 'git_log_failed' };
  }

  for (const record of log.split('\x1e')) {
    const trimmed = record.replace(/^\s+/, '');
    if (!trimmed) continue;
    const [sha, subject = '', body = ''] = trimmed.split('\x1f');
    if (!sha || !/^[0-9a-f]{40,64}$/.test(sha)) continue;
    let names: string[];
    try {
      names = runGit(
        workspaceDir,
        ['show', '--no-color', '--format=', '--name-only', '--relative', '-z', '--no-renames', sha, '--', '.'],
        timeoutMs,
        4 * 1024 * 1024,
      )
        .split('\0')
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      result.skipped.push({ sourceId: `git:${sha.slice(0, 12)}`, reason: 'git_show_failed' });
      continue;
    }
    const files: GitHistoryFileDiff[] = [];
    for (const path of names) {
      if (files.length >= maxFiles) break;
      if (path.includes('\n') || path.startsWith('/') || path.split('/').includes('..')) continue;
      if (matcher.isIgnored(path, false)) continue;
      let diff: string;
      try {
        diff = runGit(
          workspaceDir,
          ['show', '--no-color', '--no-ext-diff', '--no-textconv', '--format=', '--relative', '--no-renames', sha, '--', path],
          timeoutMs,
          Math.max(maxDiffBytes * 4, 1024 * 1024),
        );
      } catch {
        result.skipped.push({ sourceId: path, reason: 'git_diff_too_large_or_failed' });
        continue;
      }
      if (/^Binary files /m.test(diff) || diff.includes('\0')) {
        result.skipped.push({ sourceId: path, reason: 'binary' });
        continue;
      }
      if (Buffer.byteLength(diff, 'utf8') > maxDiffBytes) {
        result.skipped.push({ sourceId: path, reason: 'too_large' });
        continue;
      }
      if (diff.trim()) files.push({ path, diff: diff.trimEnd() });
    }
    if (files.length) result.commits.push({ sha, subject: subject.trim(), body: body.trim(), files });
  }
  return result;
}
