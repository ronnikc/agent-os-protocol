// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI wrapper for `agent-os commerce mcp` — stdio JSON-RPC 2.0 server exposing
 * non-custodial shopping, x402-list discovery, Dual-Rail checkout policy, and
 * Concordium ZKP buyer-eligibility tools directly to Claude Desktop, Claude Code, and Codex.
 */

import { createInterface } from 'node:readline';
import {
  AgentOsCommerceMcpServer,
  buildClientConnectSnippets,
  type JsonRpcRequest,
} from '../../packages/concordium-commerce/src/commerce-mcp-server.js';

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

  const server = new AgentOsCommerceMcpServer(cfg);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const res = await server.handleRequest(req);
      process.stdout.write(`${JSON.stringify(res)}\n`);
    } catch (err) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : String(err) } })}\n`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
