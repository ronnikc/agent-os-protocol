#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprint 51.0.2 / P20 & P12) — File-Aligned Incremental Repo Indexing
 * & Time-Boxed Non-Blocking Micro-Sandbox Evaluation Experiment Gate.
 */

import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  benchmarkIncrementalRepoIndex,
  IncrementalRepoIndexer,
  runMicroSandboxExperiment,
} from '@agent-os/local-sandbox';

async function main(): Promise<void> {
  console.log('\n=== Phase 51 (Sprint 51.0.2) — Incremental Repo Indexing (P20) & Micro-Sandbox Experiment (P12) ===');
  const root = mkdtempSync(join(tmpdir(), 'aos-phase51-index-'));
  const repoDir = join(root, 'sample-repo');
  const outsideSecretDir = join(root, 'outside');
  const indexDir = join(root, 'private-index');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  mkdirSync(outsideSecretDir, { recursive: true });
  mkdirSync(indexDir, { recursive: true, mode: 0o700 });

  try {
    // Seed representative multi-file repo + secret file + symlink escape
    for (let i = 1; i <= 24; i++) {
      writeFileSync(
        join(repoDir, 'src', `module-${String(i).padStart(2, '0')}.ts`),
        [
          `// Module ${i}`,
          `export function computePolicyWindow${i}(limit: number, used: number): boolean {`,
          `  const remaining = limit - used;`,
          `  return remaining >= 0;`,
          `}`,
          `export class QuotaGuard${i} {`,
          `  check(amount: number): boolean { return amount <= ${i * 100}; }`,
          `}`,
        ].join('\n') + '\n',
        'utf8',
      );
    }
    writeFileSync(join(repoDir, '.env'), 'OPENAI_API_KEY=sk-proj-secret12345678901234567890\n', 'utf8');
    writeFileSync(join(repoDir, 'src', 'leaked-inline.ts'), 'export const leak = "ghp_12345678901234567890123456";\n', 'utf8');
    writeFileSync(join(outsideSecretDir, 'external.txt'), 'OUTSIDE_CANARY_TOKEN\n', 'utf8');
    let symlinkCreated = false;
    try {
      symlinkSync(join(outsideSecretDir, 'external.txt'), join(repoDir, 'src', 'escape-link.ts'));
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow file symlinks; skip symlink creation cleanly
    }

    const indexFile = join(indexDir, 'repo-index.json');
    const indexer = new IncrementalRepoIndexer({ workspaceDir: repoDir, indexFile });

    // ── CASE 1: Cold index excludes secrets & symlinks; single-file edit reuses 23/24 unchanged files; delete evicts cleanly ──
    const cold = indexer.update();
    assert.equal(cold.totalFilesIndexed, 24);
    assert.equal(cold.changedFilesReindexed, 24);
    assert.equal(cold.unchangedFilesReused, 0);
    assert.ok(cold.skippedSecretFiles >= 2, 'Both .env and inline secret file must be excluded');
    if (symlinkCreated) {
      assert.ok(cold.skippedSymlinkEscapes >= 1, 'Escaping symlink must be skipped');
    }
    assert.equal(indexer.query('OUTSIDE_CANARY_TOKEN').length, 0);
    assert.equal(indexer.query('sk-proj-secret').length, 0);

    // Edit exactly 1 file and delete 1 file
    writeFileSync(
      join(repoDir, 'src', 'module-07.ts'),
      'export function verifyFencedAttemptRetry(rev: number): boolean { return rev > 1; }\n',
      'utf8',
    );
    unlinkSync(join(repoDir, 'src', 'module-24.ts'));
    const warm = indexer.update();
    assert.equal(warm.totalFilesIndexed, 23);
    assert.equal(warm.unchangedFilesReused, 22);
    assert.equal(warm.changedFilesReindexed, 1);
    assert.equal(warm.deletedFilesEvicted, 1);

    const hits = indexer.query('verifyFencedAttemptRetry');
    assert.ok(hits.length >= 1 && hits[0]!.relPath === 'src/module-07.ts' && hits[0]!.symbolHint === 'verifyFencedAttemptRetry');
    console.log(
      `  PASS 1 [CI-FIXTURE] File-aligned incremental indexing (reused=${warm.unchangedFilesReused}, reindexed=${warm.changedFilesReindexed}, evicted=${warm.deletedFilesEvicted}, secretsSkipped=${cold.skippedSecretFiles})`,
    );

    // ── CASE 2: Restart durability (fresh IncrementalRepoIndexer reloads index without re-chunking) ──
    const reloaded = new IncrementalRepoIndexer({ workspaceDir: repoDir, indexFile });
    const afterRestart = reloaded.update();
    assert.equal(afterRestart.unchangedFilesReused, 23);
    assert.equal(afterRestart.changedFilesReindexed, 0);
    assert.equal(afterRestart.diskWriteBytes, 0);
    const foreign = new IncrementalRepoIndexer({ workspaceDir: outsideSecretDir, indexFile });
    assert.equal(foreign.query('verifyFencedAttemptRetry').length, 0);
    assert.equal(foreign.getIndexedFileCount(), 0);
    assert.equal(reloaded.query('verifyFencedAttemptRetry')[0]?.relPath, 'src/module-07.ts');
    console.log('  PASS 2 [CI-FIXTURE] Atomic out-of-checkout index persistence survived restart with 23/23 reused');

    // ── CASE 3: Representative cold vs warm TTFA, peak RSS & disk I/O benchmark ──
    const benchIndexFile = join(indexDir, 'bench-index.json');
    const bench = benchmarkIncrementalRepoIndex({
      workspaceDir: repoDir,
      indexFile: benchIndexFile,
      probeQuery: 'verifyFencedAttemptRetry',
      mutateOnce: () => {
        writeFileSync(
          join(repoDir, 'src', 'module-01.ts'),
          'export function computePolicyWindow1(limit: number, used: number): boolean { return used <= limit; }\n',
          'utf8',
        );
      },
    });
    assert.equal(bench.noUniversalFlatVramClaim, true);
    assert.equal(bench.warmUpdate.changedFilesReindexed, 1);
    assert.equal(bench.warmUpdate.unchangedFilesReused, 22);
    assert.ok(bench.coldTtfaMs > 0 && bench.warmTtfaMs > 0 && bench.peakRssMb > 0);
    assert.ok(bench.warmUpdate.diskReadBytes > 0 && bench.warmUpdate.diskWriteBytes > 0);
    console.log(
      `  PASS 3 [NATIVE-CANDIDATE] Benchmark measured: coldTTFA=${bench.coldTtfaMs}ms, warmTTFA=${bench.warmTtfaMs}ms, peakRSS=${bench.peakRssMb}MB, writeBytes=${bench.warmUpdate.diskWriteBytes}B`,
    );

    // Repeat with repository sources. Only edit disposable copies.
    const sample = join(root, 'production-sample');
    mkdirSync(sample);
    const source = join(process.cwd(), 'packages', 'local-sandbox', 'src');
    for (const name of ['paired-node-runner.ts', 'paired-node-container.ts', 'reviewed-node-input.ts', 'snapshot-workspace.ts']) {
      copyFileSync(join(source, name), join(sample, name));
    }
    const production = benchmarkIncrementalRepoIndex({
      workspaceDir: sample, indexFile: join(indexDir, 'production.json'), probeQuery: 'PairedLinuxNodeSnapshotRunner',
      mutateOnce: () => appendFileSync(join(sample, 'paired-node-runner.ts'), '\n// New line on a reviewed copy.\n'),
    });
    assert.ok(production.coldHitCount > 0 && production.warmHitCount > 0);
    assert.equal(production.warmUpdate.changedFilesReindexed, 1);
    assert.ok(production.warmUpdate.unchangedFilesReused >= 1);
    console.log('  Source sample TTFA (cold / warm ms)', production.coldTtfaMs, production.warmTtfaMs);

    // ── CASE 4: Time-boxed non-blocking P12 WASM micro-sandbox vs OS child process experiment ──
    const exp = await runMicroSandboxExperiment({ wasmIterations: 40, osIterations: 12 });
    assert.equal(exp.experimentOnly, true);
    assert.equal(exp.blocking, false);
    assert.equal(exp.wasm.importCount, 0);
    assert.equal(exp.wasm.zeroAmbientCapabilities, true);
    assert.equal(exp.wasm.correctnessVerified, true);
    assert.equal(exp.osChildProcess.correctnessVerified, true);
    assert.equal(exp.isolationParityStatus, 'pure_compute_only_not_general_os_parity');
    assert.equal(exp.osChildProcess.warmEval.samplesMs.length, 12);
    assert.ok(exp.osChildProcess.driver);
    console.log(
      `  PASS 4 [NATIVE-CANDIDATE] P12 WASM micro-sandbox experiment (imports=0, wasmStartup=${exp.wasm.startupLatencyMs}ms, wasmWarmP50=${exp.wasm.warmEval.p50Ms}ms vs osWarmP50=${exp.osChildProcess.warmEval.p50Ms}ms, speedup=${exp.warmSpeedupRatio}x, rec=${exp.recommendation})`,
    );

    console.log('\nALL 4/4 PHASE 51 (SPRINT 51.0.2) INCREMENTAL INDEX & MICROSANDBOX CHECKS PASSED.');
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
