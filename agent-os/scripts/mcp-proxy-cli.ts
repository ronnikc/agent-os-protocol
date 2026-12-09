#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI entrypoint for `agent-os mcp-proxy` (Phase 18 Sprint 18.0.0 / AO-18A).
 *
 * Wraps any existing stdio or Streamable-HTTP MCP server with Agent OS Protocol's
 * default-deny DecisionReceipt mutation gating, PolicyRuleSet preflight, spend caps,
 * InboundPromptFirewall output sanitization, and offline `.agent-os-audit.json` recording.
 *
 * Usage:
 *   agent-os mcp-proxy --read-only get_weather,list_files -- node my-mcp-server.js
 *   agent-os mcp-proxy --upstream-http http://127.0.0.1:9000/mcp --port 8787 --read-only search
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AgentOsGovernanceBridge,
  HttpMcpUpstream,
  McpGovernanceProxy,
  StdioMcpUpstream,
  type McpProxyPolicyRuleSet,
  type McpUpstreamTransport,
} from '@agent-os-protocol/governance-bridge';

function printHelp(): void {
  process.stderr.write(
    [
      'Agent OS Protocol — Zero-Code MCP Governance Proxy (agent-os mcp-proxy)',
      '',
      'Usage:',
      '  agent-os mcp-proxy [options] -- <upstream-command> [upstream-args...]',
      '  agent-os mcp-proxy --upstream-http <url> [options]',
      '',
      'Options:',
      '  --read-only <a,b>        Comma-separated allowlist of read-only MCP tool names (default: none — all mutating)',
      '  --payment-tools <a,b>    Comma-separated MCP tool names treated as payment tools',
      '  --policy <file.json>     Path to a PolicyRuleSet JSON file',
      '  --max-spend-usd <num>    Max USD spend cap per tool call (default: 100)',
      '  --firewall-mode <mode>   sanitize (default) | block',
      '  --audit-out <file.json>  Write tamper-evident .agent-os-audit.json after tool calls',
      '  --upstream-http <url>    Forward to a Streamable-HTTP upstream MCP URL instead of stdio child',
      '  --port <num>             Serve proxy over loopback HTTP (POST /mcp) instead of stdio',
      '  --host <addr>            HTTP bind host (default: 127.0.0.1)',
      '  --org <id>               Organization ID for audit metadata (default: local-org)',
      '  --lobby <id>             Lobby ID for audit metadata (default: mcp-proxy)',
      '  --agent <id>             Agent ID for audit metadata (default: external-mcp-client)',
      '  -h, --help               Show this help message',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }

  const sepIdx = argv.indexOf('--');
  const flagArgs = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv;
  const upstreamCmdArgs = sepIdx >= 0 ? argv.slice(sepIdx + 1) : [];

  let readOnlyTools: string[] = [];
  let paymentTools: string[] = [];
  let policyPath: string | undefined;
  let maxSpendUsd = 100;
  let firewallMode: 'sanitize' | 'block' = 'sanitize';
  let auditOutputPath: string | undefined;
  let upstreamHttpUrl: string | undefined;
  let listenPort: number | undefined;
  let listenHost = '127.0.0.1';
  let orgId = 'local-org';
  let lobbyId = 'mcp-proxy';
  let agentId = 'external-mcp-client';

  for (let i = 0; i < flagArgs.length; i++) {
    const flag = flagArgs[i];
    const next = () => flagArgs[++i] ?? '';
    switch (flag) {
      case '--read-only':
        readOnlyTools = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--payment-tools':
        paymentTools = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--policy':
        policyPath = next();
        break;
      case '--max-spend-usd': {
        const parsed = Number(next());
        if (Number.isFinite(parsed) && parsed >= 0) maxSpendUsd = parsed;
        break;
      }
      case '--firewall-mode': {
        const mode = next();
        if (mode === 'block' || mode === 'sanitize') firewallMode = mode;
        break;
      }
      case '--audit-out':
        auditOutputPath = resolve(next());
        break;
      case '--upstream-http':
        upstreamHttpUrl = next();
        break;
      case '--port': {
        const p = Number(next());
        if (Number.isInteger(p) && p >= 0 && p <= 65535) listenPort = p;
        break;
      }
      case '--host':
        listenHost = next() || '127.0.0.1';
        break;
      case '--org':
        orgId = next() || orgId;
        break;
      case '--lobby':
        lobbyId = next() || lobbyId;
        break;
      case '--agent':
        agentId = next() || agentId;
        break;
      default:
        process.stderr.write(`Unknown option: ${flag}\n`);
        printHelp();
        process.exit(1);
    }
  }

  let upstream: McpUpstreamTransport;
  if (upstreamHttpUrl) {
    upstream = new HttpMcpUpstream(upstreamHttpUrl);
  } else if (upstreamCmdArgs.length > 0) {
    upstream = new StdioMcpUpstream(upstreamCmdArgs[0], upstreamCmdArgs.slice(1));
  } else {
    process.stderr.write('Error: specify either --upstream-http <url> or -- <upstream-command> [args...].\n');
    printHelp();
    process.exit(1);
  }

  let policyRuleSet: McpProxyPolicyRuleSet | undefined;
  if (policyPath) {
    policyRuleSet = JSON.parse(readFileSync(resolve(policyPath), 'utf8')) as McpProxyPolicyRuleSet;
  }

  const bridge = new AgentOsGovernanceBridge({
    organizationId: orgId,
    lobbyId,
    agentId,
    maxSpendUsd,
  });

  const proxy = new McpGovernanceProxy({
    bridge,
    upstream,
    readOnlyTools,
    paymentTools,
    policyRuleSet,
    firewallMode,
    auditOutputPath,
  });

  const shutdown = () => {
    void proxy.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (listenPort !== undefined) {
    const started = await proxy.startHttpServer({ host: listenHost, port: listenPort });
    process.stderr.write(`[agent-os mcp-proxy] listening on ${started.url} (readOnly=${readOnlyTools.join(',') || 'none'})\n`);
  } else {
    proxy.serveStdio(process.stdin, process.stdout);
  }
}

void main().catch((err: unknown) => {
  process.stderr.write(`[agent-os mcp-proxy] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
