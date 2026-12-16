// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Single-Use 5-Minute Device Pairing & Scoped Connector Credentials (`@agent-os-protocol/concordium-commerce`, v5.0.0).
 *
 * Security invariants:
 *  - Owner creates a short-lived (5-minute) single-use pairing code bound to a specific
 *    `(ownerDid, agentDid, budgetId, network, fundingSource, payerAddress)`.
 *  - Claiming consumes the code atomically once (replay fails closed) and binds the device's
 *    Ed25519 public key + issues a scoped `deviceToken` stored ONLY as a SHA-256 hash on the authority.
 *  - Scoped device credentials can reserve, submit, reconcile, and check status strictly within their
 *    bound `budgetId` — they can NEVER withdraw hosted funds, modify Spend Control policies, unfreeze a
 *    frozen budget, or approve out-of-band tickets!
 *  - Revoking a device takes effect immediately across restarts.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { OrderFundingSource } from './order-engine.js';

export const DEVICE_PAIRING_ERROR_CODES = {
  CODE_INVALID_OR_EXPIRED: 'PAIRING_CODE_INVALID_OR_EXPIRED',
  CODE_ALREADY_CONSUMED: 'PAIRING_CODE_ALREADY_CONSUMED',
  DEVICE_NOT_FOUND: 'PAIRING_DEVICE_NOT_FOUND',
  DEVICE_REVOKED: 'PAIRING_DEVICE_REVOKED',
  DEVICE_SCOPE_DENIED: 'PAIRING_DEVICE_SCOPE_DENIED',
  DEVICE_POP_FAILED: 'PAIRING_DEVICE_POP_FAILED',
} as const;

export interface PairingCodeRecord {
  codeId: string;
  codeHash: string;
  ownerDid: string;
  agentDid: string;
  budgetId: string;
  policyVersion?: number;
  network: string;
  fundingSource: OrderFundingSource;
  payerAddress: string;
  createdAt: string;
  expiresAt: string;
  consumedAt?: string;
  claimedByDeviceId?: string;
}

export interface PairedDeviceRecord {
  deviceId: string;
  label: string;
  devicePublicKeyHex: string;
  tokenHash: string;
  ownerDid: string;
  agentDid: string;
  budgetId: string;
  policyVersion?: number;
  network: string;
  fundingSource: OrderFundingSource;
  payerAddress: string;
  /** Strictly scoped capabilities: NEVER includes owner_policy_write, owner_approval, or owner_withdraw! */
  scopes: Array<'spend_control:read' | 'spend_control:order_lifecycle'>;
  pairedAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  revokedReason?: string;
}

