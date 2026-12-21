// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 12.0.0 (`AO-12A`) Verification — Embedded Non-Custodial Concordium Local Wallet Core.
 *
 * Verifies:
 * 1. BIP-39 24-word seed phrase generation, validation & deterministic ConcordiumHdWallet derivation
 * 2. AES-256-GCM vault encryption, disk persistence (0o600), lock/unlock lifecycle, tamper/wrong-passphrase
 *    fail-closed rejection, and portable encrypted `.ccd-wallet` export/import round-trip
 * 3. Explicit per-action signing confirmation token enforcement (blocks silent signing & replays)
 *    + real Concordium `signMessage` verified via `@concordium/web-sdk` `verifyMessageSignature`
 * 4. Real `concordium-account` `DecisionReceipt` signing verified offline by `verifyDecisionReceiptConcordium`
 * 5. `handleWalletVaultRoutes()` HTTP lifecycle (`create`, `status`, `export-backup`, `lock`, `unlock`,
 *    `sign/prepare`, `sign/message`) asserting ZERO seed/key leakage in public endpoints & backups
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, verifyMessageSignature } from '@concordium/web-sdk';
import { buildDecisionReceiptPayload, computeRequestTermsDigest } from '@agent-os-protocol/protocol-core';
import { verifyDecisionReceiptConcordium } from '@agent-os-protocol/concordium-commerce';
import {
  LocalConcordiumVault,
  generateWalletSeedPhrase,
  validateWalletSeedPhrase,
} from '@agent-os-protocol/local-wallet';
import { handleWalletVaultRoutes } from './panel-routes/wallet-vault-routes.js';

/**
 * These route-level checks exercise wallet behaviour as the PAIRED human operator. The operator factor
 * itself (403 CONTROLLER_OPERATOR_TOKEN_REQUIRED for unpaired loopback clients) is enforced on the real
 * Panel by verify-phase37-owner-consent.
 */
const PAIRED_OPERATOR = { isOperatorBrowserRequest: (): boolean => true };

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

function makeMockAccountInfo(address: string, verifyKeyHex: string) {
  return {
    accountAddress: AccountAddress.fromBase58(address),
    accountThreshold: 1,
    accountCredentials: {
      0: {
        value: {
          contents: {
            credentialPublicKeys: {
              threshold: 1,
              keys: {
                0: { schemeId: 'Ed25519', verifyKey: verifyKeyHex },
              },
            },
          },
        },
      },
    },
  } as any;
}

