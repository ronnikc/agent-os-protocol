// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Checks the Agent Wallet relay with the official MCP client on one side and a scripted wallet on the other.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebSocket } from 'ws';
import { networkOf } from '../../apps/agent-wallet-relay/store.js';
import { createRelay } from '../../apps/agent-wallet-relay/server.js';

const folder = mkdtempSync(join(tmpdir(), 'agent-wallet-relay-'));
const database = join(folder, 'relay.sqlite');
let clock = Date.UTC(2027, 0, 5, 12);
const minute = 60_000;
const documentUrl = 'https://claude.ai/oauth/client.json';
const callback = 'https://claude.ai/api/mcp/auth_callback';
const documents: Record<string, object> = {
  [documentUrl]: { client_id: documentUrl, client_name: 'Claude', redirect_uris: [callback, 'https://evil.example/cb'] },
  'https://claude.ai/oauth/other.json': { client_id: documentUrl, redirect_uris: [callback] },
};
const fetched: string[] = [];
const load = (async (input: any) => { fetched.push(String(input)); return new Response(JSON.stringify(documents[String(input)] ?? {})); }) as typeof fetch;
// The origin has to be known before the server listens.
const port = await new Promise<number>((done) => { const s = createRelay({ origin: 'http://localhost', database: ':memory:' }); s.server.listen(0, '127.0.0.1', () => { const p = (s.server.address() as AddressInfo).port; s.close().then(() => done(p)); }); });
const base = `http://127.0.0.1:${port}`;
const start = async () => { const relay = createRelay({ origin: base, database, now: () => clock, fetch: load, behindProxy: true, maxWallets: 80 }); await new Promise<void>((done) => { relay.server.listen(port, '127.0.0.1', done); }); return relay; };
let relay = await start();

type Reply = Record<string, any>;
const sockets: WebSocket[] = [];
class Wallet {
  socket!: WebSocket; key: string; seen: Reply[] = []; closed = false;
  answer: (op: string, args: any) => object | undefined = (op, args) => ({ result: { op, args } });
  private secret: KeyObject; private waiting = new Map<number, (r: Reply) => void>(); private count = 0;
  constructor() {
    const pair = generateKeyPairSync('ed25519');
    this.secret = pair.privateKey;
    this.key = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('hex');
  }
  async connect(known = false, origin = base, headers: Record<string, string> = {}): Promise<string> {
    this.closed = false;
    this.socket = new WebSocket(`${base.replace('http', 'ws')}/wallet`, { headers });
    sockets.push(this.socket);
    return new Promise((done) => {
      this.socket.on('error', () => done('refused'));
      this.socket.on('close', () => { this.closed = true; done('closed'); });
      this.socket.on('message', (data) => {
        const m = JSON.parse(String(data)); this.seen.push(m);
        if (m.type === 'challenge') this.say({ type: 'hello', known, key: this.key, signature: sign(null, Buffer.from(`concordium-agent-wallet-relay:1:${origin}:${m.nonce}`), this.secret).toString('hex') });
        if (m.type === 'ready' || m.type === 'gone') done(m.type);
        if (m.type === 'reply') this.waiting.get(m.id)?.(m);
        if (m.type === 'call') { const answer = this.answer(m.op, m.args); if (answer) this.say({ type: 'answer', id: m.id, ...answer }); }
      });
    });
  }
  say(m: object) { this.socket.send(JSON.stringify(m)); }
  ask(type: string, content: object = {}): Promise<Reply> { this.count += 1; const id = this.count; return new Promise((done) => { this.waiting.set(id, done); this.say({ ...content, type, id }); }); }
  async gone() { for (let i = 0; i < 100 && !this.closed; i++) await new Promise((r) => setTimeout(r, 10)); assert(this.closed); }
}

