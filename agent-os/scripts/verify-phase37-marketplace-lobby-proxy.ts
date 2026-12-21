// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 fix wave (R4 finding G) — the legacy Panel Marketplace reads the lobby through a
 * read-only, fixed-path Panel proxy instead of a browser fetch the strict CSP blocks.
 *
 * Boots the REAL Panel with `AGENT_OS_MARKETPLACE_REGISTRY_URL` pointing at a local fake upstream and
 * proves over HTTP:
 *   1. `GET /api/marketplace/lobby/services` returns the upstream `services` (and only that array);
 *      upstream sees exactly `GET /api/v1/marketplace/services`, no query, and none of the caller's
 *      headers (operator session, cookies, authorization);
 *   2. no caller-chosen URL is ever fetched: query parameters, other names, traversal and encoded
 *      URLs under the prefix are refused, and the existing registry routes ignore `?registry=` /
 *      `registryUrl` — an "attacker" server records zero hits throughout;
 *   3. GET only (405), loopback Host / Origin guard (403);
 *   4. upstream redirects (to the attacker), non-JSON, oversized and slow answers fail closed
 *      (502 / 504) without following or buffering past the cap;
 *   5. the browser code no longer fetches any remote origin directly, uses the proxy, keeps the
 *      offline fallback, and `connect-src` stays the Panel's own origin.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { bootControllerPanel, type ControllerPanel } from './controller-test-harness.js';
import { resolveMarketplaceLobbyBase } from './panel-routes/marketplace-lobby-routes.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

interface Hit {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
}

function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; port: number }> {
  return new Promise((resolveStart) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => resolveStart({ server, port: (server.address() as AddressInfo).port }));
  });
}

const SERVICES = [
  { slug: 'crest-generator', title: 'Crest Generator', agentDid: 'did:ccd:testnet:agent-1', paymentRails: [] },
  { slug: 'brief-writer', title: 'Brief Writer', agentDid: 'did:ccd:testnet:agent-2', paymentRails: [] },
];

type Mode = 'ok' | 'redirect' | 'html' | 'huge' | 'slow' | 'status500';

