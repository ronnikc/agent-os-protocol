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
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { realpathSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DesktopProjectError,
  DesktopProjectStore,
  ThreadWorkbenchManager,
  buildDeliveryRecord,
  runBrowserTaskVerifier, buildBrowserAssertBeforeAfterProof, connectOperatorQueue,
  verifyGitHubOidcToken, evaluateActionWriteGrant, executeReconciledCommentUpsert,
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
import { resolveProjectEditor } from './panel-routes/project-editor-profile.js';
import { reconcileDesktopDrafts } from './panel-routes/project-draft-publication.js';
import { handleDesktopProjectRoutes } from './panel-routes/desktop-project-routes.js';
import { buildDefaultSandboxPolicy, explainSandboxExecution, runCliSandbox } from '@agent-os/local-sandbox';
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

      // A failed selection must not permanently lock the reviewer into those hunks.
      store.recordSelectionRetestVerdict(repoDir, projectId, manager, {
        operationId: op.operation_id, expectedAssignmentRevision: rev, reviewedSelectionDigest: trimmedTreeDigest,
        passed: false, verdicts: [], summary: 'First retest failed',
      });
      for (const replacement of [execRes.verification.testedTreeSha256, trimmedTreeDigest]) {
        const retry = store.recordReviewedSelection(repoDir, projectId, {
          operationId: op.operation_id, expectedAssignmentRevision: rev, reviewerId: 'reviewer-qa',
          reviewedSelectionDigest: replacement,
        });
        assert.equal(retry.retestRequired, true);
        assert.equal(retry.outbox.evidence?.verified_tests_passed, false);
        assert.equal(retry.outbox.evidence?.review_verdict, undefined);
      }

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
    await check('6. Project routes bind approved CLI profiles, review and draft publication to one recoverable Git operation', async () => {
      const ws = join(scratch, 'operator');
      const remote = join(scratch, 'test-remote.git');
      const base = initTwoHunkRepo(ws);
      git(ws, ['init', '--bare', remote]);
      git(ws, ['remote', 'add', 'origin', remote]);
      git(ws, ['push', 'origin', 'main']);
      writeFileSync(join(ws, 'src', 'notes.txt'), 'private change\n');
      // Avoid traversing the operator's parent directories when Node resolves its
      // entry point and ESM imports inside a Windows AppContainer.
      const checkArgs = process.platform === 'win32'
        ? ['--no-global-search-paths', '--preserve-symlinks-main', '--preserve-symlinks', 'test.mjs'] : ['test.mjs'];
      assert.throws(() => execFileSync(process.execPath, checkArgs, { cwd: ws, stdio: 'pipe' }));
      const profile = {
        agent: 'worker-dev', workspace: realpathSync(ws), localOnly: true, costUsd: 0,
        label: 'Local repair', model: 'fixture-editor', paths: ['src/math.mjs', 'src/notes.txt'],
        editor: { command: process.execPath, args: ['-e',
          "const fs = require('node:fs');const p='src/math.mjs';fs.writeFileSync(p, fs.readFileSync(p,'utf8').replace('a - b','a + b'));"
          + "fs.writeFileSync('src/notes.txt','optional\\n');"
          + "require('node:assert/strict').throws(() => fs.writeFileSync('src/unassigned.txt','outside scope'),"
          + "err => ['EPERM','EACCES','EROFS'].includes(err.code))"] },
        checks: [{ id: 'math-test', command: process.execPath, args: checkArgs }],
      };
      writeFileSync(join(stateDir, 'project-editors.json'), JSON.stringify({version: 1, profiles: [profile]}), {mode: 0o600});
      const serverFile = join(stateDir, 'operator-projects.json');
      const threads = join(stateDir, 'operator-threads.json');
      const pubDir = join(stateDir, 'operator-publisher');
      const openDrafts = new Map<string, string>();
      const pr = { prNumber: 42, prUrl: targetRepo + '/pull/42' };
      let attempts = 0;
      const provider: WorkbenchPrProvider = {
        repositoryUrl: url => url.replaceAll('\\', '/') === remote.replaceAll('\\', '/') ? targetRepo : null,
        supports: () => true,
        async findExistingPr(target) {
          assert.equal(target.draft, true);
          return openDrafts.get(target.headBranch) === target.headSha ? pr : null;
        },
        async createPr(input) {
          assert.equal(++attempts, 1);
          assert.equal(input.draft, true);
          assert.equal(input.baseBranch, 'main');
          assert.notEqual(input.headSha, base);
          assert.equal(git(remote, ['rev-parse', 'refs/heads/' + input.headBranch]), input.headSha);
          assert.equal(git(remote, ['rev-parse', input.headSha + '^{tree}']), input.treeOid);
          assert.equal(git(remote, ['show', input.headSha + ':src/notes.txt']), 'Initial note line 1');
          openDrafts.set(input.headBranch, input.headSha);
          throw new Error('Simulated response loss after remote creation');
        },
      };
      const connect = () => ({
        threadManager: new ThreadWorkbenchManager({stateFile: threads}),
        projectStore: new DesktopProjectStore({stateFile: serverFile}),
        publisher: new WorkbenchPublicationCoordinator(pubDir, {prProvider: provider, getTrustedSignerKeys: () => [trustedPubPem]}),
        getActiveWorkspaceDir: () => ws, getTrustedSignerKeys: () => [trustedPubPem], getOperatorIdentity: () => 'reviewer-qa',
        operator: { isOperatorBrowserRequest: () => true, isOperatorRequest: () => true },
        resolveWorktreeProfile: (unit: Parameters<typeof resolveProjectEditor>[2]) => resolveProjectEditor(stateDir, ws, unit),
      });
      const deps = connect();
      const project = deps.projectStore.createProject({workspaceDir: ws, name: 'Project delivery', goal: 'Repair addition',
        selectedRosterIds: ['worker-dev', 'worker-first', 'reviewer-qa'], bossAgentId: 'reviewer-qa', ownerId: 'reviewer-qa',
      }, deps.threadManager).project;
      const call = async (path: string, body: Record<string, unknown>, expected = 200, method = 'POST') => {
        let status = 0;
        let data: any;
        const handled = await handleDesktopProjectRoutes({
          path: '/api/workbench/projects/' + project.project_id + '/' + path,
          req: {headers: {}}, res: {}, method, parseBody: async () => body,
          sendJson(_r: unknown, value: unknown, code = 200) { status = code; data = value; },
        } as unknown as Parameters<typeof handleDesktopProjectRoutes>[0], deps);
        assert.ok(handled);
        assert.equal(status, expected, path + ' ' + JSON.stringify(data)?.slice(0, 350));
        return data;
      };
      const state = mkdtempSync(join(scratch, 'queue-'));
      const issue = { number: 41, title: 'Fix the addition test', body: 'Review the addition regression.',
        labels: [{ name: 'ready' }], state: 'open', user: { login: 'maintainer' }, author_association: 'OWNER',
        updated_at: new Date().toISOString() };
      const previousFetch = globalThis.fetch;
      const previousConfig = process.env.AGENT_OS_GITHUB_QUEUE;
      const queueConfig = { repository: 'example/disposable-repo', workspace: realpathSync(ws),
        projectId: project.project_id, stateDir: realpathSync(state), worker: 'worker-first', reviewer: 'reviewer-qa',
        paths: profile.paths, acceptanceChecks: ['math-test'], checkAppId: 15368, requiredCheckNames: ['verify (windows-latest)'],
        allowedBaseBranches: ['main'], requiredLabels: ['ready'], excludedLabels: ['manual-only'],
        allowedAuthorAssociations: ['OWNER'], maxBudgetUsd: 0 };
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.hostname === '127.0.0.1') return previousFetch(input, init);
        assert.equal(url.origin, 'https://api.github.com');
        assert.equal(init?.method, 'GET');
        assert.equal(init?.redirect, 'error');
        if (url.pathname === '/repos/example/disposable-repo/issues/41') return Response.json(issue);
        if (url.pathname === '/repos/example/disposable-repo/issues') return Response.json([issue,
          { ...issue, number: 45, labels: [{ name: 'manual-only' }] }]);
        if (url.pathname === '/repos/example/disposable-repo/pulls') return Response.json([]);
        throw new Error('Unexpected GitHub operation.');
      };
      const previewApp = createServer((req, res) => {
        if (req.url === '/render.mjs') {
          res.writeHead(200, { 'Content-Type': 'text/javascript' });
          res.end(`import {add} from '/math.mjs'; document.querySelector('#result').textContent=String(add(2,3));`);
        } else if (req.url === '/math.mjs') {
          res.writeHead(200, { 'Content-Type': 'text/javascript' });
          res.end(previewSource);
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<body><output id="result"></output><script type="module" src="/render.mjs"></script></body>');
        }
      });
      let previewSource = '';
      try {
        process.env.AGENT_OS_GITHUB_QUEUE = JSON.stringify(queueConfig);
        const first = await call('phase50-steward', {}, 200, 'GET');
        assert.equal(first.queue.issues[1].eligible, false);
        const admission = { issueNumber: 41, revisionDigest: first.queue.issues[0].revisionDigest, confirmed: true };
        await call('phase50-steward', admission, 409);
        process.env.AGENT_OS_GITHUB_QUEUE = JSON.stringify({ ...queueConfig, mode: 'single_issue_execution' });
        await call('phase50-steward', { ...admission, revisionDigest: '0'.repeat(64) }, 409);
        const dispatch = await call('phase50-steward', admission, 201);
        const replay = await call('phase50-steward', admission);
        assert.equal(replay.outbox.operation_id, dispatch.outbox.operation_id);
        let unit = dispatch.outbox;
        assert.equal(unit.repo_sha, base);
        const prefix = 'outbox/' + unit.operation_id + '/';
        // Phase 49: interrupt a real failing assignment and authorize the replacement
        // by scope and digest. The replacement CLI receives the original brief.
        const original = unit;
        const partialPath = join(unit.worktree_path, 'src', 'math.mjs');
        const partialText = readFileSync(partialPath, 'utf8') + '\n// First worker inspected arithmetic\n';
        writeFileSync(partialPath, partialText);
        const initial = { purpose: 'continue_work', target_agent_id: profile.agent, target: {runtimeId:'local-editor'} };
        const stale = (await call(prefix + 'handoff-preview', initial)).preview;
        const paused = (await call(prefix + 'control', {
          action: 'quota_exhausted', expected_assignment_revision: unit.assignment_revision,
        })).outbox;
        assert.equal(paused.blocked_reason, 'provider_quota_exhausted');
        const approval = {confirmed: true, expected_assignment_revision: paused.assignment_revision};
        await call(prefix + 'handoff-commit', {...approval, preview_digest: stale.previewDigest}, 409);
        await call(prefix + 'handoff-preview', {...initial, target: {runtimeId: 'codex-cli', isLocalOnly:true}}, 403);
        const handoff = (await call(prefix + 'handoff-preview', initial)).preview;
        assert.equal(handoff.totalOutboundBytes, 0);
        assert.ok(handoff.structuredBrief.includes(issue.title));
        assert.equal(handoff.targetModel, profile.model);
        assert.equal(handoff.redactedExcerpts[0].relativePath, 'src/math.mjs');
        assert.match(handoff.redactedExcerpts[0].excerpt, /First worker inspected arithmetic/);
        writeFileSync(partialPath, partialText + '// intervening edit\n');
        await call(prefix + 'handoff-commit', {...approval, preview_digest: handoff.previewDigest}, 409);
        writeFileSync(partialPath, partialText);
        const edited = {...profile, model: 'different'};
        writeFileSync(join(stateDir, 'project-editors.json'), JSON.stringify({version: 1, profiles: [edited]}));
        await call(prefix + 'handoff-commit', {...approval, preview_digest: handoff.previewDigest}, 409);
        writeFileSync(join(stateDir, 'project-editors.json'), JSON.stringify({version: 1, profiles: [profile]}));
        unit = (await call(prefix + 'handoff-commit', {...approval, preview_digest: handoff.previewDigest}, 201)).outbox;
        assert.equal(unit.child_thread_id, original.child_thread_id);
        assert.equal(unit.worktree_path, original.worktree_path);
        assert.equal(unit.assignee_agent_id, profile.agent);
        assert.notEqual(unit.attempt_id, original.attempt_id);
        assert.equal(unit.worker_handoff.digest, handoff.previewDigest);
        const editor = deps.resolveWorktreeProfile(unit)!;
        const payload = JSON.parse(editor.profile.editCommand!.args.at(-1)!);
        assert.equal(payload.instruction, handoff.structuredBrief);
        assert.equal(payload.handoffDigest, handoff.previewDigest);
        assert.match(payload.excerpts[0].excerpt, /First worker inspected arithmetic/);
        assert.ok(editor);
        if (process.platform === 'win32') {
          const wrapper = join(stateDir, 'wrapper.cmd');
          writeFileSync(wrapper, '@echo off');
          const batch = { ...profile, editor: { command: wrapper, args: [] } };
          writeFileSync(join(stateDir, 'project-editors.json'), JSON.stringify({version: 1, profiles: [batch]}));
          assert.equal(deps.resolveWorktreeProfile(unit), null);
          writeFileSync(join(stateDir, 'project-editors.json'), JSON.stringify({version: 1, profiles: [profile]}));
        }
        assert.equal(deps.resolveWorktreeProfile({...unit, target_paths: ['other']}), null);
        assert.equal(deps.resolveWorktreeProfile({...unit, acceptance_checks: ['other']}), null);
        await new Promise<void>(done => previewApp.listen(0, '127.0.0.1', done));
        const origin = 'http://127.0.0.1:' + (previewApp.address() as { port: number }).port;
        const assertSum = async (dir: string) => {
          previewSource = readFileSync(join(dir, 'src/math.mjs'), 'utf8');
          return runBrowserTaskVerifier({ id: 'visual-sum', kind: 'browser-assert', required: true, description: 'Check rendered answer' }, {
            worktreeDir: dir, specs: [{ id: 'visual-sum', targetUrl: origin, allowedOrigins: [origin],
              assertions: [{ id: 'sum', kind: 'text_contains', selector: '#result', expectedText: '5' }] }],
          });
        };
        const { tree: beforeTreeSha256, run: beforeRun } = await assertSum(unit.worktree_path);
        assert.equal(beforeRun.passed, false);
        const run = {expected_assignment_revision: unit.assignment_revision, confirmed: true, profile_id: editor.profile.profileId};
        await call(prefix + 'execute-worktree', {...run, verifiers: []}, 400);
        const isolation = explainSandboxExecution({workspaceDir: unit.worktree_path, profile: 'strict'});
        const available = isolation.enforceable;
        if (process.env.GITHUB_ACTIONS === 'true' && ['linux', 'win32'].includes(process.platform)) {
          assert.ok(available, 'The Project integration check requires native confinement on CI.');
        }
        if (available) {
          // Prove that the sandboxed check really executed and found the arithmetic
          // defect before editing. An OS, loader or permission error is not a red test.
          const red = await runCliSandbox({
            workspaceDir: unit.worktree_path, command: process.execPath, args: checkArgs, profile: 'strict',
            parentPolicy: { ...buildDefaultSandboxPolicy('strict', unit.worktree_path), writablePaths: [] },
            timeoutMs: 15_000,
          });
          assert.equal(red.exitCode, 1);
          assert.match(red.stderr, /ERR_ASSERTION|AssertionError/, red.stderr.slice(0, 800));
          console.log('        Sandboxed arithmetic check reproduced the initial assertion failure with ' + red.driver);
          const result = await call(prefix + 'execute-worktree', run);
          assert.equal(result.verification.passed, true, JSON.stringify(result.verification.verdicts));
        } else {
          // Exercise the actual provider and restart path even on builders with no OS sandbox.
          // This trusted in-process edit is separate from the native CLI acceptance gate.
          console.log('        Native CLI unavailable on this host. Exercising publication with a verified fixture edit.');
          await startProjectWorktreeExecution({
            workspaceDir: ws, projectId: project.project_id, operationId: unit.operation_id, expectedRevision: unit.assignment_revision,
            store: deps.projectStore, manager: deps.threadManager, getWorkspace: () => ws, verifiers: editor.verifiers,
            profile: { ...editor.profile, editCommand: undefined, runEdit: async ({assertScopedPath}) => {
              const path = assertScopedPath('src/math.mjs');
              writeFileSync(path, readFileSync(path, 'utf8').replace('a - b', 'a + b'));
              return {summary: 'Fixture repair'};
            } },
          });
        }
        const snap = await inspectWorktreeForSelection({ worktreePath: unit.worktree_path });
        const plan = await deps.publisher.createSelectionPlan({
          threadId: unit.child_thread_id, worktreePath: unit.worktree_path, expectedHead: base,
          action: 'stage-for-pr', hunkIds: snap.files.find(f => f.path === 'src/math.mjs')!.hunks.map(h => h.hunkId),
        });
        if (plan.action !== 'stage-for-pr') throw Error('Expected staged tree');
        const selected = {plan_id: plan.planId, expected_assignment_revision: unit.assignment_revision + 1};
        const {reviewed_selection_digest, retestRequired} = await call(prefix + 'preview-selection', selected);
        assert.equal(retestRequired, available);
        const review = {...selected, reviewed_selection_digest};
        await call(prefix + 'review-selection', {...review, reviewed_selection_digest:'0'.repeat(64)}, 409);
        await call(prefix + 'retest-selection', review, 409);
        await call(prefix + 'review-selection', review, available ? 409 : 200);
        if (available) {
          await call(prefix + 'preview-draft-pr', selected, 409);
          const retested = await call(prefix + 'retest-selection', {...review, confirm_review: true});
          assert.equal(retested.verification.testedTreeSha256, reviewed_selection_digest);
          assert.equal(retested.verification.verdicts[0].exitCode, 0);
          assert.equal((await call(prefix + 'preview-selection', selected)).retestRequired, false);
          console.log('        Native Project edit and trimmed selection retest passed with ' + isolation.driver);
        }
        const selectedTree = mkdtempSync(join(scratch, 'queue-reviewed-'));
        await materializeGitTreeToDirectory(unit.worktree_path, plan.treeOid, selectedTree);
        const { tree: afterTreeSha256, run: afterRun } = await assertSum(selectedTree);
        const proof = buildBrowserAssertBeforeAfterProof({ beforeRun, afterRun, beforeTreeSha256,
          afterTreeSha256, taskId: unit.operation_id });
        assert.equal(proof.verdict.artifactSha256, reviewed_selection_digest);
        assert.ok(proof.regressionProven);
        const preview = await call(prefix + 'preview-draft-pr', {...selected, destination:'origin',
          base_branch:'main', commit_message:'fix: restore addition'});
        const receipt = signDecisionReceiptEd25519({
          version: 1, request_id: 'draft_pr_' + unit.operation_id, lobby_id: project.lobby_id,
          decision: 'approved', agent_id: unit.assignee_agent_id, terms_digest: preview.termsDigest,
          decided_by:'owner-human', decided_at:new Date().toISOString(),
        }, {signerId:'owner-human-key', privateKey:trustedKeys.privateKey});
        const publish = {...selected, decision_receipt: receipt, confirmed: true};
        await call(prefix + 'publish-draft-pr', {...publish, head_sha:base}, 409);
        await call(prefix + 'publish-draft-pr', {...publish, decision_receipt:null}, 403);
        git(ws, ['remote', 'set-url', '--push', 'origin', join(scratch, 'unapproved.git')]);
        await call(prefix + 'publish-draft-pr', publish, 409);
        assert.equal(attempts, 0);
        git(ws, ['config', '--unset', 'remote.origin.pushurl']);
        // A short-lived provider outage must retain the receipt for a deliberate retry.
        provider.supports = () => false;
        await call(prefix + 'publish-draft-pr', publish, 409);
        assert.equal(attempts, 0);
        provider.supports = () => true;
        const lost = await call(prefix + 'publish-draft-pr', { ...selected, confirmed: true }, 500);
        assert.match(lost.error, /Simulated response loss/);
        assert.equal(attempts, 1);
        const restarted = connect();
        assert.equal(await reconcileDesktopDrafts(restarted), 1);
        assert.equal(await reconcileDesktopDrafts(connect()), 0);
        const record = restarted.projectStore.getDeliveryRecord(ws, project.project_id, unit.operation_id);
        assert.ok(record && verifyDeliveryRecordIntegrity(record).valid);
        assert.ok(JSON.stringify(record).includes(pr.prUrl));
        assert.equal(readFileSync(join(ws, 'src/notes.txt'), 'utf8'), 'private change\n');
        assert.equal(git(ws, ['rev-parse','HEAD']), base);
        assert.equal(attempts, 1);
        const linked = connectOperatorQueue({ workspace: ws, projectId: project.project_id })!.engine.listAssignments();
        assert.equal(linked.length, 1);
        assert.equal(linked[0]!.prNumber, pr.prNumber);
        assert.equal(linked[0]!.deliveryRecordDigest, createHash('sha256').update(JSON.stringify(record)).digest('hex'));
        // Reconcile the status for this recovered PR under a separate short-lived grant.
        const recovered = linked[0]!;
        const keys = generateKeyPairSync('ed25519');
        const ref = 'refs/pull/42/merge';
        const workflowRef = queueConfig.repository + '/.github/workflows/observe.yml@' + ref;
        const now = Math.floor(Date.now() / 1000);
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const unsigned = encode({ alg: 'EdDSA', kid: 'test' }) + '.' + encode({
          iss: origin, sub: 'test', aud: 'fixture', repository: queueConfig.repository, ref,
          sha: base, workflow_ref: workflowRef, event_name: 'pull_request', iat: now, exp: now + 120,
        });
        const oidc = await verifyGitHubOidcToken({
          token: unsigned + '.' + sign(null, Buffer.from(unsigned), keys.privateKey).toString('base64url'),
          expectedAudience: 'fixture', expectedRepository: queueConfig.repository,
          expectedIssuer: origin, allowLoopbackIssuerForTesting: true,
          jwks: { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'test' }] },
        });
        const decision = evaluateActionWriteGrant({ oidc, requestedOperation: 'upsert_reconciled_comment', isFork: false,
          operatorWriteGrant: { granted: true, grantId: 'fixture-only', allowedOperations: ['upsert_reconciled_comment'],
            allowedRepository: queueConfig.repository, workflowRef, jobSha: base, prNumber: pr.prNumber,
            headSha: recovered.prHeadSha!, commentAuthor: 'queue[bot]', expiresAtIso: new Date((now + 90) * 1000).toISOString() } });
        const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
        const status = () => executeReconciledCommentUpsert({
          apiBaseUrl: origin, repository: queueConfig.repository, subjectKind: 'pr', number: pr.prNumber,
          headSha: recovered.prHeadSha, readinessStatus: 'draft', summaryLines: [record.delivery_record_id, proof.proofDigest],
          writeToken: 'mock-write-token', isFork: false, writeGrantDecision: decision,
          fetchImpl: async (input, init) => {
            const path = new URL(String(input)).pathname;
            const repo = { full_name: queueConfig.repository };
            if (path.endsWith('/pulls/42')) return Response.json({
              number: pr.prNumber, state: 'open', head: { repo, sha: recovered.prHeadSha }, base: { repo },
            });
            assert.ok(path.endsWith('/issues/42/comments'));
            if (init?.method === 'GET') return Response.json(comments);
            assert.equal(init?.method, 'POST');
            const item = { id: 11, user: { login: 'queue[bot]' }, body: JSON.parse(String(init.body)).body };
            comments.push(item);
            return Response.json(item, { status: 201 });
          },
        });
        assert.equal((await status()).plan?.action, 'create');
        assert.equal((await status()).plan?.action, 'noop');
        assert.equal(comments.length, 1);
        console.log('        Phase 50 observation, admission, failing and passing browser + unit checks and one reconciled draft passed');
        const altered = JSON.parse(readFileSync(serverFile, 'utf8'));
        altered.deliveryRecords[record.delivery_record_id].changes.pr_number = 43;
        writeFileSync(serverFile, JSON.stringify(altered));
        assert.equal(connect().projectStore.getDeliveryRecord(ws, project.project_id, unit.operation_id), null);
      } finally {
        globalThis.fetch = previousFetch;
        if (previousConfig === undefined) delete process.env.AGENT_OS_GITHUB_QUEUE;
        else process.env.AGENT_OS_GITHUB_QUEUE = previousConfig;
        previewApp.close();
      }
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