/** An agent app with a browser. */
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
async function open(change: Record<string, string | undefined> = {}, from = '192.0.2.1') {
  const query = new URLSearchParams({ response_type: 'code', client_id: documentUrl, redirect_uri: callback, state: 'st&1', code_challenge: challenge, code_challenge_method: 'S256', resource: `${base}/mcp` });
  for (const [k, v] of Object.entries(change)) { if (v === undefined) query.delete(k); else query.set(k, v); }
  const res = await fetch(`${base}/authorize?${query}`, { redirect: 'manual', headers: { 'x-forwarded-for': from } });
  const page = await res.text();
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
  const id = /data-id="([^"]+)"/.exec(page)?.[1];
  return { res, page, cookie, code: /<output>([^<]+)</.exec(page)?.[1].replace('-', '') ?? '', location: res.headers.get('location'), look: async (c = cookie) => { const r = await fetch(`${base}/authorize/${id}`, { headers: { cookie: c } }); return { status: r.status, body: await r.json() as Reply }; } };
}
const token = async (form: Record<string, string>) => { const r = await fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ client_id: documentUrl, ...form }) }); return { status: r.status, body: await r.json() as Reply }; };
const exchange = (code: string, change = {}) => token({ grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier, resource: `${base}/mcp`, ...change });
const refresh = (refresh_token: string, change = {}) => token({ grant_type: 'refresh_token', refresh_token, ...change });
const grantOf = (answer: string) => new URL(answer).searchParams.get('code')!;
async function pair(expires = 0) {
  const wallet = new Wallet();
  assert.equal(await wallet.connect(), 'ready');
  const page = await open();
  assert.equal((await wallet.ask('pair', { code: page.code })).host, 'claude.ai');
  assert.equal((await wallet.ask('approve', { expires })).error, undefined);
  const { body } = await page.look();
  return { wallet, answer: body.answer as string, page };
}
async function connected(expires = 0) { const p = await pair(expires); const { body } = await exchange(grantOf(p.answer)); return { ...p, access: body.access_token as string, refreshToken: body.refresh_token as string }; }
const post = async (access: string | undefined, message: object | string, headers: Record<string, string> = {}, method = 'POST') => {
  const r = await fetch(`${base}/mcp`, { method, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(access ? { authorization: `Bearer ${access}` } : {}), ...headers }, ...(method === 'POST' ? { body: typeof message === 'string' ? message : JSON.stringify(message) } : {}) });
  const text = await r.text(); return { status: r.status, headers: r.headers, body: (text ? JSON.parse(text) : undefined) as Reply };
};
const tool = async (access: string, name: string, args: object = {}) => { const r = await post(access, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }); return { status: r.status, error: r.body.result?.isError as boolean, value: r.body.result && JSON.parse(r.body.result.content[0].text) as Reply }; };
const secretValue = '7777123';
const request = { order: 'secret-order-1', origin: 'https://secret-shop.example', payTo: '34FABpiTky5AW1t2wk8CgkVDTZxmftSCMjpo8gjJizhuGG5JcJ', asset: 'CCD', amount: secretValue };

const logged: string[] = [];
for (const kind of ['error', 'warn', 'info'] as const) console[kind] = (...a: unknown[]) => { logged.push(a.join(' ')); };
let passed = 0;
const check = async (name: string, run: () => Promise<void>) => { await run(); passed++; console.log(`✓ ${name}`); };

