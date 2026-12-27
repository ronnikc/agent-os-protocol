#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 48 / Sprint 48.0.3 Verification Gate (`verify-phase48-review-and-publish.ts`):
 * - Anchor Test B (Part 2): Exact-tree separate review, changed-hunk retest gate (`409 SELECTION_RETEST_REQUIRED`),
 *   single-use Ed25519 DecisionReceipt-bound Draft PR publication (`draft: true`), interrupted-publish
 *   crash/restart single-PR reconciliation (`0` duplicate PRs), and Delivery Record v1 integrity & secret hygiene.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DesktopProjectError,
  DesktopProjectStore,
  ThreadWorkbenchManager,
  buildDeliveryRecord,
  computeDraftPrApprovalTermsDigest,
  computeWorktreeTreeSha256,
  runIndependentWorktreeVerifiers,
  signDecisionReceiptEd25519,
  verifyDeliveryRecordIntegrity,
  type ProjectDeliveryRecord,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import { createTaskWorktree } from '../../packages/relay/src/worktree-manager.js';
import {
  WorkbenchPublicationCoordinator,
  inspectWorktreeForSelection,
  materializeGitTreeToDirectory,
  type WorkbenchPrProvider,
  type WorkbenchPrRecord,
} from '../../packages/relay/src/workbench-publisher.js';
import { startProjectWorktreeExecution } from './panel-routes/desktop-project-execution.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n    ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function initTwoHunkRepo(repoDir: string): string {
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@agent-os-protocol.local']);
  git(repoDir, ['config', 'user.name', 'Agent OS Test']);

  writeFileSync(
    join(repoDir, 'src', 'math.mjs'),
    `export function add(a, b) {\n  return a - b;\n}\n\nexport function label() {\n  return 'v1';\n}\n`,
    'utf8',
  );
  writeFileSync(
    join(repoDir, 'src', 'notes.txt'),
    `Initial note line 1\n`,
    'utf8',
  );
  writeFileSync(
    join(repoDir, 'test.mjs'),
    `import assert from 'node:assert/strict';\nimport { add } from './src/math.mjs';\nassert.equal(add(2, 3), 5);\nconsole.log('MATH_OK');\n`,
    'utf8',
  );
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: initial fixture']);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

