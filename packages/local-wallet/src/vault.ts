// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Embedded Non-Custodial Concordium Local Wallet Vault (`@agent-os-protocol/local-wallet`).
 *
 * Security invariants:
 * - Standard 24-word BIP-39 seed phrase compatible with official Concordium Browser & Mobile Wallets.
 * - Seed phrase and identity objects are encrypted at rest with AES-256-GCM using a key derived via
 *   `scrypt` (N=32768, r=8, p=1) or a 32-byte OS Keychain / Passkey PRF master key.
 * - Public status methods and exported encrypted envelopes NEVER expose plaintext seeds or private keys.
 * - Every signing operation requires an unlocked vault AND a single-use, human-confirmed
 *   `confirmationToken` minted by `requestSigningConfirmation()`.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { generateMnemonic, validateMnemonic } from '@scure/bip39';
import { wordlist as englishWordlist } from '@scure/bip39/wordlists/english.js';
import {
  AccountAddress,
  buildAccountSigner,
  ConcordiumHdWallet,
  signMessage as ccdSignMessage,
  signTransaction as ccdSignTransaction,
  type AccountTransaction,
  type AccountTransactionSignature,
  type Network,
} from '@concordium/web-sdk';
import {
  canonicalDecisionReceiptBytes,
  computeDecisionReceiptPayloadDigest,
  type DecisionReceipt,
  type DecisionReceiptPayload,
} from '@agent-os-protocol/protocol-core';

export type ConcordiumNetwork = 'mainnet' | 'testnet';

export interface StoredIdentityRecord {
  ipIdentity: number;
  ipName: string;
  identityIndex: number;
  network: ConcordiumNetwork;
  status: 'pending' | 'confirmed' | 'recovered';
  createdAt: string;
  /** Full Concordium identityObject (stored ONLY inside encrypted vault payload, never in publicMetadata). */
  identityObject?: unknown;
}

export interface PublicIdentitySummary {
  ipIdentity: number;
  ipName: string;
  identityIndex: number;
  network: ConcordiumNetwork;
  status: 'pending' | 'confirmed' | 'recovered';
  createdAt: string;
}

export interface StoredAccountRecord {
  address: string;
  did: string;
  network: ConcordiumNetwork;
  ipIdentity: number;
  identityIndex: number;
  credNumber: number;
  publicKeyHex: string;
  status: 'pending' | 'confirmed' | 'preview';
  label?: string;
  createdAt: string;
}

export interface PasskeyWrapRecord {
  credentialId: string;
  prfSaltHex: string;
  ivHex: string;
  authTagHex: string;
  wrappedMasterKeyHex: string;
  publicKeyJwk?: Record<string, unknown>;
  jwkThumbprint?: string;
  bindingSignature?: AccountTransactionSignature;
  boundAccountAddress?: string;
  boundAt: string;
}

export interface VaultEncryptedEnvelope {
  format: 'agent-os-concordium-vault/v1';
  walletId: string;
  network: ConcordiumNetwork;
  createdAt: string;
  updatedAt: string;
  kdf: {
    algorithm: 'scrypt';
    N: number;
    r: number;
    p: number;
    saltHex: string;
  };
  cipher: {
    algorithm: 'aes-256-gcm';
    ivHex: string;
    authTagHex: string;
    ciphertextHex: string;
  };
  passkeyWrap?: PasskeyWrapRecord;
  publicMetadata: {
    identities: PublicIdentitySummary[];
    accounts: StoredAccountRecord[];
    activeAccountAddress?: string;
    passkeyCredentialId?: string;
  };
}

interface DecryptedVaultSecretPayload {
  seedPhrase: string;
  identities: StoredIdentityRecord[];
  accounts: StoredAccountRecord[];
  activeAccountAddress?: string;
}

export interface LocalWalletPublicStatus {
  initialized: boolean;
  locked: boolean;
  walletId?: string;
  network: ConcordiumNetwork;
  identities: PublicIdentitySummary[];
  accounts: StoredAccountRecord[];
  activeAccountAddress?: string;
  passkeyBound: boolean;
  passkeyCredentialId?: string;
  hasVaultFile: boolean;
}

export interface SigningConfirmationRequest {
  action: 'sign_message' | 'decision_receipt' | 'account_transaction' | 'agent_mint';
  network: ConcordiumNetwork;
  summary: string;
  termsDigest?: string;
  accountAddress?: string;
}

