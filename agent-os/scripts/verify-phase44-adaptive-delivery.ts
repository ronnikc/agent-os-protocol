// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 44 Sprint 44.0.4 Verification Suite (`verify-phase44-adaptive-delivery.ts`).
 *
 * Verifies:
 *  - All 4 delivery tracks (`express-fix`, `prototype`, `feature-bolt`, `production-release`).
 *  - Inception Brief creation + atomic persistence in `agent-os/workflow-state.json` + restart recovery.
 *  - Cryptographic Ed25519 `DecisionReceipt` Plan Approval Gate.
 *  - Automatic plan-approval invalidation (`PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE`) on ANY
 *    scope change after approval, blocking Construction until fresh authorization.
 *  - Idempotent Construction unit fan-out into linked Threads/worktrees & Sprint cards surviving
 *    process restart AND mid-workflow provider transitions with ZERO duplicate execution.
 *  - Operations gate failing closed (`OPERATIONS_GATE_BLOCKED`) until tests/CI/PR checks pass.
 *  - Explicit opt-in, secret-scrubbed Living Memory retrospective proposal (never auto-saved).
 *  - Hosted Panel HTTP routes (`/workflows` + `/workflows/:wfId/action`) & RBAC checks.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DELIVERY_TRACKS,
  DeliveryWorkflowError,
  DeliveryWorkflowStore,
  OPERATIONS_GATE_BLOCKED_CODE,
  PLAN_APPROVAL_INVALIDATED_CODE,
  PLAN_APPROVAL_REQUIRED_CODE,
  computeWorkflowPlanApprovalTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';
import { handlePlanningAndMemoryRoutes } from '../../packages/lobby-server/src/routes/planning-memory-routes.js';