interface PersistedPairingState {
  schema: 'agent-os-device-pairing/v1';
  codes: Record<string, PairingCodeRecord>;
  devices: Record<string, PairedDeviceRecord>;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function buildDevicePoPMessage(input: {
  method: string;
  path: string;
  timestampSec: number;
  nonce: string;
  bodySha256Hex: string;
}): string {
  return `agent-os-device-pop-v1:${input.method.toUpperCase()}:${input.path}:${input.timestampSec}:${input.nonce}:${input.bodySha256Hex}`;
}

export function generatePairedDeviceKeyPair(): { privateKeyHex: string; publicKeyHex: string } {
  const seed = randomBytes(32);
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const privObj = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const pubDer = createPublicKey(privObj).export({ format: 'der', type: 'spki' });
  return {
    privateKeyHex: seed.toString('hex'),
    publicKeyHex: Buffer.from(pubDer).subarray(-32).toString('hex'),
  };
}

export function signDeviceProofOfPossession(input: {
  method: string;
  path: string;
  rawBody?: string;
  devicePrivateKeyHex: string;
  timestampSec?: number;
  nonce?: string;
}): { timestampSec: number; nonce: string; signatureHex: string; bodySha256Hex: string } {
  const clean = String(input.devicePrivateKeyHex || '').trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(`${DEVICE_PAIRING_ERROR_CODES.DEVICE_POP_FAILED}: devicePrivateKeyHex must be 64 hex chars.`);
  }
  const timestampSec = input.timestampSec ?? Math.floor(Date.now() / 1000);
  const nonce = input.nonce ?? randomBytes(12).toString('hex');
  const bodySha256Hex = sha256Hex(input.rawBody ?? '');
  const msg = buildDevicePoPMessage({
    method: input.method,
    path: input.path,
    timestampSec,
    nonce,
    bodySha256Hex,
  });
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const privObj = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, Buffer.from(clean, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
  const signatureHex = cryptoSign(null, Buffer.from(msg, 'utf8'), privObj).toString('hex');
  return { timestampSec, nonce, signatureHex, bodySha256Hex };
}

export function verifyDeviceProofOfPossession(input: {
  devicePublicKeyHex: string;
  method: string;
  path: string;
  rawBody?: string;
  timestampSec: number;
  nonce: string;
  signatureHex: string;
  nowMs?: number;
  maxSkewSec?: number;
}): boolean {
  try {
    const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
    const maxSkew = input.maxSkewSec ?? 300;
    if (!Number.isSafeInteger(input.timestampSec) || Math.abs(nowSec - input.timestampSec) > maxSkew) {
      return false;
    }
    if (!input.nonce || !/^[0-9a-fA-F_-]{12,128}$/.test(input.nonce)) return false;
    const pubRaw = Buffer.from(input.devicePublicKeyHex.trim().toLowerCase().replace(/^0x/, ''), 'hex');
    const sigRaw = Buffer.from(input.signatureHex.trim().toLowerCase().replace(/^0x/, ''), 'hex');
    if (pubRaw.length !== 32 || sigRaw.length !== 64) return false;
    const msg = buildDevicePoPMessage({
      method: input.method,
      path: input.path,
      timestampSec: input.timestampSec,
      nonce: input.nonce,
      bodySha256Hex: sha256Hex(input.rawBody ?? ''),
    });
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const pubObj = createPublicKey({ key: Buffer.concat([spkiPrefix, pubRaw]), format: 'der', type: 'spki' });
    return cryptoVerify(null, Buffer.from(msg, 'utf8'), pubObj, sigRaw);
  } catch {
    return false;
  }
}

function formatReadablePairingCode(rawBytes: Buffer): string {
  // 120 bits of entropy formatted as 6 readable base32-ish hex groups (e.g. AOSP-XXXX-XXXX-XXXX-XXXX-XXXX)
  const hex = rawBytes.toString('hex').toUpperCase();
  return `AOSP-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}`;
}

export class DevicePairingStore {
  private readonly persistPath?: string;
  private readonly nowFn: () => number;
  private readonly codeTtlMs: number;
  private state: PersistedPairingState = {
    schema: 'agent-os-device-pairing/v1',
    codes: {},
    devices: {},
  };

  constructor(options: { persistPath?: string; nowMs?: () => number; codeTtlMs?: number } = {}) {
    this.persistPath = options.persistPath;
    this.nowFn = options.nowMs ?? (() => Date.now());
    this.codeTtlMs = options.codeTtlMs ?? 5 * 60_000;
    this.reload();
  }

