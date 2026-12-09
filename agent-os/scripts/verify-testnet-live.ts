// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 13.5.0 (`AO-13F`) Opt-In Live Concordium Testnet Smoke Suite.
 *
 * Strictly targets Concordium Testnet (`wallet-proxy.testnet.concordium.com`).
 * NOT wired into offline `verify-all` so PR CI stays 100% deterministic.
 * Run manually via `npm run verify-testnet-live`.
 */

import assert from 'node:assert/strict';
import {
  LocalConcordiumVault,
  createConcordiumNetworkTransport,
  listIdentityProviders,
} from '@agent-os-protocol/local-wallet';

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
  console.log('verify-testnet-live — Live Concordium Testnet Network Smoke Gate (Testnet Only)\n');

  const transport = createConcordiumNetworkTransport();

  await test('1. Live Concordium Testnet wallet-proxy /v1/ip_info returns active Identity Providers', async () => {
    const ips = await listIdentityProviders('testnet');
    assert.ok(ips.length > 0, 'Expected at least 1 Concordium Testnet Identity Provider');
    console.log(`    Found ${ips.length} Testnet IP(s): ${ips.map((p) => p.ipInfo.ipDescription?.name).join(', ')}`);
  });

  await test('2. Live Concordium Testnet wallet-proxy /v1/global returns valid CryptographicParameters', async () => {
    const ctx = await transport.getGlobalContext('testnet');
    assert.ok(ctx && typeof ctx === 'object', 'Expected live Testnet cryptographic parameters');
  });

  await test('3. Read-only Testnet balance probe on fresh derived preview address returns clean non-NaN balance', async () => {
    const vault = new LocalConcordiumVault();
    const created = vault.create({ passphrase: 'testnet-smoke-ephemeral', network: 'testnet' });
    const addr = created.status.accounts[0].address;
    const bal = await transport.getAccountBalanceAndStatus('testnet', addr);
    assert.equal(bal.network, 'testnet');
    assert.match(bal.ccdBalanceFormatted, /^\d+\.\d{6}$/);
  });

  console.log(`\nverify-testnet-live: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
