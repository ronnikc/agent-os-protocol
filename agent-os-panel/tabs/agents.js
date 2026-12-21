/**
 * Agents Tab — Agent management (start/stop, presets, bulk operations)
 * Refactored from original index.html inline JS.
 */
import { state, fetchJson, postJson, registerTab, escapeHtml, showModal, closeModal, showAlert, showConfirm, showHtmlAlert, signInToLobby, showAgentIdCard, showIdentitySuccessModal, identityPullRequestNotice, switchTab } from '../app.js';
import { initRosterDrafts } from './roster-drafts.js';
import { initSkillStudio, openSkillStudio } from './skills.js';

let selected = new Set();
let lobbyMode = (typeof window !== 'undefined' && window.AGENT_OS_HOSTED) ? 'swarm' : 'local';
let setProviderKeysExpanded = null;
let _refreshInFlight = false;
let rosterFilterMode = 'starter'; // 'starter' | 'all' | 'cohort:engineering' | 'cohort:auditing' | 'cohort:cms' | 'cohort:growth'
let rosterSearchQuery = '';
let onboardingReadiness = null;
const ONBOARDING_DISMISSED_KEY = 'agent-os-onboarding-dismissed';
const STARTER_ROLE_SLUGS = new Set([
  'boss-agent', 'backend', 'frontend', 'code-review', 'product-qa',
  'planning', 'security', 'research', 'debugging', 'testing',
]);
const STARTER_TEAMS = [
  { id: 'starter-research', label: 'Research & Assistant (2)', slugs: ['boss-agent', 'research'], description: 'Plain-language coordinator + research & writing helper (great for non-developers)' },
  { id: 'starter-solo', label: 'Solo Dev (2)', slugs: ['boss-agent', 'code-review'], description: 'Boss coordinator + Code Review' },
  { id: 'starter-squad', label: 'Full-Stack Squad (4)', slugs: ['boss-agent', 'backend', 'frontend', 'product-qa'], description: 'Boss, Backend, Frontend & QA' },
  { id: 'planning', label: 'Planning Trio (3)', slugs: ['planning', 'research', 'graph-navigator'], description: 'Architecture & decomposition' },
];

function getIdentityBadge(status) {
  const map = {
    human_linked: ['badge-identity-human', 'Human-linked'],
    org_linked: ['badge-identity-org', 'Org-verified'],
    registry_verified: ['badge-identity-verified', 'Registered'],
    pending: ['badge-identity-pending', 'Pending'],
    // An Agent ID is persisted but the agent is offline, so it hasn't been live-verified against the
    // Concordium registry yet (that happens when it connects). Neutral — not a failure like Unverified.
    configured: ['badge-identity-pending', 'ID set'],
    failed: ['badge-identity-failed', 'Failed'],
    unverified: ['badge-identity-unverified', 'Unverified']
  };
  const entry = map[status] || ['badge-identity-unverified', 'Unverified'];
  const [cls, label] = entry;
  return `<span class="badge ${cls}">${label}</span>`;
}

/**
 * Choose the identity badge: a live verified state (from the connected lobby) wins; otherwise, if the
 * agent has a persisted DID it reads "ID set" (verifies when it connects), not the misleading
 * "Unverified" which is reserved for agents with no identity at all.
 */
function identityBadgeFor(agent) {
  const s = agent.identity_status;
  if (s && s !== 'unverified') return getIdentityBadge(s);
  if (agent.identity) return `<span title="Agent ID configured; it is verified against the Concordium registry when the agent connects to the lobby.">${getIdentityBadge('configured')}</span>`;
  return getIdentityBadge('unverified');
}

function getActivityIndicator(status) {
  if (status === 'running') {
    return `<div style="display:flex;align-items:center;gap:3px;height:12px;" title="Active">
      <div style="width:2px;height:6px;background:var(--color-cyan);animation:act-pulse 0.6s infinite alternate;"></div>
      <div style="width:2px;height:12px;background:var(--color-cyan);animation:act-pulse 0.6s infinite alternate 0.2s;"></div>
      <div style="width:2px;height:8px;background:var(--color-cyan);animation:act-pulse 0.6s infinite alternate 0.4s;"></div>
    </div>`;
  }
  return `<span style="color:var(--color-text-soft)">—</span>`;
}

function shortDid(did) {
  if (!did) return '';
  // did:ccd:testnet:abcd…wxyz — keep the network + head/tail of the id.
  return did.length > 28 ? `${did.slice(0, 20)}…${did.slice(-6)}` : did;
}

