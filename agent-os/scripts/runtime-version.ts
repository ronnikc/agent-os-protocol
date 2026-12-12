// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Dynamic Runtime Version Helper (Phase 26 — R26-08).
 *
 * Reads the root `package.json` version once and caches it so Panel telemetry routes,
 * audit exports, SARIF emitters, and CLIs never drift behind version bumps.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let cachedVersion: string | null = null;

export function getRuntimeVersion(): string {
  if (cachedVersion) return cachedVersion;
  const candidates = [
    resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json'),
    resolve(process.cwd(), 'package.json'),
  ];
  for (const pkgPath of candidates) {
    try {
      if (!existsSync(pkgPath)) continue;
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        cachedVersion = parsed.version.trim();
        return cachedVersion;
      }
    } catch {
      // Try next candidate
    }
  }
  cachedVersion = '0.0.0-dev';
  return cachedVersion;
}
