// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * WalletConnect v2 + CAIP-397 (CWP) Multi-Chain Pairing Bridge
 * (`@agent-os-protocol/local-wallet`, Sprint 13.2.0 / AO-13C + Phase 33 / AO-33B).
 *
 * Gracefully stays dormant (zero outbound relay calls) when
 * `AGENT_OS_WALLETCONNECT_PROJECT_ID` is unset. When configured, generates
 * `wc:<topic>@2?relay-protocol=irn&symKey=<hex>` pairing URIs scoped to
 * Concordium (`ccd:mainnet`, `ccd:testnet`) AND optionally multi-chain EVM/Solana
 * CAIP-2 chains (`eip155:*`, `solana:*`), and links external CAIP-397 providers
 * such as WalletConnect's `wallet-walletconnect` (700+ wallets) and `wallet-companion`.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import type { CwpAccountEntry, CwpDiscoveredProvider } from './cwp-protocol.js';
import type { ConcordiumNetwork } from './vault.js';

export type ConcordiumCaipChain = 'ccd:mainnet' | 'ccd:testnet';

export interface WalletConnectPairingProposal {
  pairingId: string;
  topic: string;
  uri: string;
  chainId: ConcordiumCaipChain;
  chains?: string[];
  network: ConcordiumNetwork;
  expiresAt: string;
}

export interface WalletConnectSessionState {
  sessionId: string;
  topic: string;
  accountAddress: string;
  did: string;
  network: ConcordiumNetwork;
  chainId: ConcordiumCaipChain;
  /** Additional multi-chain accounts bridged via WalletConnect Agent SDK / CAIP-397 (e.g. Base, Ethereum, Solana). */
  linkedAccounts?: CwpAccountEntry[];
  cwpProvider?: string;
  peerName: string;
  connectedAt: string;
}

export interface WalletConnectLinkedCwpProvider {
  shortName: string;
  binary: string;
  path: string;
  version: string;
  rdns?: string;
  chains: string[];
  capabilities: string[];
  accounts: CwpAccountEntry[];
  linkedAt: string;
}

export interface WalletConnectPublicStatus {
  configured: boolean;
  paired: boolean;
  projectIdHint?: string;
  reason?: string;
  pendingPairing?: WalletConnectPairingProposal;
  session?: WalletConnectSessionState;
  cwpProviders?: WalletConnectLinkedCwpProvider[];
}

export function networkToConcordiumCaipChain(network: ConcordiumNetwork): ConcordiumCaipChain {
  return network === 'testnet' ? 'ccd:testnet' : 'ccd:mainnet';
}

export class WalletConnectPairingBridge {
  private readonly projectId: string;
  private pendingPairing: WalletConnectPairingProposal | null = null;
  private session: WalletConnectSessionState | null = null;
  private readonly cwpProviders = new Map<string, WalletConnectLinkedCwpProvider>();

  constructor(opts: { projectId?: string } = {}) {
    this.projectId = String(opts.projectId ?? process.env.AGENT_OS_WALLETCONNECT_PROJECT_ID ?? process.env.WALLETCONNECT_PROJECT_ID ?? '').trim();
  }

  isConfigured(): boolean {
    return this.projectId.length >= 8 || this.cwpProviders.size > 0;
  }

  isPaired(): boolean {
    return this.session !== null || Array.from(this.cwpProviders.values()).some((p) => p.accounts.length > 0);
  }

  getStatus(): WalletConnectPublicStatus {
    const linked = Array.from(this.cwpProviders.values()).map((p) => ({
      ...p,
      chains: [...p.chains],
      capabilities: [...p.capabilities],
      accounts: p.accounts.map((a) => ({ ...a })),
    }));
    if (!this.isConfigured()) {
      return {
        configured: false,
        paired: false,
        reason: 'Optional: set AGENT_OS_WALLETCONNECT_PROJECT_ID (or link a CAIP-397 WalletConnect CLI provider) to enable Mobile QR & 700+ multi-chain wallet pairing.',
      };
    }
    return {
      configured: true,
      paired: this.isPaired(),
      ...(this.projectId.length >= 8 ? { projectIdHint: `${this.projectId.slice(0, 4)}…${this.projectId.slice(-4)}` } : {}),
      ...(this.pendingPairing ? { pendingPairing: { ...this.pendingPairing } } : {}),
      ...(this.session ? { session: { ...this.session } } : {}),
      ...(linked.length > 0 ? { cwpProviders: linked } : {}),
    };
  }

