// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// pm2 process config for the Agent OS lobby backend and website — both run
// entirely as their respective users, NO root / sudo / systemd required. `.cjs`
// because the repo is ESM ("type":"module") but pm2 loads its config with require().
//
//   pm2 start deploy/ecosystem.config.cjs           # first boot (all apps)
//   pm2 start deploy/ecosystem.config.cjs --only website   # first boot, website only
//   pm2 restart lobby-server                         # each lobby deploy (no sudo)
//   pm2 restart website                              # each website deploy (no sudo)
//
// lobby-server serves the API + /health + WebSocket AND the lobby-web SPA on
// 127.0.0.1:4730; Apache proxies the dynamic paths to it (see apache-lobby.conf).
// website serves the static SPA (apps/website) on 127.0.0.1:4802; Apache proxies
// to it (configured directly on the server).

const { homedir } = require('os');
const path = require('path');

// Durable lobby state (lobbies, provider keys, tasks, requests, KB, integrations, nicknames) lives
// OUTSIDE the git checkout so `git reset --hard origin/main` on each deploy cannot touch it. The
// checkout root would be reset every deploy; the user's home persists. The store creates this dir.
const LOBBY_STORE_FILE = path.join(homedir(), '.agent-os-lobby', 'lobby-store-db.json');
const LOBBY_SQLITE_FILE = path.join(homedir(), '.agent-os-lobby', 'lobby-store.sqlite');

module.exports = {
  apps: [
    {
      name: 'lobby-server',
      // Run the repo's own script so we track exactly what `npm run lobby` does
      // (tsx packages/lobby-server/src/server.ts). cwd is the checkout root.
      script: 'npm',
      args: 'run lobby -- --port 4730',
      cwd: __dirname + '/..',
      env: {
        NODE_ENV: 'production',
        AGENT_OS_REVISION: process.env.AGENT_OS_REVISION || '',
        AGENT_OS_LIVE_TEST_ADMIN: process.env.AGENT_OS_LIVE_TEST_ADMIN || '',
        AGENT_OS_HOSTED_AGENT_ID_PROOF_FILE: process.env.AGENT_OS_HOSTED_AGENT_ID_PROOF_FILE || '',
        AGENT_OS_LOBBY_PORT: '4730',
        // Persistent store backend & paths — SQLite WAL is the production default (auto-migrates
        // losslessly from legacy lobby-store-db.json on first boot and preserves .migrated.bak).
        AGENT_OS_LOBBY_STORE_BACKEND: process.env.AGENT_OS_LOBBY_STORE_BACKEND || 'sqlite',
        AGENT_OS_LOBBY_SQLITE_FILE: process.env.AGENT_OS_LOBBY_SQLITE_FILE || LOBBY_SQLITE_FILE,
        AGENT_OS_LOBBY_STORE_FILE: process.env.AGENT_OS_LOBBY_STORE_FILE || LOBBY_STORE_FILE,
        // Canonical origin used to validate on-chain card URIs for hosted roster badges.
        AGENT_OS_AGENT_CARD_ORIGIN: process.env.AGENT_OS_AGENT_CARD_ORIGIN || 'https://lobby.agent-os-protocol.com',
        AGENT_OS_AGENT_CARD_LEGACY_ORIGINS: process.env.AGENT_OS_AGENT_CARD_LEGACY_ORIGINS ?? 'https://lobby.agent-os.gothard.dk',
      },
      autorestart: true,
      max_restarts: 10,
      // Give the app a moment; if it stays up 5s pm2 considers the start clean.
      min_uptime: '5s',
      restart_delay: 2000,
    },
    {
      name: 'website',
      // Run the repo's own script so we track exactly what `npm run website` does
      // (tsx apps/website/server.ts). cwd is the checkout root.
      script: 'npm',
      args: 'run website',
      cwd: __dirname + '/..',
      env: {
        NODE_ENV: 'production',
        AGENT_OS_REVISION: process.env.AGENT_OS_REVISION || '',
        AGENT_OS_WEBSITE_PORT: '4802',
        AGENT_OS_WALLETCONNECT_PROJECT_ID: process.env.AGENT_OS_WALLETCONNECT_PROJECT_ID || '',
      },
      autorestart: true,
      max_restarts: 10,
      min_uptime: '5s',
      restart_delay: 2000,
    },
  ],
};
