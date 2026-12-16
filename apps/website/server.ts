// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.AGENT_OS_WEBSITE_PORT) || 4802;
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DIR = __dirname;
const SAFE_DIR = DIR.endsWith(sep) ? DIR : DIR + sep;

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
  if (urlPath === '/news') {
    res.writeHead(301, { location: '/news/' }).end();
    return;
  }
  if (urlPath === '/try') {
    res.writeHead(301, { location: '/try/' }).end();
    return;
  }
  if (urlPath === '/launch') {
    res.writeHead(301, { location: '/launch/' }).end();
    return;
  }
  if (urlPath === '/services') {
    res.writeHead(301, { location: '/services/' }).end();
    return;
  }
  if (urlPath === '/marketplace') {
    res.writeHead(301, { location: '/marketplace/' }).end();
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
  
  // Protect against sibling path traversal, non-existent files, and directory reads (EISDIR)
  if (!file.startsWith(SAFE_DIR) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('404 Not Found');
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
});
