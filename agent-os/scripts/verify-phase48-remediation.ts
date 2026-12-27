// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readOptionalTelemetry } from './panel-routes/decision-telemetry.js';
import {
  buildCanonicalDecisionSummary, buildPr827ReplayScenario, checkPublicGitHubPr,
  canAdvanceProjectDependency, hasAuthoritativeTestVerification, normalizeLegacyOutboxRecord, reconcileEventHistory,
  runIndependentWorktreeVerifiers, type CheckObservationRecord, type ProjectOutboxRecord,
} from '@agent-os-protocol/protocol-core';
import { createGitHubPrProvider } from '../../packages/relay/src/workbench-github-pr-provider.js';
import {
  migrateProfileCopyBeforeMutate, restoreProfileSnapshot, snapshotProfileBeforeUpgrade,
} from '../../packages/relay/src/migration-reader.js';

const head = 'b'.repeat(40);
const earlier = 'a'.repeat(40);
const now = '2026-12-27T01:00:00Z';
const subject = { subject_kind: 'pr', subject_id: 'org/repo#1' } as const;
const pass: CheckObservationRecord = {
  ...subject, revision_role: 'current_head', commit_sha: head, observation_id: 'a', check_name: 'test',
  source_kind: 'github_api', required: true, verdict: 'passed', observed_at: now, completed_at: now,
};

test('an unknown required check prevents readiness even when another check passed', () => {
  const other = { ...pass, observation_id: 'b', check_name: 'build', verdict: 'unknown' } as const;
  const result = reconcileEventHistory({ ...subject, observations: [pass, other] });
  assert.equal(result.status, 'unknown');
});

test('a fresh observation for an old SHA does not refresh current checks', () => {
  const late: CheckObservationRecord = {
    ...pass, revision_role: 'earlier', commit_sha: earlier, observation_id: 'b', observed_at: '2026-12-27T12:00:00Z',
  };
  const result = reconcileEventHistory({ ...subject, observations: [pass, late], now_ms: Date.parse(late.observed_at) });
  assert.equal(result.freshness, 'stale');
  assert.equal(result.observed_at, now);
});

test('a prior reviewed revision cannot supply missing checks on a newer head', () => {
  const old: CheckObservationRecord = { ...pass, revision_role: 'reviewed', commit_sha: earlier };
  assert.equal(reconcileEventHistory({ ...subject, current_head_sha: head, observations: [old] }).status, 'unknown');
});

test('same-named checks from separate check suites cannot hide a failure', async () => {
  const response = await checkPublicGitHubPr({
    prUrl: 'https://github.com/org/repo/pull/1',
    fetchImpl: async url => Response.json(String(url).includes('/pulls/') ? { head: { sha: head } } : {
      check_runs: ['failure', 'success'].map((conclusion, i) => ({
        id: i + 1, name: 'test', app: { id: 1 }, check_suite: { id: i + 10 },
        head_sha: head, status: 'completed', conclusion, completed_at: '2026-12-27T01:0' + i + ':00Z',
      })),
    }),
  });
  assert.equal(response.reconciled?.status, 'blocked_required_check_failed');
});

test('partial check lists and failed check lookups cannot return green', async () => {
  for (const status of [200, 503]) {
    const response = await checkPublicGitHubPr({
      prUrl: 'https://github.com/org/repo/pull/1',
      fetchImpl: async url => Response.json(String(url).includes('/pulls/') ? { head: { sha: head } } : {
        total_count: 101, check_runs: [{ id: 1, name: 'test', status: 'completed', conclusion: 'success', head_sha: head }],
      }, { status: String(url).includes('/pulls/') ? 200 : status }),
    });
    assert.equal(response.ok, false);
    assert.equal(response.observations.length, 0);
  }
});

test('a failed health probe reporting the expected SHA is still unconfirmed', () => {
  const replay = buildPr827ReplayScenario('forward', undefined, { includeLiveHealthProbes: true });
  const observations = replay.timeline.map(o => o.service_name ? { ...o, verdict: 'failed' as const } : o);
  const result = reconcileEventHistory({ subject_id: observations[0]!.subject_id, subject_kind: 'pr', observations });
  assert.equal(result.status, 'awaiting_live_probe');
});

test('legacy evidence stays untrusted even with an old verdict array', () => {
  const old = { evidence: { verified_tests_passed: true, verification_verdicts: [{}] } } as unknown as ProjectOutboxRecord;
  const rec = normalizeLegacyOutboxRecord(old);
  assert.equal(rec.evidence?.verification_provenance, 'legacy_worker_reported');
  assert.equal(hasAuthoritativeTestVerification(rec.evidence), false);
  assert.equal(old.evidence?.verification_provenance, undefined);
});

