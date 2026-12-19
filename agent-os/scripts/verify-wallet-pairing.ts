// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 13.2.0 (`AO-13C`) Verification — Desktop OS Keychain Auto-Unlock,
 * Optional WalletConnect v2 Mobile Pairing & Multi-Account Derivation/Switching.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  LocalConcordiumVault,
  WalletConnectPairingBridge,
} from '@agent-os-protocol/local-wallet';
import { handleWalletVaultRoutes } from './panel-routes/wallet-vault-routes.js';

/**
 * These route-level checks exercise wallet behaviour as the PAIRED human operator. The operator factor
 * itself (403 CONTROLLER_OPERATOR_TOKEN_REQUIRED for unpaired loopback clients) is enforced on the real
 * Panel by verify-phase37-owner-consent.
 */
const PAIRED_OPERATOR = { isOperatorBrowserRequest: (): boolean => true };

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

async function main(): Promise<void> {
  console.log('verify-wallet-pairing — Sprint 13.2.0 OS Keychain Auto-Unlock, WalletConnect v2 & Multi-Account\n');

  await test('1. Desktop OS Keychain seal/unseal round-trip unlocks vault & still enforces single-use signing confirmations', async () => {
    const vault = new LocalConcordiumVault();
    vault.create({ passphrase: 'keychain-unlock-pass-1', network: 'mainnet' });

    const callRoute = async (method: string, path: string, bodyObj: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
      let code = 0;
      let data: any = null;
      await handleWalletVaultRoutes(
        {
          req: { headers: { host: '127.0.0.1:4800', ...headers } } as any,
          res: {} as any,
          url: new URL(`http://127.0.0.1:4800${path}`),
          path,
          method,
          parseBody: async () => bodyObj,
          sendJson: (_r, d, c) => { data = d; code = c ?? 200; },
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => {},
        },
        { getVault: () => vault, operator: PAIRED_OPERATOR },
      );
      return { code, data };
    };

    // Non-Desktop caller MUST be rejected with 403
    const denied = await callRoute('POST', '/api/wallet/keychain/export-key', {});
    assert.equal(denied.code, 403);

    // Desktop IPC header obtains 256-bit unlock key for OS Keychain sealing
    const exported = await callRoute('POST', '/api/wallet/keychain/export-key', {}, { 'x-agent-os-desktop': '1' });
    assert.equal(exported.code, 200);
    assert.match(exported.data.unlockKeyHex, /^[a-f0-9]{64}$/);

    // Lock vault and reject wrong key
    vault.lock();
    assert.equal(vault.getStatus().locked, true);
    const badKey = await callRoute('POST', '/api/wallet/unlock-with-key', { unlockKeyHex: '00'.repeat(32) });
    assert.equal(badKey.code, 400);

    // Unseal with OS Keychain key succeeds
    const unlocked = await callRoute('POST', '/api/wallet/unlock-with-key', { unlockKeyHex: exported.data.unlockKeyHex });
    assert.equal(unlocked.code, 200);
    assert.equal(unlocked.data.wallet.locked, false);

    // Signing STILL fails closed without a single-use confirmation token!
    const silentSign = await callRoute('POST', '/api/wallet/sign/message', { message: 'silent attempt', confirmationToken: '' });
    assert.equal(silentSign.code, 400);
  });

  await test('2. WalletConnect v2 bridge stays dormant when unconfigured and pairs/disconnects cleanly when configured', async () => {
    const dormant = new WalletConnectPairingBridge({ projectId: '' });
    assert.equal(dormant.isConfigured(), false);
    assert.equal(dormant.getStatus().configured, false);
    assert.throws(() => dormant.createPairingProposal('mainnet'), /not configured/i);

    const active = new WalletConnectPairingBridge({ projectId: 'wc_proj_1234567890abcdef' });
    assert.equal(active.isConfigured(), true);
    const vault = new LocalConcordiumVault(); // uninitialized embedded vault -> auto resolves to walletconnect once paired!

    const callRoute = async (method: string, path: string, bodyObj: Record<string, unknown> = {}) => {
      let code = 0;
      let data: any = null;
      await handleWalletVaultRoutes(
        {
          req: { headers: { host: '127.0.0.1:4800' } } as any,
          res: {} as any,
          url: new URL(`http://127.0.0.1:4800${path}`),
          path,
          method,
          parseBody: async () => bodyObj,
          sendJson: (_r, d, c) => { data = d; code = c ?? 200; },
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => {},
        },
        { getVault: () => vault, walletConnectBridge: active, operator: PAIRED_OPERATOR },
      );
      return { code, data };
    };

    const pairRes = await callRoute('POST', '/api/wallet/walletconnect/pair', { network: 'mainnet' });
    assert.equal(pairRes.code, 200);
    assert.ok(String(pairRes.data.proposal.uri).startsWith('wc:'));
    assert.equal(pairRes.data.proposal.chainId, 'ccd:mainnet');

    const connRes = await callRoute('POST', '/api/wallet/walletconnect/connect', {
      topic: pairRes.data.proposal.topic,
      accountAddress: '3kBx2h5Y2veb4hZgAJWPrr8GvQcxoX2G2S5hH1s4s7S8Y9k123',
      peerName: 'Concordium Mobile ID',
    });
    assert.equal(connRes.code, 200);
    assert.equal(connRes.data.walletConnect.paired, true);
    assert.equal(connRes.data.resolvedSigner.provider, 'walletconnect');

    const discRes = await callRoute('POST', '/api/wallet/walletconnect/disconnect', {});
    assert.equal(discRes.code, 200);
    assert.equal(discRes.data.walletConnect.paired, false);
    assert.equal(discRes.data.resolvedSigner.provider, 'chrome-wallet');
  });

  await test('3. Multi-account derivation & switching work cleanly from the same 24-word Concordium HD seed', async () => {
    const vault = new LocalConcordiumVault();
    const created = vault.create({ passphrase: 'multi-acct-pass-1', network: 'mainnet' });
    const firstAddr = created.status.accounts[0].address;

    const second = vault.deriveAdditionalAccount({ label: 'Operations Treasury' });
    assert.notEqual(second.address, firstAddr);
    assert.equal(second.credNumber, 1);
    assert.equal(vault.getStatus().accounts.length, 2);
    assert.equal(vault.getStatus().activeAccountAddress, second.address);

    const switched = vault.setActiveAccount(firstAddr);
    assert.equal(switched.activeAccountAddress, firstAddr);

    // UI wires OS Keychain unseal, account switcher, and WalletConnect section
    const iwJs = readFileSync(join(REPO_ROOT, 'agent-os-panel/tabs/identity-wallet.js'), 'utf8');
    assert.ok(iwJs.includes('wallet_unseal_unlock_key'));
    assert.ok(iwJs.includes('iw-account-select'));
    assert.ok(iwJs.includes('iw-wc-section'));
  });

  console.log(`\nverify-wallet-pairing: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
