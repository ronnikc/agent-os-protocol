// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Workspace secret-file masking + sandbox network-mode vocabulary shared by the TS sandbox
 * builders (`@agent-os/local-sandbox`, `@agent-os/adapters`) and mirrored by the Rust host.
 *
 * A writable workspace bind mount would otherwise expose `.env` (with `ANTHROPIC_API_KEY=…`) to
 * the sandboxed child even though its env is clean. Builders mask every path returned by
 * {@link listWorkspaceSecretPaths}: files are replaced by `/dev/null`, directories by an empty
 * tmpfs (bwrap) / denied by Seatbelt rules.
 */

import { readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';

/** `.env` and `.env.*` — except the conventional non-secret templates. */
export const SANDBOX_SECRET_FILE_RE = /^\.env(?:\..+)?$/;
export const SANDBOX_SECRET_FILE_TEMPLATE_RE = /^\.env\.(?:example|sample|template)$/;

/** Sensitive names masked wherever they appear inside the workspace (dirs or files). */
export const SANDBOX_DENIED_SENSITIVE_NAMES: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.ccd-wallet',
  'local-wallet.vault.json',
  '.vault-device-key',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
];

export function isSandboxSecretFileName(name: string): boolean {
  if (SANDBOX_DENIED_SENSITIVE_NAMES.includes(name)) return true;
  return SANDBOX_SECRET_FILE_RE.test(name) && !SANDBOX_SECRET_FILE_TEMPLATE_RE.test(name);
}

export interface WorkspaceSecretPath {
  path: string;
  kind: 'file' | 'dir';
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'target', '.venv', 'venv', '__pycache__']);

/**
 * Lists secret files/dirs inside `root` (bounded depth and count; symlinks are listed as files
 * so they are masked rather than followed).
 */
export function listWorkspaceSecretPaths(
  root: string,
  options: { maxDepth?: number; maxEntries?: number; deniedNames?: readonly string[] } = {},
): WorkspaceSecretPath[] {
  const maxDepth = options.maxDepth ?? 4;
  const maxEntries = options.maxEntries ?? 512;
  const denied = new Set(options.deniedNames ?? SANDBOX_DENIED_SENSITIVE_NAMES);
  const out: WorkspaceSecretPath[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || out.length >= maxEntries) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxEntries) return;
      const full = join(dir, entry.name);
      const secret = denied.has(entry.name) || (SANDBOX_SECRET_FILE_RE.test(entry.name) && !SANDBOX_SECRET_FILE_TEMPLATE_RE.test(entry.name));
      // Symlinks are never followed: a secret-named symlink is masked as a file.
      const isDir = entry.isDirectory() && !entry.isSymbolicLink();
      if (secret) {
        out.push({ path: full, kind: isDir ? 'dir' : 'file' });
        continue;
      }
      if (isDir && !SKIP_DIRS.has(entry.name)) walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

/**
 * Sandbox network modes, named identically in TS and Rust:
 *  - `isolated`: no network namespace access at all (proxy unreachable).
 *  - `proxy-socket-only`: network isolated, only the bind-mounted proxy unix socket is reachable
 *    (Linux bwrap) / only the proxy's loopback port (macOS Seatbelt).
 *  - `unrestricted`: host network; the proxy is reachable but so is everything else — the child
 *    still holds no raw credentials, yet egress is NOT confined.
 */
export type SandboxNetworkMode = 'isolated' | 'proxy-socket-only' | 'unrestricted';

export interface SandboxNetworkReport {
  networkMode: SandboxNetworkMode;
  proxyReachable: boolean;
  unrestrictedEgress: boolean;
}

export function describeSandboxNetworkMode(mode: SandboxNetworkMode): SandboxNetworkReport {
  return {
    networkMode: mode,
    proxyReachable: mode !== 'isolated',
    unrestrictedEgress: mode === 'unrestricted',
  };
}

export const SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE = 'SANDBOX_WINDOWS_SECRET_PATH_BLOCKED' as const;

