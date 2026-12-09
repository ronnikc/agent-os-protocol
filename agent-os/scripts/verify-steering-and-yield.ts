// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 21.3.0 (`AO-21D`) Verification Gate:
 * Live Mid-Turn Steering, Cooperative Human Yield & Worker Boundaries
 *
 * Proves deterministically offline:
 *  1. `< 100 ms` cooperative HUMAN_INPUT_YIELD on human_pointer & human_file_claim aborts
 *     in-flight work, runs uncommitted mutation rollback callbacks, checkpoints state, and
 *     resumes cleanly via resumeTaskRun().
 *  2. Live mid-turn steerTaskRun() (`steer`, `narrow_scope`, `pause_after_step`, `abort_step`)
 *     attenuates actions/spend/placeScopes, fails closed on any widening attempt
 *     (`STEERING_SCOPE_WIDENING_FORBIDDEN`), maintains a valid SHA-256 audit hash chain, and
 *     exports cleanly into `.agent-os-audit.json` (`verifyGovernanceAuditBundle`).
 *  3. EnvironmentWorkerBoundary enforces typed `placeScopes` (`workspace`, `browser`,
 *     `desktop-surface`), blocks unauthorized places (`WORKER_PLACE_SCOPE_DENIED`), blocks
 *     dispatches while yielded (`HUMAN_INPUT_YIELD`), and respects live scope narrowing.
 */

