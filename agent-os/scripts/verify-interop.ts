#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 9.3.0 Verification — External Agent Kit Interop (AO-9D).
 *
 * Verifies:
 *   1. LobbyMcpServer exposes `request_approval`, `get_decision_receipt` and `watercooler_recall` (14 tools total)
 *      with secret redaction and canonical `terms_digest` generation
 *   2. OutboundWebhookDispatcher enforces SSRF guardrails, HMAC-SHA256 + Ed25519 signatures,
 *      transient-500 retries, and live `request.decided` delivery from `startLobbyServer`
 *   3. Reference kit `examples/verifiable-approvals/replay-verifier.ts` executes cleanly
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  type DecisionReceipt,
  type LobbyRequest,
} from '@agent-os-protocol/protocol-core';
import {
  InMemoryLobbyStore,
  OutboundWebhookDispatcher,
  startLobbyServer,
  verifyOutboundWebhookEd25519,
  verifyOutboundWebhookHmac,
} from '@agent-os/lobby-server';
import { LOBBY_MCP_TOOLS, LobbyMcpServer, type LobbyMcpBackend } from '../../packages/relay/src/lobby-mcp-server.js';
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
  console.log('verify-interop — Sprint 9.3.0 External Agent Kit Interop\n');

  await check('LobbyMcpServer exposes 21 tools including request_approval, get_decision_receipt, watercooler_recall and 7 project tools', async () => {
    const names = LOBBY_MCP_TOOLS.map((t) => t.name);
    assert.equal(LOBBY_MCP_TOOLS.length, 21);
    assert.ok(names.includes('watercooler_recall'));
    assert.ok(names.includes('request_approval'));
    assert.ok(names.includes('get_decision_receipt'));
    for (const projectTool of [
      'create_project_child_thread',
      'assign_project_task',
      'inspect_project_board',
      'ask_project_agent',
      'triage_project_request',
      'publish_project_context',
      'query_project_context',
    ]) {
      assert.ok(names.includes(projectTool), `Expected Project MCP tool ${projectTool}`);
    }

    const stored = new Map<string, LobbyRequest>();
    const backend: LobbyMcpBackend = {
      async listRoster() { return []; },
      async listRooms() { return []; },
      async getRoom() { return undefined; },
      async listMessages() { return []; },
      async sendMessage() {},
      async raiseHand() {},
      async createTask() {},
      async updateTask() { return undefined; },
      async createApprovalRequest(_lobbyId, req) {
        stored.set(req.request_id, req);
        return req;
      },
      async getApprovalReceipt(_lobbyId, reqId) {
        const r = stored.get(reqId);
        if (!r) return undefined;
        return {
          request_id: r.request_id,
          status: r.status,
          agent_id: r.agent_id,
          mandate_ref: r.mandate_ref,
          terms_digest: r.terms_digest,
          decision_receipt: r.decision_receipt ?? null,
        };
      },
    };

    const mcp = new LobbyMcpServer({
      lobbyId: 'lobby-mcp-test',
      agentId: 'external-travel-kit',
      agentRole: 'travel-kit',
      workspace: process.cwd(),
      backend,
    });

    const createResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'request_approval',
        arguments: {
          title: 'Book refundable stay (€450)',
          description: 'Please confirm refundable hotel quote.',
          mandate_ref: 'mandate:mcp-travel-01',
          terms: { amount: '450', currency: 'EUR', refundable: true },
        },
      },
    });
    const createdText = ((createResp?.result as any)?.content?.[0]?.text ?? '') as string;
    const createdPayload = JSON.parse(createdText) as { ok: boolean; request_id: string; terms_digest: string };
    assert.equal(createdPayload.ok, true);
    assert.match(createdPayload.terms_digest, /^[a-f0-9]{64}$/);
    assert.equal(
      createdPayload.terms_digest,
      computeRequestTermsDigest({
        title: 'Book refundable stay (€450)',
        category: 'general',
        mandate_ref: 'mandate:mcp-travel-01',
        terms: { amount: '450', currency: 'EUR', refundable: true },
      }),
    );

    const receiptResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'get_decision_receipt',
        arguments: { request_id: createdPayload.request_id },
      },
    });
    const receiptText = ((receiptResp?.result as any)?.content?.[0]?.text ?? '') as string;
    const receiptPayload = JSON.parse(receiptText) as { ok: boolean; status: string; terms_digest: string };
    assert.equal(receiptPayload.ok, true);
    assert.equal(receiptPayload.status, 'pending');
    assert.equal(receiptPayload.terms_digest, createdPayload.terms_digest);
  });

  await check('OutboundWebhookDispatcher enforces SSRF guard, signs HMAC + Ed25519, retries transient 500, and fires from LobbyServer', async () => {
    // SSRF guard blocks non-loopback by default
    assert.throws(
      () => new OutboundWebhookDispatcher([{ url: 'https://hooks.example.com/events' }]),
      /SSRF guard/,
    );

    const edKeys = generateKeyPairSync('ed25519');
    const secret = 'outbound-wh-secret-999';
    let hits = 0;
    const deliveries: Array<{ headers: Record<string, string | string[] | undefined>; rawBody: string }> = [];

    const receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        hits += 1;
        const rawBody = Buffer.concat(chunks).toString('utf8');
        if (hits === 1) {
          res.writeHead(500);
          res.end('transient error');
          return;
        }
        deliveries.push({ headers: req.headers, rawBody });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: true }));
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', () => r()));
    const rAddr = receiver.address();
    assert.ok(rAddr && typeof rAddr === 'object');
    const webhookUrl = `http://127.0.0.1:${rAddr.port}/events`;

    const dispatcher = new OutboundWebhookDispatcher(
      [
        {
          id: 'test-sub',
          url: webhookUrl,
          secret,
          signingKey: edKeys.privateKey,
          events: ['request.decided'],
          maxRetries: 2,
        },
      ],
      { retryDelayMs: 20 },
    );

    const tmpDir = mkdtempSync(join(tmpdir(), 'aos-interop-wh-'));
    const store = new InMemoryLobbyStore(join(tmpDir, 'store.json'));
    const owner = 'did:ccd:mainnet:owner-wh';
    const lobby = await store.createLobby({
      lobby_id: 'lobby-wh-test',
      org_id: 'org-wh',
      name: 'Webhook Lobby',
      status: 'active',
      visibility: 'public',
      connected_agent_ids: [],
      message_seq: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      created_by: owner,
    });
    const req = await store.createLobbyRequest({
      request_id: 'req-wh-1',
      agent_id: 'travel-kit',
      agent_display_name: 'Travel Kit',
      category: 'general',
      title: 'Hotel €450',
      description: 'Confirm quote',
      status: 'pending',
      mandate_ref: 'mandate:wh-01',
      terms: { amount: '450', currency: 'EUR', refundable: true },
      terms_digest: computeRequestTermsDigest({
        title: 'Hotel €450',
        category: 'general',
        mandate_ref: 'mandate:wh-01',
        terms: { amount: '450', currency: 'EUR', refundable: true },
      }),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const port = await getFreePort();
    const server = await startLobbyServer({
      port,
      store,
      autoDefaultLobby: false,
      outboundWebhookDispatcher: dispatcher,
      onRequestDecision: (ctx) => ({
        allow: true,
        decision_receipt: signDecisionReceiptEd25519(ctx.receipt_payload, {
          privateKey: edKeys.privateKey,
          publicKey: edKeys.publicKey,
          signerId: owner,
        }),
      }),
    });

    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/requests/${req.request_id}/decide`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${issueSessionToken(owner, lobby.lobby_id)}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ decision: 'approved', expected_terms_digest: req.terms_digest }),
        },
      );
      assert.equal(res.status, 200);

      // Wait briefly for async retry + delivery
      for (let i = 0; i < 40 && deliveries.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(deliveries.length, 1);
      const d = deliveries[0];
      assert.equal(d.headers['x-agent-os-event'], 'request.decided');
      const ts = String(d.headers['x-agent-os-timestamp'] || '');
      const hmacSig = String(d.headers['x-agent-os-signature-256'] || '');
      const edSig = String(d.headers['x-agent-os-signature-ed25519'] || '');

      assert.equal(verifyOutboundWebhookHmac(secret, ts, hmacSig, d.rawBody), true);
      assert.equal(verifyOutboundWebhookHmac('wrong-secret', ts, hmacSig, d.rawBody), false);
      assert.equal(verifyOutboundWebhookEd25519(edKeys.publicKey, ts, edSig, d.rawBody), true);

      const envelope = JSON.parse(d.rawBody) as {
        event: string;
        data: { request: { decision_receipt?: DecisionReceipt } };
      };
      assert.equal(envelope.event, 'request.decided');
      assert.ok(envelope.data.request.decision_receipt);
      assert.equal(dispatcher.listDeliveries()[0]?.attempts, 2);
      assert.equal(dispatcher.listDeliveries()[0]?.status, 'delivered');
    } finally {
      await server.close();
      await new Promise<void>((r) => receiver.close(() => r()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('Reference kit examples/verifiable-approvals/replay-verifier.ts runs cleanly', () => {
    const repoRoot = resolve(import.meta.dirname ?? __dirname, '../..');
    const tsxCli = join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
    const out = execFileSync(
      process.execPath,
      [tsxCli, join(repoRoot, 'examples/verifiable-approvals/replay-verifier.ts')],
      { encoding: 'utf8', cwd: repoRoot },
    );
    const parsed = JSON.parse(out) as { ok: boolean; matching_check: { valid: boolean }; swapped_check: { valid: boolean } };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.matching_check.valid, true);
    assert.equal(parsed.swapped_check.valid, false);
  });

  console.log(`\nverify-interop: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
