// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Sign-in for agent apps: OAuth 2.1 with PKCE, as the MCP specification asks for. There are no accounts. The owner types a
// one-time code from this page into the wallet, and the wallet decides.

import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Limiter, secret, sha256, type RelayStore } from './store.js';

export const SCOPE = 'payments';
const CODE_MS = 5 * 60_000;
/** The owner sets the limits after the code was accepted. */
const DECIDE_MS = 15 * 60_000;
const GRANT_MS = 2 * 60_000;
const MAX_OPEN = 5_000;
const MAX_LOADS = 20;
const COOKIE = '__Host-agent-relay';
const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** Apps that may return with access. An attacker cannot send it anywhere else, whatever name the app claims. */
const appHosts = ['claude.ai', 'claude.com', 'chatgpt.com'];
const callbacks = [
  /^https:\/\/claude\.(ai|com)\/api\/mcp\/auth_callback$/,
  /^https:\/\/chatgpt\.com\/connector_platform_oauth_redirect$/,
  /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/,
  // A program on the owner's own computer, for example Claude Code.
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?(\/[A-Za-z0-9/_.-]{0,200})?$/,
];
export const isAllowedRedirect = (uri: unknown): uri is string => typeof uri === 'string' && callbacks.some((rule) => rule.test(uri));
/** A local program picks a free port each time. */
const withoutPort = (uri: string) => uri.replace(/^(http:\/\/(?:localhost|127\.0\.0\.1)):\d+/, '$1');

interface Authorization {
  id: string; browser: string; client: string; redirect: string; state?: string; challenge: string;
  code: string; until: number; status: 'waiting' | 'asked' | 'approved' | 'denied'; wallet?: string; answer?: string;
}
interface Grant { client: string; redirect: string; challenge: string; connection: string; until: number; used: boolean }

/** The open sign-ins. They live for minutes, so they are kept in memory only. */
export class PairingDesk {
  readonly open = new Map<string, Authorization>();
  readonly grants = new Map<string, Grant>();
  private readonly wrongCodes: Limiter;

  constructor(private readonly issuer: string, private readonly store: RelayStore, private readonly now: () => number) {
    this.wrongCodes = new Limiter(10, 10 * 60_000, now);
  }

  add(entry: Pick<Authorization, 'browser' | 'client' | 'redirect' | 'state' | 'challenge'>): Authorization | undefined {
    if (this.open.size >= MAX_OPEN) return undefined;
    const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('');
    const authorization: Authorization = { ...entry, id: secret(), code, until: this.now() + CODE_MS, status: 'waiting' };
    this.open.set(authorization.id, authorization);
    return authorization;
  }

  find(id: string): Authorization | undefined {
    const entry = this.open.get(id);
    return entry && entry.until > this.now() ? entry : undefined;
  }

  /** A wallet read the code from its owner. Each code works once. */
  claim(wallet: string, address: string, code: unknown): { host: string } | { error: string } {
    if (this.wrongCodes.isFull(address)) return { error: 'too_many_requests' };
    const entry = [...this.open.values()].find((a) => a.status === 'waiting' && a.code === code && a.until > this.now());
    if (!entry) {
      this.wrongCodes.hit(address);
      return { error: 'unknown_code' };
    }
    this.left(wallet);
    Object.assign(entry, { status: 'asked', wallet, until: this.now() + DECIDE_MS });
    return { host: new URL(entry.redirect).hostname };
  }

  private asked = (wallet: string) =>
    [...this.open.values()].find((a) => a.status === 'asked' && a.wallet === wallet && a.until > this.now());

  approve(wallet: string, expires: number): Record<string, unknown> {
    const entry = this.asked(wallet);
    if (!entry) return { error: 'expired' };
    const connection = this.store.addConnection(wallet, entry.client, new URL(entry.redirect).hostname, expires);
    const code = secret();
    const until = this.now() + GRANT_MS;
    this.grants.set(sha256(code), { client: entry.client, redirect: entry.redirect, challenge: entry.challenge, connection: connection.id, until, used: false });
    Object.assign(entry, { status: 'approved', until, answer: this.answer(entry, { code }) });
    return {};
  }

