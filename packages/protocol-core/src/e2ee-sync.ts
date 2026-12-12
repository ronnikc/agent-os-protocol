// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Knowledge E2EE Multi-Device Sync Engine (`@agent-os-protocol/protocol-core` — Phase 19 / AO-19C).
 *
 * Syncs ONLY the 4 strictly allowlisted user-owned metadata namespaces across devices:
 *   - `living-memory`
 *   - `custom-skills`
 *   - `agent-presets`
 *   - `finops-policies`
 *
 * Security & Privacy Invariants (Fail-Closed):
 *   1. Hard-blocks raw workspace source trees, `.env` files, `*.vault.json`,
 *      `*.ccd-wallet`, `*.agent-os-recovery.json`, private keys, API tokens,
 *      and raw national ID / eID PII before encryption (`SYNC_SCOPE_FORBIDDEN`).
 *   2. Derives per-namespace 256-bit keys client-side via HKDF-SHA256 from
 *      Passkey PRF output or user recovery secret + salt.
 *   3. Encrypts client-side with AES-256-GCM using a fresh 96-bit random IV
 *      and authenticated AAD binding `{ ownerDid, namespace, version }`.
 *   4. The sync relay/lobby server ONLY ever sees and stores opaque ciphertext.
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import {
  HYBRID_KEM_PROTOCOL,
  KEM_DOWNGRADE_REJECTED_CODE,
  openWithHybridKem,
  sealWithHybridKem,
  type HybridKemEncryptedEnvelope,
  type HybridKemKeyPair,
  type HybridKemMlKemProvider,
  type HybridKemPublicBundle,
} from './pq-kem.js';

export const SYNC_SCOPE_FORBIDDEN_CODE = 'SYNC_SCOPE_FORBIDDEN' as const;
export const OCC_VERSION_CONFLICT_CODE = 'OCC_VERSION_CONFLICT' as const;

export const ALLOWED_SYNC_NAMESPACES = [
  'living-memory',
  'custom-skills',
  'agent-presets',
  'finops-policies',
] as const;

export type SyncNamespace = (typeof ALLOWED_SYNC_NAMESPACES)[number];

const ALLOWED_NAMESPACE_SET: ReadonlySet<string> = new Set(ALLOWED_SYNC_NAMESPACES);

export function isAllowedSyncNamespace(value: string): value is SyncNamespace {
  return ALLOWED_NAMESPACE_SET.has(value);
}

export class SyncScopeForbiddenError extends Error {
  readonly code = SYNC_SCOPE_FORBIDDEN_CODE;
  readonly reason: string;

  constructor(reason: string, message?: string) {
    super(message ?? `Sync scope forbidden (${reason}).`);
    this.name = 'SyncScopeForbiddenError';
    this.reason = reason;
  }
}

export interface SyncScopeCheckResult {
  allowed: boolean;
  code?: typeof SYNC_SCOPE_FORBIDDEN_CODE;
  reason?: string;
}

const FORBIDDEN_KEY_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /^(workspace_?files|source_?tree|source_?code|repo_?files|raw_?workspace)$/i, reason: 'workspace_source_tree_forbidden' },
  { pattern: /^(private_?key|private_?key_?pem|seed_?phrase|mnemonic|wallet_?export|ccd_?wallet|vault_?key|recovery_?key|master_?secret)$/i, reason: 'wallet_or_vault_secret_forbidden' },
  { pattern: /^(national_?id|ssn|social_?security_?number|passport_?number|cpr_?number|personal_?id_?number|tax_?id|raw_?pid|id_?document_?number)$/i, reason: 'raw_national_id_pii_forbidden' },
  { pattern: /^(api_?key|secret_?key|access_?token|refresh_?token|client_?secret|password)$/i, reason: 'raw_api_secret_forbidden' },
];

const FORBIDDEN_FILENAME_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:^|[\\/])\.env(?:\.[^\\/\s"']+)?$/i, reason: 'dotenv_file_forbidden' },
  { pattern: /\.vault\.json$/i, reason: 'vault_file_forbidden' },
  { pattern: /\.ccd-wallet$/i, reason: 'ccd_wallet_file_forbidden' },
  { pattern: /\.agent-os-recovery\.json$/i, reason: 'recovery_file_forbidden' },
  { pattern: /(?:^|[\\/])\.vault-device-key$/i, reason: 'vault_device_key_forbidden' },
  { pattern: /(?:^|[\\/])(id_rsa|id_ed25519|id_ecdsa)(?:\.pub)?$/i, reason: 'ssh_key_file_forbidden' },
  { pattern: /\.(pem|key|p12|pfx|keystore)$/i, reason: 'private_key_file_forbidden' },
  { pattern: /(?:^|[\\/])\.git(?:[\\/]|$)/i, reason: 'git_directory_forbidden' },
  { pattern: /(?:^|[\\/])(src|packages|apps)[\\/].+\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|cs|cpp|c|h)$/i, reason: 'workspace_source_file_forbidden' },
];

