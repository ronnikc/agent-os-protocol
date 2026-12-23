// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Sprint 41.0.6 Verification Gate:
 * Concordium, Trust, Air-Gapped Fail-Closed Offline Verifier & Demo Status Parity.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { webcrypto } from 'node:crypto';
// @ts-expect-error Browser ESM verifier module
import { verifyArtifactOffline, canonicalizeJson, bytesToHex, initVerifierPage } from '../../apps/website/verify/verifier.js';

const ROOT = process.cwd();
const enc = new TextEncoder();

async function main() {
  console.log('\n=== Phase 41 (Sprint 41.0.6) — Trust, Proof Boundaries & Fail-Closed Verifier Gate ===');

  const subtle = webcrypto.subtle;

  // 1. Real Ed25519 cryptographic positive + negative verification vectors
  const kp = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pubHex = bytesToHex(new Uint8Array(await subtle.exportKey('raw', kp.publicKey)));

  const validPayload = {
    schema: 'agent-os/decision-receipt/v2',
    version: 2,
    receiptId: 'rcpt-gate-41-001',
    spendMode: 'browse-only',
    maxSpendUsd: 0,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  const validSig = bytesToHex(
    new Uint8Array(await subtle.sign('Ed25519', kp.privateKey, enc.encode(canonicalizeJson(validPayload)))),
  );
  const validEnvelope = JSON.stringify({
    payload: validPayload,
    algorithm: 'Ed25519',
    publicKey: pubHex,
    signature: validSig,
  });

  // 1a. Valid signed artifact + matching pinned key => Verified (offline)
  const okRes = await verifyArtifactOffline(validEnvelope, { pinnedKeys: pubHex });
  assert.equal(okRes.verifiedOffline, true, `Expected valid signature to verify: ${JSON.stringify(okRes)}`);
  assert.equal(okRes.verdict, 'Verified (offline)');
  assert.ok(okRes.proofScopeNote.includes('ONLY'), 'Must include explicit proof-scope boundary note');

  // A pending upload or verification must never re-apply a previous verdict after edits.
  const field = () => Object.assign(new EventTarget(), { value: '', textContent: '', disabled: false });
  let finishRead!: (json: string) => void;
  const upload = new Promise<string>((resolve) => { finishRead = resolve; });
  const fields = {
    artifactInput: field(), pinnedKeysInput: field(), verifyBtn: field(), verifyScopeTag: field(),
    verifyOut: field(), verifyBadge: field(),
    artifactFile: Object.assign(field(), { files: [{ text: () => upload }] }),
  };
  initVerifierPage({ getElementById: (id: keyof typeof fields) => fields[id] });
  fields.artifactInput.value = validEnvelope;
  fields.pinnedKeysInput.value = pubHex;
  fields.verifyBtn.dispatchEvent(new Event('click'));
  for (let i = 0; i < 100 && fields.verifyBtn.disabled; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fields.verifyScopeTag.textContent, 'VERIFIED_OFFLINE');
  fields.pinnedKeysInput.value = '';
  fields.pinnedKeysInput.dispatchEvent(new Event('input'));
  assert.equal(fields.verifyScopeTag.textContent, 'NOT_CHECKED');
  assert.ok(!fields.verifyOut.textContent.includes('VERIFIED_OFFLINE'));
  fields.artifactFile.dispatchEvent(new Event('change'));
  fields.artifactInput.value = '{"newer":true}';
  fields.artifactInput.dispatchEvent(new Event('input'));
  finishRead(validEnvelope);
  await upload;
  assert.equal(fields.artifactInput.value, '{"newer":true}');
  assert.equal(fields.verifyScopeTag.textContent, 'NOT_CHECKED');
  assert.equal(fields.verifyBtn.disabled, false);
  console.log('  [PASS] Edited inputs clear verification and supersede pending file reads');

  // 1b. Valid signature WITHOUT pinned key => Fail-closed Unverified!
  const unpinnedRes = await verifyArtifactOffline(validEnvelope, { pinnedKeys: '' });
  assert.equal(unpinnedRes.verifiedOffline, false, 'Unpinned signature MUST fail closed');
  assert.equal(unpinnedRes.verdict, 'Unverified');
  assert.equal(unpinnedRes.code, 'UNPINNED_SIGNER');

  // 1c. Valid signature with WRONG pinned key => Fail-closed Unverified!
  const wrongKeyRes = await verifyArtifactOffline(validEnvelope, { pinnedKeys: '00'.repeat(32) });
  assert.equal(wrongKeyRes.verifiedOffline, false, 'Mismatched pinned key MUST fail closed');
  assert.equal(wrongKeyRes.code, 'SIGNER_NOT_PINNED');

  // 1d. Tampered payload with matching pinned key => Fail-closed Unverified!
  const tamperedEnvelope = JSON.stringify({
    payload: { ...validPayload, maxSpendUsd: 500 },
    algorithm: 'Ed25519',
    publicKey: pubHex,
    signature: validSig,
  });
  const tamperedRes = await verifyArtifactOffline(tamperedEnvelope, { pinnedKeys: pubHex });
  assert.equal(tamperedRes.verifiedOffline, false, 'Tampered payload MUST fail closed');
  assert.equal(tamperedRes.code, 'SIGNATURE_INVALID');

  // 1e. Unsigned JSON => Fail-closed Unverified! (Fixes historical hash-only bug)
  const unsignedRes = await verifyArtifactOffline(JSON.stringify({ hello: 'world' }), { pinnedKeys: pubHex });
  assert.equal(unsignedRes.verifiedOffline, false, 'Unsigned JSON MUST NEVER return verifiedOffline=true');
  assert.equal(unsignedRes.code, 'UNSIGNED_ARTIFACT');

  // 1f. Expired signed artifact => Stale!
  const expiredPayload = { ...validPayload, expiresAt: '2020-01-01T00:00:00Z' };
  const expiredSig = bytesToHex(
    new Uint8Array(await subtle.sign('Ed25519', kp.privateKey, enc.encode(canonicalizeJson(expiredPayload)))),
  );
  const expiredRes = await verifyArtifactOffline(
    JSON.stringify({ payload: expiredPayload, algorithm: 'Ed25519', publicKey: pubHex, signature: expiredSig }),
    { pinnedKeys: pubHex },
  );
  assert.equal(expiredRes.verifiedOffline, false, 'Expired artifact MUST NOT be verified');
  assert.equal(expiredRes.verdict, 'Stale');
  assert.equal(expiredRes.code, 'ARTIFACT_EXPIRED');

  // 1g. Unknown algorithm => Unsupported!
  const unsupRes = await verifyArtifactOffline(
    JSON.stringify({ payload: validPayload, algorithm: 'RSA-MD5', publicKey: pubHex, signature: validSig }),
    { pinnedKeys: pubHex },
  );
  assert.equal(unsupRes.verifiedOffline, false);
  assert.equal(unsupRes.verdict, 'Unsupported');
  assert.equal(unsupRes.code, 'UNSUPPORTED_ALGORITHM');

  // 1h. Malformed JSON => Unverified INVALID_JSON
  const badJsonRes = await verifyArtifactOffline('{not-json', { pinnedKeys: pubHex });
  assert.equal(badJsonRes.verifiedOffline, false);
  assert.equal(badJsonRes.code, 'INVALID_JSON');
  console.log('  [PASS] 8/8 fail-closed WebCrypto & pinned-signer offline verification vectors passed');

  // 2. /trust/ 9 proof dimensions & all 7 verdict states + pll-ready-no-custom-contract
  const trustHtml = readFileSync(join(ROOT, 'apps/website/trust/index.html'), 'utf8');
  for (const dim of [
    'Agent identity / registration',
    'Delegated authority',
    'Payment settlement',
    'Fee sponsorship',
    'Artifact delivery',
    'Buyer entitlement',
    'Order recovery',
    'Service availability',
    'User acceptance',
  ]) {
    assert.ok(trustHtml.includes(dim), `/trust/index.html missing proof dimension: ${dim}`);
  }
  for (const state of [
    'Verified (offline)',
    'Independently reproduced',
    'Project-run',
    'Unverified',
    'Stale',
    'Unsupported',
    'Offline',
  ]) {
    assert.ok(trustHtml.includes(state), `/trust/index.html missing status state: ${state}`);
  }
  assert.ok(trustHtml.includes('pll-ready-no-custom-contract'), '/trust/index.html must preserve pll-ready-no-custom-contract');
  assert.ok(!/type=["']password["']/i.test(trustHtml), '/trust/ must never render secret/password inputs');

  // 3. Strict CSP (zero 'unsafe-inline') and zero secret inputs across trust & verifier pages
  for (const rel of [
    'apps/website/trust/index.html',
    'apps/website/verify/index.html',
    'apps/website/mainnet-proof/index.html',
    'apps/website/demo/persona-concordium/index.html',
    'apps/website/try/mission-control.html',
  ]) {
    const full = join(ROOT, rel);
    assert.equal(existsSync(full), true, `Missing ${rel}`);
    const html = readFileSync(full, 'utf8');
    assert.ok(html.includes("script-src 'self'"), `${rel} must enforce script-src 'self'`);
    assert.ok(!html.includes("'unsafe-inline'"), `${rel} must not allow 'unsafe-inline' in CSP`);
    assert.ok(!html.includes('fonts.googleapis.com') && !html.includes('cdn.jsdelivr.net'), `${rel} must use zero external CDNs`);
    assert.ok(!/type=["']password["']/i.test(html), `${rel} must not contain password/passphrase inputs`);
  }

  // 4. Operational status badges on /try/ and /apps/age-of-jarls/ (and byte-sync with apps/age-of-jarls-agent/)
  const tryHtml = readFileSync(join(ROOT, 'apps/website/try/index.html'), 'utf8');
  assert.ok(tryHtml.includes('Project-run') && tryHtml.includes('Simulation'), '/try/ must show clear operational status');
  const jarlsWebsite = readFileSync(join(ROOT, 'apps/website/apps/age-of-jarls/index.html'), 'utf8');
  const jarlsApp = readFileSync(join(ROOT, 'apps/age-of-jarls-agent/index.html'), 'utf8');
  assert.equal(jarlsWebsite, jarlsApp, 'apps/website/apps/age-of-jarls/index.html must stay byte-identical to apps/age-of-jarls-agent/index.html');
  assert.ok(!jarlsWebsite.includes('fonts.googleapis.com'), '/apps/age-of-jarls/ must not load Google Fonts CDN');
  assert.ok(jarlsWebsite.includes('External Game Realm'), '/apps/age-of-jarls/ must show operational status badge');

  // 5. Stale x401/x402/lobby/#marketplace links removed from website index.html & /mainnet-proof canonicalized
  const indexHtml = readFileSync(join(ROOT, 'apps/website/index.html'), 'utf8');
  assert.ok(!indexHtml.includes('/panel/x401-test.html'), 'Stale /panel/x401-test.html link remains in index.html');
  assert.ok(!indexHtml.includes('/panel/x402-merchant.html'), 'Stale /panel/x402-merchant.html link remains in index.html');
  assert.ok(!indexHtml.includes('lobby.agent-os-protocol.com/#marketplace'), 'Stale lobby/#marketplace link remains in index.html');
  const serverTs = readFileSync(join(ROOT, 'apps/website/server.ts'), 'utf8');
  assert.ok(!serverTs.includes('/panel/mainnet-proof.html'), 'server.ts must serve canonical /mainnet-proof/ instead of redirecting to retired /panel/mainnet-proof.html');

  console.log('  [PASS] /trust/, /verify/, /mainnet-proof/, demos, strict CSP & stale link replacements verified (W64-09, W64-19, W64-20)');
}

main().catch((err) => {
  console.error('[verify-phase41-trust-evidence] FAILED:', err);
  process.exit(1);
});
