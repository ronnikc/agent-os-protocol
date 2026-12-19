#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.1.0 (PR 2 of 3) Verification — Exact-Tree Hunk Selection,
 * Receipt-Bound PR Publication, Drift Invalidation, Crash-Restart Recovery,
 * Live Panel HTTP Routes, and Website Frontpage Width Standard.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  WorkbenchPublicationCoordinator,
  WorkbenchPublishError,
  inspectWorktreeForSelection,
  type WorkbenchPrProvider,
  type WorkbenchPrRecord,
} from '../../packages/relay/src/workbench-publisher.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failures.push(name);
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function initFixtureRepo(baseDir: string): { repoDir: string; remoteDir: string; baseHead: string } {
  const remoteDir = join(baseDir, 'remote.git');
  const repoDir = join(baseDir, 'repo');
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  git(remoteDir, ['init', '--bare', '-b', 'main']);
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@agent-os.local']);
  git(repoDir, ['config', 'user.name', 'Agent OS Test']);
  git(repoDir, ['remote', 'add', 'origin', remoteDir]);

  // Create a file with enough spacing between top and bottom lines so Git produces 2 distinct hunks.
  const lines = Array.from({ length: 24 }, (_, idx) => `line ${idx + 1}`);
  writeFileSync(join(repoDir, 'app.txt'), `${lines.join('\n')}\n`, 'utf8');
  writeFileSync(join(repoDir, 'unrelated.txt'), 'original unrelated\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: initial fixture']);
  git(repoDir, ['push', '-u', 'origin', 'main']);

  return { repoDir, remoteDir, baseHead: git(repoDir, ['rev-parse', 'HEAD']) };
}

function signApproval(params: {
  privateKeyPem: string;
  publicKeyPem: string;
  planId: string;
  threadId: string;
  termsDigest: string;
}) {
  const payload = buildDecisionReceiptPayload({
    request_id: params.planId,
    lobby_id: 'local',
    decision: 'approved',
    agent_id: params.threadId,
    terms_digest: params.termsDigest,
    decided_by: 'did:ccd:testnet:reviewer',
    decided_at: new Date().toISOString(),
  });
  return signDecisionReceiptEd25519(payload, {
    privateKey: params.privateKeyPem,
    publicKey: params.publicKeyPem,
    signerId: 'did:ccd:testnet:reviewer',
  });
}

