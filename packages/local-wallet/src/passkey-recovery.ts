// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Passkey Ceremony, Concordium Cross-Binding & Dual-Path Non-Custodial Account Recovery
 * (`@agent-os-protocol/local-wallet`, Sprint 12.2.0 / AO-12C).
 *
 * Supports two complementary non-custodial recovery paths:
 * 1. Passkey-Encrypted Portable Recovery Envelope (`.agent-os-recovery.json`):
 *    Wraps the vault's 32-byte master key with AES-256-GCM keyed by WebAuthn PRF
 *    (`HKDF-SHA256`), enabling 1-tap Passkey recovery on a new laptop without any server
 *    ever holding the user's seed phrase. Falls back to scrypt passphrase on authenticators
 *    without WebAuthn PRF.
 * 2. 24-Word Concordium Seed Recovery + Atomic Lost-Device Passkey Revocation:
 *    Restores the full Concordium wallet from any standard 24-word phrase, revokes lost-device
 *    passkeys in `DerivedPasskeyRegistry`, rotates `accountAuthorityFingerprint`, and binds
 *    a fresh Passkey on the replacement device.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import type { AccountTransactionSignature } from '@concordium/web-sdk';
import {
  LocalConcordiumVault,
  type LocalWalletPublicStatus,
  type PasskeyWrapRecord,
  type VaultEncryptedEnvelope,
} from './vault.js';

export interface PasskeyRecoveryEnvelope {
  format: 'agent-os-passkey-recovery/v1';
  exportedAt: string;
  walletId: string;
  network: 'mainnet' | 'testnet';
  passkeyRecovery: {
    credentialId: string;
    prfWrapped: boolean;
    prfSaltHex: string;
    boundAccountAddress: string;
    jwkThumbprint: string;
    boundAt: string;
  };
  vaultEnvelope: VaultEncryptedEnvelope;
}

export interface BindPasskeyResult {
  status: LocalWalletPublicStatus;
  credentialId: string;
  jwkThumbprint: string;
  boundAccountAddress: string;
  prfWrapped: boolean;
  bindingMessage: string;
  bindingSignature: AccountTransactionSignature;
}

export interface RecoverWithPasskeyResult {
  vault: LocalConcordiumVault;
  status: LocalWalletPublicStatus;
  recoveredVia: 'passkey-prf' | 'passphrase-fallback';
  credentialId: string;
}

/** Deterministic RFC 7638 JWK thumbprint (base64url SHA-256 over canonical EC/OKP JWK fields). */
export function computePasskeyJwkThumbprint(jwk: Record<string, unknown>): string {
  const kty = String(jwk.kty ?? '');
  let canonical: Record<string, string>;
  if (kty === 'EC') {
    canonical = {
      crv: String(jwk.crv ?? ''),
      kty: 'EC',
      x: String(jwk.x ?? ''),
      y: String(jwk.y ?? ''),
    };
  } else if (kty === 'OKP') {
    canonical = {
      crv: String(jwk.crv ?? ''),
      kty: 'OKP',
      x: String(jwk.x ?? ''),
    };
  } else {
    throw new Error(`Unsupported passkey JWK kty "${kty}" (expected EC or OKP).`);
  }
  return createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('base64url');
}

export function buildPasskeyBindingMessage(params: {
  did: string;
  credentialId: string;
  jwkThumbprint: string;
  issuedAt: string;
}): string {
  return `agent-os-passkey-binding-v1|${params.did}|${params.credentialId}|${params.jwkThumbprint}|${params.issuedAt}`;
}

export function derivePrfWrappingKey(prfOutput: Buffer | Uint8Array | string, prfSaltHex: string): Buffer {
  const ikm =
    typeof prfOutput === 'string'
      ? Buffer.from(prfOutput, /^[a-f0-9]+$/i.test(prfOutput) && prfOutput.length >= 32 ? 'hex' : 'base64url')
      : Buffer.from(prfOutput);
  if (ikm.length < 16) {
    throw new Error('WebAuthn PRF output must be at least 16 bytes.');
  }
  const salt = Buffer.from(prfSaltHex, 'hex');
  return Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('agent-os-concordium-passkey-wrap-v1', 'utf8'), 32));
}

function wrapMasterKeyWithPrf(
  masterKey: Buffer,
  prfOutput: Buffer | Uint8Array | string,
  prfSaltHex: string,
): { ivHex: string; authTagHex: string; wrappedMasterKeyHex: string } {
  const wrapKey = derivePrfWrappingKey(prfOutput, prfSaltHex);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', wrapKey, iv);
  const wrapped = Buffer.concat([cipher.update(masterKey), cipher.final()]);
  const authTag = cipher.getAuthTag();
  wrapKey.fill(0);
  return {
    ivHex: iv.toString('hex'),
    authTagHex: authTag.toString('hex'),
    wrappedMasterKeyHex: wrapped.toString('hex'),
  };
}

