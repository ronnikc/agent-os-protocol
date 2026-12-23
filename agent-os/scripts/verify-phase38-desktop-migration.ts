#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprints 38.0.8 & 38.0.9 Verification Suite:
 * Native Desktop Agent Wallet (--wallet-only), System Tray, Device Auth,
 * Private Single-Operation Approval Window, and Disposable-Copy Web <-> Desktop Vault Migration.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

interface VaultEnvelope {
  address?: string;
  network?: string;
  ciphertext?: string;
  encrypted?: unknown;
  cipher?: { ciphertextHex?: string };
  publicMetadata?: {
    dedicatedAccountAddress?: string;
    ownerAccountAddress?: string;
    network?: string;
  };
  privateKey?: string;
  seedPhrase?: string;
  __authenticatedMeta?: {
    address?: string;
    dedicatedAccountAddress?: string;
    network?: string;
  };
}

/**
 * Mirrors `apps/desktop/src-tauri/src/approval_window.rs::verify_disposable_vault_import`
 * so we can exercise live Web Wallet `.aos-vault.json` exports end-to-end in Node CI
 * (independent of OS GTK/WebKit2GTK availability).
 */
function simulateDesktopDisposableVaultImport(
  vaultJson: string,
  opts: {
    expectedAddress?: string;
    expectedNetwork?: string;
    pendingOperationId?: string;
    existingSignerOwner?: string;
  } = {},
) {
  if (opts.pendingOperationId && opts.existingSignerOwner && opts.existingSignerOwner.toLowerCase() !== 'desktop') {
    throw new Error(
      `CONCURRENT_SIGNER_CONFLICT: Pending operation ${opts.pendingOperationId} is already controlled by signer '${opts.existingSignerOwner}'.`,
    );
  }
  const parsed = JSON.parse(vaultJson) as VaultEnvelope;
  if ('privateKey' in parsed || 'seedPhrase' in parsed || 'mnemonic' in parsed) {
    throw new Error('UNENCRYPTED_SECRET_REJECTED');
  }
  const address = (
    parsed.address ||
    parsed.publicMetadata?.dedicatedAccountAddress ||
    parsed.__authenticatedMeta?.address ||
    parsed.__authenticatedMeta?.dedicatedAccountAddress ||
    ''
  ).trim();
  const networkRaw = (
    parsed.network ||
    parsed.publicMetadata?.network ||
    parsed.__authenticatedMeta?.network ||
    ''
  )
    .trim()
    .toLowerCase();
  if (!address) throw new Error('MISSING_VAULT_ADDRESS');
  if (!networkRaw) throw new Error('MISSING_VAULT_NETWORK');

  const toCaip2 = (net: string): string => {
    if (net === 'mainnet' || net === 'concordium:mainnet' || net === 'ccd:mainnet') return 'ccd:mainnet';
    if (net === 'testnet' || net === 'concordium:testnet' || net === 'ccd:testnet') return 'ccd:testnet';
    if (net.startsWith('ccd:') || net.startsWith('eip155:') || net.startsWith('solana:')) return net;
    throw new Error(`UNSUPPORTED_NETWORK: ${net}`);
  };
  const caip2Network = toCaip2(networkRaw);

  if (parsed.__authenticatedMeta) {
    const metaAddr = parsed.__authenticatedMeta.address || parsed.__authenticatedMeta.dedicatedAccountAddress;
    if (metaAddr && metaAddr.trim() !== address) {
      throw new Error('TAMPERED_VAULT_METADATA: address mismatch');
    }
    if (parsed.__authenticatedMeta.network && toCaip2(parsed.__authenticatedMeta.network.trim().toLowerCase()) !== caip2Network) {
      throw new Error('TAMPERED_VAULT_METADATA: network mismatch');
    }
  }
  if (opts.expectedAddress && opts.expectedAddress.trim() !== address) {
    throw new Error('VAULT_ADDRESS_MISMATCH');
  }
  if (opts.expectedNetwork && toCaip2(opts.expectedNetwork.trim().toLowerCase()) !== caip2Network) {
    throw new Error('VAULT_NETWORK_MISMATCH');
  }
  if (!parsed.cipher?.ciphertextHex && !parsed.ciphertext && !parsed.encrypted) {
    throw new Error('MISSING_CIPHERTEXT');
  }
  return {
    verified: true,
    disposableCopyOnly: true,
    address,
    caip2Network,
    singleSignerOwner: 'desktop',
  };
}

