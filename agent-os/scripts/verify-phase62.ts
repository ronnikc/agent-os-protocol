#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 (`v9.0.0`) Master Verification Runner (`npm run verify-phase62`):
 * Runs all three Phase 62 acceptance gates sequentially:
 *   1. Sprint 62.0.1 — Clean-machine Dual-Domain v9.0.0 Fleet Proof (Track A + Track B + 5 offline v1.1 readers)
 *   2. Sprint 62.0.2 — Hash-pinned 20-trial v8.0.0 vs v9.0.0 matched report + lossless v8 -> v9 upgrade & §7.2 restore
 *   3. Sprint 62.0.3 — Public Proof Pack v3 pinned witnesses, Desktop/Hosted routes & Chrome CDP (1440px / 390px)
 */

import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const ROOT = resolve(process.cwd());
const TSX_CLI = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const SUITES = [
  'agent-os/scripts/verify-phase62-dual-domain-proof.ts',
  'agent-os/scripts/verify-phase62-matched-trials-and-restore.ts',
  'agent-os/scripts/verify-phase62-proof-pack-v3-cdp.ts',
] as const;

console.log('\n====================================================================');
console.log('  Phase 62 (v9.0.0) — Full Flagship Acceptance & Proof Pack v3 Suite');
console.log('====================================================================');

for (const scriptRel of SUITES) {
  console.log(`\n>>> Running ${scriptRel}`);
  execFileSync(process.execPath, [TSX_CLI, join(ROOT, scriptRel)], {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
}

console.log('\nPASS: All 3 Phase 62 (v9.0.0) verification suites succeeded.');
