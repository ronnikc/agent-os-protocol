// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 17.0.0 (`AO-17A`) Verification Gate — Live Panel & Remote Lobby Wiring
 * for Phase 15–16 Controls (Compliance/Policy routes, Escrow/Facilitator routes,
 * and Live Lobby Mobile Companion QR Pairing & Co-Signing HTTP endpoints).
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import { VerifierGatedEscrowEngine } from '@agent-os-protocol/concordium-commerce';
import {
  InMemoryLobbyStore,
  UnifiedDecisionReceiptStore,
  startLobbyServer,
} from '@agent-os/lobby-server';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { handleComplianceRoutes } from './panel-routes/compliance-routes.js';
import { handleEscrowRoutes } from './panel-routes/escrow-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

function makeMockCtx(params: {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
}): { ctx: PanelRouteContext; getResponse: () => { status: number; body: any } } {
  let status = 200;
  let resBody: any = null;
  const req = {
    method: params.method,
    url: params.path,
    headers: { host: '127.0.0.1:4720', ...(params.headers ?? {}) },
  } as unknown as IncomingMessage;
  const res = {
    setHeader: () => {},
  } as unknown as ServerResponse;
  const ctx: PanelRouteContext = {
    req,
    res,
    url: new URL(`http://127.0.0.1:4720${params.path}`),
    path: params.path.split('?')[0],
    method: params.method,
    parseBody: async () => params.body ?? {},
    sendJson: (_r, data, st = 200) => {
      status = st;
      resBody = data;
    },
    isAllowedLocalMutation: () => true,
    matchRoute: () => null,
    broadcastWs: () => {},
  };
  return { ctx, getResponse: () => ({ status, body: resBody }) };
}

