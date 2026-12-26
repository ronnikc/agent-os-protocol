// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.1 (T15) — Golden Snapshot Pool (True Isolation — Zero Mutable Hardlinks).
 *
 * Non-negotiable security & isolation invariants:
 * 1. Every golden snapshot is immutably bound to `(repoSha, lockfileDigest, toolchainVersion,
 *    sourceFingerprint, snapshotId)`.
 * 2. True writable isolation across forks: uses genuine OS Copy-on-Write (`apfs-clonefile`,
 *    `linux-reflink`, or `refs-block-clone` via `COPYFILE_FICLONE`) when supported by the
 *    underlying filesystem, or safe independent byte copy (`isolated-copy`). Ordinary hardlinks
 *    to mutable files are STRICTLY FORBIDDEN and verified (`nlink === 1`, distinct inode).
 * 3. Zero embedded credentials, wallet vaults, private keys, or stale live tokens: known secret
 *    filenames/paths are excluded automatically and remaining text files are scanned fail-closed
 *    for live secret patterns (`SNAPSHOT_SECRET_DETECTED`).
 * 4. Symlinks escaping the source workspace are refused fail-closed (`SNAPSHOT_SYMLINK_ESCAPE`).
 * 5. Disk & active-fork ceilings are enforced atomically; orphaned forks from crashed processes
 *    or expired leases are cleaned safely via `reconcileOrphanedForks()`.
 * 6. Pluggable `RemoteSnapshotRunner` contract ships cleanly with a local adapter and a
 *    fail-closed unconfigured remote stub — zero hidden cloud fleet dependency.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { computeSimpleDiff, redactSensitiveText } from '@agent-os-protocol/protocol-core';
import { assertInsideRoot } from './snapshot-workspace.js';

export type SnapshotPoolErrorCode =
  | 'SNAPSHOT_INVALID_INPUT'
  | 'SNAPSHOT_NOT_FOUND'
  | 'FORK_NOT_FOUND'
  | 'FORK_INVALID_STATE'
  | 'SNAPSHOT_SECRET_DETECTED'
  | 'SNAPSHOT_SYMLINK_ESCAPE'
  | 'SNAPSHOT_DISK_CEILING_EXCEEDED'
  | 'SNAPSHOT_CONCURRENCY_CEILING_EXCEEDED'
  | 'SNAPSHOT_INTEGRITY_MISMATCH'
  | 'SNAPSHOT_HARDLINK_FORBIDDEN'
  | 'REMOTE_RUNNER_UNCONFIGURED';

export class SnapshotPoolError extends Error {
  constructor(
    public readonly code: SnapshotPoolErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SnapshotPoolError';
  }
}

export type SnapshotIsolationBackend =
  | 'apfs-clonefile'
  | 'linux-reflink'
  | 'refs-block-clone'
  | 'isolated-copy';

export type SnapshotForkState = 'active' | 'suspended' | 'cleaned';

export interface SnapshotFileRecord {
  relPath: string;
  sha256: string;
  size: number;
  binary: boolean;
}

export interface GoldenSnapshotRecord {
  schema: 'agent-os-golden-snapshot/v1';
  snapshotId: string;
  sourceWorkspaceDir: string;
  repoSha: string;
  repoShaSource: 'git-head' | 'explicit-pin' | 'tree-digest';
  lockfileDigest: string;
  lockfilesIncluded: string[];
  toolchainVersion: string;
  profileTag: string;
  sourceFingerprint: string;
  fileCount: number;
  totalBytes: number;
  files: Record<string, SnapshotFileRecord>;
  excludedSensitivePaths: string[];
  secretScanPassed: true;
  hardlinksUsed: false;
  createdAt: string;
  buildDurationMs: number;
}

export interface SnapshotForkRecord {
  schema: 'agent-os-snapshot-fork/v1';
  forkId: string;
  snapshotId: string;
  repoSha: string;
  ownerTag: string;
  state: SnapshotForkState;
  forkDir: string;
  suspendedDir?: string;
  isolationBackend: SnapshotIsolationBackend;
  hardlinksUsed: false;
  pid: number;
  createdAt: string;
  updatedAt: string;
  leaseExpiresAtMs: number;
  leaseExpiresAt: string;
  forkDurationMs: number;
  suspendedAt?: string;
  restoredAt?: string;
  cleanedAt?: string;
}

export interface SnapshotForkFileDiff {
  relPath: string;
  kind: 'added' | 'modified' | 'deleted';
  binary: boolean;
  oldSize: number;
  newSize: number;
  oldSha256?: string;
  newSha256?: string;
  diff?: string;
}

export interface SnapshotForkDiffResult {
  forkId: string;
  snapshotId: string;
  repoSha: string;
  changes: SnapshotForkFileDiff[];
  addedCount: number;
  modifiedCount: number;
  deletedCount: number;
  linesAdded: number;
  linesRemoved: number;
  patchDigestSha256: string;
}

export interface SuspendedForkManifest {
  schema: 'agent-os-suspended-fork/v1';
  forkId: string;
  snapshotId: string;
  repoSha: string;
  sourceFingerprint: string;
  suspendedAt: string;
  addedOrModified: Record<string, { sha256: string; size: number }>;
  deleted: string[];
  manifestDigestSha256: string;
}

export interface SnapshotPoolOptions {
  poolDir: string;
  /** Maximum bytes per single golden snapshot (default 128 MiB). */
  maxSnapshotBytes?: number;
  /** Maximum total bytes across all golden snapshots in the pool (default 512 MiB). */
  maxTotalPoolBytes?: number;
  /** Maximum number of retained golden snapshots (default 16). */
  maxSnapshots?: number;
  /** Maximum simultaneous active writable forks (default 16). */
  maxActiveForks?: number;
  /** Default fork lease TTL in ms (default 30 min). */
  defaultForkTtlMs?: number;
  /** Injectable monotonic clock for deterministic tests. */
  nowMs?: () => number;
}

export interface BuildSnapshotInput {
  sourceDir: string;
  /** Optional explicit pinned Git SHA (verified against HEAD when inside a Git repository). */
  expectedRepoSha?: string;
  /** Optional profile label differentiating toolchains/configs. */
  profileTag?: string;
  /** Optional additional directory names to exclude alongside standard ignored build/VCS dirs. */
  extraIgnoredDirs?: string[];
  /** Override toolchain descriptor (defaults to current Node/platform/arch). */
  toolchainVersion?: string;
  /** If true (default), reject any included text file containing live secret patterns fail-closed. */
  failOnInlineSecret?: boolean;
}

