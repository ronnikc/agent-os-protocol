// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Git-metadata protection for sandboxes that bind a workspace READ-WRITE (bwrap, Seatbelt,
 * Docker). Mirrored by the Rust host (`apps/desktop/src-tauri/src/os_sandbox.rs`).
 *
 * The workspace is writable, but its git metadata is executed by the HOST: a sandboxed command
 * that appends `[core] fsmonitor = <cmd>` to `.git/config`, drops a `.git/hooks/*` script, or
 * rewrites a `.husky/*` hook gets code execution outside the sandbox the next time the operator
 * runs a plain `git status`. The builders therefore re-bind, read-only and over the writable root:
 *  - every `.git` directory or gitfile (`gitdir:` pointer of worktrees/submodules) found by the
 *    bounded workspace scan, and the git dir a gitfile points to (plus its `commondir`) when that
 *    lies inside the root;
 *  - the hooks directory (`core.hooksPath` from repo/global/system config, `.husky`, `.githooks`);
 *  - in-root files that config runs as commands (`core.fsmonitor`, `core.sshCommand`,
 *    `filter.*.clean`, `diff.external`, `credential.helper`, `alias.* = !…`, …) and in-root
 *    `include.path` config files;
 *  - in-root targets of symlinks found directly inside a git dir or its `hooks/`.
 * A `.git` that is a SYMLINK is refused (the link itself sits in the writable root and could be
 * swapped for a planted repository). Git configs inside the root that carry credentials (URL
 * userinfo `https://user:token@`, `http.*.extraHeader`, `credential.helper`, `sendemail.smtpPass`,
 * …) are bound as a redacted copy so tokens are not readable inside the sandbox.
 */

import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

export const SANDBOX_GIT_PROTECTION_REFUSED_CODE = 'SANDBOX_GIT_PROTECTION_REFUSED' as const;

export interface WorkspaceGitProtectionPlan {
  /** Paths inside the root re-bound READ-ONLY over the writable root bind (parents before children). */
  readOnly: Array<{ path: string; kind: 'file' | 'dir' }>;
  /** Git config files inside the root that carry credentials: bind `content` read-only over `path`. */
  redactedConfigs: Array<{ path: string; content: string }>;
  /** Git dirs referenced from inside the root that live OUTSIDE it (never bound; Seatbelt denies writes there). */
  externalGitDirs: string[];
  /** When set the sandbox must NOT launch (e.g. a `.git` symlink that could be swapped). */
  refusal?: string;
}

export interface WorkspaceGitProtectionOptions {
  /** Host home (global `~/.gitconfig`, `~/.config/git/config`). Default `os.homedir()`. */
  homeDir?: string;
  /** Extra global config files to consult (tests). Default: home + XDG + `/etc/gitconfig`. */
  globalConfigFiles?: readonly string[];
  /** Upper bound on read-only entries before the plan is refused. Default 512. */
  maxReadOnly?: number;
}

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_INCLUDE_DEPTH = 5;

/** Config keys whose value is credential material (or a credential store command). Lowercase. */
const GIT_CONFIG_SECRET_KEYS = new Set(['extraheader', 'helper', 'smtppass', 'password', 'passwd', 'token', 'oauthtoken', 'accesstoken', 'privatetoken']);
const GIT_CONFIG_URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'\\\]]+@/gi;

/**
 * Redacts credentials from git config text: URL userinfo (`https://user:token@host`,
 * `[url "https://x-access-token:…@github.com/"]`) is removed, and lines setting a secret key
 * (`extraHeader`, `helper`, `smtpPass`, `password`, `token`, …) are replaced by a comment
 * (continuation lines included). Same rule as the Rust `git_config_has_credentials` (shared
 * vectors `gitConfigCredentialVectors`).
 */
export function redactGitConfigCredentials(text: string): { text: string; redacted: boolean } {
  const lines = String(text ?? '').split('\n');
  const out: string[] = [];
  let redacted = false;
  let dropContinuation = false;
  for (const line of lines) {
    if (dropContinuation) {
      dropContinuation = /\\\r?$/.test(line);
      continue;
    }
    const m = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(?:=|$)/.exec(line);
    if (m && !line.trimStart().startsWith('[') && GIT_CONFIG_SECRET_KEYS.has(m[1].toLowerCase())) {
      out.push(`\t# [agent-os sandbox] ${m[1]} redacted`);
      redacted = true;
      dropContinuation = /\\\r?$/.test(line);
      continue;
    }
    const replaced = line.replace(GIT_CONFIG_URL_USERINFO_RE, '$1');
    if (replaced !== line) redacted = true;
    out.push(replaced);
  }
  return { text: out.join('\n'), redacted };
}