try {
  await check('discovery names the endpoints, PKCE, client documents and the issuer', async () => {
    const r = await post(undefined, {});
    assert.equal(r.status, 401);
    const at = /resource_metadata="([^"]+)"/.exec(r.headers.get('www-authenticate')!)![1];
    const resource = await (await fetch(at)).json() as Reply;
    assert.equal(resource.resource, `${base}/mcp`);
    const meta = await (await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json() as Reply;
    assert.equal(meta.issuer, base);
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
    assert(meta.client_id_metadata_document_supported && meta.authorization_response_iss_parameter_supported);
  });
  await check('the sign-in page starts only for known apps and their own addresses', async () => {
    for (const change of [{ client_id: 'nobody' }, { client_id: 'https://evil.example/client.json' }, { client_id: 'https://claude.ai.evil.example/c.json' }, { client_id: 'https://claude.ai/oauth/other.json' }, { redirect_uri: 'https://evil.example/cb' }, { redirect_uri: `${callback}?x=1` }, { redirect_uri: undefined }]) {
      const { res, page } = await open(change);
      assert.equal(res.status, 400, JSON.stringify(change)); assert(!page.includes('<output>'));
    }
    assert(fetched.every((u) => new URL(u).host === 'claude.ai'));
    for (const change of [{ code_challenge: undefined }, { code_challenge_method: 'plain' }, { response_type: 'token' }, { resource: 'https://other.example/mcp' }]) {
      const { res, location } = await open(change);
      assert.equal(res.status, 302);
      const url = new URL(location!);
      assert(url.searchParams.get('error') && url.searchParams.get('iss') === base && url.searchParams.get('state') === 'st&1');
    }
    const { res, page } = await open();
    assert.match(res.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    assert.match(page, /<output>[2-9A-Z]{4}-[2-9A-Z]{4}</);
  });
  await check('an app can register only addresses that are allowed', async () => {
    const register = async (redirect_uris: unknown) => { const r = await fetch(`${base}/register`, { method: 'POST', body: JSON.stringify({ redirect_uris }) }); return { status: r.status, body: await r.json() as Reply }; };
    for (const bad of [undefined, [], ['https://evil.example/'], [callback, 'https://evil.example/'], ['http://localhost.evil.example/'], ['javascript:alert(1)'], ['http://localhost@evil.example/']]) assert.equal((await register(bad)).status, 400);
    const ok = await register(['http://localhost:4000/callback']);
    assert.equal(ok.status, 201);
    assert.equal((await open({ client_id: ok.body.client_id, redirect_uri: 'http://localhost:51234/callback' })).res.status, 200);
    assert.equal((await open({ client_id: ok.body.client_id, redirect_uri: 'http://localhost:51234/other' })).res.status, 400);
  });
  await check('a wallet must prove its key, and web pages cannot connect', async () => {
    assert.equal(await new Wallet().connect(false, 'https://other-relay.example'), 'closed');
    assert.equal(await new Wallet().connect(false, base, { origin: 'https://evil.example' }), 'refused');
    assert.equal(await new Wallet().connect(true), 'gone');
    assert.equal(await new Wallet().connect(false, base, { origin: 'chrome-extension://majjgkbdfobenmeiaagildpbhagofmgc' }), 'ready');
  });
  await check('visitors that hang up in the middle do not stop the relay', async () => {
    for (const [path, origin] of [['/wallet', 'https://evil.example'], ['/other', ''], ['/wallet', '']])
      await Promise.all(Array.from({ length: 15 }, () => new Promise<void>((done) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n${origin && `Origin: ${origin}\r\n`}\r\nxxxxxxxx`);
          setTimeout(() => { socket.resetAndDestroy(); done(); }, Math.random() * 6);
        });
        socket.on('error', () => undefined);
      })));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await fetch(`${base}/health`)).status, 200);
  });
  await check('a wallet that pairs again right after its access ended does not stop the relay', async () => {
    const { wallet } = await pair(clock + 300);
    clock += 400;
    const page = await open();
    assert.equal((await wallet.ask('pair', { code: page.code })).host, 'claude.ai');
    assert.equal((await wallet.ask('approve', { expires: 0 })).error, undefined);
    assert.equal((await exchange(grantOf((await page.look()).body.answer))).status, 200);
    assert.equal((await fetch(`${base}/health`)).status, 200);
  });
  await check('one visitor cannot use up the room for others', async () => {
    assert.equal(networkOf('2001:db8:1:2ff::1'), networkOf('2001:db8:1:200:ffff::9'));
    assert.notEqual(networkOf('2001:db8:1:200::1'), networkOf('2001:db8:1:300::1'));
    assert.equal(networkOf('::ffff:192.0.2.7'), '192.0.2.7');
    const range = await Promise.all(Array.from({ length: 40 }, (_, i) => open({}, `2001:db8:1:200::${i + 1}`)));
    assert.equal(range.filter((r) => r.code).length, 30);
    assert((await open({}, '2001:db8:9::1')).code);
    const crowd = await Promise.all(Array.from({ length: 12 }, () => new Wallet().connect(false, base, { 'x-forwarded-for': '2001:db8:2::1' })));
    assert.equal(crowd.filter((r) => r === 'ready').length, 5);
    await Promise.all(Array.from({ length: 30 }, (_, i) => new Wallet().connect(false, base, { 'x-forwarded-for': `198.51.100.${i}` })));
    // Wallets that are paired still get in.
    const { wallet } = await (async () => { clock += 11 * minute; for (const s of sockets.splice(0)) s.terminate(); await new Promise((r) => setTimeout(r, 50)); return connected(); })();
    wallet.socket.terminate();
    await wallet.gone();
    await Promise.all(Array.from({ length: 30 }, (_, i) => new Wallet().connect(false, base, { 'x-forwarded-for': `203.0.113.${i}` })));
    assert.equal(await new Wallet().connect(false, base, { 'x-forwarded-for': '203.0.113.200' }), 'closed');
    assert.equal(await wallet.connect(true), 'ready');
    for (const s of sockets.splice(0)) if (s !== wallet.socket) s.terminate();
    const before = fetched.length;
    await Promise.all(Array.from({ length: 60 }, (_, i) => open({ client_id: `https://claude.ai/x${i}` }, '192.0.2.99')));
    assert(fetched.length - before <= 30);
    clock += 11 * minute;
  });
  await check('wrong, used and expired codes never connect, and guessing is stopped', async () => {
    const wallet = new Wallet(); await wallet.connect();
    const first = await open();
    assert.equal((await wallet.ask('pair', { code: first.code })).host, 'claude.ai');
    const other = new Wallet(); await other.connect();
    assert.equal((await other.ask('pair', { code: first.code })).error, 'unknown_code');
    assert.equal((await other.ask('approve', { expires: 0 })).error, 'expired');
    const late = await open();
    clock += 6 * minute;
    assert.equal((await other.ask('pair', { code: late.code })).error, 'unknown_code');
    assert.equal((await late.look()).status, 404);
    for (let i = 0; i < 12; i++) await other.ask('pair', { code: 'AAAAAAAA' });
    assert.equal((await other.ask('pair', { code: (await open()).code })).error, 'too_many_requests');
    clock += 20 * minute;
  });
  await check('only the browser that opened the page gets the answer', async () => {
    const { page } = await pair();
    assert.equal((await page.look('')).status, 404);
    assert.equal((await page.look(`__Host-agent-relay=${randomBytes(32).toString('base64url')}`)).status, 404);
    assert((await page.look()).body.answer.startsWith(`${callback}?code=`));
  });
  await check('declining, or closing the wallet, tells the app no', async () => {
    for (const no of [(w: Wallet) => w.ask('deny'), async (w: Wallet) => { w.socket.close(); await w.gone(); await new Promise((r) => setTimeout(r, 50)); }]) {
      const wallet = new Wallet(); await wallet.connect(); const page = await open();
      await wallet.ask('pair', { code: page.code }); await no(wallet);
      assert.match((await page.look()).body.answer, /error=access_denied/);
    }
  });
  await check('an authorization code needs the right verifier, app and address, and works once', async () => {
    for (const change of [{ code_verifier: 'x'.repeat(43) }, { client_id: 'other' }, { redirect_uri: 'https://claude.com/api/mcp/auth_callback' }]) {
      const { answer, wallet } = await pair();
      assert.equal((await exchange(grantOf(answer), change)).body.error, 'invalid_grant');
      assert.equal((await exchange(grantOf(answer))).body.error, 'invalid_grant');
      await wallet.gone();
    }
    const { answer, wallet } = await pair();
    const { access_token } = (await exchange(grantOf(answer))).body;
    assert.equal((await tool(access_token, 'get_budget')).error, false);
    assert.equal((await exchange(grantOf(answer))).status, 400);
    await wallet.gone();
    assert.equal((await tool(access_token, 'get_budget')).status, 401);
  });
  await check('the official MCP client lists the tools and reaches the wallet', async () => {
    const { access, wallet } = await connected();
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${access}` } } }));
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ['get_budget', 'propose_payment', 'pay_x402', 'payment_status', 'cancel_proposal']);
    const sent = await client.callTool({ name: 'propose_payment', arguments: request });
    assert.deepEqual(sent.structuredContent, { op: 'propose_payment', args: request });
    wallet.answer = () => ({ error: 'over_limit' });
    const refused = await client.callTool({ name: 'propose_payment', arguments: request });
    assert(refused.isError && /Do not split/.test(JSON.stringify(refused.content)));
    await client.close();
  });
  await check('clients of the 2026-07-28 revision work without a session', async () => {
    const { access } = await connected();
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const modern = (method: string, params: object = {}, headers: Record<string, string> = {}) => post(access, { jsonrpc: '2.0', id: 'a', method, params: { ...params, _meta: meta } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...headers });
    assert.equal((await modern('server/discover')).body.result.resultType, 'complete');
    const list = (await modern('tools/list')).body.result;
    assert(list.tools.length === 5 && list.ttlMs > 0 && list.cacheScope === 'public');
    assert.equal((await modern('tools/call', { name: 'get_budget' }, { 'mcp-name': 'get_budget' })).body.result.isError, false);
    for (const [r, status, code] of [
      [await modern('tools/call', { name: 'get_budget' }, { 'mcp-name': 'propose_payment' }), 400, -32020],
      [await modern('tools/list', {}, { 'mcp-method': 'ping' }), 400, -32020],
      [await modern('tools/list', {}, { 'mcp-protocol-version': '1900-01-01' }), 400, -32022],
      [await modern('nothing/here'), 404, -32601],
    ] as const) assert.deepEqual([r.status, r.body.error.code], [status, code]);
    assert.equal((await post(access, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.equal((await post(access, {}, {}, 'GET')).status, 405);
    assert.equal((await post(access, 'no json')).status, 400);
    assert.equal((await post(access, 'x'.repeat(20_000))).status, 413);
    assert.equal((await post(access, {}, { origin: 'https://evil.example' })).status, 403);
  });
  await check('a token reaches only its own wallet', async () => {
    const a = await connected(); const b = await connected();
    a.wallet.answer = () => ({ result: { me: 'a' } }); b.wallet.answer = () => ({ result: { me: 'b' } });
    const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => tool(i % 2 ? a.access : b.access, 'get_budget')));
    assert(answers.every((r, i) => r.value.me === (i % 2 ? 'a' : 'b')));
    assert.equal((await tool('x'.repeat(43), 'get_budget')).status, 401);
    // A wallet cannot answer a request that went to another one.
    a.wallet.answer = () => { for (let id = 1; id < 400; id++) b.wallet.say({ type: 'answer', id, result: { me: 'b' } }); return { result: { me: 'a' } }; };
    assert.equal((await tool(a.access, 'get_budget')).value.me, 'a');
  });
  await check('an unknown tool never reaches the wallet', async () => {
    const { access, wallet } = await connected(); wallet.seen = [];
    for (const name of ['configure', 'claim', 'pair', 'revoke', 'connect']) assert.equal((await post(access, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } })).body.error.code, -32602);
    assert.equal(wallet.seen.length, 0);
  });
  await check('access lasts 15 minutes, and a copied refresh token ends the connection', async () => {
    const { access, refreshToken, wallet } = await connected();
    clock += 16 * minute;
    assert.equal((await tool(access, 'get_budget')).status, 401);
    assert.equal((await refresh(refreshToken, { client_id: 'other' })).status, 400);
    const next = (await refresh(refreshToken)).body;
    assert.equal((await tool(next.access_token, 'get_budget')).error, false);
    // The answer got lost and the app asks again at once.
    assert.equal((await refresh(refreshToken)).status, 200);
    // Once is enough.
    for (let i = 0; i < 20; i++) assert.equal((await refresh(refreshToken)).status, 400);
    assert.equal((await tool(next.access_token, 'get_budget')).error, false);
    clock += 2 * minute;
    assert.equal((await refresh(refreshToken)).status, 400);
    await wallet.gone();
    assert.equal((await tool(next.access_token, 'get_budget')).status, 401);
    assert.equal((await refresh(next.refresh_token)).status, 400);
  });
  await check('a connection that the app never collected ends', async () => {
    const { wallet, answer } = await pair();
    clock += 3 * minute;
    relay.sweep();
    await wallet.gone();
    assert(wallet.seen.some((m) => m.type === 'gone'));
    assert.equal((await exchange(grantOf(answer))).status, 400);
  });
  await check('after Disconnect the tokens are dead', async () => {
    const { access, refreshToken, wallet } = await connected();
    await wallet.ask('disconnect');
    assert.equal((await tool(access, 'get_budget')).status, 401);
    assert.equal((await refresh(refreshToken)).status, 400);
  });
  await check('access ends on the date of the owner, who can also move it', async () => {
    const { access, wallet } = await connected(clock + 5 * minute);
    await wallet.ask('renew', { expires: clock + 8 * minute });
    clock += 6 * minute; assert.equal((await tool(access, 'get_budget')).error, false);
    clock += 3 * minute; assert.equal((await tool(access, 'get_budget')).status, 401);
    relay.sweep(); await wallet.gone();
    assert(wallet.seen.some((m) => m.type === 'gone'));
  });
  await check('the agent hears that the wallet is away, also in the middle of a request', async () => {
    const { access, wallet } = await connected();
    wallet.answer = () => { wallet.socket.terminate(); return undefined; };
    assert.equal((await tool(access, 'propose_payment', request)).value.error, 'wallet_offline');
    assert.match((await tool(access, 'get_budget')).value.hint, /open Chrome/);
    wallet.answer = () => ({ result: { back: true } });
    assert.equal(await wallet.connect(true), 'ready');
    assert.equal((await tool(access, 'get_budget')).value.back, true);
  });
  await check('pairings survive a restart of the relay', async () => {
    const { access, wallet } = await connected();
    await relay.close(); relay = await start();
    assert.equal(await wallet.connect(true), 'ready');
    assert.equal((await tool(access, 'propose_payment', request)).error, false);
  });
  await check('a busy agent is slowed down', async () => {
    const { access } = await connected();
    const all = await Promise.all(Array.from({ length: 130 }, () => tool(access, 'get_budget')));
    assert(all.filter((r) => r.value.error === 'too_many_requests').length >= 10);
  });
  await check('no payment data and no token is on disk or in the log', async () => {
    const { access, refreshToken } = await connected();
    await tool(access, 'propose_payment', request);
    const bytes = readdirSync(folder).map((f) => readFileSync(join(folder, f), 'latin1')).join('');
    for (const value of [...Object.values(request).filter((v) => v !== 'CCD'), access, refreshToken]) { assert(!bytes.includes(value)); assert(!logged.join('\n').includes(value)); }
    assert(bytes.includes('claude.ai'));
    assert.deepEqual(logged, []);
  });
  await check('connections that nobody used for 90 days are deleted', async () => {
    const { access, wallet } = await connected();
    wallet.socket.close(); await wallet.gone();
    clock += 91 * 1440 * minute; relay.sweep();
    assert.equal((await tool(access, 'get_budget')).status, 401);
    assert.equal(await wallet.connect(true), 'gone');
  });
  console.log(`\nAgent Wallet relay: ${passed} checks passed`);
} finally {
  await relay.close();
  rmSync(folder, { recursive: true, force: true });
}
process.exit(0);