import assert from 'node:assert/strict';
import {
  COOPERATIVE_YIELD_BUDGET_MS,
  EnvironmentWorkerBoundary,
  exportGovernanceAuditBundle,
  HUMAN_INPUT_YIELD_CODE,
  STEERING_SCOPE_WIDENING_FORBIDDEN_CODE,
  TaskRunCoordinator,
  verifyGovernanceAuditBundle,
  WORKER_PLACE_SCOPE_DENIED_CODE,
} from '../../packages/protocol-core/src/index.js';

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function main(): Promise<void> {
  console.log('\nSprint 21.3.0 — Live Mid-Turn Steering, Cooperative Yield & Worker Boundaries\n');

  await check('1. Cooperative HUMAN_INPUT_YIELD (<100ms), rollback, checkpoint & clean resume', () => {
    const coord = new TaskRunCoordinator({
      runId: 'run_yield_demo',
      agentId: 'frontend-agent',
      initialScope: {
        allowedActions: ['workspace:read', 'workspace:write', 'browser:click'],
        maxSpendUsd: 10,
        placeScopes: ['workspace', 'browser'],
      },
    });

    const sig = coord.startRun(2);
    assert.equal(coord.getState(), 'running');
    assert.equal(sig.aborted, false);

    const rollbackEvents: string[] = [];
    coord.registerRollback(() => rollbackEvents.push('discard-draft-file-buffer'));
    coord.registerRollback(() => rollbackEvents.push('release-browser-focus'));

    const yieldRes = coord.signalHumanInput({
      surface: 'browser',
      kind: 'human_pointer',
      actor: 'did:human:operator',
      targetRef: 'https://localhost:3000/checkout',
    });

    assert.equal(yieldRes.code, HUMAN_INPUT_YIELD_CODE);
    assert.equal(yieldRes.yielded, true);
    assert.equal(yieldRes.withinBudget, true);
    assert.ok(
      yieldRes.yieldLatencyMs < COOPERATIVE_YIELD_BUDGET_MS,
      `Expected < ${COOPERATIVE_YIELD_BUDGET_MS}ms yield latency, got ${yieldRes.yieldLatencyMs}ms`,
    );
    assert.equal(sig.aborted, true, 'Active run AbortSignal must fire immediately on yield');
    assert.deepEqual(rollbackEvents, ['release-browser-focus', 'discard-draft-file-buffer']);
    assert.equal(yieldRes.checkpoint.pendingRollbacksExecuted, 2);
    assert.equal(yieldRes.checkpoint.stepIndex, 2);
    assert.equal(coord.getState(), 'yielded_to_human');

    const resumeRes = coord.resumeTaskRun('did:human:operator', 'Form edited manually; continue.');
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.state, 'running');
    assert.equal(coord.getAbortSignal().aborted, false);

    // Also test workspace file-claim yield
    const fileYield = coord.signalHumanInput({
      surface: 'workspace',
      kind: 'human_file_claim',
      targetRef: 'src/app.ts',
    });
    assert.equal(fileYield.code, HUMAN_INPUT_YIELD_CODE);
    assert.equal(fileYield.withinBudget, true);
    assert.equal(coord.getCheckpoints().length, 2);
  });

  await check('2. Live mid-turn steering, fail-closed widening guard & .agent-os-audit.json chain', () => {
    const coord = new TaskRunCoordinator({
      runId: 'run_steer_demo',
      agentId: 'backend-agent',
      lobbyId: 'lobby_steering_test',
      initialScope: {
        allowedActions: ['workspace:read', 'workspace:write', 'git:diff'],
        maxSpendUsd: 25,
        placeScopes: ['workspace', 'browser'],
      },
    });
    coord.startRun(1);

    // Valid steer + narrow_scope
    const narrowed = coord.steerTaskRun({
      mode: 'narrow_scope',
      operatorDid: 'did:human:ronni',
      instruction: 'Read-only diff inspection only; drop browser access and cap spend at $5',
      narrowedActions: ['workspace:read', 'git:diff'],
      narrowedMaxSpendUsd: 5,
      narrowedPlaceScopes: ['workspace'],
    });
    assert.equal(narrowed.ok, true);
    assert.deepEqual(narrowed.effectiveScope.allowedActions, ['workspace:read', 'git:diff']);
    assert.equal(narrowed.effectiveScope.maxSpendUsd, 5);
    assert.deepEqual(narrowed.effectiveScope.placeScopes, ['workspace']);

    // Widening actions -> fail closed
    const widenAction = coord.steerTaskRun({
      mode: 'narrow_scope',
      operatorDid: 'did:human:ronni',
      narrowedActions: ['workspace:read', 'workspace:delete_all'],
    });
    assert.equal(widenAction.ok, false);
    assert.equal(widenAction.code, STEERING_SCOPE_WIDENING_FORBIDDEN_CODE);

    // Widening spend -> fail closed
    const widenSpend = coord.steerTaskRun({
      mode: 'narrow_scope',
      operatorDid: 'did:human:ronni',
      narrowedMaxSpendUsd: 100,
    });
    assert.equal(widenSpend.ok, false);
    assert.equal(widenSpend.code, STEERING_SCOPE_WIDENING_FORBIDDEN_CODE);

    // Widening placeScopes -> fail closed
    const widenPlace = coord.steerTaskRun({
      mode: 'narrow_scope',
      operatorDid: 'did:human:ronni',
      narrowedPlaceScopes: ['workspace', 'desktop-surface'],
    });
    assert.equal(widenPlace.ok, false);
    assert.equal(widenPlace.code, STEERING_SCOPE_WIDENING_FORBIDDEN_CODE);

    // abort_step rolls back & pauses cleanly
    let abortedRollbackRan = false;
    coord.registerRollback(() => {
      abortedRollbackRan = true;
    });
    const abortStep = coord.steerTaskRun({
      mode: 'abort_step',
      operatorDid: 'did:human:ronni',
      instruction: 'Stop current step and await review',
    });
    assert.equal(abortStep.ok, true);
    assert.equal(abortedRollbackRan, true);
    assert.equal(coord.getState(), 'paused');

    const chainVerify = coord.verifySteeringAuditChain();
    assert.equal(chainVerify.valid, true, `Chain errors: ${chainVerify.errors.join('; ')}`);

    // Export into canonical tamper-evident GovernanceAuditBundle (.agent-os-audit.json)
    const bundle = exportGovernanceAuditBundle({
      workspaceName: 'steering-verify-ws',
      lobbyId: 'lobby_steering_test',
      events: coord.exportLobbyAuditEvents(),
      decisionReceipts: [],
      mandateSummaries: [],
      paymentReceipts: [],
    });
    const bundleCheck = verifyGovernanceAuditBundle(bundle);
    assert.equal(bundleCheck.valid, true, `Audit bundle invalid: ${bundleCheck.errors.join('; ')}`);
    assert.equal(bundle.chain.length, coord.getAuditChain().length);
  });

  await check('3. EnvironmentWorkerBoundary enforces placeScopes, yield freeze & live narrowing', async () => {
    const coord = new TaskRunCoordinator({
      runId: 'run_worker_boundary',
      agentId: 'ops-controller',
      initialScope: {
        allowedActions: ['workspace:read', 'browser:inspect'],
        maxSpendUsd: 10,
        placeScopes: ['workspace', 'browser'],
      },
    });
    coord.startRun(0);

    const boundary = new EnvironmentWorkerBoundary({
      controllerId: 'controller-alpha',
      allowedPlaceScopes: ['workspace', 'browser'],
      coordinator: coord,
    });

    boundary.registerWorker('workspace', 'worker-ws-1', (req) => ({
      readTarget: req.target,
      isolated: true,
    }));
    boundary.registerWorker('browser', 'worker-cdp-1', (req) => ({
      inspectedUrl: req.target,
      isolated: true,
    }));

    // In-scope workspace dispatch succeeds with deterministic SHA-256 envelope
    const wsRes = await boundary.dispatch<{ readTarget: string; isolated: boolean }>({
      placeScope: 'workspace',
      action: 'workspace:read',
      target: 'README.md',
    });
    assert.equal(wsRes.ok, true);
    assert.equal(wsRes.workerId, 'worker-ws-1');
    assert.equal(wsRes.result?.readTarget, 'README.md');
    assert.match(wsRes.envelopeSha256, /^[0-9a-f]{64}$/);

    // Out-of-scope desktop-surface denied fail-closed
    const desktopDenied = await boundary.dispatch({
      placeScope: 'desktop-surface',
      action: 'desktop:click',
      target: 'window:terminal',
    });
    assert.equal(desktopDenied.ok, false);
    assert.equal(desktopDenied.code, WORKER_PLACE_SCOPE_DENIED_CODE);

    // Human yield immediately freezes all worker dispatches
    coord.signalHumanInput({ surface: 'workspace', kind: 'human_keyboard' });
    const blockedDuringYield = await boundary.dispatch({
      placeScope: 'workspace',
      action: 'workspace:read',
      target: 'README.md',
    });
    assert.equal(blockedDuringYield.ok, false);
    assert.equal(blockedDuringYield.code, HUMAN_INPUT_YIELD_CODE);

    // Resume, then narrow placeScopes to workspace-only -> browser immediately denied
    coord.resumeTaskRun('did:human:ronni');
    const narrowRes = coord.steerTaskRun({
      mode: 'narrow_scope',
      operatorDid: 'did:human:ronni',
      narrowedPlaceScopes: ['workspace'],
    });
    assert.equal(narrowRes.ok, true);

    const browserDenied = await boundary.dispatch({
      placeScope: 'browser',
      action: 'browser:inspect',
      target: 'https://example.com',
    });
    assert.equal(browserDenied.ok, false);
    assert.equal(browserDenied.code, WORKER_PLACE_SCOPE_DENIED_CODE);

    assert.equal(coord.verifySteeringAuditChain().valid, true);
  });

  console.log('\nALL 3/3 SPRINT 21.3.0 STEERING, YIELD & WORKER BOUNDARY CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('verify-steering-and-yield failed:', err);
  process.exit(1);
});
