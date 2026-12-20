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
import { request as httpRequest } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  parseTrustedSignerKeys,
  redactGitText,
  type WorkbenchPrProvider,
  type WorkbenchPrRecord,
} from '../../packages/relay/src/workbench-publisher.js';
import { parseGitHubRemote, createGitHubPrProvider } from '../../packages/relay/src/workbench-github-pr-provider.js';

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

/** GET with arbitrary headers (fetch forbids overriding Host). */
function rawGet(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolveStatus, rejectStatus) => {
    const req = httpRequest(url, { method: 'GET', headers }, (res) => {
      res.resume();
      resolveStatus(res.statusCode ?? 0);
    });
    req.on('error', rejectStatus);
    req.end();
  });
}

function editLine(repoDir: string, idx: number, text: string, file = 'app.txt'): void {
  const lines = readFileSync(join(repoDir, file), 'utf8').trimEnd().split('\n');
  lines[idx] = text;
  writeFileSync(join(repoDir, file), `${lines.join('\n')}\n`, 'utf8');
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

  // The approver key is the only trusted signer; receipts signed by any other key are refused.
  const makeCoordinator = (stateDir: string, opts: { trusted?: string[]; prProvider?: WorkbenchPrProvider } = {}) =>
    new WorkbenchPublicationCoordinator(stateDir, {
      getTrustedSignerKeys: () => opts.trusted ?? [publicKey],
      prProvider: opts.prProvider,
    });

  try {
    await check('Two hunks + unrelated staged edit + untracked file: stages ONLY selected hunk without mutating index or worktree', async () => {
      const { repoDir, baseHead } = initFixtureRepo(join(scratch, 'case1'));
      const stateDir = join(scratch, 'state1');
      const coordinator = makeCoordinator(stateDir);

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
      const coordinator = makeCoordinator(join(scratch, 'state2'));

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
      const coordinator = makeCoordinator(join(scratch, 'state3'));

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
        supports: () => true,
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
      const coordinator1 = makeCoordinator(stateDir);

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
        supports: () => true,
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
      const coordinator2 = makeCoordinator(stateDir);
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

    // Shared helper: stage hunk 0 of app.txt and preview it against `origin`.
    const stageAndPreview = async (
      coordinator: WorkbenchPublicationCoordinator,
      repoDir: string,
      threadId: string,
      commitMessage: string,
      destination = 'origin',
    ) => {
      const review = await inspectWorktreeForSelection({ worktreePath: repoDir, baseRef: 'main' });
      const file = review.files.find((f) => f.path === 'app.txt') ?? review.files[0];
      const plan = await coordinator.createSelectionPlan({
        threadId,
        worktreePath: repoDir,
        expectedHead: review.headSha,
        hunkIds: [file.hunks[0].hunkId],
        action: 'stage-for-pr',
      });
      if (plan.action !== 'stage-for-pr') throw new Error('expected stage-for-pr plan');
      const preview = await coordinator.previewPrPublication({ threadId, planId: plan.planId, destination, baseBranch: 'main', commitMessage });
      const receipt = signApproval({ privateKeyPem: privateKey, publicKeyPem: publicKey, planId: plan.planId, threadId, termsDigest: preview.termsDigest });
      return { review, plan, preview, receipt };
    };

    await check('Receipt signed by an untrusted key is refused; no trusted signer configured fails closed', async () => {
      const { repoDir, remoteDir } = initFixtureRepo(join(scratch, 'trust'));
      editLine(repoDir, 1, 'line 2 trust check');
      const coordinator = makeCoordinator(join(scratch, 'state-trust'));
      const { plan, preview } = await stageAndPreview(coordinator, repoDir, 'thr_trust', 'feat: trust');
      assert.equal(preview.trustedSignerConfigured, true);

      // Attacker generates their own key and signs the exact terms.
      const attacker = generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const forged = signApproval({
        privateKeyPem: attacker.privateKey,
        publicKeyPem: attacker.publicKey,
        planId: plan.planId,
        threadId: 'thr_trust',
        termsDigest: preview.termsDigest,
      });
      const publish = (c: WorkbenchPublicationCoordinator, receipt: unknown, operationId: string) =>
        c.publishSelectedTreeAsPr({
          operationId,
          threadId: 'thr_trust',
          planId: plan.planId,
          treeOid: plan.treeOid,
          baseBranch: 'main',
          commitMessage: 'feat: trust',
          destination: 'origin',
          decisionReceipt: receipt as never,
        });
      await assert.rejects(
        () => publish(coordinator, forged, 'op_forged'),
        (err: unknown) => err instanceof WorkbenchPublishError && err.status === 403 && /UNTRUSTED_RECEIPT_SIGNER/.test(err.message),
      );

      // Same state, but nobody is trusted: even the genuine approver's receipt is refused.
      const untrusting = makeCoordinator(join(scratch, 'state-trust'), { trusted: [] });
      const genuine = signApproval({ privateKeyPem: privateKey, publicKeyPem: publicKey, planId: plan.planId, threadId: 'thr_trust', termsDigest: preview.termsDigest });
      await assert.rejects(
        () => publish(untrusting, genuine, 'op_untrusting'),
        (err: unknown) => err instanceof WorkbenchPublishError && err.code === 'NO_TRUSTED_SIGNERS_CONFIGURED',
      );
      // Nothing was pushed by either attempt.
      assert.equal(git(remoteDir, ['for-each-ref', '--format=%(refname)', 'refs/heads/agent-os']), '');

      // Key parsing accepts PEM blocks, JSON arrays and hex.
      assert.equal(parseTrustedSignerKeys(`${publicKey}\n${attacker.publicKey}`).length, 2);
      assert.equal(parseTrustedSignerKeys(JSON.stringify([publicKey])).length, 1);
      assert.equal(parseTrustedSignerKeys('').length, 0);
    });

    await check('Destination must be a configured remote: dash options, URLs and paths are refused and nothing runs', async () => {
      const { repoDir, remoteDir } = initFixtureRepo(join(scratch, 'dest'));
      editLine(repoDir, 1, 'line 2 destination check');
      const coordinator = makeCoordinator(join(scratch, 'state-dest'));
      const marker = join(scratch, 'PWNED');
      const { plan, receipt } = await stageAndPreview(coordinator, repoDir, 'thr_dest', 'feat: dest');
      for (const destination of [`--upload-pack=touch ${marker};`, '-oProxyCommand=touch /tmp/x', remoteDir, 'https://example.invalid/repo.git', 'nonexistent']) {
        await assert.rejects(
          () => coordinator.previewPrPublication({ threadId: 'thr_dest', planId: plan.planId, destination, baseBranch: 'main', commitMessage: 'feat: dest' }),
          (err: unknown) => err instanceof WorkbenchPublishError && err.code === 'INVALID_DESTINATION',
          `preview must refuse destination ${destination}`,
        );
        await assert.rejects(
          () => coordinator.publishSelectedTreeAsPr({
            operationId: `op_dest_${Math.random().toString(36).slice(2, 8)}`,
            threadId: 'thr_dest',
            planId: plan.planId,
            treeOid: plan.treeOid,
            baseBranch: 'main',
            commitMessage: 'feat: dest',
            destination,
            decisionReceipt: receipt,
          }),
          (err: unknown) => err instanceof WorkbenchPublishError && err.code === 'INVALID_DESTINATION',
        );
      }
      assert.equal(existsSync(marker), false, '--upload-pack payload must never execute');
      await assert.rejects(
        () => coordinator.previewPrPublication({ threadId: 'thr_dest', planId: plan.planId, destination: 'origin', baseBranch: '--output=/tmp/x', commitMessage: 'feat: dest' }),
        (err: unknown) => err instanceof WorkbenchPublishError && err.code === 'INVALID_BASE_BRANCH',
      );
      assert.equal(redactGitText('fatal: https://user:ghp_abcdefghijklmnop1234@github.com/o/r.git'), 'fatal: https://***@github.com/o/r.git');
    });

    await check('Untracked selection: symlinks, ignored files and escaping paths refused; executable bit preserved', async () => {
      const { repoDir } = initFixtureRepo(join(scratch, 'untracked'));
      const coordinator = makeCoordinator(join(scratch, 'state-untracked'));
      writeFileSync(join(scratch, 'outside-secret.txt'), 'TOP SECRET\n', 'utf8');
      writeFileSync(join(repoDir, '.gitignore'), '.env\n', 'utf8');
      git(repoDir, ['add', '.gitignore']);
      git(repoDir, ['commit', '-m', 'chore: ignore env']);
      writeFileSync(join(repoDir, '.env'), 'API_TOKEN=abc\n', 'utf8');
      let symlinkCreated = false;
      try {
        symlinkSync(join(scratch, 'outside-secret.txt'), join(repoDir, 'link.txt'));
        symlinkCreated = true;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
          console.log('    [note] symlink check skipped on Windows without symlink privilege');
        } else {
          throw err;
        }
      }
      writeFileSync(join(repoDir, 'run.sh'), '#!/bin/sh\necho hi\n', 'utf8');
      chmodSync(join(repoDir, 'run.sh'), 0o755);
      const head = git(repoDir, ['rev-parse', 'HEAD']);

      const review = await inspectWorktreeForSelection({ worktreePath: repoDir });
      if (symlinkCreated) {
        assert.equal(review.untrackedFiles.some((u) => u.path === 'link.txt'), false, 'symlink must not be previewed');
      }
      assert.equal(review.untrackedFiles.some((u) => u.path === '.env'), false, 'ignored file must not be listed');

      const select = (untrackedPaths: string[]) =>
        coordinator.createSelectionPlan({ threadId: 'thr_u', worktreePath: repoDir, expectedHead: head, hunkIds: [], untrackedPaths, action: 'stage-for-pr' });
      const badPaths = symlinkCreated
        ? ['link.txt', '.env', '../outside-secret.txt']
        : ['.env', '../outside-secret.txt'];
      for (const bad of badPaths) {
        await assert.rejects(
          () => select([bad]),
          (err: unknown) => err instanceof WorkbenchPublishError && ['UNTRACKED_PATH_NOT_ELIGIBLE', 'PATH_TRAVERSAL_BLOCKED'].includes(err.code),
          `must refuse ${bad}`,
        );
      }
      const plan = await select(['run.sh']);
      if (plan.action !== 'stage-for-pr') throw new Error('expected plan');
      const mode = git(repoDir, ['ls-tree', plan.treeOid, 'run.sh']).split(/\s+/)[0];
      assert.equal(mode, process.platform === 'win32' ? '100644' : '100755');
    });

    await check('CRLF files and diff.noprefix config still produce an exact, publishable tree', async () => {
      const { repoDir } = initFixtureRepo(join(scratch, 'crlf'));
      const crlfLines = Array.from({ length: 24 }, (_, i) => `row ${i + 1}`);
      writeFileSync(join(repoDir, 'win.txt'), `${crlfLines.join('\r\n')}\r\n`, 'utf8');
      git(repoDir, ['-c', 'core.autocrlf=false', 'add', 'win.txt']);
      git(repoDir, ['commit', '-m', 'chore: crlf file']);
      git(repoDir, ['config', 'core.autocrlf', 'false']);
      git(repoDir, ['config', 'diff.noprefix', 'true']);
      crlfLines[1] = 'row 2 CHANGED';
      crlfLines[22] = 'row 23 CHANGED';
      writeFileSync(join(repoDir, 'win.txt'), `${crlfLines.join('\r\n')}\r\n`, 'utf8');

      const coordinator = makeCoordinator(join(scratch, 'state-crlf'));
      const review = await inspectWorktreeForSelection({ worktreePath: repoDir });
      const file = review.files.find((f) => f.path === 'win.txt');
      assert.ok(file, 'win.txt must be parsed despite diff.noprefix');
      assert.equal(file.hunks.length, 2);
      assert.equal(file.hunks[0].displayPatch.includes('\r'), false, 'display patch strips CR');
      const plan = await coordinator.createSelectionPlan({
        threadId: 'thr_crlf', worktreePath: repoDir, expectedHead: review.headSha, hunkIds: [file.hunks[0].hunkId], action: 'stage-for-pr',
      });
      if (plan.action !== 'stage-for-pr') throw new Error('expected plan');
      const blob = execFileSync('git', ['cat-file', '-p', `${plan.treeOid}:win.txt`], { cwd: repoDir });
      const text = blob.toString('utf8');
      assert.ok(text.includes('row 2 CHANGED\r\n'), 'selected hunk applied with CRLF intact');
      assert.equal(text.includes('row 23 CHANGED'), false, 'unselected hunk excluded');
    });

    await check('Concurrent retries of one operation create one commit and one PR; two operations on a plan use separate branches', async () => {
      const { repoDir, remoteDir } = initFixtureRepo(join(scratch, 'concurrent'));
      editLine(repoDir, 1, 'line 2 concurrency');
      const coordinator = makeCoordinator(join(scratch, 'state-concurrent'));
      const { plan, preview, receipt } = await stageAndPreview(coordinator, repoDir, 'thr_cc', 'feat: concurrent');
      let creates = 0;
      const prs: WorkbenchPrRecord[] = [];
      const provider: WorkbenchPrProvider = {
        supports: () => true,
        async findExistingPr() {
          await new Promise((r) => setTimeout(r, 30));
          return prs[0] ?? null;
        },
        async createPr() {
          creates += 1;
          await new Promise((r) => setTimeout(r, 30));
          const rec = { prUrl: 'https://github.com/example/repo/pull/7', prNumber: 7 };
          prs.push(rec);
          return rec;
        },
      };
      const run = () => coordinator.publishSelectedTreeAsPr({
        operationId: 'op_cc', threadId: 'thr_cc', planId: plan.planId, treeOid: plan.treeOid,
        baseBranch: 'main', commitMessage: 'feat: concurrent', destination: 'origin', decisionReceipt: receipt, prProvider: provider,
      });
      const [a, b, c] = await Promise.all([run(), run(), run()]);
      assert.equal(creates, 1, 'exactly one PR');
      assert.equal(a.commitSha, b.commitSha);
      assert.equal(b.commitSha, c.commitSha);
      void preview;

      // Second approved operation on the same plan with another message: its own branch.
      const preview2 = await coordinator.previewPrPublication({ threadId: 'thr_cc', planId: plan.planId, destination: 'origin', baseBranch: 'main', commitMessage: 'feat: second message' });
      const receipt2 = signApproval({ privateKeyPem: privateKey, publicKeyPem: publicKey, planId: plan.planId, threadId: 'thr_cc', termsDigest: preview2.termsDigest });
      prs.length = 0;
      const second = await coordinator.publishSelectedTreeAsPr({
        operationId: 'op_cc_2', threadId: 'thr_cc', planId: plan.planId, treeOid: plan.treeOid,
        baseBranch: 'main', commitMessage: 'feat: second message', destination: 'origin', decisionReceipt: receipt2, prProvider: provider,
      });
      assert.equal(second.stage, 'completed');
      assert.notEqual(second.publishBranch, a.publishBranch);
      assert.equal(git(remoteDir, ['rev-parse', `refs/heads/${second.publishBranch}`]), second.commitSha);
      assert.equal(git(remoteDir, ['rev-parse', `refs/heads/${a.publishBranch}`]), a.commitSha);
    });

    await check('Without a PR provider the operation stays pushed (manual_required); a later retry completes it; crash after push reconciles', async () => {
      const { repoDir, remoteDir } = initFixtureRepo(join(scratch, 'manual'));
      editLine(repoDir, 1, 'line 2 manual pr');
      const stateDir = join(scratch, 'state-manual');
      const coordinator = makeCoordinator(stateDir);
      const { plan, receipt } = await stageAndPreview(coordinator, repoDir, 'thr_m', 'feat: manual');
      const input = {
        operationId: 'op_manual', threadId: 'thr_m', planId: plan.planId, treeOid: plan.treeOid,
        baseBranch: 'main', commitMessage: 'feat: manual', destination: 'origin', decisionReceipt: receipt,
      };
      const first = await coordinator.publishSelectedTreeAsPr(input);
      assert.equal(first.stage, 'pushed');
      assert.equal(first.prStatus, 'manual_required');
      assert.equal(first.prUrl, null);
      assert.equal(git(remoteDir, ['rev-parse', `refs/heads/${first.publishBranch}`]), first.commitSha);

      // Simulate a crash between push and the "pushed" checkpoint: rewind the persisted stage.
      const stateFile = join(stateDir, 'workbench-publications.json');
      const state = JSON.parse(readFileSync(stateFile, 'utf8'));
      state.operations.op_manual.stage = 'committed';
      writeFileSync(stateFile, JSON.stringify(state), 'utf8');

      let creates = 0;
      const provider: WorkbenchPrProvider = {
        supports: () => true,
        async findExistingPr() { return null; },
        async createPr() { creates += 1; return { prUrl: 'https://github.com/example/repo/pull/9', prNumber: 9 }; },
      };
      const restarted = makeCoordinator(stateDir, { prProvider: provider });
      const done = await restarted.publishSelectedTreeAsPr(input);
      assert.equal(done.stage, 'completed');
      assert.equal(done.prStatus, 'created');
      assert.equal(done.reconciliationStatus, 'reconciled_existing_push', 'remote branch reconciled instead of re-pushed');
      assert.equal(creates, 1);
    });

    await check('Corrupt checkpoint file is quarantined, not silently discarded', () => {
      const stateDir = join(scratch, 'state-corrupt');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, 'workbench-publications.json'), '{ not json', 'utf8');
      const originalWarn = console.warn;
      console.warn = () => {};
      try {
        makeCoordinator(stateDir);
      } finally {
        console.warn = originalWarn;
      }
      assert.ok(readdirSync(stateDir).some((f) => f.startsWith('workbench-publications.json.corrupt-')));
    });

    await check('GitHub PR provider: remote parsing, token gating, reconcile-then-create and compare link', async () => {
      assert.deepEqual(parseGitHubRemote('git@github.com:acme/app.git'), { owner: 'acme', repo: 'app' });
      assert.deepEqual(parseGitHubRemote('https://github.com/acme/app'), { owner: 'acme', repo: 'app' });
      assert.equal(parseGitHubRemote('https://gitlab.com/acme/app.git'), null);
      const calls: Array<{ method: string; url: string; auth: string | null }> = [];
      const fetchImpl = (async (url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        calls.push({ method: String(init.method), url, auth: headers.authorization ?? null });
        if (init.method === 'GET') return new Response('[]', { status: 200 });
        return new Response(JSON.stringify({ html_url: 'https://github.com/acme/app/pull/3', number: 3 }), { status: 201 });
      }) as unknown as typeof fetch;
      const noToken = createGitHubPrProvider({ getToken: async () => null, fetchImpl });
      assert.equal(await noToken.supports({ remoteUrl: 'git@github.com:acme/app.git' }), false);
      const provider = createGitHubPrProvider({ getToken: async () => 'tok', fetchImpl });
      assert.equal(await provider.supports({ remoteUrl: '/tmp/bare.git' }), false);
      const target = { destination: 'origin', remoteUrl: 'git@github.com:acme/app.git', headBranch: 'agent-os/publish/p-1', headSha: 'abc', baseBranch: 'main' };
      assert.equal(await provider.findExistingPr(target), null);
      const pr = await provider.createPr({ ...target, title: 't', body: 'b', treeOid: 'x', receiptDigest: 'y' });
      assert.equal(pr.prNumber, 3);
      assert.ok(calls[0].url.includes('/repos/acme/app/pulls?head=acme%3Aagent-os%2Fpublish%2Fp-1'));
      assert.equal(calls[1].method, 'POST');
      assert.equal(calls[1].auth, 'Bearer tok');
      assert.equal(provider.compareUrl?.(target), 'https://github.com/acme/app/compare/main...agent-os/publish/p-1?expand=1');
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
            AGENT_OS_WORKBENCH_TRUSTED_SIGNERS: publicKey,
            GH_TOKEN: '',
            GITHUB_TOKEN: '',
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
          // The edits under review are in the project directory itself.
          workspaceMode: 'shared',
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
      const opBody = (await opRes.json()) as { operation: { stage: string; treeOid: string; prStatus?: string } };
      // A local bare remote is not GitHub: the branch is pushed, but the operation must not
      // claim completion without a PR.
      assert.equal(opBody.operation.stage, 'pushed');
      assert.equal(opBody.operation.prStatus, 'manual_required');
      assert.equal(opBody.operation.treeOid, plan.treeOid);

      // Capabilities report the configured trusted signer.
      const caps2 = (await (await fetch(`${baseUrl}/api/workbench/capabilities`)).json()) as Record<string, unknown>;
      assert.equal(caps2.trustedSignerConfigured, true);

      // A DNS-rebinding style request (foreign Host) cannot read the diff review.
      const rebound = await rawGet(`${baseUrl}/api/workbench/threads/${threadId}/review`, { Host: 'evil.test:4800' });
      assert.equal(rebound, 403);

      // A dash-prefixed destination is refused over HTTP before git ever sees it.
      const dashRes = await fetch(`${baseUrl}/api/workbench/threads/${threadId}/pr-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: plan.planId, destination: '--upload-pack=touch /tmp/agent-os-pwn', baseBranch: 'main', commitMessage: 'x' }),
      });
      assert.equal(dashRes.status, 400);
      assert.equal(((await dashRes.json()) as { code?: string }).code, 'INVALID_DESTINATION');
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
