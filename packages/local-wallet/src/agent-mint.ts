// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * 1-Click Gasless Human -> Agent ID Minting & Scoped Delegation Mandates
 * (`@agent-os-protocol/local-wallet`, Sprint 12.3.0 / AO-12D).
 */

import { createHash, randomUUID } from 'node:crypto';
import type { AccountTransactionSignature } from '@concordium/web-sdk';
import type { ConcordiumNetwork, LocalConcordiumVault } from './vault.js';

export type AgentMandatePresetId = 'read-only' | 'workspace-builder' | 'commerce-capped';

export interface AgentMandatePreset {
  id: AgentMandatePresetId;
  label: string;
  description: string;
  allowedActions: string[];
  defaultSpendingCapUsd: number;
}

export const AGENT_MANDATE_PRESETS: AgentMandatePreset[] = [
  {
    id: 'read-only',
    label: 'Read-Only Assistant',
    description: 'Safe research, reading files, and answering questions. Cannot edit files or spend funds.',
    allowedActions: ['workspace_read', 'lobby_coordinate'],
    defaultSpendingCapUsd: 0,
  },
  {
    id: 'workspace-builder',
    label: 'Workspace Builder',
    description: 'Can edit workspace files inside the local sandbox and run tests. Cannot spend funds.',
    allowedActions: ['workspace_read', 'workspace_edit', 'run_tests', 'lobby_coordinate'],
    defaultSpendingCapUsd: 0,
  },
  {
    id: 'commerce-capped',
    label: 'Commerce-Capped Agent',
    description: 'Workspace Builder plus bounded x402 payments strictly under your explicit cap and signed approvals.',
    allowedActions: ['workspace_read', 'workspace_edit', 'run_tests', 'lobby_coordinate', 'x402_payment'],
    defaultSpendingCapUsd: 25,
  },
];

export interface AgentMintCandidate {
  slug: string;
  name: string;
  role?: string;
  description?: string;
}

export interface MintedAgentIdRecord {
  slug: string;
  name: string;
  agentDid: string;
  ownerDid: string;
  ownerAddress: string;
  network: ConcordiumNetwork;
  cardHash: string;
  sponsored: boolean;
  txHash?: string;
  ownershipProof: {
    message: string;
    signature: AccountTransactionSignature;
    publicKeyHex: string;
  };
  mandate: {
    grantId: string;
    preset: AgentMandatePresetId;
    allowedActions: string[];
    spendingCapUsd: number;
    passkeyAnchored: boolean;
    issuedAt: string;
  };
}