function getFilteredAgents() {
  const query = rosterSearchQuery.trim().toLowerCase();
  const base = state.agents || [];
  const activeCohort = rosterFilterMode.startsWith('cohort:') ? rosterFilterMode.slice('cohort:'.length) : '';
  return base.filter(a => {
    if (activeCohort && (a.cohort || 'engineering') !== activeCohort) {
      return false;
    }
    if (query) {
      const kw = Array.isArray(a.keywords) ? a.keywords.join(' ') : '';
      const sk = Array.isArray(a.skills) ? a.skills.join(' ') : '';
      const hay = `${a.name || ''} ${a.slug || ''} ${a.scope || ''} ${a.cohort || ''} ${kw} ${sk} ${a.runtime || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
      return true;
    }
    if (activeCohort || rosterFilterMode === 'all') return true;
    return a.status === 'running' || selected.has(a.slug) || a.custom || STARTER_ROLE_SLUGS.has(a.slug);
  });
}

function updateRosterFilterUi(visibleCount, totalCount) {
  const starterBtn = document.getElementById('filter-starter-btn');
  const allBtn = document.getElementById('filter-all-btn');
  const countLabel = document.getElementById('roster-count-label');
  const base = state.agents || [];
  const cohortCounts = { engineering: 0, auditing: 0, cms: 0, growth: 0 };
  for (const a of base) {
    const c = a.cohort || 'engineering';
    if (c in cohortCounts) cohortCounts[c] += 1;
  }
  if (starterBtn) {
    const active = rosterFilterMode === 'starter' && !rosterSearchQuery.trim();
    starterBtn.classList.toggle('btn-primary', active);
    starterBtn.classList.toggle('btn-secondary', !active);
    starterBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  if (allBtn) {
    const active = (rosterFilterMode === 'all' || (!!rosterSearchQuery.trim() && !rosterFilterMode.startsWith('cohort:')));
    allBtn.classList.toggle('btn-primary', active);
    allBtn.classList.toggle('btn-secondary', !active);
    allBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    allBtn.textContent = `All Roles (${totalCount})`;
  }
  const cohortLabels = { engineering: 'Engineering', auditing: 'Auditing', cms: 'Platform', growth: 'Growth' };
  for (const [key, label] of Object.entries(cohortLabels)) {
    const btn = document.getElementById(`filter-cohort-${key}`);
    if (!btn) continue;
    const active = rosterFilterMode === `cohort:${key}`;
    btn.classList.toggle('btn-primary', active);
    btn.classList.toggle('btn-secondary', !active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.textContent = `${label} (${cohortCounts[key]})`;
  }
  if (countLabel) {
    countLabel.textContent = `Showing ${visibleCount} of ${totalCount} roles`;
  }
}

function renderOnboardingQuickstart() {
  const card = document.getElementById('onboarding-quickstart');
  const showBtn = document.getElementById('btn-show-quickstart');
  if (!card) return;
  let dismissed = false;
  try { dismissed = localStorage.getItem(ONBOARDING_DISMISSED_KEY) === 'true'; } catch {}
  if (dismissed) {
    card.hidden = true;
    if (showBtn) showBtn.hidden = false;
    return;
  }
  card.hidden = false;
  if (showBtn) showBtn.hidden = true;

  const runningCount = (state.agents || []).filter(a => a.status === 'running').length;
  const runtimes = onboardingReadiness?.runtimes || [];
  const providers = onboardingReadiness?.providers || [];

  const runtimePill = lobbyMode === 'swarm'
    ? `<span class="readiness-pill ok">✓ Hosted Runtime</span>`
    : runtimes.length > 0
      ? `<span class="readiness-pill ok">✓ CLI Runtime: ${escapeHtml(runtimes.join(', '))}</span>`
      : `<span class="readiness-pill warn" title="Install claude, codex, or gemini CLI, or set an API key env var">⚠ No CLI detected (using API fallback)</span>`;

  const providerPill = lobbyMode === 'swarm'
    ? `<button type="button" class="readiness-pill" data-open-provider-keys="true" style="cursor:pointer;">🔑 Manage API Keys &amp; Models</button>`
    : providers.length > 0
      ? `<span class="readiness-pill ok">✓ Providers: ${escapeHtml(providers.join(', '))}</span>`
      : `<span class="readiness-pill warn" title="Set ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, or XAI_API_KEY for API-runtime agents">ℹ Optional BYOK env keys not set</span>`;

  const teamPill = runningCount > 0
    ? `<span class="readiness-pill ok">✓ ${runningCount} agent${runningCount === 1 ? '' : 's'} running</span>`
    : `<span class="readiness-pill">① Pick a starter team to begin</span>`;

  const presetButtons = STARTER_TEAMS.map(t => `
    <button type="button" class="btn btn-sm btn-secondary" data-starter-team="${escapeHtml(t.id)}" title="${escapeHtml(t.description)}">
      ▶ ${escapeHtml(t.label)}
    </button>
  `).join('');

  const hasAiReady = lobbyMode === 'swarm' || runtimes.length > 0 || providers.length > 0;
  const subtitleText = lobbyMode === 'swarm'
    ? '① Connect your GitHub repo &amp; add an AI Provider API key (Anthropic, OpenAI, Gemini, xAI Grok, or OpenAI-Compatible) → ② Start a starter team or custom agent → ③ Chat in Rooms.'
    : '① Connect a Local AI (Unsloth / Ollama / LM Studio) or API key → ② Launch a starter team or custom agent → ③ Chat in Rooms.';
  const wizardBtnLabel = lobbyMode === 'swarm' ? '🔑 Hosted Setup &amp; API Keys' : '⚙ Setup Wizard';
  card.innerHTML = `
    <div class="onboarding-header">
      <div>
        <div class="onboarding-title">Day-1 Quickstart — Launch your AI team in 3 easy steps</div>
        <div class="onboarding-subtitle">${subtitleText}</div>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
        <button type="button" class="btn btn-sm btn-primary" data-open-setup-wizard="true">${wizardBtnLabel}</button>
        <button type="button" class="btn btn-sm btn-secondary" data-quickstart-nav="messages">Open Rooms &amp; Chat →</button>
        <button type="button" class="btn btn-sm btn-secondary" data-quickstart-dismiss="true" title="Hide quickstart banner">Dismiss</button>
      </div>
    </div>
    <div class="onboarding-badges">
      <span class="readiness-pill ok">✓ ${lobbyMode === 'swarm' ? 'Swarm Mode' : 'Local Lobby Ready'}</span>
      <span class="readiness-pill ${hasAiReady ? 'ok' : 'warn'}">${hasAiReady ? '✓' : '①'} AI Model ${hasAiReady ? 'Connected' : 'Setup Needed'}</span>
      ${runtimePill}
      ${providerPill}
      ${teamPill}
    </div>
    <div class="onboarding-presets">
      <span style="font-size:11px;color:var(--text-muted);font-weight:600;">1-Click Starter Teams:</span>
      ${presetButtons}
    </div>
  `;
}

function focusHostedProviderKeys() {
  const pkDiv = document.getElementById('agents-provider-keys');
  if (pkDiv) {
    pkDiv.style.display = 'block';
    if (typeof setProviderKeysExpanded === 'function') setProviderKeysExpanded(true);
    pkDiv.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    void refreshProviderKeys();
  }
}

async function openSetupWizardModal() {
  if (window.AGENT_OS_HOSTED || lobbyMode === 'swarm') {
    showModal(`
      <h2 style="margin-top:0;">Hosted Lobby Setup &amp; AI Provider API Keys</h2>
      <p style="font-size:12px;color:var(--text-muted);margin-top:0;">Configure server-side encrypted API keys (Anthropic, OpenAI, Google Gemini, or OpenAI-Compatible) and check your Concordium Wallet &amp; GitHub repository status.</p>
      <div id="hosted-setup-status" style="font-size:12px;margin-bottom:12px;padding:10px 12px;border-radius:8px;background:var(--bg-surface);border:1px solid var(--border);">Loading hosted lobby status…</div>
      <div style="background:var(--bg-surface);border:1px solid var(--border);border-radius:8px;padding:12px;margin-bottom:12px;">
        <h3 style="margin:0 0 8px 0;font-size:13px;">Add AI Provider API Key (Encrypted Custody)</h3>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <label class="form-label">Provider
            <select class="form-input" id="hw-provider">
              <option value="anthropic">Anthropic (Claude)</option>
              <option value="openai">OpenAI</option>
              <option value="gemini">Google Gemini</option>
              <option value="openai-compatible">OpenAI-Compatible (OpenRouter / Groq / Fireworks)</option>
            </select>
          </label>
          <label class="form-label">Model (Optional)
            <input class="form-input" id="hw-model" placeholder="e.g. claude-sonnet-4-5, gpt-4o, gemini-2.5-flash" />
          </label>
          <label class="form-label">API Key
            <input class="form-input" id="hw-key" type="password" placeholder="sk-... / AIza..." />
          </label>
          <label class="form-label">Base URL (Optional, for OpenAI-Compatible)
            <input class="form-input" id="hw-base-url" placeholder="https://openrouter.ai/api/v1" />
          </label>
        </div>
        <div style="display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap;">
          <button type="button" class="btn btn-primary btn-sm" id="hw-save-key">Save Encrypted API Key</button>
          <button type="button" class="btn btn-secondary btn-sm" id="hw-open-inline-keys">Open Full Keys Table</button>
          <span id="hw-save-status" role="status" style="font-size:12px;"></span>
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button type="button" class="btn btn-primary" id="setup-wizard-close">Done</button>
      </div>
    `, { wide: true, keyboardDialog: true });

    document.getElementById('setup-wizard-close')?.addEventListener('click', closeModal);
    document.getElementById('hw-open-inline-keys')?.addEventListener('click', () => {
      closeModal();
      focusHostedProviderKeys();
    });
    document.getElementById('hw-save-key')?.addEventListener('click', async () => {
      const st = document.getElementById('hw-save-status');
      const provider = document.getElementById('hw-provider')?.value || 'anthropic';
      const api_key = document.getElementById('hw-key')?.value?.trim();
      const base_url = document.getElementById('hw-base-url')?.value?.trim() || undefined;
      const model = document.getElementById('hw-model')?.value?.trim() || undefined;
      if (!api_key) {
        if (st) { st.style.color = 'var(--color-red)'; st.textContent = 'Enter an API key first.'; }
        return;
      }
      if (st) { st.style.color = 'var(--text-muted)'; st.textContent = 'Encrypting and saving key…'; }
      const res = await fetchJson('/api/lobby/remote/provider-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, api_key, base_url, model }),
      });
      if (res && !res.error) {
        if (document.getElementById('hw-key')) document.getElementById('hw-key').value = '';
        if (st) { st.style.color = 'var(--color-green)'; st.textContent = `✓ Saved ${provider} key!`; }
        await refreshProviderKeys();
      } else if (st) {
        st.style.color = 'var(--color-red)';
        st.textContent = `✗ ${res?.error || 'Sign in with your Concordium Wallet as lobby owner to save keys.'}`;
      }
    });

    const [keysRes, ghRes] = await Promise.all([
      fetchJson('/api/lobby/remote/provider-keys').catch(() => null),
      fetchJson('/api/lobby/remote/integrations/github').catch(() => null),
    ]);
    const stBox = document.getElementById('hosted-setup-status');
    if (stBox?.isConnected) {
      const keyCount = Array.isArray(keysRes?.provider_keys) ? keysRes.provider_keys.length : 0;
      const walletLabel = state.wallet?.connected && state.wallet?.address
        ? `✓ Connected (${escapeHtml(state.wallet.address.slice(0, 8))}…${escapeHtml(state.wallet.address.slice(-4))})`
        : '⚠ Guest / Not signed in (connect Concordium Wallet in header to save keys)';
      const ghLabel = ghRes?.connected && ghRes?.repo
        ? `✓ ${escapeHtml(ghRes.repo)}@${escapeHtml(ghRes.branch || 'main')}`
        : 'Optional — click Connect GitHub in header';
      const keySummary = keysRes?.error
        ? `<span style="color:var(--color-yellow);">⚠ ${escapeHtml(keysRes.error)} — re-sign with your Concordium Wallet to view/manage saved keys</span>`
        : (keyCount > 0 ? `${keyCount} key(s) active` : 'None yet (add one below)');
      stBox.innerHTML = `
        <div><strong>Concordium Wallet:</strong> ${walletLabel}</div>
        <div style="margin-top:4px;"><strong>GitHub Repo:</strong> ${ghLabel}</div>
        <div style="margin-top:4px;"><strong>Configured Provider Keys:</strong> ${keySummary}</div>
      `;
    }
    return;
  }

  showModal(`
    <h2 style="margin-top:0;">Setup Wizard — Local AI, Prerequisites &amp; Remote Lobby Bridge</h2>
    <p style="font-size:12px;color:var(--text-muted);margin-top:0;">Check your computer’s tools, connect Unsloth Desktop / Ollama / LM Studio or a cloud API with a live tool-calling test, and optionally link a Remote Lobby.</p>
    <div id="setup-wizard-body"><p style="color:var(--text-muted);">Checking local machine &amp; AI servers…</p></div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
      <button type="button" class="btn btn-secondary" id="setup-wizard-refresh">Re-check Machine</button>
      <button type="button" class="btn btn-primary" id="setup-wizard-close">Done</button>
    </div>
  `, { wide: true, keyboardDialog: true });

  document.getElementById('setup-wizard-close')?.addEventListener('click', closeModal);
  document.getElementById('setup-wizard-refresh')?.addEventListener('click', () => { void loadWizard(); });

  async function loadWizard() {
    const body = document.getElementById('setup-wizard-body');
    if (!body) return;
    const data = await fetchJson('/api/setup/doctor').catch(() => null);
    if (!body.isConnected) return;
    if (!data?.ok) {
      body.innerHTML = `<p style="color:var(--color-red);">Could not load /api/setup/doctor. Ensure local panel server is running.</p>`;
      return;
    }
    const m = data.machine;
    const lm = data.localModels || {};
    const prereqHtml = (m.prerequisites || []).map(p => {
      const icon = p.installed ? '✓' : (p.required ? '✗' : '○');
      const color = p.installed ? 'var(--color-green)' : (p.required ? 'var(--color-red)' : 'var(--text-muted)');
      const recipes = !p.installed && p.installRecipes?.[m.platform]?.length
        ? `<div style="margin-top:4px;font-family:var(--mono);font-size:11px;background:var(--bg-base);padding:6px 8px;border-radius:4px;border:1px solid var(--border);">${p.installRecipes[m.platform].map(c => escapeHtml(c)).join('<br/>')}</div>`
        : '';
      return `<div style="padding:6px 8px;border-bottom:1px solid var(--border);font-size:12px;">
        <div style="display:flex;justify-content:space-between;gap:8px;">
          <span><strong style="color:${color};">${icon}</strong> <strong>${escapeHtml(p.name)}</strong></span>
          <span style="color:var(--text-muted);font-size:11px;">${escapeHtml(p.version || (p.installed ? 'ready' : (p.required ? 'missing' : 'optional')))}</span>
        </div>
        ${p.detail ? `<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${escapeHtml(p.detail)}</div>` : ''}
        ${recipes}
      </div>`;
    }).join('');

    const defaultProvider = lm.unsloth?.reachable ? 'unsloth-local' : lm.ollama?.reachable ? 'ollama-local' : lm.lmstudio?.reachable ? 'lmstudio-local' : 'unsloth-local';
    const defaultBaseUrl = defaultProvider === 'unsloth-local' ? (lm.unsloth?.baseUrl || 'http://127.0.0.1:8888') : defaultProvider === 'ollama-local' ? (lm.ollama?.baseUrl || 'http://127.0.0.1:11434/v1') : (lm.lmstudio?.baseUrl || 'http://127.0.0.1:1234/v1');
    const defaultModel = lm.unsloth?.models?.[0] || lm.ollama?.models?.[0] || lm.lmstudio?.models?.[0] || 'unsloth/qwen3-coder-30b';

    body.innerHTML = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">
        <div style="border:1px solid var(--border);border-radius:8px;padding:10px;background:var(--bg-surface);">
          <h3 style="margin:0 0 6px 0;font-size:13px;">1. System Prerequisites (${escapeHtml(m.platform)} · shell: ${escapeHtml(m.recommendedShell)})</h3>
          <div style="max-height:260px;overflow:auto;">${prereqHtml}</div>
        </div>
        <div style="display:flex;flex-direction:column;gap:12px;">
          <div style="border:1px solid var(--border);border-radius:8px;padding:10px;background:var(--bg-surface);">
            <h3 style="margin:0 0 6px 0;font-size:13px;">2. Connect Local LLM or Cloud API</h3>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:8px;">
              Auto-detected: Unsloth ${lm.unsloth?.reachable ? '✓ online' : '○ offline'} · Ollama ${lm.ollama?.reachable ? '✓ online' : '○ offline'} · LM Studio ${lm.lmstudio?.reachable ? '✓ online' : '○ offline'}
            </div>
            <label class="form-label">Provider Preset
              <select class="form-input" id="sw-provider">
                <option value="unsloth-local" ${defaultProvider === 'unsloth-local' ? 'selected' : ''}>Unsloth Desktop (Local Anthropic :8888)</option>
                <option value="ollama-local" ${defaultProvider === 'ollama-local' ? 'selected' : ''}>Ollama (Local :11434)</option>
                <option value="lmstudio-local" ${defaultProvider === 'lmstudio-local' ? 'selected' : ''}>LM Studio (Local :1234)</option>
                <option value="anthropic-compatible">Anthropic API (Cloud)</option>
                <option value="openai-compatible">OpenAI-Compatible API (Cloud)</option>
              </select>
            </label>
            <label class="form-label">Endpoint URL<input class="form-input" id="sw-base-url" value="${escapeHtml(defaultBaseUrl)}" /></label>
            <label class="form-label">Model ID<input class="form-input" id="sw-model" value="${escapeHtml(defaultModel)}" /></label>
            <label class="form-label">Bearer Token / API Key (optional for local, tested in-memory only)<input class="form-input" id="sw-apikey" type="password" placeholder="Leave blank for keyless local or env var" /></label>
            <div style="display:flex;gap:8px;align-items:center;margin-top:8px;">
              <button type="button" class="btn btn-primary btn-sm" id="sw-test-provider">Test Connection &amp; Tool-Calling</button>
              <button type="button" class="btn btn-secondary btn-sm" id="sw-use-api-runtime">Use API Runtime</button>
            </div>
            <div id="sw-provider-status" role="status" style="font-size:11px;margin-top:6px;"></div>
          </div>
          <div style="border:1px solid var(--border);border-radius:8px;padding:10px;background:var(--bg-surface);">
            <h3 style="margin:0 0 6px 0;font-size:13px;">3. Optional Remote Lobby Bridge</h3>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:6px;">
              Current mode: <strong>${escapeHtml(data.runtime?.lobbyMode || 'local')}</strong> · Remote exec: <strong>${data.runtime?.allowRemoteExecution ? 'ON' : 'OFF (safe)'}</strong> · Signed approvals: <strong>${data.runtime?.requireSignedApprovals ? 'REQUIRED' : 'optional'}</strong>
            </div>
            <div style="display:flex;gap:6px;">
              <input class="form-input" id="sw-lobby-url" placeholder="https://lobby.your-team.example.com" value="${escapeHtml(data.runtime?.lobbyUrl || '')}" style="flex:1;" />
              <button type="button" class="btn btn-secondary btn-sm" id="sw-test-lobby">Test Bridge</button>
            </div>
            <div id="sw-lobby-status" role="status" style="font-size:11px;margin-top:6px;"></div>
          </div>
        </div>
      </div>
    `;

    document.getElementById('sw-provider')?.addEventListener('change', (ev) => {
      const val = ev.target.value;
      const urlInput = document.getElementById('sw-base-url');
      if (!urlInput) return;
      const presets = {
        'unsloth-local': 'http://127.0.0.1:8888',
        'ollama-local': 'http://127.0.0.1:11434/v1',
        'lmstudio-local': 'http://127.0.0.1:1234/v1',
        'anthropic-compatible': 'https://api.anthropic.com',
        'openai-compatible': 'https://api.openai.com/v1',
      };
      if (presets[val]) urlInput.value = presets[val];
    });

    document.getElementById('sw-test-provider')?.addEventListener('click', async () => {
      const st = document.getElementById('sw-provider-status');
      if (st) st.textContent = 'Testing connection and running 1-turn tool-calling probe…';
      const res = await postJson('/api/providers/test-connection', {
        providerId: document.getElementById('sw-provider')?.value,
        baseUrl: document.getElementById('sw-base-url')?.value?.trim(),
        model: document.getElementById('sw-model')?.value?.trim(),
        apiKey: document.getElementById('sw-apikey')?.value?.trim() || undefined,
      });
      if (!st) return;
      if (res?.ok) {
        st.style.color = 'var(--color-green)';
        st.textContent = `✓ ${res.toolCallDetail} (${res.latencyMs}ms${res.models?.length ? ` · ${res.models.length} model(s)` : ''})`;
      } else {
        st.style.color = 'var(--color-red)';
        st.textContent = `✗ ${res?.error || 'Connection failed'}`;
      }
    });

    document.getElementById('sw-use-api-runtime')?.addEventListener('click', () => {
      const rt = document.getElementById('local-runtime-override');
      const md = document.getElementById('local-model-override');
      if (rt) rt.value = 'api';
      if (md && document.getElementById('sw-model')?.value?.trim()) md.value = document.getElementById('sw-model').value.trim();
      const st = document.getElementById('sw-provider-status');
      if (st) {
        st.style.color = 'var(--color-cyan)';
        st.textContent = 'Selected Local / Cloud API runtime in toolbar. Close wizard and click a Starter Team to launch!';
      }
    });

    document.getElementById('sw-test-lobby')?.addEventListener('click', async () => {
      const st = document.getElementById('sw-lobby-status');
      const targetUrl = document.getElementById('sw-lobby-url')?.value?.trim();
      if (!targetUrl) { if (st) st.textContent = 'Enter a remote lobby HTTPS URL first.'; return; }
      if (st) st.textContent = 'Probing remote lobby /health and /discover…';
      const res = await postJson('/api/setup/remote-lobby-bridge', { url: targetUrl });
      if (!st) return;
      if (res?.ok) {
        st.style.color = 'var(--color-green)';
        st.textContent = `✓ Reachable (${res.lobbyCount ?? 0} discoverable lobbies). ${res.security?.recommendation || ''}`;
        const lobbyInput = document.getElementById('lobbyUrl');
        if (lobbyInput) lobbyInput.value = res.url;
      } else {
        st.style.color = 'var(--color-red)';
        st.textContent = `✗ ${res?.error || 'Could not reach remote lobby'}`;
      }
    });
  }

  await loadWizard();
}

async function loadOnboardingReadiness() {
  if (lobbyMode === 'swarm') {
    onboardingReadiness = { runtimes: ['hosted'], providers: [] };
    renderOnboardingQuickstart();
    return;
  }
  try {
    const [rt, prov] = await Promise.all([
      fetchJson('/api/runtimes'),
      fetchJson('/api/providers'),
    ]);
    onboardingReadiness = {
      runtimes: Array.isArray(rt?.available) ? rt.available : [],
      providers: Array.isArray(prov?.available) ? prov.available : [],
    };
  } catch {
    onboardingReadiness = { runtimes: [], providers: [] };
  }
  renderOnboardingQuickstart();
}

async function launchStarterTeam(teamId) {
  const preset = STARTER_TEAMS.find(t => t.id === teamId)
    || (state.presets?.[teamId] ? { slugs: state.presets[teamId].agents || [] } : null);
  if (!preset || !preset.slugs.length) return;
  const availableSlugs = new Set((state.agents || []).map(a => a.slug));
  const targetSlugs = preset.slugs.filter(s => availableSlugs.has(s));
  if (!targetSlugs.length) {
    showAlert('Starter Team Unavailable', 'None of the preset roles were found in the current roster.');
    return;
  }
  selected.clear();
  for (const slug of targetSlugs) selected.add(slug);
  renderAgents();
  updateStartBtn();
  const startBtn = document.getElementById('startSelected');
  if (startBtn) startBtn.click();
}

function renderAgents() {
  const el = document.getElementById('agentList');
  if (!el) return;
  const visible = getFilteredAgents();
  updateRosterFilterUi(visible.length, (state.agents || []).length);
  renderOnboardingQuickstart();
  if (!visible.length) {
    el.innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--text-muted);padding:18px;">No roles match the current filter. Click <strong>All Roles</strong> or clear your search.</td></tr>`;
    return;
  }
  el.innerHTML = visible.map(a => {
    const checked = selected.has(a.slug) ? 'checked' : '';
    const statusClass = /^[a-z_-]{1,24}$/.test(String(a.status)) ? `status-${a.status}` : '';
    const isRunning = a.status === 'running';
    const hasDid = !!a.identity;
    const didCell = hasDid
      ? `<div style="font-family:var(--mono);font-size:10px;color:var(--color-text-soft);margin-top:3px;" title="${escapeHtml(a.identity)}">${a.identity_registry_links
        ? `<button type="button" class="btn btn-sm btn-secondary" data-action="agent-id-card" data-slug="${escapeHtml(a.slug)}" aria-label="Open Agent ID Card for ${escapeHtml(a.name)}">${escapeHtml(shortDid(a.identity))}</button>`
        : escapeHtml(shortDid(a.identity))}</div>`
      : '';
    const idBtn = hasDid
      ? `<button class="btn btn-sm" data-action="create-id" data-slug="${escapeHtml(a.slug)}" title="Mint a NEW on-chain Agent ID (sponsored) and bind it to this agent">Re-mint ID</button>
         <button class="btn btn-sm" data-action="set-id" data-slug="${escapeHtml(a.slug)}" title="Change the Agent ID (DID) this agent connects with (enter an existing DID)">Change ID</button>
         <button class="btn btn-sm" data-action="revoke-id" data-slug="${escapeHtml(a.slug)}" title="Remove the persisted Agent ID">Revoke</button>`
      : `<button class="btn btn-primary btn-sm" data-action="create-id" data-slug="${escapeHtml(a.slug)}" title="Mint a new on-chain Agent ID (sponsored, gasless) and bind it to this agent">Create ID</button>
         <button class="btn btn-sm" data-action="set-id" data-slug="${escapeHtml(a.slug)}" title="Enter an existing Agent ID (DID) manually">Set ID</button>`;
    const nick = (window.__agentNicknames || {})[a.slug];
    const displayName = nick || a.name;
    const customBadge = a.custom ? ' <span class="badge badge-info" style="font-size:9px;">custom</span>' : '';
    return `<tr>
      <td><input type="checkbox" ${checked} data-slug="${escapeHtml(a.slug)}" /></td>
      <td>
        <strong>${escapeHtml(displayName)}</strong>${customBadge}
        ${nick ? `<span style="font-size:10px;color:var(--text-muted);"> (${escapeHtml(a.slug)})</span>` : ''}
        <button class="btn btn-sm" data-action="rename" data-slug="${escapeHtml(a.slug)}" title="Give this agent a nickname (persisted)" style="padding:0 5px;margin-left:4px;font-size:10px;">✎</button>
      </td>
      <td class="scope" title="${escapeHtml(a.scope)}">${escapeHtml(a.scope)}</td>
      <td>${identityBadgeFor(a)}${didCell}</td>
      <td><span class="status-dot ${statusClass}"></span>${escapeHtml(a.status)}</td>
      <td>${getActivityIndicator(a.status)}</td>
      <td><span style="font-family:var(--mono);font-size:11px;">${escapeHtml(a.runtime || '—')}</span></td>
      <td><span style="font-family:var(--mono);font-size:11px;">${escapeHtml(a.model || '—')}</span></td>
      <td><div style="display:flex;gap:4px;flex-wrap:wrap;">${isRunning
        ? `<button class="btn btn-danger btn-sm" data-action="stop" data-slug="${escapeHtml(a.slug)}">Stop</button>`
        : `<button class="btn btn-primary btn-sm" data-action="start" data-slug="${escapeHtml(a.slug)}">Start</button>`
      }<button type="button" class="btn btn-sm btn-secondary" data-action="agent-skills" data-slug="${escapeHtml(a.slug)}" title="Manage skills bound to ${escapeHtml(a.name)}">Skills</button>${idBtn}${a.remoteAgentId && a.identity ? `<button type="button" class="btn btn-sm" data-action="agent-wallet" data-slug="${escapeHtml(a.slug)}">Wallet</button>` : ''}</div></td>
    </tr>`;
  }).join('');

  // Hydrate the Agents Online KPI card immediately from loaded state (never leave it blank '—')
  const onlineEl = document.getElementById('stat-online-val');
  if (onlineEl && (state.agents || []).length > 0) {
    const runningNow = state.agents.filter(a => a.status === 'running').length;
    onlineEl.textContent = `${runningNow} / ${state.agents.length}`;
  }
}

async function showAgentWallet(agent, trigger) {
  const endpoint = '/api/lobby/remote/agent-wallets/' + encodeURIComponent(agent.remoteAgentId);
  const errorMessage = (result, fallback) => result?.error?.message || result?.error || fallback;
  trigger.disabled = true;
  let wallet;
  try { wallet = await fetchJson(endpoint); }
  finally { trigger.disabled = false; }
  if (!wallet?.binding) return showAlert('Agent wallet', errorMessage(wallet, 'Unable to verify the finalized wallet.'));
  showModal(`<h2>Agent wallet</h2><p>${escapeHtml(agent.name)}</p><div id="agent-wallet-details"></div>`);
  const root = document.getElementById('agent-wallet-details');
  const render = async () => {
    if (!root?.isConnected) return;
    const { saved, binding } = wallet;
    root.innerHTML = `<p>Network Mainnet · ${escapeHtml(saved?.status || 'unlinked')} · Payments disabled</p>
      <p>Finalized wallet <code>${escapeHtml(binding.address || 'None')}</code></p>
      <p>Balance ${escapeHtml(binding.balance ?? 'Unavailable')} microCCD</p>
      <p role="status" data-wallet-status></p><div data-wallet-actions></div>
      <h3 data-receipt-heading tabindex="-1">CCD receipts</h3>
      <p role="status" data-receipt-status></p>
      <div data-wallet-receipts></div>
      <button type="button" class="btn btn-secondary btn-sm" data-receipt-previous hidden>Previous receipts</button>
      <button type="button" class="btn btn-secondary btn-sm" data-receipt-next hidden>Next receipts</button>
      <button type="button" class="btn btn-secondary btn-sm" data-receipt-retry hidden>Retry loading receipts</button>`;
    const status = root.querySelector('[data-wallet-status]');
    const actions = root.querySelector('[data-wallet-actions]');
    const enabled = [];
    if (binding.address && (!saved || saved.status === 'unlinked')) enabled.push(['link', 'Link finalized wallet']);
    if (saved?.status === 'linked') enabled.push(['pause', 'Pause wallet']);
    if (saved?.status === 'paused' && binding.address && saved.address !== binding.address) enabled.push(['rotate', 'Adopt finalized replacement']);
    if (saved && saved.status !== 'unlinked') enabled.push(['unlink', 'Unlink from this lobby']);
    for (const [action, label] of enabled) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-secondary btn-sm';
      button.textContent = label;
      button.onclick = async () => {
        const buttons = [...actions.querySelectorAll('button')];
        buttons.forEach(control => { control.disabled = true; });
        button.textContent = 'Saving…';
        try {
          const result = await fetchJson(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, network: 'mainnet', address: binding.address, nonce: binding.nonce }) });
          if (!result?.wallet) { status.textContent = errorMessage(result, 'Unable to update the agent wallet.'); return; }
          wallet = { ...wallet, saved: result.wallet };
          await render();
          const nextStatus = root.querySelector('[data-wallet-status]');
          if (nextStatus) { nextStatus.textContent = 'Agent wallet updated.'; nextStatus.tabIndex = -1; nextStatus.focus(); }
        } finally {
          buttons.forEach(control => { control.disabled = false; });
          button.textContent = label;
        }
      };
      actions.append(button);
    }
    const receipts = root.querySelector('[data-wallet-receipts]');
    const receiptHeading = root.querySelector('[data-receipt-heading]');
    const receiptStatus = root.querySelector('[data-receipt-status]');
    const previous = root.querySelector('[data-receipt-previous]');
    const next = root.querySelector('[data-receipt-next]');
    const retry = root.querySelector('[data-receipt-retry]');
    const controls = [previous, next, retry];
    let loading = false;
    const loadReceipts = async (offset, trigger) => {
      if (loading) return;
      loading = true;
      controls.forEach(control => control.setAttribute('aria-disabled', 'true'));
      receiptStatus.textContent = 'Loading receipts…';
      try {
        const page = await fetchJson(`${endpoint}/receipts?asset=CCD&offset=${offset}`);
        if (!receipts.isConnected) return;
        if (!Array.isArray(page?.data)) {
          receiptStatus.textContent = errorMessage(page, 'Unable to load receipts.');
          retry.hidden = false;
          retry.onclick = () => void loadReceipts(offset, retry);
          return;
        }
        const moveFocus = document.activeElement === trigger;
        receipts.innerHTML = page.data.length ? `<ul>${page.data.map(row => `<li>${escapeHtml(row.state)} · ${escapeHtml(row.amount)} atomic units${row.transaction ? ` · <code>${escapeHtml(row.transaction)}</code>` : ''}</li>`).join('')}</ul>` : '';
        receiptStatus.textContent = page.data.length
          ? `Receipts ${offset + 1}–${offset + page.data.length} of ${page.total}.`
          : 'No receipts on this page.';
        previous.hidden = offset === 0;
        next.hidden = offset + page.data.length >= page.total || !page.data.length;
        retry.hidden = true;
        previous.onclick = () => void loadReceipts(Math.max(0, offset - page.limit), previous);
        next.onclick = () => void loadReceipts(offset + page.limit, next);
        if (moveFocus && trigger.hidden) receiptHeading.focus();
      } finally {
        loading = false;
        controls.forEach(control => control.removeAttribute('aria-disabled'));
      }
    };
    await loadReceipts(0);
  };
  await render();
}

