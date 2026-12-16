// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * 1-Click Atomic "Mint Concordium Agent ID (DID) & Lock Wallet" Ceremony +
 * Two-Tier Spend Governance Engine (`@agent-os-protocol/local-wallet`, Phase 33 / AO-33C).
 *
 * Ties together in one human-confirmed action:
 *   1. Concordium Human Base ID -> Minted Agent ID (DID) (`mintAgentIdsWithEmbeddedWallet`)
 *   2. Fail-closed CAIP-397 agent-locked spending session (`AgentWalletSessionStore`)
 *   3. Signed Open Protocol `DecisionReceipt` attesting the lock & caps
 *   4. Autonomous under-cap execution + 5-minute expiring human approval queue for over-threshold spends
 *   5. Instant 1-click Freeze / Revoke / Drain back to owner wallet
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DecisionReceipt, DecisionReceiptPayload } from '@agent-os-protocol/protocol-core';
import {
  mintAgentIdsWithEmbeddedWallet,
  type AgentMandatePresetId,
  type AgentMintCandidate,
  type MintedAgentIdRecord,
} from './agent-mint.js';
import {
  AgentWalletSessionStore,
  type AgentWalletSession,
  type BoundAgentWalletRail,
  type CwpErrorCode,
  type CwpOperation,
} from './cwp-protocol.js';
import { parseHumanAmountToRaw } from './multi-wallet-registry.js';
import type { ConcordiumNetwork, LocalConcordiumVault } from './vault.js';

export const SPEND_APPROVAL_TTL_MS = 5 * 60_000;

export interface PendingSpendApproval {
  approvalId: string;
  sessionId: string;
  agentDid: string;
  agentName: string;
  ownerDid: string;
  operation: CwpOperation | string;
  chain: string;
  account: string;
  assetSymbol: string;
  decimals: number;
  amountRaw: string;
  recipient?: string;
  summary: string;
  termsDigest: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  receipt?: DecisionReceipt;
}

export interface LockAgentWalletInput {
  agent: AgentMintCandidate;
  mandatePreset?: AgentMandatePresetId;
  /** Target CAIP-2 chain (defaults to `ccd:<vaultNetwork>`, or e.g. `eip155:8453`, `solana:...`). */
  chain?: string;
  /** Optional external wallet address (e.g. from WalletConnect CWP) to bind instead of the Concordium account. */
  boundWalletAccount?: string;
  /** Multiple wallets (Concordium + linked Ethereum/Base + Solana) attached to this single agent lock. */
  boundWallets?: BoundAgentWalletRail[];
  /** Provider name (`agent-os`, `walletconnect`, `companion`, etc.). */
  provider?: string;
  assetSymbol?: string;
  decimals?: number;
  maxPerPaymentRaw?: string | bigint;
  maxPerDayRaw?: string | bigint;
  /** Spends <= autoApproveMaxRaw run autonomously; spends above this up to maxPerPaymentRaw pause for human approval. */
  autoApproveMaxRaw?: string | bigint;
  /** Plain-English human amounts (e.g. `"5"`, `"25"`, `"2"`), converted via BigInt using `decimals` (default 6). */
  maxPerPaymentHuman?: string | number;
  maxPerDayHuman?: string | number;
  autoApproveMaxHuman?: string | number;
  allowedRecipients?: string[];
  allowAnyRecipient?: boolean;
  maxCalls?: number;
  ttlMs?: number;
  concordiumBindingTokenId?: string;
  confirmationToken: string;
  ownerAccountAddress?: string;
  submitSponsoredMint?: Parameters<typeof mintAgentIdsWithEmbeddedWallet>[1]['submitSponsoredMint'];
}

