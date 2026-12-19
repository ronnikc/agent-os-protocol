// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * gitignore-compatible `.agent-os-forgeignore` matcher + non-negatable credential denylist
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Supports `*`, `**`, `?`, character classes (`[a-z]`, `[!x]`), leading `/` anchoring,
 * patterns containing `/` anchored to the root, trailing `/` directory-only rules, `!`
 * negation with last-match-wins, comments / blank lines, escaped `\#` / `\!` / trailing
 * spaces, and case-insensitive matching on win32/darwin. As in git, a path is ignored when
 * any ancestor directory is ignored (a negation cannot re-include a file inside an
 * ignored directory).
 *
 * The built-in denylist (`.git/`, `.agent-os/`, `node_modules/`, `.env*`, keys, credential
 * files…) is evaluated case-insensitively and can never be negated by user rules.
 */

import { join } from 'node:path';
import { isCaseInsensitivePlatform, readFileCapped } from './forge-paths.js';

export const FORGE_IGNORE_FILENAME = '.agent-os-forgeignore';

export interface ForgeIgnoreRule {
  pattern: string;
  negate: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

/** Directory names that are always excluded at any depth. */
export const FORGE_DENIED_DIRECTORIES: readonly string[] = ['.git', '.agent-os', 'node_modules'];

/** Credential / secret file name globs that are always excluded (case-insensitive). */
export const FORGE_DENIED_FILE_GLOBS: readonly string[] = [
  '.env',
  '.env*',
  '*.env',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.jks',
  '*.keystore',
  '*.kdbx',
  '*.tfvars',
  '*.tfvars.json',
  '*.tfstate',
  '*.tfstate.*',
  'id_rsa*',
  'id_dsa*',
  'id_ecdsa*',
  'id_ed25519*',
  'credentials.json',
  'credentials',
  'service-account*.json',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.htpasswd',
  '.dockercfg',
  '.pgpass',
];

/** Default (user-negatable) build-output exclusions. */
const DEFAULT_RULE_LINES = ['dist/', 'target/', 'coverage/', '.next/'];

function escapeRegexChar(ch: string): string {
  return /[\\^$.*+?()[\]{}|/-]/.test(ch) ? `\\${ch}` : ch;
}

/** Converts one path segment glob (no `/`) into a regex source fragment. */
function segmentToRegex(seg: string): string {
  let out = '';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (ch === '\\') {
      const next = seg[i + 1];
      if (next !== undefined) {
        out += escapeRegexChar(next);
        i++;
      } else {
        out += '\\\\';
      }
    } else if (ch === '*') {
      while (seg[i + 1] === '*') i++;
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      let j = i + 1;
      let cls = '';
      if (seg[j] === '!' || seg[j] === '^') {
        cls += '^';
        j++;
      }
      if (seg[j] === ']') {
        cls += '\\]';
        j++;
      }
      let closed = false;
      for (; j < seg.length; j++) {
        const c = seg[j]!;
        if (c === ']') {
          closed = true;
          break;
        }
        if (c === '\\' && j + 1 < seg.length) {
          cls += `\\${seg[j + 1]}`;
          j++;
        } else if (c === '/') {
          break;
        } else {
          cls += c === '^' || c === '[' ? `\\${c}` : c;
        }
      }
      if (closed && cls.replace(/^\^/, '').length > 0) {
        out += `(?![/])[${cls}]`;
        i = j;
      } else {
        out += '\\[';
      }
    } else {
      out += escapeRegexChar(ch);
    }
  }
  return out;
}

/** Converts a (leading-slash-stripped) gitignore glob into a full anchored regex source. */
export function globToRegExpSource(glob: string, anchored: boolean): string {
  const segs = glob.split('/');
  let out = '';
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const last = i === segs.length - 1;
    if (seg === '**') {
      out += last ? '.*' : '(?:.*/)?';
      continue;
    }
    out += segmentToRegex(seg) + (last ? '' : '/');
  }
  return anchored ? `^${out}$` : `^(?:.*/)?${out}$`;
}

