// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Agent Wallet relay. It connects an agent in the cloud, for example Claude or ChatGPT in a browser tab, to the Concordium
// Agent Wallet in the owner's Chrome. It passes messages on. The keys, the limits and the payment history stay in the wallet,
// and the wallet checks every request itself.
//
//   npm run agent-wallet-relay           http://localhost:4804
//
//   AGENT_WALLET_RELAY_ORIGIN       public address, for example https://relay.example.com
//   AGENT_WALLET_RELAY_HOST, _PORT  where to listen, 127.0.0.1 and 4804 by default
//   AGENT_WALLET_RELAY_DB           SQLite file for pairings and token hashes
//   AGENT_WALLET_RELAY_MAX_WALLETS  wallets that can be connected at once, 1000 by default
//   AGENT_WALLET_RELAY_PROXY=1      behind a reverse proxy that sets X-Forwarded-For

import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { answerMcp } from './mcp.js';
import { PairingDesk, SCOPE, sendPage, SignIn } from './oauth.js';
import { Limiter, networkOf, RelayStore } from './store.js';
import { WalletHub } from './wallets.js';

const MAX_BODY = 16_384;
const SWEEP_MS = 30_000;
const CALLS_PER_MINUTE = 120;
/** Agent apps call from their servers and send no Origin. A page of another site gets no answer. */
const pageOrigins = ['https://claude.ai', 'https://claude.com', 'https://chatgpt.com'];

export interface RelayOptions { origin: string; database: string; behindProxy?: boolean; maxWallets?: number; now?: () => number; fetch?: typeof fetch }

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_BODY) return undefined;
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}
const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

export function createRelay({ origin, database, behindProxy = false, maxWallets = 1_000, now = Date.now, fetch: load = fetch }: RelayOptions): { server: Server; close: () => Promise<void>; sweep: () => void } {
  if (new URL(origin).origin !== origin || !/^(https:|http:\/\/(localhost|127\.0\.0\.1)(:|$))/.test(origin)) throw new Error('The relay needs an https origin without a path');
  const store = new RelayStore(database, now);
  const desk = new PairingDesk(origin, store, now);
  const hub = new WalletHub(origin, store, desk, now, maxWallets);
  const signIn = new SignIn(origin, store, desk, now, load, (wallet) => hub.dismiss(wallet));
  const calls = new Limiter(CALLS_PER_MINUTE, 60_000, now);
  const resource = `${origin}/mcp`;
  const addressOf = (req: IncomingMessage) =>
    networkOf((behindProxy && String(req.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim()) || req.socket.remoteAddress || 'unknown');

  const send = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'cache-control': 'no-store', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };

  async function mcp(req: IncomingMessage, res: ServerResponse) {
    const page = req.headers.origin;
    if (page !== undefined && page !== origin && !pageOrigins.includes(page)) return send(res, 403, { error: 'forbidden' });
    if (req.method !== 'POST') return send(res, 405, undefined, { allow: 'POST' });
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
    const connection = token && store.authenticate(token);
    const text = await readBody(req);
    if (!connection)
      return send(res, 401, { error: 'invalid_token' }, {
        'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"${token ? ', error="invalid_token"' : ''}`,
      });
    if (text === undefined) return send(res, 413, { error: 'too_large' });
    const { status, body } = await answerMcp(req.headers, parse(text), async (op, args) => {
      if (!calls.hit(connection.id)) return { error: 'too_many_requests' };
      store.touch(connection);
      return hub.call(connection.wallet, op, args);
    });
    return send(res, status, body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { pathname, searchParams } = new URL(req.url ?? '/', origin);
    if (pathname === '/mcp') return mcp(req, res);
    const route = `${req.method} ${pathname}`;
    const address = addressOf(req);
    if (route === 'GET /.well-known/oauth-protected-resource' || route === 'GET /.well-known/oauth-protected-resource/mcp')
      return send(res, 200, { resource, authorization_servers: [origin], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: 'Concordium Agent Wallet' });
    if (route === 'GET /.well-known/oauth-authorization-server') return send(res, 200, signIn.metadata());
    if (route === 'GET /health') return send(res, 200, { ok: true });
    if (route === 'GET /authorize') return signIn.start(req, res, searchParams, address);
    if (req.method === 'GET' && pathname.startsWith('/authorize/')) return signIn.look(req, res, pathname.slice(11));
    if (route === 'GET /')
      return sendPage(res, 200, 'Concordium Agent Wallet relay',
        `<p>This address connects an agent in a browser tab or on a phone to your Agent Wallet. Add it to your agent app as a custom connector:</p><p><strong>${origin}/mcp</strong></p>
<p>The relay passes messages on. It holds no keys and stores no payments.</p>`);
    if (route === 'POST /token' || route === 'POST /register') {
      const text = await readBody(req);
      if (text === undefined) return send(res, 413, { error: 'too_large' });
      if (route === 'POST /register') return signIn.register(res, parse(text), address);
      return signIn.token(res, new URLSearchParams(text));
    }
    return send(res, 404, { error: 'not_found' });
  }

  const server = createServer((req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    if (origin.startsWith('https:')) res.setHeader('strict-transport-security', 'max-age=31536000');
    handle(req, res).catch((error: Error) => {
      // Only the kind of fault. A message could hold a part of a request.
      console.error(`[agent-wallet-relay] ${error.name}`);
      if (!res.headersSent) send(res, 500, { error: 'server_error' });
      else res.destroy();
    });
  });
  server.requestTimeout = 30_000;
  // Longer than a reverse proxy keeps an idle connection, so that it never reuses one that is closing.
  server.keepAliveTimeout = 75_000;
  server.on('upgrade', (req, socket, head) => {
    // Without a listener, a visitor who hangs up now would stop the whole process.
    socket.on('error', () => socket.destroy());
    if (req.url === '/wallet') hub.upgrade(req, socket, head, addressOf(req));
    else socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  });
  const sweep = () => {
    for (const { wallet } of store.sweep()) hub.dismiss(wallet);
    for (const wallet of desk.sweep()) hub.dismiss(wallet);
    for (const part of [signIn, hub, calls]) part.sweep();
  };
  const timer = setInterval(() => {
    try {
      sweep();
    } catch (error) {
      console.error(`[agent-wallet-relay] ${(error as Error).name}`);
    }
  }, SWEEP_MS);
  timer.unref();
  const close = async () => {
    clearInterval(timer);
    hub.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    store.close();
  };
  return { server, close, sweep };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.AGENT_WALLET_RELAY_HOST || '127.0.0.1';
  const port = Number(process.env.AGENT_WALLET_RELAY_PORT || 4804);
  const origin = process.env.AGENT_WALLET_RELAY_ORIGIN || `http://localhost:${port}`;
  const database = process.env.AGENT_WALLET_RELAY_DB || join(homedir(), '.agent-wallet-relay', 'relay.sqlite');
  process.umask(0o077);
  mkdirSync(dirname(database), { recursive: true });
  const maxWallets = Number(process.env.AGENT_WALLET_RELAY_MAX_WALLETS || 1_000);
  const relay = createRelay({ origin, database, maxWallets, behindProxy: process.env.AGENT_WALLET_RELAY_PROXY === '1' });
  relay.server.listen(port, host, () => console.log(`[agent-wallet-relay] ${origin} on ${host}:${port}`));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { relay.close().then(() => process.exit(0)); });
}
