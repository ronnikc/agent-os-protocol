// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/** Local protocol rehearsal. No provider login, remote, billable request or PR creation. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DesktopProjectStore, ThreadWorkbenchManager, authorizeWorkerHandoff, buildDeliveryRecord,
  buildHandoffPreview, computeDraftPrApprovalTermsDigest, computeWorktreeTreeSha256,
  consumeWorkerHandoff, runIndependentWorktreeVerifiers, signDecisionReceiptEd25519,
  signDeliveryRecordEnvelope, verifyDecisionReceiptEd25519, type DeliveryEnvelopeSigningIdentity,
  type SessionCapabilityDeclaration, type TaskVerifierContract,
} from '../../packages/protocol-core/src/index.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const source = 'quota-format.mjs';
const broken = "export const label = n => n == null ? '$0' : '$' + n.toFixed(2);\n";
const corrected = "export const label = n => n == null ? 'unavailable' : '$' + n.toFixed(2);\n";
const test = [
  "import assert from 'node:assert/strict';", "import { label } from './quota-format.mjs';",
  "assert.equal(label(null), 'unavailable');", "assert.equal(label(undefined), 'unavailable');",
  "assert.equal(label(0), '$0.00');", "assert.equal(label(12.5), '$12.50');",
  "console.log('QUOTA_FORMAT_OK');", '',
].join('\n');