export function gitConfigHasCredentials(text: string): boolean {
  return redactGitConfigCredentials(text).redacted;
}

interface GitConfigEntry {
  section: string;
  subsection: string | null;
  key: string;
  value: string;
}

/** Minimal git-config parser (sections, subsections, quoted values, comments, continuations). */
export function parseGitConfig(text: string): GitConfigEntry[] {
  const out: GitConfigEntry[] = [];
  let section = '';
  let subsection: string | null = null;
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    while (/\\$/.test(line) && i + 1 < lines.length) line = line.slice(0, -1) + lines[++i];
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith(';')) continue;
    const head = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\](.*)$/.exec(t);
    if (head) {
      const name = head[1];
      if (head[2] !== undefined) {
        section = name.toLowerCase();
        subsection = head[2].replace(/\\(.)/g, '$1');
      } else {
        const dot = name.indexOf('.');
        section = (dot >= 0 ? name.slice(0, dot) : name).toLowerCase();
        subsection = dot >= 0 ? name.slice(dot + 1) : null;
      }
      const rest = head[3].trim();
      if (!rest) continue;
      line = rest;
    }
    const kv = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
    if (!kv || !section) continue;
    out.push({ section, subsection, key: kv[1].toLowerCase(), value: parseGitConfigValue(kv[2] ?? 'true') });
  }
  return out;
}

function parseGitConfigValue(raw: string): string {
  let out = '';
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\' && i + 1 < raw.length) {
      const n = raw[++i];
      out += n === 'n' ? '\n' : n === 't' ? '\t' : n;
    } else if (c === '"') {
      quoted = !quoted;
    } else if (!quoted && (c === '#' || c === ';')) {
      break;
    } else {
      out += c;
    }
  }
  return out.trim();
}

/** Config keys git runs as a command (first token is a program path). */
function isCommandKey(e: GitConfigEntry): boolean {
  const k = `${e.section}.${e.key}`;
  if (['core.fsmonitor', 'core.sshcommand', 'core.pager', 'core.editor', 'core.askpass', 'sequence.editor', 'diff.external', 'gpg.program', 'uploadpack.packobjectshook', 'credential.helper'].includes(k)) return true;
  if (e.section === 'credential' && e.key === 'helper') return true;
  if (e.section === 'filter' && ['clean', 'smudge', 'process'].includes(e.key)) return true;
  if (e.section === 'diff' && ['command', 'textconv'].includes(e.key)) return true;
  if (e.section === 'merge' && e.key === 'driver') return true;
  if (e.section === 'gpg' && e.key === 'program') return true;
  if (e.section === 'pager') return true;
  if (e.section === 'alias' && e.value.startsWith('!')) return true;
  return false;
}

