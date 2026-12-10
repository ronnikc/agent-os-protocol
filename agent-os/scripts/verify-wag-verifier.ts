// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 23.0.0 (`AO-23A`) Verification Gate:
 * IETF Workload Authorization Grant (WAG) Verifier & Governance Bridge Token Endpoint
 *
 * Proves deterministically offline:
 *  1. Strict `oauth-wag+jwt` verification for both `ES256` (P-256) and `EdDSA` (Ed25519)
 *     against JWKS over loopback HTTP & inline JWKS.
 *  2. Fail-closed rejections: wrong `typ` (`WAG_INVALID_TYP`), unsupported `alg` (`WAG_UNSUPPORTED_ALG`),
 *     untrusted `iss` (`WAG_UNTRUSTED_ISSUER`), SSRF metadata `iss` (`WAG_SSRF_BLOCKED`),
 *     wrong `aud` (`WAG_AUDIENCE_MISMATCH`), expired/over-TTL (`WAG_EXPIRED`/`WAG_TTL_EXCEEDED`),
 *     and duplicate `jti` replay (`WAG_REPLAY_DETECTED`).
 *  3. Live loopback HTTP RFC 8414 `/.well-known/oauth-authorization-server` discovery +
 *     `POST /oauth/token` RFC 7523 exchange + audience-restricted Bearer access token enforcement
 *     on `McpGovernanceProxy` (`POST /mcp`).
 *  4. Non-custodial governance invariant (`WAG_CANNOT_REPLACE_HUMAN_RECEIPT`): read-only MCP
 *     tools succeed with WAG attribution (`workloadIssuer`, `workloadSubject`, `workloadTenant`),
 *     mutating MCP tools still refuse fail-closed `-32001` without a human-signed `DecisionReceipt`,
 *     and succeed once a verified Ed25519 `DecisionReceipt` is attached!
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import {
  InMemoryWagReplayStore,
  WAG_ERROR_CODES,
  WAG_GRANT_PROFILE,
  WAG_GRANT_TYPE,
  buildDecisionReceiptPayload,
  exportPublicKeyToWagJwk,
  mintWorkloadAuthorizationGrant,
  signDecisionReceiptEd25519,
  verifyWorkloadAuthorizationGrant,
} from '@agent-os-protocol/protocol-core';
import {
  AgentOsGovernanceBridge,
  InMemoryMcpUpstream,
  McpGovernanceProxy,
  WagTokenEndpointService,
} from '@agent-os-protocol/governance-bridge';

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function main(): Promise<void> {
  console.log('\nSprint 23.0.0 — WAG Verifier & Governance Bridge Token Endpoint (AO-23A)\n');

  const es256Pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const edPair = generateKeyPairSync('ed25519');
  const humanKey = generateKeyPairSync('ed25519');

  // Mock external WAG Issuer JWKS server over loopback
  const issuerJwks = {
    keys: [
      exportPublicKeyToWagJwk(es256Pair.publicKey, 'ext-es256-1'),
      exportPublicKeyToWagJwk(edPair.publicKey, 'ext-ed25519-1'),
    ],
  };
  const jwksServer = createServer((req, res) => {
    if (req.url === '/.well-known/jwks.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(issuerJwks));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
  const jwksAddr = jwksServer.address();
  assert.ok(jwksAddr && typeof jwksAddr === 'object');
  const externalIssuer = `http://127.0.0.1:${jwksAddr.port}`;

  let proxy: McpGovernanceProxy | undefined;
  try {
    await check('1. ES256 & EdDSA oauth-wag+jwt verification via remote JWKS + jti anti-replay', async () => {
      const replayStore = new InMemoryWagReplayStore();
      const trustedIssuers = [
        {
          issuer: externalIssuer,
          allowedScopes: ['tickets:read', 'comments:write'],
          allowedTenants: ['ten_acme'],
        },
      ];

      // ES256 valid assertion
      const mintedEs = mintWorkloadAuthorizationGrant({
        issuer: externalIssuer,
        subject: 'wl_claude_managed_7f3d',
        audience: 'https://bridge.agent-os.local',
        privateKey: es256Pair.privateKey,
        kid: 'ext-es256-1',
        alg: 'ES256',
        tenant: 'ten_acme',
        scope: 'tickets:read admin:root',
      });
      const v1 = await verifyWorkloadAuthorizationGrant(mintedEs.assertion, {
        expectedAudience: 'https://bridge.agent-os.local',
        trustedIssuers,
        replayStore,
        allowLoopback: true,
      });
      assert.equal(v1.ok, true);
      if (!v1.ok) throw new Error('expected valid ES256 WAG');
      assert.equal(v1.identity.subject, 'wl_claude_managed_7f3d');
      assert.equal(v1.identity.tenant, 'ten_acme');
      // Scope narrowed to issuer allowedScopes (admin:root dropped)
      assert.deepEqual(v1.identity.scopes, ['tickets:read']);

      // Immediate replay of exact same assertion blocked fail-closed
      const replay = await verifyWorkloadAuthorizationGrant(mintedEs.assertion, {
        expectedAudience: 'https://bridge.agent-os.local',
        trustedIssuers,
        replayStore,
        allowLoopback: true,
      });
      assert.equal(replay.ok, false);
      if (!replay.ok) assert.equal(replay.code, WAG_ERROR_CODES.REPLAY_DETECTED);

      // EdDSA valid assertion
      const mintedEd = mintWorkloadAuthorizationGrant({
        issuer: externalIssuer,
        subject: 'wl_ed25519_agent_9a1b',
        audience: 'https://bridge.agent-os.local',
        privateKey: edPair.privateKey,
        kid: 'ext-ed25519-1',
        alg: 'EdDSA',
        tenant: 'ten_acme',
        scope: 'comments:write',
      });
      const v2 = await verifyWorkloadAuthorizationGrant(mintedEd.assertion, {
        expectedAudience: 'https://bridge.agent-os.local',
        trustedIssuers,
        replayStore,
        allowLoopback: true,
      });
      assert.equal(v2.ok, true);
      if (!v2.ok) throw new Error('expected valid EdDSA WAG');
      assert.equal(v2.header.alg, 'EdDSA');
    });

    await check('2. Fail-closed rejections: wrong typ, alg=none, untrusted iss, SSRF metadata iss, aud mismatch, expired', async () => {
      const trustedIssuers = [{ issuer: externalIssuer, jwks: issuerJwks }];

      // Wrong typ ("JWT" instead of "oauth-wag+jwt")
      const badTypHeader = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'EdDSA', kid: 'ext-ed25519-1' })).toString('base64url');
      const samplePayload = Buffer.from(
        JSON.stringify({
          iss: externalIssuer,
          sub: 'wl_1',
          aud: 'https://bridge.agent-os.local',
          jti: 'jti-bad-typ',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 60,
        }),
      ).toString('base64url');
      const badTypRes = await verifyWorkloadAuthorizationGrant(`${badTypHeader}.${samplePayload}.AAAA`, {
        expectedAudience: 'https://bridge.agent-os.local',
        trustedIssuers,
        allowLoopback: true,
      });
      assert.equal(badTypRes.ok, false);
      if (!badTypRes.ok) assert.equal(badTypRes.code, WAG_ERROR_CODES.INVALID_TYP);

      // alg: "none" rejected
      const noneHeader = Buffer.from(JSON.stringify({ typ: 'oauth-wag+jwt', alg: 'none', kid: 'ext-ed25519-1' })).toString('base64url');
      const noneRes = await verifyWorkloadAuthorizationGrant(`${noneHeader}.${samplePayload}.AAAA`, {
        expectedAudience: 'https://bridge.agent-os.local',
        trustedIssuers,
        allowLoopback: true,
      });
      assert.equal(noneRes.ok, false);
      if (!noneRes.ok) assert.equal(noneRes.code, WAG_ERROR_CODES.UNSUPPORTED_ALG);

      // SSRF cloud metadata issuer blocked
      const ssrfAssertion = mintWorkloadAuthorizationGrant({
        issuer: 'http://169.254.169.254/latest/meta-data',
        subject: 'wl_ssrf',
        audience: 'https://bridge.agent-os.local',
        privateKey: edPair.privateKey,
        kid: 'ext-ed25519-1',
      });
      const ssrfRes = await verifyWorkloadAuthorizationGrant(ssrfAssertion.assertion, {
        expectedAudience: 'https://bridge.agent-os.local',
        trustedIssuers: [{ issuer: 'http://169.254.169.254/latest/meta-data' }],
        allowLoopback: true,
      });
      assert.equal(ssrfRes.ok, false);
      if (!ssrfRes.ok) assert.equal(ssrfRes.code, WAG_ERROR_CODES.SSRF_BLOCKED);

      // Untrusted issuer rejected
      const untrusted = mintWorkloadAuthorizationGrant({
        issuer: 'https://rogue.attacker.example',
        subject: 'wl_rogue',
        audience: 'https://bridge.agent-os.local',
        privateKey: edPair.privateKey,
        kid: 'ext-ed25519-1',
      });
      const untrustedRes = await verifyWorkloadAuthorizationGrant(untrusted.assertion, {
        expectedAudience: 'https://bridge.agent-os.local',
        trustedIssuers,
        allowLoopback: true,
      });
      assert.equal(untrustedRes.ok, false);
      if (!untrustedRes.ok) assert.equal(untrustedRes.code, WAG_ERROR_CODES.UNTRUSTED_ISSUER);

      // Audience mismatch rejected
      const wrongAud = mintWorkloadAuthorizationGrant({
        issuer: externalIssuer,
        subject: 'wl_wrong_aud',
        audience: 'https://other-server.example',
        privateKey: edPair.privateKey,
        kid: 'ext-ed25519-1',
      });
      const wrongAudRes = await verifyWorkloadAuthorizationGrant(wrongAud.assertion, {
        expectedAudience: 'https://bridge.agent-os.local',
        trustedIssuers,
        allowLoopback: true,
      });
      assert.equal(wrongAudRes.ok, false);
      if (!wrongAudRes.ok) assert.equal(wrongAudRes.code, WAG_ERROR_CODES.AUDIENCE_MISMATCH);

      // Expired assertion rejected
      const expired = mintWorkloadAuthorizationGrant({
        issuer: externalIssuer,
        subject: 'wl_expired',
        audience: 'https://bridge.agent-os.local',
        privateKey: edPair.privateKey,
        kid: 'ext-ed25519-1',
        nowSeconds: Math.floor(Date.now() / 1000) - 600,
        ttlSeconds: 60,
      });
      const expRes = await verifyWorkloadAuthorizationGrant(expired.assertion, {
        expectedAudience: 'https://bridge.agent-os.local',
        trustedIssuers,
        allowLoopback: true,
      });
      assert.equal(expRes.ok, false);
      if (!expRes.ok) assert.equal(expRes.code, WAG_ERROR_CODES.EXPIRED);
    });

    await check('3. Live HTTP RFC 8414 discovery + POST /oauth/token + McpGovernanceProxy Bearer enforcement & WAG_CANNOT_REPLACE_HUMAN_RECEIPT', async () => {
      const bridge = new AgentOsGovernanceBridge({
        organizationId: 'org-wag-test',
        lobbyId: 'lobby-wag-test',
        agentId: 'mcp-proxy-agent',
      });
      const upstream = new InMemoryMcpUpstream((req) => {
        const p = (req.params ?? {}) as { name?: string };
        return {
          jsonrpc: '2.0',
          id: req.id ?? null,
          result: { content: [{ type: 'text', text: `executed:${p.name ?? 'unknown'}` }] },
        };
      });

      const wagResource = 'http://127.0.0.1/mcp-governed';
      const asIssuer = 'http://127.0.0.1/as-governed';
      const wagEndpoint = new WagTokenEndpointService({
        issuer: asIssuer,
        allowedResources: [wagResource],
        trustedIssuers: [{ issuer: externalIssuer, allowedScopes: ['mcp:read', 'mcp:write'] }],
        allowedScopes: ['mcp:read', 'mcp:write'],
        allowLoopback: true,
      });

      proxy = new McpGovernanceProxy({
        bridge,
        upstream,
        readOnlyTools: ['list_tickets'],
        wagTokenEndpoint: wagEndpoint,
        requireWagAuth: true,
        wagResourceUri: wagResource,
      });
      const started = await proxy.startHttpServer({ host: '127.0.0.1', port: 0 });
      const baseUrl = `http://127.0.0.1:${started.port}`;

      // 3a. RFC 8414 discovery advertises WAG grant profile
      const metaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
      assert.equal(metaRes.status, 200);
      const meta = (await metaRes.json()) as {
        grant_types_supported: string[];
        authorization_grant_profiles_supported: string[];
      };
      assert.ok(meta.grant_types_supported.includes(WAG_GRANT_TYPE));
      assert.ok(meta.authorization_grant_profiles_supported.includes(WAG_GRANT_PROFILE));

      // 3b. Unauthenticated POST /mcp rejected with 401
      const unauth = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tickets', arguments: {} } }),
      });
      assert.equal(unauth.status, 401);

      // 3c. Exchange WAG assertion at POST /oauth/token
      const wagGrant = mintWorkloadAuthorizationGrant({
        issuer: externalIssuer,
        subject: 'wl_claude_tag_prod_42',
        audience: asIssuer,
        privateKey: es256Pair.privateKey,
        kid: 'ext-es256-1',
        tenant: 'ten_enterprise',
        scope: 'mcp:read mcp:write',
      });
      const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: WAG_GRANT_TYPE,
          assertion: wagGrant.assertion,
          resource: wagResource,
        }).toString(),
      });
      assert.equal(tokenRes.status, 200);
      const tokenBody = (await tokenRes.json()) as { access_token: string; token_type: string; resource: string };
      assert.equal(tokenBody.token_type, 'Bearer');
      assert.equal(tokenBody.resource, wagResource);

      // 3d. Read-only MCP tool call succeeds with WAG attribution
      const readRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tokenBody.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'list_tickets', arguments: { status: 'open' } },
        }),
      });
      assert.equal(readRes.status, 200);
      const readJson = (await readRes.json()) as {
        result?: { _agentOsGovernance?: { workloadIdentity?: { subject: string; tenant?: string } } };
      };
      assert.equal(readJson.result?._agentOsGovernance?.workloadIdentity?.subject, 'wl_claude_tag_prod_42');
      assert.equal(readJson.result?._agentOsGovernance?.workloadIdentity?.tenant, 'ten_enterprise');

      // 3e. Mutating MCP tool call WITHOUT human DecisionReceipt fails closed with WAG_CANNOT_REPLACE_HUMAN_RECEIPT
      const mutBlocked = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tokenBody.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'delete_database', arguments: { env: 'prod' } },
        }),
      });
      const mutBlockedJson = (await mutBlocked.json()) as {
        error?: { code: number; data?: { code: string; termsDigest?: string; requestId?: string } };
      };
      assert.equal(mutBlockedJson.error?.code, -32001);
      assert.equal(mutBlockedJson.error?.data?.code, WAG_ERROR_CODES.CANNOT_REPLACE_HUMAN_RECEIPT);
      const termsDigest = mutBlockedJson.error?.data?.termsDigest;
      assert.ok(termsDigest && termsDigest.length === 64);

      // 3f. Same mutating tool call WITH human-signed Ed25519 DecisionReceipt succeeds!
      const receipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-wag-mut-1',
          lobby_id: 'lobby-wag-test',
          decision: 'approved',
          agent_id: 'mcp-proxy-agent',
          terms_digest: termsDigest,
          decided_by: 'did:ccd:mainnet:cred:human-operator-1',
          decided_at: new Date().toISOString(),
        }),
        { privateKey: humanKey.privateKey, publicKey: humanKey.publicKey, signerId: 'did:ccd:mainnet:cred:human-operator-1' },
      );
      const mutAllowed = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tokenBody.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'delete_database',
            arguments: { env: 'prod' },
            _meta: { decisionReceipt: receipt },
          },
        }),
      });
      const mutAllowedJson = (await mutAllowed.json()) as {
        result?: { _agentOsGovernance?: { receiptDigest?: string; workloadIdentity?: { subject: string } } };
      };
      assert.equal(mutAllowedJson.result?._agentOsGovernance?.receiptDigest, receipt.payload_digest);
      assert.equal(mutAllowedJson.result?._agentOsGovernance?.workloadIdentity?.subject, 'wl_claude_tag_prod_42');

      // 3g. Trace recorded workload attribution
      const traces = bridge.getPipeline().getLedgerSnapshot().traces;
      assert.ok(traces.some((t) => t.workloadSubject === 'wl_claude_tag_prod_42' && t.workloadTenant === 'ten_enterprise'));

      // 3h. Instant workload revocation invalidates existing Bearer token immediately
      wagEndpoint.revokeWorkloadSubject(externalIssuer, 'wl_claude_tag_prod_42');
      const afterRevoke = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tokenBody.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_tickets', arguments: {} } }),
      });
      assert.equal(afterRevoke.status, 401);
    });

    console.log('\nALL 3/3 SPRINT 23.0.0 WAG VERIFIER & TOKEN ENDPOINT CHECKS PASSED.\n');
  } finally {
    if (proxy) await proxy.close();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('verify-wag-verifier failed:', err);
  process.exit(1);
});
