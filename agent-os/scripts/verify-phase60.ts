#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Phase 60 (`v8.5.0`) Verification Suite —
 * Unified Local Inference Compositor & Cross-Engine Control Plane (`V9-18`, `V9-19`).
 *
 * Runs all three Phase 60 sprint verifiers in order:
 *  1. Sprint 60.0.1: `verify-phase60-serve-local.ts` (loopback gateway, discovery, auth/SSRF/caps, CLI)
 *  2. Sprint 60.0.2: `verify-phase60-tiered-router.ts` (target-verifier rollback, 8-key KV isolation, Desktop routes)
 *  3. Sprint 60.0.3: `verify-phase60-compositor-ui.ts` (Desktop LocalCompositorPanel, doctor, Chrome CDP 1440px/390px)
 */

import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const SUITES = [
  'agent-os/scripts/verify-phase60-serve-local.ts',
  'agent-os/scripts/verify-phase60-tiered-router.ts',
  'agent-os/scripts/verify-phase60-compositor-ui.ts',
];

for (const rel of SUITES) {
  console.log(`\n>>> Running ${rel} ...`);
  const res = spawnSync(process.execPath, [TSX_CLI, join(REPO_ROOT, rel)], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    console.error(`FAILED: ${rel} exited with code ${res.status ?? 1}`);
    process.exit(res.status ?? 1);
  }
}

console.log('\nPASS: All Phase 60 (v8.5.0) unified verification suites succeeded.');
