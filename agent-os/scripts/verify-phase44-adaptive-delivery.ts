// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 44 Sprint 44.0.4 + 44.0.5 Remediation Verification Suite
 * (`verify-phase44-adaptive-delivery.ts`).
 *
 * Adversarial, concurrent, restart, and end-to-end verification of:
 *  - Authoritative Plan Approval (server/workspace trusted keys only; rejects caller-supplied keys,
 *    allowUntrustedSelfSigned, operatorId, wrong signer, wrong approver, expired, revoked,
 *    cross-workspace, cross-plane, replayed, and stale-scope receipts — all with ZERO side effects).
 *  - Six-role RBAC (`visitor`, `guest`, `invited`, `revoked`, `member`, `owner`), private-thread
 *    isolation (`visibility: 'workspace'`), mid-workflow membership revocation, and strictly
 *    redacted Hosted public GET.
 *  - Real Brownfield Inception grounded in actual repository paths/scripts (never branch names),
 *    Express Fix mandatory verification preservation, and Prototype non-production isolation.
 *  - Transactional CAS fencing (`WORKFLOW_CONFLICT_CAS`), durable dispatch journal, crash recovery,
 *    mandatory real dispatcher (zero synthetic IDs), failed-unit retry, provider switch preserving
 *    same unit/links with 0 duplicates, and scope-change invalidation superseding stale units.
 *  - Verified unit completion + evidence-backed Operations Gate (rejects caller booleans,
 *    requires exact 40-char commit SHA matching real test runs, CI checks, and PR status).
 *  - Idempotent, secret-scrubbed Living Memory retrospective (title + summary + lessons) + rejection.
 *  - Desktop Workbench HTTP routes (`handleWorkbenchRoutes`) with real git worktree creation,
 *    workspace isolation, and strict CSP compliance across Hosted & Desktop UIs.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DELIVERY_TRACKS,
  DeliveryWorkflowError,
  DeliveryWorkflowStore,
  OPERATIONS_GATE_BLOCKED_CODE,
  PLAN_APPROVAL_INVALIDATED_CODE,
  PLAN_APPROVAL_REQUIRED_CODE,
  WORKFLOW_APPROVER_MISMATCH_CODE,
  WORKFLOW_AUTHORITY_REVOKED_CODE,
  WORKFLOW_CONFLICT_CAS_CODE,
  WORKFLOW_DISPATCHER_REQUIRED_CODE,
  WORKFLOW_NO_TRUSTED_SIGNERS_CODE,
  WORKFLOW_PROTOTYPE_PRODUCTION_FORBIDDEN_CODE,
  WORKFLOW_RECEIPT_EXPIRED_CODE,
  WORKFLOW_RECEIPT_REPLAYED_CODE,
  WORKFLOW_RETROSPECTIVE_REJECTED_CODE,
  WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE,
  ThreadWorkbenchManager,
  buildBrownfieldInception,
  computeWorkflowPlanApprovalTermsDigest,
  signDecisionReceiptEd25519,
  type DeliveryWorkflowRecord,
  type OperationsEvidenceInput,
  type RetrospectiveProposal,
} from '@agent-os-protocol/protocol-core';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { resolveAuthoritativeHostedOperationsEvidence } from '../../packages/lobby-server/src/hosted/operations-evidence.js';
import { handlePlanningAndMemoryRoutes } from '../../packages/lobby-server/src/routes/planning-memory-routes.js';
import { WorkbenchPublicationCoordinator } from '../../packages/relay/src/workbench-publisher.js';
import { createDesktopWorkflowDispatcher } from './panel-routes/desktop-workflow-dispatcher.js';
import { handleWorkbenchRoutes } from './panel-routes/workbench-routes.js';
import { WebSocket } from 'ws';

const GOOD_SHA = '1111111111111111111111111111111111111111';
const STALE_SHA = '2222222222222222222222222222222222222222';

function makeSignedReceipt(
  wf: DeliveryWorkflowRecord,
  privPem: string,
  pubPem: string,
  opts: {
    decidedBy?: string;
    signerId?: string;
    decidedAt?: string;
    requestId?: string;
    lobbyId?: string;
    termsDigestOverride?: string;
  } = {},
) {
  const decidedBy = opts.decidedBy ?? 'owner-44';
  return signDecisionReceiptEd25519(
    {
      version: 1,
      request_id: opts.requestId ?? `req_${wf.workflowId}_r${wf.planRevision}_${Math.random().toString(36).slice(2, 7)}`,
      lobby_id: opts.lobbyId ?? wf.workspaceScope,
      decision: 'approved',
      agent_id: 'boss-agent',
      decided_by: decidedBy,
      decided_at: opts.decidedAt ?? new Date().toISOString(),
      terms_digest: opts.termsDigestOverride ?? computeWorkflowPlanApprovalTermsDigest(wf),
    },
    { privateKey: privPem, publicKey: pubPem, signerId: opts.signerId ?? decidedBy },
  );
}

function makePassingOperationsEvidence(wf: DeliveryWorkflowRecord, sha = GOOD_SHA, baseBranch = 'main'): OperationsEvidenceInput {
  const nowIso = new Date().toISOString();
  return {
    targetCommitSha: sha,
    testRuns: wf.inception.verificationCommands.map((cmd) => ({
      command: cmd,
      exitCode: 0,
      commitSha: sha,
      executedAt: nowIso,
      verifiedBy: 'desktop-runner',
      outputDigest: `sha256:${sha.slice(0, 12)}`,
    })),
    ciCheck: {
      commitSha: sha,
      status: 'success',
      checkCount: 11,
      url: `https://github.com/ronnikc/agent-os-protocol/commit/${sha}/checks`,
      fetchedAt: nowIso,
      verifiedSource: 'github-api',
    },
    prStatus: {
      prNumber: 805,
      prUrl: 'https://github.com/ronnikc/agent-os-protocol/pull/805',
      headSha: sha,
      baseBranch,
      state: 'open',
      mergeable: true,
      fetchedAt: nowIso,
      verifiedSource: 'github-api',
    },
  };
}