export function computeCanonicalAgentCardHash(card: Record<string, unknown>): string {
  const keys = Object.keys(card).sort();
  const ordered: Record<string, unknown> = {};
  for (const k of keys) ordered[k] = card[k];
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

/**
 * Batch-mints verified Agent IDs anchored to the user's embedded Concordium Human Account
 * (via gasless sponsor service when configured, or verifiable off-chain card issuance offline)
 * and issues scoped plain-English delegation mandates.
 */
export async function mintAgentIdsWithEmbeddedWallet(
  vault: LocalConcordiumVault,
  params: {
    agents: AgentMintCandidate[];
    mandatePreset?: AgentMandatePresetId;
    spendingCapUsd?: number;
    confirmationToken: string;
    accountAddress?: string;
    cardOrigin?: string;
    submitSponsoredMint?: (input: {
      agentSlug: string;
      agentCard: Record<string, unknown>;
      cardHash: string;
      ownerAddress: string;
      network: ConcordiumNetwork;
      ownershipSignature: AccountTransactionSignature;
    }) => Promise<{ agentDid?: string; txHash?: string; sponsored: boolean }>;
  },
): Promise<{
  ok: true;
  network: ConcordiumNetwork;
  ownerDid: string;
  minted: MintedAgentIdRecord[];
}> {
  if (!Array.isArray(params.agents) || params.agents.length === 0) {
    throw new Error('Select at least one agent to mint an Agent ID.');
  }
  const status = vault.getStatus();
  if (!status.initialized || status.locked) {
    throw new Error('Unlock your local Concordium wallet before minting Agent IDs.');
  }

  const preset =
    AGENT_MANDATE_PRESETS.find((p) => p.id === (params.mandatePreset || 'workspace-builder')) ??
    AGENT_MANDATE_PRESETS[1];
  const spendingCapUsd =
    typeof params.spendingCapUsd === 'number' && Number.isFinite(params.spendingCapUsd) && params.spendingCapUsd >= 0
      ? params.spendingCapUsd
      : preset.defaultSpendingCapUsd;

  // Validate explicit batch confirmation token once via a canonical batch authorization message
  const batchSummaryMsg = `agent-os-batch-mint-v1|${status.network}|${params.agents.map((a) => a.slug).sort().join(',')}|${preset.id}`;
  const batchSigned = await vault.signMessage({
    message: batchSummaryMsg,
    accountAddress: params.accountAddress,
    confirmationToken: params.confirmationToken,
  });

  const minted: MintedAgentIdRecord[] = [];
  const cardOrigin = (params.cardOrigin || 'https://agentosprotocol.com').replace(/\/+$/, '');
  const now = new Date().toISOString();

  for (const agent of params.agents) {
    const slug = String(agent.slug || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    if (!slug) continue;
    const name = String(agent.name || slug).trim();
    const agentCard = {
      schema: 'agent-os-agent-card/v1',
      slug,
      name,
      role: agent.role || slug,
      description: agent.description || `${name} specialist agent`,
      ownerDid: batchSigned.did,
      ownerAddress: batchSigned.address,
      network: batchSigned.network,
      cardUrl: `${cardOrigin}/agents/${slug}/card.json`,
      issuedAt: now,
    };
    const cardHash = computeCanonicalAgentCardHash(agentCard);

    // Sign individual card ownership proof (auto-confirmed within this explicitly approved batch)
    const perAgentCh = vault.requestSigningConfirmation({
      action: 'sign_message',
      summary: `Sign Agent Card hash for ${name} (${slug})`,
      accountAddress: batchSigned.address,
    });
    const proofMsg = `agent-os-agent-mint-v1|${batchSigned.did}|${slug}|${cardHash}|${batchSigned.network}`;
    const proofSigned = await vault.signMessage({
      message: proofMsg,
      accountAddress: batchSigned.address,
      confirmationToken: perAgentCh.confirmationToken,
    });

    let agentDid = `did:ccd:${batchSigned.network}:agent:${cardHash.slice(0, 24)}`;
    let txHash: string | undefined;
    let sponsored = false;

    if (params.submitSponsoredMint) {
      const sub = await params.submitSponsoredMint({
        agentSlug: slug,
        agentCard,
        cardHash,
        ownerAddress: batchSigned.address,
        network: batchSigned.network,
        ownershipSignature: proofSigned.signature,
      });
      if (sub.agentDid) agentDid = sub.agentDid;
      txHash = sub.txHash;
      sponsored = sub.sponsored;
    }

    minted.push({
      slug,
      name,
      agentDid,
      ownerDid: batchSigned.did,
      ownerAddress: batchSigned.address,
      network: batchSigned.network,
      cardHash,
      sponsored,
      txHash,
      ownershipProof: {
        message: proofMsg,
        signature: proofSigned.signature,
        publicKeyHex: proofSigned.publicKeyHex,
      },
      mandate: {
        grantId: `mnd_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
        preset: preset.id,
        allowedActions: [...preset.allowedActions],
        spendingCapUsd,
        passkeyAnchored: status.passkeyBound,
        issuedAt: now,
      },
    });
  }

  return {
    ok: true,
    network: batchSigned.network,
    ownerDid: batchSigned.did,
    minted,
  };
}