async function main(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'aos-p44-wf-'));
  const stateFile = join(workDir, 'agent-os', 'workflow-state.json');

  try {
    // 1. All 4 delivery tracks defined & validated
    assert.deepEqual(Object.keys(DELIVERY_TRACKS).sort(), [
      'express-fix',
      'feature-bolt',
      'production-release',
      'prototype',
    ]);
    assert.equal(DELIVERY_TRACKS.prototype.productionEligible, false);
    assert.equal(DELIVERY_TRACKS['production-release'].requiresCiGreen, true);
    assert.equal(DELIVERY_TRACKS['express-fix'].requiresTestsPassed, true);

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const store1 = new DeliveryWorkflowStore({ stateFilePath: stateFile });
    const wf = store1.createWorkflow({
      title: 'Ship Adaptive Delivery Workflow',
      track: 'production-release',
      linkedPhaseId: 'phase-44',
      repoSummary: 'Brownfield monorepo adding adaptive delivery tracks.',
      affectedPaths: ['packages/protocol-core/src/delivery-workflow.ts'],
      risks: ['Ensure zero duplicate execution across restarts'],
      verificationCommands: ['npm run verify-phase44-adaptive-delivery'],
      units: [
        { unitId: 'u-core', title: 'Core engine', scopeSummary: 'Implement workflow state machine', providerId: 'antigravity-agy', modelId: 'gemini-4-neon' },
        { unitId: 'u-ui', title: 'Panel UI', scopeSummary: 'Wire track selector', providerId: 'meta-muse-compatible', modelId: 'muse-spark-1.3' },
      ],
    });
    assert.equal(wf.planRevision, 1);
    assert.equal(wf.stage, 'plan-approval');
    assert.ok(existsSync(stateFile), 'atomic agent-os/workflow-state.json persisted');

    // 2. Construction blocked before Plan Approval receipt
    assert.throws(() => store1.fanOutConstructionUnits(wf.workflowId), new RegExp(PLAN_APPROVAL_REQUIRED_CODE));

    // Approve planRevision 1 with cryptographic DecisionReceipt
    const td1 = computeWorkflowPlanApprovalTermsDigest(wf);
    const receipt1 = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: 'req_wf_rev1',
        lobby_id: 'local',
        decision: 'approved',
        agent_id: 'boss-agent',
        decided_by: 'owner-44',
        decided_at: new Date().toISOString(),
        terms_digest: td1,
      },
      { privateKey: privPem, publicKey: pubPem, signerId: 'owner-44' },
    );
    const approved1 = await store1.approvePlan(wf.workflowId, {
      decisionReceipt: receipt1,
      trustedPublicKeys: [pubPem],
    });
    assert.equal(approved1.planApproval.status, 'approved');
    assert.equal(approved1.stage, 'construction');
    console.log('PASS [CI-FIXTURE] delivery-inception-and-plan-approval-receipt: rev 1 approved with Ed25519 receipt');

    // 3. Scope change AUTOMATICALLY invalidates prior plan approval (PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE)
    const rev2 = store1.updatePlanScope(wf.workflowId, {
      affectedPaths: ['packages/protocol-core/src/delivery-workflow.ts', 'apps/workbench-ui/src/views/ThreadWorkspaceView.tsx'],
      reason: 'Expanded scope to include Desktop Thread UI',
    });
    assert.equal(rev2.planRevision, 2);
    assert.equal(rev2.stage, 'plan-approval');
    assert.equal(rev2.planApproval.status, 'invalidated');
    assert.equal(rev2.planApproval.invalidatedCode, PLAN_APPROVAL_INVALIDATED_CODE);

    // Construction MUST fail closed with PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE until fresh approval!
    assert.throws(() => store1.fanOutConstructionUnits(wf.workflowId), new RegExp(PLAN_APPROVAL_INVALIDATED_CODE));

    // Reusing rev1 receipt for rev2 MUST fail (terms_digest mismatch)!
    await assert.rejects(
      () => store1.approvePlan(wf.workflowId, { decisionReceipt: receipt1, trustedPublicKeys: [pubPem] }),
      /INVALID_DECISION_RECEIPT/,
    );

    // Fresh receipt for rev2 succeeds
    const td2 = computeWorkflowPlanApprovalTermsDigest(rev2);
    const receipt2 = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: 'req_wf_rev2',
        lobby_id: 'local',
        decision: 'approved',
        agent_id: 'boss-agent',
        decided_by: 'owner-44',
        decided_at: new Date().toISOString(),
        terms_digest: td2,
      },
      { privateKey: privPem, publicKey: pubPem, signerId: 'owner-44' },
    );
    await store1.approvePlan(wf.workflowId, { decisionReceipt: receipt2, trustedPublicKeys: [pubPem] });
    console.log('PASS [CI-FIXTURE] scope-change-invalidates-plan-approval: PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE + fresh receipt verified');

    // 4. Idempotent Construction fan-out surviving restart + mid-workflow provider transition (0 duplicate executions)
    const fan1 = store1.fanOutConstructionUnits(wf.workflowId);
    assert.deepEqual(fan1.dispatchedUnits, ['u-core', 'u-ui']);
    assert.deepEqual(fan1.skippedIdempotentUnits, []);

    // Simulate process restart by instantiating fresh DeliveryWorkflowStore from workflow-state.json
    const storeRestarted = new DeliveryWorkflowStore({ stateFilePath: stateFile });
    // Transition u-core from antigravity-agy -> xai-compatible mid-workflow
    storeRestarted.transitionUnitProvider(wf.workflowId, 'u-core', 'xai-compatible', 'grok-4');
    // Re-run fan-out after restart & provider switch -> ZERO duplicate dispatches!
    const fan2 = storeRestarted.fanOutConstructionUnits(wf.workflowId);
    assert.deepEqual(fan2.dispatchedUnits, []);
    assert.deepEqual(fan2.skippedIdempotentUnits, ['u-core', 'u-ui']);
    const afterRestart = storeRestarted.getWorkflow(wf.workflowId)!;
    assert.equal(afterRestart.units[0]!.dispatchCount, 1);
    assert.equal(afterRestart.units[0]!.providerHistory.length, 2);
    console.log('PASS [CI-FIXTURE] idempotent-fanout-restart-and-provider-transition: 0 duplicate executions across restart + provider switch');

    // 5. Operations gate fails closed on incomplete units or failing tests/CI; sanitized opt-in retrospective
    assert.throws(
      () =>
        storeRestarted.evaluateOperationsAndProposeRetrospective(wf.workflowId, {
          testsPassed: true,
          ciGreen: true,
          prReady: true,
        }),
      new RegExp(OPERATIONS_GATE_BLOCKED_CODE),
    );

    storeRestarted.markUnitStatus(wf.workflowId, 'u-core', 'completed');
    storeRestarted.markUnitStatus(wf.workflowId, 'u-ui', 'completed');
    assert.throws(
      () =>
        storeRestarted.evaluateOperationsAndProposeRetrospective(wf.workflowId, {
          testsPassed: true,
          ciGreen: false,
          prReady: true,
        }),
      new RegExp(OPERATIONS_GATE_BLOCKED_CODE),
    );

    const leakedSecret = 'sk-proj-secret-never-save-to-memory-0123456789abcdef';
    const completed = storeRestarted.evaluateOperationsAndProposeRetrospective(wf.workflowId, {
      testsPassed: true,
      ciGreen: true,
      prReady: true,
      prUrl: 'https://github.com/ronnikc/agent-os-protocol/pull/803',
      commitSha: 'deadbeef',
      retrospectiveDraft: `Workflow passed cleanly; debug token ${leakedSecret} must be scrubbed.`,
      lessons: [`Keep secrets like ${leakedSecret} out of Living Memory.`],
    });
    assert.equal(completed.stage, 'completed');
    assert.ok(completed.retrospective);
    assert.equal(completed.retrospective!.optInRequired, true);
    assert.equal(completed.retrospective!.autoSaved, false);
    assert.equal(completed.retrospective!.accepted, false);
    assert.equal(completed.retrospective!.sanitizedSummary.includes(leakedSecret), false);
    assert.equal(completed.retrospective!.lessons[0]!.includes(leakedSecret), false);
    assert.ok(completed.retrospective!.redactionsApplied >= 2);

    const acceptedRetro = storeRestarted.acceptRetrospectiveProposal(wf.workflowId, 'owner-44');
    assert.equal(acceptedRetro.accepted, true);
    assert.equal(acceptedRetro.acceptedBy, 'owner-44');
    console.log('PASS [CI-FIXTURE] operations-gate-and-optin-sanitized-retrospective: fail-closed gate + scrubbed opt-in retrospective PASS');

    // 6. Hosted Panel HTTP routes + RBAC verification
    const hostedStoreFile = join(workDir, 'hosted-store.json');
    const lobbyStore = new InMemoryLobbyStore(hostedStoreFile, true);
    const nowIso = new Date().toISOString();
    const lobby = await lobbyStore.createLobby({
      lobby_id: 'lobby_wf_44',
      org_id: 'org_44',
      name: 'Hosted Delivery Test',
      visibility: 'private',
      connected_agent_ids: [],
      message_seq: 0,
      created_at: nowIso,
      updated_at: nowIso,
      created_by: 'owner-44',
      status: 'active',
    });
    await lobbyStore.addMember({
      id: 'm-owner',
      lobby_id: lobby.lobby_id,
      identity_ref: 'owner-44',
      role: 'owner',
      status: 'active',
    });

    const invokeRoute = async (method: string, path: string, body: Record<string, any> = {}, actor: string | null = 'owner-44') => {
      let status = 200;
      let payload: any = null;
      const handled = await handlePlanningAndMemoryRoutes({
        path,
        url: new URL(`http://127.0.0.1${path}`),
        req: { method } as IncomingMessage,
        store: lobbyStore,
        scopedLobby: lobby,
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
      });
      assert.equal(handled, true, `Route ${method} ${path} should be handled`);
      return { status, payload };
    };

    // Unauthenticated visitor denied 401 on private lobby
    const anonGet = await invokeRoute('GET', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/workflows`, {}, null);
    assert.equal(anonGet.status, 401);

    // Owner creates express-fix workflow
    const createdRes = await invokeRoute('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/workflows`, {
      title: 'Hotfix parser edge case',
      track: 'express-fix',
      repo_summary: 'Fix edge case in parser',
      affected_paths: ['packages/protocol-core/src/parser.ts'],
    });
    assert.equal(createdRes.status, 201);
    const hostedWfId = createdRes.payload.workflow.workflowId;

    const listRes = await invokeRoute('GET', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/workflows`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.payload.tracks.length, 4);
    assert.equal(listRes.payload.workflows.length, 1);

    // Verify Hosted workflow action rejects fanout before plan approval
    const blockedFanout = await invokeRoute('POST', `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/workflows/${hostedWfId}/action`, {
      action: 'fanout',
    });
    assert.equal(blockedFanout.status, 409);
    assert.equal(blockedFanout.payload.code, PLAN_APPROVAL_REQUIRED_CODE);
    console.log('PASS [CI-FIXTURE] hosted-workflows-routes-and-rbac: create/list/RBAC/plan-approval gate PASS');

    // Verify Hosted UI file has zero inline handlers / CSP violations
    const planViewSrc = readFileSync(join(process.cwd(), 'apps/lobby-web/panel/hosted-plan-view.js'), 'utf8');
    assert.ok(planViewSrc.includes('Adaptive Delivery Workflows'));
    assert.equal(/\bon(?:click|change|submit)\s*=/i.test(planViewSrc), false, 'strict CSP: zero inline event handlers');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  console.log('\nPhase 44.0.4 adaptive delivery verification: ALL PASSED.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
