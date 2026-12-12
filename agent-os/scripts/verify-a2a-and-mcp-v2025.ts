// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * AO-30C Verification Gate — Google A2A ↔ AgentPassport v2 Gateway &
 * MCP Streamable-HTTP v2025 (`Mcp-Session-Id` lifecycle + fail-closed receipt gating).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  A2A_ENDPOINT_URL_UNSAFE_CODE,
  A2A_RECEIPT_REQUIRED_CODE,
  A2aGovernedClient,
  AgentOsGovernanceBridge,
  GovernedA2aGatewayServer,
  InMemoryMcpUpstream,
  MCP_SESSION_HEADER,
  McpGovernanceProxy,
  validateA2aRemoteUrl,
} from '@agent-os-protocol/governance-bridge';
import {
  computeRequestTermsDigest,
  issueAgentPassport,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';

async function main() {
  console.log('\n=== AO-30C: Google A2A Gateway & MCP Streamable-HTTP v2025 Gate ===');

  // 1. A2A SSRF URL guard
  const badUrl = validateA2aRemoteUrl('https://169.254.169.254');
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.code, A2A_ENDPOINT_URL_UNSAFE_CODE);

  // 2. A2A Gateway discovery, fail-closed mutation refusal, and signed execution
  const issuer = generateKeyPairSync('ed25519');
  const operator = generateKeyPairSync('ed25519');
  const issuerPubPem = issuer.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const operatorPubPem = operator.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const passport = await issueAgentPassport({
    payload: {
      schema: 'agent-os-passport/v2',
      passportId: 'pass-a2a-30c',
      agentDid: 'did:ccd:mainnet:a2a-30c',
      displayName: 'A2A Specialist',
      rootHumanAnchor: 'did:ccd:mainnet:owner-30c',
      rootHumanAnchorKind: 'concordium-account',
      issuerDid: 'did:ccd:mainnet:issuer-30c',
      delegationCeiling: {
        allowedActions: ['deploy.prod', 'status.read'],
        allowedOrigins: ['https://api.example.com'],
        maxDailySpendUsd: 50,
        maxDelegationDepth: 2,
      },
      trackRecord: {
        attestationsMerkleRoot: 'b'.repeat(64),
        verifiedTaskCount: 10,
        refusalCount: 0,
        zeroIncidentStreak: 10,
        deliveryScorePct: 100,
      },
      revocationPointer: 'https://lobby.agent-os-protocol.com/revocations/pass-a2a-30c',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    },
    issuerPrivateKey: issuer.privateKey,
    issuerPublicKey: issuer.publicKey,
  });

  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-30c',
    lobbyId: 'lobby-30c',
    agentId: 'agent-30c',
    trustedPublicKeys: [operatorPubPem],
  });

  const gateway = new GovernedA2aGatewayServer({
    bridge,
    passport,
    name: 'Governed A2A Node',
    description: 'Phase 30 A2A Gateway',
    skills: [
      { id: 'status.read', name: 'Read', description: 'Read-only status', mutating: false },
      { id: 'deploy.prod', name: 'Deploy', description: 'Mutating deploy', mutating: true },
    ],
    executeTask: ({ skillId, input }) => ({ executed: skillId, input }),
  });

  const a2a = await gateway.listen();
  try {
    const client = new A2aGovernedClient({
      allowLoopbackHttp: true,
      passportVerifyOptions: { trustedIssuerPublicKeyPems: [issuerPubPem] },
    });
    const disc = await client.discoverAndVerify(`http://127.0.0.1:${a2a.port}`);
    assert.equal(disc.ok, true);

    // Read-only A2A skill succeeds without receipt
    const readRes = await client.sendTask(`http://127.0.0.1:${a2a.port}`, {
      skillId: 'status.read',
      input: {},
    });
    assert.equal((readRes.result as { state: string }).state, 'completed');

    // Mutating A2A skill refuses fail-closed without DecisionReceipt
    const refused = await client.sendTask(`http://127.0.0.1:${a2a.port}`, {
      skillId: 'deploy.prod',
      input: { release: '4.1.0' },
    });
    assert.equal(((refused.error as { data?: { code?: string } })?.data?.code), A2A_RECEIPT_REQUIRED_CODE);

    // Signed DecisionReceipt unlocks mutating A2A skill
    const termsDigest = computeRequestTermsDigest({
      title: 'A2A task deploy.prod',
      category: 'a2a_task',
      terms: { skillId: 'deploy.prod', input: { release: '4.1.0' } },
    });
    const receipt = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: 'req-a2a-30c',
        decision: 'approved',
        decided_at: new Date().toISOString(),
        terms_digest: termsDigest,
        actor_id: 'did:ccd:mainnet:owner-30c',
        workspace: 'ws-30c',
      },
      { signerId: 'did:ccd:mainnet:owner-30c', privateKey: operator.privateKey, publicKey: operator.publicKey },
    );
    const allowed = await client.sendTask(`http://127.0.0.1:${a2a.port}`, {
      skillId: 'deploy.prod',
      input: { release: '4.1.0' },
      decisionReceipt: receipt,
    });
    assert.equal((allowed.result as { state: string }).state, 'completed');
  } finally {
    await gateway.close();
  }

  // 3. MCP Streamable-HTTP v2025 session creation, resumption & DELETE termination
  const upstream = new InMemoryMcpUpstream((req) => ({
    jsonrpc: '2.0',
    id: req.id ?? null,
    result: req.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {} } : { ok: true },
  }));
  const proxy = new McpGovernanceProxy({
    bridge,
    upstream,
    readOnlyTools: ['status_ping'],
  });
  const srv = await proxy.startHttpServer();
  try {
    const initRes = await fetch(srv.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get(MCP_SESSION_HEADER);
    assert.ok(sid && sid.startsWith('mcp-sess-'), 'Expected Mcp-Session-Id header on initialize');

    // Valid session resumes cleanly
    const resumed = await fetch(srv.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [MCP_SESSION_HEADER]: sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'status_ping', arguments: {} } }),
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.headers.get(MCP_SESSION_HEADER), sid);

    // DELETE terminates session, subsequent reuse returns 404 UNKNOWN_MCP_SESSION
    const delRes = await fetch(srv.url, {
      method: 'DELETE',
      headers: { [MCP_SESSION_HEADER]: sid },
    });
    assert.equal(delRes.status, 204);

    const afterDel = await fetch(srv.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [MCP_SESSION_HEADER]: sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'status_ping', arguments: {} } }),
    });
    assert.equal(afterDel.status, 404);
  } finally {
    await proxy.close();
  }

  console.log('  [PASS] A2A /.well-known/agent.json + AgentPassport v2 + DecisionReceipt gating & MCP Streamable-HTTP v2025 sessions verified');
}

main().catch((err) => {
  console.error('[verify-a2a-and-mcp-v2025] FAILED:', err);
  process.exit(1);
});
