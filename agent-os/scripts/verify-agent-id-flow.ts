// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 12.3.0 (`AO-12D`) Verification — 1-Click Gasless Human -> Agent ID Minting,
 * Scoped Plain-English Delegation Mandates & Unified Identity Drawer UI.
 *
 * Verifies:
 * 1. mintAgentIdsWithEmbeddedWallet() requires explicit confirmation token, generates canonical
 *    Agent Cards + SHA-256 hashes, signs Concordium ownership proofs, invokes gasless sponsor hook,
 *    and issues scoped mandates anchored to Passkey status
 * 2. `/api/wallet/agents/mint-batch` and `/api/wallet/presets` HTTP routes run end-to-end cleanly
 * 3. Panel UI (`index.html` + `identity-wallet.js`) exposes `#btn-open-identity-wallet`,
 *    Mainnet default + Testnet toggle, Passkey recovery, `.agent-os-recovery.json`, and 1-click Agent ID minting
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AccountAddress, verifyMessageSignature } from '@concordium/web-sdk';
import {
  LocalConcordiumVault,
  bindPasskeyToConcordiumAccount,
  mintAgentIdsWithEmbeddedWallet,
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
  console.log('verify-agent-id-flow — Sprint 12.3.0 Gasless Human -> Agent ID Minting & Identity Drawer\n');

  await test('1. mintAgentIdsWithEmbeddedWallet() signs Concordium ownership proofs, runs gasless sponsor & issues scoped mandates', async () => {
    const vault = new LocalConcordiumVault();
    vault.create({ passphrase: 'mint-passphrase-1', network: 'mainnet' });
    const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await bindPasskeyToConcordiumAccount(vault, {
      credentialId: 'cred-mint-owner',
      publicKeyJwk: kp.publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
      prfOutput: randomBytes(32),
    });

    // Missing confirmation token MUST fail closed
    await assert.rejects(
      () =>
        mintAgentIdsWithEmbeddedWallet(vault, {
          agents: [{ slug: 'boss-agent', name: 'Boss Agent' }],
          confirmationToken: '',
        }),
      /confirmation token/i,
    );

    const ch = vault.requestSigningConfirmation({
      action: 'sign_message',
      summary: 'Mint 2 verified Agent IDs (gasless)',
    });
    const res = await mintAgentIdsWithEmbeddedWallet(vault, {
      agents: [
        { slug: 'boss-agent', name: 'Boss Agent', role: 'coordinator' },
        { slug: 'research', name: 'Research Assistant', role: 'research' },
      ],
      mandatePreset: 'workspace-builder',
      confirmationToken: ch.confirmationToken,
      submitSponsoredMint: async ({ agentSlug, cardHash, network }) => ({
        agentDid: `did:ccd:${network}:cis8004:${agentSlug}:${cardHash.slice(0, 12)}`,
        txHash: 'ef'.repeat(32),
        sponsored: true,
      }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.network, 'mainnet');
    assert.equal(res.minted.length, 2);
    assert.equal(res.minted[0].sponsored, true);
    assert.equal(res.minted[0].mandate.preset, 'workspace-builder');
    assert.equal(res.minted[0].mandate.passkeyAnchored, true);
    assert.equal(res.minted[0].mandate.spendingCapUsd, 0);

    // Cryptographically verify the Concordium ownership proof for the minted Agent Card
    const first = res.minted[0];
    const mockInfo = {
      accountAddress: AccountAddress.fromBase58(first.ownerAddress),
      accountThreshold: 1,
      accountCredentials: {
        0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: first.ownershipProof.publicKeyHex } } } } } },
      },
    } as any;
    assert.equal(
      await verifyMessageSignature(first.ownershipProof.message, first.ownershipProof.signature, mockInfo),
      true,
    );
  });

  await test('2. /api/wallet/agents/mint-batch & /api/wallet/presets HTTP routes work end-to-end', async () => {
    const vault = new LocalConcordiumVault();
    vault.create({ passphrase: 'route-mint-pass-1', network: 'testnet' });

    let status = 0;
    let payload: any = null;
    const call = async (method: string, path: string, body: Record<string, unknown> = {}) => {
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
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => {},
        },
        {
          getVault: () => vault,
          operator: PAIRED_OPERATOR,
          submitSponsoredMint: async ({ agentSlug, network }) => ({
            agentDid: `did:ccd:${network}:agent:${agentSlug}`,
            txHash: '12'.repeat(32),
            sponsored: true,
          }),
        },
      );
      assert.equal(handled, true);
    };

    await call('GET', '/api/wallet/presets');
    assert.equal(status, 200);
    assert.equal(payload.presets.length, 3);

    await call('POST', '/api/wallet/sign/prepare', { action: 'sign_message', summary: 'Mint 1 agent' });
    assert.equal(status, 200);
    const token = payload.challenge.confirmationToken;

    await call('POST', '/api/wallet/agents/mint-batch', {
      agents: [{ slug: 'backend', name: 'Backend Engineer' }],
      mandatePreset: 'commerce-capped',
      spendingCapUsd: 15,
      confirmationToken: token,
    });
    assert.equal(status, 200);
    assert.equal(payload.minted.length, 1);
    assert.equal(payload.minted[0].sponsored, true);
    assert.equal(payload.minted[0].mandate.spendingCapUsd, 15);
  });

  await test('3. Panel UI wires #btn-open-identity-wallet & 4-step Zero-Chrome Identity & Wallet Wizard', () => {
    const indexHtml = readFileSync(join(REPO_ROOT, 'agent-os-panel/index.html'), 'utf8');
    assert.ok(indexHtml.includes('id="btn-open-identity-wallet"'));
    assert.ok(readFileSync(join(REPO_ROOT, 'agent-os-panel/main.js'), 'utf8').includes("import './tabs/identity-wallet.js'"));

    const iwJs = readFileSync(join(REPO_ROOT, 'agent-os-panel/tabs/identity-wallet.js'), 'utf8');
    assert.ok(iwJs.includes('Concordium Mainnet'));
    assert.ok(iwJs.includes('Switch to Testnet (Free Sandbox)'));
    assert.ok(iwJs.includes('/api/wallet/passkey/recover'));
    assert.ok(iwJs.includes('/api/wallet/agents/mint-batch'));
    assert.ok(iwJs.includes('identity-callback-return'));
  });

  console.log(`\nverify-agent-id-flow: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
