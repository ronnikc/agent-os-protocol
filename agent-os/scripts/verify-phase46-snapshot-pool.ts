// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.1 (T15) Verification Suite — Golden Snapshot Pool:
 * - Immutable binding to repoSha, lockfileDigest, toolchainVersion & sourceFingerprint
 * - True writable isolation across concurrent forks with ZERO mutable hardlinks (`nlink === 1`, distinct inode)
 * - Fail-closed credential/wallet exclusion + inline secret detection + symlink-escape refusal
 * - Disk & concurrency ceilings (`maxSnapshotBytes`, `maxSnapshots`, `maxActiveForks`)
 * - Full suspend -> tamper-detection -> checksum-verified restore -> cleanup lifecycle
 * - Crash cleanup (`reconcileOrphanedForks`) for dead PIDs, expired leases & stray directories
 * - Pluggable `RemoteSnapshotRunner` contract (`LocalSnapshotPoolRunner` + fail-closed `UnconfiguredRemoteSnapshotRunner`)
 * - Measured cold/warm platform p50/p95 timings (`benchmarkSnapshotPool`)
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GoldenSnapshotPool,
  LocalSnapshotPoolRunner,
  SnapshotPoolError,
  UnconfiguredRemoteSnapshotRunner,
  benchmarkSnapshotPool,
} from '@agent-os/local-sandbox';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

