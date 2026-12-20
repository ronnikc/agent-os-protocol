// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Explicit import of an externally trained adapter as a Forge promotion candidate
 * (`@agent-os/forge`, Sprint 37.4.0 fix wave: the Colab / Kaggle notebook round trip).
 *
 * A copied folder is never trusted. `scanForgeImportSource` walks the adapter directory with
 * `lstat` only and refuses symlinks (and Windows junctions), hard links, special files, unsafe
 * names, anything that resolves outside the folder, pickle weight formats and oversized input; it
 * requires a PEFT adapter (`adapter_config.json` + a structurally valid `adapter_model.safetensors`).
 * `copyForgeImportFiles` copies exactly the scanned files into Forge-managed storage through
 * `O_NOFOLLOW` descriptors, re-checking each file's identity and size and hashing the bytes it
 * writes, so the recorded SHA-256 of every file is the SHA-256 of what Forge stored.
 * `verifyForgeImportedArtifactSync` re-hashes the stored copy against that record (evaluation and
 * promotion call it; any difference invalidates the candidate).
 *
 * Records (`agent-os-forge-import/1`) live in the service state directory, one JSON file per
 * candidate, each sealed with a digest over its canonical JSON.
 */

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ForgeError } from './forge-errors.js';
import { atomicWriteFile, canonicalJson, readFileCapped, sha256Hex, workspacesEqual } from './forge-paths.js';
import { computeDirectoryDigest } from './uv-worker-runner.js';

export const FORGE_IMPORT_INVALID_SOURCE_CODE = 'FORGE_IMPORT_INVALID_SOURCE' as const;
export const FORGE_IMPORT_SYMLINK_REFUSED_CODE = 'FORGE_IMPORT_SYMLINK_REFUSED' as const;
export const FORGE_IMPORT_PATH_ESCAPE_CODE = 'FORGE_IMPORT_PATH_ESCAPE' as const;
export const FORGE_IMPORT_TOO_LARGE_CODE = 'FORGE_IMPORT_TOO_LARGE' as const;
export const FORGE_IMPORT_UNSAFE_FORMAT_CODE = 'FORGE_IMPORT_UNSAFE_FORMAT' as const;
export const FORGE_IMPORT_NOT_AN_ADAPTER_CODE = 'FORGE_IMPORT_NOT_AN_ADAPTER' as const;
export const FORGE_IMPORT_SOURCE_CHANGED_CODE = 'FORGE_IMPORT_SOURCE_CHANGED' as const;
export const FORGE_IMPORT_PROVENANCE_MISMATCH_CODE = 'FORGE_IMPORT_PROVENANCE_MISMATCH' as const;
export const FORGE_IMPORT_NOTEBOOK_NOT_FOUND_CODE = 'FORGE_IMPORT_NOTEBOOK_NOT_FOUND' as const;
export const FORGE_IMPORT_NOT_FOUND_CODE = 'FORGE_IMPORT_NOT_FOUND' as const;
export const FORGE_IMPORT_RECORD_TAMPERED_CODE = 'FORGE_IMPORT_RECORD_TAMPERED' as const;
export const FORGE_IMPORT_ARTIFACT_CHANGED_CODE = 'FORGE_IMPORT_ARTIFACT_CHANGED' as const;
export const FORGE_IMPORT_INVALIDATED_CODE = 'FORGE_IMPORT_INVALIDATED' as const;
export const FORGE_IMPORT_REQUALIFICATION_REQUIRED_CODE = 'FORGE_IMPORT_REQUALIFICATION_REQUIRED' as const;
export const FORGE_IMPORT_ENDPOINT_UNVERIFIED_CODE = 'FORGE_IMPORT_ENDPOINT_UNVERIFIED' as const;
export const FORGE_IMPORT_EVALUATION_STALE_CODE = 'FORGE_IMPORT_EVALUATION_STALE' as const;
export const FORGE_IMPORT_MERGE_UNSUPPORTED_CODE = 'FORGE_IMPORT_MERGE_UNSUPPORTED' as const;

