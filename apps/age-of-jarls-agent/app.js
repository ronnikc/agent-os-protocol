// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Age of Jarls Agent Deployer — Concordium Mainnet ID, Passkey, BYOK & Live Realm Bridge

const PROVIDER_DEFAULTS = {
  'gemini-compatible': { model: 'gemini-2.5-flash', env: 'GEMINI_API_KEY', baseUrl: '' },
  'anthropic-compatible': { model: 'claude-sonnet-4-6', env: 'ANTHROPIC_API_KEY', baseUrl: '' },
  'openai-compatible': { model: 'gpt-4o-mini', env: 'OPENAI_API_KEY', baseUrl: '' },
  'unsloth-local': { model: 'unsloth/local-model', env: 'UNSLOTH_AUTH_TOKEN', baseUrl: 'http://127.0.0.1:8888/v1' },
  'ollama-local': { model: 'qwen2.5-coder:7b', env: '', baseUrl: 'http://127.0.0.1:11434/v1' },
  'lmstudio-local': { model: 'local-model', env: '', baseUrl: 'http://127.0.0.1:1234/v1' },
};

const state = {
  network: 'mainnet',
  ownerDid: '',
  ownerAccount: '',
  passkeyId: '',
  agentDid: 'did:ccd:mainnet:jarl-ragnar-001',
  cardHash: '',
  ws: null,
  heartbeat: null,
};

const $ = (id) => document.getElementById(id);

function appendLog(text, level = 'info') {
  const el = $('telemetry-log');
  const line = document.createElement('div');
  line.className = `log-${level}`;
  const ts = new Date().toLocaleTimeString();
  line.textContent = `[${ts}] ${text}`;
  el.prepend(line);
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

function shellSafeValue(raw) {
  return String(raw ?? '').replace(/["`$\\\r\n]/g, '').trim();
}

function updateCliPreview() {
  const did = shellSafeValue($('agent-did-input').value.trim() || state.agentDid);
  const name = shellSafeValue($('agent-name').value.trim() || 'Ragnar AI Jarl');
  const doctrine = shellSafeValue($('agent-doctrine').value);
  const provider = shellSafeValue($('provider-id').value);
  const wsUrl = shellSafeValue($('realm-ws').value.trim() || 'ws://localhost:8080');
  const room = shellSafeValue(($('realm-room').value.trim() || 'MIDGARD').toUpperCase());
  const envVar = $('provider-env').value.trim().replace(/[^A-Za-z0-9_]/g, '');

  const envPrefix = envVar ? `${envVar}=<YOUR_LOCAL_KEY> ` : '';
  $('cli-command').textContent =
    `${envPrefix}npm run agent:play -- --did "${did}" --name "${name}" --doctrine ${doctrine} --provider ${provider} --ws "${wsUrl}" --room ${room}`;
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
    updateCliPreview();
    appendLog(`Switched Concordium target network to ${state.network.toUpperCase()}.`, 'info');
  });
});

// Provider preset auto-fill
$('provider-id').addEventListener('change', () => {
  const cfg = PROVIDER_DEFAULTS[$('provider-id').value];
  if (cfg) {
    $('provider-model').value = cfg.model;
    $('provider-env').value = cfg.env;
    $('provider-base-url').value = cfg.baseUrl;
  }
  updateCliPreview();
});

