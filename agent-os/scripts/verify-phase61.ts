#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Phase 61 (`v8.6.0`) Verification Suite —
 * Full-Stack Convergence, Fleet Operations & Delivery Record v1.1 (`V9-20`, `V9-21`, `V9-24`).
 *
 * Runs all three Phase 61 sprint verifiers in order:
 *  1. Sprint 61.0.1: `verify-phase61-delivery-v1-1.ts` (18 v1.0 + 20 v1.1 vectors across TS/Python/Go/Rust//verify/)
 *  2. Sprint 61.0.2: `verify-phase61-fairness-and-migration.ts` (multi-tenant fairness, SQLite v3/v4->v5 & PG16)
 *  3. Sprint 61.0.3: `verify-phase61-fleet-and-cdp.ts` (E2E lineage, mid-flight policy isolation, 0-leak canary & Chrome CDP)
 */

import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const SUITES = [
  'agent-os/scripts/verify-phase61-delivery-v1-1.ts',
  'agent-os/scripts/verify-phase61-fairness-and-migration.ts',
  'agent-os/scripts/verify-phase61-fleet-and-cdp.ts',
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

console.log('\nPASS: All Phase 61 (v8.6.0) unified verification suites succeeded.');