function createSampleGitRepo(dir: string): string {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'snap-fixture', version: '1.0.0' }, null, 2));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ name: 'snap-fixture', lockfileVersion: 3 }, null, 2));
  writeFileSync(join(dir, 'src', 'math.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
  writeFileSync(join(dir, 'src', 'readme.txt'), 'clean workspace file\n');
  // Add sensitive secret files that MUST be excluded from every golden snapshot!
  writeFileSync(join(dir, '.env'), 'OPENAI_API_KEY=sk-proj-secret123456789012345678901234\n');
  writeFileSync(join(dir, 'payer.aos-vault.json'), '{"encrypted":"wallet-vault"}\n');
  mkdirSync(join(dir, '.ssh'), { recursive: true });
  writeFileSync(join(dir, '.ssh', 'id_ed25519'), '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n');

  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@agent-os-protocol.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Agent OS Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', 'package.json', 'package-lock.json', 'src/math.ts', 'src/readme.txt'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial fixture'], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

async function main(): Promise<void> {
  console.log('\n=== Phase 46 Sprint 46.0.1 (T15) — Golden Snapshot Pool Verification ===');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'aos-p46-snap-'));
  try {
    const repoDir = join(tmpRoot, 'repo');
    const headSha = createSampleGitRepo(repoDir);

    await test('[CI-FIXTURE] Exact Git revision materialization excludes dirty/untracked files, distinguishes dirty-worktree & refuses unknown pins', () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'pool-1') });

      // Dirty the working tree + add untracked file WITHOUT committing!
      writeFileSync(join(repoDir, 'src', 'math.ts'), 'export function add() { return 999999; } // DIRTY UNCOMMITTED\n');
      writeFileSync(join(repoDir, 'src', 'untracked.ts'), 'export const dirty = true;\n');

      // 1. Default git-revision build materializes EXACT committed HEAD (zero dirty/untracked bleed!)
      const snap = pool.build({ sourceDir: repoDir, expectedRepoSha: headSha, profileTag: 'node22' });
      assert.equal(snap.sourceMode, 'git-revision');
      assert.equal(snap.repoSha, headSha);
      assert.equal(snap.repoShaSource, 'git-revision');
      assert.ok(snap.lockfilesIncluded.includes('package-lock.json'));
      assert.notEqual(snap.lockfileDigest, 'none');
      assert.equal(snap.hardlinksUsed, false);
      assert.equal(snap.secretScanPassed, true);
      assert.equal(snap.files['src/untracked.ts'], undefined, 'untracked file must NOT leak into git-revision snapshot');
      const stagedMath = readFileSync(join(tmpRoot, 'pool-1', 'snapshots', snap.snapshotId, 'tree', 'src', 'math.ts'), 'utf8');
      assert.equal(stagedMath, 'export function add(a: number, b: number) { return a + b; }\n', 'dirty edit must NOT leak into git-revision snapshot');

      // 2. Explicit allowDirtyWorktree=true produces distinct dirty-worktree snapshot with its own digest & excludes sensitive files
      const dirtySnap = pool.build({ sourceDir: repoDir, allowDirtyWorktree: true, profileTag: 'node22' });
      assert.equal(dirtySnap.sourceMode, 'dirty-worktree');
      assert.equal(dirtySnap.repoShaSource, 'dirty-worktree-digest');
      assert.equal(dirtySnap.baseGitHead, headSha);
      assert.notEqual(dirtySnap.repoSha, headSha, 'dirty tree must NEVER be mislabeled with HEAD SHA');
      assert.notEqual(dirtySnap.snapshotId, snap.snapshotId);
      assert.ok(dirtySnap.files['src/untracked.ts']);
      assert.equal(dirtySnap.files['.env'], undefined);
      assert.equal(dirtySnap.files['payer.aos-vault.json'], undefined);
      assert.equal(dirtySnap.files['.ssh/id_ed25519'], undefined);
      assert.ok(dirtySnap.excludedSensitivePaths.includes('.env'));
      assert.ok(dirtySnap.excludedSensitivePaths.includes('payer.aos-vault.json'));

      // Restore clean fixture repo for subsequent tests
      writeFileSync(join(repoDir, 'src', 'math.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
      rmSync(join(repoDir, 'src', 'untracked.ts'), { force: true });

      // 3. Deterministic deduplication returns identical snapshotId
      const snap2 = pool.build({ sourceDir: repoDir, expectedRepoSha: headSha, profileTag: 'node22' });
      assert.equal(snap2.snapshotId, snap.snapshotId);

      // 4. Unknown expectedRepoSha pin fails closed 404 SNAPSHOT_UNKNOWN_REVISION
      assert.throws(
        () => pool.build({ sourceDir: repoDir, expectedRepoSha: 'a'.repeat(40) }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_UNKNOWN_REVISION' && err.status === 404,
      );

      // 5. Pinning a Git revision on a non-Git workspace also refuses fail-closed!
      const nonGit = join(tmpRoot, 'non-git-pin');
      mkdirSync(nonGit, { recursive: true });
      writeFileSync(join(nonGit, 'index.ts'), 'export const x = 1;\n');
      assert.throws(
        () => pool.build({ sourceDir: nonGit, expectedRepoSha: headSha }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_UNKNOWN_REVISION' && err.status === 409,
      );

      // 6. Concurrent source mutation during live-tree snapshot aborts & cleans staging cleanly!
      assert.throws(
        () =>
          pool.build({
            sourceDir: nonGit,
            beforeCopyHook: () => {
              writeFileSync(join(nonGit, 'index.ts'), 'export const x = 2; // CONCURRENT RACE\n');
            },
          }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_CONCURRENT_SOURCE_MUTATION' && err.status === 409,
      );
    });

    await test('[CI-FIXTURE] Fail-closed inline secret detection & symlink escape refusal', () => {
      const leakyRepo = join(tmpRoot, 'leaky-repo');
      mkdirSync(join(leakyRepo, 'src'), { recursive: true });
      writeFileSync(join(leakyRepo, 'src', 'leaked.ts'), 'export const token = "ghp_1234567890abcdefghij1234567890";\n');
      const pool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'pool-sec') });

      assert.throws(
        () => pool.build({ sourceDir: leakyRepo }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_SECRET_DETECTED' && err.status === 403,
      );

      // Symlink escape check (when host allows symlinks)
      const symRepo = join(tmpRoot, 'sym-repo');
      mkdirSync(symRepo, { recursive: true });
      const outsideFile = join(tmpRoot, 'outside-secret.txt');
      writeFileSync(outsideFile, 'outside data\n');
      let symlinkCreated = false;
      try {
        symlinkSync(outsideFile, join(symRepo, 'escape.txt'), 'file');
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode / symlink privilege
      }
      if (symlinkCreated) {
        assert.throws(
          () => pool.build({ sourceDir: symRepo }),
          (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_SYMLINK_ESCAPE' && err.status === 403,
        );
      }

      // Specialist regressions:
      // a) UTF-16LE & NUL-prefixed binary secrets MUST be caught fail-closed
      const utf16Repo = join(tmpRoot, 'utf16-secret-repo');
      mkdirSync(utf16Repo, { recursive: true });
      writeFileSync(join(utf16Repo, 'utf16.bin'), Buffer.from('token=ghp_1234567890abcdefghij1234567890\n', 'utf16le'));
      assert.throws(
        () => pool.build({ sourceDir: utf16Repo }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_SECRET_DETECTED' && err.status === 403,
      );
      const nulBinRepo = join(tmpRoot, 'nul-secret-repo');
      mkdirSync(nulBinRepo, { recursive: true });
      writeFileSync(
        join(nulBinRepo, 'blob.bin'),
        Buffer.concat([Buffer.from([0, 0, 1, 2, 0]), Buffer.from('sk-proj-secret123456789012345678901234')]),
      );
      assert.throws(
        () => pool.build({ sourceDir: nulBinRepo }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_SECRET_DETECTED' && err.status === 403,
      );

      // b) failOnInlineSecret=false cannot poison dedup cache AND cannot be forked!
      const unscanned = pool.build({ sourceDir: leakyRepo, failOnInlineSecret: false });
      assert.equal(unscanned.secretScanPassed, false);
      assert.throws(
        () => pool.build({ sourceDir: leakyRepo, failOnInlineSecret: true }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_SECRET_DETECTED' && err.status === 403,
      );
      assert.throws(
        () => pool.fork(unscanned.snapshotId, { ownerTag: 'must-block' }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_SECRET_DETECTED' && err.status === 403,
      );

      // c) allowDirtyWorktree=true + sourceRevision refused 400
      assert.throws(
        () => pool.build({ sourceDir: repoDir, allowDirtyWorktree: true, sourceRevision: headSha }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_INVALID_INPUT' && err.status === 400,
      );

      // d) Subdirectory build() inside a Git repo does NOT leak sibling root files!
      const subPool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'pool-subdir') });
      const subSnap = subPool.build({ sourceDir: join(repoDir, 'src') });
      assert.equal(subSnap.sourceMode, 'git-revision');
      assert.ok(subSnap.files['math.ts'], 'subdirectory file must be present relative to subdir');
      assert.equal(subSnap.files['package.json'], undefined, 'parent repo file must NOT leak into subdirectory snapshot');
    });

    await test('[NATIVE-CANDIDATE] Concurrent forks guarantee true write isolation & zero mutable hardlinks (nlink=1, distinct inodes)', () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'pool-iso'), maxActiveForks: 4 });
      const snap = pool.build({ sourceDir: repoDir });

      const forkA = pool.fork(snap.snapshotId, { ownerTag: 'contender-a', forkLabel: 'forkA' });
      const forkB = pool.fork(snap.snapshotId, { ownerTag: 'contender-b', forkLabel: 'forkB' });
      assert.equal(forkA.hardlinksUsed, false);
      assert.equal(forkB.hardlinksUsed, false);

      // Verify zero hardlinks (nlink === 1) and distinct inodes between golden tree, Fork A, and Fork B
      const goldenMath = join(tmpRoot, 'pool-iso', 'snapshots', snap.snapshotId, 'tree', 'src', 'math.ts');
      const mathA = join(forkA.forkDir, 'src', 'math.ts');
      const mathB = join(forkB.forkDir, 'src', 'math.ts');
      const stGold = lstatSync(goldenMath);
      const stA = lstatSync(mathA);
      const stB = lstatSync(mathB);
      assert.equal(stA.nlink, 1, 'Fork A file must never be a mutable hardlink');
      assert.equal(stB.nlink, 1, 'Fork B file must never be a mutable hardlink');
      assert.ok(stA.ino !== stGold.ino || stA.dev !== stGold.dev, 'Fork A must not share golden snapshot inode');
      assert.ok(stA.ino !== stB.ino || stA.dev !== stB.dev, 'Fork A and Fork B must not share mutable inode');

      // Mutate Fork A heavily -> Fork B, golden snapshot, and source workspace remain untouched!
      writeFileSync(mathA, 'export function add(a: number, b: number) { return a + b + 999; }\n');
      writeFileSync(join(forkA.forkDir, 'src', 'only-a.ts'), 'export const a = 1;\n');
      assert.equal(readFileSync(mathB, 'utf8'), 'export function add(a: number, b: number) { return a + b; }\n');
      assert.equal(existsSync(join(forkB.forkDir, 'src', 'only-a.ts')), false);
      assert.equal(readFileSync(goldenMath, 'utf8'), 'export function add(a: number, b: number) { return a + b; }\n');
      assert.equal(readFileSync(join(repoDir, 'src', 'math.ts'), 'utf8'), 'export function add(a: number, b: number) { return a + b; }\n');

      // Verify diff captures exact changes in Fork A while Fork B has 0 changes
      const diffA = pool.diffFork(forkA.forkId);
      assert.equal(diffA.modifiedCount, 1);
      assert.equal(diffA.addedCount, 1);
      assert.equal(pool.diffFork(forkB.forkId).changes.length, 0);

      // Verify snapshot still passes integrity verification
      assert.equal(pool.verifySnapshotIntegrity(snap.snapshotId).ok, true);
      pool.cleanup(forkA.forkId);
      pool.cleanup(forkB.forkId);
    });

    await test('[CI-FIXTURE] Suspend, tamper refusal, checksum-verified restore, ceilings & crash-orphan cleanup', () => {
      let clockMs = Date.parse('2026-12-25T20:00:00.000Z');
      const poolDir = join(tmpRoot, 'pool-life');
      const pool = new GoldenSnapshotPool({
        poolDir,
        maxActiveForks: 1,
        maxSnapshots: 1,
        maxSnapshotBytes: 1024 * 1024,
        nowMs: () => clockMs,
      });

      const snap = pool.build({ sourceDir: repoDir });
      // maxSnapshots=1 blocks second distinct snapshot
      const otherRepo = join(tmpRoot, 'other-repo');
      mkdirSync(otherRepo, { recursive: true });
      writeFileSync(join(otherRepo, 'a.txt'), 'hello\n');
      assert.throws(
        () => pool.build({ sourceDir: otherRepo }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_DISK_CEILING_EXCEEDED' && err.status === 413,
      );

      // Fork 1 fills maxActiveForks=1 -> Fork 2 refused 429
      const f1 = pool.fork(snap.snapshotId, { ownerTag: 'worker-1', ttlMs: 10_000 });
      assert.throws(
        () => pool.fork(snap.snapshotId, { ownerTag: 'worker-2' }),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_CONCURRENCY_CEILING_EXCEEDED' && err.status === 429,
      );

      // Edit f1 then suspend -> active dir removed and slot freed!
      writeFileSync(join(f1.forkDir, 'src', 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
      writeFileSync(join(f1.forkDir, 'src', 'added.ts'), 'export const ok = true;\n');
      const { fork: suspFork, manifest } = pool.suspend(f1.forkId);
      assert.equal(suspFork.state, 'suspended');
      assert.equal(existsSync(f1.forkDir), false, 'suspended fork must reclaim active directory');
      assert.ok(manifest.addedOrModified['src/math.ts']);
      assert.ok(manifest.addedOrModified['src/added.ts']);

      // Deleting golden snapshot while suspended fork references it is refused 409
      assert.throws(
        () => pool.deleteSnapshot(snap.snapshotId),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'FORK_INVALID_STATE' && err.status === 409,
      );

      // Tampering with a suspended delta file fails restore closed 409!
      const deltaAdded = join(suspFork.suspendedDir!, 'delta', 'src', 'added.ts');
      const origDelta = readFileSync(deltaAdded, 'utf8');
      writeFileSync(deltaAdded, 'TAMPERED\n');
      assert.throws(
        () => pool.restore(f1.forkId),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_INTEGRITY_MISMATCH' && err.status === 409,
      );
      writeFileSync(deltaAdded, origDelta);

      // Valid restore recreates exact edited files with zero hardlinks
      const restored = pool.restore(f1.forkId, { ttlMs: 5_000 });
      assert.equal(restored.state, 'active');
      assert.equal(readFileSync(join(restored.forkDir, 'src', 'added.ts'), 'utf8'), 'export const ok = true;\n');
      assert.equal(lstatSync(join(restored.forkDir, 'src', 'math.ts')).nlink, 1);

      // Simulate crash/expiry + stray untracked fork dir + crashed .staging-* snapshot dir -> reconcileOrphanedForks cleans all!
      const strayDir = join(poolDir, 'forks', 'stray-crashed-fork');
      mkdirSync(strayDir, { recursive: true });
      writeFileSync(join(strayDir, 'orphan.txt'), 'orphan\n');
      const crashedStaging = join(poolDir, 'snapshots', '.staging-crashed-99999');
      mkdirSync(crashedStaging, { recursive: true });
      writeFileSync(join(crashedStaging, 'partial.tmp'), 'partial\n');
      clockMs += 10_000; // expire restored fork TTL
      const reaped = pool.reconcileOrphanedForks();
      assert.ok(reaped.cleanedForkIds.includes(f1.forkId));
      assert.ok(reaped.removedUntrackedDirs.includes('stray-crashed-fork'));
      assert.ok(reaped.removedUntrackedDirs.includes('snapshots/.staging-crashed-99999'));
      assert.equal(existsSync(restored.forkDir), false);
      assert.equal(existsSync(strayDir), false);
      assert.equal(existsSync(crashedStaging), false);

      // Secret-bearing delta in an active fork -> flagged by diffFork (with redacted diff body) & REFUSED by suspend()!
      const fSec = pool.fork(snap.snapshotId, { ownerTag: 'secret-delta-test', ttlMs: 10_000 });
      writeFileSync(join(fSec.forkDir, 'src', 'leak.ts'), 'export const k = "sk-ant-api03-LEAKEDSECRET1234567890";\n');
      writeFileSync(join(fSec.forkDir, '.env'), 'SECRET=123\n');
      mkdirSync(join(fSec.forkDir, '.agent-os', 'vault'), { recursive: true });
      writeFileSync(join(fSec.forkDir, '.agent-os', 'vault', 'keys.json'), '{"k":"v"}\n');
      const secDiff = pool.diffFork(fSec.forkId);
      assert.equal(secDiff.secretHygienePassed, false);
      assert.ok(secDiff.secretViolations.length >= 3);
      assert.ok(secDiff.secretViolations.some((v) => v.relPath.includes('.agent-os/vault')));
      assert.ok(
        secDiff.changes.every((c) => !(c.diff ?? '').includes('SECRET=123')),
        'sensitive .env contents must be redacted from diffFork hunks',
      );
      assert.throws(
        () => pool.suspend(fSec.forkId),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'SNAPSHOT_SECRET_DETECTED' && err.status === 403,
      );
      pool.cleanup(fSec.forkId);

      // Snapshot can now be deleted cleanly
      assert.equal(pool.deleteSnapshot(snap.snapshotId).deleted, true);
    });

    await test('[CI-FIXTURE] Pluggable RemoteSnapshotRunner contract (LocalSnapshotPoolRunner + fail-closed Unconfigured)', async () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'pool-runner') });
      const localRunner = new LocalSnapshotPoolRunner(pool);
      assert.equal(localRunner.capabilities.hardlinksForbidden, true);
      const snap = await localRunner.buildRemoteSnapshot({ sourceDir: repoDir });
      const fork = await localRunner.forkRemoteSnapshot(snap.snapshotId, { ownerTag: 'runner-test' });
      const susp = await localRunner.suspendRemoteFork(fork.forkId);
      assert.equal(susp.fork.state, 'suspended');
      const rest = await localRunner.restoreRemoteFork(fork.forkId);
      assert.equal(rest.state, 'active');
      assert.equal((await localRunner.cleanupRemoteFork(fork.forkId)).cleaned, true);

      const unconf = new UnconfiguredRemoteSnapshotRunner();
      await assert.rejects(
        () => unconf.buildRemoteSnapshot(),
        (err: unknown) => err instanceof SnapshotPoolError && err.code === 'REMOTE_RUNNER_UNCONFIGURED' && err.status === 501,
      );
    });

    await test('[CI-FIXTURE] Committed executable files preserve executable metadata & POSIX +x mode across build, fork, suspend & restore (C7)', () => {
      const execRepo = join(tmpRoot, 'exec-repo');
      mkdirSync(execRepo, { recursive: true });
      writeFileSync(join(execRepo, 'run.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      writeFileSync(join(execRepo, 'readme.txt'), 'hello\n', { mode: 0o644 });
      writeFileSync(join(execRepo, 'release-notes.md'), 'dash\n');
      writeFileSync(join(execRepo, 'release_notes.mdc'), 'underscore\n');
      execFileSync('git', ['init', '-b', 'main'], { cwd: execRepo, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'test@agent-os-protocol.local'], { cwd: execRepo, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: execRepo, stdio: 'pipe' });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: execRepo, stdio: 'pipe' });
      execFileSync('git', ['add', '.'], { cwd: execRepo, stdio: 'pipe' });
      execFileSync('git', ['update-index', '--chmod=+x', 'run.sh'], { cwd: execRepo, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'add executable script'], { cwd: execRepo, stdio: 'pipe' });

      const execPool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'pool-exec') });
      const snap = execPool.build({ sourceDir: execRepo });
      assert.equal(snap.files['run.sh']?.executable, true, 'snapshot manifest MUST record committed 100755 executable flag');
      assert.equal(snap.files['readme.txt']?.executable, false);

      const fork = execPool.fork(snap.snapshotId, { ownerTag: 'exec-test' });
      if (process.platform !== 'win32') {
        assert.ok(Boolean(lstatSync(join(fork.forkDir, 'run.sh')).mode & 0o100), 'forked run.sh must keep POSIX +x');
      }
      writeFileSync(join(fork.forkDir, 'run.sh'), '#!/bin/sh\necho updated\nexit 0\n', { mode: 0o755 });
      const diff = execPool.diffFork(fork.forkId);
      assert.equal(diff.changes.find((c) => c.relPath === 'run.sh')?.executable, true);

      const { manifest } = execPool.suspend(fork.forkId);
      assert.equal(manifest.addedOrModified['run.sh']?.executable, true);

      const restored = execPool.restore(fork.forkId);
      if (process.platform !== 'win32') {
        assert.ok(Boolean(lstatSync(join(restored.forkDir, 'run.sh')).mode & 0o100), 'restored run.sh must keep POSIX +x');
      }
      assert.equal(readFileSync(join(restored.forkDir, 'run.sh'), 'utf8'), '#!/bin/sh\necho updated\nexit 0\n');
      execPool.cleanup(fork.forkId);
    });

    await test('[NATIVE-CANDIDATE] Measured cold/warm snapshot pool timings (p50/p95)', () => {
      const bench = benchmarkSnapshotPool({
        sourceDir: repoDir,
        poolDir: join(tmpRoot, 'pool-bench'),
        iterations: 5,
      });
      assert.equal(bench.hardlinksUsed, false);
      assert.equal(bench.iterations, 5);
      assert.ok(bench.coldBuildMs.samples.length === 5);
      assert.ok(bench.warmForkMs.samples.length === 5);
      console.log(
        `    Measured [${bench.platform}/${bench.arch} backend=${bench.isolationBackend} files=${bench.fileCount}]: ` +
          `cold build p50=${bench.coldBuildMs.p50}ms p95=${bench.coldBuildMs.p95}ms | ` +
          `warm fork p50=${bench.warmForkMs.p50}ms p95=${bench.warmForkMs.p95}ms`,
      );
    });

    console.log(`\nverify-phase46-snapshot-pool: ${passed} passed, 0 failed ✓`);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-phase46-snapshot-pool FAILED:', err);
  process.exit(1);
});