async function run(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-os-17a-'));
  const buyerKey = generateKeyPairSync('ed25519');
  const phoneKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const nowIso = new Date().toISOString();

  try {
    // Check 1: Panel Compliance & Policy routes (export, verify valid & tampered, policy evaluate)
    const receiptStore = new UnifiedDecisionReceiptStore();
    const complianceDeps = {
      localLobbyId: 'local-17a',
      unifiedReceiptStore: receiptStore,
      getActiveWorkspaceDir: () => workDir,
    };

    const expCall = makeMockCtx({ method: 'GET', path: '/api/compliance/export?framework=all' });
    assert.equal(await handleComplianceRoutes(expCall.ctx, complianceDeps), true);
    assert.equal(expCall.getResponse().status, 200);
    const pack = expCall.getResponse().body.pack;
    assert.equal(pack.controls.length, 9);
    assert.ok(String(pack.disclaimer).includes('TECHNICAL EVIDENCE ARTIFACT ONLY'));

    const verOkCall = makeMockCtx({ method: 'POST', path: '/api/compliance/verify', body: { pack } });
    assert.equal(await handleComplianceRoutes(verOkCall.ctx, complianceDeps), true);
    assert.equal(verOkCall.getResponse().status, 200);
    assert.equal(verOkCall.getResponse().body.valid, true);

    const verBadCall = makeMockCtx({
      method: 'POST',
      path: '/api/compliance/verify',
      body: { pack: { ...pack, organizationId: 'tampered' } },
    });
    assert.equal(await handleComplianceRoutes(verBadCall.ctx, complianceDeps), true);
    assert.equal(verBadCall.getResponse().status, 400);
    assert.equal(verBadCall.getResponse().body.valid, false);

    const polCall = makeMockCtx({
      method: 'POST',
      path: '/api/compliance/policy/evaluate',
      body: {
        ruleSet: {
          version: 1,
          name: 'panel-policy',
          defaultEffect: 'deny',
          rules: [{ id: 'r1', effect: 'allow', actions: ['pay-x402'], maxAmountUsd: 50 }],
        },
        context: { agentId: 'a1', action: 'pay-x402', resource: 'https://seller.example', amountUsd: 25 },
      },
    });
    assert.equal(await handleComplianceRoutes(polCall.ctx, complianceDeps), true);
    assert.equal(polCall.getResponse().body.evaluation.allowed, true);
    console.log('  [PASS] Check 1: Panel /api/compliance/{export,verify,policy/evaluate} routes verified');

    // Check 2: Panel Escrow & Pluggable Facilitator routes (incl. Fizzl presets & VOICE_CANNOT_SIGN)
    const engine = new VerifierGatedEscrowEngine();
    const escrowDeps = { getEngine: () => engine, getActiveWorkspaceDir: () => workDir };

    const facCall = makeMockCtx({ method: 'GET', path: '/api/escrow/facilitators' });
    assert.equal(await handleEscrowRoutes(facCall.ctx, escrowDeps), true);
    assert.equal(facCall.getResponse().status, 200);
    assert.equal(facCall.getResponse().body.defaultPresetId, 'self-hosted');
    assert.ok(
      facCall.getResponse().body.presets.some((p: any) => p.id === 'fizzl-mainnet-sponsored' && p.baseUrl === 'https://checkout.fizzl.eu'),
    );

    const verifierContract: TaskVerifierContract = {
      id: 'esc-17a-check',
      kind: 'json-schema',
      description: 'Output includes ok key',
      targetPath: 'escrow-out.json',
      requiredKeys: ['ok'],
      required: true,
    };
    const createCall = makeMockCtx({
      method: 'POST',
      path: '/api/escrow/create',
      body: {
        escrowId: 'esc_panel_17a',
        buyerId: 'did:ccd:buyer-17a',
        sellerId: 'did:ccd:seller-17a',
        asset: 'CCD',
        amount: '10000000',
        network: 'ccd:testnet',
        verifierContract,
        arbitrators: ['did:ccd:arb1', 'did:ccd:arb2'],
        requiredArbitratorQuorum: 2,
      },
    });
    assert.equal(await handleEscrowRoutes(createCall.ctx, escrowDeps), true);
    assert.equal(createCall.getResponse().status, 201);
    const createdEscrow = createCall.getResponse().body.escrow;

    const lockReceipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'esc_panel_17a',
        lobby_id: 'local-17a',
        decision: 'approved',
        agent_id: 'did:ccd:seller-17a',
        terms_digest: computeRequestTermsDigest({
          title: 'Lock escrow',
          category: 'general',
          terms: { escrowId: 'esc_panel_17a' },
        }),
        decided_by: 'did:ccd:buyer-17a',
        decided_at: nowIso,
      }),
      { privateKey: buyerKey.privateKey, publicKey: buyerKey.publicKey, signerId: 'did:ccd:buyer-17a' },
    );

    // Voice-originated escrow lock must fail closed (403 VOICE_CANNOT_SIGN)
    const voiceLock = makeMockCtx({
      method: 'POST',
      path: '/api/escrow/lock',
      headers: { 'x-agent-os-input-source': 'voice' },
      body: { escrowId: 'esc_panel_17a', buyerDecisionReceipts: [lockReceipt] },
    });
    assert.equal(await handleEscrowRoutes(voiceLock.ctx, escrowDeps), true);
    assert.equal(voiceLock.getResponse().status, 403);
    assert.equal(voiceLock.getResponse().body.code, 'VOICE_CANNOT_SIGN');

    // Physical lock succeeds, then verify-release auto-releases on real verifier pass
    const goodLock = makeMockCtx({
      method: 'POST',
      path: '/api/escrow/lock',
      body: { escrowId: 'esc_panel_17a', buyerDecisionReceipts: [lockReceipt] },
    });
    assert.equal(await handleEscrowRoutes(goodLock.ctx, escrowDeps), true);
    assert.equal(goodLock.getResponse().status, 200);
    assert.equal(goodLock.getResponse().body.escrow.state, 'locked');

    const deliverable = JSON.stringify({ ok: true });
    writeFileSync(join(workDir, 'escrow-out.json'), deliverable, 'utf8');
    const artifactSha256 = createHash('sha256').update(deliverable).digest('hex');

    const relCall = makeMockCtx({
      method: 'POST',
      path: '/api/escrow/verify-release',
      body: {
        escrowId: 'esc_panel_17a',
        artifactSha256,
        verifierContractSha256: createdEscrow.verifierContractSha256,
        workspaceDir: workDir,
      },
    });
    assert.equal(await handleEscrowRoutes(relCall.ctx, escrowDeps), true);
    assert.equal(relCall.getResponse().status, 200);
    assert.equal(relCall.getResponse().body.escrow.state, 'released');
    console.log('  [PASS] Check 2: Panel /api/escrow/* routes (Fizzl presets, VOICE_CANNOT_SIGN, auto-release) verified');

    // Check 3: Live Lobby Server Mobile Companion HTTP routes (pair -> claim -> replay 409 -> approvals -> cosign)
    const store = new InMemoryLobbyStore(join(workDir, 'lobby-17a.json'), true);
    const server = await startLobbyServer({ port: 0, store, autoDefaultLobby: false });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const owner = 'did:ccd:manager-17a';
      await store.createLobby({ lobby_id: 'lobby-17a', org_id: 'org-test', name: 'Test', status: 'active',
        connected_agent_ids: [], message_seq: 0, created_at: nowIso, updated_at: nowIso, created_by: owner });
      const endpoint = origin + '/api/v1/agent-lobby/lobby-17a/companion/';
      const managerHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + issueSessionToken(owner, 'lobby-17a') };
      assert.equal((await fetch(endpoint + 'pair', { method: 'POST' })).status, 401);
      const termsDigest = computeRequestTermsDigest({ title: 'Co-sign release', category: 'general', terms: { v: '2.5.0' } });
      await store.createLobbyRequest({ request_id: 'req_17a', agent_id: 'release-agent', agent_display_name: 'Test',
        title: 'Co-sign release', description: 'Fixture', status: 'pending', category: 'general', terms_digest: termsDigest,
        terms: { v: '2.5.0' }, context: { lobby_id: 'lobby-17a' }, created_at: nowIso, updated_at: nowIso });
      const request = await store.getLobbyRequest('lobby-17a', 'req_17a');
      assert.ok(request);
      await store.createLobbyRequest({ ...request, request_id: 'other_17a' });
      const noSelection = await fetch(endpoint + 'pair', { method: 'POST', headers: managerHeaders,
        body: JSON.stringify({ memberDid: 'did:ccd:phone-17a' }) });
      assert.equal(noSelection.status, 409);
      const pairingBody = JSON.stringify({ memberDid: 'did:ccd:phone-17a', memberRole: 'approver', lobbyOrigin: origin, requestId: 'req_17a' });
      const pairRes = await fetch(endpoint + 'pair', {
        method: 'POST', headers: managerHeaders,
        body: pairingBody,
      });
      assert.equal(pairRes.status, 201);
      const pairData = (await pairRes.json()) as { pairing: { token: string; qrUrl: string } };
      assert.ok(pairData.pairing.qrUrl.includes('/companion.html#pair='));

      const claimRes = await fetch(`${origin}/api/v1/agent-lobby/lobby-17a/companion/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: pairData.pairing.token, deviceLabel: 'Test Phone' }),
      });
      assert.equal(claimRes.status, 200);
      const claimData = (await claimRes.json()) as { session: { sessionToken: string } };

      // Replay blocked (409)
      const replayRes = await fetch(`${origin}/api/v1/agent-lobby/lobby-17a/companion/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: pairData.pairing.token, deviceLabel: 'Replay Phone' }),
      });
      assert.equal(replayRes.status, 409);

      const appRes = await fetch(`${origin}/api/v1/agent-lobby/lobby-17a/companion/approvals`, {
        headers: { 'X-Companion-Session': claimData.session.sessionToken },
      });
      assert.equal(appRes.status, 200);
      const visible = await appRes.json() as { approvals: Array<{ id: string }> };
      assert.deepEqual(visible.approvals.map(item => item.id), ['req_17a']);

      const phoneReceipt = signDecisionReceiptEs256(
        buildDecisionReceiptPayload({
          request_id: 'req_17a',
          lobby_id: 'lobby-17a',
          decision: 'approved',
          agent_id: 'release-agent',
          terms_digest: termsDigest,
          decided_by: 'did:ccd:phone-17a',
          decided_at: nowIso,
        }),
        { privateKey: phoneKey.privateKey, publicKey: phoneKey.publicKey, signerId: 'did:ccd:phone-17a' },
      );

      // Voice co-sign blocked (403)
      const voiceRes = await fetch(`${origin}/api/v1/agent-lobby/lobby-17a/companion/cosign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Companion-Session': claimData.session.sessionToken },
        body: JSON.stringify({ requestId: 'req_17a', expectedTermsDigest: termsDigest, decisionReceipt: phoneReceipt, voiceOriginated: true }),
      });
      assert.equal(voiceRes.status, 403);

      // Valid ES256 Passkey co-sign succeeds (200)
      const okCosign = await fetch(`${origin}/api/v1/agent-lobby/lobby-17a/companion/cosign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Companion-Session': claimData.session.sessionToken },
        body: JSON.stringify({ requestId: 'req_17a', expectedTermsDigest: termsDigest, decisionReceipt: phoneReceipt }),
      });
      assert.equal(okCosign.status, 200);
      const okData = (await okCosign.json()) as { ok: boolean; signerDid: string };
      assert.equal(okData.ok, true);
      assert.equal(okData.signerDid, 'did:ccd:phone-17a');
      const list = await fetch(endpoint + 'sessions', { headers: managerHeaders });
      const sessions = (await list.json() as { sessions: {sessionId: string}[] }).sessions;
      assert.equal(sessions.length, 1);
      assert.ok(!JSON.stringify(sessions).includes(claimData.session.sessionToken));
      const revoke = await fetch(endpoint + 'revoke', {method: 'POST', headers: managerHeaders,
        body: JSON.stringify({ sessionId: sessions[0]!.sessionId })});
      assert.equal(revoke.status, 200);
      const oldHeaders = { 'X-Companion-Session': claimData.session.sessionToken };
      assert.equal((await fetch(endpoint + 'approvals', { headers: oldHeaders })).status, 401);
      assert.equal((await fetch(endpoint + 'cosign', { method: 'POST', headers: oldHeaders, body: '{}' })).status, 401);
      // Reopen the durable store and pair the same approver afresh. The old session
      // is gone, but the completed co-sign must still be recorded.
      store.flushPendingWrites();
      const savedState = readFileSync(join(workDir, 'lobby-17a.json'), 'utf8');
      assert.ok(!savedState.includes(claimData.session.sessionToken));
      assert.ok(!savedState.includes(pairData.pairing.token));
      const restored = new InMemoryLobbyStore(join(workDir, 'lobby-17a.json'));
      const next = await startLobbyServer({ port: 0, store: restored, autoDefaultLobby: false });
      try {
        const url = 'http://127.0.0.1:' + next.port + '/api/v1/agent-lobby/lobby-17a/companion/';
        assert.equal((await fetch(url + 'approvals', { headers: oldHeaders })).status, 401);
        const paired = await fetch(url + 'pair', { method: 'POST', headers: managerHeaders, body: pairingBody });
        assert.equal(paired.status, 201);
        const { pairing } = await paired.json() as { pairing: { token: string } };
        const claimed = await fetch(url + 'claim', { method: 'POST', body: JSON.stringify({ token: pairing.token }) });
        assert.equal(claimed.status, 200);
        const { session } = await claimed.json() as { session: { sessionToken: string } };
        const again = await fetch(url + 'cosign', {
          method: 'POST', headers: { 'X-Companion-Session': session.sessionToken },
          body: JSON.stringify({ requestId: 'req_17a', expectedTermsDigest: termsDigest, decisionReceipt: phoneReceipt }),
        });
        assert.equal(again.status, 409);
        assert.equal((await again.json() as { code: string }).code, 'COMPANION_DECISION_ALREADY_COMPLETED');
      } finally {
        await next.close();
      }
    } finally {
      await server.close();
    }
    console.log('  [PASS] Check 3: Live Lobby Mobile Companion HTTP routes (pair/claim/replay-409/approvals/cosign) verified');

    // Check 4: Companion PWA HTML & Panel Server wiring verified on disk
    const companionHtml = readFileSync(resolve(REPO_ROOT, 'apps', 'lobby-web', 'companion.html'), 'utf8');
    assert.ok(companionHtml.includes('/companion/claim'));
    assert.ok(companionHtml.includes('/companion/approvals'));
    assert.ok(companionHtml.includes('/companion/cosign'));

    const panelSrv = readFileSync(resolve(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), 'utf8');
    assert.ok(panelSrv.includes('handleComplianceRoutes'));
    assert.ok(panelSrv.includes('handleEscrowRoutes'));
    console.log('  [PASS] Check 4: companion.html & agent-os-panel-server.ts live route wiring verified');

    console.log('\nPASS: verify-phase17-ui-wiring (4/4 checks passed)');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL: verify-phase17-ui-wiring:', err);
  process.exit(1);
});