export async function runPhase55SoftwareProof(signer: DeliveryEnvelopeSigningIdentity, now: string) {
  const root = mkdtempSync(join(tmpdir(), 'aos-proof-'));
  const repo = join(root, 'repo');
  const wt = join(root, 'work');
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + join(root, 'no-hooks'), ...args,
  ], { cwd, encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: 'pipe',
    env: { ...env, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Local fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Local fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_AUTHOR_DATE: now, GIT_COMMITTER_DATE: now } }).trim();
  try {
    git(root, 'init', '-b', 'main', repo);
    writeFileSync(join(repo, source), broken);
    writeFileSync(join(repo, 'test.mjs'), test);
    git(repo, 'add', '--', source, 'test.mjs');
    git(repo, 'commit', '-m', 'Reproduce missing quota label');
    const base = git(repo, 'rev-parse', 'HEAD');
    const manager = new ThreadWorkbenchManager({ stateFile: join(root, 'threads.json') });
    const store = new DesktopProjectStore({ stateFile: join(root, 'projects.json') });
    const owner = 'fixture-owner', first = 'fixture-reader', second = 'fixture-editor', reviewer = 'fixture-checker';
    const brief = 'Label absent quota as unavailable. Preserve numeric values and edit quota-format.mjs only.';
    const { project } = store.createProject({
      workspaceDir: repo, name: 'Phase 55 local quota exercise', goal: brief, ownerId: owner,
      selectedRosterIds: [first, second, reviewer], bossAgentId: reviewer,
      limits: { maxActiveWorkers: 3, maxConcurrentWorktrees: 1, maxChildThreads: 4 },
    }, manager);
    const projectId = project.project_id;
    const { outbox } = store.dispatchWorkUnit(repo, projectId, manager, {
      actorId: owner, idempotencyKey: 'phase55-local', repoSha: base, worktree: null,
      node: { work_unit_id: 'quota', title: 'Repair missing quota', description: brief,
        deliverable_kind: 'code_repo', assignee_agent_id: first, reviewer_agent_id: reviewer,
        depends_on: [], target_paths: [source], acceptance_checks: ['node test.mjs'],
        billing_mode: 'free_local', local_only: true, estimated_cost_usd: 0 },
    });
    git(repo, 'worktree', 'add', '-b', 'repair', wt, base);
    const op = store.settleProjectWorktree(outbox, manager, { branch: 'repair', worktreePath: wt });
    const operationId = op.operation_id;
    const verifier: TaskVerifierContract = { id: 'quota-label', kind: 'command', description: 'Check absent and numeric quotas',
      command: process.execPath, args: ['test.mjs'], timeoutMs: 10000, required: true };
    const verify = () => runIndependentWorktreeVerifiers({ taskId: op.task_id, worktreeDir: wt, verifiers: [verifier], env });
    assert.equal(verify().passed, false, 'The original must actually fail the check');

    // Interrupt a live reader only after it has loaded the assigned file.
    const reader = spawn(process.execPath, ['-e', "const s=require('node:fs').readFileSync('quota-format.mjs','utf8');process.stdout.write(s);setInterval(()=>{},500);"],
      { cwd: wt, env, windowsHide: true, stdio: ['ignore','pipe','pipe'] });
    const closed = once(reader, 'close');
    const deadline = AbortSignal.timeout(10000);
    try {
      const [bytes] = await once(reader.stdout, 'data', { signal: deadline });
      assert.equal(String(bytes), broken);
      assert.equal(reader.exitCode, null);
    } finally {
      reader.kill('SIGKILL');
      const [code, signal] = await closed;
      assert.ok(signal || code !== 0);
    }
    const profile = (runtimeId: string): SessionCapabilityDeclaration => ({
      runtimeId, supportsNativeResume: false, supportsContextRebuild: true, supportsToolCalling: true,
      supportsIsolatedWorktree: true, isLocalOnly: true, billingMode: 'free_local',
    });
    const preview = buildHandoffPreview({
      projectId, operationId, workUnitId: op.work_unit_id, threadId: op.child_thread_id, purpose: 'continue_work',
      localOnly: true, sourceAgentId: first, targetAgentId: second,
      source: profile('local-reader'), target: profile('local-editor'), baseCommitSha: base,
      lastTestedTreeSha256: null, structuredBrief: brief, fileExcerpts: [{ relativePath: source, excerpt: broken }],
      acceptanceCheckIds: [verifier.id], estimatedTargetCostUsd: 0, assignmentRevision: op.assignment_revision,
      attemptId: op.attempt_id, worktreeDigest: computeWorktreeTreeSha256(wt).treeSha256,
    });
    assert.deepEqual(preview.ambientAuthorityBoundary, { inheritedTokens: [], inheritedWalletGrants: [],
      inheritedHiddenReasoning: false, inheritedUnspentPermissions: [] });
    const approval = authorizeWorkerHandoff(preview, { confirmed: true, authorizedBy: owner, previewDigest: preview.previewDigest });
    consumeWorkerHandoff(approval);
    assert.throws(() => consumeWorkerHandoff(approval), { code: 'HANDOFF_PREVIEW_DRIFT' });
    const reassigned = store.controlOutboxUnit(repo, projectId, {
      operationId, expectedAssignmentRevision: op.assignment_revision, action: 'reassign', threadManager: manager,
      nextAssigneeAgentId: second, approvedHandoff: { id: approval.handoffId, digest: approval.previewDigest,
        runtime: preview.targetRuntimeId, brief: preview.structuredBrief, excerpts: preview.redactedExcerpts,
        editorBinding: null, worktreeDigest: computeWorktreeTreeSha256(wt).treeSha256 },
    });
    assert.notEqual(reassigned.lease_token, op.lease_token);
    assert.equal(reassigned.assignee_agent_id, second);
    const edit = { profileId: 'local-editor', modelId: 'node-fixture', localOnlyCapable: true, estimatedCostUsd: 0 };
    assert.throws(() => store.claimWorktreeExecution(repo, projectId, operationId, op.assignment_revision, manager, edit));
    const claim = store.claimWorktreeExecution(repo, projectId, operationId, reassigned.assignment_revision, manager, edit);
    assert.equal(claim.worktreePath, wt);
    const node = (script: string) => execFileSync(process.execPath, ['-e', script], {
      cwd: wt, env, encoding: 'utf8', stdio: 'pipe', timeout: 10000, windowsHide: true,
    });
    node("const fs=require('node:fs'),p='quota-format.mjs';const s=fs.readFileSync(p,'utf8');" +
      "fs.writeFileSync(p,s.replace(\"'$0'\",\"'unavailable'\")+'// scratch note\\n');");
    const initial = verify();
    assert.equal(initial.passed, true);
    const rev = claim.op.assignment_revision;
    const saved = store.recordAosWorktreeVerification(repo, projectId, manager, {
      operationId, expectedAssignmentRevision: rev, leaseToken: claim.op.lease_token, runId: claim.runId,
      passed: initial.passed, testedTreeSha256: initial.testedTreeSha256, verdicts: initial.verdicts,
      summary: 'Local quota checks passed, review required.', commitSha: base,
    });
    assert.equal(saved.outbox.evidence?.verification_provenance, 'aos_verified');
    const select = (reviewerId: string, reviewedSelectionDigest: string) => store.recordReviewedSelection(repo, projectId, {
      operationId, expectedAssignmentRevision: rev, reviewerId, reviewedSelectionDigest,
    });
    assert.throws(() => select(second, initial.testedTreeSha256), { code: 'SELF_REVIEW_FORBIDDEN' });
    // A separate checker removes the scratch hunk and requires the exact intended diff.
    node("const fs=require('node:fs'),p='quota-format.mjs';const s=fs.readFileSync(p,'utf8').replace('// scratch note\\n','');" +
      "require('node:assert/strict').equal(s," + JSON.stringify(corrected) + ");fs.writeFileSync(p,s);");
    assert.equal(git(wt, 'diff', '--name-only'), source);
    assert.equal(readFileSync(join(wt, 'test.mjs'), 'utf8'), test);
    const tree = computeWorktreeTreeSha256(wt).treeSha256;
    assert.notEqual(tree, initial.testedTreeSha256);
    assert.equal(select(reviewer, tree).code, 'SELECTION_RETEST_REQUIRED');
    const targetRepo = 'example/phase55-local', targetBaseBranch = 'main';
    const scope = { projectId, operationId, assignmentRevision: rev, reviewedSelectionDigest: tree, targetRepo, targetBaseBranch };
    const keys = generateKeyPairSync('ed25519');
    const terms = computeDraftPrApprovalTermsDigest(scope);
    const receipt = signDecisionReceiptEd25519({
      version: 1, request_id: 'draft_pr_' + operationId, lobby_id: project.lobby_id, decision: 'approved',
      agent_id: second, terms_digest: terms, decided_by: owner, decided_at: new Date().toISOString(),
    }, { signerId: 'fixture-receipt', privateKey: keys.privateKey });
    assert.ok(verifyDecisionReceiptEd25519(receipt, { expectedPublicKey: keys.publicKey, expectedTermsDigest: terms }).valid);
    const intent = () => store.beginDraftPrPublishIntent(repo, projectId, {
      operationId, expectedAssignmentRevision: rev, targetRepo, targetBaseBranch, receipt,
      trustedPublicKeysPem: [keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()], reviewerId: reviewer,
    });
    assert.throws(intent, { code: 'SELECTION_RETEST_REQUIRED' });
    const final = verify();
    assert.equal(final.passed, true);
    assert.equal(final.testedTreeSha256, tree);
    store.recordSelectionRetestVerdict(repo, projectId, manager, {
      operationId, expectedAssignmentRevision: rev, reviewedSelectionDigest: tree,
      passed: final.passed, verdicts: final.verdicts, summary: 'Exact reviewed tree passed.',
    });
    assert.equal(intent().alreadyPublished, false);
    assert.equal(git(wt, 'remote'), '');
    const checks = [verifier.id, 'reviewed-selection'];
    const input = digest(JSON.stringify({ base, brief, checks }));
    const record = buildDeliveryRecord({
      delivery_record_id: 'deliv-' + operationId, created_at: now,
      agreement: { project_id: projectId, task_id: op.task_id, operation_id: operationId, assignment_revision: rev,
        input_digest: input, acceptance_checks: checks, allowed_scope: ['isolated_worktree_edit','draft_pr_intent_only'],
        owner_id: owner, budget_ceiling_usd: 0, expires_at: null },
      actors: { attempt_id: claim.op.attempt_id,
        worker: { account_id: second, agent_id: second, model_id: 'node-fixture', display_name: 'Local deterministic editor' },
        reviewer: { account_id: reviewer, agent_id: reviewer, model_id: 'node-fixture', display_name: 'Separate deterministic checker' },
        execution_location: 'desktop_local', decision_receipt_digests: [digest(JSON.stringify(receipt))] },
      changes: { base_sha: base, pr_head_sha: null, tested_tree_sha256: tree, reviewed_selection_digest: tree,
        selected_files: [source], pr_number: null, pr_url: null, pr_draft: false, merged_sha: null },
      checks: checks.map((id, i) => ({ check_id: id, name: i ? 'Exact selection retest' : 'Missing and numeric quotas',
        provenance: 'aos_verified' as const, runner_id: 'aos-local-verifier', attempt_id: claim.op.attempt_id,
        observed_at: now, verdict: 'passed' as const, evidence_digest: i ? tree : final.verdicts[0]!.outputDigest || tree })),
      cost_breakdown: { confirmed_usd: 0, reserved_usd: 0, estimated_usd: 0, unresolved_usd: 0,
        units: [{ category: 'compute', amount_usd: 0, freshness: 'reported', unit_label: 'local fixture' }] },
      open_items: [{ kind: 'merge_authority', summary: 'Local fixture stopped at draft intent. No remote PR, deployment or live model.',
        required_authority: 'human_repo_maintainer' }],
    });
    const envelope = signDeliveryRecordEnvelope(record, signer, { reproductionSpec: {
      input_digest: input, artifact_digests: { tested_tree_sha256: tree, reviewed_selection_digest: tree },
      reproducible_checks: checks, instructions: 'Run npm run verify-phase55-noncode-and-dogfood to replay the local checks. Run IDs and signing keys are fresh.',
    } });
    return { record, envelope };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
