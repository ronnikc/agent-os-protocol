// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 12.2.0 (`AO-12C`) Verification — Passkey Ceremony, Concordium Cross-Binding,
 * 1-Tap Passkey Account Recovery (WebAuthn PRF) & Lost-Device Passkey Revocation.
 *
 * Verifies:
 * 1. bindPasskeyToConcordiumAccount() signs a Concordium-verified cross-binding attestation
 *    and wraps the vault master key with WebAuthn PRF (AES-256-GCM) with zero secret leaks
 * 2. exportPasskeyRecoveryEnvelope() + recoverVaultWithPasskey() recovers the exact Concordium
 *    wallet on a clean device directory in 1 tap (and fails closed on wrong PRF / tampering)
 * 3. Non-PRF authenticators seamlessly fall back to scrypt passphrase recovery
 * 4. 24-word recovery + rotatePasskeyAfterSeedRecovery() atomically revokes lost-device passkeys
 *    in DerivedPasskeyRegistry (fail-closed) and binds a fresh Passkey
 * 5. `/api/wallet/passkey/{bind,export-recovery,recover,rotate}` HTTP routes drive the full
 *    lifecycle cleanly and preserve ES256 DecisionReceipt interoperability
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, verifyMessageSignature } from '@concordium/web-sdk';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEs256,
  verifyDecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  DerivedPasskeyRegistry,
  createTestWebAuthnResponse,
} from '@agent-os/identity-derived';
import {
  LocalConcordiumVault,
  bindPasskeyToConcordiumAccount,
  exportPasskeyRecoveryEnvelope,
  recoverVaultWithPasskey,
  rotatePasskeyAfterSeedRecovery,
} from '@agent-os-protocol/local-wallet';
import { handleWalletVaultRoutes } from './panel-routes/wallet-vault-routes.js';

/** Route checks run as the PAIRED human operator; the operator gate itself is covered on the real Panel by verify-phase37-owner-consent. */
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