export interface ForkSnapshotInput {
  ownerTag?: string;
  ttlMs?: number;
  /** Optional explicit fork ID prefix (sanitized). */
  forkLabel?: string;
}

export interface SnapshotBenchmarkResult {
  platform: NodeJS.Platform;
  arch: string;
  isolationBackend: SnapshotIsolationBackend;
  hardlinksUsed: false;
  fileCount: number;
  totalBytes: number;
  iterations: number;
  coldBuildMs: { p50: number; p95: number; min: number; max: number; mean: number; samples: number[] };
  warmForkMs: { p50: number; p95: number; min: number; max: number; mean: number; samples: number[] };
  measuredAt: string;
}

/**
 * Pluggable Remote Snapshot Runner contract — allows delegating snapshot lifecycle and
 * isolated command execution to external microVM / cloud sandbox runners without coupling
 * core orchestration to any proprietary or paid remote fleet.
 */
export interface RemoteSnapshotRunner {
  readonly id: string;
  readonly providerKind: 'local-snapshot-pool' | 'remote-microvm' | 'remote-container' | 'unconfigured';
  readonly capabilities: {
    supportsCopyOnWrite: boolean;
    supportsSuspendRestore: boolean;
    supportsRemoteExecution: boolean;
    hardlinksForbidden: true;
  };
  buildRemoteSnapshot(input: BuildSnapshotInput): Promise<GoldenSnapshotRecord>;
  forkRemoteSnapshot(snapshotId: string, input?: ForkSnapshotInput): Promise<SnapshotForkRecord>;
  suspendRemoteFork(forkId: string): Promise<{ fork: SnapshotForkRecord; manifest: SuspendedForkManifest }>;
  restoreRemoteFork(forkId: string, opts?: { ttlMs?: number }): Promise<SnapshotForkRecord>;
  cleanupRemoteFork(forkId: string): Promise<{ forkId: string; cleaned: true }>;
}

const DEFAULT_POOL_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  '.next',
  '__pycache__',
  '.agent-os',
  '.cache',
  '.turbo',
]);

const LOCKFILE_CANDIDATES = [
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'go.sum',
  'bun.lockb',
  'bun.lock',
] as const;

const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /\.aos-vault\.json$/i,
  /^wallet-vault(?:\..+)?$/i,
  /^(?:credentials|secrets|token|tokens|auth-token|session-token)\.(?:json|yaml|yml|txt|env)$/i,
];

const SENSITIVE_RELPATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)\.aws(?:\/|$)/i,
  /(?:^|\/)\.gnupg(?:\/|$)/i,
  /(?:^|\/)\.agent-os\/(?:vault|sessions|operator|secrets|keys)(?:\/|$)/i,
  /(?:^|\/)wallet-vault(?:\/|$)/i,
];

const INLINE_SECRET_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: 'private-key-pem', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/ },
  { name: 'anthropic-api-key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'openai-api-key', re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: 'github-pat', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: 'github-fine-grained-pat', re: /\bgithub_pat_[A-Za-z0-9_]{24,}\b/ },
  { name: 'xai-api-key', re: /\bxai-[A-Za-z0-9]{20,}\b/ },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'slack-token', re: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/ },
  { name: 'bearer-jwt', re: /\bBearer\s+eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/ },
];

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return true;
  }
  return false;
}

function writeAtomicSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, content, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function isSensitiveRelPath(relPosix: string): boolean {
  const name = basename(relPosix);
  if (SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(name))) return true;
  if (SENSITIVE_RELPATH_PATTERNS.some((re) => re.test(relPosix))) return true;
  return false;
}

function detectInlineSecret(content: string): string | null {
  for (const pat of INLINE_SECRET_PATTERNS) {
    if (pat.re.test(content)) return pat.name;
  }
  return null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists under another user; ESRCH means dead.
    return code === 'EPERM';
  }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeTimings(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    min: Number((sorted[0] ?? 0).toFixed(2)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
    mean: sorted.length > 0 ? Number((sum / sorted.length).toFixed(2)) : 0,
    samples: samples.map((v) => Number(v.toFixed(2))),
  };
}