function updateStartBtn() {
  const btn = document.getElementById('startSelected');
  if (btn) {
    btn.textContent = `Start Selected (${selected.size})`;
    btn.disabled = selected.size === 0;
  }
}



function handleLaunchError(error, slug) {
  const errMsg = String(error);
  if (errMsg.includes('not authorized') || errMsg.includes('authentication required')) {
    showConfirm(
      'Lobby Sign-In Required',
      'You are not signed in or authorized to manage this remote swarm lobby.\n\nWould you like to sign in to the lobby now using your connected Concordium wallet?',
      async () => {
        try {
          await signInToLobby();
          showAlert('Signed In', 'Successfully signed in. Retrying agent launch...');
          await startOne(slug);
        } catch (err) {
          showAlert('Sign-In Failed', err.message || String(err));
        }
      }
    );
  } else if (errMsg.includes('no provider key configured')) {
    showModal(`
      <h2>Model Provider API Key Required</h2>
      <p style="font-size:13px; color:var(--color-text-soft); line-height:1.5; margin:12px 0 16px;">
        Configure an API key for any supported provider (Anthropic, OpenAI, Google Gemini, or OpenAI-Compatible) to launch hosted agents in this lobby.
      </p>
      <div class="form-group" style="margin-bottom:12px;">
        <label for="modal-provider-select" style="display:block; font-size:11px; color:var(--text-muted); margin-bottom:4px;">Provider</label>
        <select id="modal-provider-select" style="width:100%; padding:8px 12px; background:var(--bg-elevated); border:1px solid var(--border); color:var(--text-primary); border-radius:4px; font-size:13px; appearance:auto;">
          <option value="anthropic">Anthropic (Claude)</option>
          <option value="openai">OpenAI (GPT / Codex)</option>
          <option value="gemini">Google Gemini (AI Studio)</option>
          <option value="openai-compatible">OpenAI Compatible</option>
        </select>
      </div>
      <div class="form-group" style="margin-bottom:16px;">
        <label for="modal-provider-api-key" style="display:block; font-size:11px; color:var(--text-muted); margin-bottom:4px;">API Key</label>
        <input type="password" id="modal-provider-api-key" placeholder="sk-... / AIza..." style="width:100%; padding:8px 12px; background:var(--bg-elevated); border:1px solid var(--border); color:var(--text-primary); border-radius:4px; font-size:13px;" />
      </div>
      <div class="form-actions" style="margin:0; display:flex; gap:8px; justify-content:flex-end;">
        <button class="btn btn-secondary" data-ui-action="close-modal">Cancel</button>
        <button class="btn btn-primary" id="btn-save-modal-key">Save &amp; Launch</button>
      </div>
    `);
    document.getElementById('btn-save-modal-key')?.addEventListener('click', async () => {
      const provider = document.getElementById('modal-provider-select')?.value || 'anthropic';
      const apiKey = document.getElementById('modal-provider-api-key')?.value?.trim();
      if (!apiKey) {
        showAlert('Error', 'Please enter an API Key.');
        return;
      }
      const res = await fetchJson('/api/lobby/remote/provider-keys', {
        method: 'POST',
        body: JSON.stringify({ provider, api_key: apiKey })
      });
      if (res && !res.error) {
        closeModal();
        showAlert('API Key Saved', `${provider} key saved successfully. Launching agent...`);
        await startOne(slug);
      } else {
        showAlert('Failed to Save Key', res?.error || 'Unknown error');
      }
    });
  } else {
    showAlert('Failed to Launch Agent', errMsg);
  }
}

