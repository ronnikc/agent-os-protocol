// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.AGENT_OS_WEBSITE_PORT) || 4802;
const LOBBY_UPSTREAM_ORIGIN = String(process.env.AGENT_OS_LOBBY_ORIGIN || 'https://lobby.agent-os-protocol.com').replace(/\/+$/, '');
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DIR = __dirname;
const SAFE_DIR = DIR.endsWith(sep) ? DIR : DIR + sep;

// Fast same-origin stale-while-revalidate cache for the public x402 services catalog so
// `/services/` and `/marketplace/` paint instantaneously without cross-origin connection stalls.
let servicesCatalogCache: { body: string; fetchedAt: number } | null = null;
let servicesCatalogInflight: Promise<string | null> | null = null;
const SERVICES_CATALOG_TTL_MS = 20_000;

async function refreshServicesCatalogCache(): Promise<string | null> {
  if (servicesCatalogInflight) return servicesCatalogInflight;
  servicesCatalogInflight = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const r = await fetch(`${LOBBY_UPSTREAM_ORIGIN}/api/v1/marketplace/services`, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (!r.ok) return servicesCatalogCache?.body ?? null;
      const text = await r.text();
      if (text.trim().startsWith('{')) {
        servicesCatalogCache = { body: text, fetchedAt: Date.now() };
        return text;
      }
      return servicesCatalogCache?.body ?? null;
    } catch {
      return servicesCatalogCache?.body ?? null;
    } finally {
      clearTimeout(timer);
      servicesCatalogInflight = null;
    }
  })();
  return servicesCatalogInflight;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

const server = createServer((req, res) => {
  let urlPath = req.url?.split('?')[0] || '/';
  if (urlPath === '/mainnet-proof' || urlPath === '/mainnet-proof.html') {
    res.writeHead(302, { location: 'https://lobby.agent-os-protocol.com/panel/mainnet-proof.html' }).end();
    return;
  }
  if (urlPath === '/api/public-config.json') {
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-cache, must-revalidate',
    });
    res.end(JSON.stringify({
      walletConnectProjectId: String(process.env.AGENT_OS_WALLETCONNECT_PROJECT_ID || '').trim(),
    }));
    return;
  }
  if (urlPath === '/api/services-catalog.json') {
    const now = Date.now();
    if (servicesCatalogCache) {
      if (now - servicesCatalogCache.fetchedAt > SERVICES_CATALOG_TTL_MS) {
        void refreshServicesCatalogCache();
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=15, stale-while-revalidate=60',
      });
      res.end(servicesCatalogCache.body);
      return;
    }
    void refreshServicesCatalogCache().then((body) => {
      if (body) {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, max-age=15, stale-while-revalidate=60',
        });
        res.end(body);
      } else {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, services: [], error: 'Upstream catalog warming up' }));
      }
    });
    return;
  }
  if (
    urlPath === '/news' ||
    urlPath === '/try' ||
    urlPath === '/launch' ||
    urlPath === '/services' ||
    urlPath === '/marketplace' ||
    urlPath === '/features' ||
    urlPath === '/catalog' ||
    urlPath === '/agents' ||
    urlPath === '/skills' ||
    urlPath === '/teams' ||
    urlPath === '/quickstart' ||
    urlPath === '/download' ||
    urlPath === '/resources' ||
    urlPath === '/trust' ||
    urlPath === '/wallet' ||
    urlPath === '/verify'
  ) {
    const qIdx = (req.url ?? '').indexOf('?');
    const qs = qIdx >= 0 ? (req.url ?? '').slice(qIdx) : '';
    res.writeHead(301, { location: `${urlPath}/${qs}`, 'x-content-type-options': 'nosniff' }).end();
    return;
  }
  if (/^\/(?:agents|skills|teams)\/[a-z0-9-]+$/i.test(urlPath)) {
    res.writeHead(301, { location: `${urlPath}/`, 'x-content-type-options': 'nosniff' }).end();
    return;
  }
  if (extname(urlPath) === '.ts' || urlPath === '/news-posts.mjs') {
    res.writeHead(404).end('404 Not Found');
    return;
  }
  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, revision: process.env.AGENT_OS_REVISION }));
    return;
  }
  if (urlPath === '/') {
    urlPath = '/index.html';
  } else if (urlPath.endsWith('/')) {
    urlPath = `${urlPath}index.html`;
  }

  let file = join(DIR, urlPath);

  // Support extensionless HTML routes such as /news/v3.0.0 -> /news/v3.0.0.html
  if (file.startsWith(SAFE_DIR) && !existsSync(file) && !urlPath.endsWith('.html')) {
    const htmlCandidate = `${file}.html`;
    if (htmlCandidate.startsWith(SAFE_DIR) && existsSync(htmlCandidate) && statSync(htmlCandidate).isFile()) {
      file = htmlCandidate;
    }
  }
  
  // Protect against sibling path traversal, non-existent files, and directory reads (EISDIR).
  // Return practical HTML 404 page for document navigation and JSON/text 404 for missing static assets.
  if (!file.startsWith(SAFE_DIR) || !existsSync(file) || !statSync(file).isFile()) {
    const isStaticAsset = /\.(?:js|mjs|css|json|svg|png|jpe?g|webp|ico|xml|txt|map|woff2?)$/i.test(urlPath);
    const notFoundPage = join(DIR, '404.html');
    if (!isStaticAsset && existsSync(notFoundPage)) {
      const html404 = readFileSync(notFoundPage);
      res.writeHead(404, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(html404.byteLength),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : html404);
      return;
    }
    res.writeHead(404, {
      'Content-Type': isStaticAsset ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : (isStaticAsset ? JSON.stringify({ error: 'Not Found' }) : '404 Not Found'));
    return;
  }

  const ext = extname(file);
  const mime = MIME[ext] || 'application/octet-stream';

  try {
    const content = readFileSync(file);
    const cacheControl =
      ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.svg' || ext === '.ico'
        ? 'public, max-age=86400'
        : ext === '.css' || ext === '.js' || ext === '.mjs'
          ? 'public, max-age=3600'
          : ext === '.html'
            ? 'no-cache, must-revalidate'
            : 'public, max-age=300';
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': String(content.byteLength),
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(content);
    }
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('500 Internal Error');
  }
});

server.listen(PORT, () => {
  console.log(`Agent OS Website preview listening on http://localhost:${PORT}`);
  // Warm the same-origin x402 services catalog asynchronously right after boot
  void refreshServicesCatalogCache();
});