export const FORGE_IMPORT_RECORD_SCHEMA = 'agent-os-forge-import/1' as const;
export const FORGE_IMPORT_RUN_ID_PATTERN = /^imp_[0-9a-f]{24}$/;

export function isForgeImportRunId(id: unknown): id is string {
  return typeof id === 'string' && FORGE_IMPORT_RUN_ID_PATTERN.test(id);
}

export function newForgeImportRunId(): string {
  return `imp_${randomBytes(12).toString('hex')}`;
}

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

export interface ForgeImportLimits {
  /** Files copied (excluded trainer bookkeeping does not count). */
  maxFiles: number;
  /** Total bytes copied. */
  maxTotalBytes: number;
  /** Directory nesting below the adapter folder. */
  maxDepth: number;
}

export const FORGE_IMPORT_DEFAULT_LIMITS: Readonly<ForgeImportLimits> = {
  maxFiles: 256,
  maxTotalBytes: 8 * 1024 * 1024 * 1024,
  maxDepth: 6,
};

/** `AGENT_OS_FORGE_IMPORT_MAX_BYTES` / `AGENT_OS_FORGE_IMPORT_MAX_FILES` override the defaults. */
export function forgeImportLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): ForgeImportLimits {
  const num = (raw: string | undefined, fallback: number, max: number): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 && n <= max ? n : fallback;
  };
  return {
    maxFiles: num(env.AGENT_OS_FORGE_IMPORT_MAX_FILES, FORGE_IMPORT_DEFAULT_LIMITS.maxFiles, 20_000),
    maxTotalBytes: num(env.AGENT_OS_FORGE_IMPORT_MAX_BYTES, FORGE_IMPORT_DEFAULT_LIMITS.maxTotalBytes, 512 * 1024 * 1024 * 1024),
    maxDepth: FORGE_IMPORT_DEFAULT_LIMITS.maxDepth,
  };
}

// ---------------------------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------------------------

/** One path segment: no separators, no `..`, no leading dot (hidden entries are excluded first). */
const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._+ -]{0,199}$/;
/** Python pickle-based weight / state formats: loading them executes code. */
const PICKLE_EXT = /\.(?:bin|pt|pth|pkl|pickle|ckpt|joblib)$/i;
/** Trainer bookkeeping `trainer.save_model(out_dir)` leaves next to the adapter (never imported). */
const EXCLUDED_TOP_LEVEL_DIRS = /^(?:checkpoint-\d+|runs|wandb|\.ipynb_checkpoints)$/;
const EXCLUDED_TOP_LEVEL_FILES = new Set(['training_args.bin']);
const MAX_ADAPTER_CONFIG_BYTES = 1024 * 1024;
const MAX_SAFETENSORS_HEADER_BYTES = 100 * 1024 * 1024;
const O_NOFOLLOW: number = (fsConstants as Record<string, number>).O_NOFOLLOW ?? 0;

export interface ForgeImportScannedFile {
  /** POSIX relative path inside the adapter folder. */
  path: string;
  abs: string;
  size: number;
  dev: number;
  ino: number;
}

export interface ForgeImportScan {
  /** Realpath of the adapter folder. */
  root: string;
  files: ForgeImportScannedFile[];
  /** Relative paths skipped as trainer bookkeeping or hidden entries (never read). */
  excluded: string[];
  totalBytes: number;
  adapterConfig: { peftType?: string; baseModelNameOrPath?: string; rank?: number; targetModules?: string[] };
  safetensors: { tensorCount: number };
}

function importError(code: string, message: string, status: number): ForgeError {
  return new ForgeError(code, message, status);
}

