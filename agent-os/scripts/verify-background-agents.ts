// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 14.3.0 (`AO-14D`) Verification Gate — Always-On Background Agents,
 * 4 Event Trigger Types, Crash-Safe SQLite WAL Resume, Spend-Cap Hard Stop,
 * Verifier-Gated Completion, Approval Pause Notifications & Pause-All Kill Switch.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BackgroundAgentRunner,
  signBackgroundWebhookPayload,
} from '@agent-os/lobby-server';

async function run(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-os-14d-'));
  const dbPath = join(workDir, 'background-agents.sqlite');
  let runner = new BackgroundAgentRunner(dbPath);

  try {
    // ── Check 1: All 4 trigger types (cron, debounced fs_watch, signed webhook_event, inbox_request) ──
    const cronJob = runner.createJob({
      name: 'Hourly Security Audit',
      targetAgent: 'security',
      promptTemplate: 'Audit recent commits',
      trigger: { kind: 'cron', expression: '0 * * * *' },
      maxToolTurns: 10,
      spendCapUsd: 2.0,
      allowedTools: ['read_file', 'run_tests'],
      cooldownMs: 0,
    });

    const fsJob = runner.createJob({
      name: 'Schema Watch Verifier',
      targetAgent: 'developer',
      promptTemplate: 'Verify schema edits',
      trigger: { kind: 'fs_watch', pathPrefix: 'packages/protocol-core/', debounceMs: 500 },
      maxToolTurns: 5,
      spendCapUsd: 1.0,
      allowedTools: ['read_file'],
      cooldownMs: 0,
    });

    const webhookJob = runner.createJob({
      name: 'Signed PR Webhook Triage',
      targetAgent: 'qa',
      promptTemplate: 'Triage PR webhook event',
      trigger: { kind: 'webhook_event', eventName: 'pull_request.opened' },
      maxToolTurns: 8,
      spendCapUsd: 1.5,
      allowedTools: ['read_file'],
      cooldownMs: 0,
    });

    const inboxJob = runner.createJob({
      name: 'Inbox Escalation Helper',
      targetAgent: 'boss-agent',
      promptTemplate: 'Prepare decision briefing',
      trigger: { kind: 'inbox_request', category: 'merge_readiness' },
      maxToolTurns: 4,
      spendCapUsd: 0.5,
      allowedTools: ['read_file'],
      cooldownMs: 0,
    });

    const cronFired = runner.evaluateCronTick(new Date('2026-12-08T10:00:00Z'));
    assert.equal(cronFired.length, 1);
    assert.equal(cronFired[0].jobId, cronJob.jobId);

    const fs1 = runner.handleFsWatchEvent('packages/protocol-core/src/index.ts', 1000);
    assert.equal(fs1.length, 1);
    assert.equal(fs1[0].jobId, fsJob.jobId);
    const fsDebounced = runner.handleFsWatchEvent('packages/protocol-core/src/index.ts', 1200);
    assert.equal(fsDebounced.length, 0, 'Rapid fs_watch events inside debounce window must be suppressed');

    const webhookSecret = 'whsec_test_14d_secret';
    const rawWebhookBody = JSON.stringify({ pr: 424 });
    const badWebhook = runner.handleSignedWebhookEvent({
      eventName: 'pull_request.opened',
      rawBody: rawWebhookBody,
      signatureHeader: 'sha256=deadbeef',
      secret: webhookSecret,
    });
    assert.equal(badWebhook.ok, false, 'Unsigned/invalid webhook must fail closed (401)');

    const goodSig = signBackgroundWebhookPayload(rawWebhookBody, webhookSecret);
    const okWebhook = runner.handleSignedWebhookEvent({
      eventName: 'pull_request.opened',
      rawBody: rawWebhookBody,
      signatureHeader: goodSig,
      secret: webhookSecret,
    });
    assert.equal(okWebhook.ok, true);
    if (okWebhook.ok) assert.equal(okWebhook.runs[0].jobId, webhookJob.jobId);

    const inboxFired = runner.handleInboxRequestEvent('merge_readiness', 'req_9001');
    assert.equal(inboxFired.length, 1);
    assert.equal(inboxFired[0].jobId, inboxJob.jobId);
    console.log('  [PASS] Check 1: All 4 trigger types (cron, debounced fs_watch, HMAC webhook_event, inbox_request)');

    // ── Check 2: Crash-safe SQLite WAL checkpoint resume across restart ──
    const runId = cronFired[0].runId;
    const step1 = runner.recordStepCheckpoint(runId, {
      checkpointStep: 1,
      toolName: 'read_file',
      toolTurnsDelta: 1,
      costUsdDelta: 0.25,
      checkpointPayload: { stage: 'diff_analyzed' },
    });
    assert.equal(step1.ok, true);

    // Simulate process crash/restart: close SQLite WAL and open a fresh instance on same file
    runner.close();
    runner = new BackgroundAgentRunner(dbPath);
    const interrupted = runner.listInterruptedRuns();
    const resumed = interrupted.find((r) => r.runId === runId);
    assert.ok(resumed, 'Interrupted running job must survive restart in SQLite WAL');
    assert.equal(resumed.checkpointStep, 1);
    assert.equal(resumed.checkpointPayload.stage, 'diff_analyzed');
    console.log('  [PASS] Check 2: Crash-safe SQLite WAL checkpoint persistence & restart resume');

    // ── Check 3: Mandatory TaskVerifierContract gate & spend-cap hard stop ──
    const artifactPath = join(workDir, 'verified-report.json');
    const verifiedJob = runner.createJob({
      name: 'Verifier-Gated Report Builder',
      targetAgent: 'developer',
      promptTemplate: 'Generate verified report',
      trigger: { kind: 'cron', expression: '30 * * * *' },
      maxToolTurns: 5,
      spendCapUsd: 0.5,
      allowedTools: ['read_file', 'write_file'],
      cooldownMs: 0,
      verifierContract: {
        id: 'report-exists',
        kind: 'file-exists',
        description: 'verified-report.json must exist',
        targetPath: 'verified-report.json',
        required: true,
      },
    });

    const vRunStart = runner.startRun(verifiedJob.jobId, 'manual');
    assert.equal(vRunStart.ok, true);
    if (!vRunStart.ok) throw new Error('expected ok');

    // Attempt completion BEFORE required file exists -> must fail closed (409 VERIFICATION_REQUIRED)
    const blockedComplete = runner.completeRun(vRunStart.run.runId, { workspaceRoot: workDir });
    assert.equal(blockedComplete.ok, false, 'Missing verifier artifact must block completion');
    if (!blockedComplete.ok) {
      assert.equal(blockedComplete.status, 409);
      assert.equal(blockedComplete.code, 'VERIFICATION_REQUIRED');
    }

    // Now create artifact and complete cleanly
    writeFileSync(artifactPath, JSON.stringify({ ok: true }), 'utf8');
    const vRunStart2 = runner.startRun(verifiedJob.jobId, 'manual');
    assert.equal(vRunStart2.ok, true);
    if (!vRunStart2.ok) throw new Error('expected ok');

    const okComplete = runner.completeRun(vRunStart2.run.runId, { workspaceRoot: workDir });
    assert.equal(okComplete.ok, true, 'Passing TaskVerifierContract must allow completion');
    if (okComplete.ok) {
      assert.equal(okComplete.run.status, 'completed');
      assert.equal(okComplete.run.verdict?.passed, true);
    }

    // Spend-cap hard stop ($0.60 > $0.50 cap)
    const capRun = runner.startRun(verifiedJob.jobId, 'manual');
    assert.equal(capRun.ok, true);
    if (!capRun.ok) throw new Error('expected ok');
    const capped = runner.recordStepCheckpoint(capRun.run.runId, {
      checkpointStep: 1,
      toolName: 'read_file',
      costUsdDelta: 0.6,
    });
    assert.equal(capped.ok, false, 'Exceeding spendCapUsd must hard-stop the background run');
    if (!capped.ok) {
      assert.equal(capped.code, 'SPEND_CAP_EXCEEDED');
      assert.equal(capped.run?.status, 'spend_capped');
    }
    console.log('  [PASS] Check 3: TaskVerifierContract completion gate (409 -> 200) & spendCapUsd hard stop');

    // ── Check 4: Approval pause notification deep-link + Pause-All kill switch across restarts ──
    const pausedApproval = runner.pauseRunForSignature(runId, 'req_sign_77', 'Deploy hotfix to staging');
    assert.equal(pausedApproval.run.status, 'awaiting_signature');
    assert.equal(pausedApproval.notification.deepLink, 'agent-os://open-approval?request_id=req_sign_77');
    assert.equal(runner.countPendingApprovals(), 1);

    runner.pauseAll();
    assert.equal(runner.isPausedAll(), true);
    const blockedByKillSwitch = runner.startRun(cronJob.jobId, 'manual');
    assert.equal(blockedByKillSwitch.ok, false);
    if (!blockedByKillSwitch.ok) assert.equal(blockedByKillSwitch.code, 'PAUSED_ALL');

    // Verify kill switch persists across restart
    runner.close();
    runner = new BackgroundAgentRunner(dbPath);
    assert.equal(runner.isPausedAll(), true, 'Pause-All kill switch must persist across SQLite WAL restart');
    runner.resumeAll();
    assert.equal(runner.isPausedAll(), false);
    console.log('  [PASS] Check 4: Approval pause deep-link notification & persistent Pause-All kill switch');

    console.log('\nPASS: verify-background-agents (4/4 checks passed)');
  } finally {
    runner.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL: verify-background-agents', err);
  process.exit(1);
});