  createPairingProposal(
    network: ConcordiumNetwork = 'mainnet',
    extraChains: string[] = [],
  ): WalletConnectPairingProposal {
    if (this.projectId.length < 8) {
      throw new Error('WalletConnect v2 is not configured. Set AGENT_OS_WALLETCONNECT_PROJECT_ID first.');
    }
    const topic = randomBytes(32).toString('hex');
    const symKey = randomBytes(32).toString('hex');
    const chainId = networkToConcordiumCaipChain(network);
    const chains = [chainId, ...extraChains.map((c) => c.trim()).filter((c) => c && c !== chainId)];
    const proposal: WalletConnectPairingProposal = {
      pairingId: randomUUID(),
      topic,
      uri: `wc:${topic}@2?relay-protocol=irn&symKey=${symKey}`,
      chainId,
      chains,
      network,
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    };
    this.pendingPairing = proposal;
    return { ...proposal };
  }

  approvePairingSession(params: {
    topic?: string;
    accountAddress: string;
    network?: ConcordiumNetwork;
    peerName?: string;
    linkedAccounts?: CwpAccountEntry[];
  }): WalletConnectSessionState {
    if (!this.isConfigured()) {
      throw new Error('WalletConnect v2 is not configured.');
    }
    const addr = String(params.accountAddress || '').trim();
    if (!addr || addr.length < 30) {
      throw new Error('Valid Concordium Base58 account address is required to complete WalletConnect pairing.');
    }
    if (params.topic && this.pendingPairing && params.topic !== this.pendingPairing.topic) {
      throw new Error('WalletConnect pairing topic mismatch.');
    }
    const network: ConcordiumNetwork = params.network ?? this.pendingPairing?.network ?? 'mainnet';
    const linkedFromCwp = Array.from(this.cwpProviders.values()).flatMap((p) => p.accounts);
    const mergedLinked = [...(params.linkedAccounts ?? []), ...linkedFromCwp];
    const session: WalletConnectSessionState = {
      sessionId: randomUUID(),
      topic: this.pendingPairing?.topic || params.topic || randomBytes(16).toString('hex'),
      accountAddress: addr,
      did: `did:ccd:${network}:${addr}`,
      network,
      chainId: networkToConcordiumCaipChain(network),
      ...(mergedLinked.length > 0 ? { linkedAccounts: mergedLinked } : {}),
      peerName: String(params.peerName || 'Concordium Mobile Wallet').slice(0, 80),
      connectedAt: new Date().toISOString(),
    };
    this.session = session;
    this.pendingPairing = null;
    return { ...session };
  }

  /**
   * Links a discovered CAIP-397 CLI Wallet Protocol provider (e.g. `wallet-walletconnect` or
   * `wallet-companion`) and its active EVM/Solana/Concordium accounts into the Agent OS bridge.
   */
  linkCwpProvider(
    provider: CwpDiscoveredProvider,
    accounts: CwpAccountEntry[],
  ): WalletConnectLinkedCwpProvider {
    if (!provider.info) {
      throw new Error(`Cannot link CWP provider "${provider.shortName}" without valid info metadata.`);
    }
    const entry: WalletConnectLinkedCwpProvider = {
      shortName: provider.shortName,
      binary: provider.binary,
      path: provider.path,
      version: provider.info.version,
      ...(provider.info.rdns ? { rdns: provider.info.rdns } : {}),
      chains: [...provider.info.chains],
      capabilities: [...provider.info.capabilities],
      accounts: accounts.map((a) => ({ ...a })),
      linkedAt: new Date().toISOString(),
    };
    this.cwpProviders.set(provider.shortName, entry);
    if (this.session) {
      const merged = new Map<string, CwpAccountEntry>();
      for (const a of this.session.linkedAccounts ?? []) merged.set(`${a.chain}:${a.address}`, a);
      for (const a of accounts) merged.set(`${a.chain}:${a.address}`, a);
      this.session.linkedAccounts = Array.from(merged.values());
    }
    return { ...entry };
  }

  unlinkCwpProvider(shortName: string): boolean {
    return this.cwpProviders.delete(shortName);
  }

  listLinkedCwpProviders(): WalletConnectLinkedCwpProvider[] {
    return Array.from(this.cwpProviders.values()).map((p) => ({
      ...p,
      chains: [...p.chains],
      capabilities: [...p.capabilities],
      accounts: p.accounts.map((a) => ({ ...a })),
    }));
  }

  disconnect(): WalletConnectPublicStatus {
    this.session = null;
    this.pendingPairing = null;
    this.cwpProviders.clear();
    return this.getStatus();
  }
}