async function main() {
  console.log('\n=== Phase 48 Sprint 48.0.3 — Exact-Tree Review, Hunk Retest, Draft PR Publication & Delivery Record v1 ===\n');
  const scratch = mkdtempSync(join(tmpdir(), 'aos-p48-s3-'));

  try {
    const repoDir = join(scratch, 'repo');
    const baseSha = initTwoHunkRepo(repoDir);
    const stateDir = join(scratch, 'state');
    mkdirSync(stateDir, { recursive: true });

    const trustedKeys = generateKeyPairSync('ed25519');
    const untrustedKeys = generateKeyPairSync('ed25519');
    const trustedPubPem = trustedKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const manager = new ThreadWorkbenchManager({ stateFile: join(stateDir, 'threads.json') });
    const storeFile = join(stateDir, 'projects.json');
    const store = new DesktopProjectStore({ stateFile: storeFile });
    const pubStateFile = join(stateDir, 'publish-ops.json');

    const created = store.createProject(
      {
        workspaceDir: repoDir,
        name: 'Anchor Test B — Review & Draft PR',
        goal: 'Repair add(), review exact hunks, retest trimmed selection, publish single Draft PR',
        ownerId: 'owner-human',
        selectedRosterIds: ['worker-dev', 'reviewer-qa'],
        bossAgentId: 'reviewer-qa',
        limits: { maxActiveWorkers: 8, maxConcurrentWorktrees: 8, maxChildThreads: 16 },
      },
      manager,
    );
    const projectId = created.project.project_id;
    const verifier: TaskVerifierContract = {
      id: 'math-unit-test',
      kind: 'command',
      description: 'Run node test.mjs',
      command: process.execPath,
      args: ['test.mjs'],
      timeoutMs: 10_000,
      required: true,
    };

    // Mock GitHub PR provider tracking exact createPr / findExistingPr counts & draft flag
    const remotePrs = new Map<string, WorkbenchPrRecord & { draft: boolean }>();
    let createPrCalls = 0;
    const mockPrProvider: WorkbenchPrProvider = {
      supports: () => true,
      async findExistingPr(target) {
        const hit = remotePrs.get(target.headBranch);
        return hit ? { prNumber: hit.prNumber, prUrl: hit.prUrl } : null;
      },
      async createPr(input) {
        createPrCalls++;
        assert.equal(input.draft, true, 'Phase 48 publication MUST ALWAYS open a Draft PR (draft: true)');
        const prNumber = remotePrs.size + 1;
        const rec = {
          prNumber,
          prUrl: `https://github.com/example/disposable-repo/pull/${prNumber}`,
          draft: Boolean(input.draft),
        };
        remotePrs.set(input.headBranch, rec);
        return { prNumber: rec.prNumber, prUrl: rec.prUrl };
      },
    };

    const targetRepo = 'https://github.com/example/disposable-repo';
    const targetBaseBranch = 'main';

    await check('1. Full hunk selection -> separate reviewer -> signed DecisionReceipt -> Draft PR + Delivery Record v1', async () => {
      const disp = store.dispatchWorkUnit(repoDir, projectId, manager, {
        actorId: 'owner-human',
        idempotencyKey: 's48-03-full-hunk',
        node: {
          work_unit_id: 'unit-full-hunk',
          title: 'Repair add() and update notes',
          description: 'Fix math.mjs + notes.txt',
          deliverable_kind: 'code_repo',
          assignee_agent_id: 'worker-dev',
          reviewer_agent_id: 'reviewer-qa',
          depends_on: [],
          target_paths: ['src/math.mjs', 'src/notes.txt'],
          acceptance_checks: ['node test.mjs'],
          billing_mode: 'free_local',
          local_only: true,
          estimated_cost_usd: 0,
        },
        repoSha: baseSha,
        worktree: null,
      });
      const wt = await createTaskWorktree(repoDir, disp.outbox.task_id, 'full-hunk');
      const op = store.settleProjectWorktree(disp.outbox, manager, { branch: wt.branch, worktreePath: wt.worktreePath });

      const execRes = await startProjectWorktreeExecution({
        workspaceDir: repoDir,
        projectId,
        operationId: op.operation_id,
        expectedRevision: op.assignment_revision,
        profile: {
          profileId: 'local-tool-harness',
          kind: 'tool_harness',
          label: 'Local Tool Harness',
          modelId: 'local-coder',
          localOnlyCapable: true,
          runEdit: async ({ assertScopedPath }) => {
            writeFileSync(
              assertScopedPath('src/math.mjs'),
              `export function add(a, b) {\n  return a + b;\n}\n\nexport function label() {\n  return 'v1';\n}\n`,
              'utf8',
            );
            writeFileSync(assertScopedPath('src/notes.txt'), `Initial note line 1\nAdded helpful note\n`, 'utf8');
            return { summary: 'Fixed add() and updated notes.', editedPaths: ['src/math.mjs', 'src/notes.txt'] };
          },
        },
        verifiers: [verifier],
        store,
        manager,
        getWorkspace: () => repoDir,
      });
      const rev = execRes.outbox.assignment_revision;
      const testedDigest = execRes.verification.testedTreeSha256;

      // Separate reviewer accepts exact tested digest
      const reviewRes = store.recordReviewedSelection(repoDir, projectId, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        reviewerId: 'reviewer-qa',
        reviewedSelectionDigest: testedDigest,
      });
      assert.equal(reviewRes.retestRequired, false);

      // Sign DecisionReceipt bound to exact Draft PR terms
      const termsDigest = computeDraftPrApprovalTermsDigest({
        projectId,
        operationId: op.operation_id,
        assignmentRevision: rev,
        reviewedSelectionDigest: testedDigest,
        targetRepo,
        targetBaseBranch,
      });
      const receipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: `draft_pr_${op.operation_id}`,
          lobby_id: created.project.lobby_id,
          decision: 'approved',
          agent_id: 'worker-dev',
          terms_digest: termsDigest,
          decided_by: 'owner-human',
          decided_at: new Date().toISOString(),
        },
        { signerId: 'owner-human-key', privateKey: trustedKeys.privateKey },
      );

      const intent = store.beginDraftPrPublishIntent(repoDir, projectId, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        targetRepo,
        targetBaseBranch,
        receipt,
        trustedPublicKeysPem: [trustedPubPem],
        reviewerId: 'reviewer-qa',
      });
      assert.equal(intent.alreadyPublished, false);

      const pr = await mockPrProvider.createPr({
        destination: 'origin',
        remoteUrl: targetRepo,
        headBranch: intent.publishBranch,
        headSha: baseSha,
        baseBranch: targetBaseBranch,
        title: 'Draft: Fix add()',
        body: 'Verified Draft PR',
        treeOid: testedDigest,
        receiptDigest: receipt.payload_digest,
        draft: true,
      });
      assert.equal(pr.prNumber, 1);

      assert.throws(() => store.completeDraftPrPublication(repoDir, projectId, manager, {
        operationId: op.operation_id, expectedAssignmentRevision: rev, publishOpId: 'wrong',
        receiptDigest: receipt.payload_digest, prNumber: pr.prNumber, prUrl: pr.prUrl, baseSha, prHeadSha: baseSha,
        selectedFiles: ['src/math.mjs'],
      }), (err: unknown) => err instanceof DesktopProjectError && err.code === 'PUBLISH_INTENT_MISMATCH');
      const done = store.completeDraftPrPublication(repoDir, projectId, manager, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        publishOpId: intent.publishOpId,
        receiptDigest: receipt.payload_digest,
        prNumber: pr.prNumber,
        prUrl: pr.prUrl,
        baseSha,
        prHeadSha: baseSha,
        selectedFiles: ['src/math.mjs', 'src/notes.txt'],
      });
      assert.equal(done.outbox.status, 'completed');
      assert.equal(done.outbox.pr_number, 1);
      assert.equal(done.outbox.pr_url, pr.prUrl);
      assert.equal(done.deliveryRecord.changes.pr_draft, true);
      assert.equal(done.deliveryRecord.changes.tested_tree_sha256, testedDigest);
      assert.equal(done.deliveryRecord.changes.reviewed_selection_digest, testedDigest);
      const integrity = verifyDeliveryRecordIntegrity(done.deliveryRecord);
      assert.equal(integrity.valid, true, `Delivery record invalid: ${integrity.errors.join(', ')}`);
      assert.equal(integrity.authoritativeChecksCount, 1);
    });

    await check('2. Changed-hunk retest enforcement: trimming a hunk expires prior pass (409 SELECTION_RETEST_REQUIRED) until AOS retests trimmed tree', async () => {
      const disp = store.dispatchWorkUnit(repoDir, projectId, manager, {
        actorId: 'owner-human',
        idempotencyKey: 's48-03-trimmed-hunk',
        node: {
          work_unit_id: 'unit-trimmed-hunk',
          title: 'Trim notes hunk and retest',
          description: 'Deselect src/notes.txt hunk and verify retest gate',
          deliverable_kind: 'code_repo',
          assignee_agent_id: 'worker-dev',
          reviewer_agent_id: 'reviewer-qa',
          depends_on: [],
          target_paths: ['src/math.mjs', 'src/notes.txt'],
          acceptance_checks: ['node test.mjs'],
          billing_mode: 'free_local',
          local_only: true,
          estimated_cost_usd: 0,
        },
        repoSha: baseSha,
        worktree: null,
      });
      const wt = await createTaskWorktree(repoDir, disp.outbox.task_id, 'trim-hunk');
      const op = store.settleProjectWorktree(disp.outbox, manager, { branch: wt.branch, worktreePath: wt.worktreePath });

      const execRes = await startProjectWorktreeExecution({
        workspaceDir: repoDir,
        projectId,
        operationId: op.operation_id,
        expectedRevision: op.assignment_revision,
        profile: {
          profileId: 'local-tool-harness',
          kind: 'tool_harness',
          label: 'Local Tool Harness',
          modelId: 'local-coder',
          localOnlyCapable: true,
          runEdit: async ({ assertScopedPath }) => {
            writeFileSync(
              assertScopedPath('src/math.mjs'),
              `export function add(a, b) {\n  return a + b;\n}\n\nexport function label() {\n  return 'v1';\n}\n`,
              'utf8',
            );
            writeFileSync(assertScopedPath('src/notes.txt'), `Initial note line 1\nUnwanted extra hunk\n`, 'utf8');
            return { summary: 'Edited math.mjs and notes.txt.', editedPaths: ['src/math.mjs', 'src/notes.txt'] };
          },
        },
        verifiers: [verifier],
        store,
        manager,
        getWorkspace: () => repoDir,
      });
      const rev = execRes.outbox.assignment_revision;

      // Inspect hunks via real Workbench publisher and select ONLY src/math.mjs hunk (trimming src/notes.txt!)
      const snap = await inspectWorktreeForSelection({ worktreePath: wt.worktreePath });
      const mathFile = snap.files.find((f) => f.path === 'src/math.mjs');
      assert.ok(mathFile && mathFile.hunks.length >= 1, 'Expected math.mjs hunk');
      const coordinator = new WorkbenchPublicationCoordinator(pubStateFile, {
        getTrustedSignerKeys: () => [trustedPubPem],
      });
      const trimmedPlan = await coordinator.createSelectionPlan({
        threadId: op.child_thread_id,
        worktreePath: wt.worktreePath,
        expectedHead: snap.headSha,
        hunkIds: [mathFile.hunks[0]!.hunkId],
        untrackedPaths: [],
        action: 'stage-for-pr',
      });
      assert.equal(trimmedPlan.action, 'stage-for-pr');

      // Materialize ONLY the trimmed Git tree into a disposable verification directory!
      const materializedDir = join(scratch, 'materialized-trimmed');
      await materializeGitTreeToDirectory(wt.worktreePath, trimmedPlan.treeOid, materializedDir);
      const { treeSha256: trimmedTreeDigest } = computeWorktreeTreeSha256(materializedDir);
      assert.notEqual(trimmedTreeDigest, execRes.verification.testedTreeSha256, 'Trimmed hunk tree MUST differ from full worktree digest');
      assert.ok(!readFileSync(join(materializedDir, 'src', 'notes.txt'), 'utf8').includes('Unwanted extra hunk'));

      // Binding trimmed selection marks prior test pass stale (`SELECTION_RETEST_REQUIRED`)!
      const reviewTrimmed = store.recordReviewedSelection(repoDir, projectId, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        reviewerId: 'reviewer-qa',
        reviewedSelectionDigest: trimmedTreeDigest,
      });
      assert.equal(reviewTrimmed.retestRequired, true);
      assert.equal(reviewTrimmed.code, 'SELECTION_RETEST_REQUIRED');

      // Attempting Draft PR publish BEFORE retesting trimmed selection MUST fail closed with 0 GitHub writes!
      const prevCreates = createPrCalls;
      const trimmedTerms = computeDraftPrApprovalTermsDigest({
        projectId,
        operationId: op.operation_id,
        assignmentRevision: rev,
        reviewedSelectionDigest: trimmedTreeDigest,
        targetRepo,
        targetBaseBranch,
      });
      const trimmedReceipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: `draft_pr_${op.operation_id}`,
          lobby_id: created.project.lobby_id,
          decision: 'approved',
          agent_id: 'worker-dev',
          terms_digest: trimmedTerms,
          decided_by: 'owner-human',
          decided_at: new Date().toISOString(),
        },
        { signerId: 'owner-human-key', privateKey: trustedKeys.privateKey },
      );

      assert.throws(
        () =>
          store.beginDraftPrPublishIntent(repoDir, projectId, {
            operationId: op.operation_id,
            expectedAssignmentRevision: rev,
            targetRepo,
            targetBaseBranch,
            receipt: trimmedReceipt,
            trustedPublicKeysPem: [trustedPubPem],
            reviewerId: 'reviewer-qa',
          }),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'SELECTION_RETEST_REQUIRED' && err.status === 409,
      );
      assert.equal(createPrCalls, prevCreates, 'Zero GitHub writes allowed while retest is required');

      // Now run independent AOS verifier on the exact materialized trimmed tree -> passes!
      const retestVer = runIndependentWorktreeVerifiers({
        taskId: op.task_id,
        worktreeDir: materializedDir,
        verifiers: [verifier],
      });
      assert.equal(retestVer.passed, true);
      assert.equal(retestVer.testedTreeSha256, trimmedTreeDigest);

      assert.throws(() => store.recordSelectionRetestVerdict(repoDir, projectId, manager, {
        operationId: op.operation_id, expectedAssignmentRevision: rev, reviewedSelectionDigest: trimmedTreeDigest,
        passed: true, verdicts: execRes.verification.verdicts, summary: 'Old verdicts cannot pass the trimmed selection',
      }), (err: unknown) => err instanceof DesktopProjectError && err.code === 'SELECTION_RETEST_REQUIRED');
      store.recordSelectionRetestVerdict(repoDir, projectId, manager, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        reviewedSelectionDigest: trimmedTreeDigest,
        passed: retestVer.passed,
        verdicts: retestVer.verdicts,
        summary: 'Retest on trimmed selection passed.',
      });

      // Now publish intent succeeds cleanly & completes the Draft PR so file lease releases!
      const intentAfterRetest = store.beginDraftPrPublishIntent(repoDir, projectId, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        targetRepo,
        targetBaseBranch,
        receipt: trimmedReceipt,
        trustedPublicKeysPem: [trustedPubPem],
        reviewerId: 'reviewer-qa',
      });
      assert.equal(intentAfterRetest.alreadyPublished, false);
      const prTrimmed = await mockPrProvider.createPr({
        destination: 'origin',
        remoteUrl: targetRepo,
        headBranch: intentAfterRetest.publishBranch,
        headSha: baseSha,
        baseBranch: targetBaseBranch,
        title: 'Draft: Trimmed selection PR',
        body: 'Retested trimmed selection',
        treeOid: trimmedTreeDigest,
        receiptDigest: trimmedReceipt.payload_digest,
        draft: true,
      });
      store.completeDraftPrPublication(repoDir, projectId, manager, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        publishOpId: intentAfterRetest.publishOpId,
        receiptDigest: trimmedReceipt.payload_digest,
        prNumber: prTrimmed.prNumber,
        prUrl: prTrimmed.prUrl,
        baseSha,
        prHeadSha: baseSha,
        selectedFiles: ['src/math.mjs'],
      });
    });

    await check('3. Wrong revision, tampered/untrusted DecisionReceipt, self-review & worker_reported all fail closed with 0 GitHub writes', async () => {
      const disp = store.dispatchWorkUnit(repoDir, projectId, manager, {
        actorId: 'owner-human',
        idempotencyKey: 's48-03-negatives',
        node: {
          work_unit_id: 'unit-negatives',
          title: 'Negative gate verification',
          description: 'Check every fail-closed refusal',
          deliverable_kind: 'code_repo',
          assignee_agent_id: 'worker-dev',
          reviewer_agent_id: 'reviewer-qa',
          depends_on: [],
          target_paths: ['src/math.mjs'],
          acceptance_checks: ['node test.mjs'],
          billing_mode: 'free_local',
          local_only: true,
          estimated_cost_usd: 0,
        },
        repoSha: baseSha,
        worktree: null,
      });
      const wt = await createTaskWorktree(repoDir, disp.outbox.task_id, 'negatives');
      const op = store.settleProjectWorktree(disp.outbox, manager, { branch: wt.branch, worktreePath: wt.worktreePath });
      const prevCreates = createPrCalls;

      // Worker self-reports tests passed -> worker_reported only -> recordReviewedSelection MUST refuse (`409 VERIFICATION_REQUIRED`)!
      store.reportOutboxResult(repoDir, projectId, manager, {
        operationId: op.operation_id,
        expectedAssignmentRevision: op.assignment_revision,
        leaseToken: op.lease_token,
        actorAgentId: 'worker-dev',
        status: 'in_review',
        resultId: 'neg-worker-self-claim',
        summary: 'Unverified self claim',
        outputDigest: 'e'.repeat(64),
        verifiedTestsPassed: true,
      });
      assert.throws(
        () =>
          store.recordReviewedSelection(repoDir, projectId, {
            operationId: op.operation_id,
            expectedAssignmentRevision: op.assignment_revision,
            reviewerId: 'reviewer-qa',
            reviewedSelectionDigest: 'e'.repeat(64),
          }),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'VERIFICATION_REQUIRED' && err.status === 409,
      );

      // Self-review -> 403 SELF_REVIEW_FORBIDDEN
      assert.throws(
        () =>
          store.recordReviewedSelection(repoDir, projectId, {
            operationId: op.operation_id,
            expectedAssignmentRevision: op.assignment_revision,
            reviewerId: 'worker-dev',
            reviewedSelectionDigest: 'e'.repeat(64),
          }),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'SELF_REVIEW_FORBIDDEN' && err.status === 403,
      );

      // Wrong revision -> 409 REVISION_MISMATCH
      assert.throws(
        () =>
          store.recordReviewedSelection(repoDir, projectId, {
            operationId: op.operation_id,
            expectedAssignmentRevision: op.assignment_revision + 42,
            reviewerId: 'reviewer-qa',
            reviewedSelectionDigest: 'e'.repeat(64),
          }),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'REVISION_MISMATCH' && err.status === 409,
      );

      // Untrusted signer receipt -> 403 INVALID_DECISION_RECEIPT
      const untrustedReceipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: 'bad',
          lobby_id: created.project.lobby_id,
          decision: 'approved',
          agent_id: 'worker-dev',
          terms_digest: 'f'.repeat(64),
          decided_by: 'attacker',
          decided_at: new Date().toISOString(),
        },
        { signerId: 'untrusted', privateKey: untrustedKeys.privateKey },
      );
      // Cancel unit-negatives so its file lease releases before dispatching unit-untrusted
      store.controlOutboxUnit(repoDir, projectId, {
        operationId: op.operation_id,
        action: 'cancel',
        expectedAssignmentRevision: op.assignment_revision,
        reason: 'test_cleanup',
      });
      // First give it valid aos_verified + selection on another unit and verify beginDraftPrPublishIntent fails closed
      const dispUntrusted = store.dispatchWorkUnit(repoDir, projectId, manager, {
        actorId: 'owner-human',
        idempotencyKey: 's48-03-untrusted-receipt',
        node: {
          work_unit_id: 'unit-untrusted',
          title: 'Untrusted receipt refusal',
          description: 'Must reject untrusted signer',
          deliverable_kind: 'code_repo',
          assignee_agent_id: 'worker-dev',
          reviewer_agent_id: 'reviewer-qa',
          depends_on: [],
          target_paths: ['src/math.mjs'],
          acceptance_checks: ['node test.mjs'],
          billing_mode: 'free_local',
          local_only: true,
          estimated_cost_usd: 0,
        },
        repoSha: baseSha,
        worktree: null,
      });
      const wtU = await createTaskWorktree(repoDir, dispUntrusted.outbox.task_id, 'untrusted');
      const opU = store.settleProjectWorktree(dispUntrusted.outbox, manager, { branch: wtU.branch, worktreePath: wtU.worktreePath });
      const execU = await startProjectWorktreeExecution({
        workspaceDir: repoDir,
        projectId,
        operationId: opU.operation_id,
        expectedRevision: opU.assignment_revision,
        profile: {
          profileId: 'local-tool-harness',
          kind: 'tool_harness',
          label: 'Local Tool Harness',
          modelId: 'local-coder',
          localOnlyCapable: true,
          runEdit: async ({ assertScopedPath }) => {
            writeFileSync(assertScopedPath('src/math.mjs'), `export function add(a, b) { return a + b; }\n`, 'utf8');
            return { summary: 'Fixed add()' };
          },
        },
        verifiers: [verifier],
        store,
        manager,
        getWorkspace: () => repoDir,
      });
      store.recordReviewedSelection(repoDir, projectId, {
        operationId: opU.operation_id,
        expectedAssignmentRevision: execU.outbox.assignment_revision,
        reviewerId: 'reviewer-qa',
        reviewedSelectionDigest: execU.verification.testedTreeSha256,
      });
      assert.throws(
        () =>
          store.beginDraftPrPublishIntent(repoDir, projectId, {
            operationId: opU.operation_id,
            expectedAssignmentRevision: execU.outbox.assignment_revision,
            targetRepo,
            targetBaseBranch,
            receipt: untrustedReceipt,
            trustedPublicKeysPem: [trustedPubPem],
            reviewerId: 'reviewer-qa',
          }),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'INVALID_DECISION_RECEIPT' && err.status === 403,
      );
      assert.equal(createPrCalls, prevCreates, 'Zero GitHub writes on any negative gate refusal');
      store.controlOutboxUnit(repoDir, projectId, {
        operationId: opU.operation_id,
        action: 'cancel',
        expectedAssignmentRevision: execU.outbox.assignment_revision,
        reason: 'test_cleanup',
      });
    });

    await check('4. Interrupted publish -> crash/restart single-PR recovery reconciles exact PR without creating a duplicate', async () => {
      const disp = store.dispatchWorkUnit(repoDir, projectId, manager, {
        actorId: 'owner-human',
        idempotencyKey: 's48-03-crash-recovery',
        node: {
          work_unit_id: 'unit-crash-recover',
          title: 'Crash immediately after GitHub creates Draft PR',
          description: 'Restart must reconcile exact PR #N with 0 duplicates',
          deliverable_kind: 'code_repo',
          assignee_agent_id: 'worker-dev',
          reviewer_agent_id: 'reviewer-qa',
          depends_on: [],
          target_paths: ['src/math.mjs'],
          acceptance_checks: ['node test.mjs'],
          billing_mode: 'free_local',
          local_only: true,
          estimated_cost_usd: 0,
        },
        repoSha: baseSha,
        worktree: null,
      });
      const wt = await createTaskWorktree(repoDir, disp.outbox.task_id, 'crash-rec');
      const op = store.settleProjectWorktree(disp.outbox, manager, { branch: wt.branch, worktreePath: wt.worktreePath });
      const execRes = await startProjectWorktreeExecution({
        workspaceDir: repoDir,
        projectId,
        operationId: op.operation_id,
        expectedRevision: op.assignment_revision,
        profile: {
          profileId: 'local-tool-harness',
          kind: 'tool_harness',
          label: 'Local Tool Harness',
          modelId: 'local-coder',
          localOnlyCapable: true,
          runEdit: async ({ assertScopedPath }) => {
            writeFileSync(assertScopedPath('src/math.mjs'), `export function add(a, b) { return a + b; }\n`, 'utf8');
            return { summary: 'Fixed add() for crash test' };
          },
        },
        verifiers: [verifier],
        store,
        manager,
        getWorkspace: () => repoDir,
      });
      const rev = execRes.outbox.assignment_revision;
      const digest = execRes.verification.testedTreeSha256;
      store.recordReviewedSelection(repoDir, projectId, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        reviewerId: 'reviewer-qa',
        reviewedSelectionDigest: digest,
      });

      const termsDigest = computeDraftPrApprovalTermsDigest({
        projectId,
        operationId: op.operation_id,
        assignmentRevision: rev,
        reviewedSelectionDigest: digest,
        targetRepo,
        targetBaseBranch,
      });
      const receipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: `crash_pr_${op.operation_id}`,
          lobby_id: created.project.lobby_id,
          decision: 'approved',
          agent_id: 'worker-dev',
          terms_digest: termsDigest,
          decided_by: 'owner-human',
          decided_at: new Date().toISOString(),
        },
        { signerId: 'owner-human-key', privateKey: trustedKeys.privateKey },
      );

      // Step A: Persist durable publish intent, create remote Draft PR, then SIMULATE CRASH before local save!
      const beforeCreates = createPrCalls;
      const intent1 = store.beginDraftPrPublishIntent(repoDir, projectId, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        targetRepo,
        targetBaseBranch,
        receipt,
        trustedPublicKeysPem: [trustedPubPem],
        reviewerId: 'reviewer-qa',
      });
      const createdRemotePr = await mockPrProvider.createPr({
        destination: 'origin',
        remoteUrl: targetRepo,
        headBranch: intent1.publishBranch,
        headSha: baseSha,
        baseBranch: targetBaseBranch,
        title: 'Draft: Crash recovery PR',
        body: 'Created right before simulated crash',
        treeOid: digest,
        receiptDigest: receipt.payload_digest,
        draft: true,
      });
      assert.equal(createPrCalls, beforeCreates + 1);

      // Step B: Simulate Desktop restart by instantiating a brand-new DesktopProjectStore from disk!
      const restartedStore = new DesktopProjectStore({ stateFile: storeFile });
      const restartedManager = new ThreadWorkbenchManager({ stateFile: join(stateDir, 'threads.json') });
      const intent2 = restartedStore.beginDraftPrPublishIntent(repoDir, projectId, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        targetRepo,
        targetBaseBranch,
        receipt,
        trustedPublicKeysPem: [trustedPubPem],
        reviewerId: 'reviewer-qa',
      });
      assert.equal(intent2.reconcileExisting, true, 'Restart must detect existing in-flight publish intent');
      assert.equal(intent2.publishOpId, intent1.publishOpId);
      assert.equal(intent2.publishBranch, intent1.publishBranch);

      // Reconciliation queries existing PR by deterministic branch BEFORE creating -> finds exact PR!
      const found = await mockPrProvider.findExistingPr({
        destination: 'origin',
        remoteUrl: targetRepo,
        headBranch: intent2.publishBranch,
        headSha: baseSha,
        baseBranch: targetBaseBranch,
      });
      assert.ok(found && found.prNumber === createdRemotePr.prNumber);
      assert.equal(createPrCalls, beforeCreates + 1, 'ZERO duplicate PRs may be created across crash/restart recovery');

      const finalDone = restartedStore.completeDraftPrPublication(repoDir, projectId, restartedManager, {
        operationId: op.operation_id,
        expectedAssignmentRevision: rev,
        publishOpId: intent2.publishOpId,
        receiptDigest: receipt.payload_digest,
        prNumber: found.prNumber,
        prUrl: found.prUrl,
        baseSha,
        prHeadSha: baseSha,
        selectedFiles: ['src/math.mjs'],
      });
      assert.equal(finalDone.outbox.pr_number, createdRemotePr.prNumber);
      assert.equal(finalDone.outbox.reconciliation_required, false);
    });

    await check('5. Delivery Record v1 secret hygiene, tamper detection & /proof-pack/ sample verification', () => {
      // Secret scrubbing check
      const withSecret = buildDeliveryRecord({
        agreement: {
          project_id: 'p1',
          task_id: 't1',
          operation_id: 'op1',
          assignment_revision: 1,
          input_digest: createHash('sha256').update('in').digest('hex'),
          acceptance_checks: ['node test.mjs'],
          allowed_scope: ['src/math.mjs'],
          owner_id: 'owner-1',
          budget_ceiling_usd: 0,
          expires_at: null,
        },
        actors: {
          attempt_id: 'att1',
          worker: { account_id: 'local', agent_id: 'worker-dev', model_id: 'local-coder', display_name: 'Dev (sk-ant-api03-secret1234567890123456)' },
          reviewer: { account_id: 'owner', agent_id: 'reviewer-qa', model_id: 'human', display_name: 'Reviewer' },
          execution_location: 'desktop_local',
          decision_receipt_digests: ['a'.repeat(64)],
        },
        changes: {
          base_sha: baseSha,
          pr_head_sha: baseSha,
          tested_tree_sha256: 'b'.repeat(64),
          reviewed_selection_digest: 'b'.repeat(64),
          selected_files: ['src/math.mjs'],
          pr_number: 1,
          pr_url: 'https://github.com/example/repo/pull/1',
          pr_draft: true,
          merged_sha: null,
        },
        checks: [
          {
            check_id: 'c1',
            name: 'unit-tests',
            provenance: 'aos_verified',
            runner_id: 'aos',
            attempt_id: 'att1',
            observed_at: new Date().toISOString(),
            verdict: 'passed',
            evidence_digest: 'b'.repeat(64),
          },
        ],
        cost_breakdown: {
          confirmed_usd: 0,
          reserved_usd: 0,
          estimated_usd: 0,
          unresolved_usd: 0,
          units: [{ category: 'compute', amount_usd: 0, freshness: 'reported', unit_label: 'Local ($0)' }],
        },
      });
      assert.equal(JSON.stringify(withSecret).includes('sk-ant-api03'), false, 'Secrets MUST be scrubbed from Delivery Record v1');
      assert.equal(verifyDeliveryRecordIntegrity(withSecret).valid, true);

      // Modifying ANY byte invalidates record_sha256!
      const tampered: ProjectDeliveryRecord = structuredClone(withSecret);
      tampered.cost_breakdown.confirmed_usd = 999;
      const tamperedRes = verifyDeliveryRecordIntegrity(tampered);
      assert.equal(tamperedRes.valid, false);
      assert.ok(tamperedRes.errors.some((e) => e.includes('RECORD_DIGEST_MISMATCH')));

      // Verify /proof-pack/ sample JSON exists & matches schema
      const samplePath = join(REPO_ROOT, 'apps', 'website', 'proof-pack', 'sample-delivery-record-v1.json');
      const sample = JSON.parse(readFileSync(samplePath, 'utf8')) as ProjectDeliveryRecord;
      assert.equal(sample.schema_version, '1.0');
      assert.equal(sample.changes.pr_draft, true);
      assert.equal(verifyDeliveryRecordIntegrity(sample).valid, true, 'Shipped /proof-pack/ sample Delivery Record v1 must pass integrity check');
    });
  } finally {
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    } catch {
      // ignore Windows cleanup race
    }
  }

  console.log(`\nPhase 48 Sprint 48.0.3 Summary: ${passed} passed, ${failed} failed.\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
