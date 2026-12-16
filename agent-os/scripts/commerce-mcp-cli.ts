// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI wrapper for `agent-os commerce mcp` — stdio JSON-RPC 2.0 server exposing
 * non-custodial shopping, x402-list discovery, Dual-Rail checkout policy, and
 * Concordium ZKP buyer-eligibility tools directly to Claude Desktop, Claude Code, and Codex.
 *
 * Pairing & Single-Authority Invariants (v5.0.0):
 *  - When paired via `~/.agent-os/paired-devices/<profile>.json` (`AGENT_OS_PAIRED_PROFILE`),
 *    connects directly to the single remote Lobby `RemoteSpendControlAuthority` using the scoped
 *    device token (`aosdev_...`) stored strictly in `0o600` OS storage — zero secrets in MCP JSON!
 *  - When paired locally via `AGENT_OS_BUDGET_ID`, binds to the shared transactional
 *    `AuthoritativeOrderEngine` ledger (`~/.agent-os/spend-control-orders.sqlite`).
 *  - Advertises 6 read-only tools when unpaired, and all 10 governed tools (including
 *    `check_agent_allowance`, `check_approval_status`, `get_order_status`, `pay_x402_service`)
 *    ONLY when paired with a verified budget and payer!
 *  - Never exposes private keys, device tokens, or raw private delivery tokens to the model.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  AgentOsCommerceMcpServer,
  AuthoritativeOrderEngine,
  ConcordiumAutonomousPayer,
  LocalSpendControlAuthority,
  RemoteSpendControlAuthority,
  buildClientConnectSnippets,
  createConcordiumLivePayerTransport,
  type JsonRpcRequest,
  type SpendControlAuthority,
} from '../../packages/concordium-commerce/src/index.js';

interface StoredPairedProfile {
  schema: 'agent-os-paired-device/v1';
  profileName: string;
  lobbyOrigin: string;
  deviceId: string;
  deviceToken: string;
  deviceKeyPath?: string;
  devicePrivateKeyHex?: string;
  ownerDid: string;
  agentDid: string;
  budgetId: string;
  network: string;
  fundingSource: 'dedicated_payer' | 'hosted_balance';
  payerAddress: string;
}

