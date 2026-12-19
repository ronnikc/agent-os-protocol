// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 12.1.0 (`AO-12B`) Verification — Zero-Chrome Concordium Human Identity Issuance,
 * On-Chain Zero-PII Account Creation & 24-Word Identity/Account Recovery.
 *
 * Verifies:
 * 1. listIdentityProviders() fetches & filters Concordium wallet-proxy `/v1/ip_info` for Mainnet & Testnet
 * 2. parseIdentityCallbackUrl() safely extracts `code_uri` from fragment relay, `agent-os://` deep link,
 *    and rejects unsafe `javascript:` / `169.254.169.254` / non-HTTPS payloads
 * 3. Full Zero-Chrome ceremony: startIdentityIssuance -> completeIdentityIssuance (storing `identityObject`
 *    encrypted only, never in publicMetadata) -> deployConcordiumAccount with default `revealedAttributes: []`
 * 4. 24-Word Seed Recovery (`recoverIdentitiesAndAccounts`) restores identities & confirmed accounts on a clean vault
 * 5. `apps/website/wallet-callback.html` enforces strict CSP & client-side `#code_uri` extraction,
 *    and `/api/wallet/identity/*` HTTP routes drive the full flow cleanly
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  LocalConcordiumVault,
  completeIdentityIssuance,
  deployConcordiumAccount,
  listIdentityProviders,
  parseIdentityCallbackUrl,
  recoverIdentitiesAndAccounts,
  startIdentityIssuance,
  type IdentityProviderEntry,
} from '@agent-os-protocol/local-wallet';
import { handleWalletVaultRoutes } from './panel-routes/wallet-vault-routes.js';

/** Route checks run as the PAIRED human operator; the operator gate itself is covered on the real Panel by verify-phase37-owner-consent. */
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

const MOCK_IP: IdentityProviderEntry = {
  ipInfo: {
    ipIdentity: 0,
    ipDescription: { name: 'Concordium Testnet IP', url: 'https://ip.testnet.concordium.com', description: 'Testnet Identity Provider' },
    ipVerifyKey: 'aa'.repeat(32),
    ipCdiVerifyKey: 'bb'.repeat(32),
  } as any,
  arsInfos: {
    '1': { arIdentity: 1, arDescription: { name: 'AR 1', url: 'https://ar1.example', description: '' }, arPublicKey: 'cc'.repeat(32) } as any,
  },
  metadata: {
    issuanceStart: 'https://ip.testnet.concordium.com/v1/identity/start',
    recoveryStart: 'https://ip.testnet.concordium.com/v1/identity/recover',
  },
};

