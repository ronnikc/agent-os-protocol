// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Optional WalletConnect v2 Concordium Mobile ID / Wallet Pairing Bridge
 * (`@agent-os-protocol/local-wallet`, Sprint 13.2.0 / AO-13C).
 *
 * Gracefully stays dormant (zero outbound relay calls) when
 * `AGENT_OS_WALLETCONNECT_PROJECT_ID` is unset. When configured, generates
 * `wc:<topic>@2?relay-protocol=irn&symKey=<hex>` pairing URIs scoped to
 * `ccd:mainnet` or `ccd:testnet` and tracks active mobile signing sessions.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import type { ConcordiumNetwork } from './vault.js';

export type ConcordiumCaipChain = 'ccd:mainnet' | 'ccd:testnet';

export interface WalletConnectPairingProposal {
  pairingId: string;
  topic: string;
  uri: string;
  chainId: ConcordiumCaipChain;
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
  peerName: string;
  connectedAt: string;
}

export interface WalletConnectPublicStatus {
  configured: boolean;
  paired: boolean;
  projectIdHint?: string;
  reason?: string;
  pendingPairing?: WalletConnectPairingProposal;
  session?: WalletConnectSessionState;
}

export function networkToConcordiumCaipChain(network: ConcordiumNetwork): ConcordiumCaipChain {
  return network === 'testnet' ? 'ccd:testnet' : 'ccd:mainnet';
}

export class WalletConnectPairingBridge {
  private readonly projectId: string;
  private pendingPairing: WalletConnectPairingProposal | null = null;
  private session: WalletConnectSessionState | null = null;

  constructor(opts: { projectId?: string } = {}) {
    this.projectId = String(opts.projectId ?? process.env.AGENT_OS_WALLETCONNECT_PROJECT_ID ?? '').trim();
  }

  isConfigured(): boolean {
    return this.projectId.length >= 8;
  }

  isPaired(): boolean {
    return this.session !== null;
  }

  getStatus(): WalletConnectPublicStatus {
    if (!this.isConfigured()) {
      return {
        configured: false,
        paired: false,
        reason: 'Optional: set AGENT_OS_WALLETCONNECT_PROJECT_ID to enable Concordium Mobile QR pairing.',
      };
    }
    return {
      configured: true,
      paired: this.session !== null,
      projectIdHint: `${this.projectId.slice(0, 4)}…${this.projectId.slice(-4)}`,
      ...(this.pendingPairing ? { pendingPairing: { ...this.pendingPairing } } : {}),
      ...(this.session ? { session: { ...this.session } } : {}),
    };
  }

  createPairingProposal(network: ConcordiumNetwork = 'mainnet'): WalletConnectPairingProposal {
    if (!this.isConfigured()) {
      throw new Error('WalletConnect v2 is not configured. Set AGENT_OS_WALLETCONNECT_PROJECT_ID first.');
    }
    const topic = randomBytes(32).toString('hex');
    const symKey = randomBytes(32).toString('hex');
    const chainId = networkToConcordiumCaipChain(network);
    const proposal: WalletConnectPairingProposal = {
      pairingId: randomUUID(),
      topic,
      uri: `wc:${topic}@2?relay-protocol=irn&symKey=${symKey}`,
      chainId,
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
    const session: WalletConnectSessionState = {
      sessionId: randomUUID(),
      topic: this.pendingPairing?.topic || params.topic || randomBytes(16).toString('hex'),
      accountAddress: addr,
      did: `did:ccd:${network}:${addr}`,
      network,
      chainId: networkToConcordiumCaipChain(network),
      peerName: String(params.peerName || 'Concordium Mobile Wallet').slice(0, 80),
      connectedAt: new Date().toISOString(),
    };
    this.session = session;
    this.pendingPairing = null;
    return { ...session };
  }

  disconnect(): WalletConnectPublicStatus {
    this.session = null;
    this.pendingPairing = null;
    return this.getStatus();
  }
}