async function startOne(slug) {
  const agent = state.agents.find(a => a.slug === slug);
  const agentRef = agent?.identity || undefined;

  if (lobbyMode === 'swarm') {
    showModal(`
      <h2>Start Swarm Agent</h2>
      <p style="font-size:13px; color:var(--color-text-soft); margin-bottom:16px;">
        Checking configured API keys...
      </p>
    `);

    let configuredKeys = [];
    try {
      const token = localStorage.getItem('agent-os-lobby-token') || JSON.parse(localStorage.getItem('agentos.hosted.session') || 'null')?.token;
      const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
      const keysRes = await fetchJson('/api/lobby/remote/provider-keys', { headers });
      configuredKeys = keysRes?.provider_keys || [];
    } catch (err) {
      console.warn('Failed to load configured keys for start modal:', err);
    }

    const hasAnthropic = configuredKeys.some(k => k.provider === 'anthropic' && (!k.agent_ref || k.agent_ref === agentRef));
    const hasOpenAi = configuredKeys.some(k => k.provider === 'openai' && (!k.agent_ref || k.agent_ref === agentRef));
    const hasGemini = configuredKeys.some(k => k.provider === 'gemini' && (!k.agent_ref || k.agent_ref === agentRef));
    const hasOpenAiCompatible = configuredKeys.some(k => k.provider === 'openai-compatible' && (!k.agent_ref || k.agent_ref === agentRef));

    const defaultProvider = hasAnthropic
      ? 'anthropic'
      : (hasOpenAi ? 'openai' : (hasGemini ? 'gemini' : 'anthropic'));

    showModal(`
      <h2>Start Swarm Agent</h2>
      <p style="font-size:13px; color:var(--color-text-soft); margin-bottom:16px;">
        Choose the LLM provider and model to run this agent:
      </p>
      <div class="form-group" style="margin-bottom:12px;">
        <label for="start-provider" style="display:block; font-size:11px; color:var(--text-muted); margin-bottom:4px;">Provider</label>
        <select id="start-provider" style="width:100%; padding:8px 12px; background:var(--bg-elevated); border:1px solid var(--border); color:var(--text-primary); border-radius:4px; font-size:13px; appearance:auto;">
          <option value="anthropic" ${defaultProvider === 'anthropic' ? 'selected' : ''}>Anthropic ${hasAnthropic ? '(Configured)' : '(Not Configured)'}</option>
          <option value="openai" ${defaultProvider === 'openai' ? 'selected' : ''}>OpenAI ${hasOpenAi ? '(Configured)' : '(Not Configured)'}</option>
          <option value="gemini" ${defaultProvider === 'gemini' ? 'selected' : ''}>Google Gemini ${hasGemini ? '(Configured)' : '(Not Configured)'}</option>
          <option value="openai-compatible" ${defaultProvider === 'openai-compatible' ? 'selected' : ''}>OpenAI Compatible ${hasOpenAiCompatible ? '(Configured)' : '(Not Configured)'}</option>
        </select>
        <div id="provider-status-note" style="font-size:11px; margin-top:6px; font-weight:500;"></div>
      </div>
      <div id="start-api-key-group" style="margin-bottom:12px; display:none;">
        <label for="start-api-key" style="display:block; font-size:11px; color:var(--text-muted); margin-bottom:4px;">API Key Override (Optional)</label>
        <input type="password" id="start-api-key" placeholder="sk-..." style="width:100%; padding:8px 12px; background:var(--bg-elevated); border:1px solid var(--border); color:var(--text-primary); border-radius:4px; font-size:13px;" />
        <span style="font-size:10px; color:var(--text-muted); display:block; margin-top:2px;">Unique key for this specific agent. Overrides the default lobby key.</span>
      </div>
      <div class="form-group" style="margin-bottom:12px;">
        <label for="start-model-select" style="display:block; font-size:11px; color:var(--text-muted); margin-bottom:4px;">Model</label>
        <select id="start-model-select" style="width:100%; padding:8px 12px; background:var(--bg-elevated); border:1px solid var(--border); color:var(--text-primary); border-radius:4px; font-size:13px; appearance:auto;">
        </select>
      </div>
      <div id="start-model-custom-group" class="form-group" style="margin-bottom:16px; display:none;">
        <label for="start-model-custom" style="display:block; font-size:11px; color:var(--text-muted); margin-bottom:4px;">Custom Model ID</label>
        <input type="text" id="start-model-custom" placeholder="e.g. gpt-4o-mini" style="width:100%; padding:8px 12px; background:var(--bg-elevated); border:1px solid var(--border); color:var(--text-primary); border-radius:4px; font-size:13px;" />
      </div>
      <div class="form-actions" style="margin:0; display:flex; gap:8px; justify-content:flex-end;">
        <button class="btn btn-secondary" data-ui-action="close-modal">Cancel</button>
        <button class="btn btn-primary" id="btn-confirm-start">Launch</button>
      </div>
    `, { keyboardDialog: true });

    const updateProviderStatus = async () => {
      const p = document.getElementById('start-provider')?.value;
      const noteEl = document.getElementById('provider-status-note');
      const keyGroup = document.getElementById('start-api-key-group');
      const modelSelect = document.getElementById('start-model-select');
      const customGroup = document.getElementById('start-model-custom-group');
      if (!modelSelect) return;

      // Prefer the LIVE model list from the provider API (via the lobby, using the configured
      // key) so the dropdown only ever offers models the key can actually use — hardcoded lists
      // previously included nonexistent ids, and every turn of an agent launched with one 404'd.
      let optionsHtml = '';
      if (p === 'anthropic' || p === 'openai' || p === 'gemini') {
        try {
          const live = await fetchJson(`/api/lobby/remote/providers/${p}/models`);
          const models = (live?.models || []).filter(id =>
            p === 'openai'
              ? /^gpt-/.test(id) && !/(audio|realtime|image|tts|transcribe|search|embed)/.test(id)
              : (p === 'gemini' ? /^gemini-/.test(id) && !/(embedding|aqa|imagen|veo)/.test(id) : true));
          if (models.length) {
            optionsHtml = models.map((id, i) => `<option value="${escapeHtml(id)}" ${i === 0 ? 'selected' : ''}>${escapeHtml(id)}</option>`).join('')
              + '<option value="custom">Custom Model...</option>';
          }
        } catch { /* fall back to the static list */ }
      }
      if (!optionsHtml && p === 'anthropic') {
        optionsHtml = `
          <option value="claude-opus-4-8" selected>Claude Opus 4.8 (claude-opus-4-8)</option>
          <option value="claude-sonnet-5">Claude Sonnet 5 (claude-sonnet-5)</option>
          <option value="claude-haiku-4-5-20251001">Claude Haiku 4.5 (claude-haiku-4-5-20251001)</option>
          <option value="custom">Custom Model...</option>
        `;
      } else if (!optionsHtml && p === 'openai') {
        optionsHtml = `
          <option value="gpt-4o" selected>GPT-4o (gpt-4o)</option>
          <option value="gpt-4o-mini">GPT-4o Mini (gpt-4o-mini)</option>
          <option value="gpt-4-turbo">GPT-4 Turbo (gpt-4-turbo)</option>
          <option value="gpt-3.5-turbo">GPT-3.5 Turbo (gpt-3.5-turbo)</option>
          <option value="custom">Custom Model...</option>
        `;
      } else if (!optionsHtml && p === 'gemini') {
        optionsHtml = `
          <option value="gemini-4-neon" selected>Gemini 4 Neon (gemini-4-neon)</option>
          <option value="gemini-4-carbon">Gemini 4 Carbon (gemini-4-carbon)</option>
          <option value="gemini-4-hydrogen">Gemini 4 Hydrogen (gemini-4-hydrogen)</option>
          <option value="gemini-2.5-pro">Gemini 2.5 Pro (gemini-2.5-pro)</option>
          <option value="gemini-2.5-flash">Gemini 2.5 Flash (gemini-2.5-flash)</option>
          <option value="gemini-2.0-flash">Gemini 2.0 Flash (gemini-2.0-flash)</option>
          <option value="custom">Custom Model...</option>
        `;
      } else if (!optionsHtml) {
        optionsHtml = `
          <option value="custom" selected>Custom Model...</option>
        `;
      }
      modelSelect.innerHTML = optionsHtml;

      const updateCustomVisibility = () => {
        if (modelSelect.value === 'custom') {
          if (customGroup) customGroup.style.display = 'block';
        } else {
          if (customGroup) customGroup.style.display = 'none';
        }
      };

      updateCustomVisibility();

      // Trigger dynamic models load if key is configured
      if (p === 'openai' || p === 'anthropic' || p === 'gemini' || p === 'openai-compatible') {
        fetchJson(`/api/providers/${p}/models`)
          .then(res => {
            if (res && Array.isArray(res.models) && res.models.length > 0) {
              const currentVal = modelSelect.value;
              let dynamicHtml = '';
              res.models.forEach(m => {
                const isSelected = m === currentVal ? 'selected' : '';
                dynamicHtml += `<option value="${m}" ${isSelected}>${m}</option>`;
              });
              dynamicHtml += `<option value="custom" ${currentVal === 'custom' ? 'selected' : ''}>Custom Model...</option>`;
              modelSelect.innerHTML = dynamicHtml;
              updateCustomVisibility();
            }
          })
          .catch(err => {
            console.warn('[Panel] Failed to fetch dynamic models for provider ' + p + ':', err);
          });
      }
      modelSelect.onchange = updateCustomVisibility;

      const isConfigured = configuredKeys.some(k => k.provider === p && (!k.agent_ref || k.agent_ref === agentRef));
      if (isConfigured) {
        if (noteEl) {
          noteEl.textContent = '✓ Using configured lobby API key.';
          noteEl.style.color = '#22c55e';
        }
        if (keyGroup) keyGroup.style.display = 'none';
      } else {
        if (noteEl) {
          noteEl.textContent = '⚠ No key configured for this provider in this lobby.';
          noteEl.style.color = '#eab308';
        }
        if (keyGroup) keyGroup.style.display = 'block';
      }
    };

    updateProviderStatus();

    document.getElementById('start-provider')?.addEventListener('change', updateProviderStatus);

    document.getElementById('btn-confirm-start')?.addEventListener('click', async () => {
      const provider = document.getElementById('start-provider').value;
      const modelSelect = document.getElementById('start-model-select');
      const model = modelSelect.value === 'custom'
        ? document.getElementById('start-model-custom').value.trim()
        : modelSelect.value;
      const apiKeyOverride = document.getElementById('start-api-key')?.value?.trim();
      closeModal();

      const token = localStorage.getItem('agent-os-lobby-token') || JSON.parse(localStorage.getItem('agentos.hosted.session') || 'null')?.token;
      const headers = token ? { 'Authorization': `Bearer ${token}` } : {};

      if (apiKeyOverride) {
        try {
          await fetchJson('/api/lobby/remote/provider-keys', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({
              provider,
              agent_ref: agentRef,
              api_key: apiKeyOverride
            })
          });
        } catch (err) {
          console.warn('Failed to save override API key:', err);
        }
      }

      const res = await fetchJson('/api/lobby/remote/agents/start', {
        method: 'POST',
        body: JSON.stringify({
          name: slug.charAt(0).toUpperCase() + slug.slice(1) + ' Agent',
          agent_role: slug,
          provider,
          model,
          agent_ref: agentRef
        })
      });
      if (res && res.error) {
        handleLaunchError(res.error, slug);
      } else {
        setTimeout(refresh, 500);
      }
    });
    return;
  }

  const lobbyUrl = document.getElementById('lobbyUrl')?.value || '';
  const runtime = document.getElementById('local-runtime-override')?.value || undefined;
  const harnessProfile = document.getElementById('local-harness-override')?.value || undefined;
  const model = document.getElementById('local-model-override')?.value?.trim() || undefined;
  await postJson('/api/agents/start', { slug, lobbyUrl, ...(runtime ? { runtime } : {}), ...(harnessProfile ? { harnessProfile } : {}), ...(model ? { model } : {}) });
  setTimeout(refresh, 500);
}

