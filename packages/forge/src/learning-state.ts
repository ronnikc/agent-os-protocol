// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { ForgeError } from './forge-errors.js';
import { atomicWriteFile, isCaseInsensitivePlatform, realpathOfNearestExisting, sha256Hex } from './forge-paths.js';

export const PARTITION_STATE_OUTSIDE_WORKSPACE_CODE = 'PARTITION_STATE_OUTSIDE_WORKSPACE' as const;

export function assertPhase52StatePathOutsideWorkspace(file: string, workspaceDir: string): void {
  const normalize = (path: string) => isCaseInsensitivePlatform() ? path.toLowerCase() : path;
  const base = normalize(realpathOfNearestExisting(workspaceDir));
  const path = normalize(realpathOfNearestExisting(file));
  const rel = relative(base, path);
  if (!isAbsolute(file) || !(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))) {
    throw new ForgeError(PARTITION_STATE_OUTSIDE_WORKSPACE_CODE, 'Private learning state must be outside the workspace.', 400);
  }
  const parent = dirname(file);
  const invalid = () => { throw new ForgeError('FORGE_STATE_INVALID', 'Private learning state path is unsafe.', 409); };
  const check = (name: string, directory: boolean) => {
    const st = lstatSync(name, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink() || (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) invalid();
    if (process.platform !== 'win32' && ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.())) invalid();
  };
  check(parent, true);
  check(file, false);
  // Reject aliases into another workspace or lobby through a linked state root.
  if (existsSync(dirname(parent)) && lstatSync(dirname(parent)).isSymbolicLink()) invalid();
}

export class LearningStateFile {
  private readonly file: string | null;
  private readonly workspace: string;
  private digest: string | null = null;
  private readonly parent: string | null;

  constructor(path?: string | null, workspaceDir = process.cwd()) {
    this.file = path || null;
    this.workspace = realpathOfNearestExisting(workspaceDir);
    this.parent = null;
    if (this.file) {
      assertPhase52StatePathOutsideWorkspace(this.file, this.workspace);
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      this.parent = realpathSync(dirname(this.file));
      this.digest = this.currentDigest();
    }
  }

  private currentDigest(): string | null {
    if (!this.file) return null;
    assertPhase52StatePathOutsideWorkspace(this.file, this.workspace);
    if (realpathSync(dirname(this.file)) !== this.parent) {
      throw new ForgeError('FORGE_STATE_CONFLICT', 'Private state directory changed.', 409);
    }
    return existsSync(this.file) ? sha256Hex(readFileSync(this.file, 'utf8')) : null;
  }

  // One writer per state root. Detect stale stores instead of overwriting
  // withdrawals, reviews or activations made by a newer store.
  assertCurrent(): void {
    if (this.digest !== this.currentDigest()) {
      throw new ForgeError('FORGE_STATE_CONFLICT', 'Learning state changed on disk. Reload before continuing.', 409);
    }
  }

  write(snapshot: unknown): void {
    if (!this.file) return;
    this.assertCurrent();
    const text = JSON.stringify(snapshot) + '\n';
    atomicWriteFile(this.file, text, 0o600);
    this.digest = sha256Hex(text);
  }
}