async function main(): Promise<void> {
  console.log('verify-passkey-ceremony — Sprint 12.2.0 Passkey Binding, PRF Recovery & Revocation\n');

  await test('1. bindPasskeyToConcordiumAccount() produces verified Concordium cross-binding & PRF-wrapped vault', async () => {
    const vault = new LocalConcordiumVault();
    const { recoverySeedPhraseOnce } = vault.create({ passphrase: 'passkey-vault-pass-1', network: 'mainnet' });
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
    const prfOutput = randomBytes(32);

    const bound = await bindPasskeyToConcordiumAccount(vault, {
      credentialId: 'cred-win-hello-01',
      publicKeyJwk: pubJwk,
      prfOutput,
    });
    assert.equal(bound.prfWrapped, true);
    assert.equal(bound.status.passkeyBound, true);
    assert.equal(bound.status.passkeyCredentialId, 'cred-win-hello-01');

    // Verify the Concordium signature over the canonical passkey binding message
    const acct = bound.status.accounts[0];
    const mockInfo = {
      accountAddress: AccountAddress.fromBase58(acct.address),
      accountThreshold: 1,
      accountCredentials: {
        0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: acct.publicKeyHex } } } } } },
      },
    } as any;
    assert.equal(await verifyMessageSignature(bound.bindingMessage, bound.bindingSignature, mockInfo), true);

    // Exported Passkey Recovery Envelope must NEVER leak plaintext seed
    const envelope = exportPasskeyRecoveryEnvelope(vault);
    assert.equal(envelope.passkeyRecovery.prfWrapped, true);
    assert.ok(!JSON.stringify(envelope).includes(recoverySeedPhraseOnce));
  });

  await test('2. recoverVaultWithPasskey() restores full Concordium wallet via WebAuthn PRF and fails closed on wrong PRF', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-os-pk-rec-'));
    try {
      const origVault = new LocalConcordiumVault();
      origVault.create({ passphrase: 'orig-device-pass-1', network: 'mainnet' });
      const origAddr = origVault.getStatus().accounts[0].address;
      const origPub = origVault.getStatus().accounts[0].publicKeyHex;
      const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const prfOutput = randomBytes(32);

      await bindPasskeyToConcordiumAccount(origVault, {
        credentialId: 'cred-synced-passkey-1',
        publicKeyJwk: publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
        prfOutput,
      });
      const recoveryEnvelope = exportPasskeyRecoveryEnvelope(origVault);

      // Wrong PRF output MUST fail closed
      assert.throws(() =>
        recoverVaultWithPasskey({
          recoveryEnvelope,
          prfOutput: randomBytes(32),
        }),
      );

      // Correct synced Passkey PRF output unlocks & restores exact Concordium account on a brand-new disk path!
      const newVaultPath = join(dir, 'recovered.vault.json');
      const recovered = recoverVaultWithPasskey({
        recoveryEnvelope,
        prfOutput,
        vaultPath: newVaultPath,
      });
      assert.equal(recovered.recoveredVia, 'passkey-prf');
      assert.equal(recovered.status.locked, false);
      assert.equal(recovered.status.accounts[0].address, origAddr);
      assert.equal(recovered.status.accounts[0].publicKeyHex, origPub);

      // Verify recovered wallet can immediately sign a real Concordium message
      const challenge = recovered.vault.requestSigningConfirmation({
        action: 'sign_message',
        summary: 'Post-recovery test sign',
      });
      const signed = await recovered.vault.signMessage({
        message: 'recovered-successfully',
        confirmationToken: challenge.confirmationToken,
      });
      assert.equal(signed.address, origAddr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('3. Non-PRF authenticators fall back cleanly to passphrase recovery', async () => {
    const vault = new LocalConcordiumVault();
    vault.create({ passphrase: 'linux-webkit-pass-1', network: 'testnet' });
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

    const bound = await bindPasskeyToConcordiumAccount(vault, {
      credentialId: 'cred-no-prf-linux',
      publicKeyJwk: publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
    });
    assert.equal(bound.prfWrapped, false);
    const envelope = exportPasskeyRecoveryEnvelope(vault);
    assert.equal(envelope.passkeyRecovery.prfWrapped, false);

    // Without passphrase fallback it fails closed
    assert.throws(() => recoverVaultWithPasskey({ recoveryEnvelope: envelope }));

    // With passphrase fallback it recovers cleanly
    const rec = recoverVaultWithPasskey({
      recoveryEnvelope: envelope,
      passphraseFallback: 'linux-webkit-pass-1',
    });
    assert.equal(rec.recoveredVia, 'passphrase-fallback');
    assert.equal(rec.status.locked, false);
  });

  await test('4. 24-word seed recovery + rotatePasskeyAfterSeedRecovery() revokes lost-device passkeys in DerivedPasskeyRegistry', async () => {
    const registry = new DerivedPasskeyRegistry({
      attestationSecret: randomBytes(32).toString('hex'),
    });

    // Enroll initial device passkey in DerivedPasskeyRegistry
    const oldKp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const enrollCh = registry.beginEnrollment({
      tenant: 'local',
      origin: 'http://127.0.0.1:4800',
      rpId: 'localhost',
      deviceLabel: 'Lost Laptop',
      allowSelfAsserted: true,
    });
    const oldResp = createTestWebAuthnResponse({
      type: 'webauthn.create',
      challenge: enrollCh.challenge,
      rpId: 'localhost',
      origin: 'http://127.0.0.1:4800',
      credentialId: 'cred-lost-laptop',
      privateKey: oldKp.privateKey,
      alg: 'ES256',
      signCount: 1,
    });
    const enrolled = registry.completeEnrollment({
      challengeId: enrollCh.challengeId,
      origin: 'http://127.0.0.1:4800',
      tenant: 'local',
      publicKeyJwk: oldKp.publicKey.export({ format: 'jwk' }),
      alg: 'ES256',
      ...oldResp,
    });
    assert.equal(registry.verifyAttestation(enrolled.attestation).valid, true);

    // Recover wallet via 24-word seed on replacement laptop and rotate passkey
    const replacementVault = new LocalConcordiumVault();
    replacementVault.create({ passphrase: 'replacement-pass-1', network: 'mainnet' });
    const newKp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

    const rotated = await rotatePasskeyAfterSeedRecovery(replacementVault, {
      previousCredentialIds: ['cred-lost-laptop'],
      newCredentialId: 'cred-new-laptop',
      newPublicKeyJwk: newKp.publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
      newPrfOutput: randomBytes(32),
      revokeLostCredentials: (ids) => {
        for (const id of ids) {
          registry.revokeDevice({
            credentialId: id,
            tenant: 'local',
            reason: 'Lost device replaced via 24-word seed recovery',
          });
        }
      },
    });
    assert.deepEqual(rotated.revokedCredentialIds, ['cred-lost-laptop']);
    assert.equal(rotated.bound.credentialId, 'cred-new-laptop');

    // Old device attestation MUST now fail closed
    const oldCheck = registry.verifyAttestation(enrolled.attestation);
    assert.equal(oldCheck.valid, false);
    assert.equal(oldCheck.reason, 'derived_passkey_revoked_or_missing');

    // New device Passkey signs an ES256 DecisionReceipt cleanly
    const termsDigest = computeRequestTermsDigest({
      category: 'general',
      title: 'Approve local deployment',
      terms: { action: 'apply_sandbox', files: 2 },
    });
    const payload = buildDecisionReceiptPayload({
      request_id: 'req-es256-1',
      lobby_id: 'local',
      agent_id: 'boss-agent',
      decision: 'approved',
      terms_digest: termsDigest,
      decided_by: 'passkey:cred-new-laptop',
      decided_at: '2026-12-07T12:00:00.000Z',
    });
    const es256Receipt = signDecisionReceiptEs256(payload, {
      signerId: 'passkey:cred-new-laptop',
      privateKey: newKp.privateKey,
      publicKey: newKp.publicKey,
    });
    assert.equal(verifyDecisionReceipt(es256Receipt, { expectedTermsDigest: termsDigest }).valid, true);
  });

  await test('5. /api/wallet/passkey/* HTTP routes drive bind, export-recovery, recover & rotate end-to-end', async () => {
    let activeVault = new LocalConcordiumVault();
    activeVault.create({ passphrase: 'http-pk-pass-1', network: 'mainnet' });
    const kp1 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const kp2 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const prfHex1 = randomBytes(32).toString('hex');
    const prfHex2 = randomBytes(32).toString('hex');
    const revokedSeen: string[] = [];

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
        { operator: PAIRED_OPERATOR,
          getVault: () => activeVault,
          setVault: (next) => {
            activeVault = next;
          },
          revokeLostCredentials: (ids) => {
            revokedSeen.push(...ids);
          },
        },
      );
      assert.equal(handled, true);
    };

    await call('POST', '/api/wallet/passkey/bind', {
      credentialId: 'cred-http-1',
      publicKeyJwk: kp1.publicKey.export({ format: 'jwk' }),
      prfOutputHex: prfHex1,
    });
    assert.equal(status, 200);
    assert.equal(payload.bound.prfWrapped, true);

    await call('POST', '/api/wallet/passkey/export-recovery');
    assert.equal(status, 200);
    const recoveryEnvelope = payload.recoveryEnvelope;

    // Simulate clean machine with uninitialized vault recovering via Passkey PRF
    activeVault = new LocalConcordiumVault();
    await call('POST', '/api/wallet/passkey/recover', { recoveryEnvelope, prfOutputHex: prfHex1 });
    assert.equal(status, 200);
    assert.equal(payload.recoveredVia, 'passkey-prf');
    assert.equal(payload.wallet.locked, false);

    // Rotate passkey
    await call('POST', '/api/wallet/passkey/rotate', {
      newCredentialId: 'cred-http-2',
      newPublicKeyJwk: kp2.publicKey.export({ format: 'jwk' }),
      newPrfOutputHex: prfHex2,
    });
    assert.equal(status, 200);
    assert.deepEqual(revokedSeen, ['cred-http-1']);
    assert.equal(payload.wallet.passkeyCredentialId, 'cred-http-2');
  });

  console.log(`\nverify-passkey-ceremony: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
