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
