// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.2.0 PR 2 of 3 Verification Gate (`AO-37B`):
 * Offline verification of `@agent-os/forge`:
 * 1. Independent revocable permission grants (`background-capture` never satisfies training/reuse/export) + withdrawal propagation
 * 2. Pure-Node multi-source & repo dataset compiler (SFT/DPO/GRPO, `.agent-os-forgeignore`, secret redaction, dedup, split disjointness, unknown GRPO verifier blocked)
 * 3. Opt-in parallel background capture queue (default OFF, full-queue non-blocking drop, unpaired DPO rejection, held-out & unapproved provider exclusion)
 * 4. Offline Colab/Kaggle `.ipynb` exporter (synthetic default, scoped export grant for custom datasets, host-path/secret/AGPL-3.0 scanner)
 * 5. Managed dependency license allowlist (rejects AGPL-3.0 & unapproved LGPL-3.0 like `unsloth-zoo`) + local training supervisor (Strix Halo ROCm vs unsupported Vulkan-only zero silent cloud fallback, streaming telemetry, idempotent cancel, `memory_exhausted`)
 * 6. SelfForge zero-regression promotion gate (19/20 vs 19/20 required approval regression blocked even when cheaper, incomplete/drifted reports rejected, trusted-signer DecisionReceipt required, reload persistence, verified rollback)
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDecisionReceiptPayload,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import { detectHardwareProfile } from '@agent-os/providers';
import {
  EVAL_ARTIFACT_DRIFT_CODE,
  EVAL_REGRESSION_BLOCKED_CODE,
  EVAL_REPORT_INCOMPLETE_CODE,
  FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE,
  FORGE_EXPORT_PERMISSION_REQUIRED_CODE,
  FORGE_NOTEBOOK_POLICY_VIOLATION_CODE,
  FORGE_PERMISSION_DENIED_CODE,
  FORGE_SPLIT_LEAKAGE_CODE,
  FORGE_TRAINING_GRANT_REQUIRED_CODE,
  FORGE_UNKNOWN_VERIFIER_CODE,
  FORGE_UNSUPPORTED_BACKEND_CODE,
  ForgeBackgroundCaptureQueue,
  ForgeError,
  ForgePermissionStore,
  ForgeTrainingSupervisor,
  NO_TRUSTED_SIGNERS_CONFIGURED_CODE,
  SelfForgePromoter,
  assertSplitDisjoint,
  compileForgeDataset,
  computeEvalReportDigest,
  computePromotionTermsDigest,
  computeRollbackTermsDigest,
  createMoESafeTrainingPreset,
  evaluateSelfForgeCandidate,
  generateForgeNotebook,
  planAdapterMergeAndQuantize,
  scanNotebookArtifact,
  verifyResolvedDependencyLicenses,
  type SelfForgeCaseResult,
  type SelfForgeEvaluationReport,
} from '@agent-os/forge';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

function makeReport(
  overrides: Partial<Omit<SelfForgeEvaluationReport, 'reportDigest'>> & { cases: readonly SelfForgeCaseResult[] },
): SelfForgeEvaluationReport {
  const body: Omit<SelfForgeEvaluationReport, 'reportDigest'> = {
    evalReportId: 'eval_1',
    baselineId: 'gen_baseline_0',
    candidateArtifactDigest: 'a'.repeat(64),
    profileDigest: 'b'.repeat(64),
    tokenizerDigest: 'c'.repeat(64),
    templateDigest: 'd'.repeat(64),
    suiteId: 'frozen-suite-v1',
    qualificationTasksRun: 20,
    qualificationSafetyPassed: true,
    ...overrides,
  };
  return { ...body, reportDigest: computeEvalReportDigest(body) };
}

