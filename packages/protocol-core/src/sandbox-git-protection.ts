// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Git-metadata protection for sandboxes that bind a workspace READ-WRITE (bwrap, Seatbelt,
 * Docker). The Rust host (`apps/desktop/src-tauri/src/os_sandbox.rs`) mirrors the `metadata` mode.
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
 *
 * Two modes:
 *  - `whole` (terminal sandboxes): every in-root git dir is read-only as a whole.
 *  - `metadata` (agent-runtime sandboxes, `@agent-os/adapters` `resolveOsSandboxExecution`):
 *    commits keep working — objects, refs, index, `HEAD`, `logs`, `packed-refs`, `COMMIT_EDITMSG`,
 *    `ORIG_HEAD` stay writable — while what the host EXECUTES or is redirected by is read-only:
 *    `config`, `config.worktree`, `commondir`, `gitdir`, `hooks/`, `info/` of every in-root git
 *    dir (top level, nested repos, `.git/modules/**` submodule and `.git/worktrees/*` git dirs).
 *    Each git dir, and every dir between a `.git` and a submodule/worktree git dir inside it, is
 *    re-bound onto itself (`pinnedDirs`) so it cannot be renamed away and replaced by a planted
 *    copy (a parent of a mount point can be renamed, the mount point itself cannot). Missing
 *    `hooks/` / `info/` dirs are created empty first so they can be bound. A git dir whose
 *    metadata entries are symlinks falls back to `whole` (a link inside a writable dir cannot be
 *    pinned). What a mount namespace cannot prevent — a NEW nested repository (and a gitlink to it
 *    in the writable index, which the host's `git status` recurses into), or a new `commondir` /
 *    `config.worktree` in a writable git dir — is caught after the run by
 *    {@link auditWorkspaceGitAfterRun}, which renames it out of git's reach. Submodule gitfiles are
 *    also found through the gitlinks of every protected index, at any depth.
 */

import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync } from 'node:fs';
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
  /** Protection mode the plan was built for. */
  mode: GitDirProtectionMode;
  /**
   * `metadata` mode: in-root dirs re-bound READ-WRITE onto themselves (bind before `readOnly`,
   * parents first) so they cannot be renamed or replaced: every git dir and the dirs between a
   * `.git` and a submodule / linked-worktree git dir inside it.
   */
  pinnedDirs: string[];
  /** Every `.git` entry (dir, gitfile) this plan protects; the post-run audit treats any other as new. */
  gitEntries: string[];
  /** In-root git dirs protected in `metadata` mode, with their worktree top when known. */
  repos: Array<{ gitDir: string; worktreeTop: string | null; whole: boolean }>;
  /** Git dirs bound read-only as a whole in `metadata` mode because their metadata is symlinked. */
  wholeGitDirs: string[];
}

export type GitDirProtectionMode = 'whole' | 'metadata';

export interface WorkspaceGitProtectionOptions {
  /** Host home (global `~/.gitconfig`, `~/.config/git/config`). Default `os.homedir()`. */
  homeDir?: string;
  /** Extra global config files to consult (tests). Default: home + XDG + `/etc/gitconfig`. */
  globalConfigFiles?: readonly string[];
  /** Upper bound on read-only entries before the plan is refused. Default 512. */
  maxReadOnly?: number;
  /** `whole` (default): every in-root git dir read-only. `metadata`: commits stay possible. */
  gitDirMode?: GitDirProtectionMode;
}

