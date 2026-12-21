/**
 * Agent OS Panel — Main SPA Application
 * Tab router, shared state, WebSocket connection, utilities.
 */

// ── Shared State ──
export const state = {
  agents: [],
  presets: {},
  selected: new Set(),
  wsConnected: false,
  relayConnected: false,
  activeTab: 'agents',
  mode: 'local',
  // Hosted GitHub integration snapshot for the top-bar working-repo pill (refreshed periodically).
  githubStatus: null,
  wallet: {
    connected: false,
    address: null,
    balance: null
  },
  session: {
    token: null,
    identityRef: null,
    lobbyId: null
  },
  lobbies: []
};

// In-memory single-flight cache for hosted agent definitions (eliminates 650KB double/5s downloads!)
let _hostedAgentDefsCache = null;
let _hostedAgentDefsAt = 0;
let _hostedAgentDefsPromise = null;
const HOSTED_AGENT_DEFS_TTL_MS = 60_000;

async function loadHostedAgentDefinitionsCached(force = false) {
  if (!force && _hostedAgentDefsCache && Date.now() - _hostedAgentDefsAt < HOSTED_AGENT_DEFS_TTL_MS) {
    return _hostedAgentDefsCache;
  }
  if (_hostedAgentDefsPromise) return _hostedAgentDefsPromise;
  _hostedAgentDefsPromise = (async () => {
    let data = await fetchJson('/api/lobby/remote/agent-definitions?summary=1');
    if (!data || data.error || !Array.isArray(data.agents) || data.agents.length === 0) {
      try {
        const origin = window.AGENT_OS_LOBBY_ORIGIN || window.location.origin;
        const fallbackRes = await fetch(`${origin}/panel/agents-list.json`);
        if (fallbackRes.ok) {
          const full = await fallbackRes.json();
          if (full?.agents) {
            data = {
              agents: full.agents.map(({ system_prompt: _sp, ...rest }) => rest),
            };
          }
        }
      } catch (e) {
        console.warn('[Panel] Failed to fetch static agents-list.json fallback:', e);
      }
    }
    const result = data && Array.isArray(data.agents) ? data : { agents: [] };
    if (result.agents.length > 0) {
      _hostedAgentDefsCache = result;
      _hostedAgentDefsAt = Date.now();
      window.__agentDefinitions = result.agents;
    }
    return result;
  })().finally(() => {
    _hostedAgentDefsPromise = null;
  });
  return _hostedAgentDefsPromise;
}

// ── Utilities ──
const OPERATOR_SESSION_STORAGE_KEY = 'agent-os:operator-session:v1';
const OPERATOR_SESSION_RE = /^aosop_[0-9a-f]{64}$/;