function isWithinRoot(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Validates and inventories an adapter folder without reading file contents beyond the adapter
 * config and the safetensors header. Throws a typed `ForgeError` on the first problem.
 */
export function scanForgeImportSource(sourceDir: unknown, limits: ForgeImportLimits = FORGE_IMPORT_DEFAULT_LIMITS): ForgeImportScan {
  if (typeof sourceDir !== 'string' || !sourceDir.trim() || sourceDir.length > 4096 || sourceDir.includes('\0')) {
    throw importError(FORGE_IMPORT_INVALID_SOURCE_CODE, 'adapterDir must be a path to the adapter folder.', 400);
  }
  if (!isAbsolute(sourceDir)) {
    throw importError(FORGE_IMPORT_INVALID_SOURCE_CODE, 'adapterDir must be an absolute path.', 400);
  }
  const given = resolve(sourceDir);
  let top;
  try {
    top = lstatSync(given);
  } catch {
    throw importError(FORGE_IMPORT_INVALID_SOURCE_CODE, `The adapter folder does not exist: ${given}`, 400);
  }
  if (top.isSymbolicLink()) {
    throw importError(FORGE_IMPORT_SYMLINK_REFUSED_CODE, 'The adapter folder is a symlink (or junction); pass the real folder.', 400);
  }
  if (!top.isDirectory()) throw importError(FORGE_IMPORT_INVALID_SOURCE_CODE, 'adapterDir is not a directory.', 400);
  const root = realpathSync(given);

  const files: ForgeImportScannedFile[] = [];
  const excluded: string[] = [];
  let totalBytes = 0;
  const walk = (abs: string, relSegs: string[]): void => {
    if (relSegs.length > limits.maxDepth) {
      throw importError(FORGE_IMPORT_TOO_LARGE_CODE, `The adapter folder nests deeper than ${limits.maxDepth} levels.`, 413);
    }
    const names = readdirSync(abs).sort();
    for (const name of names) {
      const rel = [...relSegs, name].join('/');
      const p = join(abs, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        throw importError(FORGE_IMPORT_SYMLINK_REFUSED_CODE, `Refused symlink (or junction) in the adapter folder: ${rel}`, 400);
      }
      const topLevel = relSegs.length === 0;
      if (name.startsWith('.') || (topLevel && st.isDirectory() && EXCLUDED_TOP_LEVEL_DIRS.test(name)) || (topLevel && st.isFile() && EXCLUDED_TOP_LEVEL_FILES.has(name))) {
        excluded.push(st.isDirectory() ? `${rel}/` : rel);
        continue;
      }
      if (!SAFE_SEGMENT.test(name) || name.includes('..')) {
        throw importError(FORGE_IMPORT_INVALID_SOURCE_CODE, `Refused unsafe file name in the adapter folder: ${JSON.stringify(rel.slice(0, 120))}`, 400);
      }
      // Defense in depth: nothing may resolve outside the folder (bind mounts, reparse points).
      const real = realpathSync(p);
      if (!isWithinRoot(root, real)) {
        throw importError(FORGE_IMPORT_PATH_ESCAPE_CODE, `Refused path that resolves outside the adapter folder: ${rel}`, 400);
      }
      if (st.isDirectory()) {
        walk(p, [...relSegs, name]);
        continue;
      }
      if (!st.isFile()) {
        throw importError(FORGE_IMPORT_INVALID_SOURCE_CODE, `Refused special file (device, FIFO or socket) in the adapter folder: ${rel}`, 400);
      }
      if (st.nlink > 1) {
        throw importError(FORGE_IMPORT_PATH_ESCAPE_CODE, `Refused hard-linked file (its data lives outside the folder too): ${rel}`, 400);
      }
      if (PICKLE_EXT.test(name)) {
        throw importError(
          FORGE_IMPORT_UNSAFE_FORMAT_CODE,
          `Refused pickle-format file ${rel}: loading it would execute code. Save the adapter as safetensors (trainer.save_model / save_pretrained default).`,
          400,
        );
      }
      totalBytes += st.size;
      files.push({ path: rel, abs: p, size: st.size, dev: st.dev, ino: st.ino });
      if (files.length > limits.maxFiles) {
        throw importError(FORGE_IMPORT_TOO_LARGE_CODE, `The adapter folder has more than ${limits.maxFiles} files (AGENT_OS_FORGE_IMPORT_MAX_FILES).`, 413);
      }
      if (totalBytes > limits.maxTotalBytes) {
        throw importError(
          FORGE_IMPORT_TOO_LARGE_CODE,
          `The adapter folder exceeds ${limits.maxTotalBytes} bytes (AGENT_OS_FORGE_IMPORT_MAX_BYTES).`,
          413,
        );
      }
    }
  };
  walk(root, []);

  const byPath = new Map(files.map((f) => [f.path, f]));
  const config = byPath.get('adapter_config.json');
  const weights = byPath.get('adapter_model.safetensors');
  if (!config || !weights) {
    throw importError(
      FORGE_IMPORT_NOT_AN_ADAPTER_CODE,
      'Not a PEFT adapter folder: adapter_config.json and adapter_model.safetensors are required at its top level.',
      400,
    );
  }
  return { root, files, excluded, totalBytes, adapterConfig: readAdapterConfig(config.abs), safetensors: readSafetensorsHeader(weights.abs, weights.size) };
}

function readAdapterConfig(path: string): ForgeImportScan['adapterConfig'] {
  const res = readFileCapped(path, MAX_ADAPTER_CONFIG_BYTES);
  if (!res.ok) throw importError(FORGE_IMPORT_NOT_AN_ADAPTER_CODE, `adapter_config.json is unreadable (${res.reason}).`, 400);
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.data.toString('utf8'));
  } catch {
    throw importError(FORGE_IMPORT_NOT_AN_ADAPTER_CODE, 'adapter_config.json is not valid JSON.', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw importError(FORGE_IMPORT_NOT_AN_ADAPTER_CODE, 'adapter_config.json must be a JSON object.', 400);
  }
  const o = parsed as Record<string, unknown>;
  const targets = Array.isArray(o.target_modules) ? o.target_modules.filter((t): t is string => typeof t === 'string').slice(0, 64) : undefined;
  return {
    ...(typeof o.peft_type === 'string' ? { peftType: o.peft_type.slice(0, 64) } : {}),
    ...(typeof o.base_model_name_or_path === 'string' ? { baseModelNameOrPath: o.base_model_name_or_path.slice(0, 512) } : {}),
    ...(typeof o.r === 'number' && Number.isFinite(o.r) ? { rank: o.r } : {}),
    ...(targets ? { targetModules: targets } : {}),
  };
}

