// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 13.5.0 (`AO-13F`) Integrated E2E Gate — Live Concordium Transport,
 * Configurable Multi-Wallet Signing, OS Keychain/WC2/Multi-Account, Verifier-Gated
 * Completion, Recomputed Mandate Gate, Typed Refusal Ledger, Setup Blueprints &
 * Ed25519-Verified Desktop Auto-Updater.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress } from '@concordium/web-sdk';
import {
  RefusalAndVerdictLedger,
  buildDecisionReceiptPayload,
  checkForVerifiedDesktopUpdate,
  computeRequestTermsDigest,
  enforceTaskCompletionGate,
  evaluateRecomputedActionGrant,
  exportGovernanceAuditBundle,
  exportSetupBlueprint,
  resolveEffectiveSigningProvider,
  validateAndParseSetupBlueprint,
  verifyGovernanceAuditBundle,
} from '@agent-os-protocol/protocol-core';
import { verifyDecisionReceiptConcordium } from '@agent-os-protocol/concordium-commerce';
import {
  LocalConcordiumVault,
  WalletConnectPairingBridge,
  createConcordiumNetworkTransport,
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
  console.log('verify-phase13-e2e — Phase 13 Integrated E2E Verification Gate\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-phase13-e2e-'));
  try {
    await test('1. Export & import secret-free .agent-os-setup.json Blueprint and reject secrets/tampering', () => {
      const blueprint = exportSetupBlueprint({
        name: 'Phase 13 Sovereign Team',
        providerPreset: 'unsloth-local',
        modelId: 'qwen3-coder',
        harnessProfile: 'auto',
        starterSquad: 'full-stack',
        signingProviderPreference: 'auto',
        defaultMandatePreset: 'workspace-builder',
      });
      const check = validateAndParseSetupBlueprint(JSON.stringify(blueprint));
      assert.equal(check.valid, true);
      assert.equal(check.blueprint?.signingProviderPreference, 'auto');
      assert.throws(() => exportSetupBlueprint({ description: 'sk-ant-leakedkey1234567890' }), /secret detected/i);
    });

    const vault = new LocalConcordiumVault();
    const created = vault.create({ passphrase: 'phase13-e2e-passphrase', network: 'mainnet' });
    const primaryAcct = created.status.accounts[0];

    await test('2. Live Concordium transport fetches /v1/global & CCD+PLT balances and blocks Mainnet faucet fail-closed', async () => {
      const transport = createConcordiumNetworkTransport({
        fetchFn: (async (url: string | URL) => {
          const u = String(url);
          if (u.endsWith('/v1/global')) return new Response(JSON.stringify({ value: { genesisString: 'Mainnet' } }), { status: 200 });
          if (u.includes('/v1/accBalance/')) {
            return new Response(JSON.stringify({ finalizedBalance: { accountAmount: '125500000' } }), { status: 200 });
          }
          if (u.includes('/v0/testnetGTUDrop/')) {
            return new Response(JSON.stringify({ submissionId: 'aa'.repeat(32) }), { status: 200 });
          }
          return new Response('{}', { status: 200 });
        }) as unknown as typeof fetch,
        env: {},
      });

      const globalCtx = await transport.getGlobalContext('mainnet');
      assert.equal((globalCtx as any).genesisString, 'Mainnet');
      const bal = await transport.getAccountBalanceAndStatus('mainnet', primaryAcct.address);
      assert.equal(bal.ccdBalanceFormatted, '125.500000');

      await assert.rejects(() => transport.requestTestnetFaucetDrop('mainnet', primaryAcct.address), /TESTNET_ONLY/);
      const testDrop = await transport.requestTestnetFaucetDrop('testnet', primaryAcct.address);
      assert.equal(testDrop.ok, true);
    });

    await test('3. Configurable multi-wallet signer routes Desktop embedded, Chrome fallback, Remote Lobby & WalletConnect v2', () => {
      assert.equal(
        resolveEffectiveSigningProvider({
          preference: 'auto',
          surface: 'desktop',
          embeddedWalletReady: true,
          passkeyBound: false,
        }).provider,
        'embedded-wallet',
      );
      assert.equal(
        resolveEffectiveSigningProvider({
          preference: 'auto',
          surface: 'desktop',
          embeddedWalletReady: false,
          passkeyBound: false,
        }).provider,
        'chrome-wallet',
      );
      assert.equal(
        resolveEffectiveSigningProvider({
          preference: 'auto',
          surface: 'remote-lobby',
          embeddedWalletReady: true,
          passkeyBound: true,
        }).provider,
        'chrome-wallet',
      );

      const wc = new WalletConnectPairingBridge({ projectId: 'wc_proj_abcdef123456' });
      const prop = wc.createPairingProposal('mainnet');
      wc.approvePairingSession({ topic: prop.topic, accountAddress: primaryAcct.address });
      assert.equal(
        resolveEffectiveSigningProvider({
          preference: 'auto',
          surface: 'desktop',
          embeddedWalletReady: false,
          passkeyBound: false,
          walletConnectPaired: wc.isPaired(),
        }).provider,
        'walletconnect',
      );
    });

    await test('4. OS Keychain master-key unlock, multi-account HD derivation & in-app Concordium DecisionReceipt signing', async () => {
      const second = vault.deriveAdditionalAccount({ label: 'Agent Treasury' });
      assert.equal(vault.getStatus().accounts.length, 2);
      vault.setActiveAccount(primaryAcct.address);

      const keyCopy = vault.getMasterKeyCopy();
      vault.lock();
      vault.unlockWithMasterKey(keyCopy);
      keyCopy.fill(0);
      assert.equal(vault.getStatus().locked, false);

      const termsDigest = computeRequestTermsDigest({
        category: 'release',
        title: 'Approve verified Phase 13 deliverable',
        terms: { version: '2.1.0', verified: true },
      });
      const confirm = vault.requestSigningConfirmation({
        action: 'decision_receipt',
        summary: 'Approve verified Phase 13 deliverable',
        termsDigest,
      });
      const payload = buildDecisionReceiptPayload({
        request_id: 'req-phase13-e2e-1',
        lobby_id: 'local',
        agent_id: 'boss-agent',
        decision: 'approved',
        terms_digest: termsDigest,
        decided_by: primaryAcct.address,
        decided_at: '2026-12-08T07:00:00.000Z',
      });
      const signed = await vault.signDecisionReceipt({
        payload,
        confirmationToken: confirm.confirmationToken,
      });

      const mockInfo = {
        accountAddress: AccountAddress.fromBase58(primaryAcct.address),
        accountThreshold: 1,
        accountCredentials: {
          0: {
            value: {
              contents: {
                credentialPublicKeys: {
                  threshold: 1,
                  keys: { 0: { schemeId: 'Ed25519', verifyKey: primaryAcct.publicKeyHex } },
                },
              },
            },
          },
        },
      } as any;
      const verified = await verifyDecisionReceiptConcordium(signed.receipt, mockInfo, {
        expectedTermsDigest: termsDigest,
      });
      assert.equal(verified.valid, true);

      // Verifier-gated completion + recomputed mandate refusal -> single verifiable .agent-os-audit.json
      const ledger = new RefusalAndVerdictLedger();
      const verifiers = [
        { id: 'deliverable-json', kind: 'json-schema' as const, description: 'Deliverable JSON valid', targetPath: 'deliverable.json', requiredKeys: ['ok', 'summary'], required: true },
      ];
      const blocked = enforceTaskCompletionGate({ taskId: 'task-p13', verifiers, workspaceDir: scratch });
      assert.equal(blocked.status, 409);

      writeFileSync(join(scratch, 'deliverable.json'), JSON.stringify({ ok: true, summary: 'Verified' }), 'utf8');
      const passedGate = enforceTaskCompletionGate({ taskId: 'task-p13', verifiers, workspaceDir: scratch });
      assert.equal(passedGate.status, 200);
      ledger.recordVerdict(passedGate.verdicts[0]);

      const refused = evaluateRecomputedActionGrant({
        agentId: 'commerce-payments',
        action: 'x402_payment',
        resource: 'https://vendor.example/charge',
        requestedSpendUsd: 250,
        liveMandate: { grantId: 'grant-p13', status: 'active', allowedActions: ['x402_payment'], spendingCapUsd: 25 },
      });
      assert.equal(refused.allowed, false);
      if (!refused.allowed) ledger.recordRefusal(refused.refusal);

      const bundle = exportGovernanceAuditBundle({
        lobbyId: 'local',
        decisionReceipts: [signed.receipt],
        verificationVerdicts: ledger.listVerdicts(),
        capabilityRefusals: ledger.listRefusals(),
      });
      assert.equal(verifyGovernanceAuditBundle(bundle).valid, true);
      assert.ok(bundle.chain.some((e) => e.kind === 'decision_receipt'));
      assert.ok(bundle.chain.some((e) => e.kind === 'verification_verdict'));
      assert.ok(bundle.chain.some((e) => e.kind === 'capability_refused'));
    });

    await test('5. Ed25519-verified Desktop auto-updater accepts signed newer manifest & rejects tampered manifest', async () => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const payload = { version: '2.1.0', notes: 'Phase 13 release' };
      const sig = cryptoSign(null, Buffer.from(JSON.stringify(payload), 'utf8'), privateKey).toString('base64');
      const okRes = await checkForVerifiedDesktopUpdate({
        currentVersion: '2.0.0',
        publicKeyPem: publicKey,
        fetchFn: (async () => new Response(JSON.stringify({ ...payload, ed25519_signature: sig }), { status: 200 })) as unknown as typeof fetch,
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.updateAvailable, true);
      assert.equal(okRes.signatureVerified, true);

      const badRes = await checkForVerifiedDesktopUpdate({
        currentVersion: '2.0.0',
        publicKeyPem: publicKey,
        fetchFn: (async () => new Response(JSON.stringify({ version: '9.9.9', ed25519_signature: sig }), { status: 200 })) as unknown as typeof fetch,
      });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.signatureVerified, false);
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\nverify-phase13-e2e: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
