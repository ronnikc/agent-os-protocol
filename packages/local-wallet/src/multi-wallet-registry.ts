// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Multi-Wallet Account Linking Registry & Human-Readable Cap Converter
 * (`@agent-os-protocol/local-wallet`, Phase 33 / AO-33G).
 *
 * Allows a single Concordium Human ID holder (`did:ccd:<net>:<owner>`) to connect
 * multiple wallets (Concordium + Ethereum/Base/Arbitrum/Optimism + Solana) to their
 * sovereign account with 1 click — zero private keys stored — and attach all selected
 * rails to an agent with plain-English spending caps.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type WalletChainFamily = 'concordium' | 'evm' | 'solana';

export type WalletConnectorKind =
  | 'concordium-vault'
  | 'browser-injected'
  | 'walletconnect-qr'
  | 'cwp-cli'
  | 'watch-only';

export interface LinkedExternalWallet {
  id: string;
  ownerDid: string;
  family: WalletChainFamily;
  /** CAIP-2 chain ID, e.g. `ccd:mainnet`, `eip155:8453`, `eip155:1`, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`. */
  chain: string;
  address: string;
  label: string;
  connector: WalletConnectorKind;
  assetSymbol: string;
  decimals: number;
  ownershipProof?: {
    message: string;
    signature: string;
    verifiedAt: string;
  };
  linkedAt: string;
}

export interface AgentWalletLockPreset {
  id: 'safe-read-only' | 'standard-commerce' | 'power-commerce';
  label: string;
  description: string;
  mandatePreset: 'read-only' | 'workspace-builder' | 'commerce-capped';
  maxPerPaymentHuman: string;
  maxPerDayHuman: string;
  autoApproveMaxHuman: string;
  ttlHours: number;
}

export const AGENT_WALLET_LOCK_PRESETS: AgentWalletLockPreset[] = [
  {
    id: 'safe-read-only',
    label: 'Safe ($0 Read-Only)',
    description: 'Agent receives a verified Concordium Agent ID with $0 spending authority.',
    mandatePreset: 'read-only',
    maxPerPaymentHuman: '0',
    maxPerDayHuman: '0',
    autoApproveMaxHuman: '0',
    ttlHours: 24,
  },
  {
    id: 'standard-commerce',
    label: 'Standard ($5/tx · $25/day)',
    description: 'Autonomous up to $2/tx; human approval required between $2 and $5; hard stop at $25/day.',
    mandatePreset: 'commerce-capped',
    maxPerPaymentHuman: '5',
    maxPerDayHuman: '25',
    autoApproveMaxHuman: '2',
    ttlHours: 24,
  },
  {
    id: 'power-commerce',
    label: 'Power ($25/tx · $100/day)',
    description: 'Autonomous up to $10/tx; human approval required between $10 and $25; hard stop at $100/day.',
    mandatePreset: 'commerce-capped',
    maxPerPaymentHuman: '25',
    maxPerDayHuman: '100',
    autoApproveMaxHuman: '10',
    ttlHours: 72,
  },
];

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const HUMAN_DECIMAL_RE = /^\d+(?:\.\d+)?$/;

function decodeBase58Length(encoded: string): number {
  const str = encoded.trim();
  if (!str) return 0;
  let value = 0n;
  for (const ch of str) {
    const idx = BASE58_ALPHABET.indexOf(ch);
    if (idx < 0) return -1;
    value = value * 58n + BigInt(idx);
  }
  const hexRaw = value === 0n ? '' : value.toString(16);
  const byteLen = hexRaw ? Math.ceil(hexRaw.length / 2) : 0;
  let leadingZeros = 0;
  while (leadingZeros < str.length && str[leadingZeros] === '1') leadingZeros += 1;
  return leadingZeros + byteLen;
}

export function inferChainFamily(chain: string): WalletChainFamily {
  const c = chain.trim().toLowerCase();
  if (c.startsWith('eip155:')) return 'evm';
  if (c.startsWith('solana:')) return 'solana';
  return 'concordium';
}

export function defaultAssetForChain(chain: string): { assetSymbol: string; decimals: number } {
  const c = chain.trim().toLowerCase();
  if (c.startsWith('eip155:')) return { assetSymbol: 'USDC', decimals: 6 };
  if (c.startsWith('solana:')) return { assetSymbol: 'USDC', decimals: 6 };
  return { assetSymbol: 'CCD', decimals: 6 };
}

export function validateWalletAddressForChain(
  chain: string,
  address: string,
): { ok: true; family: WalletChainFamily; normalizedAddress: string } | { ok: false; reason: string } {
  const addr = String(address ?? '').trim();
  const family = inferChainFamily(chain);
  if (!addr) return { ok: false, reason: 'Wallet address is required.' };

  if (family === 'evm') {
    if (!EVM_ADDR_RE.test(addr)) {
      return { ok: false, reason: `Invalid Ethereum/EVM address "${addr}" (expected 0x + 40 hex chars).` };
    }
    return { ok: true, family, normalizedAddress: addr };
  }

  if (family === 'solana') {
    const len = decodeBase58Length(addr);
    if (len !== 32) {
      return { ok: false, reason: `Invalid Solana Base58 pubkey "${addr}" (decoded ${len} bytes, expected 32).` };
    }
    return { ok: true, family, normalizedAddress: addr };
  }

  // Concordium Base58Check account address (50 chars, valid Base58 alphabet)
  const ccdLen = decodeBase58Length(addr);
  if (addr.length < 32 || ccdLen < 32) {
    return { ok: false, reason: `Invalid Concordium Base58 account address "${addr}".` };
  }
  return { ok: true, family, normalizedAddress: addr };
}