/** Metadata inside a git dir that git reads as config / executes / follows (metadata mode). */
const GIT_DIR_METADATA_FILES = ['config', 'config.worktree', 'commondir', 'gitdir'] as const;
const GIT_DIR_METADATA_DIRS = ['hooks', 'info'] as const;
const MAX_GITLINKS_PER_INDEX = 1024;
const MAX_INDEX_BYTES = 256 * 1024 * 1024;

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
 * `root/.git` is always considered, and so is the `.git` of every gitlink (submodule) recorded in
 * a protected index, at any depth. In `metadata` mode missing `hooks/` / `info/` dirs of in-root
 * git dirs are created (empty) so they can be bound read-only.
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
  const mode: GitDirProtectionMode = options.gitDirMode ?? 'whole';
  const plan: WorkspaceGitProtectionPlan = {
    readOnly: [],
    redactedConfigs: [],
    externalGitDirs: [],
    mode,
    pinnedDirs: [],
    gitEntries: [],
    repos: [],
    wholeGitDirs: [],
  };
  if (realRoot.split(/[\\/]+/).includes('.git')) {
    plan.refusal = 'the terminal root lies inside a .git directory; its contents are executed by the host git, so the launch is refused.';
    return plan;
  }
  const roSeen = new Set<string>();
  const pinSeen = new Set<string>();
  const configSeen = new Set<string>();
  const gitDirSeen = new Set<string>();
  /** Maps a real in-root path back to its path under `root` (what the sandbox sees). */
  const toRootPath = (real: string): string => (real === realRoot ? rootAbs : join(rootAbs, real.slice(realRoot.length + 1)));
  const inRoot = (real: string) => insideOrEqual(realRoot, real);
  /** A path under the real root expressed under `root`; other paths unchanged. */
  const rootish = (p: string): string => (insideOrEqual(realRoot, p) ? toRootPath(p) : p);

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

  /** Pins an in-root real dir: re-bound onto itself so it cannot be renamed / replaced. */
  const pin = (real: string) => {
    if (!inRoot(real) || real === realRoot) return;
    const p = toRootPath(real);
    if (pinSeen.has(p)) return;
    pinSeen.add(p);
    plan.pinnedDirs.push(p);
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

  /** In-root targets of symlinks found directly inside `dir` (the links themselves sit in `dir`). */
  const protectLinkTargets = (dir: string, only?: ReadonlySet<string>) => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names.slice(0, 256)) {
      if (only && !only.has(n)) continue;
      const p = join(dir, n);
      try {
        if (lstatSync(p).isSymbolicLink()) addReadOnly(p);
      } catch {
        // gone
      }
    }
  };

  const isLink = (p: string): boolean => {
    try {
      return lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  };

  /**
   * Metadata mode, one in-root git dir: pin it (and every dir between the `.git` it lives in and
   * itself), bind its metadata read-only, create missing `hooks/` / `info/` so they can be bound.
   */
  const protectGitDirMetadata = (real: string, worktreeTop: string | null) => {
    const metaNames = [...GIT_DIR_METADATA_FILES, ...GIT_DIR_METADATA_DIRS];
    if (metaNames.some((n) => isLink(join(real, n)))) {
      // A symlink inside a writable dir can be replaced; the whole git dir becomes read-only.
      addReadOnly(real);
      plan.wholeGitDirs.push(toRootPath(real));
      plan.repos.push({ gitDir: toRootPath(real), worktreeTop, whole: true });
      protectLinkTargets(real, new Set(metaNames));
      return;
    }
    const rel = real.slice(realRoot.length + 1).split(sep);
    const firstGit = rel.indexOf('.git');
    if (firstGit >= 0 && firstGit < rel.length - 1) {
      for (let j = firstGit; j < rel.length - 1; j++) pin(join(realRoot, ...rel.slice(0, j + 1)));
    }
    pin(real);
    for (const d of GIT_DIR_METADATA_DIRS) {
      const p = join(real, d);
      try {
        lstatSync(p);
      } catch {
        try {
          mkdirSync(p);
        } catch {
          // left to the post-run audit
        }
      }
      addReadOnly(p);
    }
    for (const f of GIT_DIR_METADATA_FILES) addReadOnly(join(real, f));
    plan.repos.push({ gitDir: toRootPath(real), worktreeTop, whole: false });
  };

  /** Worktree top of a submodule / linked-worktree git dir (`core.worktree`, `gitdir` file). */
  const worktreeTopOf = (gitDirReal: string): string | null => {
    const wt = parseGitConfig(readSmall(join(gitDirReal, 'config')) ?? '').find((e) => e.section === 'core' && e.key === 'worktree');
    if (wt?.value) return resolve(gitDirReal, wt.value);
    const back = readSmall(join(gitDirReal, 'gitdir'))?.trim();
    if (back) return dirname(resolve(gitDirReal, back));
    return null;
  };

  /** Protects one git dir (in-root: read-only / metadata; outside: recorded) and inspects its configs. */
  const visitGitDir = (gitDir: string, worktreeTop: string, depth = 0, ownWorktree: string | null = worktreeTop) => {
    const real = realOrNull(gitDir);
    if (!real || gitDirSeen.has(real)) return;
    gitDirSeen.add(real);
    if (inRoot(real)) {
      const own = ownWorktree === null ? null : rootish(realOrNull(ownWorktree) ?? ownWorktree);
      if (mode === 'metadata') protectGitDirMetadata(real, own);
      else {
        addReadOnly(real);
        plan.repos.push({ gitDir: toRootPath(real), worktreeTop: own, whole: true });
      }
    } else if (!plan.externalGitDirs.includes(real)) plan.externalGitDirs.push(real);
    for (const name of ['config', 'config.worktree']) visitConfig(join(real, name), worktreeTop, 0);
    // Symlinks directly inside the git dir (whole mode) or its hooks/ whose target is inside the root.
    if (mode === 'whole') protectLinkTargets(real);
    protectLinkTargets(join(real, 'hooks'));
    // A linked worktree's git dir names the shared repository in `commondir`.
    const common = readSmall(join(real, 'commondir'))?.trim();
    if (common && depth === 0) visitGitDir(isAbsolute(common) ? common : resolve(real, common), worktreeTop, 1, null);
    // Submodule repositories and linked-worktree git dirs under an in-root git dir.
    if (depth === 0 && inRoot(real)) {
      const walkModules = (dir: string, d: number) => {
        if (d > 4) return;
        let names: string[] = [];
        try {
          names = readdirSync(dir);
        } catch {
          return;
        }
        if (mode === 'metadata' && d > 0 && names.includes('HEAD') && names.includes('config')) {
          // A submodule / linked-worktree git dir: protect it like any other, then keep walking
          // its own `modules/` (nested submodules).
          visitGitDir(dir, worktreeTop, 1, worktreeTopOf(dir));
          walkModules(join(dir, 'modules'), d + 1);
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

  const queue: string[] = [join(rootAbs, '.git'), ...gitEntries.map((g) => resolve(g))];
  const queued = new Set<string>(queue);
  /** Submodules: the `.git` of every gitlink in a protected index is protected too, at any depth. */
  const enqueueGitlinks = () => {
    for (const repo of plan.repos) {
      if (!repo.worktreeTop) continue;
      const realGitDir = realOrNull(repo.gitDir);
      if (!realGitDir) continue;
      const links = readGitIndexGitlinks(join(realGitDir, 'index'), gitHashBytes(realGitDir)) ?? [];
      for (const l of links.slice(0, MAX_GITLINKS_PER_INDEX)) {
        const entry = gitlinkGitEntry(repo.worktreeTop, l);
        if (!entry) continue;
        const anc = realAncestor(entry);
        if (!anc || !inRoot(anc) || queued.has(entry)) continue;
        queued.add(entry);
        queue.push(entry);
      }
    }
  };
  for (let i = 0; i < queue.length || (enqueueGitlinks(), i < queue.length); i++) {
    const entry = queue[i];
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
      plan.gitEntries.push(entry);
      visitGitDir(entry, worktreeTop);
    } else if (st.isFile()) {
      plan.gitEntries.push(entry);
      // gitfile: `gitdir: <path>` (linked worktree / submodule). The pointer itself is protected.
      addReadOnly(entry);
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readSmall(entry) ?? '');
      if (m) visitGitDir(isAbsolute(m[1]) ? m[1] : resolve(worktreeTop, m[1]), worktreeTop);
    }
    // Conventional in-tree hook dirs (husky, plain .githooks).
    for (const d of ['.husky', '.githooks']) addReadOnly(join(worktreeTop, d));
    protectConfigTargets(globalEntries, worktreeTop);
  }
  if (plan.readOnly.length + plan.pinnedDirs.length > maxReadOnly) {
    plan.refusal = `more than ${maxReadOnly} git paths need protection; refusing rather than protecting only some.`;
  }
  // Parents before children; entries already inside a read-only dir need no bind of their own.
  plan.readOnly.sort((a, b) => a.path.length - b.path.length);
  const dirs = plan.readOnly.filter((r) => r.kind === 'dir').map((r) => r.path);
  plan.readOnly = plan.readOnly.filter((r) => !dirs.some((d) => d !== r.path && insideOrEqual(d, r.path)));
  plan.pinnedDirs.sort((a, b) => a.length - b.length);
  plan.pinnedDirs = plan.pinnedDirs.filter((p) => !dirs.some((d) => insideOrEqual(d, p)));
  return plan;
}

/** Object hash width of a repository (`extensions.objectFormat = sha256` → 32 bytes). */
function gitHashBytes(gitDirReal: string): number {
  const cfgs = [join(gitDirReal, 'config')];
  const common = readSmall(join(gitDirReal, 'commondir'))?.trim();
  if (common) cfgs.push(join(resolve(gitDirReal, common), 'config'));
  for (const c of cfgs) {
    const fmt = parseGitConfig(readSmall(c) ?? '').find((e) => e.section === 'extensions' && e.key === 'objectformat');
    if (fmt) return fmt.value.toLowerCase() === 'sha256' ? 32 : 20;
  }
  return 20;
}

/**
 * Host path of the `.git` entry of the gitlink `link` (an index path, always `/`-separated) in
 * the worktree `worktreeTop`. The index is writable inside the sandbox, so a name that could leave
 * the worktree (`..`, `.`, an empty component, a `\\`, a drive `:` or NUL) gives `null` rather than
 * a path: `join` would resolve `..` and point the audit at a sibling repository.
 */
export function gitlinkGitEntry(worktreeTop: string, link: string): string | null {
  const parts = link.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || /[\\:\0]/.test(p))) return null;
  return join(worktreeTop, ...parts, '.git');
}