async function stopOne(slug) {
  if (lobbyMode === 'swarm') {
    const roster = await fetchJson('/api/lobby/remote/agents');
    const remoteAgent = (roster?.agents || []).find(a => a.agent_role === slug && a.status !== 'disconnected');
    const agentId = remoteAgent?.agent_id || slug;

    const res = await fetchJson('/api/lobby/remote/agents/stop', {
      method: 'POST',
      body: JSON.stringify({ agent_id: agentId })
    });
    if (res && res.error) {
      showAlert('Failed to Stop Agent', res.error);
    }
  } else {
    await postJson('/api/agents/stop', { slug });
  }
  setTimeout(refresh, 500);
}

async function renameAgent(slug) {
  const agent = state.agents.find(a => a.slug === slug);
  const current = (window.__agentNicknames || {})[slug] || '';
  showModal(`
    <h2>Nickname for ${escapeHtml(agent?.name || slug)}</h2>
    <p style="font-size:13px;color:var(--color-text-soft);line-height:1.5;margin:12px 0 16px;">
      Give this agent role a custom display name shown across the lobby, messages, and tasks. Persisted to this lobby and applied to running agents of this role immediately. Clear it to restore the default.
    </p>
    <div class="form-group" style="margin-bottom:16px;">
      <input type="text" id="modal-nickname" value="${escapeHtml(current)}" placeholder="${escapeHtml(agent?.name || slug)}" style="width:100%;padding:8px 12px;background:var(--bg-elevated);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;font-size:13px;" />
    </div>
    <div class="form-actions" style="margin:0;display:flex;gap:8px;justify-content:flex-end;">
      <button class="btn btn-secondary" data-ui-action="close-modal">Cancel</button>
      <button class="btn btn-primary" id="btn-save-nickname">Save</button>
    </div>
  `);
  document.getElementById('btn-save-nickname')?.addEventListener('click', async () => {
    const nickname = document.getElementById('modal-nickname')?.value?.trim() || '';
    closeModal();
    const res = await postJson('/api/lobby/remote/agent-nicknames', { role: slug, nickname });
    if (res && !res.error) { window.__agentNicknames = res.nicknames || {}; }
    else showAlert('Error', `Could not save nickname: ${res?.error || 'unknown error'}`);
    setTimeout(refresh, 200);
  });
}