const FORBIDDEN_VALUE_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE KEY-----/, reason: 'pem_private_key_forbidden' },
  { pattern: /\bsk-[A-Za-z0-9_-]{18,}\b/, reason: 'openai_or_api_key_forbidden' },
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/, reason: 'anthropic_api_key_forbidden' },
  { pattern: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b/, reason: 'github_token_forbidden' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, reason: 'github_pat_forbidden' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/, reason: 'aws_access_key_forbidden' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/, reason: 'slack_token_forbidden' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/, reason: 'google_api_key_forbidden' },
  { pattern: /\b(?:OPENAI|ANTHROPIC|GEMINI|CONCORDIUM|STRIPE|AWS|GITHUB)_[A-Z0-9_]*(?:KEY|SECRET|TOKEN)\s*=\s*\S+/i, reason: 'dotenv_secret_assignment_forbidden' },
];

function inspectSyncValue(value: unknown, depth = 0): SyncScopeCheckResult {
  if (depth > 20) {
    return { allowed: false, code: SYNC_SCOPE_FORBIDDEN_CODE, reason: 'payload_nesting_limit_exceeded' };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    for (const rule of FORBIDDEN_FILENAME_PATTERNS) {
      if (rule.pattern.test(trimmed)) {
        return { allowed: false, code: SYNC_SCOPE_FORBIDDEN_CODE, reason: rule.reason };
      }
    }
    for (const rule of FORBIDDEN_VALUE_PATTERNS) {
      if (rule.pattern.test(value)) {
        return { allowed: false, code: SYNC_SCOPE_FORBIDDEN_CODE, reason: rule.reason };
      }
    }
    return { allowed: true };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const check = inspectSyncValue(item, depth + 1);
      if (!check.allowed) return check;
    }
    return { allowed: true };
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      for (const rule of FORBIDDEN_KEY_PATTERNS) {
        if (rule.pattern.test(k)) {
          return { allowed: false, code: SYNC_SCOPE_FORBIDDEN_CODE, reason: rule.reason };
        }
      }
      for (const rule of FORBIDDEN_FILENAME_PATTERNS) {
        if (rule.pattern.test(k)) {
          return { allowed: false, code: SYNC_SCOPE_FORBIDDEN_CODE, reason: rule.reason };
        }
      }
      const check = inspectSyncValue(v, depth + 1);
      if (!check.allowed) return check;
    }
  }
  return { allowed: true };
}

/**
 * Evaluates whether a namespace and payload strictly satisfy the Zero-Knowledge
 * E2EE sync scope boundary. Returns fail-closed `SYNC_SCOPE_FORBIDDEN` on any violation.
 */
export function checkSyncScope(namespace: string, payload: unknown): SyncScopeCheckResult {
  if (!isAllowedSyncNamespace(namespace)) {
    return {
      allowed: false,
      code: SYNC_SCOPE_FORBIDDEN_CODE,
      reason: `namespace_not_allowlisted:${namespace}`,
    };
  }
  if (payload === undefined || payload === null) {
    return { allowed: false, code: SYNC_SCOPE_FORBIDDEN_CODE, reason: 'empty_payload_forbidden' };
  }
  return inspectSyncValue(payload, 0);
}

export function assertSyncScopeAllowed(namespace: string, payload: unknown): asserts namespace is SyncNamespace {
  const result = checkSyncScope(namespace, payload);
  if (!result.allowed) {
    throw new SyncScopeForbiddenError(
      result.reason || 'scope_violation',
      `Sync payload rejected fail-closed (${SYNC_SCOPE_FORBIDDEN_CODE}: ${result.reason}).`,
    );
  }
}

export interface DeriveSyncKeyInput {
  /** Passkey PRF output bytes/string or user recovery secret (never sent to server). */
  rootSecret: Buffer | Uint8Array | string;
  /** Per-owner or per-recovery salt (minimum 8 bytes). */
  salt: Buffer | Uint8Array | string;
  ownerDid: string;
  namespace: SyncNamespace;
}

/**
 * Derives a 256-bit AES-GCM key client-side via HKDF-SHA256 bound to `ownerDid` & `namespace`.
 */