test('a pass must have verdicts and a tree matching the output', () => {
  const digest = 'b'.repeat(64);
  const evidence = { verified_tests_passed: true, verification_provenance: 'aos_verified' as const,
    result_id: 'run', summary: '', reported_at: now, tested_tree_sha256: digest, output_digest: digest };
  assert.equal(hasAuthoritativeTestVerification(evidence, digest), false);
  assert.equal(hasAuthoritativeTestVerification(evidence, null), false);
  const unit = { status: 'completed', deliverable_kind: 'code_repo', tested_tree_sha256: digest, evidence } as ProjectOutboxRecord;
  assert.equal(canAdvanceProjectDependency(unit), false);
  unit.evidence!.verification_verdicts = [{ taskId: 'task', verdictId: 'id', verifierId: 'test', passed: true,
    artifactSha256: digest, required: true, kind: 'command', summary: 'OK', executedAt: now, durationMs: 1 }];
  assert.equal(canAdvanceProjectDependency(unit), true);
  assert.equal(canAdvanceProjectDependency({ ...unit, reconciliation_required: true }), false);
  assert.equal(canAdvanceProjectDependency({ ...unit, tested_tree_sha256: 'a'.repeat(64) }), false);
});

test('verifier mutations cannot leave the original source tree green', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aos-tree-check-'));
  try {
    const result = runIndependentWorktreeVerifiers({
      taskId: 'tree', worktreeDir: dir, verifiers: [{
        id: 'writes', description: 'Writes one fixture file', kind: 'command', required: true,
        command: process.execPath, args: ['-e', "require('node:fs').writeFileSync('generated.txt', 'updated')"],
      }],
    });
    assert.equal(result.passed, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('GitHub recovery never links an unrelated pull request on the same branch', async () => {
  const target = { destination: 'origin', remoteUrl: 'https://github.com/org/repo',
    headBranch: 'review', headSha: head, baseBranch: 'main' };
  const pr = { number: 2, html_url: 'https://github.com/org/repo/pull/2', state: 'open', draft: true,
    head: { ref: 'review', sha: head, repo: { full_name: 'org/repo' } }, base: { ref: 'main' } };
  for (const wrong of [{ state: 'closed' }, { head: { ...pr.head, sha: earlier } }, { base: { ref: 'release' } }]) {
    const client = createGitHubPrProvider({ getToken: async () => 'fixture', fetchImpl: async () => Response.json([{ ...pr, ...wrong }]) });
    await assert.rejects(client.findExistingPr(target), /PR_TARGET_MISMATCH/);
  }
  const client = createGitHubPrProvider({ getToken: async () => 'fixture', fetchImpl: async () => Response.json([pr]) });
  assert.deepEqual(await client.findExistingPr(target), { prNumber: 2, prUrl: pr.html_url });
});

test('missing ledger and reservation data stay unavailable', () => {
  const summary = buildCanonicalDecisionSummary({ surface: 'desktop' });
  for (const m of [summary.spend_and_quota.confirmed_spend_usd, summary.spend_and_quota.reserved_spend_usd]) {
    assert.equal(m.value, null);
    assert.equal(m.freshness, 'unavailable');
  }
});

test('upgrade and restore reconcile the actual workbench profile before activation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aos-restore-'));
  try {
    const sourceDir = join(dir, 'source');
    const backupRoot = join(dir, 'backup');
    const targetDir = join(dir, 'upgrade');
    const restoreDir = join(dir, 'restore');
    const store = (root: string) => join(root, 'workbench', 'desktop-projects.json');
    mkdirSync(join(sourceDir, 'workbench'), { recursive: true });
    writeFileSync(join(sourceDir, 'profile-meta.json'), JSON.stringify({ appVersion: '7.0.0', profileSchemaVersion: 3 }));
    const original = JSON.stringify({ outbox: [{ operation_id: 'attempt', workbench_publish_op_id: 'pending' }] });
    writeFileSync(store(sourceDir), original);
    const { snapshotDir } = snapshotProfileBeforeUpgrade(sourceDir, join(dir, 'manual'));
    assert.equal(restoreProfileSnapshot({ snapshotDir, restoreDir }).ok, true);
    assert.equal(migrateProfileCopyBeforeMutate({ sourceDir, targetDir, backupRoot }).ok, true);
    for (const root of [restoreDir, targetDir]) {
      assert.equal(JSON.parse(readFileSync(store(root), 'utf8')).outbox[0].reconciliation_required, true);
    }
    assert.equal(readFileSync(store(sourceDir), 'utf8'), original);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('malformed spend and provider data cannot supply a reported balance or break the tray', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aos-spend-fixture-'));
  try {
    writeFileSync(join(dir, 'decision-telemetry.json'), JSON.stringify({
      confirmedSpendUsd: { value: 'zero', source: 'invalid', freshness: 'reported' },
      reservedSpendUsd: { value: 0, source: 'ledger', freshness: 'reported', observed_at: now },
      providerQuotas: [null, {provider_id: 'x', label: 'X', remaining: { value: -1 }}],
    }));
    const data = readOptionalTelemetry(dir);
    assert.equal(data.confirmedSpendUsd, undefined);
    assert.equal(data.reservedSpendUsd?.value, 0);
    assert.equal(data.providerQuotas?.length, 1);
    assert.equal(data.providerQuotas?.[0]?.remaining, undefined);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
