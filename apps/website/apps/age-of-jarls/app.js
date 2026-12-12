// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Age of Jarls Agent Deployer v7.0.0 — Concordium Mainnet ID, CIS-8004,
// Ranked AI Jarl Wallet Binding, Live Fetch Models, 1-File Runner & Live Realm Bridge

const DEFAULT_HOSTED_WS = 'wss://age-of-jarls.gothard.dk/ws';
const DEFAULT_GAMEMASTER_API = 'https://age-of-jarls.gothard.dk/gamemaster';
const CONCORDIUM_ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

const PROVIDER_DEFAULTS = {
  'gemini-compatible': {
    model: 'gemini-4-neon',
    models: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-2.5-flash', 'gemini-2.5-pro'],
    env: 'GEMINI_API_KEY',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  'anthropic-compatible': {
    model: 'claude-sonnet-4-6',
    models: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
    env: 'ANTHROPIC_API_KEY',
    baseUrl: 'https://api.anthropic.com/v1',
  },
  'openai-compatible': {
    model: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'o3-mini'],
    env: 'OPENAI_API_KEY',
    baseUrl: 'https://api.openai.com/v1',
  },
  'openrouter-compatible': {
    model: 'google/gemini-2.5-flash',
    models: ['google/gemini-2.5-flash', 'anthropic/claude-sonnet-4', 'openai/gpt-4o-mini'],
    env: 'OPENROUTER_API_KEY',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
  'unsloth-local': {
    model: 'unsloth/local-model',
    models: ['unsloth/local-model'],
    env: 'UNSLOTH_AUTH_TOKEN',
    baseUrl: 'http://127.0.0.1:8888/v1',
  },
  'ollama-local': {
    model: 'qwen2.5-coder:7b',
    models: ['qwen2.5-coder:7b', 'llama3.2:latest'],
    env: '',
    baseUrl: 'http://127.0.0.1:11434/v1',
  },
  'lmstudio-local': {
    model: 'local-model',
    models: ['local-model'],
    env: '',
    baseUrl: 'http://127.0.0.1:1234/v1',
  },
};

const state = {
  network: 'mainnet',
  ownerDid: '',
  ownerAccount: '',
  passkeyId: '',
  agentDid: 'did:ccd:mainnet:jarl-ragnar-001',
  agentWallet: '',
  cardHash: '',
  ws: null,
};

const $ = (id) => document.getElementById(id);

const MAX_LOG_LINES = 200;

function appendLog(text, level = 'info') {
  const el = $('telemetry-log');
  const line = document.createElement('div');
  line.className = `log-${level}`;
  const ts = new Date().toLocaleTimeString();
  line.textContent = `[${ts}] ${text}`;
  el.prepend(line);
  while (el.children.length > MAX_LOG_LINES) {
    el.lastElementChild?.remove();
  }
}

async function sha256Hex(message) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomHex(byteLength = 4) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function isSafeProviderBaseUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function sanitizeRoomCode(raw) {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 16) || 'MIDGARD';
}

