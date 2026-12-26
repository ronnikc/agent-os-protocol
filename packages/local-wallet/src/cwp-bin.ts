// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * `wallet-agent-os` CAIP-397 CLI Wallet Protocol Provider Engine
 * (`@agent-os-protocol/local-wallet`, Phase 33 / AO-33D).
 *
 * Implements the full CAIP-397 JSON-over-stdin/stdout provider contract so external tools
 * (WalletConnect's `wallet` CLI, Claude Code, Cursor, OpenClaw, `x402-browser-proxy`)
 * automatically discover Agent OS Protocol as a governed, identity-anchored wallet provider
 * supporting `ccd:mainnet`, `ccd:testnet`, `eip155`, and `solana`.
 */

import { AgentWalletLockManager } from './agent-wallet-lock.js';
import {
  CWP_EXIT_CODES,
  type AgentWalletSession,
  type CwpAccountEntry,
  type CwpErrorCode,
  type CwpExitCode,
  type CwpProviderInfoPayload,
} from './cwp-protocol.js';
import type { LocalConcordiumVault } from './vault.js';
import type { WalletConnectPairingBridge } from './walletconnect-bridge.js';

export const AGENT_OS_CWP_PROVIDER_INFO: CwpProviderInfoPayload = {
  name: 'agent-os',
  version: '6.9.0',
  rdns: 'com.agent-os-protocol.wallet',
  capabilities: [
    'info',
    'accounts',
    'sign-message',
    'sign-typed-data',
    'sign-transaction',
    'send-transaction',
    'grant-session',
    'revoke-session',
    'get-session',
    'balance',
    'history',
    'drain',
  ],
  chains: ['ccd:mainnet', 'ccd:testnet', 'eip155', 'solana'],
};

export interface CwpCliResponse {
  exitCode: CwpExitCode;
  payload: Record<string, unknown>;
}

export interface CwpBroadcastTransactionResult {
  transactionHash: string;
  verifiedOnChain: boolean;
}

export interface CwpCliRuntimeContext {
  lockManager: AgentWalletLockManager;
  vault?: LocalConcordiumVault;
  wcBridge?: WalletConnectPairingBridge;
  /** Optional external account entries when running in standalone CLI mode. */
  extraAccounts?: CwpAccountEntry[];
  /**
   * Required for live `send-transaction` execution: submits the signed transaction on-chain and
   * returns an independently verified finalized hash. Absent -> `BROADCAST_UNAVAILABLE` (fail-closed).
   */
  broadcastTransaction?: (params: {
    session: AgentWalletSession;
    transaction: Record<string, unknown>;
    recipient?: string;
    amountRaw: string;
    signature: string;
    termsDigest: string;
    receiptDigest: string;
  }) => Promise<CwpBroadcastTransactionResult>;
}

function errResponse(exitCode: CwpExitCode, code: CwpErrorCode, error: string): CwpCliResponse {
  return { exitCode, payload: { error, code } };
}

/**
 * Pure CAIP-397 command dispatcher used by both `bin/wallet-agent-os.mjs` and unit/E2E gates.
 */
export async function handleCwpCliInvocation(
  operation: string,
  input: Record<string, unknown> | undefined,
  ctx: CwpCliRuntimeContext,
): Promise<CwpCliResponse> {
  const op = String(operation || '').trim();
  if (!op) {
    return errResponse(CWP_EXIT_CODES.ERROR, 'INVALID_INPUT', 'CWP operation argument is required.');
  }

  if (op === 'info') {
    return { exitCode: CWP_EXIT_CODES.SUCCESS, payload: { ...AGENT_OS_CWP_PROVIDER_INFO } };
  }

  if (op === 'accounts') {
    const accounts: CwpAccountEntry[] = [];
    if (ctx.vault) {
      const st = ctx.vault.getStatus();
      const chain = st.network === 'testnet' ? 'ccd:testnet' : 'ccd:mainnet';
      for (const acc of st.accounts) {
        accounts.push({ chain, address: acc.address, did: acc.did, ...(acc.label ? { label: acc.label } : {}) });
      }
    }
    if (ctx.wcBridge) {
      const wcSt = ctx.wcBridge.getStatus();
      if (wcSt.session) {
        accounts.push({
          chain: wcSt.session.chainId,
          address: wcSt.session.accountAddress,
          did: wcSt.session.did,
          label: wcSt.session.peerName,
        });
      }
      for (const p of wcSt.cwpProviders ?? []) {
        for (const a of p.accounts) accounts.push({ ...a });
      }
    }
    for (const extra of ctx.extraAccounts ?? []) accounts.push({ ...extra });

    if (accounts.length === 0) {
      return errResponse(
        CWP_EXIT_CODES.NOT_CONNECTED,
        'NOT_CONNECTED',
        'No Concordium or WalletConnect account connected. Unlock your Agent OS wallet or link a WalletConnect provider.',
      );
    }
    return { exitCode: CWP_EXIT_CODES.SUCCESS, payload: { accounts } };
  }

  if (op === 'grant-session') {
    if (!input) {
      return errResponse(CWP_EXIT_CODES.ERROR, 'INVALID_INPUT', 'JSON body required for grant-session.');
    }
    try {
      if (input.maxPerPaymentRaw === undefined || input.maxPerDayRaw === undefined) {
        return errResponse(
          CWP_EXIT_CODES.ERROR,
          'EXPLICIT_LIMITS_REQUIRED',
          'Explicit maxPerPaymentRaw and maxPerDayRaw are required by Spend Control (no implicit defaults).',
        );
      }
      const session = ctx.lockManager.store.grantSession({
        ownerDid: String(input.ownerDid ?? ''),
        ownerAddress: String(input.ownerAddress ?? input.account ?? ''),
        agentDid: String(input.agentDid ?? ''),
        agentSlug: String(input.agentSlug ?? 'agent'),
        agentName: String(input.agentName ?? input.agentSlug ?? 'Agent'),
        account: String(input.account ?? ''),
        chain: String(input.chain ?? 'ccd:mainnet'),
        provider: typeof input.provider === 'string' ? input.provider : 'agent-os',
        assetSymbol: typeof input.assetSymbol === 'string' ? input.assetSymbol : undefined,
        decimals: typeof input.decimals === 'number' ? input.decimals : undefined,
        maxPerPaymentRaw: String(input.maxPerPaymentRaw),
        maxPerDayRaw: String(input.maxPerDayRaw),
        autoApproveMaxRaw:
          input.autoApproveMaxRaw !== undefined ? String(input.autoApproveMaxRaw) : '0',
        allowedRecipients: Array.isArray(input.allowedRecipients) ? input.allowedRecipients.map(String) : undefined,
        allowAnyRecipient: typeof input.allowAnyRecipient === 'boolean' ? input.allowAnyRecipient : undefined,
        maxCalls: typeof input.maxCalls === 'number' ? input.maxCalls : undefined,
        expiry: typeof input.expiry === 'number' ? input.expiry : undefined,
        ttlMs: typeof input.ttlMs === 'number' ? input.ttlMs : undefined,
        authorityFingerprint: String(input.authorityFingerprint ?? 'cli-granted'),
      });
      return {
        exitCode: CWP_EXIT_CODES.SUCCESS,
        payload: {
          sessionId: session.sessionId,
          agentDid: session.agentDid,
          ownerDid: session.ownerDid,
          chain: session.chain,
          account: session.account,
          permissions: session.permissions,
          expiry: session.expiry,
          delegationChainDigest: session.delegationChainDigest,
        },
      };
    } catch (err) {
      return errResponse(CWP_EXIT_CODES.ERROR, 'INVALID_INPUT', err instanceof Error ? err.message : 'Invalid session input');
    }
  }

  if (op === 'get-session') {
    const sessionId = String(input?.sessionId ?? '').trim();
    if (!sessionId) return errResponse(CWP_EXIT_CODES.ERROR, 'INVALID_INPUT', 'sessionId is required.');
    const session = ctx.lockManager.store.getSession(sessionId);
    if (!session) return errResponse(CWP_EXIT_CODES.SESSION_ERROR, 'SESSION_NOT_FOUND', `Session "${sessionId}" not found.`);
    return { exitCode: CWP_EXIT_CODES.SUCCESS, payload: { session } };
  }

  if (op === 'revoke-session') {
    const sessionId = String(input?.sessionId ?? '').trim();
    if (!sessionId) return errResponse(CWP_EXIT_CODES.ERROR, 'INVALID_INPUT', 'sessionId is required.');
    try {
      const revoked = ctx.lockManager.store.revokeSession(
        sessionId,
        typeof input?.reason === 'string' ? input.reason : 'Revoked via CWP CLI',
      );
      return { exitCode: CWP_EXIT_CODES.SUCCESS, payload: { revoked: true, sessionId: revoked.sessionId, revokedAt: revoked.revokedAt } };
    } catch (err) {
      return errResponse(CWP_EXIT_CODES.SESSION_ERROR, 'SESSION_NOT_FOUND', err instanceof Error ? err.message : 'Session not found');
    }
  }

  if (op === 'drain') {
    const sessionId = String(input?.sessionId ?? '').trim();
    if (!sessionId) return errResponse(CWP_EXIT_CODES.ERROR, 'INVALID_INPUT', 'sessionId is required.');
    try {
      const drained = ctx.lockManager.store.drainAndRevokeSession(
        sessionId,
        typeof input?.destinationAddress === 'string' ? input.destinationAddress : undefined,
      );
      return { exitCode: CWP_EXIT_CODES.SUCCESS, payload: { ok: true, drainPlan: drained.drainPlan } };
    } catch (err) {
      return errResponse(CWP_EXIT_CODES.SESSION_ERROR, 'SESSION_NOT_FOUND', err instanceof Error ? err.message : 'Session not found');
    }
  }

  if (op === 'history') {
    const sessionId = String(input?.sessionId ?? '').trim();
    if (sessionId) {
      const session = ctx.lockManager.store.getSession(sessionId);
      if (!session) return errResponse(CWP_EXIT_CODES.SESSION_ERROR, 'SESSION_NOT_FOUND', `Session "${sessionId}" not found.`);
      return { exitCode: CWP_EXIT_CODES.SUCCESS, payload: { sessionId, history: session.history } };
    }
    const sessions = ctx.lockManager.store.listSessions();
    return {
      exitCode: CWP_EXIT_CODES.SUCCESS,
      payload: {
        sessions: sessions.map((s) => ({
          sessionId: s.sessionId,
          agentDid: s.agentDid,
          spentTodayRaw: s.spentTodayRaw,
          totalSpentRaw: s.totalSpentRaw,
          revoked: s.revoked,
          frozen: s.frozen,
          historyCount: s.history.length,
        })),
      },
    };
  }

  if (op === 'balance') {
    const sessionId = String(input?.sessionId ?? '').trim();
    if (!sessionId) return errResponse(CWP_EXIT_CODES.ERROR, 'INVALID_INPUT', 'sessionId is required for balance.');
    const session = ctx.lockManager.store.getSession(sessionId);
    if (!session) return errResponse(CWP_EXIT_CODES.SESSION_ERROR, 'SESSION_NOT_FOUND', `Session "${sessionId}" not found.`);
    const maxDay = BigInt(session.maxPerDayRaw);
    const spent = BigInt(session.spentTodayRaw);
    const remaining = maxDay > spent ? maxDay - spent : 0n;
    return {
      exitCode: CWP_EXIT_CODES.SUCCESS,
      payload: {
        account: session.account,
        chain: session.chain,
        assetSymbol: session.assetSymbol,
        decimals: session.decimals,
        maxPerPaymentRaw: session.maxPerPaymentRaw,
        maxPerDayRaw: session.maxPerDayRaw,
        spentTodayRaw: session.spentTodayRaw,
        remainingTodayRaw: remaining.toString(),
      },
    };
  }

  if (op === 'sign-message' || op === 'sign-typed-data' || op === 'sign-transaction' || op === 'send-transaction') {
    if (!input) {
      return errResponse(CWP_EXIT_CODES.ERROR, 'INVALID_INPUT', `JSON payload required for ${op}.`);
    }
    const sessionId = String(input.sessionId ?? '').trim();
    const agentDid = String(input.agentDid ?? '').trim();
    if (!sessionId || !agentDid) {
      return errResponse(
        CWP_EXIT_CODES.SESSION_ERROR,
        'SESSION_AGENT_MISMATCH',
        'Both sessionId and agentDid are mandatory for fail-closed Agent OS CWP signing.',
      );
    }

    const tx = (input.transaction ?? {}) as Record<string, unknown>;
    const inputRecip = typeof input.recipient === 'string' && input.recipient.trim() ? input.recipient.trim() : undefined;
    const txRecip = typeof tx.to === 'string' && tx.to.trim() ? tx.to.trim() : undefined;
    if (inputRecip && txRecip && inputRecip !== txRecip) {
      return errResponse(
        CWP_EXIT_CODES.ERROR,
        'CONFLICTING_RECIPIENT',
        'Caller recipient conflicts with transaction.to; refusing fail-closed.',
      );
    }
    const recipient = txRecip ?? inputRecip;

    const inputAmt = input.amountRaw !== undefined ? String(input.amountRaw).trim() : undefined;
    const txAmt = tx.value !== undefined ? String(tx.value).trim() : undefined;
    if (inputAmt !== undefined && txAmt !== undefined && inputAmt !== txAmt) {
      return errResponse(
        CWP_EXIT_CODES.ERROR,
        'CONFLICTING_AMOUNT',
        'Caller amountRaw conflicts with transaction.value; refusing fail-closed.',
      );
    }
    const rawAmount = txAmt ?? inputAmt;
    if (op !== 'sign-message' && (rawAmount === undefined || !/^\d+$/.test(rawAmount))) {
      return errResponse(
        CWP_EXIT_CODES.ERROR,
        'AMOUNT_REQUIRED',
        `Explicit non-negative integer amount (transaction.value or amountRaw) is required for "${op}".`,
      );
    }
    const amountRaw = rawAmount ?? '0';
    const summary =
      typeof input.summary === 'string' && input.summary.trim()
        ? input.summary.trim()
        : `CWP ${op} via session ${sessionId}`;

    // Preflight policy & session invariants BEFORE checking signer availability so
    // session mismatches, over-cap denials, and approval escalations report exact CWP codes
    // and never consume budget when the signer or broadcaster is unavailable.
    const preflight = ctx.lockManager.store.evaluateOperation({
      sessionId,
      callerAgentDid: agentDid,
      operation: op,
      amountRaw,
      recipient,
    });
    if (preflight.decision === 'deny') {
      const code = preflight.code ?? 'SESSION_LIMIT_EXCEEDED';
      const isSessionErr =
        code === 'SESSION_NOT_FOUND' ||
        code === 'SESSION_REVOKED' ||
        code === 'SESSION_FROZEN' ||
        code === 'SESSION_EXPIRED' ||
        code === 'SESSION_AGENT_MISMATCH' ||
        code === 'SESSION_OPERATION_DENIED';
      return errResponse(
        isSessionErr ? CWP_EXIT_CODES.SESSION_ERROR : CWP_EXIT_CODES.REJECTED,
        code,
        preflight.reason ?? 'Operation denied by session policy.',
      );
    }
    if (preflight.decision === 'escalate') {
      const escalated = await ctx.lockManager.proposeAgentSpend({
        sessionId,
        callerAgentDid: agentDid,
        operation: op,
        amountRaw,
        recipient,
        summary,
      });
      return {
        exitCode: CWP_EXIT_CODES.REJECTED,
        payload: {
          error: 'APPROVAL_REQUIRED',
          message:
            escalated.status === 'approval_required' || escalated.status === 'denied'
              ? escalated.reason
              : 'Human approval required before signing.',
          ...(escalated.status === 'approval_required' ? { approval: escalated.approval } : {}),
        },
      };
    }

    // Security invariant (v5.0.1): Require a real unlocked signer before authorizing/signing.
    // Never synthesize fake signatures or synthetic local tx hashes!
    if (!ctx.vault || !ctx.vault.getStatus().initialized || ctx.vault.getStatus().locked) {
      return errResponse(
        CWP_EXIT_CODES.NOT_CONNECTED,
        'SIGNER_UNAVAILABLE',
        'Unlocked Concordium vault signer is required for live CWP signing (simulated signatures removed in v5.0.1).',
      );
    }

    if (op === 'send-transaction' && typeof ctx.broadcastTransaction !== 'function') {
      return errResponse(
        CWP_EXIT_CODES.UNSUPPORTED,
        'BROADCAST_UNAVAILABLE',
        'Real chain broadcast adapter is not configured on this CWP provider (synthetic transaction hashes removed in v5.0.1).',
      );
    }

    const proposed = await ctx.lockManager.proposeAgentSpend({
      sessionId,
      callerAgentDid: agentDid,
      operation: op,
      amountRaw,
      recipient,
      summary,
      vault: ctx.vault,
    });

    if (proposed.status === 'denied') {
      return errResponse(CWP_EXIT_CODES.SESSION_ERROR, proposed.code, proposed.reason);
    }
    if (proposed.status === 'approval_required') {
      return {
        exitCode: CWP_EXIT_CODES.REJECTED,
        payload: {
          error: proposed.reason,
          code: 'APPROVAL_REQUIRED',
          approvalId: proposed.approval.approvalId,
          expiresAt: proposed.approval.expiresAt,
          termsDigest: proposed.approval.termsDigest,
        },
      };
    }

    const messageToSign =
      op === 'sign-message'
        ? String(input.message ?? '')
        : JSON.stringify(input.typedData ?? input.transaction ?? { termsDigest: proposed.termsDigest });

    const ch = ctx.vault.requestSigningConfirmation({
      action: 'sign_message',
      summary: `CWP ${op} for ${agentDid}`,
      termsDigest: proposed.termsDigest,
      accountAddress: proposed.session.ownerAddress,
    });
    const signed = await ctx.vault.signMessage({
      message: messageToSign,
      accountAddress: proposed.session.ownerAddress,
      confirmationToken: ch.confirmationToken,
    });
    const signature = JSON.stringify(signed.signature);

    if (op === 'send-transaction') {
      const broadcastRes = await ctx.broadcastTransaction!({
        session: proposed.session,
        transaction: tx,
        recipient,
        amountRaw,
        signature,
        termsDigest: proposed.termsDigest,
        receiptDigest: proposed.receiptDigest,
      });
      if (!broadcastRes?.transactionHash || !broadcastRes.verifiedOnChain) {
        return errResponse(
          CWP_EXIT_CODES.ERROR,
          'SETTLEMENT_UNVERIFIED',
          'Chain broadcast did not return an independently verified finalized transaction hash.',
        );
      }
      return {
        exitCode: CWP_EXIT_CODES.SUCCESS,
        payload: {
          status: 'settled',
          verifiedOnChain: true,
          transactionHash: broadcastRes.transactionHash,
          signature,
          termsDigest: proposed.termsDigest,
          receiptDigest: proposed.receiptDigest,
          agentDid,
          sessionId,
        },
      };
    }
    if (op === 'sign-transaction') {
      return {
        exitCode: CWP_EXIT_CODES.SUCCESS,
        payload: {
          status: 'authorized',
          signedTransaction: signature,
          termsDigest: proposed.termsDigest,
          receiptDigest: proposed.receiptDigest,
          agentDid,
          sessionId,
        },
      };
    }
    return {
      exitCode: CWP_EXIT_CODES.SUCCESS,
      payload: {
        status: 'authorized',
        signature,
        termsDigest: proposed.termsDigest,
        receiptDigest: proposed.receiptDigest,
        agentDid,
        sessionId,
      },
    };
  }

  return errResponse(CWP_EXIT_CODES.UNSUPPORTED, 'UNSUPPORTED_OPERATION', `Unsupported CAIP-397 operation "${op}".`);
}
