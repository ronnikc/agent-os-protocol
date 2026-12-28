// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { execFileSync } from 'node:child_process';
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isUtf8 } from 'node:buffer';
import {
  PairedNodeError, assertPinnedRunnerImage, pairedNodeSha256Hex as hash, scanObjectForRemoteSecrets,
} from '@agent-os-protocol/protocol-core';
import { detectInlineSecretInBuffer, isSensitiveRelPath } from './snapshot-pool.js';

export interface ReviewedFile { relPath: string; content: string }
export interface ReviewedNodeInput {
  repoSha: string;
  runnerImage: string;
  entry: string;
  files: ReviewedFile[];
  patches: ReviewedFile[];
}

// A positive selection is mandatory. No recursive upload, Git filters, symlink traversal,
// untracked secrets, arbitrary environment, host paths or command-line options on the wire.
function deny(): never {
  throw new PairedNodeError('UNREVIEWED_OR_SECRET_DIFF_BLOCKED',
    'Unsafe, missing, oversized or unreviewed snapshot content.', 403, { outboundBytes: 0 });
}

function checkPath(name: string): void {
  if (typeof name !== 'string' || name.length > 240 || isSensitiveRelPath(name)
      || name.split('/').some(p => !/^[A-Za-z0-9_@][A-Za-z0-9_@.+-]{0,95}$/.test(p)
        || /^(?:node_modules|__proto__|prototype|constructor|\.git|wallet|credentials?|secrets?|id_rsa|id_ed25519)(?:\.|$)/i.test(p))
      || /\.(?:pem|key|p12|pfx|keystore|kdbx|jks|env)$/i.test(name) || scanObjectForRemoteSecrets(name)) deny();
}

function checkedText(data: Buffer): string {
  if (data.length > 1024 * 1024 || !isUtf8(data) || data.includes(0) || detectInlineSecretInBuffer(data)) deny();
  const text = data.toString('utf8');
  if (scanObjectForRemoteSecrets(text)
      || /\b(?:mnemonic|seed[_ -]?phrase|private[_ -]?key|api[_-]?key|password|secret|token)["']?\s*[:=]\s*["']?[^\s"',}]{6}/i.test(text)
      || /(?:^|\n)\s*(?:[a-z]{3,10} ){11,23}[a-z]{3,10}\s*(?:\n|$)/.test(text)) deny();
  return text;
}

function readSelected(root: string, name: string): Buffer {
  let path = root;
  for (const part of name.split('/')) {
    path = join(path, part);
    if (lstatSync(path).isSymbolicLink()) deny();
  }
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1 || before.size > 1024 * 1024 || realpathSync(path) !== path) deny();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== before.dev || actual.ino !== before.ino
        || actual.size !== before.size || realpathSync(path) !== path) deny();
    const data = Buffer.alloc(actual.size + 1);
    if (readSync(fd, data, 0, data.length, 0) !== actual.size) deny();
    return data.subarray(0, actual.size);
  } finally { closeSync(fd); }
}

export function prepareReviewedNodeInput(workspaceDir: string, repoSha: string, runnerImage: string,
    entry: string, selected: string[]): ReviewedNodeInput {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(repoSha) || !Array.isArray(selected)
      || selected.length < 1 || selected.length > 256) deny();
  const root = realpathSync(workspaceDir);
  const files: ReviewedFile[] = [];
  const patches: ReviewedFile[] = [];
  let size = 0;
  const git = (args: string[]) => execFileSync('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
    cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
    timeout: 2500, maxBuffer: 1024 * 1024,
  });
  try {
    if (git(['rev-parse', '--verify', 'HEAD']).toString().trim() !== repoSha) deny();
    for (const relPath of [...selected].sort()) {
      checkPath(relPath);
      const record = git(['ls-tree', '-z', repoSha, '--', relPath]).toString();
      const id = /^100(?:644|755) blob ([a-f0-9]{40,64})\t/.exec(record)?.[1];
      if (!id || record.split('\t')[1] !== relPath + '\0') deny();
      const base = checkedText(git(['cat-file', 'blob', id]));
      const content = checkedText(readSelected(root, relPath));
      files.push({ relPath, content: base });
      if (base !== content) patches.push({ relPath, content });
      size += Buffer.byteLength(base) + (base !== content ? Buffer.byteLength(content) : 0);
      if (size > 8 * 1024 * 1024) deny();
    }
  } catch { deny(); }
  const result = { repoSha, runnerImage, entry, files, patches };
  describeNodeInput(result);
  return result;
}

// Recompute on both sides. A digest covers the ordered path/byte pairs, image, verifier
// entry and revision, including the case where the dirty overlay is empty.
export function describeNodeInput(input: ReviewedNodeInput) {
  const { repoSha, runnerImage, entry, files, patches } = input;
  if (Object.keys(input).length !== 5 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(repoSha)
      || assertPinnedRunnerImage(runnerImage) !== runnerImage || !/\.[cm]?js$/.test(entry)
      || !Array.isArray(files) || files.length < 1 || files.length > 256 || !Array.isArray(patches)
      || patches.length > files.length) deny();
  const names = new Set<string>();
  for (const group of [files, patches]) {
    let previous = '';
    for (const file of group) {
      const { relPath, content } = file;
      checkPath(relPath);
      if (Object.keys(file).length !== 2 || relPath <= previous || typeof content !== 'string'
          || (group === patches && !names.has(relPath)) || checkedText(Buffer.from(content)) !== content) deny();
      names.add(relPath);
      previous = relPath;
    }
  }
  if (!names.has(entry)) deny();
  const snapshot = JSON.stringify([repoSha, runnerImage, files]);
  const snapshotBytes = Buffer.byteLength(snapshot);
  const sourceFingerprint = hash(snapshot);
  const diffText = JSON.stringify([sourceFingerprint, entry, patches]);
  if (snapshotBytes > 8 * 1024 * 1024 || Buffer.byteLength(diffText) > 4 * 1024 * 1024) deny();
  return { sourceFingerprint, snapshotId: sourceFingerprint, snapshotBytes, repoSha, runnerImage,
    verifierId: entry, diffText, diffPaths: patches.map(f => f.relPath), reviewedDiffDigest: hash(diffText) };
}