async function setId(slug) {
  const current = state.agents.find(a => a.slug === slug)?.identity || '';
  showModal(`
    <h2>Set Agent ID (DID)</h2>
    <p style="font-size:13px; color:var(--color-text-soft); line-height:1.5; margin:12px 0 16px;">
      Persist an Agent ID (DID) for <strong>${escapeHtml(slug)}</strong>. This is passed as the lobby join token on boot so the agent always connects with this identity.
    </p>
    <div class="form-group" style="margin-bottom:16px;">
      <label style="display:block; font-size:11px; color:var(--text-muted); margin-bottom:4px;">DID (did:ccd:&lt;network&gt;:&lt;id&gt;)</label>
      <input type="text" id="modal-set-agent-did" value="${escapeHtml(current)}" placeholder="did:ccd:testnet:..." style="width:100%; padding:8px 12px; background:var(--bg-elevated); border:1px solid var(--border); color:var(--text-primary); border-radius:4px; font-size:13px;" />
    </div>
    <div class="form-actions" style="margin:0; display:flex; gap:8px; justify-content:flex-end;">
      <button class="btn btn-secondary" data-ui-action="close-modal">Cancel</button>
      <button class="btn btn-primary" id="btn-save-agent-did">Save DID</button>
    </div>
  `);
  document.getElementById('btn-save-agent-did')?.addEventListener('click', async () => {
    const did = document.getElementById('modal-set-agent-did')?.value?.trim();
    if (!did) {
      showAlert('Error', 'Please enter a valid DID.');
      return;
    }
    closeModal();
    const result = await postJson('/api/agents/identity', { slug, identity: did });
    if (result && result.ok === false) {
      showAlert('Error', `Could not set Agent ID: ${result.error || 'unknown error'}`);
    } else if (result?.pullRequestUrl) {
      showHtmlAlert('Agent ID binding pending', identityPullRequestNotice(result.pullRequestUrl));
    } else if (result && result.restartRequired) {
      showAlert('ID Saved', 'Agent ID saved. Restart the agent (Stop then Start) for it to reconnect with the new identity.');
    }
    setTimeout(refresh, 300);
  });
}

/**
 * Mint a NEW on-chain Agent ID for this agent — the SAME sponsored, gasless flow the hosted lobby
 * uses (build a wallet-signed card → host it on the connected lobby → sponsor co-signs the CIS-8004
 * register → the wallet submits) — then persist the resulting DID to the agent def so it reconnects
 * with that identity on every boot. Registry/sponsor calls go through the panel server's proxy.
 */
async function createId(slug) {
  const agent = state.agents.find(a => a.slug === slug);
  if (!agent) return;
  const provider = window.concordium;
  if (!provider) {
    showAlert('Wallet Not Found', 'Concordium Browser Wallet not found. Install the extension and reload to mint an Agent ID.');
    return;
  }
  
  let lobbyUrl = document.getElementById('lobbyUrl')?.value?.trim();
  if (lobbyMode === 'swarm') {
    const modeData = await fetchJson('/api/mode');
    lobbyUrl = modeData?.lobbyUrl || window.AGENT_OS_LOBBY_ORIGIN || window.location.origin;
  }
  if (!lobbyUrl) {
    showAlert('Error', 'Lobby URL is not configured.');
    return;
  }

  const proceed = async () => {
    const btn = document.querySelector(`[data-action="create-id"][data-slug="${slug}"]`);
    const setBtnText = (t) => { if (btn) btn.textContent = t; };
    const orig = btn?.textContent;
    if (btn) btn.disabled = true;
    try {
      const owner = await provider.connect();
      if (!owner) throw new Error('wallet connection was rejected');
      const network = /testnet/i.test(lobbyUrl) ? 'testnet' : 'mainnet';
      const { mintAgentId } = await import('../mint-agent-id.js');
      const res = await mintAgentId({
        base: '', lobbyUrl, network, provider, owner,
        agentName: agent.name, agentRole: slug,
        onStatus: (s) => setBtnText(s.length > 22 ? s.slice(0, 20) + '…' : s),
      });
      setBtnText('Saving…');
      const saved = await postJson('/api/agents/identity', { slug, identity: res.did });
      // Pass the bind outcome — omitting it made the modal claim "GitHub Bind Skipped / Failed"
      // even when the DID was committed to the repo successfully.
      const githubBound = !!(saved && saved.ok !== false && !saved.error && !saved.pullRequestUrl);
      showIdentitySuccessModal(res, agent.name, owner, githubBound, saved?.error || (saved ? '' : 'the bind endpoint did not respond'), saved?.pullRequestUrl);
    } catch (err) {
      console.error('[Agents] Create ID failed:', err);
      showAlert('Minting Failed', `Could not mint the Agent ID: ${err.message || err}`);
    } finally {
      if (btn) { btn.disabled = false; setBtnText(orig || 'Create ID'); }
      setTimeout(refresh, 300);
    }
  };

  if (agent.identity) {
    showConfirm(
      'Mint New Agent ID',
      `"${slug}" already has an Agent ID.\n\nMint a NEW one and replace it? The old DID will no longer be used.`,
      proceed
    );
  } else {
    proceed();
  }
}

async function revokeId(slug) {
  showConfirm(
    'Revoke Agent ID',
    `Remove the persisted Agent ID from "${slug}"? It will connect unverified on the next boot.`,
    async () => {
      const result = await postJson('/api/agents/identity/revoke', { slug });
      if (result && result.ok === false) {
        showAlert('Error', `Could not revoke Agent ID: ${result.error || 'unknown error'}`);
      } else if (result && result.restartRequired) {
        showAlert('ID Revoked', 'Agent ID revoked. Restart the agent (Stop then Start) to drop the identity.');
      }
      setTimeout(refresh, 300);
    }
  );
}

async function updateOverviewStats() {
  const stats = await fetchJson('/api/overview-stats');
  if (!stats || stats.error) return;

  const fmt = (val, suffix = '') => (val == null ? '—' : `${val}${suffix}`);

  const onlineEl = document.getElementById('stat-online-val');
  if (onlineEl) {
    onlineEl.textContent = stats.agents?.online != null && stats.agents?.total != null
      ? `${stats.agents.online} / ${stats.agents.total}`
      : '—';
  }

  const tasksEl = document.getElementById('stat-tasks-val');
  if (tasksEl) tasksEl.textContent = fmt(stats.tasks?.in_progress);

  const sprintEl = document.getElementById('stat-sprint-val');
  if (sprintEl) {
    sprintEl.textContent = stats.sprint?.progress_percent == null
      ? '—'
      : (stats.sprint.active ? `${stats.sprint.progress_percent}%` : 'Inactive');
  }

  const throughputEl = document.getElementById('stat-throughput-val');
  if (throughputEl) throughputEl.textContent = fmt(stats.throughput?.tasks_per_day);

  const successEl = document.getElementById('stat-success-val');
  if (successEl) successEl.textContent = fmt(stats.success_rate?.percent, '%');
}