/** Structural check of a safetensors file: u64 header length, JSON header, in-bounds tensor offsets. */
function readSafetensorsHeader(path: string, size: number): ForgeImportScan['safetensors'] {
  const bad = (why: string): ForgeError => importError(FORGE_IMPORT_NOT_AN_ADAPTER_CODE, `adapter_model.safetensors is not a valid safetensors file (${why}).`, 400);
  if (size < 8) throw bad('too short');
  const fd = openSync(path, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const lenBuf = Buffer.alloc(8);
    if (readSync(fd, lenBuf, 0, 8, 0) !== 8) throw bad('short header');
    const headerLen = lenBuf.readBigUInt64LE(0);
    if (headerLen < 2n || headerLen > BigInt(Math.min(MAX_SAFETENSORS_HEADER_BYTES, size - 8))) throw bad('header length out of range');
    const n = Number(headerLen);
    const header = Buffer.alloc(n);
    let read = 0;
    while (read < n) {
      const got = readSync(fd, header, read, n - read, 8 + read);
      if (got <= 0) break;
      read += got;
    }
    if (read !== n) throw bad('truncated header');
    let parsed: unknown;
    try {
      parsed = JSON.parse(header.toString('utf8'));
    } catch {
      throw bad('header is not JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw bad('header is not an object');
    const dataLen = size - 8 - n;
    let tensorCount = 0;
    for (const [name, spec] of Object.entries(parsed as Record<string, unknown>)) {
      if (name === '__metadata__') continue;
      const s = spec as { dtype?: unknown; shape?: unknown; data_offsets?: unknown } | null;
      const offs = s?.data_offsets;
      if (
        !s ||
        typeof s.dtype !== 'string' ||
        !Array.isArray(s.shape) ||
        s.shape.length === 0 ||
        !s.shape.every((d) => Number.isSafeInteger(d) && (d as number) > 0) ||
        !Array.isArray(offs) ||
        offs.length !== 2 ||
        !offs.every((x) => Number.isSafeInteger(x) && (x as number) >= 0) ||
        (offs[0] as number) > (offs[1] as number) ||
        (offs[1] as number) > dataLen
      ) {
        throw bad(`tensor ${JSON.stringify(name.slice(0, 80))} has an invalid spec`);
      }
      tensorCount++;
    }
    if (tensorCount === 0) throw bad('no tensors');
    return { tensorCount };
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------------------------
// Copy + verify
// ---------------------------------------------------------------------------------------------

export interface ForgeImportedFile {
  /** POSIX relative path inside the stored artifact directory. */
  path: string;
  size: number;
  sha256: string;
}

/** Directory digest from a file list (same formula as `computeDirectoryDigest`). */
export function forgeImportDirectoryDigest(files: readonly ForgeImportedFile[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const outer = createHash('sha256');
  for (const f of sorted) outer.update(`${f.path}\0${f.sha256}\n`);
  return outer.digest('hex');
}

/**
 * Copies the scanned files into `destDir` (which must not exist yet). Each source is opened with
 * `O_NOFOLLOW` and must still be the same inode and size the scan saw; the SHA-256 is computed
 * over the bytes written. On any failure the partial copy is removed.
 */
export async function copyForgeImportFiles(
  scan: ForgeImportScan,
  destDir: string,
): Promise<{ files: ForgeImportedFile[]; artifactDigest: string }> {
  if (existsSync(destDir)) throw importError(FORGE_IMPORT_INVALID_SOURCE_CODE, 'The import destination already exists.', 409);
  await mkdir(destDir, { recursive: true, mode: 0o700 });
  const out: ForgeImportedFile[] = [];
  try {
    for (const f of scan.files) {
      const target = join(destDir, ...f.path.split('/'));
      if (!isWithinRoot(resolve(destDir), resolve(target))) {
        throw importError(FORGE_IMPORT_PATH_ESCAPE_CODE, `Refused destination outside Forge storage: ${f.path}`, 400);
      }
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const src = await open(f.abs, fsConstants.O_RDONLY | O_NOFOLLOW).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ELOOP' || err.code === 'EMLINK') {
          throw importError(FORGE_IMPORT_SYMLINK_REFUSED_CODE, `${f.path} became a symlink during the import.`, 400);
        }
        throw importError(FORGE_IMPORT_SOURCE_CHANGED_CODE, `${f.path} is no longer readable (${err.code ?? err.message}).`, 409);
      });
      const dst = await open(target, 'wx', 0o600);
      try {
        const st = await src.stat();
        if (!st.isFile() || st.size !== f.size || st.ino !== f.ino || st.dev !== f.dev) {
          throw importError(FORGE_IMPORT_SOURCE_CHANGED_CODE, `${f.path} changed while it was being imported; nothing was imported.`, 409);
        }
        const hash = createHash('sha256');
        const buf = Buffer.alloc(1024 * 1024);
        let total = 0;
        for (;;) {
          const { bytesRead } = await src.read(buf, 0, buf.length, null);
          if (bytesRead <= 0) break;
          total += bytesRead;
          if (total > f.size) break;
          hash.update(buf.subarray(0, bytesRead));
          await dst.write(buf, 0, bytesRead);
        }
        if (total !== f.size) {
          throw importError(FORGE_IMPORT_SOURCE_CHANGED_CODE, `${f.path} changed size while it was being imported; nothing was imported.`, 409);
        }
        await dst.sync();
        out.push({ path: f.path, size: f.size, sha256: hash.digest('hex') });
      } finally {
        await src.close();
        await dst.close();
      }
    }
    const artifactDigest = forgeImportDirectoryDigest(out);
    // The stored copy must hash to what was recorded while writing it.
    const check = await verifyForgeImportedArtifact(destDir, out);
    if (!check.ok || (await computeDirectoryDigest(destDir)) !== artifactDigest) {
      throw importError(FORGE_IMPORT_SOURCE_CHANGED_CODE, `The stored copy does not match what was written: ${check.problems.join('; ')}`, 409);
    }
    return { files: out, artifactDigest };
  } catch (err) {
    rmSync(destDir, { recursive: true, force: true });
    throw err;
  }
}

function hashFileSync(path: string): { sha256: string; size: number } {
  const fd = openSync(path, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    const hash = createHash('sha256');
    const buf = Buffer.alloc(4 * 1024 * 1024);
    let size = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      size += n;
      hash.update(buf.subarray(0, n));
    }
    return { sha256: hash.digest('hex'), size };
  } finally {
    closeSync(fd);
  }
}

async function hashFile(path: string): Promise<{ sha256: string; size: number }> {
  const fh = await open(path, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error('not a regular file');
    const hash = createHash('sha256');
    const buf = Buffer.alloc(4 * 1024 * 1024);
    let size = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      size += bytesRead;
      hash.update(buf.subarray(0, bytesRead));
    }
    return { sha256: hash.digest('hex'), size };
  } finally {
    await fh.close();
  }
}