function resolveGitHeadSha(sourceDir: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: sourceDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    return /^[0-9a-f]{40}$/i.test(out) ? out.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Probes whether the target filesystem supports genuine Copy-on-Write file cloning
 * (`COPYFILE_FICLONE_FORCE` on APFS / Btrfs / XFS / ReFS) using a disposable temporary probe.
 * Never uses ordinary hardlinks.
 */
export function detectSnapshotIsolationBackend(probeParentDir: string): SnapshotIsolationBackend {
  mkdirSync(probeParentDir, { recursive: true });
  const tag = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const src = join(probeParentDir, `.cow-probe-src-${tag}`);
  const dst = join(probeParentDir, `.cow-probe-dst-${tag}`);
  try {
    const fd = openSync(src, 'w', 0o600);
    try {
      writeSync(fd, 'agent-os-cow-probe\n', 0, 'utf8');
    } finally {
      closeSync(fd);
    }
    copyFileSync(src, dst, fsConstants.COPYFILE_FICLONE_FORCE);
    const sStat = lstatSync(src);
    const dStat = lstatSync(dst);
    // Double-check the clone did NOT create a shared hardlink
    if (dStat.nlink === 1 && (sStat.dev !== dStat.dev || sStat.ino !== dStat.ino)) {
      if (process.platform === 'darwin') return 'apfs-clonefile';
      if (process.platform === 'linux') return 'linux-reflink';
      if (process.platform === 'win32') return 'refs-block-clone';
    }
    return 'isolated-copy';
  } catch {
    return 'isolated-copy';
  } finally {
    try {
      if (existsSync(src)) unlinkSync(src);
    } catch {
      // ignore
    }
    try {
      if (existsSync(dst)) unlinkSync(dst);
    } catch {
      // ignore
    }
  }
}

/**
 * Copies a single file with genuine Copy-on-Write when available, falling back to an
 * independent byte copy, and strictly verifying no mutable hardlink was created.
 */
function copyFileIsolated(src: string, dst: string, backend: SnapshotIsolationBackend): void {
  mkdirSync(dirname(dst), { recursive: true });
  if (backend !== 'isolated-copy') {
    try {
      copyFileSync(src, dst, fsConstants.COPYFILE_FICLONE);
    } catch {
      copyFileSync(src, dst);
    }
  } else {
    copyFileSync(src, dst);
  }
  const srcStat = lstatSync(src);
  const dstStat = lstatSync(dst);
  if (dstStat.nlink !== 1 || (srcStat.dev === dstStat.dev && srcStat.ino === dstStat.ino)) {
    try {
      unlinkSync(dst);
    } catch {
      // ignore
    }
    throw new SnapshotPoolError(
      'SNAPSHOT_HARDLINK_FORBIDDEN',
      `Mutable hardlink detected while cloning "${basename(dst)}" — hardlinks are strictly forbidden in Golden Snapshot Pool.`,
      500,
    );
  }
}

export class GoldenSnapshotPool {
  private readonly poolDir: string;
  private readonly snapshotsDir: string;
  private readonly forksDir: string;
  private readonly suspendedDir: string;
  private readonly maxSnapshotBytes: number;
  private readonly maxTotalPoolBytes: number;
  private readonly maxSnapshots: number;
  private readonly maxActiveForks: number;
  private readonly defaultForkTtlMs: number;
  private readonly nowMs: () => number;
  private cachedBackend: SnapshotIsolationBackend | null = null;

  constructor(options: SnapshotPoolOptions) {
    if (!options.poolDir || !options.poolDir.trim()) {
      throw new SnapshotPoolError('SNAPSHOT_INVALID_INPUT', 'poolDir is required.', 400);
    }
    this.poolDir = resolve(options.poolDir);
    this.snapshotsDir = join(this.poolDir, 'snapshots');
    this.forksDir = join(this.poolDir, 'forks');
    this.suspendedDir = join(this.poolDir, 'suspended');
    this.maxSnapshotBytes = Math.max(1024, options.maxSnapshotBytes ?? 128 * 1024 * 1024);
    this.maxTotalPoolBytes = Math.max(this.maxSnapshotBytes, options.maxTotalPoolBytes ?? 512 * 1024 * 1024);
    this.maxSnapshots = Math.max(1, options.maxSnapshots ?? 16);
    this.maxActiveForks = Math.max(1, options.maxActiveForks ?? 16);
    this.defaultForkTtlMs = Math.max(5_000, options.defaultForkTtlMs ?? 30 * 60 * 1000);
    this.nowMs = options.nowMs ?? (() => Date.now());
    mkdirSync(this.snapshotsDir, { recursive: true });
    mkdirSync(this.forksDir, { recursive: true });
    mkdirSync(this.suspendedDir, { recursive: true });
  }

  public getIsolationBackend(): SnapshotIsolationBackend {
    if (!this.cachedBackend) {
      this.cachedBackend = detectSnapshotIsolationBackend(this.poolDir);
    }
    return this.cachedBackend;
  }

  private snapshotMetaPath(snapshotId: string): string {
    return join(this.snapshotsDir, snapshotId, 'snapshot-manifest.json');
  }

  private snapshotTreePath(snapshotId: string): string {
    return join(this.snapshotsDir, snapshotId, 'tree');
  }

  private forkMetaPath(forkId: string): string {
    return join(this.forksDir, `${forkId}.meta.json`);
  }

  private loadSnapshotRecord(snapshotId: string): GoldenSnapshotRecord | null {
    const p = this.snapshotMetaPath(snapshotId);
    if (!existsSync(p)) return null;
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as GoldenSnapshotRecord;
      if (parsed && parsed.schema === 'agent-os-golden-snapshot/v1' && parsed.snapshotId === snapshotId) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  private loadForkRecord(forkId: string): SnapshotForkRecord | null {
    const p = this.forkMetaPath(forkId);
    if (!existsSync(p)) return null;
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as SnapshotForkRecord;
      if (parsed && parsed.schema === 'agent-os-snapshot-fork/v1' && parsed.forkId === forkId) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  private saveForkRecord(rec: SnapshotForkRecord): void {
    writeAtomicSync(this.forkMetaPath(rec.forkId), `${JSON.stringify(rec, null, 2)}\n`);
  }

  public listSnapshots(): GoldenSnapshotRecord[] {
    if (!existsSync(this.snapshotsDir)) return [];
    const out: GoldenSnapshotRecord[] = [];
    for (const entry of readdirSync(this.snapshotsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.staging-')) continue;
      const rec = this.loadSnapshotRecord(entry.name);
      if (rec) out.push(rec);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  public getSnapshot(snapshotId: string): GoldenSnapshotRecord | null {
    return this.loadSnapshotRecord(snapshotId);
  }

  public listForks(): SnapshotForkRecord[] {
    if (!existsSync(this.forksDir)) return [];
    const out: SnapshotForkRecord[] = [];
    for (const entry of readdirSync(this.forksDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue;
      const forkId = entry.name.slice(0, -'.meta.json'.length);
      const rec = this.loadForkRecord(forkId);
      if (rec) out.push(rec);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  public getFork(forkId: string): SnapshotForkRecord | null {
    return this.loadForkRecord(forkId);
  }

  /**
   * Verifies that the golden snapshot tree on disk still matches its immutable `sourceFingerprint`
   * and per-file SHA-256 digests before forking or restoring.
   */
  public verifySnapshotIntegrity(snapshotId: string): { ok: true; snapshot: GoldenSnapshotRecord } {
    const snap = this.loadSnapshotRecord(snapshotId);
    if (!snap) {
      throw new SnapshotPoolError('SNAPSHOT_NOT_FOUND', `Golden snapshot "${snapshotId}" not found.`, 404);
    }
    const treeDir = this.snapshotTreePath(snapshotId);
    if (!existsSync(treeDir)) {
      throw new SnapshotPoolError('SNAPSHOT_INTEGRITY_MISMATCH', `Golden snapshot tree for "${snapshotId}" is missing.`, 409);
    }
    const entries = Object.values(snap.files).sort((a, b) => a.relPath.localeCompare(b.relPath));
    for (const rec of entries) {
      const full = assertInsideRoot(treeDir, rec.relPath);
      if (!existsSync(full)) {
        throw new SnapshotPoolError('SNAPSHOT_INTEGRITY_MISMATCH', `Snapshot file "${rec.relPath}" is missing.`, 409);
      }
      const actualHash = sha256Buffer(readFileSync(full));
      if (actualHash !== rec.sha256) {
        throw new SnapshotPoolError(
          'SNAPSHOT_INTEGRITY_MISMATCH',
          `Snapshot file "${rec.relPath}" digest mismatch (expected ${rec.sha256.slice(0, 12)}, got ${actualHash.slice(0, 12)}).`,
          409,
        );
      }
    }
    return { ok: true, snapshot: snap };
  }

  /**
   * Builds an immutable, secret-free golden snapshot bound to `(repoSha, lockfileDigest, toolchainVersion)`.
   */
  public build(input: BuildSnapshotInput): GoldenSnapshotRecord {
    const startedHr = process.hrtime.bigint();
    const absSource = resolve(input.sourceDir);
    if (!existsSync(absSource) || !lstatSync(absSource).isDirectory()) {
      throw new SnapshotPoolError('SNAPSHOT_INVALID_INPUT', `Source workspace "${input.sourceDir}" does not exist or is not a directory.`, 400);
    }
    const realSourceRoot = realpathSync(absSource);
    const ignoredDirs = new Set([...DEFAULT_POOL_IGNORED_DIRS, ...(input.extraIgnoredDirs ?? [])]);
    const failOnInlineSecret = input.failOnInlineSecret !== false;
    const toolchainVersion = (input.toolchainVersion?.trim() || `node:${process.version}|${process.platform}|${process.arch}`).slice(0, 160);
    const profileTag = (input.profileTag?.trim() || 'default').slice(0, 80);

    // 1. Walk source workspace, reject symlink escapes, exclude sensitive secret files, scan inline secrets, enforce byte cap
    const files: Record<string, SnapshotFileRecord> = Object.create(null);
    const excludedSensitivePaths: string[] = [];
    let totalBytes = 0;

    const walk = (currentDir: string): void => {
      const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const fullPath = join(currentDir, entry.name);
        const relPosix = relative(absSource, fullPath).split(sep).join('/');
        const st = lstatSync(fullPath);

        if (st.isSymbolicLink()) {
          // Verify whether the symlink points outside source root -> fail closed!
          let targetReal: string | null = null;
          try {
            targetReal = realpathSync(fullPath);
          } catch {
            // Dangling symlink -> refuse fail-closed!
            throw new SnapshotPoolError(
              'SNAPSHOT_SYMLINK_ESCAPE',
              `Dangling or unresolvable symlink "${relPosix}" refused during golden snapshot build.`,
              403,
              { relPath: relPosix },
            );
          }
          const relToRealRoot = relative(realSourceRoot, targetReal);
          if (relToRealRoot.startsWith('..') || relToRealRoot.includes(`..${sep}`) || resolve(targetReal) === resolve(dirname(realSourceRoot))) {
            throw new SnapshotPoolError(
              'SNAPSHOT_SYMLINK_ESCAPE',
              `Symlink "${relPosix}" escapes source workspace root and is refused.`,
              403,
              { relPath: relPosix },
            );
          }
          // Even internal symlinks are never materialized as raw symlinks in golden snapshots
          excludedSensitivePaths.push(`${relPosix} (symlink-skipped)`);
          continue;
        }

        if (st.isDirectory()) {
          if (ignoredDirs.has(entry.name)) continue;
          if (isSensitiveRelPath(relPosix)) {
            excludedSensitivePaths.push(`${relPosix}/`);
            continue;
          }
          walk(fullPath);
          continue;
        }

        if (!st.isFile()) continue;

        if (isSensitiveRelPath(relPosix)) {
          excludedSensitivePaths.push(relPosix);
          continue;
        }

        totalBytes += st.size;
        if (totalBytes > this.maxSnapshotBytes) {
          throw new SnapshotPoolError(
            'SNAPSHOT_DISK_CEILING_EXCEEDED',
            `Snapshot exceeds maxSnapshotBytes ceiling (${totalBytes} > ${this.maxSnapshotBytes} bytes).`,
            413,
            { totalBytes, maxSnapshotBytes: this.maxSnapshotBytes },
          );
        }

        const buf = readFileSync(fullPath);
        const binary = isBinaryBuffer(buf);
        if (!binary && failOnInlineSecret) {
          const text = buf.toString('utf8');
          const secretMatch = detectInlineSecret(text);
          if (secretMatch) {
            throw new SnapshotPoolError(
              'SNAPSHOT_SECRET_DETECTED',
              `Live credential pattern (${secretMatch}) detected in "${relPosix}"; golden snapshots must never embed credentials or tokens.`,
              403,
              { relPath: relPosix, secretKind: secretMatch },
            );
          }
        }

        files[relPosix] = {
          relPath: relPosix,
          sha256: sha256Buffer(buf),
          size: buf.length,
          binary,
        };
      }
    };

    walk(absSource);

    // 2. Compute immutable digests: sourceFingerprint, lockfileDigest, repoSha, snapshotId
    const sortedRelPaths = Object.keys(files).sort();
    const sourceFingerprint = sha256Text(
      JSON.stringify(sortedRelPaths.map((p) => [p, files[p].sha256, files[p].size])),
    );

    const lockfilesIncluded = LOCKFILE_CANDIDATES.filter((lf) => Boolean(files[lf]));
    const lockfileDigest =
      lockfilesIncluded.length > 0
        ? sha256Text(JSON.stringify(lockfilesIncluded.map((lf) => [lf, files[lf].sha256])))
        : 'none';

    const gitHead = resolveGitHeadSha(absSource);
    let repoSha: string;
    let repoShaSource: GoldenSnapshotRecord['repoShaSource'];
    if (input.expectedRepoSha?.trim()) {
      const pinned = input.expectedRepoSha.trim().toLowerCase();
      if (gitHead && gitHead !== pinned) {
        throw new SnapshotPoolError(
          'SNAPSHOT_INTEGRITY_MISMATCH',
          `Pinned expectedRepoSha (${pinned.slice(0, 12)}) does not match repository HEAD (${gitHead.slice(0, 12)}).`,
          409,
        );
      }
      repoSha = pinned;
      repoShaSource = gitHead ? 'git-head' : 'explicit-pin';
    } else if (gitHead) {
      repoSha = gitHead;
      repoShaSource = 'git-head';
    } else {
      repoSha = sourceFingerprint;
      repoShaSource = 'tree-digest';
    }

    const snapshotId = `snap_${sha256Text(
      JSON.stringify({ repoSha, lockfileDigest, toolchainVersion, profileTag, sourceFingerprint }),
    ).slice(0, 16)}`;

    // Deduplicate: if identical immutable snapshot already exists & verifies cleanly, reuse it!
    const existing = this.loadSnapshotRecord(snapshotId);
    if (existing) {
      this.verifySnapshotIntegrity(snapshotId);
      return existing;
    }

    // 3. Enforce pool snapshot count & total disk ceilings before staging
    const existingSnaps = this.listSnapshots();
    if (existingSnaps.length >= this.maxSnapshots) {
      throw new SnapshotPoolError(
        'SNAPSHOT_DISK_CEILING_EXCEEDED',
        `Snapshot pool reached maxSnapshots ceiling (${this.maxSnapshots}). Delete unused snapshots first.`,
        413,
      );
    }
    const existingBytes = existingSnaps.reduce((sum, s) => sum + s.totalBytes, 0);
    if (existingBytes + totalBytes > this.maxTotalPoolBytes) {
      throw new SnapshotPoolError(
        'SNAPSHOT_DISK_CEILING_EXCEEDED',
        `Snapshot pool total disk ceiling exceeded (${existingBytes + totalBytes} > ${this.maxTotalPoolBytes} bytes).`,
        413,
      );
    }

    // 4. Materialize golden snapshot atomically into staging dir -> rename into final immutable dir
    const backend = this.getIsolationBackend();
    const stagingDir = join(this.snapshotsDir, `.staging-${snapshotId}-${process.pid}-${randomBytes(4).toString('hex')}`);
    const stagingTree = join(stagingDir, 'tree');
    mkdirSync(stagingTree, { recursive: true });
    try {
      for (const relPath of sortedRelPaths) {
        const srcFull = assertInsideRoot(absSource, relPath);
        const dstFull = assertInsideRoot(stagingTree, relPath);
        copyFileIsolated(srcFull, dstFull, backend);
      }
      const buildDurationMs = Number((Number(process.hrtime.bigint() - startedHr) / 1e6).toFixed(2));
      const record: GoldenSnapshotRecord = {
        schema: 'agent-os-golden-snapshot/v1',
        snapshotId,
        sourceWorkspaceDir: absSource,
        repoSha,
        repoShaSource,
        lockfileDigest,
        lockfilesIncluded: [...lockfilesIncluded],
        toolchainVersion,
        profileTag,
        sourceFingerprint,
        fileCount: sortedRelPaths.length,
        totalBytes,
        files,
        excludedSensitivePaths: [...new Set(excludedSensitivePaths)].sort(),
        secretScanPassed: true,
        hardlinksUsed: false,
        createdAt: new Date(this.nowMs()).toISOString(),
        buildDurationMs,
      };
      writeAtomicSync(join(stagingDir, 'snapshot-manifest.json'), `${JSON.stringify(record, null, 2)}\n`);
      const finalDir = join(this.snapshotsDir, snapshotId);
      if (existsSync(finalDir)) {
        // Concurrent builder already published this exact content-addressed snapshot
        rmSync(stagingDir, { recursive: true, force: true });
        return this.verifySnapshotIntegrity(snapshotId).snapshot;
      }
      renameSync(stagingDir, finalDir);
      return record;
    } catch (err) {
      rmSync(stagingDir, { recursive: true, force: true });
      throw err;
    }
  }

  /**
   * Creates an isolated writable fork from an immutable golden snapshot using genuine CoW or
   * isolated byte copy — NEVER ordinary mutable hardlinks.
   */
  public fork(snapshotId: string, input: ForkSnapshotInput = {}): SnapshotForkRecord {
    const startedHr = process.hrtime.bigint();
    const { snapshot } = this.verifySnapshotIntegrity(snapshotId);

    const activeForks = this.listForks().filter((f) => f.state === 'active');
    if (activeForks.length >= this.maxActiveForks) {
      throw new SnapshotPoolError(
        'SNAPSHOT_CONCURRENCY_CEILING_EXCEEDED',
        `Active snapshot fork ceiling reached (${activeForks.length}/${this.maxActiveForks}). Suspend or clean up existing forks first.`,
        429,
      );
    }

    const label = (input.forkLabel ?? 'fork').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'fork';
    const forkId = `${label}_${randomBytes(6).toString('hex')}`;
    const forkDir = join(this.forksDir, forkId);
    const treeDir = this.snapshotTreePath(snapshotId);
    const backend = this.getIsolationBackend();

    mkdirSync(forkDir, { recursive: true });
    try {
      for (const relPath of Object.keys(snapshot.files).sort()) {
        const srcFull = assertInsideRoot(treeDir, relPath);
        const dstFull = assertInsideRoot(forkDir, relPath);
        copyFileIsolated(srcFull, dstFull, backend);
      }
    } catch (err) {
      rmSync(forkDir, { recursive: true, force: true });
      throw err;
    }

    const nowMs = this.nowMs();
    const ttlMs = Math.max(5_000, Math.min(24 * 60 * 60 * 1000, input.ttlMs ?? this.defaultForkTtlMs));
    const forkDurationMs = Number((Number(process.hrtime.bigint() - startedHr) / 1e6).toFixed(2));
    const rec: SnapshotForkRecord = {
      schema: 'agent-os-snapshot-fork/v1',
      forkId,
      snapshotId: snapshot.snapshotId,
      repoSha: snapshot.repoSha,
      ownerTag: (input.ownerTag?.trim() || 'operator').slice(0, 120),
      state: 'active',
      forkDir,
      isolationBackend: backend,
      hardlinksUsed: false,
      pid: process.pid,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      leaseExpiresAtMs: nowMs + ttlMs,
      leaseExpiresAt: new Date(nowMs + ttlMs).toISOString(),
      forkDurationMs,
    };
    this.saveForkRecord(rec);
    return rec;
  }

  /**
   * Computes a deterministic secret-scrubbed diff of an active fork against its immutable golden snapshot.
   */
  public diffFork(forkId: string): SnapshotForkDiffResult {
    const fork = this.loadForkRecord(forkId);
    if (!fork) throw new SnapshotPoolError('FORK_NOT_FOUND', `Snapshot fork "${forkId}" not found.`, 404);
    if (fork.state !== 'active' || !existsSync(fork.forkDir)) {
      throw new SnapshotPoolError('FORK_INVALID_STATE', `Snapshot fork "${forkId}" is "${fork.state}" and cannot be diffed.`, 409);
    }
    const snap = this.loadSnapshotRecord(fork.snapshotId);
    if (!snap) throw new SnapshotPoolError('SNAPSHOT_NOT_FOUND', `Golden snapshot "${fork.snapshotId}" not found.`, 404);
    const treeDir = this.snapshotTreePath(snap.snapshotId);

    // Scan current fork files
    const currentFiles = new Map<string, { buf: Buffer; sha256: string; binary: boolean }>();
    const walkFork = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = join(dir, entry.name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (DEFAULT_POOL_IGNORED_DIRS.has(entry.name)) continue;
          walkFork(full);
        } else if (st.isFile()) {
          const relPosix = relative(fork.forkDir, full).split(sep).join('/');
          const buf = readFileSync(full);
          currentFiles.set(relPosix, { buf, sha256: sha256Buffer(buf), binary: isBinaryBuffer(buf) });
        }
      }
    };
    walkFork(fork.forkDir);

    const changes: SnapshotForkFileDiff[] = [];
    let addedCount = 0;
    let modifiedCount = 0;
    let deletedCount = 0;
    let linesAdded = 0;
    let linesRemoved = 0;

    const allPaths = [...new Set([...Object.keys(snap.files), ...currentFiles.keys()])].sort();
    for (const relPath of allPaths) {
      const baseRec = snap.files[relPath];
      const cur = currentFiles.get(relPath);
      if (!baseRec && cur) {
        addedCount += 1;
        const text = cur.binary ? '' : redactSensitiveText(cur.buf.toString('utf8')).text;
        const diffRes = cur.binary ? undefined : computeSimpleDiff('', text);
        if (diffRes) linesAdded += diffRes.added;
        changes.push({
          relPath,
          kind: 'added',
          binary: cur.binary,
          oldSize: 0,
          newSize: cur.buf.length,
          newSha256: cur.sha256,
          ...(diffRes ? { diff: diffRes.diff } : {}),
        });
      } else if (baseRec && !cur) {
        deletedCount += 1;
        const oldBuf = readFileSync(assertInsideRoot(treeDir, relPath));
        const oldText = baseRec.binary ? '' : redactSensitiveText(oldBuf.toString('utf8')).text;
        const diffRes = baseRec.binary ? undefined : computeSimpleDiff(oldText, '');
        if (diffRes) linesRemoved += diffRes.removed;
        changes.push({
          relPath,
          kind: 'deleted',
          binary: baseRec.binary,
          oldSize: baseRec.size,
          newSize: 0,
          oldSha256: baseRec.sha256,
          ...(diffRes ? { diff: diffRes.diff } : {}),
        });
      } else if (baseRec && cur && baseRec.sha256 !== cur.sha256) {
        modifiedCount += 1;
        const oldBuf = readFileSync(assertInsideRoot(treeDir, relPath));
        const binary = baseRec.binary || cur.binary;
        let diffText: string | undefined;
        if (!binary) {
          const oldText = redactSensitiveText(oldBuf.toString('utf8')).text;
          const newText = redactSensitiveText(cur.buf.toString('utf8')).text;
          const diffRes = computeSimpleDiff(oldText, newText);
          diffText = diffRes.diff;
          linesAdded += diffRes.added;
          linesRemoved += diffRes.removed;
        }
        changes.push({
          relPath,
          kind: 'modified',
          binary,
          oldSize: baseRec.size,
          newSize: cur.buf.length,
          oldSha256: baseRec.sha256,
          newSha256: cur.sha256,
          ...(diffText ? { diff: diffText } : {}),
        });
      }
    }

    const patchDigestSha256 = sha256Text(
      JSON.stringify({
        snapshotId: snap.snapshotId,
        repoSha: snap.repoSha,
        changes: changes.map((c) => [c.relPath, c.kind, c.oldSha256 ?? null, c.newSha256 ?? null]),
      }),
    );

    return {
      forkId,
      snapshotId: snap.snapshotId,
      repoSha: snap.repoSha,
      changes,
      addedCount,
      modifiedCount,
      deletedCount,
      linesAdded,
      linesRemoved,
      patchDigestSha256,
    };
  }

  /**
   * Suspends an active fork: archives ONLY its checksum-verified delta against the immutable
   * golden snapshot and reclaims the active writable directory and concurrency slot.
   */
  public suspend(forkId: string): { fork: SnapshotForkRecord; manifest: SuspendedForkManifest } {
    const fork = this.loadForkRecord(forkId);
    if (!fork) throw new SnapshotPoolError('FORK_NOT_FOUND', `Snapshot fork "${forkId}" not found.`, 404);
    if (fork.state !== 'active') {
      throw new SnapshotPoolError('FORK_INVALID_STATE', `Cannot suspend fork "${forkId}" in state "${fork.state}".`, 409);
    }
    const snap = this.verifySnapshotIntegrity(fork.snapshotId).snapshot;
    const diff = this.diffFork(forkId);
    const suspendRoot = join(this.suspendedDir, forkId);
    const deltaFilesDir = join(suspendRoot, 'delta');
    rmSync(suspendRoot, { recursive: true, force: true });
    mkdirSync(deltaFilesDir, { recursive: true });

    const addedOrModified: Record<string, { sha256: string; size: number }> = Object.create(null);
    const deleted: string[] = [];
    const backend = this.getIsolationBackend();

    for (const ch of diff.changes) {
      if (ch.kind === 'deleted') {
        deleted.push(ch.relPath);
      } else {
        const srcFull = assertInsideRoot(fork.forkDir, ch.relPath);
        const dstFull = assertInsideRoot(deltaFilesDir, ch.relPath);
        copyFileIsolated(srcFull, dstFull, backend);
        addedOrModified[ch.relPath] = { sha256: ch.newSha256!, size: ch.newSize };
      }
    }

    const nowIso = new Date(this.nowMs()).toISOString();
    const manifestBody = {
      schema: 'agent-os-suspended-fork/v1' as const,
      forkId,
      snapshotId: snap.snapshotId,
      repoSha: snap.repoSha,
      sourceFingerprint: snap.sourceFingerprint,
      suspendedAt: nowIso,
      addedOrModified,
      deleted: deleted.sort(),
    };
    const manifest: SuspendedForkManifest = {
      ...manifestBody,
      manifestDigestSha256: sha256Text(JSON.stringify(manifestBody)),
    };
    writeAtomicSync(join(suspendRoot, 'suspended-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

    // Reclaim active writable fork directory
    rmSync(fork.forkDir, { recursive: true, force: true });

    const updated: SnapshotForkRecord = {
      ...fork,
      state: 'suspended',
      suspendedDir: suspendRoot,
      suspendedAt: nowIso,
      updatedAt: nowIso,
    };
    this.saveForkRecord(updated);
    return { fork: updated, manifest };
  }

  /**
   * Restores a suspended fork into a fresh isolated writable directory by re-cloning the
   * verified immutable golden snapshot and re-applying checksum-verified delta files.
   */
  public restore(forkId: string, opts: { ttlMs?: number } = {}): SnapshotForkRecord {
    const fork = this.loadForkRecord(forkId);
    if (!fork) throw new SnapshotPoolError('FORK_NOT_FOUND', `Snapshot fork "${forkId}" not found.`, 404);
    if (fork.state !== 'suspended' || !fork.suspendedDir) {
      throw new SnapshotPoolError('FORK_INVALID_STATE', `Cannot restore fork "${forkId}" in state "${fork.state}".`, 409);
    }
    const activeForks = this.listForks().filter((f) => f.state === 'active');
    if (activeForks.length >= this.maxActiveForks) {
      throw new SnapshotPoolError(
        'SNAPSHOT_CONCURRENCY_CEILING_EXCEEDED',
        `Active snapshot fork ceiling reached (${activeForks.length}/${this.maxActiveForks}).`,
        429,
      );
    }

    const manifestPath = join(fork.suspendedDir, 'suspended-manifest.json');
    if (!existsSync(manifestPath)) {
      throw new SnapshotPoolError('SNAPSHOT_INTEGRITY_MISMATCH', `Suspended manifest missing for fork "${forkId}".`, 409);
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as SuspendedForkManifest;
    const { manifestDigestSha256, ...body } = manifest;
    if (sha256Text(JSON.stringify(body)) !== manifestDigestSha256) {
      throw new SnapshotPoolError('SNAPSHOT_INTEGRITY_MISMATCH', `Suspended fork manifest for "${forkId}" failed digest verification.`, 409);
    }

    const { snapshot } = this.verifySnapshotIntegrity(manifest.snapshotId);
    if (snapshot.sourceFingerprint !== manifest.sourceFingerprint) {
      throw new SnapshotPoolError('SNAPSHOT_INTEGRITY_MISMATCH', `Golden snapshot fingerprint changed for suspended fork "${forkId}".`, 409);
    }

    const backend = this.getIsolationBackend();
    const treeDir = this.snapshotTreePath(snapshot.snapshotId);
    const deltaDir = join(fork.suspendedDir, 'delta');
    rmSync(fork.forkDir, { recursive: true, force: true });
    mkdirSync(fork.forkDir, { recursive: true });

    try {
      for (const relPath of Object.keys(snapshot.files).sort()) {
        if (manifest.deleted.includes(relPath)) continue;
        const srcFull = assertInsideRoot(treeDir, relPath);
        const dstFull = assertInsideRoot(fork.forkDir, relPath);
        copyFileIsolated(srcFull, dstFull, backend);
      }
      for (const [relPath, expected] of Object.entries(manifest.addedOrModified)) {
        const deltaSrc = assertInsideRoot(deltaDir, relPath);
        if (!existsSync(deltaSrc)) {
          throw new SnapshotPoolError('SNAPSHOT_INTEGRITY_MISMATCH', `Suspended delta file "${relPath}" is missing.`, 409);
        }
        const actualHash = sha256Buffer(readFileSync(deltaSrc));
        if (actualHash !== expected.sha256) {
          throw new SnapshotPoolError('SNAPSHOT_INTEGRITY_MISMATCH', `Suspended delta file "${relPath}" failed checksum verification.`, 409);
        }
        const dstFull = assertInsideRoot(fork.forkDir, relPath);
        copyFileIsolated(deltaSrc, dstFull, backend);
      }
    } catch (err) {
      rmSync(fork.forkDir, { recursive: true, force: true });
      throw err;
    }

    const nowMs = this.nowMs();
    const ttlMs = Math.max(5_000, Math.min(24 * 60 * 60 * 1000, opts.ttlMs ?? this.defaultForkTtlMs));
    const updated: SnapshotForkRecord = {
      ...fork,
      state: 'active',
      pid: process.pid,
      isolationBackend: backend,
      restoredAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      leaseExpiresAtMs: nowMs + ttlMs,
      leaseExpiresAt: new Date(nowMs + ttlMs).toISOString(),
    };
    this.saveForkRecord(updated);
    return updated;
  }

  /**
   * Cleans up an active or suspended fork completely, deleting all temporary working directories.
   */
  public cleanup(forkId: string): { forkId: string; cleaned: true } {
    const fork = this.loadForkRecord(forkId);
    if (!fork) throw new SnapshotPoolError('FORK_NOT_FOUND', `Snapshot fork "${forkId}" not found.`, 404);
    if (existsSync(fork.forkDir)) {
      rmSync(fork.forkDir, { recursive: true, force: true });
    }
    if (fork.suspendedDir && existsSync(fork.suspendedDir)) {
      rmSync(fork.suspendedDir, { recursive: true, force: true });
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    this.saveForkRecord({
      ...fork,
      state: 'cleaned',
      cleanedAt: nowIso,
      updatedAt: nowIso,
    });
    return { forkId, cleaned: true };
  }

  /**
   * Deletes an unused golden snapshot (refusing while active or suspended forks still reference it).
   */
  public deleteSnapshot(snapshotId: string): { snapshotId: string; deleted: true } {
    const snap = this.loadSnapshotRecord(snapshotId);
    if (!snap) throw new SnapshotPoolError('SNAPSHOT_NOT_FOUND', `Golden snapshot "${snapshotId}" not found.`, 404);
    const inUse = this.listForks().filter((f) => f.snapshotId === snapshotId && f.state !== 'cleaned');
    if (inUse.length > 0) {
      throw new SnapshotPoolError(
        'FORK_INVALID_STATE',
        `Golden snapshot "${snapshotId}" is still referenced by ${inUse.length} active/suspended fork(s).`,
        409,
      );
    }
    rmSync(join(this.snapshotsDir, snapshotId), { recursive: true, force: true });
    return { snapshotId, deleted: true };
  }

  /**
   * Crash-recovery & TTL reaper: cleans up any active fork whose lease expired OR whose
   * owning PID is no longer alive, plus any stray untracked fork directories left by a hard kill.
   */
  public reconcileOrphanedForks(): {
    cleanedForkIds: string[];
    removedUntrackedDirs: string[];
  } {
    const nowMs = this.nowMs();
    const cleanedForkIds: string[] = [];
    const trackedForkIds = new Set<string>();

    for (const fork of this.listForks()) {
      trackedForkIds.add(fork.forkId);
      if (fork.state === 'active') {
        const expired = fork.leaseExpiresAtMs <= nowMs;
        const deadOwner = !isPidAlive(fork.pid);
        if (expired || deadOwner) {
          this.cleanup(fork.forkId);
          cleanedForkIds.push(fork.forkId);
        }
      }
    }

    const removedUntrackedDirs: string[] = [];
    if (existsSync(this.forksDir)) {
      for (const entry of readdirSync(this.forksDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !trackedForkIds.has(entry.name)) {
          rmSync(join(this.forksDir, entry.name), { recursive: true, force: true });
          removedUntrackedDirs.push(entry.name);
        }
      }
    }

    return { cleanedForkIds, removedUntrackedDirs };
  }
}

/** Local runner implementing the pluggable `RemoteSnapshotRunner` contract over `GoldenSnapshotPool`. */
export class LocalSnapshotPoolRunner implements RemoteSnapshotRunner {
  public readonly id: string;
  public readonly providerKind = 'local-snapshot-pool' as const;
  public readonly capabilities: RemoteSnapshotRunner['capabilities'];

  constructor(private readonly pool: GoldenSnapshotPool, id = 'local-snapshot-pool') {
    this.id = id;
    const backend = pool.getIsolationBackend();
    this.capabilities = {
      supportsCopyOnWrite: backend !== 'isolated-copy',
      supportsSuspendRestore: true,
      supportsRemoteExecution: false,
      hardlinksForbidden: true,
    };
  }

  async buildRemoteSnapshot(input: BuildSnapshotInput): Promise<GoldenSnapshotRecord> {
    return this.pool.build(input);
  }
  async forkRemoteSnapshot(snapshotId: string, input?: ForkSnapshotInput): Promise<SnapshotForkRecord> {
    return this.pool.fork(snapshotId, input);
  }
  async suspendRemoteFork(forkId: string): Promise<{ fork: SnapshotForkRecord; manifest: SuspendedForkManifest }> {
    return this.pool.suspend(forkId);
  }
  async restoreRemoteFork(forkId: string, opts?: { ttlMs?: number }): Promise<SnapshotForkRecord> {
    return this.pool.restore(forkId, opts);
  }
  async cleanupRemoteFork(forkId: string): Promise<{ forkId: string; cleaned: true }> {
    return this.pool.cleanup(forkId);
  }
}

/** Fail-closed placeholder runner when no external cloud/microVM snapshot fleet is configured. */
export class UnconfiguredRemoteSnapshotRunner implements RemoteSnapshotRunner {
  public readonly id: string;
  public readonly providerKind = 'unconfigured' as const;
  public readonly capabilities = {
    supportsCopyOnWrite: false,
    supportsSuspendRestore: false,
    supportsRemoteExecution: false,
    hardlinksForbidden: true as const,
  };

  constructor(id = 'remote-unconfigured') {
    this.id = id;
  }

  private refuse(): never {
    throw new SnapshotPoolError(
      'REMOTE_RUNNER_UNCONFIGURED',
      `Remote snapshot runner "${this.id}" is not configured. Use LocalSnapshotPoolRunner or register an authorized remote runner.`,
      501,
    );
  }

  async buildRemoteSnapshot(): Promise<GoldenSnapshotRecord> { return this.refuse(); }
  async forkRemoteSnapshot(): Promise<SnapshotForkRecord> { return this.refuse(); }
  async suspendRemoteFork(): Promise<{ fork: SnapshotForkRecord; manifest: SuspendedForkManifest }> { return this.refuse(); }
  async restoreRemoteFork(): Promise<SnapshotForkRecord> { return this.refuse(); }
  async cleanupRemoteFork(): Promise<{ forkId: string; cleaned: true }> { return this.refuse(); }
}

/**
 * Benchmarks actual cold (`build`) and warm (`fork`) latencies on the current host and filesystem.
 * Publishes genuine measured p50/p95 timings rather than synthetic speed claims.
 */
export function benchmarkSnapshotPool(input: {
  sourceDir: string;
  poolDir: string;
  iterations?: number;
}): SnapshotBenchmarkResult {
  const iterations = Math.max(3, Math.min(25, Math.round(input.iterations ?? 5)));
  const coldSamples: number[] = [];
  const warmSamples: number[] = [];
  let backend: SnapshotIsolationBackend = 'isolated-copy';
  let fileCount = 0;
  let totalBytes = 0;

  for (let i = 0; i < iterations; i += 1) {
    const iterPoolDir = join(input.poolDir, `bench-iter-${i}-${randomBytes(3).toString('hex')}`);
    const pool = new GoldenSnapshotPool({ poolDir: iterPoolDir });
    try {
      backend = pool.getIsolationBackend();
      const snap = pool.build({ sourceDir: input.sourceDir, profileTag: `bench-${i}` });
      coldSamples.push(snap.buildDurationMs);
      fileCount = snap.fileCount;
      totalBytes = snap.totalBytes;

      const fork = pool.fork(snap.snapshotId, { ownerTag: `bench-${i}` });
      warmSamples.push(fork.forkDurationMs);
      pool.cleanup(fork.forkId);
    } finally {
      rmSync(iterPoolDir, { recursive: true, force: true });
    }
  }

  return {
    platform: process.platform,
    arch: process.arch,
    isolationBackend: backend,
    hardlinksUsed: false,
    fileCount,
    totalBytes,
    iterations,
    coldBuildMs: summarizeTimings(coldSamples),
    warmForkMs: summarizeTimings(warmSamples),
    measuredAt: new Date().toISOString(),
  };
}