const WINDOWS_EXTENDED_PREFIX_RE = /^\\\\[?.]\\/;
const WINDOWS_UNC_PREFIX_RE = /^\\\\[?.]\\UNC\\/i;
const DENIED_LOWER = new Set(SANDBOX_DENIED_SENSITIVE_NAMES.map((n) => n.toLowerCase()));

/**
 * Argument piece delimiters: `--env-file=.env`, `if=.env`, `user@host:.env`, `HEAD:.env`,
 * `/f:.env`, `C:.env` (drive-relative), `.env::$DATA` (NTFS stream), `a.txt,.env`, `x;.env`.
 * Mirrored by `os_sandbox.rs` (`WINDOWS_SECRET_ARG_DELIMITERS`).
 */
export const WINDOWS_SECRET_ARG_DELIMITERS: readonly string[] = ['=', '@', ':', ',', ';'];

/** Characters Windows directory enumeration treats as wildcards (`<`, `>`, `"` are DOS_STAR / DOS_QM / DOS_DOT). */
const WINDOWS_WILDCARD_CHARS = new Set(['*', '?', '<', '>', '"']);

/**
 * Representative names a wildcard segment is matched against: every denied name plus the `.env`
 * family (`.env`, `.env.<anything>`). Mirrored by `os_sandbox.rs`.
 */
const WILDCARD_PROBE_NAMES: readonly string[] = [
  ...SANDBOX_DENIED_SENSITIVE_NAMES.map((n) => n.toLowerCase()),
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  '.env.test',
  '.env.x',
];

/** Secret names as Windows 8.3 short-name bases see them: leading dots and inner dots/spaces removed. */
const SHORT_NAME_SECRET_STEMS: readonly string[] = [...new Set(WILDCARD_PROBE_NAMES.map((n) => n.replace(/^\.+/, '').replace(/[.\s]/g, '')))];

/** Windows ignores trailing dots and spaces in a path segment (`.env.` / `.env .` open `.env`). */
function normalizeWindowsSegment(seg: string): string {
  let s = seg.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) s = s.slice(1, -1);
  return s.replace(/[. ]+$/, '').trim().toLowerCase();
}

/**
 * Splits one argument into lowercase, Windows-normalised path segments. The argument is first
 * split on {@link WINDOWS_SECRET_ARG_DELIMITERS} (so flag values, drive-relative paths and NTFS
 * stream suffixes are inspected separately), then on `\` and `/`.
 */
function windowsCandidateSegments(raw: string): string[] {
  let s = raw.trim();
  if (!s) return [];
  if (WINDOWS_UNC_PREFIX_RE.test(s)) s = s.slice(8);
  else if (WINDOWS_EXTENDED_PREFIX_RE.test(s)) s = s.slice(4);
  const out: string[] = [];
  let pieces = [s];
  for (const d of WINDOWS_SECRET_ARG_DELIMITERS) pieces = pieces.flatMap((p) => p.split(d));
  for (const piece of pieces) {
    for (const seg of piece.split(/[\\/]/)) {
      const n = normalizeWindowsSegment(seg);
      if (n && n !== '.' && n !== '..') out.push(n);
    }
  }
  return out;
}

/** Wildcard match (`*`/`<` = any run, `?`/`>` = one char, `"` = any run): no regex, mirrored in Rust. */
export function windowsWildcardMatches(pattern: string, name: string): boolean {
  const p = [...pattern];
  const n = [...name];
  let pi = 0;
  let ni = 0;
  let starP = -1;
  let starN = 0;
  while (ni < n.length) {
    const c = p[pi];
    if (pi < p.length && (c === '?' || c === '>' || (!WINDOWS_WILDCARD_CHARS.has(c) && c === n[ni]))) {
      pi++;
      ni++;
    } else if (pi < p.length && (c === '*' || c === '<' || c === '"')) {
      starP = pi++;
      starN = ni;
    } else if (starP >= 0) {
      pi = starP + 1;
      ni = ++starN;
    } else {
      return false;
    }
  }
  while (pi < p.length && (p[pi] === '*' || p[pi] === '<' || p[pi] === '"')) pi++;
  return pi === p.length;
}

