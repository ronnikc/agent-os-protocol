// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 13.1.0 (`AO-13B`) Verification — Configurable Multi-Wallet Signing Across
 * Local, Desktop & Remote Lobby (Embedded Wallet In-App + Seamless Chrome Fallback).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AccountAddress } from '@concordium/web-sdk';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  readSignerPreferenceFile,
  resolveEffectiveSigningProvider,
  writeSignerPreferenceFile,
} from '@agent-os-protocol/protocol-core';
import { verifyDecisionReceiptConcordium } from '@agent-os-protocol/concordium-commerce';
import { LocalConcordiumVault } from '@agent-os-protocol/local-wallet';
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
  console.log('verify-in-app-signing — Sprint 13.1.0 Configurable Multi-Wallet Signing & Chrome Fallback\n');

  await test('1. resolveEffectiveSigningProvider() routes Desktop embedded vs Chrome fallback & Remote Lobby Chrome default cleanly', () => {
    // Desktop with unlocked embedded wallet -> embedded-wallet (in-app, no handoff)
    const deskEmbedded = resolveEffectiveSigningProvider({
      preference: 'auto',
      surface: 'desktop',
      embeddedWalletReady: true,
      passkeyBound: true,
    });
    assert.equal(deskEmbedded.provider, 'embedded-wallet');
    assert.equal(deskEmbedded.fallbackToHandoff, false);

    // Desktop WITHOUT embedded wallet -> automatic fallback to Chrome Browser Wallet handoff!
    const deskNoWallet = resolveEffectiveSigningProvider({
      preference: 'auto',
      surface: 'desktop',
      embeddedWalletReady: false,
      passkeyBound: false,
    });
    assert.equal(deskNoWallet.provider, 'chrome-wallet');
    assert.equal(deskNoWallet.fallbackToHandoff, true);

    // Desktop with explicit chrome-wallet preference -> ALWAYS uses Chrome Wallet even if embedded wallet is unlocked!
    const deskExplicitChrome = resolveEffectiveSigningProvider({
      preference: 'chrome-wallet',
      surface: 'desktop',
      embeddedWalletReady: true,
      passkeyBound: true,
    });
    assert.equal(deskExplicitChrome.provider, 'chrome-wallet');
    assert.equal(deskExplicitChrome.fallbackToHandoff, true);

    // Remote Lobby defaults natively to Chrome Browser Wallet
    const remoteDefault = resolveEffectiveSigningProvider({
      preference: 'auto',
      surface: 'remote-lobby',
      embeddedWalletReady: true,
      passkeyBound: true,
    });
    assert.equal(remoteDefault.provider, 'chrome-wallet');
    assert.equal(remoteDefault.fallbackToHandoff, false);

    // Remote Lobby requesting embedded-wallet safely falls back to Chrome Browser Wallet
    const remoteEmbeddedReq = resolveEffectiveSigningProvider({
      preference: 'embedded-wallet',
      surface: 'remote-lobby',
      embeddedWalletReady: true,
      passkeyBound: false,
    });
    assert.equal(remoteEmbeddedReq.provider, 'chrome-wallet');
  });

  await test('2. Signer preference persists atomically and /api/wallet/signer-preference validates inputs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-os-s131-'));
    try {
      const prefPath = join(dir, 'signer-preferences.json');
      assert.equal(readSignerPreferenceFile(prefPath).preference, 'auto');
      writeSignerPreferenceFile(prefPath, 'chrome-wallet');
      assert.equal(readSignerPreferenceFile(prefPath).preference, 'chrome-wallet');

      const vault = new LocalConcordiumVault();
      vault.create({ passphrase: 'signer-pref-pass-1', network: 'mainnet' });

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
          { getVault: () => vault, getSignerPreferencePath: () => prefPath, operator: PAIRED_OPERATOR },
        );
        return { code, data };
      };

      const invalid = await callRoute('POST', '/api/wallet/signer-preference', { preference: 'unknown-wallet' });
      assert.equal(invalid.code, 400);

      const setAuto = await callRoute('POST', '/api/wallet/signer-preference', { preference: 'auto' });
      assert.equal(setAuto.code, 200);
      assert.equal(setAuto.data.preference, 'auto');
      assert.equal(setAuto.data.resolved.provider, 'embedded-wallet');

      const setChrome = await callRoute('POST', '/api/wallet/signer-preference', { preference: 'chrome-wallet' });
      assert.equal(setChrome.code, 200);
      assert.equal(setChrome.data.resolved.provider, 'chrome-wallet');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('3. In-app embedded signing route produces offline-verifiable Concordium DecisionReceipt (zero browser tabs)', async () => {
    const vault = new LocalConcordiumVault();
    const created = vault.create({ passphrase: 'inapp-sign-pass-1', network: 'mainnet' });
    const acct = created.status.accounts[0];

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
        { getVault: () => vault, operator: PAIRED_OPERATOR },
      );
      return { code, data };
    };

    const termsDigest = computeRequestTermsDigest({
      category: 'sandbox',
      title: 'Apply sandbox diff to 2 files',
      terms: { files: ['a.ts', 'b.ts'] },
    });
    const prep = await callRoute('POST', '/api/wallet/sign/prepare', {
      action: 'decision_receipt',
      summary: 'Approve sandbox diff apply',
      termsDigest,
      accountAddress: acct.address,
    });
    assert.equal(prep.code, 200);
    assert.ok(prep.data.challenge?.confirmationToken);

    const payload = buildDecisionReceiptPayload({
      request_id: 'req-inapp-131',
      lobby_id: 'local',
      agent_id: 'backend',
      decision: 'approved',
      terms_digest: termsDigest,
      decided_by: acct.address,
      decided_at: '2026-12-08T06:00:00.000Z',
    });
    const signed = await callRoute('POST', '/api/wallet/sign/decision-receipt', {
      payload,
      confirmationToken: prep.data.challenge.confirmationToken,
      accountAddress: acct.address,
    });
    assert.equal(signed.code, 200);
    assert.ok(signed.data.receipt);

    const mockInfo = {
      accountAddress: AccountAddress.fromBase58(acct.address),
      accountThreshold: 1,
      accountCredentials: {
        0: {
          value: {
            contents: {
              credentialPublicKeys: {
                threshold: 1,
                keys: { 0: { schemeId: 'Ed25519', verifyKey: acct.publicKeyHex } },
              },
            },
          },
        },
      },
    } as any;

    const check = await verifyDecisionReceiptConcordium(signed.data.receipt, mockInfo, {
      expectedTermsDigest: termsDigest,
    });
    assert.equal(check.valid, true, `Concordium receipt verify failed: ${check.reason}`);
  });

  await test('4. Panel UI & Remote Lobby wire configurable signer selectors and Chrome fallback cleanly', () => {
    const iwJs = readFileSync(join(REPO_ROOT, 'agent-os-panel/tabs/identity-wallet.js'), 'utf8');
    assert.ok(iwJs.includes('iw-signer-preference'), 'identity-wallet.js missing signer preference selector');
    assert.ok(iwJs.includes('window.agentOsSignDecision'), 'identity-wallet.js missing window.agentOsSignDecision');

    const reqJs = readFileSync(join(REPO_ROOT, 'agent-os-panel/tabs/requests.js'), 'utf8');
    assert.ok(reqJs.includes('window.agentOsSignDecision'), 'requests.js missing in-app signing hook');
    assert.ok(reqJs.includes('/api/wallet-handoff/start'), 'requests.js must preserve Chrome Wallet handoff fallback');

    const lobbyHtml = readFileSync(join(REPO_ROOT, 'apps/lobby-web/index.html'), 'utf8');
    assert.ok(lobbyHtml.includes('id="remote-signer-provider"'), 'apps/lobby-web/index.html missing remote signer selector');
  });

  console.log(`\nverify-in-app-signing: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