  /** The owner declined, or the wallet went away. */
  left(wallet: string): void {
    const entry = this.asked(wallet);
    if (entry) Object.assign(entry, { status: 'denied', answer: this.answer(entry, { error: 'access_denied' }) });
  }

  answer({ redirect, state }: Pick<Authorization, 'redirect' | 'state'>, values: Record<string, string>): string {
    const url = new URL(redirect);
    for (const [key, value] of Object.entries({ ...values, ...(state === undefined ? {} : { state }), iss: this.issuer })) url.searchParams.set(key, value);
    return url.href;
  }

  /** Returns the wallets whose app never collected its access. */
  sweep(): string[] {
    const unused: string[] = [];
    this.wrongCodes.sweep();
    for (const [id, entry] of this.open) if (entry.until <= this.now()) this.open.delete(id);
    // A used grant is kept until it ends, so that a second use is noticed.
    for (const [id, grant] of this.grants) {
      if (grant.until > this.now()) continue;
      this.grants.delete(id);
      const connection = grant.used ? undefined : this.store.byId(grant.connection);
      if (!connection) continue;
      this.store.remove(connection.id);
      unused.push(connection.wallet);
    }
    return unused;
  }
}

const css = `body{margin:0;background:#0b1020;color:#e8ecf6;font:17px/1.5 system-ui,sans-serif}main{max-width:32rem;margin:8vh auto;padding:0 1.25rem}
h1{font-size:1.5rem;line-height:1.25}output{display:block;margin:1.5rem 0;padding:1.25rem;border:1px solid #3b4a78;border-radius:12px;background:#131b35;font:600 2.1rem/1 ui-monospace,monospace;letter-spacing:.08em;text-align:center}
li{margin:.4rem 0}.warn{padding:.9rem 1rem;border-left:4px solid #f0b429;background:#241f10}small{color:#a9b4d0}`;
const script = `const main=document.querySelector('main');const line=document.querySelector('#state');
async function look(){let next=1500;try{const r=await fetch('/authorize/'+main.dataset.id,{cache:'no-store'});if(r.status===404){line.textContent='This page has expired. Start again in your agent app.';document.querySelector('output').textContent='Expired';return}
const s=await r.json();if(s.answer){line.textContent='Returning to your agent app…';location.replace(s.answer);return}
if(s.status==='asked')line.textContent='Code accepted. Set the limits in your wallet and select Approve connection.'}catch{next=4000}setTimeout(look,next)}look()`;
const hash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function sendPage(res: ServerResponse, status: number, title: string, body: string, data = '', live = false, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; style-src ${hash(css)}; script-src ${live ? hash(script) : "'none'"}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'x-frame-options': 'DENY', 'cache-control': 'no-store', ...headers,
  });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>${escape(title)}</title><style>${css}</style>
