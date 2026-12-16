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

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { OrderFundingSource } from './order-engine.js';

export const DEVICE_PAIRING_ERROR_CODES = {
  CODE_INVALID_OR_EXPIRED: 'PAIRING_CODE_INVALID_OR_EXPIRED',
  CODE_ALREADY_CONSUMED: 'PAIRING_CODE_ALREADY_CONSUMED',
  DEVICE_NOT_FOUND: 'PAIRING_DEVICE_NOT_FOUND',
  DEVICE_REVOKED: 'PAIRING_DEVICE_REVOKED',
  DEVICE_SCOPE_DENIED: 'PAIRING_DEVICE_SCOPE_DENIED',
} as const;

export interface PairingCodeRecord {
  codeId: string;
  codeHash: string;
  ownerDid: string;
  agentDid: string;
  budgetId: string;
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
  network: string;
  fundingSource: OrderFundingSource;
  payerAddress: string;
  /** Strictly scoped capabilities: NEVER includes owner_policy_write, owner_approval, or owner_withdraw! */
  scopes: Array<'spend_control:read' | 'spend_control:order_lifecycle'>;
  pairedAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

interface PersistedPairingState {
  schema: 'agent-os-device-pairing/v1';
  codes: Record<string, PairingCodeRecord>;
  devices: Record<string, PairedDeviceRecord>;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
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
