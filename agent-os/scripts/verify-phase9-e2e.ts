#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 9.5.0 Verification — Full Phase 9 Integrated E2E Gate (AO-9F).
 *
 * Proves the complete Verifiable Governance & Interop Plane end-to-end:
 *   1. Standalone SDK export contract (`@agent-os-protocol/protocol-core`, `@agent-os/lobby-server`,
 *      `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce`)
 *   2. External MCP `request_approval` -> Live Mandate Policy Gate (`AgentDelegationManager`)
 *      -> Pre-Commit Operator Signer -> Signed Outbound Webhook (`request.decided`)
 *      -> MCP `get_decision_receipt` -> Offline `agent-os verify-receipt` CLI (pass & swap-fail)
 *   3. Multi-scheme receipt verification (Ed25519 + ES256 Passkey + Concordium account)
 *   4. All 6 Unified Approvals Inbox gates produce deterministic `terms_digest` + receipt records
 *   5. Panel Requests UI & modular `agent-os/scripts/panel-routes/*` integrity
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AccountAddress, buildAccountSigner } from '@concordium/web-sdk';
import * as protocolCore from '@agent-os-protocol/protocol-core';
import * as lobbyServer from '@agent-os/lobby-server';
import * as lobbyClient from '@agent-os-protocol/lobby-client';
import * as concordiumCommerce from '@agent-os-protocol/concordium-commerce';
import { AgentDelegationManager } from '@agent-os/identity-derived';
import { LobbyMcpServer, type LobbyMcpBackend } from '../../packages/relay/src/lobby-mcp-server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