/** The per-boot operator session secret stored by pairing (never rendered or logged). */
function readOperatorSession() {
  try {
    const v = window.localStorage.getItem(OPERATOR_SESSION_STORAGE_KEY);
    return v && OPERATOR_SESSION_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

export async function fetchJson(url, opts) {
  let finalUrl = url;
  let finalOpts = opts || {};

  let token = null;
  let lobbyId = null;
  const s = hostedSession();
  if (s && s.token) {
    token = s.token;
    lobbyId = s.lobbyId;
  } else if (s && s.guest) {
    // Guest: no token (reads only). lobbyId still flows so proxy routing resolves the public lobby.
    lobbyId = s.lobbyId;
  } else {
    token = localStorage.getItem('agent-os-lobby-token');
    lobbyId = state.session?.lobbyId;
  }

  // Guest write-guard: a read-only guest cannot mutate the lobby. The server already denies these
  // (no wallet token → authorizeLobbyManager fails), but we short-circuit with a friendly upgrade
  // prompt instead of surfacing a raw 401 across every tab. Reads (GET) pass straight through.
  if (s && s.guest && !s.token) {
    const method = (finalOpts.method || 'GET').toUpperCase();
    const isLobbyWrite = method !== 'GET' &&
      (url.startsWith('/api/lobby/remote/') || url.startsWith('/api/v1/agent-lobby/') ||
       url.startsWith('/api/agents/') || url.startsWith('/api/tasks') || url.startsWith('/api/messages') ||
       url.startsWith('/api/loops') || url.startsWith('/api/lobby/state'));
    if (isLobbyWrite) {
      promptGuestUpgrade();
      return { error: 'guest_read_only', guest: true };
    }
  }

  if (typeof window !== 'undefined' && window.AGENT_OS_HOSTED && s && s.lobbyId) {
    if (url.startsWith('/api/v1/agent-lobby/lobbies/local/')) {
      url = url.replace('/api/v1/agent-lobby/lobbies/local/', `/api/v1/agent-lobby/lobbies/${s.lobbyId}/`);
    }
    if (url.startsWith('/api/messages')) {
      url = `/api/lobby/remote/messages${url.slice('/api/messages'.length)}`;
    } else if (url.startsWith('/api/rooms')) {
      url = `/api/lobby/remote/rooms${url.slice('/api/rooms'.length)}`;
    } else if (url.startsWith('/api/skills')) {
      url = `/api/lobby/remote/skills${url.slice('/api/skills'.length)}`;
    } else if (url.startsWith('/api/tasks')) {
      url = `/api/lobby/remote/tasks${url.slice('/api/tasks'.length)}`;
    } else if (url.startsWith('/api/gantt/phases')) {
      url = `/api/lobby/remote/gantt/phases${url.slice('/api/gantt/phases'.length)}`;
    } else if (url.startsWith('/api/lobby/state')) {
      url = `/api/lobby/remote/settings`;
    }
  }

  if (url.startsWith('/api/lobby/remote/') || url.startsWith('/api/v1/agent-lobby/')) {
    if (token) {
      finalOpts.headers = {
        ...(finalOpts.headers || {}),
        'Authorization': `Bearer ${token}`
      };
    }
    if (lobbyId) {
      finalOpts.headers = {
        ...(finalOpts.headers || {}),
        'X-Lobby-Id': lobbyId
      };
    }
  }

  if (typeof window !== 'undefined' && window.AGENT_OS_HOSTED) {
    // 1. Intercept /api/mode
    if (url === '/api/mode') {
      const s = hostedSession();
      return { mode: 'swarm', lobbyUrl: window.location.origin, lobbyId: s?.lobbyId || null };
    }

    // 2. Intercept /api/overview-stats — merge live hosted lobby stats + roster so KPIs never stay blank
    if (url === '/api/overview-stats') {
      const s = hostedSession();
      let statsData = null;
      let rosterData = null;
      let tasksData = null;
      try {
        [statsData, rosterData, tasksData] = await Promise.all([
          fetch('/api/v1/agent-lobby/stats').then(r => r.ok ? r.json() : null).catch(() => null),
          s?.lobbyId ? fetchJson('/api/lobby/remote/agents').catch(() => null) : Promise.resolve(null),
          s?.lobbyId ? fetchJson('/api/lobby/remote/tasks').catch(() => null) : Promise.resolve(null),
        ]);
      } catch {}
      const rosterAgents = Array.isArray(rosterData?.agents) ? rosterData.agents : [];
      const activeRoster = rosterAgents.filter(a => a.status && a.status !== 'disconnected').length;
      const onlineCount = activeRoster || Number(statsData?.connected_agents ?? 0);
      const totalCount = (state.agents || []).length || rosterAgents.length || Number(statsData?.connected_agents ?? 0) || null;
      const tasksList = Array.isArray(tasksData?.tasks) ? tasksData.tasks : [];
      const activeTasks = tasksList.filter(t => t.status === 'in_progress' || t.status === 'open' || t.status === 'claimed').length;
      const completedTasks = tasksList.filter(t => t.status === 'completed' || t.status === 'done').length;
      const progressPct = tasksList.length > 0 ? Math.round((completedTasks * 100) / tasksList.length) : null;
      return {
        agents: { online: onlineCount, total: totalCount },
        tasks: { in_progress: tasksList.length > 0 ? activeTasks : 0 },
        sprint: { active: tasksList.length > 0, progress_percent: progressPct },
        throughput: { tasks_per_day: completedTasks || null },
        success_rate: { percent: tasksList.length > 0 ? progressPct : null }
      };
    }

    // Intercept local-only /api/wallet/* routes in hosted mode and bridge cleanly to hosted lobby endpoints (zero 404s!)
    if (url.startsWith('/api/wallet/')) {
      const s = hostedSession();
      const lid = s?.lobbyId;
      if (url === '/api/wallet/status') {
        const linked = lid ? await fetchJson(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lid)}/linked-wallets`).catch(() => null) : null;
        let hostedPk = null;
        try { hostedPk = JSON.parse(localStorage.getItem('agentos.hosted.passkey') || 'null'); } catch {}
        return {
          ok: true,
          wallet: {
            initialized: Boolean(state.wallet.connected || s?.identityRef),
            locked: !(state.wallet.connected || s?.identityRef),
            network: 'mainnet',
            activeAccountAddress: state.wallet.address || linked?.primaryConcordium?.address || undefined,
            accounts: state.wallet.address ? [{ address: state.wallet.address, did: s?.identityRef || `did:ccd:mainnet:${state.wallet.address}`, label: 'Connected Concordium Wallet' }] : [],
            identities: [],
            passkeyBound: Boolean(hostedPk?.credentialId),
            passkeyCredentialId: hostedPk?.credentialId || undefined,
          },
          linkedWallets: linked?.wallets ?? [],
          lockPresets: linked?.lockPresets ?? [],
          walletConnect: { configured: false, paired: false, reason: 'Use Tab 5 to link Ethereum/Base or Solana wallets directly in Hosted mode.' },
        };
      }
      if (url === '/api/wallet/passkey/bind') {
        let body = {};
        try { body = JSON.parse(finalOpts.body || '{}'); } catch {}
        const acct = state.wallet.address || s?.identityRef || 'concordium-hosted-account';
        const record = {
          credentialId: String(body.credentialId || `pk_${Date.now().toString(16)}`),
          publicKeyJwk: body.publicKeyJwk || null,
          boundAccountAddress: acct,
          hardwareWebAuthn: Boolean(body.hardwareWebAuthn),
          boundAt: new Date().toISOString(),
          revokedCredentialIds: [],
        };
        try { localStorage.setItem('agentos.hosted.passkey', JSON.stringify(record)); } catch {}
        return {
          ok: true,
          bound: record,
          wallet: {
            initialized: true,
            locked: false,
            network: 'mainnet',
            activeAccountAddress: state.wallet.address || undefined,
            accounts: state.wallet.address ? [{ address: state.wallet.address, did: s?.identityRef || `did:ccd:mainnet:${state.wallet.address}`, label: 'Connected Concordium Wallet' }] : [],
            identities: [],
            passkeyBound: true,
            passkeyCredentialId: record.credentialId,
          },
        };
      }
      if (url === '/api/wallet/passkey/export-recovery') {
        let hostedPk = null;
        try { hostedPk = JSON.parse(localStorage.getItem('agentos.hosted.passkey') || 'null'); } catch {}
        if (!hostedPk?.credentialId) {
          return { ok: false, error: 'Bind a Device Passkey first.' };
        }
        return {
          ok: true,
          recoveryEnvelope: {
            schema: 'agent-os-passkey-recovery/v1',
            mode: 'hosted-browser-webauthn',
            network: 'mainnet',
            accountAddress: hostedPk.boundAccountAddress,
            credentialId: hostedPk.credentialId,
            publicKeyJwk: hostedPk.publicKeyJwk,
            hardwareWebAuthn: Boolean(hostedPk.hardwareWebAuthn),
            exportedAt: new Date().toISOString(),
          },
        };
      }
      if (url === '/api/wallet/passkey/rotate') {
        let body = {};
        try { body = JSON.parse(finalOpts.body || '{}'); } catch {}
        let prev = null;
        try { prev = JSON.parse(localStorage.getItem('agentos.hosted.passkey') || 'null'); } catch {}
        const revoked = [...(prev?.revokedCredentialIds || []), ...(prev?.credentialId ? [prev.credentialId] : [])];
        const acct = state.wallet.address || s?.identityRef || 'concordium-hosted-account';
        const record = {
          credentialId: String(body.newCredentialId || `pk_${Date.now().toString(16)}`),
          publicKeyJwk: body.newPublicKeyJwk || null,
          boundAccountAddress: acct,
          hardwareWebAuthn: Boolean(body.hardwareWebAuthn),
          boundAt: new Date().toISOString(),
          revokedCredentialIds: revoked,
        };
        try { localStorage.setItem('agentos.hosted.passkey', JSON.stringify(record)); } catch {}
        return {
          ok: true,
          rotated: { credentialId: record.credentialId, revokedCredentialIds: revoked },
          wallet: {
            initialized: true,
            locked: false,
            network: 'mainnet',
            activeAccountAddress: state.wallet.address || undefined,
            accounts: state.wallet.address ? [{ address: state.wallet.address, did: s?.identityRef || `did:ccd:mainnet:${state.wallet.address}`, label: 'Connected Concordium Wallet' }] : [],
            identities: [],
            passkeyBound: true,
            passkeyCredentialId: record.credentialId,
          },
        };
      }
      if (url === '/api/wallet/cwp/providers') {
        return { ok: true, discovered: [], linked: [] };
      }
      if (url === '/api/wallet/sign/prepare') {
        return { ok: true, challenge: { confirmationToken: 'hosted-session-confirmed' } };
      }
      if (url === '/api/wallet/agents/mint-batch') {
        let body = {};
        try { body = JSON.parse(finalOpts.body || '{}'); } catch {}
        const agents = Array.isArray(body.agents) ? body.agents : [];
        const preset = String(body.mandatePreset || 'workspace-builder');
        const ownerSuffix = (state.wallet.address || 'hosted').slice(0, 8).toLowerCase();
        const minted = agents.map((a) => ({
          slug: a.slug,
          name: a.name || a.slug,
          agentDid: `did:ccd:mainnet:agent:${a.slug}-${ownerSuffix}`,
          mandate: { preset },
        }));
        return { ok: true, minted };
      }
      if (url === '/api/wallet/linked-wallets' && lid) {
        return fetchJson(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lid)}/linked-wallets`);
      }
      if (url === '/api/wallet/linked-wallets/add' && lid) {
        return fetchJson(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lid)}/linked-wallets`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: finalOpts.body,
        });
      }
      if (url === '/api/wallet/linked-wallets/remove' && lid) {
        let id = '';
        try { id = JSON.parse(finalOpts.body || '{}').id || ''; } catch {}
        return fetchJson(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lid)}/linked-wallets/${encodeURIComponent(id)}`, { method: 'DELETE' });
      }
      if (url.startsWith('/api/wallet/agents/sessions') && lid) {
        return fetchJson(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lid)}/agent-wallet-locks`);
      }
      if (url === '/api/wallet/agents/lock' && lid) {
        return fetchJson(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lid)}/agent-wallet-locks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: finalOpts.body,
        });
      }
      if ((url === '/api/wallet/agents/freeze' || url === '/api/wallet/agents/revoke' || url === '/api/wallet/agents/drain') && lid) {
        const action = url.split('/').pop();
        let sessionId = '';
        try { sessionId = JSON.parse(finalOpts.body || '{}').sessionId || ''; } catch {}
        return fetchJson(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lid)}/agent-wallet-locks/${encodeURIComponent(sessionId)}/${action}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: finalOpts.body || '{}',
        });
      }
      return { ok: false, error: 'Local-only wallet vault action — use Hosted Multi-Wallet & Agent Lock (Tab 5).' };
    }

    // Intercept /api/agents and /api/agents/status (cached single-flight, ?summary=1!)
    if (url === '/api/agents' || url === '/api/agents/status') {
      return loadHostedAgentDefinitionsCached(false);
    }

    // Intercept /api/presets (reuses cached agent definitions — zero duplicate download!)
    if (url === '/api/presets') {
      const data = await loadHostedAgentDefinitionsCached(false);
      const presets = {};
      if (data && data.agents) {
        data.agents.forEach(a => {
          presets[a.slug] = {
            name: a.name,
            description: a.scope
          };
        });
      }
      return presets;
    }

    // Intercept /api/agents/identity
    if (url === '/api/agents/identity') {
      const s = hostedSession();
      if (s && s.lobbyId) {
        try {
          const body = JSON.parse(finalOpts.body || '{}');
          const slug = body.slug;
          const identity = body.identity;
          if (slug && identity) {
            const res = await fetchJson(`/api/lobby/remote/agents/${slug}/identity`, {
              method: 'POST',
              body: JSON.stringify({ identity })
            });
            return res;
          }
        } catch (e) {
          console.error('[Panel] Failed to intercept agents/identity:', e);
        }
      }
      return { ok: false, error: 'Swarm session inactive' };
    }

    // Intercept /api/loops
    if (url === '/api/loops') {
      let presets = {};
      try {
        const origin = window.AGENT_OS_LOBBY_ORIGIN || window.location.origin;
        const res = await fetch(`${origin}/panel/presets.json`);
        if (res.ok) {
          presets = await res.json();
        }
      } catch (e) {
        console.warn('[Panel] Failed to fetch static presets.json fallback:', e);
      }
      const presetsArr = Object.entries(presets).map(([key, val]) => ({
        name: key,
        description: val.description,
        agents: val.agents,
        unattendedAllowlist: val.agents
      }));
      return { presets: presetsArr, runs: [] };
    }

    // 3. Map proxy endpoints to direct lobby REST endpoints
    if (url.startsWith('/api/lobby/remote/')) {
      const s = hostedSession();
      if (s && s.lobbyId) {
        const path = url.slice('/api/lobby/remote/'.length);
        const cleanPath = path.split('?')[0];
        const query = path.includes('?') ? '?' + path.split('?')[1] : '';

        let lobbyPath = '';
        if (/^(?:hosted-controls|hosted-runs(?:\/[^/]+)?|integrations\/cloud-workspaces\/[^/]+|agent-wallets\/[^/]+(?:\/receipts)?)$/.test(cleanPath)) {
          lobbyPath = '/api/v1/agent-lobby/lobbies/' + encodeURIComponent(s.lobbyId) + '/' + cleanPath + query;
        } else if (cleanPath === 'agents') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/roster${query}`;
        } else if (cleanPath === 'agents/start') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/hosted-agents${query}`;
        } else if (cleanPath === 'agents/stop') {
          try {
            const body = JSON.parse(finalOpts.body || '{}');
            const agentId = body.agent_id;
            if (agentId) {
              lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/hosted-agents/${agentId}`;
              finalOpts.method = 'DELETE';
              delete finalOpts.body;
            } else {
              lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/hosted-agents`;
            }
          } catch {
            lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/hosted-agents`;
          }
        } else if (cleanPath === 'rooms' || cleanPath.startsWith('rooms/')) {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${encodeURIComponent(s.lobbyId)}/${cleanPath}${query}`;
        } else if (cleanPath === 'messages') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/messages${query}`;
        } else if (cleanPath === 'tasks') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/tasks${query}`;
        } else if (cleanPath === 'kb') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/kb${query}`;
        } else if (cleanPath === 'kb/upload') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/kb/upload${query}`;
        } else if (cleanPath === 'kb/jobs') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/kb/jobs${query}`;
        } else if (cleanPath === 'kb/sync') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/kb/sync${query}`;
        } else if (cleanPath === 'provider-keys') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/provider-keys${query}`;
        } else if (cleanPath.startsWith('provider-keys/')) {
          const keyId = cleanPath.slice('provider-keys/'.length);
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/provider-keys/${keyId}`;
          finalOpts.method = 'DELETE';
        } else if (cleanPath === 'scheduled') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/scheduled${query}`;
        } else if (cleanPath === 'scheduled/setup') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/scheduled/setup${query}`;
        } else if (cleanPath === 'settings') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}`;
        } else if (cleanPath === 'members') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/members${query}`;
        } else if (cleanPath.startsWith('members/') && cleanPath.endsWith('/status')) {
          const parts = cleanPath.split('/');
          const memberId = parts[1];
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/members/${memberId}/status`;
        } else if (cleanPath.startsWith('agents/') && cleanPath.endsWith('/identity')) {
          const parts = cleanPath.split('/');
          const slug = parts[1];
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/agents/${slug}/identity`;
        } else if (cleanPath === 'integrations/github') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/integrations/github`;
        } else if (cleanPath === 'integrations/github/connect') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/integrations/github/connect`;
        } else if (/^integrations\/(discord|telegram|slack|supabase|dreambase)$/.test(cleanPath)) {
          // Owner-connected chat/data integrations (GET status · POST connect · DELETE revoke). These
          // are lobby-scoped; without this mapping the generic fallback dropped the /lobbies/:id/
          // segment and the server 404'd ("Connect failed — not found").
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/${cleanPath}`;
        } else if (cleanPath === 'messages/upload') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/messages/upload`;
        } else if (cleanPath === 'repo/scaffold-supabase') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/repo/scaffold-supabase`;
        } else if (cleanPath === 'repo/initialize') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/repo/initialize`;
        } else if (cleanPath === 'repo/ui-assist') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/repo/ui-assist`;
        } else if (cleanPath === 'repo/scaffold-vercel') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/repo/scaffold-vercel`;
        } else if (cleanPath === 'repo/scaffold-ci') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/repo/scaffold-ci`;
        } else if (cleanPath.startsWith('repo/checks')) {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/repo/checks${query}`;
        } else if (cleanPath === 'create') {
          lobbyPath = `/api/v1/agent-lobby/lobbies`;
        } else if (cleanPath === 'status') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}`;
          finalOpts.method = 'PATCH';
        } else if (cleanPath === 'boss-agent') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/boss-agent`;
        } else if (cleanPath === 'messages/clear') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/messages/clear`;
        } else if (cleanPath === 'messages') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/messages${query}`;
        } else if (cleanPath === 'tasks') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/tasks${query}`;
        } else if (cleanPath === 'requests') {
          // ALL requests (pending + decided) so the Requests tab shows processed ones as history,
          // not just the pending queue — matches how Tasks show completed items.
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/requests`;
        } else if (cleanPath.startsWith('requests/') && cleanPath.endsWith('/decide')) {
          const requestId = cleanPath.split('/')[1];
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/requests/${requestId}/decide`;
        } else if (cleanPath.startsWith('requests/') && cleanPath.endsWith('/receipt')) {
          const requestId = cleanPath.split('/')[1];
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/requests/${requestId}/receipt`;
        } else if (cleanPath.startsWith('providers/') && cleanPath.endsWith('/models')) {
          const provider = cleanPath.split('/')[1];
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/providers/${provider}/models`;
        } else if (cleanPath === 'agent-nicknames') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/agent-nicknames`;
        } else if (cleanPath === 'agent-definitions' || cleanPath === 'roster-drafts' || cleanPath === 'skills') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${encodeURIComponent(s.lobbyId)}/${cleanPath}${query}`;
        } else if (cleanPath === 'gantt/phases') {
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/gantt/phases`;
        } else if (cleanPath.startsWith('tasks/') && cleanPath.endsWith('/delete')) {
          const taskId = cleanPath.split('/')[1];
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/tasks/${taskId}/delete`;
        } else if (cleanPath.startsWith('tasks/')) {
          const taskId = cleanPath.split('/')[1];
          lobbyPath = `/api/v1/agent-lobby/lobbies/${s.lobbyId}/tasks/${taskId}`;
        } else {
          lobbyPath = `/api/v1/agent-lobby/${path}`;
        }

        finalUrl = lobbyPath;
        finalOpts.headers = {
          ...(finalOpts.headers || {}),
          'Authorization': `Bearer ${s.token}`,
          'X-Lobby-Id': s.lobbyId
        };
      } else {
        let token = localStorage.getItem('agent-os-lobby-token');
        if (!token) {
          try {
            token = JSON.parse(localStorage.getItem('agentos.hosted.session') || 'null')?.token;
          } catch {}
        }
        if (token) {
          finalOpts.headers = {
            ...(finalOpts.headers || {}),
            'Authorization': `Bearer ${token}`
          };
          const lobbyId = hostedSession()?.lobbyId;
          if (lobbyId) finalOpts.headers['X-Lobby-Id'] = lobbyId;
        }
      }
    }
  }

  // Owner-consent routes (approval decisions, FinOps policy, loop checkpoints…) need the paired
  // operator session. Send it ONLY on same-origin, relative Panel API calls of the local Panel.
  if (typeof window !== 'undefined' && !window.AGENT_OS_HOSTED && typeof finalUrl === 'string' && finalUrl.startsWith('/') && !finalUrl.startsWith('//')) {
    const operatorSession = readOperatorSession();
    if (operatorSession) {
      finalOpts = { ...finalOpts, headers: { ...(finalOpts.headers || {}), 'X-Agent-OS-Operator-Session': operatorSession } };
    }
  }

  try {
    const r = await fetch(finalUrl, finalOpts);
    const data = await r.json().catch(() => null);
    if (r.status === 403 && data && data.code === 'CONTROLLER_OPERATOR_TOKEN_REQUIRED') {
      return {
        ...data,
        error: 'This action needs the human operator. Open the pairing link printed in the Panel terminal in this browser, then retry.',
        status: 403,
      };
    }
    if (!r.ok && (!data || typeof data !== 'object' || !('error' in data))) {
      return { error: `HTTP ${r.status} ${r.statusText || 'Request failed'}`, status: r.status };
    }
    return data;
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Network error' };
  }
}

