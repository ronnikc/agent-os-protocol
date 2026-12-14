// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI Entrypoint for `agent-os wallet mcp` (stdio JSON-RPC 2.0 MCP server)
 * and `agent-os wallet providers [--json]` (CAIP-397 CLI Wallet Protocol discovery).
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  AgentWalletLockManager,
  AgentWalletMcpServer,
  discoverCwpProviders,
  type JsonRpcRequest,
} from '@agent-os-protocol/local-wallet';

async function runProviders(asJson: boolean): Promise<void> {
  const providers = await discoverCwpProviders();
  if (asJson) {
    console.log(JSON.stringify({ ok: true, providers }, null, 2));
    return;
  }
  console.log('\nAgent OS Protocol — CAIP-397 CLI Wallet Providers (CWP)\n');
  if (providers.length === 0) {
    console.log('  No wallet-* providers found on PATH.');
    console.log('  Install @walletconnect/cli-sdk (`wallet-walletconnect`) or add `wallet-agent-os` to PATH.\n');
    return;
  }
  for (const p of providers) {
    const status = p.info
      ? `v${p.info.version} | chains=[${p.info.chains.join(', ')}] | caps=[${p.info.capabilities.join(', ')}]`
      : `error: ${p.error ?? 'unavailable'}`;
    console.log(`  - ${p.shortName.padEnd(16)} (${p.binary}) -> ${status}`);
  }
  console.log('');
}

async function runMcpStdio(): Promise<void> {
  const sessionsDir =
    process.env.AGENT_OS_CWP_SESSIONS_DIR ||
    join(homedir(), '.config', 'wallet', 'agent-os-sessions');
  const lockManager = new AgentWalletLockManager({ sessionsDir });
  const server = new AgentWalletMcpServer({ lockManager });

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const res = await server.handleJsonRpc(req);
      process.stdout.write(JSON.stringify(res) + '\n');
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }) + '\n',
      );
    }
  }
}

async function main(): Promise<void> {
  const [sub, ...rest] = process.argv.slice(2);
  if (sub === 'providers') {
    await runProviders(rest.includes('--json'));
    return;
  }
  if (sub === 'mcp') {
    await runMcpStdio();
    return;
  }
  console.log('Usage: agent-os wallet <providers [--json] | mcp | statement ...>');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