export function deriveSyncEncryptionKey(input: DeriveSyncKeyInput): Buffer {
  if (!isAllowedSyncNamespace(input.namespace)) {
    throw new SyncScopeForbiddenError(`namespace_not_allowlisted:${input.namespace}`);
  }
  const ikm = typeof input.rootSecret === 'string' ? Buffer.from(input.rootSecret, 'utf8') : Buffer.from(input.rootSecret);
  const salt = typeof input.salt === 'string' ? Buffer.from(input.salt, 'utf8') : Buffer.from(input.salt);
  if (ikm.length < 16) {
    throw new Error('rootSecret must be at least 16 bytes for HKDF-SHA256 key derivation.');
  }
  if (salt.length < 8) {
    throw new Error('salt must be at least 8 bytes for HKDF-SHA256 key derivation.');
  }
  const info = Buffer.from(`agent-os:e2ee-sync:v1:${input.ownerDid.trim()}:${input.namespace}`, 'utf8');
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, 32));
}

export interface SyncEnvelopeAad {
  ownerDid: string;
  namespace: SyncNamespace;
  version: number;
}

export function buildSyncAadBuffer(aad: SyncEnvelopeAad): Buffer {
  return Buffer.from(
    JSON.stringify({
      ownerDid: aad.ownerDid,
      namespace: aad.namespace,
      version: aad.version,
    }),
    'utf8',
  );
}

/**
 * Opaque ciphertext-only wire envelope stored by the relay/lobby server.
 * Contains ZERO plaintext payload fields.
 */
export interface E2eeSyncCiphertextBlob {
  ownerDid: string;
  namespace: SyncNamespace;
  version: number;
  algorithm: 'AES-256-GCM';
  kdf: 'HKDF-SHA256';
  nonceB64: string;
  ciphertextB64: string;
  authTagB64: string;
  updatedAt: string;
  deviceId?: string;
}

export interface EncryptSyncEnvelopeInput<T = unknown> {
  ownerDid: string;
  namespace: string;
  version: number;
  payload: T;
  key: Buffer | Uint8Array;
  deviceId?: string;
  updatedAt?: string;
}

/**
 * Enforces the strict scope/secret guard, then encrypts `payload` client-side
 * with AES-256-GCM + fresh 96-bit nonce + AAD `{ ownerDid, namespace, version }`.
 */
export function encryptSyncEnvelope<T = unknown>(
  input: EncryptSyncEnvelopeInput<T>,
): E2eeSyncCiphertextBlob {
  assertSyncScopeAllowed(input.namespace, input.payload);

  if (!input.ownerDid || !input.ownerDid.trim()) {
    throw new Error('ownerDid is required for E2EE sync encryption.');
  }
  if (!Number.isInteger(input.version) || input.version < 1) {
    throw new Error('version must be a positive integer >= 1.');
  }
  const keyBuf = Buffer.from(input.key);
  if (keyBuf.length !== 32) {
    throw new Error('AES-256-GCM requires a 32-byte encryption key.');
  }

  const nonce = randomBytes(12); // 96-bit unique GCM nonce
  const aad = buildSyncAadBuffer({
    ownerDid: input.ownerDid.trim(),
    namespace: input.namespace,
    version: input.version,
  });

  const plaintext = Buffer.from(JSON.stringify(input.payload), 'utf8');
  const cipher = createCipheriv('aes-256-gcm', keyBuf, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ownerDid: input.ownerDid.trim(),
    namespace: input.namespace,
    version: input.version,
    algorithm: 'AES-256-GCM',
    kdf: 'HKDF-SHA256',
    nonceB64: nonce.toString('base64'),
    ciphertextB64: ciphertext.toString('base64'),
    authTagB64: authTag.toString('base64'),
    updatedAt: input.updatedAt ?? new Date().toISOString(),
    ...(input.deviceId ? { deviceId: input.deviceId } : {}),
  };
}

export interface DecryptSyncEnvelopeInput {
  blob: E2eeSyncCiphertextBlob;
  key: Buffer | Uint8Array;
  expectedOwnerDid?: string;
  expectedNamespace?: SyncNamespace;
  expectedVersion?: number;
}

/**
 * Decrypts and authenticates an `E2eeSyncCiphertextBlob` client-side.
 * Fails closed on any ciphertext, authTag, nonce, or AAD `{ ownerDid, namespace, version }` tampering.
 */
