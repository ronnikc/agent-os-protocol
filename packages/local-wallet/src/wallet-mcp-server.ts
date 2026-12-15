// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Non-Custodial Agent Wallet MCP Server (`@agent-os-protocol/local-wallet`, Phase 33 / AO-33D).
 *
 * Exposes safe, non-custodial JSON-RPC 2.0 MCP tools so AI clients (Claude, Claude Code,
 * Cursor, OpenClaw, or Agent OS agents) can inspect wallet status, discover CAIP-397
 * WalletConnect providers, propose capped spends, and manage human-approval tickets
 * WITHOUT ever seeing raw private keys or bypassing `VOICE_CANNOT_SIGN`.
 */

import { AgentWalletLockManager } from './agent-wallet-lock.js';
import { discoverCwpProviders } from './cwp-protocol.js';
import type { LocalConcordiumVault } from './vault.js';
import type { WalletConnectPairingBridge } from './walletconnect-bridge.js';

export interface WalletMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const AGENT_WALLET_MCP_TOOLS: WalletMcpToolDefinition[] = [
  {
    name: 'wallet_status',
    description:
      'Inspect non-custodial Concordium identity vault status, linked WalletConnect CAIP-397 providers, active agent wallet sessions, and pending human spend approvals. Never exposes private keys or seeds.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'wallet_list_providers',
    description:
      'Discover CAIP-397 CLI Wallet Protocol (`wallet-*`) providers on PATH (such as `wallet-walletconnect`, `wallet-companion`, and `wallet-agent-os`).',
    inputSchema: {
      type: 'object',
      properties: { searchDirs: { type: 'array', items: { type: 'string' } } },
      additionalProperties: false,
    },
  },
  {
    name: 'wallet_list_agent_sessions',
    description:
      'List all agent-locked wallet sessions, daily spend remaining, allowlisted recipients, and pending 5-minute approval tickets.',
    inputSchema: {
      type: 'object',
      properties: {
        agentDid: { type: 'string' },
        activeOnly: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wallet_propose_spend',
    description:
      'Propose a governed payment or signing action bound to a locked agent wallet session. Amounts <= autoApproveMaxRaw execute autonomously with a DecisionReceipt; amounts above autoApproveMaxRaw return a 5-minute expiring human approval ticket.',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'callerAgentDid', 'amountRaw', 'summary'],
      properties: {
        sessionId: { type: 'string' },
        callerAgentDid: { type: 'string' },
        operation: { type: 'string' },
        amountRaw: { type: 'string' },
        recipient: { type: 'string' },
        summary: { type: 'string' },
        inputSource: { type: 'string', description: 'Origin channel; voice channels are rejected fail-closed.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wallet_approve_spend',
    description:
      'Approve or reject a pending 5-minute human spend approval ticket. Blocked fail-closed when invoked from voice channels (`VOICE_CANNOT_SIGN`).',
    inputSchema: {
      type: 'object',
      required: ['approvalId', 'decision'],
      properties: {
        approvalId: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'reject'] },
        confirmationToken: { type: 'string' },
        inputSource: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wallet_revoke_session',
    description:
      'Immediately revoke (and optionally generate a sweep/drain plan back to the human owner wallet for) an agent wallet session.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        reason: { type: 'string' },
        drain: { type: 'boolean' },
        destinationAddress: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
];

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class AgentWalletMcpServer {
  readonly lockManager: AgentWalletLockManager;
  private readonly vault?: LocalConcordiumVault;
  private readonly wcBridge?: WalletConnectPairingBridge;

  constructor(deps: {
    lockManager: AgentWalletLockManager;
    vault?: LocalConcordiumVault;
    wcBridge?: WalletConnectPairingBridge;
  }) {
    this.lockManager = deps.lockManager;
    this.vault = deps.vault;
    this.wcBridge = deps.wcBridge;
  }

  async handleJsonRpc(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = req.id ?? null;
    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          serverInfo: { name: 'agent-os-wallet-mcp', version: '4.6.0' },
          capabilities: { tools: {} },
        },
      };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: AGENT_WALLET_MCP_TOOLS },
      };
    }

    if (req.method === 'tools/call') {
      const name = String(req.params?.name ?? '');
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await this.invokeTool(name, args);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
            isError: result.ok === false,
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : 'Wallet MCP tool error',
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  private async invokeTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (name === 'wallet_status') {
      const sessions = this.lockManager.store.listSessions();
      const pendingApprovals = this.lockManager.listPendingApprovals();
      return {
        ok: true,
        vault: this.vault ? this.vault.getStatus() : { initialized: false, locked: true },
        walletConnect: this.wcBridge ? this.wcBridge.getStatus() : { configured: false, paired: false },
        activeSessionsCount: sessions.filter((s) => !s.revoked && !s.frozen).length,
        totalSessionsCount: sessions.length,
        pendingApprovalsCount: pendingApprovals.length,
      };
    }

    if (name === 'wallet_list_providers') {
      const searchDirs = Array.isArray(args.searchDirs) ? args.searchDirs.map(String) : undefined;
      const providers = await discoverCwpProviders({ searchDirs });
      return { ok: true, providers };
    }

    if (name === 'wallet_list_agent_sessions') {
      const sessions = this.lockManager.store.listSessions({
        agentDid: typeof args.agentDid === 'string' ? args.agentDid : undefined,
        activeOnly: Boolean(args.activeOnly),
      });
      const pendingApprovals = this.lockManager.listPendingApprovals();
      return { ok: true, sessions, pendingApprovals };
    }

    if (name === 'wallet_propose_spend') {
      const source = String(args.inputSource ?? '').toLowerCase();
      if (source === 'voice' || source.includes('voice')) {
        return {
          ok: false,
          code: 'VOICE_CANNOT_SIGN',
          error: 'Voice input cannot initiate or approve wallet spend operations (VOICE_CANNOT_SIGN).',
        };
      }
      const res = await this.lockManager.proposeAgentSpend({
        sessionId: String(args.sessionId ?? ''),
        callerAgentDid: String(args.callerAgentDid ?? ''),
        operation: typeof args.operation === 'string' ? args.operation : 'send-transaction',
        amountRaw: String(args.amountRaw ?? '0'),
        recipient: typeof args.recipient === 'string' ? args.recipient : undefined,
        summary: String(args.summary ?? ''),
        vault: this.vault,
      });
      return { ok: res.status !== 'denied', ...res };
    }

    if (name === 'wallet_approve_spend') {
      const source = String(args.inputSource ?? '').toLowerCase();
      if (source === 'voice' || source.includes('voice')) {
        return {
          ok: false,
          code: 'VOICE_CANNOT_SIGN',
          error: 'Voice input cannot approve wallet spend tickets (VOICE_CANNOT_SIGN).',
        };
      }
      const decision = args.decision === 'reject' ? 'reject' : 'approve';
      const res = await this.lockManager.resolveSpendApproval({
        approvalId: String(args.approvalId ?? ''),
        decision,
        confirmationToken: typeof args.confirmationToken === 'string' ? args.confirmationToken : undefined,
        vault: this.vault,
      });
      return res as Record<string, unknown>;
    }

    if (name === 'wallet_revoke_session') {
      const sessionId = String(args.sessionId ?? '');
      if (args.drain) {
        const res = this.lockManager.store.drainAndRevokeSession(
          sessionId,
          typeof args.destinationAddress === 'string' ? args.destinationAddress : undefined,
        );
        return { ok: true, ...res };
      }
      const session = this.lockManager.store.revokeSession(
        sessionId,
        typeof args.reason === 'string' ? args.reason : 'Revoked via Wallet MCP',
      );
      return { ok: true, session };
    }

    return { ok: false, code: 'UNKNOWN_TOOL', error: `Unknown wallet MCP tool "${name}".` };
  }
}