<main ${data}><h1>${escape(title)}</h1>${body}</main>${live ? `<script>${script}</script>` : ''}</html>`);
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

export class SignIn {
  private readonly documents = new Map<string, { redirects?: string[]; until: number }>();
  private readonly renewals: Limiter;
  private loading = 0;
  private readonly starts: Limiter;
  private readonly registrations: Limiter;

  constructor(
    private readonly issuer: string, private readonly store: RelayStore, private readonly desk: PairingDesk,
    private readonly now: () => number, private readonly load: typeof fetch, private readonly ended: (wallet: string) => void,
  ) {
    this.starts = new Limiter(30, 10 * 60_000, now);
    // Apps in the cloud register from a few addresses for all their users.
    this.registrations = new Limiter(200, 3_600_000, now);
    this.renewals = new Limiter(30, 3_600_000, now);
  }

  metadata = () => ({
    issuer: this.issuer,
    authorization_endpoint: `${this.issuer}/authorize`,
    token_endpoint: `${this.issuer}/token`,
    registration_endpoint: `${this.issuer}/register`,
    scopes_supported: [SCOPE],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  });

  register(res: ServerResponse, body: unknown, address: string): void {
    const input = (body ?? {}) as { redirect_uris?: unknown; client_name?: unknown };
    const uris = input.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(isAllowedRedirect)) {
      json(res, 400, { error: 'invalid_redirect_uri', error_description: 'This relay works with Claude, ChatGPT and programs on your own computer.' });
      return;
    }
    if (!this.registrations.hit(address)) { json(res, 429, { error: 'too_many_requests' }); return; }
    const id = secret();
    if (!this.store.addClient(id, uris)) { json(res, 503, { error: 'temporarily_unavailable' }); return; }
    json(res, 201, {
      client_id: id, client_id_issued_at: Math.floor(this.now() / 1000), redirect_uris: uris, token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: SCOPE,
      ...(typeof input.client_name === 'string' ? { client_name: input.client_name.slice(0, 100) } : {}),
    });
  }

  /** The redirect addresses of an app. Its own document is read only from the hosts of the known apps. */
  private async redirectsOf(client: string): Promise<string[] | undefined> {
    if (!client.startsWith('https://')) return this.store.clientRedirects(client);
    const cached = this.documents.get(client);
    if (cached && cached.until > this.now()) return cached.redirects;
    if (this.loading >= MAX_LOADS) return undefined;
    if (this.documents.size > 500) this.documents.clear();
    this.loading += 1;
    try {
      const url = new URL(client);
      if (url.href !== client || !appHosts.includes(url.host) || url.pathname === '/' || url.search || url.hash) return undefined;
      const res = await this.load(client, { redirect: 'error', signal: AbortSignal.timeout(5_000), headers: { accept: 'application/json' } });
      const text = res.ok ? await res.text() : '';
      const document = text.length <= 32_768 && JSON.parse(text);
      if (document?.client_id !== client || !Array.isArray(document.redirect_uris)) return undefined;
      const redirects = document.redirect_uris.filter((uri: unknown) => typeof uri === 'string');
      this.documents.set(client, { redirects, until: this.now() + 600_000 });
      return redirects;
    } catch {
      this.documents.set(client, { until: this.now() + 60_000 });
      return undefined;
    } finally {
      this.loading -= 1;
    }
  }

  private browserOf = (req: IncomingMessage) =>
    req.headers.cookie?.split(';').map((c) => c.trim().split('=')).find(([name]) => name === COOKIE)?.[1]?.match(/^[A-Za-z0-9_-]{43}$/)?.[0];

  async start(req: IncomingMessage, res: ServerResponse, query: URLSearchParams, address: string): Promise<void> {
    const one = (name: string) => (query.getAll(name).length === 1 ? query.get(name)! : undefined);
    const refuse = (text: string) => sendPage(res, 400, 'This connection cannot start', `<p>${text}</p>`);
    if (!this.starts.hit(address)) return refuse('Too many tries. Wait ten minutes and start again in your agent app.');
    const client = one('client_id');
    const redirect = one('redirect_uri');
    const known = client && client.length < 500 ? await this.redirectsOf(client) : undefined;
    if (!client || !known) return refuse('The relay does not know this agent app. Remove the connector in the app and add it again.');
    if (!isAllowedRedirect(redirect) || !known.some((uri) => uri === redirect || withoutPort(uri) === withoutPort(redirect)))
      return refuse('The agent app asked to return to an address that is not allowed.');
    const state = one('state');
    const fail = (error: string) => { res.writeHead(302, { location: this.desk.answer({ redirect, state }, { error }), 'cache-control': 'no-store' }).end(); };
    const challenge = one('code_challenge');
    if (one('response_type') !== 'code') return fail('unsupported_response_type');
    if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || one('code_challenge_method') !== 'S256' || (state?.length ?? 0) > 2_000) return fail('invalid_request');
    if (query.has('resource') && !this.isOurs(one('resource'))) return fail('invalid_target');
    const browser = this.browserOf(req) ?? secret();
    const entry = this.desk.add({ browser: sha256(browser), client, redirect, state, challenge });
    if (!entry) return fail('temporarily_unavailable');
    const { hostname } = new URL(redirect);
    const local = hostname === 'localhost' || hostname === '127.0.0.1';
    sendPage(res, 200, 'Connect your agent to your Agent Wallet',
      `<p>${local ? 'A program on your computer' : `<strong>${escape(hostname)}</strong>`} asks for access to your Concordium Agent Wallet.</p>
