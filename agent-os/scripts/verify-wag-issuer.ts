// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 23.1.0 (`AO-23B`) Verification Gate:
 * Agent OS WAG Issuer (`/.well-known/jwks.json`), Keyless MCP `ext-auth` Client & `doctor --wag`
 *
 * Proves deterministically offline:
 *  1. `AgentOsWagIssuerService` serves public JWKS (zero private keys), mints short-lived
 *     `oauth-wag+jwt` bound to `agentDid` + `delegation_digest`, and rotates keys seamlessly.
 *  2. `WagKeylessMcpClient` discovers remote `McpGovernanceProxy` via RFC 8414, exchanges
 *     WAG assertion keyless, caches Bearer token across calls, propagates `delegationDigest`,
 *     and still enforces human `DecisionReceipt` on mutating tool calls.
 *  3. `discoverRemoteWagServer` blocks SSRF cloud metadata URLs (`WAG_SSRF_BLOCKED`) and
 *     `agent-os/scripts/wag-doctor-cli.ts --wag` exits 0 on valid WAG server JSON.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import {
  WAG_ERROR_CODES,
  buildDecisionReceiptPayload,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  AgentOsGovernanceBridge,
  AgentOsWagIssuerService,
  InMemoryMcpUpstream,
  McpGovernanceProxy,
  WagKeylessMcpClient,
  WagTokenEndpointService,
  discoverRemoteWagServer,
} from '@agent-os-protocol/governance-bridge';

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function main(): Promise<void> {
  console.log('\nSprint 23.1.0 — Agent OS WAG Issuer & Keyless MCP Client (AO-23B)\n');

  const humanKey = generateKeyPairSync('ed25519');

  // Start Agent OS WAG Issuer JWKS server on ephemeral loopback port
  let issuerService = new AgentOsWagIssuerService({ issuer: 'http://127.0.0.1:1' });
  const startedIssuer = await issuerService.startHttpServer({ host: '127.0.0.1', port: 0 });
  await issuerService.close();

  // Re-bind with exact canonical issuer URL matching its bound port
  issuerService = new AgentOsWagIssuerService({
    issuer: `http://127.0.0.1:${startedIssuer.port}`,
    algorithm: 'EdDSA',
  });
  const liveIssuer = await issuerService.startHttpServer({ host: '127.0.0.1', port: startedIssuer.port });

  let proxy: McpGovernanceProxy | undefined;
  try {
    const bridge = new AgentOsGovernanceBridge({
      organizationId: 'org-wag-issuer',
      lobbyId: 'lobby-wag-issuer',
      agentId: 'remote-mcp-gateway',
    });
    const upstream = new InMemoryMcpUpstream((req) => {
      const p = (req.params ?? {}) as { name?: string };
      return {
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: { content: [{ type: 'text', text: `keyless_ok:${p.name}` }] },
      };
    });

    // Reserve port via initial ephemeral start, then configure exact resource/issuer URLs
    const tempProxy = new McpGovernanceProxy({ bridge, upstream });
    const tempStart = await tempProxy.startHttpServer({ host: '127.0.0.1', port: 0 });
    const mcpPort = tempStart.port;
    await tempProxy.close();

    const mcpBase = `http://127.0.0.1:${mcpPort}`;
    const mcpResource = `${mcpBase}/mcp`;
    const wagEndpoint = new WagTokenEndpointService({
      issuer: mcpBase,
      allowedResources: [mcpResource],
      trustedIssuers: [{ issuer: liveIssuer.baseUrl, allowedScopes: ['mcp:read', 'mcp:write'] }],
      allowedScopes: ['mcp:read', 'mcp:write'],
      allowLoopback: true,
    });

    proxy = new McpGovernanceProxy({
      bridge,
      upstream,
      readOnlyTools: ['query_metrics'],
      wagTokenEndpoint: wagEndpoint,
      requireWagAuth: true,
      wagResourceUri: mcpResource,
    });
    await proxy.startHttpServer({ host: '127.0.0.1', port: mcpPort });

    await check('1. AgentOsWagIssuerService serves public-only JWKS and supports online key rotation', async () => {
      const res1 = await fetch(`${liveIssuer.baseUrl}/.well-known/jwks.json`);
      assert.equal(res1.status, 200);
      const jwks1 = (await res1.json()) as { keys: Array<Record<string, unknown>> };
      assert.equal(jwks1.keys.length, 1);
      // Ensure zero private key material ("d" parameter) is ever exposed
      assert.equal(jwks1.keys[0]!['d'], undefined);

      // Rotate key to ES256 and confirm both keys are published for zero-downtime rollover
      const rotated = issuerService.rotateKey('ES256');
      assert.equal(rotated.alg, 'ES256');
      const res2 = await fetch(`${liveIssuer.baseUrl}/.well-known/jwks.json`);
      const jwks2 = (await res2.json()) as { keys: Array<Record<string, unknown>> };
      assert.equal(jwks2.keys.length, 2);
      assert.equal(jwks2.keys[1]!['d'], undefined);
      assert.equal(jwks2.keys[1]!['alg'], 'ES256');
    });

    await check('2. WagKeylessMcpClient discovers RFC 8414, exchanges WAG keyless, caches token & propagates delegationDigest', async () => {
      const delegationDigest = 'd'.repeat(64);
      const client = new WagKeylessMcpClient({
        issuerService,
        agentDid: 'did:ccd:mainnet:agent:5729',
        tenant: 'ten_agent_os',
        defaultScope: 'mcp:read mcp:write',
        delegationDigest,
        allowLoopback: true,
      });

      // First call triggers RFC 8414 discovery + RFC 7523 token exchange
      const call1 = await client.callTool({
        mcpUrl: mcpResource,
        toolName: 'query_metrics',
        arguments: { service: 'payments' },
      });
      assert.equal(call1.error, undefined);
      const gov1 = (call1.result as { _agentOsGovernance?: { workloadIdentity?: { subject: string; delegationDigest?: string } } })
        ?._agentOsGovernance;
      assert.equal(gov1?.workloadIdentity?.subject, 'did:ccd:mainnet:agent:5729');
      assert.equal(gov1?.workloadIdentity?.delegationDigest, delegationDigest);
      assert.equal(client.getStats().tokenExchanges, 1);

      // Second call reuses cached audience-restricted Bearer token (no redundant exchange!)
      const call2 = await client.callTool({
        mcpUrl: mcpResource,
        toolName: 'query_metrics',
        arguments: { service: 'billing' },
      });
      assert.equal(call2.error, undefined);
      assert.equal(client.getStats().tokenExchanges, 1);

      // Mutating tool call still fails closed without human DecisionReceipt
      const mutBlocked = await client.callTool({
        mcpUrl: mcpResource,
        toolName: 'restart_cluster',
        arguments: { cluster: 'eu-west' },
      });
      assert.equal(mutBlocked.error?.code, -32001);
      const termsDigest = (mutBlocked.error?.data as { termsDigest?: string })?.termsDigest;
      assert.ok(termsDigest && termsDigest.length === 64);

      // With human-signed Ed25519 DecisionReceipt, mutating tool succeeds keyless!
      const receipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-keyless-mut-1',
          lobby_id: 'lobby-wag-issuer',
          decision: 'approved',
          agent_id: 'remote-mcp-gateway',
          terms_digest: termsDigest,
          decided_by: 'did:ccd:mainnet:cred:ops-lead',
          decided_at: new Date().toISOString(),
        }),
        { privateKey: humanKey.privateKey, publicKey: humanKey.publicKey, signerId: 'did:ccd:mainnet:cred:ops-lead' },
      );
      const mutAllowed = await client.callTool({
        mcpUrl: mcpResource,
        toolName: 'restart_cluster',
        arguments: { cluster: 'eu-west' },
        decisionReceipt: receipt,
      });
      assert.equal(mutAllowed.error, undefined);
      const govMut = (mutAllowed.result as { _agentOsGovernance?: { receiptDigest?: string } })?._agentOsGovernance;
      assert.equal(govMut?.receiptDigest, receipt.payload_digest);
    });

    await check('3. SSRF guard blocks metadata discovery & wag-doctor-cli inspects live WAG server', async () => {
      const ssrf = await discoverRemoteWagServer('http://169.254.169.254/latest/meta-data');
      assert.equal(ssrf.ok, false);
      assert.equal(ssrf.code, WAG_ERROR_CODES.SSRF_BLOCKED);

      const { stdout: cliOut } = await execFileAsync(
        process.execPath,
        [
          './node_modules/tsx/dist/cli.mjs',
          'agent-os/scripts/wag-doctor-cli.ts',
          '--wag',
          mcpBase,
          '--allow-loopback',
          '--json',
        ],
        { encoding: 'utf8' },
      );
      const parsed = JSON.parse(cliOut) as { ok: boolean; wagSupported: boolean; jwksKeyCount?: number };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.wagSupported, true);
      assert.equal(parsed.jwksKeyCount, 1);
    });

    console.log('\nALL 3/3 SPRINT 23.1.0 WAG ISSUER & KEYLESS MCP CLIENT CHECKS PASSED.\n');
  } finally {
    if (proxy) await proxy.close();
    await issuerService.close();
  }
}

main().catch((err) => {
  console.error('verify-wag-issuer failed:', err);
  process.exit(1);
});
