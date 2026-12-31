#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 56 (`v8.1.0`) Full End-to-End Verification Runner (`npm run verify-phase56`).
 *
 * Runs all three Sprint verification suites sequentially:
 * 1. Sprint `56.0.1` (`verify-phase56-projection-and-acl.ts`) — schema, topology, Anchor A/B, 6-role ACLs & storage hardening.
 * 2. Sprint `56.0.2` (`verify-phase56-canvas-ui.ts`) — strict-CSP native SVG/DOM Flow/Board UI, +N clusters, quotas & reduced motion.
 * 3. Sprint `56.0.3` (`verify-phase56-live-and-cdp.ts`) — clarification answers, signed receipt triage, scoped SSE streams, live revocation purge, WCAG keyboard & cold zero-network replay.
 */

import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const suites = [
  { label: 'Sprint 56.0.1 — Projection, Fan-Out, Mark Seen & 6-Role ACLs', script: 'verify-phase56-projection-and-acl.ts' },
  { label: 'Sprint 56.0.2 — Strict-CSP Native SVG/DOM Canvas UI (1440px & 390px)', script: 'verify-phase56-canvas-ui.ts' },
  { label: 'Sprint 56.0.3 — Live Streams, Inline Actions, Revocation & Offline Replay', script: 'verify-phase56-live-and-cdp.ts' },
];

console.log('\n=== Phase 56 (v8.1.0) Full Verification Suite ===\n');
for (const suite of suites) {
  console.log(`▶ ${suite.label}`);
  const res = spawnSync(
    process.execPath,
    [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', suite.script)],
    {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: process.env,
    },
  );
  if (res.status !== 0) {
    console.error(`\nFAIL: ${suite.label} exited with code ${res.status ?? 1}`);
    process.exit(res.status ?? 1);
  }
}

console.log('\n=== Phase 56 Full Verification Suite: ALL PASSED ===\n');