export function decryptSyncEnvelope<T = unknown>(input: DecryptSyncEnvelopeInput): T {
  const { blob } = input;
  if (!isAllowedSyncNamespace(blob.namespace)) {
    throw new SyncScopeForbiddenError(`namespace_not_allowlisted:${blob.namespace}`);
  }
  if (blob.algorithm !== 'AES-256-GCM') {
    throw new Error(`Unsupported E2EE sync algorithm: ${blob.algorithm}`);
  }
  if (input.expectedOwnerDid && blob.ownerDid !== input.expectedOwnerDid) {
    throw new Error('AAD ownerDid mismatch during E2EE sync decryption.');
  }
  if (input.expectedNamespace && blob.namespace !== input.expectedNamespace) {
    throw new Error('AAD namespace mismatch during E2EE sync decryption.');
  }
  if (input.expectedVersion !== undefined && blob.version !== input.expectedVersion) {
    throw new Error('AAD version mismatch during E2EE sync decryption.');
  }

  const keyBuf = Buffer.from(input.key);
  if (keyBuf.length !== 32) {
    throw new Error('AES-256-GCM requires a 32-byte decryption key.');
  }

  const nonce = Buffer.from(blob.nonceB64, 'base64');
  const ciphertext = Buffer.from(blob.ciphertextB64, 'base64');
  const authTag = Buffer.from(blob.authTagB64, 'base64');
  if (nonce.length !== 12 || authTag.length !== 16) {
    throw new Error('Invalid AES-256-GCM nonce or authentication tag length.');
  }

  const aad = buildSyncAadBuffer({
    ownerDid: input.expectedOwnerDid ?? blob.ownerDid,
    namespace: input.expectedNamespace ?? blob.namespace,
    version: input.expectedVersion ?? blob.version,
  });

  const decipher = createDecipheriv('aes-256-gcm', keyBuf, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);

  const plaintextBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintextBuf.toString('utf8')) as T;
}

export interface E2eeSyncClientOptions {
  baseUrl: string;
  ownerDid: string;
  rootSecret: Buffer | Uint8Array | string;
  salt: Buffer | Uint8Array | string;
  deviceId?: string;
  fetchImpl?: typeof fetch;
}

export class E2eeSyncClient {
  private readonly baseUrl: string;
  private readonly ownerDid: string;
  private readonly rootSecret: Buffer | Uint8Array | string;
  private readonly salt: Buffer | Uint8Array | string;
  private readonly deviceId?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: E2eeSyncClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.ownerDid = options.ownerDid.trim();
    this.rootSecret = options.rootSecret;
    this.salt = options.salt;
    this.deviceId = options.deviceId;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private deriveKey(namespace: SyncNamespace): Buffer {
    return deriveSyncEncryptionKey({
      rootSecret: this.rootSecret,
      salt: this.salt,
      ownerDid: this.ownerDid,
      namespace,
    });
  }

