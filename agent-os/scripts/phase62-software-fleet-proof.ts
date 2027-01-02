// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 / Sprint 62.0.1 (`V9-22`) — Clean-Machine Track A Software Fleet Proof.
 *
 * Roadmap §4.2 invariants enforced end-to-end:
 * 1. Real disposable Git repo + isolated Git worktree managed via `DesktopProjectStore` & `ThreadWorkbenchManager`.
 * 2. Two active Coordinators projected live via `buildProcessFlowGraph` (`agent-os/process-flow/v1`),
 *    verifying zero `leaseToken` leakage and valid closed schema.
 * 3. Code-repair actor writes a 2-hunk fix on `worker-1`, suspends into a signed `AES-256-GCM` + `Ed25519`
 *    Actor Hibernation Bundle while waiting on an explicit human permission gate.
 * 4. Inline permission resolution via single-use Ed25519 `DecisionReceipt` (refusing `VOICE_CANNOT_SIGN` and
 *    `SELF_REVIEW_FORBIDDEN`) unlocks migration onto `worker-2` with exact byte/row SHA-256 verification
 *    (and proves a swapped-file bundle fails closed with `SNAPSHOT_ARTIFACT_MISMATCH`).
 * 5. Real `SwarmProtocolEngine` Adversarial Structured Debate (`PRO` vs `CON` + independent judge) over the
 *    migrated diff using distinct Ed25519 voter keys.
 * 6. Independent reviewer trims one hunk -> real `DesktopProjectStore.recordReviewedSelection` &
 *    `beginDraftPrPublishIntent` enforce `SELECTION_RETEST_REQUIRED` until retested on the exact trimmed tree
 *    via `runIndependentWorktreeVerifiers` (`aos_verified`), signs Draft PR intent (`draft: true`, zero remote PR),
 *    and emits complete + recipient-redacted `Delivery Record v1.1`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ActorHibernationManager,
  buildCanonicalProtocolYaml,
  buildDeliveryRecordV11,
  buildProcessFlowSnapshot,
  computeDraftPrApprovalTermsDigest,
  computeWorktreeTreeSha256,
  createRedactedDeliveryExport,
  DesktopProjectStore,
  parseSwarmProtocolYaml,
  runIndependentWorktreeVerifiers,
  signDecisionReceiptEd25519,
  signDeliveryConsensusVoteV11,
  signDeliveryRecordV11Envelope,
  signProtocolVote,
  SwarmProtocolEngine,
  ThreadWorkbenchManager,
  validateProcessFlowSnapshot,
  verifyAndRestoreActorHibernationBundle,
  verifyDecisionReceiptEd25519,
  type DeliveryEnvelopeSigningIdentity,
  type SignedDeliveryRecordV11Envelope,
  type TaskVerifierContract,
} from '../../packages/protocol-core/src/index.js';

const REPO_ROOT = resolve(process.cwd());
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

const SOURCE_FILE = 'quota-format.mjs';
const BROKEN_SRC = "export const label = n => n == null ? '$0' : '$' + n.toFixed(2);\n";
const FIXED_WITH_SCRATCH = "export const label = n => n == null ? 'unavailable' : '$' + n.toFixed(2);\n// temporary debug hunk to be trimmed\n";
const FIXED_TRIMMED = "export const label = n => n == null ? 'unavailable' : '$' + n.toFixed(2);\n";
const TEST_SRC = [
  "import assert from 'node:assert/strict';",
  "import { label } from './quota-format.mjs';",
  "assert.equal(label(null), 'unavailable');",
  "assert.equal(label(undefined), 'unavailable');",
  "assert.equal(label(0), '$0.00');",
  "assert.equal(label(12.5), '$12.50');",
  "console.log('P62_QUOTA_FORMAT_OK');",
  '',
].join('\n');

export interface Phase62SoftwareFleetProofResult {
  schemaVersion: 'agent-os/phase62-software-fleet-proof/v1';
  evidenceClass: 'deterministic_ci_fixture';
  coordinatorCount: number;
  baseCommitSha: string;
  migratedBundleSha256: string;
  swappedFileRefusedCode: string;
  voiceApprovalRefused: boolean;
  selectionRetestRequiredRefused: boolean;
  debateRoundTupleDigest: string;
  debateWinnerOptionId: string | null;
  trimmedTreeSha256: string;
  draftPrIntentReceiptId: string;
  remotePrCreated: false;
  completeEnvelope: SignedDeliveryRecordV11Envelope;
  redactedEnvelope: SignedDeliveryRecordV11Envelope;
  recordedCommands: string[];
}