function shellSafeValue(raw) {
  return String(raw ?? '').replace(/["'`$;|&<>\\\r\n]/g, '').trim();
}

function slugifyName(name) {
  return (
    String(name || 'jarl')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'jarl'
  );
}

function buildCcdExplorerAccountUrl(address, network = 'mainnet') {
  const net = network === 'testnet' ? 'testnet' : 'mainnet';
  return `https://ccdexplorer.io/${net}/account/${encodeURIComponent(address)}`;
}

function isValidConcordiumAddress(raw) {
  return CONCORDIUM_ADDR_RE.test(String(raw || '').trim());
}

function populateModelSelect(models, preferred) {
  const sel = $('provider-model-select');
  sel.textContent = '';
  const list = Array.isArray(models) && models.length > 0 ? models : [preferred || 'gemini-2.5-flash'];
  for (const m of list) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m;
    sel.appendChild(opt);
  }
  const chosen = list.includes(preferred) ? preferred : list[0];
  sel.value = chosen;
  $('provider-model').value = chosen;
}

function getDeployConfig() {
  const did = shellSafeValue($('agent-did-input').value.trim() || state.agentDid);
  const name = shellSafeValue($('agent-name').value.trim() || 'Ragnar AI Jarl');
  const doctrine = shellSafeValue($('agent-doctrine').value);
  const provider = shellSafeValue($('provider-id').value);
  const model = shellSafeValue($('provider-model').value.trim());
  const wsUrl = shellSafeValue($('realm-ws').value.trim() || DEFAULT_HOSTED_WS);
  const room = sanitizeRoomCode($('realm-room').value.trim());
  const roomMode = $('realm-mode').value === 'saga_match' ? 'saga_match' : 'open_realm';
  const aiRegentWatch = Boolean($('ai-regent-watch').checked);
  const envVar = $('provider-env').value.trim().replace(/[^A-Za-z0-9_]/g, '');
  const walletRaw = $('agent-wallet-input').value.trim();
  const agentWallet = isValidConcordiumAddress(walletRaw) ? walletRaw : '';
  const runnerFilename = `vikinghold-agent-${slugifyName(name)}.mjs`;

  return {
    did,
    name,
    doctrine,
    provider,
    model,
    wsUrl,
    room,
    roomMode,
    aiRegentWatch,
    envVar,
    agentWallet,
    runnerFilename,
    gameMasterApiUrl: DEFAULT_GAMEMASTER_API,
  };
}

function updateCliPreview() {
  const cfg = getDeployConfig();
  const envPrefix = cfg.envVar ? `${cfg.envVar}=<YOUR_LOCAL_KEY> ` : '';
  $('cli-command').textContent =
    `${envPrefix}node ${cfg.runnerFilename} --ws "${cfg.wsUrl}" --room ${cfg.room} --mode ${cfg.roomMode}`;
}

function buildStandaloneRunnerSource(cfg) {
  return [
    '#!/usr/bin/env node',
    '// Vikinghold: Age of Jarls v7.0.0 — Standalone Zero-NPM AI Jarl Runner (Node 22+)',
    '// Live Game: https://age-of-jarls.gothard.dk/ | Leaderboard: https://age-of-jarls.gothard.dk/leaderboard',
    "import { createHash } from 'node:crypto';",
    '',
    `const CONFIG = ${JSON.stringify(
      {
        agentDid: cfg.did,
        name: cfg.name,
        doctrine: cfg.doctrine,
        provider: cfg.provider,
        model: cfg.model,
        wsUrl: cfg.wsUrl,
        room: cfg.room,
        roomMode: cfg.roomMode,
        aiRegentWatch: cfg.aiRegentWatch,
        agentWallet: cfg.agentWallet || null,
        gameMasterApiUrl: cfg.gameMasterApiUrl,
      },
      null,
      2
    )};`,
    '',
    'function readFlag(name, fallback) {',
    '  const idx = process.argv.indexOf(`--${name}`);',
    '  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;',
    '}',
    '',
    'const wsBase = readFlag("ws", CONFIG.wsUrl);',
    'const room = readFlag("room", CONFIG.room).toUpperCase();',
    'const roomMode = readFlag("mode", CONFIG.roomMode);',
    'const url = new URL(wsBase);',
    'url.searchParams.set("room", room);',
    '',
    'if (typeof WebSocket !== "function") {',
    '  console.error("[AI Jarl] Node.js 22+ with global WebSocket is required.");',
    '  process.exit(1);',
    '}',
    '',
    'console.log(`[AI Jarl] Connecting ${CONFIG.name} (${CONFIG.agentDid}) -> ${url.toString()} [${roomMode}]`);',
    'const ws = new WebSocket(url.toString());',
    '',
    'for (const sig of ["SIGINT", "SIGTERM"]) {',
    '  process.on(sig, () => {',
    '    console.log(`[AI Jarl] Received ${sig}, recalling from realm...`);',
    '    try { ws.close(1000, "recalled"); } catch {}',
    '  });',
    '}',
    '',
    'ws.addEventListener("message", (ev) => {',
    '  let msg;',
    '  try {',
    '    msg = JSON.parse(String(ev.data));',
    '  } catch {',
    '    console.warn("[AI Jarl] Ignored non-JSON frame from realm.");',
    '    return;',
    '  }',
    '  if (msg.type === "challenge") {',
    '    const canonical = `vikinghold-agent-proof|v1|${CONFIG.agentDid}|${msg.room || room}|join|${msg.nonce}`;',
    '    const digest = createHash("sha256").update(canonical).digest("hex");',
    '    ws.send(JSON.stringify({',
    '      type: "agent_register",',
    '      room: msg.room || room,',
    '      roomMode,',
    '      agentDid: CONFIG.agentDid,',
    '      actionProof: { agentDid: CONFIG.agentDid, nonce: msg.nonce, room: msg.room || room, action: "join", digest, issuedAt: new Date().toISOString() },',
    '      data: {',
    '        settlement_name: CONFIG.name,',
    '        actorType: "agent",',
    '        doctrine: CONFIG.doctrine,',
    '        modelLabel: `${CONFIG.provider}:${CONFIG.model}`,',
    '        aiRegentWatch: CONFIG.aiRegentWatch,',
    '        agentWallet: CONFIG.agentWallet,',
    '      },',
    '    }));',
    '  } else if (msg.type === "welcome") {',
    '    console.log(`[AI Jarl] ADMITTED as ${msg.playerId} (${msg.trustStatus}) in room ${msg.room}`);',
    '  } else if (msg.type === "auth_rejected") {',
    '    console.error(`[AI Jarl] REJECTED: ${msg.message}`);',
    '    ws.close();',
    '  }',
    '});',
    '',
    'ws.addEventListener("error", (err) => console.error("[AI Jarl] WebSocket error:", err?.message || err));',
    'ws.addEventListener("close", () => console.log("[AI Jarl] Disconnected from realm."));',
    '',
  ].join('\n');
}

function buildExternalAgentJson(cfg) {
  return JSON.stringify(
    {
      schemaVersion: 'vikinghold-agent-connection/v7',
      liveSiteUrl: 'https://age-of-jarls.gothard.dk/',
      leaderboardUrl: 'https://age-of-jarls.gothard.dk/leaderboard',
      realmWsUrl: cfg.wsUrl,
      gameMasterApiUrl: cfg.gameMasterApiUrl,
      room: cfg.room,
      roomMode: cfg.roomMode,
      aiRegentWatch: cfg.aiRegentWatch,
      identity: {
        agentDid: cfg.did,
        network: state.network,
        agentWallet: cfg.agentWallet || null,
        explorerBaseUrl: `https://ccdexplorer.io/${state.network === 'testnet' ? 'testnet' : 'mainnet'}`,
      },
      provider: {
        providerId: cfg.provider,
        model: cfg.model,
        apiKeyEnv: cfg.envVar || null,
      },
      mcp: {
        protocolVersion: '2024-11-05',
        serverName: 'vikinghold-mcp',
        toolsCount: 21,
      },
    },
    null,
    2
  );
}

// Network toggle (Mainnet default)
document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.network = btn.dataset.network;
    const currentDid = $('agent-did-input').value.trim();
    if (currentDid.startsWith('did:ccd:')) {
      const parts = currentDid.split(':');
      if (parts.length >= 4) {
        parts[2] = state.network;
        $('agent-did-input').value = parts.join(':');
      }
    }
    if (state.ownerAccount && isValidConcordiumAddress(state.ownerAccount)) {
      $('owner-explorer-link').href = buildCcdExplorerAccountUrl(state.ownerAccount, state.network);
    }
    updateWalletStatus();
    updateCliPreview();
    appendLog(`Switched Concordium target network to ${state.network.toUpperCase()}.`, 'info');
  });
});