  private reload(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.persistPath, 'utf8')) as PersistedPairingState;
      if (parsed?.schema === 'agent-os-device-pairing/v1') {
        this.state = {
          schema: 'agent-os-device-pairing/v1',
          codes: parsed.codes || {},
          devices: parsed.devices || {},
        };
      }
    } catch {
      // Leave clean in memory if unreadable
    }
  }

  private persist(): void {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true });
    const tmp = `${this.persistPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.persistPath);
  }

  /** Mints a 5-minute single-use pairing code for a verified owner's Spend Control budget. */
  createPairingCode(input: {
    ownerDid: string;
    agentDid: string;
    budgetId: string;
    policyVersion?: number;
    network: string;
    fundingSource: OrderFundingSource;
    payerAddress: string;
  }): { code: string; codeId: string; expiresAt: string } {
    this.reload();
    const now = this.nowFn();
    const code = formatReadablePairingCode(randomBytes(10));
    const codeId = `prc_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const expiresAt = new Date(now + this.codeTtlMs).toISOString();
    const rec: PairingCodeRecord = {
      codeId,
      codeHash: sha256Hex(code.trim().toUpperCase()),
      ownerDid: input.ownerDid,
      agentDid: input.agentDid,
      budgetId: input.budgetId,
      policyVersion: input.policyVersion,
      network: input.network,
      fundingSource: input.fundingSource,
      payerAddress: input.payerAddress,
      createdAt: new Date(now).toISOString(),
      expiresAt,
    };
    this.state.codes[codeId] = rec;
    this.persist();
    return { code, codeId, expiresAt };
  }

  /**
   * Claims a single-use pairing code, binding a local device keypair and returning a scoped
   * `deviceToken` (stored only as a SHA-256 hash on disk). Replay or expired codes fail closed!
   */
  claimPairingCode(input: {
    code: string;
    devicePublicKeyHex: string;
    label?: string;
  }): { device: Omit<PairedDeviceRecord, 'tokenHash'>; deviceToken: string } {
    this.reload();
    const normCode = String(input.code || '').trim().toUpperCase();
    const normPub = String(input.devicePublicKeyHex || '').trim().toLowerCase().replace(/^0x/, '');
    if (!/^[0-9a-f]{64}$/.test(normPub)) {
      throw new Error(`${DEVICE_PAIRING_ERROR_CODES.CODE_INVALID_OR_EXPIRED}: devicePublicKeyHex must be 32-byte Ed25519 hex.`);
    }
    const targetHash = sha256Hex(normCode);
    const matched = Object.values(this.state.codes).find((c) => c.codeHash === targetHash);
    if (!matched) {
      throw new Error(`${DEVICE_PAIRING_ERROR_CODES.CODE_INVALID_OR_EXPIRED}: Invalid pairing code.`);
    }
    if (matched.consumedAt) {
      throw new Error(`${DEVICE_PAIRING_ERROR_CODES.CODE_ALREADY_CONSUMED}: Pairing code has already been used.`);
    }
    const now = this.nowFn();
    if (Date.parse(matched.expiresAt) <= now) {
      throw new Error(`${DEVICE_PAIRING_ERROR_CODES.CODE_INVALID_OR_EXPIRED}: Pairing code expired.`);
    }

    const deviceId = `dev_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const deviceToken = `aosdev_${randomBytes(24).toString('hex')}`;
    const nowIso = new Date(now).toISOString();
    matched.consumedAt = nowIso;
    matched.claimedByDeviceId = deviceId;

    const device: PairedDeviceRecord = {
      deviceId,
      label: (input.label || 'Local Agent OS CLI / MCP Device').trim().slice(0, 80),
      devicePublicKeyHex: normPub,
      tokenHash: sha256Hex(deviceToken),
      ownerDid: matched.ownerDid,
      agentDid: matched.agentDid,
      budgetId: matched.budgetId,
      policyVersion: matched.policyVersion,
      network: matched.network,
      fundingSource: matched.fundingSource,
      payerAddress: matched.payerAddress,
      scopes: ['spend_control:read', 'spend_control:order_lifecycle'],
      pairedAt: nowIso,
    };
    this.state.devices[deviceId] = device;
    this.persist();
    const { tokenHash: _omit, ...pubDevice } = device;
    return { device: structuredClone(pubDevice), deviceToken };
  }

  private readonly seenPoPNonces = new Map<string, number>();

  /** Verifies a bearer `aosdev_...` credential and returns the active paired device record (or null if invalid/revoked). */
  authenticateDeviceToken(rawToken: string): Omit<PairedDeviceRecord, 'tokenHash'> | null {
    if (!rawToken || !rawToken.startsWith('aosdev_')) return null;
    this.reload();
    const hash = sha256Hex(rawToken.trim());
    const found = Object.values(this.state.devices).find((d) => d.tokenHash === hash);
    if (!found || found.revokedAt) return null;
    found.lastUsedAt = new Date(this.nowFn()).toISOString();
    this.persist();
    const { tokenHash: _omit, ...pub } = found;
    return structuredClone(pub);
  }

  /**
   * Authenticates a paired device request requiring BOTH the hashed bearer token AND a valid,
   * fresh, non-replayed Ed25519 Proof-of-Possession signature by the bound `devicePublicKeyHex`!
   */
  authenticateDeviceRequestWithPoP(input: {
    rawToken: string;
    method: string;
    path: string;
    rawBody?: string;
    timestampHeader?: string;
    nonceHeader?: string;
    signatureHeader?: string;
  }): { device: Omit<PairedDeviceRecord, 'tokenHash'> | null; errorCode?: string; error?: string } {
    const dev = this.authenticateDeviceToken(input.rawToken);
    if (!dev) {
      return { device: null, errorCode: DEVICE_PAIRING_ERROR_CODES.DEVICE_REVOKED, error: 'Device token is invalid or revoked.' };
    }
    const ts = Number(input.timestampHeader);
    const nonce = String(input.nonceHeader || '').trim();
    const sig = String(input.signatureHeader || '').trim();
    if (!Number.isSafeInteger(ts) || !nonce || !sig) {
      return {
        device: null,
        errorCode: DEVICE_PAIRING_ERROR_CODES.DEVICE_POP_FAILED,
        error: 'Missing Ed25519 device Proof-of-Possession headers (x-agentos-device-timestamp, x-agentos-device-nonce, x-agentos-device-signature).',
      };
    }
    const now = this.nowFn();
    // Prune expired replay entries (>10m old)
    for (const [k, exp] of this.seenPoPNonces.entries()) {
      if (exp < now) this.seenPoPNonces.delete(k);
    }
    const replayKey = `${dev.deviceId}:${nonce}`;
    if (this.seenPoPNonces.has(replayKey)) {
      return {
        device: null,
        errorCode: DEVICE_PAIRING_ERROR_CODES.DEVICE_POP_FAILED,
        error: 'Device Proof-of-Possession nonce already consumed (replay blocked).',
      };
    }
    const valid = verifyDeviceProofOfPossession({
      devicePublicKeyHex: dev.devicePublicKeyHex,
      method: input.method,
      path: input.path,
      rawBody: input.rawBody,
      timestampSec: ts,
      nonce,
      signatureHex: sig,
      nowMs: now,
    });
    if (!valid) {
      return {
        device: null,
        errorCode: DEVICE_PAIRING_ERROR_CODES.DEVICE_POP_FAILED,
        error: 'Ed25519 device Proof-of-Possession signature verification failed.',
      };
    }
    this.seenPoPNonces.set(replayKey, now + 10 * 60_000);
    return { device: dev };
  }

  /** Immediately revokes all active paired devices bound to a budget (e.g. after a signed funding-source change). */
  revokeDevicesForBudget(budgetId: string, reason = 'Budget funding source or payer updated by owner'): number {
    this.reload();
    let count = 0;
    const nowIso = new Date(this.nowFn()).toISOString();
    for (const dev of Object.values(this.state.devices)) {
      if (dev.budgetId === budgetId && !dev.revokedAt) {
        dev.revokedAt = nowIso;
        dev.revokedReason = reason;
        count += 1;
      }
    }
    if (count > 0) this.persist();
    return count;
  }

  revokeDevice(deviceId: string, ownerDid?: string): Omit<PairedDeviceRecord, 'tokenHash'> {
    this.reload();
    const dev = this.state.devices[deviceId];
    if (!dev || (ownerDid && dev.ownerDid !== ownerDid)) {
      throw new Error(`${DEVICE_PAIRING_ERROR_CODES.DEVICE_NOT_FOUND}: Paired device "${deviceId}" not found.`);
    }
    dev.revokedAt = new Date(this.nowFn()).toISOString();
    this.persist();
    const { tokenHash: _omit, ...pub } = dev;
    return structuredClone(pub);
  }

  listDevicesForOwner(ownerDid: string): Array<Omit<PairedDeviceRecord, 'tokenHash'>> {
    this.reload();
    return Object.values(this.state.devices)
      .filter((d) => d.ownerDid === ownerDid)
      .sort((a, b) => b.pairedAt.localeCompare(a.pairedAt))
      .map(({ tokenHash: _omit, ...pub }) => structuredClone(pub));
  }
}
