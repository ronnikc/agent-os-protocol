#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 5.2.0 verification — Desktop Secret Vault, System Browser Wallet/Passkey Handoff,
 * and Tauri v2 Desktop Shell configuration & structural integrity.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DesktopSecretVault,
  WalletHandoffManager,
  maskSecretHint,
} from '@agent-os-protocol/protocol-core';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failures.push(name);
  }
}

async function main() {
  console.log('verify-desktop-shell — Phase 5 Sprint 5.2.0 Tauri v2 shell, vault & wallet handoff checks\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-s520-'));

  try {
    await check('DesktopSecretVault encrypts secrets at rest (AES-256-GCM) and lists masked hints only', () => {
      const vault = new DesktopSecretVault(scratch);
      const rawKey = 'sk-ant-api03-very-secret-test-key-9876';
      const saved = vault.setSecret('anthropic', rawKey);
      assert.equal(saved.provider, 'anthropic');
      assert.equal(saved.configured, true);
      assert.equal(saved.hint, '••••9876');
      assert.equal(maskSecretHint(rawKey), '••••9876');

      const diskText = readFileSync(vault.vaultFile, 'utf8');
      assert.equal(diskText.includes(rawKey), false, 'raw secret must NEVER appear plaintext on disk');
      assert.equal(vault.getSecretInternal('anthropic'), rawKey);

      const list = vault.listMasked();
      assert.equal(list.length, 1);
      assert.equal(JSON.stringify(list).includes(rawKey), false);

      assert.equal(vault.deleteSecret('anthropic'), true);
      assert.equal(vault.getSecretInternal('anthropic'), undefined);
    });

    await check('WalletHandoffManager enforces single-use nonces, TTL expiry, and rejects private keys/seeds', () => {
      const mgr = new WalletHandoffManager(1000);
      assert.throws(() => mgr.start('concordium_sign', { seedPhrase: 'word1 word2' }));

      const session = mgr.start('cis8004_mint', { agentSlug: 'privacy-engineer' }, 1000);
      assert.equal(session.status, 'pending');
      assert.ok(session.nonce.length >= 32);

      // Reject private key material in completion
      const badKey = mgr.complete(session.nonce, { privateKey: '0xdeadbeef' } as unknown as Record<string, unknown>);
      assert.equal(badKey.ok, false);
      if (!badKey.ok) assert.equal(badKey.status, 400);

      // Valid completion
      const done = mgr.complete(session.nonce, {
        accountAddress: '4UC8o4m8AgTxt5VBFbcWOtmhJQhZoJpSyuNXvwSNZkLMJjQnZo',
        did: 'did:ccd:mainnet:1234',
        txHash: 'a'.repeat(64),
      });
      assert.equal(done.ok, true);

      // Replay blocked (401)
      const replay = mgr.complete(session.nonce, { txHash: 'b'.repeat(64) });
      assert.equal(replay.ok, false);
      if (!replay.ok) assert.equal(replay.status, 401);

      // Expired nonce blocked (401)
      const expiring = mgr.start('derived_passkey_verify', undefined, 50);
      const expired = mgr.complete(expiring.nonce, { did: 'did:ccd:testnet:1' }, expiring.expiresAt + 10);
      assert.equal(expired.ok, false);
      if (!expired.ok) assert.equal(expired.status, 401);
    });

    await check('Tauri v2 shell config, capabilities, icons, and Rust sources are complete and valid', () => {
      const desktopDir = join(REPO_ROOT, 'apps', 'desktop');
      const tauriDir = join(desktopDir, 'src-tauri');
      const conf = JSON.parse(readFileSync(join(tauriDir, 'tauri.conf.json'), 'utf8')) as {
        identifier: string;
        bundle: { targets: string[]; icon: string[] };
        plugins: { 'deep-link': { desktop: { schemes: string[] } } };
      };
      assert.equal(conf.identifier, 'com.agentosprotocol.desktop');
      assert.ok(conf.bundle.targets.includes('msi') && conf.bundle.targets.includes('dmg') && conf.bundle.targets.includes('appimage'));
      assert.ok(conf.plugins['deep-link'].desktop.schemes.includes('agent-os'));

      for (const iconRel of conf.bundle.icon) {
        assert.ok(existsSync(join(tauriDir, iconRel)), `missing bundle icon: ${iconRel}`);
      }

      const cap = JSON.parse(readFileSync(join(tauriDir, 'capabilities', 'default.json'), 'utf8')) as {
        permissions: string[];
      };
      assert.ok(cap.permissions.includes('dialog:allow-open'));
      assert.ok(!cap.permissions.some(p => /^(opener|notification):/.test(p)),
        'Webview must use the scoped Rust commands for browser handoff and alerts');
      const commands = readFileSync(join(tauriDir, 'src', 'lib.rs'), 'utf8').split('tauri::generate_handler![')[1]?.split(']')[0];
      assert.ok(commands?.includes('open_wallet_handoff_in_browser'));
      assert.ok(commands?.includes('send_background_notification'));
      assert.ok(cap.permissions.includes('deep-link:default'));

      for (const rs of ['main.rs', 'lib.rs', 'sidecar.rs', 'keychain.rs', 'tray.rs']) {
        assert.ok(existsSync(join(tauriDir, 'src', rs)), `missing Rust source: ${rs}`);
      }
      assert.ok(existsSync(join(tauriDir, 'Cargo.toml')), 'missing Cargo.toml');
      assert.ok(existsSync(join(desktopDir, 'src', 'index.html')), 'missing boot splash HTML');
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-desktop-shell: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
