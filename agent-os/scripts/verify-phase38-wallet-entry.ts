// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.1 Verification Suite:
 * Standalone Wallet Entry, Guided Launch Integration & Origin/Nonce/Expiry Security.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startWalletSignerServer } from '../../apps/wallet-signer/server.js';

const ROOT = process.cwd();

async function main(): Promise<void> {
  console.log('\n=== Phase 38 Sprint 38.0.1: Standalone Wallet Entry & Guided Launch Bridge ===');

  const coreUrl = pathToFileURL(join(ROOT, 'apps/wallet-signer/public/wallet-core.js')).href;
  const core = await import(coreUrl);
  const allowed = ['https://agent-os-protocol.com', 'https://www.agent-os-protocol.com'];
  const nowSec = 1_800_000_000;

  // 1. Standalone entry detection (First Visit vs Returning Local Mode)
  const firstVisit = core.detectWalletEntryMode({
    hasSavedVault: false,
    launcherOrigin: '',
    allowedLauncherOrigins: allowed,
    nowSec,
  });
  assert.equal(firstVisit.mode, 'newWallet', 'Direct visit without saved vault must route to newWallet');

  const returningLocal = core.detectWalletEntryMode({
    hasSavedVault: true,
    launcherOrigin: '',
    allowedLauncherOrigins: allowed,
    nowSec,
  });
  assert.equal(returningLocal.mode, 'wallet', 'Direct visit with saved vault must route to wallet');

  // 2. Launch handoff positive & negative controls (origin, nonce, expiry)
  const validPair = core.detectWalletEntryMode({
    hasSavedVault: true,
    launcherOrigin: 'https://agent-os-protocol.com',
    allowedLauncherOrigins: allowed,
    nonce: 'nonce_abc123456789',
    expiresAtSec: nowSec + 300,
    nowSec,
  });
  assert.equal(validPair.mode, 'pair', 'Allowlisted origin with fresh nonce must enter pair mode');

  const forgedOrigin = core.detectWalletEntryMode({
    hasSavedVault: true,
    launcherOrigin: 'https://evil-phish.example',
    allowedLauncherOrigins: allowed,
    nonce: 'nonce_abc123456789',
    expiresAtSec: nowSec + 300,
    nowSec,
  });
  assert.equal(forgedOrigin.mode, 'rejected');
  assert.equal(forgedOrigin.code, 'UNTRUSTED_LAUNCHER_ORIGIN');

  const expiredReq = core.detectWalletEntryMode({
    hasSavedVault: true,
    launcherOrigin: 'https://agent-os-protocol.com',
    allowedLauncherOrigins: allowed,
    nonce: 'nonce_abc123456789',
    expiresAtSec: nowSec - 10,
    nowSec,
  });
  assert.equal(expiredReq.mode, 'rejected');
  assert.equal(expiredReq.code, 'HANDOFF_EXPIRED');

  const badNonce = core.detectWalletEntryMode({
    hasSavedVault: false,
    launcherOrigin: 'https://agent-os-protocol.com',
    allowedLauncherOrigins: allowed,
    nonce: '<script>alert(1)</script>',
    expiresAtSec: nowSec + 300,
    nowSec,
  });
  assert.equal(badNonce.mode, 'rejected');
  assert.equal(badNonce.code, 'INVALID_HANDOFF_NONCE');
  console.log('  [PASS] 38.0.1-1: Standalone entry routing & origin/nonce/expiry fail-closed checks');

  // 3. Popup-blocked & mobile tab resume state safety (zero secrets)
  const resumeObj = core.buildMobileResumeState({
    launcherOrigin: 'https://agent-os-protocol.com',
    allowedLauncherOrigins: allowed,
    network: 'mainnet',
    step: 'pair',
    nonce: 'resume_nonce_987654321',
    expiresAtSec: nowSec + 600,
  });
  assert.equal(resumeObj.network, 'ccd:mainnet');
  assert.ok(!('passphrase' in resumeObj) && !('signingKeyHex' in resumeObj) && !('mnemonic' in resumeObj));
  const parsedResume = core.parseMobileResumeState(JSON.stringify(resumeObj), allowed, nowSec + 100);
  assert.equal(parsedResume?.launcherOrigin, 'https://agent-os-protocol.com');
  const expiredResume = core.parseMobileResumeState(JSON.stringify(resumeObj), allowed, nowSec + 999);
  assert.equal(expiredResume, null, 'Expired mobile resume metadata must be discarded fail-closed');
  assert.throws(
    () => core.buildMobileResumeState({ launcherOrigin: 'https://evil.example', allowedLauncherOrigins: allowed }),
    /UNTRUSTED_LAUNCHER_ORIGIN/,
  );
  console.log('  [PASS] 38.0.1-2: Secret-free mobile tab / popup-blocked resume state verified');

  // 4. DOM & server CSP verification
  const html = readFileSync(join(ROOT, 'apps/wallet-signer/public/index.html'), 'utf8');
  assert.ok(html.includes('href="/design-system.css"'), 'Wallet must load shared /design-system.css');
  assert.ok(html.includes('id="entry-first-visit"'), 'First Visit card missing');
  assert.ok(html.includes('id="entry-returning"'), 'Returning Local Mode card missing');
  assert.ok(html.includes('id="handoff-recovery-panel"'), 'Popup-blocked / mobile resume panel missing');
  assert.ok(!html.includes('Waiting for verified origin handshake'), 'Dead-end handshake copy must be removed');
  assert.ok(html.includes('Main Owner Wallet') && html.includes('Dedicated Agent Wallet') && html.includes('Payment Sponsor'));

  const srv = await startWalletSignerServer({ port: 0, host: '127.0.0.1' });
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.ok(csp.includes("script-src 'self'"));
  } finally {
    await srv.close();
  }
  console.log('  [PASS] 38.0.1-3: Standalone entry DOM, role disclosures & strict CSP headers verified');

  // 5. Real launcher handoff continuity: blocked popup draft preservation, expired request rejection,
  //    and secret-free return URL contract across apps/website/launch/app.js & apps/wallet-signer/public/app.js
  const launchAppSrc = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
  const walletAppSrc = readFileSync(join(ROOT, 'apps/wallet-signer/public/app.js'), 'utf8');

  assert.ok(
    launchAppSrc.includes('saveProfileToLocalStorage()') &&
      launchAppSrc.includes('Continue in Wallet Tab') &&
      launchAppSrc.includes("walletResume === 'expired'"),
    'Launcher must preserve safe agent draft on blocked popup, expose a fallback tab link, and handle expired/ready walletResume returns',
  );
  assert.ok(
    walletAppSrc.includes("entryDecision.code === 'HANDOFF_EXPIRED'") &&
      walletAppSrc.includes("walletResume: expired ? 'expired' : 'ready'") &&
      walletAppSrc.includes('parseMobileResumeState(rawResume, state.allowedLauncherOrigins)'),
    'Wallet must fail closed on expired handoffs/resume state and navigate back with a secret-free walletResume parameter',
  );
  // Ensure return URL code (excluding comments) never puts passphrase, mnemonic, signingKeyHex, nonce, or token in query parameters
  const resumeHandlerMatch = walletAppSrc.match(/\$\('btn-resume-launch-handoff'\)[\s\S]*?window\.location\.assign\([^\n]+\);/);
  assert.ok(resumeHandlerMatch, 'btn-resume-launch-handoff handler must exist');
  const resumeHandlerCode = resumeHandlerMatch[0].replace(/\/\/[^\n]*/g, '');
  assert.equal(
    /passphrase|mnemonic|signingKey|privateKey|pairingChallenge|nonce|token/i.test(resumeHandlerCode),
    false,
    'Return-to-Launch navigation URL must never carry secrets, nonces, or tokens',
  );
  console.log('  [PASS] 38.0.1-4: Launcher blocked-popup draft preservation, expired handoff rejection & secret-free return continuity verified');
}

main().catch((err) => {
  console.error('FAIL verify-phase38-wallet-entry:', err);
  process.exit(1);
});
