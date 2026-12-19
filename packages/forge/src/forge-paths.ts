// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Forge workspace path containment, dataset-id validation, canonical hashing, and
 * TOCTOU-safe file IO helpers (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Every Forge artifact lives strictly under `<workspaceDir>/.agent-os/forge/`. Any value
 * that becomes a path segment (dataset ids, notebook filenames) is validated against a
 * strict allowlist, and the resolved real path (realpath of the nearest existing
 * ancestor) must stay under the real Forge root, which itself must stay inside the
 * real workspace (a `.agent-os` or `.agent-os/forge` symlink escaping it is refused).
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ForgeError } from './forge-errors.js';

export const FORGE_PATH_TRAVERSAL_CODE = 'FORGE_PATH_TRAVERSAL_BLOCKED' as const;
export const FORGE_INVALID_DATASET_ID_CODE = 'FORGE_INVALID_DATASET_ID' as const;

/** Dataset ids become a single directory name under `.agent-os/forge/datasets/`. */
export const FORGE_DATASET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Throws `FORGE_INVALID_DATASET_ID` unless `datasetId` is a safe single path segment. */
export function assertValidDatasetId(datasetId: unknown): asserts datasetId is string {
  if (
    typeof datasetId !== 'string' ||
    !FORGE_DATASET_ID_PATTERN.test(datasetId) ||
    datasetId.includes('..')
  ) {
    throw new ForgeError(
      FORGE_INVALID_DATASET_ID_CODE,
      `Invalid Forge datasetId ${JSON.stringify(String(datasetId).slice(0, 80))}: expected 1-64 chars of [A-Za-z0-9._-], starting alphanumeric, without '..'.`,
      400,
    );
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  const h = createHash('sha256');
  if (typeof data === 'string') h.update(data, 'utf8');
  else h.update(data);
  return h.digest('hex');
}

/** Deterministic JSON: object keys sorted recursively, `undefined` members omitted. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : sortKeysDeep(v)));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      out[key] = sortKeysDeep(v);
    }
    return out;
  }
  return value;
}

export function isCaseInsensitivePlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

/**
 * Normalizes a workspace directory into a comparison key: resolved, trailing separators
 * stripped, forward slashes, and case-folded only on case-insensitive platforms.
 */
export function normalizeWorkspaceKey(dir: string, platform: NodeJS.Platform = process.platform): string {
  let p = resolve(String(dir)).replace(/\\/g, '/');
  while (p.length > 1 && p.endsWith('/') && !/^[A-Za-z]:\/$/.test(p)) p = p.slice(0, -1);
  return isCaseInsensitivePlatform(platform) ? p.toLowerCase() : p;
}

export function workspacesEqual(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return normalizeWorkspaceKey(a, platform) === normalizeWorkspaceKey(b, platform);
}

function isWithin(baseReal: string, candidateReal: string): boolean {
  const ci = isCaseInsensitivePlatform();
  const base = ci ? baseReal.toLowerCase() : baseReal;
  const cand = ci ? candidateReal.toLowerCase() : candidateReal;
  if (base === cand) return true;
  const rel = relative(base, cand);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** realpath of the nearest existing ancestor, with the not-yet-existing tail re-appended. */
export function realpathOfNearestExisting(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    if (existsSync(cur)) {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    }
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.push(cur.slice(parent.length).replace(/^[\\/]+/, ''));
    cur = parent;
  }
}

function traversal(message: string): ForgeError {
  return new ForgeError(FORGE_PATH_TRAVERSAL_CODE, message, 403);
}

/** Validates the real workspace directory (must exist and be a directory). */
export function resolveWorkspaceReal(workspaceDir: string): string {
  const ws = resolve(String(workspaceDir));
  let st;
  try {
    st = statSync(ws);
  } catch {
    throw new ForgeError('FORGE_WORKSPACE_NOT_FOUND', `Forge workspace does not exist: ${ws}`, 404);
  }
  if (!st.isDirectory()) {
    throw new ForgeError('FORGE_WORKSPACE_NOT_FOUND', `Forge workspace is not a directory: ${ws}`, 400);
  }
  return realpathSync(ws);
}

/**
 * Resolves (and optionally creates) `<workspaceDir>/.agent-os/forge`, refusing a
 * `.agent-os` or `.agent-os/forge` symlink (or a planted file) that escapes the workspace.
 * Returns the real path of the Forge root (or its verified future path when absent).
 */
export function resolveForgeRoot(workspaceDir: string, opts: { create?: boolean } = {}): string {
  const ws = resolve(String(workspaceDir));
  const wsReal = resolveWorkspaceReal(ws);
  for (const rel of ['.agent-os', join('.agent-os', 'forge')]) {
    const p = join(ws, rel);
    let lst;
    try {
      lst = lstatSync(p);
    } catch {
      continue;
    }
    const real = realpathSync(p);
    if (!isWithin(wsReal, real)) {
      throw traversal(`Refused Forge storage: '${rel}' resolves outside the workspace (${lst.isSymbolicLink() ? 'symlink' : 'path'}).`);
    }
    if (!statSync(p).isDirectory()) {
      throw traversal(`Refused Forge storage: '${rel}' is not a directory.`);
    }
  }
  const forgeLogical = join(ws, '.agent-os', 'forge');
  if (opts.create) {
    mkdirSync(forgeLogical, { recursive: true, mode: 0o700 });
    const gitignorePath = join(forgeLogical, '.gitignore');
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, '*\n!.gitignore\n', { encoding: 'utf8', mode: 0o644 });
    }
  }
  const forgeReal = realpathOfNearestExisting(forgeLogical);
  if (!isWithin(wsReal, forgeReal)) {
    throw traversal('Refused Forge storage: Forge root resolves outside the workspace.');
  }
  return forgeReal;
}