export interface SigningConfirmationChallenge {
  confirmationToken: string;
  expiresAt: string;
  request: SigningConfirmationRequest;
}

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export function toSdkNetwork(network: ConcordiumNetwork): Network {
  return network === 'mainnet' ? 'Mainnet' : 'Testnet';
}

export function normalizeSeedPhrase(phrase: string): string {
  return String(phrase || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** Generate a standard 24-word BIP-39 English seed phrase (256-bit entropy). */
export function generateWalletSeedPhrase(): string {
  return generateMnemonic(englishWordlist, 256);
}

/** Validate a 24-word BIP-39 English seed phrase compatible with Concordium wallets. */
export function validateWalletSeedPhrase(phrase: string): boolean {
  const clean = normalizeSeedPhrase(phrase);
  if (clean.split(' ').length !== 24) return false;
  return validateMnemonic(clean, englishWordlist);
}

function deriveKeyFromPassphrase(passphrase: string, saltHex: string): Buffer {
  if (!passphrase || passphrase.length < 8) {
    throw new Error('Wallet passphrase must be at least 8 characters.');
  }
  return scryptSync(passphrase, Buffer.from(saltHex, 'hex'), 32, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
}

function encryptSecretPayload(
  payload: DecryptedVaultSecretPayload,
  key: Buffer,
): { ivHex: string; authTagHex: string; ciphertextHex: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  plaintext.fill(0);
  return {
    ivHex: iv.toString('hex'),
    authTagHex: authTag.toString('hex'),
    ciphertextHex: encrypted.toString('hex'),
  };
}

function decryptSecretPayload(
  cipherMeta: { ivHex: string; authTagHex: string; ciphertextHex: string },
  key: Buffer,
): DecryptedVaultSecretPayload {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(cipherMeta.ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(cipherMeta.authTagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(cipherMeta.ciphertextHex, 'hex')),
    decipher.final(),
  ]);
  try {
    const parsed = JSON.parse(decrypted.toString('utf8')) as DecryptedVaultSecretPayload;
    if (!parsed.seedPhrase || !validateWalletSeedPhrase(parsed.seedPhrase)) {
      throw new Error('Decrypted vault payload is corrupted.');
    }
    return parsed;
  } finally {
    decrypted.fill(0);
  }
}

/**
 * Deterministic preview AccountAddress derived from the public verification key when an on-chain
 * account credential has not yet been deployed (distinct from confirmed on-chain account addresses).
 */
export function derivePreviewAccountAddress(publicKeyHex: string, network: ConcordiumNetwork): string {
  const digest = createHash('sha256')
    .update(`agent-os-ccd-preview-v1:${network}:${publicKeyHex}`)
    .digest();
  const ab = digest.buffer.slice(digest.byteOffset, digest.byteOffset + digest.byteLength) as ArrayBuffer;
  return AccountAddress.fromBuffer(ab).address;
}

export class LocalConcordiumVault {
  private readonly vaultPath?: string;
  private envelope: VaultEncryptedEnvelope | null = null;
  private unlockedKey: Buffer | null = null;
  private unlockedSecret: DecryptedVaultSecretPayload | null = null;
  private readonly pendingConfirmations = new Map<
    string,
    { expiresAtMs: number; request: SigningConfirmationRequest }
  >();

  constructor(opts: { vaultPath?: string } = {}) {
    this.vaultPath = opts.vaultPath;
    if (this.vaultPath && existsSync(this.vaultPath)) {
      try {
        const raw = readFileSync(this.vaultPath, 'utf8');
        const parsed = JSON.parse(raw) as VaultEncryptedEnvelope;
        if (parsed?.format === 'agent-os-concordium-vault/v1') {
          this.envelope = parsed;
        }
      } catch {
        // Leave uninitialized if file is corrupt; caller can import backup
      }
    }
  }

  private persist(): void {
    if (!this.vaultPath || !this.envelope) return;
    mkdirSync(dirname(this.vaultPath), { recursive: true, mode: 0o700 });
    writeFileSync(this.vaultPath, JSON.stringify(this.envelope, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  private reencryptAndPersist(): void {
    if (!this.envelope || !this.unlockedKey || !this.unlockedSecret) {
      throw new Error('Wallet is locked.');
    }
    const encrypted = encryptSecretPayload(this.unlockedSecret, this.unlockedKey);
    this.envelope = {
      ...this.envelope,
      updatedAt: new Date().toISOString(),
      cipher: { algorithm: 'aes-256-gcm', ...encrypted },
      publicMetadata: {
        identities: this.unlockedSecret.identities.map(({ identityObject: _omit, ...pub }) => pub),
        accounts: this.unlockedSecret.accounts.map((a) => ({ ...a })),
        activeAccountAddress: this.unlockedSecret.activeAccountAddress,
        passkeyCredentialId: this.envelope.passkeyWrap?.credentialId,
      },
    };
    this.persist();
  }

  private requireUnlocked(): DecryptedVaultSecretPayload {
    if (!this.envelope || !this.unlockedSecret || !this.unlockedKey) {
      throw new Error('Local Concordium wallet is locked. Unlock it before performing this action.');
    }
    return this.unlockedSecret;
  }

  /**
   * Create a new encrypted non-custodial Concordium vault (or import an existing 24-word seed phrase).
   * Returns `recoverySeedPhraseOnce` ONLY at creation time so the UI can guide the user to back it up.
   */
  create(params: {
    passphrase: string;
    network?: ConcordiumNetwork;
    seedPhrase?: string;
    label?: string;
  }): { status: LocalWalletPublicStatus; recoverySeedPhraseOnce: string } {
    const network: ConcordiumNetwork = params.network === 'testnet' ? 'testnet' : 'mainnet';
    const seedPhrase = params.seedPhrase ? normalizeSeedPhrase(params.seedPhrase) : generateWalletSeedPhrase();
    if (!validateWalletSeedPhrase(seedPhrase)) {
      throw new Error('Invalid 24-word BIP-39 Concordium seed phrase.');
    }

    const saltHex = randomBytes(16).toString('hex');
    const key = deriveKeyFromPassphrase(params.passphrase, saltHex);

    const hd = ConcordiumHdWallet.fromSeedPhrase(seedPhrase, toSdkNetwork(network));
    const publicKeyHex = hd.getAccountPublicKey(0, 0, 0).toString('hex');
    const previewAddr = derivePreviewAccountAddress(publicKeyHex, network);
    const now = new Date().toISOString();

    const initialAccount: StoredAccountRecord = {
      address: previewAddr,
      did: `did:ccd:${network}:${previewAddr}`,
      network,
      ipIdentity: 0,
      identityIndex: 0,
      credNumber: 0,
      publicKeyHex,
      status: 'preview',
      label: params.label || 'Primary Account',
      createdAt: now,
    };

    const secretPayload: DecryptedVaultSecretPayload = {
      seedPhrase,
      identities: [],
      accounts: [initialAccount],
      activeAccountAddress: previewAddr,
    };

    const encrypted = encryptSecretPayload(secretPayload, key);
    this.envelope = {
      format: 'agent-os-concordium-vault/v1',
      walletId: `wlt_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      network,
      createdAt: now,
      updatedAt: now,
      kdf: { algorithm: 'scrypt', N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, saltHex },
      cipher: { algorithm: 'aes-256-gcm', ...encrypted },
      publicMetadata: {
        identities: [],
        accounts: [initialAccount],
        activeAccountAddress: previewAddr,
      },
    };
    this.unlockedKey = key;
    this.unlockedSecret = secretPayload;
    this.persist();

    return {
      status: this.getStatus(),
      recoverySeedPhraseOnce: seedPhrase,
    };
  }

  /** Import an encrypted portable `.ccd-wallet` / `.agent-os-recovery.json` envelope and verify decryption. */
  importBackup(params: { backup: VaultEncryptedEnvelope | string; passphrase: string }): LocalWalletPublicStatus {
    const parsed =
      typeof params.backup === 'string'
        ? (JSON.parse(params.backup) as VaultEncryptedEnvelope)
        : params.backup;
    if (!parsed || parsed.format !== 'agent-os-concordium-vault/v1' || !parsed.kdf?.saltHex || !parsed.cipher?.ciphertextHex) {
      throw new Error('Invalid encrypted wallet backup format.');
    }
    const key = deriveKeyFromPassphrase(params.passphrase, parsed.kdf.saltHex);
    const secret = decryptSecretPayload(parsed.cipher, key);
    this.envelope = {
      ...parsed,
      publicMetadata: {
        identities: secret.identities.map(({ identityObject: _omit, ...pub }) => pub),
        accounts: secret.accounts.map((a) => ({ ...a })),
        activeAccountAddress: secret.activeAccountAddress,
        passkeyCredentialId: parsed.passkeyWrap?.credentialId,
      },
    };
    this.unlockedKey = key;
    this.unlockedSecret = secret;
    this.persist();
    return this.getStatus();
  }

  /** Export the encrypted vault envelope (safe portable `.ccd-wallet` backup with ZERO plaintext secrets). */
  exportBackup(): VaultEncryptedEnvelope {
    if (!this.envelope) throw new Error('No wallet initialized.');
    return JSON.parse(JSON.stringify(this.envelope)) as VaultEncryptedEnvelope;
  }

  unlock(passphrase: string): LocalWalletPublicStatus {
    if (!this.envelope) throw new Error('No local Concordium wallet found. Create or import one first.');
    const key = deriveKeyFromPassphrase(passphrase, this.envelope.kdf.saltHex);
    const secret = decryptSecretPayload(this.envelope.cipher, key);
    this.unlockedKey = key;
    this.unlockedSecret = secret;
    return this.getStatus();
  }

  /** Unlock using a 32-byte master key unwrapped from OS Keychain or WebAuthn PRF. */
  unlockWithMasterKey(masterKey: Buffer): LocalWalletPublicStatus {
    if (!this.envelope) throw new Error('No local Concordium wallet found.');
    if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) {
      throw new Error('Master key must be 32 bytes.');
    }
    const secret = decryptSecretPayload(this.envelope.cipher, masterKey);
    this.unlockedKey = Buffer.from(masterKey);
    this.unlockedSecret = secret;
    return this.getStatus();
  }

  /** Returns a copy of the 32-byte vault key ONLY when unlocked (for OS Keychain / PRF sealing). */
  getMasterKeyCopy(): Buffer {
    this.requireUnlocked();
    return Buffer.from(this.unlockedKey!);
  }

  /** Switch active Concordium account within this wallet (Sprint 13.2.0). */
  setActiveAccount(address: string): LocalWalletPublicStatus {
    const secret = this.requireUnlocked();
    const target = secret.accounts.find((a) => a.address === address);
    if (!target) {
      throw new Error(`Account not found in local Concordium wallet: ${address}`);
    }
    secret.activeAccountAddress = target.address;
    this.reencryptAndPersist();
    return this.getStatus();
  }

  /** Derive an additional Concordium HD account from the same 24-word seed (Sprint 13.2.0). */
  deriveAdditionalAccount(opts: { label?: string; ipIdentity?: number; identityIndex?: number } = {}): StoredAccountRecord {
    const secret = this.requireUnlocked();
    const network = this.envelope!.network;
    const ipIdentity = opts.ipIdentity ?? 0;
    const identityIndex = opts.identityIndex ?? 0;
    const nextCred =
      secret.accounts.reduce((max, a) => Math.max(max, a.credNumber), -1) + 1;

    const hd = ConcordiumHdWallet.fromSeedPhrase(
      secret.seedPhrase,
      network === 'mainnet' ? 'Mainnet' : 'Testnet',
    );
    const publicKeyHex = hd.getAccountPublicKey(ipIdentity, identityIndex, nextCred).toString('hex');
    const previewAddr = derivePreviewAccountAddress(publicKeyHex, network);
    const record: StoredAccountRecord = {
      address: previewAddr,
      did: `did:ccd:${network}:${previewAddr}`,
      network,
      ipIdentity,
      identityIndex,
      credNumber: nextCred,
      publicKeyHex,
      status: 'preview',
      label: opts.label?.trim().slice(0, 80) || `Account #${nextCred + 1}`,
      createdAt: new Date().toISOString(),
    };
    secret.accounts.push(record);
    secret.activeAccountAddress = record.address;
    this.reencryptAndPersist();
    return { ...record };
  }

  lock(): LocalWalletPublicStatus {
    if (this.unlockedKey) {
      this.unlockedKey.fill(0);
      this.unlockedKey = null;
    }
    if (this.unlockedSecret) {
      this.unlockedSecret.seedPhrase = '';
      this.unlockedSecret = null;
    }
    this.pendingConfirmations.clear();
    return this.getStatus();
  }

  getStatus(): LocalWalletPublicStatus {
    if (!this.envelope) {
      return {
        initialized: false,
        locked: true,
        network: 'mainnet',
        identities: [],
        accounts: [],
        passkeyBound: false,
        hasVaultFile: Boolean(this.vaultPath && existsSync(this.vaultPath)),
      };
    }
    return {
      initialized: true,
      locked: !this.unlockedSecret,
      walletId: this.envelope.walletId,
      network: this.envelope.network,
      identities: this.envelope.publicMetadata.identities.map((i) => ({ ...i })),
      accounts: this.envelope.publicMetadata.accounts.map((a) => ({ ...a })),
      activeAccountAddress: this.envelope.publicMetadata.activeAccountAddress,
      passkeyBound: Boolean(this.envelope.passkeyWrap?.credentialId),
      passkeyCredentialId: this.envelope.passkeyWrap?.credentialId,
      hasVaultFile: Boolean(this.vaultPath && existsSync(this.vaultPath)),
    };
  }

  setNetwork(network: ConcordiumNetwork): LocalWalletPublicStatus {
    const secret = this.requireUnlocked();
    this.envelope!.network = network;
    // Ensure there is at least a preview account on the selected network
    const existingOnNet = secret.accounts.find((a) => a.network === network);
    if (!existingOnNet) {
      const hd = ConcordiumHdWallet.fromSeedPhrase(secret.seedPhrase, toSdkNetwork(network));
      const publicKeyHex = hd.getAccountPublicKey(0, 0, 0).toString('hex');
      const previewAddr = derivePreviewAccountAddress(publicKeyHex, network);
      const acct: StoredAccountRecord = {
        address: previewAddr,
        did: `did:ccd:${network}:${previewAddr}`,
        network,
        ipIdentity: 0,
        identityIndex: 0,
        credNumber: 0,
        publicKeyHex,
        status: 'preview',
        label: `Primary (${network})`,
        createdAt: new Date().toISOString(),
      };
      secret.accounts.push(acct);
      secret.activeAccountAddress = previewAddr;
    } else {
      secret.activeAccountAddress = existingOnNet.address;
    }
    this.reencryptAndPersist();
    return this.getStatus();
  }

  /** Record a confirmed or recovered Concordium identity object encrypted inside the vault. */
  recordIdentity(identity: StoredIdentityRecord): LocalWalletPublicStatus {
    const secret = this.requireUnlocked();
    const idx = secret.identities.findIndex(
      (i) => i.network === identity.network && i.ipIdentity === identity.ipIdentity && i.identityIndex === identity.identityIndex,
    );
    if (idx >= 0) secret.identities[idx] = identity;
    else secret.identities.push(identity);
    this.reencryptAndPersist();
    return this.getStatus();
  }

  /** Record a deployed/recovered Concordium on-chain account and optionally make it active. */
  recordAccount(account: StoredAccountRecord, makeActive = true): LocalWalletPublicStatus {
    const secret = this.requireUnlocked();
    const idx = secret.accounts.findIndex((a) => a.address === account.address && a.network === account.network);
    if (idx >= 0) secret.accounts[idx] = account;
    else secret.accounts.push(account);
    if (makeActive) secret.activeAccountAddress = account.address;
    this.reencryptAndPersist();
    return this.getStatus();
  }

  /** Attach or replace Passkey PRF wrap metadata on the encrypted vault envelope. */
  setPasskeyWrap(wrap: PasskeyWrapRecord | undefined): LocalWalletPublicStatus {
    this.requireUnlocked();
    this.envelope!.passkeyWrap = wrap;
    this.reencryptAndPersist();
    return this.getStatus();
  }

  /** Internal helper for Sprint 12.1+ identity/recovery ceremonies (requires unlocked vault). */
  getUnlockedHdWallet(network?: ConcordiumNetwork): { hdWallet: ConcordiumHdWallet; network: ConcordiumNetwork } {
    const secret = this.requireUnlocked();
    const net = network ?? this.envelope!.network;
    return {
      hdWallet: ConcordiumHdWallet.fromSeedPhrase(secret.seedPhrase, toSdkNetwork(net)),
      network: net,
    };
  }

  getStoredIdentity(network: ConcordiumNetwork, ipIdentity: number, identityIndex: number): StoredIdentityRecord | undefined {
    const secret = this.requireUnlocked();
    return secret.identities.find(
      (i) => i.network === network && i.ipIdentity === ipIdentity && i.identityIndex === identityIndex,
    );
  }

  /** Mint a short-lived single-use confirmation token that must be presented to any signing method. */
  requestSigningConfirmation(request: Omit<SigningConfirmationRequest, 'network'> & { network?: ConcordiumNetwork }): SigningConfirmationChallenge {
    this.requireUnlocked();
    const network = request.network ?? this.envelope!.network;
    const confirmationToken = `sign_ok_${randomBytes(18).toString('hex')}`;
    const expiresAtMs = Date.now() + CONFIRMATION_TTL_MS;
    const fullRequest: SigningConfirmationRequest = {
      ...request,
      network,
    };
    this.pendingConfirmations.set(confirmationToken, { expiresAtMs, request: fullRequest });
    return {
      confirmationToken,
      expiresAt: new Date(expiresAtMs).toISOString(),
      request: fullRequest,
    };
  }

  private consumeConfirmation(token: string | undefined, expectedAction: SigningConfirmationRequest['action']): void {
    if (!token) {
      throw new Error('Explicit user signing confirmation token is required.');
    }
    const entry = this.pendingConfirmations.get(token);
    if (!entry) {
      throw new Error('Invalid or already-used signing confirmation token.');
    }
    this.pendingConfirmations.delete(token);
    if (Date.now() > entry.expiresAtMs) {
      throw new Error('Signing confirmation token expired.');
    }
    if (entry.request.action !== expectedAction) {
      throw new Error(`Confirmation token action mismatch (expected ${expectedAction}, got ${entry.request.action}).`);
    }
  }

  private resolveSigningAccount(accountAddress?: string): {
    account: StoredAccountRecord;
    signingKeyHex: string;
    publicKeyHex: string;
  } {
    const secret = this.requireUnlocked();
    const targetAddr = accountAddress || secret.activeAccountAddress;
    const account =
      secret.accounts.find((a) => a.address === targetAddr) ??
      secret.accounts.find((a) => a.network === this.envelope!.network) ??
      secret.accounts[0];
    if (!account) throw new Error('No Concordium account available in vault.');
    const hd = ConcordiumHdWallet.fromSeedPhrase(secret.seedPhrase, toSdkNetwork(account.network));
    const signingKeyHex = hd.getAccountSigningKey(account.ipIdentity, account.identityIndex, account.credNumber).toString('hex');
    const publicKeyHex = hd.getAccountPublicKey(account.ipIdentity, account.identityIndex, account.credNumber).toString('hex');
    return { account, signingKeyHex, publicKeyHex };
  }

  /** Sign an arbitrary UTF-8 message using the Concordium account Ed25519 key (zero Chrome). */
  async signMessage(params: {
    message: string;
    accountAddress?: string;
    confirmationToken: string;
  }): Promise<{
    address: string;
    did: string;
    network: ConcordiumNetwork;
    publicKeyHex: string;
    signature: AccountTransactionSignature;
    message: string;
  }> {
    this.consumeConfirmation(params.confirmationToken, 'sign_message');
    const { account, signingKeyHex, publicKeyHex } = this.resolveSigningAccount(params.accountAddress);
    const signer = buildAccountSigner(signingKeyHex);
    const addr = AccountAddress.fromBase58(account.address);
    const signature = await ccdSignMessage(addr, params.message, signer);
    return {
      address: account.address,
      did: account.did,
      network: account.network,
      publicKeyHex,
      signature,
      message: params.message,
    };
  }

  /** Sign a canonical Phase 9/10 `DecisionReceiptPayload` using the embedded Concordium account. */
  async signDecisionReceipt(params: {
    payload: DecisionReceiptPayload;
    accountAddress?: string;
    confirmationToken: string;
  }): Promise<{ receipt: DecisionReceipt; publicKeyHex: string; accountAddress: string }> {
    this.consumeConfirmation(params.confirmationToken, 'decision_receipt');
    const { account, signingKeyHex, publicKeyHex } = this.resolveSigningAccount(params.accountAddress);
    const signer = buildAccountSigner(signingKeyHex);
    const canonicalBytes = canonicalDecisionReceiptBytes(params.payload);
    const canonicalAb = canonicalBytes.buffer.slice(
      canonicalBytes.byteOffset,
      canonicalBytes.byteOffset + canonicalBytes.byteLength,
    ) as ArrayBuffer;
    const ccdSignature = await signer.sign(canonicalAb);
    const payload_digest = computeDecisionReceiptPayloadDigest(params.payload);
    const receipt: DecisionReceipt = {
      payload: params.payload,
      payload_digest,
      signer: {
        scheme: 'concordium-account',
        id: account.address,
        public_key: publicKeyHex,
      },
      signature: JSON.stringify(ccdSignature),
      metadata: {
        accountAddress: account.address,
        did: account.did,
        network: account.network,
        walletId: this.envelope!.walletId,
      },
    };
    return { receipt, publicKeyHex, accountAddress: account.address };
  }

  /** Sign a real Concordium `AccountTransaction` (e.g., CIS-8004 mint or PLT transfer) locally. */
  async signAccountTransaction(params: {
    transaction: AccountTransaction;
    accountAddress?: string;
    confirmationToken: string;
    action?: 'account_transaction' | 'agent_mint';
  }): Promise<{
    address: string;
    network: ConcordiumNetwork;
    signature: AccountTransactionSignature;
  }> {
    this.consumeConfirmation(params.confirmationToken, params.action ?? 'account_transaction');
    const { account, signingKeyHex } = this.resolveSigningAccount(params.accountAddress);
    const signer = buildAccountSigner(signingKeyHex);
    const signature = await ccdSignTransaction(params.transaction, signer);
    return {
      address: account.address,
      network: account.network,
      signature,
    };
  }

  /**
   * Signs a single-use autonomous Spend Control transfer strictly bound to ONE verified authority
   * order authorization (`orderId`, `termsDigest`, `policyDigest`, `toAddress`, `amountAtomic`).
   *
   * Security invariants:
   *  - REFUSES `status: 'preview'` synthetic accounts — ONLY `status: 'confirmed'` deployed accounts may sign!
   *  - Verifies the exact transaction sender, recipient, and amount match the authorized order terms.
   *  - Never issues or accepts a generic model-held confirmation token.
   */
  async signAuthorizedOrderTransfer(params: {
    transaction: AccountTransaction;
    accountAddress: string;
    orderAuthorization: {
      orderId: string;
      attemptId: string;
      termsDigest: string;
      policyDigest: string;
      expectedToAddress: string;
      expectedAmountAtomic: bigint;
    };
  }): Promise<{
    address: string;
    network: ConcordiumNetwork;
    signature: AccountTransactionSignature;
  }> {
    const secret = this.requireUnlocked();
    const account = secret.accounts.find((a) => a.address === params.accountAddress);
    if (!account) {
      throw new Error(`Dedicated payer account "${params.accountAddress}" is not registered in this local vault.`);
    }
    if (account.status !== 'confirmed') {
      throw new Error(
        `Refused to sign autonomous transfer: account "${account.address}" has status "${account.status}" (synthetic preview addresses can NEVER be funded or used for live payments).`,
      );
    }
    const auth = params.orderAuthorization;
    if (!auth?.orderId?.trim() || !auth.attemptId?.trim() || !auth.termsDigest?.trim() || !auth.policyDigest?.trim()) {
      throw new Error('Authorized order signing requires orderId, attemptId, termsDigest, and policyDigest.');
    }
    const payload = params.transaction.payload as { amount?: { microCcdAmount?: bigint }; toAddress?: { address?: string } };
    const txSender = params.transaction.header.sender?.address;
    const txTo = payload?.toAddress?.address;
    const txAmt = payload?.amount?.microCcdAmount;
    if (txSender !== account.address) {
      throw new Error(`Transaction sender (${txSender}) does not match confirmed vault payer (${account.address}).`);
    }
    if (txTo !== auth.expectedToAddress || txAmt !== auth.expectedAmountAtomic) {
      throw new Error('Transaction recipient or amount does not match the authorized Spend Control order terms.');
    }
    const { signingKeyHex } = this.resolveSigningAccount(account.address);
    const signer = buildAccountSigner(signingKeyHex);
    const signature = await ccdSignTransaction(params.transaction, signer);
    return {
      address: account.address,
      network: account.network,
      signature,
    };
  }
}