function isSecretSegmentLower(seg: string): boolean {
  if (DENIED_LOWER.has(seg)) return true;
  if (SANDBOX_SECRET_FILE_RE.test(seg) && !SANDBOX_SECRET_FILE_TEMPLATE_RE.test(seg)) return true;
  // 8.3 short names (`ENV~1`, `SSH~1`, `ENV~1.LOC`, `GIT-CR~1`): the stem before `~` is a prefix of
  // a secret name with its leading dot and inner dots removed.
  const tilde = seg.search(/~[0-9*?<>]/);
  if (tilde >= 0) {
    const stem = seg.slice(0, tilde).replace(/^\.+/, '').replace(/[.\s]/g, '');
    if (SHORT_NAME_SECRET_STEMS.some((name) => name.startsWith(stem))) return true;
    if ([...stem].some((ch) => WINDOWS_WILDCARD_CHARS.has(ch)) && SHORT_NAME_SECRET_STEMS.some((name) => windowsWildcardMatches(`${stem}*`, name))) return true;
  }
  // Wildcards that could enumerate or open a secret name (`.e*`, `*.env`, `.en?`, `.env.*`, `*`).
  if ([...seg].some((ch) => WINDOWS_WILDCARD_CHARS.has(ch))) {
    if (WILDCARD_PROBE_NAMES.some((name) => windowsWildcardMatches(seg, name))) return true;
    if (seg.startsWith('.env.')) return true;
  }
  return false;
}

/**
 * Returns the first sensitive segment matched by `candidate`, or `null` if clean.
 *
 * Defence in depth only: Windows has no bind-mount masking in the TS layer, so this argv/cwd guard
 * cannot stop a program that opens a secret by a name it computes itself. The real boundary is the
 * Linux bwrap / macOS Seatbelt mask (and the Rust host's Job Object + restricted token). Covered
 * bypass shapes (shared vectors in `sandbox-secret-env-vectors.json`, run by TS and Rust):
 * trailing dots/spaces (`.env.`, `.env .`), NTFS streams (`.env::$DATA`), drive-relative paths
 * (`C:.env`), flag values (`--env-file=.env`, `if=.env`, `/f:.env`, `HEAD:.env`, `@.env`),
 * 8.3 short names (`ENV~1`, `SSH~1`), and wildcards (`*`, `?`, `<`, `>`, `"`) that match a secret.
 */
export function findWindowsSecretPathSegment(candidate: string): string | null {
  const raw = String(candidate ?? '').trim();
  if (!raw) return null;
  for (const seg of windowsCandidateSegments(raw)) {
    if (isSecretSegmentLower(seg)) return seg;
  }
  return null;
}

/**
 * Windows secret-file path/argument guard (defense-in-depth where bwrap/Seatbelt file masks are
 * unavailable). Blocks spawning a child whose `cwd` or any argv element targets `.env`, `.env.*`
 * (except `.example`/`.sample`/`.template`), `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`,
 * `.ccd-wallet`, `local-wallet.vault.json`, `.vault-device-key`, `.npmrc`, `.netrc`,
 * `.git-credentials`, or `.pypirc` across case-insensitive `\`, `/`, and `\\?\` paths.
 */
export function assertNoWindowsSecretFileAccess(
  argv: readonly string[],
  cwd?: string,
): void {
  if (cwd) {
    const hit = findWindowsSecretPathSegment(cwd);
    if (hit) {
      const err = new Error(
        `${SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE}: working directory references protected secret path '${hit}'.`,
      ) as Error & { code: string };
      err.code = SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE;
      throw err;
    }
  }
  for (const arg of argv) {
    const hit = findWindowsSecretPathSegment(arg);
    if (hit) {
      const err = new Error(
        `${SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE}: command argument references protected secret path '${hit}'.`,
      ) as Error & { code: string };
      err.code = SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE;
      throw err;
    }
  }
}
