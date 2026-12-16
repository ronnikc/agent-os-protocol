// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * PR D2 Verification Gate: Isolated-Origin Browser Dedicated Self-Custody Web Wallet,
 * Storage Eviction Recovery, Alias Isolation, Scoped Order Signing & Subdomain Infrastructure.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist as englishWordlist } from '@scure/bip39/wordlists/english';
import * as ccdSdk from '@concordium/web-sdk';
import { startWalletSignerServer } from '../../apps/wallet-signer/server.js';

const ROOT = resolve(process.cwd());

async function main(): Promise<void> {
  console.log('\n=== PR D2 Verification: Isolated-Origin Browser Dedicated Self-Custody Signer & Infrastructure ===');

  // 1. Build self-hosted zero-CDN browser bundle cleanly
  execFileSync(process.execPath, [join(ROOT, 'scripts/build-wallet-signer-bundle.mjs')], { stdio: 'pipe' });
  const bundlePath = join(ROOT, 'apps/wallet-signer/public/vendor/concordium-wallet-sdk.mjs');
  assert.equal(existsSync(bundlePath), true, 'Self-hosted Concordium wallet SDK bundle must build cleanly');

  // 2. Start isolated wallet-signer HTTP server & verify strict CSP / headers / zero third-party scripts
  const srv = await startWalletSignerServer({ port: 0, host: '127.0.0.1', revision: 'pr-d2-test' });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const csp = healthRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'self'"), 'CSP must enforce default-src self');
    assert.ok(csp.includes("script-src 'self' 'wasm-unsafe-eval'"), 'CSP must disallow third-party scripts');
    assert.ok(csp.includes("frame-ancestors 'none'"), 'CSP must block iframe embedding');
    assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(healthRes.headers.get('referrer-policy'), 'no-referrer');
    const healthJson = (await healthRes.json()) as { ok: boolean; originIsolation: boolean; thirdPartyScripts: boolean };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.originIsolation, true);
    assert.equal(healthJson.thirdPartyScripts, false);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.equal(html.includes('esm.sh'), false, 'Isolated wallet origin must NEVER reference external CDNs');
    assert.equal(html.includes('analytics'), false, 'Isolated wallet origin must NEVER include analytics');

    const bundleRes = await fetch(`${base}/vendor/concordium-wallet-sdk.mjs`, { method: 'HEAD' });
    assert.equal(bundleRes.status, 200, 'Self-hosted SDK bundle must be served from the isolated origin');
  } finally {
    await srv.close();
  }
  console.log('  [PASS] D2-01: Isolated wallet-signer HTTP server, strict CSP, zero CDN/third-party scripts & self-hosted SDK bundle verified');

  // 3. Test portable WebCrypto vault core, storage eviction recovery, alias rejection, origin guard & scoped signing
  const walletCoreUrl = new URL('../../apps/wallet-signer/public/wallet-core.js', import.meta.url).href;
  const core = (await import(walletCoreUrl)) as any;
  const sdk = {
    ...ccdSdk,
    generateMnemonic,
    validateMnemonic,
    mnemonicToSeedSync,
    englishWordlist,
  };

  const ownerAddrObj = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 11) & 0xff).buffer);
  const ownerAliasObj = ccdSdk.AccountAddress.getAlias(ownerAddrObj, 7);
  const dedicatedAddrObj = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 91) & 0xff).buffer);
  const merchantAddrObj = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 141) & 0xff).buffer);

  // Reject owner account AND Concordium 29-byte alias!
  assert.throws(
    () => core.assertDedicatedDistinctFromOwner(sdk, ownerAddrObj.address, ownerAddrObj.address),
    /PAYER_IS_OWNER_ACCOUNT_OR_ALIAS/,
  );
  assert.throws(
    () => core.assertDedicatedDistinctFromOwner(sdk, ownerAddrObj.address, ownerAliasObj.address),
    /PAYER_IS_OWNER_ACCOUNT_OR_ALIAS/,
  );
  core.assertDedicatedDistinctFromOwner(sdk, ownerAddrObj.address, dedicatedAddrObj.address);

  // Generate 24-word seed, verify recovery quiz, seal with AES-256-GCM + PBKDF2-SHA256, test wrong passphrase & tamper!
  const mnemonic = core.generateFreshWalletSeed(sdk);
  assert.equal(mnemonic.split(/\s+/).length, 24);
  const words = mnemonic.split(/\s+/);
  const quizIdx: number[] = core.pickRecoveryChallengeIndices(24);
  const goodAnswers = Object.fromEntries(quizIdx.map((i) => [String(i), words[i]]));
  const badAnswers = Object.fromEntries(quizIdx.map((i) => [String(i), 'wrongword']));
  assert.equal(core.verifyRecoveryChallenge(mnemonic, goodAnswers), true);
  assert.equal(core.verifyRecoveryChallenge(mnemonic, badAnswers), false);

  const derived = core.deriveHdSigningMaterial(sdk, { mnemonic, network: 'ccd:testnet' });
  const sealed = await core.sealIsolatedVaultEnvelope({
    plaintextPayload: { mnemonic, signingKeyHex: derived.signingKeyHex, network: 'ccd:testnet' },
    passphrase: 'DedicatedVaultStrongPassword!2026',
    iterations: 20_000, // Fast test iteration count; production defaults to 600,000
    publicMetadata: {
      network: 'ccd:testnet',
      backupVerified: true,
      ownerAccountAddress: ownerAddrObj.address,
      dedicatedAccountAddress: dedicatedAddrObj.address,
      dedicatedPublicKeyHex: derived.publicKeyHex,
      accountStatus: 'confirmed',
    },
  });
  assert.equal(JSON.stringify(sealed).includes(mnemonic), false, 'Encrypted envelope must NEVER expose plaintext seed');
  assert.equal(JSON.stringify(sealed).includes(derived.signingKeyHex), false, 'Encrypted envelope must NEVER expose signing key');

  // Wrong passphrase & tampered ciphertext MUST fail closed!
  await assert.rejects(() => core.unsealIsolatedVaultEnvelope(sealed, 'WrongPassphrase!2026'), /VAULT_UNLOCK_FAILED/);
  const tampered = structuredClone(sealed);
  tampered.cipher.ciphertextHex = (tampered.cipher.ciphertextHex.startsWith('ff') ? '00' : 'ff') + tampered.cipher.ciphertextHex.slice(2);
  await assert.rejects(() => core.unsealIsolatedVaultEnvelope(tampered, 'DedicatedVaultStrongPassword!2026'), /VAULT_UNLOCK_FAILED/);

  // Simulated browser storage eviction -> restore from exported encrypted JSON backup!
  const exportedBackupJson = JSON.stringify(sealed);
  const restoredPayload = await core.unsealIsolatedVaultEnvelope(JSON.parse(exportedBackupJson), 'DedicatedVaultStrongPassword!2026');
  assert.equal(restoredPayload.mnemonic, mnemonic);
  assert.equal(restoredPayload.signingKeyHex, derived.signingKeyHex);
  console.log('  [PASS] D2-02: WebCrypto AES-256-GCM vault, 24-word recovery quiz, storage-eviction backup restore & 29-byte alias rejection verified');

  // 4. Origin allowlist, Proof-of-Control, locked refusal, scoped order signing, cap enforcement & Return of Funds
  assert.equal(core.isAllowedLauncherOrigin('https://agent-os-protocol.com', ['https://agent-os-protocol.com']), true);
  assert.equal(core.isAllowedLauncherOrigin('https://evil.example.com', ['https://agent-os-protocol.com']), false);

  const pop = await core.buildProofOfControlSignature(sdk, {
    signingKeyHex: restoredPayload.signingKeyHex,
    network: 'ccd:testnet',
    dedicatedAddress: dedicatedAddrObj.address,
    challengeNonce: 'a1b2c3d4e5f60708090a0b0c0d0e0f10',
  });
  assert.ok(pop.message.includes(dedicatedAddrObj.address));
  assert.ok(pop.signature);

  const journal = new Map();
  // Locked / offline wallet MUST refuse signing!
  await assert.rejects(
    () =>
      core.signScopedAuthorizedOrderInWallet(sdk, {
        unlockedSession: { ...sealed.publicMetadata, unlocked: false },
        signingKeyHex: '',
        orderRequest: {
          orderId: 'ord_d2_locked',
          network: 'ccd:testnet',
          payerAddress: dedicatedAddrObj.address,
          destination: merchantAddrObj.address,
          amountMicroCcd: '5000000',
          nonce: '1',
          policyDigest: 'pol_digest_1',
        },
        signedOrderJournal: journal,
      }),
    /WALLET_OFFLINE/,
  );

  // Exceeding session per-order cap MUST fail closed!
  const activeSession = {
    ...sealed.publicMetadata,
    unlocked: true,
    boundPolicyDigest: 'pol_digest_1',
    maxPerOrderMicroCcd: '5000000',
    sessionExpiresAtSec: Math.floor(Date.now() / 1000) + 3600,
  };
  await assert.rejects(
    () =>
      core.signScopedAuthorizedOrderInWallet(sdk, {
        unlockedSession: activeSession,
        signingKeyHex: restoredPayload.signingKeyHex,
        orderRequest: {
          orderId: 'ord_d2_overcap',
          network: 'ccd:testnet',
          payerAddress: dedicatedAddrObj.address,
          destination: merchantAddrObj.address,
          amountMicroCcd: '5000001', // +1 microCCD above cap!
          nonce: '1',
          policyDigest: 'pol_digest_1',
        },
        signedOrderJournal: journal,
      }),
    /POLICY_PER_ORDER_EXCEEDED/,
  );

  // Exact in-policy order signs cleanly with deterministic 64-hex Concordium txHash & blocks conflicting replay!
  const signedOrder = await core.signScopedAuthorizedOrderInWallet(sdk, {
    unlockedSession: activeSession,
    signingKeyHex: restoredPayload.signingKeyHex,
    orderRequest: {
      orderId: 'ord_d2_ok_1',
      network: 'ccd:testnet',
      payerAddress: dedicatedAddrObj.address,
      destination: merchantAddrObj.address,
      amountMicroCcd: '5000000',
      nonce: '2',
      policyDigest: 'pol_digest_1',
    },
    signedOrderJournal: journal,
  });
  assert.match(signedOrder.txHash, /^[0-9a-f]{64}$/i);
  assert.ok(signedOrder.serializedTxHex.length > 64);

  await assert.rejects(
    () =>
      core.signScopedAuthorizedOrderInWallet(sdk, {
        unlockedSession: activeSession,
        signingKeyHex: restoredPayload.signingKeyHex,
        orderRequest: {
          orderId: 'ord_d2_ok_1',
          network: 'ccd:testnet',
          payerAddress: dedicatedAddrObj.address,
          destination: merchantAddrObj.address,
          amountMicroCcd: '4000000', // Conflicting replay!
          nonce: '2',
          policyDigest: 'pol_digest_1',
        },
        signedOrderJournal: journal,
      }),
    /CONFLICTING_ORDER_REPLAY/,
  );

  // Owner-only Return of Funds returns strictly to ownerAccountAddress!
  const retFunds = await core.signOwnerReturnOfFundsInWallet(sdk, {
    unlockedSession: activeSession,
    signingKeyHex: restoredPayload.signingKeyHex,
    amountMicroCcd: '12000000',
    nonce: 3n,
  });
  assert.equal(retFunds.destination, ownerAddrObj.address);
  assert.match(retFunds.txHash, /^[0-9a-f]{64}$/i);
  console.log('  [PASS] D2-03: Origin isolation, PoP challenge, offline refusal, scoped signing cap enforcement, replay block & Return of Funds verified');

  // 5. Infrastructure, Subdomain, TLS, Apache, Deploy Workflow & /launch/ Integration Audit
  const apacheWallet = readFileSync(join(ROOT, 'deploy/apache-wallet-signer.conf'), 'utf8');
  const apacheLobby = readFileSync(join(ROOT, 'deploy/apache-lobby.conf'), 'utf8');
  const eco = readFileSync(join(ROOT, 'deploy/ecosystem.config.cjs'), 'utf8');
  const deployYml = readFileSync(join(ROOT, '.github/workflows/deploy.yml'), 'utf8');
  const infraDoc = readFileSync(join(ROOT, 'docs/wallet-signer-infrastructure.md'), 'utf8');
  const launchHtml = readFileSync(join(ROOT, 'apps/website/launch/index.html'), 'utf8');
  const launchJs = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');

  assert.ok(apacheWallet.includes('ServerName wallet.agent-os-protocol.com') && apacheWallet.includes('127.0.0.1:4803'));
  assert.ok(apacheWallet.includes('Strict-Transport-Security') && apacheWallet.includes('X-Frame-Options "DENY"'));
  assert.ok(apacheLobby.includes('/api/v1/hosted-balance/') && apacheLobby.includes('/api/v1/hosted-tasks'));
  assert.ok(eco.includes("name: 'wallet-signer'") && eco.includes('4803'));
  assert.ok(deployYml.includes('Deploy isolated wallet-signer') && deployYml.includes('npm run build-wallet-signer'));
  assert.ok(infraDoc.includes('wallet.agent-os-protocol.com') && infraDoc.includes('Clear Site Data'));
  assert.ok(launchHtml.includes('id="dedicated-web-wallet-panel"') && launchHtml.includes('id="btn-open-dedicated-create"'));
  assert.ok(launchHtml.includes('id="dedicated-fund-amount"') && launchHtml.includes('value=""'));
  assert.ok(launchJs.includes('https://wallet.agent-os-protocol.com') && launchJs.includes('DEDICATED_PAYER_PROVEN'));
  console.log('  [PASS] D2-04: Subdomain Apache/TLS vhost, PM2 config, deploy workflow, recovery runbook & /launch/ bridge verified');

  console.log('\nPR D2 isolated-origin dedicated self-custody signer verification passed cleanly.\n');
}

main().catch((err) => {
  console.error('FAIL verify-pr-d2-isolated-wallet-signer:', err);
  process.exit(1);
});