async function getFreePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const addr = s.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function main(): Promise<void> {
  console.log('verify-phase9-e2e — Full Phase 9 Verifiable Governance & Interop E2E Gate\n');

  const repoRoot = resolve(import.meta.dirname ?? __dirname, '../..');

  await check('1. Standalone SDK export contracts expose canonical receipt, mandate, webhook, and client APIs', () => {
    assert.equal(typeof protocolCore.computeRequestTermsDigest, 'function');
    assert.equal(typeof protocolCore.buildDecisionReceiptPayload, 'function');
    assert.equal(typeof protocolCore.canonicalDecisionReceiptBytes, 'function');
    assert.equal(typeof protocolCore.validateDecisionReceiptBinding, 'function');
    assert.equal(typeof protocolCore.signDecisionReceiptEd25519, 'function');
    assert.equal(typeof protocolCore.verifyDecisionReceiptEd25519, 'function');
    assert.equal(typeof protocolCore.signDecisionReceiptEs256, 'function');
    assert.equal(typeof protocolCore.verifyDecisionReceiptEs256, 'function');
    assert.equal(typeof protocolCore.verifyDecisionReceipt, 'function');
    assert.equal(typeof protocolCore.computeUnifiedApprovalTermsDigest, 'function');

    assert.equal(typeof lobbyServer.createHttpDecisionHook, 'function');
    assert.equal(typeof lobbyServer.resolveRequestDecisionWithHook, 'function');
    assert.equal(typeof lobbyServer.createMandatePolicyHook, 'function');
    assert.equal(typeof lobbyServer.UnifiedDecisionReceiptStore, 'function');
    assert.equal(typeof lobbyServer.OutboundWebhookDispatcher, 'function');
    assert.equal(typeof lobbyServer.verifyOutboundWebhookHmac, 'function');

    assert.equal(typeof lobbyClient.LobbyClient, 'function');
    assert.equal(typeof concordiumCommerce.verifyDecisionReceiptConcordium, 'function');
  });

  await check('2. End-to-end chain: MCP request_approval -> Mandate Policy Gate -> Signed Receipt -> Outbound Webhook -> Offline CLI verify-receipt', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aos-phase9-e2e-'));
    const operatorKeys = generateKeyPairSync('ed25519');
    const holderKeys = generateKeyPairSync('ed25519');
    const webhookSecret = 'phase9-e2e-wh-secret';
    const receivedWebhooks: Array<{ headers: Record<string, string | string[] | undefined>; rawBody: string }> = [];

    const whReceiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        receivedWebhooks.push({ headers: req.headers, rawBody: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => whReceiver.listen(0, '127.0.0.1', () => r()));
    const whAddr = whReceiver.address();
    assert.ok(whAddr && typeof whAddr === 'object');

    const delegations = new AgentDelegationManager({
      resolveAuthorityFingerprint: () => 'fp-phase9-owner-v1',
    });
    const grant = delegations.issueFromConcordiumOwner({
      tenant: 'phase9-org',
      ownerDid: 'did:ccd:mainnet:phase9-owner',
      accountAuthorityFingerprint: 'fp-phase9-owner-v1',
      agentDid: 'external-travel-kit',
      agentHolderPublicJwk: holderKeys.publicKey.export({ format: 'jwk' }),
      agentHolderAlg: 'EdDSA',
      allowedResources: ['hotel:*'],
      allowedActions: ['request-human-approval'],
      purpose: 'hotel-booking',
      policyVersion: '2026-12',
      spendingCap: { asset: 'EUR', maxAmount: '500' },
    });

    const store = new lobbyServer.InMemoryLobbyStore(join(tmpDir, 'store.json'));
    const owner = 'did:ccd:mainnet:phase9-owner';
    const lobby = await store.createLobby({
      lobby_id: 'lobby-phase9-e2e',
      org_id: 'phase9-org',
      name: 'Phase 9 E2E Lobby',
      status: 'active',
      visibility: 'public',
      connected_agent_ids: [],
      message_seq: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      created_by: owner,
    });

    const dispatcher = new lobbyServer.OutboundWebhookDispatcher([
      {
        id: 'e2e-sub',
        url: `http://127.0.0.1:${whAddr.port}/events`,
        secret: webhookSecret,
        events: ['request.decided'],
      },
    ]);

    const port = await getFreePort();
    const server = await lobbyServer.startLobbyServer({
      port,
      store,
      autoDefaultLobby: false,
      agentDelegationManager: delegations,
      enforceMandatePolicy: true,
      outboundWebhookDispatcher: dispatcher,
      onRequestDecision: (ctx) => ({
        allow: true,
        decision_receipt: protocolCore.signDecisionReceiptEd25519(ctx.receipt_payload, {
          privateKey: operatorKeys.privateKey,
          publicKey: operatorKeys.publicKey,
          signerId: owner,
        }),
      }),
    });

    try {
      const mcpBackend: LobbyMcpBackend = {
        async listRoster() { return []; },
        async listRooms() { return []; },
        async getRoom() { return undefined; },
        async listMessages() { return []; },
        async sendMessage() {},
        async raiseHand() {},
        async createTask() {},
        async updateTask() { return undefined; },
        async createApprovalRequest(_lid, req) {
          return store.createLobbyRequest(req);
        },
        async getApprovalReceipt(lid, reqId) {
          const res = await fetch(
            `http://127.0.0.1:${port}/api/v1/agent-lobby/lobbies/${lid}/requests/${reqId}/receipt`,
          );
          if (!res.ok) return undefined;
          return (await res.json()) as any;
        },
      };

      const mcp = new LobbyMcpServer({
        lobbyId: lobby.lobby_id,
        agentId: 'external-travel-kit',
        agentRole: 'travel-kit',
        workspace: repoRoot,
        backend: mcpBackend,
      });

      const authHeaders = {
        Authorization: `Bearer ${issueSessionToken(owner, lobby.lobby_id)}`,
        'Content-Type': 'application/json',
      };

      // A) Over-cap €650 request is vetoed by Mandate Policy Gate (403)
      const overCapResp = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'request_approval',
          arguments: {
            title: 'Over-cap hotel stay (€650)',
            description: 'Exceeds €500 mandate cap',
            mandate_ref: `grant:${grant.grantId}`,
            terms: { amount: '650', currency: 'EUR', refundable: true },
          },
        },
      });
      const overCapCreated = JSON.parse(((overCapResp?.result as any).content[0].text) as string) as {
        request_id: string;
        terms_digest: string;
      };
      const overCapDecide = await fetch(
        `http://127.0.0.1:${port}/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/requests/${overCapCreated.request_id}/decide`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ decision: 'approved', expected_terms_digest: overCapCreated.terms_digest }),
        },
      );
      assert.equal(overCapDecide.status, 403);

      // B) Within-cap €450 refundable request succeeds -> signed receipt + webhook + CLI verification
      const goodTermsInput = {
        title: 'Hotel stay (€450 refundable)',
        category: 'general',
        description: 'Refundable rate within €500 mandate cap',
        mandate_ref: `grant:${grant.grantId}`,
        terms: { amount: '450', currency: 'EUR', refundable: true, nights: 2 },
      };
      const goodResp = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'request_approval', arguments: goodTermsInput },
      });
      const goodCreated = JSON.parse(((goodResp?.result as any).content[0].text) as string) as {
        request_id: string;
        terms_digest: string;
      };

      const decideOk = await fetch(
        `http://127.0.0.1:${port}/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/requests/${goodCreated.request_id}/decide`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ decision: 'approved', expected_terms_digest: goodCreated.terms_digest }),
        },
      );
      assert.equal(decideOk.status, 200);

      // Wait for signed outbound webhook
      for (let i = 0; i < 40 && receivedWebhooks.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(receivedWebhooks.length, 1);
      const wh = receivedWebhooks[0];
      assert.equal(
        lobbyServer.verifyOutboundWebhookHmac(
          webhookSecret,
          String(wh.headers['x-agent-os-timestamp'] || ''),
          String(wh.headers['x-agent-os-signature-256'] || ''),
          wh.rawBody,
        ),
        true,
      );

      // Retrieve receipt via MCP get_decision_receipt
      const mcpRcptResp = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_decision_receipt', arguments: { request_id: goodCreated.request_id } },
      });
      const mcpRcpt = JSON.parse(((mcpRcptResp?.result as any).content[0].text) as string) as {
        ok: boolean;
        status: string;
        decision_receipt: protocolCore.DecisionReceipt;
      };
      assert.equal(mcpRcpt.ok, true);
      assert.equal(mcpRcpt.status, 'approved');
      assert.ok(mcpRcpt.decision_receipt);

      // Offline CLI verification: passes for refundable, fails for non-refundable swap
      const rcptFile = join(tmpDir, 'receipt.json');
      const goodFile = join(tmpDir, 'good-terms.json');
      const swappedFile = join(tmpDir, 'swapped-terms.json');
      writeFileSync(rcptFile, JSON.stringify(mcpRcpt.decision_receipt, null, 2));
      writeFileSync(goodFile, JSON.stringify(goodTermsInput, null, 2));
      writeFileSync(
        swappedFile,
        JSON.stringify({ ...goodTermsInput, terms: { ...goodTermsInput.terms, refundable: false } }, null, 2),
      );

      const cliOut = execFileSync(
        process.execPath,
        [join(repoRoot, 'bin/agent-os.mjs'), 'verify-receipt', rcptFile, '--terms', goodFile, '--json'],
        { encoding: 'utf8', cwd: repoRoot },
      );
      assert.equal(JSON.parse(cliOut).valid, true);

      let swappedRejected = false;
      try {
        execFileSync(
          process.execPath,
          [join(repoRoot, 'bin/agent-os.mjs'), 'verify-receipt', rcptFile, '--terms', swappedFile, '--json'],
          { encoding: 'utf8', cwd: repoRoot, stdio: 'pipe' },
        );
      } catch (err: any) {
        swappedRejected = err?.status === 1;
      }
      assert.equal(swappedRejected, true);
    } finally {
      await server.close();
      await new Promise<void>((r) => whReceiver.close(() => r()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('3. Multi-scheme receipt verification covers Ed25519, ES256 Passkey, and Concordium account signatures', async () => {
    const digest = protocolCore.computeRequestTermsDigest({
      title: 'Multi-scheme approval',
      category: 'general',
      terms: { amount: '100', asset: 'EURR', refundable: true },
    });
    const payload = protocolCore.buildDecisionReceiptPayload({
      request_id: 'req-multi-1',
      lobby_id: 'local-multi',
      decision: 'approved',
      agent_id: 'agent-1',
      terms_digest: digest,
      decided_by: 'operator:multi',
      decided_at: '2026-12-07T12:00:00.000Z',
    });

    const edKeys = generateKeyPairSync('ed25519');
    const edReceipt = protocolCore.signDecisionReceiptEd25519(payload, { privateKey: edKeys.privateKey, signerId: 'op:ed' });
    assert.equal(protocolCore.verifyDecisionReceipt(edReceipt, { expectedTermsDigest: digest }).valid, true);

    const ecKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecReceipt = protocolCore.signDecisionReceiptEs256(payload, { privateKey: ecKeys.privateKey, signerId: 'op:es256' });
    assert.equal(protocolCore.verifyDecisionReceipt(ecReceipt, { expectedTermsDigest: digest }).valid, true);

    const seed = '22'.repeat(32);
    const priv = createPrivateKey({
      key: Buffer.from('302e020100300506032b657004220420' + seed, 'hex'),
      format: 'der',
      type: 'pkcs8',
    });
    const verifyKey = createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    const addr = AccountAddress.fromBuffer(new Uint8Array(32).fill(5).buffer);
    const bytes = protocolCore.canonicalDecisionReceiptBytes(payload);
    const sigMap = await buildAccountSigner(seed).sign(Uint8Array.from(bytes).buffer);
    const ccdReceipt: protocolCore.DecisionReceipt = {
      payload,
      payload_digest: protocolCore.computeDecisionReceiptPayloadDigest(payload),
      signer: { scheme: 'concordium-account', id: addr.address },
      signature: JSON.stringify(sigMap),
      metadata: { account_signature: sigMap },
    };
    const ccdCheck = await concordiumCommerce.verifyDecisionReceiptConcordium(
      ccdReceipt,
      {
        accountAddress: addr,
        accountThreshold: 1,
        accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey } } } } } } },
      } as any,
      { expectedTermsDigest: digest },
    );
    assert.equal(ccdCheck.valid, true);
  });

  await check('4. All 6 Unified Approvals Inbox gates emit canonical terms_digest values', () => {
    const inbox = protocolCore.buildUnifiedApprovalsInbox({
      lobbyRequests: [{ request_id: 'r1', title: 'L', status: 'pending' }],
      loopRuns: [{ runId: 'lp1', status: 'awaiting_checkpoint', pendingAction: 'merge' }],
      skillProposals: [{ id: 'sk1', targetSkillSlug: 'sec', status: 'pending_review', proposedRuleMarkdown: 'Rule' }],
      handoffs: [{ id: 'ho1', taskId: 't1', fromAgent: 'a', toAgent: 'b', status: 'pending_review', summary: 'Done' }],
      sandboxDiffs: [{ taskId: 'sb1', changedFiles: ['a.ts'] }],
      finopsAlerts: [{ id: 'fin1', title: 'Cap', summary: '$9/$10' }],
    });
    assert.equal(inbox.totalPending, 6);
    assert.ok(inbox.items.every((i) => /^[a-f0-9]{64}$/.test(i.terms_digest)));
  });

  await check('5. Modern Approvals Inbox & modular panel-routes/* files are wired cleanly (DEL-08)', () => {
    const reqUi = readFileSync(join(repoRoot, 'apps/workbench-ui/src/views/WalletAndApprovalsView.tsx'), 'utf8');
    const parityUi = readFileSync(join(repoRoot, 'apps/workbench-ui/src/views/SystemParityViews.tsx'), 'utf8');
    assert.ok(reqUi.includes('UnifiedRequestsInboxView') && parityUi.includes('/api/approvals/unified'), 'Modern approvals inbox missing unified approvals wiring');
    for (const rel of [
      'agent-os/scripts/panel-routes/types.ts',
      'agent-os/scripts/panel-routes/approvals-routes.ts',
      'agent-os/scripts/panel-routes/local-requests-routes.ts',
      'agent-os/scripts/panel-routes/coordination-routes.ts',
      'docs/lobby/decision-hooks.md',
      'docs/phase-9/release-evidence.md',
      'examples/verifiable-approvals/operator-signer.ts',
      'examples/verifiable-approvals/replay-verifier.ts',
    ]) {
      assert.ok(existsSync(join(repoRoot, rel)), `Missing Phase 9 artifact: ${rel}`);
    }
  });

  console.log(`\nverify-phase9-e2e: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