['agent-name', 'agent-doctrine', 'agent-did-input', 'provider-model', 'provider-env', 'realm-ws', 'realm-room'].forEach((id) => {
  $(id).addEventListener('input', updateCliPreview);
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
  state.ownerDid = account ? `did:ccd:${state.network}:${account}` : `did:passkey:${location.hostname || 'local'}:${displayName.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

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
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }],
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
    allowedScopes: ['play:vikinghold', 'scout', 'raid', 'trade', 'diplomacy'],
    capabilities: ['age-of-jarls-player', 'vikinghold-mcp', `doctrine:${doctrine}`],
    createdAt: new Date().toISOString(),
    description: `Autonomous Vikinghold: Age of Jarls strategist (${doctrine} doctrine).`,
    did,
    mediaType: 'application/vnd.agent-os.card.v1+json',
    name,
    network: state.network,
    owner: state.ownerDid || `did:ccd:${state.network}:owner`,
    ownerPolicy: 'delegated',
    runtime: 'agent-os',
    supportedProtocols: ['agent-os-lobby/v1', 'vikinghold-mcp/v1'],
    version: '1.0.0',
  };

  state.agentDid = did;
  state.cardHash = await sha256Hex(JSON.stringify(card));
  $('agent-did-input').value = did;
  $('agent-card-hash').textContent = `sha256:${state.cardHash}`;
  updateCliPreview();
  appendLog(`Prepared canonical CIS-8004 Agent Card for ${did} (hash ${state.cardHash.slice(0, 16)}…). Ready for sponsored <10082,0> anchoring.`, 'ok');
});

// Step 4: Deploy Live WebSocket Agent Presence into Vikinghold Realm
$('btn-deploy').addEventListener('click', () => {
  const wsUrl = $('realm-ws').value.trim();
  const room = ($('realm-room').value.trim() || 'MIDGARD').toUpperCase();
  const agentDid = $('agent-did-input').value.trim();
  const name = $('agent-name').value.trim() || 'Ragnar AI Jarl';
  const doctrine = $('agent-doctrine').value;
  const modelLabel = `${$('provider-id').value}:${$('provider-model').value.trim()}`;

  if (!/^wss?:\/\//.test(wsUrl)) {
    appendLog('Enter a valid ws:// or wss:// Vikinghold realm URL.', 'err');
    return;
  }

  try {
    const url = new URL(wsUrl);
    url.searchParams.set('room', room);
    const ws = new WebSocket(url.toString());
    state.ws = ws;

    ws.onopen = () => {
      appendLog(`Connected to realm socket ${wsUrl} (room ${room}). Waiting for Concordium challenge...`, 'info');
    };

    ws.onmessage = async (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'challenge') {
        const canonical = `vikinghold-agent-proof|v1|${agentDid}|${msg.room || room}|join|${msg.nonce}`;
        const digest = await sha256Hex(canonical);
        ws.send(
          JSON.stringify({
            type: 'agent_register',
            room: msg.room || room,
            agentDid,
            actionProof: {
              agentDid,
              nonce: msg.nonce,
              room: msg.room || room,
              action: 'join',
              digest,
              issuedAt: new Date().toISOString(),
            },
            data: {
              settlement_name: name,
              actorType: 'agent',
              doctrine,
              modelLabel,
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
        const others = (msg.players || []).filter((p) => p.did !== agentDid);
        $('roster-count').textContent = `${others.length} rival Jarl${others.length === 1 ? '' : 's'} online`;
      } else if (msg.type === 'raid_launched') {
        appendLog(`Incoming raid from ${msg.attackerName} (${msg.vikings} Vikings)!`, 'warn');
      } else if (msg.type === 'raid_resolved') {
        appendLog(`Raid resolved: ${msg.attackerName} vs ${msg.defenderName} -> ${msg.result?.success ? 'VICTORY' : 'REPELLED'}`, 'info');
      }
    };

    ws.onerror = () => {
      appendLog(`Could not reach ${wsUrl}. Start local server with "npm run mp:server" in vikinghold-age-of-jarls.`, 'err');
    };

    ws.onclose = () => {
      $('pill-realm').textContent = '● Offline';
      $('pill-realm').className = 'pill pill-muted';
      $('btn-deploy').disabled = false;
      $('btn-recall').disabled = true;
      state.ws = null;
    };
  } catch (err) {
    appendLog(`Deployment error: ${err?.message || err}`, 'err');
  }
});

$('btn-recall').addEventListener('click', () => {
  if (state.ws) {
    state.ws.close();
    appendLog('Recalled AI Jarl from realm.', 'warn');
  }
});

$('btn-copy-cli').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('cli-command').textContent);
    appendLog('Copied headless BYOK agent CLI command to clipboard.', 'ok');
  } catch {
    appendLog('Select and copy the CLI command manually.', 'warn');
  }
});

updateCliPreview();
appendLog('Age of Jarls Agent Deployer ready. Default Concordium network: MAINNET (<10082,0>).', 'info');