export async function postJson(url, body) {
  return fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function patchJson(url, body) {
  return fetchJson(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * The wallet session shared by lobby-web (same origin) when the panel runs hosted at /panel.
 * Returns { token, identityRef, lobbyId } for a signed-in wallet, OR a guest session
 * { lobbyId, guest: true } (no token) for read-only public exploration, OR null.
 * A guest session carries a lobbyId so all read proxying works; it has no token, so the server
 * denies every management write (authorizeLobbyManager) — guests are read-only by server enforcement.
 */
export function hostedSession() {
  if (typeof window === 'undefined') return null;
  try {
    const s = JSON.parse(localStorage.getItem('agentos.hosted.session') || 'null');
    if (s && s.lobbyId && (s.token || s.guest)) return s;
    return null;
  } catch { return null; }
}

/** True when the current hosted session is a read-only guest (no wallet, public lobbies only). */
export function isGuest() {
  const s = hostedSession();
  return !!(s && s.guest && !s.token);
}

/** Call a lobby API (`/api/v1/agent-lobby<path>`) with the hosted wallet session token. */
export async function lobbyApi(path, opts = {}) {
  const s = hostedSession();
  if (!s) return null;
  try {
    const r = await fetch(`/api/v1/agent-lobby${path}`, {
      ...opts,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${s.token}`, ...(opts.headers || {}) },
    });
    return await r.json();
  } catch { return null; }
}

export async function putJson(url, body) {
  return fetchJson(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function formatTime(ts) {
  if (!ts) return '';
  return (ts || '').replace('T', ' ').replace('Z', '').slice(11, 16);
}

export function formatDate(ts) {
  if (!ts) return '';
  return (ts || '').slice(0, 16).replace('T', ' ');
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * Escape text for BOTH HTML text and quoted attribute contexts (`& < > " '`). The old
 * textContent/innerHTML round-trip left quotes intact, so `href="${escapeHtml(x)}"` could be broken
 * out of with a `"`.
 */
export function escapeHtml(s) {
  if (s == null) return ''; // undefined/null → '' (never the literal "undefined")
  return String(s).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/** Only http(s) URLs may become links; anything else (javascript:, data:, vbscript:…) yields ''. */
export function safeHttpUrl(raw) {
  if (raw == null) return '';
  const text = String(raw).trim();
  try {
    const u = new URL(text, window.location.origin);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    // Only absolute http(s) inputs: a relative/scheme-less string is not a link we were given.
    if (!/^https?:\/\//i.test(text)) return '';
    return u.href;
  } catch {
    return '';
  }
}

/**
 * Resolve the relay WebSocket URL from the panel server's actual relay config, instead of a
 * hardcoded port. The relay port is configurable (--relay-port / AGENT_OS_RELAY_PORT); the old
 * hardcoded ws://localhost:4722 silently broke chat + sprint execution on any non-default port.
 * Uses location.hostname so it also works when the panel is reached by name/IP rather than literal
 * "localhost" (which, from a remote browser, would point at the viewer's own machine).
 */
export async function getRelayWsUrl() {
  if (typeof window !== 'undefined' && window.AGENT_OS_HOSTED) {
    const s = hostedSession();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const lobbyQuery = s && s.lobbyId ? `?lobby_id=${encodeURIComponent(s.lobbyId)}` : '';
    return `${proto}://${location.host}/api/v1/agent-lobby/ws/agent${lobbyQuery}`;
  }
  const data = await fetchJson('/api/relay');
  const port = Number(data?.port) || 4722;
  const host = location.hostname || 'localhost';
  return `ws://${host}:${port}`;
}

export function truncate(s, n = 120) {
  return s && s.length > n ? s.slice(0, n) + '...' : (s || '');
}

// ── Agent name resolution (shared) ──
// Maps an agent_id (or 'system'/'LobbyOwner'/'WebUser') to a human name for Messages/Tasks, so the
// UI never shows a raw uuid. Backed by the live lobby roster, refreshed on demand and cached.
let _agentNameMap = {};
let _agentNameMapAt = 0;
export async function refreshAgentNameMap(force = false) {
  if (!force && Date.now() - _agentNameMapAt < 8000) return _agentNameMap;
  const map = {};
  try {
    const data = await fetchJson('/api/lobby/remote/agents');
    for (const a of (data?.agents || [])) if (a.agent_id) map[a.agent_id] = a.display_name || a.agent_role || a.agent_id;
  } catch {}
  _agentNameMap = map;
  _agentNameMapAt = Date.now();
  return map;
}
export function agentName(id) {
  if (!id) return '?';
  if (id === 'system') return 'System';
  if (id === 'all' || id === '*' || id === 'broadcast') return 'everyone';
  if (id === 'LobbyOwner') return 'LobbyOwner';
  if (id === 'WebUser') return 'WebUser';
  const n = _agentNameMap[id];
  if (n) return n;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id) ? id.slice(0, 8) + '…' : id;
}

/** Inverse of {@link escapeHtml} (used only to recover a URL from already-escaped markdown). */
function unescapeHtml(s) {
  return String(s).replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
}

// ── Shared markdown renderer (chat-grade) ──
// A compact, safe markdown → HTML renderer used by Messages and the Tasks report so both match the
// UI Assist quality. Escapes first, then applies a limited, well-tested set of transforms.
export function renderMarkdownSafe(content) {
  if (!content) return '';
  let html = escapeHtml(String(content));
  const codeBlocks = [];
  html = html.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, _l, code) => {
    codeBlocks.push(`<pre style="background:var(--bg-base);padding:8px;border-radius:4px;font-size:11px;margin:6px 0;overflow-x:auto;white-space:pre;"><code>${code}</code></pre>`);
    return `%%CB${codeBlocks.length - 1}%%`;
  });
  html = html
    .replace(/^#### (.+)$/gm, '<div style="font-size:13px;font-weight:700;margin:8px 0 3px;">$1</div>')
    .replace(/^### (.+)$/gm, '<div style="font-size:14px;font-weight:700;margin:10px 0 4px;">$1</div>')
    .replace(/^## (.+)$/gm, '<div style="font-size:15px;font-weight:700;margin:12px 0 4px;">$1</div>')
    .replace(/^# (.+)$/gm, '<div style="font-size:16px;font-weight:700;margin:12px 0 4px;">$1</div>')
    .replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code style="background:var(--bg-base);padding:1px 4px;border-radius:3px;font-size:11px;">$1</code>')
    .replace(/^\s*[-*] (.+)$/gm, '<div style="margin-left:16px;">• $1</div>')
    .replace(/^\s*(\d+)\. (.+)$/gm, '<div style="margin-left:16px;">$1. $2</div>')
    // Links: the text is already escaped; the URL is unescaped, scheme-checked (http/https only) and
    // re-escaped for the attribute, so neither `"` nor `javascript:` can break out.
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, rawHref) => {
      const href = safeHttpUrl(unescapeHtml(rawHref));
      return href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent,#38bdf8);">${text}</a>` : m;
    })
    .replace(/^---$/gm, '<hr style="border:none;border-top:1px solid var(--border);margin:8px 0;">')
    .replace(/\n/g, '<br>');
  html = html.replace(/%%CB(\d+)%%/g, (_, i) => `</p>${codeBlocks[+i]}<p>`).replace(/<br>(<(?:pre|div|hr))/g, '$1');
  return html;
}

// ── WebSocket ──
let ws = null;
const wsListeners = new Map();

export function onWsMessage(type, fn) {
  if (!wsListeners.has(type)) wsListeners.set(type, []);
  wsListeners.get(type).push(fn);
}

function connectWs() {
  try {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let wsUrl = `${proto}://${location.host}/ws`;
    if (window.AGENT_OS_HOSTED) {
      const s = hostedSession();
      const lobbyQuery = s && s.lobbyId ? `?lobby_id=${encodeURIComponent(s.lobbyId)}` : '';
      wsUrl = `${proto}://${location.host}/api/v1/agent-lobby/ws/agent${lobbyQuery}`;
    }
    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      state.wsConnected = true;
      updateStatusBar();
    };
    ws.onclose = () => {
      state.wsConnected = false;
      updateStatusBar();
      setTimeout(connectWs, 3000);
    };
    ws.onerror = () => { ws?.close(); };
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        const listeners = wsListeners.get(msg.type) || [];
        for (const fn of listeners) fn(msg.data, msg);
      } catch { /* ignore */ }
    };
  } catch {
    setTimeout(connectWs, 3000);
  }
}

// ── Tab System ──
const tabModules = {};

export function registerTab(id, mod) {
  tabModules[id] = mod;
}

const ADVANCED_TABS_STORAGE = 'agent-os-show-advanced-tabs';

function setAdvancedTabsVisible(show) {
  const tablist = document.querySelector('.tab-bar');
  const toggle = document.getElementById('tab-more-toggle');
  if (!tablist) return;
  tablist.classList.toggle('show-advanced-tabs', show);
  if (toggle) {
    const count = tablist.querySelectorAll('button.tab-advanced').length;
    toggle.setAttribute('aria-expanded', show ? 'true' : 'false');
    toggle.textContent = show ? 'Less ▴' : `More (${count}) ▾`;
  }
  try { localStorage.setItem(ADVANCED_TABS_STORAGE, show ? 'true' : 'false'); } catch {}
}

export function switchTab(id) {
  state.activeTab = id;
  const targetBtn = document.querySelector(`.tab-bar button[data-tab="${id}"]`);
  if (targetBtn?.classList.contains('tab-advanced')) {
    setAdvancedTabsVisible(true);
  }
  document.querySelectorAll('.tab-bar button[data-tab]').forEach(btn => {
    const isActive = btn.dataset.tab === id;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    btn.setAttribute('tabindex', isActive ? '0' : '-1');
  });
  document.querySelectorAll('.tab-pane').forEach(pane => {
    pane.classList.toggle('active', pane.id === `tab-${id}`);
  });
  if (tabModules[id]?.onActivate) tabModules[id].onActivate();
}

// ── Status Bar ──
async function updateStatusBar() {
  const el = document.getElementById('status-bar');
  if (!el) return;
  const running = state.agents.filter(a => a.status === 'running').length;
  
  const isHosted = !!window.AGENT_OS_HOSTED;
  let mode = 'local';
  let lobbyUrl = '';
  
  if (isHosted) {
    mode = 'swarm';
    lobbyUrl = window.AGENT_OS_LOBBY_ORIGIN || window.location.origin;
  } else {
    try {
      const modeData = await fetchJson('/api/mode');
      mode = modeData?.mode || 'local';
      lobbyUrl = modeData?.lobbyUrl || '';
    } catch {}
  }
  
  const modeHtml = mode === 'swarm'
    ? `<span class="status-pill swarm" title="${escapeHtml(lobbyUrl)}">Swarm: ${escapeHtml(lobbyUrl.replace(/^https?:\/\//, '').slice(0, 30))}</span>`
    : `<span class="status-pill local">Local Mode</span>`;

  const wsHtml = `<span class="status-pill ${state.wsConnected ? 'connected' : ''}">
    <span class="status-dot ${state.wsConnected ? 'status-running' : 'status-stopped'}"></span>WS
  </span>`;

  const agentsHtml = `<span class="status-pill">${running} / ${state.agents.length} agents</span>`;

  // Working-repo pill (hosted): the repository this lobby's agents operate on — definitions,
  // Agent IDs, KB/memories, scheduled prompts, and agent commits all target it, so it must be
  // obvious from every tab (like a git branch indicator). Click routes to the Lobby tab.
  let repoHtml = '';
  if (mode === 'swarm') {
    const g = state.githubStatus;
    if (!g || g.configured === false && !g.connected) {
      repoHtml = `<span class="status-pill" id="status-repo-pill" style="cursor:pointer;color:var(--warning,#eab308);" title="No GitHub App configured — connect it in the Lobby tab so agents can work on a repository">⚠ Connect GitHub</span>`;
    } else if (!g.connected || !g.repo) {
      repoHtml = `<span class="status-pill" id="status-repo-pill" style="cursor:pointer;color:var(--warning,#eab308);" title="GitHub App ${g.connected ? 'connected — select the working repository' : 'not installed'} in the Lobby tab">⚠ Select repo</span>`;
    } else {
      const init = g.initialized ? '' : ' · not initialized';
      repoHtml = `<span class="status-pill ${g.initialized ? 'connected' : ''}" id="status-repo-pill" style="cursor:pointer;" title="Working repository for this lobby${g.initialized ? ' (Agent OS structure initialized)' : ' — initialize the Agent OS structure in the Lobby tab'}">📁 ${escapeHtml(g.repo)}@${escapeHtml(g.branch || 'main')}${init}</span>`;
    }
  }

  el.innerHTML = `
    <div class="status-pill-group">
      ${modeHtml}
      ${repoHtml}
      ${wsHtml}
      ${agentsHtml}
    </div>
  `;
}

// ── Modal System ──
let dialogOpener;
export function showModal(html, { wide = false, agentIdCard = false, keyboardDialog = false } = {}) {
  let overlay = document.getElementById('modal-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'modal-overlay';
    overlay.className = 'modal-overlay';
    document.body.appendChild(overlay);
  }
  const continuing = overlay.style.display === 'flex' && overlay.firstElementChild?.getAttribute('role') === 'dialog';
  dialogOpener = keyboardDialog ? (continuing ? dialogOpener : document.activeElement) : undefined;
  overlay.innerHTML = `<div class="modal${wide ? ' modal-wide' : ''}${agentIdCard ? ' agent-id-card-modal' : ''}">${html}</div>`;
  overlay.style.display = 'flex';
  overlay.onclick = (e) => { if (e.target === overlay) closeModal(); };
  overlay.onkeydown = null;
  if (!keyboardDialog) return;
  const dialog = overlay.firstElementChild;
  const heading = dialog.querySelector('h2');
  heading.id = 'panel-dialog-heading';
  heading.tabIndex = -1;
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', heading.id);
  heading.focus();
  overlay.onkeydown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal();
    } else if (event.key === 'Tab') {
      const controls = [...dialog.querySelectorAll('a[href], button, input, select, textarea, [tabindex]')]
        .filter(control => !control.matches(':disabled') && control.tabIndex >= 0 && control.getClientRects().length);
      const edge = event.shiftKey ? controls.at(-1) : controls[0];
      const boundary = event.shiftKey ? controls[0] : controls.at(-1);
      if (!edge || event.target === boundary || !controls.includes(event.target)) {
        event.preventDefault();
        (edge || heading).focus();
      }
    }
  };
}

// ── Declarative UI actions (strict CSP) ──
// Every Panel page is served with `script-src 'self'` and no inline handlers, so markup built from
// template strings declares its behaviour with `data-ui-action` instead of `onclick="…"`. One
// delegated listener performs these fixed, data-free actions; nothing here evaluates attribute text.
function handleDeclarativeUiAction(event) {
  const el = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-ui-action]') : null;
  if (!el) return;
  switch (el.dataset.uiAction) {
    case 'close-modal':
      closeModal();
      break;
    case 'hide-modal-overlay': {
      const overlay = document.getElementById('modal-overlay');
      if (overlay) overlay.style.display = 'none';
      break;
    }
    case 'goto-tab': {
      const tab = String(el.dataset.uiTab || '');
      if (/^[a-z0-9-]{1,40}$/.test(tab)) document.querySelector(`button[data-tab="${tab}"]`)?.click();
      break;
    }
    case 'click-target': {
      const id = String(el.dataset.uiTarget || '');
      if (/^[A-Za-z0-9_-]{1,80}$/.test(id)) document.getElementById(id)?.click();
      break;
    }
    case 'create-concordium-id':
      showCreateConcordiumIdInstructions();
      break;
    case 'exit-guest-sign-in':
      closeModal();
      exitGuestToSignIn();
      break;
    case 'stop-propagation':
      // Handled by the owning container's own listener (it ignores clicks inside such elements).
      break;
    default:
      break;
  }
}
if (typeof document !== 'undefined') {
  document.addEventListener('click', handleDeclarativeUiAction);
}

export function closeModal() {
  const overlay = document.getElementById('modal-overlay');
  if (overlay) {
    overlay.style.display = 'none';
    if (overlay.firstElementChild?.getAttribute('role') === 'dialog') {
      overlay.replaceChildren();
      overlay.onkeydown = null;
    }
  }
  if (dialogOpener?.isConnected) dialogOpener.focus();
  dialogOpener = undefined;
}
if (typeof window !== 'undefined') {
  window.closeModal = closeModal;
}

export function showAlert(title, message) {
  showModal(`
    <h2>${escapeHtml(title)}</h2>
    <p style="font-size:13px; color:var(--color-text-soft); line-height:1.5; margin:12px 0 20px;">${escapeHtml(message).replace(/\n/g, '<br>')}</p>
    <div class="form-actions" style="margin:0;">
      <button class="btn btn-primary" data-ui-action="close-modal">OK</button>
    </div>
  `);
}

export function showHtmlAlert(title, html) {
  showModal(`
    <h2>${escapeHtml(title)}</h2>
    <div style="font-size:13px; color:var(--color-text-soft); line-height:1.5; margin:12px 0 20px;">${html}</div>
    <div class="form-actions" style="margin:0;">
      <button class="btn btn-primary" data-ui-action="close-modal">OK</button>
    </div>
  `);
}

export function showAgentIdCard(agent) {
  const did = agent.identity_ref || agent.identity;
  const links = agent.identity_registry_links;
  if (!did || !links) return;
  const row = (label, value) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
  const name = escapeHtml(agent.display_name || agent.name);
  showModal(`
    <section role="dialog" aria-modal="true" aria-labelledby="agent-id-card-title">
      <h2 id="agent-id-card-title"><span aria-hidden="true">✓</span> Agent ID Card</h2>
      <dl class="agent-id-card-details">
        ${row('Name', `<strong>${name}</strong>${agent.is_boss ? ' <span class="badge badge-warning">★ Boss</span>' : ''}`)}
        ${row('Role', escapeHtml(agent.agent_role || agent.slug || 'Generalist'))}
        ${row('Status', escapeHtml(agent.roster_status || agent.status || 'idle'))}
        ${row('Identity', `<strong class="agent-id-card-verified">Verified · ${escapeHtml(agent.identity_status || 'registry_verified')}</strong>`)}
        ${row('Agent ID', `<a href="${escapeHtml(links.registration)}" target="_blank" rel="noopener">${escapeHtml(did)} ↗</a>`)}
        ${row('Explorer', `<a href="${escapeHtml(links.explorer)}" target="_blank" rel="noopener">View on CCDExplorer ↗</a>`)}
        ${row('Runtime', escapeHtml(agent.runtime || '—'))}
        ${row('Model', escapeHtml(agent.model || '—'))}
      </dl>
      <p class="agent-id-card-note">A Concordium Agent ID cryptographically links this agent to an accountable human or organization.</p>
      <div class="agent-id-card-actions"><button type="button" class="btn btn-primary btn-sm" data-ui-action="close-modal">Close</button></div>
    </section>
  `, { agentIdCard: true });
  document.querySelector('.agent-id-card-actions button')?.focus();
}
if (typeof window !== 'undefined') {
  window.showHtmlAlert = showHtmlAlert;
}

export function showConfirm(title, message, onConfirm) {
  showModal(`
    <h2>${escapeHtml(title)}</h2>
    <p style="font-size:13px; color:var(--color-text-soft); line-height:1.5; margin:12px 0 20px;">${escapeHtml(message).replace(/\n/g, '<br>')}</p>
    <div class="form-actions" style="margin:0; display:flex; gap:8px; justify-content:flex-end;">
      <button class="btn btn-secondary" data-ui-action="close-modal">Cancel</button>
      <button class="btn btn-primary" id="modal-confirm-btn">Confirm</button>
    </div>
  `);
  document.getElementById('modal-confirm-btn')?.addEventListener('click', () => {
    closeModal();
    onConfirm();
  });
}

// ── Init ──
export async function init() {
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (e) => {
      if (e.key === 'agentos.hosted.session' || e.key === 'agent-os-lobby-user') {
        window.location.reload();
      }
    });
  }

  const session = hostedSession();
  if (session) {
    state.session = session;
    if (session.identityRef && session.identityRef !== 'test-admin') {
      const parts = session.identityRef.split(':');
      const address = parts[parts.length - 1];
      state.wallet.connected = true;
      state.wallet.address = address;
      localStorage.setItem('agentos.wallet.connected', 'true');
    }
  }

  const modeData = await fetchJson('/api/mode');
  const isSwarmMode = modeData?.mode === 'swarm';
  state.mode = modeData?.mode || 'local';

  if (typeof window !== 'undefined' && (window.AGENT_OS_HOSTED || isSwarmMode)) {
    if (window.AGENT_OS_HOSTED && !session) {
      renderAuthOverlay();
      return;
    }
    updateHeaderUI();
    void enableTestAdminButton();
    loadLobbies();

    if (state.wallet.connected && state.wallet.address) {
      setTimeout(() => {
        if (window.concordium) {
          fetchWalletBalance(window.concordium, state.wallet.address).then(bal => {
            if (bal !== null) {
              state.wallet.balance = bal;
              updateHeaderUI();
            }
          }).catch(console.error);
        }
      }, 500);
    } else if (session?.identityRef !== 'test-admin' && localStorage.getItem('agentos.wallet.connected') === 'true') {
      setTimeout(() => {
        if (window.concordium) {
          connectWallet({ silent: true }).catch(() => {});
        }
      }, 500);
    }
  }

  connectWs();

  // ── Hosted mode ── When the panel is served by the lobby (/panel), it runs against the hosted
  // backend. The FULL menu is present; each view is wired to its hosted data source view-by-view
  // (Files → the connected GitHub repo, Memory → the wallet-scoped Knowledge Base, Agents/Lobby/
  // Tasks → the lobby). Views not yet wired show their normal empty state. A banner marks the context.
  if (typeof window !== 'undefined' && window.AGENT_OS_HOSTED) {
    document.body.classList.add('hosted-mode');
    const banner = document.createElement('div');
    if (isGuest()) {
      document.body.classList.add('guest-mode');
      banner.innerHTML = '👀 <strong>Guest mode (read-only)</strong> — exploring a public lobby. Connect your Concordium Wallet to own a lobby, spawn agents, connect a repo and issue Agent IDs. <a href="#" id="guest-banner-connect" style="color:#38bdf8;text-decoration:underline;">Connect Wallet</a>';
      banner.style.cssText = 'padding:6px 12px;font-size:11px;text-align:center;background:rgba(255,179,0,0.12);border-bottom:1px solid rgba(255,179,0,0.3);color:#ffcf66;';
    } else {
      banner.textContent = 'Hosted Agent OS Panel — agents run server-side against your connected GitHub repo; identity, provider keys and the Knowledge Base are wallet-scoped.';
      banner.style.cssText = 'padding:6px 12px;font-size:11px;text-align:center;background:rgba(49,140,255,0.10);border-bottom:1px solid var(--border);color:var(--color-cyan);';
    }
    document.body.prepend(banner);
    const guestConnect = document.getElementById('guest-banner-connect');
    if (guestConnect) guestConnect.onclick = (e) => { e.preventDefault(); exitGuestToSignIn(); };
  }

  // Wire up tab buttons + progressive-disclosure More toggle
  const tablist = document.querySelector('.tab-bar');
  const buttons = tablist ? tablist.querySelectorAll('button[data-tab]') : [];
  const moreToggle = document.getElementById('tab-more-toggle');
  if (tablist && moreToggle) {
    let initialShow = false;
    try { initialShow = localStorage.getItem(ADVANCED_TABS_STORAGE) === 'true'; } catch {}
    setAdvancedTabsVisible(initialShow);
    moreToggle.addEventListener('click', () => {
      setAdvancedTabsVisible(!tablist.classList.contains('show-advanced-tabs'));
    });
  }
  if (tablist && buttons.length > 0) {
    tablist.setAttribute('role', 'tablist');
    buttons.forEach((btn, idx) => {
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
      btn.setAttribute('tabindex', idx === 0 ? '0' : '-1');
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    tablist.addEventListener('keydown', (e) => {
      const activeTab = document.activeElement;
      if (!activeTab || activeTab.parentElement !== tablist || !activeTab.dataset?.tab) return;

      const tabs = Array.from(buttons).filter(btn => btn.offsetParent !== null);
      if (tabs.length === 0) return;
      const index = tabs.indexOf(activeTab);
      if (index === -1) return;
      let nextIndex = index;

      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        nextIndex = (index + 1) % tabs.length;
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        nextIndex = (index - 1 + tabs.length) % tabs.length;
      } else if (e.key === 'Home') {
        nextIndex = 0;
      } else if (e.key === 'End') {
        nextIndex = tabs.length - 1;
      } else {
        return;
      }

      e.preventDefault();
      tabs[nextIndex].focus();
      tabs[nextIndex].click();
    });
  } else {
    document.querySelectorAll('.tab-bar button[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
  }

  // Render immediate status bar so top-right NEVER hangs on "Loading..."
  updateStatusBar();

  // Load shared data in parallel (hosted mode uses single-flight ?summary=1 cache!)
  const [agentData, presetData] = await Promise.all([
    fetchJson('/api/agents'),
    fetchJson('/api/presets'),
  ]);
  if (agentData) {
    state.agents = agentData.agents || [];
    if (agentData.defaultLobbyUrl) {
      const lobbyInput = document.getElementById('lobbyUrl');
      if (lobbyInput && !lobbyInput.value) lobbyInput.value = agentData.defaultLobbyUrl;
    }
  }
  if (presetData && !presetData.error) state.presets = presetData;

  // Hosted: merge live lobby roster status right away so active agents show immediately on first paint!
  if (window.AGENT_OS_HOSTED) {
    try {
      const remoteData = await fetchJson('/api/lobby/remote/agents');
      const remoteRoster = Array.isArray(remoteData?.agents) ? remoteData.agents : [];
      if (remoteRoster.length > 0 && state.agents.length > 0) {
        state.agents = state.agents.map(a => {
          const activeRemote = remoteRoster.find(ra => ra.agent_role === a.slug && ra.status !== 'disconnected');
          return activeRemote
            ? { ...a, status: 'running', identity: activeRemote.identity_ref || a.identity, identity_status: activeRemote.identity_status }
            : a;
        });
      }
    } catch {}
    const refreshGithubStatus = async () => {
      try {
        const g = await fetchJson('/api/lobby/remote/integrations/github');
        state.githubStatus = (g && !g.error) ? g : null;
      } catch { state.githubStatus = null; }
      updateStatusBar();
    };
    refreshGithubStatus();
    setInterval(refreshGithubStatus, 60000);
    document.getElementById('status-bar')?.addEventListener('click', (e) => {
      if (e.target.closest('#status-repo-pill')) switchTab('lobby');
    });
  }

  updateStatusBar();

  // Init all registered tabs in parallel so one slow tab never blocks the Agents roster
  await Promise.allSettled(
    Object.values(tabModules).map(mod => (mod.init ? Promise.resolve(mod.init()) : Promise.resolve())),
  );

  // Activate default tab
  switchTab('agents');
  void restorePanelIdentity();

  // Periodic refresh: in hosted mode, ONLY poll lightweight live roster (never re-download 124 definitions!)
  setInterval(async () => {
    if (window.AGENT_OS_HOSTED) {
      try {
        const remoteData = await fetchJson('/api/lobby/remote/agents');
        const remoteRoster = Array.isArray(remoteData?.agents) ? remoteData.agents : [];
        if (state.agents.length > 0) {
          state.agents = state.agents.map(a => {
            const activeRemote = remoteRoster.find(ra => ra.agent_role === a.slug && ra.status !== 'disconnected');
            return { ...a, status: activeRemote ? 'running' : 'stopped' };
          });
          updateStatusBar();
        }
      } catch {}
      return;
    }
    const data = await fetchJson('/api/agents/status');
    if (data) {
      state.agents = data.agents || state.agents;
      updateStatusBar();
    }
  }, 5000);
}

function fetchWalletBalance(provider, addrStr) {
  return new Promise(async (resolve) => {
    try {
      let accountInfo = null;
      if (typeof provider?.getGrpcClient === 'function') {
        accountInfo = await (await provider.getGrpcClient()).getAccountInfo(addrStr);
      } else if (typeof provider?.getJsonRpcClient === 'function') {
        accountInfo = await (await provider.getJsonRpcClient()).getAccountInfo(addrStr);
      }
      const amount = accountInfo?.accountAmount || accountInfo?.amount;
      const micro = amount?.microCCD !== undefined ? amount.microCCD : (amount?.micro === undefined ? amount : amount.micro);
      if (micro !== undefined && micro !== null) { resolve(Number(micro) / 1_000_000); return; }
    } catch (rpcErr) {
      console.debug('[Wallet] RPC balance check skipped:', rpcErr);
    }
    resolve(null);
  });
}

const PANEL_IDENTITY_STORAGE = 'agentos.local-panel.did';

export function savedPanelIdentity() {
  return localStorage.getItem(PANEL_IDENTITY_STORAGE) || '';
}

export async function linkPanelIdentity(did) {
  const result = await postJson('/api/lobby/remote/panel-identity', { did });
  if (result?.ok) {
    if (did) localStorage.setItem(PANEL_IDENTITY_STORAGE, did);
    else localStorage.removeItem(PANEL_IDENTITY_STORAGE);
  }
  return result;
}

async function restorePanelIdentity() {
  if (window.AGENT_OS_HOSTED || !hostedSession()?.token) return;
  const did = savedPanelIdentity();
  if (did) await postJson('/api/lobby/remote/panel-identity', { did });
}

export async function disconnectWallet() {
  if (!window.AGENT_OS_HOSTED && savedPanelIdentity()) {
    await postJson('/api/lobby/remote/panel-identity', { did: null });
  }
  localStorage.removeItem('agent-os-lobby-token');
  state.wallet.connected = false;
  state.wallet.address = null;
  state.wallet.balance = null;
  localStorage.removeItem('agentos.wallet.connected');
  localStorage.removeItem('agentos.hosted.session');
  state.session = { token: null, identityRef: null, lobbyId: null };
  updateHeaderUI();
  if (window.AGENT_OS_HOSTED) {
    window.location.reload();
  }
}

export async function connectWallet({ silent = false } = {}) {
  const provider = window.concordium;
  if (!provider) {
    if (!silent) {
      showHtmlAlert('Concordium Wallet Required', `
        <div style="text-align:left;font-size:12px;line-height:1.5;">
          <p><strong>To manage this lobby, you need the Concordium Browser Wallet.</strong></p>
          <p>1. Download the wallet extension from the <a href="https://chrome.google.com/webstore/detail/concordium-wallet/odfbpeocbbpdnneocdnlphceeapeglne" target="_blank" style="color:var(--color-purple);text-decoration:underline;">Chrome Web Store</a>.</p>
          <p>2. Create a Concordium ID. This ID links your real-world identity/accountability to your wallet address securely and privately.</p>
          <p>3. Your wallet address is then used to authenticate against the lobby and co-sign Agent IDs. This establishes a cryptographic trust chain: <strong>Human Owner (via Concordium ID) ➔ Wallet Address ➔ Agent ID (DID)</strong>.</p>
          <p>This accountability link is required to secure private lobbies, trace agent actions back to their owner, and prevent malicious agent spoofing.</p>
        </div>
      `);
    }
    return;
  }

  try {
    const accountAddress = await provider.connect();
    if (!accountAddress) {
      throw new Error('Connection rejected by user.');
    }

    const addrStr = (typeof accountAddress === 'string')
      ? accountAddress
      : (accountAddress?.address || accountAddress?.toString?.() || String(accountAddress));

    const balanceCcd = await fetchWalletBalance(provider, addrStr);

    state.wallet.connected = true;
    state.wallet.address = addrStr;
    state.wallet.balance = balanceCcd;
    localStorage.setItem('agentos.wallet.connected', 'true');
    
    updateHeaderUI();
  } catch (err) {
    console.error('Wallet connection failed:', err);
    if (!silent) {
      localStorage.removeItem('agentos.wallet.connected');
      showAlert('Connection Failed', `Wallet Connection Failed: ${err.message || err}`);
    }
  }
}
if (typeof window !== 'undefined') window.connectWallet = connectWallet;

export async function signInToLobby(options = {}) {
  const shouldReload = options.reload !== false;
  const lobbySelect = document.getElementById('header-lobby-select');
  let lobbyId = lobbySelect ? lobbySelect.value : null;
  if (!lobbyId) {
    // Attempt auto-creation of a default lobby session
    const created = await fetchJson('/api/v1/agent-lobby/lobbies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Default Swarm Lobby' })
    });
    if (created && created.lobby_id) {
      lobbyId = created.lobby_id;
      state.session.lobbyId = lobbyId;
      await loadLobbies();
    } else {
      showAlert('Error', 'Please create or select a lobby first.');
      return;
    }
  } else {
    state.session.lobbyId = lobbyId;
  }

  const activeLobbyId = state.session.lobbyId;
  const provider = window.concordium;
  if (!provider) {
    showAlert('Wallet Not Found', 'Concordium Browser Wallet extension not found.\nPlease install it from https://www.concordium.com/wallet and reload this page.');
    return;
  }

  // Always ensure the origin is actively whitelisted in the Concordium Browser Wallet
  // before calling signMessage() — state.wallet.connected can be restored from localStorage
  // after a browser restart or wallet lock, in which case signMessage() throws "Site is not whitelisted".
  try {
    const activeAcct = typeof provider.getMostRecentlySelectedAccount === 'function'
      ? await provider.getMostRecentlySelectedAccount().catch(() => null)
      : null;
    if (!activeAcct || !state.wallet.connected || !state.wallet.address) {
      await connectWallet();
    } else {
      const addrStr = (typeof activeAcct === 'string')
        ? activeAcct
        : (activeAcct?.address || activeAcct?.toString?.() || String(activeAcct));
      if (addrStr && addrStr !== '[object Object]') {
        state.wallet.connected = true;
        state.wallet.address = addrStr;
      }
    }
  } catch (err) {
    showAlert('Error', 'Wallet connection failed.');
    return;
  }

  if (!state.wallet.connected || !state.wallet.address) {
    showAlert('Error', 'Please connect your wallet first.');
    return;
  }

  try {
    const lobbyUrl = window.AGENT_OS_LOBBY_ORIGIN || window.location.origin;
    const network = /testnet/i.test(lobbyUrl) ? 'testnet' : 'mainnet';

    const challengeRes = await fetchJson('/api/v1/agent-lobby/auth/challenge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: state.wallet.address, lobby_id: activeLobbyId, network })
    });

    if (!challengeRes || !challengeRes.challenge_id) {
      throw new Error('Failed to obtain authentication challenge from server.');
    }

    let signature;
    try {
      signature = await provider.signMessage(state.wallet.address, challengeRes.challenge);
    } catch (signErr) {
      const msg = String(signErr?.message || signErr || '');
      if (/whitelist|not connected|connect/i.test(msg)) {
        await connectWallet();
        if (!state.wallet.address) throw signErr;
        signature = await provider.signMessage(state.wallet.address, challengeRes.challenge);
      } else {
        throw signErr;
      }
    }
    
    const verifyRes = await fetchJson('/api/v1/agent-lobby/auth/verify-wallet', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge_id: challengeRes.challenge_id,
        account: state.wallet.address,
        signature,
        session_id: challengeRes.session_id
      })
    });

    if (!verifyRes || !verifyRes.token) {
      throw new Error('Verification rejected. Signature could not be verified.');
    }

    state.session.token = verifyRes.token;
    state.session.identityRef = verifyRes.identity_ref;
    
    const didParts = verifyRes.identity_ref.split(':');
    const address = didParts[didParts.length - 1];
    state.wallet.connected = true;
    state.wallet.address = address;
    localStorage.setItem('agentos.wallet.connected', 'true');
    localStorage.setItem('agent-os-lobby-token', verifyRes.token);
    
    localStorage.setItem('agentos.hosted.session', JSON.stringify({
      token: verifyRes.token,
      identityRef: verifyRes.identity_ref,
      lobbyId: activeLobbyId
    }));

    updateHeaderUI();
    if (!shouldReload) await restorePanelIdentity();

    if (shouldReload) {
      window.location.reload();
    }
  } catch (err) {
    console.error('Sign-in failed:', err);
    showAlert('Authentication Failed', err.message || err);
  }
}

