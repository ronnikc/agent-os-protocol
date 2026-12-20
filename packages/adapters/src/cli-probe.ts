// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shell-free CLI binary resolution and `--version` probing helpers
 * (`@agent-os/adapters`).
 *
 * Replaces `execSync(\`${path} --version\`)` and `execSync('where/which ...')`
 * across runtime adapters so resolved paths containing spaces or shell
 * metacharacters can never be interpreted as shell commands.
 */

import { execFileSync } from 'node:child_process';

const SAFE_BINARY_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const UNSAFE_PATH_CHARS_RE = /[\r\n\0&|<>^%!`$();]/;

/**
 * Resolves a CLI binary on `PATH` using `execFileSync` (zero shell).
 * Falls back to `win32Fallback` on Windows or `binaryName` elsewhere.
 */
export function resolveCliBinary(binaryName: string, win32Fallback: string): string {
  if (!SAFE_BINARY_NAME_RE.test(binaryName)) {
    throw new Error('CLI_PROBE_UNSAFE_BINARY_NAME');
  }
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const out = execFileSync(locator, [binaryName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) {
      return process.platform === 'win32' ? win32Fallback : binaryName;
    }
    if (process.platform === 'win32') {
      const exe = lines.find((l) => l.toLowerCase().endsWith('.exe'));
      if (exe) return exe;
    }
    return lines[0]!;
  } catch {
    return process.platform === 'win32' ? win32Fallback : binaryName;
  }
}

/**
 * Safely runs `<resolvedPath> --version` without shell interpolation.
 * Rejects control characters and shell metacharacters before execution.
 * On Windows, `.cmd`/`.bat` shims are invoked via `ComSpec /d /c` (with quotes
 * also rejected) to comply with Node's hardened `execFileSync` behavior while
 * keeping arguments isolated from shell injection.
 */
export function probeCliVersion(resolvedPath: string): string {
  if (
    typeof resolvedPath !== 'string' ||
    resolvedPath.trim().length === 0 ||
    resolvedPath.length > 1024 ||
    UNSAFE_PATH_CHARS_RE.test(resolvedPath)
  ) {
    throw new Error('CLI_PROBE_UNSAFE_PATH');
  }
  const target = resolvedPath.trim();
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(target)) {
    if (target.includes('"')) {
      throw new Error('CLI_PROBE_UNSAFE_PATH');
    }
    const comspec = process.env.ComSpec || 'cmd.exe';
    return execFileSync(comspec, ['/d', '/c', target, '--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    }).trim();
  }
  return execFileSync(target, ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
  }).trim();
}