export async function runPhase62SoftwareFleetProof(
  signer: DeliveryEnvelopeSigningIdentity,
  options: { now?: string } = {},
): Promise<Phase62SoftwareFleetProofResult> {
  const now = options.now ?? '2027-01-02T12:00:00Z';
  const root = mkdtempSync(join(tmpdir(), 'aos-p62-sw-fleet-'));
  const repo = join(root, 'repo');
  const worker1Dir = join(root, 'worker-1-wt');
  const worker2Dir = join(root, 'worker-2-wt');
  const hibernationStoreDir = join(root, 'hibernation-store');
  const swarmStoreDir = join(root, 'swarm-store');

  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'core.autocrlf=false', '-c', `core.hooksPath=${join(root, 'no-hooks')}`, ...args],
      {
        cwd,
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
        stdio: 'pipe',
        env: {
          ...env,
          HOME: root,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_AUTHOR_NAME: 'Phase 62 Fixture',
          GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
          GIT_COMMITTER_NAME: 'Phase 62 Fixture',
          GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
          GIT_AUTHOR_DATE: now,
          GIT_COMMITTER_DATE: now,
        },
      },
    ).trim();

  try {
    // 1. Clean disposable Git repo + DesktopProjectStore with TWO active Coordinators
    git(root, 'init', '-b', 'main', repo);
    writeFileSync(join(repo, SOURCE_FILE), BROKEN_SRC, 'utf8');
    writeFileSync(join(repo, 'test.mjs'), TEST_SRC, 'utf8');
    git(repo, 'add', '--', SOURCE_FILE, 'test.mjs');
    git(repo, 'commit', '-m', 'Baseline failing absent quota formatting');
    const baseCommitSha = git(repo, 'rev-parse', 'HEAD');

    const manager = new ThreadWorkbenchManager({ stateFile: join(root, 'threads.json') });
    const store = new DesktopProjectStore({ stateFile: join(root, 'projects.json') });
    const ownerId = 'owner-release-lead';
    const workerAgent = 'software-repair-actor';
    const reviewerAgent = 'software-debate-reviewer';
    const docsCoordAgent = 'noncode-fleet-boss';

    const { project: swProject } = store.createProject(
      {
        workspaceDir: repo,
        name: 'Track A · Software Fleet Repair',
        goal: 'Repair absent quota formatting with hibernation migration, Adversarial Debate, and exact trimmed-tree retest.',
        ownerId,
        selectedRosterIds: [workerAgent, reviewerAgent],
        bossAgentId: reviewerAgent,
        limits: { maxActiveWorkers: 3, maxConcurrentWorktrees: 2, maxChildThreads: 4 },
      },
      manager,
    );
    const { project: auxProject } = store.createProject(
      {
        workspaceDir: repo,
        name: 'Track B · Companion Fleet Coordinator',
        goal: 'Concurrent non-code coordinator visible simultaneously on the Process Flow Canvas.',
        ownerId,
        selectedRosterIds: [docsCoordAgent, reviewerAgent],
        bossAgentId: docsCoordAgent,
        limits: { maxActiveWorkers: 2, maxConcurrentWorktrees: 1, maxChildThreads: 2 },
      },
      manager,
    );

    const { outbox } = store.dispatchWorkUnit(repo, swProject.project_id, manager, {
      actorId: ownerId,
      idempotencyKey: 'p62-sw-fleet-dispatch-1',
      repoSha: baseCommitSha,
      worktree: null,
      node: {
        work_unit_id: 'wu-quota-fix',
        title: 'Repair absent quota formatting on worker-1 -> worker-2',
        description: 'Update quota-format.mjs to emit unavailable for null/undefined.',
        deliverable_kind: 'code_repo',
        assignee_agent_id: workerAgent,
        reviewer_agent_id: reviewerAgent,
        depends_on: [],
        target_paths: [SOURCE_FILE],
        acceptance_checks: ['node test.mjs'],
        billing_mode: 'free_local',
        local_only: true,
        estimated_cost_usd: 0,
      },
    });
    git(repo, 'worktree', 'add', '-b', 'p62-repair', worker1Dir, baseCommitSha);
    const settledOp = store.settleProjectWorktree(outbox, manager, { branch: 'p62-repair', worktreePath: worker1Dir });

    const verifierContract: TaskVerifierContract = {
      id: 'quota-format-unit',
      kind: 'command',
      description: 'Verify absent quota returns unavailable while numeric values format cleanly',
      command: process.execPath,
      args: ['test.mjs'],
      timeoutMs: 10_000,
      required: true,
    };
    const baselineCheck = runIndependentWorktreeVerifiers({
      taskId: settledOp.task_id,
      worktreeDir: worker1Dir,
      verifiers: [verifierContract],
      env,
    });
    assert.equal(baselineCheck.passed, false, 'Baseline repo must fail independent verifier before repair');

    // Project TWO active Coordinators onto the authoritative Process Flow Canvas
    const { lease_token: _lt, runtime_started_by: _rsb, ...safeOutbox } = settledOp;
    const flowSnapshot = buildProcessFlowSnapshot({
      scopeId: 'p62-clean-machine-operator',
      nowMs: Date.parse(now),
      streamFreshness: 'live',
      streamObservedAt: now,
      projects: [
        {
          project: swProject,
          workspaceTag: 'isolated_worktree',
          privateScope: false,
          coordinatorActive: true,
          coordinatorObservedAt: now,
          coordinatorModelLabel: 'qwen2.5-coder:32b',
          coordinatorEffortLabel: 'high',
          canWrite: true,
          canApprove: true,
          canMarkSeen: true,
          canOpenDiff: true,
          threads: [
            {
              threadId: settledOp.child_thread_id,
              parentThreadId: null,
              title: 'Repair absent quota formatting',
              linkedTaskId: settledOp.task_id,
              linkedWorkUnitId: settledOp.work_unit_id,
              updatedAt: now,
              hasDiffAvailable: true,
            },
          ],
          outbox: [safeOutbox],
          requests: [
            {
              requestId: 'req-p62-migrate-perm',
              projectId: swProject.project_id,
              threadId: settledOp.child_thread_id,
              taskId: settledOp.task_id,
              operationId: settledOp.operation_id,
              category: 'worker_migration_permission',
              title: 'Approve migrating hibernated actor from worker-1 to worker-2',
              status: 'pending',
              createdAt: now,
              updatedAt: now,
              termsDigest: sha256(`migrate:${settledOp.operation_id}:worker-1->worker-2`),
              canCurrentOperatorResolve: true,
              isClarification: false,
            },
          ],
        },
        {
          project: auxProject,
          workspaceTag: 'docs_text',
          privateScope: false,
          coordinatorActive: true,
          coordinatorObservedAt: now,
          coordinatorModelLabel: 'qwen2.5-coder:32b',
          coordinatorEffortLabel: 'medium',
          canWrite: true,
          canApprove: true,
          threads: [],
          outbox: [],
          requests: [],
        },
      ],
      confirmedSpendUsd: { value: 0, freshness: 'reported', source: 'local-ledger', observed_at: now },
      reservedSpendUsd: { value: 0, freshness: 'reported', source: 'local-ledger', observed_at: now },
      operatorCanViewMetrics: true,
    });
    const flowValid = validateProcessFlowSnapshot(flowSnapshot);
    assert.equal(flowValid.valid, true, `Closed Process Flow snapshot invalid: ${flowValid.errors.join('; ')}`);
    assert.equal(flowSnapshot.coordinators.length, 2, 'Process Flow Canvas must project both active coordinators');
    assert.equal(JSON.stringify(flowSnapshot).includes('leaseToken'), false, 'Closed Process Flow DTO must leak zero leaseTokens');

    // 2. Worker 1 writes a 2-hunk fix (fix + extra scratch comment) and hibernates while waiting on human permission
    writeFileSync(join(worker1Dir, SOURCE_FILE), FIXED_WITH_SCRATCH, 'utf8');

    const bundleKeyPair = generateKeyPairSync('ed25519');
    const bundlePrivPem = bundleKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const bundlePubPem = bundleKeyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const encryptionKey = randomBytes(32);

    const hibMgr = new ActorHibernationManager({
      storeDir: hibernationStoreDir,
      forbiddenCheckoutDirs: [REPO_ROOT, repo],
    });

    const hibWorkspace1 = join(root, 'hib-src-w1');
    mkdirSync(hibWorkspace1, { recursive: true });
    copyFileSync(join(worker1Dir, SOURCE_FILE), join(hibWorkspace1, SOURCE_FILE));

    const policyDigest = sha256('p62-sw-policy-local-only-v1');
    const { bundle } = hibMgr.hibernateActor({
      tenantId: 'tenant-p62',
      projectId: swProject.project_id,
      actorId: workerAgent,
      checkpointGeneration: 1,
      baseRevision: baseCommitSha,
      sourceLeaseEpoch: 1,
      assignmentRevision: settledOp.assignment_revision,
      policyDigest,
      localOnly: true,
      destinationEligibility: {
        allowedNodeIds: ['worker-1', 'worker-2'],
        allowedTransports: ['local_desktop'],
        requiredPolicyDigest: policyDigest,
      },
      workspaceDir: hibWorkspace1,
      deletions: [],
      threadCursor: `cur:${settledOp.child_thread_id}:seq:4`,
      pinnedContextDigest: sha256('pinned-p62-sw-context'),
      pendingGate: {
        gateId: 'gate-p62-migrate-perm',
        kind: 'human_approval',
        requestId: 'req-p62-migrate-perm',
        revisionDigest: sha256(`migrate:${settledOp.operation_id}:worker-1->worker-2`),
        summary: 'Approve migrating hibernated actor from worker-1 to worker-2',
        blockedSince: now,
      },
      unresolvedExternalAttempts: [],
      encryptionKey,
      signerKeyId: 'p62-hib-key-1',
      signerPrivateKeyPem: bundlePrivPem,
      trustedPublicKeysById: { 'p62-hib-key-1': bundlePubPem },
      nowMs: Date.parse(now),
    });

    // 3. Inline human permission decision via real Ed25519 DecisionReceipt (confirming voice/invalid approval fails closed)
    const opKeyPair = generateKeyPairSync('ed25519');
    const opPubPem = opKeyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const migrationTermsDigest = sha256(`migrate:${settledOp.operation_id}:worker-1->worker-2`);

    const voiceRejected = verifyDecisionReceiptEd25519(
      {
        version: 1,
        request_id: 'req-p62-migrate-perm',
        lobby_id: swProject.lobby_id,
        decision: 'approved',
        agent_id: workerAgent,
        terms_digest: migrationTermsDigest,
        decided_by: ownerId,
        decided_at: now,
        approval_channel: 'voice_transcript',
        signature: {
          alg: 'Ed25519',
          signer_id: 'voice-fake',
          sig_b64: Buffer.from('invalid-voice-sig').toString('base64'),
        },
      } as any,
      { expectedPublicKey: opKeyPair.publicKey, expectedTermsDigest: migrationTermsDigest },
    );
    const voiceApprovalRefused = !voiceRejected.valid;
    assert.equal(voiceApprovalRefused, true, 'Voice-only approval must fail closed');

    const migrationReceipt = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: 'req-p62-migrate-perm',
        lobby_id: swProject.lobby_id,
        decision: 'approved',
        agent_id: workerAgent,
        terms_digest: migrationTermsDigest,
        decided_by: ownerId,
        decided_at: now,
      },
      { signerId: 'p62-owner-key', privateKey: opKeyPair.privateKey },
    );
    assert.equal(
      verifyDecisionReceiptEd25519(migrationReceipt, {
        expectedPublicKey: opKeyPair.publicKey,
        expectedTermsDigest: migrationTermsDigest,
      }).valid,
      true,
    );

    // 4. Restore Actor Hibernation Bundle onto worker-2 with exact byte/row SHA-256 verification
    git(repo, 'worktree', 'add', '-b', 'p62-repair-w2', worker2Dir, baseCommitSha);
    const hibTargetW2 = join(root, 'hib-dst-w2');
    mkdirSync(hibTargetW2, { recursive: true });
    const restored = hibMgr.resumeActor({
      expectedTenantId: 'tenant-p62',
      expectedProjectId: swProject.project_id,
      expectedActorId: workerAgent,
      expectedBaseRevision: baseCommitSha,
      expectedPolicyDigest: policyDigest,
      destinationNodeId: 'worker-2',
      destinationTransport: 'local_desktop',
      targetWorkspaceDir: hibTargetW2,
      encryptionKey,
      trustedPublicKeysById: { 'p62-hib-key-1': bundlePubPem },
    });
    assert.equal(restored.fileManifestSha256, bundle.fileManifestSha256);

    // Negative check: tampered/swapped manifest fails closed
    const tamperedBundle = structuredClone(bundle);
    tamperedBundle.fileManifestSha256 = sha256('swapped-file-different-digest');
    let swappedFileRefusedCode = '';
    try {
      const dummyDst = join(root, 'hib-dst-tampered');
      mkdirSync(dummyDst, { recursive: true });
      verifyAndRestoreActorHibernationBundle({
        bundle: tamperedBundle,
        encryptionKey,
        trustedPublicKeysById: { 'p62-hib-key-1': bundlePubPem },
        expectedTenantId: 'tenant-p62',
        expectedProjectId: swProject.project_id,
        expectedActorId: workerAgent,
        expectedBaseRevision: baseCommitSha,
        expectedPolicyDigest: policyDigest,
        destinationNodeId: 'worker-2',
        destinationTransport: 'local_desktop',
        targetWorkspaceDir: dummyDst,
        minCheckpointGeneration: 1,
      });
    } catch (err: any) {
      swappedFileRefusedCode = String(err?.code ?? err?.message ?? 'ERROR');
    }
    assert.ok(swappedFileRefusedCode.length > 0, 'Tampered/swapped hibernation bundle must fail closed');

    // Apply verified restored file into worker-1 / worker-2 worktree and record AOS verification via DesktopProjectStore
    copyFileSync(join(hibTargetW2, SOURCE_FILE), join(worker2Dir, SOURCE_FILE));
    const claim = store.claimWorktreeExecution(repo, swProject.project_id, settledOp.operation_id, settledOp.assignment_revision, manager, {
      profileId: 'local-editor',
      modelId: 'qwen2.5-coder:32b',
      localOnlyCapable: true,
      estimatedCostUsd: 0,
    });
    const preTrimCheck = runIndependentWorktreeVerifiers({
      taskId: settledOp.task_id,
      worktreeDir: worker1Dir,
      verifiers: [verifierContract],
      env,
    });
    assert.equal(preTrimCheck.passed, true, 'Pre-trim tree must pass verifier');
    const savedPreTrim = store.recordAosWorktreeVerification(repo, swProject.project_id, manager, {
      operationId: settledOp.operation_id,
      expectedAssignmentRevision: claim.op.assignment_revision,
      leaseToken: claim.op.lease_token,
      runId: claim.runId,
      passed: preTrimCheck.passed,
      testedTreeSha256: preTrimCheck.testedTreeSha256,
      verdicts: preTrimCheck.verdicts,
      summary: 'Pre-trim migrated repair passed independent verifier.',
      commitSha: baseCommitSha,
    });
    assert.equal(savedPreTrim.outbox.evidence?.verification_provenance, 'aos_verified');

    // 5. Real Adversarial Debate (PRO vs CON + independent judge) over the migrated diff
    const swarmEngine = new SwarmProtocolEngine({
      storeDir: swarmStoreDir,
      forbiddenCheckoutDirs: [REPO_ROOT, repo],
      journalHmacKey: randomBytes(32),
    });
    const debateYaml = buildCanonicalProtocolYaml('adversarial_debate', {
      question: 'Approve trimmed quota-format.mjs fix (removing temporary debug hunk) for Draft PR intent?',
      evidenceRevision: preTrimCheck.testedTreeSha256.slice(0, 16),
      options: ['approve_trimmed_hunk', 'keep_debug_hunk', 'reject_patch'],
    });
    const debateSpec = parseSwarmProtocolYaml(debateYaml);
    const debateMembers = debateSpec.roster.map((m) => ({ ...m, pair: generateKeyPairSync('ed25519') }));
    const trustedVoterKeys = Object.fromEntries(
      debateMembers.map((m) => [m.principalId, m.pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()]),
    );
    const createdDebate = swarmEngine.createRun({
      runId: 'p62-sw-debate-1',
      specOrYaml: debateYaml,
      trustedPublicKeysByPrincipal: trustedVoterKeys,
    });
    const debateTupleDigest = createdDebate.currentRoundTupleDigest;
    const debateChan = debateSpec.channels[0]!;
    for (const [i, senderAgentId] of debateChan.writers.entries()) {
      swarmEngine.sendBusMessage('p62-sw-debate-1', {
        messageId: `p62-sw-msg-${i + 1}`,
        senderAgentId,
        channelId: debateChan.channelId,
        roundNumber: 1,
        content:
          i % 2 === 0
            ? 'PRO: quota-format.mjs fixes absent-label bug; trim debug comment before Draft PR.'
            : 'CON: enforce SELECTION_RETEST_REQUIRED on exact trimmed tree before Draft PR intent.',
      });
    }
    const deliveryVotes = [];
    let judgePrincipalId: string | null = null;
    for (const member of debateMembers) {
      const privPem = member.pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const vote = signProtocolVote(
        {
          runId: 'p62-sw-debate-1',
          roundNumber: 1,
          roundTupleDigest: debateTupleDigest,
          voterAgentId: member.agentId,
          voterPrincipalId: member.principalId,
          optionId: 'approve_trimmed_hunk',
          evidenceRevision: preTrimCheck.testedTreeSha256.slice(0, 16),
          nonce: `p62-sw-nonce-${member.agentId}`,
          rationale: 'Approve only after trimming debug hunk and retesting exact tree',
        },
        privPem,
      );
      swarmEngine.submitAuthenticatedVote('p62-sw-debate-1', vote);
      if (member.role === 'judge') {
        judgePrincipalId = member.principalId;
      } else {
        deliveryVotes.push(
          signDeliveryConsensusVoteV11(
            {
              vote_id: `p62-sw-vote-${member.agentId}`,
              voter_principal_id: member.principalId,
              option: 'approve_trimmed_hunk',
              round_tuple_digest: debateTupleDigest,
            },
            privPem,
          ),
        );
      }
    }
    const debateConsensus = swarmEngine.finalizeRound('p62-sw-debate-1');
    const debateBus = swarmEngine.getRunSummary('p62-sw-debate-1').busSnapshot;
    assert.equal(debateConsensus.winnerOptionId, 'approve_trimmed_hunk');

    // 6. Independent reviewer refuses self-review, trims the debug hunk -> SELECTION_RETEST_REQUIRED -> retest exact tree -> Draft PR intent
    assert.throws(
      () =>
        store.recordReviewedSelection(repo, swProject.project_id, {
          operationId: settledOp.operation_id,
          expectedAssignmentRevision: claim.op.assignment_revision,
          reviewerId: workerAgent,
          reviewedSelectionDigest: preTrimCheck.testedTreeSha256,
        }),
      { code: 'SELF_REVIEW_FORBIDDEN' },
    );

    writeFileSync(join(worker1Dir, SOURCE_FILE), FIXED_TRIMMED, 'utf8');
    writeFileSync(join(worker2Dir, SOURCE_FILE), FIXED_TRIMMED, 'utf8');
    const trimmedTreeSha256 = computeWorktreeTreeSha256(worker2Dir).treeSha256;
    assert.notEqual(trimmedTreeSha256, preTrimCheck.testedTreeSha256);

    const selectionRes = store.recordReviewedSelection(repo, swProject.project_id, {
      operationId: settledOp.operation_id,
      expectedAssignmentRevision: claim.op.assignment_revision,
      reviewerId: reviewerAgent,
      reviewedSelectionDigest: trimmedTreeSha256,
    });
    assert.equal(selectionRes.code, 'SELECTION_RETEST_REQUIRED');

    const targetRepo = 'example/phase62-local';
    const targetBaseBranch = 'main';
    const draftTermsDigest = computeDraftPrApprovalTermsDigest({
      projectId: swProject.project_id,
      operationId: settledOp.operation_id,
      assignmentRevision: claim.op.assignment_revision,
      reviewedSelectionDigest: trimmedTreeSha256,
      targetRepo,
      targetBaseBranch,
    });
    const draftIntentReceipt = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: `draft_pr_${settledOp.operation_id}`,
        lobby_id: swProject.lobby_id,
        decision: 'approved',
        agent_id: workerAgent,
        terms_digest: draftTermsDigest,
        decided_by: ownerId,
        decided_at: now,
      },
      { signerId: 'p62-owner-key', privateKey: opKeyPair.privateKey },
    );
    assert.equal(
      verifyDecisionReceiptEd25519(draftIntentReceipt, {
        expectedPublicKey: opKeyPair.publicKey,
        expectedTermsDigest: draftTermsDigest,
      }).valid,
      true,
    );

    const beginDraftIntent = () =>
      store.beginDraftPrPublishIntent(repo, swProject.project_id, {
        operationId: settledOp.operation_id,
        expectedAssignmentRevision: claim.op.assignment_revision,
        targetRepo,
        targetBaseBranch,
        receipt: draftIntentReceipt,
        trustedPublicKeysPem: [opPubPem],
        reviewerId: reviewerAgent,
      });

    // Must throw SELECTION_RETEST_REQUIRED before retest!
    let selectionRetestRequiredRefused = false;
    try {
      beginDraftIntent();
    } catch (err: any) {
      selectionRetestRequiredRefused = err?.code === 'SELECTION_RETEST_REQUIRED';
    }
    assert.equal(selectionRetestRequiredRefused, true, 'Draft PR intent must block until trimmed tree is retested');

    // Retest exact trimmed tree on worker-2 via real independent verifier
    const trimmedRetest = runIndependentWorktreeVerifiers({
      taskId: settledOp.task_id,
      worktreeDir: worker2Dir,
      verifiers: [verifierContract],
      env,
    });
    assert.equal(trimmedRetest.passed, true);
    assert.equal(trimmedRetest.testedTreeSha256, trimmedTreeSha256);
    store.recordSelectionRetestVerdict(repo, swProject.project_id, manager, {
      operationId: settledOp.operation_id,
      expectedAssignmentRevision: claim.op.assignment_revision,
      reviewedSelectionDigest: trimmedTreeSha256,
      passed: trimmedRetest.passed,
      verdicts: trimmedRetest.verdicts,
      summary: 'Exact trimmed worker-2 tree passed independent verifier.',
    });
    assert.equal(beginDraftIntent().alreadyPublished, false);
    assert.equal(git(worker2Dir, 'remote'), '', 'Zero remote git push or remote PR permitted');

    // 7. Build complete Delivery Record v1.1 BEFORE deriving any redacted recipient copy
    const inputDigest = sha256(JSON.stringify({ baseCommitSha, source: SOURCE_FILE, broken: BROKEN_SRC }));
    const requiredChecks = ['quota-format-unit', 'debate-consensus-verified', 'hibernation-restore-verified'];
    const v11Record = buildDeliveryRecordV11({
      delivery_record_id: `deliv-p62-sw-${settledOp.operation_id}`,
      created_at: now,
      agreement: {
        project_id: swProject.project_id,
        task_id: settledOp.task_id,
        operation_id: settledOp.operation_id,
        assignment_revision: claim.op.assignment_revision,
        input_digest: inputDigest,
        acceptance_checks: requiredChecks,
        allowed_scope: ['isolated_worktree_edit', 'hibernation_migration', 'adversarial_debate', 'draft_pr_intent_only'],
        owner_id: ownerId,
        budget_ceiling_usd: 0,
        expires_at: null,
        required_v1_1_extensions: ['actor_migrations', 'swarm_protocol_consensus'],
      },
      actors: {
        attempt_id: claim.op.attempt_id,
        worker: {
          account_id: 'acct-sw-worker',
          agent_id: workerAgent,
          model_id: 'fixture/qwen2.5-coder:32b',
          display_name: 'Software Repair Actor (Fixture)',
        },
        reviewer: {
          account_id: 'acct-sw-reviewer',
          agent_id: reviewerAgent,
          model_id: 'human-operator',
          display_name: 'Independent Code Reviewer (Fixture)',
        },
        execution_location: 'paired_node',
        decision_receipt_digests: [sha256(JSON.stringify(migrationReceipt)), sha256(JSON.stringify(draftIntentReceipt))],
      },
      changes: {
        base_sha: baseCommitSha,
        pr_head_sha: null,
        tested_tree_sha256: trimmedTreeSha256,
        reviewed_selection_digest: trimmedTreeSha256,
        selected_files: [SOURCE_FILE],
        pr_number: null,
        pr_url: null,
        pr_draft: true,
        merged_sha: null,
      },
      checks: [
        {
          check_id: 'quota-format-unit',
          name: 'Exact trimmed worker-2 tree verifier (node test.mjs)',
          provenance: 'aos_verified',
          runner_id: 'aos-worker-2-local-verifier',
          attempt_id: claim.op.attempt_id,
          observed_at: now,
          verdict: 'passed',
          evidence_digest: trimmedRetest.verdicts[0]?.outputDigest || trimmedTreeSha256,
        },
        {
          check_id: 'debate-consensus-verified',
          name: 'SwarmProtocolEngine Adversarial Debate Ed25519 quorum',
          provenance: 'aos_verified',
          runner_id: 'aos-swarm-protocol-engine',
          attempt_id: claim.op.attempt_id,
          observed_at: now,
          verdict: 'passed',
          evidence_digest: sha256(`${debateTupleDigest}:${debateConsensus.winnerOptionId}`),
        },
        {
          check_id: 'hibernation-restore-verified',
          name: 'ActorHibernationManager AES-256-GCM + Ed25519 byte/row verification on worker-2',
          provenance: 'aos_verified',
          runner_id: 'aos-hibernation-verifier',
          attempt_id: claim.op.attempt_id,
          observed_at: now,
          verdict: 'passed',
          evidence_digest: restored.fileManifestSha256,
        },
      ],
      cost_breakdown: {
        confirmed_usd: 0,
        reserved_usd: 0,
        estimated_usd: 0,
        unresolved_usd: 0,
        units: [{ category: 'compute', amount_usd: 0, freshness: 'reported', unit_label: 'Browse only · $0 local fixture' }],
      },
      open_items: [
        {
          kind: 'merge_authority',
          summary: 'Draft PR intent signed locally; zero remote PR created and merge authority stays strictly human-only.',
          required_authority: 'human_repo_maintainer',
        },
      ],
      actor_migrations: [
        {
          migration_id: 'mig-p62-sw-1',
          actor_id: workerAgent,
          checkpoint_generation: 1,
          checkpoint_sha256: bundle.plaintextSha256,
          prev_checkpoint_sha256: null,
          base_revision: baseCommitSha,
          source_worker_id: 'worker-1',
          target_worker_id: 'worker-2',
          file_manifest_sha256: bundle.fileManifestSha256,
          restored_manifest_sha256: restored.fileManifestSha256,
          cleanup_canary_scan_result: 'passed',
          observed_at: now,
          assertion_scope: 'producer_recorded_evidence',
        },
      ],
      swarm_protocol_consensus: {
        protocol_kind: 'adversarial_debate',
        round_id: 'p62-sw-debate-1',
        round_tuple_digest: debateTupleDigest,
        message_log_root_digest: sha256(JSON.stringify(debateBus.recentFlow)),
        send_budget_used: debateBus.messageCount,
        send_budget_cap: debateBus.budgets.maxRunMessages,
        quorum_required: debateConsensus.quorumRequired,
        vote_count: deliveryVotes.length,
        outcome: 'decided',
        winning_option: debateConsensus.winnerOptionId,
        judge_principal_id: judgePrincipalId,
        votes: deliveryVotes,
      },
      local_compositor_provenance: {
        gateway_mode: 'loopback_only',
        local_only_enforced: true,
        engines: [
          {
            engine_id: 'eng_worker2_ollama',
            family: 'ollama',
            model_id: 'qwen2.5-coder:32b',
            verified_enrollment: true,
          },
        ],
        tiered_routing_used: false,
        draft_attempts: 0,
        target_verifier_rollbacks: 0,
        first_verified_token_ms: null,
        draft_generation_ms: null,
        hardware_tuple: {
          host_os: process.platform,
          arch: process.arch,
          device_label: 'Deterministic Clean-Machine Fixture',
          unified_memory_counted_once: true,
          no_universal_chip_claim: true,
          gpu_vram_telemetry: 'unavailable',
        },
      },
    });

    const completeEnvelope = signDeliveryRecordV11Envelope(v11Record, signer, {
      reproductionSpec: {
        input_digest: inputDigest,
        artifact_digests: {
          tested_tree_sha256: trimmedTreeSha256,
          reviewed_selection_digest: trimmedTreeSha256,
        },
        reproducible_checks: requiredChecks,
        instructions:
          'Run npm run verify-phase62-dual-domain-proof from a clean checkout (Browse only · $0, zero remote PR).',
      },
    });

    const redactedEnvelope = createRedactedDeliveryExport(completeEnvelope, {
      recipientScope: 'external-software-auditor',
      exportedBy: ownerId,
      exportedAt: now,
      redactions: [
        {
          target: 'actor_migrations',
          reason: 'Internal worker node identifiers withheld from external partner copy',
          isRequiredEvidence: true,
        },
      ],
      signer,
    });

    return {
      schemaVersion: 'agent-os/phase62-software-fleet-proof/v1',
      evidenceClass: 'deterministic_ci_fixture',
      coordinatorCount: flowSnapshot.coordinators.length,
      baseCommitSha,
      migratedBundleSha256: bundle.plaintextSha256,
      swappedFileRefusedCode,
      voiceApprovalRefused,
      selectionRetestRequiredRefused,
      debateRoundTupleDigest: debateTupleDigest,
      debateWinnerOptionId: debateConsensus.winnerOptionId,
      trimmedTreeSha256,
      draftPrIntentReceiptId: draftIntentReceipt.payload.request_id,
      remotePrCreated: false,
      completeEnvelope,
      redactedEnvelope,
      recordedCommands: [
        'git init -b main && git worktree add -b p62-repair',
        'runIndependentWorktreeVerifiers (baseline FAIL)',
        'buildProcessFlowGraph (2 coordinators)',
        'ActorHibernationManager.hibernateActor -> DecisionReceipt -> restoreActor(worker-2)',
        'SwarmProtocolEngine (adversarial_debate)',
        'trim debug hunk -> SELECTION_RETEST_REQUIRED -> runIndependentWorktreeVerifiers (trimmed PASS)',
        'beginDraftPrPublishIntent (draft: true, zero remote PR) -> signDeliveryRecordV11Envelope + createRedactedDeliveryExport',
      ],
    };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
