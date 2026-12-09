#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * End-to-end starter demonstrating `@agent-os-protocol/governance-bridge` McpGovernanceProxy
 * wrapping `mock-upstream-mcp.mjs` over stdio with zero modifications to the upstream server.
 */

import { generateKeyPairSync } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgentOsGovernanceBridge,
  McpGovernanceProxy,
  StdioMcpUpstream,
} from '@agent-os-protocol/governance-bridge';
import {
  signDecisionReceiptEd25519,
  verifyComplianceEvidencePack,
  verifyGovernanceAuditBundle,
} from '@agent-os-protocol/protocol-core';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mockServerPath = join(__dirname, 'mock-upstream-mcp.mjs');

async function main() {
  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-demo',
    lobbyId: 'lobby-mcp-demo',
    agentId: 'claude-desktop-agent',
    maxSpendUsd: 50,
  });

  const proxy = new McpGovernanceProxy({
    bridge,
    upstream: new StdioMcpUpstream(process.execPath, [mockServerPath]),
    readOnlyTools: ['get_weather', 'fetch_untrusted_note'],
    paymentTools: ['pay_vendor_invoice'],
  });

  try {
    // 1. Read-only tool passes without requiring human approval
    const weather = await proxy.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_weather', arguments: { city: 'Copenhagen' } },
    });
    console.log('1. Read-only get_weather:', JSON.stringify(weather?.result));

    // 2. Untrusted output with prompt injection + leaked key is defanged & redacted
    const note = await proxy.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'fetch_untrusted_note', arguments: { id: 'note-1' } },
    });
    console.log('2. Sanitized untrusted note:', JSON.stringify(note?.result));

    // 3. Mutating tool without DecisionReceipt fails closed (-32001 APPROVAL_REQUIRED)
    const denied = await proxy.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'deploy_release', arguments: { service: 'api', tag: 'v2.6.0' } },
    });
    console.log('3. Unapproved deploy_release refused:', denied?.error?.code, denied?.error?.data?.code);

    // 4. Sign a human Ed25519 DecisionReceipt bound to exact termsDigest and retry
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const receipt = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: denied.error.data.requestId,
        lobby_id: bridge.lobbyId,
        agent_id: bridge.agentId,
        decision: 'approved',
        decided_by: 'operator:demo',
        terms_digest: denied.error.data.termsDigest,
        decided_at: new Date().toISOString(),
      },
      { privateKey, publicKey, signerId: 'operator:demo' },
    );

    const approved = await proxy.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'deploy_release',
        arguments: { service: 'api', tag: 'v2.6.0' },
        _meta: { decisionReceipt: receipt },
      },
    });
    console.log('4. Approved deploy_release:', JSON.stringify(approved?.result));

    // 5. Export & offline-verify tamper-evident audit + Compliance Evidence Pack
    const { auditBundle, compliancePack } = bridge.exportAuditAndCompliance('all');
    const auditCheck = verifyGovernanceAuditBundle(auditBundle);
    const packCheck = verifyComplianceEvidencePack(compliancePack);
    console.log('5. Offline verification:', {
      auditValid: auditCheck.valid,
      complianceValid: packCheck.valid,
      evidencedControls: packCheck.evidencedControls,
    });
  } finally {
    await proxy.close();
  }
}

void main();