export interface LockAgentWalletResult {
  ok: true;
  network: ConcordiumNetwork;
  ownerDid: string;
  mintedAgent: MintedAgentIdRecord;
  session: AgentWalletSession;
  lockReceipt: DecisionReceipt;
  concordiumSetAgentWalletPlan?: {
    contract: [number, number];
    entrypoint: 'setAgentWallet';
    tokenId: string;
    ownerAddress: string;
    boundAccount: string;
    agentDid: string;
    sessionId: string;
  };
}

export type ProposeAgentSpendResult =
  | {
      status: 'authorized';
      session: AgentWalletSession;
      termsDigest: string;
      receiptDigest: string;
      receipt?: DecisionReceipt;
    }
  | {
      status: 'approval_required';
      code: 'APPROVAL_REQUIRED';
      reason: string;
      approval: PendingSpendApproval;
    }
  | {
      status: 'denied';
      code: CwpErrorCode;
      reason: string;
    };

export function computeVaultAuthorityFingerprint(vault: LocalConcordiumVault): string {
  const st = vault.getStatus();
  return createHash('sha256')
    .update(
      JSON.stringify({
        walletId: st.walletId ?? 'uninitialized',
        network: st.network,
        activeAccountAddress: st.activeAccountAddress ?? '',
        passkeyCredentialId: st.passkeyCredentialId ?? '',
      }),
    )
    .digest('hex');
}

export function computeSpendTermsDigest(input: {
  sessionId: string;
  agentDid: string;
  operation: string;
  chain: string;
  account: string;
  amountRaw: string;
  recipient?: string;
  summary: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'agent-os-spend-plan/v1',
        sessionId: input.sessionId,
        agentDid: input.agentDid,
        operation: input.operation,
        chain: input.chain,
        account: input.account,
        amountRaw: input.amountRaw,
        recipient: input.recipient ?? null,
        summary: input.summary,
      }),
    )
    .digest('hex');
}

export class AgentWalletLockManager {
  readonly store: AgentWalletSessionStore;
  private readonly approvals = new Map<string, PendingSpendApproval>();
  private readonly nowMs: () => number;

  constructor(options: { store?: AgentWalletSessionStore; sessionsDir?: string; nowMs?: () => number } = {}) {
    this.nowMs = options.nowMs ?? Date.now;
    this.store = options.store ?? new AgentWalletSessionStore({ sessionsDir: options.sessionsDir, nowMs: this.nowMs });
  }

