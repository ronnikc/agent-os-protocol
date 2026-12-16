// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI wrapper for `agent-os commerce mcp` — stdio JSON-RPC 2.0 server exposing
 * non-custodial shopping, x402-list discovery, Dual-Rail checkout policy, and
 * Concordium ZKP buyer-eligibility tools directly to Claude Desktop, Claude Code, and Codex.
 *
 * When paired (`AGENT_OS_BUDGET_ID` set), binds to the exact same shared SQLite WAL
 * `AuthoritativeOrderEngine` ledger (`~/.agent-os/spend-control-orders.sqlite`) as
 * `agent-os pay`, enabling paired `check_agent_allowance`, `pay_x402_service`,
 * `check_approval_status`, and `get_order_status` without exposing keys or raw delivery tokens
 * to the model. When unpaired, remains strictly read-only.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  AgentOsCommerceMcpServer,
  AuthoritativeOrderEngine,
  ConcordiumAutonomousPayer,
  buildClientConnectSnippets,
  createConcordiumLivePayerTransport,
  type JsonRpcRequest,
} from '../../packages/concordium-commerce/src/index.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0] || 'mcp';

  const cfg = {
    agentName: process.env.AGENT_OS_AGENT_NAME || 'Personal Shopping Agent',
    agentSlug: process.env.AGENT_OS_AGENT_SLUG || 'personal-shopping-agent',
    agentDid: process.env.AGENT_OS_AGENT_DID || 'did:ccd:mainnet:agent:personal-shopping-agent',
    ownerDid: process.env.AGENT_OS_OWNER_DID || 'did:ccd:mainnet:owner',
    // v5.0.0: Never default to paid limits; start in Browse Only (0) unless explicitly configured.
    maxPerPaymentUsd: Number(process.env.AGENT_OS_MAX_PER_TX_USD ?? 0),
    maxPerDayUsd: Number(process.env.AGENT_OS_MAX_PER_DAY_USD ?? 0),
    autoApproveMaxUsd: Number(process.env.AGENT_OS_AUTO_APPROVE_USD ?? 0),
    allowedSellers: (process.env.AGENT_OS_ALLOWED_SELLERS || '').split(',').map((s) => s.trim()).filter(Boolean),
    connectedChains: (process.env.AGENT_OS_CONNECTED_CHAINS || 'ccd:mainnet,eip155:8453').split(',').map((s) => s.trim()).filter(Boolean),
  };

  if (sub === 'connect') {
    console.log(JSON.stringify(buildClientConnectSnippets(cfg), null, 2));
    return;
  }

  const boundBudgetId = (process.env.AGENT_OS_BUDGET_ID || '').trim() || undefined;
  const persistPath =
    (process.env.AGENT_OS_ORDER_ENGINE_PATH || '').trim() ||
    join(homedir(), '.agent-os', 'spend-control-orders.sqlite');
  const lobbyOrigin = (process.env.AGENT_OS_LOBBY_URL || 'https://lobby.agent-os-protocol.com').replace(/\/+$/, '');
  const payerKey = (process.env.AGENT_OS_DEDICATED_PAYER_KEY_HEX || '').trim();

  let orderEngine: AuthoritativeOrderEngine | undefined;
  let autonomousPayer: ConcordiumAutonomousPayer | undefined;
  if (boundBudgetId) {
    orderEngine = new AuthoritativeOrderEngine({ persistPath });
    if (payerKey) {
      const transport = createConcordiumLivePayerTransport({ payerPrivateKeyHex: payerKey });
      autonomousPayer = new ConcordiumAutonomousPayer({
        orderEngine,
        transport,
        defaultLobbyOrigin: lobbyOrigin,
      });
    }
  }

  const server = new AgentOsCommerceMcpServer(cfg, {
    marketplaceOrigin: lobbyOrigin,
    orderEngine,
    autonomousPayer,
    boundBudgetId,
    connectorId: process.env.AGENT_OS_CONNECTOR_ID || 'agent-os-commerce-mcp-stdio',
  });

  try {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        const res = await server.handleRequest(req);
        process.stdout.write(`${JSON.stringify(res)}\n`);
      } catch (err) {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : String(err) } })}\n`,
        );
      }
    }
  } finally {
    orderEngine?.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
