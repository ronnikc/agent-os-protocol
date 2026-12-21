// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 18.3.0 (`AO-18D`) Verification Gate — Cohesive Live Panel Control Plane
 * (SSE Event Bus, Compliance/Policy Cockpit, Escrow/Fizzl Console, Pair-Phone SVG QR,
 * Eval Replay & Sandbox Refusal Timeline).
 */

import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { VerifierGatedEscrowEngine } from '@agent-os-protocol/concordium-commerce';
import { CompanionPairingManager, UnifiedDecisionReceiptStore } from '@agent-os/lobby-server';
import { handleComplianceRoutes } from './panel-routes/compliance-routes.js';
import { handleEscrowRoutes } from './panel-routes/escrow-routes.js';
import {
  handlePanelEventsAndCompanionRoutes,
  PanelLiveEventBus,
  renderInlineQrSvg,
} from './panel-routes/events-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}:`, err instanceof Error ? err.message : String(err));
  }
}

function parseJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>);
      } catch {
        resolveBody({});
      }
    });
  });
}

function sendJson(res: ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function main(): Promise<void> {
  console.log('verify-panel-cockpit-live — Phase 18 Sprint 18.3.0 Live Panel Control Plane & SSE Gate\n');

  const tmpWs = mkdtempSync(join(tmpdir(), 'agent-os-panel-18d-'));
  writeFileSync(
    join(tmpWs, '.agent-os-eval.json'),
    JSON.stringify({
      schema: 'agent-os-eval-replay/v1',
      winner: 'local-qwen-32b',
      models: [
        { model: 'local-qwen-32b', passRate: 0.95, avgCostUsd: 0 },
        { model: 'cloud-baseline', passRate: 0.92, avgCostUsd: 0.042 },
      ],
    }),
    'utf8',
  );

  const eventBus = new PanelLiveEventBus(50);
  const companionManager = new CompanionPairingManager();
  const receiptStore = new UnifiedDecisionReceiptStore();
  const escrowEngine = new VerifierGatedEscrowEngine();

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const ctx: PanelRouteContext = {
      req,
      res,
      url,
      path: url.pathname,
      method: req.method || 'GET',
      parseBody: parseJsonBody,
      sendJson,
      isAllowedLocalMutation: () => true,
      matchRoute: () => null,
      broadcastWs: () => {},
    };

    void (async () => {
      if (
        await handlePanelEventsAndCompanionRoutes(ctx, {
          eventBus,
          companionManager,
          localLobbyId: 'local-panel-18d',
          listPendingApprovals: async () => [{ id: 'r1', title: 'Pending review' }],
          repoRoot: REPO_ROOT,
          getActiveWorkspaceDir: () => tmpWs,
        })
      ) {
        return;
      }
      if (
        await handleComplianceRoutes(ctx, {
          localLobbyId: 'local-panel-18d',
          unifiedReceiptStore: receiptStore,
          getActiveWorkspaceDir: () => tmpWs,
          onEvent: (type, payload) => {
            eventBus.publish(type, payload);
          },
        })
      ) {
        return;
      }
      if (
        await handleEscrowRoutes(ctx, {
          getEngine: () => escrowEngine,
          getActiveWorkspaceDir: () => tmpWs,
          onEvent: (type, payload) => {
            eventBus.publish(type, payload);
          },
        })
      ) {
        return;
      }
      sendJson(res, { ok: false, error: 'Not found' }, 404);
    })();
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await test('1. Live SSE stream (/api/events) delivers real-time events and redacts secrets', async () => {
      const controller = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
      assert.ok(sseRes.body, 'SSE response must have a readable stream body');

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const readUntil = async (needle: string, timeoutMs = 4_000): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (!buffer.includes(needle)) {
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for SSE chunk containing "${needle}". Buffer: ${buffer.slice(0, 400)}`);
          }
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
        }
      };

      await readUntil('event: connected');

      // Emit an event containing a secret API key & password field -> must be redacted on wire!
      const emitRes = await fetch(`${baseUrl}/api/events/emit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'capability_refused',
          payload: {
            agentId: 'browser-agent',
            action: 'browser_submit',
            resource: 'https://shop.example/pay',
            reasonCode: 'BROWSER_MUTATION_RECEIPT_REQUIRED',
            reason: 'Missing receipt; leaked key sk-ant-api03-SUPERSECRET1234567890ABCDEF must not appear',
            api_key: 'raw-secret-value',
          },
        }),
      });
      assert.equal(emitRes.status, 200);
      await readUntil('event: capability_refused');
      assert.ok(!buffer.includes('SUPERSECRET1234567890ABCDEF'), 'API key must be redacted before SSE broadcast');
      assert.ok(!buffer.includes('raw-secret-value'), 'forbidden secret keys must be redacted');
      assert.ok(buffer.includes('[REDACTED]'), 'expected [REDACTED] placeholder in SSE event');

      controller.abort();
      await reader.cancel().catch(() => undefined);
    });

    await test('2. Compliance export, offline verify & interactive PolicyRuleSet evaluation stream refusal events', async () => {
      const expRes = await fetch(`${baseUrl}/api/compliance/export?framework=eu-ai-act`);
      assert.equal(expRes.status, 200);
      const expBody = (await expRes.json()) as { ok: boolean; pack: { framework: string; packSha256: string } };
      assert.equal(expBody.ok, true);
      assert.equal(expBody.pack.framework, 'eu-ai-act');
      assert.equal(expBody.pack.packSha256.length, 64);

      const verRes = await fetch(`${baseUrl}/api/compliance/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack: expBody.pack }),
      });
      assert.equal(verRes.status, 200);
      const verBody = (await verRes.json()) as { ok: boolean; valid: boolean };
      assert.equal(verBody.valid, true);

      const polRes = await fetch(`${baseUrl}/api/compliance/policy/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ruleSet: {
            version: 1,
            name: 'test-policy',
            defaultEffect: 'allow',
            rules: [{ id: 'deny-over-50', effect: 'deny', actions: ['pay-x402'], maxAmountUsd: 50 }],
          },
          context: { agentId: 'panel-tester', action: 'pay-x402', resource: 'https://api.example/x', amountUsd: 120 },
        }),
      });
      assert.equal(polRes.status, 200);
      const polBody = (await polRes.json()) as { ok: boolean; evaluation: { allowed: boolean } };
      assert.equal(polBody.evaluation.allowed, false);

      const refRes = await fetch(`${baseUrl}/api/sandbox/refusals`);
      const refBody = (await refRes.json()) as { ok: boolean; refusals: Array<{ reasonCode: string }> };
      assert.equal(refBody.ok, true);
      assert.ok(refBody.refusals.length >= 2, 'expected browser & policy refusals in live timeline');
    });

    await test('3. Escrow & Fizzl Facilitator routes expose self-hosted default + Fizzl presets and emit escrow_updated', async () => {
      const facRes = await fetch(`${baseUrl}/api/escrow/facilitators`);
      assert.equal(facRes.status, 200);
      const facBody = (await facRes.json()) as {
        ok: boolean;
        defaultPresetId: string;
        presets: Array<{ id: string }>;
      };
      assert.equal(facBody.defaultPresetId, 'self-hosted');
      assert.ok(facBody.presets.some((p) => p.id === 'fizzl-mainnet-sponsored'));
      assert.ok(facBody.presets.some((p) => p.id === 'fizzl-testnet-sponsored'));

      const createRes = await fetch(`${baseUrl}/api/escrow/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          buyerId: 'buyer-1',
          sellerId: 'seller-1',
          asset: 'CCD',
          amount: '12.00',
          network: 'ccd:testnet',
          verifierContract: {
            id: 'ver_esc_18d',
            kind: 'file-exists',
            description: 'Deliverable exists',
            targetPath: 'deliverable.json',
            required: true,
          },
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { ok: boolean; escrow: { escrowId: string } };
      assert.equal(created.ok, true);

      const recentRes = await fetch(`${baseUrl}/api/events/recent`);
      const recent = (await recentRes.json()) as { events: Array<{ type: string }> };
      assert.ok(recent.events.some((e) => e.type === 'escrow_updated'), 'expected escrow_updated SSE event');
    });

    await test('4. Pair-Phone QR endpoint returns inline SVG QR, companion.html#pair URL & serves companion.html locally', async () => {
      const svg = renderInlineQrSvg('http://127.0.0.1:4190/companion.html#pair=demo');
      assert.ok(svg.startsWith('<svg ') && svg.includes('</svg>') && !svg.includes('<script'));

      // Independent QR reference, byte mode version 20-L and mask 0, without the quiet zone.
      const matrix = new Uint8Array(97 * 97);
      for (const match of svg.matchAll(/M(\d+) (\d+)h/g)) matrix[(Number(match[2])-4)*97 + Number(match[1])-4] = 1;
      assert.equal(createHash('sha256').update(matrix.join('')).digest('hex'),
        'fa230a81498183c70da5992dccb427fbd079e8690be4eda44d0c6137a1fabe35');
      assert.equal(renderInlineQrSvg('z'.repeat(859)), '');

      const pairRes = await fetch(`${baseUrl}/api/companion/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberRole: 'owner', ttlMs: 120_000 }),
      });
      assert.equal(pairRes.status, 200);
      const pairBody = (await pairRes.json()) as {
        ok: boolean;
        pairingToken: string;
        pairUrl: string;
        qrSvg: string;
        ttlSeconds: number;
      };
      assert.equal(pairBody.ok, true);
      assert.ok(pairBody.pairingToken.includes('.'));
      assert.ok(pairBody.pairUrl.includes('/companion.html#pair='));
      assert.ok(pairBody.qrSvg.startsWith('<svg '));
      assert.equal(pairBody.ttlSeconds, 120);

      const compHtmlRes = await fetch(`${baseUrl}/companion.html`);
      assert.equal(compHtmlRes.status, 200);
      const compHtml = await compHtmlRes.text();
      assert.match(compHtml, /Agent OS/i);

      const endpoint = baseUrl + '/api/v1/agent-lobby/local-panel-18d/companion/';
      const claim = await fetch(endpoint + 'claim', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: pairBody.pairingToken }) });
      assert.equal(claim.status, 200);
      const { session } = await claim.json() as { session: { canSign: boolean; sessionToken: string } };
      assert.equal(session.canSign, false);
      const headers = { 'X-Companion-Session': session.sessionToken };
      const pending = await fetch(endpoint + 'approvals', { headers });
      assert.deepEqual((await pending.json() as { approvals: unknown[] }).approvals, [{ id: 'r1', title: 'Pending review' }]);
      assert.equal((await fetch(endpoint + 'revoke', { method: 'POST', headers })).status, 200);
      assert.equal((await fetch(endpoint + 'approvals', { headers })).status, 401);

      const cosignRes = await fetch(`${baseUrl}/api/companion/cosign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: 'req_phone_1', signerId: 'phone:passkey', decision: 'approved' }),
      });
      assert.equal(cosignRes.status, 200);
    });

    await test('5. Eval Replay endpoint reads workspace .agent-os-eval.json & Panel frontend assets wire all Phase 18 views', async () => {
      const evalRes = await fetch(`${baseUrl}/api/eval/replay/latest`);
      assert.equal(evalRes.status, 200);
      const evalBody = (await evalRes.json()) as { ok: boolean; source: string; report: { winner: string } };
      assert.equal(evalBody.ok, true);
      assert.equal(evalBody.source, 'workspace_file');
      assert.equal(evalBody.report.winner, 'local-qwen-32b');

      const indexHtml = readFileSync(join(REPO_ROOT, 'agent-os-panel', 'index.html'), 'utf8');
      const cpJs = readFileSync(join(REPO_ROOT, 'agent-os-panel', 'tabs', 'control-plane-live.js'), 'utf8');
      const opsJs = readFileSync(join(REPO_ROOT, 'agent-os-panel', 'tabs', 'ops-cockpit.js'), 'utf8');

      assert.ok(existsSync(join(REPO_ROOT, 'agent-os-panel', 'tabs', 'control-plane-live.js')));
      assert.match(indexHtml, /id="btn-pair-phone-qr"/);
      assert.match(indexHtml, /id="sse-live-indicator"/);
      // Tab modules are imported by the external entry module (strict CSP: no inline <script>).
      assert.match(indexHtml, /<script type="module" src="main\.js"><\/script>/);
      assert.match(readFileSync(join(REPO_ROOT, 'agent-os-panel', 'main.js'), 'utf8'), /import '\.\/tabs\/control-plane-live\.js'/);
      assert.match(cpJs, /EventSource\('\/api\/events'\)/);
      assert.match(cpJs, /\/api\/companion\/pair/);
      assert.match(cpJs, /\/api\/compliance\/export/);
      assert.match(cpJs, /\/api\/escrow\/facilitators/);
      assert.match(cpJs, /\/api\/eval\/replay\/latest/);
      assert.match(cpJs, /\/api\/sandbox\/refusals/);
      assert.match(opsJs, /mountPhase18ControlPlaneSections/);
    });
  } finally {
    eventBus.closeAll();
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(tmpWs, { recursive: true, force: true });
  }

  console.log(`\nverify-panel-cockpit-live: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
