#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Forge background-capture producer for the git `post-merge` hook (Sprint 37.2.0 / `AO-37B`).
 *
 * When — and only when — Forge capture is enabled for this repository
 * (`.agent-os/forge/capture.json` → `"enabled": true`), each non-merge commit brought in by the
 * merge (`ORIG_HEAD..HEAD`, at most 20) is appended to `.agent-os/forge/capture-inbox.jsonl` as a
 * `verified_diff` event (prompt = commit message, chosen = the commit's diff).
 *
 * This script never decides anything: the Panel / CLI drain the inbox through
 * `ForgeBackgroundCaptureQueue.drainCaptureInbox`, which re-applies the schema, size, enabled-flag,
 * `background-capture` grant, held-out and redaction rules. The line format matches
 * `appendCaptureInboxEvent` in packages/forge/src/background-capture.ts.
 *
 * Plain Node (no tsx), deterministic, silent, and always exits 0 so it can never block a merge.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_COMMITS = 20;
const MAX_DIFF_CHARS = 48 * 1024;
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_INBOX_BYTES = 16 * 1024 * 1024;

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
}

/** Returns the directory only if it is a real directory (never a symlink escaping the repo). */
function realDir(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st && st.isDirectory() && !st.isSymbolicLink() ? path : null;
}

export function capturePostMerge(cwd = process.cwd()) {
  const result = { appended: 0, skipped: 0, reason: '' };
  let root;
  try {
    root = git(['rev-parse', '--show-toplevel'], cwd).trim();
  } catch {
    result.reason = 'not a git repository';
    return result;
  }
  const agentOsDir = realDir(join(root, '.agent-os'));
  const forgeDir = agentOsDir && realDir(join(agentOsDir, 'forge'));
  if (!forgeDir) {
    result.reason = 'capture not configured';
    return result;
  }
  let state;
  try {
    const statePath = join(forgeDir, 'capture.json');
    const st = lstatSync(statePath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > 64 * 1024) throw new Error('no state');
    state = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    result.reason = 'capture not configured';
    return result;
  }
  if (!state || state.enabled !== true) {
    result.reason = 'capture disabled';
    return result;
  }
  let shas;
  try {
    git(['rev-parse', '--verify', '--quiet', 'ORIG_HEAD'], root);
    shas = git(['rev-list', '--no-merges', `--max-count=${MAX_COMMITS}`, 'ORIG_HEAD..HEAD'], root)
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => /^[0-9a-f]{40,64}$/.test(s));
  } catch {
    result.reason = 'no merge range';
    return result;
  }
  const inbox = join(forgeDir, 'capture-inbox.jsonl');
  const inboxStat = lstatSync(inbox, { throwIfNoEntry: false });
  if (inboxStat && (!inboxStat.isFile() || inboxStat.isSymbolicLink())) {
    result.reason = 'inbox is not a regular file';
    return result;
  }
  for (const sha of shas.reverse()) {
    try {
      const prompt = git(['log', '-1', '--format=%B', sha], root).trim();
      const diff = git(['-c', 'core.quotepath=off', 'show', '--no-color', '--no-ext-diff', '--format=', sha], root);
      if (!prompt || !diff.trim() || diff.length > MAX_DIFF_CHARS) {
        result.skipped++;
        continue;
      }
      const line = JSON.stringify({
        sourceId: `git-merge:${sha}`,
        kind: 'verified_diff',
        prompt,
        chosen: diff,
        outcomePassed: true,
      });
      if (Buffer.byteLength(line, 'utf8') > MAX_EVENT_BYTES) {
        result.skipped++;
        continue;
      }
      const size = statSync(inbox, { throwIfNoEntry: false })?.size ?? 0;
      if (size + line.length > MAX_INBOX_BYTES) {
        result.reason = 'inbox full';
        break;
      }
      appendFileSync(inbox, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
      result.appended++;
    } catch {
      result.skipped++;
    }
  }
  return result;
}

const invokedDirectly = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  try {
    const r = capturePostMerge();
    if (process.argv.includes('--verbose')) console.log(JSON.stringify(r));
  } catch {
    // never block a merge
  }
  process.exit(0);
}
