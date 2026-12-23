// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Isolated Dedicated Self-Custody Web Wallet Server (`apps/wallet-signer/server.ts`, PR D2).
 *
 * Security Invariants:
 *  - Designed to run on its OWN strictly isolated origin (`https://wallet.agent-os-protocol.com`,
 *    local dev `http://127.0.0.1:4803`), separate from the storefront (`agent-os-protocol.com`).
 *  - Serves ONLY static audited wallet assets with ZERO analytics, ZERO AI model contexts, and
 *    ZERO third-party CDN scripts (`script-src 'self' 'wasm-unsafe-eval'`).
 *  - `frame-ancestors 'none'` + `X-Frame-Options: DENY` prevent clickjacking / hidden iframe signing.
 *  - All private keys stay exclusively inside the user's browser WebCrypto AES-256-GCM + IndexedDB
 *    vault; this server NEVER receives, stores, or logs any seed, private key, or passphrase.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = resolve(__dirname, 'public');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg']);
const PUBLIC_BRAND_EXTS = new Set(['.png', '.ico', '.svg', '.webmanifest']);

interface CachedStaticAsset {
  mtimeMs: number;
  size: number;
  raw: Buffer;
  gzip: Buffer | null;
  etag: string;
}

const staticAssetCache = new Map<string, CachedStaticAsset>();

function getCachedStaticAsset(filePath: string, ext: string): CachedStaticAsset {
  const st = statSync(filePath);
  const existing = staticAssetCache.get(filePath);
  if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
    return existing;
  }
  const raw = readFileSync(filePath);
  const gzip = COMPRESSIBLE_EXTS.has(ext) && raw.byteLength >= 512 ? gzipSync(raw, { level: 6 }) : null;
  const etag = `"${createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`;
  const entry: CachedStaticAsset = { mtimeMs: st.mtimeMs, size: st.size, raw, gzip, etag };
  staticAssetCache.set(filePath, entry);
  return entry;
}

export function buildWalletSignerSecurityHeaders(allowedLauncherOrigins: string[]): Record<string, string> {
  const extraIpOrigins = String(process.env.AGENT_OS_WALLET_ALLOWED_IP_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^https:\/\/[^\s]+$/i.test(s));
  const connectSources = [
    "'self'",
    'https://wallet-proxy.mainnet.concordium.software',
    'https://wallet-proxy.testnet.concordium.com',
    'https://lobby.agent-os-protocol.com',
    'https://*.concordium.software',
    'https://*.concordium.com',
    'https://*.globalpass.ch',
    'https://*.notabene.id',
    'https://*.concordium-id.com',
    ...extraIpOrigins,
    ...allowedLauncherOrigins.filter((o) => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(o)),
  ];
  return {
    'content-security-policy': [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      `connect-src ${Array.from(new Set(connectSources)).join(' ')}`,
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "object-src 'none'",
    ].join('; '),
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    // Preserve cross-origin window.opener bridge from https://agent-os-protocol.com (which uses same-origin-allow-popups);
    // clickjacking and origin spoofing are enforced via frame-ancestors 'none', X-Frame-Options: DENY, and strict event.origin checks.
    'cross-origin-opener-policy': 'unsafe-none',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'cache-control': 'no-store',
  };
}

export interface WalletSignerServerOptions {
  port?: number;
  host?: string;
  revision?: string;
  allowedLauncherOrigins?: string[];
}

export async function startWalletSignerServer(
  options: WalletSignerServerOptions = {},
): Promise<{ port: number; server: Server; close: () => Promise<void> }> {
  const host = options.host ?? process.env.AGENT_OS_WALLET_SIGNER_HOST ?? '127.0.0.1';
  const requestedPort = options.port ?? Number(process.env.AGENT_OS_WALLET_SIGNER_PORT || 4803);
  const revision = options.revision ?? process.env.AGENT_OS_REVISION ?? 'dev';
  const allowedLauncherOrigins = options.allowedLauncherOrigins ?? [
    'https://agent-os-protocol.com',
    'https://www.agent-os-protocol.com',
    ...(process.env.NODE_ENV !== 'production' ? ['http://127.0.0.1:4802', 'http://localhost:4802'] : []),
  ];
  const secHeaders = buildWalletSignerSecurityHeaders(allowedLauncherOrigins);
  // HSTS from the app itself in production, so it is present even when the TLS proxy is generated by a
  // hosting panel (e.g. Virtualmin) instead of deploy/apache-wallet-signer.conf. Browsers ignore HSTS on
  // plain HTTP, so this is harmless on the 127.0.0.1 hop. Opt out with AGENT_OS_WALLET_SIGNER_HSTS=0.
  if (process.env.NODE_ENV === 'production' && process.env.AGENT_OS_WALLET_SIGNER_HSTS !== '0') {
    secHeaders['strict-transport-security'] = 'max-age=63072000; includeSubDomains';
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      const payload = JSON.stringify({
        ok: true,
        service: 'agent-os-wallet-signer',
        revision,
        originIsolation: true,
        custodialKeys: false,
        thirdPartyScripts: false,
      });
      res.writeHead(200, {
        ...secHeaders,
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(payload, 'utf8')),
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(payload);
      }
      return;
    }

    if (pathname === '/config.json' && req.method === 'GET') {
      res.writeHead(200, { ...secHeaders, 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          allowedLauncherOrigins,
          defaultNetwork: 'ccd:mainnet',
          lobbyOrigin: process.env.AGENT_OS_LOBBY_ORIGIN || 'https://lobby.agent-os-protocol.com',
          walletProxy: {
            'ccd:mainnet': 'https://wallet-proxy.mainnet.concordium.software',
            'ccd:testnet': 'https://wallet-proxy.testnet.concordium.com',
          },
        }),
      );
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...secHeaders, 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const relPath = pathname === '/' ? '/index.html' : pathname;
    const safeRel = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
    let filePath = resolve(PUBLIC_DIR, `.${safeRel.startsWith('/') ? safeRel : `/${safeRel}`}`);
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403, { ...secHeaders, 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    if (existsSync(filePath) && statSync(filePath).isDirectory()) {
      filePath = join(filePath, 'index.html');
    }
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404, { ...secHeaders, 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const asset = getCachedStaticAsset(filePath, ext);
    const cacheControl = PUBLIC_BRAND_EXTS.has(ext) ? 'public, max-age=86400' : secHeaders['cache-control'];
    const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    const useGzip = Boolean(acceptsGzip && asset.gzip && asset.gzip.byteLength < asset.raw.byteLength);
    const headers: Record<string, string> = {
      ...secHeaders,
      'cache-control': cacheControl,
      'content-type': mime,
      etag: asset.etag,
      vary: 'Accept-Encoding',
    };
    if (PUBLIC_BRAND_EXTS.has(ext) && req.headers['if-none-match'] === asset.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const body = useGzip ? asset.gzip! : asset.raw;
    if (useGzip) {
      headers['content-encoding'] = 'gzip';
    }
    headers['content-length'] = String(body.byteLength);
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
    }
  });

  await new Promise<void>((resolveListen) => server.listen(requestedPort, host, resolveListen));
  const addr = server.address();
  const port = typeof addr === 'object' && addr && 'port' in addr ? addr.port : requestedPort;

  return {
    port,
    server,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  /(?:^|[\\/])server\.[cm]?[jt]s$/i.test(process.argv[1]) &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  startWalletSignerServer()
    .then(({ port }) => {
      console.log(`Agent OS Isolated Wallet Signer listening on http://127.0.0.1:${port}/`);
    })
    .catch((err) => {
      console.error('wallet-signer failed to start:', err);
      process.exit(1);
    });
}