  async pushNamespace<T>(
    namespace: string,
    payload: T,
    expectedVersion: number,
  ): Promise<{ ok: true; blob: E2eeSyncCiphertextBlob } | { ok: false; status: number; code: string; currentVersion?: number; error: string }> {
    assertSyncScopeAllowed(namespace, payload);
    const nextVersion = expectedVersion + 1;
    const key = this.deriveKey(namespace);
    const blob = encryptSyncEnvelope({
      ownerDid: this.ownerDid,
      namespace,
      version: nextVersion,
      payload,
      key,
      deviceId: this.deviceId,
    });

    const resp = await this.fetchImpl(`${this.baseUrl}/api/v1/sync/${encodeURIComponent(namespace)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Agent-OS-Owner-Did': this.ownerDid,
      },
      body: JSON.stringify({
        expectedVersion,
        blob,
      }),
    });

    const body = (await resp.json()) as Record<string, any>;
    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status,
        code: String(body.code || 'SYNC_PUSH_FAILED'),
        currentVersion: typeof body.currentVersion === 'number' ? body.currentVersion : undefined,
        error: String(body.error || 'Sync push failed.'),
      };
    }

    return { ok: true, blob: body.blob as E2eeSyncCiphertextBlob };
  }

  async pullNamespace<T>(
    namespace: SyncNamespace,
  ): Promise<{ ok: true; version: number; payload: T; blob: E2eeSyncCiphertextBlob } | { ok: false; status: number; code: string; error: string }> {
    if (!isAllowedSyncNamespace(namespace)) {
      throw new SyncScopeForbiddenError(`namespace_not_allowlisted:${namespace}`);
    }
    const resp = await this.fetchImpl(`${this.baseUrl}/api/v1/sync/${encodeURIComponent(namespace)}`, {
      method: 'GET',
      headers: {
        'X-Agent-OS-Owner-Did': this.ownerDid,
      },
    });

    const body = (await resp.json()) as Record<string, any>;
    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status,
        code: String(body.code || 'SYNC_PULL_FAILED'),
        error: String(body.error || 'Sync pull failed.'),
      };
    }

    const blob = body.blob as E2eeSyncCiphertextBlob;
    const key = this.deriveKey(namespace);
    const payload = decryptSyncEnvelope<T>({
      blob,
      key,
      expectedOwnerDid: this.ownerDid,
      expectedNamespace: namespace,
    });

    return { ok: true, version: blob.version, payload, blob };
  }
}

/**
 * Open Protocol v1.2 Hybrid Post-Quantum E2EE Sync Envelope (`x25519-mlkem768-v1`).
 * Wraps a fresh per-sync 256-bit AES-GCM content encryption key inside an HNDL-resistant
 * `X25519 + ML-KEM-768` (`FIPS-203`) envelope while preserving strict zero-knowledge
 * namespace allowlisting and secret/PII blocking (`SYNC_SCOPE_FORBIDDEN`).
 */
export interface HybridE2eeSyncBlob {
  schema: 'agent-os-e2ee-sync-hybrid/v1.2';
  kemProtocol: typeof HYBRID_KEM_PROTOCOL;
  wrappedKeyEnvelope: HybridKemEncryptedEnvelope;
  blob: E2eeSyncCiphertextBlob;
}

/**
 * Encrypts an allowlisted E2EE sync payload to a peer device's `HybridKemPublicBundle`
 * using a random 256-bit CEK wrapped via `X25519 + ML-KEM-768` (`FIPS-203`).
 */
export function encryptSyncEnvelopeHybrid<T = unknown>(input: {
  ownerDid: string;
  namespace: string;
  version: number;
  payload: T;
  recipient: HybridKemPublicBundle;
  mlKem: HybridKemMlKemProvider;
  deviceId?: string;
  updatedAt?: string;
}): HybridE2eeSyncBlob {
  assertSyncScopeAllowed(input.namespace, input.payload);
  const contentKey = randomBytes(32);
  const blob = encryptSyncEnvelope({
    ownerDid: input.ownerDid,
    namespace: input.namespace,
    version: input.version,
    payload: input.payload,
    key: contentKey,
    deviceId: input.deviceId,
    updatedAt: input.updatedAt,
  });
  const context = `e2ee-sync:${input.ownerDid.trim()}:${input.namespace}:v${input.version}`;
  const wrappedKeyEnvelope = sealWithHybridKem({
    plaintext: contentKey,
    recipient: input.recipient,
    mlKem: input.mlKem,
    context,
  });
  return {
    schema: 'agent-os-e2ee-sync-hybrid/v1.2',
    kemProtocol: HYBRID_KEM_PROTOCOL,
    wrappedKeyEnvelope,
    blob,
  };
}

/**
 * Unwraps the `X25519 + ML-KEM-768` content key and decrypts a `HybridE2eeSyncBlob` fail-closed.
 * Rejects classical-only downgraded blobs with `KEM_DOWNGRADE_REJECTED`.
 */
export function decryptSyncEnvelopeHybrid<T = unknown>(input: {
  hybridBlob: HybridE2eeSyncBlob;
  recipientKeyPair: HybridKemKeyPair;
  mlKem: HybridKemMlKemProvider;
  expectedOwnerDid?: string;
  expectedNamespace?: SyncNamespace;
  expectedVersion?: number;
}): T {
  const { hybridBlob } = input;
  if (!hybridBlob || hybridBlob.kemProtocol !== HYBRID_KEM_PROTOCOL) {
    throw new Error(
      `${KEM_DOWNGRADE_REJECTED_CODE}: Hybrid E2EE sync requires ${HYBRID_KEM_PROTOCOL}, got ${String(hybridBlob?.kemProtocol ?? '<empty>')}.`,
    );
  }
  const expectedContext = `e2ee-sync:${(input.expectedOwnerDid ?? hybridBlob.blob.ownerDid).trim()}:${input.expectedNamespace ?? hybridBlob.blob.namespace}:v${input.expectedVersion ?? hybridBlob.blob.version}`;
  const opened = openWithHybridKem({
    envelope: hybridBlob.wrappedKeyEnvelope,
    recipientKeyPair: input.recipientKeyPair,
    mlKem: input.mlKem,
    expectedContext,
  });
  if (!opened.ok) {
    throw new Error(`${opened.code}: ${opened.reason}`);
  }
  return decryptSyncEnvelope<T>({
    blob: hybridBlob.blob,
    key: opened.plaintext,
    expectedOwnerDid: input.expectedOwnerDid,
    expectedNamespace: input.expectedNamespace,
    expectedVersion: input.expectedVersion,
  });
}
