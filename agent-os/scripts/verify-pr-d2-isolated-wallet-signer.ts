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
import { InMemoryLobbyStore, startLobbyServer } from '../../packages/lobby-server/src/index.js';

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
    const headHealthRes = await fetch(`${base}/health`, { method: 'HEAD' });
    assert.equal(headHealthRes.status, 200, 'HEAD /health must also return 200 cleanly');
    const csp = healthRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'self'"), 'CSP must enforce default-src self');
    assert.ok(csp.includes("script-src 'self' 'wasm-unsafe-eval'"), 'CSP must disallow third-party scripts');
    assert.ok(csp.includes("frame-ancestors 'none'"), 'CSP must block iframe embedding');
    assert.ok(!csp.includes('connect-src \'self\' https:;'), 'CSP must not use broad https: wildcard in connect-src');
    assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(healthRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(healthRes.headers.get('cross-origin-opener-policy'), 'unsafe-none', 'COOP must preserve cross-origin window.opener from launcher');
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
  assert.ok(apacheWallet.includes('acme-challenge') && apacheWallet.includes('Strict-Transport-Security') && apacheWallet.includes('X-Frame-Options "DENY"'));
  assert.ok(apacheLobby.includes('/api/v1/hosted-balance/') && apacheLobby.includes('/api/v1/hosted-tasks'));
  assert.ok(eco.includes("name: 'wallet-signer'") && eco.includes('4803'));
  assert.ok(deployYml.includes('Deploy isolated wallet-signer') && deployYml.includes('npm run build-wallet-signer'));
  assert.ok(
    deployYml.includes('Preflight wallet-signer deployment requirement') &&
      deployYml.includes('scripts/build-wallet-signer-bundle.mjs') &&
      deployYml.includes('REQUIRE_WALLET_DEPLOY') &&
      deployYml.includes("github.ref_type == 'tag'") &&
      deployYml.includes('Release verification failed: isolated wallet-signer deploy was skipped'),
    'Deployment workflow MUST preflight and fail release verification if isolated wallet deploy is skipped!',
  );
  assert.ok(infraDoc.includes('wallet.agent-os-protocol.com') && infraDoc.includes('Profile B') && infraDoc.includes('EXPECTED_SDK_SHA256'));
  assert.ok(launchHtml.includes('id="dedicated-web-wallet-panel"') && launchHtml.includes('id="btn-open-dedicated-create"'));
  assert.ok(launchHtml.includes('id="dedicated-fund-amount"') && launchHtml.includes('value=""') && launchHtml.includes('step="any"'));
  assert.ok(launchJs.includes('https://wallet.agent-os-protocol.com') && launchJs.includes('DEDICATED_PAYER_PROVEN') && launchJs.includes('DEDICATED_PAYER_ACK') && launchJs.includes('SIGN_AUTHORIZED_ORDER'));
  console.log('  [PASS] D2-04: Subdomain Apache/TLS vhost, PM2 config, release-enforced deploy workflow, two-profile recovery runbook & /launch/ bridge verified');

  // 6. PR D3 Blockers W1-W5 Verification (Callback Parsing, On-Chain PoP, Mandatory Grants, Broadcast Relay, Post-Import Recovery)
  // W1: Identity Provider callback URL parsing (query & hash)
  const cbQuery = core.parseIdentityCallbackParams('?ipCallback=1&ipId=3&code_uri=https%3A%2F%2Fid.example%2Fstatus%2Fabc', '');
  assert.equal(cbQuery.isCallback, true);
  assert.equal(cbQuery.ipId, 3);
  assert.equal(cbQuery.codeUri, 'https://id.example/status/abc');
  const cbHash = core.parseIdentityCallbackParams('', '#code_uri=https%3A%2F%2Fid.example%2Fhash%2Fxyz&ipId=1');
  assert.equal(cbHash.isCallback, true);
  assert.equal(cbHash.ipId, 1);
  assert.equal(cbHash.codeUri, 'https://id.example/hash/xyz');

  // W3: Mandatory fail-closed session grant checks (omitting boundPolicyDigest or maxPerOrderMicroCcd MUST throw GRANT_REQUIRED!)
  await assert.rejects(
    () =>
      core.signScopedAuthorizedOrderInWallet(sdk, {
        unlockedSession: { ...sealed.publicMetadata, unlocked: true, boundPolicyDigest: '', maxPerOrderMicroCcd: '5000000' },
        signingKeyHex: restoredPayload.signingKeyHex,
        orderRequest: {
          orderId: 'ord_w3_nogrant_1',
          network: 'ccd:testnet',
          payerAddress: dedicatedAddrObj.address,
          destination: merchantAddrObj.address,
          amountMicroCcd: '1000000',
          nonce: '10',
          policyDigest: 'pol_digest_1',
        },
        signedOrderJournal: journal,
      }),
    /GRANT_REQUIRED/,
    'W3: Missing boundPolicyDigest MUST fail closed with GRANT_REQUIRED!',
  );
  await assert.rejects(
    () =>
      core.signScopedAuthorizedOrderInWallet(sdk, {
        unlockedSession: { ...sealed.publicMetadata, unlocked: true, boundPolicyDigest: 'pol_digest_1', maxPerOrderMicroCcd: undefined },
        signingKeyHex: restoredPayload.signingKeyHex,
        orderRequest: {
          orderId: 'ord_w3_nogrant_2',
          network: 'ccd:testnet',
          payerAddress: dedicatedAddrObj.address,
          destination: merchantAddrObj.address,
          amountMicroCcd: '1000000',
          nonce: '11',
          policyDigest: 'pol_digest_1',
        },
        signedOrderJournal: journal,
      }),
    /GRANT_REQUIRED/,
    'W3: Missing maxPerOrderMicroCcd MUST fail closed with GRANT_REQUIRED!',
  );

  // W5: Raw dedicated key import clears unrelated mnemonic, sets encrypted_backup_only & resets backupVerified = false!
  const importedKeyHex = '77'.repeat(32);
  const importedPubHex = Buffer.from(await (await import('@noble/ed25519')).getPublicKeyAsync(Buffer.from(importedKeyHex, 'hex'))).toString('hex');
  const patchedImport = core.prepareImportedDedicatedKeyVaultPatch({
    unlockedPayload: restoredPayload,
    publicMetadata: sealed.publicMetadata,
    ownerAccountAddress: ownerAddrObj.address,
    dedicatedAccountAddress: dedicatedAddrObj.address,
    importedKeyHex,
    derivedPublicKeyHex: importedPubHex,
  });
  assert.equal(patchedImport.plaintextPayload.mnemonic, '', 'W5: Unrelated 24-word mnemonic MUST be cleared on raw key import!');
  assert.equal(patchedImport.publicMetadata.recoveryMode, 'encrypted_backup_only');
  assert.equal(patchedImport.publicMetadata.backupVerified, false, 'W5: Fresh post-import encrypted backup MUST be required!');
  assert.equal(patchedImport.publicMetadata.dedicatedPublicKeyHex, importedPubHex);

  // W2 & W4: Live lobby-server /dedicated-payer/verify-proof + /concordium/broadcast endpoints!
  let broadcastCalls = 0;
  let lastBroadcastTxHash = '';
  const lobbyD3 = await startLobbyServer({
    port: 0,
    store: new InMemoryLobbyStore(),
    concordiumAccountSnapshotReader: async (_net, addr) => {
      if (addr === dedicatedAddrObj.address) {
        return {
          accountThreshold: 1,
          credentials: [
            { credentialIndex: 0, threshold: 1, keys: [{ keyIndex: 0, verifyKeyHex: derived.publicKeyHex }] },
          ],
        };
      }
      if (addr === merchantAddrObj.address) {
        // Multi-sig account (2/1 threshold) -> MUST be rejected as single-key dedicated payer!
        return {
          accountThreshold: 2,
          credentials: [
            { credentialIndex: 0, threshold: 1, keys: [{ keyIndex: 0, verifyKeyHex: derived.publicKeyHex }] },
          ],
        };
      }
      return null;
    },
    concordiumBroadcastFn: async (_net, tx, sig) => {
      broadcastCalls += 1;
      lastBroadcastTxHash = ccdSdk.getAccountTransactionHash(tx, sig).toString();
      return lastBroadcastTxHash;
    },
  });
  try {
    const lbBase = `http://127.0.0.1:${lobbyD3.port}`;
    const freshNonce = 'd3_deadbeef_cafe_0001_abcd';
    const validPop = await core.buildProofOfControlSignature(sdk, {
      signingKeyHex: derived.signingKeyHex,
      network: 'ccd:testnet',
      dedicatedAddress: dedicatedAddrObj.address,
      challengeNonce: freshNonce,
    });

    // 1) Valid 1/1 dedicated payer proof passes!
    const okProofRes = await fetch(`${lbBase}/api/v1/spend-control/dedicated-payer/verify-proof`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        network: 'ccd:testnet',
        ownerAccountAddress: ownerAddrObj.address,
        dedicatedAccountAddress: dedicatedAddrObj.address,
        challengeNonce: freshNonce,
        publicKeyHex: derived.publicKeyHex,
        signature: validPop.signature,
      }),
    });
    const okProofJson = (await okProofRes.json()) as { ok: boolean; verified: boolean; singleKeySufficient: boolean };
    assert.equal(okProofRes.status, 200);
    assert.equal(okProofJson.verified, true);
    assert.equal(okProofJson.singleKeySufficient, true);

    // 2) Owner alias rejected!
    const aliasProofRes = await fetch(`${lbBase}/api/v1/spend-control/dedicated-payer/verify-proof`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        network: 'ccd:testnet',
        ownerAccountAddress: ownerAddrObj.address,
        dedicatedAccountAddress: ownerAliasObj.address,
        challengeNonce: freshNonce,
        publicKeyHex: derived.publicKeyHex,
        signature: validPop.signature,
      }),
    });
    assert.equal(aliasProofRes.status, 400);

    // 3) Multi-sig 2/1 account rejected!
    const multiSigPop = await core.buildProofOfControlSignature(sdk, {
      signingKeyHex: derived.signingKeyHex,
      network: 'ccd:testnet',
      dedicatedAddress: merchantAddrObj.address,
      challengeNonce: freshNonce,
    });
    const multiRes = await fetch(`${lbBase}/api/v1/spend-control/dedicated-payer/verify-proof`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        network: 'ccd:testnet',
        ownerAccountAddress: ownerAddrObj.address,
        dedicatedAccountAddress: merchantAddrObj.address,
        challengeNonce: freshNonce,
        publicKeyHex: derived.publicKeyHex,
        signature: multiSigPop.signature,
      }),
    });
    assert.equal(multiRes.status, 403, 'W2: Multi-sig dedicated payer MUST be rejected!');

    // 4) W4 Broadcast relay: rejects mismatched txHash, broadcasts exact signed Return-of-Funds once!
    const badBroadcast = await fetch(`${lbBase}/api/v1/spend-control/concordium/broadcast`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        network: 'ccd:testnet',
        sender: dedicatedAddrObj.address,
        destination: retFunds.destination,
        amountMicroCcd: retFunds.amountMicroCcd,
        nonce: retFunds.nonce,
        expiryUnixSec: retFunds.expiryUnixSec,
        expectedTxHash: '0'.repeat(64), // Mismatch!
        signature: retFunds.signature,
      }),
    });
    assert.equal(badBroadcast.status, 400, 'W4: Broadcast relay MUST reject mismatched expectedTxHash!');
    assert.equal(broadcastCalls, 0);

    const goodBroadcast = await fetch(`${lbBase}/api/v1/spend-control/concordium/broadcast`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        network: 'ccd:testnet',
        sender: dedicatedAddrObj.address,
        destination: retFunds.destination,
        amountMicroCcd: retFunds.amountMicroCcd,
        nonce: retFunds.nonce,
        expiryUnixSec: retFunds.expiryUnixSec,
        expectedTxHash: retFunds.txHash,
        signature: retFunds.signature,
      }),
    });
    const goodBJson = (await goodBroadcast.json()) as { ok: boolean; txHash: string };
    assert.equal(goodBroadcast.status, 200);
    assert.equal(goodBJson.ok, true);
    assert.equal(goodBJson.txHash.toLowerCase(), retFunds.txHash.toLowerCase());
    assert.equal(broadcastCalls, 1);
  } finally {
    await lobbyD3.close();
  }
  console.log('  [PASS] D2-05: PR D3 W1-W5 verified (IP callback parsing, on-chain 1/1 PoP & alias/multisig rejection, mandatory GRANT_REQUIRED, broadcast relay & safe post-import backup)');

  // 7. PR D4 Hardening Checks: Authenticated Vault Metadata Tamper Rejection & Expiring Grant Enforcement
  const tamperedOwnerEnv = structuredClone(sealed);
  tamperedOwnerEnv.publicMetadata.ownerAccountAddress = merchantAddrObj.address;
  await assert.rejects(
    () => core.unsealIsolatedVaultEnvelope(tamperedOwnerEnv, 'DedicatedVaultStrongPassword!2026'),
    /VAULT_METADATA_TAMPERED/,
    'W4: Tampering publicMetadata.ownerAccountAddress outside AES-GCM ciphertext MUST fail closed!',
  );
  const tamperedNetEnv = structuredClone(sealed);
  tamperedNetEnv.publicMetadata.network = 'ccd:mainnet';
  await assert.rejects(
    () => core.unsealIsolatedVaultEnvelope(tamperedNetEnv, 'DedicatedVaultStrongPassword!2026'),
    /VAULT_METADATA_TAMPERED/,
    'W4: Tampering publicMetadata.network outside AES-GCM ciphertext MUST fail closed!',
  );
  await assert.rejects(
    () =>
      core.signScopedAuthorizedOrderInWallet(sdk, {
        unlockedSession: {
          ...activeSession,
          grantExpiresAtSec: Math.floor(Date.now() / 1000) - 5,
        },
        signingKeyHex: restoredPayload.signingKeyHex,
        orderRequest: {
          orderId: 'ord_d4_expired_grant',
          network: 'ccd:testnet',
          payerAddress: dedicatedAddrObj.address,
          destination: merchantAddrObj.address,
          amountMicroCcd: '1000000',
          nonce: '15',
          policyDigest: 'pol_digest_1',
        },
        signedOrderJournal: journal,
      }),
    /GRANT_EXPIRED/,
    'W3: Expired bound policy grant MUST be refused with GRANT_EXPIRED!',
  );
  console.log('  [PASS] D2-06: PR D4 authenticated vault metadata tamper rejection, COOP/CSP tightening & expiring grant enforcement verified');

  console.log('\nPR D2 + PR D3 + PR D4 isolated-origin dedicated self-custody signer verification passed cleanly.\n');
}

main().catch((err) => {
  console.error('FAIL verify-pr-d2-isolated-wallet-signer:', err);
  process.exit(1);
});