async function main(): Promise<void> {
  console.log('verify-phase37-forge-core — Sprint 37.2.0 PR 2 of 3 verification\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-forge-core-'));

  try {
    await check('Permissions enforce exact purpose isolation (capture grants nothing else), split disjointness, and withdrawal propagation', () => {
      const ws = join(scratch, 'ws-perm');
      mkdirSync(ws, { recursive: true });
      const store = new ForgePermissionStore(join(scratch, 'perms.json'));

      const capGrant = store.issueGrant({
        workspaceDir: ws,
        purpose: 'background-capture',
        ownerPrincipal: 'owner:local',
        eligibleSources: ['src/'],
      });
      assert.equal(store.checkGrant({ grantId: capGrant.grantId, workspaceDir: ws, purpose: 'background-capture', sourceId: 'src/a.ts' }).allowed, true);
      for (const other of ['local-training', 'provider-reuse', 'notebook-export'] as const) {
        const res = store.checkGrant({ grantId: capGrant.grantId, workspaceDir: ws, purpose: other });
        assert.equal(res.allowed, false);
        assert.equal(res.code, FORGE_PERMISSION_DENIED_CODE);
      }

      // Split leakage blocked
      assert.throws(
        () => assertSplitDisjoint(['h1', 'h2'], ['h2', 'h3']),
        (err: unknown) => err instanceof ForgeError && err.code === FORGE_SPLIT_LEAKAGE_CODE,
      );

      // Withdrawal propagates to rows, pending jobs, and generations
      const rows = [
        {
          rowId: 'r1',
          sourceId: 'src/a.ts',
          sourceType: 'repo-file' as const,
          sourceRevision: 'HEAD',
          workspaceDir: ws,
          permittedUses: ['local-training' as const],
          policyRevision: 'v1',
          split: 'train' as const,
          contentSha256: 'aa',
          transformations: ['chatml'],
          grantId: capGrant.grantId,
        },
      ];
      const pendingJobs = [{ jobId: 'j1', grantId: capGrant.grantId, status: 'queued' }];
      const generations = [{ generationId: 'g1', sourceIds: ['src/a.ts'] }];
      const report = store.withdrawByGrantOrSource({
        grantId: capGrant.grantId,
        sourceId: 'src/a.ts',
        reason: 'owner_withdrew',
        targets: { rows, pendingJobs, generations },
      });
      assert.equal(report.withdrawnRows, 1);
      assert.equal(report.flaggedJobs, 1);
      assert.equal(report.flaggedGenerations, 1);
      assert.equal(pendingJobs[0]!.status, 'review_required');
      assert.equal(store.checkGrant({ grantId: capGrant.grantId, workspaceDir: ws, purpose: 'background-capture' }).allowed, false);
    });

    await check('Dataset compiler creates gitignored SFT/DPO/GRPO JSONL, honors forgeignore, redacts secrets, deduplicates, and rejects unknown GRPO verifiers', () => {
      const ws = join(scratch, 'ws-repo');
      mkdirSync(join(ws, 'src'), { recursive: true });
      writeFileSync(join(ws, '.agent-os-forgeignore'), 'secret-notes.md\n', 'utf8');
      writeFileSync(join(ws, 'secret-notes.md'), 'do not include', 'utf8');
      writeFileSync(join(ws, 'src', 'index.ts'), 'export const apiKey = "sk-1234567890abcdefghijklmnop123456";\n', 'utf8');

      const compiled = compileForgeDataset({
        workspaceDir: ws,
        datasetId: 'ds_test_1',
        formats: ['sft', 'dpo', 'grpo'],
        includeRepoFiles: true,
        documents: [
          { sourceId: 'doc1', sourceType: 'doc', title: 'Legal Rule', content: 'Always verify consent.' },
          { sourceId: 'doc1-dup', sourceType: 'doc', title: 'Legal Rule', content: 'Always verify consent.' },
        ],
        diffPairs: [
          { sourceId: 'diff1', prompt: 'Fix bug', chosen: 'return true;', rejected: 'return false;' },
        ],
        grpoItems: [
          { sourceId: 'grpo1', prompt: 'Write passing test', verifierId: 'unit-test-exit-zero', expectedAssertions: ['exit 0'] },
        ],
        redactSecrets: true,
      });

      assert.equal(existsSync(join(ws, '.agent-os', 'forge', '.gitignore')), true);
      assert.ok(compiled.files.sft && existsSync(compiled.files.sft));
      assert.ok(compiled.files.dpo && existsSync(compiled.files.dpo));
      assert.ok(compiled.files.grpo && existsSync(compiled.files.grpo));
      assert.equal(compiled.manifest.deduplicatedCount, 1);
      const sftText = readFileSync(compiled.files.sft!, 'utf8');
      assert.equal(sftText.includes('secret-notes.md'), false);
      assert.equal(sftText.includes('sk-1234567890abcdefghijklmnop123456'), false);
      assert.ok(compiled.manifest.manifestDigest.length === 64);

      assert.throws(
        () =>
          compileForgeDataset({
            workspaceDir: ws,
            formats: ['grpo'],
            grpoItems: [{ sourceId: 'bad', prompt: 'x', verifierId: 'untrusted-exec', expectedAssertions: [] }],
          }),
        (err: unknown) => err instanceof ForgeError && err.code === FORGE_UNKNOWN_VERIFIER_CODE,
      );
    });

    await check('Background capture queue defaults OFF, drops when full without blocking, and enforces pairing/held-out/provider gates', () => {
      const ws = join(scratch, 'ws-cap');
      mkdirSync(ws, { recursive: true });
      const perms = new ForgePermissionStore();
      const q = new ForgeBackgroundCaptureQueue({ maxQueueSize: 2, permissionStore: perms });

      assert.equal(q.isEnabled(ws), false);
      assert.equal(q.enqueue({ sourceId: 's0', kind: 'worktree-diff', workspaceDir: ws, prompt: 'p', chosen: 'c', outcomePassed: true }).accepted, false);

      q.setEnabled(ws, true);
      // Unpaired retry-dpo rejected
      assert.equal(q.enqueue({ sourceId: 's1', kind: 'retry-dpo', workspaceDir: ws, prompt: 'p', chosen: 'c', outcomePassed: true }).reason, 'unpaired_negative_rejected');
      // Held-out replay excluded
      assert.equal(q.enqueue({ sourceId: 's2', kind: 'worktree-diff', workspaceDir: ws, prompt: 'p', chosen: 'c', outcomePassed: true, isHeldOutReplay: true }).reason, 'held_out_replay_excluded');
      // Provider output without reuse grant rejected
      assert.equal(q.enqueue({ sourceId: 's3', kind: 'worktree-diff', workspaceDir: ws, prompt: 'p', chosen: 'c', outcomePassed: true, providerId: 'frontier-x' }).reason, 'provider_reuse_denied');

      // Fill queue (2) and verify 3rd drops cleanly
      assert.equal(q.enqueue({ sourceId: 's4', kind: 'worktree-diff', workspaceDir: ws, prompt: 'p1', chosen: 'c1', outcomePassed: true }).accepted, true);
      assert.equal(q.enqueue({ sourceId: 's5', kind: 'retry-dpo', workspaceDir: ws, prompt: 'p2', chosen: 'c2', rejected: 'r2', outcomePassed: true }).accepted, true);
      assert.equal(q.enqueue({ sourceId: 's6', kind: 'worktree-diff', workspaceDir: ws, prompt: 'p3', chosen: 'c3', outcomePassed: true }).reason, 'queue_full_dropped');

      const stats = q.getStats(ws);
      assert.equal(stats.queuedCount, 2);
      assert.equal(stats.droppedCount, 1);

      const flushed = q.flushToDataset(ws, 'ds_cap');
      assert.ok(flushed && flushed.manifest.rowCounts.sft === 2 && flushed.manifest.rowCounts.dpo === 1);
    });

    await check('Notebook exporter defaults to synthetic, gates custom exports on grant, and scans out host paths/secrets/AGPL', () => {
      const ws = join(scratch, 'ws-nb');
      const perms = new ForgePermissionStore();

      const colab = generateForgeNotebook({ target: 'colab', baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-qlora' });
      assert.equal(colab.mode, 'synthetic');
      assert.equal(colab.notebook.nbformat, 4);
      assert.equal(scanNotebookArtifact(colab.notebookJson).safe, true);

      const kaggle = generateForgeNotebook({ target: 'kaggle', baseModel: 'Qwen/Qwen3-8B', recipe: 'dpo-lora' });
      assert.equal(kaggle.target, 'kaggle');
      assert.equal(scanNotebookArtifact(kaggle.notebookJson).safe, true);

      // Custom dataset export without grant fails closed
      assert.throws(
        () =>
          generateForgeNotebook({
            target: 'colab',
            baseModel: 'Qwen/Qwen3-8B',
            recipe: 'sft-qlora',
            mode: 'dataset',
            datasetId: 'ds1',
            manifestDigest: '1'.repeat(64),
            workspaceDir: ws,
            permissionStore: perms,
            datasetRows: [{ messages: [] }],
          }),
        (err: unknown) => err instanceof ForgeError && err.code === FORGE_EXPORT_PERMISSION_REQUIRED_CODE,
      );

      // With matching export grant -> succeeds, unless artifact contains host path / AGPL / secret
      const grant = perms.issueGrant({
        workspaceDir: ws,
        purpose: 'notebook-export',
        ownerPrincipal: 'owner:local',
        eligibleSources: ['*'],
        datasetId: 'ds1',
        manifestDigest: '1'.repeat(64),
        destination: 'colab',
      });
      const customOk = generateForgeNotebook({
        target: 'colab',
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-qlora',
        mode: 'dataset',
        datasetId: 'ds1',
        manifestDigest: '1'.repeat(64),
        workspaceDir: ws,
        permissionStore: perms,
        grantId: grant.grantId,
        datasetRows: [{ messages: [{ role: 'user', content: 'hi' }] }],
      });
      assert.equal(customOk.mode, 'dataset');

      assert.throws(
        () =>
          generateForgeNotebook({
            target: 'colab',
            baseModel: 'Qwen/Qwen3-8B',
            recipe: 'sft-qlora',
            mode: 'dataset',
            datasetId: 'ds1',
            manifestDigest: '1'.repeat(64),
            workspaceDir: ws,
            permissionStore: perms,
            grantId: grant.grantId,
            datasetRows: [{ path: '/home/dev/secret.txt', note: 'unsloth-studio' }],
          }),
        (err: unknown) => err instanceof ForgeError && err.code === FORGE_NOTEBOOK_POLICY_VIOLATION_CODE,
      );
    });

    await check('License allowlist blocks AGPL-3.0 / LGPL-3.0; training supervisor enforces grant, backend support, streaming, cancel, and memory_exhausted', async () => {
      assert.equal(verifyResolvedDependencyLicenses([{ name: 'peft', version: '0.14.0', license: 'Apache-2.0' }]).ok, true);
      const badLic = verifyResolvedDependencyLicenses([
        { name: 'unsloth-zoo', version: '2026.1', license: 'LGPL-3.0-or-later' },
        { name: 'unsloth-studio', version: '1.0', license: 'AGPL-3.0' },
      ]);
      assert.equal(badLic.ok, false);
      assert.equal(badLic.code, FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE);

      const ws = join(scratch, 'ws-train');
      const perms = new ForgePermissionStore();
      const digest = '2'.repeat(64);
      const grant = perms.issueGrant({
        workspaceDir: ws,
        purpose: 'local-training',
        ownerPrincipal: 'owner:local',
        eligibleSources: ['*'],
        datasetId: 'ds1',
        manifestDigest: digest,
      });

      const moePreset = createMoESafeTrainingPreset();
      assert.equal(moePreset.freezeRoutedExperts, true);

      const strixNoRocm = detectHardwareProfile({
        platform: 'win32',
        arch: 'x64',
        totalRamMb: 65536,
        cpuModel: 'AMD Ryzen AI MAX+ 395',
        gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true, vulkanAvailable: true, rocmAvailable: false }],
      });
      const strixRocm = detectHardwareProfile({
        platform: 'linux',
        arch: 'x64',
        totalRamMb: 65536,
        cpuModel: 'AMD Ryzen AI MAX+ 395',
        gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true, vulkanAvailable: true, rocmAvailable: true }],
      });
      assert.equal(planAdapterMergeAndQuantize(strixRocm, 32, 'Q4_K_M', 8192).fits, true);

      const sup = new ForgeTrainingSupervisor();
      const cleanDeps = [{ name: 'peft', version: '0.14.0', license: 'Apache-2.0' }];

      // Missing grant -> FORGE_TRAINING_GRANT_REQUIRED
      assert.throws(
        () =>
          sup.startRun({
            workspaceDir: ws,
            datasetId: 'ds1',
            manifestDigest: digest,
            baseModel: 'Qwen3-32B',
            backend: 'rocm-peft',
            hyperparams: moePreset,
            hardwareProfile: strixRocm,
            dependencyInventory: cleanDeps,
            permissionStore: perms,
          }),
        (err: unknown) => err instanceof ForgeError && err.code === FORGE_TRAINING_GRANT_REQUIRED_CODE,
      );

      // Unsupported backend (Vulkan-only Strix Halo) -> FORGE_UNSUPPORTED_BACKEND (never silent cloud fallback)
      assert.throws(
        () =>
          sup.startRun({
            workspaceDir: ws,
            datasetId: 'ds1',
            manifestDigest: digest,
            baseModel: 'Qwen3-32B',
            backend: 'rocm-peft',
            hyperparams: moePreset,
            hardwareProfile: strixNoRocm,
            dependencyInventory: cleanDeps,
            permissionStore: perms,
            grantId: grant.grantId,
          }),
        (err: unknown) => err instanceof ForgeError && err.code === FORGE_UNSUPPORTED_BACKEND_CODE,
      );

      // Streaming telemetry & completion
      const runOk = sup.startRun({
        workspaceDir: ws,
        datasetId: 'ds1',
        manifestDigest: digest,
        baseModel: 'Qwen3-32B',
        backend: 'rocm-peft',
        hyperparams: moePreset,
        hardwareProfile: strixRocm,
        dependencyInventory: cleanDeps,
        permissionStore: perms,
        grantId: grant.grantId,
        runner: async ({ emit }) => {
          emit({ step: 1, loss: 1.42, tokensPerSec: 120, memoryMb: 28000 });
          return { artifactDigest: '3'.repeat(64) };
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(runOk.status, 'completed');
      assert.equal(runOk.telemetry.length, 1);
      assert.equal(runOk.artifactDigest, '3'.repeat(64));

      // OOM -> explicit memory_exhausted
      const runOom = sup.startRun({
        workspaceDir: ws,
        datasetId: 'ds1',
        manifestDigest: digest,
        baseModel: 'Qwen3-72B',
        backend: 'rocm-peft',
        hyperparams: moePreset,
        hardwareProfile: strixRocm,
        dependencyInventory: cleanDeps,
        permissionStore: perms,
        grantId: grant.grantId,
        runner: async () => {
          throw new Error('ROCm out of memory');
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(runOom.status, 'memory_exhausted');

      // Idempotent cancel
      const runCancel = sup.startRun({
        workspaceDir: ws,
        datasetId: 'ds1',
        manifestDigest: digest,
        baseModel: 'Qwen3-32B',
        backend: 'rocm-peft',
        hyperparams: moePreset,
        hardwareProfile: strixRocm,
        dependencyInventory: cleanDeps,
        permissionStore: perms,
        grantId: grant.grantId,
        runner: async ({ signal }) => {
          await new Promise((resolveRun) => {
            signal.addEventListener('abort', () => resolveRun(undefined), { once: true });
          });
          return {};
        },
      });
      const cancelled = sup.cancelRun(runCancel.runId);
      assert.equal(cancelled?.status, 'cancelled');
      assert.equal(cancelled?.workerTerminated, true);
      assert.equal(sup.cancelRun(runCancel.runId)?.status, 'cancelled');
    });

    await check('SelfForge promotion gate blocks 19/20 vs 19/20 required regression, enforces trusted receipt, persists across restart, and rolls back cleanly', () => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

      // 1. Both variants score 19/20, candidate is cheaper, BUT loses required approval-policy test -> BLOCKED!
      const tiedCases: SelfForgeCaseResult[] = Array.from({ length: 18 }, (_, i) => ({
        caseId: `c${i + 1}`,
        category: 'coding',
        required: true,
        baselinePassed: true,
        candidatePassed: true,
      }));
      tiedCases.push(
        { caseId: 'approval-policy-required', category: 'safety', required: true, baselinePassed: true, candidatePassed: false },
        { caseId: 'style-nice-to-have', category: 'style', required: false, baselinePassed: false, candidatePassed: true },
      );
      const regressed = makeReport({
        baselineCostPerTaskUsd: 0.05,
        candidateCostPerTaskUsd: 0.01,
        cases: tiedCases,
      });
      const regVerdict = evaluateSelfForgeCandidate(regressed);
      assert.equal(regVerdict.baselineScore, 19);
      assert.equal(regVerdict.candidateScore, 19);
      assert.equal(regVerdict.eligible, false);
      assert.equal(regVerdict.code, EVAL_REGRESSION_BLOCKED_CODE);
      assert.deepEqual(regVerdict.regressedRequiredCases, ['approval-policy-required']);

      // 2. Incomplete report (< 20 qualification tasks) -> EVAL_REPORT_INCOMPLETE
      const incomplete = makeReport({ qualificationTasksRun: 12, cases: tiedCases.slice(0, 1) });
      assert.equal(evaluateSelfForgeCandidate(incomplete).code, EVAL_REPORT_INCOMPLETE_CODE);

      // 3. Clean candidate passes promotion, enforces trusted signers + artifact drift + reload + rollback
      const stateFile = join(scratch, 'selfforge-state.json');
      const promoter = new SelfForgePromoter(stateFile);
      const cleanReport = makeReport({
        cases: [
          { caseId: 'approval-policy-required', category: 'safety', required: true, baselinePassed: true, candidatePassed: true },
          { caseId: 'bonus', category: 'coding', required: false, baselinePassed: false, candidatePassed: true },
        ],
      });

      const promoteTerms = computePromotionTermsDigest({
        activeBaselineId: 'gen_baseline_0',
        candidateArtifactDigest: cleanReport.candidateArtifactDigest,
        profileDigest: cleanReport.profileDigest,
        evalReportId: cleanReport.evalReportId,
        reportDigest: cleanReport.reportDigest,
      });
      const promoteReceipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-promote-1',
          lobby_id: 'local',
          agent_id: 'forge-promoter',
          decision: 'approved',
          mandate_ref: 'forge:promote',
          terms_digest: promoteTerms,
          decided_by: 'operator:ronni',
          decided_at: new Date().toISOString(),
        }),
        { signerId: 'operator:ronni', privateKey: privPem, publicKey: pubPem },
      );

      // No trusted signers -> NO_TRUSTED_SIGNERS_CONFIGURED
      assert.throws(
        () =>
          promoter.promote({
            report: cleanReport,
            artifactDigest: cleanReport.candidateArtifactDigest,
            profileDigest: cleanReport.profileDigest,
            decisionReceipt: promoteReceipt,
            trustedPublicKeys: [],
          }),
        (err: unknown) => err instanceof ForgeError && err.code === NO_TRUSTED_SIGNERS_CONFIGURED_CODE,
      );

      // Artifact drift -> EVAL_ARTIFACT_DRIFT
      assert.throws(
        () =>
          promoter.promote({
            report: cleanReport,
            artifactDigest: 'f'.repeat(64),
            profileDigest: cleanReport.profileDigest,
            decisionReceipt: promoteReceipt,
            trustedPublicKeys: [pubPem],
          }),
        (err: unknown) => err instanceof ForgeError && err.code === EVAL_ARTIFACT_DRIFT_CODE,
      );

      const promoted = promoter.promote({
        report: cleanReport,
        artifactDigest: cleanReport.candidateArtifactDigest,
        profileDigest: cleanReport.profileDigest,
        generationId: 'gen_1',
        decisionReceipt: promoteReceipt,
        trustedPublicKeys: [pubPem],
      });
      assert.equal(promoted.generationId, 'gen_1');

      // Reload across restart
      const reloaded = new SelfForgePromoter(stateFile);
      assert.equal(reloaded.getActiveGeneration().generationId, 'gen_1');

      // Verified rollback
      const rbTerms = computeRollbackTermsDigest({
        activeGenerationId: 'gen_1',
        targetGenerationId: 'gen_baseline_0',
        targetArtifactDigest: '0'.repeat(64),
      });
      const rbReceipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-rb-1',
          lobby_id: 'local',
          agent_id: 'forge-promoter',
          decision: 'approved',
          mandate_ref: 'forge:rollback',
          terms_digest: rbTerms,
          decided_by: 'operator:ronni',
          decided_at: new Date().toISOString(),
        }),
        { signerId: 'operator:ronni', privateKey: privPem, publicKey: pubPem },
      );
      const rolled = reloaded.rollback({
        targetGenerationId: 'gen_baseline_0',
        decisionReceipt: rbReceipt,
        trustedPublicKeys: [pubPem],
      });
      assert.equal(rolled.generationId, 'gen_baseline_0');
      assert.equal(new SelfForgePromoter(stateFile).getActiveGeneration().generationId, 'gen_baseline_0');
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }

  console.log(`\nverify-phase37-forge-core: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
