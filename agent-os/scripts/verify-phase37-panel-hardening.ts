// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 fix wave (X1) — Panel hardening against a same-user local process.
 *
 * Boots the REAL local Panel and proves over HTTP:
 *   1. audit flood: 10,000 grant-less / bogus dispatches from a process WITHOUT the operator factor
 *      are rate limited (429 `CONTROLLER_DISPATCH_RATE_LIMITED`, nothing audited), the few that are
 *      audited are held to their own bounded share and never recorded as `system` lifecycle entries,
 *      and the session's lifecycle entry plus the agent's real (grant-bearing) step survive; the agent
 *      can still act afterwards;
 *   2. operator nonce buckets: every loopback address (all of 127/8, ::1, ::ffff:127.x) is ONE client,
 *      so rotating source addresses does not buy extra nonces; a global bucket caps everything; the
 *      paired operator bypasses both (never locked out). An unpaired receipt-only caller CAN be rate
 *      limited by a local process: denial of service only, never a bypass (documented);
 *   3. `POST /api/messages` (the old `appendMessage` arity crash) stores a message; invalid JSON,
 *      `message_type` outside the protocol enum and a markup `type` tag answer 400;
 *   4. a rejected request handler becomes a JSON 500 `PANEL_INTERNAL_ERROR` and the Panel keeps serving
 *      (JSON `null` bodies make several legacy handlers throw).
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { Agent, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootControllerPanel, type ControllerPanel } from './controller-test-harness.js';