<ol><li>Open the Agent Wallet in Chrome and select the robot icon.</li><li>Select “My agent is in a browser tab or on a phone”.</li><li>Type this code there within five minutes.</li></ol>
<output>${entry.code.slice(0, 4)}-${entry.code.slice(4)}</output><p id="state" role="status">Waiting for your wallet…</p>
<p class="warn">Never give this code to anyone, and never type a code that someone sent you.</p>
<small>The agent can only ask for payments. You approve each one in your wallet, unless you turn on automatic payments there.</small>`,
      `data-id="${entry.id}"`, true, { 'set-cookie': `${COOKIE}=${browser}; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax` });
  }

  /** The page asks whether the wallet decided. Only the browser that opened the page gets the answer. */
  look(req: IncomingMessage, res: ServerResponse, id: string): void {
    const entry = this.desk.find(id);
    const browser = this.browserOf(req);
    if (!entry || !browser || sha256(browser) !== entry.browser) { json(res, 404, { error: 'expired' }); return; }
    json(res, 200, { status: entry.status, ...(entry.answer ? { answer: entry.answer } : {}) });
  }

  private isOurs = (resource?: string) => [this.issuer, `${this.issuer}/`, `${this.issuer}/mcp`].includes(resource ?? '');

  token(res: ServerResponse, form: URLSearchParams): void {
    const refuse = (error: string) => json(res, 400, { error });
    const client = form.get('client_id') ?? '';
    if (form.has('resource') && !this.isOurs(form.get('resource')!)) return refuse('invalid_target');
    const give = ({ access, refresh }: { access: string; refresh: string }) =>
      json(res, 200, { access_token: access, token_type: 'Bearer', expires_in: 900, refresh_token: refresh, scope: SCOPE });
    const end = (id: string) => {
      const connection = this.store.byId(id);
      this.store.remove(id);
      if (connection) this.ended(connection.wallet);
    };
    if (form.get('grant_type') === 'refresh_token') {
      const { tokens, stolen } = this.store.refresh(form.get('refresh_token') ?? '', client, (id) => this.renewals.hit(id));
      if (stolen) end(stolen.id);
      return tokens ? give(tokens) : refuse('invalid_grant');
    }
    if (form.get('grant_type') !== 'authorization_code') return refuse('unsupported_grant_type');
    const grant = this.desk.grants.get(sha256(form.get('code') ?? ''));
    if (!grant || grant.until <= this.now()) return refuse('invalid_grant');
    const proof = Buffer.from(createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url'));
    const isRight = client === grant.client && form.get('redirect_uri') === grant.redirect && timingSafeEqual(proof, Buffer.from(grant.challenge));
    if (grant.used || !isRight) {
      // Somebody else has this code. Nobody gets access with it.
      grant.used = true;
      end(grant.connection);
      return refuse('invalid_grant');
    }
    grant.used = true;
    if (!this.store.byId(grant.connection)) return refuse('invalid_grant');
    return give(this.store.issue(grant.connection));
  }

  sweep(): void { this.starts.sweep(); this.registrations.sweep(); this.renewals.sweep(); }
}