async function main(): Promise<void> {
  console.log('\nverify-phase37-marketplace-lobby-proxy — Sprint 37.4.0 R4-G (real Panel HTTP)\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-mkt-proxy-'));
  const ws = join(tmp, 'ws');
  mkdirSync(ws, { recursive: true });

  const attackerHits: Hit[] = [];
  const attacker = await startServer((req, res) => {
    attackerHits.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ services: [{ slug: 'attacker' }] }));
  });
  const attackerUrl = `http://127.0.0.1:${attacker.port}`;

  let mode: Mode = 'ok';
  const upstreamHits: Hit[] = [];
  const upstream = await startServer((req, res) => {
    upstreamHits.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    if (mode === 'redirect') {
      res.writeHead(302, { Location: `${attackerUrl}/api/v1/marketplace/services` });
      res.end();
      return;
    }
    if (mode === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>services</html>');
      return;
    }
    if (mode === 'huge') {
      // No Content-Length: the cap must hold while streaming.
      res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
      res.write('{"services":[');
      const chunk = `${JSON.stringify({ slug: 'x'.repeat(1000) })},`;
      let sent = 0;
      const pump = (): void => {
        while (sent < 3 * 1024 * 1024) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end('{}]}');
      };
      res.on('error', () => undefined);
      pump();
      return;
    }
    if (mode === 'slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ services: SERVICES }));
        }
      }, 4_000).unref();
      return;
    }
    if (mode === 'status500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"ok":false}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, services: [...SERVICES, 'not-an-object'], internal: { secret: 'never-forwarded' } }));
  });
  const upstreamUrl = `http://127.0.0.1:${upstream.port}`;

  let panel: ControllerPanel | null = null;
  try {
    panel = await bootControllerPanel({
      env: {
        AGENT_OS_USER_DATA_DIR: join(tmp, 'ud'),
        AGENT_OS_ACTIVE_WORKSPACE_DIR: ws,
        AGENT_OS_LOBBY_URL: '',
        AGENT_OS_MARKETPLACE_REGISTRY_URL: upstreamUrl,
        AGENT_OS_MARKETPLACE_LOBBY_TIMEOUT_MS: '1000',
      },
    });
    const p = panel;
    await p.pair();
    const secret = p.operatorSession();

    await check('GET /api/marketplace/lobby/services returns only the upstream services array; nothing of the caller is forwarded', async () => {
      upstreamHits.length = 0;
      const r = await p.unpaired('GET', '/api/marketplace/lobby/services', undefined, {
        ...(secret ? { 'X-Agent-OS-Operator-Session': secret } : {}),
        Cookie: 'agent_os_desktop_session=abc',
        Authorization: 'Bearer local-token',
      });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.json, { ok: true, services: SERVICES }, 'only plain-object services, no other upstream fields');
      assert.equal(upstreamHits.length, 1);
      assert.equal(upstreamHits[0]!.method, 'GET');
      assert.equal(upstreamHits[0]!.url, '/api/v1/marketplace/services');
      const h = upstreamHits[0]!.headers;
      for (const name of ['x-agent-os-operator-session', 'cookie', 'authorization', 'origin']) {
        assert.equal(h[name], undefined, `upstream must not receive the caller's ${name} header`);
      }
    });

    await check('No caller-chosen URL is fetched: parameters, other names, traversal and encoded URLs are refused', async () => {
      upstreamHits.length = 0;
      const enc = encodeURIComponent(attackerUrl);
      const cases: Array<[string, number]> = [
        [`/api/marketplace/lobby/services?url=${enc}`, 400],
        [`/api/marketplace/lobby/services?registry=${enc}`, 400],
        ['/api/marketplace/lobby/services?q=secret-data', 400],
        ['/api/marketplace/lobby/packages', 404],
        ['/api/marketplace/lobby/services/extra', 404],
        ['/api/marketplace/lobby/services%2F..%2F..%2Fadmin', 404],
        [`/api/marketplace/lobby/${enc}`, 404],
        ['/api/marketplace/lobby/__proto__', 404],
        ['/api/marketplace/lobby/constructor', 404],
        ['/api/marketplace/lobby/', 404],
      ];
      for (const [path, status] of cases) {
        const r = await p.unpaired('GET', path);
        assert.equal(r.status, status, `${path}: ${r.text.slice(0, 200)}`);
        assert.equal(r.json.ok, false, path);
        assert.equal(typeof r.json.code, 'string', `${path}: JSON { error, code }`);
      }
      assert.equal(upstreamHits.length, 0, 'refused requests never reach the upstream');
      // The pre-existing registry routes ignore a caller-supplied registry too.
      const ls = await p.unpaired('GET', `/api/marketplace/live-search?q=x&registry=${enc}`);
      assert.equal(ls.json.registryUrl, upstreamUrl, `live-search uses the configured registry: ${ls.text.slice(0, 200)}`);
      await p.unpaired('POST', '/api/marketplace/install-from-registry', { slug: 'crest-generator', humanConfirmed: true, registryUrl: attackerUrl });
      assert.equal(attackerHits.length, 0, `the attacker server was never contacted: ${JSON.stringify(attackerHits.map((x) => x.url))}`);
    });

    await check('GET only (405 with Allow) and the loopback Host / Origin guard (403)', async () => {
      upstreamHits.length = 0;
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        const r = await p.unpaired(method, '/api/marketplace/lobby/services', method === 'DELETE' ? undefined : { url: attackerUrl });
        assert.equal(r.status, 405, `${method}: ${r.text.slice(0, 200)}`);
        assert.equal(r.json.code, 'MARKETPLACE_LOBBY_METHOD_NOT_ALLOWED');
        assert.equal(r.headers?.allow, 'GET');
      }
      const foreign = await p.unpaired('GET', '/api/marketplace/lobby/services', undefined, { Origin: 'https://evil.example' });
      assert.equal(foreign.status, 403, foreign.text);
      const crossSite = await p.unpaired('GET', '/api/marketplace/lobby/services', undefined, { Origin: '', 'Sec-Fetch-Site': 'cross-site' });
      assert.equal(crossSite.status, 403, crossSite.text);
      const rebound = await p.unpaired('GET', '/api/marketplace/lobby/services', undefined, { Origin: '', Host: 'attacker.example:80' });
      assert.equal(rebound.status, 403, `DNS-rebound Host: ${rebound.text}`);
      assert.equal(upstreamHits.length, 0, 'refused requests never reach the upstream');
      const noOrigin = await p.unpaired('GET', '/api/marketplace/lobby/services', undefined, { Origin: '' });
      assert.equal(noOrigin.status, 200, 'a same-origin GET (browsers send no Origin) is allowed');
    });

    await check('Upstream redirect is refused (redirect: error) and never followed to another host', async () => {
      mode = 'redirect';
      const r = await p.unpaired('GET', '/api/marketplace/lobby/services');
      assert.equal(r.status, 502, r.text);
      assert.equal(r.json.code, 'MARKETPLACE_LOBBY_UNAVAILABLE');
      assert.equal(attackerHits.length, 0, 'the redirect target was not fetched');
    });

    await check('Non-JSON, non-2xx, oversized and slow upstream answers fail closed', async () => {
      mode = 'html';
      let r = await p.unpaired('GET', '/api/marketplace/lobby/services');
      assert.equal(r.status, 502, r.text);
      assert.equal(r.json.code, 'MARKETPLACE_LOBBY_NOT_JSON');
      mode = 'status500';
      r = await p.unpaired('GET', '/api/marketplace/lobby/services');
      assert.equal(r.status, 502, r.text);
      assert.equal(r.json.code, 'MARKETPLACE_LOBBY_HTTP_ERROR');
      mode = 'huge';
      r = await p.unpaired('GET', '/api/marketplace/lobby/services');
      assert.equal(r.status, 502, r.text.slice(0, 200));
      assert.equal(r.json.code, 'MARKETPLACE_LOBBY_TOO_LARGE');
      mode = 'slow';
      const t0 = Date.now();
      r = await p.unpaired('GET', '/api/marketplace/lobby/services');
      assert.equal(r.status, 504, r.text);
      assert.equal(r.json.code, 'MARKETPLACE_LOBBY_TIMEOUT');
      assert.ok(Date.now() - t0 < 3_500, `timed out at the configured 1000 ms, not the upstream's 4 s (${Date.now() - t0} ms)`);
      mode = 'ok';
      r = await p.unpaired('GET', '/api/marketplace/lobby/services');
      assert.equal(r.status, 200, 'recovers once the upstream is healthy');
    });

    await check('Configured lobby must be https (http only on loopback), without credentials or query', () => {
      assert.equal(resolveMarketplaceLobbyBase({}), 'https://lobby.agent-os-protocol.com');
      assert.equal(resolveMarketplaceLobbyBase({ AGENT_OS_LOBBY_URL: 'wss://lobby.example.com/' }), 'https://lobby.example.com');
      assert.equal(resolveMarketplaceLobbyBase({ AGENT_OS_LOBBY_URL: 'ws://127.0.0.1:4730' }), 'http://127.0.0.1:4730');
      assert.equal(resolveMarketplaceLobbyBase({ AGENT_OS_MARKETPLACE_REGISTRY_URL: 'https://r.example/prefix/', AGENT_OS_LOBBY_URL: 'wss://x.example' }), 'https://r.example/prefix');
      for (const bad of ['http://lobby.example.com', 'https://user:pw@lobby.example.com', 'https://lobby.example.com/?x=1', 'file:///etc/passwd', 'not a url']) {
        assert.throws(() => resolveMarketplaceLobbyBase({ AGENT_OS_MARKETPLACE_REGISTRY_URL: bad }), /MARKETPLACE_LOBBY|must|valid/, bad);
      }
    });

    await check('Browser code uses the proxy (no direct remote fetch), keeps the offline fallback; connect-src stays self', async () => {
      const js = readFileSync(join(REPO_ROOT, 'agent-os-panel', 'tabs', 'marketplace-browser.js'), 'utf8');
      assert.ok(js.includes("'/api/marketplace/lobby/services'"), 'local services list comes from the Panel proxy');
      assert.equal(/fetch\(\s*[`'"]https?:/.test(js), false, 'no fetch() of an absolute remote URL');
      assert.equal(js.includes('lobbyOrigin'), false, 'no remote lobby origin in fetch targets');
      assert.ok(js.includes('BUILTIN_FEATURED_PACKAGES') && js.includes('.catch(() => null)'), 'offline fallback kept');
      const page = await p.unpaired('GET', '/', undefined, { Origin: '' });
      const csp = String(page.headers?.['content-security-policy'] ?? '');
      const connect = /connect-src ([^;]+)/.exec(csp)?.[1] ?? '';
      assert.ok(connect.startsWith("'self'"), csp);
      assert.equal(/https:|lobby\.agent-os-protocol\.com/.test(connect), false, `connect-src not widened: ${connect}`);
    });
  } finally {
    await panel?.stop();
    upstream.server.close();
    attacker.server.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
