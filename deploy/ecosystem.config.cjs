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

const { existsSync, readFileSync } = require('fs');
const { homedir } = require('os');
const path = require('path');

// Deliberate host-only non-secret config loader (outside git & GitHub Actions).
// Allows operators to configure hosted mainnet balance settings on the VPS in
// `/etc/agent-os-lobby/treasury.env` (or `AGENT_OS_HOST_ENV_FILE`) without touching git.
// Strictly allowlisted to non-secret operational settings — NEVER loads private keys!
const ALLOWED_HOST_ENV_KEYS = new Set([
  'AGENT_OS_HOSTED_ALLOWANCE_PILOT_ENABLED',
  'AGENT_OS_ALLOWANCE_TREASURY_CCD',
  'AGENT_OS_ALLOWANCE_TREASURY_NETWORK',
  'AGENT_OS_HOSTED_LEDGER_PATH',
  'AGENT_OS_ORDER_ENGINE_PATH',
  'AGENT_OS_TREASURY_READINESS_FILE',
  'AGENT_OS_CONCORDIUM_GRPC_HOST',
  'AGENT_OS_CONCORDIUM_GRPC_PORT',
]);

function loadHostEnvFile(filePath) {
  const out = {};
  if (!filePath || !existsSync(filePath)) return out;
  try {
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (!ALLOWED_HOST_ENV_KEYS.has(key)) continue;
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      out[key] = val;
    }
  } catch {
    // Ignore unreadable optional host config file
  }
  return out;
}

const hostLobbyEnv = loadHostEnvFile(process.env.AGENT_OS_HOST_ENV_FILE || '/etc/agent-os-lobby/treasury.env');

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
        // Non-secret hosted balance configuration loaded from host-only /etc/agent-os-lobby/treasury.env
        ...hostLobbyEnv,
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
    {
      name: 'wallet-signer',
      // Isolated Dedicated Self-Custody Web Wallet Signer (`https://wallet.agent-os-protocol.com`).
      // Served strictly on 127.0.0.1:4803 behind deploy/apache-wallet-signer.conf with zero third-party scripts.
      script: 'npm',
      args: 'run wallet-signer',
      cwd: __dirname + '/..',
      env: {
        NODE_ENV: 'production',
        AGENT_OS_REVISION: process.env.AGENT_OS_REVISION || '',
        AGENT_OS_WALLET_SIGNER_HOST: '127.0.0.1',
        AGENT_OS_WALLET_SIGNER_PORT: '4803',
      },
      autorestart: true,
      max_restarts: 10,
      min_uptime: '5s',
      restart_delay: 2000,
    },
  ],
};
