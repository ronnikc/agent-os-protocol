#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Phase 59 (`v8.4.0`) Verification Gate (`verify-phase59`):
 * Runs all Phase 59 suites in strict dependency order:
 *   1. Sprint 59.0.1 — Budgeted, Recipient-Checked Swarm Message Bus (`V9-16`, `E59-02`)
 *   2. Sprint 59.0.2 — Declarative 4-Topology Swarm Protocols, Verified Consensus & Desktop/Hosted Routes (`V9-17`, `E59-03`)
 *   3. Sprint 59.0.3 — Protocol Picker, 3-Protocol Comparison UI & Chrome CDP Gates (`V9-17`, `E59-04`)
 */

import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const SUITES = [
  'agent-os/scripts/verify-phase59-swarm-message-bus.ts',
  'agent-os/scripts/verify-phase59-swarm-protocols.ts',
  'agent-os/scripts/verify-phase59-protocol-ui.ts',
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

console.log('\nPASS: All Phase 59 (v8.4.0) unified verification suites succeeded.\n');