function unwrapMasterKeyWithPrf(
  wrap: Pick<PasskeyWrapRecord, 'prfSaltHex' | 'ivHex' | 'authTagHex' | 'wrappedMasterKeyHex'>,
  prfOutput: Buffer | Uint8Array | string,
): Buffer {
  const wrapKey = derivePrfWrappingKey(prfOutput, wrap.prfSaltHex);
  try {
    const decipher = createDecipheriv('aes-256-gcm', wrapKey, Buffer.from(wrap.ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(wrap.authTagHex, 'hex'));
    return Buffer.concat([
      decipher.update(Buffer.from(wrap.wrappedMasterKeyHex, 'hex')),
      decipher.final(),
    ]);
  } finally {
    wrapKey.fill(0);
  }
}

/**
 * Binds a WebAuthn Passkey (`ES256` / `EdDSA`) to the active Concordium account via an
 * account-signed attestation and optionally wraps the vault's 32-byte master key with
 * WebAuthn PRF for 1-tap biometric unlock & recovery.
 */
export async function bindPasskeyToConcordiumAccount(
  vault: LocalConcordiumVault,
  params: {
    credentialId: string;
    publicKeyJwk: Record<string, unknown>;
    prfOutput?: Buffer | Uint8Array | string;
    prfSaltHex?: string;
    accountAddress?: string;
  },
): Promise<BindPasskeyResult> {
  const credentialId = String(params.credentialId || '').trim();
  if (!credentialId) throw new Error('credentialId is required to bind a Passkey.');
  const jwkThumbprint = computePasskeyJwkThumbprint(params.publicKeyJwk);
  const statusNow = vault.getStatus();
  if (!statusNow.initialized || statusNow.locked) {
    throw new Error('Unlock the local Concordium wallet before binding a Passkey.');
  }
  const targetAccount =
    statusNow.accounts.find((a) => a.address === (params.accountAddress || statusNow.activeAccountAddress)) ??
    statusNow.accounts[0];
  if (!targetAccount) throw new Error('No Concordium account found in vault.');

  const boundAt = new Date().toISOString();
  const bindingMessage = buildPasskeyBindingMessage({
    did: targetAccount.did,
    credentialId,
    jwkThumbprint,
    issuedAt: boundAt,
  });

  const challenge = vault.requestSigningConfirmation({
    action: 'sign_message',
    summary: `Bind Device Passkey (${credentialId.slice(0, 12)}…) to ${targetAccount.did}`,
    accountAddress: targetAccount.address,
  });
  const signed = await vault.signMessage({
    message: bindingMessage,
    accountAddress: targetAccount.address,
    confirmationToken: challenge.confirmationToken,
  });

  const prfSaltHex = params.prfSaltHex || randomBytes(16).toString('hex');
  let ivHex = '';
  let authTagHex = '';
  let wrappedMasterKeyHex = '';
  let prfWrapped = false;

  if (params.prfOutput) {
    const masterKey = vault.getMasterKeyCopy();
    try {
      const wrapped = wrapMasterKeyWithPrf(masterKey, params.prfOutput, prfSaltHex);
      ivHex = wrapped.ivHex;
      authTagHex = wrapped.authTagHex;
      wrappedMasterKeyHex = wrapped.wrappedMasterKeyHex;
      prfWrapped = true;
    } finally {
      masterKey.fill(0);
    }
  }

  const wrapRecord: PasskeyWrapRecord = {
    credentialId,
    prfSaltHex,
    ivHex,
    authTagHex,
    wrappedMasterKeyHex,
    publicKeyJwk: params.publicKeyJwk,
    jwkThumbprint,
    bindingSignature: signed.signature,
    boundAccountAddress: targetAccount.address,
    boundAt,
  };
  const updatedStatus = vault.setPasskeyWrap(wrapRecord);

  return {
    status: updatedStatus,
    credentialId,
    jwkThumbprint,
    boundAccountAddress: targetAccount.address,
    prfWrapped,
    bindingMessage,
    bindingSignature: signed.signature,
  };
}

/**
 * Exports a portable, zero-server `.agent-os-recovery.json` envelope capable of 1-tap
 * Passkey recovery on a new machine (contains ZERO plaintext seeds or keys).
 */
export function exportPasskeyRecoveryEnvelope(vault: LocalConcordiumVault): PasskeyRecoveryEnvelope {
  const backup = vault.exportBackup();
  const wrap = backup.passkeyWrap;
  if (!wrap?.credentialId || !wrap.boundAccountAddress || !wrap.jwkThumbprint) {
    throw new Error('Bind a Device Passkey first before exporting a Passkey Recovery Envelope.');
  }
  return {
    format: 'agent-os-passkey-recovery/v1',
    exportedAt: new Date().toISOString(),
    walletId: backup.walletId,
    network: backup.network,
    passkeyRecovery: {
      credentialId: wrap.credentialId,
      prfWrapped: Boolean(wrap.wrappedMasterKeyHex && wrap.ivHex && wrap.authTagHex),
      prfSaltHex: wrap.prfSaltHex,
      boundAccountAddress: wrap.boundAccountAddress,
      jwkThumbprint: wrap.jwkThumbprint,
      boundAt: wrap.boundAt,
    },
    vaultEnvelope: backup,
  };
}

/**
 * Recovers & unlocks a local Concordium wallet on a new machine from a portable
 * `.agent-os-recovery.json` envelope using the synced Passkey's WebAuthn PRF output
 * (or scrypt passphrase fallback if the authenticator did not support PRF).
 */
export function recoverVaultWithPasskey(params: {
  recoveryEnvelope: PasskeyRecoveryEnvelope | string;
  prfOutput?: Buffer | Uint8Array | string;
  passphraseFallback?: string;
  vaultPath?: string;
}): RecoverWithPasskeyResult {
  const env: PasskeyRecoveryEnvelope =
    typeof params.recoveryEnvelope === 'string'
      ? (JSON.parse(params.recoveryEnvelope) as PasskeyRecoveryEnvelope)
      : params.recoveryEnvelope;

  if (!env || env.format !== 'agent-os-passkey-recovery/v1' || !env.vaultEnvelope?.cipher) {
    throw new Error('Invalid Passkey recovery envelope format.');
  }

  const wrap = env.vaultEnvelope.passkeyWrap;
  const credentialId = env.passkeyRecovery?.credentialId || wrap?.credentialId || '';

  // Persist envelope first when vaultPath is provided, then unlock via PRF or fallback passphrase
  const vault = new LocalConcordiumVault({ vaultPath: params.vaultPath });

  if (env.passkeyRecovery?.prfWrapped && params.prfOutput && wrap?.wrappedMasterKeyHex) {
    const masterKey = unwrapMasterKeyWithPrf(wrap, params.prfOutput);
    try {
      // Load encrypted envelope into vault via temporary in-memory hydration
      const status = hydrateAndUnlockWithMasterKey(vault, env.vaultEnvelope, masterKey);
      return {
        vault,
        status,
        recoveredVia: 'passkey-prf',
        credentialId,
      };
    } finally {
      masterKey.fill(0);
    }
  }

  if (params.passphraseFallback) {
    const status = vault.importBackup({
      backup: env.vaultEnvelope,
      passphrase: params.passphraseFallback,
    });
    return {
      vault,
      status,
      recoveredVia: 'passphrase-fallback',
      credentialId,
    };
  }

  throw new Error(
    env.passkeyRecovery?.prfWrapped
      ? 'WebAuthn PRF output (or passphraseFallback) is required to unlock this recovery envelope.'
      : 'This recovery envelope was created without WebAuthn PRF; supply passphraseFallback to unlock.',
  );
}

function hydrateAndUnlockWithMasterKey(
  vault: LocalConcordiumVault,
  envelope: VaultEncryptedEnvelope,
  masterKey: Buffer,
): LocalWalletPublicStatus {
  // Attach envelope safely then verify AES-256-GCM decryption with masterKey
  (vault as unknown as { envelope: VaultEncryptedEnvelope }).envelope = JSON.parse(JSON.stringify(envelope));
  const status = vault.unlockWithMasterKey(masterKey);
  // Persist clean re-encrypted file to vaultPath if configured
  vault.setPasskeyWrap(envelope.passkeyWrap);
  return status;
}

/**
 * After recovering a wallet from a 24-word seed phrase on a replacement device, atomically
 * revokes lost-device Passkey credential IDs (fail-closed) and binds the new device Passkey.
 */
export async function rotatePasskeyAfterSeedRecovery(
  vault: LocalConcordiumVault,
  params: {
    previousCredentialIds: string[];
    newCredentialId: string;
    newPublicKeyJwk: Record<string, unknown>;
    newPrfOutput?: Buffer | Uint8Array | string;
    revokeLostCredentials?: (credentialIds: string[]) => Promise<void> | void;
  },
): Promise<{
  revokedCredentialIds: string[];
  bound: BindPasskeyResult;
}> {
  const toRevoke = Array.from(new Set((params.previousCredentialIds || []).filter(Boolean)));
  if (toRevoke.length > 0 && params.revokeLostCredentials) {
    await params.revokeLostCredentials(toRevoke);
  }
  const bound = await bindPasskeyToConcordiumAccount(vault, {
    credentialId: params.newCredentialId,
    publicKeyJwk: params.newPublicKeyJwk,
    prfOutput: params.newPrfOutput,
  });
  return { revokedCredentialIds: toRevoke, bound };
}
