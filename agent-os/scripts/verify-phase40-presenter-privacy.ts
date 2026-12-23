#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.8 Verification (Checkpoint C — `D11` & `D12`):
 * - Presenter Mode allowlist projection excludes 7/7 seeded private canaries (private filenames,
 *   drafts, wallet balances, internal IDs, notifications, command history, operator controls).
 * - Mandatory Safe Exit confirmation prompt prevents automatic return to private workspace.
 * - Safe old-bookmark resolver maps legacy tabs to modern destinations while stripping secret query params.
 * - PresenterOverlay implements Space/Arrow/Escape keyboard controls and reduced-motion handling.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  buildSafeDesktopPresenterChapters,
  resolveSafeDesktopBookmark,
} from './panel-routes/desktop-services-wallet-routes.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

function main() {
  console.log('\n=== Phase 40 Sprint 40.0.8: Desktop Presenter Privacy, Safe Exit & Bookmark Resolution (D11/D12) ===');

  const canaries = [
    'CANARY_SECRET_FILENAME_payroll.xlsx',
    'CANARY_PRIVATE_DRAFT_merger_notes',
    'CANARY_WALLET_BALANCE_99412_CCD',
    'CANARY_INTERNAL_ID_usr_882910',
    'CANARY_PRIVATE_ALERT_pending_wire',
    'CANARY_CMD_HISTORY_rm_rf_audit',
    'CANARY_OPERATOR_TOKEN_aosop_deadbeef1234',
  ];

  // 1. Sample replay & Approved live result must leak 0/7 private canaries
  for (const mode of ['sample_replay', 'approved_live_result'] as const) {
    const deck = buildSafeDesktopPresenterChapters({
      mode,
      approvedResult: {
        title: 'Quarterly Vendor Comparison',
        goal: 'Compare two bids locally',
        agentRole: 'Procurement Reviewer',
        deliverableSummary: 'Summary table generated cleanly.',
        verificationNote: 'Reviewed by owner locally.',
        privateFilename: canaries[0],
        draftBody: canaries[1],
        walletBalance: canaries[2],
        internalId: canaries[3],
        notifications: [canaries[4]],
        commandHistory: [canaries[5]],
        operatorControls: canaries[6],
      },
    });
    const serialized = JSON.stringify(deck);
    for (const canary of canaries) {
      assert.equal(serialized.includes(canary), false, `Private canary leaked in Presenter (${mode}): ${canary}`);
    }
    assert.equal(deck.chapters.length, 5);
    assert.equal(deck.totalDurationSeconds, 45);
    assert.equal(deck.autoReturnForbidden, true);
    assert.ok(deck.safeExitPrompt.includes('Stop sharing your screen'));
  }
  console.log('  [PASS] 40.0.8-1: Presenter Mode allowlist projection verified (0/7 private canary leaks & safe-exit gate)');

  // 2. Old bookmark resolver strips sensitive URL params and never replays writes
  const bm1 = resolveSafeDesktopBookmark('/?legacy=1&tab=requests&token=secret123&operatorPair=aosop_9999');
  assert.equal(bm1.destinationWorkspace, 'approvals');
  assert.equal(bm1.writeReplayBlocked, true);
  assert.ok(bm1.strippedParams.includes('token'));
  assert.ok(bm1.strippedParams.includes('operatorPair'));

  const bm2 = resolveSafeDesktopBookmark('/?tab=identity&passphrase=mysecret');
  assert.equal(bm2.destinationWorkspace, 'wallet');
  assert.ok(bm2.strippedParams.includes('passphrase'));

  const bm3 = resolveSafeDesktopBookmark('/tab/tasks');
  assert.equal(bm3.destinationWorkspace, 'work');
  console.log('  [PASS] 40.0.8-2: Safe old-bookmark resolution strips sensitive parameters & blocks write replay');

  // 3. PresenterOverlay keyboard, reduced motion & Safe Exit confirmation DOM contracts
  const overlaySrc = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'PresenterOverlay.tsx'), 'utf8');
  assert.ok(overlaySrc.includes("e.key === 'Escape'"));
  assert.ok(overlaySrc.includes("e.key === 'ArrowRight'"));
  assert.ok(overlaySrc.includes("e.key === 'ArrowLeft'"));
  assert.ok(overlaySrc.includes("e.key === ' '"));
  assert.ok(overlaySrc.includes('reducedMotion'));
  assert.ok(overlaySrc.includes('Stop sharing your screen before returning to the private workspace.'));
  assert.ok(overlaySrc.includes('Stay here'));
  assert.ok(overlaySrc.includes('Return to workspace'));
  console.log('  [PASS] 40.0.8-3: PresenterOverlay keyboard, reduced motion & Safe Exit confirmation verified');

  // 4. Permanent zero-orphan desktop shell parity check (no classic panel or pre-Phase-40 workbench view lost)
  const appSrc = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'App.tsx'), 'utf8');
  const requiredViews = [
    'AgentOsBrandMark',
    'HomeView',
    'FirstLaunchWizard',
    'MyAgentsView',
    'AgentsRuntimeView',
    'TeamsLobbyView',
    'WatercoolerPanel',
    'SwarmFeast',
    'WorktreeReviewPane',
    'WorkView',
    'SprintAndGanttView',
    'ScheduledAndLoopView',
    'WorkspaceFilesView',
    'LearningStudioView',
    'MemoryAndKbView',
    'SkillsStudioView',
    'ForgeStudio',
    'MyServicesView',
    'JobServiceConsole',
    'JobTrials',
    'LaborMarket',
    'LocalAppsHubView',
    'WalletView',
    'AgentIdentityCardView',
    'ApprovalsView',
    'UnifiedRequestsInboxView',
    'McpGatewayPane',
    'LiveViewport',
    'PtyAndCompanionPane',
    'UiAssistAndOpsView',
    'DeviceAndModelView',
    'SettingsView',
    'BlueprintsAndVoiceSection',
    'PresenterOverlay',
    'EmergencyControlBar',
  ];
  for (const viewName of requiredViews) {
    assert.ok(appSrc.includes(viewName), `Zero-orphan parity failure: App.tsx missing native view ${viewName}`);
  }
  console.log(`  [PASS] 40.0.8-4: Zero-orphan desktop parity verified (${requiredViews.length}/${requiredViews.length} native views mounted)`);
}

main();