/** Parses gitignore-syntax text into ordered rules. */
export function parseForgeIgnore(text: string, opts: { caseInsensitive?: boolean } = {}): ForgeIgnoreRule[] {
  const flags = opts.caseInsensitive ? 'i' : '';
  const rules: ForgeIgnoreRule[] = [];
  for (const rawLine of String(text).split('\n')) {
    let line = rawLine.replace(/\r$/, '');
    if (line.length === 0 || line.startsWith('#')) continue;
    // Strip trailing unescaped spaces (an escaped "\ " keeps one space).
    line = line.replace(/(?<!\\)[ \t]+$/, '');
    if (line.length === 0) continue;
    let negate = false;
    if (line.startsWith('!')) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith('\\!') || line.startsWith('\\#')) {
      line = line.slice(1);
    }
    let dirOnly = false;
    while (line.endsWith('/') && !line.endsWith('\\/')) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (line.length === 0) continue;
    let anchored = false;
    if (line.startsWith('/')) {
      anchored = true;
      line = line.replace(/^\/+/, '');
    } else if (line.includes('/')) {
      anchored = true;
    }
    if (line.length === 0) continue;
    let regex: RegExp;
    try {
      regex = new RegExp(globToRegExpSource(line, anchored), flags);
    } catch {
      continue;
    }
    rules.push({ pattern: rawLine, negate, dirOnly, anchored, regex });
  }
  return rules;
}

const DENIED_FILE_REGEXES = FORGE_DENIED_FILE_GLOBS.map(
  (g) => new RegExp(`^${segmentToRegex(g)}$`, 'i'),
);
const DENIED_DIR_SET = new Set(FORGE_DENIED_DIRECTORIES.map((d) => d.toLowerCase()));

/** True when the path (or any of its directory segments) is on the non-negatable denylist. */
export function isForgeDeniedPath(relPosix: string, isDir = false): boolean {
  const segs = relPosix.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segs.length === 0) return false;
  const dirSegs = isDir ? segs : segs.slice(0, -1);
  if (dirSegs.some((s) => DENIED_DIR_SET.has(s.toLowerCase()))) return true;
  const base = segs[segs.length - 1]!;
  if (isDir) return false;
  if (DENIED_DIR_SET.has(base.toLowerCase())) return true;
  return DENIED_FILE_REGEXES.some((re) => re.test(base));
}

export class ForgeIgnoreMatcher {
  readonly rules: readonly ForgeIgnoreRule[];

  constructor(userRulesText = '', opts: { caseInsensitive?: boolean; includeDefaults?: boolean } = {}) {
    const ci = opts.caseInsensitive ?? isCaseInsensitivePlatform();
    const defaults = opts.includeDefaults === false ? [] : parseForgeIgnore(DEFAULT_RULE_LINES.join('\n'), { caseInsensitive: ci });
    this.rules = [...defaults, ...parseForgeIgnore(userRulesText, { caseInsensitive: ci })];
  }

  /** Loads `<workspaceDir>/.agent-os-forgeignore` (bounded read; symlinked ignore files are refused). */
  static fromWorkspace(workspaceDir: string, opts: { platform?: NodeJS.Platform } = {}): ForgeIgnoreMatcher {
    const res = readFileCapped(join(workspaceDir, FORGE_IGNORE_FILENAME), 256 * 1024);
    const text = res.ok ? res.data.toString('utf8') : '';
    return new ForgeIgnoreMatcher(text, { caseInsensitive: isCaseInsensitivePlatform(opts.platform) });
  }

  /** Last-match-wins evaluation of the rules for a single path (no ancestor walk). */
  matches(relPosix: string, isDir: boolean): boolean {
    const p = relPosix.replace(/\\/g, '/').replace(/^\/+/, '');
    let ignored = false;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.regex.test(p)) ignored = !rule.negate;
    }
    return ignored;
  }

  /** Entry check used during a directory walk (ancestors already admitted). */
  isIgnoredEntry(relPosix: string, isDir: boolean): boolean {
    return isForgeDeniedPath(relPosix, isDir) || this.matches(relPosix, isDir);
  }

  /** Full check for an arbitrary path: denylist, then every ancestor directory, then the path. */
  isIgnored(relPosix: string, isDir = false): boolean {
    const p = relPosix.replace(/\\/g, '/').replace(/^\/+/, '');
    const segs = p.split('/').filter(Boolean);
    if (segs.length === 0) return false;
    if (isForgeDeniedPath(p, isDir)) return true;
    for (let i = 1; i < segs.length; i++) {
      if (this.matches(segs.slice(0, i).join('/'), true)) return true;
    }
    return this.matches(p, isDir);
  }
}
