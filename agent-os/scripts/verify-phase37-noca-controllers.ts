// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.3.0 PR 2 of 3 verification:
 *   1. All 3 controllers (computer, browser, terminal) across native/codex/lite modes
 *   2. App allowlist, terminal policy, secret redaction & honest exit status
 *   3. Trusted-signer DecisionReceipt gating + replay refusal + NO_TRUSTED_SIGNERS_CONFIGURED
 *   4. Release-evidence scenario: keyboard & pointer Take Over + Kill while actions are
 *      in-flight/pending (< 100 ms takeover latency, queued cancelled, grant revoked,
 *      stale response discarded, disconnect pauses & reconnect stays paused, fresh grant
 *      required on handBack, idempotent kill separating local suspension vs remote ack)
 *   5. Privacy-bounded Audit Replay (default no screenshots, opt-in masked screenshots,
 *      retention expiry, deletion, strictly read-only R-23 pagination)
 *   6. macOS ad-hoc sign-before-DMG ordering in .github/workflows/release-desktop.yml
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  COMPUTER_APP_NOT_ALLOWLISTED_CODE,
  COMPUTER_MUTATION_RECEIPT_REQUIRED_CODE,
  CONTROLLER_DISCONNECTED_PAUSED_CODE,
  CONTROLLER_GRANT_REVOKED_CODE,
  CONTROLLER_KILLED_CODE,
  CONTROLLER_LITE_APPROVAL_REQUIRED_CODE,
  CONTROLLER_TERMINAL_POLICY_DENIED_CODE,
  HUMAN_TAKEOVER_ACTIVE_CODE,
  NO_TRUSTED_SIGNERS_CONFIGURED_CODE,
  TargetControllerError,
  UnifiedTargetControllerManager,
  buildControllerActionTerms,
} from '@agent-os/browser-tools';
import {
  signDecisionReceiptEd25519,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

function makeSignedReceipt(params: {
  privateKeyPem: string;
  publicKeyPem: string;
  signerId: string;
  sessionId: string;
  controller: 'computer' | 'browser' | 'terminal';
  action: string;
  grantSeq: number;
  targetSummary: string;
  receiptId: string;
  decision?: 'approved' | 'rejected';
}): DecisionReceipt {
  const { termsDigest } = buildControllerActionTerms({
    sessionId: params.sessionId,
    controller: params.controller,
    action: params.action,
    grantSeq: params.grantSeq,
    targetSummary: params.targetSummary,
  });
  return signDecisionReceiptEd25519(
    {
      version: 1,
      request_id: params.receiptId,
      lobby_id: 'local-workbench',
      decision: params.decision ?? 'approved',
      agent_id: 'agent-1',
      terms_digest: termsDigest,
      decided_by: 'operator-1',
      decided_at: new Date().toISOString(),
    },
    {
      privateKey: params.privateKeyPem,
      publicKey: params.publicKeyPem,
      signerId: params.signerId,
    },
  );
}

async function main(): Promise<void> {
  console.log('verify-phase37-noca-controllers — Sprint 37.3.0 PR 2 verification\n');
  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-noca-ctrl-'));
  const trusted = generateKeyPairSync('ed25519');
  const untrusted = generateKeyPairSync('ed25519');
  const trustedPubPem = trusted.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const trustedPrivPem = trusted.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const untrustedPubPem = untrusted.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const untrustedPrivPem = untrusted.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  try {
    await check('All 3 controllers enforce allowlists, terminal policy, secret redaction, and honest exit status', async () => {
      const mgr = new UnifiedTargetControllerManager({
        stateDir: join(tmpDir, 's1'),
        getTrustedSignerKeys: () => [trustedPubPem],
        computerDriver: async (req) => ({ ok: true, summary: `ok:${req.targetApp}:${req.action}` }),
        terminalExecutor: async (req) => {
          assert.equal('OPENAI_API_KEY' in req.env, false, 'child env must be minimal');
          return {
            exitCode: 2,
            signal: null,
            exitStatus: 'exited',
            timedOut: false,
            stdout: 'output with sk-ant-secretkey1234567890',
            stderr: 'warn',
          };
        },
      });

      // Computer requires non-empty appAllowlist
      assert.throws(
        () => mgr.startSession({ controllers: ['computer'], mode: 'native', appAllowlist: [] }),
        (err: unknown) => err instanceof TargetControllerError && err.code === COMPUTER_APP_NOT_ALLOWLISTED_CODE,
      );

      const { session, initialGrantId } = mgr.startSession({
        controllers: ['computer', 'browser', 'terminal'],
        mode: 'native',
        appAllowlist: ['VSCode'],
        allowedOrigins: ['https://example.org'],
      });

      // Non-allowlisted app refused
      await assert.rejects(
        () => mgr.dispatchAction(session.sessionId, { controller: 'computer', action: 'inspect_tree', targetApp: 'Keychain Access', grantId: initialGrantId }),
        (err: unknown) => err instanceof TargetControllerError && err.code === COMPUTER_APP_NOT_ALLOWLISTED_CODE,
      );

      // Allowlisted read-only computer action succeeds
      const cOk = await mgr.dispatchAction(session.sessionId, {
        controller: 'computer',
        action: 'inspect_tree',
        targetApp: 'VSCode',
        grantId: initialGrantId,
      });
      assert.equal(cOk.ok, true);

      // Browser navigate succeeds on allowed origin
      const bOk = await mgr.dispatchAction(session.sessionId, {
        controller: 'browser',
        action: 'navigate',
        url: 'https://example.org/docs',
        grantId: initialGrantId,
      });
      assert.equal(bOk.ok, true);

      // Terminal policy denies sudo / rm -rf /
      await assert.rejects(
        () => mgr.dispatchAction(session.sessionId, { controller: 'terminal', action: 'exec', command: 'sudo', args: ['ls'], grantId: initialGrantId }),
        (err: unknown) => err instanceof TargetControllerError && err.code === CONTROLLER_TERMINAL_POLICY_DENIED_CODE,
      );
      await assert.rejects(
        () => mgr.dispatchAction(session.sessionId, { controller: 'terminal', action: 'exec', command: 'bash', args: ['-c', 'rm -rf /'], grantId: initialGrantId }),
        (err: unknown) => err instanceof TargetControllerError && err.code === CONTROLLER_TERMINAL_POLICY_DENIED_CODE,
      );

      // Allowed terminal command returns honest exit code 2 and redacted output
      const tOk = await mgr.dispatchAction(session.sessionId, {
        controller: 'terminal',
        action: 'exec',
        command: 'echo',
        args: ['hello'],
        grantId: initialGrantId,
      });
      const tRes = tOk.result as { exitCode: number; exitStatus: string; stdout: string };
      assert.equal(tRes.exitCode, 2);
      assert.equal(tRes.exitStatus, 'exited');
      assert.equal(tRes.stdout.includes('sk-ant-secretkey1234567890'), false);
    });

    await check('Trusted-signer DecisionReceipt gating blocks missing/untrusted/replayed receipts and lite mode unconfirmed actions', async () => {
      let keys: string[] = [];
      const mgr = new UnifiedTargetControllerManager({
        getTrustedSignerKeys: () => keys,
        computerDriver: async () => ({ ok: true, summary: 'done' }),
      });

      const { session: liteSess, initialGrantId: liteGrant } = mgr.startSession({
        controllers: ['computer'],
        mode: 'lite',
        appAllowlist: ['Notes'],
      });

      // Lite mode requires confirmation
      await assert.rejects(
        () => mgr.dispatchAction(liteSess.sessionId, { controller: 'computer', action: 'inspect_tree', targetApp: 'Notes', grantId: liteGrant }),
        (err: unknown) => err instanceof TargetControllerError && err.code === CONTROLLER_LITE_APPROVAL_REQUIRED_CODE,
      );

      // Confirmed read-only succeeds in lite mode
      const readOk = await mgr.dispatchAction(liteSess.sessionId, {
        controller: 'computer',
        action: 'inspect_tree',
        targetApp: 'Notes',
        grantId: liteGrant,
        humanConfirmed: true,
      });
      assert.equal(readOk.ok, true);

      // Destructive action with no trusted signers fails closed with NO_TRUSTED_SIGNERS_CONFIGURED
      await assert.rejects(
        () => mgr.dispatchAction(liteSess.sessionId, {
          controller: 'computer',
          action: 'delete',
          targetApp: 'Notes',
          grantId: liteGrant,
          humanConfirmed: true,
        }),
        (err: unknown) => err instanceof TargetControllerError && err.code === NO_TRUSTED_SIGNERS_CONFIGURED_CODE,
      );

      // Configure trusted signer
      keys = [trustedPubPem];

      // Missing receipt -> COMPUTER_MUTATION_RECEIPT_REQUIRED
      await assert.rejects(
        () => mgr.dispatchAction(liteSess.sessionId, {
          controller: 'computer',
          action: 'delete',
          targetApp: 'Notes',
          grantId: liteGrant,
          humanConfirmed: true,
        }),
        (err: unknown) => err instanceof TargetControllerError && err.code === COMPUTER_MUTATION_RECEIPT_REQUIRED_CODE,
      );

      // Untrusted signer refused
      const forged = makeSignedReceipt({
        privateKeyPem: untrustedPrivPem,
        publicKeyPem: untrustedPubPem,
        signerId: 'evil',
        sessionId: liteSess.sessionId,
        controller: 'computer',
        action: 'delete',
        grantSeq: 1,
        targetSummary: 'Notes:delete',
        receiptId: 'rcpt-forged',
      });
      await assert.rejects(
        () => mgr.dispatchAction(liteSess.sessionId, {
          controller: 'computer',
          action: 'delete',
          targetApp: 'Notes',
          grantId: liteGrant,
          decisionReceipt: forged,
        }),
        (err: unknown) => err instanceof TargetControllerError && err.code === COMPUTER_MUTATION_RECEIPT_REQUIRED_CODE,
      );

      // Valid trusted receipt succeeds
      const valid = makeSignedReceipt({
        privateKeyPem: trustedPrivPem,
        publicKeyPem: trustedPubPem,
        signerId: 'owner-1',
        sessionId: liteSess.sessionId,
        controller: 'computer',
        action: 'delete',
        grantSeq: 1,
        targetSummary: 'Notes:delete',
        receiptId: 'rcpt-valid-1',
      });
      const delOk = await mgr.dispatchAction(liteSess.sessionId, {
        controller: 'computer',
        action: 'delete',
        targetApp: 'Notes',
        grantId: liteGrant,
        decisionReceipt: valid,
      });
      assert.equal(delOk.ok, true);

      // Replay refused
      await assert.rejects(
        () => mgr.dispatchAction(liteSess.sessionId, {
          controller: 'computer',
          action: 'delete',
          targetApp: 'Notes',
          grantId: liteGrant,
          decisionReceipt: valid,
        }),
        (err: unknown) => err instanceof TargetControllerError && err.code === COMPUTER_MUTATION_RECEIPT_REQUIRED_CODE,
      );
    });

    await check('Release evidence: Take Over & Kill (keyboard & pointer) during pending actions suspend < 100ms, discard stale replies, and require fresh grant', async () => {
      let releaseInFlight!: () => void;
      let gate = new Promise<void>((resolveGate) => {
        releaseInFlight = resolveGate;
      });
      const resetGate = () => {
        gate = new Promise<void>((resolveGate) => {
          releaseInFlight = resolveGate;
        });
      };

      let remoteKillAck = false;
      const mgr = new UnifiedTargetControllerManager({
        getTrustedSignerKeys: () => [trustedPubPem],
        computerDriver: async () => {
          await gate;
          return { ok: true, summary: 'late-computer' };
        },
        terminalExecutor: async () => {
          await gate;
          return { exitCode: 0, signal: null, exitStatus: 'exited', timedOut: false, stdout: 'late', stderr: '' };
        },
        remoteKillHook: async () => remoteKillAck,
      });

      const { session, initialGrantId } = mgr.startSession({
        controllers: ['computer', 'browser', 'terminal'],
        mode: 'native',
        appAllowlist: ['VSCode'],
        allowedOrigins: ['https://example.org'],
        targetBackend: 'noca-openshell',
      });

      // Start an in-flight computer action + queue a pending action
      mgr.enqueuePendingAction(session.sessionId, 'browser', 'navigate');
      const inFlightPromise = mgr.dispatchAction(session.sessionId, {
        controller: 'computer',
        action: 'inspect_tree',
        targetApp: 'VSCode',
        grantId: initialGrantId,
      });

      // Keyboard Take Over while action is in flight
      const to = mgr.takeOver(session.sessionId, { operatorId: 'owner', inputSource: 'keyboard' });
      assert.equal(to.status, 'human_takeover');
      assert.equal(to.inputSource, 'keyboard');
      assert.ok(to.takeoverLatencyMs < 100, `takeoverLatencyMs=${to.takeoverLatencyMs} must be < 100ms`);
      assert.equal(to.cancelledQueuedCount, 1);
      assert.equal(to.abortedInFlightCount, 1);
      assert.equal(to.grantRevoked, true);
      assert.equal(to.remoteAcknowledged, 'pending');

      // Late completion must be discarded as stale
      releaseInFlight();
      await assert.rejects(
        () => inFlightPromise,
        (err: unknown) => err instanceof TargetControllerError && err.code === HUMAN_TAKEOVER_ACTIVE_CODE,
      );

      // Reusing old grant must fail
      assert.throws(
        () => mgr.handBack(session.sessionId, { operatorId: 'owner', freshGrantId: initialGrantId }),
        (err: unknown) => err instanceof TargetControllerError && err.code === CONTROLLER_GRANT_REVOKED_CODE,
      );

      // Fresh grant resumes cleanly
      const resumed = mgr.handBack(session.sessionId, { operatorId: 'owner', freshGrantId: 'fresh-grant-2' });
      assert.equal(resumed.status, 'active');
      assert.equal(resumed.grantSeq, 2);

      // Disconnect pauses & reconnect keeps paused until fresh grant
      const disc = mgr.reportDisconnect(session.sessionId);
      assert.equal(disc.status, 'paused_disconnected');
      assert.equal(disc.pausedOnDisconnect, true);
      const rec = mgr.reportReconnect(session.sessionId);
      assert.equal(rec.connected, true);
      assert.equal(rec.pausedOnDisconnect, true, 'reconnect must NEVER auto-resume automation');
      await assert.rejects(
        () => mgr.dispatchAction(session.sessionId, { controller: 'browser', action: 'navigate', url: 'https://example.org', grantId: 'fresh-grant-2' }),
        (err: unknown) => err instanceof TargetControllerError && err.code === CONTROLLER_DISCONNECTED_PAUSED_CODE,
      );

      mgr.handBack(session.sessionId, { operatorId: 'owner', freshGrantId: 'fresh-grant-3' });

      // Pointer Kill while terminal action is in-flight
      resetGate();
      const termInFlight = mgr.dispatchAction(session.sessionId, {
        controller: 'terminal',
        action: 'exec',
        command: 'echo',
        args: ['work'],
        grantId: 'fresh-grant-3',
      });
      const kill1 = await mgr.kill(session.sessionId, { operatorId: 'owner', inputSource: 'pointer' });
      assert.equal(kill1.alreadyKilled, false);
      assert.equal(kill1.localTerminated, true);
      assert.equal(kill1.remoteAcknowledged, 'unknown');
      assert.equal(kill1.inFlightOutcomes.length, 1);
      assert.equal(kill1.inFlightOutcomes[0].outcome, 'unknown');
      releaseInFlight();
      await assert.rejects(
        () => termInFlight,
        (err: unknown) => err instanceof TargetControllerError && err.code === CONTROLLER_KILLED_CODE,
      );

      // Idempotent second kill returns alreadyKilled: true
      remoteKillAck = true;
      const kill2 = await mgr.kill(session.sessionId, { operatorId: 'owner', inputSource: 'keyboard' });
      assert.equal(kill2.alreadyKilled, true);
      assert.equal(kill2.localSuspendedAt, kill1.localSuspendedAt);
    });

    await check('Audit replay defaults to minimal redacted metadata, supports opt-in screenshots, retention expiry, deletion & R-23 pagination', async () => {
      let nowMs = 1_700_000_000_000;
      let driverCalls = 0;
      const mgr = new UnifiedTargetControllerManager({
        getTrustedSignerKeys: () => [trustedPubPem],
        now: () => nowMs,
        computerDriver: async () => {
          driverCalls += 1;
          return {
            ok: true,
            summary: 'saw ghp_secretvalue1234567890',
            screenshot: { mimeType: 'image/png', imageBase64: 'iVBORw0KGgo=' },
          };
        },
      });

      const { session: noShot, initialGrantId: g1 } = mgr.startSession({
        controllers: ['computer'],
        mode: 'native',
        appAllowlist: ['VSCode'],
        auditRetentionMs: 5_000,
      });
      await mgr.dispatchAction(noShot.sessionId, { controller: 'computer', action: 'screenshot', targetApp: 'VSCode', grantId: g1 });
      const r1 = mgr.getAuditReplay(noShot.sessionId, { page: 1, pageSize: 10 });
      assert.equal(r1.screenshotsEnabled, false);
      assert.equal(r1.data.every((step) => step.screenshot === undefined), true, 'screenshots must be omitted by default');
      assert.equal(JSON.stringify(r1.data).includes('ghp_secretvalue1234567890'), false);
      assert.equal(driverCalls, 1, 'replay must never re-dispatch actions');

      // Opt-in screenshots saved with maskedSensitiveFields: true
      const { session: withShot, initialGrantId: g2 } = mgr.startSession({
        controllers: ['computer'],
        mode: 'native',
        appAllowlist: ['VSCode'],
        optInScreenshots: true,
        auditRetentionMs: 5_000,
      });
      await mgr.dispatchAction(withShot.sessionId, { controller: 'computer', action: 'screenshot', targetApp: 'VSCode', grantId: g2 });
      const r2 = mgr.getAuditReplay(withShot.sessionId, { page: 1, pageSize: 10 });
      assert.equal(r2.screenshotsEnabled, true);
      assert.equal(r2.data.some((s) => s.screenshot?.maskedSensitiveFields === true), true);

      // Delete audit clears replay
      const del = mgr.deleteAudit(withShot.sessionId);
      assert.ok(del.deleted > 0);
      assert.equal(mgr.getAuditReplay(withShot.sessionId).total, 0);

      // Retention expiry prunes old entries
      nowMs += 10_000;
      assert.equal(mgr.getAuditReplay(noShot.sessionId).total, 0);
    });

    await check('release-desktop.yml ad-hoc signs macOS .app and verifies signature BEFORE packaging .dmg', () => {
      const yml = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'release-desktop.yml'), 'utf8');
      const buildAppIdx = yml.indexOf('--bundles app');
      const signIdx = yml.indexOf('codesign --force --deep --sign - "$APP_BUNDLE"');
      const verifyIdx = yml.indexOf('codesign --verify --deep --strict "$APP_BUNDLE"');
      const hdiutilIdx = yml.indexOf('hdiutil create -volname "Agent OS Protocol"');
      assert.ok(buildAppIdx > 0, 'must build .app bundle first when ad-hoc signing');
      assert.ok(signIdx > buildAppIdx, 'must ad-hoc sign after building .app');
      assert.ok(verifyIdx > signIdx, 'must verify signature after signing');
      assert.ok(hdiutilIdx > verifyIdx, 'must create .dmg AFTER signing and verifying .app');
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nverify-phase37-noca-controllers: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('verify-phase37-noca-controllers crashed:', err);
  process.exit(1);
});
