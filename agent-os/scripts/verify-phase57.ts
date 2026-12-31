#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Phase 57 (`v8.2.0`) Verification Gate (`verify-phase57`):
 * Runs all Phase 57 suites in strict dependency order:
 *   1. Sprint 57.0.1 — Human Ownership, Single-Use Claim Links & `/agents` Opaque Cursor API (`V9-08`, `V9-12`)
 *   2. Sprint 57.0.2 — Async Collaboration, Personal Decisions Reply-Back, Sandboxed Rich Previews & Chrome CDP (`V9-09`, `V9-10`, `V9-11`)
 *   3. Sprint 57.0.3 — Periodic Consistent Encrypted Bucket Snapshots & Section 7.2 Cold-Start Restore (`V9-13`)
 */

import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const SUITES = [
  'agent-os/scripts/verify-phase57-ownership-and-cursors.ts',
  'agent-os/scripts/verify-phase57-collaboration-ui.ts',
  'agent-os/scripts/verify-phase57-bucket-snapshot.ts',
] as const;

for (const script of SUITES) {
  console.log(`\n>>> Running ${script} ...`);
  const res = spawnSync(process.execPath, [TSX_CLI, join(REPO_ROOT, script)], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    console.error(`\nFAIL: ${script} exited with code ${res.status ?? 1}`);
    process.exit(res.status ?? 1);
  }
}

console.log('\nPASS: All Phase 57 (v8.2.0) unified verification suites succeeded.\n');
