// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Bridge Primitives — Encrypted Local Secret Vault & System Browser Wallet/Passkey Handoff.
 *
 * - `DesktopSecretVault`: stores BYOK API keys and integration tokens encrypted at rest
 *   (AES-256-GCM in `USER_DATA_DIR/vault.enc`, mode 0o600) as a portable fallback alongside
 *   native OS Keychain storage (Windows Credential Manager / macOS Keychain / Linux Secret Service).
 *   Never returns raw secrets to the UI — only masked hints (`••••abcd`).
 * - `WalletHandoffManager`: coordinates single-use, time-bounded System Browser handoffs for
 *   Concordium Browser Wallet signing, CIS-8004 minting, and WebAuthn Derived Passkey flows,
 *   returning non-secret proofs/txHashes via loopback + `agent-os://` deep links.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ALLOWED_PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{1,48}$/;

export interface MaskedSecretSummary {
  provider: string;
  configured: boolean;
  hint: string;
  updatedAt: string;
  backend: 'os-keychain' | 'encrypted-vault';
}

interface EncryptedVaultRecord {
  version: 1;
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
}

interface VaultPlaintext {
  secrets: Record<string, { value: string; updatedAt: string }>;
}

export function maskSecretHint(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 4) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

function deriveVaultKey(userDataDir: string, saltMaterial?: string): Buffer {
  const keyFile = join(resolve(userDataDir), '.vault-device-key');
  let deviceSeed: string;
  if (existsSync(keyFile)) {
    deviceSeed = readFileSync(keyFile, 'utf8').trim();
  } else {
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
    deviceSeed = randomBytes(32).toString('hex');
    writeFileSync(keyFile, deviceSeed + '\n', { encoding: 'utf8', mode: 0o600 });
  }
  const user = (() => {
    try { return userInfo().username; } catch { return 'local'; }
  })();
  return createHash('sha256')
    .update(`agent-os-desktop-vault-v1:${deviceSeed}:${hostname()}:${user}:${saltMaterial ?? ''}`)
    .digest();
}

export class DesktopSecretVault {
  readonly vaultFile: string;
  private readonly key: Buffer;

  constructor(private readonly userDataDir: string) {
    this.vaultFile = join(resolve(userDataDir), 'vault.enc.json');
    this.key = deriveVaultKey(userDataDir);
  }