function assertSafeSegment(segment: string): void {
  if (
    typeof segment !== 'string' ||
    segment.length === 0 ||
    segment.length > 255 ||
    segment === '.' ||
    segment === '..' ||
    segment.includes('..') ||
    /[\\/\0:]/.test(segment)
  ) {
    throw traversal(`Refused unsafe Forge path segment ${JSON.stringify(String(segment).slice(0, 80))}.`);
  }
}

/**
 * Resolves `<forgeRoot>/<segments...>` and verifies (via realpath of the nearest existing
 * ancestor) that it stays under the real Forge root. With `createDir`, the final path is
 * created as a directory and re-verified after creation.
 */
export function resolveForgePath(
  workspaceDir: string,
  segments: readonly string[],
  opts: { create?: boolean; createDir?: boolean } = {},
): string {
  for (const s of segments) assertSafeSegment(s);
  const root = resolveForgeRoot(workspaceDir, { create: opts.create || opts.createDir });
  const target = join(root, ...segments);
  const check = (): void => {
    const real = realpathOfNearestExisting(target);
    const rootReal = existsSync(root) ? realpathSync(root) : root;
    if (!isWithin(rootReal, real) || real === rootReal) {
      throw traversal(`Refused Forge path escaping ${'.agent-os/forge'}: ${segments.join('/')}`);
    }
  };
  check();
  if (opts.createDir) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    check();
    if (lstatSync(target).isSymbolicLink() || !statSync(target).isDirectory()) {
      throw traversal(`Refused Forge directory that is a symlink or not a directory: ${segments.join('/')}`);
    }
  }
  return target;
}

/** Atomic write (temp file + rename) with private permissions. */
export function atomicWriteFile(filePath: string, data: string | Uint8Array, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, data, { mode, flag: 'wx' });
    renameSync(tmp, filePath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export type CappedReadResult =
  | { ok: true; data: Buffer; size: number }
  | { ok: false; reason: 'too_large' | 'not_file' | 'symlink' | 'unreadable' };

const O_NOFOLLOW: number = (fsConstants as Record<string, number>).O_NOFOLLOW ?? 0;

/**
 * Reads a regular file through a single file descriptor (open with `O_NOFOLLOW` where
 * supported → `fstat` → bounded read on the same fd), avoiding stat/read TOCTOU races.
 */
export function readFileCapped(filePath: string, maxBytes: number): CappedReadResult {
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, reason: 'symlink' };
    return { ok: false, reason: 'unreadable' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not_file' };
    if (st.size > maxBytes) return { ok: false, reason: 'too_large' };
    const buf = Buffer.alloc(Math.min(maxBytes + 1, Math.max(1, st.size + 1)));
    let total = 0;
    for (;;) {
      if (total >= buf.length) break;
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: 'too_large' };
    return { ok: true, data: buf.subarray(0, total), size: total };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    closeSync(fd);
  }
}

/** Returns true when `buf` looks binary (NUL byte or many control chars in the first 8 KB). */
export function looksBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  if (n === 0) return false;
  let ctrl = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i]!;
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) ctrl++;
  }
  return ctrl / n > 0.1;
}

/** Path separator-agnostic, segment-aware source matching (`src` never matches `src-private/x`). */
export function sourceMatchesPattern(sourceId: string, pattern: string): boolean {
  if (pattern === '*') return true;
  const norm = (s: string): string => s.replace(/\\/g, '/').replace(/^\.\//, '');
  const s = norm(String(sourceId));
  const p = norm(String(pattern)).replace(/\/+$/, '');
  if (!p) return false;
  return s === p || s.startsWith(`${p}/`);
}
