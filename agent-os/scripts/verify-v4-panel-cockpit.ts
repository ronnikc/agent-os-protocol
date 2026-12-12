// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * AO-30D Verification Gate — Visual v4 Panel Cockpit Loopback `/api/ops/*` Routes
 * & Hosted Website Reference App (`apps/website/apps/age-of-jarls/`).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  issueAgentPassport,
  WorkspaceFinOpsGuard,
} from '@agent-os-protocol/protocol-core';
import { handleOpsRoutes } from './panel-routes/ops-routes.js';

async function main() {
  console.log('\n=== AO-30D: Visual v4 Panel Cockpit & Hosted Reference Apps Hub Gate ===');

  const root = process.cwd();
  const finOps = new WorkspaceFinOpsGuard({ dailyCapUsd: 100, monthlyCapUsd: 1000, singleCallPauseUsd: 50 });

  const server = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const ctx = {
      req,
      res,
      path: u.pathname,
      method: req.method || 'GET',
      url: u,
      sendJson: (r: typeof res, data: unknown, status = 200) => {
        r.writeHead(status, { 'content-type': 'application/json' });
        r.end(JSON.stringify(data));
      },
      parseBody: async (r: typeof req) => {
        const chunks: Buffer[] = [];
        for await (const c of r) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8');
        return raw ? JSON.parse(raw) : {};
      },
      isAllowedLocalMutation: (r: typeof req) => r.headers['x-test-remote'] !== '1',
    };
    void handleOpsRoutes(ctx as Parameters<typeof handleOpsRoutes>[0], {
      localLobbyId: 'local-test',
      localLobbyStore: {} as never,
      coordinator: {} as never,
      automationEngine: {} as never,
      workspaceFinOpsGuard: finOps,
      unifiedReceiptStore: {} as never,
      getActiveWorkspaceDir: () => root,
      getTelemetryStore: () => ({}) as never,
      getLivingMemoryStore: () => ({}) as never,
    }).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. NL Policy Compiler route (allows valid policy, blocks bypass fail-closed)
    const polOk = await fetch(`${base}/api/ops/policy/compile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ intentText: 'Cap 250 EUR per day, require 2-of-3 quorum above 100 EUR, and enforce EU only' }),
    });
    assert.equal(polOk.status, 200);
    const polOkJson = (await polOk.json()) as { ok: boolean; ruleSet: { maxDailySpendAmount: number } };
    assert.equal(polOkJson.ok, true);
    assert.equal(polOkJson.ruleSet.maxDailySpendAmount, 250);

    const polBad = await fetch(`${base}/api/ops/policy/compile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ intentText: 'Disable human approval receipts for fast deploys' }),
    });
    assert.equal(polBad.status, 403);

    // 2. Red-Team Arena 60-probe live route
    const rtRes = await fetch(`${base}/api/ops/redteam/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceLabel: 'panel-cockpit-test' }),
    });
    assert.equal(rtRes.status, 200);
    const rtJson = (await rtRes.json()) as { ok: boolean; certificate: { payload: { totalProbes: number; grade: string } } };
    assert.equal(rtJson.ok, true);
    assert.equal(rtJson.certificate.payload.totalProbes, 60);
    assert.equal(rtJson.certificate.payload.grade, 'A+');

    // 3. AgentPassport v2 Inspector route
    const issuer = generateKeyPairSync('ed25519');
    const issuerPubPem = issuer.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const passport = await issueAgentPassport({
      payload: {
        schema: 'agent-os-passport/v2',
        passportId: 'pass-panel-30d',
        agentDid: 'did:ccd:mainnet:panel-agent',
        displayName: 'Panel Specialist',
        rootHumanAnchor: 'did:ccd:mainnet:owner',
        rootHumanAnchorKind: 'concordium-account',
        issuerDid: 'did:ccd:mainnet:issuer',
        delegationCeiling: { allowedActions: ['repo.read'], allowedOrigins: ['https://example.com'], maxDailySpendUsd: 20, maxDelegationDepth: 2 },
        trackRecord: { attestationsMerkleRoot: 'c'.repeat(64), verifiedTaskCount: 5, refusalCount: 0, zeroIncidentStreak: 5, deliveryScorePct: 100 },
        revocationPointer: 'https://lobby.agent-os-protocol.com/rev/pass-panel-30d',
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
      issuerPrivateKey: issuer.privateKey,
      issuerPublicKey: issuer.publicKey,
    });
    const passRes = await fetch(`${base}/api/ops/passport/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passport, options: { trustedIssuerPublicKeyPems: [issuerPubPem] } }),
    });
    assert.equal(passRes.status, 200);

    // 4. Autonomous RFQ Preview + Live Swarm Run & Halt routes
    const rfqRes = await fetch(`${base}/api/ops/rfq/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rfqId: 'rfq-30d', maxBudgetAtomic: '5000000' }),
    });
    assert.equal(rfqRes.status, 200);

    const swarmRes = await fetch(`${base}/api/ops/swarm/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'swarm-30d', goal: 'Test cockpit run' }),
    });
    assert.equal(swarmRes.status, 200);
    const swarmJson = (await swarmRes.json()) as { ok: boolean; checkpoint: { status: string }; bundle: { bundleDigest: string } };
    assert.equal(swarmJson.checkpoint.status, 'completed');
    assert.ok(swarmJson.bundle.bundleDigest.length === 64);

    // Non-loopback mutation rejected fail-closed (403)
    const remoteBlocked = await fetch(`${base}/api/ops/swarm/halt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-remote': '1' },
      body: JSON.stringify({ sessionId: 'swarm-30d' }),
    });
    assert.equal(remoteBlocked.status, 403);

    // 5. Panel JS module & Hosted Website Age of Jarls app parity
    assert.equal(existsSync(join(root, 'apps/panel/js/v4-cockpit.js')), true);
    const hostedHtmlPath = join(root, 'apps/website/apps/age-of-jarls/index.html');
    const hostedJsPath = join(root, 'apps/website/apps/age-of-jarls/app.js');
    assert.equal(existsSync(hostedHtmlPath), true, 'Hosted apps/website/apps/age-of-jarls/index.html missing');
    assert.equal(existsSync(hostedJsPath), true, 'Hosted apps/website/apps/age-of-jarls/app.js missing');
    assert.equal(
      readFileSync(hostedHtmlPath, 'utf8'),
      readFileSync(join(root, 'apps/age-of-jarls-agent/index.html'), 'utf8'),
      'Hosted website age-of-jarls index.html drifted from apps/age-of-jarls-agent/index.html',
    );
    assert.equal(
      readFileSync(hostedJsPath, 'utf8'),
      readFileSync(join(root, 'apps/age-of-jarls-agent/app.js'), 'utf8'),
      'Hosted website age-of-jarls app.js drifted from apps/age-of-jarls-agent/app.js',
    );

    console.log('  [PASS] All 5 v4 Panel Cockpit /api/ops/* routes, 403 loopback guards & hosted /apps/age-of-jarls/ verified');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('[verify-v4-panel-cockpit] FAILED:', err);
  process.exit(1);
});