let passed = 0;
let failed = 0;
let skipped = 0;
async function check(name: string, fn: () => Promise<void | 'skip'>): Promise<void> {
  try {
    const r = await fn();
    if (r === 'skip') {
      skipped += 1;
      return;
    }
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

interface Res {
  status: number;
  text: string;
  json: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
}

function req(
  port: number,
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string>,
  opts: { agent?: Agent; localAddress?: string } = {},
): Promise<Res> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        ...(opts.agent ? { agent: opts.agent } : { agent: false }),
        ...(opts.localAddress ? { localAddress: opts.localAddress } : {}),
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // not JSON
          }
          resolveReq({ status: res.statusCode ?? 0, text, json, headers: res.headers });
        });
      },
    );
    r.on('error', rejectReq);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-panel-hardening — Sprint 37.4.0 X1 (real Panel HTTP)\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-panel-hardening-'));
  const ws = join(tmp, 'ws');
  mkdirSync(ws, { recursive: true });
  let panel: ControllerPanel | null = null;

  try {
    panel = await bootControllerPanel({
      // The audit checks need a terminal session, not the OS sandbox: fall back to the host where no
      // sandbox exists (Windows, or Linux without bwrap); see verify-phase37-isolation-sandbox.
      env: { AGENT_OS_USER_DATA_DIR: join(tmp, 'ud'), AGENT_OS_ACTIVE_WORKSPACE_DIR: ws, AGENT_OS_LOBBY_URL: '', AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL: '1' },
    });
    const p = panel;
    const port = p.port;
    const origin = `http://127.0.0.1:${port}`;
    assert.equal(await p.pair(), true, 'operator pairs with the printed one-time code');
    const secret = p.operatorSession()!;
    const human = { Origin: origin, 'X-Agent-OS-Operator-Session': secret };

    // ---------------------------------------------------------------- 1. audit flood
    await check('Audit flood: 10k factor-less bogus dispatches keep lifecycle + real steps; no `system` denied entries', async () => {
      const start = await req(port, 'POST', '/api/controllers/session/start', { controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox' }, human);
      assert.equal(start.status, 201, start.text);
      const sessionId = (start.json.session as { sessionId: string }).sessionId;
      const grantId = String(start.json.grantId);
      // The agent's real, grant-bearing evidence step (whatever its outcome on this OS, it is audited).
      const evidence = await req(port, 'POST', `/api/controllers/session/${sessionId}/action`, { controller: 'terminal', action: 'exec', grantId, command: 'ls' }, {});
      assert.ok(evidence.status < 500, evidence.text);

      const agent = new Agent({ keepAlive: true, maxSockets: 32 });
      const N = 10_000;
      let sent = 0;
      const statuses: Record<number, number> = {};
      const codes: Record<string, number> = {};
      const bogus = [
        { controller: 'zz', action: 'exec', grantId: 'nope' },
        { controller: 'system', action: 'session_started', grantId: 'nope' },
        { controller: 'terminal', action: 'exec', grantId: 'nope', command: 'ls' },
        { controller: 'browser', action: 'navigate', url: 'https://example.com' },
      ];
      const worker = async (): Promise<void> => {
        while (sent < N) {
          const i = sent;
          sent += 1;
          const r = await req(port, 'POST', `/api/controllers/session/${sessionId}/action`, bogus[i % bogus.length], {}, { agent });
          statuses[r.status] = (statuses[r.status] ?? 0) + 1;
          const c = String(r.json.code ?? '');
          codes[c] = (codes[c] ?? 0) + 1;
        }
      };
      const t0 = Date.now();
      await Promise.all(Array.from({ length: 32 }, worker));
      agent.destroy();
      const elapsedMs = Date.now() - t0;
      assert.equal(statuses[500] ?? 0, 0, `no server errors: ${JSON.stringify(statuses)}`);
      // Every bogus post is refused: malformed ones (e.g. a controller this session does not have) are
      // rejected by validation (400, never audited); denied ones are rate limited once the per-session
      // burst is spent (429, nothing audited).
      assert.deepEqual(Object.keys(statuses).filter((k) => !['400', '403', '429'].includes(k)), [], `only refusals: ${JSON.stringify(statuses)}`);
      const deniedPosts = N - (statuses[400] ?? 0);
      assert.ok((statuses[429] ?? 0) >= deniedPosts - 30 - Math.ceil((elapsedMs / 1000) * 2) - 5, `denied dispatches are rate limited: ${JSON.stringify(statuses)} in ${elapsedMs} ms`);
      assert.ok((codes.CONTROLLER_DISPATCH_RATE_LIMITED ?? 0) > 0, JSON.stringify(codes));

      // Read the WHOLE audit replay.
      const first = await req(port, 'GET', `/api/controllers/session/${sessionId}/audit?page=1&page_size=200`, undefined, {});
      assert.equal(first.status, 200, first.text);
      const total = Number(first.json.total);
      const all: Array<Record<string, unknown>> = [...((first.json.data as Array<Record<string, unknown>>) ?? [])];
      for (let page = 2; page <= Math.ceil(total / 200); page += 1) {
        const r = await req(port, 'GET', `/api/controllers/session/${sessionId}/audit?page=${page}&page_size=200`, undefined, {});
        all.push(...((r.json.data as Array<Record<string, unknown>>) ?? []));
      }
      assert.equal(all.length, total);
      assert.ok(all.some((s) => s.action === 'session_started' && s.controller === 'system'), 'session_started lifecycle entry survives');
      assert.ok(
        all.some((s) => s.controller === 'terminal' && s.action === 'exec' && s.outcome !== 'denied'),
        `the agent's grant-bearing step survives: ${JSON.stringify(all.filter((s) => s.controller === 'terminal').slice(0, 3))}`,
      );
      const systemDenied = all.filter((s) => s.controller === 'system' && s.outcome === 'denied');
      assert.equal(systemDenied.length, 0, 'denied dispatches are never recorded as `system` lifecycle entries');
      const denied = all.filter((s) => s.outcome === 'denied');
      assert.ok(denied.length <= 100, `factor-less noise is bounded (${denied.length} denied entries of ${total})`);
      assert.ok(total < 200, `the ring is not flooded (${total} entries for ${N} posts)`);
      assert.equal(all.some((s) => 'noise' in s), false, 'internal eviction class is not exposed');

      // The rate limit is on DENIED dispatches only: the agent's next real step still goes through.
      const after = await req(port, 'POST', `/api/controllers/session/${sessionId}/action`, { controller: 'terminal', action: 'exec', grantId, command: 'ls' }, {});
      assert.notEqual(after.json.code, 'CONTROLLER_DISPATCH_RATE_LIMITED', after.text);
      const killed = await req(port, 'POST', `/api/controllers/session/${sessionId}/kill`, {}, {});
      assert.ok(killed.status < 500, killed.text);
    });

    // ---------------------------------------------------------------- 2. nonce buckets
    await check('Nonce buckets: one loopback client across 127/8, a global cap, the paired operator bypasses', async () => {
      const nonce = (headers: Record<string, string>, localAddress?: string) =>
        req(port, 'POST', '/api/controllers/operator/nonce', {}, headers, localAddress ? { localAddress } : {});
      // Can this OS bind other 127/8 source addresses? (Linux yes; macOS / Windows usually not.)
      let rotate = true;
      try {
        await nonce({}, '127.0.0.2');
      } catch {
        rotate = false;
      }
      const tally: Record<number, number> = {};
      for (let a = 2; a <= 60; a += 1) {
        for (let i = 0; i < 20; i += 1) {
          const r = await nonce({}, rotate ? `127.0.0.${a}` : undefined);
          tally[r.status] = (tally[r.status] ?? 0) + 1;
          if (r.status === 429) {
            assert.equal(r.json.code, 'OPERATOR_NONCE_RATE_LIMITED', r.text);
            assert.match(String(r.headers['retry-after'] ?? ''), /^\d+$/, 'a 429 says when to retry');
          }
        }
      }
      // 1 probe + 1180 requests: at most the per-client burst (20) plus a refill trickle.
      assert.ok((tally[200] ?? 0) <= 30, `rotating ${rotate ? '59 source addresses' : 'requests'} buys no extra nonces: ${JSON.stringify(tally)}`);
      assert.ok((tally[429] ?? 0) >= 1100, JSON.stringify(tally));
      // The paired operator is never locked out.
      for (let i = 0; i < 40; i += 1) {
        const r = await nonce(human);
        assert.equal(r.status, 200, `paired operator nonce #${i}: ${r.text}`);
        assert.match(String(r.json.nonce), /^aosn_[0-9a-f]{32}$/);
      }
      // Documented residual: an unpaired receipt-only caller shares the loopback bucket (DoS only).
      const unpaired = await nonce({ Origin: origin });
      assert.equal(unpaired.status, 429, 'receipt-only use can be rate limited by a local process (DoS, never a bypass)');
      if (!rotate) console.log('    (this OS cannot bind 127.0.0.x source addresses: rotation part ran from 127.0.0.1)');
    });

    // ---------------------------------------------------------------- 3. /api/messages
    await check('POST /api/messages stores a message (no crash); invalid JSON / message_type / type → 400', async () => {
      const ok = await req(port, 'POST', '/api/messages', { content: 'hello from the operator' }, { Origin: origin });
      assert.equal(ok.status, 200, ok.text);
      assert.equal(ok.json.ok, true);
      const typed = await req(port, 'POST', '/api/messages', { content: 'status', message_type: 'status_update', type: 'status' }, { Origin: origin });
      assert.equal(typed.status, 200, typed.text);
      const list = await req(port, 'GET', '/api/messages?limit=50', undefined, {});
      assert.equal(list.status, 200);
      assert.ok(list.text.includes('hello from the operator'), 'the message is listed');
      const badType = await req(port, 'POST', '/api/messages', { content: 'x', message_type: 'x<img src=x onerror=alert(1)>' }, { Origin: origin });
      assert.equal(badType.status, 400, badType.text);
      assert.equal(badType.json.code, 'MESSAGE_INVALID_TYPE');
      const badTag = await req(port, 'POST', '/api/messages', { content: 'x', type: '"><script>alert(1)</script>' }, { Origin: origin });
      assert.equal(badTag.status, 400, badTag.text);
      const rawBad = await new Promise<number>((resolveRaw, rejectRaw) => {
        const r = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/api/messages', agent: false, headers: { 'Content-Type': 'application/json', Origin: origin } }, (res) => {
          res.resume();
          res.on('end', () => resolveRaw(res.statusCode ?? 0));
        });
        r.on('error', rejectRaw);
        r.end('{"content":');
      });
      assert.equal(rawBad, 400);
      const listAfter = await req(port, 'GET', '/api/messages?limit=200', undefined, {});
      assert.equal(listAfter.text.includes('onerror'), false, 'refused markup was never stored');
    });

    // ---------------------------------------------------------------- 4. 500 boundary
    await check('A rejected handler becomes JSON 500 PANEL_INTERNAL_ERROR; the Panel keeps serving', async () => {
      // JSON `null` bodies make several legacy handlers throw (`body.x` on null).
      const throwing = ['/api/tasks', '/api/automations/rules', '/api/agents/start', '/api/v1/agent-lobby/lobbies/local/requests'];
      let saw500 = 0;
      for (const path of throwing) {
        const r = await req(port, 'POST', path, null, { Origin: origin });
        assert.ok(r.status === 500 || (r.status >= 400 && r.status < 500), `${path}: ${r.status} ${r.text.slice(0, 200)}`);
        if (r.status === 500) {
          saw500 += 1;
          assert.equal(r.json.code, 'PANEL_INTERNAL_ERROR', r.text);
          assert.match(String(r.headers['content-type']), /application\/json/);
          assert.equal(r.text.includes('Cannot read properties'), false, 'no internal error detail leaks');
        }
      }
      assert.ok(saw500 > 0, 'at least one handler rejected and was turned into a JSON 500');
      // A burst of rejecting requests in parallel, then the Panel still answers.
      const burst = await Promise.all(Array.from({ length: 50 }, () => req(port, 'POST', '/api/tasks', null, { Origin: origin })));
      assert.ok(burst.every((r) => r.status === 500 || r.status === 400));
      assert.equal(p.child.exitCode, null, 'the Panel process did not exit');
      const alive = await req(port, 'GET', '/api/isolation/proxy/status', undefined, {});
      assert.equal(alive.status, 200);
      assert.equal(p.stdout().includes(secret), false, 'the operator secret is never logged');
    });
  } finally {
    await panel?.stop();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
