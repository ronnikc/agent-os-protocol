// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 12.5.0 (`AO-12F`) Integrated E2E Gate — Zero-Chrome Sovereign Identity,
 * Embedded Concordium Wallet, Passkey Recovery, Gasless Agent ID Minting,
 * In-App DecisionReceipt Signing & Offline Governance Audit Bundle Verification.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress } from '@concordium/web-sdk';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  exportGovernanceAuditBundle,
  verifyGovernanceAuditBundle,
} from '@agent-os-protocol/protocol-core';
import {
  verifyDecisionReceiptConcordium,
} from '@agent-os-protocol/concordium-commerce';
import {
  DerivedPasskeyRegistry,
  createTestWebAuthnResponse,
} from '@agent-os/identity-derived';
import {
  LocalConcordiumVault,
  bindPasskeyToConcordiumAccount,
  completeIdentityIssuance,
  deployConcordiumAccount,
  exportPasskeyRecoveryEnvelope,
  mintAgentIdsWithEmbeddedWallet,
  recoverVaultWithPasskey,
  rotatePasskeyAfterSeedRecovery,
  startIdentityIssuance,
  type IdentityProviderEntry,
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

const MOCK_MAINNET_IP: IdentityProviderEntry = {
  ipInfo: {
    ipIdentity: 0,
    ipDescription: { name: 'Notabene Mainnet IP', url: 'https://ip.mainnet.concordium.software', description: 'Concordium Mainnet IP' },
    ipVerifyKey: 'aa'.repeat(32),
    ipCdiVerifyKey: 'bb'.repeat(32),
  } as any,
  arsInfos: {
    '1': { arIdentity: 1, arDescription: { name: 'AR 1', url: 'https://ar1.example', description: '' }, arPublicKey: 'cc'.repeat(32) } as any,
  },
  metadata: {
    issuanceStart: 'https://ip.mainnet.concordium.software/v1/identity/start',
    recoveryStart: 'https://ip.mainnet.concordium.software/v1/identity/recover',
  },
};

async function main(): Promise<void> {
  console.log('verify-phase12-e2e — Phase 12 Integrated Zero-Chrome Sovereign Identity & Wallet E2E Gate\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-phase12-e2e-'));
  try {
    const primaryVaultPath = join(scratch, 'primary', 'wallet.vault.json');
    const restoredVaultPath = join(scratch, 'restored', 'wallet.vault.json');
    const replacementVaultPath = join(scratch, 'replacement', 'wallet.vault.json');

    const primaryVault = new LocalConcordiumVault({ vaultPath: primaryVaultPath });
    let recoverySeedPhrase = '';
    let primaryAddress = '';
    let primaryDid = '';
    let primaryPubKeyHex = '';

    await test('1. Create encrypted 24-word local Concordium Mainnet vault & verify zero plaintext seed on disk', () => {
      const created = primaryVault.create({
        passphrase: 'phase12-sovereign-passphrase',
        network: 'mainnet',
      });
      recoverySeedPhrase = created.recoverySeedPhraseOnce;
      assert.equal(recoverySeedPhrase.trim().split(/\s+/).length, 24);
      assert.equal(created.status.network, 'mainnet');
      assert.equal(created.status.accounts.length, 1);

      primaryAddress = created.status.accounts[0].address;
      primaryDid = created.status.accounts[0].did;
      primaryPubKeyHex = created.status.accounts[0].publicKeyHex;
      assert.ok(primaryDid.startsWith('did:ccd:mainnet:'));
      assert.equal(existsSync(primaryVaultPath), true);

      const diskText = readFileSync(primaryVaultPath, 'utf8');
      assert.ok(!diskText.includes(recoverySeedPhrase), 'raw seed phrase must never appear on disk');
    });

    await test('2. Complete zero-Chrome Human ID issuance & zero-PII Concordium account deployment', async () => {
      const session = startIdentityIssuance(primaryVault, {
        provider: MOCK_MAINNET_IP,
        buildIdentityRequest: () => ({ v: 1, value: { type: 'phase12-e2e-id-req' } }),
      });
      assert.ok(session.issuanceUrl.startsWith(MOCK_MAINNET_IP.metadata.issuanceStart));

      const secretPii = 'TOP_SECRET_NATIONAL_ID_998877';
      const mockIdObj = { attributeList: { chosenAttributes: { nationalIdNumber: secretPii } } };
      const completed = await completeIdentityIssuance(primaryVault, {
        callbackOrCodeUri: 'https://agentosprotocol.com/wallet-callback#code_uri=https%3A%2F%2Fip.mainnet.concordium.software%2Fstatus%2Fe2e-1',
        ipIdentity: 0,
        fetchFn: (async () =>
          new Response(JSON.stringify({ status: 'done', token: { identityObject: mockIdObj } }), { status: 200 })) as unknown as typeof fetch,
      });
      assert.equal(completed.status, 'confirmed');
      assert.ok(!JSON.stringify(primaryVault.getStatus()).includes(secretPii), 'raw PII must never leak into public status');

      let revealed: string[] = ['sentinel'];
      const deployed = await deployConcordiumAccount(primaryVault, {
        ipIdentity: 0,
        submitCredentialDeployment: async ({ revealedAttributes }) => {
          revealed = revealedAttributes;
          return { txHash: '12'.repeat(32), accountAddress: primaryAddress };
        },
      });
      assert.equal(deployed.ok, true);
      assert.deepEqual(revealed, [], 'account deployment must reveal zero PII by default');
      assert.equal(deployed.address, primaryAddress);
    });

    const prfOutput = randomBytes(32);
    const oldDeviceKp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const registry = new DerivedPasskeyRegistry({
      attestationSecret: randomBytes(32).toString('hex'),
    });
    let oldDeviceAttestation: any;

    await test('3. Bind Device Passkey (ES256 + PRF), export .agent-os-recovery.json & 1-tap recover on clean dir', async () => {
      // Enroll in DerivedPasskeyRegistry too so revocation can be proven end-to-end
      const enrollCh = registry.beginEnrollment({
        tenant: 'local',
        origin: 'http://127.0.0.1:4800',
        rpId: 'localhost',
        deviceLabel: 'Primary Laptop',
        allowSelfAsserted: true,
      });
      const resp = createTestWebAuthnResponse({
        type: 'webauthn.create',
        challenge: enrollCh.challenge,
        rpId: 'localhost',
        origin: 'http://127.0.0.1:4800',
        credentialId: 'cred-primary-laptop',
        privateKey: oldDeviceKp.privateKey,
        alg: 'ES256',
        signCount: 1,
      });
      const enrolled = registry.completeEnrollment({
        challengeId: enrollCh.challengeId,
        origin: 'http://127.0.0.1:4800',
        tenant: 'local',
        publicKeyJwk: oldDeviceKp.publicKey.export({ format: 'jwk' }),
        alg: 'ES256',
        ...resp,
      });
      oldDeviceAttestation = enrolled.attestation;
      assert.equal(registry.verifyAttestation(oldDeviceAttestation).valid, true);

      const bound = await bindPasskeyToConcordiumAccount(primaryVault, {
        credentialId: 'cred-primary-laptop',
        publicKeyJwk: oldDeviceKp.publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
        prfOutput,
      });
      assert.equal(bound.prfWrapped, true);

      const recoveryEnvelope = exportPasskeyRecoveryEnvelope(primaryVault);
      assert.ok(!JSON.stringify(recoveryEnvelope).includes(recoverySeedPhrase));

      // 1-tap recovery on a brand-new clean vault directory using ONLY the Passkey PRF output
      const recovered = recoverVaultWithPasskey({
        recoveryEnvelope,
        prfOutput,
        vaultPath: restoredVaultPath,
      });
      assert.equal(recovered.recoveredVia, 'passkey-prf');
      assert.equal(recovered.status.accounts[0].address, primaryAddress);
      assert.equal(recovered.status.accounts[0].did, primaryDid);
    });

    const replacementVault = new LocalConcordiumVault({ vaultPath: replacementVaultPath });
    await test('4. Lost-device 24-word recovery atomically revokes old Passkey in DerivedPasskeyRegistry & rotates to new Passkey', async () => {
      replacementVault.create({
        passphrase: 'replacement-laptop-pass-2',
        network: 'mainnet',
        seedPhrase: recoverySeedPhrase,
      });
      assert.equal(replacementVault.getStatus().accounts[0].address, primaryAddress);

      const newDeviceKp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const rotated = await rotatePasskeyAfterSeedRecovery(replacementVault, {
        previousCredentialIds: ['cred-primary-laptop'],
        newCredentialId: 'cred-replacement-laptop',
        newPublicKeyJwk: newDeviceKp.publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
        newPrfOutput: randomBytes(32),
        revokeLostCredentials: (ids) => {
          for (const id of ids) {
            registry.revokeDevice({
              credentialId: id,
              tenant: 'local',
              reason: 'Lost primary laptop revoked after 24-word seed recovery',
            });
          }
        },
      });
      assert.deepEqual(rotated.revokedCredentialIds, ['cred-primary-laptop']);
      assert.equal(rotated.bound.credentialId, 'cred-replacement-laptop');
      assert.equal(registry.verifyAttestation(oldDeviceAttestation).valid, false);
    });

    await test('5. Batch-mint gasless CIS-8004 Agent ID & scoped mandate directly from embedded wallet (zero Chrome)', async () => {
      const mintConfirm = replacementVault.requestSigningConfirmation({
        action: 'sign_message',
        summary: 'Batch mint 2 CIS-8004 Agent IDs',
      });
      const minted = await mintAgentIdsWithEmbeddedWallet(replacementVault, {
        agents: [
          { slug: 'commerce-payments', name: 'Commerce Agent', role: 'commerce' },
          { slug: 'backend', name: 'Backend Specialist', role: 'engineering' },
        ],
        mandatePreset: 'commerce-capped',
        confirmationToken: mintConfirm.confirmationToken,
        submitSponsoredMint: async (req) => ({
          txHash: 'ef'.repeat(32),
          agentDid: `did:ccd:mainnet:agent:${req.agentSlug}-001`,
          sponsored: true,
        }),
      });
      assert.equal(minted.minted.length, 2);
      assert.equal(minted.ownerDid, primaryDid);
      assert.equal(minted.minted[0].ownerAddress, primaryAddress);
      assert.equal(minted.minted[0].sponsored, true);
      assert.equal(minted.minted[0].mandate.preset, 'commerce-capped');
      assert.equal(minted.minted[0].mandate.spendingCapUsd, 25);
      assert.match(minted.minted[0].cardHash, /^[a-f0-9]{64}$/);
    });

    await test('6. Sign Phase 10 DecisionReceipt in-app (zero Chrome) & verify offline in tamper-evident .agent-os-audit.json bundle', async () => {
      const termsDigest = computeRequestTermsDigest({
        category: 'commerce',
        title: 'Approve Hotel Deposit',
        terms: { amount_ccd: 15, merchant: 'Nordic Stay', refundable: true },
      });
      const payload = buildDecisionReceiptPayload({
        request_id: 'req-phase12-e2e-001',
        lobby_id: 'local',
        agent_id: 'did:ccd:mainnet:agent:commerce-payments-001',
        decision: 'approved',
        terms_digest: termsDigest,
        decided_by: primaryAddress,
        decided_at: '2026-12-07T14:00:00.000Z',
      });

      const signConfirm = replacementVault.requestSigningConfirmation({
        action: 'decision_receipt',
        summary: 'Approve Hotel Deposit (15 CCD)',
      });
      const signed = await replacementVault.signDecisionReceipt({
        payload,
        confirmationToken: signConfirm.confirmationToken,
      });

      // Verify offline via @agent-os-protocol/concordium-commerce using only public account key info
      const mockAccountInfo = {
        accountAddress: AccountAddress.fromBase58(primaryAddress),
        accountThreshold: 1,
        accountCredentials: {
          0: {
            value: {
              contents: {
                credentialPublicKeys: {
                  threshold: 1,
                  keys: { 0: { schemeId: 'Ed25519', verifyKey: primaryPubKeyHex } },
                },
              },
            },
          },
        },
      } as any;

      const receiptCheck = await verifyDecisionReceiptConcordium(signed.receipt, mockAccountInfo, {
        expectedTermsDigest: termsDigest,
      });
      assert.equal(receiptCheck.valid, true, `Concordium DecisionReceipt verification failed: ${receiptCheck.reason}`);

      // Export and verify tamper-evident Governance Audit Bundle offline
      const bundle = exportGovernanceAuditBundle({
        lobbyId: 'local',
        decisionReceipts: [signed.receipt],
      });
      assert.equal(verifyGovernanceAuditBundle(bundle).valid, true);
      assert.ok(!JSON.stringify(bundle).includes(recoverySeedPhrase), 'audit bundle must never leak recovery seed');
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\nverify-phase12-e2e: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
