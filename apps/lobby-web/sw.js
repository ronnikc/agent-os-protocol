// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Minimal Mobile Companion PWA Service Worker — static shell only; NEVER caches /api/ or tokens.

const SHELL_CACHE = 'agent-os-companion-v1';
const SHELL_ASSETS = ['/companion.html', '/manifest.webmanifest', '/styles.css', '/favicon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Security invariant: never cache API responses, auth challenges, or signing payloads
  if (url.pathname.startsWith('/api/') || event.request.method !== 'GET') {
    return;
  }
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request)),
  );
});
