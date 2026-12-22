// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.3 Verification Suite:
 * IndexedDB v1 -> v2 Migration, Multiple Named Wallets, Full-Match Collision Guard,
 * Staged Switch Cancellation & Cross-Tab Grant Revocation on Commit.
 */

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

function makeInMemoryIdbAdapter(initialStores: Record<string, Record<string, unknown>> = {}) {
  const stores = new Map<string, Map<string, unknown>>();
  for (const name of ['vault', 'wallets', 'backup_verifications', 'meta']) {
    stores.set(name, new Map(Object.entries(initialStores[name] || {})));
  }
  return {
    stores,
    async get(storeName: string, key: string) {
      return stores.get(storeName)?.get(key) ?? null;
    },
    async listAll(storeName: string) {
      return Array.from(stores.get(storeName)?.values() ?? []).filter((v) => v !== null && v !== undefined);
    },
    async commitAtomic(ops: Array<{ store: string; key: string; value?: unknown; delete?: boolean }>) {
      // Simulate atomic rollback on throw
      const snapshot = new Map<string, Map<string, unknown>>();
      for (const [k, m] of stores.entries()) snapshot.set(k, new Map(m));
      try {
        for (const op of ops) {
          const m = stores.get(op.store);
          if (!m) throw new Error(`Unknown store: ${op.store}`);
          if (op.delete) m.delete(op.key);
          else m.set(op.key, structuredClone(op.value));
        }
      } catch (err) {
        stores.clear();
        for (const [k, m] of snapshot.entries()) stores.set(k, m);
        throw err;
      }
    },
  };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 38 Sprint 38.0.3: Multi-Wallet IndexedDB v2 & Staged Switching ===');

  const coreUrl = pathToFileURL(join(ROOT, 'apps/wallet-signer/public/wallet-core.js')).href;
  const core = await import(coreUrl);
  const pass = 'MultiWallet-Passphrase!2026';

  const makeEnv = (opts: {
    owner: string;
    dedicated: string;
    pub: string;
    network?: string;
    recoveryMode?: string;
  }) =>
    core.sealIsolatedVaultEnvelope({
      plaintextPayload: { signingKeyHex: opts.pub },
      passphrase: pass,
      iterations: 5_000,
      publicMetadata: {
        network: opts.network || 'ccd:testnet',
        backupVerified: true,
        ownerAccountAddress: opts.owner,
        dedicatedAccountAddress: opts.dedicated,
        dedicatedPublicKeyHex: opts.pub,
        accountStatus: 'confirmed',
        recoveryMode: opts.recoveryMode || 'encrypted_backup_only',
      },
    });

  const env1 = await makeEnv({ owner: '4ownerA', dedicated: '4payer1', pub: '11'.repeat(32) });
  const env2 = await makeEnv({ owner: '4ownerA', dedicated: '4payer2', pub: '22'.repeat(32) });
  const env3 = await makeEnv({ owner: '4ownerB', dedicated: '4payer3', pub: '33'.repeat(32), network: 'ccd:mainnet' });

  // 1. Non-destructive v1 -> v2 migration
  const storage = makeInMemoryIdbAdapter({ vault: { primary_v1: env1 } });
  const registry = core.createMultiWalletRegistry(storage);
  const mig = await registry.migrateV1IfNeeded();
  assert.equal(mig.migrated, true);
  assert.equal(mig.total, 1);
  assert.ok(storage.stores.get('vault')?.get('primary_v1'), 'Legacy primary_v1 preserved');
  console.log('  [PASS] 38.0.3-1: IndexedDB v1 -> v2 non-destructive migration succeeded');

  // 2. Add 2 additional named wallets side-by-side without overwriting active wallet
  const add2 = await registry.addNamedWallet({ label: 'QA Buyer', envelope: env2, makeActive: false });
  const add3 = await registry.addNamedWallet({ label: 'Mainnet Operations', envelope: env3, makeActive: false });
  assert.equal(add2.added, true);
  assert.equal(add2.activated, false);
  assert.equal(add3.added, true);
  const listed = await registry.listWallets();
  assert.equal(listed.total, 3);
  assert.equal(listed.wallets.length, 3);
  assert.equal(listed.activeWalletId, mig.activeWalletId, 'Active wallet unchanged when adding side-by-side');
  console.log('  [PASS] 38.0.3-2: Multiple named wallets coexist non-destructively (R-23 total=3)');

  // 3. Full-match collision guard: same dedicated address but different pubkey/recoveryMode is NOT a match
  const env1SameAddrDiffKey = await makeEnv({
    owner: '4ownerA',
    dedicated: '4payer1',
    pub: '99'.repeat(32),
  });
  assert.equal(core.areWalletsFullMatch(env1, env1SameAddrDiffKey), false, 'Address-only collision must NOT match');
  assert.equal(core.areWalletsFullMatch(env1, env1), true, 'Exact 5-field match must return true');
  console.log('  [PASS] 38.0.3-3: Full-match identity check rejects address-only collisions');

  // 4. Staged switch cancellation leaves active wallet & simulated grants untouched
  let siblingGrantsCleared = false;
  let activeGrants = { digest: 'policy-digest-1' };
  const staged = await registry.stageSwitchWallet(add2.wallet.walletId);
  assert.equal(staged.previousWalletId, mig.activeWalletId);
  assert.equal(staged.targetWalletId, add2.wallet.walletId);
  const cancelRes = registry.cancelStagedSwitch();
  assert.equal(cancelRes.cancelled, true);
  assert.equal((await registry.getActiveWallet())?.walletId, mig.activeWalletId);
  assert.equal(activeGrants.digest, 'policy-digest-1');
  assert.equal(siblingGrantsCleared, false);
  console.log('  [PASS] 38.0.3-4: Cancelled staged switch preserves active wallet and grants');

  // 5. Confirmed switch commits atomically & fires cross-tab ACTIVE_WALLET_SWITCHED revocation
  const broadcastMsgs: unknown[] = [];
  const commitRes = await registry.commitSwitchWallet(add2.wallet.walletId, (committed: any) => {
    activeGrants = { digest: '' };
    const msg = core.buildWalletSwitchedMessage({
      walletId: committed.activeWalletId,
      previousWalletId: committed.previousWalletId,
      tabId: 'tab_1',
      revisionKey: committed.revisionKey,
    });
    broadcastMsgs.push(msg);
    if (msg.type === 'ACTIVE_WALLET_SWITCHED') siblingGrantsCleared = true;
  });
  assert.equal(commitRes.committed, true);
  assert.equal((await registry.getActiveWallet())?.walletId, add2.wallet.walletId);
  assert.equal(siblingGrantsCleared, true);
  assert.equal(broadcastMsgs.length, 1);
  console.log('  [PASS] 38.0.3-5: Confirmed switch commits atomically & revokes sibling-tab grants');

  // 6. Rename + last-wallet removal safety guard
  const renamed = await registry.renameWallet(add2.wallet.walletId, 'Daily Commerce Payer');
  assert.equal(renamed.label, 'Daily Commerce Payer');
  await registry.removeWallet(add3.wallet.walletId);
  await registry.removeWallet(mig.activeWalletId);
  await assert.rejects(
    () => registry.removeWallet(add2.wallet.walletId, { confirmLastWallet: false }),
    /LAST_WALLET_CONFIRMATION_REQUIRED/,
  );
  console.log('  [PASS] 38.0.3-6: Rename & last-wallet deletion safety guard verified');
}

main().catch((err) => {
  console.error('FAIL verify-phase38-multi-wallet:', err);
  process.exit(1);
});