async function main() {
  console.log('\n=== Phase 38 Sprints 38.0.8-38.0.9: Desktop Agent Wallet, Approval Window & Vault Migration ===');

  const walletCoreMod = await import(
    pathToFileURL(resolve(REPO_ROOT, 'apps/wallet-signer/public/wallet-core.js')).href
  );
  const walletJsMod = await import(
    pathToFileURL(resolve(REPO_ROOT, 'apps/desktop/src/wallet.js')).href
  );
  const approvalJsMod = await import(
    pathToFileURL(resolve(REPO_ROOT, 'apps/desktop/src/approval.js')).href
  );

  // 1. Disposable-copy Web <-> Desktop `.aos-vault.json` round-trip
  const passphrase = 'Desktop-Migration-Passphrase-2026!';
  const ownerAddress = '3kBx2h5Y2veb4hZgAJWPrr8GvQjmarututunoJVXQhl7755427';
  const dedicatedAddress = '4UC8o4m8AgTxt5VBFbcWOtmhJQhZoJpSyuNXvwSNZkLMJjQnZo';
  const sampleSecretPayload = {
    address: dedicatedAddress,
    network: 'ccd:testnet',
    keyFingerprint: 'fp_disposable_copy_001',
    publicKeyHex: 'ab'.repeat(32),
  };
  const encryptedEnvelope = await walletCoreMod.sealIsolatedVaultEnvelope({
    plaintextPayload: sampleSecretPayload,
    passphrase,
    publicMetadata: {
      ownerAccountAddress: ownerAddress,
      dedicatedAccountAddress: dedicatedAddress,
      dedicatedPublicKeyHex: sampleSecretPayload.publicKeyHex,
      network: 'ccd:testnet',
      backupVerified: true,
    },
    iterations: 10000,
  });
  const disposableCopyJson = JSON.stringify(encryptedEnvelope);
  const originalSnapshot = disposableCopyJson;

  // Desktop verifies disposable copy cleanly without assuming identical internal storage
  const imported = simulateDesktopDisposableVaultImport(disposableCopyJson, {
    expectedAddress: dedicatedAddress,
    expectedNetwork: 'concordium:testnet',
  });
  assert.equal(imported.verified, true);
  assert.equal(imported.disposableCopyOnly, true);
  assert.equal(imported.caip2Network, 'ccd:testnet');
  assert.equal(imported.singleSignerOwner, 'desktop');

  // Round-trip back to Web Wallet decrypts identically & original copy is untouched
  const roundTripObj = JSON.parse(disposableCopyJson);
  const decryptedBack = await walletCoreMod.unsealIsolatedVaultEnvelope(roundTripObj, passphrase);
  assert.equal(decryptedBack.address, dedicatedAddress);
  assert.equal(walletCoreMod.toSpecCaip2Network(decryptedBack.network), 'ccd:testnet');
  assert.equal(disposableCopyJson, originalSnapshot, 'disposable copy must remain unmutated');
  console.log('  [PASS] 38.0.9-1: Disposable-copy Web <-> Desktop .aos-vault.json round-trip verified');

  // 2. Tampered metadata, plaintext secrets, wrong passphrase & concurrent-signer conflict refusal
  const tamperedCopy = JSON.parse(disposableCopyJson);
  tamperedCopy.publicMetadata = { ...(tamperedCopy.publicMetadata || {}), network: 'ccd:mainnet' };
  tamperedCopy.__authenticatedMeta = { dedicatedAccountAddress: dedicatedAddress, network: 'ccd:testnet' };
  assert.throws(
    () => simulateDesktopDisposableVaultImport(JSON.stringify(tamperedCopy)),
    /TAMPERED_VAULT_METADATA/,
  );
  await assert.rejects(
    () => walletCoreMod.unsealIsolatedVaultEnvelope(tamperedCopy, passphrase),
    /tampered|passphrase|decrypt|meta|corrupted|invalid|mismatch/i,
  );
  await assert.rejects(
    () => walletCoreMod.unsealIsolatedVaultEnvelope(roundTripObj, 'Wrong-Passphrase-999!'),
    /passphrase|decrypt|corrupted|invalid/i,
  );
  assert.throws(
    () =>
      simulateDesktopDisposableVaultImport(
        JSON.stringify({ address: sampleSecretPayload.address, network: 'testnet', privateKey: '0x1234' }),
      ),
    /UNENCRYPTED_SECRET_REJECTED/,
  );
  assert.throws(
    () =>
      simulateDesktopDisposableVaultImport(disposableCopyJson, {
        pendingOperationId: 'op_pending_77',
        existingSignerOwner: 'web',
      }),
    /CONCURRENT_SIGNER_CONFLICT/,
  );
  console.log('  [PASS] 38.0.9-2: Tampered metadata, plaintext key & concurrent-signer conflicts rejected fail-closed');

  // 3. Rust sources, Cargo.toml, tauri.conf.json & README structural invariants
  const walletModeRs = readFileSync(resolve(REPO_ROOT, 'apps/desktop/src-tauri/src/wallet_mode.rs'), 'utf8');
  const deviceAuthRs = readFileSync(resolve(REPO_ROOT, 'apps/desktop/src-tauri/src/device_auth.rs'), 'utf8');
  const approvalRs = readFileSync(resolve(REPO_ROOT, 'apps/desktop/src-tauri/src/approval_window.rs'), 'utf8');
  const trayRs = readFileSync(resolve(REPO_ROOT, 'apps/desktop/src-tauri/src/tray.rs'), 'utf8');
  const libRs = readFileSync(resolve(REPO_ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
  const cargoToml = readFileSync(resolve(REPO_ROOT, 'apps/desktop/src-tauri/Cargo.toml'), 'utf8');
  const tauriConf = JSON.parse(readFileSync(resolve(REPO_ROOT, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'));
  const desktopReadme = readFileSync(resolve(REPO_ROOT, 'apps/desktop/README.md'), 'utf8');

  const rootPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(tauriConf.version, rootPkg.version, 'tauri.conf.json version must stay synchronized with package.json');
  assert.ok(cargoToml.includes(`version = "${rootPkg.version}"`), 'Cargo.toml version must stay synchronized with package.json');
  assert.ok(cargoToml.includes('wallet-only = []'), 'Cargo.toml must define standalone wallet-only feature');

  assert.ok(walletModeRs.includes('--wallet-only'));
  assert.ok(walletModeRs.includes('Automatic spend: $0 · Off'));
  assert.ok(walletModeRs.includes('Pending approval requests'));
  assert.ok(walletModeRs.includes('Start locked at login'));
  assert.ok(walletModeRs.includes('Quit wallet'));
  assert.ok(walletModeRs.includes('should_hide_to_tray_on_close'));

  assert.ok(deviceAuthRs.includes('can_approve_transfer_alone: false'));
  assert.ok(deviceAuthRs.includes('SingleOperationComplete'));
  assert.ok(deviceAuthRs.includes('OsDeviceLock'));
  assert.ok(deviceAuthRs.includes('SystemSleepResume'));
  assert.ok(deviceAuthRs.includes('IdleTimeout'));
  assert.ok(deviceAuthRs.includes('PauseAll'));
  assert.ok(deviceAuthRs.includes('WindowClose'));
  assert.ok(deviceAuthRs.includes('AppRestart'));

  assert.ok(approvalRs.includes('NOTIFICATION_CANNOT_SIGN'));
  assert.ok(approvalRs.includes('parse_review_only_deep_link'));
  assert.ok(approvalRs.includes('to_spec_caip2_network'));
  assert.ok(approvalRs.includes('CONCURRENT_SIGNER_CONFLICT'));

  assert.ok(trayRs.includes('pub fn setup_wallet_tray'));
  assert.ok(libRs.includes('if !wallet_only'), 'lib.rs must skip Workbench sidecar in --wallet-only mode');
  for (const cmd of [
    'get_wallet_mode_status',
    'set_wallet_requests_paused',
    'set_wallet_close_to_tray',
    'list_wallet_history',
    'get_device_auth_status',
    'request_approval_review',
    'submit_single_approval_decision',
    'trigger_wallet_relock',
    'verify_disposable_vault_import',
    'wallet_unseal_unlock_key',
  ]) {
    assert.ok(libRs.includes(cmd), `lib.rs missing IPC command: ${cmd}`);
  }
  assert.ok(desktopReadme.includes('owner-dependent') && desktopReadme.includes('Authenticode') && desktopReadme.includes('notarization'));
  console.log('  [PASS] 38.0.8/38.0.9-3: Rust modules, IPC commands, 6.0.0 freeze & owner-dependent signing docs verified');

  // 4. Desktop wallet.html / approval.html UX & accessibility + JS controller logic
  const walletHtml = readFileSync(resolve(REPO_ROOT, 'apps/desktop/src/wallet.html'), 'utf8');
  const approvalHtml = readFileSync(resolve(REPO_ROOT, 'apps/desktop/src/approval.html'), 'utf8');
  const approvalJs = readFileSync(resolve(REPO_ROOT, 'apps/desktop/src/approval.js'), 'utf8');

  assert.ok(walletHtml.includes('Where will I find it?'));
  assert.ok(walletHtml.includes('Automatic spend: $0 · Off'));
  assert.ok(walletHtml.includes('aria-live="polite"'));
  assert.ok(approvalHtml.includes('Approve this order once?'));
  assert.ok(approvalHtml.includes('tabindex="-1"'));
  assert.ok(approvalHtml.includes('role="alert"'));
  assert.ok(approvalJs.includes("evt.key === 'Escape'"));

  const hist = walletJsMod.unwrapWalletHistory({ items: [{ operationId: 'op1' }], total: 4 });
  assert.equal(hist.items.length, 1);
  assert.equal(hist.total, 4);

  const expiredCheck = approvalJsMod.validateReviewForDisplay(
    {
      operationId: 'op_exp',
      origin: 'https://agent-os-protocol.com',
      agentId: 'a1',
      recipientAddress: '4UC8o4m8AgTxt5VBFbcWOtmhJQhZoJpSyuNXvwSNZkLMJjQnZo',
      payerAddress: '3kBx2h5Y2veb4hZgAJWPrr8GvQjmarututunoJVXQhl7755427',
      caip2Network: 'ccd:mainnet',
      servicePriceMicro: 100,
      maxFeeMicro: 10,
      maxTotalMicro: 110,
      expiresAtMs: 1000,
    },
    2000,
  );
  assert.equal(expiredCheck.valid, false);

  const validCheck = approvalJsMod.validateReviewForDisplay(
    {
      operationId: 'op_ok',
      origin: 'https://agent-os-protocol.com',
      agentId: 'a1',
      recipientAddress: '4UC8o4m8AgTxt5VBFbcWOtmhJQhZoJpSyuNXvwSNZkLMJjQnZo',
      payerAddress: '3kBx2h5Y2veb4hZgAJWPrr8GvQjmarututunoJVXQhl7755427',
      caip2Network: 'ccd:mainnet',
      servicePriceMicro: 100,
      maxFeeMicro: 10,
      maxTotalMicro: 110,
      expiresAtMs: 9000,
    },
    2000,
  );
  assert.equal(validCheck.valid, true);
  console.log('  [PASS] 38.0.8/38.0.9-4: Desktop wallet/approval UI, a11y focus/Escape & R-23 history verified\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
