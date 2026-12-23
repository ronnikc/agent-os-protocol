// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Minimal Mobile Companion PWA Service Worker — static public shell allowlist ONLY.
// Security invariant (Phase 42 B22): NEVER cache /api/, /x402/, /panel/, /ws, private screens,
// auth headers, queued signatures, or stale memberships.

const SHELL_CACHE = 'agent-os-companion-v2';
const SHELL_ASSETS = Object.freeze(['/companion.html', '/manifest.webmanifest', '/styles.css', '/favicon.svg']);
const SHELL_ALLOWLIST = new Set(SHELL_ASSETS);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll([...SHELL_ASSETS])).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event?.data?.type === 'CLEAR_PRIVATE_STATE') {
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))),
      ),
    );
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;
  const url = new URL(req.url);
  // Reject cross-origin, API, payment, panel, websocket, or authenticated requests from caching
  if (
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/x402/') ||
    url.pathname.startsWith('/panel') ||
    url.pathname.startsWith('/ws') ||
    req.headers.has('authorization') ||
    req.headers.has('x-companion-session') ||
    !SHELL_ALLOWLIST.has(url.pathname)
  ) {
    return;
  }
  event.respondWith(
    caches.match(req, { cacheName: SHELL_CACHE }).then((cached) => cached || fetch(req, { cache: 'no-store' })),
  );
});