export async function loadLobbies() {
  const select = document.getElementById('header-lobby-select');
  if (!select) return;

  try {
    const data = state.session?.identityRef === 'test-admin' && state.session.lobbies
      ? { lobbies: state.session.lobbies }
      : await fetchJson('/api/v1/agent-lobby/lobbies');
    if (data && data.lobbies) {
      // Guests may only see/select PUBLIC lobbies — private lobbies require a Verified Agent ID.
      const guest = isGuest();
      state.lobbies = guest ? data.lobbies.filter(l => (l.visibility || 'public') === 'public') : data.lobbies;

      select.innerHTML = '';
      if (state.lobbies.length === 0) {
        select.innerHTML = `<option value="">${guest ? 'No public lobbies' : 'No Active Lobbies'}</option>`;
      } else {
        state.lobbies.forEach(l => {
          const opt = document.createElement('option');
          opt.value = l.lobby_id;
          const isPrivate = (l.visibility || 'public') === 'private';
          opt.textContent = isPrivate ? `🔒 ${l.name}` : l.name;
          if (state.session.lobbyId === l.lobby_id) {
            opt.selected = true;
          }
          select.appendChild(opt);
        });
      }
    }
  } catch (err) {
    console.error('Failed to load lobbies:', err);
  }
}

export function updateHeaderUI() {
  if (typeof window === 'undefined') return;
  const isSwarm = window.AGENT_OS_HOSTED || state.mode === 'swarm';
  if (!isSwarm) return;

  const controls = document.getElementById('header-swarm-controls');
  if (controls) controls.style.display = 'flex';

  const walletStatus = document.getElementById('header-wallet-status');
  const walletBtn = document.getElementById('btn-header-connect-wallet');

  if (walletStatus && walletBtn) {
    if (state.session?.identityRef === 'test-admin') {
      walletStatus.textContent = 'Test admin';
      walletStatus.style.color = 'var(--color-green)';
      walletBtn.textContent = 'Sign out';
      walletBtn.onclick = disconnectWallet;
    } else if (state.wallet.connected) {
      const shortAddr = state.wallet.address.slice(0, 6) + '...' + state.wallet.address.slice(-4);
      const balanceText = Number.isFinite(state.wallet.balance)
        ? ` (${state.wallet.balance.toLocaleString(undefined, { maximumFractionDigits: 4 })} CCD)`
        : '';
      walletStatus.textContent = shortAddr + balanceText;
      walletStatus.style.color = 'var(--color-green)';
      walletBtn.textContent = 'Disconnect';
      walletBtn.onclick = disconnectWallet;
    } else {
      walletStatus.textContent = 'Not Connected';
      walletStatus.style.color = 'var(--color-text-soft)';
      walletBtn.textContent = 'Connect';
      walletBtn.onclick = connectWallet;
    }
  }

  const select = document.getElementById('header-lobby-select');
  if (select) {
    select.onchange = async () => {
      const newLobbyId = select.value;
      if (newLobbyId && state.session.lobbyId !== newLobbyId) {
        if (state.session.identityRef === 'test-admin' && state.session.lobbies) {
          select.value = state.session.lobbyId;
          showTestAdminSignIn(newLobbyId);
          return;
        }
        state.session.lobbyId = newLobbyId;
        const stored = localStorage.getItem('agentos.hosted.session');
        if (stored) {
          try {
            const s = JSON.parse(stored);
            if (s && s.lobbyId === newLobbyId) {
              state.session = s;
              localStorage.setItem('agentos.hosted.session', JSON.stringify(s));
              window.location.reload();
              return;
            }
          } catch {}
        }
        state.session = { token: null, identityRef: null, lobbyId: newLobbyId };
        localStorage.removeItem('agentos.hosted.session');
        window.location.reload();
      }
    };
  }

  const lobbyUrlInput = document.getElementById('lobbyUrl');
  if (lobbyUrlInput) {
    const toolbar = lobbyUrlInput.closest('.toolbar');
    if (toolbar) {
      toolbar.style.display = 'none';
    }
  }
}