function firstCommandToken(value: string): string | null {
  let v = value.trim();
  if (v.startsWith('!')) v = v.slice(1).trim();
  if (!v) return null;
  if (v.startsWith('"') || v.startsWith("'")) {
    const q = v[0];
    const end = v.indexOf(q, 1);
    return end > 1 ? v.slice(1, end) : null;
  }
  return v.split(/\s+/)[0] ?? null;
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

function readSmall(p: string): string | null {
  try {
    const st = statSync(p);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return null;
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

function expandHome(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2));
  return p;
}

/**
 * Plans read-only re-binds (and redacted config copies) protecting every git repository found in
 * `root`. `gitEntries` are the `.git` paths from {@link scanWorkspaceForSandbox}; the top-level
 * `root/.git` is always considered.
 */
export function planWorkspaceGitProtection(
  root: string,
  gitEntries: readonly string[],
  options: WorkspaceGitProtectionOptions = {},
): WorkspaceGitProtectionPlan {
  const rootAbs = resolve(root);
  const realRoot = realOrNull(rootAbs) ?? rootAbs;
  const home = resolve(options.homeDir ?? homedir());
  const maxReadOnly = options.maxReadOnly ?? 512;
  const plan: WorkspaceGitProtectionPlan = { readOnly: [], redactedConfigs: [], externalGitDirs: [] };
  if (realRoot.split(/[\\/]+/).includes('.git')) {
    plan.refusal = 'the terminal root lies inside a .git directory; its contents are executed by the host git, so the launch is refused.';
    return plan;
  }
  const roSeen = new Set<string>();
  const configSeen = new Set<string>();
  /** Maps a real in-root path back to its path under `root` (what the sandbox sees). */
  const toRootPath = (real: string): string => (real === realRoot ? rootAbs : join(rootAbs, real.slice(realRoot.length + 1)));
  const inRoot = (real: string) => insideOrEqual(realRoot, real);

  const addReadOnly = (anyPath: string): boolean => {
    const real = realOrNull(anyPath);
    if (!real || !inRoot(real) || real === realRoot) return false;
    let kind: 'file' | 'dir';
    try {
      kind = statSync(real).isDirectory() ? 'dir' : 'file';
    } catch {
      return false;
    }
    const p = toRootPath(real);
    if (roSeen.has(p)) return true;
    roSeen.add(p);
    plan.readOnly.push({ path: p, kind });
    return true;
  };

  const globalConfigs =
    options.globalConfigFiles ??
    [join(home, '.gitconfig'), join(process.env.XDG_CONFIG_HOME ? resolve(process.env.XDG_CONFIG_HOME) : join(home, '.config'), 'git', 'config'), '/etc/gitconfig'];
  const globalEntries: GitConfigEntry[] = [];
  for (const g of globalConfigs) {
    const text = readSmall(g);
    if (text) globalEntries.push(...parseGitConfig(text));
  }

  /** Nearest existing ancestor of a (possibly missing) path, realpath'd. */
  const realAncestor = (p: string): string | null => {
    let cur = resolve(p);
    for (let i = 0; i < 64; i++) {
      const r = realOrNull(cur);
      if (r) return r;
      const up = dirname(cur);
      if (up === cur) return null;
      cur = up;
    }
    return null;
  };

  /**
   * A path git config makes the host EXECUTE (hooks dir, fsmonitor/filter/... program): protected
   * read-only when it exists inside the root. When it does not exist yet but would be created
   * inside the root (or IS the root), the sandbox could plant it, so the launch is refused.
   */
  const protectExecutedPath = (p: string, what: string) => {
    if (addReadOnly(p)) return;
    const real = realOrNull(p);
    if (real === realRoot) {
      plan.refusal ??= `${what} resolves to the terminal root itself; refusing because any sandboxed command could plant it.`;
      return;
    }
    if (real) return; // exists outside the root: not reachable from the sandbox
    const anc = realAncestor(p);
    if (anc && inRoot(anc)) {
      plan.refusal ??= `${what} ('${p}') does not exist yet but would be created inside the terminal root, where a sandboxed command could plant it; refusing.`;
    }
  };

  /** Protects whatever the config entries point at inside the root (relative to the worktree top). */
  const protectConfigTargets = (entries: readonly GitConfigEntry[], worktreeTop: string) => {
    for (const e of entries) {
      if (e.section === 'core' && e.key === 'hookspath') {
        const p = expandHome(e.value, home);
        protectExecutedPath(isAbsolute(p) ? p : resolve(worktreeTop, p), 'core.hooksPath');
        continue;
      }
      if (!isCommandKey(e)) continue;
      const tok = firstCommandToken(e.value);
      if (!tok) continue;
      const p = expandHome(tok, home);
      // Bare names are looked up on PATH, not in the worktree.
      if (!isAbsolute(p) && !/[\\/]/.test(p)) continue;
      protectExecutedPath(isAbsolute(p) ? p : resolve(worktreeTop, p), `git config ${e.section}.${e.key}`);
    }
  };

  /** Reads one config (and its includes): records redaction for in-root files, protects targets. */
  const visitConfig = (configPath: string, worktreeTop: string, depth: number) => {
    const real = realOrNull(configPath);
    if (!real || configSeen.has(real) || depth > MAX_INCLUDE_DEPTH) return;
    configSeen.add(real);
    const text = readSmall(real);
    if (text === null) return;
    if (inRoot(real)) {
      addReadOnly(real);
      const red = redactGitConfigCredentials(text);
      if (red.redacted) plan.redactedConfigs.push({ path: toRootPath(real), content: red.text });
    }
    const entries = parseGitConfig(text);
    protectConfigTargets(entries, worktreeTop);
    for (const e of entries) {
      if ((e.section === 'include' || e.section === 'includeif') && e.key === 'path' && e.value) {
        const p = expandHome(e.value, home);
        visitConfig(isAbsolute(p) ? p : resolve(dirname(real), p), worktreeTop, depth + 1);
      }
    }
  };

  /** Protects one git dir (in-root: read-only; outside: recorded) and inspects its configs. */
  const visitGitDir = (gitDir: string, worktreeTop: string, depth = 0) => {
    const real = realOrNull(gitDir);
    if (!real) return;
    if (inRoot(real)) addReadOnly(real);
    else if (!plan.externalGitDirs.includes(real)) plan.externalGitDirs.push(real);
    for (const name of ['config', 'config.worktree']) visitConfig(join(real, name), worktreeTop, 0);
    // Symlinks directly inside the git dir or its hooks/ whose target is inside the root.
    for (const sub of [real, join(real, 'hooks')]) {
      let names: string[] = [];
      try {
        names = readdirSync(sub);
      } catch {
        continue;
      }
      for (const n of names.slice(0, 256)) {
        const p = join(sub, n);
        try {
          if (lstatSync(p).isSymbolicLink()) addReadOnly(p);
        } catch {
          // gone
        }
      }
    }
    // A linked worktree's git dir names the shared repository in `commondir`.
    const common = readSmall(join(real, 'commondir'))?.trim();
    if (common && depth === 0) visitGitDir(isAbsolute(common) ? common : resolve(real, common), worktreeTop, 1);
    // Submodule repositories and linked-worktree configs under an in-root git dir.
    if (depth === 0 && inRoot(real)) {
      const walkModules = (dir: string, d: number) => {
        if (d > 4) return;
        let names: string[] = [];
        try {
          names = readdirSync(dir);
        } catch {
          return;
        }
        for (const n of names.slice(0, 256)) {
          const p = join(dir, n);
          if (n === 'config' || n === 'config.worktree') visitConfig(p, worktreeTop, 0);
          else {
            try {
              if (statSync(p).isDirectory() && !['objects', 'refs', 'logs', 'lfs', 'hooks', 'info'].includes(n)) walkModules(p, d + 1);
            } catch {
              // gone
            }
          }
        }
      };
      walkModules(join(real, 'modules'), 0);
      walkModules(join(real, 'worktrees'), 0);
    }
  };

  const entries = new Set<string>([join(rootAbs, '.git'), ...gitEntries.map((g) => resolve(g))]);
  for (const entry of entries) {
    let st;
    try {
      st = lstatSync(entry);
    } catch {
      continue; // no repository here
    }
    const worktreeTop = dirname(entry);
    if (st.isSymbolicLink()) {
      plan.refusal = `'${entry}' is a symlink; the sandbox cannot keep it from being swapped for a planted repository, so the launch is refused.`;
      return plan;
    }
    if (st.isDirectory()) {
      visitGitDir(entry, worktreeTop);
    } else if (st.isFile()) {
      // gitfile: `gitdir: <path>` (linked worktree / submodule). The pointer itself is protected.
      addReadOnly(entry);
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readSmall(entry) ?? '');
      if (m) visitGitDir(isAbsolute(m[1]) ? m[1] : resolve(worktreeTop, m[1]), worktreeTop);
    }
    // Conventional in-tree hook dirs (husky, plain .githooks).
    for (const d of ['.husky', '.githooks']) addReadOnly(join(worktreeTop, d));
    protectConfigTargets(globalEntries, worktreeTop);
  }
  if (plan.readOnly.length > maxReadOnly) {
    plan.refusal = `more than ${maxReadOnly} git paths need read-only protection; refusing rather than protecting only some.`;
  }
  // Parents before children; entries already inside a read-only dir need no bind of their own.
  plan.readOnly.sort((a, b) => a.path.length - b.path.length);
  const dirs = plan.readOnly.filter((r) => r.kind === 'dir').map((r) => r.path);
  plan.readOnly = plan.readOnly.filter((r) => !dirs.some((d) => d !== r.path && insideOrEqual(d, r.path)));
  return plan;
}
