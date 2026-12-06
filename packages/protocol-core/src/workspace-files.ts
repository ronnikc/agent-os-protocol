// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hardened Workspace File Boundary, Secret-File Denylist & Bounded Search (Phase 8 Sprint 8.0.0)
 *
 * Enforces strict confinement inside `activeWorkspaceDir` (preventing path traversal,
 * sibling-prefix escapes, NUL byte injection, and secret file reads/writes — R8-01).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';

const BLOCKED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.husky',
  '.claude',
]);

const BLOCKED_FILE_PATTERNS: RegExp[] = [
  /^\.env($|\.)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_rsa(\.pub)?$/i,
  /^id_ed25519(\.pub)?$/i,
  /^secrets\.vault\.json$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
];

export interface BlockedPathResult {
  blocked: boolean;
  reason?: string;
}

export function isBlockedWorkspacePath(relPath: string): BlockedPathResult {
  const normalized = relPath.replace(/\\/g, '/').trim();
  if (!normalized) return { blocked: false };
  const parts = normalized.split('/').filter(Boolean);
  for (const part of parts) {
    if (part === '.' || part === '..') {
      return { blocked: true, reason: `Path segment "${part}" is not allowed.` };
    }
    if (BLOCKED_SEGMENTS.has(part)) {
      return { blocked: true, reason: `Directory "${part}" is restricted.` };
    }
    for (const pattern of BLOCKED_FILE_PATTERNS) {
      if (pattern.test(part)) {
        return { blocked: true, reason: `Sensitive file "${part}" is blocked by workspace security policy.` };
      }
    }
  }
  return { blocked: false };
}

export type SafeWorkspacePathResult =
  | { ok: true; fullPath: string; relPath: string }
  | { ok: false; error: string; status: number };

export function resolveWorkspaceSafePath(
  workspaceRoot: string,
  requestedPath: string,
): SafeWorkspacePathResult {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    return { ok: false, error: 'Invalid workspace root.', status: 500 };
  }
  const raw = typeof requestedPath === 'string' ? requestedPath : '';
  if (raw.includes('\0')) {
    return { ok: false, error: 'NUL byte blocked in path.', status: 403 };
  }
  const trimmed = raw.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, error: 'Absolute paths are blocked.', status: 403 };
  }
  if (trimmed.split('/').some((seg) => seg === '..')) {
    return { ok: false, error: 'Path traversal blocked.', status: 403 };
  }

  const rootAbs = resolve(workspaceRoot);
  const fullPath = trimmed ? resolve(rootAbs, trimmed) : rootAbs;
  const rel = relative(rootAbs, fullPath);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, error: 'Path escapes active workspace root.', status: 403 };
  }

  const normalizedRel = rel.replace(/\\/g, '/');
  const blocked = isBlockedWorkspacePath(normalizedRel);
  if (blocked.blocked) {
    return { ok: false, error: blocked.reason || 'Access denied.', status: 403 };
  }

  return { ok: true, fullPath, relPath: normalizedRel };
}

export interface WorkspaceSearchMatch {
  path: string;
  matchKind: 'filename' | 'content';
  line?: number;
  snippet?: string;
}

export interface WorkspaceSearchOptions {
  maxResults?: number;
  maxFilesScanned?: number;
  maxFileBytes?: number;
}

function isLikelyBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 1024));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

export function searchWorkspaceFiles(
  workspaceRoot: string,
  query: string,
  opts: WorkspaceSearchOptions = {},
): { matches: WorkspaceSearchMatch[]; filesScanned: number; truncated: boolean } {
  const needle = (query || '').trim().toLowerCase();
  if (!needle) {
    return { matches: [], filesScanned: 0, truncated: false };
  }

  const maxResults = Math.max(1, Math.min(opts.maxResults ?? 40, 200));
  const maxFilesScanned = Math.max(10, Math.min(opts.maxFilesScanned ?? 800, 5000));
  const maxFileBytes = Math.max(4096, Math.min(opts.maxFileBytes ?? 262_144, 1_048_576));

  const rootAbs = resolve(workspaceRoot);
  if (!existsSync(rootAbs)) {
    return { matches: [], filesScanned: 0, truncated: false };
  }

  const matches: WorkspaceSearchMatch[] = [];
  let filesScanned = 0;
  let truncated = false;
  const queue: string[] = [''];

  while (queue.length > 0 && matches.length < maxResults && filesScanned < maxFilesScanned) {
    const relDir = queue.shift()!;
    const absDir = relDir ? join(rootAbs, relDir) : rootAbs;
    let entries: string[];
    try {
      entries = readdirSync(absDir);
    } catch {
      continue;
    }

    for (const name of entries) {
      if (matches.length >= maxResults || filesScanned >= maxFilesScanned) {
        truncated = true;
        break;
      }
      const relPath = relDir ? `${relDir}/${name}` : name;
      if (isBlockedWorkspacePath(relPath).blocked) continue;
      const absPath = join(absDir, name);
      let stat;
      try {
        stat = statSync(absPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        queue.push(relPath);
        continue;
      }
      if (!stat.isFile()) continue;

      filesScanned += 1;
      const fileLower = relPath.toLowerCase();
      if (fileLower.includes(needle) || basename(relPath).toLowerCase().includes(needle)) {
        matches.push({ path: relPath, matchKind: 'filename' });
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
      }

      if (stat.size <= maxFileBytes && stat.size > 0) {
        try {
          const buf = readFileSync(absPath);
          if (isLikelyBinary(buf)) continue;
          const text = buf.toString('utf8');
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(needle)) {
              matches.push({
                path: relPath,
                matchKind: 'content',
                line: i + 1,
                snippet: lines[i].trim().slice(0, 160),
              });
              break;
            }
          }
        } catch {
          // Skip unreadable files
        }
      }
    }
  }

  return { matches, filesScanned, truncated };
}