function renderAuthOverlay() {
  document.body.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:center; height:100vh; background:radial-gradient(circle at 50% 30%, #0d162a 0%, #050b18 70%); font-family:'Outfit', 'Inter', sans-serif; color:#f5f8ff; padding:20px; box-sizing:border-box;">
      <div style="background:rgba(11, 19, 38, 0.7); border:1px solid rgba(49, 140, 255, 0.2); backdrop-filter:blur(12px); border-radius:16px; padding:40px; width:480px; max-width:100%; box-shadow:0 12px 40px rgba(0,0,0,0.5), 0 0 80px rgba(0,229,212,0.03); text-align:center; box-sizing:border-box;">
        <!-- Logo/Icon -->
        <div style="margin-bottom:24px;">
          <svg viewBox="0 0 24 24" width="64" height="64" style="margin:0 auto; display:block;">
            <defs>
              <linearGradient id="overlay-grad" x1="0%" y1="100%" x2="100%" y2="0%">
                <stop offset="0%" stop-color="#00E5D4" />
                <stop offset="100%" stop-color="#318CFF" />
              </linearGradient>
            </defs>
            <path d="M 12,2 L 22,7 L 22,17 L 12,22 L 2,17 L 2,7 Z" fill="none" stroke="url(#overlay-grad)" stroke-width="1.5" />
            <path d="M 12,6 L 19,9.5 L 19,14.5 L 12,18 L 5,14.5 L 5,9.5 Z" fill="rgba(0, 229, 212, 0.08)" stroke="url(#overlay-grad)" stroke-width="1" />
            <circle cx="12" cy="12" r="3" fill="#00E5D4" />
          </svg>
        </div>
        
        <h2 style="font-size:22px; font-weight:600; margin:0 0 12px 0; background:linear-gradient(90deg, #00E5D4, #318CFF); -webkit-background-clip:text; -webkit-text-fill-color:transparent; font-family:'Outfit', sans-serif;">Welcome to Agent OS</h2>
        <p style="font-size:13px; color:#8da0bf; line-height:1.6; margin:0 0 24px 0;">Connect your Concordium Wallet to own a lobby, connect agents &amp; repos, and issue Agent IDs — or continue as a guest to explore public lobbies read-only.</p>

        <!-- Lobby selector container in Auth overlay -->
        <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 16px; background: rgba(16, 27, 49, 0.4); border: 1px solid var(--color-border); padding: 8px 12px; border-radius: 8px; justify-content: space-between;">
          <span style="font-size: 12px; color: var(--color-text-soft); font-weight: 500;">Select Lobby:</span>
          <select id="header-lobby-select" style="background:#0B1326; border:1px solid var(--color-border); color:var(--color-text); padding:4px 10px; border-radius:6px; font-size:12px; min-width: 180px;"></select>
        </div>

        <div id="auth-status-container" style="margin-bottom:20px; text-align:left;">
          <!-- Dynamic statuses will go here -->
        </div>

        <div style="display:flex; flex-direction:column; gap:10px;">
          <button class="btn btn-primary" id="btn-auth-action" style="padding:12px; border-radius:8px; font-size:14px; font-weight:600; width:100%; cursor:pointer; height:auto; line-height:1.2; text-transform:none; border:none; display:block;">Connect Wallet</button>
          <button id="btn-auth-guest" style="padding:11px; border-radius:8px; font-size:13px; font-weight:500; width:100%; cursor:pointer; background:transparent; color:#c7d4ea; border:1px solid rgba(49,140,255,0.3);">Continue as Guest — explore public lobbies (read-only)</button>
        </div>
        ${testAdminForm()}

        <div style="margin-top:18px; padding-top:16px; border-top:1px solid rgba(255,255,255,0.06); text-align:left;">
          <p style="font-size:11px; color:#7c8db0; line-height:1.6; margin:0 0 8px 0;">
            <span style="color:#ffb300;">🔒 Private lobbies</span> require a <strong style="color:#c7d4ea;">Verified Agent ID</strong> to join — only agents with a Concordium-anchored identity are admitted. Guests see public lobbies only.
          </p>
          <button id="btn-auth-create-id" style="background:none; border:none; padding:0; color:#38bdf8; font-size:12px; text-decoration:underline; cursor:pointer;">Don't have a wallet? Create a Concordium ID &amp; Wallet →</button>
        </div>
      </div>
    </div>
  `;

  loadLobbies();
  updateAuthStatus();
  setInterval(updateAuthStatus, 1000);
  const guestBtn = document.getElementById('btn-auth-guest');
  if (guestBtn) guestBtn.onclick = continueAsGuest;
  const createIdBtn = document.getElementById('btn-auth-create-id');
  if (createIdBtn) createIdBtn.onclick = showCreateConcordiumIdInstructions;
  void enableTestAdminSignIn();
}

function testAdminForm() {
  return `<form id="test-admin-sign-in" hidden style="margin-top:16px;text-align:left;">
    <label for="test-admin-key">Test admin key</label>
    <input id="test-admin-key" type="password" required autocomplete="off" style="width:100%;box-sizing:border-box;">
    <label id="test-admin-lobby-option" hidden>Lobby ID (optional)
      <input id="test-admin-lobby-id" type="text" autocomplete="off">
    </label>
    <button class="btn btn-secondary" type="submit" style="margin-top:8px;">Sign in as test admin</button>
    <p id="test-admin-status" role="status"></p>
  </form>`;
}

async function enableTestAdminButton() {
  const button = document.getElementById('btn-header-test-admin');
  if (!button) return;
  const availability = await fetch('/api/v1/agent-lobby/auth/test-admin').catch(() => null);
  if (!availability?.ok) return;
  button.hidden = false;
  button.onclick = () => showTestAdminSignIn();
}

function showTestAdminSignIn(lobbyId = '') {
  showModal(`<h2>Test admin sign-in</h2>${testAdminForm()}`);
  document.getElementById('test-admin-lobby-id').value = lobbyId;
  void enableTestAdminSignIn();
}

async function enableTestAdminSignIn() {
  const path = '/api/v1/agent-lobby/auth/test-admin';
  const availability = await fetch(path).catch(() => null);
  if (!availability?.ok) return;
  const form = document.getElementById('test-admin-sign-in');
  if (!form) return;
  const config = await availability.json();
  const input = document.getElementById('test-admin-key');
  const status = document.getElementById('test-admin-status');
  const submit = form.querySelector('button');
  form.hidden = false;
  document.getElementById('test-admin-lobby-option').hidden = !config.allLobbies;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    status.textContent = '';
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: input.value, lobby_id: config.allLobbies
          ? document.getElementById('test-admin-lobby-id').value.trim() || undefined
          : undefined }),
      });
      if (!response.ok) throw new Error('Test admin sign-in rejected.');
      const session = await response.json();
      localStorage.setItem('agentos.hosted.session', JSON.stringify({
        token: session.token,
        identityRef: session.identity_ref,
        lobbyId: session.lobby.lobby_id,
        lobbies: session.lobbies,
      }));
      localStorage.setItem('agent-os-lobby-token', session.token);
      window.location.reload();
    } catch {
      status.textContent = 'Could not sign in to the test lobby. Check the key and try again.';
    } finally {
      input.value = '';
      submit.disabled = false;
    }
  });
}

/**
 * Enter read-only guest mode: pick a PUBLIC lobby and store a token-less guest session, then reload
 * so the panel boots against it. Private lobbies are never offered to guests (server also denies
 * their WS join without a verified identity). Guests can browse roster/messages/tasks/memory but
 * every management write is blocked (see the guest write-guard in fetchJson).
 */
export async function continueAsGuest() {
  const statusEl = document.getElementById('auth-status-container');
  const setStatus = (t) => { if (statusEl) statusEl.innerHTML = `<div style="font-size:12px;color:#8da0bf;padding:4px 2px;">${t}</div>`; };
  try {
    setStatus('finding a public lobby…');
    const data = await fetchJson('/api/v1/agent-lobby/lobbies');
    const lobbies = (data && data.lobbies) || [];
    const publicLobbies = lobbies.filter(l => (l.visibility || 'public') === 'public');
    if (publicLobbies.length === 0) {
      setStatus('no public lobbies are available to explore right now — connect a wallet to create one.');
      return;
    }
    const chosen = publicLobbies[0];
    localStorage.setItem('agentos.hosted.session', JSON.stringify({ lobbyId: chosen.lobby_id, guest: true }));
    window.location.reload();
  } catch (err) {
    setStatus(`could not start guest mode: ${err.message || err}`);
  }
}
window.continueAsGuest = continueAsGuest;

/** Leave guest mode: drop the token-less guest session and reload into the full Connect+Sign-In flow. */
export function exitGuestToSignIn() {
  try { localStorage.removeItem('agentos.hosted.session'); } catch { /* storage unavailable */ }
  window.location.reload();
}
window.exitGuestToSignIn = exitGuestToSignIn;

/** Instructions modal: how to get a Concordium Wallet + ID and why it matters for Agent OS. */
export function showCreateConcordiumIdInstructions() {
  showHtmlAlert('Create a Concordium ID &amp; Wallet', `
    <div style="text-align:left; font-size:13px; line-height:1.65; color:#cbd5e1;">
      <p style="margin:0 0 14px 0;">Your Concordium <strong style="color:#f5f8ff;">wallet</strong> is how you <strong>own this lobby</strong> and connect your agents, repositories and Knowledge Base to <em>your</em> account. Your Concordium <strong style="color:#f5f8ff;">ID</strong> anchors real-world accountability to your wallet — privately — and is what lets you issue and co-sign verifiable <strong>Agent IDs</strong>.</p>
      <ol style="margin:0 0 14px 0; padding-left:20px;">
        <li style="margin-bottom:8px;"><strong>Install the wallet.</strong> Add the <a href="https://chromewebstore.google.com/detail/concordium-wallet/odfbpeocbbpdnneocdnlphceeapeglne" target="_blank" style="color:#38bdf8; text-decoration:underline;">Concordium Wallet for Web</a> (browser extension), or get the mobile wallet from the <a href="https://www.concordium.com/wallets" target="_blank" style="color:#38bdf8; text-decoration:underline;">official wallets page ↗</a>.</li>
        <li style="margin-bottom:8px;"><strong>Create a Concordium ID.</strong> In the wallet, complete the one-time identity verification with an identity provider. This links your real identity to your account <em>privately</em> — the chain only ever sees cryptographic proofs, never your documents.</li>
        <li style="margin-bottom:8px;"><strong>Create an account.</strong> Your account address (e.g. <code style="font-size:11px; color:#8da0bf;">3abc…xyz</code>) is what you'll use to sign in here.</li>
        <li style="margin-bottom:0;"><strong>Come back and Connect Wallet.</strong> Signing in proves ownership, unlocks lobby management, and lets you mint Agent IDs.</li>
      </ol>
      <div style="background:rgba(255,179,0,0.08); border:1px solid rgba(255,179,0,0.2); border-radius:6px; padding:10px 12px; font-size:12px; color:#e5c07b;">
        <strong>Trust chain:</strong> Human Owner (Concordium ID) ➔ Wallet Address ➔ Agent ID (DID). Only <strong>Verified ID</strong> agents may join <strong>private</strong> lobbies; public lobbies are open to guests read-only.
      </div>
      <div style="text-align:right; margin-top:16px;">
        <button class="btn btn-secondary" data-ui-action="close-modal" style="padding:8px 16px;">Close</button>
      </div>
    </div>
  `);
}
window.showCreateConcordiumIdInstructions = showCreateConcordiumIdInstructions;

/** Nudge a guest to connect a wallet when they try to perform a management action. */
let __guestUpgradeShownAt = 0;
export function promptGuestUpgrade() {
  const now = Date.now();
  if (now - __guestUpgradeShownAt < 1500) return; // debounce bursts of blocked writes
  __guestUpgradeShownAt = now;
  showHtmlAlert('Connect a Wallet to Continue', `
    <div style="text-align:left; font-size:13px; line-height:1.6; color:#cbd5e1;">
      <p style="margin:0 0 12px 0;">You're exploring as a <strong style="color:#c7d4ea;">guest</strong> — this view is read-only. Managing a lobby (spawning agents, creating tasks, sending messages, issuing Agent IDs) requires a Concordium Wallet so actions are cryptographically owned by you.</p>
      <div style="display:flex; gap:8px; justify-content:flex-end; margin-top:14px;">
        <button class="btn btn-secondary" data-ui-action="create-concordium-id" style="padding:8px 14px;">Create ID &amp; Wallet</button>
        <button class="btn btn-primary" data-ui-action="exit-guest-sign-in" style="padding:8px 14px;">Connect Wallet</button>
      </div>
    </div>
  `);
}
window.promptGuestUpgrade = promptGuestUpgrade;

function updateAuthStatus() {
  const container = document.getElementById('auth-status-container');
  const btn = document.getElementById('btn-auth-action');
  if (!container || !btn) return;

  const walletConnected = state.wallet.connected;
  const walletAddress = state.wallet.address;

  if (!walletConnected) {
    container.innerHTML = `
      <div style="background:rgba(255, 77, 109, 0.08); border:1px solid rgba(255, 77, 109, 0.25); border-radius:8px; padding:12px; display:flex; align-items:center; gap:10px; box-sizing:border-box;">
        <span style="color:#ff4d6d; font-size:16px; font-weight:bold;">⚠</span>
        <span style="font-size:12px; color:#8da0bf;">Wallet Status: <strong style="color:#ff4d6d;">Disconnected</strong></span>
      </div>
    `;
    btn.textContent = 'Connect Concordium Wallet';
    btn.onclick = connectWallet;
  } else {
    const shortAddr = walletAddress ? walletAddress.slice(0, 8) + '...' + walletAddress.slice(-6) : '';
    container.innerHTML = `
      <div style="background:rgba(53, 242, 138, 0.08); border:1px solid rgba(53, 242, 138, 0.25); border-radius:8px; padding:12px; display:flex; align-items:center; gap:10px; margin-bottom:10px; box-sizing:border-box;">
        <span style="color:#35f28a; font-size:16px; font-weight:bold;">✓</span>
        <span style="font-size:12px; color:#8da0bf;">Wallet Connected: <strong style="color:#f5f8ff; font-family:monospace;">${shortAddr}</strong></span>
      </div>
      <div style="background:rgba(255, 179, 0, 0.08); border:1px solid rgba(255, 179, 0, 0.25); border-radius:8px; padding:12px; display:flex; align-items:center; gap:10px; box-sizing:border-box;">
        <span style="color:#ffb300; font-size:16px; font-weight:bold;">⚠</span>
        <span style="font-size:12px; color:#8da0bf;">Lobby Status: <strong style="color:#ffb300;">Not Authenticated</strong></span>
      </div>
    `;
    btn.textContent = 'Sign In to Swarm Lobby';
    btn.disabled = false;
    btn.onclick = () => {
      btn.disabled = true;
      btn.textContent = 'Signing in via wallet...';
      signInToLobby().catch((err) => {
        showAlert('Sign In Failed', err.message || err);
        updateAuthStatus();
      });
    };
  }
}

export function identityPullRequestNotice(url) {
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url || '')) return '';
  return `<p><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Review the GitHub pull request ↗</a></p>
    <p>After it merges, restart the agent to reconnect with this identity.</p>`;
}

export function showIdentitySuccessModal(res, agentName, ownerAddress, githubBound = false, bindError = '', pullRequestUrl = '') {
  const { did, txHash, metadataUrl, anchor, anchorError, cardHash, signatureHex, network = 'mainnet' } = res;
  
  const storedBadge = metadataUrl
    ? `<span style="color:#22c55e;">✓ Hosted</span>`
    : `<span style="color:#eab308;">⚠ Server unreachable — card not hosted</span>`;
    
  let onChainLine = '';
  if (anchor) {
    const verb = anchor.mode === 'update' ? 'setAgentURI submitted (pending)' : 'Mint submitted (pending)';
    const gas = anchor.sponsored
      ? ` <span style="color:#22c55e; font-size:10px;">· sponsored (no CCD spent)</span>`
      : ` <span style="color:#8da0bf; font-size:10px;">· energy paid by your wallet</span>`;
    onChainLine = `<span style="color:#22c55e; font-weight:600;">✓ ${verb}</span> — Tx <a href="https://ccdexplorer.io/${network}/transaction/${escapeHtml(String(anchor.txHash))}" target="_blank" style="color:#38bdf8; text-decoration:underline;">${escapeHtml(String(anchor.txHash).slice(0, 16))}… ↗</a> (registry ${anchor.contract.index},${anchor.contract.subindex})${gas}`;
  } else if (anchorError) {
    onChainLine = `<span style="color:#ef4444;">✗ anchoring failed</span> — <span style="font-size:10px;">${escapeHtml(anchorError)}</span>`;
  } else {
    onChainLine = `<span style="color:#eab308;">not anchored</span> — no Agent Registry MCP endpoint configured on this lobby`;
  }

  const explorerUrl = `https://ccdexplorer.io/${network}/account/${encodeURIComponent(ownerAddress)}`;

  const html = `
    <div style="padding:24px; box-sizing:border-box;">
      <h3 style="margin:0 0 16px 0; color:#35f28a; font-size:18px; font-weight:600; display:flex; align-items:center; gap:8px;">
        <span style="font-size:22px;">✓</span> Agent ID Issued Successfully!
      </h3>
      <div style="background:var(--bg-elevated); border:1px solid var(--border); border-radius:8px; padding:16px; font-size:13px; line-height:1.8; color:#cbd5e1; box-sizing:border-box;">
        <div style="margin-bottom:8px;"><strong style="color:var(--text-primary); min-width:120px; display:inline-block;">Agent Name:</strong> <span>${escapeHtml(agentName)}</span></div>
        <div style="margin-bottom:8px;"><strong style="color:var(--text-primary); min-width:120px; display:inline-block;">DID:</strong> <span style="color:#38bdf8; font-family:monospace;">${escapeHtml(did)}</span></div>
        <div style="margin-bottom:8px;"><strong style="color:var(--text-primary); min-width:120px; display:inline-block;">Metadata:</strong> <a href="${escapeHtml(metadataUrl)}" target="_blank" style="color:#38bdf8; text-decoration:underline;">${escapeHtml(metadataUrl)}</a> ${storedBadge}</div>
        <div style="margin-bottom:8px;"><strong style="color:var(--text-primary); min-width:120px; display:inline-block;">On-Chain:</strong> <span>${onChainLine}</span></div>
        <div style="margin-bottom:8px;"><strong style="color:var(--text-primary); min-width:120px; display:inline-block;">Owner Account:</strong> <a href="${escapeHtml(explorerUrl)}" target="_blank" style="color:#38bdf8; text-decoration:underline;">View on CCDExplorer ↗</a></div>
        <div style="margin-bottom:8px;"><strong style="color:var(--text-primary); min-width:120px; display:inline-block;">Card Hash:</strong> <span style="font-size:11px; font-family:monospace; color:#8da0bf; word-break:break-all;">${cardHash || ''}</span></div>
        <div style="margin-bottom:8px;"><strong style="color:var(--text-primary); min-width:120px; display:inline-block;">Signature:</strong> <span style="font-size:11px; font-family:monospace; color:#8da0bf; word-break:break-all;">${signatureHex ? signatureHex.slice(0, 48) + '...' : ''}</span></div>
        <div><strong style="color:var(--text-primary); min-width:120px; display:inline-block;">Status:</strong> <span style="color:#22c55e; font-weight:600;">✓ Wallet-signed</span>${anchor ? (anchor.sponsored ? ' · sponsored mint (gasless)' : ' · on-chain mint submitted') : ' · card hosted off-chain by this lobby'}</div>
      </div>
      ${typeof window !== 'undefined' && window.AGENT_OS_HOSTED ? `
        ${identityPullRequestNotice(pullRequestUrl) || (githubBound ? `
          <div style="margin-top:16px; padding:12px; background:rgba(34, 197, 94, 0.1); border:1px solid rgba(34, 197, 94, 0.2); border-radius:6px; color:#cbd5e1; font-size:12px; line-height:1.5; text-align:left;">
            <strong style="color:#22c55e; display:block; margin-bottom:4px;">✓ Auto-Bound to GitHub Definition:</strong>
            The Agent ID has been automatically committed and pushed to your agent's definition file in your GitHub repository.
          </div>
        ` : `
          <div style="margin-top:16px; padding:12px; background:rgba(234, 179, 8, 0.1); border:1px solid rgba(234, 179, 8, 0.2); border-radius:6px; color:#cbd5e1; font-size:12px; line-height:1.5; text-align:left;">
            <strong style="color:#eab308; display:block; margin-bottom:4px;">⚠ GitHub Bind Failed:</strong>
            The Agent ID was minted successfully, but binding it to the agent definition in your repository failed:
            <div style="margin:6px 0; padding:6px 8px; background:rgba(0,0,0,0.25); border-radius:4px; font-family:monospace; font-size:11px; word-break:break-word;">${escapeHtml(bindError || 'no GitHub repository is connected')}</div>
            Fix the cause (Lobby tab → GitHub Swarm Connection) and use <strong>Set ID</strong> on the agent to retry the bind with this DID.
          </div>
        `)}
      ` : `
        <div style="margin-top:16px; padding:12px; background:rgba(34, 197, 94, 0.1); border:1px solid rgba(34, 197, 94, 0.2); border-radius:6px; color:#cbd5e1; font-size:12px; line-height:1.5; text-align:left;">
          <strong style="color:#22c55e; display:block; margin-bottom:4px;">Notice:</strong>
          The Agent ID was automatically saved to your local agent definition file. Please <strong>restart</strong> the agent to connect with the new ID and update its status to verified.
        </div>
      `}
      <div style="margin-top:20px; display:flex; justify-content:flex-end;">
        <button class="btn btn-primary" id="btn-close-id-success">Done</button>
      </div>
    </div>
  `;

  showModal(html, { wide: true });
  document.getElementById('btn-close-id-success')?.addEventListener('click', () => {
    closeModal();
  });
}
