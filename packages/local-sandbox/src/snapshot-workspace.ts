// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Non-Git (and universal) Workspace Snapshot Sandbox with Visual Diff, Atomic Apply,
 * 1-Click Undo Backup, and Path-Traversal Protection.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { computeSimpleDiff, redactSensitiveText } from '@agent-os-protocol/protocol-core';

export const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  '.agent-os',
  '.next',
  '__pycache__',
]);

export const DEFAULT_MAX_SNAPSHOT_BYTES = 100 * 1024 * 1024; // 100 MB

export interface FileEntryHash {
  relPath: string;
  sha256: string;
  size: number;
  binary: boolean;
}

export interface SandboxFileChange {
  relPath: string;
  kind: 'added' | 'modified' | 'deleted';
  binary: boolean;
  oldSize: number;
  newSize: number;
  diff?: string;
  redacted?: boolean;
}

export interface SandboxDiffSummary {
  taskId: string;
  hostWorkspaceDir: string;
  sandboxWorkDir: string;
  changes: SandboxFileChange[];
  addedCount: number;
  modifiedCount: number;
  deletedCount: number;
}

export interface ApplyResult {
  ok: boolean;
  undoId: string;
  appliedPaths: string[];
  skippedPaths: string[];
}

interface SnapshotMetadata {
  taskId: string;
  hostWorkspaceDir: string;
  sandboxWorkDir: string;
  createdAt: string;
  baseline: Record<string, FileEntryHash>;
}

interface UndoManifest {
  undoId: string;
  taskId: string;
  hostWorkspaceDir: string;
  createdAt: string;
  addedFiles: string[];
  restoredFiles: string[];
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

function toPosixRel(root: string, fullPath: string): string {
  return relative(root, fullPath).split(sep).join('/');
}

/** Ensure `candidate` resolves strictly inside `rootDir` (blocks absolute paths, NUL bytes, `..`, and escapes). */
export function assertInsideRoot(rootDir: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/');
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.includes('\0')
  ) {
    throw new Error(`Absolute or invalid path rejected: ${relPath}`);
  }
  if (normalized.split('/').includes('..')) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, normalized);
  const rel = relative(absRoot, absTarget);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) {
    throw new Error(`Resolved path escapes root: ${relPath}`);
  }
  return absTarget;
}

function scanDirectory(
  rootDir: string,
  opts: { maxBytes: number; ignoredDirs: Set<string> },
): { files: Map<string, FileEntryHash>; totalBytes: number } {
  const files = new Map<string, FileEntryHash>();
  let totalBytes = 0;
  const absRoot = resolve(rootDir);

  function walk(current: string): void {
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && opts.ignoredDirs.has(entry.name)) continue;
      const full = join(current, entry.name);
      const lstat = lstatSync(full);
      // Never follow symlinks out of the workspace during snapshotting
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        walk(full);
      } else if (lstat.isFile()) {
        totalBytes += lstat.size;
        if (totalBytes > opts.maxBytes) {
          throw new Error(`Workspace exceeds sandbox snapshot size limit (${opts.maxBytes} bytes).`);
        }
        const buf = readFileSync(full);
        const relPath = toPosixRel(absRoot, full);
        files.set(relPath, {
          relPath,
          sha256: sha256Buffer(buf),
          size: buf.length,
          binary: isBinaryBuffer(buf),
        });
      }
    }
  }

  if (existsSync(absRoot)) walk(absRoot);
  return { files, totalBytes };
}

export class LocalSnapshotSandbox {
  readonly taskId: string;
  readonly hostWorkspaceDir: string;
  readonly sandboxRootDir: string;
  readonly sandboxWorkDir: string;
  readonly baselineDir: string;
  readonly metaFile: string;
  readonly undoRootDir: string;

  constructor(params: {
    taskId?: string;
    hostWorkspaceDir: string;
    sandboxesBaseDir: string;
  }) {
    this.taskId = params.taskId || `sbx-${Date.now()}-${randomBytes(3).toString('hex')}`;
    this.hostWorkspaceDir = resolve(params.hostWorkspaceDir);
    this.sandboxRootDir = join(resolve(params.sandboxesBaseDir), this.taskId);
    this.sandboxWorkDir = join(this.sandboxRootDir, 'work');
    this.baselineDir = join(this.sandboxRootDir, 'baseline');
    this.metaFile = join(this.sandboxRootDir, 'snapshot-meta.json');
    this.undoRootDir = join(resolve(params.sandboxesBaseDir), '_undo');
  }