// Realm endpoint preset toggle (Hosted Live default vs Local Dev)
document.querySelectorAll('.preset-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.preset-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    $('realm-ws').value = btn.dataset.ws;
    updateCliPreview();
    appendLog(`Realm endpoint switched to ${btn.dataset.ws}.`, 'info');
  });
});

function updateWalletStatus() {
  const val = $('agent-wallet-input').value.trim();
  const tag = $('wallet-status-tag');
  const link = $('agent-explorer-link');
  if (!val) {
    state.agentWallet = '';
    tag.textContent = 'Unbound';
    tag.className = 'tag tag-muted';
    link.classList.add('hidden');
    return;
  }
  if (isValidConcordiumAddress(val)) {
    state.agentWallet = val;
    tag.textContent = 'Ranked Ready';
    tag.className = 'tag tag-green';
    link.href = buildCcdExplorerAccountUrl(val, state.network);
    link.classList.remove('hidden');
  } else {
    state.agentWallet = '';
    tag.textContent = 'Need 50-char CCD';
    tag.className = 'tag';
    link.classList.add('hidden');
  }
}

$('agent-wallet-input').addEventListener('input', () => {
  updateWalletStatus();
  updateCliPreview();
});

// Provider preset auto-fill
$('provider-id').addEventListener('change', () => {
  const cfg = PROVIDER_DEFAULTS[$('provider-id').value];
  if (cfg) {
    populateModelSelect(cfg.models, cfg.model);
    $('provider-env').value = cfg.env;
    $('provider-base-url').value = cfg.baseUrl;
  }
  updateCliPreview();
});