async function waitForPanelUrl(child: ChildProcess, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let buffer = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for panel server. Output:\n${buffer}`)), timeoutMs);
    const scan = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const match = buffer.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${match[1]}`);
      }
    };
    child.stdout?.on('data', scan);
    child.stderr?.on('data', scan);
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Panel server exited early with code ${code}. Output:\n${buffer}`));
    });
  });
}

async function main() {
  console.log('verify-phase37-workbench-publish — Sprint 37.1.0 PR 2 of 3 verification\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p37-pr2-'));
  let panelProc: ChildProcess | null = null;

  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  try {
    await check('Two hunks + unrelated staged edit + untracked file: stages ONLY selected hunk without mutating index or worktree', async () => {
      const { repoDir, baseHead } = initFixtureRepo(join(scratch, 'case1'));
      const stateDir = join(scratch, 'state1');
      const coordinator = new WorkbenchPublicationCoordinator(stateDir);

      // Modify top (hunk 1) and bottom (hunk 2) of app.txt
      const lines = readFileSync(join(repoDir, 'app.txt'), 'utf8').trimEnd().split('\n');
      lines[1] = 'line 2 UPDATED HUNK ONE';
      lines[22] = 'line 23 UPDATED HUNK TWO';
      writeFileSync(join(repoDir, 'app.txt'), `${lines.join('\n')}\n`, 'utf8');

      // Add an unrelated staged change and an untracked file
      writeFileSync(join(repoDir, 'unrelated.txt'), 'staged unrelated change\n', 'utf8');
      git(repoDir, ['add', 'unrelated.txt']);
      writeFileSync(join(repoDir, 'notes.tmp'), 'secret-free untracked note\n', 'utf8');

      const review = await inspectWorktreeForSelection({ worktreePath: repoDir, baseRef: 'main' });
      assert.equal(review.headSha, baseHead);
      const appFile = review.files.find((f) => f.path === 'app.txt');
      assert.ok(appFile, 'expected app.txt in review');
      assert.equal(appFile.hunks.length, 2, `expected 2 distinct hunks in app.txt, got ${appFile.hunks.length}`);
      assert.ok(review.untrackedFiles.some((u) => u.path === 'notes.tmp'));

      // Stage ONLY hunk 1
      const plan = await coordinator.createSelectionPlan({
        threadId: 'thr_case1',
        worktreePath: repoDir,
        expectedHead: review.headSha,
        hunkIds: [appFile.hunks[0].hunkId],
        action: 'stage-for-pr',
      });
      assert.equal(plan.action, 'stage-for-pr');
      if (plan.action !== 'stage-for-pr') return;

      // Verify exact contents of computed treeOid: hunk 1 ONLY!
      const treeApp = git(repoDir, ['show', `${plan.treeOid}:app.txt`]);
      assert.ok(treeApp.includes('line 2 UPDATED HUNK ONE'), 'tree must include selected hunk 1');
      assert.equal(treeApp.includes('line 23 UPDATED HUNK TWO'), false, 'tree must NOT include unselected hunk 2');
      const treeUnrelated = git(repoDir, ['show', `${plan.treeOid}:unrelated.txt`]);
      assert.equal(treeUnrelated, 'original unrelated', 'tree must NOT include unrelated staged edit');
      assert.equal(git(repoDir, ['ls-tree', '--name-only', plan.treeOid]).includes('notes.tmp'), false, 'tree must NOT include untracked file');

      // Confirm real working tree and .git/index were NOT mutated
      assert.equal(git(repoDir, ['diff', '--cached', '--name-only']), 'unrelated.txt');
      assert.ok(readFileSync(join(repoDir, 'app.txt'), 'utf8').includes('line 23 UPDATED HUNK TWO'));
      assert.equal(readFileSync(join(repoDir, 'notes.tmp'), 'utf8'), 'secret-free untracked note\n');
    });

    await check('Changed selection after preview invalidates publication with 409 SELECTION_DRIFT_DETECTED', async () => {
      const { repoDir } = initFixtureRepo(join(scratch, 'case2'));
      const coordinator = new WorkbenchPublicationCoordinator(join(scratch, 'state2'));

      const lines = readFileSync(join(repoDir, 'app.txt'), 'utf8').trimEnd().split('\n');
      lines[1] = 'line 2 initial edit';
      writeFileSync(join(repoDir, 'app.txt'), `${lines.join('\n')}\n`, 'utf8');

      const review = await inspectWorktreeForSelection({ worktreePath: repoDir, baseRef: 'main' });
      const hunkId = review.files[0].hunks[0].hunkId;
      const plan = await coordinator.createSelectionPlan({
        threadId: 'thr_drift',
        worktreePath: repoDir,
        expectedHead: review.headSha,
        hunkIds: [hunkId],
        action: 'stage-for-pr',
      });
      if (plan.action !== 'stage-for-pr') throw new Error('expected stage-for-pr plan');

      const preview = await coordinator.previewPrPublication({
        threadId: 'thr_drift',
        planId: plan.planId,
        destination: 'origin',
        baseBranch: 'main',
        commitMessage: 'feat: test drift',
      });
      const receipt = signApproval({
        privateKeyPem: privateKey,
        publicKeyPem: publicKey,
        planId: plan.planId,
        threadId: 'thr_drift',
        termsDigest: preview.termsDigest,
      });

      // Mutate file after approval
      lines[1] = 'line 2 TAMPERED AFTER APPROVAL';
      writeFileSync(join(repoDir, 'app.txt'), `${lines.join('\n')}\n`, 'utf8');

      await assert.rejects(
        () =>
          coordinator.publishSelectedTreeAsPr({
            operationId: 'op_drift_1',
            threadId: 'thr_drift',
            planId: plan.planId,
            treeOid: plan.treeOid,
            baseBranch: 'main',
            commitMessage: 'feat: test drift',
            destination: 'origin',
            decisionReceipt: receipt,
          }),
        (err: unknown) => err instanceof WorkbenchPublishError && err.status === 409 && err.code === 'SELECTION_DRIFT_DETECTED',
      );
    });

    await check('Missing/tampered receipt fails closed (403); valid Ed25519 receipt publishes; changed terms on reused operationId yields 409', async () => {
      const { repoDir, remoteDir } = initFixtureRepo(join(scratch, 'case3'));
      const coordinator = new WorkbenchPublicationCoordinator(join(scratch, 'state3'));

      const lines = readFileSync(join(repoDir, 'app.txt'), 'utf8').trimEnd().split('\n');
      lines[1] = 'line 2 approved change';
      writeFileSync(join(repoDir, 'app.txt'), `${lines.join('\n')}\n`, 'utf8');

      const review = await inspectWorktreeForSelection({ worktreePath: repoDir, baseRef: 'main' });
      const plan = await coordinator.createSelectionPlan({
        threadId: 'thr_ok',
        worktreePath: repoDir,
        expectedHead: review.headSha,
        hunkIds: [review.files[0].hunks[0].hunkId],
        action: 'stage-for-pr',
      });
      if (plan.action !== 'stage-for-pr') throw new Error('expected stage-for-pr plan');

      const preview = await coordinator.previewPrPublication({
        threadId: 'thr_ok',
        planId: plan.planId,
        destination: 'origin',
        baseBranch: 'main',
        commitMessage: 'feat: approved hunk',
      });

      // Missing receipt -> 403
      await assert.rejects(
        () =>
          coordinator.publishSelectedTreeAsPr({
            operationId: 'op_no_receipt',
            threadId: 'thr_ok',
            planId: plan.planId,
            treeOid: plan.treeOid,
            baseBranch: 'main',
            commitMessage: 'feat: approved hunk',
            destination: 'origin',
            decisionReceipt: undefined,
          }),
        (err: unknown) => err instanceof WorkbenchPublishError && err.status === 403,
      );

      // Tampered receipt -> 403
      const goodReceipt = signApproval({
        privateKeyPem: privateKey,
        publicKeyPem: publicKey,
        planId: plan.planId,
        threadId: 'thr_ok',
        termsDigest: preview.termsDigest,
      });
      const badReceipt = { ...goodReceipt, signature: 'deadbeef' };
      await assert.rejects(
        () =>
          coordinator.publishSelectedTreeAsPr({
            operationId: 'op_bad_receipt',
            threadId: 'thr_ok',
            planId: plan.planId,
            treeOid: plan.treeOid,
            baseBranch: 'main',
            commitMessage: 'feat: approved hunk',
            destination: 'origin',
            decisionReceipt: badReceipt,
          }),
        (err: unknown) => err instanceof WorkbenchPublishError && err.status === 403,
      );

      // Valid receipt -> commits, pushes to bare remote, creates exactly 1 PR
      let createdCount = 0;
      const prs: WorkbenchPrRecord[] = [];
      const prProvider: WorkbenchPrProvider = {
        async findExistingPr() {
          return prs[0] ?? null;
        },
        async createPr() {
          createdCount += 1;
          const rec = { prUrl: 'https://github.com/example/repo/pull/1', prNumber: 1 };
          prs.push(rec);
          return rec;
        },
      };

      const op = await coordinator.publishSelectedTreeAsPr({
        operationId: 'op_happy_1',
        threadId: 'thr_ok',
        planId: plan.planId,
        treeOid: plan.treeOid,
        baseBranch: 'main',
        commitMessage: 'feat: approved hunk',
        destination: 'origin',
        decisionReceipt: goodReceipt,
        prProvider,
      });
      assert.equal(op.stage, 'completed');
      assert.equal(createdCount, 1);
      assert.equal(op.prNumber, 1);
      assert.ok(op.commitSha);
      const remoteCommit = git(remoteDir, ['rev-parse', `refs/heads/${op.publishBranch}`]);
      assert.equal(remoteCommit, op.commitSha);

      // Reuse same operationId with different commitMessage -> 409 OPERATION_ID_CONFLICT
      const alteredPreview = await coordinator.previewPrPublication({
        threadId: 'thr_ok',
        planId: plan.planId,
        destination: 'origin',
        baseBranch: 'main',
        commitMessage: 'feat: different message',
      });
      const alteredReceipt = signApproval({
        privateKeyPem: privateKey,
        publicKeyPem: publicKey,
        planId: plan.planId,
        threadId: 'thr_ok',
        termsDigest: alteredPreview.termsDigest,
      });
      await assert.rejects(
        () =>
          coordinator.publishSelectedTreeAsPr({
            operationId: 'op_happy_1',
            threadId: 'thr_ok',
            planId: plan.planId,
            treeOid: plan.treeOid,
            baseBranch: 'main',
            commitMessage: 'feat: different message',
            destination: 'origin',
            decisionReceipt: alteredReceipt,
            prProvider,
          }),
        (err: unknown) => err instanceof WorkbenchPublishError && err.status === 409 && err.code === 'OPERATION_ID_CONFLICT',
      );
    });

    await check('Crash/restart after push & timeout after PR creation recover exactly 1 commit and 1 PR', async () => {
      const { repoDir } = initFixtureRepo(join(scratch, 'case4'));
      const stateDir = join(scratch, 'state4');
      const coordinator1 = new WorkbenchPublicationCoordinator(stateDir);

      const lines = readFileSync(join(repoDir, 'app.txt'), 'utf8').trimEnd().split('\n');
      lines[1] = 'line 2 crash recovery test';
      writeFileSync(join(repoDir, 'app.txt'), `${lines.join('\n')}\n`, 'utf8');

      const review = await inspectWorktreeForSelection({ worktreePath: repoDir, baseRef: 'main' });
      const plan = await coordinator1.createSelectionPlan({
        threadId: 'thr_rec',
        worktreePath: repoDir,
        expectedHead: review.headSha,
        hunkIds: [review.files[0].hunks[0].hunkId],
        action: 'stage-for-pr',
      });
      if (plan.action !== 'stage-for-pr') throw new Error('expected stage-for-pr plan');

      const preview = await coordinator1.previewPrPublication({
        threadId: 'thr_rec',
        planId: plan.planId,
        destination: 'origin',
        baseBranch: 'main',
        commitMessage: 'feat: recoverable pr',
      });
      const receipt = signApproval({
        privateKeyPem: privateKey,
        publicKeyPem: publicKey,
        planId: plan.planId,
        threadId: 'thr_rec',
        termsDigest: preview.termsDigest,
      });

      // Simulate remote PR created just before HTTP response timed out!
      let remotePrs: WorkbenchPrRecord[] = [];
      let createCalls = 0;
      const flakyProvider: WorkbenchPrProvider = {
        async findExistingPr() {
          return remotePrs[0] ?? null;
        },
        async createPr() {
          createCalls += 1;
          remotePrs.push({ prUrl: 'https://github.com/example/repo/pull/42', prNumber: 42 });
          throw new Error('SIMULATED_TIMEOUT_AFTER_PR_CREATED');
        },
      };

      await assert.rejects(() =>
        coordinator1.publishSelectedTreeAsPr({
          operationId: 'op_rec_42',
          threadId: 'thr_rec',
          planId: plan.planId,
          treeOid: plan.treeOid,
          baseBranch: 'main',
          commitMessage: 'feat: recoverable pr',
          destination: 'origin',
          decisionReceipt: receipt,
          prProvider: flakyProvider,
        }),
      );

      // Restart coordinator from disk and resume same operationId
      const coordinator2 = new WorkbenchPublicationCoordinator(stateDir);
      const recovered = await coordinator2.publishSelectedTreeAsPr({
        operationId: 'op_rec_42',
        threadId: 'thr_rec',
        planId: plan.planId,
        treeOid: plan.treeOid,
        baseBranch: 'main',
        commitMessage: 'feat: recoverable pr',
        destination: 'origin',
        decisionReceipt: receipt,
        prProvider: flakyProvider,
      });
      assert.equal(recovered.stage, 'completed');
      assert.equal(recovered.prNumber, 42);
      assert.equal(recovered.reconciliationStatus, 'reconciled_existing_pr');
      assert.equal(createCalls, 1, 'must NOT create a duplicate PR after restart reconciliation');
    });

    await check('Live Panel HTTP routes serve threads, review, selection, preview, PR publication, and operation status', async () => {
      const { repoDir } = initFixtureRepo(join(scratch, 'http-repo'));
      const lines = readFileSync(join(repoDir, 'app.txt'), 'utf8').trimEnd().split('\n');
      lines[1] = 'line 2 live http hunk';
      writeFileSync(join(repoDir, 'app.txt'), `${lines.join('\n')}\n`, 'utf8');

      const userDataDir = join(scratch, 'http-user-data');
      mkdirSync(userDataDir, { recursive: true });
      panelProc = spawn(
        process.execPath,
        [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            AGENT_OS_USER_DATA_DIR: userDataDir,
            AGENT_OS_ACTIVE_WORKSPACE_DIR: repoDir,
            AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      const baseUrl = await waitForPanelUrl(panelProc);

      // Capabilities expose exactTreePublishAllowed & worktreeReviewAllowed
      const caps = (await (await fetch(`${baseUrl}/api/workbench/capabilities`)).json()) as Record<string, unknown>;
      assert.equal(caps.worktreeReviewAllowed, true);
      assert.equal(caps.exactTreePublishAllowed, true);

      // Create thread
      const thrRes = await fetch(`${baseUrl}/api/workbench/threads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'HTTP review test',
          projectDir: repoDir,
          provider: 'claude-cli',
          model: 'claude-sonnet-4',
          permissionMode: 'supervised',
        }),
      });
      assert.equal(thrRes.status, 201);
      const thrBody = (await thrRes.json()) as { thread: { threadId: string } };
      const threadId = thrBody.thread.threadId;

      // R-23 paginated threads list
      const listBody = (await (await fetch(`${baseUrl}/api/workbench/threads`)).json()) as { data: unknown[]; total: number };
      assert.ok(Array.isArray(listBody.data) && listBody.total >= 1);

      // Review & select
      const rev = (await (await fetch(`${baseUrl}/api/workbench/threads/${threadId}/review`)).json()) as {
        headSha: string;
        files: Array<{ hunks: Array<{ hunkId: string }> }>;
      };
      const selRes = await fetch(`${baseUrl}/api/workbench/threads/${threadId}/selection`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedHead: rev.headSha,
          hunkIds: [rev.files[0].hunks[0].hunkId],
          action: 'stage-for-pr',
        }),
      });
      assert.equal(selRes.status, 200);
      const plan = (await selRes.json()) as { planId: string; treeOid: string };

      // Preview
      const prevRes = await fetch(`${baseUrl}/api/workbench/threads/${threadId}/pr-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          planId: plan.planId,
          destination: 'origin',
          baseBranch: 'main',
          commitMessage: 'feat: live http receipt pr',
        }),
      });
      assert.equal(prevRes.status, 200);
      const prev = (await prevRes.json()) as { termsDigest: string };

      // Publish with signed receipt
      const receipt = signApproval({
        privateKeyPem: privateKey,
        publicKeyPem: publicKey,
        planId: plan.planId,
        threadId,
        termsDigest: prev.termsDigest,
      });
      const pubRes = await fetch(`${baseUrl}/api/workbench/threads/${threadId}/pr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationId: 'op_http_1',
          planId: plan.planId,
          treeOid: plan.treeOid,
          destination: 'origin',
          baseBranch: 'main',
          commitMessage: 'feat: live http receipt pr',
          decisionReceipt: receipt,
        }),
      });
      assert.equal(pubRes.status, 200);

      // Query persisted operation status
      const opRes = await fetch(`${baseUrl}/api/workbench/threads/${threadId}/operations/op_http_1`);
      assert.equal(opRes.status, 200);
      const opBody = (await opRes.json()) as { operation: { stage: string; treeOid: string } };
      assert.equal(opBody.operation.stage, 'completed');
      assert.equal(opBody.operation.treeOid, plan.treeOid);
    });

    await check('Website frontpage release teaser and quickstart box follow the 1120px width standard', () => {
      const html = readFileSync(join(REPO_ROOT, 'apps', 'website', 'index.html'), 'utf8');
      const css = readFileSync(join(REPO_ROOT, 'apps', 'website', 'styles.css'), 'utf8');
      assert.ok(html.includes('class="hero-release-pill"'), 'index.html must use .hero-release-pill');
      assert.ok(css.includes('.hero .hero-release-pill'), 'styles.css missing .hero .hero-release-pill');
      const quickstartRule = css.match(/\.quickstart-box\s*\{[^}]*\}/)?.[0] ?? '';
      assert.ok(quickstartRule.includes('max-width: 1120px'), `Expected .quickstart-box max-width: 1120px, got: ${quickstartRule}`);
      assert.equal(quickstartRule.includes('600px'), false, '.quickstart-box must not stay capped at 600px');
      assert.ok(css.includes('.hero .quickstart-box p'), 'styles.css must relax .hero p max-width inside .quickstart-box');
    });
  } finally {
    const procToKill = panelProc as ChildProcess | null;
    if (procToKill && procToKill.exitCode === null && !procToKill.killed) {
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(resolveExit, 3_000);
        procToKill.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
        procToKill.kill();
      });
    }
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Windows handle release delay
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-phase37-workbench-publish: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