  private readPlaintext(): VaultPlaintext {
    if (!existsSync(this.vaultFile)) return { secrets: {} };
    const env = JSON.parse(readFileSync(this.vaultFile, 'utf8')) as EncryptedVaultRecord;
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(env.ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(env.tagHex, 'hex'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(env.ciphertextHex, 'hex')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(plain) as Partial<VaultPlaintext>;
    return { secrets: parsed.secrets ?? {} };
  }

  private writePlaintext(data: VaultPlaintext): void {
    mkdirSync(dirname(this.vaultFile), { recursive: true, mode: 0o700 });
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(data), 'utf8'),
      cipher.final(),
    ]);
    const record: EncryptedVaultRecord = {
      version: 1,
      ivHex: iv.toString('hex'),
      tagHex: cipher.getAuthTag().toString('hex'),
      ciphertextHex: encrypted.toString('hex'),
    };
    const tmp = `${this.vaultFile}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.vaultFile);
  }

  setSecret(provider: string, rawSecret: string): MaskedSecretSummary {
    const cleanProvider = provider.trim().toLowerCase();
    if (!ALLOWED_PROVIDER_RE.test(cleanProvider)) {
      throw new Error(`Invalid secret provider identifier: ${provider}`);
    }
    const cleanValue = rawSecret.trim();
    if (!cleanValue) {
      throw new Error('Secret value cannot be empty.');
    }
    const data = this.readPlaintext();
    const updatedAt = new Date().toISOString();
    data.secrets[cleanProvider] = { value: cleanValue, updatedAt };
    this.writePlaintext(data);
    return {
      provider: cleanProvider,
      configured: true,
      hint: maskSecretHint(cleanValue),
      updatedAt,
      backend: 'encrypted-vault',
    };
  }

  /** Host-only internal retrieval (never expose raw value via HTTP responses). */
  getSecretInternal(provider: string): string | undefined {
    const cleanProvider = provider.trim().toLowerCase();
    return this.readPlaintext().secrets[cleanProvider]?.value;
  }

  listMasked(): MaskedSecretSummary[] {
    const data = this.readPlaintext();
    return Object.entries(data.secrets)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([provider, entry]) => ({
        provider,
        configured: true,
        hint: maskSecretHint(entry.value),
        updatedAt: entry.updatedAt,
        backend: 'encrypted-vault',
      }));
  }

  deleteSecret(provider: string): boolean {
    const cleanProvider = provider.trim().toLowerCase();
    const data = this.readPlaintext();
    if (!(cleanProvider in data.secrets)) return false;
    delete data.secrets[cleanProvider];
    this.writePlaintext(data);
    return true;
  }
}

// ── System Browser Wallet & WebAuthn Passkey Handoff ──

export type WalletHandoffAction = 'concordium_sign' | 'cis8004_mint' | 'derived_passkey_verify' | 'decision_sign';

export interface WalletHandoffSession {
  nonce: string;
  action: WalletHandoffAction;
  status: 'pending' | 'completed' | 'expired';
  createdAt: number;
  expiresAt: number;
  payload?: Record<string, unknown>;
  result?: {
    accountAddress?: string;
    did?: string;
    txHash?: string;
    proof?: Record<string, unknown>;
    decision_receipt?: Record<string, unknown>;
    completedAt: string;
  };
}

const FORBIDDEN_HANDOFF_KEYS = new Set([
  'privateKey',
  'private_key',
  'seed',
  'seedPhrase',
  'seed_phrase',
  'mnemonic',
  'secretKey',
  'secret_key',
]);

function containsForbiddenKeyMaterial(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (FORBIDDEN_HANDOFF_KEYS.has(k)) return true;
    if (v && typeof v === 'object' && containsForbiddenKeyMaterial(v)) return true;
  }
  return false;
}

export class WalletHandoffManager {
  private readonly sessions = new Map<string, WalletHandoffSession>();
  constructor(private readonly defaultTtlMs = 5 * 60 * 1000) {}

  start(action: WalletHandoffAction, payload?: Record<string, unknown>, ttlMs = this.defaultTtlMs): WalletHandoffSession {
    if (payload && containsForbiddenKeyMaterial(payload)) {
      throw new Error('Private keys or wallet seeds are never permitted in wallet handoff payloads.');
    }
    const nonce = randomBytes(24).toString('hex');
    const now = Date.now();
    const session: WalletHandoffSession = {
      nonce,
      action,
      status: 'pending',
      createdAt: now,
      expiresAt: now + ttlMs,
      ...(payload ? { payload } : {}),
    };
    this.sessions.set(nonce, session);
    return session;
  }

  get(nonce: string, now = Date.now()): WalletHandoffSession | undefined {
    for (const [key, session] of this.sessions) {
      const a = Buffer.from(key, 'utf8');
      const b = Buffer.from(nonce, 'utf8');
      if (a.length === b.length && timingSafeEqual(a, b)) {
        if (session.status === 'pending' && now > session.expiresAt) {
          session.status = 'expired';
        }
        return session;
      }
    }
    return undefined;
  }

  complete(
    nonce: string,
    completion: {
      accountAddress?: string;
      did?: string;
      txHash?: string;
      proof?: Record<string, unknown>;
      decision_receipt?: Record<string, unknown>;
    },
    now = Date.now(),
  ): { ok: true; session: WalletHandoffSession } | { ok: false; status: 400 | 401; error: string } {
    if (containsForbiddenKeyMaterial(completion)) {
      return { ok: false, status: 400, error: 'Rejected: private keys or wallet seeds must never be submitted.' };
    }
    const session = this.get(nonce, now);
    if (!session) {
      return { ok: false, status: 401, error: 'Unknown wallet handoff nonce.' };
    }
    if (session.status === 'expired' || now > session.expiresAt) {
      session.status = 'expired';
      return { ok: false, status: 401, error: 'Wallet handoff nonce has expired.' };
    }
    if (session.status === 'completed') {
      return { ok: false, status: 401, error: 'Wallet handoff nonce has already been consumed (replay blocked).' };
    }
    session.status = 'completed';
    session.result = {
      ...(completion.accountAddress ? { accountAddress: String(completion.accountAddress) } : {}),
      ...(completion.did ? { did: String(completion.did) } : {}),
      ...(completion.txHash ? { txHash: String(completion.txHash) } : {}),
      ...(completion.proof ? { proof: completion.proof } : {}),
      ...(completion.decision_receipt ? { decision_receipt: completion.decision_receipt } : {}),
      completedAt: new Date(now).toISOString(),
    };
    return { ok: true, session };
  }
}
