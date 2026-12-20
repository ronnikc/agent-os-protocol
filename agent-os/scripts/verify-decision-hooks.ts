#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verification Suite — Request Decision Hooks & Verifiable Operator Receipts.
 *
 * Exercises:
 *   1. Deterministic `terms_digest` sensitivity (identical quote differing only in `refundable`)
 *   2. Ed25519 receipt signing, verification, and tamper rejection
 *   3. SSRF & URL guardrails on `validateDecisionHookUrl` / `createHttpDecisionHook`
 *   4. Programmatic `onRequestDecision` hook on `startLobbyServer` (sign + veto + TOCTOU 409)
 *   5. Out-of-process loopback HTTP signing hook (`AGENT_OS_DECISION_HOOK_URL`) — happy path,
 *      mismatched `terms_digest` 422 rejection, and fail-closed 502 on unreachable/error signer
 *   6. Direct client-signed `decision_receipt` on `/decide` (valid + tampered 400)
 *   7. Live Local Panel Server E2E (`agent-os-panel-server.ts --no-relay --decision-hook-url`)
 *      verifying unified decision path (`/requests/:id/decide` + `/api/approvals/unified/decide`)
 *      and `GET .../requests/:id/receipt`
 */

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { AccountAddress, buildAccountSigner } from '@concordium/web-sdk';
import {
  WalletHandoffManager,
  buildDecisionReceiptPayload,
  canonicalDecisionReceiptBytes,
  computeDecisionReceiptPayloadDigest,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
  verifyDecisionReceipt,
  verifyDecisionReceiptEd25519,
  verifyDecisionReceiptEs256,
  type DecisionReceipt,
  type LobbyToAgentMessage,
} from '@agent-os-protocol/protocol-core';
import { verifyDecisionReceiptConcordium } from '@agent-os-protocol/concordium-commerce';
import {
  InMemoryLobbyStore,
  createHttpDecisionHook,
  resolveRequestDecisionWithHook,
  startLobbyServer,
  validateDecisionHookUrl,
} from '@agent-os/lobby-server';
import { LobbyClient } from '@agent-os-protocol/lobby-client';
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
    const cause = err && typeof err === 'object' && 'cause' in err ? `\n    cause: ${String((err as { cause: unknown }).cause)}` : '';
    console.error(`  ✗ ${name}\n    ${err instanceof Error ? err.stack || err.message : String(err)}${cause}`);
  }
}

function waitForMessage(
  client: LobbyClient,
  predicate: (m: LobbyToAgentMessage) => boolean,
  timeoutMs = 5_000,
): Promise<LobbyToAgentMessage> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      off();
      rejectPromise(new Error('Timed out waiting for lobby WS message'));
    }, timeoutMs);
    const off = client.onMessage((msg) => {
      if (predicate(msg)) {
        clearTimeout(timer);
        off();
        resolvePromise(msg);
      }
    });
  });
}