async function refresh() {
  if (_refreshInFlight) return;
  _refreshInFlight = true;
  try {
  const modeData = await fetchJson('/api/mode');
  lobbyMode = (window.AGENT_OS_HOSTED || modeData?.mode === 'swarm') ? 'swarm' : 'local';

  const keysToolbarBtn = document.getElementById('open-provider-keys');
  if (keysToolbarBtn) keysToolbarBtn.style.display = lobbyMode === 'swarm' ? 'inline-flex' : 'none';

  const pkDiv = document.getElementById('agents-provider-keys');
  if (pkDiv) {
    pkDiv.style.display = lobbyMode === 'swarm' ? 'block' : 'none';
  }

  if (lobbyMode === 'swarm') {
    const token = localStorage.getItem('agent-os-lobby-token');
    const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
    const [data, nk, remoteData] = await Promise.all([
      fetchJson('/api/agents').catch(() => null),
      fetchJson('/api/lobby/remote/agent-nicknames', { headers }).catch(() => null),
      fetchJson('/api/lobby/remote/agents', { headers }).catch(() => null),
    ]);
    window.__agentNicknames = (nk && !nk.error && nk.nicknames) || {};
    const localAgents = data?.agents || [];
    const remoteRoster = remoteData?.agents || [];
    state.agents = localAgents.map(la => {
      const activeRemote = remoteRoster.find(ra => ra.agent_role === la.slug && ra.status !== 'disconnected');
      return {
        ...la,
        status: activeRemote ? 'running' : 'stopped',
        roster_status: activeRemote?.status,
        is_boss: activeRemote?.is_boss,
        identity_status: activeRemote?.identity_status || la.identity_status,
        runtime: activeRemote?.runtime || la.runtime,
        model: activeRemote?.model || la.model,
        identity: activeRemote?.identity_ref || la.identity,
        remoteAgentId: activeRemote?.agent_id,
        identity_registry_links: activeRemote?.identity_ref ? activeRemote.identity_registry_links : undefined,
      };
    });
    renderAgents();
    await Promise.allSettled([updateOverviewStats(), refreshProviderKeys()]);
  } else {
    const data = await fetchJson('/api/agents');
    if (data) {
      state.agents = data.agents || [];
      renderAgents();
    }
    await updateOverviewStats();
  }
  } finally {
    _refreshInFlight = false;
  }
}

function init() {
  initRosterDrafts(refresh);
  initSkillStudio(refresh);
  renderAgents();
  updateStartBtn();
  initProviderKeysLayout();
  void loadOnboardingReadiness();

  document.getElementById('onboarding-quickstart')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-open-provider-keys]')) { focusHostedProviderKeys(); return; }
    if (e.target.closest('[data-open-setup-wizard]')) { void openSetupWizardModal(); return; }
    const teamBtn = e.target.closest('[data-starter-team]');
    if (teamBtn) { void launchStarterTeam(teamBtn.dataset.starterTeam); return; }
    const navBtn = e.target.closest('[data-quickstart-nav]');
    if (navBtn) { switchTab(navBtn.dataset.quickstartNav); return; }
    if (e.target.closest('[data-quickstart-dismiss]')) {
      try { localStorage.setItem(ONBOARDING_DISMISSED_KEY, 'true'); } catch {}
      renderOnboardingQuickstart();
    }
  });

  document.getElementById('open-provider-keys')?.addEventListener('click', () => {
    focusHostedProviderKeys();
  });

  document.getElementById('btn-show-quickstart')?.addEventListener('click', () => {
    try { localStorage.removeItem(ONBOARDING_DISMISSED_KEY); } catch {}
    renderOnboardingQuickstart();
  });

  document.getElementById('roster-filter-bar')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-roster-filter]');
    if (!btn) return;
    const mode = btn.dataset.rosterFilter || 'starter';
    rosterFilterMode = mode === 'all' || mode.startsWith('cohort:') ? mode : 'starter';
    if (rosterFilterMode === 'starter') {
      rosterSearchQuery = '';
      const searchEl = document.getElementById('agent-search-input');
      if (searchEl) searchEl.value = '';
    }
    renderAgents();
  });

  document.getElementById('open-team-composer')?.addEventListener('click', () => {
    openTeamComposerModal();
  });

  document.getElementById('agent-search-input')?.addEventListener('input', (e) => {
    rosterSearchQuery = e.target.value || '';
    renderAgents();
  });

  // Delegated event handlers
  document.getElementById('agentList')?.addEventListener('change', (e) => {
    if (e.target.type === 'checkbox') {
      const slug = e.target.dataset.slug;
      if (e.target.checked) selected.add(slug); else selected.delete(slug);
      updateStartBtn();
    }
  });

  document.getElementById('agentList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const slug = btn.dataset.slug;
    if (btn.dataset.action === 'agent-id-card') {
      const agent = state.agents.find(a => a.slug === slug);
      if (agent) showAgentIdCard(agent);
      return;
    }
    if (btn.dataset.action === 'agent-wallet') {
      const agent = state.agents.find(a => a.slug === slug);
      if (agent?.remoteAgentId) void showAgentWallet(agent, btn);
      return;
    }
    if (btn.dataset.action === 'agent-skills') {
      void openSkillStudio({ filterAgent: slug });
      return;
    }
    if (btn.dataset.action === 'start') startOne(slug);
    if (btn.dataset.action === 'stop') stopOne(slug);
    if (btn.dataset.action === 'set-id') setId(slug);
    if (btn.dataset.action === 'rename') renameAgent(slug);
    if (btn.dataset.action === 'create-id') createId(slug);
    if (btn.dataset.action === 'revoke-id') revokeId(slug);
  });

  document.getElementById('startSelected')?.addEventListener('click', async () => {
    if (lobbyMode === 'swarm') {
      // Hosted: /api/agents/start-all only exists on the local panel-server — launch each selected
      // agent as a hosted agent instead. Provider/model come from the lobby's configured provider
      // keys (first key wins) so a bulk start doesn't need one modal per agent.
      if (!selected.size) return;
      let provider = 'anthropic'; let model;
      try {
        const keysRes = await fetchJson('/api/lobby/remote/provider-keys');
        const keys = keysRes?.provider_keys || [];
        // Prefer the lobby-scoped default key (no agent_ref); else the first configured key.
        const key = keys.find(k => !k.agent_ref) || keys[0];
        if (key?.provider) provider = key.provider;
        if (key?.model) model = key.model;
      } catch { /* fall back to defaults */ }
      const failures = [];
      for (const slug of selected) {
        const agent = state.agents.find(a => a.slug === slug);
        const res = await fetchJson('/api/lobby/remote/agents/start', {
          method: 'POST',
          body: JSON.stringify({
            name: agent?.name || (slug.charAt(0).toUpperCase() + slug.slice(1) + ' Agent'),
            agent_role: slug,
            provider,
            ...(model ? { model } : {}),
          })
        });
        if (res?.error) failures.push(`${slug}: ${res.error}`);
      }
      if (failures.length) showAlert('Some Launches Failed', failures.join('\n'));
      setTimeout(refresh, 1000);
      return;
    }
    const lobbyUrl = document.getElementById('lobbyUrl')?.value || '';
    const runtime = document.getElementById('local-runtime-override')?.value || undefined;
    const harnessProfile = document.getElementById('local-harness-override')?.value || undefined;
    const model = document.getElementById('local-model-override')?.value?.trim() || undefined;
    await postJson('/api/agents/start-all', { slugs: [...selected], lobbyUrl, ...(runtime ? { runtime } : {}), ...(harnessProfile ? { harnessProfile } : {}), ...(model ? { model } : {}) });
    setTimeout(refresh, 1000);
  });

  document.getElementById('stopAll')?.addEventListener('click', async () => {
    if (lobbyMode === 'swarm') {
      // Hosted: stop every connected hosted agent by id (the local stop-all endpoint doesn't exist
      // on the lobby). Humans and the panel connection are skipped.
      const roster = await fetchJson('/api/lobby/remote/agents');
      const agents = (roster?.agents || []).filter(a =>
        a.status !== 'disconnected' && a.participant_type !== 'human' && a.agent_role !== 'panel');
      for (const a of agents) {
        await fetchJson('/api/lobby/remote/agents/stop', {
          method: 'POST',
          body: JSON.stringify({ agent_id: a.agent_id })
        }).catch(() => {});
      }
      setTimeout(refresh, 800);
      return;
    }
    await postJson('/api/agents/stop-all', {});
    setTimeout(refresh, 500);
  });

  document.getElementById('selectAll')?.addEventListener('click', () => {
    getFilteredAgents().forEach(a => selected.add(a.slug));
    renderAgents();
    updateStartBtn();
  });

  document.getElementById('deselectAll')?.addEventListener('click', () => {
    selected.clear();
    renderAgents();
    updateStartBtn();
  });

  // Auto-refresh
  setInterval(refresh, 5000);
}

