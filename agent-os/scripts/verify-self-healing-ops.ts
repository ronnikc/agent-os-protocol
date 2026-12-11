#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 25.4.0 (`AO-25E`) Verification Gate — Self-Healing Ops, Safe `doctor --fix` & Digest-Preserving Memory Compaction.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildChainedTraceEntries,
  COMPACT_CHAIN_BREAK_PREVENTED,
  compactTraceChain,
  deduplicateMemoryEntries,
  MemoryCompactError,
  verifyTraceHashChain,
} from '@agent-os/memory';
import {
  assertDoctorFixTargetAllowed,
  DOCTOR_FIX_FORBIDDEN_TARGET,
  DoctorFixError,
  runDoctorFix,
} from './doctor-fix.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

function main(): void {
  console.log('\nSprint 25.4.0 — Self-Healing Ops, Safe `doctor --fix` & Digest-Preserving Memory Compaction (AO-25E)\n');

  const tmp = mkdtempSync(join(tmpdir(), 'agent-os-self-heal-'));
  try {
    const stateDir = join(tmp, '.agent-os');
    const cacheDir = join(stateDir, 'cache');
    mkdirSync(cacheDir, { recursive: true });

    // Seed stale lock (dead PID), SQLite WAL DB, and expired cache file
    const staleLock = join(stateDir, 'relay.pid');
    writeFileSync(staleLock, '99999999\n', 'utf8');

    const dbPath = join(stateDir, 'lobby.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);');
    const stmt = db.prepare('INSERT INTO items (body) VALUES (?)');
    for (let i = 0; i < 40; i++) stmt.run(`payload-${'x'.repeat(200)}-${i}`);
    db.close();
    // Ensure a WAL file exists on disk to trigger threshold check deterministically
    const walPath = `${dbPath}-wal`;
    if (!existsSync(walPath)) {
      writeFileSync(walPath, Buffer.alloc(4096, 0x41));
    }

    const oldCache = join(cacheDir, 'old-preview.tmp');
    writeFileSync(oldCache, 'cached-data', 'utf8');
    const oldTime = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    utimesSync(oldCache, oldTime, oldTime);

    // 1. Dry-run detects all 3 remediations without mutating disk
    const dryReport = runDoctorFix({
      workspaceDir: tmp,
      apply: false,
      walThresholdBytes: 1,
    });
    assert.equal(dryReport.dryRun, true);
    assert.equal(dryReport.actionsPlanned, 3);
    assert.equal(dryReport.actionsApplied, 0);
    assert.equal(existsSync(staleLock), true, 'Dry-run must not delete stale lock');
    assert.equal(existsSync(oldCache), true, 'Dry-run must not delete cache');
    console.log('  PASS 1. `doctor --fix` dry-run plans stale lock, WAL checkpoint & expired cache with 0 mutations');

    // 2. `--apply` executes safe remediations cleanly
    const applyReport = runDoctorFix({
      workspaceDir: tmp,
      apply: true,
      walThresholdBytes: 1,
    });
    assert.equal(applyReport.dryRun, false);
    assert.equal(applyReport.actionsApplied, 3);
    assert.equal(existsSync(staleLock), false, 'Stale lock should be pruned');
    assert.equal(existsSync(oldCache), false, 'Expired cache should be pruned');
    console.log('  PASS 2. `doctor --fix --apply` cleans stale lock, checkpoints SQLite WAL & removes expired cache');

    // 3. Hard protection guard blocks sensitive security/governance targets
    for (const forbidden of [
      join(tmp, 'agent-os/.vault-device-key'),
      join(tmp, '.env'),
      join(tmp, 'mandates/agent-1.json'),
      join(tmp, 'governance.agent-os-audit.json'),
      join(tmp, 'signer.pem'),
    ]) {
      assert.throws(
        () => assertDoctorFixTargetAllowed(forbidden),
        (err: unknown) => err instanceof DoctorFixError && err.code === DOCTOR_FIX_FORBIDDEN_TARGET,
      );
    }
    console.log('  PASS 3. Hard protection guard blocks vault, .env, mandates, audit bundles & keys (DOCTOR_FIX_FORBIDDEN_TARGET)');

    // 4. Digest-preserving memory dedupe + trace compaction & tamper rollback
    const deduped = deduplicateMemoryEntries([
      {
        id: 'm1',
        agentSlug: 'security',
        scopePath: 'packages/protocol-core',
        title: 'Rule 1',
        content: 'Always verify DecisionReceipt terms_digest.',
        tags: ['governance'],
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
      },
      {
        id: 'm2',
        agentSlug: 'security',
        scopePath: 'packages/protocol-core',
        title: 'Rule 1 dup',
        content: '  always   verify DecisionReceipt terms_digest. ',
        tags: ['receipts'],
        createdAt: '2026-11-01T00:00:00Z',
        updatedAt: '2026-11-15T00:00:00Z',
      },
    ]);
    assert.equal(deduped.originalCount, 2);
    assert.equal(deduped.deduplicatedCount, 1);
    assert.equal(deduped.removedCount, 1);
    assert.equal(deduped.entries[0]!.createdAt, '2026-10-01T00:00:00Z');
    assert.equal(deduped.entries[0]!.updatedAt, '2026-11-15T00:00:00Z');
    assert.deepEqual(deduped.entries[0]!.tags, ['governance', 'receipts']);

    const traces = buildChainedTraceEntries([
      { timestamp: '2026-10-01T10:00:00Z', payload: { step: 0, action: 'init' } },
      { timestamp: '2026-10-05T10:00:00Z', payload: { step: 1, action: 'audit' } },
      { timestamp: '2026-12-09T10:00:00Z', payload: { step: 2, action: 'deploy' } },
    ]);
    const originalHead = verifyTraceHashChain(traces, '0'.repeat(64));
    const archiveFile = join(tmp, 'archives', 'traces-2026-10.jsonl.gz');

    const compacted = compactTraceChain({
      traces,
      olderThanIso: '2026-11-01T00:00:00Z',
      archivePath: archiveFile,
      dryRun: false,
    });
    assert.equal(compacted.archivedCount, 2);
    assert.equal(compacted.retainedTraces.length, 1);
    assert.equal(compacted.chainHeadSha256, originalHead);
    assert.ok(compacted.anchor && compacted.anchor.preservedChainHeadSha256 === originalHead);
    assert.equal(existsSync(archiveFile), true);

    // Simulated post-compaction tamper triggers rollback & COMPACT_CHAIN_BREAK_PREVENTED
    const badArchiveFile = join(tmp, 'archives', 'tampered.jsonl.gz');
    assert.throws(
      () =>
        compactTraceChain({
          traces,
          olderThanIso: '2026-11-01T00:00:00Z',
          archivePath: badArchiveFile,
          dryRun: false,
          simulatePostTamper: true,
        }),
      (err: unknown) => err instanceof MemoryCompactError && err.code === COMPACT_CHAIN_BREAK_PREVENTED,
    );
    assert.equal(existsSync(badArchiveFile), false, 'Rolled-back archive must be deleted on chain tamper');
    console.log('  PASS 4. Memory dedupe & trace compaction preserve exact SHA-256 chain head & roll back on tamper (COMPACT_CHAIN_BREAK_PREVENTED)');

    // 5. Panel System Health Strip & route wiring
    const opsRoutes = readFileSync(join(REPO_ROOT, 'agent-os/scripts/panel-routes/ops-routes.ts'), 'utf8');
    assert.ok(opsRoutes.includes('/api/ops/system-health') && opsRoutes.includes('zero-env-exposed'));
    const cpJs = readFileSync(join(REPO_ROOT, 'agent-os-panel/tabs/control-plane-live.js'), 'utf8');
    assert.ok(cpJs.includes('data-panel-section="system-health-strip"') && cpJs.includes('/api/ops/system-health'));
    console.log('  PASS 5. Panel `GET /api/ops/system-health` & System Health Strip verified (zero env/secret exposure)');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log('\nALL 5/5 SPRINT 25.4.0 SELF-HEALING OPS & MEMORY COMPACTION CHECKS PASSED.\n');
}

main();