async function main(): Promise<void> {
  console.log('verify-identity-ceremony — Sprint 12.1.0 Zero-Chrome Human ID, Account & Recovery\n');

  await test('1. listIdentityProviders() fetches Mainnet & Testnet wallet-proxy /v1/ip_info cleanly', async () => {
    const seenUrls: string[] = [];
    const mockFetch = (async (url: string | URL) => {
      seenUrls.push(String(url));
      return new Response(JSON.stringify([MOCK_IP]), { status: 200 });
    }) as unknown as typeof fetch;

    const mainIps = await listIdentityProviders('mainnet', { fetchFn: mockFetch });
    const testIps = await listIdentityProviders('testnet', { fetchFn: mockFetch });
    assert.equal(mainIps.length, 1);
    assert.equal(testIps.length, 1);
    assert.ok(seenUrls[0].includes('wallet-proxy.mainnet.concordium.software/v1/ip_info'));
    assert.ok(seenUrls[1].includes('wallet-proxy.testnet.concordium.com/v1/ip_info'));
  });

  await test('2. parseIdentityCallbackUrl() extracts valid code_uri and blocks unsafe schemes/SSRF', () => {
    const frag = parseIdentityCallbackUrl(
      'https://agentosprotocol.com/wallet-callback#code_uri=https%3A%2F%2Fip.concordium.com%2Fstatus%2Fabc123',
    );
    assert.equal(frag.ok, true);
    if (frag.ok) assert.equal(frag.codeUri, 'https://ip.concordium.com/status/abc123');

    const deep = parseIdentityCallbackUrl(
      'agent-os://identity-callback?code_uri=https%3A%2F%2Fip.concordium.com%2Fstatus%2Fxyz',
    );
    assert.equal(deep.ok, true);
    if (deep.ok) assert.equal(deep.codeUri, 'https://ip.concordium.com/status/xyz');

    assert.equal(parseIdentityCallbackUrl('agent-os://identity-callback?code_uri=javascript:alert(1)').ok, false);
    assert.equal(parseIdentityCallbackUrl('https://169.254.169.254/latest/meta-data').ok, false);
    assert.equal(parseIdentityCallbackUrl('http://evil.example.com/code').ok, false);
  });

  await test('3. Full zero-Chrome ceremony: issue Human ID, keep identityObject encrypted, deploy zero-PII account', async () => {
    const vault = new LocalConcordiumVault();
    const created = vault.create({ passphrase: 'ceremony-passphrase-1', network: 'testnet' });

    const session = startIdentityIssuance(vault, {
      provider: MOCK_IP,
      buildIdentityRequest: ({ prfKeyHex, idCredSecHex }) => {
        assert.equal(prfKeyHex.length, 64);
        assert.equal(idCredSecHex.length, 64);
        return { v: 1, value: { type: 'mock-id-req' } };
      },
    });
    assert.ok(session.issuanceUrl.startsWith(MOCK_IP.metadata.issuanceStart));
    assert.ok(session.issuanceUrl.includes('redirect_uri='));
    assert.equal(vault.getStatus().identities[0].status, 'pending');

    const mockIdentityObj = { attributeList: { chosenAttributes: { firstName: 'PRIVATE_PII_NAME' } } };
    const mockFetch = (async () =>
      new Response(JSON.stringify({ status: 'done', token: { identityObject: mockIdentityObj } }), {
        status: 200,
      })) as unknown as typeof fetch;

    const done = await completeIdentityIssuance(vault, {
      callbackOrCodeUri: 'https://agentosprotocol.com/wallet-callback#code_uri=https%3A%2F%2Fip.testnet.concordium.com%2Fstatus%2F42',
      ipIdentity: 0,
      fetchFn: mockFetch,
    });
    assert.equal(done.status, 'confirmed');

    // Public status and exported encrypted backup MUST NEVER expose raw identityObject PII
    assert.ok(!JSON.stringify(vault.getStatus()).includes('PRIVATE_PII_NAME'));
    assert.ok(!JSON.stringify(vault.exportBackup()).includes('PRIVATE_PII_NAME'));

    let observedRevealed: string[] = ['should-be-empty'];
    const confirmedMockAddr = '3gLPtBSqsi2i2c2k1f1x2f3g4h5j6k7m8n9p1q2r3s4t5u6v7w';
    // Preview-address fallback is strictly forbidden for confirmed accounts: omitting accountAddress must fail closed!
    await assert.rejects(
      () =>
        deployConcordiumAccount(vault, {
          ipIdentity: 0,
          submitCredentialDeployment: async () => ({ txHash: '00'.repeat(32) }),
        }),
      /preview-address fallback is forbidden/,
    );
    const deployed = await deployConcordiumAccount(vault, {
      ipIdentity: 0,
      submitCredentialDeployment: async ({ revealedAttributes }) => {
        observedRevealed = revealedAttributes;
        return { txHash: 'ab'.repeat(32), accountAddress: confirmedMockAddr };
      },
    });
    assert.equal(deployed.ok, true);
    assert.deepEqual(observedRevealed, [], 'on-chain account deployment must reveal zero PII by default');
    assert.equal(deployed.account.status, 'confirmed');
    assert.ok(deployed.did.startsWith('did:ccd:testnet:'));

    // Also test 24-word recovery on a brand-new clean vault using the same seed
    const recoveryVault = new LocalConcordiumVault();
    recoveryVault.create({
      passphrase: 'new-device-passphrase-2',
      network: 'testnet',
      seedPhrase: created.recoverySeedPhraseOnce,
    });
    const recovered = await recoverIdentitiesAndAccounts(recoveryVault, {
      providers: [MOCK_IP],
      maxIdentityIndex: 0,
      maxCredNumber: 0,
      buildRecoveryRequest: ({ idCredSecHex }) => {
        assert.equal(idCredSecHex.length, 64);
        return { v: 1, value: { mockRecovery: true } };
      },
      fetchFn: (async () =>
        new Response(JSON.stringify({ identityObject: mockIdentityObj }), { status: 200 })) as unknown as typeof fetch,
      lookupAccount: async () => ({ exists: true, accountAddress: deployed.address }),
    });
    assert.equal(recovered.recoveredIdentities, 1);
    assert.equal(recovered.recoveredAccounts.length, 1);
    assert.equal(recovered.recoveredAccounts[0].address, deployed.address);
  });

  await test('4. wallet-callback.html enforces strict CSP & /api/wallet/identity/* HTTP routes drive full ceremony', async () => {
    const cbHtml = readFileSync(join(REPO_ROOT, 'apps/website/wallet-callback.html'), 'utf8');
    assert.ok(cbHtml.includes("default-src 'none'"));
    assert.ok(cbHtml.includes('agent-os://identity-callback?code_uri='));
    assert.ok(cbHtml.includes('window.location.hash'));

    const vault = new LocalConcordiumVault();
    vault.create({ passphrase: 'route-passphrase-1', network: 'testnet' });

    let status = 0;
    let payload: any = null;
    const mockFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/v1/ip_info')) return new Response(JSON.stringify([MOCK_IP]), { status: 200 });
      if (u.includes('/status/')) {
        return new Response(JSON.stringify({ status: 'done', token: { identityObject: { ok: true } } }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const call = async (method: string, path: string, body: Record<string, unknown> = {}) => {
      const handled = await handleWalletVaultRoutes(
        {
          req: {} as any,
          res: {} as any,
          url: new URL(`http://127.0.0.1:4800${path}`),
          path: path.split('?')[0],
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
        { operator: PAIRED_OPERATOR,
          getVault: () => vault,
          fetchFn: mockFetch,
          buildIdentityRequest: () => ({ v: 1, value: { routeMock: true } }),
          submitCredentialDeployment: async () => ({
            txHash: 'cd'.repeat(32),
            accountAddress: '3gLPtBSqsi2i2c2k1f1x2f3g4h5j6k7m8n9p1q2r3s4t5u6v7w',
          }),
        },
      );
      assert.equal(handled, true);
    };

    await call('GET', '/api/wallet/identity-providers?network=testnet');
    assert.equal(status, 200);
    assert.equal(payload.providers.length, 1);

    await call('POST', '/api/wallet/identity/start', { provider: MOCK_IP });
    assert.equal(status, 200);
    assert.ok(payload.session.issuanceUrl.includes('response_type=code'));

    await call('POST', '/api/wallet/identity/complete', {
      ipIdentity: 0,
      callbackOrCodeUri: 'agent-os://identity-callback?code_uri=https%3A%2F%2Fip.testnet.concordium.com%2Fstatus%2F77',
    });
    assert.equal(status, 200);
    assert.equal(payload.result.status, 'confirmed');

    await call('POST', '/api/wallet/account/deploy', { ipIdentity: 0 });
    assert.equal(status, 200);
    assert.equal(payload.deployed.ok, true);
    assert.deepEqual(payload.deployed.revealedAttributes, []);
  });

  console.log(`\nverify-identity-ceremony: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