/**
 * Asynchronous {@link verifyForgeImportedArtifactSync}: same checks, but the file reads yield to the
 * event loop between chunks, so re-hashing a multi-GB adapter never stalls the Panel (Take Over, the
 * kill switch and every other route keep answering while it runs). Every Panel path uses this one.
 */
export async function verifyForgeImportedArtifact(
  dir: string,
  files: readonly ForgeImportedFile[],
): Promise<{ ok: boolean; problems: string[]; artifactDigest: string | null }> {
  return verifyForgeImportedArtifactWith(dir, files, hashFile);
}

/**
 * Re-hashes a stored artifact directory against its import record: the exact same set of files,
 * sizes and SHA-256 digests, no symlinks or special files. Synchronous so promotion (a synchronous
 * gate) can re-check at activation time.
 */
export function verifyForgeImportedArtifactSync(
  dir: string,
  files: readonly ForgeImportedFile[],
): { ok: boolean; problems: string[]; artifactDigest: string | null } {
  const res = verifyForgeImportedArtifactWith(dir, files, hashFileSync);
  if (res instanceof Promise) throw new Error('unreachable: synchronous hasher returned a promise');
  return res;
}

type ForgeImportVerifyResult = { ok: boolean; problems: string[]; artifactDigest: string | null };

/** Shared verification: synchronous when `hasher` is, otherwise a promise. */
function verifyForgeImportedArtifactWith(
  dir: string,
  files: readonly ForgeImportedFile[],
  hasher: (path: string) => { sha256: string; size: number },
): ForgeImportVerifyResult;
function verifyForgeImportedArtifactWith(
  dir: string,
  files: readonly ForgeImportedFile[],
  hasher: (path: string) => Promise<{ sha256: string; size: number }>,
): Promise<ForgeImportVerifyResult>;
function verifyForgeImportedArtifactWith(
  dir: string,
  files: readonly ForgeImportedFile[],
  hasher: (path: string) => { sha256: string; size: number } | Promise<{ sha256: string; size: number }>,
): ForgeImportVerifyResult | Promise<ForgeImportVerifyResult> {
  const problems: string[] = [];
  const found = new Map<string, string>();
  let root: string;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, problems: ['the artifact directory is not a directory'], artifactDigest: null };
    root = resolve(dir);
  } catch {
    return { ok: false, problems: ['the artifact directory is missing'], artifactDigest: null };
  }
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const p = join(abs, entry.name);
      const rel = relative(root, p).split(sep).join('/');
      if (entry.isSymbolicLink()) problems.push(`${rel} is a symlink`);
      else if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) found.set(rel, p);
      else problems.push(`${rel} is a special file`);
    }
  };
  try {
    walk(root);
  } catch (err) {
    problems.push(`unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const expected = new Map(files.map((f) => [f.path, f]));
  for (const rel of found.keys()) if (!expected.has(rel)) problems.push(`${rel} was added`);
  const actual: ForgeImportedFile[] = [];
  const record = (f: ForgeImportedFile, h: { sha256: string; size: number }): void => {
    if (h.size !== f.size) problems.push(`${f.path} size ${h.size} != recorded ${f.size}`);
    else if (h.sha256 !== f.sha256) problems.push(`${f.path} sha256 ${h.sha256} != recorded ${f.sha256}`);
    actual.push({ path: f.path, size: h.size, sha256: h.sha256 });
  };
  const unreadable = (f: ForgeImportedFile, err: unknown): void => {
    problems.push(`${f.path} unreadable (${err instanceof Error ? err.message : String(err)})`);
  };
  const finish = (): ForgeImportVerifyResult => ({
    ok: problems.length === 0,
    problems,
    artifactDigest: problems.length === 0 ? forgeImportDirectoryDigest(actual) : null,
  });
  const present = files.filter((f) => {
    if (found.has(f.path)) return true;
    problems.push(`${f.path} is missing`);
    return false;
  });
  let pending: Promise<void> | null = null;
  for (const f of present) {
    const p = found.get(f.path)!;
    if (pending) {
      pending = pending.then(async () => {
        try {
          record(f, await hasher(p));
        } catch (err) {
          unreadable(f, err);
        }
      });
      continue;
    }
    try {
      const h = hasher(p);
      if (h instanceof Promise) {
        pending = h.then((v) => record(f, v), (err) => unreadable(f, err));
      } else {
        record(f, h);
      }
    } catch (err) {
      unreadable(f, err);
    }
  }
  return pending ? pending.then(finish) : finish();
}

// ---------------------------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------------------------

export type ForgeImportStage = 'imported' | 'requalified' | 'evaluated' | 'promoted' | 'invalidated';

export interface ForgeImportNotebookProvenance {
  /** Stored export file name under `.agent-os/forge/notebooks/` (the export id). */
  filename: string;
  sha256: string;
  target: string;
  mode: string;
  recipe: string;
  baseModel: string;
  datasetId?: string;
  manifestDigest?: string;
  split?: string;
}

export interface ForgeImportedCandidate {
  schema: typeof FORGE_IMPORT_RECORD_SCHEMA;
  runId: string;
  /** Never trained by this Forge: imported from an external run (notebook, another machine). */
  origin: 'imported';
  /** Artifact availability, in the run vocabulary evaluation and promotion use. */
  status: 'completed';
  stage: ForgeImportStage;
  workspaceDir: string;
  baseModel: string;
  /** The dataset lineage the importer claims (verified against the notebook export when one is given). */
  datasetId: string;
  manifestDigest: string;
  lineage: { claimedBy: 'importer'; verifiedAgainstNotebookExport: boolean };
  notebookExport?: ForgeImportNotebookProvenance;
  importedBy: { user: string; via: 'panel' | 'cli' };
  importedAt: string;
  source: { path: string; fileCount: number; totalBytes: number; excluded: string[] };
  adapterConfig: ForgeImportScan['adapterConfig'];
  safetensors: ForgeImportScan['safetensors'];
  /** `<workspace>/.agent-os/forge/imports/<runId>` and its `artifact/` copy. */
  importDir: string;
  artifactDir: string;
  files: ForgeImportedFile[];
  artifactDigest: string;
  requalification?: {
    reportId: string;
    storedAt: string;
    modelId: string;
    backend: string;
    passedTasks: number;
    totalTasks: number;
    qualified: boolean;
    endpointIdentity: { kind: string; serverId?: string; reason?: string };
    artifactDigest: string;
  };
  evaluations: Array<{ evalReportId: string; reportDigest: string; artifactDigest: string; evaluatedAt: string }>;
  promotedGenerationId?: string;
  invalidation?: { at: string; code: string; detail: string };
  updatedAt: string;
  /** sha256 of the canonical JSON of every other field. */
  recordDigest: string;
}

function sealRecord(rec: Omit<ForgeImportedCandidate, 'recordDigest'>): ForgeImportedCandidate {
  return { ...rec, recordDigest: sha256Hex(canonicalJson(rec)) };
}

/** Verifies a package manifest's SHA-256 `manifestChecksum` over its canonical JSON body. */
export function verifyForgePackageManifestChecksum(manifest: Record<string, unknown>): boolean {
  const { manifestChecksum, ...rest } = manifest;
  if (typeof manifestChecksum !== 'string' || !/^[0-9a-f]{64}$/.test(manifestChecksum)) return false;
  return sha256Hex(canonicalJson(rest)) === manifestChecksum;
}

/**
 * Removes incomplete `<workspace>/.agent-os/forge/imports/<imp_id>` staging directories that have
 * no committed record in `activeRunIds`. Returns the removed directory names.
 */
export function cleanupStaleForgeImportStaging(importsRootDir: string, activeRunIds: ReadonlySet<string>): string[] {
  if (!existsSync(importsRootDir)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(importsRootDir)) {
    if (!isForgeImportRunId(name)) continue;
    if (activeRunIds.has(name)) continue;
    rmSync(join(importsRootDir, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/** File-backed store: `<dir>/<runId>.json`, sealed with `recordDigest`. */
export class ForgeImportStore {
  constructor(private readonly dir: string) {}

  private file(runId: string): string {
    if (!isForgeImportRunId(runId)) throw importError(FORGE_IMPORT_NOT_FOUND_CODE, `Imported candidate '${String(runId).slice(0, 80)}' not found.`, 404);
    return join(this.dir, `${runId}.json`);
  }

  put(rec: Omit<ForgeImportedCandidate, 'recordDigest' | 'updatedAt'>): ForgeImportedCandidate {
    const sealed = sealRecord({ ...rec, updatedAt: new Date().toISOString() });
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    atomicWriteFile(this.file(rec.runId), `${JSON.stringify(sealed, null, 2)}\n`);
    return sealed;
  }

  get(runId: string): ForgeImportedCandidate | null {
    const path = this.file(runId);
    const res = readFileCapped(path, 8 * 1024 * 1024);
    if (!res.ok) return null;
    let parsed: ForgeImportedCandidate;
    try {
      parsed = JSON.parse(res.data.toString('utf8')) as ForgeImportedCandidate;
    } catch {
      throw importError(FORGE_IMPORT_RECORD_TAMPERED_CODE, `Import record '${runId}' is not valid JSON.`, 409);
    }
    const { recordDigest, ...rest } = parsed;
    if (
      !parsed ||
      parsed.schema !== FORGE_IMPORT_RECORD_SCHEMA ||
      parsed.runId !== runId ||
      parsed.origin !== 'imported' ||
      recordDigest !== sha256Hex(canonicalJson(rest))
    ) {
      throw importError(FORGE_IMPORT_RECORD_TAMPERED_CODE, `Import record '${runId}' failed its integrity check.`, 409);
    }
    return parsed;
  }

  require(runId: string): ForgeImportedCandidate {
    const rec = this.get(runId);
    if (!rec) throw importError(FORGE_IMPORT_NOT_FOUND_CODE, `Imported candidate '${runId}' not found.`, 404);
    return rec;
  }

  update(runId: string, patch: (rec: ForgeImportedCandidate) => Partial<Omit<ForgeImportedCandidate, 'recordDigest' | 'runId' | 'schema' | 'origin'>>): ForgeImportedCandidate {
    const current = this.require(runId);
    const { recordDigest: _old, ...rest } = current;
    return this.put({ ...rest, ...patch(current) });
  }

  list(workspaceDir?: string): ForgeImportedCandidate[] {
    if (!existsSync(this.dir)) return [];
    const out: ForgeImportedCandidate[] = [];
    for (const name of readdirSync(this.dir)) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!isForgeImportRunId(id)) continue;
      try {
        const rec = this.get(id);
        if (rec && (workspaceDir === undefined || workspacesEqual(resolve(rec.workspaceDir), resolve(workspaceDir)))) out.push(rec);
      } catch {
        // a tampered record is reported by get(); listings skip it
      }
    }
    return out.sort((a, b) => b.importedAt.localeCompare(a.importedAt));
  }
}