function initProviderKeysLayout() {
  const pkDiv = document.getElementById('agents-provider-keys');
  if (!pkDiv) return;

  pkDiv.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;cursor:pointer;margin-bottom:10px;background:var(--bg-surface);border:1px solid var(--border);border-radius:6px;padding:10px 14px;" id="pk-toggle-header">
      <h3 style="margin:0;font-size:14px;font-weight:600;color:var(--text-primary);">Provider Keys (Server-side Encrypted Custody)</h3>
      <span style="font-size:11px;color:var(--text-muted);font-weight:500;user-select:none;" id="pk-toggle-icon">▼ Expand</span>
    </div>
    
    <div id="pk-collapsible-content" style="display:none;background:var(--bg-surface);border:1px solid var(--border);border-radius:6px;padding:16px;margin-top:-6px;margin-bottom:16px;">
      <span style="font-size:11px;color:var(--text-muted);display:block;margin-bottom:12px;">
        Configure API keys for model providers. Default keys apply to all agents in this lobby unless overridden per-agent.
      </span>

      <!-- Key Add Form -->
      <div style="background:var(--bg-elevated);border:1px solid var(--border);border-radius:6px;padding:12px;display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;margin-bottom:16px;">
        <div>
          <label style="display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px;">Provider</label>
          <select id="pk-provider" style="padding:6px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;font-size:12px;appearance:auto;">
            <option value="anthropic">Anthropic</option>
            <option value="openai">OpenAI</option>
            <option value="gemini">Google Gemini</option>
            <option value="openai-compatible">OpenAI Compatible</option>
          </select>
        </div>
        <div>
          <label style="display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px;">Agent DID (Optional override)</label>
          <input type="text" id="pk-agent-ref" placeholder="did:ccd:..." style="padding:6px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;font-size:12px;width:160px;" />
        </div>
        <div>
          <label style="display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px;">API Key</label>
          <input type="password" id="pk-key" placeholder="sk-..." style="padding:6px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;font-size:12px;width:150px;" />
        </div>
        <div>
          <label style="display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px;">Base URL (Optional)</label>
          <input type="text" id="pk-base-url" placeholder="https://..." style="padding:6px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;font-size:12px;width:120px;" />
        </div>
        <div>
          <label style="display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px;">Model (Optional)</label>
          <input type="text" id="pk-model" placeholder="claude-..." style="padding:6px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;font-size:12px;width:110px;" />
        </div>
        <button class="btn btn-primary btn-sm" id="pk-store-btn">Store Key</button>
      </div>

      <!-- Active Keys Table -->
      <table class="data-table" style="font-size:12px;">
        <thead>
          <tr>
            <th>Provider</th>
            <th>Scope / Agent Ref</th>
            <th>Masked Key Hint</th>
            <th>Base URL</th>
            <th>Model</th>
            <th style="width:80px;">Action</th>
          </tr>
        </thead>
        <tbody id="hosted-keys-table-body">
          <tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:12px;">Loading keys...</td></tr>
        </tbody>
      </table>
    </div>
  `;

  const header = document.getElementById('pk-toggle-header');
  const content = document.getElementById('pk-collapsible-content');
  const icon = document.getElementById('pk-toggle-icon');

  let expanded = localStorage.getItem('agent-os-pk-expanded') === 'true';
  const setExpanded = (exp) => {
    expanded = exp;
    localStorage.setItem('agent-os-pk-expanded', exp ? 'true' : 'false');
    if (content) content.style.display = exp ? 'block' : 'none';
    if (icon) icon.textContent = exp ? '▲ Collapse' : '▼ Expand';
  };
  setProviderKeysExpanded = setExpanded;
  setExpanded(expanded);

  header?.addEventListener('click', () => {
    setExpanded(!expanded);
  });

  document.getElementById('pk-store-btn')?.addEventListener('click', handleStoreKey);
}

async function refreshProviderKeys() {
  const tbody = document.getElementById('hosted-keys-table-body');
  if (!tbody) return;

  const data = await fetchJson('/api/lobby/remote/provider-keys');
  if (data?.error) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" style="text-align:center;color:var(--color-yellow);padding:12px;">
          ⚠ Cannot read encrypted keys (${escapeHtml(data.error)}). Your saved keys are still safely stored on the server —
          <button type="button" class="btn btn-sm btn-primary" id="pk-resign-wallet" style="margin-left:6px;">Re-Sign with Concordium Wallet</button>
        </td>
      </tr>
    `;
    document.getElementById('pk-resign-wallet')?.addEventListener('click', () => {
      void signInToLobby().then(() => refreshProviderKeys());
    });
    return;
  }
  const keys = data?.provider_keys || [];

  tbody.innerHTML = keys.length === 0
    ? '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:12px;">No keys configured yet. Connect keys so hosted agents can run.</td></tr>'
    : keys.map(k => `
      <tr>
        <td><strong>${escapeHtml(k.provider)}</strong></td>
        <td><span style="font-family:var(--mono);font-size:11px;">${escapeHtml(k.scope === 'lobby_default' ? 'Lobby Default' : k.agent_ref || '')}</span></td>
        <td><span style="font-family:var(--mono);font-size:11px;">${escapeHtml(k.keyHint || k.key_hint || '')}</span></td>
        <td><span style="font-family:var(--mono);font-size:11px;color:var(--text-muted);">${escapeHtml(k.baseUrl || k.base_url || '—')}</span></td>
        <td><span style="font-family:var(--mono);font-size:11px;color:var(--text-muted);">${escapeHtml(k.model || '—')}</span></td>
        <td>
          <button class="btn btn-danger btn-sm" data-action="revoke-key" data-key-id="${k.id}">Revoke</button>
        </td>
      </tr>
    `).join('');

  tbody.querySelectorAll('[data-action="revoke-key"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const keyId = e.currentTarget.dataset.keyId;
      showConfirm(
        'Revoke API Key',
        'Revoke this API key? Hosted agents using this provider will stop working unless another key covers them.',
        async () => {
          const token = localStorage.getItem('agent-os-lobby-token');
          const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
          const res = await fetchJson(`/api/lobby/remote/provider-keys/${keyId}`, {
            method: 'POST',
            headers
          });
          if (res && res.error) {
            showAlert('Error', 'Failed to revoke key: ' + res.error);
          }
          await refreshProviderKeys();
        }
      );
    });
  });
}

async function handleStoreKey() {
  const provider = document.getElementById('pk-provider')?.value;
  const agentRef = document.getElementById('pk-agent-ref')?.value?.trim() || null;
  const apiKey = document.getElementById('pk-key')?.value?.trim();
  const baseUrl = document.getElementById('pk-base-url')?.value?.trim() || null;
  const model = document.getElementById('pk-model')?.value?.trim() || null;

  if (!apiKey) {
    showAlert('Error', 'API Key is required.');
    return;
  }

  const token = localStorage.getItem('agent-os-lobby-token');
  const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
  const res = await fetchJson('/api/lobby/remote/provider-keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      provider,
      agent_ref: agentRef,
      api_key: apiKey,
      base_url: baseUrl,
      model
    })
  });

  if (res && res.error) {
    showAlert('Error', 'Failed to store key: ' + res.error);
  } else {
    // Clear fields
    const keyEl = document.getElementById('pk-key');
    if (keyEl) keyEl.value = '';
    const refEl = document.getElementById('pk-agent-ref');
    if (refEl) refEl.value = '';
    const urlEl = document.getElementById('pk-base-url');
    if (urlEl) urlEl.value = '';
    const modelEl = document.getElementById('pk-model');
    if (modelEl) modelEl.value = '';

    await refreshProviderKeys();
  }
}

function openTeamComposerModal() {
  showModal(
    'Dynamic Team Composer (100-Agent DAG)',
    `
      <div style="display:flex;flex-direction:column;gap:10px;">
        <div style="font-size:12px;color:var(--text-muted);">
          Describe a multi-domain goal to automatically assemble 2–6 specialists from the 100-agent Century Roster with Maker-Checker review, attenuated delegation scopes, and FinOps budget slicing.
        </div>
        <textarea id="tc-goal-input" rows="3" placeholder="e.g. Audit our Concordium CIS-2 smart contract, wire x402 VoP billing, and verify WAG auth" style="width:100%;font-size:12px;padding:8px;"></textarea>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <label style="font-size:11px;">Max Agents <input type="number" id="tc-max-agents" value="5" min="2" max="6" style="width:56px;" /></label>
          <label style="font-size:11px;">Max Budget ($) <input type="number" id="tc-max-usd" value="5" min="1" step="0.5" style="width:72px;" /></label>
          <button type="button" class="btn btn-primary btn-sm" id="tc-run-compose">Compose Specialist DAG</button>
        </div>
        <div id="tc-result-box" style="font-size:12px;border:1px solid var(--border);border-radius:8px;padding:10px;min-height:90px;color:var(--text-muted);">
          Enter a goal above and click <strong>Compose Specialist DAG</strong>.
        </div>
      </div>
    `,
  );

  document.getElementById('tc-run-compose')?.addEventListener('click', async () => {
    const goal = document.getElementById('tc-goal-input')?.value?.trim() || '';
    const maxAgents = Number(document.getElementById('tc-max-agents')?.value || 5);
    const maxBudgetUsd = Number(document.getElementById('tc-max-usd')?.value || 5);
    const box = document.getElementById('tc-result-box');
    if (!goal) {
      if (box) box.textContent = 'Please enter a goal first.';
      return;
    }
    if (box) box.textContent = 'Composing specialist team DAG...';
    try {
      const res = await fetchJson('/api/ops/team/compose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal, maxAgents, maxBudgetUsd }),
      });
      if (!res?.ok || !res.plan) {
        if (box) box.textContent = `Compose failed: ${res?.code || ''} ${res?.error || 'unknown error'}`;
        return;
      }
      const p = res.plan;
      const rows = p.nodes
        .map(
          (n) => `
          <div style="padding:6px 0;border-top:1px solid var(--border);display:flex;justify-content:space-between;gap:8px;">
            <div>
              <strong>${escapeHtml(n.agentSlug)}</strong>
              <span class="badge badge-info" style="margin-left:4px;">${escapeHtml(n.role)}</span>
              <div style="font-size:11px;color:var(--text-muted);">Gate: <code>${escapeHtml(n.verifierGate)}</code>${n.dependsOn.length ? ` · After: ${escapeHtml(n.dependsOn.join(', '))}` : ''}</div>
            </div>
            <div style="font-size:11px;font-family:var(--mono);white-space:nowrap;">$${escapeHtml(String(n.budgetCapUsd))}</div>
          </div>`,
        )
        .join('');
      if (box) {
        box.innerHTML = `
          <div style="margin-bottom:6px;">
            <strong>Risk:</strong> <span class="badge badge-info">${escapeHtml(p.riskTier)}</span> ·
            <strong>Maker-Checker:</strong> ${p.requiresMakerChecker ? 'Required' : 'Optional'} ·
            <strong>Budget:</strong> $${escapeHtml(String(p.allocatedBudgetUsd))} / $${escapeHtml(String(p.maxBudgetUsd))} ·
            <code>${escapeHtml(String(p.planSha256 || '').slice(0, 12))}…</code>
          </div>
          ${rows}
          <div style="margin-top:8px;display:flex;justify-content:flex-end;">
            <button type="button" class="btn btn-primary btn-sm" id="tc-enqueue-kanban">Create Kanban Tasks (Draft)</button>
          </div>
        `;
        document.getElementById('tc-enqueue-kanban')?.addEventListener('click', async () => {
          for (const node of p.nodes) {
            await postJson('/api/tasks', {
              title: `[${node.role}] ${node.agentSlug}: ${p.goal.slice(0, 72)}`,
              assigned_to: node.agentSlug,
              priority: p.riskTier === 'critical' ? 'high' : 'normal',
            });
          }
          closeModal();
          showAlert('Team Plan Queued', `Created ${p.nodes.length} governed Kanban tasks (plan ${String(p.planSha256).slice(0, 10)}…).`);
        });
      }
    } catch (err) {
      if (box) box.textContent = `Compose error: ${err.message}`;
    }
  });
}

registerTab('agents', { init, onActivate: refresh });