  /**
   * 1-Click Atomic Ceremony:
   * Mints a Concordium Agent ID (DID) anchored to the user's Concordium Human Base ID,
   * creates a fail-closed CAIP-397 agent-locked session with spending caps & allowlist,
   * and signs a DecisionReceipt binding the entire chain.
   */
  async lockAgentWallet(
    vault: LocalConcordiumVault,
    input: LockAgentWalletInput,
  ): Promise<LockAgentWalletResult> {
    const status = vault.getStatus();
    if (!status.initialized || status.locked) {
      throw new Error('Unlock your Concordium wallet before minting and locking an agent wallet.');
    }

    const mintedRes = await mintAgentIdsWithEmbeddedWallet(vault, {
      agents: [input.agent],
      mandatePreset: input.mandatePreset ?? 'commerce-capped',
      confirmationToken: input.confirmationToken,
      accountAddress: input.ownerAccountAddress,
      submitSponsoredMint: input.submitSponsoredMint,
    });

    const mintedAgent = mintedRes.minted[0];
    if (!mintedAgent) {
      throw new Error('Failed to mint Concordium Agent ID for wallet lock.');
    }

    const chain = input.chain?.trim() || (status.network === 'testnet' ? 'ccd:testnet' : 'ccd:mainnet');
    const boundAccount = input.boundWalletAccount?.trim() || mintedAgent.ownerAddress;
    const decimals = input.decimals ?? 6;
    if (input.maxPerPaymentRaw === undefined && input.maxPerPaymentHuman === undefined) {
      throw new Error('Explicit maxPerPaymentRaw or maxPerPaymentHuman is required by Spend Control (zero implicit defaults).');
    }
    if (input.maxPerDayRaw === undefined && input.maxPerDayHuman === undefined) {
      throw new Error('Explicit maxPerDayRaw or maxPerDayHuman is required by Spend Control (zero implicit defaults).');
    }
    const maxPerPaymentRaw =
      input.maxPerPaymentRaw !== undefined
        ? input.maxPerPaymentRaw
        : parseHumanAmountToRaw(input.maxPerPaymentHuman!, decimals);
    const maxPerDayRaw =
      input.maxPerDayRaw !== undefined
        ? input.maxPerDayRaw
        : parseHumanAmountToRaw(input.maxPerDayHuman!, decimals);
    const autoApproveMaxRaw =
      input.autoApproveMaxRaw !== undefined
        ? input.autoApproveMaxRaw
        : input.autoApproveMaxHuman !== undefined
          ? parseHumanAmountToRaw(input.autoApproveMaxHuman, decimals)
          : '0';
    const authorityFingerprint = computeVaultAuthorityFingerprint(vault);

    const normalizedRails: BoundAgentWalletRail[] =
      input.boundWallets && input.boundWallets.length > 0
        ? input.boundWallets.map((w) => ({ ...w }))
        : [
            {
              family: chain.startsWith('eip155:') ? 'evm' : chain.startsWith('solana:') ? 'solana' : 'concordium',
              chain,
              address: boundAccount,
              provider: input.provider ?? (chain.startsWith('ccd:') ? 'agent-os' : 'walletconnect'),
              assetSymbol: input.assetSymbol ?? (chain.startsWith('ccd:') ? 'CCD' : 'USDC'),
              decimals,
            },
          ];

    const session = this.store.grantSession({
      ownerDid: mintedAgent.ownerDid,
      ownerAddress: mintedAgent.ownerAddress,
      agentDid: mintedAgent.agentDid,
      agentSlug: mintedAgent.slug,
      agentName: mintedAgent.name,
      account: boundAccount,
      chain,
      provider: input.provider ?? (chain.startsWith('ccd:') ? 'agent-os' : 'walletconnect'),
      boundWallets: normalizedRails,
      assetSymbol: input.assetSymbol,
      decimals,
      maxPerPaymentRaw,
      maxPerDayRaw,
      autoApproveMaxRaw,
      allowedRecipients: input.allowedRecipients,
      allowAnyRecipient: input.allowAnyRecipient,
      maxCalls: input.maxCalls,
      ttlMs: input.ttlMs,
      authorityFingerprint,
      concordiumBindingTokenId: input.concordiumBindingTokenId,
    });

    const termsDigest = createHash('sha256')
      .update(
        JSON.stringify({
          schema: 'agent-os-agent-wallet-lock/v2',
          ownerDid: mintedAgent.ownerDid,
          ownerAddress: mintedAgent.ownerAddress,
          agentDid: mintedAgent.agentDid,
          sessionId: session.sessionId,
          chain,
          account: boundAccount,
          assetSymbol: session.assetSymbol,
          decimals: session.decimals,
          maxPerPaymentRaw: session.maxPerPaymentRaw,
          maxPerDayRaw: session.maxPerDayRaw,
          autoApproveMaxRaw: session.autoApproveMaxRaw,
          allowedRecipients: session.allowedRecipients,
          allowAnyRecipient: session.allowAnyRecipient,
          maxCalls: session.maxCalls,
          expiry: session.expiry,
          delegationChainDigest: session.delegationChainDigest,
        }),
      )
      .digest('hex');

    const lockChallenge = vault.requestSigningConfirmation({
      action: 'decision_receipt',
      summary: `Lock wallet session ${session.sessionId} to ${mintedAgent.name} (${mintedAgent.agentDid})`,
      termsDigest,
      accountAddress: mintedAgent.ownerAddress,
    });

    const receiptPayload: DecisionReceiptPayload = {
      version: 1,
      request_id: `lock_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      lobby_id: `cwp:${chain}`,
      decision: 'approved',
      agent_id: mintedAgent.agentDid,
      mandate_ref: `cwp-session:${session.sessionId}`,
      terms_digest: termsDigest,
      decided_by: mintedAgent.ownerDid,
      decided_at: new Date(this.nowMs()).toISOString(),
    };

    const signedReceipt = await vault.signDecisionReceipt({
      payload: receiptPayload,
      accountAddress: mintedAgent.ownerAddress,
      confirmationToken: lockChallenge.confirmationToken,
    });

    return {
      ok: true,
      network: mintedRes.network,
      ownerDid: mintedAgent.ownerDid,
      mintedAgent,
      session,
      lockReceipt: signedReceipt.receipt,
      ...(input.concordiumBindingTokenId
        ? {
            concordiumSetAgentWalletPlan: {
              contract: [10082, 0] as [number, number],
              entrypoint: 'setAgentWallet' as const,
              tokenId: input.concordiumBindingTokenId,
              ownerAddress: mintedAgent.ownerAddress,
              boundAccount,
              agentDid: mintedAgent.agentDid,
              sessionId: session.sessionId,
            },
          }
        : {}),
    };
  }

  /**
   * Evaluates an agent spend request against its locked session:
   * - Denied -> fail-closed refusal (wrong agent, revoked, expired, over cap, unlisted seller)
   * - Allowed (<= autoApproveMaxRaw) -> executes autonomously & records audit trail
   * - Escalated (> autoApproveMaxRaw, <= maxPerPaymentRaw) -> creates 5-minute pending human approval ticket
   */
  async proposeAgentSpend(input: {
    sessionId: string;
    callerAgentDid: string;
    operation?: CwpOperation | string;
    amountRaw: string | bigint;
    recipient?: string;
    summary: string;
    vault?: LocalConcordiumVault;
    txHash?: string;
    nowMs?: number;
  }): Promise<ProposeAgentSpendResult> {
    const operation = input.operation ?? 'send-transaction';
    const now = input.nowMs ?? this.nowMs();
    const liveFingerprint = input.vault ? computeVaultAuthorityFingerprint(input.vault) : undefined;
    const evaluation = this.store.evaluateOperation({
      sessionId: input.sessionId,
      callerAgentDid: input.callerAgentDid,
      operation,
      amountRaw: input.amountRaw,
      recipient: input.recipient,
      nowMs: now,
      liveAuthorityFingerprint: liveFingerprint,
    });

    if (evaluation.decision === 'deny') {
      const existing = this.store.getSession(input.sessionId);
      if (existing) {
        this.store.recordOperationUsage({
          sessionId: input.sessionId,
          callerAgentDid: input.callerAgentDid,
          operation,
          amountRaw: input.amountRaw,
          recipient: input.recipient,
          status: 'denied',
          reason: `${evaluation.code}: ${evaluation.reason}`,
          nowMs: now,
        });
      }
      return {
        status: 'denied',
        code: evaluation.code,
        reason: evaluation.reason,
      };
    }

    const amountStr = typeof input.amountRaw === 'bigint' ? input.amountRaw.toString() : String(input.amountRaw).trim();
    const termsDigest = computeSpendTermsDigest({
      sessionId: evaluation.session.sessionId,
      agentDid: evaluation.session.agentDid,
      operation,
      chain: evaluation.session.chain,
      account: evaluation.session.account,
      amountRaw: amountStr,
      recipient: input.recipient,
      summary: input.summary,
    });

    if (evaluation.decision === 'escalate') {
      const approval: PendingSpendApproval = {
        approvalId: `apr_${randomBytes(8).toString('hex')}`,
        sessionId: evaluation.session.sessionId,
        agentDid: evaluation.session.agentDid,
        agentName: evaluation.session.agentName,
        ownerDid: evaluation.session.ownerDid,
        operation,
        chain: evaluation.session.chain,
        account: evaluation.session.account,
        assetSymbol: evaluation.session.assetSymbol,
        decimals: evaluation.session.decimals,
        amountRaw: amountStr,
        ...(input.recipient ? { recipient: input.recipient } : {}),
        summary: input.summary.slice(0, 500),
        termsDigest,
        status: 'pending',
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + SPEND_APPROVAL_TTL_MS).toISOString(),
      };
      this.approvals.set(approval.approvalId, approval);
      this.store.recordOperationUsage({
        sessionId: evaluation.session.sessionId,
        callerAgentDid: input.callerAgentDid,
        operation,
        amountRaw: amountStr,
        recipient: input.recipient,
        status: 'escalated',
        receiptDigest: termsDigest,
        reason: evaluation.reason,
        nowMs: now,
      });
      return {
        status: 'approval_required',
        code: 'APPROVAL_REQUIRED',
        reason: evaluation.reason,
        approval: structuredClone(approval),
      };
    }

    let receipt: DecisionReceipt | undefined;
    let receiptDigest = termsDigest;
    if (input.vault && !input.vault.getStatus().locked && input.vault.getStatus().initialized) {
      const ch = input.vault.requestSigningConfirmation({
        action: 'decision_receipt',
        summary: `Autonomous under-cap spend for ${evaluation.session.agentName}: ${input.summary.slice(0, 200)}`,
        termsDigest,
        accountAddress: evaluation.session.ownerAddress,
      });
      const signed = await input.vault.signDecisionReceipt({
        payload: {
          version: 1,
          request_id: `spd_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
          lobby_id: `cwp:${evaluation.session.chain}`,
          decision: 'approved',
          agent_id: evaluation.session.agentDid,
          mandate_ref: `cwp-session:${evaluation.session.sessionId}`,
          terms_digest: termsDigest,
          decided_by: evaluation.session.ownerDid,
          decided_at: new Date(now).toISOString(),
        },
        accountAddress: evaluation.session.ownerAddress,
        confirmationToken: ch.confirmationToken,
      });
      receipt = signed.receipt;
      receiptDigest = signed.receipt.payload_digest;
    }

    const updated = this.store.recordOperationUsage({
      sessionId: evaluation.session.sessionId,
      callerAgentDid: input.callerAgentDid,
      operation,
      amountRaw: amountStr,
      recipient: input.recipient,
      status: 'allowed',
      receiptDigest,
      txHash: input.txHash,
      nowMs: now,
    });

    return {
      status: 'authorized',
      session: updated,
      termsDigest,
      receiptDigest,
      ...(receipt ? { receipt } : {}),
    };
  }

  /**
   * Resolves a 5-minute pending human spend approval (approve or reject).
   * Enforces strict expiry and re-checks live session caps to eliminate TOCTOU races.
   */
  async resolveSpendApproval(input: {
    approvalId: string;
    decision: 'approve' | 'reject';
    vault?: LocalConcordiumVault;
    confirmationToken?: string;
    resolvedBy?: string;
    nowMs?: number;
  }): Promise<
    | { ok: true; approval: PendingSpendApproval; session: AgentWalletSession }
    | { ok: false; code: CwpErrorCode; reason: string }
  > {
    const approval = this.approvals.get(input.approvalId);
    if (!approval) {
      return { ok: false, code: 'INVALID_INPUT', reason: `Approval ticket "${input.approvalId}" not found.` };
    }
    if (approval.status !== 'pending') {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: `Approval ticket "${input.approvalId}" is already ${approval.status}.`,
      };
    }

    const now = input.nowMs ?? this.nowMs();
    if (now > Date.parse(approval.expiresAt)) {
      approval.status = 'expired';
      approval.resolvedAt = new Date(now).toISOString();
      return {
        ok: false,
        code: 'TIMEOUT',
        reason: `Spend approval ticket "${input.approvalId}" expired (5-minute validity window).`,
      };
    }

    const session = this.store.getSession(approval.sessionId);
    if (!session) {
      return { ok: false, code: 'SESSION_NOT_FOUND', reason: `Session "${approval.sessionId}" not found.` };
    }

    if (input.decision === 'reject') {
      approval.status = 'rejected';
      approval.resolvedAt = new Date(now).toISOString();
      approval.resolvedBy = input.resolvedBy ?? session.ownerDid;
      const updated = this.store.recordOperationUsage({
        sessionId: session.sessionId,
        callerAgentDid: approval.agentDid,
        operation: approval.operation,
        amountRaw: approval.amountRaw,
        recipient: approval.recipient,
        status: 'denied',
        reason: 'Rejected by human owner',
        nowMs: now,
      });
      return { ok: true, approval: structuredClone(approval), session: updated };
    }

    if (input.decision !== 'approve' && input.decision !== 'reject') {
      return { ok: false, code: 'INVALID_DECISION', reason: 'Explicit decision ("approve" or "reject") is required.' };
    }

    // Re-validate live session invariants (revoked, frozen, expired, daily cap) before approving
    const recheck = this.store.evaluateOperation({
      sessionId: approval.sessionId,
      callerAgentDid: approval.agentDid,
      operation: approval.operation,
      amountRaw: approval.amountRaw,
      recipient: approval.recipient,
      nowMs: now,
      liveAuthorityFingerprint: input.vault ? computeVaultAuthorityFingerprint(input.vault) : undefined,
    });
    if (recheck.decision === 'deny') {
      return { ok: false, code: recheck.code, reason: recheck.reason };
    }

    let receipt: DecisionReceipt | undefined;
    let receiptDigest = approval.termsDigest;
    if (input.vault && !input.vault.getStatus().locked && input.vault.getStatus().initialized) {
      // Security invariant (v5.0.0): NEVER auto-mint a confirmationToken inside resolveSpendApproval.
      // An explicit human-issued confirmationToken from an authenticated owner UI is mandatory.
      const token = typeof input.confirmationToken === 'string' ? input.confirmationToken.trim() : '';
      if (!token) {
        return {
          ok: false,
          code: 'CONFIRMATION_TOKEN_REQUIRED',
          reason: 'Explicit human-issued confirmationToken is required to approve a spend ticket.',
        };
      }

      const signed = await input.vault.signDecisionReceipt({
        payload: {
          version: 1,
          request_id: approval.approvalId,
          lobby_id: `cwp:${approval.chain}`,
          decision: 'approved',
          agent_id: approval.agentDid,
          mandate_ref: `cwp-session:${session.sessionId}`,
          terms_digest: approval.termsDigest,
          decided_by: session.ownerDid,
          decided_at: new Date(now).toISOString(),
        },
        accountAddress: session.ownerAddress,
        confirmationToken: token,
      });
      receipt = signed.receipt;
      receiptDigest = signed.receipt.payload_digest;
    }

    approval.status = 'approved';
    approval.resolvedAt = new Date(now).toISOString();
    approval.resolvedBy = input.resolvedBy ?? session.ownerDid;
    if (receipt) approval.receipt = receipt;

    const updated = this.store.recordOperationUsage({
      sessionId: session.sessionId,
      callerAgentDid: approval.agentDid,
      operation: approval.operation,
      amountRaw: approval.amountRaw,
      recipient: approval.recipient,
      status: 'approved',
      receiptDigest,
      reason: 'Approved by human owner',
      nowMs: now,
    });

    return { ok: true, approval: structuredClone(approval), session: updated };
  }

  listPendingApprovals(includeResolved = false): PendingSpendApproval[] {
    const now = this.nowMs();
    const out: PendingSpendApproval[] = [];
    for (const a of this.approvals.values()) {
      if (a.status === 'pending' && now > Date.parse(a.expiresAt)) {
        a.status = 'expired';
      }
      if (!includeResolved && a.status !== 'pending') continue;
      out.push(structuredClone(a));
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}