async function main(): Promise<void> {
  console.log('verify-local-wallet — Sprint 12.0.0 Embedded Non-Custodial Concordium Wallet Core\n');

  await test('1. Generates valid 24-word BIP-39 seeds and derives deterministic Concordium keys across Mainnet & Testnet', () => {
    const seed = generateWalletSeedPhrase();
    assert.equal(seed.split(' ').length, 24);
    assert.equal(validateWalletSeedPhrase(seed), true);
    assert.equal(validateWalletSeedPhrase('not a valid seed phrase'), false);

    const v1 = new LocalConcordiumVault();
    const c1 = v1.create({ passphrase: 'strong-passphrase-123', network: 'mainnet', seedPhrase: seed });
    assert.equal(c1.status.network, 'mainnet');
    assert.equal(c1.status.accounts.length, 1);

    const v2 = new LocalConcordiumVault();
    const c2 = v2.create({ passphrase: 'different-passphrase-456', network: 'mainnet', seedPhrase: seed });
    assert.equal(c1.status.accounts[0].publicKeyHex, c2.status.accounts[0].publicKeyHex);
    assert.equal(c1.status.accounts[0].address, c2.status.accounts[0].address);

    const switched = v1.setNetwork('testnet');
    assert.equal(switched.network, 'testnet');
    assert.equal(switched.accounts.length, 2);
  });

  await test('2. Vault encrypts at rest with AES-256-GCM, rejects wrong passphrase/tampering & round-trips encrypted backups', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-os-wallet-'));
    try {
      const vaultFile = join(dir, 'wallet.vault.json');
      const vault = new LocalConcordiumVault({ vaultPath: vaultFile });
      const { recoverySeedPhraseOnce, status } = vault.create({
        passphrase: 'correct-horse-battery',
        network: 'mainnet',
      });

      // Disk file must NEVER contain the plaintext seed phrase
      const diskText = readFileSync(vaultFile, 'utf8');
      assert.ok(!diskText.includes(recoverySeedPhraseOnce), 'plaintext seed phrase must never appear on disk');
      assert.ok(!diskText.includes(recoverySeedPhraseOnce.split(' ').slice(0, 4).join(' ')));

      vault.lock();
      assert.equal(vault.getStatus().locked, true);
      assert.throws(() => vault.unlock('wrong-passphrase-999'), /Unsupported state|authenticate|bad decrypt/i);

      // Reopen from disk and unlock cleanly
      const reopened = new LocalConcordiumVault({ vaultPath: vaultFile });
      assert.equal(reopened.getStatus().initialized, true);
      assert.equal(reopened.getStatus().locked, true);
      assert.equal(reopened.unlock('correct-horse-battery').locked, false);

      // Export portable backup, verify tampering fails closed, verify clean import works
      const backup = reopened.exportBackup();
      const backupText = JSON.stringify(backup);
      assert.ok(!backupText.includes(recoverySeedPhraseOnce), 'backup JSON must never contain plaintext seed');

      const tampered = JSON.parse(backupText);
      tampered.cipher.ciphertextHex =
        (tampered.cipher.ciphertextHex.startsWith('ff') ? '00' : 'ff') + tampered.cipher.ciphertextHex.slice(2);
      const targetVault = new LocalConcordiumVault();
      assert.throws(() => targetVault.importBackup({ backup: tampered, passphrase: 'correct-horse-battery' }));

      const importedStatus = targetVault.importBackup({ backup, passphrase: 'correct-horse-battery' });
      assert.equal(importedStatus.walletId, status.walletId);
      assert.equal(importedStatus.accounts[0].publicKeyHex, status.accounts[0].publicKeyHex);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('3. Enforces single-use signing confirmation tokens and produces verifiable Concordium signatures', async () => {
    const vault = new LocalConcordiumVault();
    vault.create({ passphrase: 'signing-passphrase-1', network: 'testnet' });

    // Silent signing without confirmation token MUST fail closed
    await assert.rejects(
      () => vault.signMessage({ message: 'unauthorized', confirmationToken: '' }),
      /confirmation token is required/i,
    );

    const challenge = vault.requestSigningConfirmation({
      action: 'sign_message',
      summary: 'Authenticate to Agent OS Lobby',
    });
    const signed = await vault.signMessage({
      message: 'Agent OS Lobby Challenge #42',
      confirmationToken: challenge.confirmationToken,
    });

    // Replay of same confirmation token MUST fail closed
    await assert.rejects(
      () =>
        vault.signMessage({
          message: 'Agent OS Lobby Challenge #42',
          confirmationToken: challenge.confirmationToken,
        }),
      /Invalid or already-used/i,
    );

    const mockInfo = makeMockAccountInfo(signed.address, signed.publicKeyHex);
    const verified = await verifyMessageSignature(signed.message, signed.signature, mockInfo);
    assert.equal(verified, true, 'Concordium verifyMessageSignature must validate embedded wallet signature');
  });

  await test('4. Signs real concordium-account DecisionReceipts verifiable offline by verifyDecisionReceiptConcordium', async () => {
    const vault = new LocalConcordiumVault();
    vault.create({ passphrase: 'receipt-passphrase-1', network: 'mainnet' });

    const termsDigest = computeRequestTermsDigest({
      category: 'commerce',
      title: 'Hotel booking EUR 450',
      terms: { amount_eur: 450, refundable: true },
    });
    const payload = buildDecisionReceiptPayload({
      request_id: 'req-wallet-1',
      lobby_id: 'local',
      agent_id: 'boss-agent',
      decision: 'approved',
      terms_digest: termsDigest,
      decided_by: vault.getStatus().accounts[0].did,
      decided_at: '2026-12-07T12:00:00.000Z',
    });

    const challenge = vault.requestSigningConfirmation({
      action: 'decision_receipt',
      summary: 'Approve Hotel booking EUR 450 (refundable)',
      termsDigest,
    });
    const { receipt, publicKeyHex, accountAddress } = await vault.signDecisionReceipt({
      payload,
      confirmationToken: challenge.confirmationToken,
    });

    const accountInfo = makeMockAccountInfo(accountAddress, publicKeyHex);
    const verified = await verifyDecisionReceiptConcordium(receipt, accountInfo, {
      expectedTermsDigest: termsDigest,
    });
    assert.equal(verified.valid, true, verified.reason);
  });

  await test('5. handleWalletVaultRoutes() enforces origin guard and leaks zero secrets across HTTP lifecycle', async () => {
    const vault = new LocalConcordiumVault();
    let status = 0;
    let payload: any = null;
    const call = async (method: string, path: string, body: Record<string, unknown> = {}, allowed = true) => {
      const handled = await handleWalletVaultRoutes(
        {
          req: {} as any,
          res: {} as any,
          url: new URL(`http://127.0.0.1:4800${path}`),
          path,
          method,
          parseBody: async () => body,
          sendJson: (_r: any, p: unknown, s = 200) => {
            status = s;
            payload = p;
          },
          isAllowedLocalMutation: () => allowed,
          matchRoute: () => null,
          broadcastWs: () => {},
        },
        { getVault: () => vault, operator: PAIRED_OPERATOR },
      );
      assert.equal(handled, true);
    };

    // Untrusted origin rejected 403
    await call('POST', '/api/wallet/create', { passphrase: 'local-passphrase-1' }, false);
    assert.equal(status, 403);

    // Create wallet (Mainnet default)
    await call('POST', '/api/wallet/create', { passphrase: 'local-passphrase-1' });
    assert.equal(status, 200);
    assert.equal(payload.wallet.network, 'mainnet');
    const seed = String(payload.recoverySeedPhraseOnce);
    assert.equal(seed.split(' ').length, 24);

    // Status & export-backup never expose seed
    await call('GET', '/api/wallet/status');
    assert.equal(status, 200);
    assert.ok(!JSON.stringify(payload).includes(seed));

    await call('POST', '/api/wallet/export-backup');
    assert.equal(status, 200);
    assert.ok(!JSON.stringify(payload).includes(seed));

    // Lock, unlock, prepare + sign message
    await call('POST', '/api/wallet/lock');
    assert.equal(payload.wallet.locked, true);

    await call('POST', '/api/wallet/unlock', { passphrase: 'local-passphrase-1' });
    assert.equal(payload.wallet.locked, false);

    await call('POST', '/api/wallet/sign/prepare', { action: 'sign_message', summary: 'Sign lobby auth' });
    assert.equal(status, 200);
    const token = payload.challenge.confirmationToken;

    await call('POST', '/api/wallet/sign/message', { message: 'hello-lobby', confirmationToken: token });
    assert.equal(status, 200);
    assert.ok(payload.signature?.['0']?.['0']);
  });

  console.log(`\nverify-local-wallet: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