/**
 * Pure BigInt human-decimal -> raw base units converter (zero floating-point drift).
 * Examples (decimals=6): `"5"` -> `5000000n`, `"0.025"` -> `25000n`, `"0"` -> `0n`.
 */
export function parseHumanAmountToRaw(amount: string | number, decimals = 6): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`Invalid token decimals ${decimals}.`);
  }
  const str = typeof amount === 'number' ? (Number.isFinite(amount) ? String(amount) : '') : String(amount).trim();
  if (!HUMAN_DECIMAL_RE.test(str)) {
    throw new Error(`Invalid human amount "${amount}"; expected a non-negative decimal number.`);
  }
  const [wholePart, fracPart = ''] = str.split('.');
  if (fracPart.length > decimals) {
    throw new Error(`Amount "${str}" has more than ${decimals} decimal places.`);
  }
  const paddedFrac = fracPart.padEnd(decimals, '0');
  return BigInt(wholePart!) * 10n ** BigInt(decimals) + (paddedFrac ? BigInt(paddedFrac) : 0n);
}

/**
 * Deterministic human-readable message signed by MetaMask / Phantom / WalletConnect
 * to cryptographically bind an external ETH or Solana wallet to a Concordium Human DID.
 */
export function buildMultiWalletBindingMessage(input: {
  ownerDid: string;
  chain: string;
  address: string;
  issuedAt?: string;
}): string {
  const ts = input.issuedAt ?? new Date().toISOString();
  return [
    'Agent OS Protocol — Multi-Wallet Ownership Binding',
    `Concordium Owner DID: ${input.ownerDid.trim()}`,
    `Linked Chain: ${input.chain.trim()}`,
    `Linked Address: ${input.address.trim()}`,
    `Issued At: ${ts}`,
  ].join('\n');
}

export class LinkedWalletRegistry {
  private readonly wallets = new Map<string, LinkedExternalWallet>();
  private readonly filePath?: string;

  constructor(options: { filePath?: string } = {}) {
    this.filePath = options.filePath;
    if (this.filePath && existsSync(this.filePath)) {
      this.load();
    }
  }

  private load(): void {
    if (!this.filePath) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as { wallets?: LinkedExternalWallet[] };
      for (const w of parsed.wallets ?? []) {
        if (w?.id && w.address && w.chain) {
          this.wallets.set(w.id, w);
        }
      }
    } catch {
      // ignore corrupted file
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({ schema: 'agent-os-linked-wallets/v1', wallets: Array.from(this.wallets.values()) }, null, 2),
      { mode: 0o600 },
    );
    renameSync(tmp, this.filePath);
  }

  addWallet(input: {
    ownerDid: string;
    chain: string;
    address: string;
    label?: string;
    connector?: WalletConnectorKind;
    assetSymbol?: string;
    decimals?: number;
    ownershipProof?: { message: string; signature: string };
  }): LinkedExternalWallet {
    const ownerDid = input.ownerDid.trim();
    const chain = input.chain.trim();
    if (!ownerDid) throw new Error('ownerDid is required to bind a wallet.');
    if (!chain || !chain.includes(':')) throw new Error(`Valid CAIP-2 chain ID is required (got "${chain}").`);

    const check = validateWalletAddressForChain(chain, input.address);
    if (!check.ok) throw new Error(check.reason);

    const existing = Array.from(this.wallets.values()).find(
      (w) =>
        w.ownerDid === ownerDid &&
        w.chain.toLowerCase() === chain.toLowerCase() &&
        w.address.toLowerCase() === check.normalizedAddress.toLowerCase(),
    );

    const defaults = defaultAssetForChain(chain);
    const now = new Date().toISOString();
    const record: LinkedExternalWallet = {
      id: existing?.id ?? `lw_${randomBytes(6).toString('hex')}`,
      ownerDid,
      family: check.family,
      chain,
      address: check.normalizedAddress,
      label:
        input.label?.trim().slice(0, 60) ||
        (check.family === 'evm'
          ? `Ethereum / EVM (${chain})`
          : check.family === 'solana'
            ? 'Solana Wallet'
            : 'Concordium Account'),
      connector: input.connector ?? 'browser-injected',
      assetSymbol: input.assetSymbol?.trim() || defaults.assetSymbol,
      decimals: input.decimals ?? defaults.decimals,
      ...(input.ownershipProof?.signature
        ? {
            ownershipProof: {
              message: input.ownershipProof.message,
              signature: input.ownershipProof.signature,
              verifiedAt: now,
            },
          }
        : existing?.ownershipProof
          ? { ownershipProof: existing.ownershipProof }
          : {}),
      linkedAt: existing?.linkedAt ?? now,
    };

    this.wallets.set(record.id, record);
    this.persist();
    return structuredClone(record);
  }

  removeWallet(id: string): boolean {
    const deleted = this.wallets.delete(id);
    if (deleted) this.persist();
    return deleted;
  }

  listWallets(ownerDid?: string): LinkedExternalWallet[] {
    const out: LinkedExternalWallet[] = [];
    for (const w of this.wallets.values()) {
      if (ownerDid && w.ownerDid !== ownerDid) continue;
      out.push(structuredClone(w));
    }
    return out.sort((a, b) => a.linkedAt.localeCompare(b.linkedAt));
  }
}