async function startLocalSignerServer(options: {
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
  publicKey: ReturnType<typeof generateKeyPairSync>['publicKey'];
  signerId: string;
  expectedToken?: string;
  mode?: () => 'sign' | 'mismatch' | 'veto' | 'error';
}): Promise<{ server: Server; url: string; received: Array<Record<string, unknown>> }> {
  const received: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      if (options.expectedToken && req.headers.authorization !== `Bearer ${options.expectedToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      assert.equal(req.headers['x-agent-os-hook-event'], 'request.decide');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      received.push(body);

      const behavior = options.mode ? options.mode() : 'sign';
      if (behavior === 'error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'signer hardware unavailable' }));
        return;
      }
      if (behavior === 'veto') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ allow: false, status: 403, reason: 'Mandate policy denied non-refundable rate' }));
        return;
      }

      const payload = body.receipt_payload as DecisionReceipt['payload'];
      const signingPayload =
        behavior === 'mismatch'
          ? { ...payload, terms_digest: '0'.repeat(64) }
          : payload;
      const receipt = signDecisionReceiptEd25519(signingPayload, {
        privateKey: options.privateKey,
        publicKey: options.publicKey,
        signerId: options.signerId,
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ allow: true, decision_receipt: receipt }));
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, url: `http://127.0.0.1:${addr.port}/sign-decision`, received };
}

async function getFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

async function main(): Promise<void> {
  console.log('verify-decision-hooks — Verifiable Operator Decision Hooks & Receipts\n');

  const operatorKeys = generateKeyPairSync('ed25519');
  const altKeys = generateKeyPairSync('ed25519');

  await check('Terms digest changes when only refundability changes (€450 quote replay)', () => {
    const refundableQuote = {
      title: 'Approve hotel stay quote',
      category: 'general',
      mandate_ref: 'mandate:travel-eu-2026',
      terms: {
        merchant: 'Nordic Stay',
        amount: '450.00',
        currency: 'EUR',
        nights: 2,
        refundable: true,
      },
    };
    const nonRefundableQuote = {
      ...refundableQuote,
      terms: {
        ...refundableQuote.terms,
        refundable: false,
      },
    };

    const refundableDigest = computeRequestTermsDigest(refundableQuote);
    const nonRefundableDigest = computeRequestTermsDigest(nonRefundableQuote);
    assert.match(refundableDigest, /^[a-f0-9]{64}$/);
    assert.notEqual(refundableDigest, nonRefundableDigest);

    // Key insertion order in terms must not alter the digest
    const reorderedRefundableDigest = computeRequestTermsDigest({
      ...refundableQuote,
      terms: {
        refundable: true,
        nights: 2,
        currency: 'EUR',
        amount: '450.00',
        merchant: 'Nordic Stay',
      },
    });
    assert.equal(reorderedRefundableDigest, refundableDigest);

    const payload = buildDecisionReceiptPayload({
      request_id: 'req-hotel-1',
      lobby_id: 'local-panel',
      decision: 'approved',
      agent_id: 'travel-agent',
      mandate_ref: 'mandate:travel-eu-2026',
      terms_digest: refundableDigest,
      decided_by: 'operator:alice',
      decided_at: '2026-12-07T10:00:00.000Z',
    });
    const receipt = signDecisionReceiptEd25519(payload, {
      privateKey: operatorKeys.privateKey,
      publicKey: operatorKeys.publicKey,
      signerId: 'operator:alice',
    });

    assert.equal(verifyDecisionReceiptEd25519(receipt, { expectedTermsDigest: refundableDigest }).valid, true);
    assert.equal(verifyDecisionReceiptEd25519(receipt, { expectedTermsDigest: nonRefundableDigest }).valid, false);
    assert.equal(verifyDecisionReceiptEd25519(receipt, { expectedPublicKey: altKeys.publicKey }).valid, false);

    // Tampering with decision invalidates receipt
    const tampered: DecisionReceipt = {
      ...receipt,
      payload: { ...receipt.payload, decision: 'rejected' },
    };
    assert.equal(verifyDecisionReceiptEd25519(tampered).valid, false);
  });

  await check('SSRF guardrails enforce loopback-only by default and HTTPS-only when remote is opted in', () => {
    assert.equal(validateDecisionHookUrl('http://127.0.0.1:4999/hook').ok, true);
    assert.equal(validateDecisionHookUrl('http://localhost:4999/hook').ok, true);
    assert.equal(validateDecisionHookUrl('https://signer.example.com/hook').ok, false);
    assert.equal(validateDecisionHookUrl('http://signer.example.com/hook', { allowRemote: true }).ok, false);
    assert.equal(validateDecisionHookUrl('https://169.254.169.254/latest/meta-data', { allowRemote: true }).ok, false);
    assert.equal(validateDecisionHookUrl('https://10.0.0.5/hook', { allowRemote: true }).ok, false);
    assert.equal(validateDecisionHookUrl('https://user:pass@signer.example.com/hook', { allowRemote: true }).ok, false);
    assert.equal(validateDecisionHookUrl('https://signer.example.com/hook', { allowRemote: true }).ok, true);
    assert.throws(() => createHttpDecisionHook({ url: 'https://signer.example.com/hook' }), /SSRF guard/);
  });

  await check('Programmatic onRequestDecision hook on LobbyServer signs receipt, enforces TOCTOU 409, and supports veto', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aos-decision-hook-'));
    let vetoNext = false;
    const store = new InMemoryLobbyStore(join(tmpDir, 'store.json'));
    const owner = 'did:ccd:mainnet:operator-owner';
    const lobby = await store.createLobby({
      lobby_id: 'lobby-decision-test',
      org_id: 'org-test',
      name: 'Decision Hook Lobby',
      status: 'active',
      visibility: 'public',
      connected_agent_ids: [],
      message_seq: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      created_by: owner,
    });

    const lobbyPort = await getFreePort();
    const server = await startLobbyServer({
      port: lobbyPort,
      store,
      autoDefaultLobby: false,
      onRequestDecision: async (ctx) => {
        if (vetoNext) {
          return { allow: false, status: 403, reason: 'Operator policy vetoed decision' };
        }
        return {
          allow: true,
          decision_receipt: signDecisionReceiptEd25519(ctx.receipt_payload, {
            privateKey: operatorKeys.privateKey,
            publicKey: operatorKeys.publicKey,
            signerId: owner,
          }),
        };
      },
    });

    const client = new LobbyClient({
      lobbyUrl: `http://127.0.0.1:${server.port}`,
      lobbyId: lobby.lobby_id,
      register: { type: 'lobby-register', display_name: 'TravelAgent' },
      heartbeatMs: 0,
      reconnect: false,
    });

    try {
      await client.connect();
      await waitForMessage(client, (m) => m.type === 'lobby-registered');

      const createdPromise = waitForMessage(client, (m) => m.type === 'lobby-request-created');
      client.send({
        type: 'lobby-request',
        category: 'general',
        title: 'Hotel booking quote (€450 refundable)',
        description: 'Confirm €450 refundable rate before reservation.',
        mandate_ref: 'mandate:travel-450-refundable',
        terms: { amount: '450', currency: 'EUR', refundable: true, nights: 2 },
      });
      const createdMsg = (await createdPromise) as Extract<LobbyToAgentMessage, { type: 'lobby-request-created' }>;
      const req = createdMsg.request;
      assert.equal(req.mandate_ref, 'mandate:travel-450-refundable');
      assert.match(req.terms_digest ?? '', /^[a-f0-9]{64}$/);

      const authHeaders = {
        Authorization: `Bearer ${issueSessionToken(owner, lobby.lobby_id)}`,
        'Content-Type': 'application/json',
      };

      // Stale expected_terms_digest -> 409 Conflict
      const conflictRes = await fetch(
        `http://127.0.0.1:${server.port}/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/requests/${req.request_id}/decide`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ decision: 'approved', expected_terms_digest: 'f'.repeat(64) }),
        },
      );
      assert.equal(conflictRes.status, 409);

      // Hook veto -> 403 and stays pending
      vetoNext = true;
      const vetoRes = await fetch(
        `http://127.0.0.1:${server.port}/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/requests/${req.request_id}/decide`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ decision: 'approved', expected_terms_digest: req.terms_digest }),
        },
      );
      assert.equal(vetoRes.status, 403);
      assert.equal((await store.getLobbyRequest(lobby.lobby_id, req.request_id))?.status, 'pending');

      // Happy path -> 200 with verified operator receipt on HTTP response, WS event, and /receipt endpoint
      vetoNext = false;
      const decidedWsPromise = waitForMessage(client, (m) => m.type === 'lobby-request-decided');
      const okRes = await fetch(
        `http://127.0.0.1:${server.port}/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/requests/${req.request_id}/decide`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ decision: 'approved', expected_terms_digest: req.terms_digest, decision_notes: 'Refundable confirmed' }),
        },
      );
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as { ok: boolean; request: { decision_receipt?: DecisionReceipt } };
      assert.equal(okBody.ok, true);
      assert.ok(okBody.request.decision_receipt);
      assert.equal(
        verifyDecisionReceiptEd25519(okBody.request.decision_receipt, {
          expectedPublicKey: operatorKeys.publicKey,
          expectedTermsDigest: req.terms_digest,
        }).valid,
        true,
      );

      const decidedWs = (await decidedWsPromise) as Extract<LobbyToAgentMessage, { type: 'lobby-request-decided' }>;
      assert.equal(decidedWs.request.decision_receipt?.payload_digest, okBody.request.decision_receipt.payload_digest);

      const receiptRes = await fetch(
        `http://127.0.0.1:${server.port}/api/v1/agent-lobby/lobbies/${lobby.lobby_id}/requests/${req.request_id}/receipt`,
      );
      assert.equal(receiptRes.status, 200);
      const receiptJson = (await receiptRes.json()) as { decision_receipt: DecisionReceipt; terms_digest: string };
      assert.equal(receiptJson.terms_digest, req.terms_digest);
      assert.equal(receiptJson.decision_receipt.payload.mandate_ref, 'mandate:travel-450-refundable');

      const events = await store.listEvents(lobby.lobby_id);
      assert.ok(events.some((e) => e.type === 'request_decided' && e.detail?.request_id === req.request_id));
    } finally {
      client.close();
      await server.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('Out-of-process loopback HTTP hook signs, rejects mismatched terms_digest (422), and fails closed on errors (502)', async () => {
    let behavior: 'sign' | 'mismatch' | 'veto' | 'error' = 'sign';
    const signer = await startLocalSignerServer({
      privateKey: operatorKeys.privateKey,
      publicKey: operatorKeys.publicKey,
      signerId: 'operator:local-signer',
      expectedToken: 'hook-secret-123',
      mode: () => behavior,
    });

    const hook = createHttpDecisionHook({
      url: signer.url,
      token: 'hook-secret-123',
      mode: 'fail-closed',
    });

    const baseRequest = {
      request_id: 'req-http-1',
      agent_id: 'agent-travel',
      agent_display_name: 'Travel Agent',
      category: 'general' as const,
      title: 'Book refundable stay',
      description: '€450 refundable room',
      status: 'pending' as const,
      mandate_ref: 'mandate:eu-hotel',
      terms: { amount: '450', currency: 'EUR', refundable: true },
      terms_digest: computeRequestTermsDigest({
        title: 'Book refundable stay',
        category: 'general',
        mandate_ref: 'mandate:eu-hotel',
        terms: { amount: '450', currency: 'EUR', refundable: true },
      }),
      created_at: '2026-12-07T10:00:00.000Z',
      updated_at: '2026-12-07T10:00:00.000Z',
    };

    try {
      const signed = await resolveRequestDecisionWithHook({
        lobbyId: 'local-1',
        request: baseRequest,
        decision: 'approved',
        decidedBy: 'panel',
        decisionNotes: 'ok',
        hook,
      });
      assert.equal(signed.ok, true);
      if (signed.ok) {
        assert.ok(signed.decision_receipt);
        assert.equal(verifyDecisionReceiptEd25519(signed.decision_receipt, { expectedPublicKey: operatorKeys.publicKey }).valid, true);
      }

      behavior = 'mismatch';
      const mismatch = await resolveRequestDecisionWithHook({
        lobbyId: 'local-1',
        request: baseRequest,
        decision: 'approved',
        decidedBy: 'panel',
        decisionNotes: 'ok',
        hook,
      });
      assert.equal(mismatch.ok, false);
      if (!mismatch.ok) assert.equal(mismatch.status, 422);

      behavior = 'error';
      const errored = await resolveRequestDecisionWithHook({
        lobbyId: 'local-1',
        request: baseRequest,
        decision: 'approved',
        decidedBy: 'panel',
        decisionNotes: 'ok',
        hook,
      });
      assert.equal(errored.ok, false);
      if (!errored.ok) assert.equal(errored.status, 502);
    } finally {
      await new Promise<void>((r) => signer.server.close(() => r()));
    }
  });

  await check('Direct client-signed decision_receipt is verified and tampered signatures are rejected (400)', async () => {
    const terms = { amount: '450', currency: 'EUR', refundable: true };
    const req = {
      request_id: 'req-client-1',
      agent_id: 'agent-travel',
      agent_display_name: 'Travel Agent',
      category: 'general' as const,
      title: 'Hotel stay',
      description: 'Confirm quote',
      status: 'pending' as const,
      mandate_ref: 'mandate:client-signed',
      terms,
      terms_digest: computeRequestTermsDigest({ title: 'Hotel stay', category: 'general', mandate_ref: 'mandate:client-signed', terms }),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const nowIso = new Date().toISOString();
    const payload = buildDecisionReceiptPayload({
      request_id: req.request_id,
      lobby_id: 'local-1',
      decision: 'approved',
      agent_id: req.agent_id,
      mandate_ref: req.mandate_ref,
      terms_digest: req.terms_digest,
      decided_by: 'reviewer-bot',
      decided_at: nowIso,
    });
    const receipt = signDecisionReceiptEd25519(payload, {
      privateKey: operatorKeys.privateKey,
      publicKey: operatorKeys.publicKey,
      signerId: 'reviewer-bot',
    });

    const accepted = await resolveRequestDecisionWithHook({
      lobbyId: 'local-1',
      request: req,
      decision: 'approved',
      decidedBy: 'reviewer-bot',
      decisionNotes: 'checked',
      decidedAt: nowIso,
      clientReceipt: receipt,
    });
    assert.equal(accepted.ok, true);
    if (accepted.ok) {
      assert.equal(accepted.decision_receipt?.payload_digest, receipt.payload_digest);
    }

    const tamperedReceipt: DecisionReceipt = {
      ...receipt,
      signature: 'A'.repeat(86),
    };
    const rejected = await resolveRequestDecisionWithHook({
      lobbyId: 'local-1',
      request: req,
      decision: 'approved',
      decidedBy: 'reviewer-bot',
      decisionNotes: 'checked',
      decidedAt: nowIso,
      clientReceipt: tamperedReceipt,
    });
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.status, 400);
  });

  await check('Live Local Panel Server E2E invokes loopback signing hook across both Requests card and Unified Approvals Inbox', async () => {
    const signer = await startLocalSignerServer({
      privateKey: operatorKeys.privateKey,
      publicKey: operatorKeys.publicKey,
      signerId: 'operator:panel-e2e',
      expectedToken: 'panel-hook-token',
    });
    const port = await getFreePort();
    const repoRoot = resolve(import.meta.dirname ?? __dirname, '../..');
    const tsxCli = join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
    const panelScript = join(repoRoot, 'agent-os/scripts/agent-os-panel-server.ts');

    const child: ChildProcess = spawn(
      process.execPath,
      [tsxCli, panelScript, '--no-relay', '--port', String(port), '--decision-hook-url', signer.url],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          AGENT_OS_LOBBY_URL: '',
          AGENT_OS_DECISION_HOOK_TOKEN: 'panel-hook-token',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stderrBuf = '';
    child.stderr?.on('data', (d) => { stderrBuf += d.toString(); });
    let stdoutBuf = '';
    child.stdout?.on('data', (d) => { stdoutBuf += d.toString(); });

    try {
      // Wait for AGENT_OS_READY payload (emitted only after HTTP server is bound)
      const boundPanelPort = await new Promise<number>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error(`Panel server timed out starting. stderr: ${stderrBuf}`)), 15_000);
        let outBuf = '';
        child.stdout?.on('data', (d) => {
          outBuf += d.toString();
          const match = outBuf.match(/AGENT_OS_READY:(\{[^\r\n]+\})/);
          if (match) {
            clearTimeout(timer);
            try {
              const payload = JSON.parse(match[1]) as { panelPort?: number };
              resolveReady(payload.panelPort ?? port);
            } catch {
              resolveReady(port);
            }
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`Panel server exited early (${code}). stderr: ${stderrBuf}`));
        });
      });

      const base = `http://127.0.0.1:${boundPanelPort}`;

      // Pair as the human operator would (one-time code printed in the terminal). Approval decisions
      // sign a DecisionReceipt: loopback alone is not the owner, so they need this paired factor.
      const pairDeadline = Date.now() + 20_000;
      let operatorSession = '';
      while (!operatorSession && Date.now() < pairDeadline) {
        const code = /\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/.exec(stdoutBuf)?.[1];
        if (code) {
          const pr = await fetch(`${base}/api/workbench/operator/pair`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base },
            body: JSON.stringify({ code }),
          });
          const pj = (await pr.json().catch(() => ({}))) as { operatorSession?: string };
          if (pr.status === 200 && typeof pj.operatorSession === 'string') operatorSession = pj.operatorSession;
        }
        if (!operatorSession) await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(operatorSession, 'the Panel prints a pairing code the operator can redeem');
      const operatorHeaders = { 'Content-Type': 'application/json', Origin: base, 'X-Agent-OS-Operator-Session': operatorSession };

      // 1) Create two requests with structured terms + mandate_ref
      const create1 = await fetch(`${base}/api/v1/agent-lobby/lobbies/local/requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agent_id: 'hotel-agent',
          agent_display_name: 'Hotel Agent',
          category: 'general',
          title: 'Hotel Stay €450 (Refundable)',
          description: 'Refundable rate ready for approval',
          mandate_ref: 'mandate:concordium-travel-01',
          terms: { price: '450', currency: 'EUR', refundable: true, nights: 2 },
        }),
      });
      assert.equal(create1.status, 201);
      const { request: r1 } = (await create1.json()) as { request: { request_id: string; terms_digest: string } };
      assert.match(r1.terms_digest, /^[a-f0-9]{64}$/);

      const create2 = await fetch(`${base}/api/v1/agent-lobby/lobbies/local/requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agent_id: 'hotel-agent',
          agent_display_name: 'Hotel Agent',
          category: 'general',
          title: 'Hotel Stay €450 (Non-Refundable)',
          description: 'Non-refundable rate',
          mandate_ref: 'mandate:concordium-travel-01',
          terms: { price: '450', currency: 'EUR', refundable: false, nights: 2 },
        }),
      });
      assert.equal(create2.status, 201);
      const { request: r2 } = (await create2.json()) as { request: { request_id: string; terms_digest: string } };
      assert.notEqual(r1.terms_digest, r2.terms_digest);

      // Verify both appear in Unified Approvals Inbox with terms_digest metadata
      const unifiedRes = await fetch(`${base}/api/approvals/unified`);
      assert.equal(unifiedRes.status, 200);
      const unifiedJson = (await unifiedRes.json()) as { items: Array<{ source: string; sourceId: string; metadata?: Record<string, unknown> }> };
      const u1 = unifiedJson.items.find((i) => i.source === 'lobby' && i.sourceId === r1.request_id);
      assert.ok(u1, 'Local lobby request should appear in Unified Approvals Inbox');
      assert.equal(u1?.metadata?.terms_digest, r1.terms_digest);

      // 2) Cross-site origin is rejected (403)
      const csrfRes = await fetch(`${base}/api/v1/agent-lobby/lobbies/local/requests/${r1.request_id}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ decision: 'approved' }),
      });
      assert.equal(csrfRes.status, 403);

      // 2b) A same-user agent (loopback, forged same-origin Origin, no operator session) cannot decide.
      const agentRes = await fetch(`${base}/api/v1/agent-lobby/lobbies/local/requests/${r1.request_id}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ decision: 'approved', expected_terms_digest: r1.terms_digest }),
      });
      assert.equal(agentRes.status, 403);
      assert.equal(((await agentRes.json()) as { code?: string }).code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');
      const agentUnified = await fetch(`${base}/api/approvals/unified/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ source: 'lobby', sourceId: r2.request_id, decision: 'approved', expected_terms_digest: r2.terms_digest }),
      });
      assert.equal(agentUnified.status, 403);
      assert.equal(signer.received.length, 0, 'no receipt is signed for an agent-originated decision');

      // 3) Stale terms_digest returns 409 Conflict
      const staleRes = await fetch(`${base}/api/v1/agent-lobby/lobbies/local/requests/${r1.request_id}/decide`, {
        method: 'POST',
        headers: operatorHeaders,
        body: JSON.stringify({ decision: 'approved', expected_terms_digest: r2.terms_digest }),
      });
      assert.equal(staleRes.status, 409);

      // 4) Decide r1 via Requests card endpoint -> signed receipt returned & persisted
      const decide1 = await fetch(`${base}/api/v1/agent-lobby/lobbies/local/requests/${r1.request_id}/decide`, {
        method: 'POST',
        headers: operatorHeaders,
        body: JSON.stringify({ decision: 'approved', expected_terms_digest: r1.terms_digest, decision_notes: 'Approved refundable' }),
      });
      assert.equal(decide1.status, 200);
      const d1Body = (await decide1.json()) as { ok: boolean; request: { decision_receipt?: DecisionReceipt } };
      assert.ok(d1Body.request.decision_receipt);
      assert.equal(
        verifyDecisionReceiptEd25519(d1Body.request.decision_receipt, {
          expectedPublicKey: operatorKeys.publicKey,
          expectedTermsDigest: r1.terms_digest,
        }).valid,
        true,
      );

      // 5) Decide r2 via Unified Approvals Inbox -> ALSO invokes the same hook & signs receipt
      const decide2 = await fetch(`${base}/api/approvals/unified/decide`, {
        method: 'POST',
        headers: operatorHeaders,
        body: JSON.stringify({
          source: 'lobby',
          sourceId: r2.request_id,
          decision: 'rejected',
          expected_terms_digest: r2.terms_digest,
          notes: 'Non-refundable rejected',
        }),
      });
      assert.equal(decide2.status, 200);
      const d2Body = (await decide2.json()) as { ok: boolean; request: { decision_receipt?: DecisionReceipt } };
      assert.ok(d2Body.request.decision_receipt);
      assert.equal(d2Body.request.decision_receipt.payload.decision, 'rejected');
      assert.equal(
        verifyDecisionReceiptEd25519(d2Body.request.decision_receipt, {
          expectedPublicKey: operatorKeys.publicKey,
          expectedTermsDigest: r2.terms_digest,
        }).valid,
        true,
      );

      // 6) Standalone receipt endpoint returns exact receipt
      const rcpt1 = await fetch(`${base}/api/v1/agent-lobby/lobbies/local/requests/${r1.request_id}/receipt`);
      assert.equal(rcpt1.status, 200);
      const rcpt1Body = (await rcpt1.json()) as { decision_receipt: DecisionReceipt; terms_digest: string };
      assert.equal(rcpt1Body.terms_digest, r1.terms_digest);
      assert.equal(rcpt1Body.decision_receipt.payload.request_id, r1.request_id);
      assert.equal(signer.received.length, 2);
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)} | cause=${String((err as { cause?: unknown })?.cause)} | panel_stderr=${stderrBuf.slice(-1000)}`);
    } finally {
      child.kill();
      await new Promise<void>((r) => signer.server.close(() => r()));
    }
  });

  await check('ES256 (WebAuthn / Derived Passkey) receipt signing, JWK verification, and tamper rejection', async () => {
    const ecKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const terms = { amount: '450', currency: 'EUR', refundable: true };
    const termsDigest = computeRequestTermsDigest({
      title: 'Passkey-approved quote',
      category: 'general',
      mandate_ref: 'mandate:passkey-01',
      terms,
    });
    const payload = buildDecisionReceiptPayload({
      request_id: 'req-es256-1',
      lobby_id: 'local-passkey',
      decision: 'approved',
      agent_id: 'travel-agent',
      mandate_ref: 'mandate:passkey-01',
      terms_digest: termsDigest,
      decided_by: 'passkey:user-1',
      decided_at: new Date().toISOString(),
    });
    const receipt = signDecisionReceiptEs256(payload, {
      privateKey: ecKeys.privateKey,
      publicKey: ecKeys.publicKey,
      signerId: 'passkey:user-1',
    });
    const jwkStr = JSON.stringify(ecKeys.publicKey.export({ format: 'jwk' }));
    assert.equal(verifyDecisionReceiptEs256(receipt, { expectedPublicKey: jwkStr, expectedTermsDigest: termsDigest }).valid, true);
    assert.equal(verifyDecisionReceipt(receipt, { expectedTermsDigest: termsDigest }).valid, true);
    assert.equal(verifyDecisionReceiptEs256(receipt, { expectedTermsDigest: '1'.repeat(64) }).valid, false);

    // Pre-commit hook pipeline accepts valid ES256 client receipt and rejects tampered ES256 signature
    const okRes = await resolveRequestDecisionWithHook({
      lobbyId: 'local-passkey',
      request: {
        request_id: 'req-es256-1',
        agent_id: 'travel-agent',
        agent_display_name: 'Travel Agent',
        category: 'general',
        title: 'Passkey-approved quote',
        description: 'Confirm quote',
        status: 'pending',
        mandate_ref: 'mandate:passkey-01',
        terms,
        terms_digest: termsDigest,
        created_at: payload.decided_at,
        updated_at: payload.decided_at,
      },
      decision: 'approved',
      decidedBy: 'passkey:user-1',
      decisionNotes: 'passkey ok',
      decidedAt: payload.decided_at,
      clientReceipt: receipt,
    });
    assert.equal(okRes.ok, true);

    const badRes = await resolveRequestDecisionWithHook({
      lobbyId: 'local-passkey',
      request: {
        request_id: 'req-es256-1',
        agent_id: 'travel-agent',
        agent_display_name: 'Travel Agent',
        category: 'general',
        title: 'Passkey-approved quote',
        description: 'Confirm quote',
        status: 'pending',
        mandate_ref: 'mandate:passkey-01',
        terms,
        terms_digest: termsDigest,
        created_at: payload.decided_at,
        updated_at: payload.decided_at,
      },
      decision: 'approved',
      decidedBy: 'passkey:user-1',
      decisionNotes: 'passkey bad',
      decidedAt: payload.decided_at,
      clientReceipt: { ...receipt, signature: 'A'.repeat(86) },
    });
    assert.equal(badRes.ok, false);
    if (!badRes.ok) assert.equal(badRes.status, 400);
  });

  await check('Concordium account signature receipt verifies via @concordium/web-sdk and rejects swapped terms', async () => {
    const seedHex = '11'.repeat(32);
    const privKey = createPrivateKey({
      key: Buffer.from('302e020100300506032b657004220420' + seedHex, 'hex'),
      format: 'der',
      type: 'pkcs8',
    });
    const verifyKey = createPublicKey(privKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    const ccdAccount = AccountAddress.fromBuffer(new Uint8Array(32).fill(7).buffer);
    const accountInfo = {
      accountAddress: ccdAccount,
      accountThreshold: 1,
      accountCredentials: {
        0: {
          value: {
            contents: {
              credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey } } },
            },
          },
        },
      },
    } as any;

    const terms = { merchant: 'Nordic Stay', amount: '450', currency: 'EUR', refundable: true };
    const termsDigest = computeRequestTermsDigest({
      title: 'Hotel booking',
      category: 'general',
      mandate_ref: 'mandate:ccd-hotel',
      terms,
    });
    const payload = buildDecisionReceiptPayload({
      request_id: 'req-ccd-1',
      lobby_id: 'local-ccd',
      decision: 'approved',
      agent_id: 'ccd-agent',
      mandate_ref: 'mandate:ccd-hotel',
      terms_digest: termsDigest,
      decided_by: ccdAccount.address,
      decided_at: '2026-12-07T11:30:00.000Z',
    });
    const bytes = canonicalDecisionReceiptBytes(payload);
    const sigMap = await buildAccountSigner(seedHex).sign(Uint8Array.from(bytes).buffer);
    const receipt: DecisionReceipt = {
      payload,
      payload_digest: computeDecisionReceiptPayloadDigest(payload),
      signer: { scheme: 'concordium-account', id: ccdAccount.address },
      signature: JSON.stringify(sigMap),
      metadata: { account_signature: sigMap },
    };

    const ok = await verifyDecisionReceiptConcordium(receipt, accountInfo, {
      expectedTermsDigest: termsDigest,
      expectedAccountAddress: ccdAccount.address,
    });
    assert.equal(ok.valid, true);

    const swappedDigest = computeRequestTermsDigest({
      title: 'Hotel booking',
      category: 'general',
      mandate_ref: 'mandate:ccd-hotel',
      terms: { ...terms, refundable: false },
    });
    const badTerms = await verifyDecisionReceiptConcordium(receipt, accountInfo, { expectedTermsDigest: swappedDigest });
    assert.equal(badTerms.valid, false);
    assert.equal(badTerms.reason, 'TERMS_DIGEST_MISMATCH');

    const otherAccount = AccountAddress.fromBuffer(new Uint8Array(32).fill(9).buffer);
    const wrongAcct = await verifyDecisionReceiptConcordium(receipt, accountInfo, {
      expectedAccountAddress: otherAccount.address,
    });
    assert.equal(wrongAcct.valid, false);
    assert.equal(wrongAcct.reason, 'SIGNER_ACCOUNT_MISMATCH');
  });

  await check('WalletHandoffManager supports decision_sign non-custodially and blocks private keys and replays', () => {
    const handoff = new WalletHandoffManager();
    const session = handoff.start('decision_sign', {
      request_id: 'req-wh-1',
      decision: 'approved',
      terms_digest: 'a'.repeat(64),
    });
    const completed = handoff.complete(session.nonce, {
      accountAddress: '3kBx2h5Y2veb4hZgAJWPrr8GvQSpLAM5WhUXrvHtx9x6965947',
      decision_receipt: { payload_digest: 'b'.repeat(64) },
    });
    assert.equal(completed.ok, true);
    if (completed.ok) {
      assert.equal(completed.session.result?.decision_receipt?.payload_digest, 'b'.repeat(64));
    }
    const replay = handoff.complete(session.nonce, { decision_receipt: { payload_digest: 'b'.repeat(64) } });
    assert.equal(replay.ok, false);
    assert.throws(() => handoff.start('decision_sign', { privateKey: 'nope' }), /Private keys/);
  });

  await check('Offline CLI `agent-os verify-receipt` returns exit 0 on matching terms and exit 1 on swapped terms', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aos-verify-receipt-cli-'));
    const repoRoot = resolve(import.meta.dirname ?? __dirname, '../..');
    try {
      const refundableTerms = {
        title: 'Hotel stay €450',
        category: 'general',
        mandate_ref: 'mandate:cli-test',
        terms: { amount: '450', currency: 'EUR', refundable: true },
      };
      const nonRefundableTerms = {
        ...refundableTerms,
        terms: { amount: '450', currency: 'EUR', refundable: false },
      };
      const digest = computeRequestTermsDigest(refundableTerms);
      const payload = buildDecisionReceiptPayload({
        request_id: 'req-cli-1',
        lobby_id: 'local-cli',
        decision: 'approved',
        agent_id: 'travel-agent',
        mandate_ref: 'mandate:cli-test',
        terms_digest: digest,
        decided_by: 'operator:cli',
        decided_at: '2026-12-07T11:35:00.000Z',
      });
      const receipt = signDecisionReceiptEd25519(payload, {
        privateKey: operatorKeys.privateKey,
        publicKey: operatorKeys.publicKey,
        signerId: 'operator:cli',
      });

      const receiptFile = join(tmpDir, 'receipt.json');
      const goodTermsFile = join(tmpDir, 'terms-good.json');
      const badTermsFile = join(tmpDir, 'terms-bad.json');
      writeFileSync(receiptFile, JSON.stringify(receipt, null, 2), 'utf8');
      writeFileSync(goodTermsFile, JSON.stringify(refundableTerms, null, 2), 'utf8');
      writeFileSync(badTermsFile, JSON.stringify(nonRefundableTerms, null, 2), 'utf8');

      const out = execFileSync(
        process.execPath,
        [join(repoRoot, 'bin/agent-os.mjs'), 'verify-receipt', receiptFile, '--terms', goodTermsFile, '--json'],
        { encoding: 'utf8', cwd: repoRoot },
      );
      const parsed = JSON.parse(out) as { valid: boolean; decision: string };
      assert.equal(parsed.valid, true);
      assert.equal(parsed.decision, 'approved');

      let failedAsExpected = false;
      try {
        execFileSync(
          process.execPath,
          [join(repoRoot, 'bin/agent-os.mjs'), 'verify-receipt', receiptFile, '--terms', badTermsFile, '--json'],
          { encoding: 'utf8', cwd: repoRoot, stdio: 'pipe' },
        );
      } catch (err: any) {
        failedAsExpected = err?.status === 1;
      }
      assert.equal(failedAsExpected, true, 'verify-receipt CLI must exit 1 when terms do not match receipt');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  console.log(`\nverify-decision-hooks: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
