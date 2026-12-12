// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 29.2.0 Verification Gate (`AO-29C`):
 * Hardware FIDO2 / Biometric Passkey DecisionReceipt Verification (TS + Python)
 * & Animated Multi-Frame Air-Gapped QR Co-Signing Ceremony Codec.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  QR_FRAME_CORRUPTED_CODE,
  QR_INCOMPLETE_FRAMES_CODE,
  WEBAUTHN_CHALLENGE_MISMATCH_CODE,
  WEBAUTHN_RP_ID_MISMATCH_CODE,
  WEBAUTHN_SIGN_COUNT_ROLLBACK_CODE,
  WEBAUTHN_UV_REQUIRED_CODE,
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  decodeAirGapQrFrames,
  encodeAirGapQrFrames,
  signWebAuthnFido2DecisionReceipt,
  verifyWebAuthnFido2DecisionReceipt,
} from '@agent-os-protocol/protocol-core';

async function main() {
  console.log('\n=== Sprint 29.2.0 — Hardware FIDO2/Passkey Receipts & Air-Gapped QR Ceremony (AO-29C) ===');

  const p256 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const termsDigest = computeRequestTermsDigest({
    title: 'Approve 25,000 EUR treasury payout',
    category: 'payment',
    terms: { amount: '25000', currency: 'EUR' },
  });
  const payload = buildDecisionReceiptPayload({
    request_id: 'req-fido2-001',
    decision: 'approved',
    decided_by: 'did:ccd:cfo-yubikey',
    terms_digest: termsDigest,
  });

  const receipt = signWebAuthnFido2DecisionReceipt({
    payload,
    privateKey: p256.privateKey,
    publicKey: p256.publicKey,
    credentialIdBase64Url: 'Y3JlZC15dWJpa2V5LTAx',
    rpId: 'agent-os-protocol.com',
    origin: 'https://agent-os-protocol.com',
    signCount: 42,
    userPresent: true,
    userVerified: true,
  });

  // 1. Valid hardware FIDO2 receipt
  const ok = verifyWebAuthnFido2DecisionReceipt(receipt, {
    expectedRpId: 'agent-os-protocol.com',
    expectedOrigin: 'https://agent-os-protocol.com',
    expectedTermsDigest: termsDigest,
    trustedPublicKeyPems: [receipt.signer.publicKeyPem],
    requireUserVerification: true,
    previousSignCount: 41,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.signCount, 42);
  assert.equal(ok.userVerified, true);

  // 2. Fail-closed checks: RP-ID mismatch, UV missing, signCount rollback, challenge mismatch
  const badRp = verifyWebAuthnFido2DecisionReceipt(receipt, { expectedRpId: 'evil.example' });
  assert.equal(badRp.valid, false);
  assert.equal(badRp.code, WEBAUTHN_RP_ID_MISMATCH_CODE);

  const rollback = verifyWebAuthnFido2DecisionReceipt(receipt, {
    expectedRpId: 'agent-os-protocol.com',
    previousSignCount: 42,
  });
  assert.equal(rollback.valid, false);
  assert.equal(rollback.code, WEBAUTHN_SIGN_COUNT_ROLLBACK_CODE);

  const noUvReceipt = signWebAuthnFido2DecisionReceipt({
    payload,
    privateKey: p256.privateKey,
    publicKey: p256.publicKey,
    credentialIdBase64Url: 'Y3JlZC15dWJpa2V5LTAx',
    rpId: 'agent-os-protocol.com',
    origin: 'https://agent-os-protocol.com',
    signCount: 43,
    userPresent: true,
    userVerified: false,
  });
  const noUvCheck = verifyWebAuthnFido2DecisionReceipt(noUvReceipt, {
    expectedRpId: 'agent-os-protocol.com',
    requireUserVerification: true,
  });
  assert.equal(noUvCheck.valid, false);
  assert.equal(noUvCheck.code, WEBAUTHN_UV_REQUIRED_CODE);

  const badTerms = verifyWebAuthnFido2DecisionReceipt(receipt, {
    expectedRpId: 'agent-os-protocol.com',
    expectedTermsDigest: '0'.repeat(64),
  });
  assert.equal(badTerms.valid, false);
  assert.equal(badTerms.code, WEBAUTHN_CHALLENGE_MISMATCH_CODE);
  console.log('  [PASS] TypeScript WebAuthn/FIDO2 ES256 hardware receipt verification & 4 fail-closed guards verified');

  // 3. Zero-dep Python WebAuthn envelope cross-verification
  const pyCode = [
    'import json, sys',
    'sys.path.insert(0, "sdks/python/agent_os_bridge")',
    'from agent_os_bridge import verify_webauthn_fido2_envelope',
    'rec = json.loads(sys.stdin.read())',
    'ok, err, cnt = verify_webauthn_fido2_envelope(rec, "agent-os-protocol.com", require_user_verification=True, previous_sign_count=41)',
    'assert ok and err is None and cnt == 42, (ok, err, cnt)',
    'ok2, err2, _ = verify_webauthn_fido2_envelope(rec, "evil.example")',
    'assert not ok2 and err2 == "WEBAUTHN_RP_ID_MISMATCH"',
    'print("PY_WEBAUTHN_OK")',
  ].join('\n');
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  const pyOut = execFileSync(pyBin, ['-c', pyCode], {
    input: JSON.stringify(receipt),
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ok(pyOut.includes('PY_WEBAUTHN_OK'));
  console.log('  [PASS] Python zero-dep WebAuthn/FIDO2 envelope cross-verification verified');

  // 4. Air-Gapped Animated Multi-Frame QR Co-Signing Ceremony round-trip (out-of-order + tamper + missing frame)
  const encoded = encodeAirGapQrFrames(receipt, { maxChunkChars: 120 });
  assert.ok(encoded.frameCount >= 3);
  const shuffled = [...encoded.frames].reverse();
  const decoded = decodeAirGapQrFrames<typeof receipt>(shuffled, encoded.payloadSha256);
  assert.equal(decoded.ok, true);
  if (decoded.ok) assert.equal(decoded.payload.payload_digest, receipt.payload_digest);

  const corrupted = [...encoded.frames];
  corrupted[0] = `${corrupted[0].slice(0, -2)}ZZ`;
  const badCrc = decodeAirGapQrFrames(corrupted);
  assert.equal(badCrc.ok, false);
  if (!badCrc.ok) assert.equal(badCrc.code, QR_FRAME_CORRUPTED_CODE);

  const missing = encoded.frames.slice(0, -1);
  const incomplete = decodeAirGapQrFrames(missing);
  assert.equal(incomplete.ok, false);
  if (!incomplete.ok) assert.equal(incomplete.code, QR_INCOMPLETE_FRAMES_CODE);
  console.log(`  [PASS] Air-Gapped QR multi-frame codec (${encoded.frameCount} frames, out-of-order reassembly, CRC32 & SHA-256 guards) verified`);
}

main().catch((err) => {
  console.error('[verify-hardware-and-qr-signing] FAILED:', err);
  process.exit(1);
});