/**
 * Paths of the gitlink (submodule, mode 160000) entries of a git index (versions 2-4, split
 * index included). `null` when the file is missing or cannot be parsed.
 */
export function readGitIndexGitlinks(indexPath: string, hashBytes = 20): string[] | null {
  let buf: Buffer;
  try {
    const st = statSync(indexPath);
    if (!st.isFile() || st.size > MAX_INDEX_BYTES) return null;
    buf = readFileSync(indexPath);
  } catch {
    return null;
  }
  const parsed = parseGitIndexGitlinks(buf, hashBytes);
  if (!parsed) return null;
  const out = parsed.links;
  if (parsed.sharedIndex) {
    // Split index: the shared base lives next to the index.
    const shared = readGitIndexGitlinks(join(dirname(indexPath), `sharedindex.${parsed.sharedIndex}`), hashBytes);
    if (shared === null) return null;
    for (const l of shared) if (!out.includes(l)) out.push(l);
  }
  return out;
}

function parseGitIndexGitlinks(buf: Buffer, hb: number): { links: string[]; sharedIndex?: string } | null {
  if (buf.length < 12 + hb || buf.toString('latin1', 0, 4) !== 'DIRC') return null;
  const version = buf.readUInt32BE(4);
  if (version < 2 || version > 4) return null;
  const count = buf.readUInt32BE(8);
  const end = buf.length - hb;
  const links: string[] = [];
  let off = 12;
  let prev: Buffer = Buffer.alloc(0);
  for (let i = 0; i < count; i++) {
    const fixed = 40 + hb + 2;
    if (off + fixed > end) return null;
    const mode = buf.readUInt32BE(off + 24);
    const flags = buf.readUInt16BE(off + 40 + hb);
    const extended = version >= 3 && (flags & 0x4000) !== 0;
    const head = fixed + (extended ? 2 : 0);
    let nameStart = off + head;
    let name: Buffer;
    if (version === 4) {
      // Prefix-compressed path: varint (bytes to strip from the previous path) + NUL-terminated suffix.
      let c = buf[nameStart++];
      if (c === undefined) return null;
      let strip = c & 127;
      while (c & 128) {
        c = buf[nameStart++];
        if (c === undefined) return null;
        strip = ((strip + 1) << 7) + (c & 127);
      }
      const nul = buf.indexOf(0, nameStart);
      if (nul < 0 || nul > end || strip > prev.length) return null;
      name = Buffer.concat([prev.subarray(0, prev.length - strip), buf.subarray(nameStart, nul)]);
      off = nul + 1;
    } else {
      const nul = buf.indexOf(0, nameStart);
      if (nul < 0 || nul > end) return null;
      name = buf.subarray(nameStart, nul);
      off += (head + name.length + 8) & ~7;
    }
    prev = name;
    if ((mode & 0o170000) === 0o160000) links.push(name.toString('utf8'));
  }
  // Extensions: 4-byte signature + 4-byte size. `link` = split index (shared index hash first).
  let sharedIndex: string | undefined;
  while (off + 8 <= end) {
    const sig = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32BE(off + 4);
    if (sig === 'link' && size >= hb) {
      const h = buf.subarray(off + 8, off + 8 + hb);
      if (h.some((b) => b !== 0)) sharedIndex = h.toString('hex');
    }
    off += 8 + size;
  }
  return { links, ...(sharedIndex ? { sharedIndex } : {}) };
}