  provision(opts?: { maxBytes?: number; ignoredDirs?: Set<string> }): SnapshotMetadata {
    if (!existsSync(this.hostWorkspaceDir) || !statSync(this.hostWorkspaceDir).isDirectory()) {
      throw new Error(`Host workspace directory does not exist: ${this.hostWorkspaceDir}`);
    }
    const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
    const ignoredDirs = opts?.ignoredDirs ?? DEFAULT_IGNORED_DIRS;

    mkdirSync(this.sandboxWorkDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.baselineDir, { recursive: true, mode: 0o700 });

    const { files } = scanDirectory(this.hostWorkspaceDir, { maxBytes, ignoredDirs });
    const baseline: Record<string, FileEntryHash> = {};

    for (const [relPath, info] of files) {
      baseline[relPath] = info;
      const src = assertInsideRoot(this.hostWorkspaceDir, relPath);
      const dstWork = assertInsideRoot(this.sandboxWorkDir, relPath);
      const dstBase = assertInsideRoot(this.baselineDir, relPath);
      mkdirSync(dirname(dstWork), { recursive: true });
      mkdirSync(dirname(dstBase), { recursive: true });
      copyFileSync(src, dstWork);
      copyFileSync(src, dstBase);
    }

    const meta: SnapshotMetadata = {
      taskId: this.taskId,
      hostWorkspaceDir: this.hostWorkspaceDir,
      sandboxWorkDir: this.sandboxWorkDir,
      createdAt: new Date().toISOString(),
      baseline,
    };
    writeFileSync(this.metaFile, JSON.stringify(meta, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    return meta;
  }

  private readMeta(): SnapshotMetadata {
    if (!existsSync(this.metaFile)) {
      throw new Error(`Snapshot sandbox not provisioned: ${this.taskId}`);
    }
    return JSON.parse(readFileSync(this.metaFile, 'utf8')) as SnapshotMetadata;
  }

  diff(): SandboxDiffSummary {
    const meta = this.readMeta();
    const { files: current } = scanDirectory(this.sandboxWorkDir, {
      maxBytes: DEFAULT_MAX_SNAPSHOT_BYTES * 2,
      ignoredDirs: DEFAULT_IGNORED_DIRS,
    });
    const allPaths = new Set([...Object.keys(meta.baseline), ...current.keys()]);
    const changes: SandboxFileChange[] = [];

    for (const relPath of [...allPaths].sort()) {
      const base = meta.baseline[relPath];
      const cur = current.get(relPath);

      if (!base && cur) {
        let diffText: string | undefined;
        let redacted = false;
        if (!cur.binary) {
          const newText = readFileSync(assertInsideRoot(this.sandboxWorkDir, relPath), 'utf8');
          const d = computeSimpleDiff('', newText).diff;
          const scan = redactSensitiveText(d);
          diffText = scan.text;
          redacted = scan.redacted;
        }
        changes.push({ relPath, kind: 'added', binary: cur.binary, oldSize: 0, newSize: cur.size, diff: diffText, redacted });
      } else if (base && !cur) {
        let diffText: string | undefined;
        let redacted = false;
        if (!base.binary) {
          const oldText = readFileSync(assertInsideRoot(this.baselineDir, relPath), 'utf8');
          const d = computeSimpleDiff(oldText, '').diff;
          const scan = redactSensitiveText(d);
          diffText = scan.text;
          redacted = scan.redacted;
        }
        changes.push({ relPath, kind: 'deleted', binary: base.binary, oldSize: base.size, newSize: 0, diff: diffText, redacted });
      } else if (base && cur && base.sha256 !== cur.sha256) {
        let diffText: string | undefined;
        let redacted = false;
        if (!base.binary && !cur.binary) {
          const oldText = readFileSync(assertInsideRoot(this.baselineDir, relPath), 'utf8');
          const newText = readFileSync(assertInsideRoot(this.sandboxWorkDir, relPath), 'utf8');
          const d = computeSimpleDiff(oldText, newText).diff;
          const scan = redactSensitiveText(d);
          diffText = scan.text;
          redacted = scan.redacted;
        }
        changes.push({ relPath, kind: 'modified', binary: base.binary || cur.binary, oldSize: base.size, newSize: cur.size, diff: diffText, redacted });
      }
    }

    return {
      taskId: this.taskId,
      hostWorkspaceDir: this.hostWorkspaceDir,
      sandboxWorkDir: this.sandboxWorkDir,
      changes,
      addedCount: changes.filter(c => c.kind === 'added').length,
      modifiedCount: changes.filter(c => c.kind === 'modified').length,
      deletedCount: changes.filter(c => c.kind === 'deleted').length,
    };
  }

  apply(selectedRelPaths?: string[]): ApplyResult {
    const summary = this.diff();
    const allowSet = selectedRelPaths ? new Set(selectedRelPaths.map(p => p.replace(/\\/g, '/'))) : null;
    const undoId = `undo-${Date.now()}-${randomBytes(3).toString('hex')}`;
    const undoDir = join(this.undoRootDir, undoId);
    const undoBackupFilesDir = join(undoDir, 'files');
    mkdirSync(undoBackupFilesDir, { recursive: true, mode: 0o700 });

    const appliedPaths: string[] = [];
    const skippedPaths: string[] = [];
    const addedFiles: string[] = [];
    const restoredFiles: string[] = [];

    for (const change of summary.changes) {
      if (allowSet && !allowSet.has(change.relPath)) {
        skippedPaths.push(change.relPath);
        continue;
      }
      const hostTarget = assertInsideRoot(this.hostWorkspaceDir, change.relPath);

      // Save pre-apply host state for 1-click Undo
      if (existsSync(hostTarget)) {
        const backupPath = assertInsideRoot(undoBackupFilesDir, change.relPath);
        mkdirSync(dirname(backupPath), { recursive: true });
        copyFileSync(hostTarget, backupPath);
        restoredFiles.push(change.relPath);
      } else {
        addedFiles.push(change.relPath);
      }

      if (change.kind === 'deleted') {
        if (existsSync(hostTarget)) unlinkSync(hostTarget);
      } else {
        const sandboxSrc = assertInsideRoot(this.sandboxWorkDir, change.relPath);
        mkdirSync(dirname(hostTarget), { recursive: true });
        copyFileSync(sandboxSrc, hostTarget);
      }
      appliedPaths.push(change.relPath);
    }

    const undoManifest: UndoManifest = {
      undoId,
      taskId: this.taskId,
      hostWorkspaceDir: this.hostWorkspaceDir,
      createdAt: new Date().toISOString(),
      addedFiles,
      restoredFiles,
    };
    writeFileSync(join(undoDir, 'manifest.json'), JSON.stringify(undoManifest, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });

    return { ok: true, undoId, appliedPaths, skippedPaths };
  }

  static undo(sandboxesBaseDir: string, undoId: string): { ok: boolean; restoredCount: number; removedCount: number } {
    if (!/^undo-[a-z0-9-]+$/i.test(undoId)) {
      throw new Error(`Invalid undoId: ${undoId}`);
    }
    const undoDir = join(resolve(sandboxesBaseDir), '_undo', undoId);
    const manifestPath = join(undoDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      throw new Error(`Undo snapshot not found: ${undoId}`);
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as UndoManifest;
    const filesDir = join(undoDir, 'files');

    let removedCount = 0;
    for (const relPath of manifest.addedFiles) {
      const hostTarget = assertInsideRoot(manifest.hostWorkspaceDir, relPath);
      if (existsSync(hostTarget)) {
        unlinkSync(hostTarget);
        removedCount++;
      }
    }

    let restoredCount = 0;
    for (const relPath of manifest.restoredFiles) {
      const backupPath = assertInsideRoot(filesDir, relPath);
      const hostTarget = assertInsideRoot(manifest.hostWorkspaceDir, relPath);
      if (existsSync(backupPath)) {
        mkdirSync(dirname(hostTarget), { recursive: true });
        copyFileSync(backupPath, hostTarget);
        restoredCount++;
      }
    }

    return { ok: true, restoredCount, removedCount };
  }

  destroy(): { confirmed: boolean } {
    if (existsSync(this.sandboxRootDir)) {
      rmSync(this.sandboxRootDir, { recursive: true, force: true });
    }
    return { confirmed: !existsSync(this.sandboxRootDir) };
  }
}