function loadPairedProfile(): { profile: StoredPairedProfile; devicePrivateKeyHex?: string } | null {
  const explicitPath = (process.env.AGENT_OS_PAIRED_PROFILE_PATH || '').trim();
  const profileName = (process.env.AGENT_OS_PAIRED_PROFILE || '').trim();
  const candidatePath =
    explicitPath || (profileName ? join(homedir(), '.agent-os', 'paired-devices', `${profileName}.json`) : '');
  if (!candidatePath || !existsSync(candidatePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(candidatePath, 'utf8')) as StoredPairedProfile;
    if (parsed?.schema === 'agent-os-paired-device/v1' && parsed.budgetId && parsed.deviceToken && parsed.lobbyOrigin) {
      let devicePrivateKeyHex = parsed.devicePrivateKeyHex?.trim() || undefined;
      const sidecarKeyPath = parsed.deviceKeyPath || candidatePath.replace(/\.json$/i, '.key');
      if (!devicePrivateKeyHex && existsSync(sidecarKeyPath)) {
        devicePrivateKeyHex = readFileSync(sidecarKeyPath, 'utf8').trim() || undefined;
      }
      return { profile: parsed, devicePrivateKeyHex };
    }
  } catch {
    // Fail closed to read-only unpaired mode if profile is unreadable
  }
  return null;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0] || 'mcp';
  const loadedPaired = loadPairedProfile();
  const pairedProfile = loadedPaired?.profile ?? null;
  const devicePrivateKeyHex = loadedPaired?.devicePrivateKeyHex;

  const cfg = {
    agentName: process.env.AGENT_OS_AGENT_NAME || 'Personal Shopping Agent',
    agentSlug: process.env.AGENT_OS_AGENT_SLUG || 'personal-shopping-agent',
    agentDid: pairedProfile?.agentDid || process.env.AGENT_OS_AGENT_DID || 'did:ccd:mainnet:agent:personal-shopping-agent',
    ownerDid: pairedProfile?.ownerDid || process.env.AGENT_OS_OWNER_DID || 'did:ccd:mainnet:owner',
    // v5.0.0: Never default to paid limits; start in Browse Only (0) unless explicitly configured.
    maxPerPaymentUsd: Number(process.env.AGENT_OS_MAX_PER_TX_USD ?? 0),
    maxPerDayUsd: Number(process.env.AGENT_OS_MAX_PER_DAY_USD ?? 0),
    autoApproveMaxUsd: Number(process.env.AGENT_OS_AUTO_APPROVE_USD ?? 0),
    allowedSellers: (process.env.AGENT_OS_ALLOWED_SELLERS || '').split(',').map((s) => s.trim()).filter(Boolean),
    connectedChains: (pairedProfile?.network || process.env.AGENT_OS_CONNECTED_CHAINS || 'ccd:mainnet,eip155:8453')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };

  if (sub === 'connect') {
    console.log(JSON.stringify(buildClientConnectSnippets(cfg), null, 2));
    return;
  }

  const boundBudgetId = pairedProfile?.budgetId || (process.env.AGENT_OS_BUDGET_ID || '').trim() || undefined;
  const persistPath =
    (process.env.AGENT_OS_ORDER_ENGINE_PATH || '').trim() ||
    join(homedir(), '.agent-os', 'spend-control-orders.sqlite');
  const lobbyOrigin = (
    pairedProfile?.lobbyOrigin ||
    process.env.AGENT_OS_LOBBY_URL ||
    'https://lobby.agent-os-protocol.com'
  ).replace(/\/+$/, '');
  const payerKey = (process.env.AGENT_OS_DEDICATED_PAYER_KEY_HEX || '').trim();

  let localEngine: AuthoritativeOrderEngine | undefined;
  let authority: SpendControlAuthority | undefined;
  let remoteAuthority: RemoteSpendControlAuthority | undefined;
  let autonomousPayer: ConcordiumAutonomousPayer | undefined;

  if (pairedProfile) {
    remoteAuthority = new RemoteSpendControlAuthority({
      lobbyOrigin: pairedProfile.lobbyOrigin,
      bearerToken: pairedProfile.deviceToken,
      devicePrivateKeyHex,
    });
    authority = remoteAuthority;
    if (pairedProfile.fundingSource === 'dedicated_payer' && payerKey) {
      const transport = createConcordiumLivePayerTransport({ payerPrivateKeyHex: payerKey });
      autonomousPayer = new ConcordiumAutonomousPayer({
        authority,
        transport,
        defaultLobbyOrigin: lobbyOrigin,
      });
    }
  } else if (boundBudgetId) {
    localEngine = new AuthoritativeOrderEngine({ persistPath });
    authority = new LocalSpendControlAuthority(localEngine);
    if (payerKey) {
      const transport = createConcordiumLivePayerTransport({ payerPrivateKeyHex: payerKey });
      autonomousPayer = new ConcordiumAutonomousPayer({
        authority,
        transport,
        defaultLobbyOrigin: lobbyOrigin,
      });
    }
  }

  const server = new AgentOsCommerceMcpServer(cfg, {
    marketplaceOrigin: lobbyOrigin,
    authority,
    orderEngine: localEngine,
    autonomousPayer,
    hostedExecutor:
      remoteAuthority && pairedProfile?.fundingSource === 'hosted_balance'
        ? (inp) => remoteAuthority!.executeHostedOrder(inp)
        : undefined,
    budgetId: boundBudgetId,
    connectorId: pairedProfile ? `paired:${pairedProfile.deviceId}` : process.env.AGENT_OS_CONNECTOR_ID || 'agent-os-commerce-mcp-stdio',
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
    localEngine?.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