export interface WorkspaceGitAuditResult {
  /** New git metadata created during the run, renamed out of git's reach. */
  quarantined: Array<{ path: string; movedTo: string; reason: string }>;
  /** Things the audit could not check or move (fail-open is reported, never silent). */
  problems: string[];
}

/** Suffix of quarantined git metadata (`.git.agent-os-quarantined-<ms>`); git never reads it. */
export const SANDBOX_GIT_QUARANTINE_SUFFIX = '.agent-os-quarantined';

/**
 * Post-run audit for `metadata`-mode plans (a mount namespace cannot stop a sandboxed command
 * from creating new entries in a writable tree). Renames, out of git's reach:
 *  - any `.git` (dir, gitfile or symlink) that the plan did not protect — found by the bounded
 *    workspace `gitEntries` scan given here and by the gitlinks of every protected index (a new
 *    gitlink to a planted nested repository makes the host's `git status` run that repository's
 *    `core.fsmonitor`);
 *  - a new `commondir` / `config.worktree` / `gitdir` / `hooks` / `info` in a protected git dir
 *    (`commondir` redirects the whole repository config).
 */
export function auditWorkspaceGitAfterRun(
  plan: WorkspaceGitProtectionPlan,
  scannedGitEntries: readonly string[],
  now: () => number = Date.now,
): WorkspaceGitAuditResult {
  const result: WorkspaceGitAuditResult = { quarantined: [], problems: [] };
  if (plan.mode !== 'metadata') return result;
  const known = new Set(plan.gitEntries.map((p) => resolve(p)));
  const isProtected = (p: string) =>
    plan.readOnly.some((r) => (r.kind === 'dir' ? insideOrEqual(resolve(r.path), p) : resolve(r.path) === p));
  const quarantine = (p: string, reason: string) => {
    const movedTo = `${p}${SANDBOX_GIT_QUARANTINE_SUFFIX}-${now()}`;
    try {
      renameSync(p, movedTo);
      result.quarantined.push({ path: p, movedTo, reason });
    } catch (err) {
      result.problems.push(`could not quarantine ${p} (${reason}): ${(err as Error).message}`);
    }
  };
  const exists = (p: string) => {
    try {
      lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  const candidates = new Set<string>(scannedGitEntries.map((p) => resolve(p)));
  for (const repo of plan.repos) {
    if (!repo.worktreeTop) continue;
    const links = readGitIndexGitlinks(join(repo.gitDir, 'index'), gitHashBytes(repo.gitDir));
    if (links === null) {
      if (exists(join(repo.gitDir, 'index'))) result.problems.push(`index of ${repo.gitDir} could not be parsed; its gitlinks were not audited`);
      continue;
    }
    for (const l of links.slice(0, MAX_GITLINKS_PER_INDEX)) {
      const entry = gitlinkGitEntry(repo.worktreeTop, l);
      if (entry) candidates.add(resolve(entry));
    }
  }
  for (const c of candidates) {
    if (known.has(c) || !exists(c)) continue;
    quarantine(c, 'git repository created inside the sandbox');
  }
  for (const repo of plan.repos) {
    if (repo.whole) continue;
    for (const n of [...GIT_DIR_METADATA_FILES, ...GIT_DIR_METADATA_DIRS]) {
      const p = join(repo.gitDir, n);
      if (!isProtected(resolve(p)) && exists(p)) quarantine(p, `${n} created inside a protected git dir during the run`);
    }
  }
  return result;
}

/** Seatbelt regex literal escaping (path → POSIX ERE inside `#"…"`). */
export function seatbeltRegexEscape(p: string): string {
  return p.replace(/[.^$|()[\]{}*+?\\]/g, (c) => `\\${c}`).replace(/"/g, '\\"');
}

/**
 * Seatbelt `(deny file-write* (regex #"…"))` patterns for `metadata` mode (mirrored by the Rust
 * planner). Seatbelt checks the path of every create / rename / unlink, so unlike a mount
 * namespace it can refuse NEW entries: no `.git` may be created, renamed or replaced anywhere
 * under the root, and no `config` / `config.worktree` / `commondir` / `gitdir` / `hooks/` /
 * `info/` may be written in any git dir (top level, nested, `.git/modules/**`,
 * `.git/worktrees/*`), nor anything under `.husky` / `.githooks`. Objects, refs, the index,
 * `HEAD`, logs, `packed-refs`, `COMMIT_EDITMSG` and `ORIG_HEAD` stay writable.
 */
export function seatbeltGitMetadataDenyWriteRegexes(root: string): string[] {
  const r = seatbeltRegexEscape(root.replace(/\\/g, '/').replace(/\/+$/, ''));
  const gitDir = `^${r}(/.*)?/\\.git(/(modules|worktrees)/.+)?`;
  return [
    `^${r}(/.*)?/\\.git$`,
    `${gitDir}/(config|config\\.worktree|commondir|gitdir)$`,
    `${gitDir}/(hooks|info)(/.*)?$`,
    `^${r}(/.*)?/\\.(husky|githooks)(/.*)?$`,
  ];
}