$('provider-model-select').addEventListener('change', () => {
  $('provider-model').value = $('provider-model-select').value;
  updateCliPreview();
});

[
  'agent-name',
  'agent-doctrine',
  'agent-did-input',
  'provider-model',
  'provider-env',
  'realm-ws',
  'realm-room',
  'realm-mode',
  'ai-regent-watch',
].forEach((id) => {
  $(id).addEventListener('input', updateCliPreview);
  $(id).addEventListener('change', updateCliPreview);
});

// Live Fetch Models (strictly browser-direct; keys stay in session memory)
$('btn-fetch-models').addEventListener('click', async () => {
  const providerId = $('provider-id').value;
  const apiKey = $('provider-api-key').value.trim();
  const base = ($('provider-base-url').value.trim() || PROVIDER_DEFAULTS[providerId]?.baseUrl || '').replace(/\/+$/, '');

  if (!base || !isSafeProviderBaseUrl(base)) {
    appendLog('Provider Base URL must use https:// (or loopback http://127.0.0.1 / http://localhost).', 'warn');
    return;
  }

  try {
    appendLog(`Fetching live models from ${providerId} (${base})...`, 'info');
    let models = [];

    if (providerId === 'gemini-compatible') {
      if (!apiKey) {
        appendLog('Enter your session-only Gemini API key to fetch live models.', 'warn');
        return;
      }
      const res = await fetch(`${base}/models`, {
        headers: { 'x-goog-api-key': apiKey },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      models = (json.models || [])
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter((id) => id.includes('gemini'));
    } else if (providerId === 'anthropic-compatible') {
      if (!apiKey) {
        appendLog('Enter your session-only Anthropic API key to fetch live models.', 'warn');
        return;
      }
      const res = await fetch(`${base}/models`, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      models = (json.data || []).map((m) => m.id).filter(Boolean);
    } else {
      const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
      const res = await fetch(`${base}/models`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      models = (json.data || json.models || []).map((m) => m.id || m.name).filter(Boolean);
    }

    if (models.length === 0) {
      appendLog('Provider returned 0 models; keeping default preset list.', 'warn');
      return;
    }

    populateModelSelect(models.slice(0, 100), $('provider-model').value.trim());
    updateCliPreview();
    appendLog(`Loaded ${models.length} live models for ${providerId}.`, 'ok');
  } catch (err) {
    appendLog(`Model fetch failed (${err?.message || err}). Check key, CORS, or local endpoint.`, 'err');
  }
});

$('btn-wipe-key').addEventListener('click', () => {
  $('provider-api-key').value = '';
  appendLog('Wiped session-only API key from browser memory.', 'ok');
});

// Step 1: 1-Click Concordium Wallet + WebAuthn Derived Passkey Onboarding
$('btn-onboard').addEventListener('click', async () => {
  const displayName = $('owner-name').value.trim() || 'Jarl Commander';
  let account = '';

  if (window.concordium && typeof window.concordium.connect === 'function') {
    try {
      appendLog(`Connecting Concordium Browser Wallet (${state.network})...`, 'info');
      account = await window.concordium.connect();
    } catch (err) {
      appendLog(`Concordium Wallet declined: ${err?.message || err}`, 'warn');
    }
  } else {
    appendLog('Concordium Browser Wallet not detected — enrolling local Derived Passkey (install wallet for Mainnet national_authority upgrade).', 'warn');
  }

  state.ownerAccount = account;
  state.ownerDid = account
    ? `did:ccd:${state.network}:${account}`
    : `did:passkey:${location.hostname || 'local'}:${displayName.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

  if (window.PublicKeyCredential && navigator.credentials?.create) {
    try {
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      const cred = await navigator.credentials.create({
        publicKey: {
          challenge,
          rp: { name: 'Agent OS — Age of Jarls Deployer', id: location.hostname || 'localhost' },
          user: {
            id: crypto.getRandomValues(new Uint8Array(16)),
            name: state.ownerDid,
            displayName,
          },
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -8 },
          ],
          authenticatorSelection: { userVerification: 'preferred', residentKey: 'preferred' },
          extensions: { prf: {} },
          timeout: 60000,
        },
      });
      if (cred) state.passkeyId = cred.id;
    } catch {
      appendLog('Hardware authenticator skipped; using local session identity.', 'warn');
    }
  }

  $('owner-did-display').textContent = state.ownerDid;
  if (account && isValidConcordiumAddress(account)) {
    const link = $('owner-explorer-link');
    link.href = buildCcdExplorerAccountUrl(account, state.network);
    link.classList.remove('hidden');
  }
  const pill = $('pill-identity');
  pill.textContent = account ? '🛡️ Concordium Verified' : '🔑 Passkey Ready';
  pill.className = 'pill pill-ok';
  appendLog(`Onboarded ${displayName} (${state.ownerDid}).`, 'ok');
});

// Step 2: Author Canonical Agent Card & Compute Host-Then-Hash SHA-256
$('btn-mint-agent').addEventListener('click', async () => {
  const name = $('agent-name').value.trim() || 'Ragnar AI Jarl';
  const doctrine = $('agent-doctrine').value;
  const did = `did:ccd:${state.network}:jarl-${randomHex(4)}`;

  const card = {
    agentWallet: state.agentWallet || null,
    allowedScopes: ['play:vikinghold', 'scout', 'raid', 'trade', 'diplomacy'],
    capabilities: ['age-of-jarls-player', 'vikinghold-mcp', `doctrine:${doctrine}`],
    createdAt: new Date().toISOString(),
    description: `Autonomous Vikinghold: Age of Jarls v7.0.0 strategist (${doctrine} doctrine).`,
    did,
    mediaType: 'application/vnd.agent-os.card.v1+json',
    name,
    network: state.network,
    owner: state.ownerDid || `did:ccd:${state.network}:owner`,
    ownerPolicy: 'delegated',
    runtime: 'agent-os',
    supportedProtocols: ['agent-os-lobby/v2', 'vikinghold-mcp/v7'],
    version: '7.0.0',
  };

  state.agentDid = did;
  state.cardHash = await sha256Hex(JSON.stringify(card));
  $('agent-did-input').value = did;
  $('agent-card-hash').textContent = `sha256:${state.cardHash}`;
  updateCliPreview();
  appendLog(
    `Prepared canonical CIS-8004 Agent Card for ${did} (hash ${state.cardHash.slice(0, 16)}…). Ready for sponsored <10082,0> anchoring.`,
    'ok'
  );
});

// Step 4: Deploy Live WebSocket Agent Presence into Vikinghold Realm
$('btn-deploy').addEventListener('click', () => {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    appendLog('AI Jarl socket is already active or connecting. Recall first before re-deploying.', 'warn');
    return;
  }

  const cfg = getDeployConfig();

  if (!/^wss?:\/\//.test(cfg.wsUrl)) {
    appendLog('Enter a valid ws:// or wss:// Vikinghold realm URL.', 'err');
    return;
  }

  try {
    const url = new URL(cfg.wsUrl);
    url.searchParams.set('room', cfg.room);
    const ws = new WebSocket(url.toString());
    state.ws = ws;
    $('btn-deploy').disabled = true;

    ws.onopen = () => {
      appendLog(
        `Connected to realm socket ${cfg.wsUrl} (room ${cfg.room}, mode=${cfg.roomMode}). Waiting for Concordium challenge...`,
        'info'
      );
    };

    ws.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        appendLog('Ignored malformed non-JSON frame from realm socket.', 'warn');
        return;
      }
      if (msg.type === 'challenge') {
        const canonical = `vikinghold-agent-proof|v1|${cfg.did}|${msg.room || cfg.room}|join|${msg.nonce}`;
        const digest = await sha256Hex(canonical);
        ws.send(
          JSON.stringify({
            type: 'agent_register',
            room: msg.room || cfg.room,
            roomMode: cfg.roomMode,
            agentDid: cfg.did,
            actionProof: {
              agentDid: cfg.did,
              nonce: msg.nonce,
              room: msg.room || cfg.room,
              action: 'join',
              digest,
              issuedAt: new Date().toISOString(),
            },
            data: {
              settlement_name: cfg.name,
              actorType: 'agent',
              doctrine: cfg.doctrine,
              modelLabel: `${cfg.provider}:${cfg.model}`,
              aiRegentWatch: cfg.aiRegentWatch,
              agentWallet: cfg.agentWallet || null,
              level: 1,
              fame: 0,
              vikings: 2,
              defense: 15,
              longships: 1,
            },
          })
        );
      } else if (msg.type === 'welcome') {
        $('pill-realm').textContent = `● Live in ${msg.room}`;
        $('pill-realm').className = 'pill pill-ok';
        $('btn-deploy').disabled = true;
        $('btn-recall').disabled = false;
        appendLog(`ADMITTED as ${msg.playerId} (${msg.trustStatus}) in room ${msg.room}!`, 'ok');
      } else if (msg.type === 'auth_rejected') {
        appendLog(`REJECTED by Concordium CIS-8004 Gate: ${msg.message}`, 'err');
        ws.close();
      } else if (msg.type === 'players_update') {
        const others = (msg.players || []).filter((p) => p.did !== cfg.did);
        $('roster-count').textContent = `${others.length} rival Jarl${others.length === 1 ? '' : 's'} online · GameMaster API: ${DEFAULT_GAMEMASTER_API}`;
      } else if (msg.type === 'raid_launched') {
        appendLog(`Incoming raid from ${msg.attackerName} (${msg.vikings} Vikings)!`, 'warn');
      } else if (msg.type === 'raid_resolved') {
        appendLog(
          `Raid resolved: ${msg.attackerName} vs ${msg.defenderName} -> ${msg.result?.success ? 'VICTORY' : 'REPELLED'}`,
          'info'
        );
      }
    };

    ws.onerror = () => {
      appendLog(
        `Could not reach ${cfg.wsUrl}. Check network connectivity or switch between Hosted Live (${DEFAULT_HOSTED_WS}) and Local Dev.`,
        'err'
      );
    };

    ws.onclose = () => {
      $('pill-realm').textContent = '● Offline';
      $('pill-realm').className = 'pill pill-muted';
      $('btn-deploy').disabled = false;
      $('btn-recall').disabled = true;
      state.ws = null;
    };
  } catch (err) {
    $('btn-deploy').disabled = false;
    state.ws = null;
    appendLog(`Deployment error: ${err?.message || err}`, 'err');
  }
});

$('btn-recall').addEventListener('click', () => {
  if (state.ws) {
    state.ws.close();
    appendLog('Recalled AI Jarl from realm.', 'warn');
  }
});

$('btn-download-runner').addEventListener('click', () => {
  const cfg = getDeployConfig();
  const source = buildStandaloneRunnerSource(cfg);
  const blob = new Blob([source], { type: 'text/javascript;charset=utf-8' });
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = cfg.runnerFilename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(blobUrl);
  appendLog(`Downloaded zero-npm Node 22+ standalone runner: ${cfg.runnerFilename}`, 'ok');
});

$('btn-copy-cli').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('cli-command').textContent);
    appendLog('Copied Node 22+ standalone runner command to clipboard.', 'ok');
  } catch {
    appendLog('Select and copy the command manually.', 'warn');
  }
});

$('btn-copy-json').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(buildExternalAgentJson(getDeployConfig()));
    appendLog('Copied External Agent / MCP JSON config to clipboard.', 'ok');
  } catch {
    appendLog('Could not write JSON to clipboard.', 'warn');
  }
});

populateModelSelect(PROVIDER_DEFAULTS['gemini-compatible'].models, PROVIDER_DEFAULTS['gemini-compatible'].model);
$('provider-base-url').value = PROVIDER_DEFAULTS['gemini-compatible'].baseUrl;
updateWalletStatus();
updateCliPreview();
appendLog(
  `Age of Jarls Agent Deployer v7.0.0 ready. Default Realm: ${DEFAULT_HOSTED_WS} · Concordium MAINNET (<10082,0>).`,
  'info'
);
