#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Phase 58 (`v8.3.0`) Verification Gate (`verify-phase58`):
 * Runs all Phase 58 suites in strict dependency order:
 *   1. Sprint 58.0.1 — Signed Encrypted Secret-Scrubbed Actor Hibernation Bundles (`V9-14`, `E58-02`)
 *   2. Sprint 58.0.2 — Elastic Worker-Slot Multiplexer, Verified Cleanup, Cross-Worker Migration & Desktop/Hosted Routes (`V9-15`, `E58-03`)
 *   3. Sprint 58.0.3 — Offline 100/20 Fleet Handoff Replay, Strict-CSP UI & Chrome CDP Gates (`V9-15`, `E58-04`)
 */

import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const SUITES = [
  'agent-os/scripts/verify-phase58-actor-hibernation.ts',
  'agent-os/scripts/verify-phase58-slot-multiplexer.ts',
  'agent-os/scripts/verify-phase58-fleet-replay-ui.ts',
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

console.log('\nPASS: All Phase 58 (v8.3.0) unified verification suites succeeded.\n');
