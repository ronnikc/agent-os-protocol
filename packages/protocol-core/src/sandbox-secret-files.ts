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

import { readdirSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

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

/**
 * Credential stores that are additionally masked inside every read-only TOOLCHAIN bind (a
 * toolchain prefix such as `/opt/node22` or `~/.nvm/versions/node/v22/bin`): cargo/gem/cloud
 * `credentials*`, `etc/npmrc` (npm's global config), `.config` (gh, gcloud, hub tokens), `.azure`,
 * `.cargo`, netrc variants, `.pgpass`, `.boto`, `.s3cfg`, `.terraformrc`, `.password-store`.
 * Not part of the Windows argv guard or the workspace scan (those use
 * {@link SANDBOX_DENIED_SENSITIVE_NAMES}).
 */
export const SANDBOX_TOOLCHAIN_CREDENTIAL_NAMES: readonly string[] = [
  'credentials',
  'credentials.toml',
  'credentials.json',
  'application_default_credentials.json',
  '.credentials.json',
  '_netrc',
  '.pgpass',
  '.boto',
  '.s3cfg',
  '.dockercfg',
  '.terraformrc',
  '.terraform.d',
  '.password-store',
  '.azure',
  '.config',
  '.cargo',
];

/**
 * Directory names (or `a/b` segment pairs) that are never bound into a sandbox as a toolchain
 * dir, nor may any toolchain bind lie beneath them.
 */
export const SANDBOX_CREDENTIAL_STORE_PATH_SEGMENTS: readonly string[] = [
  ...SANDBOX_DENIED_SENSITIVE_NAMES,
  '.azure',
  '.password-store',
  '.terraform.d',
  '.config/gh',
  '.config/gcloud',
  '.config/hub',
  '.config/op',
];

export function isSandboxSecretFileName(name: string): boolean {
  if (SANDBOX_DENIED_SENSITIVE_NAMES.includes(name)) return true;
  return SANDBOX_SECRET_FILE_RE.test(name) && !SANDBOX_SECRET_FILE_TEMPLATE_RE.test(name);
}

/** Secret matcher for toolchain binds: workspace secret names + credential stores + `etc/npmrc`. */
export function isSandboxToolchainCredentialName(name: string, parentName: string): boolean {
  if (isSandboxSecretFileName(name)) return true;
  if (SANDBOX_TOOLCHAIN_CREDENTIAL_NAMES.includes(name)) return true;
  return name === 'npmrc' && parentName === 'etc';
}

/** True when an absolute path lies in (or is) a credential store (`~/.ssh`, `.aws`, `.config/gh`, …). */
export function pathTouchesSandboxCredentialStore(absPath: string): boolean {
  const segs = absPath.split(/[\\/]+/).filter(Boolean);
  for (const store of SANDBOX_CREDENTIAL_STORE_PATH_SEGMENTS) {
    const parts = store.split('/');
    for (let i = 0; i + parts.length <= segs.length; i++) {
      if (parts.every((p, j) => segs[i + j] === p)) return true;
    }
  }
  return false;
}

export interface WorkspaceSecretPath {
  path: string;
  kind: 'file' | 'dir';
  /**
   * Set only with `includeExternalLinkTargets`: a secret-named SYMLINK whose target resolves
   * OUTSIDE the scanned root. `path` is then the resolved (absolute, real) target: a bind-mount
   * builder must only mask it when that path is reachable through some other bind; a Seatbelt
   * profile denies it outright.
   */
  external?: boolean;
}

/** Directories never descended into by the workspace secret scan. */
export const SANDBOX_SECRET_SCAN_SKIP_DIRS: readonly string[] = ['node_modules', '.git', 'dist', 'target', '.venv', 'venv', '__pycache__'];

export interface WorkspaceSandboxScanOptions {
  maxDepth?: number;
  /** Stop after this many secret paths (callers treat `>= maxEntries` as "refuse"). */
  maxEntries?: number;
  /** Directory budget; when exhausted the scan stops and `truncated` is set. Default unbounded. */
  maxDirs?: number;
  deniedNames?: readonly string[];
  /** Custom secret matcher (replaces the default name/.env rule). */
  isSecret?: (name: string, parentName: string) => boolean;
  /** Directory names not descended into (default {@link SANDBOX_SECRET_SCAN_SKIP_DIRS}). */
  skipDirs?: readonly string[];
  /** List secret-named symlinks whose target is outside the root (as `external: true`). */
  includeExternalLinkTargets?: boolean;
}

export interface WorkspaceSandboxScan {
  secrets: WorkspaceSecretPath[];
  /** Every `.git` entry (dir, gitfile or symlink) found within the scanned depth — never descended into. */
  gitEntries: string[];
  /** The directory budget ran out before the whole tree was visited. */
  truncated: boolean;
}

function realOrNull(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

function insideOrEqual(root: string, p: string): boolean {
  if (p === root) return true;
  return p.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * One bounded walk of `root` for the sandbox builders: secret files/dirs to mask and `.git`
 * entries to protect. Symlinks are never followed while walking. A secret-named symlink is
 * resolved: a target inside the root is listed at its in-root path (that is what has to be
 * masked — bind-mounting over the link itself would follow it); a target outside the root is not
 * reachable through the root bind and is only listed (`external`) on request; a dangling link is
 * skipped (there is nothing to read).
 */
export function scanWorkspaceForSandbox(root: string, options: WorkspaceSandboxScanOptions = {}): WorkspaceSandboxScan {
  const maxDepth = options.maxDepth ?? 4;
  const maxEntries = options.maxEntries ?? 512;
  const maxDirs = options.maxDirs ?? Number.POSITIVE_INFINITY;
  const denied = new Set(options.deniedNames ?? SANDBOX_DENIED_SENSITIVE_NAMES);
  const skip = new Set(options.skipDirs ?? SANDBOX_SECRET_SCAN_SKIP_DIRS);
  const isSecret =
    options.isSecret ?? ((name: string) => denied.has(name) || (SANDBOX_SECRET_FILE_RE.test(name) && !SANDBOX_SECRET_FILE_TEMPLATE_RE.test(name)));
  const rootAbs = resolve(root);
  const realRoot = realOrNull(rootAbs) ?? rootAbs;
  const secrets: WorkspaceSecretPath[] = [];
  const seen = new Set<string>();
  const gitEntries: string[] = [];
  let dirs = 0;
  let truncated = false;
  const push = (p: WorkspaceSecretPath) => {
    const key = `${p.kind}:${p.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    secrets.push(p);
  };
  const walk = (dir: string, parentName: string, depth: number): void => {
    if (depth > maxDepth || secrets.length >= maxEntries || truncated) return;
    if (++dirs > maxDirs) {
      truncated = true;
      return;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (secrets.length >= maxEntries || truncated) return;
      const full = join(dir, entry.name);
      if (entry.name === '.git') {
        gitEntries.push(full);
        continue;
      }
      const isLink = entry.isSymbolicLink();
      const isDir = entry.isDirectory() && !isLink;
      if (isSecret(entry.name, parentName)) {
        if (!isLink) {
          push({ path: full, kind: isDir ? 'dir' : 'file' });
          continue;
        }
        const target = realOrNull(full);
        if (!target) continue; // dangling: nothing to read
        let kind: 'file' | 'dir' = 'file';
        try {
          kind = statSync(target).isDirectory() ? 'dir' : 'file';
        } catch {
          continue;
        }
        if (insideOrEqual(realRoot, target)) {
          if (target === realRoot) continue; // a link to the root itself cannot be masked meaningfully
          push({ path: join(rootAbs, relative(realRoot, target)), kind });
        } else if (options.includeExternalLinkTargets) {
          push({ path: target, kind, external: true });
        }
        continue;
      }
      if (isDir && !skip.has(entry.name)) walk(full, entry.name, depth + 1);
    }
  };
  walk(rootAbs, '', 0);
  return { secrets, gitEntries, truncated };
}

/**
 * Lists secret files/dirs inside `root` (bounded depth and count). See
 * {@link scanWorkspaceForSandbox} for symlink handling (in-root targets are listed at their
 * in-root path; out-of-root targets are skipped unless `includeExternalLinkTargets`).
 */
export function listWorkspaceSecretPaths(
  root: string,
  options: { maxDepth?: number; maxEntries?: number; deniedNames?: readonly string[]; includeExternalLinkTargets?: boolean } = {},
): WorkspaceSecretPath[] {
  return scanWorkspaceForSandbox(root, options).secrets;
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

/**
 * 8.3 short-name bases of every secret name. Windows drops leading dots, takes the base before the
 * LAST dot with inner dots/spaces removed (`.env.local` → `env`, `local-wallet.vault.json` →
 * `local-walletvault`) and keeps its first 6 characters (fewer when the `~N` tail is longer). The
 * all-dots-removed form (`envlocal`) is accepted too, to stay conservative. Mirrored by `os_sandbox.rs`.
 */
function shortNameBaseVariants(name: string): { bases: string[]; ext: string } {
  const n = name.replace(/^\.+/, '');
  const lastDot = n.lastIndexOf('.');
  const base = (lastDot > 0 ? n.slice(0, lastDot) : n).replace(/[.\s]/g, '');
  const flat = n.replace(/[.\s]/g, '');
  return { bases: [...new Set([base, flat])].filter(Boolean), ext: lastDot > 0 ? n.slice(lastDot + 1, lastDot + 4) : '' };
}

const SHORT_NAME_SECRET_BASES: readonly string[] = [...new Set(WILDCARD_PROBE_NAMES.flatMap((n) => shortNameBaseVariants(n).bases))];

/** Concrete short names (`env~1` … `env~9`, `env~1.loc`, `local-~1.jso`) a wildcard segment is matched against. */
const SHORT_NAME_WILDCARD_CANDIDATES: readonly string[] = [
  ...new Set(
    WILDCARD_PROBE_NAMES.flatMap((n) => {
      const { bases, ext } = shortNameBaseVariants(n);
      const out: string[] = [];
      for (const b of bases) {
        for (let i = 1; i <= 9; i++) {
          out.push(`${b.slice(0, 6)}~${i}`);
          if (ext) out.push(`${b.slice(0, 6)}~${i}.${ext}`);
        }
      }
      return out;
    }),
  ),
];

/** `STEM~N[.EXT]` — an exact (wildcard-free) 8.3 short name. */
const SHORT_NAME_RE = /^([^~]+)~([0-9]{1,6})(?:\.[^.]*)?$/;

/**
 * True when `seg` (lowercase, wildcard-free) is the 8.3 short name Windows would generate for a
 * secret: a NON-EMPTY stem equal to the first `min(7 - digits, len)` base characters
 * (`ENV~1`, `GIT-CR~1`, `ENV~10`), or the hash form after many collisions (first 2 base
 * characters + 4 hex digits, `EN1A2B~1`). `@~1`, `HEAD~1`, `local~1`, `e~2` are not.
 */
function isSecretShortName(seg: string): boolean {
  const m = SHORT_NAME_RE.exec(seg);
  if (!m) return false;
  const stem = m[1].replace(/^\.+/, '').replace(/[.\s]/g, '');
  if (!stem) return false;
  const maxBase = Math.max(1, 7 - m[2].length);
  for (const b of SHORT_NAME_SECRET_BASES) {
    if (stem === b.slice(0, Math.min(maxBase, b.length))) return true;
    const head = b.slice(0, 2);
    if (stem.length === head.length + 4 && stem.startsWith(head) && /^[0-9a-f]{4}$/.test(stem.slice(head.length))) return true;
  }
  return false;
}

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
  // 8.3 short names (`ENV~1`, `SSH~1`, `ENV~1.LOC`, `GIT-CR~1`, `EN1A2B~1`).
  if (isSecretShortName(seg)) return true;
  // Wildcards that could enumerate or open a secret name or its short name (`.e*`, `*.env`,
  // `.en?`, `.env.*`, `*`, `EN*~1`).
  if ([...seg].some((ch) => WINDOWS_WILDCARD_CHARS.has(ch))) {
    if (WILDCARD_PROBE_NAMES.some((name) => windowsWildcardMatches(seg, name))) return true;
    if (SHORT_NAME_WILDCARD_CANDIDATES.some((name) => windowsWildcardMatches(seg, name))) return true;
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