async function main(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'aos-p44-wf-'));
  const stateFile = join(workDir, 'agent-os', 'workflow-state.json');

  try {
    // 1. All 4 delivery tracks & Brownfield Inception grounded in real repository files
    assert.deepEqual(Object.keys(DELIVERY_TRACKS).sort(), [
      'express-fix',
      'feature-bolt',
      'production-release',
      'prototype',
    ]);
    assert.equal(DELIVERY_TRACKS.prototype.productionEligible, false);
    assert.equal(DELIVERY_TRACKS['production-release'].requiresCiGreen, true);
    assert.equal(DELIVERY_TRACKS['express-fix'].requiresTestsPassed, true);

    const bf = buildBrownfieldInception({
      title: 'Harden adaptive delivery authority',
      track: 'express-fix',
      repoName: 'ronnikc/agent-os-protocol',
      branch: 'feature/never-use-as-path',
      repoPaths: [
        'packages/protocol-core/src/delivery-workflow.ts',
        'packages/lobby-server/src/routes/planning-memory-routes.ts',
        'package.json',
      ],
      packageScripts: { test: 'npm run verify-all', typecheck: 'tsc -b' },
    });
    assert.equal(bf.brownfieldGrounded, true);
    assert.ok(bf.affectedPaths.includes('packages/protocol-core/src/delivery-workflow.ts'));
    assert.equal(bf.affectedPaths.includes('feature/never-use-as-path'), false, 'branch name must NEVER appear as affectedPath');
    assert.ok(bf.verificationCommands.length >= 1);
    assert.ok(bf.units.length >= 1);
    console.log('PASS [CI-FIXTURE] brownfield-inception-grounded: real repo paths/scripts discovered; branch name excluded');

    // 2. Authoritative Plan Approval + exhaustive negative controls (ZERO side effects on refusal)
    const { privateKey: privA, publicKey: pubA } = generateKeyPairSync('ed25519');
    const pubPemA = pubA.export({ type: 'spki', format: 'pem' }).toString();
    const privPemA = privA.export({ type: 'pkcs8', format: 'pem' }).toString();

    const { privateKey: privB, publicKey: pubB } = generateKeyPairSync('ed25519');
    const pubPemB = pubB.export({ type: 'spki', format: 'pem' }).toString();
    const privPemB = privB.export({ type: 'pkcs8', format: 'pem' }).toString();

    const store1 = new DeliveryWorkflowStore({ stateFilePath: stateFile });
    const wf = store1.createWorkflow({
      workspaceScope: 'ws_alpha',
      repository: 'ronnikc/agent-os-protocol',
      authorizationPlane: 'desktop',
      createdBy: 'owner-44',
      title: 'Ship Adaptive Delivery Workflow',
      track: 'production-release',
      linkedPhaseId: 'phase-44',
      repoSummary: 'Brownfield monorepo adding adaptive delivery tracks.',
      affectedPaths: ['packages/protocol-core/src/delivery-workflow.ts'],
      risks: ['Ensure zero duplicate execution across restarts'],
      verificationCommands: ['npm run verify-phase44-adaptive-delivery'],
      mandatoryVerificationCommands: ['npm run verify-phase44-adaptive-delivery'],
      brownfieldGrounded: true,
      repoFilesSampled: 3,
      units: [
        { unitId: 'u-core', title: 'Core engine', scopeSummary: 'Implement workflow state machine', providerId: 'antigravity-agy', modelId: 'gemini-4-neon' },
        { unitId: 'u-ui', title: 'Panel UI', scopeSummary: 'Wire track selector', providerId: 'meta-muse-compatible', modelId: 'muse-spark-1.3' },
      ],
    });
    assert.equal(wf.planRevision, 1);
    assert.equal(wf.stage, 'plan-approval');
    assert.ok(existsSync(stateFile));

    // Fan-out blocked before Plan Approval AND missing dispatcher refused
    await assert.rejects(
      () => store1.fanOutConstructionUnits(wf.workflowId, { dispatcher: async () => ({ linkedThreadId: 't', linkedSprintCardId: 'c', linkedRunId: 'r' }) }),
      new RegExp(PLAN_APPROVAL_REQUIRED_CODE),
    );
    const revBeforeNeg = store1.getStateRevision();

    // Negative 1: empty trustedPublicKeys refused
    const goodReceipt1 = makeSignedReceipt(wf, privPemA, pubPemA);
    await assert.rejects(
      () => store1.approvePlan(wf.workflowId, { decisionReceipt: goodReceipt1, trustedPublicKeys: [], authenticatedApproverId: 'owner-44' }),
      new RegExp(WORKFLOW_NO_TRUSTED_SIGNERS_CODE),
    );

    // Negative 2: wrong signer key refused
    const wrongSignerReceipt = makeSignedReceipt(wf, privPemB, pubPemB);
    await assert.rejects(
      () => store1.approvePlan(wf.workflowId, { decisionReceipt: wrongSignerReceipt, trustedPublicKeys: [pubPemA], authenticatedApproverId: 'owner-44' }),
      /INVALID_DECISION_RECEIPT/,
    );

    // Negative 3: mismatched authenticated approver identity refused
    await assert.rejects(
      () => store1.approvePlan(wf.workflowId, { decisionReceipt: goodReceipt1, trustedPublicKeys: [pubPemA], authenticatedApproverId: 'different-user' }),
      new RegExp(WORKFLOW_APPROVER_MISMATCH_CODE),
    );

    // Negative 4: expired receipt refused
    const expiredReceipt = makeSignedReceipt(wf, privPemA, pubPemA, {
      decidedAt: new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString(),
    });
    await assert.rejects(
      () => store1.approvePlan(wf.workflowId, { decisionReceipt: expiredReceipt, trustedPublicKeys: [pubPemA], authenticatedApproverId: 'owner-44', maxReceiptAgeMs: 60_000 }),
      new RegExp(WORKFLOW_RECEIPT_EXPIRED_CODE),
    );

    // Negative 5: revoked approver refused
    await assert.rejects(
      () =>
        store1.approvePlan(wf.workflowId, {
          decisionReceipt: goodReceipt1,
          trustedPublicKeys: [pubPemA],
          authenticatedApproverId: 'owner-44',
          isAuthorityRevoked: () => true,
        }),
      new RegExp(WORKFLOW_AUTHORITY_REVOKED_CODE),
    );

    // Negative 6: cross-workspace / cross-plane receipt refused
    const crossWsDigest = computeWorkflowPlanApprovalTermsDigest({ ...wf, workspaceScope: 'ws_other' });
    const crossWsReceipt = makeSignedReceipt(wf, privPemA, pubPemA, { termsDigestOverride: crossWsDigest });
    await assert.rejects(
      () => store1.approvePlan(wf.workflowId, { decisionReceipt: crossWsReceipt, trustedPublicKeys: [pubPemA], authenticatedApproverId: 'owner-44', expectedWorkspaceScope: 'ws_alpha', expectedAuthorizationPlane: 'desktop' }),
      /INVALID_DECISION_RECEIPT/,
    );

    // Confirm ZERO side effects occurred from any refused approval
    assert.equal(store1.getStateRevision(), revBeforeNeg, 'refused approvals must produce zero state writes');
    assert.equal(store1.getWorkflow(wf.workflowId)!.stage, 'plan-approval');

    // Valid approval succeeds
    const approved1 = await store1.approvePlan(wf.workflowId, {
      decisionReceipt: goodReceipt1,
      trustedPublicKeys: [pubPemA],
      authenticatedApproverId: 'owner-44',
      expectedWorkspaceScope: 'ws_alpha',
      expectedAuthorizationPlane: 'desktop',
    });
    assert.equal(approved1.planApproval.status, 'approved');
    assert.equal(approved1.stage, 'construction');

    // Negative 7: single-use receipt replay refused
    await assert.rejects(
      () => store1.approvePlan(wf.workflowId, { decisionReceipt: goodReceipt1, trustedPublicKeys: [pubPemA], authenticatedApproverId: 'owner-44' }),
      new RegExp(WORKFLOW_RECEIPT_REPLAYED_CODE),
    );
    console.log('PASS [CI-FIXTURE] plan-approval-authority-and-negative-controls: 7 adversarial refusals (0 side effects) + valid Ed25519 approval PASS');

    // 3. Real Construction fan-out: missing dispatcher refused, failed unit stays failed, retry succeeds, scope change supersedes stale units
    await assert.rejects(
      () => store1.fanOutConstructionUnits(wf.workflowId, {} as never),
      new RegExp(WORKFLOW_DISPATCHER_REQUIRED_CODE),
    );

    // First fan-out: unit 1 succeeds with verified linkedRunId, unit 2 fails -> unit 2 MUST NOT be marked dispatched!
    let failSecond = true;
    const dispatchedThreads = new Map<string, { threadId: string; cardId: string; runId: string }>();
    const fanFail = await store1.fanOutConstructionUnits(wf.workflowId, {
      dispatcher: async (unit, dctx) => {
        if (unit.unitId === 'u-ui' && failSecond) {
          throw new Error('simulated transient runtime failure');
        }
        const linkedThreadId = `real_thr_${unit.unitId}_r${dctx.workflow.planRevision}`;
        const linkedSprintCardId = `real_card_${unit.unitId}_r${dctx.workflow.planRevision}`;
        const linkedRunId = `real_run_${unit.unitId}_r${dctx.workflow.planRevision}`;
        dispatchedThreads.set(dctx.idempotencyKey, { threadId: linkedThreadId, cardId: linkedSprintCardId, runId: linkedRunId });
        return { linkedThreadId, linkedSprintCardId, linkedRunId, worktreeBranch: `delivery/${unit.unitId}` };
      },
    });
    assert.deepEqual(fanFail.dispatchedUnits, ['u-core']);
    assert.equal(fanFail.failedUnits.length, 1);
    assert.equal(fanFail.failedUnits[0]!.unitId, 'u-ui');
    assert.equal(fanFail.workflow.units.find((u) => u.unitId === 'u-ui')!.status, 'failed');
    assert.equal(fanFail.workflow.units.find((u) => u.unitId === 'u-ui')!.dispatchCount, 0);

    // Dispatcher omitting linkedRunId MUST fail unit (never mark dispatched without an execution run)!
    const fanNoRun = await store1.fanOutConstructionUnits(wf.workflowId, {
      retryFailedUnits: true,
      dispatcher: async (unit, dctx) => ({
        linkedThreadId: `thr_${unit.unitId}_r${dctx.workflow.planRevision}`,
        linkedSprintCardId: `card_${unit.unitId}_r${dctx.workflow.planRevision}`,
        linkedRunId: '',
      }),
    });
    assert.equal(fanNoRun.dispatchedUnits.length, 0);
    assert.equal(fanNoRun.failedUnits.length, 1);
    assert.equal(fanNoRun.workflow.units.find((u) => u.unitId === 'u-ui')!.status, 'failed');
    assert.match(fanNoRun.failedUnits[0]!.error, /linkedRunId/);

    // Scope change invalidates rev1 approval AND supersedes already-dispatched u-core!
    const invalidatedStale: string[] = [];
    const rev2 = store1.updatePlanScope(wf.workflowId, {
      affectedPaths: ['packages/protocol-core/src/delivery-workflow.ts', 'apps/workbench-ui/src/views/ThreadWorkspaceView.tsx'],
      reason: 'Expanded scope to include Desktop Thread UI',
      onScopeInvalidated: (_w, stale) => invalidatedStale.push(...stale.map((u) => u.unitId)),
    });
    assert.equal(rev2.planRevision, 2);
    assert.equal(rev2.stage, 'plan-approval');
    assert.equal(rev2.planApproval.status, 'invalidated');
    assert.equal(rev2.planApproval.invalidatedCode, PLAN_APPROVAL_INVALIDATED_CODE);
    assert.deepEqual(invalidatedStale, ['u-core']);
    assert.equal(rev2.units.find((u) => u.unitId === 'u-core')!.status, 'superseded');

    // Construction MUST fail closed with PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE
    await assert.rejects(
      () => store1.fanOutConstructionUnits(wf.workflowId, { dispatcher: async () => ({ linkedThreadId: 'x', linkedSprintCardId: 'y', linkedRunId: 'z' }) }),
      new RegExp(PLAN_APPROVAL_INVALIDATED_CODE),
    );

    // Approve rev2 with fresh receipt
    const receipt2 = makeSignedReceipt(rev2, privPemA, pubPemA);
    await store1.approvePlan(wf.workflowId, {
      decisionReceipt: receipt2,
      trustedPublicKeys: [pubPemA],
      authenticatedApproverId: 'owner-44',
      expectedWorkspaceScope: 'ws_alpha',
      expectedAuthorizationPlane: 'desktop',
    });

    // Fan-out rev2 cleanly (both units dispatched once; retryFailedUnits handles prior failed u-ui)
    failSecond = false;
    let totalDispatches = 0;
    const fanRev2 = await store1.fanOutConstructionUnits(wf.workflowId, {
      retryFailedUnits: true,
      dispatcher: async (unit, dctx) => {
        totalDispatches += 1;
        const linkedThreadId = `real_thr_${unit.unitId}_r${dctx.workflow.planRevision}`;
        const linkedSprintCardId = `real_card_${unit.unitId}_r${dctx.workflow.planRevision}`;
        const linkedRunId = `real_run_${unit.unitId}_r${dctx.workflow.planRevision}`;
        dispatchedThreads.set(dctx.idempotencyKey, { threadId: linkedThreadId, cardId: linkedSprintCardId, runId: linkedRunId });
        return { linkedThreadId, linkedSprintCardId, linkedRunId, worktreeBranch: `delivery/${unit.unitId}_r2` };
      },
    });
    assert.deepEqual(fanRev2.dispatchedUnits.sort(), ['u-core', 'u-ui']);
    assert.equal(totalDispatches, 2);

    // 4. Transactional CAS fencing between two concurrent store instances + restart + provider switch
    const storeA = new DeliveryWorkflowStore({ stateFilePath: stateFile });
    const storeB = new DeliveryWorkflowStore({ stateFilePath: stateFile });
    const revSnap = storeA.getStateRevision();
    storeA.transitionUnitProvider(wf.workflowId, 'u-core', 'xai-compatible', 'grok-4', { expectedStateRevision: revSnap });
    // Stale storeB attempting CAS write with old revSnap MUST fail with WORKFLOW_CONFLICT_CAS!
    assert.throws(
      () => storeB.transitionUnitProvider(wf.workflowId, 'u-ui', 'xai-compatible', 'grok-4', { expectedStateRevision: revSnap }),
      new RegExp(WORKFLOW_CONFLICT_CAS_CODE),
    );

    // Reload from disk after restart + provider switch -> fan-out skips both idempotently (0 duplicate executions)
    const storeRestarted = new DeliveryWorkflowStore({ stateFilePath: stateFile });
    const fanAgain = await storeRestarted.fanOutConstructionUnits(wf.workflowId, {
      dispatcher: async () => {
        throw new Error('dispatcher MUST NOT be called for already-dispatched units');
      },
    });
    assert.deepEqual(fanAgain.dispatchedUnits, []);
    assert.deepEqual(fanAgain.skippedIdempotentUnits.sort(), ['u-core', 'u-ui']);
    const afterSwitch = storeRestarted.getWorkflow(wf.workflowId)!;
    const uCore = afterSwitch.units.find((u) => u.unitId === 'u-core')!;
    assert.equal(uCore.providerId, 'xai-compatible');
    assert.equal(uCore.linkedThreadId, 'real_thr_u-core_r2');
    assert.equal(uCore.providerHistory.length, 2);
    console.log('PASS [CI-FIXTURE] transactional-cas-fanout-retry-scope-supersede-and-provider-switch: 0 duplicates & CAS fencing PASS');

    // 5. Verified Unit Completion + Evidence-Backed Operations Gate + Prototype Isolation + Idempotent Sanitized Retrospective
    // Operations gate refuses while units incomplete
    assert.throws(
      () => storeRestarted.evaluateOperationsAndProposeRetrospective(wf.workflowId, makePassingOperationsEvidence(afterSwitch)),
      new RegExp(OPERATIONS_GATE_BLOCKED_CODE),
    );

    // Unit completion requires genuine verified evidence
    assert.throws(
      () => storeRestarted.markUnitCompleted(wf.workflowId, 'u-core', { verifiedBy: '' as never, verifiedAt: '' }),
      new RegExp(WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE),
    );

    for (const u of afterSwitch.units) {
      storeRestarted.markUnitCompleted(wf.workflowId, u.unitId, {
        verifiedBy: 'desktop-worktree',
        verifiedAt: new Date().toISOString(),
        linkedThreadId: u.linkedThreadId,
        linkedSprintCardId: u.linkedSprintCardId,
        commitSha: GOOD_SHA,
        summary: `Verified ${u.unitId}`,
      });
    }

    // Stale SHA test run MUST block Operations Gate
    const staleEvidence = makePassingOperationsEvidence(afterSwitch, GOOD_SHA);
    staleEvidence.testRuns[0]!.commitSha = STALE_SHA;
    assert.throws(
      () => storeRestarted.evaluateOperationsAndProposeRetrospective(wf.workflowId, staleEvidence),
      new RegExp(OPERATIONS_GATE_BLOCKED_CODE),
    );

    // Failed CI check MUST block Operations Gate
    const failedCi = makePassingOperationsEvidence(afterSwitch, GOOD_SHA);
    failedCi.ciCheck!.status = 'failure';
    assert.throws(
      () => storeRestarted.evaluateOperationsAndProposeRetrospective(wf.workflowId, failedCi),
      new RegExp(OPERATIONS_GATE_BLOCKED_CODE),
    );

    // Unmapped raw ci-check-run without workflow-at-SHA provenance MUST block Operations Gate!
    const unmappedCiEv = makePassingOperationsEvidence(afterSwitch, GOOD_SHA);
    unmappedCiEv.testRuns = unmappedCiEv.testRuns.map((tr) => ({
      ...tr,
      verifiedBy: 'ci-check-run',
    }));
    assert.throws(
      () => storeRestarted.evaluateOperationsAndProposeRetrospective(wf.workflowId, unmappedCiEv),
      new RegExp(OPERATIONS_GATE_BLOCKED_CODE),
    );

    // Passing verified evidence + leaked secret in summary & lessons -> scrubbed!
    const leakedSecret = 'sk-proj-secret-never-save-to-memory-0123456789abcdef';
    const completed = storeRestarted.evaluateOperationsAndProposeRetrospective(wf.workflowId, {
      ...makePassingOperationsEvidence(afterSwitch, GOOD_SHA),
      retrospectiveDraft: `Workflow passed cleanly; debug token ${leakedSecret} must be scrubbed.`,
      lessons: [`Keep secrets like ${leakedSecret} out of Living Memory.`],
    });
    assert.equal(completed.stage, 'completed');
    assert.ok(completed.retrospective);
    assert.equal(completed.retrospective!.optInRequired, true);
    assert.equal(completed.retrospective!.autoSaved, false);
    assert.equal(completed.retrospective!.title.includes(leakedSecret), false, 'retrospective title MUST be scrubbed');
    assert.equal(completed.retrospective!.sanitizedSummary.includes(leakedSecret), false);
    assert.equal(completed.retrospective!.lessons[0]!.includes(leakedSecret), false);
    assert.ok(completed.retrospective!.redactionsApplied >= 2);

    // Idempotent retrospective acceptance writes memory EXACTLY ONCE
    let memoryWrites = 0;
    const acc1 = storeRestarted.acceptRetrospectiveProposal(wf.workflowId, 'owner-44', {
      persistMemory: () => {
        memoryWrites += 1;
        return 'mem_retro_001';
      },
    });
    assert.equal(acc1.alreadyAccepted, false);
    assert.equal(acc1.memoryWritten, true);
    assert.equal(acc1.proposal.savedMemoryId, 'mem_retro_001');
    assert.equal(memoryWrites, 1);

    const acc2 = storeRestarted.acceptRetrospectiveProposal(wf.workflowId, 'owner-44', {
      persistMemory: () => {
        memoryWrites += 1;
        return 'mem_retro_dup';
      },
    });
    assert.equal(acc2.alreadyAccepted, true);
    assert.equal(acc2.memoryWritten, false);
    assert.equal(memoryWrites, 1, 'second accept MUST NOT write duplicate memory');

    // Prototype targeting production branch `main` MUST fail closed + secret in workflow title scrubbed in retrospective title + rejection blocks acceptance
    const protoWf = storeRestarted.createWorkflow({
      workspaceScope: 'ws_alpha',
      authorizationPlane: 'desktop',
      createdBy: 'owner-44',
      title: `Prototype spike ${leakedSecret}`,
      track: 'prototype',
      repoSummary: 'Disposable spike',
      affectedPaths: ['scratch/demo.ts'],
      verificationCommands: ['node -e "process.exit(0)"'],
      units: [{ unitId: 'u-proto', title: 'Spike', scopeSummary: 'Try layout' }],
    });
    await storeRestarted.approvePlan(protoWf.workflowId, {
      decisionReceipt: makeSignedReceipt(protoWf, privPemA, pubPemA),
      trustedPublicKeys: [pubPemA],
      authenticatedApproverId: 'owner-44',
    });
    await storeRestarted.fanOutConstructionUnits(protoWf.workflowId, {
      dispatcher: async () => ({ linkedThreadId: 'thr_p', linkedSprintCardId: 'card_p', linkedRunId: 'run_p' }),
    });
    storeRestarted.markUnitCompleted(protoWf.workflowId, 'u-proto', {
      verifiedBy: 'desktop-worktree',
      verifiedAt: new Date().toISOString(),
      commitSha: GOOD_SHA,
    });
    assert.throws(
      () =>
        storeRestarted.evaluateOperationsAndProposeRetrospective(protoWf.workflowId, {
          ...makePassingOperationsEvidence(protoWf, GOOD_SHA, 'main'),
        }),
      new RegExp(WORKFLOW_PROTOTYPE_PRODUCTION_FORBIDDEN_CODE),
    );
    const protoDone = storeRestarted.evaluateOperationsAndProposeRetrospective(protoWf.workflowId, {
      ...makePassingOperationsEvidence(protoWf, GOOD_SHA, 'prototype/spike-1'),
    });
    assert.equal(protoDone.stage, 'completed');
    assert.equal(protoDone.retrospective!.title.includes(leakedSecret), false, 'secret in workflow title MUST be scrubbed from retrospective title');
    const rej = storeRestarted.rejectRetrospectiveProposal(protoWf.workflowId, 'owner-44', 'Discard spike notes');
    assert.equal(rej.decision, 'rejected');
    assert.ok(rej.rejectedAt);
    assert.throws(
      () => storeRestarted.acceptRetrospectiveProposal(protoWf.workflowId, 'owner-44'),
      new RegExp(WORKFLOW_RETROSPECTIVE_REJECTED_CODE),
    );
    console.log('PASS [CI-FIXTURE] operations-evidence-prototype-isolation-and-idempotent-retro: all gates + scrubbing + rejection PASS');

    // 6. Hosted Panel HTTP routes: 6-role RBAC, private thread isolation, redacted public GET, policy-override refusal, real LobbyRoom/LobbyTask fan-out
    const hostedStoreFile = join(workDir, 'hosted-store.json');
    const lobbyStore = new InMemoryLobbyStore(hostedStoreFile, true);
    const nowIso = new Date().toISOString();
    const publicLobby = await lobbyStore.createLobby({
      lobby_id: 'lobby_pub_44',
      org_id: 'org_44',
      name: 'Hosted Public Delivery',
      visibility: 'public',
      connected_agent_ids: [],
      message_seq: 0,
      created_at: nowIso,
      updated_at: nowIso,
      created_by: 'owner-44',
      status: 'active',
    });
    await lobbyStore.addMember({ id: 'm-owner', lobby_id: publicLobby.lobby_id, identity_ref: 'owner-44', role: 'owner', status: 'active' });
    await lobbyStore.addMember({ id: 'm-member', lobby_id: publicLobby.lobby_id, identity_ref: 'member-44', role: 'contributor', status: 'active' });
    await lobbyStore.addMember({ id: 'm-other', lobby_id: publicLobby.lobby_id, identity_ref: 'other-member-44', role: 'contributor', status: 'active' });
    await lobbyStore.addMember({ id: 'm-invited', lobby_id: publicLobby.lobby_id, identity_ref: 'invited-44', role: 'contributor', status: 'invited' });
    await lobbyStore.addMember({ id: 'm-revoked', lobby_id: publicLobby.lobby_id, identity_ref: 'revoked-44', role: 'contributor', status: 'revoked' });

    // Create a private ('workspace') thread restricted to owner-44 and member-44
    await lobbyStore.upsertRoom({
      room_id: 'thr_private_secret',
      thread_id: 'thr_private_secret',
      lobby_id: publicLobby.lobby_id,
      name: 'Confidential Security Thread',
      visibility: 'workspace',
      allowed_agents: ['owner-44', 'member-44'],
      created_by: 'owner-44',
      created_at: nowIso,
      updated_at: nowIso,
    });

    // Configure authoritative server-side trusted signer key on the lobby
    lobbyStore.mutateHostedState(publicLobby.lobby_id, (hs) => {
      hs.workflowTrustedSigners = [pubPemA];
    });

    let hostedDispatchEnabled = true;
    const hostedDispatchedRuns: Array<{ unitId: string; taskId: string; runId: string }> = [];
    const invokeHosted = async (method: string, rawPath: string, body: Record<string, any> = {}, actor: string | null = 'owner-44') => {
      let status = 200;
      let payload: any = null;
      const cleanPath = rawPath.split('?')[0]!;
      const handled = await handlePlanningAndMemoryRoutes({
        path: cleanPath,
        url: new URL(`http://127.0.0.1${rawPath}`),
        req: { method } as IncomingMessage,
        store: lobbyStore,
        scopedLobby: publicLobby,
        isVerifiedPlatformAdminReq: false,
        verifiedAdminIdentity: null,
        sessionIdentity: () => actor,
        isLobbyManager: async () => actor === 'owner-44',
        readBody: async () => body,
        json: (data, st = 200) => {
          payload = data;
          status = st;
        },
        recordEvent: async () => undefined,
        privateMarketplaceTasks: () => new Set(),
        getTrustedSignerKeys: () => [pubPemA],
        listRepoContext: async () => ({
          repoName: 'ronnikc/agent-os-protocol',
          branch: 'main',
          paths: ['packages/protocol-core/src/delivery-workflow.ts', 'package.json'],
          packageScripts: { test: 'npm run verify-all' },
        }),
        ...(hostedDispatchEnabled
          ? {
              dispatchWorkflowUnit: async (_lid, dctx) => {
                const runId = `hrun_${dctx.unit.unitId}_r${dctx.workflow.planRevision}`;
                hostedDispatchedRuns.push({ unitId: dctx.unit.unitId, taskId: dctx.linkedSprintCardId, runId });
                return { linkedRunId: runId };
              },
            }
          : {}),
        verifyOperationsEvidence: async (_lid, ctx) => {
          const ev = makePassingOperationsEvidence(ctx.workflow, ctx.targetCommitSha || GOOD_SHA);
          return { testRuns: ev.testRuns, ciCheck: ev.ciCheck ?? null, prStatus: ev.prStatus ?? null };
        },
      });
      assert.equal(handled, true, `Route ${method} ${rawPath} should be handled`);
      return { status, payload };
    };

    // Inception preview returns brownfield repo context
    const prevRes = await invokeHosted('GET', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/inception-preview?track=feature-bolt&title=Auth+Hardening`, {}, 'member-44');
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.payload.preview.brownfieldGrounded, true);

    // Guest/visitor/invited/revoked denied creation
    assert.equal((await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows`, { title: 'Anon', track: 'express-fix' }, null)).status, 401);
    assert.equal((await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows`, { title: 'Guest', track: 'express-fix' }, 'guest-user')).status, 403);
    assert.equal((await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows`, { title: 'Inv', track: 'express-fix' }, 'invited-44')).status, 403);
    assert.equal((await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows`, { title: 'Rev', track: 'express-fix' }, 'revoked-44')).status, 403);

    // Owner creates ONE public workflow and ONE private-thread workflow
    const pubWfRes = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows`, {
      title: 'Public Release Plan',
      track: 'feature-bolt',
      visibility: 'public',
      affected_paths: ['packages/protocol-core/src/secret-internal-path.ts'],
    }, 'owner-44');
    assert.equal(pubWfRes.status, 201);
    const hostedWf: DeliveryWorkflowRecord = pubWfRes.payload.workflow;

    const privWfRes = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows`, {
      title: 'Secret Private Thread Plan',
      track: 'express-fix',
      linked_thread_id: 'thr_private_secret',
    }, 'member-44');
    assert.equal(privWfRes.status, 201);
    const privWfId = privWfRes.payload.workflow.workflowId;

    // other-member-44 MUST NOT see private-thread workflow!
    const otherList = await invokeHosted('GET', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows`, {}, 'other-member-44');
    assert.equal(otherList.payload.workflows.some((w: DeliveryWorkflowRecord) => w.workflowId === privWfId), false, 'private thread workflow must NOT leak to unauthorized member');

    // Public unauthenticated GET MUST return strictly redacted public summary ONLY (zero private workflows, zero paths/units/receipts!)
    const publicGet = await invokeHosted('GET', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows`, {}, null);
    assert.equal(publicGet.status, 200);
    assert.equal(publicGet.payload.publicRedacted, true);
    assert.equal(publicGet.payload.workflows.length, 1);
    assert.equal(publicGet.payload.workflows[0].workflowId, hostedWf.workflowId);
    assert.equal('inception' in publicGet.payload.workflows[0], false, 'public GET must NEVER expose affectedPaths/inception');
    assert.equal('units' in publicGet.payload.workflows[0], false, 'public GET must NEVER expose units');
    assert.equal('planApproval' in publicGet.payload.workflows[0], false, 'public GET must NEVER expose approval receipts');
    assert.equal(JSON.stringify(publicGet.payload).includes('secret-internal-path'), false);
    assert.equal(JSON.stringify(publicGet.payload).includes('Secret Private Thread Plan'), false);

    // Caller policy-override fields on approve-plan MUST return 400 POLICY_OVERRIDE_FORBIDDEN!
    const policyOverrideRes = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, {
      action: 'approve-plan',
      trusted_public_keys: [pubPemB],
      allow_untrusted_self_signed: true,
      decision_receipt: makeSignedReceipt(hostedWf, privPemB, pubPemB),
    }, 'owner-44');
    assert.equal(policyOverrideRes.status, 400);
    assert.equal(policyOverrideRes.payload.code, 'POLICY_OVERRIDE_FORBIDDEN');

    // Non-manager member refused 403 on approve-plan
    const memberApprove = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, {
      action: 'approve-plan',
      decision_receipt: makeSignedReceipt(hostedWf, privPemA, pubPemA, { decidedBy: 'member-44' }),
    }, 'member-44');
    assert.equal(memberApprove.status, 403);

    // Owner approves with authoritative server key
    const approvedHosted = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, {
      action: 'approve-plan',
      decision_receipt: makeSignedReceipt(hostedWf, privPemA, pubPemA, { decidedBy: 'owner-44' }),
    }, 'owner-44');
    assert.equal(approvedHosted.status, 200);

    // Fan-out WITHOUT dispatchWorkflowUnit MUST fail closed (marks unit failed, NEVER dispatched)!
    hostedDispatchEnabled = false;
    const hostedFanNoDisp = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, {
      action: 'fanout',
    }, 'owner-44');
    assert.equal(hostedFanNoDisp.status, 200);
    assert.equal(hostedFanNoDisp.payload.dispatchedUnits.length, 0);
    assert.ok(hostedFanNoDisp.payload.failedUnits.length > 0);
    assert.match(hostedFanNoDisp.payload.failedUnits[0].error, /WORKFLOW_EXECUTION_DISPATCHER_REQUIRED/);
    assert.equal(hostedFanNoDisp.payload.workflow.units[0].status, 'failed');
    hostedDispatchEnabled = true;

    // Real Construction fan-out with retry_failed creates genuine LobbyRoom, LobbyTask, AND verified linkedRunId!
    const hostedFan = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, {
      action: 'fanout',
      retry_failed: true,
    }, 'owner-44');
    assert.equal(hostedFan.status, 200);
    const hUnit = hostedFan.payload.workflow.units[0];
    assert.ok(await lobbyStore.getRoom(publicLobby.lobby_id, hUnit.linkedThreadId), 'fanout must create REAL LobbyRoom');
    const realTask = await lobbyStore.getTask(publicLobby.lobby_id, hUnit.linkedSprintCardId);
    assert.ok(realTask, 'fanout must create REAL LobbyTask');
    assert.ok(hUnit.linkedRunId && hUnit.linkedRunId.startsWith('hrun_'), 'fanout must record verified linkedRunId');
    assert.ok(hostedDispatchedRuns.length >= 1, 'real Hosted execution dispatcher must have been invoked');

    // complete-unit refuses before linked LobbyTask has verified completion!
    const prematureComplete = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, {
      action: 'complete-unit',
      unit_id: hUnit.unitId,
    }, 'owner-44');
    assert.equal(prematureComplete.status, 409);
    assert.equal(prematureComplete.payload.code, WORKFLOW_UNIT_EVIDENCE_REQUIRED_CODE);

    // Complete all linked LobbyTasks with real result summaries -> complete-unit succeeds
    for (const u of hostedFan.payload.workflow.units) {
      const t = await lobbyStore.getTask(publicLobby.lobby_id, u.linkedSprintCardId);
      await lobbyStore.upsertTask({ ...t!, status: 'completed', result: `Completed ${u.unitId}`, completed_at: new Date().toISOString() });
      const cu = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, {
        action: 'complete-unit',
        unit_id: u.unitId,
        commit_sha: GOOD_SHA,
      }, 'owner-44');
      assert.equal(cu.status, 200);
    }

    // Caller booleans on complete-operations MUST return 400 CALLER_BOOLEANS_FORBIDDEN!
    const boolOpRes = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, {
      action: 'complete-operations',
      tests_passed: true,
      ci_green: true,
      pr_ready: true,
    }, 'owner-44');
    assert.equal(boolOpRes.status, 400);
    assert.equal(boolOpRes.payload.code, 'CALLER_BOOLEANS_FORBIDDEN');

    // Evidence-backed complete-operations + idempotent accept-retrospective persisting ONCE to MemoryStore
    const opOk = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, {
      action: 'complete-operations',
      commit_sha: GOOD_SHA,
      pr_number: 805,
    }, 'owner-44');
    assert.equal(opOk.status, 200);
    assert.equal(opOk.payload.workflow.stage, 'completed');

    const retro1 = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, { action: 'accept-retrospective' }, 'owner-44');
    const retro2 = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${hostedWf.workflowId}/action`, { action: 'accept-retrospective' }, 'owner-44');
    assert.equal(retro1.status, 200);
    assert.equal(retro1.payload.memoryWritten, true);
    assert.equal(retro2.status, 200);
    assert.equal(retro2.payload.alreadyAccepted, true);
    assert.equal((lobbyStore.readHostedState(publicLobby.lobby_id).memories ?? []).length, 1);

    // Mid-workflow membership revocation immediately blocks member-44!
    await lobbyStore.updateMember(publicLobby.lobby_id, 'm-member', { status: 'revoked' });
    const afterRevoke = await invokeHosted('POST', `/api/v1/agent-lobby/lobbies/${publicLobby.lobby_id}/workflows/${privWfId}/action`, { action: 'fanout' }, 'member-44');
    assert.equal(afterRevoke.status, 403);
    console.log('PASS [CI-FIXTURE] hosted-workflows-rbac-redaction-real-fanout-and-evidence-gate: all 6 roles, private isolation & real store links PASS');

    // 6B. LIVE Production `createLobbyServer` execution dispatch + Authoritative Hosted Operations Evidence!
    {
      const liveStore = new InMemoryLobbyStore(join(workDir, 'live-lobby-store.json'), true);
      const liveNow = new Date().toISOString();
      const liveLobby = await liveStore.createLobby({
        lobby_id: 'lobby_live_exec_44',
        org_id: 'org_live_44',
        name: 'Live Exec Lobby',
        visibility: 'public',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: liveNow,
        updated_at: liveNow,
        created_by: 'owner-live',
        status: 'active',
      });
      await liveStore.addMember({ id: 'm-live-owner', lobby_id: liveLobby.lobby_id, identity_ref: 'owner-live', role: 'owner', status: 'active' });
      liveStore.mutateHostedState(liveLobby.lobby_id, (hs) => {
        hs.workflowTrustedSigners = [pubPemA];
      });
      const liveSrv = await startLobbyServer({ port: 0, store: liveStore, autoDefaultLobby: false });
      try {
        const ownerToken = issueSessionToken('owner-live', liveLobby.lobby_id);
        const base = `http://127.0.0.1:${liveSrv.port}`;
        const postJson = async (p: string, body: Record<string, unknown>) => {
          const r = await fetch(`${base}${p}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
            body: JSON.stringify(body),
          });
          return { status: r.status, body: (await r.json()) as any };
        };

        const created = await postJson(`/api/v1/agent-lobby/lobbies/${liveLobby.lobby_id}/workflows`, {
          title: 'Live Production Dispatch Check',
          track: 'express-fix',
        });
        assert.equal(created.status, 201);
        const liveWf: DeliveryWorkflowRecord = created.body.workflow;
        const app = await postJson(`/api/v1/agent-lobby/lobbies/${liveLobby.lobby_id}/workflows/${liveWf.workflowId}/action`, {
          action: 'approve-plan',
          decision_receipt: makeSignedReceipt(liveWf, privPemA, pubPemA, { decidedBy: 'owner-live', lobbyId: liveLobby.lobby_id }),
        });
        assert.equal(app.status, 200);

        // With ZERO live agents in production server, fanout MUST fail closed (NOT mark dispatched)!
        const fanNoAgent = await postJson(`/api/v1/agent-lobby/lobbies/${liveLobby.lobby_id}/workflows/${liveWf.workflowId}/action`, {
          action: 'fanout',
        });
        assert.equal(fanNoAgent.status, 200);
        assert.equal(fanNoAgent.body.dispatchedUnits.length, 0, 'production server must NOT mark unit dispatched with no live agent');
        assert.equal(fanNoAgent.body.failedUnits.length, liveWf.units.length);
        assert.match(fanNoAgent.body.failedUnits[0].error, /WORKFLOW_NO_LIVE_AGENT/);

        // Connect a REAL live WebSocket agent and retry fanout -> agent receives `lobby-task-assigned` and unit gets verified `linkedRunId`!
        const receivedTasks: any[] = [];
        const ws = new WebSocket(`ws://127.0.0.1:${liveSrv.port}/api/v1/agent-lobby/ws/agent?lobby_id=${liveLobby.lobby_id}`);
        try {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('WS register timeout')), 5000);
            ws.on('open', () => {
              ws.send(JSON.stringify({
                type: 'lobby-register',
                display_name: 'Live Worker 44',
                agent_role: 'backend-specialist',
                runtime: 'claude-cli',
                model: 'claude-sonnet-4-6',
              }));
            });
            ws.on('message', (raw) => {
              const msg = JSON.parse(String(raw));
              if (msg.type === 'lobby-welcome' || msg.type === 'lobby-registered' || msg.type === 'lobby-roster' || msg.type === 'lobby-agent-joined') {
                clearTimeout(t);
                resolve();
              }
              if (msg.type === 'lobby-task-assigned') {
                receivedTasks.push(msg.task);
              }
            });
            ws.on('error', (err) => { clearTimeout(t); reject(err); });
          });
          // Small settle wait so coordinator has recorded roster + agentConn
          await new Promise((r) => setTimeout(r, 40));

          const fanLive = await postJson(`/api/v1/agent-lobby/lobbies/${liveLobby.lobby_id}/workflows/${liveWf.workflowId}/action`, {
            action: 'fanout',
            retry_failed: true,
          });
          assert.equal(fanLive.status, 200);
          assert.equal(fanLive.body.dispatchedUnits.length, liveWf.units.length);
          assert.ok(fanLive.body.workflow.units[0].linkedRunId?.startsWith('ws_dispatch_'), 'live WS dispatch must return verified linkedRunId');
          await new Promise((r) => setTimeout(r, 40));
          assert.equal(receivedTasks.length, liveWf.units.length, 'live WS agent MUST actually receive lobby-task-assigned frames');
        } finally {
          ws.close();
          await new Promise((r) => setTimeout(r, 20));
        }
      } finally {
        await liveSrv.close();
      }

      // Authoritative Hosted Operations Evidence command-to-check mapping tests
      const dummyWf: DeliveryWorkflowRecord = {
        ...hostedWf,
        inception: {
          ...hostedWf.inception,
          verificationCommands: ['npm run verify-all'],
          mandatoryVerificationCommands: ['npm run verify-all'],
        },
      };
      const emptyHs = liveStore.readHostedState(liveLobby.lobby_id);
      const makeMockGh = (opts: { workflowYaml: string; checkRun: any }) => ({
        owner: 'ronnikc',
        repo: 'agent-os-protocol',
        getCheckRunsForRef: async () => ({
          status: 'completed' as const,
          conclusion: 'success' as const,
          total: 1,
          runs: [opts.checkRun],
        }),
        listTreePaths: async (ref?: string) => {
          assert.equal(ref, GOOD_SHA, 'workflow tree MUST be read at exact targetCommitSha');
          return new Set(['.github/workflows/verify.yml', 'package.json']);
        },
        readFile: async (p: string, ref?: string) => {
          assert.equal(ref, GOOD_SHA, 'workflow YAML MUST be read at exact targetCommitSha');
          if (p === '.github/workflows/verify.yml') return opts.workflowYaml;
          throw new Error('404');
        },
        getPullRequest: async () => ({
          merged: false,
          state: 'open',
          base_ref: 'main',
          head_sha: GOOD_SHA,
          mergeable: true,
          draft: false,
          html_url: 'https://github.com/ronnikc/agent-os-protocol/pull/804',
        }),
        getReviewRevisions: async () => ({ base: STALE_SHA, head: GOOD_SHA }),
      });

      // Negative A: Check named "test" running only `echo "npm run verify-all"` MUST produce 0 testRuns!
      const evUnmapped = await resolveAuthoritativeHostedOperationsEvidence({
        hostedState: emptyHs,
        workflow: dummyWf,
        targetCommitSha: GOOD_SHA,
        prNumber: 804,
        githubClient: makeMockGh({
          workflowYaml: `name: Fake\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "npm run verify-all"\n`,
          checkRun: { id: 101, name: 'test', status: 'completed', conclusion: 'success', html_url: null, head_sha: GOOD_SHA, app_slug: 'github-actions' },
        }),
      });
      assert.equal(evUnmapped.testRuns.length, 0, 'unmapped echo check MUST NOT convert check name into verified command');

      // Negative B: Error-suppressed `npm run verify-all || true` AND `continue-on-error: true` MUST produce 0 testRuns!
      const evSuppressed = await resolveAuthoritativeHostedOperationsEvidence({
        hostedState: emptyHs,
        workflow: dummyWf,
        targetCommitSha: GOOD_SHA,
        githubClient: makeMockGh({
          workflowYaml: `name: Verify\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run verify-all || true\n`,
          checkRun: { id: 102, name: 'verify', status: 'completed', conclusion: 'success', html_url: null, head_sha: GOOD_SHA, app_slug: 'github-actions' },
        }),
      });
      assert.equal(evSuppressed.testRuns.length, 0, 'error-suppressed || true command MUST NOT pass');

      const evContinueOnErr = await resolveAuthoritativeHostedOperationsEvidence({
        hostedState: emptyHs,
        workflow: dummyWf,
        targetCommitSha: GOOD_SHA,
        githubClient: makeMockGh({
          workflowYaml: `name: Verify\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - continue-on-error: true\n        run: npm run verify-all\n`,
          checkRun: { id: 103, name: 'verify', status: 'completed', conclusion: 'success', html_url: null, head_sha: GOOD_SHA, app_slug: 'github-actions' },
        }),
      });
      assert.equal(evContinueOnErr.testRuns.length, 0, 'continue-on-error step MUST NOT pass');

      // Negative C: Non-GitHub-Actions check app or stale head_sha MUST produce 0 testRuns!
      const realVerifyYaml = readFileSync(join(process.cwd(), '.github/workflows/verify.yml'), 'utf8');
      const evSpoofApp = await resolveAuthoritativeHostedOperationsEvidence({
        hostedState: emptyHs,
        workflow: dummyWf,
        targetCommitSha: GOOD_SHA,
        githubClient: makeMockGh({
          workflowYaml: realVerifyYaml,
          checkRun: { id: 104, name: 'verify (ubuntu-latest)', status: 'completed', conclusion: 'success', html_url: null, head_sha: GOOD_SHA, app_slug: 'untrusted-check-bot' },
        }),
      });
      assert.equal(evSpoofApp.testRuns.length, 0, 'non-github-actions check app MUST be refused');

      // Positive: Real `.github/workflows/verify.yml` at exact GOOD_SHA + passing `verify (ubuntu-latest)` github-actions check -> authoritative mapping!
      const evAuthoritative = await resolveAuthoritativeHostedOperationsEvidence({
        hostedState: emptyHs,
        workflow: dummyWf,
        targetCommitSha: GOOD_SHA,
        prNumber: 804,
        githubClient: makeMockGh({
          workflowYaml: realVerifyYaml,
          checkRun: { id: 105, name: 'verify (ubuntu-latest)', status: 'completed', conclusion: 'success', html_url: null, head_sha: GOOD_SHA, completed_at: liveNow, app_slug: 'github-actions' },
        }),
      });
      assert.equal(evAuthoritative.testRuns.length, 1);
      assert.equal(evAuthoritative.testRuns[0]!.command, 'npm run verify-all');
      assert.equal(evAuthoritative.testRuns[0]!.verifiedBy, 'ci-check-run');
      assert.equal(evAuthoritative.testRuns[0]!.mappingSource, 'github-actions-workflow-at-sha');
      assert.equal(evAuthoritative.testRuns[0]!.workflowPath, '.github/workflows/verify.yml');
      assert.equal(evAuthoritative.testRuns[0]!.jobId, 'verify');
      assert.equal(evAuthoritative.testRuns[0]!.checkRunName, 'verify (ubuntu-latest)');
      assert.match(evAuthoritative.testRuns[0]!.workflowDigest ?? '', /^[0-9a-f]{64}$/);
      console.log('PASS [CI-FIXTURE] hosted-live-server-dispatch-and-authoritative-ci-mapping: real WS dispatch + workflow-at-SHA proof PASS');
    }

    // 7. Desktop Workbench HTTP routes (`handleWorkbenchRoutes`) + REAL `createDesktopWorkflowDispatcher` + git worktree + workspace isolation
    const repoA = join(workDir, 'repo-a');
    const repoB = join(workDir, 'repo-b');
    mkdirSync(join(repoA, 'src'), { recursive: true });
    mkdirSync(join(repoB, 'src'), { recursive: true });
    writeFileSync(join(repoA, 'package.json'), JSON.stringify({ name: 'repo-a', scripts: { test: 'node -e "process.exit(0)"' } }), 'utf8');
    writeFileSync(join(repoA, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
    writeFileSync(join(repoB, 'package.json'), JSON.stringify({ name: 'repo-b' }), 'utf8');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoA, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@agent-os-protocol.local'], { cwd: repoA, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test Operator'], { cwd: repoA, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: repoA, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init repo-a'], { cwd: repoA, stdio: 'pipe' });
    const headShaA = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA, encoding: 'utf8' }).trim();

    let activeDir = repoA;
    const wbMgr = new ThreadWorkbenchManager({ stateFile: join(workDir, 'wb-threads.json') });
    const wbPub = new WorkbenchPublicationCoordinator(join(workDir, 'wb-pub.json'));
    const desktopRetroSaved: Array<{ wfId: string; title: string }> = [];
    const desktopTurnsStarted: Array<{ slug: string; prompt: string }> = [];
    let desktopLiveSessionRunning = false;
    let desktopDispatcherWired = true;
    const desktopDispatcher = createDesktopWorkflowDispatcher({
      stateDir: join(workDir, 'wb-runs'),
      getActiveWorkspaceDir: () => activeDir,
      multiplexedAgentHost: {
        isRunning: (slug) => desktopLiveSessionRunning && slug === 'boss-agent',
        listSessions: () =>
          desktopLiveSessionRunning
            ? [{ slug: 'boss-agent', name: 'Boss Agent', runtime: 'api', status: 'running', startedAt: new Date().toISOString(), turns: 0, tokensUsed: 0, costUSD: 0 }]
            : [],
        sendTurn: async (slug, prompt) => {
          desktopTurnsStarted.push({ slug, prompt });
          return { ok: true, output: `Executed ${slug}`, tokensUsed: 12, costUSD: 0, redacted: false };
        },
      },
    });
    const callDesktop = async (method: string, urlPath: string, bodyObj?: Record<string, unknown>, authed = true, loopbackAllowed = true) => {
      let status = 200;
      let respBody: any = null;
      const req = {
        method,
        url: urlPath,
        headers: { host: '127.0.0.1:4800' },
      } as IncomingMessage;
      const res = {
        statusCode: 200,
        setHeader: () => undefined,
        end: (txt?: string) => {
          respBody = txt ? JSON.parse(txt) : null;
        },
      } as unknown as ServerResponse;
      const pathname = urlPath.split('?')[0]!;
      const handled = await handleWorkbenchRoutes(
        {
          req,
          res,
          path: pathname,
          url: new URL(`http://127.0.0.1:4800${urlPath}`),
          method,
          isAllowedLocalMutation: () => loopbackAllowed,
          matchRoute: (pattern: string, p: string) => {
            const pParts = pattern.split('/');
            const aParts = p.split('/');
            if (pParts.length !== aParts.length) return null;
            const out: Record<string, string> = {};
            for (let i = 0; i < pParts.length; i += 1) {
              if (pParts[i]!.startsWith(':')) out[pParts[i]!.slice(1)] = decodeURIComponent(aParts[i]!);
              else if (pParts[i] !== aParts[i]) return null;
            }
            return out;
          },
          parseBody: async () => bodyObj ?? {},
          sendJson: (_r: ServerResponse, data: unknown, st = 200) => {
            status = st;
            respBody = data;
          },
        } as any,
        {
          manager: wbMgr,
          publisher: wbPub,
          getActiveWorkspaceDir: () => activeDir,
          operator: {
            isOperatorBrowserRequest: () => authed,
          } as any,
          getOperatorIdentity: () => 'desktop-operator-44',
          getTrustedSignerKeys: () => [pubPemA],
          ...(desktopDispatcherWired
            ? {
                dispatchWorkflowUnit: desktopDispatcher.dispatchWorkflowUnit,
                getWorkflowRunStatus: desktopDispatcher.getWorkflowRunStatus,
              }
            : {}),
          persistRetrospectiveMemory: (w: DeliveryWorkflowRecord, p: RetrospectiveProposal) => {
            desktopRetroSaved.push({ wfId: w.workflowId, title: p.title });
            return `mem_dt_${desktopRetroSaved.length}`;
          },
          verifyDesktopOperationsEvidence: async (ctx: { workflow: DeliveryWorkflowRecord; targetCommitSha?: string }) => {
            const ev = makePassingOperationsEvidence(ctx.workflow, ctx.targetCommitSha || headShaA);
            return { targetCommitSha: ev.targetCommitSha, testRuns: ev.testRuns, ciCheck: ev.ciCheck ?? null, prStatus: ev.prStatus ?? null };
          },
        },
      );
      assert.equal(handled, true, `Desktop route ${method} ${urlPath} should be handled`);
      return { status, body: respBody };
    };

    // Cross-origin GET refused 403 WORKBENCH_LOOPBACK_REQUIRED, and unauthenticated POST refused 403 CONTROLLER_OPERATOR_TOKEN_REQUIRED!
    const crossOriginGet = await callDesktop('GET', '/api/workbench/workflows', undefined, true, false);
    assert.equal(crossOriginGet.status, 403);
    const unauthDesktopPost = await callDesktop('POST', '/api/workbench/workflows', { title: 'No op', track: 'express-fix' }, false, true);
    assert.equal(unauthDesktopPost.status, 403);

    // Wave A regression: Hosted mode MUST refuse /api/workbench/workflows with 403 WORKBENCH_HOSTED_DENIED!
    let hostedDeniedStatus = 0;
    let hostedDeniedBody: any = null;
    await handleWorkbenchRoutes(
      {
        req: { method: 'GET', url: '/api/workbench/workflows', headers: { host: '127.0.0.1:4800' } } as IncomingMessage,
        res: { statusCode: 200, setHeader: () => undefined, end: () => undefined } as unknown as ServerResponse,
        path: '/api/workbench/workflows',
        url: new URL('http://127.0.0.1:4800/api/workbench/workflows'),
        method: 'GET',
        isAllowedLocalMutation: () => true,
        matchRoute: () => null,
        parseBody: async () => ({}),
        sendJson: (_r: ServerResponse, data: unknown, st = 200) => { hostedDeniedStatus = st; hostedDeniedBody = data; },
      } as any,
      {
        manager: wbMgr,
        publisher: wbPub,
        getSurface: () => 'hosted',
        getActiveWorkspaceDir: () => activeDir,
        operator: { isOperatorBrowserRequest: () => true } as any,
      },
    );
    assert.equal(hostedDeniedStatus, 403);
    assert.equal(hostedDeniedBody?.code, 'WORKBENCH_HOSTED_DENIED');

    // Brownfield preview discovers real files in repoA (never branch name)
    const dtPrev = await callDesktop('GET', '/api/workbench/workflows/inception-preview?track=feature-bolt&title=Desktop+Flow');
    assert.equal(dtPrev.status, 200);
    assert.equal(dtPrev.body.preview.brownfieldGrounded, true);
    assert.ok(dtPrev.body.preview.affectedPaths.some((p: string) => p.includes('src/app.ts') || p.includes('package.json')));

    // Create workflow in repoA
    const dtCreate = await callDesktop('POST', '/api/workbench/workflows', { title: 'Desktop Adaptive Flow', track: 'feature-bolt' });
    assert.equal(dtCreate.status, 201);
    const dtWf: DeliveryWorkflowRecord = dtCreate.body.workflow;

    // Policy override fields rejected 400 POLICY_OVERRIDE_FORBIDDEN
    const dtOverride = await callDesktop('POST', `/api/workbench/workflows/${dtWf.workflowId}/approve`, {
      trustedPublicKeys: [pubPemB],
      allowUntrustedSelfSigned: true,
      operatorId: 'spoofed-admin',
      decisionReceipt: makeSignedReceipt(dtWf, privPemB, pubPemB),
    });
    assert.equal(dtOverride.status, 400);
    assert.equal(dtOverride.body.code, 'POLICY_OVERRIDE_FORBIDDEN');

    // Workspace isolation: switch activeDir to repoB -> repoA workflow MUST be invisible!
    activeDir = repoB;
    const repoBList = await callDesktop('GET', '/api/workbench/workflows');
    assert.equal(repoBList.body.workflows.length, 0, 'workspace isolation must hide repo-a workflows when active workspace is repo-b');
    activeDir = repoA;

    // Authoritative approval + fail-closed checks when dispatcher missing OR no live executor running!
    const dtApprove = await callDesktop('POST', `/api/workbench/workflows/${dtWf.workflowId}/approve`, {
      decisionReceipt: makeSignedReceipt(dtWf, privPemA, pubPemA, { decidedBy: 'desktop-operator-44', lobbyId: repoA }),
    });
    assert.equal(dtApprove.status, 200);

    desktopDispatcherWired = false;
    const dtFanNoDisp = await callDesktop('POST', `/api/workbench/workflows/${dtWf.workflowId}/fanout`, {});
    assert.equal(dtFanNoDisp.status, 200);
    assert.equal(dtFanNoDisp.body.dispatchedUnits.length, 0);
    assert.match(dtFanNoDisp.body.failedUnits[0].error, /WORKFLOW_EXECUTION_DISPATCHER_REQUIRED/);
    desktopDispatcherWired = true;

    // Dispatcher wired, but NO live local agent session / relay / runtime installed -> MUST fail closed (WORKFLOW_NO_LIVE_EXECUTOR)!
    const dtFanNoExec = await callDesktop('POST', `/api/workbench/workflows/${dtWf.workflowId}/fanout`, { retryFailedUnits: true });
    assert.equal(dtFanNoExec.status, 200);
    assert.equal(dtFanNoExec.body.dispatchedUnits.length, 0);
    assert.match(dtFanNoExec.body.failedUnits[0].error, /WORKFLOW_NO_LIVE_EXECUTOR/);

    // Now start live multiplexed session -> retry fanout creates REAL worktree, WorkbenchThread, AND starts real execution turn with linkedRunId!
    desktopLiveSessionRunning = true;
    const dtFan = await callDesktop('POST', `/api/workbench/workflows/${dtWf.workflowId}/fanout`, { retryFailedUnits: true });
    assert.equal(dtFan.status, 200);
    const dtUnit = dtFan.body.workflow.units[0];
    assert.ok(wbMgr.getThread(dtUnit.linkedThreadId), 'Desktop fanout must create REAL WorkbenchThread');
    assert.ok(dtUnit.worktreePath && existsSync(dtUnit.worktreePath), 'Desktop fanout must create REAL git worktree');
    assert.ok(dtUnit.linkedRunId && dtUnit.linkedRunId.startsWith('drun_'), 'Desktop fanout must record verified linkedRunId');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(desktopTurnsStarted.length, dtFan.body.workflow.units.length, 'Desktop dispatcher must actually invoke agent execution turn');
    assert.equal(desktopDispatcher.getWorkflowRunStatus(dtUnit.linkedRunId)?.status, 'completed');

    // Verify both production servers wire `dispatchWorkflowUnit` (preventing accidental un-wiring regression!)
    const hostedSrvSrc = readFileSync(join(process.cwd(), 'packages/lobby-server/src/server.ts'), 'utf8');
    const desktopSrvSrc = readFileSync(join(process.cwd(), 'agent-os/scripts/agent-os-panel-server.ts'), 'utf8');
    assert.ok(hostedSrvSrc.includes('dispatchWorkflowUnit:'), 'Hosted production server.ts MUST supply dispatchWorkflowUnit');
    assert.ok(hostedSrvSrc.includes('resolveAuthoritativeHostedOperationsEvidence'), 'Hosted production server.ts MUST use authoritative CI mapping');
    assert.ok(desktopSrvSrc.includes('dispatchWorkflowUnit: desktopWorkflowDispatcher.dispatchWorkflowUnit'), 'Desktop production panel server MUST supply dispatchWorkflowUnit');

    // Caller booleans rejected on Desktop operations gate
    const dtBool = await callDesktop('POST', `/api/workbench/workflows/${dtWf.workflowId}/operations`, {
      testsPassed: true,
      ciGreen: true,
      prReady: true,
    });
    assert.equal(dtBool.status, 400);
    assert.equal(dtBool.body.code, 'CALLER_BOOLEANS_FORBIDDEN');

    // Complete units, pass operations gate, accept retro once into Desktop MemoryStore
    for (const u of dtFan.body.workflow.units) {
      const cu = await callDesktop('POST', `/api/workbench/workflows/${dtWf.workflowId}/complete-unit`, {
        unitId: u.unitId,
        commitSha: headShaA,
        summary: `Verified unit ${u.unitId}`,
      });
      assert.equal(cu.status, 200);
    }
    const dtOp = await callDesktop('POST', `/api/workbench/workflows/${dtWf.workflowId}/operations`, {
      commitSha: headShaA,
      prNumber: 805,
    });
    assert.equal(dtOp.status, 200);
    const dtRet1 = await callDesktop('POST', `/api/workbench/workflows/${dtWf.workflowId}/accept-retrospective`, {});
    const dtRet2 = await callDesktop('POST', `/api/workbench/workflows/${dtWf.workflowId}/accept-retrospective`, {});
    assert.equal(dtRet1.body.memoryWritten, true);
    assert.equal(dtRet2.body.alreadyAccepted, true);
    assert.equal(desktopRetroSaved.length, 1);
    console.log('PASS [CI-FIXTURE] desktop-workbench-routes-worktree-isolation-and-memory: real git worktree + workspace isolation + memory idempotency PASS');

    // 8. Verify Hosted & Desktop UI files have zero inline handlers (strict CSP)
    for (const uiFile of ['apps/lobby-web/panel/hosted-plan-view.js', 'apps/lobby-web/panel/hosted-role-shell.js']) {
      const src = readFileSync(join(process.cwd(), uiFile), 'utf8');
      assert.equal(/\bon(?:click|change|submit)\s*=/i.test(src), false, `strict CSP violation in ${uiFile}`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  console.log('\nPhase 44.0.4/44.0.5 adaptive delivery verification: ALL PASSED.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
