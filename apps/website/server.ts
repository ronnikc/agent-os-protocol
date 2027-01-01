// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createReadStream, readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createAgentWalletX402, ledgerFile } from './agent-wallet-x402.ts';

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
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.vtt': 'text/vtt; charset=utf-8',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.webmanifest', '.svg', '.vtt', '.txt', '.xml']);

interface CachedWebsiteFile {
  mtimeMs: number;
  size: number;
  raw: Buffer;
  gzip: Buffer | null;
  etag: string;
}

const MAX_STATIC_CACHE_ENTRIES = 600;
const staticFileCache = new Map<string, CachedWebsiteFile>();

function getCachedWebsiteFile(filePath: string, ext: string): CachedWebsiteFile {
  const st = statSync(filePath);
  const existing = staticFileCache.get(filePath);
  if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
    return existing;
  }
  const raw = readFileSync(filePath);
  const gzip = COMPRESSIBLE_EXTS.has(ext) && raw.byteLength >= 512 ? gzipSync(raw, { level: 6 }) : null;
  const etag = `"${createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`;
  const entry: CachedWebsiteFile = { mtimeMs: st.mtimeMs, size: st.size, raw, gzip, etag };
  if (staticFileCache.size >= MAX_STATIC_CACHE_ENTRIES) {
    const oldest = staticFileCache.keys().next().value;
    if (oldest) staticFileCache.delete(oldest);
  }
  staticFileCache.set(filePath, entry);
  return entry;
}

const agentWalletX402 = createAgentWalletX402({ ledger: ledgerFile });

const server = createServer((req, res) => {
  if (agentWalletX402(req, res)) return;
  let urlPath = req.url?.split('?')[0] || '/';
  if (urlPath === '/mainnet-proof' || urlPath === '/mainnet-proof.html') {
    res.writeHead(301, { location: '/mainnet-proof/', 'x-content-type-options': 'nosniff' }).end();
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
    urlPath === '/proof-pack' ||
    urlPath === '/wallet' ||
    urlPath === '/concordium-agent-wallet' ||
    urlPath === '/agent-os-wallet' ||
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
    const isStaticAsset = /\.(?:js|mjs|css|json|webmanifest|svg|png|jpe?g|webp|ico|mp4|vtt|xml|txt|map|woff2?)$/i.test(urlPath);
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

  // Stream binary media files with RFC 9110 byte-range support (required by Safari/iOS and instant scrubbing).
  if (ext === '.mp4') {
    try {
      const st = statSync(file);
      const totalSize = st.size;
      const etag = `"mp4-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      const baseHeaders: Record<string, string> = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=604800',
        ETag: etag,
        'X-Content-Type-Options': 'nosniff',
      };
      if (req.headers['if-none-match'] === etag && !req.headers.range) {
        res.writeHead(304, baseHeaders);
        res.end();
        return;
      }
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        if (!match || (match[1] === '' && match[2] === '')) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` });
          res.end();
          return;
        }
        let start: number;
        let end: number;
        if (match[1] === '') {
          const suffix = Number(match[2]);
          if (!Number.isFinite(suffix) || suffix <= 0) {
            res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return;
          }
          start = Math.max(0, totalSize - suffix);
          end = totalSize - 1;
        } else {
          start = Number(match[1]);
          end = match[2] === '' ? totalSize - 1 : Math.min(Number(match[2]), totalSize - 1);
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` });
          res.end();
          return;
        }
        const chunkLen = end - start + 1;
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${totalSize}`,
          'Content-Length': String(chunkLen),
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = createReadStream(file, { start, end });
        stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); });
        stream.pipe(res);
        return;
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Length': String(totalSize) });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(file);
      stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); });
      stream.pipe(res);
      return;
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('500 Internal Error');
      return;
    }
  }

  try {
    const cached = getCachedWebsiteFile(file, ext);
    const cacheControl =
      ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.svg' || ext === '.ico'
        ? 'public, max-age=86400'
        : ext === '.css' || ext === '.js' || ext === '.mjs' || ext === '.webmanifest'
          ? 'public, max-age=3600'
          : ext === '.html'
            ? 'no-cache, must-revalidate'
            : 'public, max-age=300';
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'Cache-Control': cacheControl,
      ETag: cached.etag,
      Vary: 'Accept-Encoding',
      'X-Content-Type-Options': 'nosniff',
    };
    if (req.headers['if-none-match'] === cached.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    const useGzip = Boolean(acceptsGzip && cached.gzip && cached.gzip.byteLength < cached.raw.byteLength);
    const body = useGzip ? cached.gzip! : cached.raw;
    if (useGzip) {
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = String(body.byteLength);
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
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
