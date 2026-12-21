// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 16.4.0 (`AO-16E`) Verification Gate — Built-In Mobile Companion PWA,
 * Short-Lived QR Pairing, Remote M-of-N Push-to-Sign Approvals & Security Guards.
 */

import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  evaluateQuorumCoSignature,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
} from '@agent-os-protocol/protocol-core';
import {
  CompanionPairingManager,
  dispatchCompanionPushAlert,
} from '@agent-os/lobby-server';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

async function run(): Promise<void> {
  const manager = new CompanionPairingManager('companion_test_hmac_secret');
  const nowMs = Date.now();

  // Check 1: QR pairing issuance, claim, single-use replay (409), TTL expiry (410) & tamper (401)
  const pair = manager.createPairingToken({
    lobbyId: 'lobby-mobile-16e',
    memberDid: 'did:ccd:approver-phone',
    memberRole: 'approver',
    lobbyOrigin: 'https://lobby.agent-os.example',
    ttlMs: 300_000,
    nowMs,
  });
  assert.ok(pair.qrUrl.startsWith('https://lobby.agent-os.example/companion.html#pair='));

  const tamperedClaim = manager.claimPairingToken(`${pair.token}x`, 'Rogue Phone', nowMs);
  assert.equal(tamperedClaim.ok, false);
  if (!tamperedClaim.ok) assert.equal(tamperedClaim.code, 'INVALID_PAIRING_TOKEN');

  const claimed = manager.claimPairingToken(pair.token, 'iPhone 16 Pro Passkey', nowMs + 5_000);
  assert.equal(claimed.ok, true);
  if (!claimed.ok) throw new Error('expected claim ok');
  assert.equal(claimed.session.canSign, true);
  assert.equal(claimed.session.allowRemoteExecution, false);

  const replayed = manager.claimPairingToken(pair.token, 'Second Phone', nowMs + 6_000);
  assert.equal(replayed.ok, false);
  if (!replayed.ok) {
    assert.equal(replayed.status, 409);
    assert.equal(replayed.code, 'PAIRING_TOKEN_REPLAYED');
  }

  const expiringPair = manager.createPairingToken({
    lobbyId: 'lobby-mobile-16e',
    memberDid: 'did:ccd:approver-phone',
    memberRole: 'approver',
    lobbyOrigin: 'https://lobby.agent-os.example',
    ttlMs: 10_000,
    nowMs,
  });
  const expiredClaim = manager.claimPairingToken(expiringPair.token, 'Late Phone', nowMs + 20_000);
  assert.equal(expiredClaim.ok, false);
  if (!expiredClaim.ok) {
    assert.equal(expiredClaim.status, 410);
    assert.equal(expiredClaim.code, 'PAIRING_TOKEN_EXPIRED');
  }
  console.log('  [PASS] Check 1: Short-lived QR pairing enforces HMAC, single-use replay (409) & TTL expiry (410)');

  // Check 2: Remote M-of-N ES256 Passkey co-signing + VOICE_CANNOT_SIGN / TOCTOU / REMOTE_EXEC / RBAC guards
  const desktopKey = generateKeyPairSync('ed25519');
  const phonePasskey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const termsDigest = computeRequestTermsDigest({
    title: 'Release production escrow 40 CCD',
    category: 'general',
    terms: { escrowId: 'esc_mobile_16e', amount: '40000000' },
  });
  const nowIso = new Date().toISOString();

  const desktopReceipt = signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: 'req_mobile_16e',
      lobby_id: 'lobby-mobile-16e',
      decision: 'approved',
      agent_id: 'escrow-agent',
      terms_digest: termsDigest,
      decided_by: 'did:ccd:owner-desktop',
      decided_at: nowIso,
    }),
    { privateKey: desktopKey.privateKey, publicKey: desktopKey.publicKey, signerId: 'did:ccd:owner-desktop' },
  );

  const phoneReceipt = signDecisionReceiptEs256(
    buildDecisionReceiptPayload({
      request_id: 'req_mobile_16e',
      lobby_id: 'lobby-mobile-16e',
      decision: 'approved',
      agent_id: 'escrow-agent',
      terms_digest: termsDigest,
      decided_by: 'did:ccd:approver-phone',
      decided_at: nowIso,
    }),
    { privateKey: phonePasskey.privateKey, publicKey: phonePasskey.publicKey, signerId: 'did:ccd:approver-phone' },
  );

  // Voice-originated mobile co-sign blocked (403 VOICE_CANNOT_SIGN)
  const voiceBlocked = await manager.verifyCoSignSubmission({
    sessionToken: claimed.session.sessionToken,
    requestId: 'req_mobile_16e',
    expectedTermsDigest: termsDigest,
    decisionReceipt: phoneReceipt,
    voiceOriginated: true,
  });
  assert.equal(voiceBlocked.ok, false);
  if (!voiceBlocked.ok) assert.equal(voiceBlocked.code, 'VOICE_CANNOT_SIGN');

  // Remote execution attempt blocked (403 REMOTE_EXECUTION_DISABLED)
  const remoteExecBlocked = await manager.verifyCoSignSubmission({
    sessionToken: claimed.session.sessionToken,
    requestId: 'req_mobile_16e',
    expectedTermsDigest: termsDigest,
    decisionReceipt: phoneReceipt,
    executeImmediately: true,
  });
  assert.equal(remoteExecBlocked.ok, false);
  if (!remoteExecBlocked.ok) assert.equal(remoteExecBlocked.code, 'REMOTE_EXECUTION_DISABLED');

  // Stale terms digest blocked (409 TERMS_DIGEST_MISMATCH)
  const staleBlocked = await manager.verifyCoSignSubmission({
    sessionToken: claimed.session.sessionToken,
    requestId: 'req_mobile_16e',
    expectedTermsDigest: '0'.repeat(64),
    decisionReceipt: phoneReceipt,
  });
  assert.equal(staleBlocked.ok, false);
  if (!staleBlocked.ok) assert.equal(staleBlocked.code, 'TERMS_DIGEST_MISMATCH');

  // Viewer paired phone blocked (403 ROLE_CANNOT_SIGN)
  const viewerPair = manager.createPairingToken({
    lobbyId: 'lobby-mobile-16e',
    memberDid: 'did:ccd:viewer-phone',
    memberRole: 'viewer',
    lobbyOrigin: 'https://lobby.agent-os.example',
  });
  const viewerSession = manager.claimPairingToken(viewerPair.token, 'Viewer Phone');
  assert.equal(viewerSession.ok, true);
  if (viewerSession.ok) {
    const viewerBlocked = await manager.verifyCoSignSubmission({
      sessionToken: viewerSession.session.sessionToken,
      requestId: 'req_mobile_16e',
      expectedTermsDigest: termsDigest,
      decisionReceipt: phoneReceipt,
    });
    assert.equal(viewerBlocked.ok, false);
    if (!viewerBlocked.ok) assert.equal(viewerBlocked.code, 'ROLE_CANNOT_SIGN');
    assert.equal(manager.getSession(viewerSession.session.sessionToken, Date.parse(viewerPair.expiresAt)), undefined);
  }

  // Authentic ES256 Passkey co-sign succeeds & completes 2-of-2 M-of-N quorum!
  const submission = {
    sessionToken: claimed.session.sessionToken,
    requestId: 'req_mobile_16e',
    expectedTermsDigest: termsDigest,
    decisionReceipt: phoneReceipt,
  };
  const mismatch = await manager.verifyCoSignSubmission({ ...submission, requestId: 'different_request' });
  assert.ok(!mismatch.ok && mismatch.code === 'REQUEST_ID_MISMATCH');
  const unsaved = await manager.verifyCoSignSubmission(submission, () => { throw new Error('Store offline'); });
  assert.ok(!unsaved.ok && unsaved.status === 503);
  const changed = await manager.verifyCoSignSubmission(submission, () => 'stale');
  assert.ok(!changed.ok && changed.code === 'TERMS_DIGEST_MISMATCH');
  const [coSignOk, concurrent] = await Promise.all([
    manager.verifyCoSignSubmission(submission), manager.verifyCoSignSubmission(submission),
  ]);
  assert.ok(!concurrent.ok && concurrent.code === 'COMPANION_DECISION_ALREADY_COMPLETED');
  assert.equal(coSignOk.ok, true);

  // Sprint 37.6.10-4: replay of completed decision refused (409); revoked session blocked (401)
  const replayBlocked = await manager.verifyCoSignSubmission({
    sessionToken: claimed.session.sessionToken,
    requestId: 'req_mobile_16e',
    expectedTermsDigest: termsDigest,
    decisionReceipt: phoneReceipt,
  });
  assert.equal(replayBlocked.ok, false);
  if (!replayBlocked.ok) {
    assert.equal(replayBlocked.status, 409);
    assert.equal(replayBlocked.code, 'COMPANION_DECISION_ALREADY_COMPLETED');
  }
  const duringRevoke = manager.verifyCoSignSubmission(submission);
  assert.equal(manager.revokeSession(claimed.session.sessionToken), true);
  const revoked = await duringRevoke;
  assert.ok(!revoked.ok && revoked.code === 'INVALID_COMPANION_SESSION');
  assert.equal(manager.getSession(claimed.session.sessionToken), undefined);
  const afterRevoke = await manager.verifyCoSignSubmission({
    sessionToken: claimed.session.sessionToken,
    requestId: 'req_mobile_16e_next',
    expectedTermsDigest: termsDigest,
    decisionReceipt: phoneReceipt,
  });
  assert.equal(afterRevoke.ok, false);
  if (!afterRevoke.ok) {
    assert.equal(afterRevoke.status, 401);
    assert.equal(afterRevoke.code, 'INVALID_COMPANION_SESSION');
  }

  const policy = { enabled: true, requiredSignatures: 2 };
  const step1 = await evaluateQuorumCoSignature({
    policy,
    existingSignatures: [],
    incomingReceipt: desktopReceipt,
    signerRole: 'owner',
    expectedRequestId: 'req_mobile_16e',
    expectedLobbyId: 'lobby-mobile-16e',
    expectedAgentId: 'escrow-agent',
    expectedTermsDigest: termsDigest,
    expectedDecision: 'approved',
  });
  assert.equal(step1.ok, true);
  if (!step1.ok) throw new Error('step1 quorum failed');
  assert.equal(step1.committed, false);

  const quorumEval = await evaluateQuorumCoSignature({
    policy,
    existingSignatures: step1.quorumState.signatures,
    incomingReceipt: phoneReceipt,
    signerRole: 'approver',
    expectedRequestId: 'req_mobile_16e',
    expectedLobbyId: 'lobby-mobile-16e',
    expectedAgentId: 'escrow-agent',
    expectedTermsDigest: termsDigest,
    expectedDecision: 'approved',
  });
  assert.equal(quorumEval.ok, true);
  if (quorumEval.ok) {
    assert.equal(quorumEval.committed, true);
    assert.equal(quorumEval.quorumState.status, 'quorum_met');
    assert.equal(quorumEval.quorumState.collected_signatures, 2);
  }
  console.log('  [PASS] Check 2: Remote ES256 Passkey co-sign completes 2-of-2 quorum & guards fail closed');

  // Check 3: Push alert SSRF guard, secret redaction & HMAC-SHA256 verification
  const ssrfBlocked = await dispatchCompanionPushAlert('https://169.254.169.254/push', {
    alertId: 'al_1',
    lobbyId: 'lobby-mobile-16e',
    requestId: 'req_mobile_16e',
    title: 'Approval required',
    summary: 'Review terms',
    termsDigest,
    quorumProgress: '1/2',
    companionUrl: pair.qrUrl,
    createdAt: nowIso,
  });
  assert.equal(ssrfBlocked.ok, false);

  let receivedPushBody = '';
  let receivedPushSig = '';
  const pushSecret = 'push_hmac_secret_16e';
  const pushServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    receivedPushBody = Buffer.concat(chunks).toString('utf8');
    receivedPushSig = String(req.headers['x-agent-os-signature'] ?? '');
    res.statusCode = 200;
    res.end('ok');
  });
  await new Promise<void>((r) => pushServer.listen(0, '127.0.0.1', r));
  const pushPort = (pushServer.address() as { port: number }).port;
  try {
    const sent = await dispatchCompanionPushAlert(
      `http://127.0.0.1:${pushPort}/push`,
      {
        alertId: 'al_2',
        lobbyId: 'lobby-mobile-16e',
        requestId: 'req_mobile_16e',
        title: 'Approval required',
        summary: 'Background agent paused with secret sk-ant-api03-SHOULD-REDACT-123456',
        termsDigest,
        quorumProgress: '1/2',
        companionUrl: pair.qrUrl,
        createdAt: nowIso,
      },
      { hmacSecret: pushSecret, allowLoopback: true },
    );
    assert.equal(sent.ok, true);
    assert.ok(!receivedPushBody.includes('SHOULD-REDACT'));
    const expectedSig = `sha256=${createHmac('sha256', pushSecret).update(receivedPushBody, 'utf8').digest('hex')}`;
    assert.equal(receivedPushSig, expectedSig);
  } finally {
    await new Promise<void>((r) => pushServer.close(() => r()));
  }
  console.log('  [PASS] Check 3: Push alert SSRF guard, secret redaction & HMAC-SHA256 delivery verified');

  // Check 4: Built-in apps/lobby-web Mobile Companion PWA files present & valid
  const manifestPath = resolve(REPO_ROOT, 'apps', 'lobby-web', 'manifest.webmanifest');
  const swPath = resolve(REPO_ROOT, 'apps', 'lobby-web', 'sw.js');
  const htmlPath = resolve(REPO_ROOT, 'apps', 'lobby-web', 'companion.html');
  assert.equal(existsSync(manifestPath), true);
  assert.equal(existsSync(swPath), true);
  assert.equal(existsSync(htmlPath), true);

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { start_url?: string; display?: string };
  assert.equal(manifest.start_url, '/companion.html');
  assert.equal(manifest.display, 'standalone');

  const swSrc = readFileSync(swPath, 'utf8');
  assert.ok(swSrc.includes("startsWith('/api/')"), 'Service worker must never cache /api/ routes');

  const htmlSrc = readFileSync(htmlPath, 'utf8');
  assert.ok(htmlSrc.includes('manifest.webmanifest'));
  assert.ok(htmlSrc.includes('/sw.js'));
  assert.ok(htmlSrc.includes('btn-cosign-passkey'));
  assert.ok(htmlSrc.includes('btn-cosign-wc2'));
  console.log('  [PASS] Check 4: Built-in apps/lobby-web Mobile Companion PWA manifest, SW & UI verified');

  console.log('\nPASS: verify-mobile-companion (4/4 checks passed)');
}

run().catch((err) => {
  console.error('FAIL: verify-mobile-companion:', err);
  process.exit(1);
});
